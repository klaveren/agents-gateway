import { gatewayNotice } from '@domain/Gateway.Notice'
import { UPDATE_TODOS_TOOL } from '@domain/models/ConversationTodo.Model'
import { applyPlanOp, freshPlanFeedback, IPlan, isPlanOp, normalizePlans, PLAN_STATUS_LABEL, PLAN_TOOL, planMarkdown, planStatusOf, TPlanOp } from './ConversationPlan.Model'

/**
 * ⚖️ O BOARD DA CONVERSA (antes "painel"): o documento vivo que o agente mantém enquanto conversa — o objetivo, o que está em andamento,
 * a fila, o que foi entregue (com os links), as decisões e as perguntas para a pessoa. Resolve a conversa longa que se
 * desvia: o agente vê a rota no começo de cada turno (`panelTurnNote`) e o documento sobrevive à compactação.
 *
 * ⚖️ DADOS, não HTML: o agente grava pela ferramenta (`board`; o nome antigo `conversation_panel` segue como alias
 * obsoleto, ver `Tool.Deprecations`), e a tela monta a página. O visual é sempre o
 * mesmo, nada que o agente escreva vira código, e o próprio agente lê o documento de volta para se orientar.
 *
 * ⚖️ Diferente da lista de tarefas (`update_todos`), que são os passos do trabalho de agora: o painel é a conversa inteira.
 */
export type TPanelItemStatus = 'queued' | 'doing' | 'blocked' | 'done' | 'dropped'
export const PANEL_ITEM_STATUSES: readonly TPanelItemStatus[] = ['queued', 'doing', 'blocked', 'done', 'dropped']

/**
 * O status como o modelo o escreve. ⚖️ `update_todos` e os quadros de fora usam outros nomes (`todo`, `in_progress`), e o
 * agente os trazia para cá: a recusa custava uma chamada por item, para um nome que só tem um sentido. Nome sem
 * correspondência certa segue recusado.
 */
const STATUS_ALIASES: Readonly<Record<string, TPanelItemStatus>> = {
  todo: 'queued',
  pending: 'queued',
  in_progress: 'doing',
  'in-progress': 'doing',
  completed: 'done',
  cancelled: 'dropped',
  canceled: 'dropped',
}
export const panelStatus = (raw: string): TPanelItemStatus => (Object.hasOwn(STATUS_ALIASES, raw) ? STATUS_ALIASES[raw] : (raw as TPanelItemStatus))

export interface IPanelLink {
  label: string
  /** Um endereço (`https://…`), o caminho de um arquivo ou o id de uma conversa (`gw_…`). */
  href?: string
}

/**
 * O que um item bloqueado espera (ver `Turn.Closing`). `time` e `agent`: até quando (`until`), quando o gateway acorda a
 * conversa. `person`: o pedido em Mensagens (`m_…`) ou a pergunta do board (`q…`) que ela tem de responder.
 * `later`: a pessoa mandou deixar para depois; não pergunta nem acorda, e a tela diz que foi ela.
 */
export type TPanelWaitKind = 'person' | 'agent' | 'time' | 'later'
export const PANEL_WAIT_KINDS: readonly TPanelWaitKind[] = ['person', 'agent', 'time', 'later']
export interface IPanelWait {
  kind: TPanelWaitKind
  until?: string
  request?: string
}

/** Um pedido da pessoa: o que ela quer, em que pé está e o que foi entregue. */
export interface IPanelItem {
  id: string
  title: string
  detail?: string
  status: TPanelItemStatus
  /** O motivo do bloqueio ou do descarte, ou o resumo da entrega. */
  note?: string
  links?: IPanelLink[]
  /** Bloqueado: o que espera. Sai quando o item muda de estado. */
  waitsFor?: IPanelWait
  /** O agente encerrou o turno sem dar destino a ele, depois de cobrado (ver `Turn.Closing`). Qualquer mudança no item limpa. */
  left?: boolean
  /** Com outro agente (a delegação): quem e em que conversa. */
  delegatedTo?: { agentId: string; sessionId?: string }
  /** O turno em que foi pedido e o em que ficou pronto (ou descartado). */
  askedTurn?: number
  doneTurn?: number
  /** O passo de plano que este item executa (criado na aprovação do plano, ver `ConversationPlan.Model`). */
  plan?: { id: string; step: string }
}

export interface IPanelDecision {
  id: string
  text: string
  why?: string
  /** Quem decidiu: a pessoa ou o agente. */
  by?: string
  turn?: number
}

