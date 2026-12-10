<script setup lang="ts">
  import SaveFooter from '@/components/SaveFooter.vue'
  import { useConnectionsStore } from '@/stores/connections'
import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { lite } from '@/lib/edition'
  import ConfirmDialog from '@/components/ConfirmDialog.vue'
  import HistoryPanel from '@/components/HistoryPanel.vue'
  import HistoryTabs from '@/components/HistoryTabs.vue'
  import Icon from '@/components/Icon.vue'
  import ListEmpty from '@/components/list/ListEmpty.vue'
  import ListLoading from '@/components/list/ListLoading.vue'
  import ListPane from '@/components/list/ListPane.vue'
  import ListRow from '@/components/list/ListRow.vue'
  import TagChips from '@/components/TagChips.vue'
  import TagsInput from '@/components/TagsInput.vue'
  import { countLabel, filterList, sameTags, sortByName, tagNames } from '@/lib/listFilter'
  import MasterDetail from '@/components/MasterDetail.vue'
  import McpContainerFields from '@/components/McpContainerFields.vue'
  import McpProjectReadOnly from '@/components/McpProjectReadOnly.vue'
  import McpProcessFields from '@/components/McpProcessFields.vue'
  import { ApiError } from '@/lib/api'
  import type { IRestoreResult } from '@/lib/catalogHistory'
  import { fullTime, initials } from '@/lib/format'
  import { toolsTokens, toolTokens } from '@/lib/toolTokens'
  import ListPager from '@/components/ListPager.vue'
  import { usePaged } from '@/composables/usePaged'
  import type { IMcpContainer, IMcpProcess, IMcpServer, TMcpAuth, TMcpKind, TMcpTransport } from '@/lib/types'
  import { useAuthStore } from '@/stores/auth'
  import { useMcpStore, type INewMcpServer } from '@/stores/mcp'
  import { useProjectsStore } from '@/stores/projects'
  import { useSettingsStore } from '@/stores/settings'

  /**
   * A guia MCPs: os servidores de onde os agentes tiram ferramentas. Cada agente escolhe, no formulário
   * dele, quais servidores e ferramentas usa. ⚖️ O admin gerencia todos; o membro de um projeto vê, só leitura, os
   * MCPs do projeto atual (`McpProjectReadOnly`).
   */
  const props = defineProps<{ id?: string }>()

  const route = useRoute()
  const router = useRouter()
  const auth = useAuthStore()
  const mcp = useMcpStore()
  const settings = useSettingsStore()
  const projects = useProjectsStore()
  const connections = useConnectionsStore()
  /** O MCP do próprio gateway: a URL e a credencial são do sistema, não se editam. */
  const isSelf = computed(() => selected.value?.key === 'gateway')
  /** Sem Docker neste servidor (o pod do k3s não tem): o "Contêiner isolado" não sobe. `undefined` = não se sabe. */
  const dockerDown = computed(() => {
    const docker = settings.current?.deployment?.docker
    return docker && !docker.available ? (docker.reason ?? 'o Docker não responde') : undefined
  })

  const AUTH_LABEL: Record<TMcpAuth, { label: string; hint: string }> = {
    caller: { label: 'Login de quem conversa', hint: 'O MCP recebe o login da pessoa e decide o que ela vê.' },
    header: { label: 'Chave fixa', hint: 'Uma chave só, usada por todos que falam com o agente.' },
    none: { label: 'Nenhuma', hint: 'Sem autenticação.' },
    oauth: { label: 'Conta de cada pessoa (OAuth)', hint: 'Cada pessoa conecta a própria conta (Google, por exemplo); o agente usa a conta de quem conversa.' },
  }
  /** O endereço de retorno que o provedor precisa ter cadastrado (o do servidor, quando ele já informou). */
  const callbackUri = computed(() => selected.value?.oauthRedirectUri ?? `${location.origin}/v1/oauth/callback`)
  const blankOAuth = () => ({ clientId: '', scopes: '', authorizationServer: '' })
  const TRANSPORT_LABEL: Record<TMcpTransport, string> = { auto: 'Automático', http: 'Streamable HTTP', sse: 'SSE' }

  /** Mexe nos MCPs: o admin do gateway (os globais) ou o admin do projeto atual (os dele). */
  const canManage = computed(() => auth.isAdmin || projects.manages)
  /**
   * 🔌 MCP de projeto conectado que veio da origem, na primeira atualização. Depois disso é desta máquina: liga, desliga,
   * edita e remove como o cadastrado aqui (`local`), e a atualização não o altera nem o traz de volta.
   */
  const cameFromOrigin = computed(() => (selected.value?.local ? undefined : connections.originOf(selected.value?.projectId)))
  /** 🔌 O projeto do topo é conectado e quem está na tela o administra: o MCP novo nasce nele, como "desta máquina". */
  const localHere = computed(() => !!connections.originOf(projects.current) && projects.manages)
  /** O MCP aberto é só leitura: global é do admin do gateway; o de projeto, de quem administra o projeto. */
  const locked = computed(() => !!selected.value && (selected.value.projectId ? !projects.manages : !auth.isAdmin))
  const adding = computed(() => route.name === 'mcp-new')
  /** ⚖️ A rota leva a CHAVE (`n8n`, `cliente-a.n8n`): o mesmo id pode estar em dois projetos. */
  const selected = computed(() => (props.id ? mcp.list.find((server) => server.key === props.id) : undefined))

  /** O nome do escopo: Global ou o projeto. */
  const scopeLabel = (projectId?: string) => (projectId ? (projects.list.find((project) => project.id === projectId)?.name ?? projectId) : 'Global')
  /** O filtro da lista: todos, só os globais (`''`) ou um projeto. */
  // ⚖️ Sem seletor de projeto na lista: os globais e os do projeto escolhido no topo.
  const inScope = computed(() => mcp.list.filter((server) => !server.projectId || server.projectId === projects.current))
  /** A busca e a tag do topo da lista. */
  const query = ref('')
  const tag = ref('')
  /** As tags que os MCPs já usam (as sugestões do campo). */
  const knownTags = computed(() => tagNames(mcp.list))
  const listed = computed(() =>
    sortByName(
      filterList(inScope.value, { query: query.value, tag: tag.value }, (server) => [server.id, server.name]),
      (server) => server.name,
    ),
  )
  /** O escopo escolhido na edição (`''` = global): vai com o Salvar do rodapé; muda a chave e quem pode usar. */
  const moveTo = ref('')
  const moveDirty = computed(() => !!selected.value && moveTo.value !== (selected.value.projectId ?? ''))

  const loadError = ref<string>()
  const blankContainer = (): IMcpContainer => ({ image: '', args: [], writable: [], memoryMb: 1024, cpus: 1, network: 'none', allowedHosts: [], env: [] })
  const blankProcess = (): IMcpProcess => ({ package: '', command: '', args: [], env: [], scope: 'conversation' })
  const blank = (): INewMcpServer => ({
    id: '',
    // Quem não administra o gateway só cria no projeto (o global é do admin do gateway).
    projectId: auth.isAdmin && !localHere.value ? undefined : projects.current,
    name: '',
    kind: 'process',
    container: blankContainer(),
    process: blankProcess(),
    url: '',
    transport: 'auto',
    auth: 'none',
    headerName: 'Authorization',
    identity: false,
    localFiles: false,
    oauth: blankOAuth(),
    secret: '',
    tags: [],
  })
  const KIND_LABEL: Record<TMcpKind, { label: string; hint: string }> = {
    process: { label: 'Local (npm)', hint: 'Instala o pacote npm e roda no servidor, sem isolamento.' },
    remote: { label: 'Remoto (URL)', hint: 'Um MCP que já está no ar, acessado por URL.' },
    container: { label: 'Contêiner isolado', hint: 'Roda isolado, um contêiner por conversa. Precisa de Docker.' },
  }
  /** Os tipos que se pode criar: a lite não tem o contêiner isolado. */
  const kindOptions = computed(() => (lite.value ? { process: KIND_LABEL.process, remote: KIND_LABEL.remote } : KIND_LABEL))
  /** O rascunho do contêiner na edição (a cópia do que está gravado). */
  const containerDraft = ref<IMcpContainer>(blankContainer())
  const processDraft = ref<IMcpProcess>(blankProcess())
  const installResult = ref<{ ok: boolean; version?: string; log: string }>()
  const installing = ref(false)
  const form = ref<INewMcpServer>(blank())
  // 🔌 A conexão pode chegar depois da tela: o formulário ainda em branco passa para o projeto conectado.
  watch(localHere, (here) => {
    if (here && !form.value.id && !form.value.projectId) form.value.projectId = projects.current
  })
  const formIssues = ref<Record<string, string[]>>({})
  const formError = ref<string>()

  interface IEdit {
    name: string
    url: string
    transport: TMcpTransport
    auth: TMcpAuth
    headerName: string
    identity: boolean
    localFiles: boolean
    oauth: { clientId: string; scopes: string; authorizationServer: string }
    tags: string[]
  }
  const edit = ref<IEdit>()
  const editError = ref<string>()
  /** Os problemas de campo do último 422 da edição (as tags mostram o delas junto do campo). */
  const editIssues = ref<Record<string, string[]>>({})
  const toolsError = ref<string>()
  const secret = ref('')
  const busy = ref(false)
  const testResult = ref<{ ok: boolean; tools: number; message?: string }>()
  const removing = ref<IMcpServer>()
  const removeError = ref<string>()
  /** A guia do servidor: a edição ou o histórico (`#historico` no endereço abre nele). */
  const tab = ref<'edit' | 'history'>(route.hash === '#historico' ? 'history' : 'edit')
  watch(
    () => props.id,
    () => (tab.value = route.hash === '#historico' ? 'history' : 'edit'),
  )

  /**
   * Restaurou uma versão: relê a lista e refaz os rascunhos do contêiner e do processo — os de antes são da versão
   * anterior, e "Salvar alterações" gravaria o velho por cima. Se a versão era a de antes de existir, o MCP sumiu.
   */
  async function restored(result: IRestoreResult) {
    // ⚖️ A restauração não devolve o servidor: relê a lista (de propósito).
    await mcp.load().catch((error) => (loadError.value = describe(error)))
    const server = selected.value
    if (!result.exists || !server) return void router.push('/mcp')
    edit.value = editOf(server)
    if (server.container) containerDraft.value = JSON.parse(JSON.stringify(server.container)) as IMcpContainer
    if (server.process) processDraft.value = withProcessDefaults(server.process)
  }

  onMounted(async () => {
    await projects.ensure().catch(() => undefined)
    if (canManage.value)
      await Promise.all([
        mcp.ensure().catch((error) => (loadError.value = describe(error))),
        settings.ensure().catch(() => undefined),
        projects.ensure().catch(() => undefined),
      ])
  })

  const editOf = (server: IMcpServer): IEdit => ({
    name: server.name,
    url: server.url,
    transport: server.transport,
    auth: server.auth,
    headerName: server.headerName ?? 'Authorization',
    identity: server.identity === true,
    localFiles: server.localFiles === true,
    oauth: { clientId: server.oauth?.clientId ?? '', scopes: server.oauth?.scopes ?? '', authorizationServer: server.oauth?.authorizationServer ?? '' },
    tags: [...(server.tags ?? [])],
  })

  // Ao abrir um servidor: o formulário de edição com o que está gravado, e as ferramentas dele.
  watch(
    selected,
    (server, previous) => {
      // ⛔ O membro só lê (`McpProjectReadOnly`): sem edição, e as ferramentas são do admin (a API responde 404).
      if (!server || !canManage.value) return (edit.value = undefined)
      const switched = server.key !== previous?.key
      if (switched) {
        testResult.value = undefined
        installResult.value = undefined
        editError.value = undefined
        editIssues.value = {}
        toolsError.value = undefined
        // ⛔ Segredo digitado é de UM servidor: não pode aparecer no formulário de outro.
        secret.value = ''
        mcp.ensureTools(server.key).catch((error) => (toolsError.value = describe(error)))
        moveTo.value = server.projectId ?? ''
      }
      // ⚠️ "Testar" e "Ligado" recarregam a lista e o `selected` muda de objeto: a edição não salva só é
      // sobrescrita quando o servidor é outro ou quando o formulário ainda não tinha mudança.
      if (switched || !edit.value || JSON.stringify(edit.value) === JSON.stringify(editOf(previous!))) edit.value = editOf(server)
      if (server.container && switched) containerDraft.value = JSON.parse(JSON.stringify(server.container)) as IMcpContainer
      if (server.process && switched) processDraft.value = withProcessDefaults(server.process)
    },
    { immediate: true },
  )

  const dirty = computed(() => {
    const server = selected.value
    const draft = edit.value
    if (!server || !draft) return false
    return (
      draft.name !== server.name ||
      draft.url !== server.url ||
      draft.transport !== server.transport ||
      draft.auth !== server.auth ||
      draft.identity !== (server.identity === true) ||
      draft.localFiles !== (server.localFiles === true) ||
      tagsChanged.value ||
      (draft.auth === 'header' && draft.headerName !== (server.headerName ?? 'Authorization')) ||
      (draft.auth === 'oauth' && JSON.stringify(draft.oauth) !== JSON.stringify(editOf(server).oauth))
    )
  })
  /** As tags do formulário diferem das gravadas? (vale também nos MCPs de processo e contêiner, que salvam à parte.) */
  const tagsChanged = computed(() => !!selected.value && !!edit.value && !sameTags(edit.value.tags, selected.value.tags))
  const tools = computed(() => (selected.value ? (mcp.tools[selected.value.key] ?? []) : []))
  /** As mais pesadas primeiro: é por elas que vale começar a cortar. */
  const toolsByWeight = computed(() => [...tools.value].sort((a, b) => toolTokens(b) - toolTokens(a)))
  const toolPage = usePaged(toolsByWeight)
  const pointsToSelf = (url: string) => /\/v1\/mcp\/?$/.test(url.trim())

  /** ⚠️ Todos os problemas de um 422, com o campo — inclusive de campos que não têm input na tela (senão sumiriam). */
  function issuesSummary(error: ApiError): string {
    const items = Array.isArray(error.details) ? (error.details as Array<{ field?: string; message?: string }>) : []
    const lines = items.map((item) => (item.field ? `${item.field}: ${item.message ?? 'inválido'}` : (item.message ?? 'inválido')))
    return lines.join('; ') || error.message
  }

  /** Os problemas de `container.*` por campo do contêiner (`container.image` → `image`): `fieldIssues` só guarda o 1º trecho. */
  function containerIssuesOf(error: ApiError): Record<string, string[]> {
    const issues: Record<string, string[]> = {}
    for (const item of Array.isArray(error.details) ? (error.details as Array<{ field?: string; message?: string }>) : []) {
      const [head, field] = (item.field ?? '').split('.')
      if ((head === 'container' || head === 'process') && field) (issues[field] ??= []).push(item.message ?? 'inválido')
    }
    return issues
  }

  /** O processo como a tela edita (campos opcionais vazios em vez de ausentes) e como vai no corpo. */
  const withProcessDefaults = (proc: IMcpProcess): IMcpProcess => ({ ...blankProcess(), ...(JSON.parse(JSON.stringify(proc)) as IMcpProcess) })
  const processPayload = (proc: IMcpProcess): IMcpProcess => ({ ...proc, package: proc.package?.trim() ?? '', command: proc.command?.trim() ?? '' })

  /** ⚠️ Com "Sem rede" o campo de domínios some da tela: o que sobrou digitado nele não vai no corpo. */
  const containerPayload = (container: IMcpContainer): IMcpContainer => (container.network === 'none' ? { ...container, allowedHosts: [] } : container)

  function describe(error: unknown): string {
    if (error instanceof ApiError && error.status === 422) return issuesSummary(error)
    if (error instanceof ApiError && error.code === 'mcp_server_in_use') return `${error.message}. Tire o servidor desses agentes (ou mude o projeto deles) antes.`
    return error instanceof Error ? error.message : String(error)
  }

  function slug() {
    if (form.value.id) return
    form.value.id = form.value.name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32)
  }

  async function create() {
    formIssues.value = {}
    formError.value = undefined
    try {
      const { secret: value, headerName, container, process: proc, ...rest } = form.value
      const created =
        rest.kind === 'container'
          ? await mcp.create({
              id: rest.id,
              projectId: rest.projectId,
              name: rest.name,
              tags: rest.tags,
              kind: 'container',
              container: container && containerPayload(container),
              url: '',
              transport: 'auto',
              auth: 'none',
            })
          : rest.kind === 'process'
            ? await mcp.create({
                id: rest.id,
                projectId: rest.projectId,
                name: rest.name,
                tags: rest.tags,
                kind: 'process',
                process: proc && processPayload(proc),
                url: '',
                transport: 'auto',
                auth: 'none',
              })
            : await mcp.create({
                ...rest,
                oauth: rest.auth === 'oauth' ? oauthPayload(rest.oauth) : undefined,
                ...(rest.auth === 'header' ? { headerName, secret: value?.trim() || undefined } : {}),
                ...(rest.auth === 'oauth' ? { secret: value?.trim() || undefined } : {}),
              })
      form.value = blank()
      await router.push(`/mcp/${created.key}`)
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) formIssues.value = { ...error.fieldIssues, ...containerIssuesOf(error) }
      formError.value = describe(error)
    }
  }

  async function run(work: () => Promise<void>) {
    busy.value = true
    editError.value = undefined
    editIssues.value = {}
    try {
      await work()
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) editIssues.value = error.fieldIssues
      editError.value = describe(error)
    } finally {
      busy.value = false
    }
  }

  const remotePayload = () => ({
    ...edit.value!,
    headerName: edit.value!.auth === 'header' ? edit.value!.headerName : undefined,
    oauth: edit.value!.auth === 'oauth' ? oauthPayload(edit.value!.oauth) : undefined,
  })
  /** Sem os campos vazios (o servidor descobre o que faltar). */
  function oauthPayload(oauth?: { clientId: string; scopes?: string; authorizationServer?: string }) {
    if (!oauth) return undefined
    return {
      clientId: oauth.clientId.trim(),
      ...(oauth.scopes?.trim() ? { scopes: oauth.scopes.trim() } : {}),
      ...(oauth.authorizationServer?.trim() ? { authorizationServer: oauth.authorizationServer.trim() } : {}),
    }
  }
  /** Conectar a própria conta: o servidor devolve o login do provedor, e a tela vai para ele (volta em `?oauth=`). */
  const connectAccount = () =>
    run(async () => {
      location.href = await mcp.oauthStart(selected.value!.key)
    })
  const disconnectAccount = () =>
    run(async () => {
      await mcp.oauthDisconnect(selected.value!.key)
      await mcp.load()
    })
  /** O que voltou do login (`?oauth=ok` ou `?oauth=error&message=…`). */
  const oauthNotice = computed(() =>
    route.query.oauth === 'ok' ? 'Conta conectada.' : route.query.oauth === 'error' ? `O login não foi concluído: ${String(route.query.message ?? 'sem motivo')}` : undefined,
  )
  const toggle = () =>
    run(async () => {
      await mcp.update(selected.value!.key, { enabled: !selected.value!.enabled })
    })
  const containerDirty = computed(() => !!selected.value?.container && JSON.stringify(selected.value.container) !== JSON.stringify(containerPayload(containerDraft.value)))
  const processDirty = computed(
    () => !!selected.value?.process && JSON.stringify(processPayload(withProcessDefaults(selected.value.process))) !== JSON.stringify(processPayload(processDraft.value)),
  )
  /** O Salvar do rodapé: o que o tipo do MCP grava (contêiner, processo ou remoto), e se há o que gravar. */
  const mcpDirty = computed(() => {
    const server = selected.value
    if (!server || !edit.value) return false
    if (server.kind === 'container') return containerDirty.value || edit.value.name !== server.name || tagsChanged.value
    if (server.kind === 'process') return processDirty.value || edit.value.name !== server.name || tagsChanged.value
    return dirty.value
  })
  const mcpPayload = () => {
    const kind = selected.value!.kind
    if (kind === 'container') return { name: edit.value!.name, tags: edit.value!.tags, container: containerPayload(containerDraft.value) }
    if (kind === 'process') return { name: edit.value!.name, tags: edit.value!.tags, process: processPayload(processDraft.value) }
    return remotePayload()
  }
  /**
   * Um salvar só: a configuração e o escopo trocado vão na mesma gravação.
   * ⛔ O servidor recusa (409) se algum agente perderia o MCP: a mensagem diz quem. Trocou o escopo, a chave muda e a rota vai junto.
   */
  const saveMcp = () =>
    run(async () => {
      const key = selected.value!.key
      const saved = await mcp.update(key, { ...(mcpDirty.value ? mcpPayload() : {}), ...(moveDirty.value ? { projectId: moveTo.value || null } : {}) })
      if (saved.key !== key) await router.replace(`/mcp/${saved.key}`)
    })
  const install = () =>
    run(async () => {
      installResult.value = undefined
      installing.value = true
      try {
        installResult.value = await mcp.install(selected.value!.key)
      } finally {
        installing.value = false
      }
    })
  /** O MCP pede valor ao projeto (do projeto ou secreta do projeto)? Os valores ficam em Ambiente → Variáveis. */
  const asksProject = (server: IMcpServer) => !!(server.container ?? server.process)?.projectVars?.length || !!(server.container ?? server.process)?.env.length
  const stopAll = () =>
    run(async () => {
      await mcp.stop(selected.value!.key)
    })
  const saveSecret = () =>
    run(async () => {
      await mcp.saveSecret(selected.value!.key, secret.value)
      secret.value = ''
    })
  /** O segredo que espera a confirmação de apagar. */
  const clearingSecret = ref(false)
  const clearSecret = () => {
    clearingSecret.value = false
    return run(async () => mcp.clearSecret(selected.value!.key))
  }
  const test = () =>
    run(async () => {
      testResult.value = await mcp.test(selected.value!.key, projects.current)
    })

  async function confirmRemove() {
    const target = removing.value
    if (!target) return
    removeError.value = undefined
    try {
      await mcp.remove(target.key)
      removing.value = undefined
      await router.push('/mcp')
    } catch (error) {
      removeError.value = describe(error)
    }
  }
