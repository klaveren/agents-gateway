<script setup lang="ts">
  import InlineRows from '@/components/ui/InlineRows.vue'
  import ListEmpty from '@/components/list/ListEmpty.vue'
  import ConfirmDialog from '@/components/ConfirmDialog.vue'
  import SaveFooter from '@/components/SaveFooter.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { ApiError } from '@/lib/api'
  import { fullTime } from '@/lib/format'
  import type { IPermissionRule } from '@/lib/types'
  import { useResource } from '@/composables/useResource'
  import ListPager from '@/components/ListPager.vue'
  import { usePaged } from '@/composables/usePaged'
  import { type IProjectAccount, type TAccountKind, useAccountsStore } from '@/stores/accounts'
  import { usePermissionsStore } from '@/stores/permissions'
  import { useProjectsStore } from '@/stores/projects'

/**
 * As CONTAS do projeto em uso (só admin): as credenciais que o terminal dos agentes dele recebe — o GitHub da empresa,
 * uma variável secreta. O segredo entra e nunca volta para a tela. Quem usa cada conta: a permissão `Contas` (no
 * projeto ou no agente). As contas não liberam rede: o destino precisa da regra de rede. A lista mora na store.
 */
const KINDS: Array<{ kind: TAccountKind; label: string; hint: string }> = [
  { kind: 'github-app', label: 'GitHub App', hint: 'Recomendado. O comando recebe um token de 1h, só dos repositórios escolhidos; a chave do App fica no gateway.' },
  { kind: 'github-token', label: 'GitHub token', hint: 'Um token pessoal (PAT). O comando recebe o próprio token.' },
  {
    kind: 'git-https',
    label: 'Git HTTPS (servidor próprio)',
    hint: 'Um servidor git que não é o GitHub (GitLab, Gitea…). O git do agente usa a conta só nos repositórios sob a URL. O comando recebe o próprio token.',
  },
  {
    kind: 'gcp-service-account',
    label: 'GCP (conta de serviço)',
    hint: 'O comando recebe um access token de 1h para o gcloud (CLOUDSDK_AUTH_ACCESS_TOKEN) e o projeto padrão; o JSON da conta fica no gateway.',
  },
  {
    kind: 'ssh-ca',
    label: 'SSH (certificado do gateway)',
    hint: 'Recomendado para servidores. O gateway gera a CA do projeto; cada comando recebe uma chave nova com certificado de minutos. No servidor, confie na CA (TrustedUserCAKeys).',
  },
  { kind: 'ssh-key', label: 'SSH (chave importada)', hint: 'Uma chave sua (sem senha), com o certificado dela se houver. O comando recebe a própria chave; o ssh_sign assina com ela sem expô-la.' },
  { kind: 'secret-env', label: 'Variável secreta', hint: 'Um valor numa variável de ambiente (ex.: GITLAB_TOKEN). O comando recebe o próprio valor.' },
  {
    kind: 'turn-callback',
    label: 'Aviso de fim de turno',
    hint: 'O endereço que recebe o aviso de fim de turno das conversas deste projeto (o callbackUrl de quem abre a sessão). Cada endereço tem o seu segredo, que assina cada aviso. Não vai para o terminal dos agentes.',
  },
]

/**
 * ⚖️ "Variável secreta" não nasce mais aqui: é variável do projeto (Ambiente → Variáveis). A que já existe continua
 * editável e ganha o "Mover para Variáveis".
 */
const kindOptions = computed(() => KINDS.filter((item) => item.kind !== 'secret-env' || editing.value))

const projects = useProjectsStore()
const project = computed(() => projects.list.find((item) => item.id === projects.current))

const store = useAccountsStore()
const permissions = usePermissionsStore()
/** Lê quando a tela abre (só admin, com a lista de projetos). */
const ready = ref(false)
const listed = useResource(store.lists, () => (ready.value && project.value ? project.value.id : undefined))
const accounts = computed(() => listed.data.value ?? [])
const accountPage = usePaged(accounts, { by: (item) => item.id })
const actionError = ref<string>()
const error = computed(() => actionError.value ?? (listed.error.value === undefined ? undefined : listed.error.value instanceof Error ? listed.error.value.message : String(listed.error.value)))
const notice = ref<string>()
const busy = ref(false)
const tests = ref<Record<string, { ok: boolean; detail: string }>>({})
const editing = ref<string | null>(null)
const form = ref(blank())