export interface IPanelQuestion {
  id: string
  text: string
  answer?: string
  /** Quem respondeu. A resposta da PESSOA (no painel) vai ao agente no turno seguinte, uma vez (`delivered`). */
  answeredBy?: 'person' | 'agent'
  /** `false`: a pessoa respondeu no painel e o agente ainda não viu. */
  delivered?: boolean
  turn?: number
}

/** Uma mudança do painel, para a linha do tempo. */
export interface IPanelEvent {
  at: string
  turn?: number
  by: string
  text: string
}

export interface IConversationPanel {
  goal?: string
  items: IPanelItem[]
  decisions: IPanelDecision[]
  questions: IPanelQuestion[]
  /** Os planos da conversa (ver `ConversationPlan.Model`). */
  plans: IPlan[]
  history: IPanelEvent[]
  updatedAt?: string
}

/** O que a lista de conversas mostra do painel: os planos esperando aprovação (de quantos) e os itens em andamento. */
export interface IPanelGlance {
  waiting: number
  plans: number
  doing: number
}

export function panelGlance(panel: Pick<IConversationPanel, 'items' | 'plans'>): IPanelGlance {
  const plans = panel.plans.filter((plan) => plan.status !== 'dropped')
  return { waiting: plans.filter((plan) => plan.status === 'review').length, plans: plans.length, doing: panel.items.filter((item) => item.status === 'doing').length }
}

/** A ferramenta do board. */
export const BOARD_TOOL = 'board'
/** ⚠️ OBSOLETO: o nome de antes do board (ver `Tool.Deprecations`). */
export const LEGACY_BOARD_TOOL = 'conversation_panel'
/** Só o tamanho dos textos e o histórico (que rola): itens, decisões e perguntas não têm teto — o board acompanha a conversa inteira. */
export const PANEL_LIMITS = { history: 300, text: 300, detail: 2000, links: 10 } as const

export const emptyPanel = (): IConversationPanel => ({ items: [], decisions: [], questions: [], plans: [], history: [] })

/** Uma operação no painel (da ferramenta do agente ou da tela). */
export type TPanelOp =
  | { op: 'set_goal'; goal: string }
  | { op: 'add'; title: string; detail?: string; status?: TPanelItemStatus; delegatedTo?: { agentId: string; sessionId?: string }; waitsFor?: IPanelWait }
  | {
      op: 'update'
      id: string
      title?: string
      detail?: string
      status?: TPanelItemStatus
      note?: string
      links?: IPanelLink[]
      waitsFor?: IPanelWait
      delegatedTo?: { agentId: string; sessionId?: string } | null
    }
  | { op: 'move'; id: string; before?: string }
  | { op: 'decide'; text: string; why?: string }
  | { op: 'ask'; text: string }
  | { op: 'answer'; id: string; answer: string }
  | TPlanOp

const STATUS_LABEL: Record<TPanelItemStatus, string> = { queued: 'na fila', doing: 'em andamento', blocked: 'bloqueado', done: 'entregue', dropped: 'descartado' }

const clip = (text: string, max: number) => text.trim().slice(0, max)

/** O próximo id do tipo (`p3`, `d2`, `q1`): curto, para o agente citar. */
function nextId(prefix: string, taken: readonly { id: string }[]): string {
  const numbers = taken.map((item) => Number(item.id.slice(prefix.length))).filter((value) => Number.isFinite(value))
  return `${prefix}${(numbers.length ? Math.max(...numbers) : 0) + 1}`
}

/**
 * Aplica a operação e devolve o painel novo e o que mudou (para a resposta da ferramenta). Lança com o motivo quando a
 * operação não serve (id que não existe, texto vazio, teto). Pura: `turn`, `by` e `now` vêm de fora.
 */
