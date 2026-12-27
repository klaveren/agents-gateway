import { gatewayNotice } from '@domain/Gateway.Notice'
import { BOARD_TOOL, IConversationPanel, IPanelItem, IPanelWait } from '@domain/models/ConversationPanel.Model'
import { ITodoItem, UPDATE_TODOS_TOOL } from '@domain/models/ConversationTodo.Model'

/**
 * 📌 REGISTRO DE DECISÃO — O FECHAMENTO DO TURNO (26/12/2026, com o Henrique). Se o problema voltar, comece por aqui.
 *
 * O PROBLEMA: os agentes terminavam o turno com coisa aberta no board e no to-do, e quem lembrava era a pessoa. Item
 * bloqueado ficava para sempre: ninguém avisava a conversa quando o que ela esperava acontecia.
 *
 * O QUE HAVIA ANTES: só texto no COMEÇO do turno seguinte (`panelTurnNote`: "você deixou item em andamento"), que só existe
 * quando alguém escreve. O to-do ficava gravado e nunca voltava ao agente. "Bloqueado" aceitava qualquer motivo, em texto.
 * Medido na .4 em 26/12/2026, em conversas paradas há mais de 1 h: 165 passos de to-do abertos, 96 itens na fila ou em
 * andamento e 198 bloqueados (195 sem nenhuma vigia que os trouxesse de volta).
 *
 * O QUE FOI DECIDIDO:
 *  1. Quem cobra é o GATEWAY, no FIM do turno e no mesmo turno (uma rodada a mais, ver `Agent.Provider`). Cada item aberto
 *     tem de sair como: feito agora, já feito, esperando (de quem ou até quando) ou descartado. A mesma regra para board e to-do.
 *  2. Bloquear exige `waitsFor`. `time` e `agent` têm hora de revisão, e o gateway acorda a conversa (a vigia `review`, uma por
 *     conversa, na data mais próxima); `person` vira pedido em Mensagens, e a resposta já volta como mensagem.
 *     `later` é o "deixa pra depois" da pessoa: sem ele, no teste com modelo real, o agente repetia a resposta a cada cobrança e
 *     o item saía como largado sem ser.
 *  3. Para depois de `CLOSING_IDLE_MAX` cobranças SEM progresso (e em `CLOSING_ROUNDS_MAX` no total): o que sobrou é marcado
 *     "largado" no board e avisado na conversa. O mesmo resto não é cobrado de novo no turno seguinte.
 *  4. Vale para todos; `closeOpenWork: false` no agente desliga.
 *  5. O que já estava aberto antes não acorda sozinho: entra na cobrança quando a conversa mexer no board ou no to-do.
 *
 * DESCARTADO: revisão periódica de todos os itens (dezenas de conversas acordando à toa) e regra por agente.
 *
 * O LIMITE CONHECIDO: não confere se o "feito" é verdade, nem pega o pedido que o agente nem anotou (só o aviso `skipped`).
 *
 * SINAIS DE QUE NÃO FUNCIONOU, e o que rever:
 *  - muitos itens "largado" → a mensagem da cobrança (`closingNotice`) não convence, ou o teto é baixo;
 *  - muito item em `later` que a pessoa não pediu → virou atalho; exigir a citação dela ou tirar a opção;
 *  - itens fechados sem entrega → falta conferir a prova do "feito" (link, arquivo);
 *  - turnos longos ou caros demais → `CLOSING_ROUNDS_MAX`, ou cobrar só o que o turno tocou;
 *  - Mensagens cheia de pedidos → agrupar as perguntas (hoje vários itens podem dividir o mesmo `request`).
 */
export const CLOSING_IDLE_MAX = 2
export const CLOSING_ROUNDS_MAX = 10

/** Quantos itens a cobrança lista por extenso. */
const NOTICE_CAP = 20

export interface IOpenWork {
  items: IPanelItem[]
  todos: ITodoItem[]
  /** Há item em andamento (ou passo em andamento): o agente que trabalhou sem tocar no board também é cobrado. */
  active: boolean
  /** Um item esperava algo e a espera acabou (a hora chegou, a pessoa respondeu). */
  waitOver: boolean
}

export interface IOpenWorkContext {
  now: Date
  /** O pedido (`m_…`) desta espera ainda está sem resposta da pessoa. */
  pendingRequest: (id: string) => boolean
  /** Conversa de delegação: não fala com a pessoa nem acorda sozinha; bloquear com o motivo basta (quem delegou recebe a resposta). */
  delegated?: boolean
}

/** A espera ainda vale: a hora não chegou, ou a pessoa ainda não respondeu (o pedido em Mensagens ou a pergunta do board). */
export function waitHolds(wait: IPanelWait, panel: IConversationPanel, context: IOpenWorkContext): boolean {
  if (wait.kind === 'later') return true
  if (wait.kind !== 'person') return !!wait.until && new Date(wait.until).getTime() > context.now.getTime()
  if (!wait.request) return false
  const question = panel.questions.find((candidate) => candidate.id === wait.request)
  return question ? !question.answer : context.pendingRequest(wait.request)
}

