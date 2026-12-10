<script setup lang="ts">
  import ConfirmDialog from '@/components/ConfirmDialog.vue'
  import SaveFooter from '@/components/SaveFooter.vue'
  import GatewayReachSetting from '@/components/GatewayReachSetting.vue'
  import ReplyLanguageSetting from '@/components/ReplyLanguageSetting.vue'
  import MachineAgentsSetting from '@/components/MachineAgentsSetting.vue'
  import PushSetting from '@/components/PushSetting.vue'
  import IconButton from '@/components/ui/IconButton.vue'
  import SettingsTabs, { type TSettingsTab } from '@/components/SettingsTabs.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useConfirm } from '@/composables/useConfirm'
  import { api, ApiError } from '@/lib/api'
  import { accountVoiceOptions, type IAccountVoice, speechEngineOf, speechModelsFor } from '@/lib/speechCatalog'
  import { lite } from '@/lib/edition'
  import type { IProviderStatus, TAudience, TLimitName } from '@/lib/types'
  import { useAgentsStore } from '@/stores/agents'
  import { useAuthStore } from '@/stores/auth'
  import { useProvidersStore } from '@/stores/providers'
  import { useSettingsStore } from '@/stores/settings'
  import { useProtocolsStore } from '@/stores/protocols'

  const auth = useAuthStore()
  const agents = useAgentsStore()
  const settings = useSettingsStore()
  const providers = useProvidersStore()
  const protocols = useProtocolsStore()
  const route = useRoute()
  const router = useRouter()

  /** As guias da tela; a lite não tem Modelos nem Implantação. A guia mora no endereço (`#limits`) para abrir direto nela. */
  const TABS: Array<{ id: TSettingsTab; label: string; full?: boolean }> = [
    { id: 'general', label: 'Geral' },
    { id: 'models', label: 'Modelos', full: true },
    { id: 'limits', label: 'Limites' },
    { id: 'machine', label: 'Máquina' },
    { id: 'notices', label: 'Avisos' },
    { id: 'deployment', label: 'Implantação', full: true },
  ]
  const tabs = computed(() => TABS.filter((item) => !(lite.value && item.full)))
  const tab = computed<TSettingsTab>({
    get: () => tabs.value.find((item) => `#${item.id}` === route.hash)?.id ?? 'general',
    set: (id) => void router.replace({ hash: id === 'general' ? '' : `#${id}` }),
  })
  /** As guias que o "Salvar configurações" grava; Máquina e Avisos salvam por conta própria, Implantação é só leitura. */
  const saves = computed(() => ['general', 'models', 'limits'].includes(tab.value))

  /** A configuração do SISTEMA (só admin). O que é da pessoa — conta, senha, tokens — mora em Perfil. */
  const audience = ref<TAudience>('all')
  /** 🔐 Os papéis de "Restrito" em edição (vazio = vale o padrão do servidor) e o que a pessoa está digitando. */
  const audienceRoles = ref<string[]>([])
  const roleDraft = ref('')
  const roleError = ref('')
  const { dialog: confirmDialog, ask, answer } = useConfirm()
  const ROLE_PATTERN = /^[a-z0-9_.:-]{1,64}$/
  const ROLES_MAX = 20
  const agentId = ref('')
  const model = ref('')
  /** `provider::modelo` — o classificador é um modelo ATIVADO de um provider, escolhido numa lista. */
  const classifier = ref('')
  const classifyTurns = ref(false)
  const suggester = ref('')
  /** 🖼️ O modelo de imagem (`provider::modelo`; vazio = sem imagem). */
  const imager = ref('')
  /** 🔊 A voz: o provider (protocolo OpenAI, com chave), o modelo (texto livre) e a voz padrão. Vazio = sem voz. */
  const speechProvider = ref('')
  const speechModel = ref('')
  const speechVoice = ref('')
  /** `provider::modelo` do construtor de skills e commands — vazio = o do Atlas. Lane agent: assinatura serve. */
  const builder = ref('')
  const saved = ref<string>()
  const failure = ref<string>()
  /** Os problemas de um 422, campo a campo — mostrados junto do Salvar. */
  const issues = ref<Array<{ field: string; message: string }>>([])
  /** O grupo de modelos padrão, em edição (vazio = nenhum). Os grupos em si moram em `/model-groups`. */
  const defaultGroup = ref('')
  /** Os limites em edição; vazio = volta ao padrão do `.env` (vai como `null`). */
  const limitDrafts = ref<Partial<Record<TLimitName, number | ''>>>({})

  const LIMITS: Array<{ name: TLimitName; label: string }> = [
    { name: 'maxToolTurns', label: 'Passos de ferramenta por mensagem' },
    { name: 'maxOutputTokens', label: 'Tamanho máximo da resposta (tokens)' },
    { name: 'delegationMaxDepth', label: 'Níveis de delegação entre agentes' },
    { name: 'bashTimeoutMs', label: 'Tempo limite do terminal (ms)' },
    { name: 'bashMaxOutputChars', label: 'Saída máxima do terminal (caracteres)' },
    { name: 'sessionsPerOwner', label: 'Conversas simultâneas por pessoa' },
    { name: 'streamsPerOwner', label: 'Respostas simultâneas por pessoa' },
    { name: 'compactAtPercent', label: 'Compactar o contexto em (% da janela)' },
    { name: 'loopRefuseAt', label: 'Laço: recusa a chamada repetida na vez' },
    { name: 'loopStopAt', label: 'Laço: para o turno na chamada repetida' },
    { name: 'loopMaxErrors', label: 'Laço: para o turno com erros seguidos' },
    { name: 'monthlyCostCapUsd', label: 'Teto do mês do gateway (US$)' },
    { name: 'userMonthlyCostCapUsd', label: 'Teto do mês por pessoa (US$)' },
    { name: 'monthlyTokenCap', label: 'Teto do mês do gateway (tokens)' },
    { name: 'userMonthlyTokenCap', label: 'Teto do mês por pessoa (tokens)' },
  ]

  const DEPLOYMENT: Array<{ key: 'localToolsEnabled' | 'allowAnonymous'; label: string }> = [
    { key: 'allowAnonymous', label: 'Permite uso sem login' },
    { key: 'localToolsEnabled', label: 'Ferramentas locais no servidor' },
  ]

  /** Booleano vira sim/não; texto (lista do `.env`) aparece como veio; ausente é "—". */
  function deploymentValue(value: boolean | string | undefined): string {
    if (typeof value === 'boolean') return value ? 'sim' : 'não'
    return value || '—'
  }

  const AUDIENCE: Array<{ value: TAudience; label: string; hint: string }> = [
    { value: 'all', label: 'Aberto', hint: 'Qualquer pessoa que o gateway deixa entrar.' },
    { value: 'restricted', label: 'Restrito', hint: 'Só quem entrou com login e tem um dos papéis abaixo.' },
    { value: 'off', label: 'Desligado', hint: 'Ninguém abre conversa nova, nem administrador. As em andamento terminam a mensagem atual.' },
  ]

  const envRoles = computed(() => settings.current?.audienceInEffect?.envRoles ?? ['admin'])
  const deniedRoles = computed(() => settings.current?.audienceInEffect?.deniedRoles ?? [])

  /** Papel novo: minúsculas, `[a-z0-9_.:-]`, até 64 caracteres, até 20 na lista. Vírgula ou espaço separam vários de uma vez. */
  function addRoles() {
    roleError.value = ''
    const typed = roleDraft.value.split(/[\s,]+/).filter(Boolean)
    for (const role of typed) {
      if (!ROLE_PATTERN.test(role)) {
        roleError.value = `Papel inválido: "${role}". Use minúsculas, números e . _ : - (até 64 caracteres).`
        return
      }
    }
    const next = [...new Set([...audienceRoles.value, ...typed])]
    if (next.length > ROLES_MAX) {
      roleError.value = `No máximo ${ROLES_MAX} papéis.`
      return
    }
    audienceRoles.value = next
    roleDraft.value = ''
  }

  function removeRole(role: string) {
    audienceRoles.value = audienceRoles.value.filter((item) => item !== role)
  }

  const agent = computed(() => agents.byId.get(agentId.value || settings.current?.defaults?.agentId || ''))

  /** ⚠️ Valor salvo que não casa com nenhuma opção (agente apagado ou subagente, modelo que o agente não oferece): a opção explícita evita o campo em branco. */
  const agentMissing = computed(() => !!agentId.value && !agents.conversable.some((option) => option.id === agentId.value))
  const modelMissing = computed(() => !!model.value && !(agent.value?.providers ?? []).some((provider) => provider.models.some((option) => `${provider.id}|${option}` === model.value)))

  onMounted(async () => {
    if (!auth.isAdmin) return
    void agents.ensure().catch(() => undefined)
    void providers.ensure().catch(() => undefined)
    await settings.ensure().catch((error) => (failure.value = String(error)))
  })

  /** Os providers ligados que rodam (assinatura, ou com chave): os modelos deles vêm da store, lidos uma vez cada. */
  const runnableProviders = computed(() => providers.list.filter((provider) => provider.enabled && (provider.subscription || provider.credential.configured)))
  watch(
    () => runnableProviders.value.map((provider) => provider.id),
    (ids) => ids.forEach((id) => void providers.models(id).catch(() => undefined)),
    { immediate: true },
  )
  /** Os modelos ativados de um provider. `image`: só os que geram imagem; sem ele, só os que conversam (fora os "só imagem"). */
  const enabledModels = (provider: IProviderStatus, image = false) =>
    (providers.catalogs.get(provider.id) ?? [])
      .filter((model) => model.enabled && (image ? model.image?.output : !model.image?.only))
      .map((model) => ({ value: `${provider.id}::${model.modelId}`, provider: provider.id, model: model.modelId }))
  /** Os modelos ativados de cada provider ligado e com chave de API — a lista do classificador (assinatura não classifica). */
  const classifierOptions = computed(() => runnableProviders.value.filter((provider) => !provider.subscription).flatMap((provider) => enabledModels(provider)))
  /** O construtor roda na lane agent: a assinatura serve. */
  /** 🖼️ Imagem: só OpenAI e Google, com chave de API (assinatura não gera por aqui), e só os modelos que geram imagem. */
  const imageOptions = computed(() =>
    runnableProviders.value
      .filter((provider) => !provider.subscription && (provider.protocol === 'openai' || provider.protocol === 'google'))
      .flatMap((provider) => enabledModels(provider, true)),
  )
  const speechProviders = computed(() => runnableProviders.value.filter((provider) => !provider.subscription && provider.protocol === 'openai'))
  /** 🔊 Modelo e voz em LISTA: os conhecidos do motor e os de voz do catálogo; "Outro…" abre o campo para um id qualquer. */
  const OTHER = '__other__'
  const speechEngine = computed(() => speechEngineOf(providers.list.find((provider) => provider.id === speechProvider.value)?.baseUrl))
  const speechModelOptions = computed(() =>
    speechProvider.value ? speechModelsFor(speechEngine.value, (providers.catalogs.get(speechProvider.value) ?? []).filter((model) => model.enabled)) : [],
  )
  /** 🎙️ As vozes da conta do provider (DashScope), lidas de `GET /providers/:id/voices` ao escolher o provider; falha = nenhuma. */
  const accountVoices = ref<IAccountVoice[]>([])
  watch(
    speechProvider,
    async (id) => {
      accountVoices.value = []
      if (!id) return
      const loaded = await api<{ voices?: IAccountVoice[] }>(`/providers/${encodeURIComponent(id)}/voices`).catch(() => undefined)
      if (speechProvider.value === id) accountVoices.value = loaded?.voices ?? []
    },
    { immediate: true },
  )
  const knownVoices = computed(() => speechModelOptions.value.find((model) => model.id === speechModel.value)?.voices ?? [])
  const speechVoiceOptions = computed(() => [...knownVoices.value, ...accountVoiceOptions(accountVoices.value, speechModel.value)])
  const typingModel = ref(false)
  const typingVoice = ref(false)
  const speechModelPick = computed({
    get: () => (typingModel.value ? OTHER : speechModel.value),
    set: (value: string) => {
      typingModel.value = value === OTHER
      if (value !== OTHER) speechModel.value = value
      // Trocou o modelo: a voz de outro modelo não serve; vale a primeira da lista (a recomendada).
      if (value !== OTHER && !speechVoiceOptions.value.some((voice) => voice.id === speechVoice.value)) speechVoice.value = knownVoices.value[0]?.id ?? ''
    },
  })
  const speechVoicePick = computed({
    get: () => (typingVoice.value ? OTHER : speechVoice.value),
    set: (value: string) => {
      typingVoice.value = value === OTHER
      if (value !== OTHER) speechVoice.value = value
    },
  })
  const builderOptions = computed(() => runnableProviders.value.flatMap((provider) => enabledModels(provider)))

  watch(
    () => settings.current,
    (current) => {
      if (!current) return
      audience.value = current.audience
      audienceRoles.value = [...(current.audienceRoles ?? [])]
      agentId.value = current.agentId ?? ''
      // Provider e modelo num valor só (`provider|modelo`); gravado antes do provider, só o modelo — no primeiro provider que o oferece.
      model.value = current.model ? `${current.provider ?? providerOfModel(current.model)}|${current.model}` : ''
      classifier.value = current.classifierModel ? `${current.classifierProvider ?? ''}::${current.classifierModel}` : ''
      classifyTurns.value = current.classifyTurns ?? false
      suggester.value = current.suggestModel ? `${current.suggestProvider ?? ''}::${current.suggestModel}` : ''
      imager.value = current.imageModel ? `${current.imageProvider ?? ''}::${current.imageModel}` : ''
      speechProvider.value = current.speechProvider ?? ''
      speechModel.value = current.speechModel ?? ''
      speechVoice.value = current.speechVoice ?? ''
      builder.value = current.builderModel ? `${current.builderProvider ?? ''}::${current.builderModel}` : ''
      defaultGroup.value = current.defaultModelGroup ?? ''
      limitDrafts.value = Object.fromEntries(LIMITS.map(({ name }) => [name, current.limits?.[name] ?? ''])) as Partial<Record<TLimitName, number | ''>>
    },
    { immediate: true },
  )

  /** O provider do agente escolhido que oferece este modelo (configuração gravada antes de haver provider). */
  function providerOfModel(id: string): string {
    return agent.value?.providers.find((provider) => provider.models.includes(id))?.id ?? ''
  }

  /** ⚠️ O modelo é do agente: trocar o agente larga o modelo (volta a "Padrão do agente") em vez de mandar um que ele não tem. */
  function onAgentChange() {
    model.value = ''
  }

  async function saveSettings() {
    saved.value = undefined
    failure.value = undefined
    issues.value = []
    // O que ficou digitado e não virou chip entra antes de gravar, em vez de se perder em silêncio.
    if (roleDraft.value.trim()) {
      addRoles()
      if (roleError.value) return
    }
    if (audience.value === 'off' && settings.current?.audience !== 'off') {
      const confirmed = await ask({
        title: 'Desligar novas conversas?',
        message: 'Ninguém abre conversa nova, nem administrador. As em andamento terminam a mensagem atual.',
        action: 'Desligar',
        tone: 'neutral',
      })
      if (!confirmed) return
    }
    try {
      // Vazio vira `null`: volta ao padrão em vez de gravar texto em branco.
      const [classifierProvider, classifierModel] = classifier.value ? classifier.value.split('::') : ['', '']
      const [builderProvider, builderModel] = builder.value ? builder.value.split('::') : ['', '']
      const [suggestProvider, suggestModel] = suggester.value ? suggester.value.split('::') : ['', '']
      const [imageProvider, imageModel] = imager.value ? imager.value.split('::') : ['', '']
      await settings.save({
        audience: audience.value,
        // Vazio = `null`: volta ao padrão do servidor (`AUDIENCE_ROLES`).
        audienceRoles: audienceRoles.value.length ? audienceRoles.value : null,
        agentId: agentId.value || null,
        provider: model.value ? model.value.slice(0, model.value.indexOf('|')) : null,
        model: model.value ? model.value.slice(model.value.indexOf('|') + 1) : null,
        classifierModel: classifierModel || null,
        classifierProvider: classifierProvider || null,
        classifyTurns: classifyTurns.value,
        suggestProvider: suggestProvider || null,
        suggestModel: suggestModel || null,
        imageProvider: imageProvider || null,
        imageModel: imageModel || null,
        speechProvider: speechProvider.value || null,
        speechModel: speechModel.value.trim() || null,
        speechVoice: speechVoice.value.trim() || null,
        builderProvider: builderProvider || null,
        builderModel: builderModel || null,
        // A sequência padrão vai junto (um salvar só por tela); "Nenhum" = `null` desliga a troca dos agentes sem sequência.
        defaultModelGroup: defaultGroup.value || null,
        // Vazio = `null`: o limite volta ao padrão do `.env`.
        limits: Object.fromEntries(
          LIMITS.map(({ name }) => [name, limitDrafts.value[name] === '' || limitDrafts.value[name] === undefined ? null : Number(limitDrafts.value[name])]),
        ),
      })
      saved.value = 'Configuração salva. Vale para as próximas conversas.'
    } catch (error) {
      if (error instanceof ApiError && Array.isArray(error.details) && error.details.length) {
        issues.value = (error.details as Array<{ field?: string; message?: string }>).map((item) => ({ field: item.field ?? '', message: item.message ?? 'inválido' }))
        failure.value = 'Não salvou: corrija o que está abaixo.'
      } else failure.value = error instanceof Error ? error.message : String(error)
    }
  }
