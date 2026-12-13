/** Quantos quadros podem estar a caminho da tela sem confirmação. Dois: um chegando enquanto o outro aparece. */
export const FRAME_WINDOW = 2
/** Sem confirmação neste tempo (a tela perdeu um quadro, a rede soluçou), o próximo sai assim mesmo: a tela nunca congela. */
export const ACK_TIMEOUT_MS = 3_000

export interface IPacerTimers {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

/**
 * 🚦 O ritmo dos quadros do navegador ao vivo, de ponta a ponta: um quadro só sai quando a tela confirmou os anteriores
 * (no máximo `window` a caminho). Os que chegam nesse meio ficam só como o ÚLTIMO, que sai na próxima confirmação.
 *
 * Por quê: a vazão do processo (`SseStream.congested`) não vê os MB parados nos buffers da rede (o do sistema, a VPN, o
 * roteador). Num link lento o servidor achava a conexão livre e enchia o caminho: a tela mostrava o passado, e o clique
 * esperava na fila atrás dos quadros. Com a confirmação, o atraso fica em um quadro, qualquer que seja o link.
 */
export class FramePacer<T> {
  private seq = 0
  private acked = 0
  private latest: T | undefined
  private timer: unknown

  constructor(
    private readonly send: (frame: T, seq: number) => void,
    private readonly window = FRAME_WINDOW,
    private readonly timeoutMs = ACK_TIMEOUT_MS,
    private readonly timers: IPacerTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref?.(), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) },
  ) {}

  push(frame: T): void {
    if (this.seq - this.acked < this.window) return this.emit(frame)
    this.latest = frame
  }

  /** A tela mostrou o quadro `seq` (e os anteriores). Número velho ou que não saiu daqui não conta. */
  ack(seq: number): void {
    if (!Number.isInteger(seq) || seq <= this.acked || seq > this.seq) return
    this.acked = seq
    this.flush()
  }

  stop(): void {
    this.latest = undefined
    this.clear()
  }

  private emit(frame: T): void {
    this.seq += 1
    this.send(frame, this.seq)
    this.rearm()
  }

  private flush(): void {
    const next = this.latest
    if (next !== undefined && this.seq - this.acked < this.window) {
      this.latest = undefined
      return this.emit(next)
    }
    this.rearm()
  }

  private clear(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  /** O relógio corre enquanto houver quadro sem confirmação; ao vencer, dá todos por confirmados e segue. */
  private rearm(): void {
    this.clear()
    if (this.seq === this.acked) return
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined
      this.acked = this.seq
      this.flush()
    }, this.timeoutMs)
  }
}