export function applyPanelOp(
  current: IConversationPanel,
  op: TPanelOp,
  context: { turn?: number; by: string; now: Date; actor?: 'person' | 'agent' },
): { panel: IConversationPanel; changed: string } {
  const panel: IConversationPanel = {
    ...current,
    items: current.items.map((item) => ({ ...item })),
    decisions: [...current.decisions],
    questions: current.questions.map((question) => ({ ...question })),
    plans: current.plans ?? [],
    history: [...current.history],
  }
  const turn = context.turn !== undefined ? { turn: context.turn } : {}
  const need = (value: string | undefined, field: string) => {
    if (!value?.trim()) throw new Error(`${field}: required`)
    return value
  }
  let changed: string
  if (isPlanOp(op)) {
    const items = panel.items
    const result = applyPlanOp(panel.plans, op, {
      ...turn,
      by: context.by,
      now: context.now,
      ...(context.actor ? { actor: context.actor } : {}),
      itemStatus: (id) => items.find((item) => item.id === id)?.status,
      addItem: (step, plan) => {
        const item: IPanelItem = {
          id: nextId('p', items),
          title: step.title,
          ...(step.detail ? { detail: step.detail } : {}),
          status: 'queued',
          plan: { id: plan.id, step: step.id },
          ...(context.turn !== undefined ? { askedTurn: context.turn } : {}),
        }
        items.push(item)
        return item.id
      },
    })
    panel.plans = result.plans
    changed = result.changed
  } else
    switch (op.op) {
      case 'set_goal': {
        panel.goal = clip(need(op.goal, 'goal'), PANEL_LIMITS.detail)
        changed = `objetivo: ${panel.goal}`
        break
      }
      case 'add': {
        const status = panelStatus(op.status ?? 'queued')
        if (!PANEL_ITEM_STATUSES.includes(status)) throw new Error(`status: one of ${PANEL_ITEM_STATUSES.join(', ')}`)
        const item: IPanelItem = {
          id: nextId('p', panel.items),
          title: clip(need(op.title, 'title'), PANEL_LIMITS.text),
          ...(op.detail?.trim() ? { detail: clip(op.detail, PANEL_LIMITS.detail) } : {}),
          status,
          ...(op.delegatedTo?.agentId ? { delegatedTo: op.delegatedTo } : {}),
          ...(status === 'blocked' && waitOf(op.waitsFor) ? { waitsFor: waitOf(op.waitsFor) } : {}),
          ...(context.turn !== undefined ? { askedTurn: context.turn } : {}),
        }
        panel.items.push(item)
        changed = `${item.id} ${item.title} (${STATUS_LABEL[status]})`
        break
      }
      case 'update': {
        const item = panel.items.find((candidate) => candidate.id === op.id)
        if (!item) throw new Error(`item not found: ${op.id} (see read)`)
        const status = op.status && panelStatus(op.status)
        if (status && !PANEL_ITEM_STATUSES.includes(status)) throw new Error(`status: one of ${PANEL_ITEM_STATUSES.join(', ')}`)
        if (op.title !== undefined) item.title = clip(need(op.title, 'title'), PANEL_LIMITS.text)
        if (op.detail !== undefined) item.detail = clip(op.detail, PANEL_LIMITS.detail) || undefined
        if (op.note !== undefined) item.note = clip(op.note, PANEL_LIMITS.detail) || undefined
        if (op.links !== undefined)
          item.links = op.links
            .filter((link) => link?.label?.trim())
            .slice(0, PANEL_LIMITS.links)
            .map((link) => ({ label: clip(link.label, PANEL_LIMITS.text), ...(link.href?.trim() ? { href: clip(link.href, 500) } : {}) }))
        if (op.delegatedTo !== undefined) item.delegatedTo = op.delegatedTo?.agentId ? op.delegatedTo : undefined
        if (status) {
          item.status = status
          if (status === 'done' || status === 'dropped') {
            if (context.turn !== undefined) item.doneTurn = context.turn
          } else delete item.doneTurn
        }
        delete item.left
        if (item.status !== 'blocked') delete item.waitsFor
        else if (waitOf(op.waitsFor)) item.waitsFor = waitOf(op.waitsFor)
        changed = `${item.id} ${item.title} (${STATUS_LABEL[item.status]})${item.note ? `: ${item.note}` : ''}`
        break
      }
      case 'move': {
        const from = panel.items.findIndex((candidate) => candidate.id === op.id)
        if (from < 0) throw new Error(`item not found: ${op.id}`)
        const [item] = panel.items.splice(from, 1)
        const to = op.before ? panel.items.findIndex((candidate) => candidate.id === op.before) : -1
        if (op.before && to < 0) throw new Error(`item not found: ${op.before}`)
        panel.items.splice(to < 0 ? panel.items.length : to, 0, item)
        changed = `${item.id} reordenado`
        break
      }
      case 'decide': {
        const decision: IPanelDecision = {
          id: nextId('d', panel.decisions),
          text: clip(need(op.text, 'text'), PANEL_LIMITS.detail),
          ...(op.why?.trim() ? { why: clip(op.why, PANEL_LIMITS.detail) } : {}),
          by: context.by,
          ...turn,
        }
        panel.decisions.push(decision)
        changed = `decisão ${decision.id}: ${decision.text}`
        break
      }
      case 'ask': {
        const question: IPanelQuestion = { id: nextId('q', panel.questions), text: clip(need(op.text, 'text'), PANEL_LIMITS.detail), ...turn }
        panel.questions.push(question)
        changed = `pergunta ${question.id}: ${question.text}`
        break
      }
      case 'answer': {
        const question = panel.questions.find((candidate) => candidate.id === op.id)
        if (!question) throw new Error(`question not found: ${op.id}`)
        question.answer = clip(need(op.answer, 'answer'), PANEL_LIMITS.detail)
        question.answeredBy = context.actor ?? 'agent'
        if (question.answeredBy === 'person') question.delivered = false
        else delete question.delivered
        changed = `pergunta ${question.id} respondida: ${question.answer}`
        break
      }
      default:
        throw new Error('op: one of set_goal, add, update, move, decide, ask, answer')
    }
  return finish(panel, changed, context, turn)
}

