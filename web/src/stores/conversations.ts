import { defineStore } from 'pinia'
import { useMessagesStore } from './messages'
import { useSpeechStore } from './speech'
import { computed, ref, watch } from 'vue'
import { api, openStream } from '@/lib/api'
import { calledFromOf } from '@/lib/calledFrom'
import { readSse } from '@/lib/sse'
import type { IAgentEvent, IConversation, IConversationPage } from '@/lib/types'
import { useProjectsStore } from './projects'
import { catalogChanged, catalogResync, type ICatalogChanged } from './catalogSync'

export interface IConversationFilters {
  q: string
  agentId: string
  classification: string
}

/** O que roda em SEGUNDO PLANO numa conversa, fora do turno (`GET /conversations/activity`): os selos da lista. */
export interface IConversationActivity {
  watches: number
  processes: number
  /** Outros agentes trabalhando num pedido dela (a conversa filha rodando). */
  agents: number
  /** 📋 Planos esperando aprovação, de quantos (só quando há algum esperando). */
  plans?: { waiting: number; total: number }
  /** 📋 Itens do quadro em andamento (só quando há algum). */
  doing?: number
}

/** De quanto em quanto tempo a lista relê o que roda em segundo plano (vigia e processo acabam e voltam sem aviso). */
const ACTIVITY_POLL_MS = 15_000
/** Junta os gatilhos próximos (a lista carregou, vários turnos começaram e acabaram) numa leitura só. */
const ACTIVITY_SETTLE_MS = 600

export type TConversationEvent = { type: 'conversation.updated'; session: IConversation } | { type: 'conversation.deleted'; sessionId: string }
/** Um turno começou ou acabou numa conversa (venha da tela, da API ou de um agendamento). */
export type TRunningEvent = { type: 'conversation.running'; sessionId: string; at?: string } | { type: 'conversation.idle'; sessionId: string }
/** O turno ao vivo da conversa acompanhada (ver `follow`), no mesmo stream. `turn.idle`: nada rodando ao começar. */
export type TTurnFrame =
  | { type: 'turn.started'; sessionId: string; turn: { request: string; events: IAgentEvent[] } }
  | { type: 'turn.event'; sessionId: string; event: IAgentEvent }
  | { type: 'turn.finished'; sessionId: string }
  | { type: 'turn.idle'; sessionId: string }
  /** A sugestão de próximo passo do turno `index`, segundos depois do fim dele. */
  | { type: 'turn.suggestion'; sessionId: string; index: number; text: string }
/** Um quadro de canal (navegador ao vivo, terminal), no mesmo stream, marcado com o `channel`. */
export type TChannelFrame = { type: string; channel: string } & Record<string, unknown>
type TStreamFrame = TConversationEvent | TRunningEvent | TTurnFrame | { type: 'stream.ready'; streamId: string } | { type: 'catalog.changed'; changes: ICatalogChanged[] }

const PAGE_SIZE = 30
const RECONNECT_MS = 3_000

/** A conversa casa com o filtro aberto? Decide se um evento ao vivo entra na lista. */
export function matchesFilters(conversation: IConversation, filters: IConversationFilters): boolean {
  // ⚖️ A caixa de entrada é o que se vê: a delegada aparece dentro da conversa que a originou, não na lista nem na conta.
  // 🌉 A chamada vinda de outro projeto abre conversa deste: aparece na lista (com a etiqueta), como as da pessoa.
  if (conversation.metadata?.delegatedBy && !calledFromOf(conversation.metadata)) return false
  if (filters.agentId && conversation.agentId !== filters.agentId) return false
  if (filters.classification && conversation.classification !== filters.classification) return false

  const term = filters.q.trim().toLowerCase()
  if (!term) return true
  const owner = conversation.metadata?.owner
  // O id também (`gw_…`): acha a conversa que alguém citou.
  return [conversation.title, owner?.email, owner?.id, owner?.account, conversation.id].some((value) => value?.toLowerCase().includes(term))
}

/**
 * Aplica um evento à lista: a conversa atualizada SOBE (ou entra, se casa com o filtro); a apagada sai.
 *
 * ⚖️ Pura, e exportada: é a regra da caixa de entrada, e testá-la não pode depender de rede.
 */
