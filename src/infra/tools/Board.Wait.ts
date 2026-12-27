import { IConversationPanel, IPanelWait, nextReview, PANEL_WAIT_KINDS, TPanelWaitKind } from '@domain/models/ConversationPanel.Model'
import { WATCH_LIMITS } from '@domain/models/Watch.Model'

/** O que a espera de um item bloqueado precisa do gateway (a decisão e o que havia antes: `Turn.Closing`). */
export interface IBoardWaitDesk {
  /** Conversa de delegação: bloqueia só com o motivo, porque quem fala com a pessoa e acorda é a conversa principal. */
  delegated(sessionId: string): Promise<boolean>
  /** Manda o pedido à pessoa dona da conversa (Mensagens) e devolve o id dele. */
  ask(input: { sessionId: string; agentId: string; title: string; body: string }): Promise<string>
  isPending(sessionId: string, requestId: string): boolean
  /** O item foi entregue ou descartado: o pedido dele sai da caixa da pessoa. */
  resolve(sessionId: string, agentId: string, requestId: string): Promise<void>
  /** A hora em que a conversa acorda (ausente = nenhuma). */
  review(sessionId: string, at?: Date): Promise<{ refused?: string }>
}

/** Sem prazo, a espera por outro agente é conferida em um dia: a resposta dele chega sozinha, isto é a rede. */
const AGENT_MINUTES = 24 * 60

export const WAIT_SCHEMA = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [...PANEL_WAIT_KINDS],
      description: 'person = a decision, access or approval; agent = another agent delivers; time = a date or an outside event',
    },
    ask: { type: 'string', description: 'person: the self-contained question; it goes to their Messages inbox and the reply comes back here' },
    request: { type: 'string', description: 'person: instead of ask, what you already asked: notify request id (m_…) or open board question (q…). Several items may share one' },
    minutes: {
      type: 'number',
      description: `time (required) and agent (default ${AGENT_MINUTES}): when this conversation is woken to check, ${WATCH_LIMITS.minWakeMinutes} to ${WATCH_LIMITS.maxMinutes}`,
    },
  },
  required: ['kind'],
  additionalProperties: false,
  description: 'add/update with status=blocked (required): what it waits for. The gateway wakes this conversation when the wait is over.',
} as const

/** Confere e resolve a espera pedida. Lança com o motivo quando falta algo (nada foi gravado nem mandado). */
export async function settleWait(
  desk: IBoardWaitDesk,
  panel: IConversationPanel,
  item: { title: string; current?: IPanelWait },
  raw: unknown,
  context: { sessionId: string; agentId: string; now: Date },
): Promise<IPanelWait> {
  const alive = (id: string) => {
    const question = panel.questions.find((candidate) => candidate.id === id)
    return question ? !question.answer : desk.isPending(context.sessionId, id)
  }
  // Só mexeu no texto do item: a espera que ainda vale continua.
  const current = item.current
  if (raw === undefined && current && (current.request ? alive(current.request) : !!current.until && Date.parse(current.until) > context.now.getTime())) return current
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as { kind?: unknown; ask?: unknown; request?: unknown; minutes?: unknown }
  if (!PANEL_WAIT_KINDS.includes(input.kind as TPanelWaitKind))
    throw new Error(`waitsFor: required when blocked — { kind: ${PANEL_WAIT_KINDS.join(' | ')} }. If it waits for nothing, do it, or drop it`)
  const kind = input.kind as TPanelWaitKind
  if (kind !== 'person') {
    const minutes = input.minutes === undefined && kind === 'agent' ? AGENT_MINUTES : Number(input.minutes)
    if (!Number.isFinite(minutes) || minutes < WATCH_LIMITS.minWakeMinutes || minutes > WATCH_LIMITS.maxMinutes)
      throw new Error(`waitsFor.minutes: ${WATCH_LIMITS.minWakeMinutes} to ${WATCH_LIMITS.maxMinutes} (7 days; to wait longer, block it again when you wake)`)
    return { kind, until: new Date(context.now.getTime() + minutes * 60_000).toISOString() }
  }
  const request = typeof input.request === 'string' ? input.request.trim() : ''
  if (request) {
    if (!alive(request)) throw new Error(`waitsFor.request: ${request} is not an unanswered request or question of this conversation; ask again with waitsFor.ask`)
    return { kind, request }
  }
  // Já pediu e a pessoa ainda não respondeu: a mesma espera, sem uma segunda mensagem.
  if (current?.kind === 'person' && current.request && alive(current.request)) return current
  const ask = typeof input.ask === 'string' ? input.ask.trim() : ''
  if (!ask) throw new Error('waitsFor.ask: the question for the person (or waitsFor.request, what you already asked)')
  return { kind, request: await desk.ask({ sessionId: context.sessionId, agentId: context.agentId, title: item.title, body: ask }) }
}

/** Depois de gravar: a hora de acordar acompanha o board, e o pedido do item que acabou sai da caixa da pessoa. Devolve o que o agente precisa saber. */
export async function afterBoardChange(
  desk: IBoardWaitDesk,
  before: IConversationPanel,
  after: IConversationPanel,
  context: { sessionId: string; agentId: string; now: Date },
): Promise<string> {
  for (const item of before.items) {
    const request = item.waitsFor?.request
    if (!request?.startsWith('m_')) continue
    const now = after.items.find((candidate) => candidate.id === item.id)
    const over = now?.status === 'done' || now?.status === 'dropped'
    if (over && !after.items.some((other) => other.waitsFor?.request === request)) await desk.resolve(context.sessionId, context.agentId, request).catch(() => undefined)
  }
  const { refused } = await desk
    .review(context.sessionId, nextReview(after, context.now))
    .catch((error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }))
  return refused ? `\nThe gateway could NOT arm the wake-up for the blocked item: ${refused}` : ''
}
