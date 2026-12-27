import assert from 'node:assert'
import { describe, it } from 'node:test'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgent } from '@domain/models/Agent.Model'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { emptyPanel, IConversationPanel, markLeft } from '@domain/models/ConversationPanel.Model'
import { IAgentAdapter } from '@domain/ports/AgentAdapter.Port'
import { openWork } from '@domain/Turn.Closing'
import { NullSettingsRepository } from '@infra/persistence/Null.SettingsRepository'
import { SessionStore } from '@infra/session/Session.Store'
import { adapterKey, AgentProvider } from './Agent.Provider'

/** O fechamento do turno (ver `Turn.Closing`), com um adapter falso: cada rodada mexe no board como o roteiro manda. */
describe('AgentProvider — fechamento do turno', () => {
  async function setup(script: Array<(panel: IConversationPanel) => void>, options: { off?: boolean; paused?: boolean; ending?: 'aborted' } = {}) {
    const agent: IAgent = {
      id: 'dev',
      name: 'Dev',
      providers: [{ provider: 'claude', models: ['claude-sonnet-5'] }],
      systemPrompt: 'p',
      modes: [EMode.CHAT],
      allowedTools: [],
      ...(options.off ? { closeOpenWork: false } : {}),
    }
    const store = new SessionStore()
    let panel: IConversationPanel = { ...emptyPanel(), items: [{ id: 'p1', title: 'Migrar', status: 'doing' }] }
    const sent: string[] = []
    const adapter: IAgentAdapter = {
      async createSession(created, input) {
        const record = store.create({
          agentId: created.id,
          provider: input.provider!,
          protocol: EProvider.CLAUDE,
          mode: EMode.CHAT,
          model: input.model!,
          tools: false,
          systemPrompt: 'p',
        })
        return { id: record.id, provider: EProvider.CLAUDE, mode: record.mode, createdAt: record.createdAt }
      },
      async *sendMessage(_agent, sessionId, input): AsyncIterable<IAgentEvent> {
        const timestamp = new Date()
        script[sent.length]?.(panel)
        sent.push(input.text)
        yield { type: 'message.started', sessionId, timestamp }
        yield { type: 'tool.started', sessionId, timestamp, payload: { tool: 'board', args: { round: sent.length } } }
        yield { type: 'tool.result', sessionId, timestamp, payload: { tool: 'board', result: 'ok' } }
        yield { type: 'text.delta', sessionId, timestamp, payload: { text: `r${sent.length}` } }
        yield { type: options.ending === 'aborted' ? 'message.aborted' : 'message.completed', sessionId, timestamp }
      },
      async cancel() {},
    }
    const config = (id: string) => ({ id, name: id, protocol: EProvider.CLAUDE, official: true, enabled: true, createdAt: new Date(), updatedAt: new Date() })
    const provider = new AgentProvider(
      new Map([[adapterKey(EProvider.CLAUDE, EMode.CHAT), adapter]]),
      store,
      new NullSettingsRepository({ audience: 'all' }),
      { list: () => [agent], get: () => agent },
      { list: () => [], get: config, connection: (id) => ({ providerId: id, name: id, protocol: EProvider.CLAUDE, key: 'k' }) },
    )
    provider.usePanels({
      get: async () => panel,
      closing: {
        open: async (_id, delegated) => openWork(panel, [], { now: new Date(), delegated, pendingRequest: () => true }),
        markLeft: async (_id, ids) => void (panel = markLeft(panel, ids)),
        paused: () => !!options.paused,
      },
    })
    const { id } = await provider.createSession({ agentId: 'dev' })
    const turn = async () => {
      const events: IAgentEvent[] = []
      for await (const event of provider.sendMessage(id, { text: 'migre' })) events.push(event)
      return events
    }
    return { turn, sent, panel: () => panel, turns: () => store.get(id)!.turns }
  }
  const count = (events: IAgentEvent[], type: IAgentEvent['type']) => events.filter((event) => event.type === type).length

  it('cobra no mesmo turno e para quando o item ganha destino', async () => {
    const env = await setup([() => undefined, (panel) => void (panel.items[0].status = 'done')])
    const events = await env.turn()
    assert.strictEqual(env.sent.length, 2)
    assert.match(env.sent[1], /^\[Gateway notice — not from the person: you are ending the turn with open work/)
    assert.deepStrictEqual([count(events, 'message.started'), count(events, 'message.completed'), env.turns()], [1, 1, 1])
    assert.strictEqual(env.panel().items[0].left, undefined)
  })

  it('sem progresso: duas cobranças, item largado e aviso; no turno seguinte, nenhuma', async () => {
    const env = await setup([])
    const events = await env.turn()
    assert.strictEqual(env.sent.length, 3)
    assert.strictEqual(env.panel().items[0].left, true)
    assert.match(JSON.stringify(events.filter((event) => event.type === 'warning').at(-1)), /largado: Migrar/)
    await env.turn()
    assert.strictEqual(env.sent.length, 4)
  })

  for (const [name, options] of [
    ['desligado no agente', { off: true }],
    ['drenando para um deploy', { paused: true }],
    ['turno que a pessoa parou', { ending: 'aborted' }],
  ] as const)
    it(`${name}: não cobra`, async () => {
      const env = await setup([], options)
      await env.turn()
      assert.strictEqual(env.sent.length, 1)
    })
})