</script>

<template>
  <div class="h-full overflow-y-auto px-4 py-6">
    <div class="mx-auto flex max-w-2xl flex-col gap-6">
      <h1 class="text-xl font-semibold">Configuração</h1>

      <template v-if="auth.isAdmin && settings.current">
        <SettingsTabs v-model="tab" :items="tabs" />

        <section v-show="tab === 'general'" class="card gap-4">
          <h2 class="card-title">Operação do gateway</h2>
          <fieldset class="flex flex-col gap-2">
            <legend class="mb-2 text-sm text-zinc-300">Quem pode abrir conversa</legend>
            <label
              v-for="option in AUDIENCE"
              :key="option.value"
              class="flex cursor-pointer items-start gap-3 rounded-xl border p-3"
              :class="audience === option.value ? (option.value === 'off' ? 'border-rose-500/50 bg-rose-500/10' : 'border-emerald-500/50 bg-emerald-500/10') : 'border-zinc-800'"
            >
              <input v-model="audience" type="radio" name="audience" :value="option.value" class="mt-1 accent-emerald-500" />
              <span>
                <span class="block text-sm font-medium">{{ option.label }}</span>
                <span class="block text-xs text-zinc-400">{{ option.hint }}</span>
              </span>
            </label>
            <div v-if="audience === 'restricted'" class="flex flex-col gap-2 rounded-xl border border-zinc-800 p-3" data-test="audience-roles">
              <span class="text-sm text-zinc-300">Papéis que podem abrir conversa</span>
              <ul v-if="audienceRoles.length" class="flex flex-wrap gap-2">
                <li v-for="role in audienceRoles" :key="role" class="chip on font-mono" data-test="audience-role">
                  {{ role }}
                  <IconButton :label="`Remover o papel ${role}`" size="sm" class="-mr-2 text-emerald-200 hover:bg-emerald-500/20" @click="removeRole(role)">×</IconButton>
                </li>
              </ul>
              <p v-else class="text-xs text-zinc-400">
                Padrão do servidor: <span class="font-mono">{{ envRoles.join(', ') }}</span>
              </p>
              <div class="flex gap-2">
                <input
                  v-model="roleDraft"
                  class="input min-w-0 flex-1 font-mono"
                  placeholder="member"
                  aria-label="Novo papel"
                  data-test="audience-role-input"
                  @keydown.enter.prevent="addRoles"
                />
                <button type="button" class="btn btn-secondary" data-test="audience-role-add" @click="addRoles">Adicionar</button>
              </div>
              <p v-if="roleError" class="text-xs text-rose-300">{{ roleError }}</p>
              <p class="text-xs text-zinc-500">
                O papel vem do token de quem entra. Com a lista vazia vale o padrão do servidor. Salve para valer.
              </p>
              <p v-if="deniedRoles.length" class="text-xs text-zinc-400" data-test="denied-roles">
                Sempre negados, em qualquer opção (definidos no servidor):
                <span class="font-mono">{{ deniedRoles.join(', ') }}</span>
              </p>
            </div>
          </fieldset>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
              Agente padrão
              <select v-model="agentId" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9" @change="onAgentChange">
                <option value="">Padrão ({{ settings.current.defaults?.agentId ?? 'nenhum agente ativo' }})</option>
                <option v-if="agentMissing" :value="agentId" disabled>Não encontrado ({{ agentId }})</option>
                <!-- Inativo aparece, mas não se escolhe: o servidor recusaria, e o motivo diz o que resolver. -->
                <option v-for="option in agents.conversable" :key="option.id" :value="option.id" :disabled="!!option.unavailable">
                  {{ option.name }}{{ option.unavailable ? ` (${option.unavailable.label})` : '' }}
                </option>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
              Modelo padrão
              <select v-model="model" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9">
                <option value="">Padrão do agente</option>
                <option v-if="modelMissing" :value="model" disabled>Não encontrado ({{ model.slice(model.indexOf('|') + 1) }})</option>
                <optgroup v-for="provider in agent?.providers ?? []" :key="provider.id" :label="provider.name">
                  <option v-for="option in provider.models" :key="option" :value="`${provider.id}|${option}`" :disabled="!!provider.unavailable">
                    {{ option }}{{ provider.unavailable ? ` (${provider.unavailable.label})` : '' }}
                  </option>
                </optgroup>
              </select>
            </label>
          </div>
        </section>

        <ReplyLanguageSetting v-show="tab === 'general'" />

        <!-- A lite não tem o classificador nem o construtor. -->
        <template v-if="!lite">
          <section v-show="tab === 'models'" class="card gap-4">
            <h2 class="card-title">Modelos de apoio</h2>
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
                Modelo de classificação
                <select v-model="classifier" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm">
                  <option value="">Nenhum (sem classificação)</option>
                  <option v-if="classifier && !classifierOptions.some((option) => option.value === classifier)" :value="classifier">
                    {{ classifier.replace('::', ' · ') }} (não ativado)
                  </option>
                  <option v-for="option in classifierOptions" :key="option.value" :value="option.value">{{ protocols.providerName(option.provider) }} · {{ option.model }}</option>
                </select>
                <small class="text-xs text-zinc-500">Só modelos ativados com chave (sem assinatura). Prefira um pequeno: roda a cada mensagem.</small>
              </label>
              <label class="flex items-center gap-2 self-start text-sm text-zinc-300 sm:mt-6 sm:h-[38px]">
                <input v-model="classifyTurns" type="checkbox" class="accent-emerald-500" />
                Classificar cada mensagem
              </label>
              <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300 sm:col-span-2" data-test="suggest-model">
                Modelo de sugestão
                <select v-model="suggester" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm">
                  <option value="">Nenhum (sem sugestão)</option>
                  <option v-if="suggester && !classifierOptions.some((option) => option.value === suggester)" :value="suggester">
                    {{ suggester.replace('::', ' · ') }} (não ativado)
                  </option>
                  <option v-for="option in classifierOptions" :key="option.value" :value="option.value">{{ protocols.providerName(option.provider) }} · {{ option.model }}</option>
                </select>
                <small class="text-xs text-zinc-500">
                  Ao fim de cada resposta a uma mensagem sua, sugere a próxima (aparece na caixa de mensagem; Tab usa). Só modelos ativados com chave (sem assinatura). Prefira um
                  pequeno: roda a cada mensagem.
                </small>
              </label>
              <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300 sm:col-span-2" data-test="image-model">
                Modelo de imagem
                <select v-model="imager" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm">
                  <option value="">Nenhum (sem geração de imagem)</option>
                  <option v-if="imager && !imageOptions.some((option) => option.value === imager)" :value="imager">
                    {{ imager.replace('::', ' · ') }} (não ativado ou não gera imagem)
                  </option>
                  <option v-for="option in imageOptions" :key="option.value" :value="option.value">{{ protocols.providerName(option.provider) }} · {{ option.model }}</option>
                </select>
                <small class="text-xs text-zinc-500">
                  O que gera as imagens que os agentes pedem ("Gerar imagens" no cadastro do agente), qualquer que seja o modelo da conversa. OpenAI (gpt-image) ou Google (Gemini
                  de imagem), com chave. Aparecem só os ativados com o selo "gera imagem" em Modelos → provider (Adicionar modelo pelo identificador, se a lista não o trouxer).
                </small>
              </label>
              <div class="flex min-w-0 flex-col gap-2 sm:col-span-2" data-test="speech-model">
                <span class="text-sm text-zinc-300">Voz (ler mensagens em voz alta)</span>
                <div class="grid gap-2 sm:grid-cols-3">
                  <select v-model="speechProvider" aria-label="Provedor da voz" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm">
                    <option value="">Nenhum (sem voz)</option>
                    <option v-for="provider in speechProviders" :key="provider.id" :value="provider.id">{{ protocols.providerName(provider.id) }}</option>
                  </select>
                  <div class="flex min-w-0 flex-col gap-2">
                    <select
                      v-model="speechModelPick"
                      aria-label="Modelo da voz"
                      :disabled="!speechProvider"
                      class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm"
                      data-test="speech-model-select"
                    >
                      <option value="">Modelo…</option>
                      <option v-if="speechModel && !speechModelOptions.some((model) => model.id === speechModel)" :value="speechModel">{{ speechModel }}</option>
                      <option v-for="model in speechModelOptions" :key="model.id" :value="model.id">{{ model.label }}</option>
                      <option :value="OTHER">Outro…</option>
                    </select>
                    <input
                      v-if="typingModel"
                      v-model="speechModel"
                      type="text"
                      aria-label="ID do modelo da voz"
                      placeholder="ID do modelo"
                      class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 font-mono text-sm"
                    />
                  </div>
                  <div class="flex min-w-0 flex-col gap-2">
                    <select
                      v-model="speechVoicePick"
                      aria-label="Voz padrão"
                      :disabled="!speechModel"
                      class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm"
                      data-test="speech-voice-select"
                    >
                      <option value="">{{ speechEngine === 'openai' ? 'Voz padrão (alloy)' : 'Voz…' }}</option>
                      <option v-if="speechVoice && !speechVoiceOptions.some((voice) => voice.id === speechVoice)" :value="speechVoice">{{ speechVoice }}</option>
                      <option v-for="voice in speechVoiceOptions" :key="voice.id" :value="voice.id">{{ voice.label }}</option>
                      <option :value="OTHER">Outra…</option>
                    </select>
                    <input
                      v-if="typingVoice"
                      v-model="speechVoice"
                      type="text"
                      aria-label="ID da voz"
                      placeholder="ID da voz"
                      class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 font-mono text-sm"
                    />
                  </div>
                </div>
                <small class="text-xs text-zinc-500">
                  Aparecem os modelos com a tag "gera voz" ativados no provider (Modelos → provider). O texto vai em português; teste no Perfil (Testar).
                  A pessoa pode trocar a voz no Perfil.
                </small>
              </div>
              <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300 sm:col-span-2">
                Modelo do construtor
                <select v-model="builder" class="w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 h-9 text-sm">
                  <option value="">Mesmo do Atlas</option>
                  <option v-if="builder && !builderOptions.some((option) => option.value === builder)" :value="builder">{{ builder.replace('::', ' · ') }} (não ativado)</option>
                  <option v-for="option in builderOptions" :key="option.value" :value="option.value">{{ protocols.providerName(option.provider) }} · {{ option.model }}</option>
                </select>
                <small class="text-xs text-zinc-500">Redige skills e commands na guia Construir. Prefira um modelo forte.</small>
              </label>
            </div>
          </section>
          <section v-show="tab === 'models'" class="card">
            <h2 class="card-title">Fallback</h2>
            <p class="text-xs text-zinc-400">
              A sequência dos agentes que não escolheram uma: a conversa começa no primeiro modelo disponível dela e, se o modelo falha (cota, limite de uso…), segue no próximo e
              fica nele.
            </p>
            <label class="flex max-w-xs flex-col gap-1 text-sm text-zinc-300">
              Sequência padrão
              <select v-model="defaultGroup" aria-label="Sequência padrão" class="h-9 rounded-lg border border-zinc-800 bg-zinc-900 px-2 text-sm">
                <option value="">Nenhum</option>
                <option v-for="group in settings.current.modelGroups ?? []" :key="group.id" :value="group.id">{{ group.name }}</option>
              </select>
            </label>
            <RouterLink to="/model-groups" class="text-sm text-emerald-300 underline">Gerenciar as sequências</RouterLink>
            <p v-if="settings.current.benched?.length" class="text-xs text-amber-300">
              Sem cota agora:
              {{
                settings.current.benched
                  .map((item) => `${protocols.providerName(item.provider)} até ${new Date(item.until).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`)
                  .join(', ')
              }}
            </p>
          </section>
        </template>

        <section v-if="settings.current.limitBounds" v-show="tab === 'limits'" class="card">
          <h2 class="card-title">Limites</h2>
          <p class="text-xs text-zinc-400">Em branco, vale o padrão (número cinza).</p>
          <div class="grid gap-3 sm:grid-cols-2">
            <label v-for="limit in LIMITS" :key="limit.name" class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
              {{ limit.label }}
              <input
                v-model="limitDrafts[limit.name]"
                type="number"
                :step="settings.current.limitBounds[limit.name]?.cents ? '0.01' : '1'"
                :min="settings.current.limitBounds[limit.name]?.unlimited ? -1 : settings.current.limitBounds[limit.name]?.min"
                :max="settings.current.limitBounds[limit.name]?.max"
                :placeholder="settings.current.limitsInEffect?.[limit.name] === -1 ? 'sem teto' : String(settings.current.limitsInEffect?.[limit.name] ?? '')"
                class="h-9 rounded-lg border border-zinc-800 bg-zinc-900 px-3 text-sm tabular-nums"
              />
              <small class="text-xs text-zinc-500">
                {{ settings.current.limitBounds[limit.name]?.min }} a {{ settings.current.limitBounds[limit.name]?.max }}
                <template v-if="settings.current.limitBounds[limit.name]?.unlimited">, ou -1 para sem teto (o detector de laço e o botão parar seguram)</template>
              </small>
            </label>
          </div>
        </section>

        <MachineAgentsSetting v-show="tab === 'machine'" />
        <GatewayReachSetting v-show="tab === 'machine'" />
        <PushSetting v-show="tab === 'notices'" />
        <section v-if="!lite && settings.current.deployment" v-show="tab === 'deployment'" class="card">
          <h2 class="card-title">Implantação</h2>
          <p class="text-xs text-zinc-400">
            Só leitura. Para mudar, edite o
            <code>.env</code>
            do servidor e reinicie.
          </p>
          <dl class="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
            <div v-for="item in DEPLOYMENT" :key="item.key" class="flex min-w-0 items-baseline justify-between gap-3 border-b border-zinc-800/70 pb-1.5">
              <dt class="text-zinc-400">{{ item.label }}</dt>
              <dd class="min-w-0 truncate font-mono text-xs text-zinc-200" :title="deploymentValue(settings.current.deployment[item.key])">
                {{ deploymentValue(settings.current.deployment[item.key]) }}
              </dd>
            </div>
          </dl>
          <p v-if="settings.current.deployment.sandbox" class="text-xs" :class="settings.current.deployment.sandbox.available ? 'text-success-300' : 'text-amber-300'">
            Isolamento dos agentes de projeto:
            {{
              settings.current.deployment.sandbox.available
                ? 'ativo'
                : `indisponível — ${settings.current.deployment.sandbox.reason ?? 'sem motivo'}. O terminal deles fica bloqueado.`
            }}
          </p>
        </section>

        <template v-if="saves">
          <ul v-if="issues.length" class="list-disc pl-5 text-sm text-rose-300">
            <li v-for="(issue, index) in issues" :key="index">
              <code v-if="issue.field" class="text-xs text-rose-200">{{ issue.field }}</code>
              <template v-if="issue.field">:</template>
              {{ issue.message }}
            </li>
          </ul>
          <p v-if="settings.current.updatedBy" class="text-xs text-zinc-500">
            Última alteração por {{ settings.current.updatedBy }} em {{ new Date(settings.current.updatedAt ?? '').toLocaleString('pt-BR') }}
          </p>
        </template>
      </template>

      <p v-if="!auth.isAdmin" class="card text-sm text-zinc-400">
        A configuração do sistema é só de quem administra.
        <RouterLink v-if="auth.user" to="/profile" class="text-emerald-300 underline">Ver meu perfil</RouterLink>
        <RouterLink v-else-if="auth.localAccounts" :to="{ path: '/login', query: { next: '/settings' } }" class="text-emerald-300 underline">Entrar</RouterLink>
      </p>
      <ConfirmDialog v-bind="confirmDialog" @confirm="answer(true)" @cancel="answer(false)" />
      <!-- Um salvar só para Geral, Modelos e Limites: os campos das três vão juntos. -->
      <SaveFooter v-if="auth.isAdmin && settings.current && saves" label="Salvar configurações" @save="saveSettings">
        <span v-if="saved" class="text-sm text-success-300">{{ saved }}</span>
        <span v-if="failure" class="text-sm text-rose-300">{{ failure }}</span>
      </SaveFooter>
    </div>
  </div>
</template>