function blank() {
  return { id: '', kind: 'github-app' as TAccountKind, label: '', owner: '', baseUrl: '', username: '', appId: '', installationId: '', repositories: '', envName: '', callbackHost: '', gcpProject: '', principals: '', validityMinutes: '', hostPatterns: '', knownHosts: '', certificate: '', secret: '' }
}

const kindLabel = (kind: TAccountKind) => KINDS.find((item) => item.kind === kind)?.label ?? kind
const kindHint = computed(() => KINDS.find((item) => item.kind === form.value.kind)?.hint)

function startNew() {
  editing.value = ''
  form.value = blank()
  notice.value = undefined
}

function startEdit(account: IProjectAccount) {
  editing.value = account.id
  form.value = {
    ...blank(),
    id: account.id,
    kind: account.kind,
    label: account.label,
    owner: account.public.owner ?? '',
    baseUrl: account.public.baseUrl ?? '',
    username: account.public.username ?? '',
    appId: account.public.appId ?? '',
    installationId: account.public.installationId ?? '',
    repositories: (account.public.repositories ?? []).join(', '),
    envName: account.public.envName ?? '',
    callbackHost: account.public.callbackHost ?? '',
    gcpProject: account.public.gcpProject ?? '',
    principals: (account.public.principals ?? []).join(', '),
    validityMinutes: account.public.validityMinutes ? String(account.public.validityMinutes) : '',
    hostPatterns: (account.public.hostPatterns ?? []).join(' '),
    knownHosts: account.public.knownHosts ?? '',
    certificate: account.public.certificate ?? '',
  }
  notice.value = undefined
}

async function save() {
  if (!project.value) return
  busy.value = true
  actionError.value = undefined
  try {
    const { id, kind, label, owner, baseUrl, username, appId, installationId, repositories, envName, callbackHost, gcpProject, principals, validityMinutes, hostPatterns, knownHosts, certificate, secret } = form.value
    const isSsh = kind === 'ssh-ca' || kind === 'ssh-key'
    const list = (value: string) => value.split(/[\s,]+/).filter(Boolean)
    const isGitHub = kind === 'github-app' || kind === 'github-token'
    await store.save(project.value.id, id.trim(), {
      kind,
      label,
      public: {
        ...(isGitHub && owner.trim() ? { owner: owner.trim() } : {}),
        ...(kind === 'git-https' ? { baseUrl: baseUrl.trim(), username: username.trim() } : {}),
        ...(kind === 'github-app' ? { appId, installationId, repositories: repositories.split(/[\s,]+/).filter(Boolean) } : {}),
        ...(kind === 'secret-env' ? { envName: envName.trim() } : {}),
        ...(kind === 'turn-callback' ? { callbackHost: callbackHost.trim().toLowerCase() } : {}),
        ...(kind === 'gcp-service-account' && gcpProject.trim() ? { gcpProject: gcpProject.trim() } : {}),
        ...(isSsh ? { knownHosts, hostPatterns: list(hostPatterns), ...(username.trim() ? { username: username.trim() } : {}) } : {}),
        ...(kind === 'ssh-ca' ? { principals: list(principals), ...(validityMinutes.trim() ? { validityMinutes: Number(validityMinutes) } : {}) } : {}),
        ...(kind === 'ssh-key' && certificate.trim() ? { certificate: certificate.trim() } : {}),
      },
      ...(secret.trim() && kind !== 'ssh-ca' ? { secret } : {}),
    })
    notice.value =
      kind === 'turn-callback'
        ? `Aviso para ${callbackHost.trim()} salvo. Quem recebe confere a assinatura com o mesmo segredo.`
        : `Conta ${id} salva. Para um agente usar, libere "${id}" em Contas, nas Permissões.`
    editing.value = null
  } catch (failure) {
    actionError.value =
      failure instanceof ApiError && Array.isArray(failure.details)
        ? (failure.details as Array<{ message: string }>).map((item) => item.message).join('; ')
        : failure instanceof Error
          ? failure.message
          : String(failure)
  } finally {
    busy.value = false
  }
}

