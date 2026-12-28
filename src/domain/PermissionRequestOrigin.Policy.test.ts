import assert from 'node:assert'
import { describe, it } from 'node:test'
import type { ICatalogDocument } from './Catalog.Document'
import { wideningsOf } from './Catalog.Widening'
import { IPermissionRule } from './Permission.Policy'
import { requestOrigin } from './PermissionRequestOrigin.Policy'

const PROGRAMS = ['git push', 'ssh 10.9.9.1 docker logs', 'npm run', 'kubectl -n prod get', 'ssh 10.9.9.2 rm -rf', 'curl http://localhost', 'node tools', 'docker compose']
const rules = (count: number): IPermissionRule[] =>
  Array.from({ length: count }, (_, index) => ({
    category: 'terminal',
    pattern: `${PROGRAMS[index % PROGRAMS.length]} alvo-${index}${index % 3 ? ' *' : ''}`,
    decision: index % 9 ? 'allow' : 'deny',
  }))
const agent = (permissions: IPermissionRule[]) => ({ kind: 'agent', id: 'a', body: { id: 'a', name: 'A', permissions } }) as unknown as ICatalogDocument

describe('requestOrigin — com muitas regras e muitas revisões', () => {
  it('⚡ 220 regras em 200 revisões: segundos viraram décimos (a lista de pedidos parava o servidor por minutos)', () => {
    const past = Array.from({ length: 200 }, (_, revision) => ({ revision, document: agent(rules(150 + (revision % 70))) }))
    const wanted = agent([...rules(220), { category: 'terminal', pattern: 'ssh 10.9.9.9 rm -rf /srv/x', decision: 'allow' }])
    const keys = wideningsOf(past.at(-1)!.document, wanted).map((item) => item.key)
    assert.ok(
      keys.some((key) => key.includes('ssh 10.9.9.9 rm -rf')),
      'a regra nova entra na conta',
    )
    const started = performance.now()
    assert.deepStrictEqual(requestOrigin(keys, wanted, past), { origin: 'new' })
    assert.ok(performance.now() - started < 5_000, `levou ${Math.round(performance.now() - started)} ms`)
  })

  it('⛔ a regra igual se cobre sozinha; a exata que abre trava, não pela larga', () => {
    const wide: IPermissionRule = { category: 'terminal', pattern: 'ssh 10.9.9.1 *', decision: 'allow' }
    const exact: IPermissionRule = { category: 'terminal', pattern: 'ssh 10.9.9.1 rm -rf /srv/x', decision: 'allow' }
    assert.deepStrictEqual(wideningsOf(agent([wide, exact]), agent([exact, { ...wide, pattern: ' ssh 10.9.9.1 * ' }])), [])
    assert.strictEqual(wideningsOf(agent([wide]), agent([wide, exact])).length, 1)
    // Trocar permitir por negar não é "igual": a negação que sai amplia.
    const denied: IPermissionRule = { ...exact, decision: 'deny' }
    assert.ok(wideningsOf(agent([wide, denied]), agent([wide, exact])).length >= 2)
  })
})
