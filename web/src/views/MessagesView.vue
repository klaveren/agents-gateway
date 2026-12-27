<script setup lang="ts">
  import { computed, nextTick, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import AgentAvatar from '@/components/AgentAvatar.vue'
  import Icon from '@/components/Icon.vue'
  import MasterDetail from '@/components/MasterDetail.vue'
  import ListEmpty from '@/components/list/ListEmpty.vue'
  import ListMenu from '@/components/list/ListMenu.vue'
  import ListPane from '@/components/list/ListPane.vue'
  import MessageThreadRow from '@/components/MessageThreadRow.vue'
  import { api } from '@/lib/api'
  import { disablePush, enablePush, pushState, type TPushState } from '@/lib/push'
  import { CONVERSATION_ACTIONS as ACTIONS } from '@/lib/conversationActions'
  import { shortTime, fullTime } from '@/lib/format'
  import { renderMarkdown } from '@/lib/markdown'
  import type { ITurn } from '@/lib/types'
  import { readDraft, writeDraft } from '@/lib/draftStorage'
  import { useAutoGrow } from '@/composables/useAutoGrow'
  import { useAttachments } from '@/composables/useAttachments'
  import { useAgentsStore } from '@/stores/agents'
  import { useSpeechStore } from '@/stores/speech'
  import { useRefreshHandler } from '@/lib/pullRefresh'
  import { bridgeReason, openServerConversation } from '@/lib/servers'
  import { isDoneThread, isPendingThread, isResolved, useMessagesStore, type IOutgoingReply, type IPersonMessage, type IPersonThread } from '@/stores/messages'
  import IconButton from '../components/ui/IconButton.vue'

  /**
   * 💬 MENSAGENS: o que os agentes escreveram para a pessoa (`notify`), num fio por conversa — como um app de mensagens. A
   * resposta entra na conversa de origem como mensagem dela, e o que o agente responde volta para cá. Acima do fio, o
   * CONTEXTO: as trocas da conversa até o turno em que o agente escreveu (com "Ler mais acima") e o link que abre a conversa
   * exatamente nele.
   */
  const props = defineProps<{ id?: string }>()
  const route = useRoute()
  const router = useRouter()
  const messages = useMessagesStore()
  const agents = useAgentsStore()
  const speech = useSpeechStore()

  const error = ref<string>()
  const draft = ref('')
  const search = ref('')

  // 📱 O aviso no aparelho (Web Push): ligado por um toque, aparelho a aparelho.
  const push = ref<TPushState>()
  const pushBusy = ref(false)
  const pushError = ref<string>()
  async function togglePush(on: boolean) {
    pushBusy.value = true
    pushError.value = undefined
    try {
      push.value = on ? await enablePush() : await disablePush()
    } catch (failure) {
      pushError.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      pushBusy.value = false
    }
  }

  const LEVEL: Record<string, string> = { info: '', attention: 'Precisa de você', urgent: 'Urgente' }

  // 📌 Cada pedido (attention/urgent) tem o seu estado e a sua resposta.
  const STATUS = {
    pending: { label: 'Pendente', css: 'badge-warn' },
    answered: { label: 'Respondido', css: 'badge-ok' },
    resolved: { label: 'Resolvido', css: 'badge-ok' },
  } as const
  const statusLabel = (message: IPersonMessage) => {
    if (message.status === 'resolved') {
      const by = message.resolvedBy === 'agent' ? ' · pelo agente' : message.resolvedBy === 'person' ? ' · por você' : ''
      return `Resolvido${by}${message.resolvedAt ? ` ${shortTime(message.resolvedAt)}` : ''}`
    }
    return message.status === 'answered' && message.answeredAt ? `Respondido ${shortTime(message.answeredAt)}` : STATUS[message.status ?? 'pending'].label
  }
  /** O nome do pedido: o título ou o começo do texto. */
  const requestLabel = (message: IPersonMessage) => (message.title || message.body.replace(/\s+/g, ' ').trim()).slice(0, 60)
  const replyTarget = ref<string>()
  const composer = ref<HTMLTextAreaElement>()
  useAutoGrow(composer, draft)

  // 🔄 Puxar para atualizar: a lista e o item aberto (com o contexto da conversa). O rascunho fica.
  useRefreshHandler(async () => {
    error.value = undefined
    try {
      await messages.load()
      if (props.id) await messages.openThread(props.id)
      await loadContext()
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    }
  })

  onMounted(() => {
    void pushState()
      .then((state) => (push.value = state))
      .catch(() => (push.value = 'unsupported'))
    void messages.load().catch((failure) => (error.value = failure instanceof Error ? failure.message : String(failure)))
    void agents.ensure().catch(() => undefined)
  })

  const agentName = (id: string) => agents.byId.get(id)?.name ?? id
  const agentProvider = (id: string) => agents.byId.get(id)?.providers?.[0]?.id ?? ''
  /**
   * 🔎 Não lidas / Pendentes / Resolvidos / Todos / Arquivadas, sobre a caixa e as arquivadas juntas (a loja traz as duas).
   * Pendentes: na caixa e com algo em aberto. Resolvidos: o pedido sem nada em aberto (resolvido vai sozinho às arquivadas).
   * Não lidas: tudo o que tem mensagem do agente por ler, INCLUSIVE nas arquivadas (a resposta num pedido resolvido vai para
   * lá sem a pessoa ver). Todos: tudo. Arquivadas: só as arquivadas. Cada filtro com a sua contagem.
   */
  const FILTERS = [
    { id: 'unread', label: 'Não lidas' },
    { id: 'open', label: 'Pendentes' },
    { id: 'resolved', label: 'Resolvidos' },
    { id: 'all', label: 'Todos' },
    { id: 'archived', label: 'Arquivadas' },
  ] as const
  type TFilter = (typeof FILTERS)[number]['id']
  // Abre nas Não lidas: nos Pendentes, a resposta que chegava num pedido já resolvido passava sem ser vista.
  const filter = ref<TFilter>('unread')
  const searched = computed(() => {
    const term = search.value.trim().toLowerCase()
    return term ? messages.threads.filter((thread) => `${agentName(thread.agentId)} ${thread.title ?? ''} ${thread.last.body}`.toLowerCase().includes(term)) : messages.threads
  })
  const applyFilter = (id: TFilter, list: IPersonThread[]) =>
    id === 'open'
      ? list.filter(isPendingThread)
      : id === 'unread'
        ? list.filter((thread) => thread.unread > 0)
        : id === 'resolved'
          ? list.filter(isDoneThread)
          : id === 'archived'
            ? list.filter((thread) => thread.archived)
            : list
  const filterCount = (id: TFilter) => applyFilter(id, searched.value).length
  // Abrir um item o marca como lido: ele segue nas "Não lidas" até a pessoa sair dele, em vez de sumir debaixo do clique.
  const reading = ref<string>()
  watch(
    () => props.id,
    (id) => (reading.value = messages.threads.some((thread) => thread.id === id && thread.unread > 0) ? id : undefined),
    { immediate: true, flush: 'sync' },
  )
  const shown = computed(() =>
    filter.value === 'unread' ? searched.value.filter((thread) => thread.unread > 0 || thread.id === reading.value) : applyFilter(filter.value, searched.value),
  )
  function chooseFilter(id: TFilter): void {
    filter.value = id
  }
  /** O item aberto (`id` da rota): um pedido ou os avisos de uma conversa. */
  const listed = computed(() => messages.threads.find((thread) => thread.id === props.id))
  // O item resolvido sai da caixa (vai às arquivadas) com ele aberto: o cabeçalho segue com o último estado conhecido.
  const lastKnown = ref<IPersonThread>()
  watch(listed, (thread) => thread && (lastKnown.value = thread), { immediate: true })
  const current = computed<IPersonThread | undefined>(() => listed.value ?? (lastKnown.value?.id === props.id ? lastKnown.value : undefined))
  /** A conversa de origem do item aberto (o contexto e o link). */
  const conversationId = computed(() => current.value?.conversationId ?? (messages.open?.key === props.id ? messages.open?.conversationId : undefined))
  /** 🔌 O item é de um projeto conectado: a conversa mora na origem (sem o contexto daqui; o link abre lá). */
  const origin = computed(() => current.value?.origin)
  /** 🌐 O item é de OUTRO servidor salvo: a conversa e o histórico moram lá (nada de contexto nem link daqui). */
  const elsewhere = computed(() => (current.value?.server ? !current.value.server.current : !!props.id && props.id.includes('::')))
  /** O endereço da conversa na origem (o endereço da conexão pode vir com `/v1`). */
  const originLink = computed(() => {
    if (!origin.value || !conversationId.value) return undefined
    const base = origin.value.url.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
    return `${base}/c/${encodeURIComponent(conversationId.value)}${turn.value === undefined ? '' : `?turn=${turn.value}`}`
  })
  const fio = computed(() => (messages.open?.key === props.id ? (messages.open?.messages ?? []) : []))
  // O link antigo (o app do Mac, um aviso de antes) traz o id da CONVERSA: sem item de avisos dela, vai para o pedido mais
  // recente dela.
  watch(
    () => [props.id, messages.loaded, messages.threads] as const,
    ([id, loaded, threads]) => {
      if (!id || !loaded || threads.some((thread) => thread.id === id)) return
      const latest = threads.find((thread) => thread.conversationId === id)
      if (latest) void router.replace(`/messages/${encodeURIComponent(latest.id)}`)
    },
    { immediate: true },
  )
  /** O turno do contexto: o da última mensagem do agente (é ali que ele precisou da pessoa). */
  const targetMessage = computed(() => fio.value.find((message) => message.id === replyTarget.value))
  const shownFio = fio
  /**
   * 🏷️ O ESTADO DO ITEM NO CABEÇALHO: o pedido do item (status e quem resolveu) e se ele está arquivado. ⚖️ Arquivado: o
   * item listado está na lista carregada (a da caixa ou a das arquivadas); o que saiu da lista com ele aberto (resolver
   * arquiva sozinho) foi para o outro lado. Os botões fazem o contrário do estado: Resolver/Reabrir, Arquivar/Desarquivar.
   */
  const request = computed(() => (current.value?.requestId ? fio.value.find((message) => message.id === current.value?.requestId) : undefined))
  const itemArchived = computed(() => !!current.value?.archived)
  const requestOf = (message: IPersonMessage) => (message.replyTo ? fio.value.find((candidate) => candidate.id === message.replyTo) : undefined)

  function replyTo(message: IPersonMessage) {
    replyTarget.value = message.id
    void nextTick(() => composer.value?.focus())
  }
  async function setStatus(message: IPersonMessage, status: 'resolved' | 'pending') {
    if (!props.id) return
    error.value = undefined
    try {
      await messages.setStatus(props.id, message.id, status)
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    }
  }
  function goToRequest(id: string) {
    document.querySelector(`[data-message-id="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  const turn = computed(() => [...fio.value].reverse().find((message) => message.from === 'agent' && message.turn !== undefined)?.turn)

  /** 🌐 A conversa de outro servidor salvo: quem troca a janela é o app do Mac (só nele esses itens existem). */
  async function openElsewhere() {
    const server = current.value?.server
    if (!server || !conversationId.value) return
    try {
      await openServerConversation(server.id, conversationId.value, { project: current.value?.projectId, turn: turn.value })
    } catch (failure) {
      error.value = bridgeReason(failure)
    }
  }

  // O CONTEXTO: os turnos até aquele em que o agente escreveu; "Ler mais acima" traz mais.
  const context = ref<ITurn[]>()
  const contextError = ref<string>()
  const contextLimit = ref(2)
  /** 🏷️ O título da conversa de onde veio o pedido (a resposta dos turnos já o traz): fica claro de qual conversa é. */
  const contextTitle = ref<string>()
  async function loadContext() {
    context.value = undefined
    contextError.value = undefined
    // A conversa de um item da origem não existe aqui: nada de `/conversations/:id/turns`.
    // E só depois de a lista chegar: é nela que se sabe se o item é da origem (a rota aberta direto não sabe antes).
    if (!messages.loaded || origin.value || elsewhere.value || !conversationId.value || turn.value === undefined) return
    try {
      const history = await api<{ turns: ITurn[]; conversation?: { title?: string } }>(`/conversations/${encodeURIComponent(conversationId.value)}/turns`, {
        query: { limit: contextLimit.value, before: turn.value + 1 },
      })
      context.value = history.turns
      contextTitle.value = history.conversation?.title
    } catch {
      contextError.value = 'Sem acesso ao histórico desta conversa.'
    }
  }

  watch(
    () => props.id,
    async (id) => {
      // ⚖️ A resposta em escrita fica guardada por mensagem: trocou de tela e voltou, ela está ali.
      draft.value = id ? readDraft(`message:${id}`) : ''
      replyTarget.value = undefined
      contextLimit.value = 2
      if (!id) return
      try {
        await messages.openThread(id)
        await loadContext()
        await nextTick()
        document.querySelector('[data-test="message-end"]')?.scrollIntoView({ block: 'end' })
      } catch (failure) {
        error.value = failure instanceof Error ? failure.message : String(failure)
      }
    },
    { immediate: true },
  )
  watch(draft, (value) => {
    if (props.id) writeDraft(`message:${props.id}`, value)
  })
  watch(turn, (next, previous) => {
    if (next !== previous) void loadContext()
  })
  watch(
    () => messages.loaded,
    (loaded) => {
      if (loaded) void loadContext()
    },
  )

  async function more() {
    contextLimit.value += 3
    await loadContext()
  }

  // 📎 Anexar na resposta: o clipe, colar e arrastar, como na caixa da conversa (ver `useAttachments`).
  const attachments = useAttachments()
  const { files: replyFiles, dragging } = attachments
  const picker = ref<HTMLInputElement>()
  // Outro item: os anexos não vão junto.
  watch(
    () => props.id,
    () => (attachments.files.value = []),
  )

  /** As respostas deste item a caminho (ver `messages.outbox`): a que o fio já trouxe usa a bolha de lá. */
  const outgoing = computed(() => messages.outbox.filter((item) => item.key === props.id))
  /** Os três pontos: a resposta foi e o agente ainda não respondeu no item. */
  const awaiting = computed(() => outgoing.value.some((item) => item.state === 'sent' && item.agentsBefore !== undefined))
  const outgoingTarget = (item: IOutgoingReply) => (item.replyTo ? fio.value.find((candidate) => candidate.id === item.replyTo) : undefined)

  /**
   * ⚖️ Otimista: a resposta entra no fio NA HORA, a caixa limpa e libera. Falhou, a bolha fica marcada com o erro e o texto
   * volta para a caixa (se a pessoa não digitou outra coisa por cima); noutro item, volta para o rascunho do item dela.
   */
  function send(resolve = false) {
    const text = draft.value.trim()
    const key = props.id
    const sentFiles = attachments.files.value
    if ((!text && !sentFiles.length) || !key) return
    const target = replyTarget.value
    error.value = undefined
    draft.value = ''
    attachments.files.value = []
    replyTarget.value = undefined
    void nextTick(() => document.querySelector('[data-test="message-end"]')?.scrollIntoView?.({ block: 'end' }))
    messages.reply(key, text, target, sentFiles, resolve).catch(() => {
      if (props.id !== key) {
        if (!readDraft(`message:${key}`).trim()) writeDraft(`message:${key}`, text)
        return
      }
      if (draft.value.trim() || attachments.files.value.length) return
      draft.value = text
      attachments.files.value = sentFiles
      replyTarget.value = target
    })
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void send(false)
    }
  }

  async function archive() {
    if (!props.id) return
    await messages.archive(props.id, !itemArchived.value)
    await router.push('/messages')
  }

  /** 🗂️ Arquiva (ou devolve à caixa) direto da lista, sem abrir o fio; o aberto fecha junto. */
  async function archiveThread(key: string) {
    await messages.archive(key, !messages.threads.find((thread) => thread.id === key)?.archived)
    if (key === props.id) await router.push('/messages')
  }

  /** 📌 Dá o pedido por resolvido (ou o reabre) direto da lista, pelo menu da linha. */
  async function setThreadStatus(key: string, status: 'resolved' | 'pending') {
    const thread = messages.threads.find((candidate) => candidate.id === key)
    if (!thread?.requestId) return
    try {
      await messages.setStatus(key, thread.requestId, status)
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    }
  }

  /** As resolvidas da caixa, de uma vez: pedido ainda em aberto (pendente ou só respondido) e aviso não lido ficam. */
  const resolvedThreads = computed(() => searched.value.filter((thread) => !thread.archived && isResolved(thread)))
  const archivingResolved = ref(false)
  async function archiveResolved() {
    archivingResolved.value = true
    try {
      for (const thread of resolvedThreads.value) await messages.archive(thread.id, true)
      if (props.id && !messages.threads.some((thread) => thread.id === props.id)) await router.push('/messages')
    } finally {
      archivingResolved.value = false
    }
  }

  const snippet = (text: string) => text.replace(/\s+/g, ' ').slice(0, 140)
</script>

<template>
  <MasterDetail flush :open="!!id" back-to="/messages" back-label="Mensagens" :title="current ? agentName(current.agentId) : undefined">
    <template #list>
      <ListPane
        v-model="search"
        :title="filter === 'archived' ? 'Arquivadas' : 'Mensagens'"
        search-placeholder="Buscar por agente ou assunto…"
        search-testid="messages-search"
        data-test="messages-list"
      >
        <template #notices>
          <p v-for="server in messages.serverStates" :key="server.id" class="px-4 pb-1 text-xs text-amber-300" data-test="server-state">
            {{ server.name }}
            <span class="badge badge-warn">{{ server.state === 'login' ? 'entrar' : 'fora do ar' }}</span>
          </p>
          <div class="flex items-center gap-2 px-4 pb-2 text-xs" data-test="push">
            <template v-if="push === 'on'">
              <Icon name="bell" class="h-3.5 w-3.5 text-emerald-400" />
              <span class="text-zinc-400">Aviso neste aparelho ligado</span>
              <button type="button" class="ml-auto text-zinc-400 hover:text-zinc-300" :disabled="pushBusy" @click="togglePush(false)">Desligar</button>
            </template>
            <button v-else-if="push === 'off'" type="button" class="btn btn-ghost btn-sm -ml-2" :disabled="pushBusy" data-test="push-enable" @click="togglePush(true)">
              <Icon name="bell" class="h-4 w-4" />
              Receber aviso neste aparelho
            </button>
            <span v-else-if="push === 'install'" class="text-zinc-400">Para receber no iPhone: Safari → Compartilhar → Adicionar à Tela de Início, e abra por lá.</span>
            <span v-else-if="push === 'denied'" class="text-zinc-400">Notificações bloqueadas para este site nos ajustes do navegador.</span>
            <span v-if="pushError" class="text-rose-300">{{ pushError }}</span>
          </div>
        </template>
        <!-- O menu de três pontos: arquivar as resolvidas (as arquivadas ficam nos filtros). -->
        <template #actions>
          <ListMenu v-if="resolvedThreads.length" heading="Mensagens" testid="messages-menu">
            <template #default="{ pick }">
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                :disabled="archivingResolved"
                data-test="archive-resolved"
                @click="pick(archiveResolved)"
              >
                <Icon name="check" class="h-4 w-4 shrink-0 text-zinc-400" />
                <span class="min-w-0 flex-1">
                  <span class="block">Arquivar resolvidas</span>
                  <span class="block truncate text-xs text-zinc-400">Pedidos resolvidos e avisos já lidos</span>
                </span>
                <span class="badge badge-neutral" data-test="resolved-count">{{ resolvedThreads.length }}</span>
              </button>
            </template>
          </ListMenu>
        </template>
        <template #filters>
          <span class="contents" role="group" aria-label="Estado" data-test="messages-filter">
            <button
              v-for="item in FILTERS"
              :key="item.id"
              type="button"
              class="chip shrink-0"
              :class="{ on: filter === item.id }"
              :data-test="`filter-${item.id}`"
              @click="chooseFilter(item.id)"
            >
              {{ item.label }}
              <span class="text-zinc-400">{{ filterCount(item.id) }}</span>
            </button>
          </span>
        </template>
        <ListEmpty
          v-if="messages.loaded && !shown.length"
          :text="
            searched.length
              ? filter === 'unread'
                ? 'Nada por ler.'
                : 'Nenhuma mensagem com esse filtro.'
              : filter === 'archived'
                ? 'Nenhuma mensagem arquivada.'
                : 'Nenhuma mensagem. Quando um agente precisar de você, ela aparece aqui.'
          "
        />
        <MessageThreadRow
          v-for="thread in shown"
          :key="thread.id"
          :thread="thread"
          :active="thread.id === id"
          :archived="!!thread.archived"
          :name="agentName(thread.agentId)"
          :provider="agentProvider(thread.agentId)"
          :speaking="speech.current?.thread === thread.id"
          @archive="archiveThread"
          @status="setThreadStatus"
        />
      </ListPane>
    </template>

    <template #detail>
      <section v-if="id" class="flex h-full min-h-0 flex-col" data-test="message-detail">
        <!--
          O cabeçalho do item. 📱 Na tela estreita o título já está na barra de cima: aqui fica a linha de baixo, só com o
          estado e as ações (Resolver/Reabrir, Arquivar/Desarquivar). As ações são só o ícone, com o nome no tooltip.
        -->
        <header class="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-2 lg:gap-3 lg:py-3" data-test="thread-header">
          <AgentAvatar v-if="current" class="max-lg:hidden" :name="agentName(current.agentId)" :provider="agentProvider(current.agentId)" size="sm" />
          <span class="min-w-0 flex-1 max-lg:hidden">
            <span class="block truncate font-medium">{{ current?.title || (current ? agentName(current.agentId) : '') }}</span>
            <span v-if="current" class="block truncate text-xs text-zinc-400">{{ agentName(current.agentId) }}{{ current.projectId ? ` · ${current.projectId}` : '' }}</span>
          </span>
          <span v-if="current?.pending" class="badge badge-warn font-semibold" data-test="thread-pending-count">
            {{ current.pending }} {{ current.pending === 1 ? 'pendente' : 'pendentes' }}
          </span>
          <span v-if="request?.status && !(request.status === 'pending' && current?.pending)" class="badge shrink-0" :class="STATUS[request.status].css" data-test="thread-status">
            {{ statusLabel(request) }}
          </span>
          <span v-if="itemArchived" class="badge badge-neutral shrink-0" data-test="thread-archived">Arquivado</span>
          <span class="flex-1 lg:hidden" />
          <!-- A conversa de origem, sempre à mão: o link do contexto some ao rolar. Link de verdade: Cmd+clique abre em outra aba. -->
          <a
            v-if="originLink"
            :href="originLink"
            target="_blank"
            rel="noopener noreferrer"
            class="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            aria-label="Abrir na conversa"
            title="Abrir na conversa"
            data-test="thread-open"
          >
            <Icon name="external" class="h-4 w-4" />
          </a>
          <RouterLink
            v-else-if="conversationId && !origin && !elsewhere"
            :to="{ path: `/c/${conversationId}`, query: turn === undefined ? {} : { turn: String(turn) } }"
            class="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            aria-label="Abrir na conversa"
            title="Abrir na conversa"
            data-test="thread-open"
          >
            <Icon name="external" class="h-4 w-4" />
          </RouterLink>
          <!-- De outro servidor salvo: a janela passa para lá, já na conversa. -->
          <IconButton
            v-else-if="conversationId && !origin && current?.server"
            class="rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            label="Abrir na conversa"
            data-test="thread-open"
            @click="openElsewhere"
          >
            <Icon name="external" class="h-4 w-4" />
          </IconButton>
          <IconButton
            v-if="request?.status"
            class="rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            :label="request.status === 'resolved' ? 'Reabrir' : 'Resolver'"
            :data-test="request.status === 'resolved' ? 'thread-reopen' : 'thread-resolve'"
            @click="setStatus(request, request.status === 'resolved' ? 'pending' : 'resolved')"
          >
            <Icon :name="request.status === 'resolved' ? 'refresh' : 'check'" class="h-4 w-4" />
          </IconButton>
          <IconButton
            class="rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            :label="itemArchived ? ACTIONS.archive.undo : ACTIONS.archive.label"
            data-test="thread-archive"
            @click="archive"
          >
            <Icon name="archive" class="h-4 w-4" />
          </IconButton>
        </header>
        <div class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-4">
          <div class="mx-auto flex max-w-3xl min-w-0 flex-col gap-3">
            <!-- O contexto: o que estava acontecendo na conversa quando o agente escreveu. -->
            <section v-if="origin" class="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 text-xs text-zinc-400" data-test="message-origin">
              <span>
                Esta conversa está no servidor ({{ origin.projectId }}).
                <template v-if="origin.stale">A origem não respondeu: esta é a última lista que ela deu.</template>
              </span>
              <a
                v-if="originLink"
                :href="originLink"
                target="_blank"
                rel="noopener noreferrer"
                class="ml-auto shrink-0 text-emerald-300 hover:underline"
                data-test="message-open-origin"
              >
                Abrir na conversa →
              </a>
            </section>
            <section v-else-if="turn !== undefined && !elsewhere" class="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3" data-test="message-context">
              <p v-if="contextTitle" class="mb-1 text-sm font-medium text-zinc-200" data-test="message-context-title">{{ contextTitle }}</p>
              <div class="mb-2 flex items-center gap-2 text-xs text-zinc-400">
                <span>Na conversa, até o momento em que {{ current ? agentName(current.agentId) : 'o agente' }} escreveu</span>
                <RouterLink :to="{ path: `/c/${conversationId}`, query: { turn: String(turn) } }" class="ml-auto text-emerald-300 hover:underline" data-test="message-open-turn">
                  Abrir na conversa →
                </RouterLink>
              </div>
              <p v-if="contextError" class="text-xs text-zinc-400">{{ contextError }}</p>
              <template v-else-if="context">
                <button
                  v-if="context.length >= contextLimit && (context[0]?.index ?? 0) > 0"
                  type="button"
                  class="btn btn-ghost btn-sm mb-2"
                  data-test="message-more"
                  @click="more"
                >
                  Ler mais acima
                </button>
                <div v-for="item in context" :key="item.index" class="mb-3 flex flex-col gap-1.5 text-sm">
                  <div class="self-end rounded-2xl rounded-br-md bg-violet-500/15 px-3 py-1.5 text-zinc-200 max-w-[85%] whitespace-pre-wrap wrap-anywhere">
                    {{ snippet(item.request) }}{{ item.request.length > 140 ? '…' : '' }}
                  </div>
                  <div
                    class="prose-agent max-h-48 overflow-hidden rounded-2xl rounded-bl-md bg-zinc-800/70 px-3 py-1.5 text-zinc-300 max-w-[90%]"
                    v-html="renderMarkdown(item.text)"
                  />
                </div>
              </template>
              <p v-else class="text-xs text-zinc-400">Carregando…</p>
            </section>

            <!-- O fio: o que o agente escreveu e o que foi respondido. -->
            <template v-for="message in shownFio" :key="message.id">
              <div v-if="message.from === 'agent'" class="flex max-w-[90%] flex-col gap-1 self-start" :data-message-id="message.id" data-test="message-agent">
                <div class="flex items-center gap-1.5">
                  <span v-if="LEVEL[message.level]" class="badge" :class="message.level === 'urgent' ? 'badge-danger' : 'badge-warn'">
                    {{ LEVEL[message.level] }}
                  </span>
                  <span v-if="message.status" class="badge" :class="STATUS[message.status].css" :data-test="`message-status-${message.status}`">
                    {{ statusLabel(message) }}
                  </span>
                </div>
                <div class="rounded-2xl rounded-bl-md bg-zinc-800/90 px-3.5 py-2 text-sm" :class="replyTarget === message.id ? 'ring-1 ring-emerald-500/60' : ''">
                  <strong v-if="message.title" class="mb-1 block wrap-anywhere">{{ message.title }}</strong>
                  <div class="prose-agent wrap-anywhere" v-html="renderMarkdown(message.body)" />
                </div>
                <div class="flex items-center gap-2 text-xs text-zinc-400">
                  <span :title="fullTime(message.createdAt)">{{ shortTime(message.createdAt) }}</span>
                  <template v-if="message.status">
                    <button type="button" class="text-emerald-300 hover:underline" data-test="message-reply-to" @click="replyTo(message)">Responder</button>
                    <button
                      v-if="message.status === 'resolved'"
                      type="button"
                      class="hover:text-zinc-300 hover:underline"
                      data-test="message-reopen"
                      @click="setStatus(message, 'pending')"
                    >
                      Reabrir
                    </button>
                    <button v-else type="button" class="hover:text-zinc-300 hover:underline" data-test="message-resolve" @click="setStatus(message, 'resolved')">
                      Marcar resolvido
                    </button>
                  </template>
                </div>
              </div>
              <div v-else class="flex max-w-[85%] flex-col items-end gap-1 self-end" data-test="message-person">
                <button
                  v-if="requestOf(message)"
                  type="button"
                  class="text-xs text-zinc-400 hover:text-zinc-300"
                  data-test="message-in-reply-to"
                  @click="goToRequest(message.replyTo!)"
                >
                  ↳ em resposta a {{ requestLabel(requestOf(message)!) }}
                </button>
                <div v-if="message.body" class="rounded-2xl rounded-br-md bg-violet-600/80 px-3.5 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-white">
                  {{ message.body }}
                </div>
                <div v-if="message.files?.length" class="flex flex-wrap justify-end gap-1.5" data-test="message-person-files">
                  <span
                    v-for="(file, index) in message.files"
                    :key="index"
                    class="flex max-w-full min-w-0 items-center gap-1 rounded-full bg-violet-600/30 px-2.5 py-1 text-xs text-violet-100"
                  >
                    <Icon name="clip" class="h-3.5 w-3.5 shrink-0" />
                    <span class="truncate">{{ file.name }}</span>
                  </span>
                </div>
                <span class="text-xs text-zinc-400">{{ shortTime(message.createdAt) }}</span>
              </div>
            </template>
            <!-- A resposta a caminho: na hora, antes de o servidor responder; a que o fio já trouxe usa a bolha de lá. -->
            <template v-for="item in outgoing" :key="item.id">
              <div v-if="!item.confirmed" class="flex max-w-[85%] flex-col items-end gap-1 self-end" data-test="message-outgoing" :data-state="item.state">
                <span v-if="outgoingTarget(item)" class="text-xs text-zinc-400">↳ em resposta a {{ requestLabel(outgoingTarget(item)!) }}</span>
                <div
                  v-if="item.body"
                  class="rounded-2xl rounded-br-md px-3.5 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-white"
                  :class="item.state === 'failed' ? 'bg-violet-600/40 ring-1 ring-rose-500/60' : item.state === 'sending' ? 'bg-violet-600/60' : 'bg-violet-600/80'"
                >
                  {{ item.body }}
                </div>
                <div v-if="item.files?.length" class="flex flex-wrap justify-end gap-1.5" data-test="message-outgoing-files">
                  <span
                    v-for="(name, index) in item.files"
                    :key="index"
                    class="flex max-w-full min-w-0 items-center gap-1 rounded-full bg-violet-600/30 px-2.5 py-1 text-xs text-violet-100"
                  >
                    <Icon name="clip" class="h-3.5 w-3.5 shrink-0" />
                    <span class="truncate">{{ name }}</span>
                  </span>
                </div>
                <span v-if="item.state === 'sending'" class="text-xs text-zinc-400">Enviando…</span>
                <span v-else-if="item.state === 'sent'" class="text-xs text-zinc-400">{{ item.queued ? 'Enviada · entra no turno em andamento' : 'Enviada' }}</span>
                <span v-else class="flex items-center gap-2 text-xs text-rose-300" data-test="message-outgoing-error">
                  <span class="min-w-0 wrap-anywhere">Não enviada: {{ item.error }}</span>
                  <IconButton size="sm" class="text-zinc-400 hover:text-zinc-100" label="Remover a mensagem não enviada" @click="messages.dismissOutgoing(item.id)">
                    <Icon name="x" class="h-3.5 w-3.5" />
                  </IconButton>
                </span>
              </div>
            </template>
            <div
              v-if="awaiting"
              class="flex h-9 items-center gap-1 self-start rounded-2xl rounded-bl-md bg-zinc-800/90 px-3.5"
              aria-label="Aguardando a resposta do agente"
              data-test="message-awaiting"
            >
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:-0.3s]" />
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:-0.15s]" />
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400" />
            </div>
            <div data-test="message-end" />
          </div>
        </div>
        <form
          class="border-t border-zinc-800/80 bg-zinc-900/60 px-4 py-3"
          :class="dragging ? 'bg-emerald-500/10 outline-2 -outline-offset-2 outline-emerald-500/60 outline-dashed' : ''"
          data-test="message-reply-form"
          @submit.prevent="send(false)"
          @dragover="attachments.onDragOver"
          @dragleave="attachments.onDragLeave"
          @drop="attachments.onDrop"
        >
          <p v-if="error" class="mb-2 text-sm text-rose-300">{{ error }}</p>
          <div v-if="targetMessage" class="mb-2 flex items-center gap-2 text-xs" data-test="reply-target">
            <span class="min-w-0 truncate rounded-full bg-emerald-500/15 px-3 py-1 text-emerald-300">Respondendo: {{ requestLabel(targetMessage) }}</span>
            <IconButton size="sm" class="text-zinc-400 hover:text-zinc-100" label="Cancelar a resposta ao pedido" data-test="reply-target-cancel" @click="replyTarget = undefined">
              <Icon name="x" class="h-3.5 w-3.5" />
            </IconButton>
          </div>
          <div v-if="replyFiles.length" class="mb-2 flex flex-wrap gap-1.5" data-test="message-reply-files">
            <span v-for="(file, index) in replyFiles" :key="index" class="flex max-w-full min-w-0 items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-xs">
              <span class="truncate">{{ file.name }}</span>
              <IconButton size="sm" class="-mr-1.5 text-zinc-400 hover:text-white" :label="`Remover ${file.name}`" @click="replyFiles.splice(index, 1)">
                <Icon name="x" class="h-3.5 w-3.5" />
              </IconButton>
            </span>
          </div>
          <!-- 📱 No celular o "Responder e resolver" desce para uma linha própria: o campo fica com a largura toda. -->
          <div class="flex flex-wrap items-end gap-2 sm:flex-nowrap">
            <IconButton size="lg" class="text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200" label="Anexar" data-test="message-reply-attach" @click="picker?.click()">
              <Icon name="clip" class="h-5 w-5" />
            </IconButton>
            <input ref="picker" type="file" multiple class="hidden" data-test="message-reply-picker" @change="attachments.attach" />
            <textarea
              ref="composer"
              v-model="draft"
              rows="1"
              class="max-h-[200px] min-h-10 min-w-0 flex-1 resize-none rounded-2xl bg-zinc-800 px-4 py-2.5 text-sm outline-none placeholder:text-zinc-500 focus:ring-1 focus:ring-emerald-500/60"
              :placeholder="targetMessage ? 'Responder a este pedido…' : current ? `Responder a ${agentName(current.agentId)} (vai para a conversa)` : 'Responder'"
              data-test="message-reply"
              @keydown="onKey"
              @paste="attachments.onPaste"
            />
            <IconButton
              size="lg"
              type="submit"
              class="rounded-full bg-emerald-500 text-zinc-950 hover:bg-emerald-400 disabled:opacity-40"
              :disabled="!draft.trim() && !replyFiles.length"
              label="Enviar"
            >
              <Icon name="send" class="h-5 w-5" />
            </IconButton>
          </div>
        </form>
      </section>
      <div v-else class="grid h-full place-items-center p-6 text-center text-sm text-zinc-400">
        <div>
          <Icon name="bell" class="mx-auto mb-2 h-8 w-8 text-zinc-600" />
          Escolha uma mensagem.
        </div>
      </div>
    </template>
  </MasterDetail>
</template>
