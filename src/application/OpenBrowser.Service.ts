import { gatewayNotice } from '@domain/Gateway.Notice'
import { IOpenBrowserRepository } from '@domain/ports/OpenBrowserRepository.Port'

/** Quanto o registro sobrevive ao navegador (ver a decisão na classe). */
const FORGET_MS = 30_000

export const BROWSER_CUT_NOTICE = gatewayNotice(
  'the gateway restarted and closed the browser this conversation had open. Your watches are still active, but whatever ran inside the page (scripts, pollers) is gone, and the page is no longer open. If your work depends on it, open the page again and put back what was running there, then check that it works.',
)

export interface IOpenBrowserDeps {
  repository: IOpenBrowserRepository
  /** A conversa tem vigia ativa: há trabalho de pé que pode depender da página. */
  watching: (sessionId: string) => boolean
  /** Guarda o aviso para entrar na conversa (ver `LateReply.Service`): espera o turno que roda e sobrevive a outro reinício. */
  notify: (sessionId: string, text: string) => void
  now?: () => Date
  forgetMs?: number
}

/**
 * 🌐 O NAVEGADOR QUE O REINÍCIO FECHOU: a conversa que o usava com uma vigia de pé é avisada quando o gateway volta.
 *
 * ⚖️ O que havia antes: o reinício fechava o navegador calado. Na .4, em 27/12/2026, a Clara vigiava o WhatsApp com um
 * programa colado na página: a vigia (no banco) seguia ativa, o programa sumia com a página, e o agente só soube quando
 * outra mensagem o acordou. Decisão: o gateway AVISA e o agente refaz o que tinha; ele não reabre a página sozinho, porque
 * não tem como refazer o que rodava nela.
 * ⚖️ Só com vigia ativa: sem ela ninguém espera nada da página, e acordar cada conversa com navegador aberto a cada
 * deploy gastaria um turno por conversa à toa.
 * ⚠️ O registro sai `FORGET_MS` DEPOIS de o navegador fechar: ao parar o serviço, o sistema mata navegador e gateway
 * juntos, e o gateway pode ver o navegador cair antes de morrer. Apagar na hora perderia justamente o caso que interessa.
 * Sinal de que falhou de novo: vigia ativa e página fechada depois de um reinício, sem `[navegador] … fechado pelo
 * reinício` no log.
 */
export class OpenBrowserService {
  private readonly forgetting = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly deps: IOpenBrowserDeps) {}

  opened(sessionId: string): void {
    this.keepRecord(sessionId)
    this.safely(() => this.deps.repository.add(sessionId, this.deps.now?.() ?? new Date()))
  }

  closed(sessionId: string): void {
    this.keepRecord(sessionId)
    const timer = setTimeout(() => {
      this.forgetting.delete(sessionId)
      this.safely(() => this.deps.repository.remove(sessionId))
    }, this.deps.forgetMs ?? FORGET_MS)
    timer.unref?.()
    this.forgetting.set(sessionId, timer)
  }

  /** No boot, antes de qualquer navegador abrir: tudo o que está registrado é do processo anterior. Devolve quantas avisou. */
  recover(): number {
    let told = 0
    this.safely(() => {
      for (const sessionId of this.deps.repository.list()) {
        if (this.deps.watching(sessionId)) {
          this.deps.notify(sessionId, BROWSER_CUT_NOTICE)
          told += 1
          console.log(`[navegador] ${sessionId}: fechado pelo reinício, com vigia ativa; a conversa será avisada`)
        }
        this.deps.repository.remove(sessionId)
      }
    })
    return told
  }

  private keepRecord(sessionId: string): void {
    clearTimeout(this.forgetting.get(sessionId))
    this.forgetting.delete(sessionId)
  }

  /** ⛔ O registro nunca impede o navegador de abrir nem o gateway de subir. */
  private safely(work: () => void): void {
    try {
      work()
    } catch (error: unknown) {
      console.error('[navegador] o registro dos abertos falhou:', error instanceof Error ? error.message : error)
    }
  }
}
