import type { IConversationTurn } from '@domain/models/Conversation.Model'

/** 🔎 Um achado da busca na conversa: o turno, de quem é o trecho e o trecho partido em volta da frase (a tela destaca `match`). */
export interface IConversationSearchHit {
  index: number
  at: Date
  /** `person`: o pedido do turno; `agent`: a resposta. */
  role: 'person' | 'agent'
  before: string
  match: string
  after: string
}

/** Quantos achados no máximo (os mais recentes primeiro) e quanto texto de cada lado da frase. */
export const SEARCH_LIMIT = 50
const CONTEXT = 60

/** Sem acento e sem caixa: "Ação" acha "acao". ⚖️ Cada letra continua no mesmo lugar (o índice do achado vale no original). */
function fold(text: string): string {
  let out = ''
  for (const char of text) {
    const base = char.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    // Uma letra que vira duas ao dobrar (raro) mantém o lugar: fica a original.
    out += base.length === char.length ? base : char.toLowerCase().length === char.length ? char.toLowerCase() : char
  }
  return out
}

function excerpt(text: string, at: number, length: number): Pick<IConversationSearchHit, 'before' | 'match' | 'after'> {
  const start = Math.max(0, at - CONTEXT)
  const end = Math.min(text.length, at + length + CONTEXT)
  const flat = (value: string) => value.replace(/\s+/g, ' ')
  return {
    before: (start > 0 ? '…' : '') + flat(text.slice(start, at)).trimStart(),
    match: flat(text.slice(at, at + length)),
    after: flat(text.slice(at + length, end)).trimEnd() + (end < text.length ? '…' : ''),
  }
}

/**
 * 🔎 A frase nos pedidos e nas respostas da conversa inteira (sem acento e sem caixa). Um achado por trecho (pedido ou
 * resposta) de cada turno, do turno mais recente ao mais antigo, até `limit`. Frase vazia (ou só espaços): nada.
 */
export function searchTurns(turns: IConversationTurn[], query: string, limit = SEARCH_LIMIT): IConversationSearchHit[] {
  const needle = fold(query.trim().replace(/\s+/g, ' '))
  if (!needle) return []
  const hits: IConversationSearchHit[] = []
  for (const turn of [...turns].sort((a, b) => b.index - a.index)) {
    for (const [role, text] of [
      ['agent', turn.text],
      ['person', turn.request],
    ] as const) {
      if (!text) continue
      const at = fold(text).indexOf(needle)
      const found = at === -1 ? flexible(text, needle) : { at, length: needle.length }
      if (!found) continue
      hits.push({ index: turn.index, at: turn.at, role, ...excerpt(text, found.at, found.length) })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}

/** A frase com quebras ou espaços repetidos no texto ("bom\n\ndia" acha "bom dia"): busca com espaço flexível. */
function flexible(text: string, needle: string): { at: number; length: number } | undefined {
  if (!needle.includes(' ')) return undefined
  const folded = fold(text)
  const pattern = new RegExp(
    needle
      .split(' ')
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+'),
  )
  const match = pattern.exec(folded)
  return match ? { at: match.index, length: match[0].length } : undefined
}
