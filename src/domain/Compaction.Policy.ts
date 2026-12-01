import { HANDOFF_MAX_CHARS, handoffText, ITranscriptTurn } from './Handoff.Policy'
import { liveLimit } from './models/Limits.Model'

/**
 * ⚖️ A COMPACTAÇÃO DO CONTEXTO: a conversa que passou de N% da janela do modelo recomeça com um RESUMO feito pelo
 * próprio modelo (que viu tudo, inclusive a saída das ferramentas) e os últimos turnos por extenso.
 *
 * Roda no INÍCIO do turno seguinte, e não no fim do que encheu: o resumo e o turno saem juntos, e a conversa que
 * ninguém continua não paga um resumo à toa. O Codex e o Antigravity compactam sozinhos (`IAgentAdapter.compactsItself`)
 * e ficam de fora. O Claude Agent SDK também compacta, mas só perto do FIM da janela (1M tokens relidos a cada chamada
 * de ferramenta): o gateway compacta antes, e a do SDK fica como rede de segurança.
 */

export const DEFAULT_COMPACT_AT_PERCENT = 80

/** Os turnos mais recentes que vão por extenso junto do resumo. */
export const COMPACT_KEEP_TURNS = 2

/** O pedido do turno oculto. Não é gravado como turno, e o modelo não deve chamar ferramenta nele. */
export const COMPACT_REQUEST =
  "[System request, not from the person: this conversation's context is near its limit and will be replaced by a summary written by you. Write the summary now, WITHOUT using tools. Include: the person's goal; decisions made and why; the state of the work (files touched, commands that matter, what worked and what failed); what remains to do, in order; the exact facts that will be needed (paths, names, ids, values). Be specific; do not retell the conversation. Reply with the summary only.]"

const COMPACT_INTRO =
  "[System context: this conversation grew long and the context was compacted. Below are the summary you wrote of everything so far and, in full, the latest turns. Continue where you left off; do not answer again what was already answered. The person's new message follows.]"

/** O gatilho em % da janela: o das configurações, senão `COMPACT_AT_PERCENT`, senão 80. */
export function compactAtPercent(env: NodeJS.ProcessEnv = process.env): number {
  const configured = liveLimit('compactAtPercent')
  if (configured !== undefined) return configured
  const parsed = Number.parseInt(env.COMPACT_AT_PERCENT ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 50 && parsed <= 95 ? parsed : DEFAULT_COMPACT_AT_PERCENT
}

/** O contexto da última chamada passou do gatilho. Janela ou contexto desconhecidos: não compacta. */
export function shouldCompact(contextTokens: number | undefined, window: number | undefined, percent = compactAtPercent()): boolean {
  return !!contextTokens && !!window && contextTokens >= (window * percent) / 100
}

/** O bloco que vai antes da mensagem nova: o resumo e os últimos turnos por extenso. */
export function compactHandoff(summary: string, transcript: readonly ITranscriptTurn[], maxChars = HANDOFF_MAX_CHARS): string {
  const resume = summary.trim().slice(0, Math.floor(maxChars / 2))
  const recent = handoffText(transcript.slice(-COMPACT_KEEP_TURNS), maxChars - resume.length)
  // O `handoffText` traz a própria abertura; aqui fica só o corpo dos turnos.
  const turns = recent?.split('\n\n').slice(1, -1).join('\n\n')
  return [COMPACT_INTRO, `## Summary\n${resume}`, ...(turns ? [`## Latest turns\n${turns}`] : []), '[End of context. New message:]'].join('\n\n')
}
