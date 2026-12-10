import { IAgentEvent } from '@domain/models/AgentEvent.Model'

/** Quem mascara texto (ver `Secret.Masker`); `knownValues` lista os valores secretos da conversa. */
export interface IStreamMaskSource {
  text(text: string, sessionId?: string): string
  knownValues?(sessionId?: string): string[]
}

/** Teto da "última palavra" retida: o token de formato conhecido (`ghp_`, `sk-`, JWT) não tem espaço. */
const WORD_HOLD_MAX = 512
/** Teto do que se segura esperando o `END` de um bloco de chave privada. */
const PRIVATE_KEY_HOLD_MAX = 16_384
const BEGIN_KEY = '-----BEGIN '
const END_KEY = '-----END '

type TKind = 'text.delta' | 'reasoning.delta'

/**
 * ⛔ A MÁSCARA DO STREAM: mascarar cada delta sozinho deixa passar o segredo partido entre dois deltas (`ghp_ab` + `cd…`).
 * Aqui cada tipo de texto guarda o FIM do que chegou (só o que pode ser o começo de um segredo: prefixo de valor conhecido, a última palavra e o bloco de chave privada aberto), mascara o conjunto e só solta o que já não pode
 * ser o começo de um segredo. `flush` solta o resto (antes de qualquer outro evento e no fim do turno).
 */
export class StreamMask {
  private readonly pending: Record<TKind, string> = { 'text.delta': '', 'reasoning.delta': '' }

  constructor(
    private readonly source: IStreamMaskSource,
    private readonly sessionId: string,
  ) {}

  /** Entra um pedaço; sai o que já pode ir à tela, mascarado (pode ser vazio). */
  push(kind: TKind, text: string): string {
    const joined = this.pending[kind] + text
    const masked = this.source.text(joined, this.sessionId)
    const keep = this.hold(masked)
    this.pending[kind] = masked.slice(masked.length - keep)
    return masked.slice(0, masked.length - keep)
  }

  /** O que sobrou de um tipo (ou dos dois), mascarado. */
  flush(kind?: TKind): Array<{ kind: TKind; text: string }> {
    const out: Array<{ kind: TKind; text: string }> = []
    for (const each of kind ? [kind] : (['reasoning.delta', 'text.delta'] as const)) {
      const rest = this.pending[each]
      this.pending[each] = ''
      if (rest) out.push({ kind: each, text: this.source.text(rest, this.sessionId) })
    }
    return out
  }

  get idle(): boolean {
    return !this.pending['text.delta'] && !this.pending['reasoning.delta']
  }

  /**
   * Quanto do fim segurar: só o que pode ser o começo de um segredo. (a) o maior sufixo que é prefixo de um valor conhecido;
   * (b) a última palavra (sem espaço em branco, até `WORD_HOLD_MAX`) — o texto que termina em espaço ou quebra sai na hora;
   * (c) o bloco `-----BEGIN` sem o `END`.
   */
  private hold(masked: string): number {
    let keep = 0
    for (const value of this.source.knownValues?.(this.sessionId) ?? []) {
      for (let size = Math.min(value.length - 1, masked.length); size > keep; size -= 1) {
        if (masked.endsWith(value.slice(0, size))) {
          keep = size
          break
        }
      }
    }
    const word = /\S+$/.exec(masked)
    if (word) keep = Math.max(keep, Math.min(word[0].length, WORD_HOLD_MAX))
    const begin = masked.lastIndexOf(BEGIN_KEY)
    if (begin >= 0 && !masked.slice(begin).includes(END_KEY)) keep = Math.max(keep, Math.min(masked.length - begin, PRIVATE_KEY_HOLD_MAX))
    return keep
  }
}

/** O evento de delta de um tipo, com o texto trocado. */
export function deltaEvent(base: IAgentEvent, kind: TKind, text: string): IAgentEvent {
  return { ...base, type: kind, payload: { text } } as IAgentEvent
}