/** A conta que espera a confirmação de apagar (na tela: o `confirm()` nativo não abre em navegador embutido). */
const removing = ref<IProjectAccount>()

async function remove() {
  const account = removing.value
  removing.value = undefined
  if (!account || !project.value) return
  actionError.value = undefined
  await store.remove(project.value.id, account.id).catch((failure) => (actionError.value = String(failure)))
}

/** A conta "variável secreta" que espera a confirmação de virar secreta do projeto. */
const moving = ref<IProjectAccount>()

async function move() {
  const account = moving.value
  if (!account || !project.value) return
  busy.value = true
  actionError.value = notice.value = undefined
  try {
    await store.moveToVariables(project.value.id, account.id)
    notice.value = `${account.public.envName ?? account.id} agora está em Ambiente → Variáveis, para todo agente do projeto.`
  } catch (failure) {
    actionError.value = failure instanceof Error ? failure.message : String(failure)
  } finally {
    busy.value = false
    moving.value = undefined
  }
}

async function test(account: IProjectAccount) {
  if (!project.value) return
  tests.value = { ...tests.value, [account.id]: { ok: true, detail: 'testando…' } }
  try {
    tests.value = { ...tests.value, [account.id]: await store.test(project.value.id, account.id) }
  } catch (failure) {
    tests.value = { ...tests.value, [account.id]: { ok: false, detail: failure instanceof Error ? failure.message : String(failure) } }
  }
}

/** O segredo do aviso: 32 bytes aleatórios do navegador, em hex. Aparece no campo para copiar antes de salvar. */
function generateSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  form.value.secret = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  copied.value = false
}
const copied = ref(false)
async function copySecret() {
  try {
    await navigator.clipboard.writeText(form.value.secret)
    copied.value = true
  } catch {
    copied.value = false
  }
}

/** As regras que a conta pede: a de uso (`Contas`) e a de rede do GitHub. O aviso de fim de turno não pede nenhuma. */
function suggested(account: IProjectAccount): IPermissionRule[] {
  if (account.kind === 'turn-callback') return []
  const rules: IPermissionRule[] = [{ category: 'account', pattern: account.id, decision: 'allow' }]
  if (account.kind === 'github-app' || account.kind === 'github-token')
    rules.push({ category: 'network', pattern: 'github.com:443', decision: 'allow' }, { category: 'network', pattern: 'api.github.com:443', decision: 'allow' })
  const git = account.kind === 'git-https' ? gitHost(account.public.baseUrl) : undefined
  if (git) rules.push({ category: 'network', pattern: git, decision: 'allow' })
  if (account.kind === 'gcp-service-account') rules.push({ category: 'network', pattern: '*.googleapis.com:443', decision: 'allow' })
  if (account.kind === 'ssh-ca' || account.kind === 'ssh-key')
    for (const host of knownHostNames(account.public.knownHosts)) rules.push({ category: 'network', pattern: `${host}:22`, decision: 'allow' })
  return rules
}

/** `host:porta` da URL do servidor git (443 quando ela não diz), para a regra de rede. */
function gitHost(baseUrl = ''): string | undefined {
  try {
    const url = new URL(baseUrl)
    return `${url.hostname}:${url.port || '443'}`
  } catch {
    return undefined
  }
}

/** Os hosts dos known_hosts (o primeiro campo, sem `[...]:porta` nem os hasheados), para sugerir a regra de rede. */
function knownHostNames(knownHosts = ''): string[] {
  const names = knownHosts
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('|'))
    .flatMap((line) => line.split(/\s+/)[0].split(','))
    .filter((name) => !name.startsWith('['))
  return [...new Set(names)]
}

async function addRules(account: IProjectAccount) {
  if (!project.value) return
  try {
    const added = await permissions.addMissing(project.value.id, suggested(account))
    notice.value = added ? `${added} regra(s) adicionada(s) às Permissões do projeto.` : 'As regras já estavam nas Permissões do projeto.'
  } catch (failure) {
    actionError.value = failure instanceof Error ? failure.message : String(failure)
  }
}

onMounted(async () => {
  if (!projects.loaded) await projects.load().catch(() => undefined)
  if (!projects.manages) return
  ready.value = true
})
watch(
  () => projects.current,
  () => {
    editing.value = null
    actionError.value = undefined
  },
)
</script>

