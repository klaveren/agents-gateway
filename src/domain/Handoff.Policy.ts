/**
 * O repasse de uma conversa quando ela troca de provider no meio (ver `AgentProvider.reconfigure`).
 *
 * ⚖️ O histórico de cada provider mora no SDK dele — a sessão do CLI do Claude, a thread do Codex, o
 * ADK, os itens do `@openai/agents` — e um não lê o do outro. O que atravessa é a TRANSCRIÇÃO: o que a
 * pessoa pediu, o que foi respondido e que ferramentas rodaram. O estado interno (ids de tool,
 * raciocínio cifrado, cache) fica para trás.
 */

/** Um turno da conversa, em texto — o que o provider seguinte precisa para continuar. */
export interface ITranscriptTurn {
  request: string
  /** Só os nomes: o conteúdo dos arquivos não atravessa. */
  files?: string[]
  text: string
  /** As ferramentas que rodaram no turno, pelo nome. */
  tools?: string[]
  /** Quem respondeu: `provider · modelo`. */
  by?: string
  /** O que a pessoa mandou com o turno rodando (ver `Interjection.Policy`). */
  interjections?: string[]
}

/** ⚖️ ~40 mil caracteres: cabe com folga no contexto de qualquer modelo e não paga uma conversa inteira de volta. */
export const HANDOFF_MAX_CHARS = 40_000

/**
 * O bloco que vai antes da primeira mensagem no provider novo. `undefined` quando não há o que repassar.
 *
 * Os turnos mais RECENTES ficam; os mais antigos que não cabem saem, e o bloco diz quantos saíram.
 * Um turno sozinho maior que o teto entra cortado, para o mais recente nunca sumir.
 */
/**
 * Por que a transcrição vai: a conversa trocou de provider no meio, foi RETOMADA (a sessão tinha expirado), ou a COTA
 * do provider acabou no meio de um turno e outro o continua (ver `Fallback.Policy`), ou o contexto foi COMPACTADO (ver
 * `Compaction.Policy`; aqui, só quando o resumo falhou e a transcrição recortada o substitui).
 */
export type THandoffKind = 'switch' | 'resume' | 'quota' | 'compact'

const HANDOFF_INTRO: Record<THandoffKind, string> = {
  switch:
    "[System context: this conversation started with another model and continues with you. Below is the transcript of earlier turns: use it for continuity; do not answer it again. The person's new message follows the transcript.]",
  resume:
    "[System context: this conversation was resumed after a pause; what you remembered of it is lost. Below is the transcript of earlier turns: use it to continue where you left off; do not answer it again. The person's new message follows the transcript.]",
  quota:
    "[System context: the previous model ran out of quota mid-turn and you are continuing it. Below is the transcript; the last turn is the one in progress, with what was already done: do not repeat what already ran, continue where it stopped. The person's message follows the transcript.]",
  compact:
    "[System context: this conversation grew long and the context was compacted; what you remembered of it is lost. Below is the transcript of the most recent turns: use it to continue where you left off; do not answer it again. The person's new message follows the transcript.]",
}

export function handoffText(turns: readonly ITranscriptTurn[], maxChars = HANDOFF_MAX_CHARS, kind: THandoffKind = 'switch'): string | undefined {
  if (!turns.length) return undefined

  const blocks = turns.map((turn, index) => turnBlock(turn, index + 1))
  const kept: string[] = []
  let size = 0
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (size + block.length > maxChars) {
      if (!kept.length) kept.unshift(`${block.slice(0, maxChars)}\n[…turn truncated]`)
      break
    }
    kept.unshift(block)
    size += block.length
  }

  const omitted = blocks.length - kept.length
  return [HANDOFF_INTRO[kind], ...(omitted ? [`[${omitted} older turn(s) omitted.]`] : []), ...kept, '[End of transcript. New message:]'].join('\n\n')
}

function turnBlock(turn: ITranscriptTurn, number: number): string {
  const lines = [`### Turn ${number}${turn.by ? ` (${turn.by})` : ''}`, `Person: ${turn.request.trim() || '(no text)'}`]
  if (turn.files?.length) lines.push(`Attached files: ${turn.files.join(', ')}`)
  if (turn.tools?.length) lines.push(`Tools used: ${[...new Set(turn.tools)].join(', ')}`)
  for (const text of turn.interjections ?? []) lines.push(`Person (during the turn): ${text.trim()}`)
  lines.push(`Assistant: ${turn.text.trim() || '(no text)'}`)
  return lines.join('\n')
}
