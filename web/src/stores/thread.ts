import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api, ApiError, openStream } from '@/lib/api'
import { readSse } from '@/lib/sse'
import type { IAgent, IAgentEvent, IConversation, ISessionState, ITodoItem, ITurn, ITurnInterjection, IUsage, IWatchItem, TMode } from '@/lib/types'
import { levelsOf, resolveChoice } from '@/lib/agentChoice'
import { useAgentsStore } from './agents'
import { useConversationsStore, type TTurnFrame } from './conversations'
import { useProjectsStore } from './projects'

export interface IDraft {
  agentId: string
  mode: TMode
  tools: boolean
  /** Um dos providers do agente; vai junto do modelo. */
  provider?: string
  model?: string
  reasoning?: string
  /** O repositório do projeto (`repositories/<nome>`) e a worktree dele em que o agente trabalha. */
  repository?: string
  worktree?: string
}

export interface IPendingTool {
  tool: string
  status: 'running' | 'done' | 'error'
  message?: string
}

/** O turno que está acontecendo agora, montado a partir do stream. */
export interface IPendingTurn {
  request: string
  files: number
  text: string
  reasoning: string
  tools: IPendingTool[]
  usage?: IUsage
  warnings: string[]
  /** As mensagens que entraram no meio do turno (`message.injected`), na posição do texto em que entraram. */
  interjections: ITurnInterjection[]
  aborted: boolean
  error?: string
}

export interface IOutgoingFile {
  name: string
  mimeType: string
  data: string
}

export interface ISendOptions {
  /** A conversa nova nasceu (o `POST /sessions` voltou), antes do turno: a tela troca a rota sem esperar o fim. */
  onCreated?: (id: string) => void
}

/** `ok: false` = a mensagem NÃO foi registrada (quem chamou devolve o texto à caixa). `created`: sessão que nasceu aqui. */
export interface ISendResult {
  ok: boolean
  created?: string
}

type TDraftAgent = Pick<IAgent, 'providers' | 'modes' | 'allowedTools' | 'reasoningEfforts'>

/**
 * Ajusta o rascunho ao agente COMO ESTÁ AGORA: a lista de agentes muda (modelo desativado, provider
 * que saiu, lane que saiu) e o rascunho guardava a escolha de antes. Provider + modelo ou lane que não
 * existem mais voltam ao padrão do agente; o nível de raciocínio que o modelo não aceita volta ao padrão.
 * `lanesOf` diz as lanes do provider escolhido (assinatura só roda a agent); ausente, todas.
 *
 * ⚖️ Pura e exportada: é a regra do rascunho, e testá-la não pode depender de tela.
 */
export function reconcileDraft(draft: IDraft, agent: TDraftAgent, lanesOf?: (providerId: string) => readonly TMode[] | undefined): IDraft {
  const choice = resolveChoice(agent, { provider: draft.provider, model: draft.model })
  const lanes = (choice && lanesOf?.(choice.provider)) ?? ['chat', 'agent']
  const modes = agent.modes.filter((mode) => lanes.includes(mode))
  const mode = modes.includes(draft.mode) ? draft.mode : (modes[0] ?? agent.modes[0] ?? 'chat')
  const tools = mode === 'chat' && draft.tools && agent.allowedTools.length > 0
  const levels = levelsOf(agent, choice)
  const reasoning = draft.reasoning && levels.includes(draft.reasoning) ? draft.reasoning : undefined
  return {
    agentId: draft.agentId,
    mode,
    tools,
    provider: choice?.provider,
    model: choice?.model,
    reasoning,
    ...(draft.repository ? { repository: draft.repository } : {}),
    ...(draft.repository && draft.worktree ? { worktree: draft.worktree } : {}),
  }
}

/** As ferramentas de vigia: o resultado de qualquer uma muda a faixa "Vigiando". */
const WATCH_TOOLS = new Set(['watch_start', 'wake_me', 'watch_list', 'watch_stop'])

const isNotFound = (failure: unknown): boolean => failure instanceof ApiError && failure.status === 404
/** O texto de uma falha. No 422 o motivo vem campo a campo nos detalhes: "Request body is invalid" sozinho não diz o que fazer. */
const messageOf = (failure: unknown): string => {
  const reasons = failure instanceof ApiError ? Object.values(failure.fieldIssues).flat() : []
  if (reasons.length) return reasons.join('; ')
  return failure instanceof Error ? failure.message : String(failure)
}

/**
 * A conversa aberta: o histórico gravado, a sessão viva (se houver) e o turno em andamento.
 *
 * ⚖️ CONVERSA GRAVADA E SESSÃO VIVA SÃO COISAS DISTINTAS no gateway, com o MESMO id. O histórico
 * sobrevive ao restart; a sessão não. Sem sessão viva a conversa abre só para leitura — o provider
 * já esqueceu o contexto, e mandar mensagem "nela" seria conversar com um estado que não existe.
 */
/** Quantos turnos a conversa abre (os mais recentes) e quantos cada rolagem para cima traz. */
export const TURN_PAGE = 5