</script>

<template>
  <McpProjectReadOnly v-if="!canManage && auth.signedIn" :id="id" />

  <div v-else-if="!canManage" class="grid h-full place-items-center p-6 text-center text-zinc-400">
    <div>
      <p class="font-medium text-zinc-200">Só quem administra este projeto cadastra os MCPs.</p>
      <RouterLink v-if="!auth.signedIn && auth.localAccounts" :to="{ path: '/login', query: { next: '/mcp' } }" class="btn btn-primary mt-3">Entrar</RouterLink>
    </div>
  </div>

  <MasterDetail v-else :open="!!id || adding" back-to="/mcp" back-label="MCPs" :title="adding ? 'Novo MCP' : selected?.name">
    <template #list>
      <ListPane
        v-model="query"
        v-model:tag="tag"
        title="MCPs"
        :count="countLabel(listed.length, inScope.length)"
        create-to="/mcp/new"
        create-title="Adicionar MCP"
        description="Servidores que dão ferramentas aos agentes. Cada agente escolhe as que usa."
        search-placeholder="Buscar MCP…"
        :searchable="!!mcp.list.length"
        :tag-items="mcp.list.length ? inScope : []"
      >
        <template #notices>
          <p class="px-4 pb-2 text-xs text-zinc-500" data-test="scope-caption">
            {{
              projects.current
                ? `Mostrando ${projects.list.find((item) => item.id === projects.current)?.name ?? projects.current} e os globais.`
                : 'Mostrando os globais (nenhum projeto escolhido no topo).'
            }}
          </p>
          <p v-if="loadError" class="px-4 pb-2 text-sm text-rose-300">{{ loadError }}</p>
        </template>
        <ListLoading v-if="!mcp.loaded && !loadError" />
        <ListEmpty v-else-if="!mcp.list.length && !loadError" text="Nenhum MCP ainda." />
        <ListEmpty v-else-if="inScope.length && !listed.length" text="Nenhum MCP com essa busca." />
        <ListRow
          v-for="server in listed"
          :key="server.key"
          :row-id="server.key"
          :to="`/mcp/${server.key}`"
          :title="server.name"
          :active="server.key === id"
          :class="{ 'opacity-60': !server.enabled }"
        >
          <template #avatar>
            <span class="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">{{ initials(server.name) }}</span>
          </template>
          <template #preview>
            {{ scopeLabel(server.projectId) }} ·
            <template v-if="server.local">desta máquina ·</template>
            <template v-else-if="connections.originOf(server.projectId)">veio da origem ·</template>
            {{
              !server.enabled
                ? 'desligado'
                : server.kind === 'container'
                  ? `contêiner · ${server.status.instances ?? 0} ativa(s)`
                  : server.kind === 'process'
                    ? `local · ${server.status.instances ?? 0} ativa(s)`
                    : server.status.connected
                      ? 'conectado'
                      : 'sem conexão'
            }}
            · {{ server.agents.length }} agente(s)
          </template>
          <template v-if="server.tags?.length" #badges><TagChips :tags="server.tags" /></template>
          <template #trailing><span class="h-2 w-2 shrink-0 rounded-full" :class="server.enabled && server.status.connected ? 'bg-success-400' : 'bg-zinc-600'" /></template>
        </ListRow>
      </ListPane>
    </template>

    <template #detail>
      <template v-if="adding">
        <h2 class="page-title mx-auto mb-4 max-w-3xl">Novo MCP</h2>
        <form class="mx-auto flex max-w-3xl flex-col gap-3" @submit.prevent="create">
          <div class="field">
            Tipo
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="(option, value) in kindOptions"
                :key="value"
                type="button"
                class="chip disabled:cursor-not-allowed disabled:opacity-40"
                :class="{ on: form.kind === value }"
                :disabled="value === 'container' && !!dockerDown && form.kind !== 'container'"
                :title="value === 'container' && dockerDown ? `Indisponível: ${dockerDown}` : undefined"
                @click="form.kind = value"
              >
                {{ option.label }}
              </button>
            </div>
            <small class="hint">{{ KIND_LABEL[form.kind].hint }}</small>
            <small v-if="dockerDown" class="hint text-amber-300/80">Contêiner indisponível: {{ dockerDown }}. Use "Local (npm)".</small>
          </div>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="field">
              Nome
              <input v-model="form.name" required class="input" placeholder="CRM interno" @blur="slug" />
              <small v-for="m in formIssues.name" :key="m" class="error">{{ m }}</small>
            </label>
            <label class="field">
              Identificador
              <input v-model="form.id" required pattern="[a-z0-9][a-z0-9-]{1,31}" class="input font-mono" placeholder="crm" />
              <small class="hint">Nome interno usado nos agentes: <code>mcp:{{ form.id || 'id' }}/…</code>. Não muda depois.</small>
              <small v-for="m in formIssues.id" :key="m" class="error">{{ m }}</small>
            </label>
            <label class="field">
              Escopo
              <select v-model="form.projectId" class="input" :disabled="lite">
                <option v-if="auth.isAdmin" :value="undefined">Global — qualquer agente</option>
                <option v-for="project in projects.list.filter((item) => item.role === 'admin' && (item.id === projects.current || item.id === form.projectId))" :key="project.id" :value="project.id">
                  Projeto {{ project.name }}{{ connections.originOf(project.id) ? ' — desta máquina' : '' }}
                </option>
              </select>
              <small v-if="connections.originOf(form.projectId)" class="hint" data-test="local-scope-hint">
                Projeto conectado: este MCP fica só nesta máquina. A origem não o recebe, e a atualização não o altera. Os agentes o usam pela guia MCPs.
              </small>
              <small v-else class="hint">
                {{
                  form.projectId
                    ? 'Só os agentes deste projeto usam; as chaves ficam com o projeto. Outro projeto pode ter um MCP com o mesmo identificador.'
                    : 'Qualquer agente usa. O identificador não pode repetir o de um MCP de projeto.'
                }}
              </small>
              <small v-for="m in formIssues.projectId" :key="m" class="error">{{ m }}</small>
            </label>
            <TagsInput v-model="form.tags" label="Tags" :suggestions="knownTags" :issues="formIssues.tags" />
            <label v-if="form.kind === 'remote'" class="field sm:col-span-2">
              URL
              <input v-model="form.url" required class="input font-mono" placeholder="https://mcp.exemplo.com/mcp" />
              <small v-for="m in formIssues.url" :key="m" class="error">{{ m }}</small>
              <small v-if="pointsToSelf(form.url)" class="text-amber-300">⚠ Este é o MCP do próprio gateway: um agente pode acabar chamando a si mesmo.</small>
            </label>
          </div>
          <McpContainerFields v-if="form.kind === 'container' && form.container" v-model="form.container" :issues="formIssues" />
          <McpProcessFields v-if="form.kind === 'process' && form.process" v-model="form.process" :issues="formIssues" />
          <p v-if="form.kind === 'process'" class="text-xs text-zinc-500">
            Depois de adicionar, clique em
            <strong>Instalar</strong>
            para baixar o pacote.
          </p>
          <div v-if="form.kind === 'remote'" class="field">
            Conexão
            <div class="flex flex-wrap gap-1.5">
              <button v-for="(label, value) in TRANSPORT_LABEL" :key="value" type="button" class="chip" :class="{ on: form.transport === value }" @click="form.transport = value">
                {{ label }}
              </button>
            </div>
          </div>
          <div v-if="form.kind === 'remote'" class="field">
            Autenticação
            <div class="flex flex-wrap gap-1.5">
              <button v-for="(option, value) in AUTH_LABEL" :key="value" type="button" class="chip" :class="{ on: form.auth === value }" @click="form.auth = value">
                {{ option.label }}
              </button>
            </div>
            <small class="hint">{{ AUTH_LABEL[form.auth].hint }}</small>
            <small v-if="form.auth === 'caller'" class="text-xs text-amber-300">⚠ O servidor passa a agir como a pessoa que conversa. Só use em servidor seu, de confiança.</small>
          </div>
          <div v-if="form.kind === 'remote' && form.auth === 'header'" class="grid gap-3 sm:grid-cols-2">
            <label class="field">
              Cabeçalho
              <input v-model="form.headerName" class="input font-mono" placeholder="Authorization" />
            </label>
            <label class="field">
              Chave
              <input v-model="form.secret" type="password" autocomplete="off" spellcheck="false" class="input font-mono" placeholder="Bearer …" />
            </label>
          </div>
          <div v-if="form.kind === 'remote' && form.auth === 'oauth' && form.oauth" class="grid gap-3 sm:grid-cols-2">
            <label class="field">
              Client ID
              <input v-model="form.oauth.clientId" required class="input font-mono" autocomplete="off" spellcheck="false" />
            </label>
            <label class="field">
              Client secret
              <input v-model="form.secret" type="password" autocomplete="off" spellcheck="false" class="input font-mono" />
            </label>
            <label class="field">
              <span>Escopos <span class="hint">(opcional)</span></span>
              <input v-model="form.oauth.scopes" class="input font-mono" placeholder="https://www.googleapis.com/auth/drive.readonly" />
            </label>
            <label class="field">
              <span>Servidor de autorização <span class="hint">(opcional)</span></span>
              <input v-model="form.oauth.authorizationServer" class="input font-mono" placeholder="https://accounts.google.com" />
              <small class="hint">Só se o MCP não publica onde é o login.</small>
            </label>
            <p class="hint sm:col-span-2">Cadastre no provedor o endereço de retorno: <code>{{ callbackUri }}</code></p>
          </div>
          <label v-if="form.kind === 'remote'" class="flex items-start gap-2 text-sm">
            <input id="mcp-new-identity" v-model="form.identity" type="checkbox" class="mt-1 accent-emerald-500" />
            <span>
              Enviar a identidade do agente
              <small class="hint block">
                Cada chamada leva o agente, a conversa e o projeto nos cabeçalhos x-gateway-agent, x-gateway-conversation e x-gateway-project. Só em servidor seu, que audita quem
                chamou.
              </small>
            </span>
          </label>