/** A espera limpa (o corpo pode vir da tela, sem conferência): só os campos dela. */
function waitOf(wait: IPanelWait | undefined): IPanelWait | undefined {
  if (!wait || !PANEL_WAIT_KINDS.includes(wait.kind)) return undefined
  const until = typeof wait.until === 'string' && !Number.isNaN(Date.parse(wait.until)) ? wait.until : undefined
  return { kind: wait.kind, ...(until ? { until } : {}), ...(typeof wait.request === 'string' && wait.request ? { request: clip(wait.request, 80) } : {}) }
}

/** O board com estes itens marcados como largados (ver `Turn.Closing`). */
export function markLeft(panel: IConversationPanel, ids: readonly string[]): IConversationPanel {
  return { ...panel, items: panel.items.map((item) => (ids.includes(item.id) ? { ...item, left: true } : item)) }
}

/** Quando o gateway tem de acordar a conversa: a espera por hora ou por agente mais próxima. Ausente = nenhuma. */
export function nextReview(panel: IConversationPanel, now: Date): Date | undefined {
  const times = panel.items
    .filter((item) => item.status === 'blocked' && item.waitsFor?.until)
    .map((item) => Date.parse(item.waitsFor!.until!))
    .filter((time) => time > now.getTime())
  return times.length ? new Date(Math.min(...times)) : undefined
}

function finish(panel: IConversationPanel, changed: string, context: { by: string; now: Date }, turn: { turn?: number }): { panel: IConversationPanel; changed: string } {
  panel.history.push({ at: context.now.toISOString(), ...turn, by: context.by, text: changed })
  if (panel.history.length > PANEL_LIMITS.history) panel.history.splice(0, panel.history.length - PANEL_LIMITS.history)
  panel.updatedAt = context.now.toISOString()
  return { panel, changed }
}

/**
 * O que o turno anterior fez com o board (ver `panelTurnNote`): `skipped` = a pessoa falou e o board não mudou;
 * `worked` = rodou ferramenta fora do board; `touched` = mexeu no board ou num plano; `todos` = usou o `update_todos`.
 */
export interface IPanelLastTurn {
  skipped?: boolean
  worked?: boolean
  touched?: boolean
  todos?: boolean
}

/** O teto de itens por grupo (e de perguntas abertas) na nota do começo do turno. */
const TURN_NOTE_CAP = 15

const itemLine = (item: IPanelItem) =>
  `- ${item.id} ${item.title}${item.plan ? ` [${item.plan.id}·${item.plan.step}]` : ''}${item.delegatedTo ? ` (with ${item.delegatedTo.agentId}${item.delegatedTo.sessionId ? `, ${item.delegatedTo.sessionId}` : ''})` : ''}${item.note ? ` — ${item.note}` : ''}`

/**
 * O que o agente vê no começo de cada turno: a rota (objetivo, planos abertos, em andamento, bloqueado, fila, perguntas
 * abertas) e o que a pessoa decidiu no board desde o último turno. Curto de propósito: o entregue, as decisões e o texto
 * dos planos ficam no `read`. Vazio = nada (conversa sem board ainda).
 */