/** Quantas conversas visitadas ficam guardadas (a mais antiga sai primeiro). */
export const CACHE_LIMIT = 10

/** O que as telas de uma conversa guardam além do histórico (a contagem do Board, as filhas…): volta junto com ela. */
export interface IThreadAux {
  panelCount?: number
  plansWaiting?: number
  changesCount?: number
  /** Os arquivos que o agente entregou na conversa (o contador do item Arquivos). */
  deliveredCount?: number
  children?: IConversation[]
}

/** Uma conversa já visitada, como estava ao sair dela: abre na hora e se atualiza por trás (ver `open`). */
interface ISnapshot {
  header?: IConversation
  agentId?: string
  turns: ITurn[]
  hasOlder: boolean
  readOnly: boolean
  liveSession?: boolean
  session?: ISessionState
  suggestion?: { index: number; text: string }
  todos: ITodoItem[]
  watches: IWatchItem[]
  aux: IThreadAux
  /** O turno que rodava quando a pessoa saiu (a mensagem dela e o que já tinha saído): volta com a conversa. */
  pending?: IPendingTurn
}

/** O histórico gravado como a rota devolve (com janela, `hasMore` diz se há turno antes do primeiro). */
type THistory = { agentId?: string; conversation?: IConversation; turns: ITurn[]; hasMore?: boolean; readOnly?: boolean }