/** O que a conversa tem aberto SEM destino. Os passos do to-do contam cobertos quando o board tem uma espera de pé (são passos dela). */
export function openWork(panel: IConversationPanel, todos: readonly ITodoItem[], context: IOpenWorkContext): IOpenWork {
  const waiting = (item: IPanelItem) =>
    item.status === 'blocked' && (context.delegated ? !!(item.note || item.waitsFor) : !!item.waitsFor && waitHolds(item.waitsFor, panel, context))
  const live = panel.items.filter((item) => ['queued', 'doing', 'blocked'].includes(item.status))
  const items = live.filter((item) => !waiting(item))
  const steps = live.some(waiting) ? [] : todos.filter((todo) => todo.status === 'pending' || todo.status === 'in_progress')
  return {
    items,
    todos: steps,
    active: items.some((item) => item.status === 'doing') || steps.some((todo) => todo.status === 'in_progress'),
    waitOver: !context.delegated && items.some((item) => item.status === 'blocked' && !!item.waitsFor),
  }
}

export const hasOpenWork = (open: IOpenWork): boolean => open.items.length > 0 || open.todos.length > 0

/** O retrato do que está aberto: igual entre duas cobranças = sem progresso. */
export function openWorkSignature(open: IOpenWork): string {
  return JSON.stringify([
    open.items.map((item) => [item.id, item.status, item.waitsFor?.until ?? item.waitsFor?.request ?? '']),
    open.todos.map((todo) => [todo.title, todo.status]),
  ])
}

/** Onde a cobrança deste turno está. */
export interface IClosingState {
  rounds: number
  idle: number
  last?: string
}
export const newClosing = (): IClosingState => ({ rounds: 0, idle: 0 })

/** O que fazer no fim da rodada: cobrar, dar por largado, ou nada. Pura; `state` é o de antes e volta o de depois. */
export function closingStep(
  state: IClosingState,
  open: IOpenWork,
  turn: { touched: boolean; worked: boolean; leftBefore?: string },
): { action: 'none' | 'ask' | 'left'; state: IClosingState } {
  if (!hasOpenWork(open)) return { action: 'none', state }
  const signature = openWorkSignature(open)
  if (state.last === undefined) {
    // O mesmo resto do turno passado: já foi cobrado e largado; insistir a cada mensagem só gastaria.
    if (signature === turn.leftBefore) return { action: 'none', state }
    if (!turn.touched && !(turn.worked && open.active) && !open.waitOver) return { action: 'none', state }
    return { action: 'ask', state: { rounds: 1, idle: 0, last: signature } }
  }
  const idle = signature === state.last ? state.idle + 1 : 0
  if (idle >= CLOSING_IDLE_MAX || state.rounds >= CLOSING_ROUNDS_MAX) return { action: 'left', state: { ...state, idle, last: signature } }
  return { action: 'ask', state: { rounds: state.rounds + 1, idle, last: signature } }
}

/** A cobrança, para o modelo. */
export function closingNotice(open: IOpenWork, now: Date, delegated = false): string {
  const lines = [
    ...open.items.map((item) => `- board ${item.id} (${item.status}${item.waitsFor ? ', its wait is over' : ''}): ${item.title}`),
    ...open.todos.map((todo) => `- to-do (${todo.status}): ${todo.title}`),
  ]
  return gatewayNotice(
    [
      'you are ending the turn with open work. Nobody will remind you later, so give each entry an outcome now:',
      ...lines.slice(0, NOTICE_CAP),
      ...(lines.length > NOTICE_CAP ? [`+${lines.length - NOTICE_CAP} more (${BOARD_TOOL} read)`] : []),
      '',
      '1. You can do it now: do it, then mark it done.',
      `2. Already delivered: mark it done (${BOARD_TOOL} update status=done with a note of what was delivered; ${UPDATE_TODOS_TOOL} for steps). Only if it really is.`,
      delegated
        ? `3. It depends on something else: ${BOARD_TOOL} update status=blocked with the reason in note, and say it in your reply to the agent that delegated to you.`
        : `3. It waits for something: ${BOARD_TOOL} update status=blocked with waitsFor (person, agent or time). The gateway brings you back when it is over. The time now is ${now.toLocaleString('sv-SE', { timeZoneName: 'longOffset' })}. A to-do that waits belongs to a blocked board item.`,
      '4. No longer needed: mark it dropped (board) or cancelled (to-do), with the reason.',
      '',
      "An action that needs the person's approval still needs it: that is case 3, not case 1. If the PERSON told you to leave something for later (never your own choice): status=blocked, waitsFor kind=later.",
      'Do not repeat your previous answer: finish with one or two lines about what changed.',
    ].join('\n'),
  )
}

/** O aviso na conversa, para a pessoa. */
export function closingWarning(action: 'ask' | 'left', open: IOpenWork): string {
  const count = open.items.length + open.todos.length
  const what = [...open.items.map((item) => item.title), ...open.todos.map((todo) => todo.title)].slice(0, 3).join('; ')
  const list = `${what}${count > 3 ? `; e mais ${count - 3}` : ''}`
  return action === 'ask'
    ? `Ficou trabalho aberto (${count}): o gateway pediu ao agente para dar um destino. ${list}`
    : `O agente encerrou deixando ${count === 1 ? '1 item largado' : `${count} itens largados`}: ${list}`
}
