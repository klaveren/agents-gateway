import {
  BOARD_TOOL,
  IConversationPanel,
  IPanelDecision,
  IPanelItem,
  IPanelQuestion,
  PANEL_ITEM_STATUSES,
  panelStatus,
  plansMarkdown,
  statusOf,
  TPanelItemStatus,
  TPanelOp,
} from './ConversationPanel.Model'
import { IPlan, isPlanOp, PLAN_STATUS_LABEL, PLAN_TOOL, planStatusOf } from './ConversationPlan.Model'

/**
 * ⚖️ A LEITURA COMPACTA das ferramentas `board` e `plan`: uma linha por entrada, paginada, e o `get` para o texto inteiro.
 * O board inteiro a cada chamada estourava o limite de resultado de ferramenta (dezenas de milhares de caracteres numa
 * conversa longa). `panelMarkdown` segue inteiro para a exportação e a compactação.
 */
export const BOARD_SECTIONS = ['items', 'decisions', 'questions'] as const
export type TBoardSection = (typeof BOARD_SECTIONS)[number]
export const READ_LIMITS = { default: 30, max: 100 } as const

export interface IBoardReadOptions {
  section?: TBoardSection
  status?: readonly TPanelItemStatus[]
  q?: string
  limit?: number
  page?: number
}

/** Pagina a lista: `limit` (padrão 30, teto 100) e `page` (1-based). Lança se a página não existe. */
function paginate<T>(all: readonly T[], options: { limit?: number; page?: number }): { rows: T[]; page: number; pages: number; limit: number } {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? READ_LIMITS.default) || READ_LIMITS.default, 1), READ_LIMITS.max)
  const page = Math.max(Math.trunc(options.page ?? 1) || 1, 1)
  const pages = Math.max(Math.ceil(all.length / limit), 1)
  if (page > pages) throw new Error(`page ${page} does not exist: ${pages} page${pages > 1 ? 's' : ''} (limit ${limit})`)
  return { rows: all.slice((page - 1) * limit, page * limit), page, pages, limit }
}

const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** O que o item bloqueado espera e até quando: sem isto o agente não tinha como conferir a espera que ele mesmo armou. */
export function waitText(item: IPanelItem): string | undefined {
  const wait = item.status === 'blocked' ? item.waitsFor : undefined
  if (!wait) return undefined
  return `${wait.kind}${wait.request ? ` (${wait.request})` : ''}${wait.until ? `, wakes at ${wait.until}` : ''}`
}

/**
 * O filtro de status como o modelo o escreve: um, uma lista, a lista em texto JSON (`'["blocked","doing"]'`) ou separada
 * por vírgula (a forma que a própria linha de paginação do `board read` ensina).
 */
