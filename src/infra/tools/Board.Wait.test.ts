import assert from 'node:assert'
import { describe, it } from 'node:test'
import { emptyPanel, IConversationPanel } from '@domain/models/ConversationPanel.Model'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { makeLocalTools } from './Local.Tools'

function setup(options: { delegated?: boolean } = {}) {
  let panel: IConversationPanel = { ...emptyPanel(), items: [{ id: 'p1', title: 'Publicar', status: 'doing' }] }
  const asked: string[] = []
  const resolved: string[] = []
  const reviews: Array<string | undefined> = []
  const board = makeLocalTools({
    panels: {
      get: async () => panel,
      save: async (_id: string, next: IConversationPanel) => void (panel = next),
      waits: {
        delegated: async () => !!options.delegated,
        ask: async (input: { body: string }) => `m_${asked.push(input.body)}`,
        isPending: () => true,
        resolve: async (_session: string, _agent: string, id: string) => void resolved.push(id),
        review: async (_session: string, at?: Date) => (reviews.push(at?.toISOString()), {}),
      },
    },
  } as unknown as Parameters<typeof makeLocalTools>[0]).find((tool) => tool.name === 'board')!
  const run = (args: Record<string, unknown>) => board.execute(args, { sessionId: 'gw_1', agentId: 'dev' } as IExecutionContext)
  return { run, item: () => panel.items[0], asked, resolved, reviews }
}

describe('board — bloquear diz o que espera', () => {
  it('sem waitsFor é recusado e nada muda', async () => {
    const env = setup()
    const outcome = await env.run({ op: 'update', id: 'p1', status: 'blocked', note: 'depois' })
    assert.strictEqual(outcome.status, 'error')
    assert.match(outcome.result, /waitsFor: required/)
    assert.strictEqual(env.item().status, 'doing')
  })

  it('por hora: grava até quando e arma a revisão; fazendo de novo, a revisão sai', async () => {
    const env = setup()
    assert.strictEqual((await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'time', minutes: 60 } })).status, 'success')
    assert.strictEqual(env.reviews.at(-1), env.item().waitsFor?.until)
    await env.run({ op: 'update', id: 'p1', status: 'doing' })
    assert.strictEqual(env.reviews.at(-1), undefined)
  })

  it('pela pessoa: um pedido só, mesmo atualizando de novo, e ele sai da caixa quando o item é entregue', async () => {
    const env = setup()
    await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'person', ask: 'Posso publicar?' } })
    await env.run({ op: 'update', id: 'p1', status: 'blocked', note: 'aguardando' })
    assert.deepStrictEqual(env.asked, ['Posso publicar?'])
    assert.deepStrictEqual(env.item().waitsFor, { kind: 'person', request: 'm_1' })
    await env.run({ op: 'update', id: 'p1', status: 'done' })
    assert.deepStrictEqual(env.resolved, ['m_1'])
  })

  it('por data e hora: acorda na hora escrita; a que já passou é recusada', async () => {
    const env = setup()
    const at = new Date(Date.now() + 3 * 3_600_000).toISOString()
    await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'time', at } })
    assert.ok(Math.abs(Date.parse(env.item().waitsFor!.until!) - Date.parse(at)) < 1000)
    assert.strictEqual((await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'time', at: '2020-01-01T09:00' } })).status, 'error')
  })

  it('aceita `until` (o nome com que o quadro guarda a hora) e uma data além de 7 dias; além de 60, recusa', async () => {
    const env = setup()
    const until = new Date(Date.now() + 12 * 86_400_000).toISOString()
    assert.strictEqual((await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'time', until } })).status, 'success')
    assert.ok(Math.abs(Date.parse(env.item().waitsFor!.until!) - Date.parse(until)) < 1000)
    const far = new Date(Date.now() + 61 * 86_400_000).toISOString()
    const refused = await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'time', at: far } })
    assert.match(refused.result, /60 days/)
  })

  it('o status com o nome de outros quadros vale; um sem correspondência segue recusado', async () => {
    const env = setup()
    assert.strictEqual((await env.run({ op: 'update', id: 'p1', status: 'todo' })).status, 'success')
    assert.strictEqual(env.item().status, 'queued')
    await env.run({ op: 'update', id: 'p1', status: 'in_progress' })
    assert.strictEqual(env.item().status, 'doing')
    assert.match((await env.run({ op: 'read', status: 'in_progress' })).result, /Publicar/)
    await env.run({ op: 'update', id: 'p1', status: 'completed' })
    assert.strictEqual(env.item().status, 'done')
    for (const status of ['review', 'constructor']) assert.strictEqual((await env.run({ op: 'update', id: 'p1', status })).status, 'error')
  })

  it('deixado para depois pela pessoa: não pergunta nem acorda', async () => {
    const env = setup()
    await env.run({ op: 'update', id: 'p1', status: 'blocked', waitsFor: { kind: 'later' } })
    assert.deepStrictEqual([env.item().waitsFor, env.asked.length, env.reviews.at(-1)], [{ kind: 'later' }, 0, undefined])
  })

  it('item que não existe não manda mensagem a ninguém', async () => {
    const env = setup()
    assert.strictEqual((await env.run({ op: 'update', id: 'p9', status: 'blocked', waitsFor: { kind: 'person', ask: 'oi?' } })).status, 'error')
    assert.deepStrictEqual(env.asked, [])
  })

  it('na delegação, bloqueia só com o motivo e não fala com a pessoa', async () => {
    const env = setup({ delegated: true })
    assert.strictEqual((await env.run({ op: 'update', id: 'p1', status: 'blocked', note: 'falta acesso' })).status, 'success')
    assert.deepStrictEqual([env.asked.length, env.reviews.length], [0, 0])
  })
})