export function panelTurnNote(panel: IConversationPanel | undefined, last: boolean | IPanelLastTurn = false): string {
  const turn: IPanelLastTurn = typeof last === 'boolean' ? { skipped: last } : last
  const items = panel?.items ?? []
  const doing = items.filter((item) => item.status === 'doing')
  const anyOpen = items.some((item) => ['queued', 'doing', 'blocked'].includes(item.status))
  const anyLivePlan = (panel?.plans ?? []).some((plan) => !['done', 'dropped'].includes(planStatusOf(plan, statusOf(panel!))))
  const notices = [
    turn.skipped
      ? `the person's previous message was not recorded on the conversation board. Record each request as an item (${BOARD_TOOL} add, one per request) or what changed (update).`
      : '',
    // ⚖️ FECHAMENTO: trabalhou (ferramentas rodaram) sem tocar no board e ficou item em andamento.
    turn.worked && !turn.touched && doing.length
      ? `last turn you worked without updating the conversation board, and these items are still In progress: ${doing
          .slice(0, TURN_NOTE_CAP)
          .map((item) => item.id)
          .join(', ')}. Close what was delivered (${BOARD_TOOL} update status=done, note=what was delivered) or mark it blocked with the reason.`
      : '',
    // ⚖️ TRABALHO FORA DO BOARD: passos no update_todos sem item aberto que os contenha.
    turn.todos && !anyOpen && !anyLivePlan
      ? `last turn you tracked steps with ${UPDATE_TODOS_TOOL} but the conversation board has no open item for that work. Record the request (${BOARD_TOOL} add, status=doing); the todos are its sub-steps.`
      : '',
  ].filter(Boolean)
  const reminder = notices.length ? gatewayNotice(notices.join('\n')) : ''
  const plans = panel?.plans ?? []
  if (!panel || (!panel.goal && !panel.items.length && !panel.questions.length && !plans.length)) return reminder
  const fresh = freshAnswers(panel)
  const status = statusOf(panel)
  const open = (wanted: TPanelItemStatus) => panel.items.filter((item) => item.status === wanted)
  const lines = ['<conversation board>']
  if (panel.goal) lines.push(`Goal: ${panel.goal}`)
  const live = plans.filter((plan) => !['done', 'dropped'].includes(planStatusOf(plan, status)))
  if (live.length) lines.push('Plans:', ...live.map((plan) => `- ${plan.id} ${plan.title} (${PLAN_STATUS_LABEL[planStatusOf(plan, status)]})`))
  for (const plan of freshPlanFeedback(plans))
    lines.push(
      plan.feedback!.kind === 'approved'
        ? `The person APPROVED plan ${plan.id}: its steps are on the board (${plan.steps.map((step) => step.item).join(', ')}). Execute them.${plan.feedback!.text ? ` They said: ${plan.feedback!.text}` : ''}`
        : `The person requested CHANGES to plan ${plan.id}: ${plan.feedback!.text}. Adjust it (${PLAN_TOOL} update) and resubmit (submit).`,
    )
  for (const [wanted, label] of [
    ['doing', 'In progress'],
    ['blocked', 'Blocked'],
    ['queued', 'Queued'],
  ] as const) {
    const items = open(wanted)
    if (!items.length) continue
    lines.push(`${label}:`, ...items.slice(0, TURN_NOTE_CAP).map(itemLine))
    if (items.length > TURN_NOTE_CAP) lines.push(`+${items.length - TURN_NOTE_CAP}: ${BOARD_TOOL} read status=${wanted} limit=${TURN_NOTE_CAP} page=2`)
  }
  if (fresh.length) lines.push('The person answered on the board (take into account now):', ...fresh.map((question) => `- ${question.id} ${question.text} → ${question.answer}`))
  const asked = panel.questions.filter((question) => !question.answer)
  if (asked.length)
    lines.push(
      `Questions for the person (close any the chat or the work already answered with ${BOARD_TOOL} answer):`,
      ...asked.slice(0, TURN_NOTE_CAP).map((question) => `- ${question.id} ${question.text}`),
    )
  if (asked.length > TURN_NOTE_CAP) lines.push(`+${asked.length - TURN_NOTE_CAP}: ${BOARD_TOOL} read section=questions limit=${TURN_NOTE_CAP} page=2`)
  const done = open('done').length
  if (done) lines.push(`(${done} delivered; decisions and history: ${BOARD_TOOL} read; plans: ${PLAN_TOOL} read)`)
  lines.push(
    `New request in the message below: one item per request (add). Anything that becomes a plan or plan step (${PLAN_TOOL}) gets no item: the step is the item. Sub-steps of an in-progress item: update_todos.`,
  )
  lines.push('</conversation board>')
  return [reminder, lines.join('\n')].filter(Boolean).join('\n\n')
}

/** O status de um item do board, pelo id (o que o plano aprovado segue). */
export const statusOf =
  (panel: IConversationPanel) =>
  (id: string): string | undefined =>
    panel.items.find((item) => item.id === id)?.status