export function applyEvent(items: IConversation[], event: TConversationEvent, filters: IConversationFilters): { items: IConversation[]; added: boolean; removed: boolean } {
  const id = event.type === 'conversation.updated' ? event.session.id : event.sessionId
  const existed = items.some((item) => item.id === id)
  const rest = items.filter((item) => item.id !== id)

  // ⚖️ Arquivada sai da caixa de entrada (e volta, quando o `archivedAt` some): quem decide é o evento, não a tela.
  if (event.type === 'conversation.deleted' || event.session.archivedAt || !matchesFilters(event.session, filters)) return { items: rest, added: false, removed: existed }

  const next = [...rest]
  const at = next.findIndex((item) => item.updatedAt < event.session.updatedAt)
  next.splice(at === -1 ? next.length : at, 0, event.session)

  return { items: next, added: !existed, removed: false }
}

/**
 * Um turno começou: a conversa SOBE na hora (a ordem é a da última interação), sem esperar a resposta acabar.
 *
 * ⚖️ Pura. `at` é quando o turno começou; quem já está mais recente que isso (ou não está na lista) fica onde está.
 */
export function raise(items: IConversation[], id: string, at: string): IConversation[] {
  const found = items.find((item) => item.id === id)
  if (!found || found.updatedAt >= at) return items
  const rest = items.filter((item) => item.id !== id)
  const index = rest.findIndex((item) => item.updatedAt < at)
  rest.splice(index === -1 ? rest.length : index, 0, { ...found, updatedAt: at })
  return rest
}

/**
 * A caixa de entrada: as conversas gravadas, de todos os agentes.
 *
 * ⚖️ DOIS MODOS, decididos pelo gateway e não pela tela: o admin pagina TODAS no servidor
 * (`scope=all&page`), com busca e contagens; os demais recebem as suas (`/conversations`) e a busca
 * é feita aqui, sobre o que veio.
 */