<template>
  <div v-if="!projects.manages" class="grid h-full place-items-center p-6 text-center text-zinc-400">
    <p class="font-medium text-zinc-200">Só quem administra este projeto vê as contas.</p>
  </div>

  <div v-else class="h-full overflow-y-auto px-4 py-5">
    <section class="mx-auto flex max-w-3xl flex-col gap-4">
      <header class="flex items-start gap-3">
        <div class="min-w-0 flex-1">
          <h1 class="text-xl font-semibold">Contas{{ project ? ` — ${project.name}` : '' }}</h1>
          <p class="text-xs text-zinc-400">As credenciais que o terminal dos agentes deste projeto recebe. Os outros projetos não as veem.</p>
        </div>
        <button v-if="project && editing === null" type="button" class="btn btn-primary btn-sm" @click="startNew">Nova conta</button>
      </header>

      <p v-if="!project" class="rounded-xl border border-dashed border-zinc-800 p-4 text-center text-sm text-zinc-500">Escolha um projeto no seletor do topo.</p>
      <template v-else>
        <div class="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
          <strong class="font-medium">O que o comando usa, o comando consegue mostrar.</strong> Prefira o GitHub App: o agente recebe um token de 1h, e a chave fica no
          gateway. Cada conta só chega a quem tem a permissão dela (Contas), e o destino precisa da regra de rede.
        </div>
        <p v-if="error" class="text-sm text-rose-300">{{ error }}</p>
        <p v-if="notice" class="text-sm text-success-300">{{ notice }}</p>

        <form v-if="editing !== null" class="flex flex-col gap-3 rounded-xl border border-zinc-800 p-3" @submit.prevent="save">
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="field">
              Tipo
              <select v-model="form.kind" class="input" :disabled="!!editing">
                <option v-for="item in kindOptions" :key="item.kind" :value="item.kind">{{ item.label }}</option>
              </select>
            </label>
            <label class="field">
              Id
              <input v-model="form.id" class="input font-mono" :disabled="!!editing" placeholder="github-empresa1" required />
            </label>
            <label class="field sm:col-span-2">Nome<input v-model="form.label" class="input" placeholder="GitHub da Empresa 1" /></label>
          </div>
          <p class="text-xs text-zinc-400">{{ kindHint }}</p>

          <template v-if="form.kind === 'ssh-ca' || form.kind === 'ssh-key'">
            <div class="grid gap-3 sm:grid-cols-2">
              <label v-if="form.kind === 'ssh-ca'" class="field">Usuários remotos (principals)<input v-model="form.principals" class="input font-mono" placeholder="deploy, app" /></label>
              <label v-if="form.kind === 'ssh-ca'" class="field">Validade do certificado (minutos, até 60)<input v-model="form.validityMinutes" class="input font-mono" inputmode="numeric" placeholder="10" /></label>
              <label class="field">Hosts em que vale (vazio = todos)<input v-model="form.hostPatterns" class="input font-mono" placeholder="*.empresa1.com git.empresa1.com" /></label>
              <label class="field">Usuário remoto (vazio = o do servidor do gateway)<input v-model="form.username" class="input font-mono" placeholder="deploy" autocomplete="off" /></label>
            </div>
            <label class="field">
              known_hosts aceitos (servidor fora da lista é recusado)
              <textarea v-model="form.knownHosts" class="input font-mono text-xs" rows="3" placeholder="servidor.empresa1.com ssh-ed25519 AAAA… (a saída do ssh-keyscan)" spellcheck="false" />
            </label>
            <label v-if="form.kind === 'ssh-key'" class="field">
              Certificado da chave (-cert.pub, se houver)
              <textarea v-model="form.certificate" class="input font-mono text-xs" rows="2" spellcheck="false" />
            </label>
          </template>
          <label v-else-if="form.kind === 'gcp-service-account'" class="field">
            Projeto do GCP (vazio = o do JSON)<input v-model="form.gcpProject" class="input font-mono" placeholder="projeto-empresa-1" />
          </label>
          <template v-else-if="form.kind === 'git-https'">
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="field">URL do servidor (https, com o prefixo)<input v-model="form.baseUrl" class="input font-mono" placeholder="https://git.empresa.com.br/grupo" /></label>
              <label class="field">Usuário<input v-model="form.username" class="input font-mono" placeholder="agente" autocomplete="off" /></label>
            </div>
            <p class="text-xs text-zinc-400">Só os repositórios sob essa URL usam a conta. Sem usuário ou senha na URL: o token vai no campo abaixo.</p>
          </template>
          <template v-else-if="form.kind === 'turn-callback'">
            <label class="field">Endereço que recebe (host ou host:porta)<input v-model="form.callbackHost" class="input font-mono" placeholder="10.10.0.4:4003" /></label>
            <p class="text-xs text-zinc-400">A sessão aberta com um callbackUrl nesse endereço recebe o aviso assinado com o segredo abaixo. Outro endereço é recusado.</p>
          </template>
          <div v-else-if="form.kind !== 'secret-env'" class="grid gap-3 sm:grid-cols-2">
            <label class="field">Dono (organização ou usuário)<input v-model="form.owner" class="input font-mono" placeholder="empresa1" /></label>
            <template v-if="form.kind === 'github-app'">
              <label class="field">App ID<input v-model="form.appId" class="input font-mono" inputmode="numeric" /></label>
              <label class="field">Installation ID<input v-model="form.installationId" class="input font-mono" inputmode="numeric" /></label>
              <label class="field">Repositórios (vazio = todos da instalação)<input v-model="form.repositories" class="input font-mono" placeholder="api, web" /></label>
            </template>
          </div>
          <label v-else class="field">Nome da variável<input v-model="form.envName" class="input font-mono" placeholder="GITLAB_TOKEN" /></label>

          <p v-if="form.kind === 'ssh-ca'" class="text-xs text-zinc-400">A chave da CA nasce no gateway ao salvar e não sai dele; a pública aparece na lista, para os servidores.</p>
          <label v-else class="field">
            {{ { 'github-app': 'Chave privada do App (.pem)', 'github-token': 'Token', 'git-https': 'Token ou senha', 'gcp-service-account': 'JSON da conta de serviço', 'ssh-key': 'Chave privada SSH (sem senha)', 'ssh-ca': '', 'secret-env': 'Valor', 'turn-callback': 'Segredo da assinatura' }[form.kind] }}
            <textarea v-model="form.secret" class="input font-mono text-xs" :rows="form.kind === 'github-app' || form.kind === 'gcp-service-account' || form.kind === 'ssh-key' ? 6 : 2" :placeholder="editing ? 'Em branco: mantém o guardado' : ''" autocomplete="off" spellcheck="false" />
          </label>
          <div v-if="form.kind === 'turn-callback'" class="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <button type="button" class="btn btn-ghost btn-sm" @click="generateSecret">Gerar</button>
            <button v-if="form.secret" type="button" class="btn btn-secondary btn-sm" @click="copySecret">{{ copied ? 'Copiado' : 'Copiar' }}</button>
            <span>Copie antes de salvar: depois, só os 4 últimos caracteres aparecem.</span>
          </div>
          <SaveFooter submit :label="editing ? 'Salvar conta' : 'Criar conta'" :busy="busy" :disabled="!form.id.trim()">
            <button type="button" class="btn btn-ghost" @click="editing = null">Cancelar</button>
          </SaveFooter>
        </form>

        <InlineRows v-if="accounts.length">
          <li v-for="account in accountPage.items.value" :key="account.id" class="flex flex-col gap-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-zinc-100">{{ account.label }}</span>
              <code class="text-xs text-zinc-400">{{ account.id }}</code>
              <span class="rounded-full border border-zinc-700 px-2 text-[11px] text-zinc-400">{{ kindLabel(account.kind) }}</span>
              <span v-if="account.exposesSecret" class="rounded-full border border-amber-500/40 px-2 text-[11px] text-amber-200" title="O comando recebe o próprio segredo">o agente vê o segredo</span>
              <span class="ml-auto flex gap-1">
                <button v-if="account.kind === 'secret-env'" type="button" class="btn btn-ghost btn-sm" data-test="account-move" @click="moving = account">Mover para Variáveis</button>
                <button type="button" class="btn btn-ghost btn-sm" @click="test(account)">Testar</button>
                <button type="button" class="btn btn-ghost btn-sm" @click="startEdit(account)">Editar</button>
                <button type="button" class="btn btn-danger btn-sm" @click="removing = account">Apagar</button>
              </span>
            </div>
            <p class="text-xs text-zinc-400">
              <template v-if="account.public.owner">dono {{ account.public.owner }} · </template>
              <template v-if="account.public.baseUrl">{{ account.public.username }} em {{ account.public.baseUrl }} · </template>
              <template v-else-if="account.public.username">usuário {{ account.public.username }} · </template>
              <template v-if="account.public.appId">App {{ account.public.appId }}, instalação {{ account.public.installationId }} · </template>
              <template v-if="account.public.repositories?.length">repositórios {{ account.public.repositories.join(', ') }} · </template>
              <template v-if="account.public.envName">variável {{ account.public.envName }} · </template>
              <template v-if="account.public.callbackHost">avisa {{ account.public.callbackHost }} · </template>
              <template v-if="account.public.clientEmail">{{ account.public.clientEmail }} · </template>
              <template v-if="account.public.gcpProject">projeto {{ account.public.gcpProject }} · </template>
              <template v-if="account.public.principals?.length">usuários {{ account.public.principals.join(', ') }} · </template>
              <template v-if="account.public.hostPatterns?.length">hosts {{ account.public.hostPatterns.join(' ') }} · </template>
              <template v-if="account.public.last4">…{{ account.public.last4 }} · </template>
              alterada por {{ account.updatedBy ?? '—' }} em {{ fullTime(account.updatedAt) }}
            </p>
            <div v-if="account.kind === 'ssh-ca' && account.public.publicKey" class="flex flex-col gap-1 rounded-lg bg-zinc-900 px-2 py-1.5 text-xs">
              <span class="text-zinc-400">No servidor: grave em <code>/etc/ssh/ca.pub</code> e ponha <code>TrustedUserCAKeys /etc/ssh/ca.pub</code> no sshd_config. Ou, num usuário, a linha no authorized_keys:</span>
              <code class="break-all text-zinc-200">cert-authority {{ account.public.publicKey }}</code>
            </div>
            <p v-if="tests[account.id]" class="text-xs" :class="tests[account.id].ok ? 'text-success-300' : 'text-rose-300'">{{ tests[account.id].detail }}</p>
            <p v-if="suggested(account).length" class="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              Regras:
              <code v-for="rule in suggested(account)" :key="rule.category + rule.pattern" class="text-zinc-300">{{ rule.category === 'account' ? 'conta' : 'rede' }} {{ rule.pattern }}</code>
              <button type="button" class="btn btn-ghost btn-sm" @click="addRules(account)">Adicionar às Permissões do projeto</button>
            </p>
          </li>
        </InlineRows>
        <ListEmpty v-else-if="editing === null" text="Nenhuma conta ainda." />
        <ListPager v-model="accountPage.page.value" :pages="accountPage.pages.value" :total="accountPage.total.value" :size="accountPage.size" />
      </template>
    </section>

    <ConfirmDialog
      :open="!!moving"
      :title="`Mover &quot;${moving?.public.envName ?? moving?.id}&quot; para Variáveis?`"
      message="Vira variável secreta do projeto (Ambiente → Variáveis) e passa a valer para TODO agente do projeto, não só para quem tinha a permissão desta conta. A conta sai."
      tone="neutral"
      action="Mover"
      :busy="busy"
      busy-label="Movendo…"
      @confirm="move"
      @cancel="moving = undefined"
    />
    <ConfirmDialog
      :open="!!removing"
      :title="`Apagar a conta &quot;${removing?.id}&quot;?`"
      message="Os agentes deixam de recebê-la na hora."
      @confirm="remove"
      @cancel="removing = undefined"
    />
  </div>
</template>

<style scoped>
@reference '../style.css';

/* O rótulo em cima do campo, como nas outras telas: sem isto cada rótulo ficava na mesma linha do campo, desalinhado. */
.field {
  @apply flex min-w-0 flex-col gap-1.5 text-sm font-medium text-zinc-300;
}
.input {
  @apply w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-normal text-zinc-100 outline-none focus:border-emerald-500/60;
}
</style>