/** As respostas que a pessoa deu no board e o agente ainda não viu (vão no próximo `panelTurnNote`). */
export function freshAnswers(panel: IConversationPanel): IPanelQuestion[] {
  return panel.questions.filter((question) => question.answer && question.answeredBy === 'person' && question.delivered === false)
}

/** Os ids do que a pessoa decidiu no board e o agente ainda não viu: respostas (`q…`) e decisões sobre planos (`pl…`). */
export function freshIds(panel: IConversationPanel): string[] {
  return [...freshAnswers(panel).map((question) => question.id), ...freshPlanFeedback(panel.plans ?? []).map((plan) => plan.id)]
}

/** O board com essas respostas e decisões de plano marcadas como vistas pelo agente (`delivered: false` desfaz a marca). */
export function markAnswersDelivered(panel: IConversationPanel, ids: readonly string[], delivered = true): IConversationPanel {
  return {
    ...panel,
    questions: panel.questions.map((question) => (ids.includes(question.id) && question.answeredBy === 'person' ? { ...question, delivered } : question)),
    plans: (panel.plans ?? []).map((plan) => (ids.includes(plan.id) && plan.feedback?.delivered !== undefined ? { ...plan, feedback: { ...plan.feedback, delivered } } : plan)),
  }
}

/** O board inteiro em Markdown: a exportação e o que vai junto na compactação. Sem `plans: false`, com os planos. */
export function panelMarkdown(panel: IConversationPanel, options: { plans?: boolean } = {}): string {
  const lines = ['# Conversation board']
  if (panel.goal) lines.push('', `**Goal:** ${panel.goal}`)
  for (const [wanted, label] of [
    ['doing', 'In progress'],
    ['blocked', 'Blocked'],
    ['queued', 'Queued'],
    ['done', 'Done'],
    ['dropped', 'Dropped'],
  ] as const) {
    const items = panel.items.filter((item) => item.status === wanted)
    if (!items.length) continue
    lines.push('', `## ${label}`)
    for (const item of items) {
      lines.push(itemLine(item))
      if (item.detail) lines.push(`  ${item.detail}`)
      for (const link of item.links ?? []) lines.push(`  - ${link.href ? `[${link.label}](${link.href})` : link.label}`)
    }
  }
  if (panel.decisions.length) lines.push('', '## Decisions', ...panel.decisions.map((decision) => `- ${decision.id} ${decision.text}${decision.why ? ` — ${decision.why}` : ''}`))
  if (panel.questions.length)
    lines.push('', '## Questions', ...panel.questions.map((question) => `- ${question.id} ${question.text}${question.answer ? ` → ${question.answer}` : ' (open)'}`))
  if (options.plans !== false && panel.plans?.length) lines.push('', plansMarkdown(panel))
  return lines.join('\n')
}

/** Os planos em Markdown: o `plan read` do agente e a seção da exportação. */
export function plansMarkdown(panel: IConversationPanel, id?: string): string {
  const plans = (panel.plans ?? []).filter((plan) => !id || plan.id === id)
  if (id && !plans.length) throw new Error(`plan not found: ${id}`)
  if (!plans.length) return 'No plans in this conversation yet.'
  const status = statusOf(panel)
  return [id ? '' : '# Plans', ...plans.map((plan) => planMarkdown(plan, status, id ? 1 : 2))].filter(Boolean).join('\n\n')
}

/** Lê um board gravado (JSON), tolerante: o que não serve cai. */
export function normalizePanel(raw: unknown): IConversationPanel {
  if (typeof raw !== 'object' || raw === null) return emptyPanel()
  const stored = raw as Partial<IConversationPanel>
  return {
    ...(typeof stored.goal === 'string' && stored.goal ? { goal: stored.goal } : {}),
    items: Array.isArray(stored.items) ? stored.items.filter((item) => item && typeof item.id === 'string' && PANEL_ITEM_STATUSES.includes(item.status)) : [],
    decisions: Array.isArray(stored.decisions) ? stored.decisions.filter((decision) => decision && typeof decision.id === 'string') : [],
    questions: Array.isArray(stored.questions) ? stored.questions.filter((question) => question && typeof question.id === 'string') : [],
    plans: normalizePlans(stored.plans),
    history: Array.isArray(stored.history) ? stored.history.filter((event) => event && typeof event.text === 'string') : [],
    ...(typeof stored.updatedAt === 'string' ? { updatedAt: stored.updatedAt } : {}),
  }
}