export const useThreadStore = defineStore('thread', () => {
  const sessionId = ref<string>()
  const header = ref<IConversation>()
  /** O agente da conversa, como a rota de turnos o diz — vale quando o cabeçalho não está na lista (outro projeto). */
  const agentId = ref<string>()
  const turns = ref<ITurn[]>([])
  const loading = ref(false)
  /**
   * ⚖️ A JANELA: a conversa abre com os `TURN_PAGE` turnos mais recentes e traz os anteriores ao rolar para cima
   * (`loadOlder`). `windowed: false` (o construtor, que procura rascunhos na conversa inteira) carrega tudo.
   */
  const windowed = ref(true)
  const hasOlder = ref(false)
  /** A conversa é de OUTRA pessoa (o admin abriu): só leitura — o gateway recusa mensagem de quem não é o dono. */
  const readOnly = ref(false)
  const loadingOlder = ref(false)
  /**
   * A sugestão de próximo passo que chegou ao vivo (`turn.suggestion`): guardada à parte porque uma releitura que saiu antes
   * dela devolveria o turno sem. `nextSuggestion`: a do ÚLTIMO turno, se nada está rodando.
   */
  const suggestion = ref<{ index: number; text: string }>()
  const nextSuggestion = computed(() => {
    const last = turns.value.at(-1)
    if (!last || pending.value || sending.value) return undefined
    return last.suggestion ?? (suggestion.value?.index === last.index ? suggestion.value.text : undefined)
  })
  /** O índice do próximo turno: o do último carregado + 1 (com janela, o tamanho da lista não é o índice). */
  const nextIndex = () => (turns.value.at(-1)?.index ?? -1) + 1
  const error = ref<string>()
  /**
   * ⚖️ Abriu a partir do que já tinha (a conversa visitada): a tela mostra o guardado e o servidor confirma por trás.
   * As leituras secundárias (Board, filhas, aprovações) esperam por isto e por `loading`.
   */
  const revalidating = ref(false)
  /** O que as telas guardam da conversa aberta além do histórico (ver `IThreadAux`). */
  const aux = ref<IThreadAux>({})
  /** `undefined` enquanto pergunta ao gateway. */
  const liveSession = ref<boolean>()
  /** O modelo e o raciocínio em vigor na sessão viva (ver `reconfigure`). */
  const session = ref<ISessionState>()
  const draft = ref<IDraft>()
  const pending = ref<IPendingTurn>()
  const sending = ref(false)
  /** Um turno que outro começou (a API, um agendamento, outra aba), acompanhado pelo `/live`: o botão parar vale para ele. */
  const following = ref(false)
  /** A lista de tarefas que o agente mantém na conversa (`update_todos`); vazia = nenhuma. */
  const todos = ref<ITodoItem[]>([])
  /** As vigias armadas na conversa (`watch_start`, `wake_me`): o que o gateway está esperando por ela; vazia = nenhuma. */
  const watches = ref<IWatchItem[]>([])
  /** Sobe a cada resultado das ferramentas do board (`board`, `plan` e o alias obsoleto `conversation_panel`): o board aberto se relê. */
  const panelVersion = ref(0)
  /** 👁️ Sobe a cada ferramenta de navegador (Playwright: `browser_*`): a tela oferece (e abre) o navegador ao vivo. */
  const browserVersion = ref(0)
  /** As mensagens mandadas com o turno rodando que ainda não entraram nele (`whileBusy: 'queue'`). */
  const queued = ref<string[]>([])
  /** O que estava na fila quando o turno parou: volta para a caixa de texto (o servidor descartou). */
  const leftover = ref<string>()

  /**
   * As conversas já visitadas, da mais antiga à mais nova (`Map` guarda a ordem: sair e reentrar move para o fim).
   * ⛔ A chave é só o id da conversa: nada de uma aparece na outra. Esquecidas no logout (`reset`).
   */
  const visited = new Map<string, ISnapshot>()

  /** Guarda a conversa aberta (se carregou direito) para a próxima visita; passa do limite, sai a mais antiga. */
  function remember(): void {
    const id = sessionId.value
    if (!id || draft.value || !windowed.value || loading.value || error.value || liveSession.value === undefined) return
    visited.delete(id)
    visited.set(id, {
      header: header.value,
      agentId: agentId.value,
      turns: [...turns.value],
      hasOlder: hasOlder.value,
      readOnly: readOnly.value,
      liveSession: liveSession.value,
      session: session.value,
      suggestion: suggestion.value,
      todos: [...todos.value],
      watches: [...watches.value],
      aux: { ...aux.value },
      ...((sending.value || following.value) && pending.value ? { pending: copyPending(pending.value) } : {}),
    })
    while (visited.size > CACHE_LIMIT) visited.delete(visited.keys().next().value as string)
  }

  /** Quais conversas estão guardadas (da mais antiga à mais nova) — para a tela e os testes. */
  const cachedIds = () => [...visited.keys()]

  let inFlight: AbortController | undefined
  /** O turno de fora que a tela está montando (ver `onLive`), pelo stream da caixa de entrada. */
  let followed: IPendingTurn | undefined
  const inbox = useConversationsStore()
  inbox.onTurn(onLive)
  /**
   * ⚠️ Muda a cada troca de conversa (open, startDraft, reset). O `send` guarda o número com que
   * começou: se mudou, o stream é de OUTRA conversa e nada dele pode tocar o estado de agora.
   */
  let generation = 0
  /** Sessão que nasceu num envio que falhou depois: a próxima tentativa que der certo ainda tem de trocar a rota. */
  let unrouted: string | undefined
  /**
   * O turno em curso voltou do guardado (ver `remember`): fica na tela até o acompanhamento mandar o de verdade
   * (`turn.started`) ou até o histórico mostrar que ele já foi gravado. Sem isso, a mensagem enviada sumia por uns segundos.
   */
  let restored = false

  /**
   * Passa para outra conversa: derruba o stream em andamento e invalida o que ele ainda entregar. `switching`: vai abrir
   * outra logo em seguida — não manda deixar de acompanhar (o `open` troca o acompanhamento depois do histórico; até lá,
   * o turno ao vivo da de antes é ignorado em `onLive`). Eram dois pedidos a cada troca.
   */
  function leave(switching = false): number {
    inFlight?.abort()
    inFlight = undefined
    if (!switching) inbox.follow(undefined)
    followed = undefined
    following.value = false
    sending.value = false
    unrouted = undefined
    queued.value = []
    leftover.value = undefined
    return ++generation
  }

  async function open(id: string, known?: IConversation, options: { all?: boolean } = {}): Promise<void> {
    // A que estava aberta fica guardada (com o que ela tinha na tela) para a próxima visita.
    remember()
    const current = leave(true)
    const cached = options.all ? undefined : visited.get(id)
    // Visitar de novo a põe como a mais recente (a que sai primeiro é a mais antiga).
    if (cached) {
      visited.delete(id)
      visited.set(id, cached)
    }
    sessionId.value = id
    header.value = known ?? cached?.header
    agentId.value = cached?.agentId
    draft.value = undefined
    pending.value = cached?.pending ? copyPending(cached.pending) : undefined
    restored = !!cached?.pending
    const cachedLast = cached?.turns.at(-1)?.index ?? -1
    // ⚖️ Conversa já visitada: aparece na hora, como estava; o servidor confirma por trás (`revalidate`). A primeira visita carrega do zero.
    turns.value = cached ? [...cached.turns] : []
    windowed.value = !options.all
    hasOlder.value = cached?.hasOlder ?? false
    readOnly.value = cached?.readOnly ?? false
    suggestion.value = cached?.suggestion
    todos.value = cached ? [...cached.todos] : []
    watches.value = cached ? [...cached.watches] : []
    liveSession.value = cached?.liveSession
    session.value = cached?.session
    aux.value = cached ? { ...cached.aux } : {}
    error.value = undefined
    loading.value = !cached
    revalidating.value = !!cached
    // O turno que está rodando aparece já: o acompanhamento começa sem esperar o histórico (o `turn.started` traz o que já saiu).
    if (cached) inbox.follow(id)

    try {
      let unsure = false
      let historyFailure: string | undefined
      let notFound = false
      const [history, live] = await Promise.all([
        api<THistory>(`/conversations/${encodeURIComponent(id)}/turns`, windowed.value ? { query: { limit: TURN_PAGE } } : {}).catch((failure): THistory => {
          if (isNotFound(failure)) notFound = true
          else historyFailure = messageOf(failure)
          return { turns: [] }
        }),
        api<ISessionState>(`/sessions/${encodeURIComponent(id)}`).catch((failure) => {
          // ⚠️ Só o 404 diz "a sessão não existe". Rede ou 5xx não provam nada: marcar "não ativa" trancaria a conversa por um tropeço.
          if (!isNotFound(failure)) unsure = true
          return undefined
        }),
      ])
      if (current !== generation) return
      if (cached && historyFailure) {
        // Por trás, uma falha não apaga o que a pessoa já está vendo: fica o guardado, que a próxima leitura confirma.
        return
      }
      if (cached && !notFound) mergeHistory(history)
      // O turno guardado já foi gravado enquanto a pessoa estava fora: o histórico o trouxe, o pendente sai.
      if (restored && (turns.value.at(-1)?.index ?? -1) > cachedLast) {
        restored = false
        pending.value = undefined
      } else {
        turns.value = history.turns
        hasOlder.value = history.hasMore === true
      }
      readOnly.value = history.readOnly === true
      agentId.value = 'agentId' in history ? history.agentId : undefined
      // ⚖️ A conversa fora da caixa de entrada (a delegada, a de outra pessoa) não tem cabeçalho na lista: vem com o histórico.
      if (!known && 'conversation' in history && history.conversation) header.value = history.conversation
      liveSession.value = !!live || unsure
      session.value = live ? { place: live.place, provider: live.provider, model: live.model, reasoning: live.reasoning } : undefined
      // Depois do histórico: o turno em curso (`turn.started`) entra depois dos já gravados. Também na conversa
      // encerrada: a API a retoma ao mandar um turno, e ele aparece aqui.
      inbox.follow(id)
      // O que é secundário (tarefas, vigias) vem DEPOIS do que desenha a conversa.
      void loadTodos(id, current)
      void loadWatches(id, current)
      if (historyFailure) error.value = `Não foi possível carregar o histórico: ${historyFailure}`
      else if (unsure && !cached) error.value = 'Não foi possível confirmar se a sessão está ativa. Tente de novo em instantes.'
    } catch (failure) {
      if (current === generation) error.value = messageOf(failure)
    } finally {
      if (current === generation) {
        loading.value = false
        revalidating.value = false
      }
    }
  }

  /**
   * A releitura de uma conversa já aberta (a mais recente do servidor) entra no que está na tela: os turnos mais novos
   * trocam os de mesmo índice, os anteriores já carregados ficam. Se passaram mais turnos do que a janela traz, o buraco
   * não se mostra: ficam só os da releitura, e os de antes voltam ao rolar para cima. Nunca troca por algo mais curto.
   */
  function mergeHistory(history: THistory): void {
    const fetched = history.turns
    const firstFetched = fetched[0]?.index
    if (firstFetched === undefined) return
    if ((turns.value.at(-1)?.index ?? -1) > (fetched.at(-1)?.index ?? -1)) return
    const older = turns.value.filter((turn) => turn.index < firstFetched)
    const gap = older.length > 0 && (older.at(-1)?.index ?? 0) + 1 < firstFetched
    turns.value = gap ? fetched : [...older, ...fetched]
    hasOlder.value = older.length > 0 && !gap ? hasOlder.value : history.hasMore === true
  }

  /** Conversa nova: ainda sem sessão. A sessão nasce na primeira mensagem. */
  function startDraft(next: IDraft): void {
    remember()
    leave()
    sessionId.value = undefined
    header.value = undefined
    turns.value = []
    hasOlder.value = false
    readOnly.value = false
    windowed.value = true
    suggestion.value = undefined
    todos.value = []
    watches.value = []
    pending.value = undefined
    error.value = undefined
    liveSession.value = true
    session.value = undefined
    aux.value = {}
    revalidating.value = false
    draft.value = next
  }

  function setHeader(conversation: IConversation | undefined): void {
    if (conversation && conversation.id === sessionId.value) header.value = conversation
  }

  /**
   * Relê o histórico gravado — o turno chega ao banco um instante depois do fim do stream. Com janela, só a parte aberta: do
   * primeiro turno carregado em diante (ou os mais recentes, se nada está carregado).
   */
  async function refresh(): Promise<void> {
    const id = sessionId.value
    if (!id) return
    const first = turns.value[0]?.index
    const query = !windowed.value ? undefined : first === undefined ? { limit: TURN_PAGE } : { after: first - 1 }
    const history = await api<THistory>(`/conversations/${encodeURIComponent(id)}/turns`, query ? { query } : {}).catch(() => undefined)
    if (history && id === sessionId.value && history.turns.length >= turns.value.length) {
      turns.value = history.turns
      if (windowed.value) hasOlder.value = history.hasMore === true
    }
  }

  /** Traz os `TURN_PAGE` turnos anteriores ao primeiro carregado (a rolagem chegou ao topo). Devolve se trouxe algum. */
  async function loadOlder(): Promise<boolean> {
    const id = sessionId.value
    const first = turns.value[0]?.index
    if (!id || first === undefined || !hasOlder.value || loadingOlder.value) return false
    const mine = generation
    loadingOlder.value = true
    try {
      const history = await api<THistory>(`/conversations/${encodeURIComponent(id)}/turns`, { query: { limit: TURN_PAGE, before: first } })
      if (mine !== generation || id !== sessionId.value) return false
      const older = history.turns.filter((turn) => turn.index < first)
      turns.value = [...older, ...turns.value]
      hasOlder.value = history.hasMore === true
      return older.length > 0
    } catch {
      return false
    } finally {
      if (mine === generation) loadingOlder.value = false
    }
  }

  /**
   * Manda a mensagem. Devolve `ok` (a mensagem ficou registrada?) e o id da sessão quando ela nasce
   * aqui — quem chamou troca a rota para ela.
   *
   * ⚠️ Um turno SEM resposta não fica no histórico como enviado: o texto volta para quem digitou
   * (`ok: false`) e o erro aparece. Só a parada pedida pelo usuário mantém o turno, marcado como interrompido.
   */
  async function send(text: string, files: IOutgoingFile[], options: ISendOptions = {}): Promise<ISendResult> {
    if (sending.value || following.value) return enqueue(text, files)
    const mine = generation
    const stale = () => mine !== generation
    sending.value = true
    error.value = undefined
    let ok = false
    const controller = new AbortController()
    inFlight = controller
    // ⚖️ A bolha com o pedido e os três pontos entram NA HORA, antes de qualquer resposta do servidor (criar a sessão
    // pode demorar: repositório, worktree). Falhou, ela sai e o texto volta para a caixa.
    const turn: IPendingTurn = { request: text, files: files.length, text: '', reasoning: '', tools: [], warnings: [], interjections: [], aborted: false }
    pending.value = turn
    /** O servidor aceitou a mensagem: o stream do turno abriu. */
    let streaming = false

    try {
      if (!sessionId.value) {
        if (!draft.value) throw new Error('Escolha um agente para começar.')
        const { agentId, mode, tools, provider, model, reasoning, repository, worktree } = draft.value
        const born = (
          await api<{ id: string }>('/sessions', {
            method: 'POST',
            // O projeto atual: num agente global (o Atlas), é nele que a conversa nasce.
            body: { agentId, mode, tools: mode === 'chat' && tools, provider, model, reasoning, projectId: useProjectsStore().current, repository, worktree },
            signal: controller.signal,
          })
        ).id
        if (stale()) return { ok: false }
        sessionId.value = born
        liveSession.value = true
        inbox.follow(born)
        if (model) session.value = { provider, model, reasoning }
        // A conversa nasceu: quem pediu troca a rota já (o stream segue, a sessão aberta é a mesma). Sem quem avise, troca no fim.
        if (options.onCreated) options.onCreated(born)
        else unrouted = born
      }

      const id = sessionId.value

      const body = await openStream(`/sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { message: text, files }, signal: controller.signal })
      streaming = true
      for await (const frame of readSse(body)) {
        if (stale()) return { ok: false }
        applyEvent(turn, frame.data as IAgentEvent)
      }
      if (stale()) return { ok: false }

      pending.value = undefined
      if (turn.error && !turn.text && !turn.tools.length && !turn.aborted) {
        // O stream terminou em erro sem nenhuma resposta: não é um turno, é uma falha.
        error.value = turn.error
        return { ok: false }
      }
      turns.value = [...turns.value, settled(id, turn, nextIndex(), session.value)]
      // A sessão que estava encerrada foi RETOMADA pelo gateway ao receber a mensagem: volta a contar como viva. E relê o
      // provedor e o modelo: a troca de provedor (cota esgotada) pode tê-los mudado no meio do turno.
      if (liveSession.value === false) liveSession.value = true
      void reloadSession(id)
      // O primeiro turno de uma conversa nova grava a conversa só no fim: as tarefas dele se leem depois disso.
      const usedTodos = turn.tools.some((tool) => isTodoTool(tool.tool))
      setTimeout(() => void refresh().then(() => (usedTodos ? loadTodos(id) : undefined)), 600)
      // A vigia que disparou no meio do turno entrou na fila dele e já saiu da lista.
      void loadWatches(id)
      ok = true
    } catch (failure) {
      // A conversa mudou no meio: o erro (inclusive o AbortError do `open`) é do stream antigo, não desta tela.
      if (stale()) return { ok: false }
      const aborted = failure instanceof DOMException && failure.name === 'AbortError'

      // 📱 A conexão caiu (o iPhone corta o stream quando o app vai para segundo plano: "Load failed"). O turno segue no
      // servidor: nada de erro nem de turno "interrompido" — a tela volta a acompanhar e recebe o que já saiu.
      // Só depois de o stream abrir: antes, o servidor pode nem ter recebido a mensagem (ela volta para a caixa, com o erro).
      if (!aborted && streaming && isConnectionDrop(failure)) {
        ok = true
        reattach()
      } else if (aborted && sessionId.value) {
        turns.value = [...turns.value, settled(sessionId.value ?? '', { ...(pending.value ?? turn), aborted: true }, nextIndex(), session.value)]
        ok = true
      } else if (!aborted) {
        const partial = pending.value ?? turn
        pending.value = undefined
        if (partial?.text) {
          // Já chegou resposta: o turno existe, mesmo interrompido pela falha.
          turns.value = [...turns.value, settled(sessionId.value ?? '', partial, nextIndex(), session.value)]
          ok = true
        }
        error.value = describe(failure)
      }
      pending.value = undefined
    } finally {
      if (!stale()) {
        if (inFlight === controller) inFlight = undefined
        sending.value = false
        settleQueue()
      }
    }

    // ⚠️ Falhou: não troca a rota (a caixa de texto some junto com a tela); a sessão fica para a próxima tentativa.
    if (!ok) return { ok }
    const created = unrouted
    unrouted = undefined
    return { ok, created }
  }

  /**
   * A mensagem com o turno rodando: entra NELE (o servidor a põe na fila, 202), e aparece como "na fila" até o
   * `message.injected`. ⚠️ Anexo não entra na fila: só fora do turno.
   */
  async function enqueue(text: string, files: IOutgoingFile[]): Promise<ISendResult> {
    const id = sessionId.value
    if (!id) return { ok: false }
    if (files.length) {
      error.value = 'Anexo só vai com o turno parado: espere ele acabar, ou pare.'
      return { ok: false }
    }
    error.value = undefined
    try {
      const result = await api<{ queued?: boolean }>(`/sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { message: text, whileBusy: 'queue' } })
      if (result?.queued && id === sessionId.value) queued.value = [...queued.value, text]
      return { ok: true }
    } catch (failure) {
      // O turno acabou no caminho: a mensagem rodou como um turno normal (a resposta era o stream dele).
      if (failure instanceof ApiError && failure.status === 200) {
        void refresh()
        return { ok: true }
      }
      error.value = describe(failure)
      return { ok: false }
    }
  }

  /** O turno acabou: o que ainda estava na fila não entrou (o servidor descartou, com aviso) e volta para a caixa. */
  function settleQueue(): void {
    if (queued.value.length) leftover.value = queued.value.join('\n\n')
    queued.value = []
  }

  /** O turno que outro começou (a API, um agendamento, outra aba). O desta aba chega pelo próprio stream. */
  function onLive(frame: TTurnFrame): void {
    // A sugestão de próximo passo chega depois do turno (também do desta aba): entra no turno dela, se ele está carregado.
    if (frame.type === 'turn.suggestion') {
      if (frame.sessionId === sessionId.value) suggestion.value = { index: frame.index, text: frame.text }
      return
    }
    if (sending.value || frame.sessionId !== sessionId.value) return
    if (frame.type === 'turn.started') {
      restored = false
      const turn: IPendingTurn = { request: frame.turn.request, files: 0, text: '', reasoning: '', tools: [], warnings: [], interjections: [], aborted: false }
      followed = turn
      following.value = true
      if (liveSession.value === false) {
        liveSession.value = true
        void reloadSession(frame.sessionId)
      }
      for (const event of frame.turn.events) applyEvent(turn, event)
      pending.value = { ...turn, tools: [...turn.tools], interjections: [...turn.interjections] }
      // O turno que a própria vigia abriu: ela já disparou, a faixa some agora e não no fim dele.
      void loadWatches()
    } else if (frame.type === 'turn.event' && followed) {
      applyEvent(followed, frame.event)
    } else if ((frame.type === 'turn.finished' || frame.type === 'turn.idle') && !followed && restored) {
      // O turno guardado acabou antes de o acompanhamento mandá-lo: a releitura o traz, e só então o pendente sai.
      restored = false
      void refresh().finally(() => {
        if (!following.value && !sending.value) pending.value = undefined
      })
    } else if ((frame.type === 'turn.finished' || frame.type === 'turn.idle') && followed) {
      followed = undefined
      following.value = false
      settleQueue()
      // O turno já está gravado: a releitura o traz, e só então o pendente sai (sem piscar).
      void refresh().finally(() => {
        if (!following.value && !sending.value) pending.value = undefined
        void loadTodos()
        void loadWatches()
      })
      void reloadSession(frame.sessionId)
    }
  }

  /** O provider e o modelo da sessão (retomada agora), para o cabeçalho e o seletor de modelo. */
  async function reloadSession(id: string): Promise<void> {
    const live = await api<ISessionState>(`/sessions/${encodeURIComponent(id)}`).catch(() => undefined)
    if (live && sessionId.value === id) session.value = sessionState(live)
  }

  /** O texto do erro de envio — e o que ele implica: 404 = sessão encerrada; 409 `model_disabled` = relê os agentes. */
  function describe(failure: unknown): string {
    if (failure instanceof ApiError && failure.status === 404 && sessionId.value) {
      liveSession.value = false
      return 'Falha ao enviar: esta conversa não existe mais no gateway. Comece uma nova conversa.'
    }
    if (failure instanceof ApiError && failure.status === 409 && failure.code === 'not_resumable')
      return 'Esta conversa não pode ser retomada: é de um subagente, que só abre por delegação.'
    if (failure instanceof ApiError && failure.status === 409 && failure.code === 'model_disabled') {
      // O modelo saiu do ar: a lista de agentes de agora diz quais ainda servem (e o rascunho se ajusta a ela).
      void useAgentsStore()
        .load()
        .catch(() => undefined)
      return failure.message
    }
    return messageOf(failure)
  }

  /**
   * Troca o provider, o modelo e/ou o raciocínio da sessão viva — vale a partir da próxima mensagem.
   * Outro provider recebe a transcrição dos turnos (o servidor a monta). `reasoning: null` volta ao padrão
   * do provider. Lança o erro da API (ex.: 409 com um turno em andamento).
   */
  async function reconfigure(change: { provider?: string; model?: string; reasoning?: string | null }): Promise<void> {
    const id = sessionId.value
    if (!id || sending.value) return
    const updated = await api<ISessionState>(`/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: change })
    if (id !== sessionId.value) return
    session.value = { ...sessionState(updated), place: updated.place ?? session.value?.place }
    // A que estava fora da memória foi reaberta pela troca.
    liveSession.value = true
  }

  /** Compacta o contexto da conversa no início da próxima mensagem (o servidor resume e recomeça). */
  /**
   * Compacta: parada, NA HORA (o turno "Compactar o contexto" entra no histórico); respondendo, no começo da próxima
   * rodada. Devolve qual dos dois aconteceu.
   */
  async function compact(): Promise<'done' | 'next-turn' | undefined> {
    const id = sessionId.value
    if (!id) return undefined
    const updated = await api<ISessionState & { compaction?: 'done' | 'next-turn' }>(`/sessions/${encodeURIComponent(id)}/compact`, { method: 'POST', body: { now: true } })
    if (id === sessionId.value) session.value = { ...sessionState(updated), place: session.value?.place }
    if (updated.compaction === 'done') await refresh()
    return updated.compaction
  }

  /** A falha de rede do `fetch` (sem resposta do servidor): Safari "Load failed", Chrome "Failed to fetch", Firefox "NetworkError". */
  function isConnectionDrop(failure: unknown): boolean {
    return failure instanceof TypeError && /load failed|failed to fetch|networkerror|network connection was lost/i.test(failure.message)
  }

  /**
   * 📱 Volta a acompanhar a conversa aberta: relê o histórico e pede de novo o turno em curso pelo stream da caixa (que traz
   * o que já saiu). Vale ao cair o stream do envio e ao voltar para a tela depois de o celular a deixar em segundo plano.
   */
  function reattach(): void {
    const id = sessionId.value
    if (!id) return
    pending.value = undefined
    inbox.refollow()
    void refresh().catch(() => undefined)
  }
  /**
   * 🔄 Puxar para atualizar: relê a conversa aberta. Parada, volta a acompanhar como ao reabrir a tela (`reattach`); com um
   * turno em curso, só relê o histórico (o turno segue pelo stream).
   */
  async function reload(): Promise<void> {
    if (!sessionId.value) return
    if (!sending.value && !following.value) {
      pending.value = undefined
      inbox.refollow()
    }
    await refresh().catch(() => undefined)
  }
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && sessionId.value && !sending.value && !following.value) reattach()
    })

  /** Logout: esquece tudo da conversa aberta e derruba o stream, para a próxima conta não herdar nada. */
  function reset(): void {
    visited.clear()
    leave()
    sessionId.value = undefined
    header.value = undefined
    turns.value = []
    hasOlder.value = false
    readOnly.value = false
    loadingOlder.value = false
    suggestion.value = undefined
    todos.value = []
    watches.value = []
    loading.value = false
    revalidating.value = false
    aux.value = {}
    error.value = undefined
    liveSession.value = undefined
    session.value = undefined
    draft.value = undefined
    pending.value = undefined
  }

  async function stop(): Promise<void> {
    const id = sessionId.value
    inFlight?.abort()
    if (id) await api(`/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => undefined)
  }

  /** Relê as tarefas da conversa. `expected`: a geração em que foi pedida — de outra conversa, a resposta não vale. */
  async function loadTodos(id = sessionId.value, expected = generation): Promise<void> {
    if (!id) return
    const result = await api<{ items: ITodoItem[] }>(`/conversations/${encodeURIComponent(id)}/todos`).catch(() => undefined)
    if (result && expected === generation && sessionId.value === id) todos.value = result.items
  }

  /** Relê as vigias armadas na conversa. Mesma regra de geração do `loadTodos`. */
  async function loadWatches(id = sessionId.value, expected = generation): Promise<void> {
    if (!id) return
    const result = await api<{ watches: IWatchItem[] }>(`/sessions/${encodeURIComponent(id)}/watches`).catch(() => undefined)
    if (result && expected === generation && sessionId.value === id) watches.value = result.watches ?? []
  }

  /** Cancela uma vigia pela tela. A conversa não recebe aviso de vigia cancelada. */
  async function stopWatch(watchId: string): Promise<boolean> {
    const id = sessionId.value
    if (!id) return false
    try {
      await api(`/sessions/${encodeURIComponent(id)}/watches/${encodeURIComponent(watchId)}`, { method: 'DELETE' })
      return true
    } catch (failure) {
      error.value = messageOf(failure)
      return false
    } finally {
      await loadWatches(id)
    }
  }

  /** A ferramenta das tarefas, com ou sem o prefixo do servidor MCP local (`mcp__local__update_todos`). */
  const isBrowserTool = (name: unknown) => typeof name === 'string' && /(^|__)browser_[a-z_]+$/.test(name)
  const isPanelTool = (name: unknown) => typeof name === 'string' && ['board', 'plan', 'conversation_panel'].some((tool) => name === tool || name.endsWith(`__${tool}`))
  const isTodoTool = (name: unknown) => typeof name === 'string' && (name === 'update_todos' || name.endsWith('__update_todos'))
  const isWatchTool = (name: unknown) => typeof name === 'string' && WATCH_TOOLS.has(name.split('__').pop() ?? '')

  function applyEvent(turn: IPendingTurn, event: IAgentEvent): void {
    const payload = (event.payload ?? {}) as Record<string, unknown>
    switch (event.type) {
      case 'text.delta':
        turn.text += String(payload.text ?? '')
        break
      case 'reasoning.delta':
        turn.reasoning += String(payload.text ?? '')
        break
      case 'tool.started':
        turn.tools.push({ tool: String(payload.tool), status: 'running' })
        if (isBrowserTool(payload.tool)) browserVersion.value += 1
        break
      case 'tool.result':
      case 'tool.error': {
        const running = [...turn.tools].reverse().find((tool) => tool.tool === payload.tool && tool.status === 'running')
        if (running) {
          running.status = event.type === 'tool.result' ? 'done' : 'error'
          running.message = event.type === 'tool.error' ? String(payload.message ?? '') : undefined
        }
        if (event.type === 'tool.result' && isTodoTool(payload.tool)) void loadTodos()
        if (event.type === 'tool.result' && isWatchTool(payload.tool)) void loadWatches()
        if (event.type === 'tool.result' && isPanelTool(payload.tool)) panelVersion.value += 1
        break
      }
      case 'usage': {
        // O contexto em uso fica até outra chamada informar um novo: o ClaudeChat manda a entrada e a saída
        // em dois eventos, e o segundo não o traz.
        const usage = payload as IUsage
        turn.usage = { ...usage, ...((usage.contextTokens ?? turn.usage?.contextTokens) !== undefined ? { contextTokens: usage.contextTokens ?? turn.usage?.contextTokens } : {}) }
        break
      }
      case 'warning':
        turn.warnings.push(String(payload.message ?? ''))
        break
      case 'message.aborted':
        turn.aborted = true
        break
      case 'message.injected': {
        const text = String(payload.text ?? '')
        turn.interjections.push({ at: turn.text.length, text })
        const waiting = queued.value.indexOf(text)
        if (waiting !== -1) queued.value = queued.value.filter((_item, index) => index !== waiting)
        break
      }
      case 'error':
        turn.error = String(payload.message ?? 'erro')
        break
    }
    // Força o Vue a ver a mudança no objeto aninhado.
    pending.value = { ...turn, tools: [...turn.tools], interjections: [...turn.interjections] }
  }

  return {
    sessionId,
    header,
    agentId,
    turns,
    hasOlder,
    readOnly,
    loadingOlder,
    windowed,
    loadOlder,
    nextSuggestion,
    todos,
    watches,
    stopWatch,
    panelVersion,
    browserVersion,
    loading,
    revalidating,
    aux,
    cachedIds,
    error,
    liveSession,
    session,
    draft,
    pending,
    sending,
    following,
    queued,
    leftover,
    open,
    startDraft,
    setHeader,
    refresh,
    reload,
    send,
    reconfigure,
    compact,
    stop,
    reset,
  }
})