export function statusFilter(raw: unknown): TPanelItemStatus[] {
  const parts = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  return parts
    .flatMap((part) =>
      String(part)
        .replace(/[[\]"'\s]/g, '')
        .split(','),
    )
    .filter(Boolean)
    .map(panelStatus)
}

/** Uma linha do item: id, status, título, passo do plano e com quem está. Sem detalhe, nota nem links. */
export const itemRow = (item: IPanelItem) =>
  `- ${item.id} [${item.status}] ${item.title}${item.plan ? ` [${item.plan.id}·${item.plan.step}]` : ''}${item.delegatedTo ? ` (with ${item.delegatedTo.agentId})` : ''}${waitText(item) ? ` (waits for ${waitText(item)})` : ''}`
export const decisionRow = (decision: IPanelDecision) => `- ${decision.id} ${short(decision.text)}`
export const questionRow = (question: IPanelQuestion) =>
  `- ${question.id} [${question.answer ? 'answered' : 'open'}] ${short(question.text)}${question.answer ? ` → ${short(question.answer, 80)}` : ''}`

/** A linha do "página X de Y" e como pedir a próxima (com os mesmos filtros). */
function pageLine(total: number, paged: { page: number; pages: number; limit: number }, args: string[]): string {
  if (!total) return 'Nothing found.'
  if (paged.limit !== READ_LIMITS.default) args = [...args, `limit=${paged.limit}`]
  const next = paged.page < paged.pages ? ` — next: ${BOARD_TOOL} read ${[...args, `page=${paged.page + 1}`].join(' ')}` : ''
  return `page ${paged.page} of ${paged.pages} (${total} matching)${next}`
}

/** O `board read`: objetivo, totais do board inteiro e a lista (uma linha por entrada) do filtro, paginada. */
export function boardListMarkdown(panel: IConversationPanel, options: IBoardReadOptions = {}): string {
  const section = options.section ?? 'items'
  if (!BOARD_SECTIONS.includes(section)) throw new Error(`section: one of ${BOARD_SECTIONS.join(', ')}`)
  for (const status of options.status ?? []) if (!PANEL_ITEM_STATUSES.includes(status)) throw new Error(`status: one of ${PANEL_ITEM_STATUSES.join(', ')}`)
  const needle = options.q?.trim().toLowerCase()
  const match = (text: string) => !needle || text.toLowerCase().includes(needle)
  const counts = PANEL_ITEM_STATUSES.map((status) => [status, panel.items.filter((item) => item.status === status).length] as const).filter(([, count]) => count)
  const open = panel.questions.filter((question) => !question.answer).length
  const lines = [
    `Goal: ${panel.goal ?? '(none)'}`,
    `Items: ${panel.items.length}${counts.length ? ` (${counts.map(([status, count]) => `${status} ${count}`).join(', ')})` : ''} · decisions: ${panel.decisions.length} · questions: ${panel.questions.length} (${open} open) · plans: ${(panel.plans ?? []).length}`,
  ]
  const args: string[] = []
  if (section !== 'items') args.push(`section=${section}`)
  let rows: string[]
  let total: number
  let paged: { page: number; pages: number; limit: number }
  if (section === 'items') {
    const wanted = options.status?.length ? options.status : undefined
    if (wanted) args.push(`status=${wanted.join(',')}`)
    const found = panel.items.filter((item) => (!wanted || wanted.includes(item.status)) && match(item.title))
    const slice = paginate(found, options)
    paged = slice
    rows = slice.rows.map(itemRow)
    total = found.length
  } else if (section === 'decisions') {
    const found = panel.decisions.filter((decision) => match(decision.text))
    const slice = paginate(found, options)
    paged = slice
    rows = slice.rows.map(decisionRow)
    total = found.length
  } else {
    // As abertas primeiro (a ordem do board dentro de cada grupo).
    const found = panel.questions.filter((question) => match(question.text))
    const ordered = [...found.filter((question) => !question.answer), ...found.filter((question) => question.answer)]
    const slice = paginate(ordered, options)
    paged = slice
    rows = slice.rows.map(questionRow)
    total = ordered.length
  }
  if (needle) args.push(`q=${options.q!.trim()}`)
  lines.push(pageLine(total, paged, args), ...rows, `(full text of an entry: ${BOARD_TOOL} get id=…)`)
  return lines.join('\n')
}

/** Quando a entrada mudou pela última vez (o histórico), se houver. */
function lastChange(panel: IConversationPanel, id: string): string | undefined {
  const own = new RegExp(`^(decisão|pergunta|plano) ${id}\\b`)
  const event = [...panel.history].reverse().find((candidate) => candidate.text.startsWith(`${id} `) || own.test(candidate.text))
  return event ? `${event.at}${event.turn !== undefined ? ` (turn ${event.turn})` : ''} by ${event.by}` : undefined
}

/** O `board get`: a entrada inteira (item, decisão, pergunta ou plano). Lança se o id não existe. */
export function boardEntryMarkdown(panel: IConversationPanel, id: string): string {
  const changed = lastChange(panel, id)
  const when = changed ? [`Changed: ${changed}`] : []
  const item = panel.items.find((candidate) => candidate.id === id)
  if (item) {
    const lines = [`${item.id} ${item.title}`, `Status: ${item.status}`]
    if (waitText(item)) lines.push(`Waits for: ${waitText(item)}`)
    if (item.detail) lines.push(`Detail: ${item.detail}`)
    if (item.note) lines.push(`Note: ${item.note}`)
    if (item.links?.length) lines.push('Links:', ...item.links.map((link) => `- ${link.href ? `[${link.label}](${link.href})` : link.label}`))
    if (item.plan) lines.push(`Plan step: ${item.plan.id}·${item.plan.step}`)
    if (item.delegatedTo) lines.push(`With: ${item.delegatedTo.agentId}${item.delegatedTo.sessionId ? ` (${item.delegatedTo.sessionId})` : ''}`)
    if (item.askedTurn !== undefined) lines.push(`Asked in turn ${item.askedTurn}${item.doneTurn !== undefined ? `; closed in turn ${item.doneTurn}` : ''}`)
    return [...lines, ...when].join('\n')
  }
  const decision = panel.decisions.find((candidate) => candidate.id === id)
  if (decision)
    return [
      `${decision.id} decision: ${decision.text}`,
      ...(decision.why ? [`Why: ${decision.why}`] : []),
      ...(decision.by ? [`By: ${decision.by}`] : []),
      ...(decision.turn !== undefined ? [`Turn: ${decision.turn}`] : []),
      ...when,
    ].join('\n')
  const question = panel.questions.find((candidate) => candidate.id === id)
  if (question)
    return [
      `${question.id} question: ${question.text}`,
      question.answer ? `Answer${question.answeredBy ? ` (${question.answeredBy})` : ''}: ${question.answer}` : 'Open.',
      ...(question.turn !== undefined ? [`Turn: ${question.turn}`] : []),
      ...when,
    ].join('\n')
  if ((panel.plans ?? []).some((candidate) => candidate.id === id)) return plansMarkdown(panel, id)
  throw new Error(`entry not found: ${id} (see ${BOARD_TOOL} read)`)
}

/** Uma linha do plano: id, título, status, passos e quantos estão prontos. */
export function planRow(panel: IConversationPanel, plan: IPlan): string {
  const status = statusOf(panel)
  const done = plan.steps.filter((step) => step.item && status(step.item) === 'done').length
  return `- ${plan.id} ${plan.title} (${PLAN_STATUS_LABEL[planStatusOf(plan, status)]}) — ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}, ${done} done`
}

/** O `plan read` sem id: uma linha por plano, paginada. */
export function planListMarkdown(panel: IConversationPanel, options: { limit?: number; page?: number } = {}): string {
  const plans = panel.plans ?? []
  if (!plans.length) return 'No plans in this conversation yet.'
  const paged = paginate(plans, options)
  const next = paged.page < paged.pages ? ` — next: ${PLAN_TOOL} read page=${paged.page + 1}${paged.limit !== READ_LIMITS.default ? ` limit=${paged.limit}` : ''}` : ''
  return [
    `Plans: ${plans.length} · page ${paged.page} of ${paged.pages}${next}`,
    ...paged.rows.map((plan) => planRow(panel, plan)),
    `(the whole plan: ${PLAN_TOOL} read id=…)`,
  ].join('\n')
}

/** A linha da entrada que a operação mexeu (a resposta de uma gravação: nunca o board inteiro). */
export function touchedLine(panel: IConversationPanel, op: TPanelOp): string {
  const last = <T>(list: readonly T[]): T | undefined => list[list.length - 1]
  if (isPlanOp(op)) {
    const id = 'id' in op && op.id ? op.id : last(panel.plans ?? [])?.id
    const plan = (panel.plans ?? []).find((candidate) => candidate.id === id)
    return plan ? planRow(panel, plan) : ''
  }
  switch (op.op) {
    case 'set_goal':
      return `Goal: ${panel.goal ?? ''}`
    case 'add': {
      const item = last(panel.items)
      return item ? itemRow(item) : ''
    }
    case 'update':
    case 'move': {
      const item = panel.items.find((candidate) => candidate.id === op.id)
      return item ? itemRow(item) : ''
    }
    case 'decide': {
      const decision = last(panel.decisions)
      return decision ? decisionRow(decision) : ''
    }
    case 'ask': {
      const question = last(panel.questions)
      return question ? questionRow(question) : ''
    }
    case 'answer': {
      const question = panel.questions.find((candidate) => candidate.id === op.id)
      return question ? questionRow(question) : ''
    }
    default:
      return ''
  }
}
