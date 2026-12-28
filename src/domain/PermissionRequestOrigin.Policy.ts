import type { ICatalogDocument } from './Catalog.Document'
import { wideningsOf } from './Catalog.Widening'
import type { IPermissionRule } from './Permission.Policy'

/**
 * DE ONDE VEM O QUE O PEDIDO ABRE (incidente de 26/11: ~170 restaurações misturadas com ampliações que ninguém pediu):
 * - `restoration`: o alvo já teve CADA ampliação do pedido numa revisão anterior do catálogo (o pedido devolve o que havia);
 * - `new`: alguma ampliação o alvo nunca teve. ⛔ A tela não aprova `new` em lote: só item a item, ou numa lista explícita.
 *
 * ⚖️ O MESMO DETECTOR DO CATÁLOGO: a revisão `R` já tinha a ampliação `k` se `wideningsOf(R, alvo pedido)` não traz `k`.
 * Sem histórico, sem alvo ou com ampliação que nenhuma revisão cobre: `new` (na dúvida, trava).
 */
export type TPermissionRequestOrigin = 'restoration' | 'new'

export interface IPermissionRequestOrigin {
  origin: TPermissionRequestOrigin
  /** `restoration`: a revisão mais nova do alvo que já tinha tudo o que o pedido abre (ou, espalhado, a mais velha das que cobrem cada item). */
  restoredRevision?: number
}

/** Uma revisão passada do alvo, já como documento. */
export interface IPastDocument {
  revision: number
  document: ICatalogDocument
}

export function requestOrigin(keys: readonly string[], target: ICatalogDocument | undefined, past: readonly IPastDocument[]): IPermissionRequestOrigin {
  // Nada a abrir: a aprovação não amplia nada (o alvo já tem tudo).
  if (!keys.length) return { origin: 'restoration' }
  if (!target || !past.length) return { origin: 'new' }
  const newestFirst = [...past].sort((a, b) => b.revision - a.revision)
  const latest = new Map<string, number>()
  const asked = onlyAsked(keys, target)
  for (const { revision, document } of newestFirst) {
    let opened: Set<string>
    try {
      opened = new Set(wideningsOf(document, asked).map((item) => item.key))
    } catch {
      continue
    }
    const covered = keys.filter((key) => !opened.has(key))
    if (covered.length === keys.length) return { origin: 'restoration', restoredRevision: revision }
    for (const key of covered) if (!latest.has(key)) latest.set(key, revision)
  }
  if (keys.every((key) => latest.has(key))) return { origin: 'restoration', restoredRevision: Math.min(...keys.map((key) => latest.get(key)!)) }
  return { origin: 'new' }
}

/**
 * ⚡ O alvo só com as liberações que o PEDIDO abre. Cada liberação do alvo é medida sozinha contra a revisão, com a chave dela:
 * tirar as outras não muda a resposta sobre as que ficam. ⛔ As negações ficam TODAS: a negação antiga só conta como retirada
 * se nenhuma das de agora a cobre.
 *
 * ⚖️ Em 28/12, na .4, a primeira abertura da lista depois do reinício (8 pedidos, 221 regras, 217 revisões) ainda parou o
 * servidor por ~6 s: as 220 regras que ninguém pediu eram comparadas com cada revisão, e a resposta delas era jogada fora.
 * Sinal de falha: `requestOrigin` na pilha de `[vigia] event loop TRAVADO`.
 */
function onlyAsked(keys: readonly string[], target: ICatalogDocument): ICatalogDocument {
  const body = target.body as unknown as Record<string, unknown>
  const field = Array.isArray(body.permissions) ? 'permissions' : Array.isArray(body.rules) ? 'rules' : undefined
  if (!field) return target
  // O fim da chave de `Catalog.Widening.rulesWidenings`. Regra a mais por coincidência só custa tempo, nunca muda a resposta.
  const asked = (rule: IPermissionRule) => rule.decision !== 'allow' || keys.some((key) => key.endsWith(`+allow:${rule.category}:${rule.pattern.trim()}`))
  return { ...target, body: { ...body, [field]: (body[field] as IPermissionRule[]).filter(asked) } as unknown as ICatalogDocument['body'] }
}
