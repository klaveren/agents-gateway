import { gatewayNotice } from '@domain/Gateway.Notice'
import { IConversationPanel, TPanelOp } from '@domain/models/ConversationPanel.Model'

/** O que a pessoa decidiu no board e o agente precisa saber agora. */
export type TBoardDecision =
  { kind: 'approved'; id: string; title: string } | { kind: 'changes'; id: string; title: string; text: string } | { kind: 'answer'; id: string; answer: string }

/**
 * Entrega o aviso: marca `ids` como vistos, põe o texto na fila do turno rodando (ou abre um turno novo) e, se o aviso
 * não entrou, desfaz a marca (o começo do próximo turno volta a levar a decisão). Lança quando não entrou.
 */
export type TBoardNoticeDelivery = (conversationId: string, ids: readonly string[], render: () => string) => Promise<unknown>

export interface IBoardDecisionNoticeDeps {
  /** ⛔ Chamado NA DECISÃO (dentro da requisição da pessoa): devolve a entrega amarrada a ela. */
  delivery(): TBoardNoticeDelivery
  /** Quanto esperar por mais decisões da mesma conversa antes de avisar. */
  delayMs?: number
  /** O teto dessa espera, contado da primeira decisão do aviso. */
  maxDelayMs?: number
}

interface IPending {
  decisions: TBoardDecision[]
  deliver: TBoardNoticeDelivery
  since: number
  timer: NodeJS.Timeout
}

/**
 * Do que a PESSOA fez no board (`actor: 'person'`), o que o agente deve saber: aprovação de plano, pedido de ajustes e
 * resposta a uma pergunta. Mudança do próprio agente não é decisão da pessoa: nada a avisar. Lê o board DEPOIS da operação.
 */
export function boardDecisionOf(panel: IConversationPanel, op: TPanelOp, actor: 'person' | 'agent'): TBoardDecision | undefined {
  if (actor !== 'person') return undefined
  if (op.op === 'plan_approve' || op.op === 'plan_changes') {
    const plan = (panel.plans ?? []).find((candidate) => candidate.id === op.id)
    if (!plan) return undefined
    return op.op === 'plan_approve'
      ? { kind: 'approved', id: plan.id, title: plan.title }
      : { kind: 'changes', id: plan.id, title: plan.title, text: plan.feedback?.text ?? op.text }
  }
  if (op.op === 'answer') {
    const question = panel.questions.find((candidate) => candidate.id === op.id)
    return question?.answer ? { kind: 'answer', id: question.id, answer: question.answer } : undefined
  }
  return undefined
}

/**
 * ⚖️ A DECISÃO DA PESSOA NO BOARD VOLTA À CONVERSA: aprovou o plano, pediu ajustes ou respondeu uma pergunta, e o agente
 * segue sem ela ter de digitar. Decisões que chegam juntas saem num aviso só. Cortesia: o que não entrou fica no board,
 * e o começo do próximo turno o leva (ver `freshIds`).
 */
export class BoardDecisionNoticeService {
  private readonly waiting = new Map<string, IPending>()
  private readonly delayMs: number
  private readonly maxDelayMs: number

  constructor(private readonly deps: IBoardDecisionNoticeDeps) {
    this.delayMs = deps.delayMs ?? 1500
    this.maxDelayMs = deps.maxDelayMs ?? 10000
  }

  decided(conversationId: string, decision: TBoardDecision): void {
    const now = Date.now()
    const open = this.waiting.get(conversationId)
    if (open) clearTimeout(open.timer)
    const since = open?.since ?? now
    const timer = setTimeout(() => this.flush(conversationId), Math.max(0, Math.min(this.delayMs, since + this.maxDelayMs - now)))
    timer.unref()
    this.waiting.set(conversationId, { decisions: [...(open?.decisions ?? []), decision], deliver: this.deps.delivery(), since, timer })
  }

  private flush(conversationId: string): void {
    const notice = this.waiting.get(conversationId)
    if (!notice) return
    this.waiting.delete(conversationId)
    const text = boardDecisionNotice(notice.decisions)
    notice
      .deliver(
        conversationId,
        notice.decisions.map((decision) => decision.id),
        () => text,
      )
      .catch((error: unknown) => console.warn(`[board] o aviso da decisão não entrou na conversa ${conversationId}:`, error instanceof Error ? error.message : String(error)))
  }
}

/** O texto do aviso (inglês, para o agente). O texto livre da pessoa vai entre aspas: é dela, não do gateway. */
export function boardDecisionNotice(decisions: readonly TBoardDecision[]): string {
  const line = (decision: TBoardDecision): string => {
    if (decision.kind === 'approved') return `The person approved plan ${decision.id} "${decision.title}". Execute its steps through \`board\` (each step is already a board item).`
    if (decision.kind === 'changes') return `The person asked for changes to plan ${decision.id} "${decision.title}": ${decision.text}. Revise it with \`plan\` and submit again.`
    return `The person answered your question ${decision.id}: ${decision.answer}. Continue.`
  }
  return decisions.map((decision) => gatewayNotice(line(decision))).join('\n')
}