export const useConversationsStore = defineStore('conversations', () => {
  const items = ref<IConversation[]>([])
  const total = ref(0)
  /** Quantas arquivadas existem: a entrada "Arquivadas (N)" da lista. */
  const archivedCount = ref(0)
  /** A lista de arquivadas. ⚠️ Pode estar parcial até `loadArchived` rodar (guarda só o que passou por aqui). */
  const archivedItems = ref<IConversation[]>([])
  const archivedLoading = ref(false)
  /** Qual lista a tela mostra: a caixa de entrada ou as arquivadas. */
  const view = ref<'inbox' | 'archived'>('inbox')
  /** Falha de arquivar/desarquivar/apagar na linha: a lista mostra e dispensa. */
  const actionError = ref<string>()
  const facets = ref<IConversationPage['facets']>()
  const page = ref(1)
  const scope = ref<'all' | 'mine'>('mine')
  /**
   * ⚖️ O admin vê a PRÓPRIA caixa de entrada, como qualquer pessoa; "De todos" liga o monitor (todas as conversas, de
   * todo mundo). Desligado por padrão: com a esteira abrindo uma conversa por disparo, a caixa seria dela.
   */
  const everyone = ref(false)
  const loading = ref(false)
  const error = ref<string>()
  const filters = ref<IConversationFilters>({ q: '', agentId: '', classification: '' })
  const unread = ref(new Set<string>())
  /** As conversas com um turno rodando agora. Ao (re)conectar, o servidor manda as que já estão. */
  const running = ref(new Set<string>())
  const activity = ref<Record<string, IConversationActivity>>({})
  let activityTimer: ReturnType<typeof setTimeout> | undefined

  /** Relê o que roda em segundo plano nas conversas da lista; com algo rodando, relê de novo daqui a pouco. */
  async function refreshActivity(): Promise<void> {
    const ids = items.value.slice(0, 100).map((item) => item.id)
    try {
      activity.value = ids.length ? await api<Record<string, IConversationActivity>>('/conversations/activity', { query: { ids: ids.join(',') } }) : {}
    } catch {
      // Sem a leitura, os selos ficam como estavam: a lista segue.
    }
    // ⚖️ SEMPRE de novo (com conversas na lista), não só com selo aceso: uma leitura vazia no meio de um reinício apagava
    // o selo da vigia, e a lista parava de conferir — parecia que o agendamento tinha sido desligado (26/11).
    if (items.value.length) scheduleActivity(ACTIVITY_POLL_MS)
  }
  function scheduleActivity(delay = ACTIVITY_SETTLE_MS): void {
    clearTimeout(activityTimer)
    activityTimer = setTimeout(() => void refreshActivity(), delay)
  }
  // A lista mudou (carregou, filtrou, entrou conversa): relê.
  watch(
    () => items.value.map((item) => item.id).join(','),
    () => scheduleActivity(),
  )
  const live = ref(false)
  const selectedId = ref<string>()

  let all: IConversation[] = []
  let stream: AbortController | undefined
  /** Com que escopo a última assinatura abriu (o `reconnect` reabre igual). */
  let subscribedAdmin = false
  /**
   * O id do stream aberto (o primeiro evento) e a conversa que ele acompanha ao vivo. ⚖️ No MESMO stream, e não num
   * segundo: o navegador abre no máximo seis conexões por host, e duas permanentes por aba travavam tudo com três abas.
   */
  let streamId: string | undefined
  let followed: string | undefined
  let following = Promise.resolve()
  /** O último `follow` enviado (o stream e a conversa): repetir o mesmo não vai ao servidor. */
  let sentFollow: { stream: string | undefined; target: string | null } = { stream: undefined, target: null }
  const turnListeners = new Set<(frame: TTurnFrame) => void>()
  /** Os canais ligados no stream (`browser:<conversa>`, `terminal:<id>`) e quem escuta cada um (ver `openChannel`). */
  const channelListeners = new Map<string, Set<(frame: TChannelFrame) => void>>()
  /** 🚦 Os canais em que a tela confirma cada quadro mostrado (o navegador ao vivo): o servidor manda no ritmo dela. */
  const ackedChannels = new Set<string>()
  let generation = 0

  const hasMore = computed(() => scope.value === 'all' && items.value.length < total.value)

  async function load(admin: boolean): Promise<void> {
    scope.value = admin ? 'all' : 'mine'
    page.value = 1
    const current = ++generation
    loading.value = true
    error.value = undefined

    try {
      if (admin) {
        const result = await fetchPage(1)
        if (current !== generation) return
        items.value = result.sessions
        total.value = result.total ?? result.sessions.length
        facets.value = result.facets
        archivedCount.value = result.archivedCount ?? 0
      } else {
        const result = await api<IConversationPage>('/conversations', { query: { limit: 500, ...useProjectsStore().query } })
        if (current !== generation) return
        all = result.sessions
        archivedCount.value = result.archivedCount ?? 0
        refilter()
      }
      if (view.value === 'archived') void loadArchived()
    } catch (failure) {
      if (current === generation) error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      if (current === generation) loading.value = false
    }
  }

  /**
   * ⚠️ A resposta de uma página pertence ao filtro (e ao usuário) de QUANDO foi pedida. Se `load` ou
   * `reset` rodou no meio, a geração mudou e a página velha não pode entrar na lista de agora.
   */
  async function loadMore(): Promise<void> {
    if (!hasMore.value || loading.value) return
    const current = generation
    loading.value = true
    try {
      const result = await fetchPage(page.value + 1)
      if (current !== generation) return
      page.value += 1
      const known = new Set(items.value.map((item) => item.id))
      items.value = [...items.value, ...result.sessions.filter((item) => !known.has(item.id))]
      total.value = result.total ?? total.value
    } catch (failure) {
      if (current === generation) error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      if (current === generation) loading.value = false
    }
  }

  /** As arquivadas, de uma vez só: costumam ser poucas, e não têm filtro nem paginação. */
  async function loadArchived(): Promise<void> {
    archivedLoading.value = true
    // ⚠️ A resposta é do projeto de QUANDO foi pedida: trocou no meio (`load` rodou), a lista velha não entra.
    const current = generation
    try {
      const result = await api<IConversationPage>('/conversations', { query: { archived: 1, limit: 500, ...useProjectsStore().query } })
      if (current !== generation) return
      archivedItems.value = result.sessions
      archivedCount.value = Math.max(archivedCount.value, result.sessions.length)
      actionError.value = undefined
    } catch (failure) {
      actionError.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      archivedLoading.value = false
    }
  }

  function showView(next: 'inbox' | 'archived'): void {
    view.value = next
    if (next === 'archived') void loadArchived()
  }

  function fetchPage(number: number): Promise<IConversationPage> {
    const { q, agentId, classification } = filters.value
    return api<IConversationPage>('/conversations', {
      query: { scope: 'all', page: number, pageSize: PAGE_SIZE, q, agentId, classification, ...(everyone.value ? {} : { mine: 1 }), ...useProjectsStore().query },
    })
  }

  /** Sem paginação no servidor, o filtro é aplicado aqui sobre a lista inteira. */
  function refilter(): void {
    items.value = all.filter((item) => matchesFilters(item, filters.value))
    total.value = items.value.length
    const counts: Record<string, number> = {}
    for (const item of all) counts[item.agentId] = (counts[item.agentId] ?? 0) + 1
    facets.value = { agent: counts, classification: {}, provider: {} }
  }

  /** Liga ou desliga o "De todos" (só admin): relê a lista e troca a assinatura, para os eventos seguirem o mesmo recorte. */
  function setEveryone(on: boolean): Promise<void> {
    everyone.value = on
    subscribe(true)
    return load(true)
  }

  function setFilters(patch: Partial<IConversationFilters>, admin: boolean): Promise<void> | void {
    filters.value = { ...filters.value, ...patch }
    if (admin) return load(true)
    refilter()
  }

  function apply(event: TConversationEvent): void {
    const id = event.type === 'conversation.updated' ? event.session.id : event.sessionId
    const archivedNow = event.type === 'conversation.updated' && !!event.session.archivedAt
    const inArchived = archivedItems.value.some((item) => item.id === id)
    // Sai da caixa de entrada (apagada ou arquivada): a aba do agente perde uma.
    const gone = event.type === 'conversation.deleted' || archivedNow ? (items.value.find((item) => item.id === id) ?? all.find((item) => item.id === id)) : undefined
    const known = event.type === 'conversation.updated' && (items.value.some((item) => item.id === event.session.id) || all.some((item) => item.id === event.session.id))
    if (scope.value === 'mine') {
      all = applyEvent(all, event, { q: '', agentId: '', classification: '' }).items
    }

    // As arquivadas: a contagem só muda quando sei de onde a conversa veio (caixa de entrada ou lista de arquivadas).
    if (event.type === 'conversation.updated' && archivedNow) {
      if (known && !inArchived) archivedCount.value += 1
      const rest = archivedItems.value.filter((item) => item.id !== id)
      const at = rest.findIndex((item) => item.updatedAt < event.session.updatedAt)
      rest.splice(at === -1 ? rest.length : at, 0, event.session)
      archivedItems.value = rest
    } else if (inArchived) {
      archivedItems.value = archivedItems.value.filter((item) => item.id !== id)
      archivedCount.value = Math.max(archivedCount.value - 1, 0)
    }

    const result = applyEvent(items.value, event, filters.value)
    items.value = result.items
    if (result.added) total.value += 1
    // A aba do agente conta a conversa nova na hora; o resto das contagens acerta na próxima leitura.
    if (event.type === 'conversation.updated' && !known && !archivedNow && facets.value) {
      const agent = facets.value.agent
      facets.value = { ...facets.value, agent: { ...agent, [event.session.agentId]: (agent[event.session.agentId] ?? 0) + 1 } }
    }
    if (gone && facets.value) {
      const agent = { ...facets.value.agent, [gone.agentId]: Math.max((facets.value.agent[gone.agentId] ?? 1) - 1, 0) }
      if (!agent[gone.agentId]) delete agent[gone.agentId]
      facets.value = { ...facets.value, agent }
    }
    if (result.removed) total.value = Math.max(total.value - 1, 0)

    if (event.type === 'conversation.updated' && !archivedNow && event.session.id !== selectedId.value) unread.value = new Set([...unread.value, event.session.id])
  }

  function select(id: string | undefined): void {
    selectedId.value = id
    if (id && unread.value.has(id)) {
      const next = new Set(unread.value)
      next.delete(id)
      unread.value = next
    }
  }

  /**
   * Assina `/conversations/events` e reconecta sozinho.
   *
   * ⚠️ Ao reconectar, recarrega a lista: o que mudou enquanto a conexão estava caída não foi
   * entregue a ninguém, e só a releitura fecha esse buraco.
   */
  function subscribe(admin: boolean): void {
    subscribedAdmin = admin
    stream?.abort()
    const controller = new AbortController()
    stream = controller

    const run = async (first: boolean) => {
      while (!controller.signal.aborted) {
        try {
          const body = await openStream('/conversations/events', {
            signal: controller.signal,
            query: { ...(admin && !everyone.value ? { mine: 1 } : {}), ...useProjectsStore().query },
          })
          live.value = true
          running.value = new Set()
          // O selo de Mensagens: relido a cada conexão (o que chegou com o stream fora não se perde).
          void useMessagesStore()
            .load()
            .catch(() => undefined)
          if (!first) {
            void load(admin)
            // O catálogo também: o aviso de mudança que caiu no meio não chegou.
            catalogResync()
          }
          first = false
          for await (const frame of readSse(body)) {
            if (controller.signal.aborted) return
            const event = frame.data as TStreamFrame
            if (event.type === 'stream.ready') {
              streamId = event.streamId
              // A conexão voltou (o gateway reiniciou, o celular voltou do segundo plano): os selos se releem na hora.
              scheduleActivity()
              if (followed) sendFollow()
              // O stream novo não sabe dos canais do antigo: liga de novo os que as telas ainda escutam.
              for (const name of channelListeners.keys()) void putChannel(name, true, ackedChannels.has(name)).catch(() => undefined)
            } else if (typeof (event as { channel?: unknown }).channel === 'string') {
              const framed = event as unknown as TChannelFrame
              for (const listener of channelListeners.get(framed.channel) ?? []) listener(framed)
            } else if (event.type.startsWith('turn.')) {
              const turn = event as TTurnFrame
              if (turn.sessionId === followed) for (const listener of turnListeners) listener(turn)
            } else if (event.type === 'catalog.changed') catalogChanged(event.changes)
            // 💬 Uma mensagem de agente para a pessoa (a tela Mensagens e o selo da navegação).
            else if ((event.type as string) === 'message.created') {
              const created = event as unknown as { conversationId: string; unread: number }
              useMessagesStore().changed(created)
              // 🔊 Lê em voz alta, se a pessoa ligou (no app do Mac, quem fala é o ícone da barra de menus).
              // (Sem id de conversa = aviso de projeto conectado: a voz das mensagens da origem fica de fora.)
              if (created.conversationId) void useSpeechStore().onMessageCreated(created.conversationId)
            } else if (event.type === 'conversation.running' || event.type === 'conversation.idle')
              markRunning(event.sessionId, event.type === 'conversation.running', event.type === 'conversation.running' ? event.at : undefined)
            else apply(event as TConversationEvent)
          }
        } catch {
          // Caiu ou foi abortado: o laço decide.
        }
        streamId = undefined
        live.value = false
        if (controller.signal.aborted) return
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS))
      }
    }
    void run(true)
  }

  function markRunning(id: string, on: boolean, at?: string): void {
    // Um turno começou ou acabou (o da conversa ou o de um agente que ela chamou): a vigia, o processo ou a filha mudaram.
    scheduleActivity()
    if (on && at) {
      all = raise(all, id, at)
      items.value = raise(items.value, id, at)
    }
    if (running.value.has(id) === on) return
    const next = new Set(running.value)
    if (on) next.add(id)
    else next.delete(id)
    running.value = next
  }

  /** Acompanha ao vivo o turno de uma conversa (`undefined` para). Vale também depois de reconectar. */
  function follow(id: string | undefined): void {
    if (id === followed) return
    followed = id
    sendFollow()
  }

  /**
   * 📱 Pede de novo o acompanhamento, mesmo que nada tenha mudado: o servidor responde com o turno em curso (o que já saiu).
   * É o que a tela usa quando o stream do envio cai (o celular cortou a conexão ao ir para segundo plano).
   */
  function refollow(): void {
    sentFollow = { stream: undefined, target: null }
    sendFollow()
  }

  /**
   * Em fila: dois pedidos seguidos (sair de uma conversa, abrir outra) chegam na ordem. ⚖️ O que vai é o `followed` da HORA
   * do envio, e só se mudou desde o último: sair e abrir no mesmo instante viram um pedido só (eram dois a cada troca).
   */
  function sendFollow(): void {
    const id = streamId
    if (!id) return
    following = following.then(() => {
      const target = followed ?? null
      if (id === sentFollow.stream && target === sentFollow.target) return undefined
      sentFollow = { stream: id, target }
      return api(`/conversations/events/${encodeURIComponent(id)}/follow`, { method: 'PUT', body: { sessionId: target } }).then(
        () => undefined,
        () => {
          // Falhou: o próximo pedido manda de novo.
          sentFollow = { stream: undefined, target: null }
        },
      )
    })
  }

  function putChannel(channel: string, on: boolean, ack = false): Promise<unknown> {
    const id = streamId
    if (!id) return Promise.reject(new Error('stream fechado'))
    return api(`/conversations/events/${encodeURIComponent(id)}/channels`, { method: 'PUT', body: { channel, on, ...(on && ack ? { ack: true } : {}) } })
  }

  /** 🚦 A tela mostrou o quadro `seq` do canal: o servidor pode mandar o próximo. Perdeu-se? O servidor segue sozinho em segundos. */
  function ackChannel(channel: string, seq: number): void {
    const id = streamId
    if (!id || !ackedChannels.has(channel)) return
    void api(`/conversations/events/${encodeURIComponent(id)}/ack`, { method: 'POST', body: { channel, seq } }).catch(() => undefined)
  }

  /**
   * Liga um canal NO stream da caixa de entrada (o navegador ao vivo, um terminal): os quadros chegam aqui, sem uma conexão
   * a mais por painel (o navegador abre poucas por host). Devolve como desligar; `undefined` se não deu (stream fechado,
   * servidor antigo, acesso negado) — quem chamou abre o endpoint dedicado, como antes.
   * ⚠️ O ouvinte entra ANTES do pedido: o primeiro quadro sai junto com a resposta dele.
   */
  async function openChannel(channel: string, listener: (frame: TChannelFrame) => void, options: { ack?: boolean } = {}): Promise<(() => void) | undefined> {
    if (!streamId) return undefined
    if (options.ack) ackedChannels.add(channel)
    const listeners = channelListeners.get(channel) ?? new Set()
    const first = !listeners.size
    listeners.add(listener)
    channelListeners.set(channel, listeners)
    const forget = () => {
      listeners.delete(listener)
      if (listeners.size) return
      channelListeners.delete(channel)
      ackedChannels.delete(channel)
      void putChannel(channel, false).catch(() => undefined)
    }
    try {
      if (first) await putChannel(channel, true, ackedChannels.has(channel))
    } catch {
      listeners.delete(listener)
      if (!listeners.size) {
        channelListeners.delete(channel)
        ackedChannels.delete(channel)
      }
      return undefined
    }
    return forget
  }

  function onTurn(listener: (frame: TTurnFrame) => void): () => void {
    turnListeners.add(listener)
    return () => turnListeners.delete(listener)
  }

  /**
   * 🔄 O stream caiu (o celular dormiu, a rede trocou): reabre agora, sem esperar a próxima tentativa. Já ao vivo, ou sem
   * assinatura (logout), não faz nada. Ao reconectar, `subscribe` já relê a lista e o selo de Mensagens.
   */
  /**
   * 🗂️ O recorte mudou (outro projeto, ou o papel nele): a lista relê e o stream reabre com o recorte novo. Só se a caixa de
   * entrada já começou (`load` rodou): antes disso, quem começar lê já com o recorte de agora.
   */
  function rescope(admin: boolean): Promise<void> | undefined {
    if (!generation) return undefined
    if (stream) subscribe(admin)
    return load(admin)
  }

  function reconnect(): boolean {
    if (!stream || live.value) return false
    subscribe(subscribedAdmin)
    return true
  }

  function unsubscribe(): void {
    stream?.abort()
    stream = undefined
    live.value = false
  }

  /** Logout: zera lista, contadores e a conversa selecionada, e fecha a assinatura. Respostas em voo ficam obsoletas. */
  function reset(): void {
    generation++
    unsubscribe()
    clearTimeout(activityTimer)
    activity.value = {}
    all = []
    items.value = []
    total.value = 0
    everyone.value = false
    facets.value = undefined
    archivedCount.value = 0
    archivedItems.value = []
    archivedLoading.value = false
    view.value = 'inbox'
    actionError.value = undefined
    page.value = 1
    scope.value = 'mine'
    loading.value = false
    error.value = undefined
    filters.value = { q: '', agentId: '', classification: '' }
    unread.value = new Set()
    running.value = new Set()
    followed = undefined
    channelListeners.clear()
    ackedChannels.clear()
    selectedId.value = undefined
  }

  function find(id: string): IConversation | undefined {
    return items.value.find((item) => item.id === id) ?? all.find((item) => item.id === id) ?? archivedItems.value.find((item) => item.id === id)
  }

  async function share(id: string, shared: boolean): Promise<{ shareId?: string }> {
    const result = await api<{ shared: boolean; shareId?: string }>(`/conversations/${encodeURIComponent(id)}/share`, { method: 'PUT', body: { shared } })
    const conversation = find(id)
    if (conversation) Object.assign(conversation, { shared: result.shared, shareId: result.shareId })
    return result
  }

  /** ✏️ Troca o título: na lista na hora; se o servidor recusar, volta o de antes e o erro sobe. */
  async function rename(id: string, title: string): Promise<void> {
    const swap = (list: IConversation[], value: string | undefined) => list.map((item) => (item.id === id ? { ...item, title: value } : item))
    const before = (items.value.find((item) => item.id === id) ?? all.find((item) => item.id === id))?.title
    items.value = swap(items.value, title)
    all = swap(all, title)
    try {
      await api(`/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } })
    } catch (failure) {
      items.value = swap(items.value, before)
      all = swap(all, before)
      throw failure
    }
  }

  async function remove(id: string): Promise<void> {
    await api(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
    apply({ type: 'conversation.deleted', sessionId: id })
  }

  /**
   * Arquiva (ou desarquiva) na hora e confirma no servidor; se o servidor recusar, desfaz.
   *
   * ⚖️ Reusa `apply` nos dois sentidos, com a sessão como estava: lista, contagem e abas andam juntas, e o
   * evento que o servidor manda depois não conta de novo (a conversa já está no lugar certo).
   */
  async function archive(id: string, archived = true): Promise<void> {
    const before = find(id) ?? archivedItems.value.find((item) => item.id === id)
    if (!before) return
    const unreadBefore = unread.value.has(id)
    actionError.value = undefined
    apply({ type: 'conversation.updated', session: { ...before, archivedAt: archived ? new Date().toISOString() : undefined } })
    // Mexer na lista não é atividade nova.
    if (!unreadBefore && unread.value.has(id)) {
      const next = new Set(unread.value)
      next.delete(id)
      unread.value = next
    }
    try {
      await api(`/conversations/${encodeURIComponent(id)}/archive`, { method: 'PUT', body: { archived } })
    } catch (failure) {
      apply({ type: 'conversation.updated', session: before })
      actionError.value = `Não foi possível ${archived ? 'arquivar' : 'desarquivar'}: ${failure instanceof Error ? failure.message : String(failure)}`
      throw failure
    }
  }

  return {
    rescope,
    archivedCount,
    archivedItems,
    archivedLoading,
    view,
    actionError,
    loadArchived,
    showView,
    archive,
    items,
    total,
    facets,
    scope,
    everyone,
    setEveryone,
    loading,
    error,
    filters,
    unread,
    running,
    activity,
    refreshActivity,
    rename,
    follow,
    refollow,
    openChannel,
    ackChannel,
    onTurn,
    live,
    selectedId,
    hasMore,
    load,
    loadMore,
    setFilters,
    apply,
    select,
    subscribe,
    reconnect,
    unsubscribe,
    reset,
    find,
    share,
    remove,
  }
})
