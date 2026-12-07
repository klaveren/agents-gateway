import assert from 'node:assert'
import { describe, it } from 'node:test'
import { listNotifyTool, notifyTool, type INotifyDesk } from './Notify.Tool'

const context = { sessionId: 's1', agentId: 'zeus' } as never

describe('notify: resolve', () => {
  it('resolve chama o balcão com o agente e a conversa da própria ferramenta; o envio segue igual', async () => {
    const calls: unknown[] = []
    const desk: INotifyDesk = {
      send: async (input) => (calls.push(['send', input.to]), ['Ana']),
      resolve: (input) => (calls.push(['resolve', input]), { resolved: true, id: input.messageId }),
    }
    const tool = notifyTool(desk)
    const done = await tool.execute({ resolve: ' m_1 ', note: 'Feito' }, context)
    assert.strictEqual(done.status, 'success')
    assert.deepStrictEqual(calls[0], ['resolve', { sessionId: 's1', agentId: 'zeus', messageId: 'm_1', note: 'Feito' }])
    assert.strictEqual((await tool.execute({ to: 'owner', message: 'oi' }, context)).status, 'success')
    assert.deepStrictEqual(calls[1], ['send', 'owner'])
    assert.match(tool.description, /never resolve without having done it/)
  })

  it('a recusa do serviço volta como erro para o agente; sem to/message e sem resolve, também', async () => {
    const tool = notifyTool({
      send: async () => [],
      resolve: () => {
        throw new Error('m_9 is not a request of yours')
      },
    })
    const refused = await tool.execute({ resolve: 'm_9' }, context)
    assert.strictEqual(refused.status, 'error')
    assert.match(String(refused.result), /not a request of yours/)
    assert.strictEqual((await tool.execute({}, context)).status, 'error')
  })
})

describe('list_notify', () => {
  it('passa o agente e a conversa da própria ferramenta e os filtros; recusa status e data inválidos', async () => {
    const calls: unknown[] = []
    const tool = listNotifyTool({
      send: async () => [],
      sent: async (input) => (calls.push(input), { items: [], more: 0 }),
    })
    const done = await tool.execute({ status: 'resolved', since: '2026-12-01', conversation: 'this', limit: 5 }, context)
    assert.deepStrictEqual([done.status, done.result], ['success', 'Nothing found with these filters.'])
    assert.deepStrictEqual(calls[0], { sessionId: 's1', agentId: 'zeus', status: 'resolved', since: new Date('2026-12-01'), onlyThisConversation: true, limit: 5 })
    assert.strictEqual((await tool.execute({ status: 'aberto' }, context)).status, 'error')
    assert.strictEqual((await tool.execute({ since: 'ontem' }, context)).status, 'error')
    assert.strictEqual((await tool.execute({}, undefined)).status, 'error')
  })
})

describe('list_notify: inbox', () => {
  it('com inbox, lê a caixa da pessoa pelo balcão; a recusa volta como erro', async () => {
    const calls: unknown[] = []
    const tool = listNotifyTool({
      send: async () => [],
      sent: async () => ({ items: [], more: 0 }),
      inbox: async (input) => {
        calls.push(input)
        if (input.person === 'bia') throw new Error('bia has not let you read their inbox in this project')
        return { person: 'Ana', items: [], more: 0 }
      },
    })
    const done = await tool.execute({ inbox: ' ana@x.test ', status: 'all' }, context)
    assert.deepStrictEqual([done.status, done.result], ['success', "Nothing in Ana's inbox with these filters."])
    assert.deepStrictEqual(calls[0], { sessionId: 's1', agentId: 'zeus', person: 'ana@x.test', status: 'all' })
    const refused = await tool.execute({ inbox: 'bia' }, context)
    assert.strictEqual(refused.status, 'error')
    assert.match(String(refused.result), /has not let you read/)
  })
})
