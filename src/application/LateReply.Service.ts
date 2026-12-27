import { randomUUID } from 'node:crypto'
import { ILateReply } from '@domain/models/LateReply.Model'
import { ILateReplyRepository } from '@domain/ports/LateReplyRepository.Port'

const TICK_MS = 5_000
const RETRY_BASE_MS = 30_000
const RETRY_MAX_MS = 30 * 60_000
const MAX_ATTEMPTS = 12

/** `busy` = a conversa roda um turno: espera ela parar. Os demais: entrou, ou não há mais a quem entregar. */
export type TLateReplyOutcome = 'delivered' | 'busy' | 'archived' | 'gone' | 'no-owner'

export interface ILateReplyDeps {
  repository: ILateReplyRepository
  deliver: (sessionId: string, text: string) => Promise<TLateReplyOutcome>
  /** O gateway está drenando para uma atualização: nada entra até o processo novo. */
  draining?: () => boolean
  now?: () => Date
}

/**
 * 📬 AS RESPOSTAS GUARDADAS: a resposta de um agente que não pôde entrar na conversa que a pediu fica no banco e entra
 * depois, inclusive depois de reiniciar.
 *
 * ⚖️ O que havia antes: a entrega tentava uma vez e, recusada, só deixava uma linha no log. De 20 a 26/12/2026, na .4, 50 de
 * 210 respostas se perderam assim: 28 porque quem pediu era um agente chamado por outro (ver `DelegationService.deliver`),
 * 20 porque a conversa estava num turno e 2 porque o gateway drenava. O agente ficava esperando para sempre.
 * Sinal de que falhou de novo: `[delegação] resposta guardada … desisto` no log, ou linha velha em `late_replies`.
 */
export class LateReplyService {
  private timer?: ReturnType<typeof setInterval>
  private busy = false

  constructor(private readonly deps: ILateReplyDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  keep(sessionId: string, text: string): void {
    const now = this.now()
    this.deps.repository.insert({ id: randomUUID(), sessionId, text, createdAt: now, attempts: 0, nextAt: now })
  }

  start(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Entrega o que venceu, uma por vez: duas para a mesma conversa entram na ordem. Nunca lança. */
  async tick(): Promise<void> {
    if (this.busy || this.deps.draining?.()) return
    this.busy = true
    try {
      const held = new Set<string>()
      for (const reply of this.deps.repository.listDue(this.now())) {
        if (this.deps.draining?.()) return
        // A anterior da mesma conversa acabou de abrir um turno (ou não entrou): esta espera a vez.
        if (held.has(reply.sessionId)) continue
        held.add(reply.sessionId)
        await this.attempt(reply)
      }
    } catch (error: unknown) {
      console.error('[delegação] as respostas guardadas falharam:', messageOf(error))
    } finally {
      this.busy = false
    }
  }

  private async attempt(reply: ILateReply): Promise<void> {
    const { repository } = this.deps
    try {
      const outcome = await this.deps.deliver(reply.sessionId, reply.text)
      if (outcome === 'busy') return
      repository.remove(reply.id)
      if (outcome === 'delivered') console.log(`[delegação] resposta guardada entregue em ${reply.sessionId}`)
      else console.warn(`[delegação] resposta guardada para ${reply.sessionId} descartada: ${outcome}`)
    } catch (error: unknown) {
      const attempts = reply.attempts + 1
      if (attempts >= MAX_ATTEMPTS) {
        repository.remove(reply.id)
        console.error(`[delegação] resposta guardada para ${reply.sessionId}: desisto depois de ${attempts} tentativas: ${messageOf(error)}`)
        return
      }
      repository.postpone(reply.id, attempts, new Date(this.now().getTime() + Math.min(RETRY_BASE_MS * 2 ** reply.attempts, RETRY_MAX_MS)))
    }
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