<label class="flex items-start gap-2 text-sm">
            <input id="mcp-new-local-files" v-model="form.localFiles" type="checkbox" class="mt-1 accent-emerald-500" />
            <span>
              Trocar arquivos com o agente (enviar e receber)
              <small class="hint block">
                Enviar: o gateway lê o arquivo que o agente indicar (com as permissões de leitura dele) e manda os bytes a este MCP. Receber: baixa, por link temporário https, o arquivo que o MCP entregar e grava na pasta do agente (com a permissão de escrita dele). Marque só em servidor de confiança: sem a marca, o MCP não pede nem entrega arquivo nenhum.
              </small>
            </span>
          </label>
          <p v-if="formError" class="text-sm text-rose-300">{{ formError }}</p>
          <div class="flex gap-2">
            <button type="submit" class="btn btn-primary">Adicionar</button>
            <RouterLink to="/mcp" class="btn btn-ghost">Cancelar</RouterLink>
          </div>
        </form>
      </template>

      <section v-else-if="selected && edit" :key="selected.key" class="mx-auto flex max-w-3xl flex-col gap-4">
        <div class="flex items-center gap-3">
          <span class="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-violet-500/20 text-base font-semibold text-violet-200">{{ initials(selected.name) }}</span>
          <div class="min-w-0">
            <h2 class="page-title truncate">{{ selected.name }}</h2>
            <p class="truncate font-mono text-xs text-zinc-500">mcp:{{ selected.id }}/… · {{ scopeLabel(selected.projectId) }}{{ selected.local ? ' · desta máquina' : cameFromOrigin ? ' · veio da origem' : '' }}</p>
          </div>
          <label class="ml-auto flex shrink-0 items-center gap-2 text-xs text-zinc-400">
            Ligado
            <button type="button" role="switch" :aria-checked="selected.enabled" class="switch" :class="{ on: selected.enabled }" :disabled="busy || locked" @click="toggle"><span /></button>
          </label>
        </div>

        <HistoryTabs v-model="tab" edit-label="Configuração" />
        <HistoryPanel v-if="tab === 'history'" kind="mcp" :id="selected.key" :readonly="locked" @restored="restored" />
        <template v-else>
          <p v-if="cameFromOrigin" class="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-200" data-test="origin-mcp">
            Veio da origem quando o projeto foi conectado. Agora o controle é desta máquina: ligar, desligar, editar e remover valem só aqui, e a atualização não o altera nem o traz de volta.
            Desligado, ele sai de todos os agentes desta máquina.
          </p>
          <p v-else-if="selected.local" class="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200" data-test="local-mcp">
            MCP desta máquina: a origem do projeto não o conhece, e a atualização não o altera. Aqui ele é seu para editar e remover.
          </p>
          <p v-else-if="locked" class="text-xs text-amber-300" data-test="global-readonly">Global: só o administrador do gateway altera.</p>
          <fieldset :disabled="locked" class="contents">
          <p v-if="selected.selfReference" class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            MCP do próprio gateway: o agente pode abrir conversas com outros agentes, até com ele mesmo. Dê só o necessário.
          </p>

          <template v-if="selected.kind === 'container'">
            <p v-if="dockerDown" class="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">
              Este MCP não roda neste servidor: {{ dockerDown }}. Recrie como "Local (npm)".
            </p>
            <div class="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span class="rounded-full bg-emerald-500/15 px-2 py-0.5 text-emerald-300">contêiner isolado</span>
              <span>{{ selected.status.instances ?? 0 }} em execução — uma por conversa</span>
              <button v-if="selected.status.instances" type="button" class="btn btn-danger btn-sm ml-auto" :disabled="busy" @click="stopAll">Encerrar todas</button>
            </div>
            <label class="field">
              Nome
              <input v-model="edit.name" required class="input" />
            </label>
            <TagsInput v-model="edit.tags" label="Tags" :suggestions="knownTags" :issues="editIssues.tags" />
            <McpContainerFields v-model="containerDraft" />
            <p v-if="asksProject(selected)" class="rounded-xl bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400" data-test="mcp-project-values">
              Os valores das variáveis do projeto ficam em cada projeto:
              <RouterLink to="/environment" class="text-emerald-400 underline underline-offset-2">Ambiente → Variáveis</RouterLink>. O MCP não guarda segredo.
            </p>
          </template>

          <template v-if="selected.kind === 'process'">
            <div class="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span class="rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-300">local (npm)</span>
              <span>{{ selected.status.instances ?? 0 }} em execução — {{ selected.process?.scope === 'shared' ? 'compartilhada' : 'uma por conversa' }}</span>
              <button v-if="selected.status.instances" type="button" class="btn btn-danger btn-sm ml-auto" :disabled="busy" @click="stopAll">Encerrar todas</button>
            </div>
            <label class="field">
              Nome
              <input v-model="edit.name" required class="input" />
            </label>
            <TagsInput v-model="edit.tags" label="Tags" :suggestions="knownTags" :issues="editIssues.tags" />
            <McpProcessFields v-model="processDraft" />
            <div v-if="selected.process?.package" class="flex flex-col gap-2 rounded-xl border border-zinc-800 p-3">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="section-title">Instalação</h3>
                <span class="text-xs" :class="!selected.install?.installed || selected.install.stale ? 'text-amber-300' : 'text-zinc-400'">
                  <template v-if="!selected.install?.installed">não instalado</template>
                  <template v-else-if="selected.install.stale">instalado v{{ selected.install.version }} — o pacote mudou, reinstale</template>
                  <template v-else>
                    v{{ selected.install.version }}
                    <template v-if="selected.install.installedAt">· {{ fullTime(selected.install.installedAt) }}</template>
                  </template>
                </span>
                <button type="button" :disabled="busy || processDirty" class="btn btn-primary btn-sm ml-auto" @click="install">
                  {{ installing ? 'Instalando…' : selected.install?.installed ? 'Reinstalar' : 'Instalar' }}
                </button>
              </div>
              <small v-if="processDirty" class="text-xs text-zinc-500">Salve as alterações antes de instalar.</small>
              <p v-if="installResult" class="text-sm" :class="installResult.ok ? 'text-success-300' : 'text-rose-300'">
                {{ installResult.ok ? `✓ Instalado v${installResult.version}.` : '✕ A instalação falhou. A versão anterior continua.' }}
              </p>
              <pre
                v-if="installResult && !installResult.ok && installResult.log"
                class="max-h-48 overflow-auto rounded-lg bg-zinc-950 p-2 text-[11px] whitespace-pre-wrap text-zinc-400"
                >{{ installResult.log }}</pre>
            </div>
            <p v-if="asksProject(selected)" class="rounded-xl bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400" data-test="mcp-project-values">
              Os valores das variáveis do projeto ficam em cada projeto:
              <RouterLink to="/environment" class="text-emerald-400 underline underline-offset-2">Ambiente → Variáveis</RouterLink>. O MCP não guarda segredo.
            </p>
          </template>

          <form v-if="selected.kind === 'remote'" class="flex flex-col gap-3" @submit.prevent="saveMcp">
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="field">
                Nome
                <input v-model="edit.name" required class="input" />
              </label>
              <label class="field">
                URL
                <input v-model="edit.url" required :readonly="isSelf" class="input font-mono read-only:opacity-60" />
              </label>
              <TagsInput v-model="edit.tags" label="Tags" :suggestions="knownTags" :issues="editIssues.tags" class="sm:col-span-2" />
            </div>
            <div class="field">
              Conexão
              <div class="flex flex-wrap gap-1.5">
                <button v-for="(label, value) in TRANSPORT_LABEL" :key="value" type="button" class="chip" :class="{ on: edit.transport === value }" @click="edit.transport = value">
                  {{ label }}
                </button>
              </div>
            </div>
            <div class="field">
              Autenticação
              <div class="flex flex-wrap gap-1.5">
                <button
                  v-for="(option, value) in AUTH_LABEL"
                  :key="value"
                  type="button"
                  class="chip disabled:cursor-not-allowed disabled:opacity-40"
                  :class="{ on: edit.auth === value }"
                  :disabled="isSelf && edit.auth !== value"
                  @click="edit.auth = value"
                >
                  {{ option.label }}
                </button>
              </div>
              <small class="hint">{{ AUTH_LABEL[edit.auth].hint }}</small>
              <small v-if="isSelf" class="hint">Fixo neste MCP: ele sempre usa o login de quem conversa.</small>
              <small v-if="edit.auth === 'caller' && !isSelf" class="text-xs text-amber-300">
                ⚠ O servidor passa a agir como a pessoa que conversa. Só use em servidor seu, de confiança.
              </small>
            </div>
            <label v-if="edit.auth === 'header'" class="field sm:w-1/2">
              Cabeçalho
              <input v-model="edit.headerName" class="input font-mono" />
            </label>
            <div v-if="edit.auth === 'oauth'" class="grid gap-3 sm:grid-cols-2">
              <label class="field">
                Client ID
                <input v-model="edit.oauth.clientId" class="input font-mono" autocomplete="off" spellcheck="false" />
              </label>
              <label class="field">
                <span>Escopos <span class="hint">(opcional)</span></span>
                <input v-model="edit.oauth.scopes" class="input font-mono" />
              </label>
              <label class="field">
                <span>Servidor de autorização <span class="hint">(opcional)</span></span>
                <input v-model="edit.oauth.authorizationServer" class="input font-mono" />
              </label>
            </div>
            <label v-if="selected.kind === 'remote' || !selected.kind" class="flex items-start gap-2 text-sm">
              <input id="mcp-edit-identity" v-model="edit.identity" type="checkbox" class="mt-1 accent-emerald-500" />
              <span>
                Enviar a identidade do agente
                <small class="hint block">Cada chamada leva o agente, a conversa e o projeto nos cabeçalhos x-gateway-agent, x-gateway-conversation e x-gateway-project.</small>
              </span>
            </label>
            <label class="flex items-start gap-2 text-sm">
              <input id="mcp-edit-local-files" v-model="edit.localFiles" type="checkbox" class="mt-1 accent-emerald-500" />
              <span>
                Trocar arquivos com o agente (enviar e receber)
                <small class="hint block">
                  Enviar: o gateway lê o arquivo que o agente indicar (com as permissões de leitura dele) e manda os bytes a este MCP. Receber: baixa, por link temporário https, o arquivo que o MCP entregar e grava na pasta do agente (com a permissão de escrita dele). Marque só em servidor de confiança: sem a marca, o MCP não pede nem entrega arquivo nenhum.
                </small>
              </span>
            </label>
          </form>

          <div v-if="selected.auth === 'oauth'" class="flex flex-col gap-2 rounded-xl border border-zinc-800 p-3">
            <p class="text-sm" :class="selected.oauthConnected ? 'text-success-300' : 'text-zinc-300'">
              {{ selected.oauthConnected ? '✓ Sua conta está conectada.' : 'Sua conta não está conectada: as ferramentas deste MCP não funcionam nas suas conversas até você conectar.' }}
            </p>
            <div class="flex flex-wrap gap-2">
              <button v-if="!selected.oauthConnected" type="button" class="btn btn-primary" :disabled="busy || !selected.enabled" @click="connectAccount">Conectar minha conta</button>
              <button v-else type="button" class="btn btn-secondary" :disabled="busy" @click="disconnectAccount">Desconectar</button>
            </div>
            <p v-if="!locked" class="hint">Endereço de retorno a cadastrar no provedor: <code>{{ callbackUri }}</code></p>
          </div>
          <p v-if="oauthNotice" class="text-sm" :class="route.query.oauth === 'ok' ? 'text-success-300' : 'text-rose-300'">{{ oauthNotice }}</p>

          <div v-if="selected.kind === 'remote' && (selected.auth === 'header' || selected.auth === 'oauth')" class="flex flex-col gap-2 rounded-xl border border-zinc-800 p-3">
            <p class="text-xs" :class="selected.secret.configured ? 'text-zinc-400' : 'text-amber-300'">
              <template v-if="selected.secret.configured">
                Chave salva · termina em …{{ selected.secret.last4 }}
                <template v-if="selected.secret.updatedAt">· {{ fullTime(selected.secret.updatedAt) }}</template>
              </template>
              <template v-else>{{ selected.auth === 'oauth' ? 'Sem client secret salvo (o provedor pode exigir).' : 'Sem chave salva: nada é enviado.' }}</template>
            </p>
            <form class="flex flex-wrap items-center gap-2" @submit.prevent="saveSecret">
              <input
                v-model="secret"
                type="password"
                autocomplete="off"
                spellcheck="false"
                :placeholder="selected.auth === 'oauth' ? 'Colar o client secret' : selected.secret.configured ? 'Colar nova chave para trocar' : 'Colar a chave'"
                class="input min-w-0 flex-1 font-mono text-sm"
              />
              <button type="submit" :disabled="busy || !secret.trim()" class="btn btn-secondary">Salvar segredo</button>
              <button v-if="selected.secret.configured" type="button" class="btn btn-danger" @click="clearingSecret = true">Apagar</button>
            </form>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <button type="button" :disabled="busy || !selected.enabled" class="btn btn-secondary" @click="test">Testar conexão</button>
            <span v-if="testResult" class="text-sm" :class="testResult.ok ? 'text-success-300' : 'text-rose-300'">
              {{ testResult.ok ? `✓ Conectado — ${testResult.tools} ferramenta(s).` : `✕ ${testResult.message}` }}
            </span>
            <span v-else-if="selected.status.lastError" class="text-xs text-rose-300">Último erro: {{ selected.status.lastError }}</span>
          </div>
          <p v-if="editError" class="text-sm text-rose-300">{{ editError }}</p>

          <div class="border-t border-zinc-800/80 pt-4">
            <h3 class="mb-1 text-sm font-medium text-zinc-200">
              Ferramentas
              <span class="text-xs font-normal text-zinc-500">
                {{ tools.length }}
                <template v-if="tools.length">· ≈ {{ toolsTokens(tools).toLocaleString('pt-BR') }} tokens no total</template>
              </span>
            </h3>
            <p v-if="tools.length" class="mb-2 text-xs text-zinc-500">Cada ferramenta ocupa espaço na conversa do agente, mesmo sem uso. Dê só as necessárias.</p>
            <ul v-if="tools.length" class="divide-y divide-zinc-800 rounded-xl border border-zinc-800">
              <li v-for="tool in toolPage.items.value" :key="tool.name" class="flex items-start gap-3 px-3 py-2">
                <div class="min-w-0 flex-1">
                  <div class="font-mono text-[13px] text-zinc-200">{{ tool.name }}</div>
                  <div v-if="tool.description" class="text-xs text-zinc-500">{{ tool.description }}</div>
                </div>
                <span class="shrink-0 text-xs text-zinc-500 tabular-nums">≈ {{ toolTokens(tool).toLocaleString('pt-BR') }} tokens</span>
              </li>
            </ul>
            <p v-else-if="toolsError" class="text-xs text-rose-300">{{ toolsError }}</p>
            <p v-else class="text-xs text-zinc-500">
              {{ selected.enabled ? 'Nenhuma ferramenta listada (servidor fora do ar, ou sem ferramentas).' : 'Ligue o servidor para listar as ferramentas.' }}
            </p>
            <ListPager v-model="toolPage.page.value" :pages="toolPage.pages.value" :total="toolPage.total.value" :size="toolPage.size" />
          </div>

          <div v-if="!isSelf && projects.list.length" class="flex flex-col gap-2 rounded-xl border border-zinc-800 p-3">
            <label class="field">
              Escopo
              <div class="flex flex-wrap items-center gap-2">
                <select v-model="moveTo" class="input sm:w-1/2" :disabled="lite">
                  <option value="" :disabled="!auth.isAdmin">Global — qualquer agente</option>
                  <option v-for="project in projects.list.filter((item) => item.id === projects.current || item.id === selected?.projectId)" :key="project.id" :value="project.id">
                    Projeto {{ project.name }}{{ connections.originOf(project.id) ? ' — desta máquina' : '' }}
                  </option>
                </select>
              </div>
              <small class="hint">
                Trocar o escopo vale ao salvar, e leva junto a chave e as variáveis. ⛔ Recusado se algum agente ficaria sem o MCP — tire dele antes.
              </small>
              <small v-if="editError && moveDirty" class="error">{{ editError }}</small>
            </label>
          </div>

          <div class="flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
            <span>Agentes:</span>
            <RouterLink v-for="agent in selected.agents" :key="agent.id" :to="`/agents/${agent.id}`" class="btn btn-secondary btn-sm">{{ agent.name }}</RouterLink>
            <span v-if="!selected.agents.length">nenhum ainda — escolha as ferramentas no formulário do agente</span>
            <button type="button" class="btn btn-danger btn-sm ml-auto" @click="((removing = selected), (removeError = undefined))">Apagar MCP</button>
          </div>
          <!-- Um salvar só por tela: a configuração do MCP (o tipo dele decide o que grava). Os segredos gravam na hora, acima. -->
          </fieldset>
          <SaveFooter v-if="!locked" label="Salvar MCP" :busy="busy" :disabled="!mcpDirty && !moveDirty" :pending="mcpDirty || moveDirty" @save="saveMcp">
            <span v-if="(mcpDirty || moveDirty) && selected.kind === 'process'" class="text-xs text-zinc-500">As execuções em andamento serão encerradas.</span>
          </SaveFooter>
        </template>
      </section>
      <div v-else class="grid h-full place-items-center text-zinc-500">Escolha um MCP ou adicione um novo.</div>

      <ConfirmDialog
        :open="clearingSecret"
        :title="`Apagar o segredo de &quot;${selected?.name ?? ''}&quot;?`"
        message="O MCP perde a chave guardada e deixa de se autenticar."
        action="Apagar"
        @confirm="clearSecret"
        @cancel="clearingSecret = false"
      />

      <ConfirmDialog
        :open="!!removing"
        :title="`Apagar o MCP &quot;${removing?.name ?? ''}&quot;?`"
        :message="removeError ?? 'O servidor e a chave dele serão apagados. Não dá se algum agente ainda o usa.'"
        action="Apagar"
        @confirm="confirmRemove"
        @cancel="removing = undefined"
      />
    </template>
  </MasterDetail>
</template>

<style scoped>
  @reference '../style.css';

  .field {
    @apply flex min-w-0 flex-col gap-1.5 text-sm font-medium text-zinc-300;
  }
  .input {
    @apply rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-normal text-zinc-100 outline-none focus:border-emerald-500/60;
  }
  .hint {
    @apply text-xs font-normal text-zinc-500;
  }
  .error {
    @apply text-xs font-normal text-rose-300;
  }
  .switch {
    @apply relative h-6 w-11 rounded-full bg-zinc-700 transition-colors disabled:opacity-40;
  }
  .switch span {
    @apply absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white transition-transform;
  }
  .switch.on {
    @apply bg-emerald-500;
  }
  .switch.on span {
    @apply translate-x-5;
  }
</style>