/** O turno do stream no formato do gravado, até a releitura trazer o de verdade. */
function settled(sessionId: string, turn: IPendingTurn, index: number, state?: ISessionState): ITurn {
  return {
    sessionId,
    index,
    at: new Date().toISOString(),
    request: turn.request,
    text: turn.text,
    reasoning: turn.reasoning || undefined,
    model: state?.model,
    provider: state?.provider,
    effort: state?.reasoning,
    toolCalls: turn.tools.map((tool) => ({ tool: tool.tool, error: tool.status === 'error' ? tool.message : undefined })),
    usage: turn.usage,
    warnings: turn.warnings.length ? turn.warnings : undefined,
    ...(turn.interjections.length ? { interjections: turn.interjections } : {}),
    aborted: turn.aborted || undefined,
    error: turn.error,
  }
}

/** O que a tela guarda da sessão viva. */
function sessionState(live: ISessionState): ISessionState {
  return {
    provider: live.provider,
    model: live.model,
    reasoning: live.reasoning,
    place: live.place,
    ...(live.compactNext ? { compactNext: true } : {}),
    ...(live.compactsItself ? { compactsItself: true } : {}),
  }
}

/** Cópia do turno em curso (as listas também: o guardado não muda com o que chega depois). */
function copyPending(turn: IPendingTurn): IPendingTurn {
  return { ...turn, tools: turn.tools.map((tool) => ({ ...tool })), warnings: [...turn.warnings], interjections: [...turn.interjections] }
}
