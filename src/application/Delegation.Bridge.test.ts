import assert from 'node:assert'
import { describe, it } from 'node:test'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { IInboundTalk } from '@domain/models/Delegation.Model'
import { ISession } from '@domain/models/Session.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { NullConversationRepository } from '@infra/persistence/Null.ConversationRepository'
import { CreateSessionUseCase } from './CreateSession.Usecase'
import { DelegationService, ITalkBridge } from './Delegation.Service'
import { SendMessageUseCase } from './SendMessage.Usecase'

/** 🌉 A ponte entre projetos: a assistente do projeto `pessoal` chamando a Maya do projeto `logiccus`. */
describe('DelegationService — ponte entre projetos', () => {
  const session = (id: string, agentId: string, metadata?: Record<string, unknown>): ISession =>
    ({
      id,
      agentId,
      provider: 'claude',
      mode: EMode.CHAT,
      model: 'm',
      tools: false,
      status: 'idle',
      turns: 0,
      usage: {},
      createdAt: new Date(),
      lastActivityAt: new Date(),
      metadata,
    }) as ISession

  const GRANT: IInboundTalk = { fromProject: 'pessoal', fromAgent: 'assistente', toAgent: 'maya' }

  const build = (
    options: {
      inbound?: IInboundTalk[]
      members?: string[]
      admins?: string[]
      parent?: Record<string, unknown>
      agents?: Record<string, { projectId?: string; runnable?: boolean; adminOnly?: boolean }>
    } = {},
  ) => {
    const sessions = new Map<string, ISession>([
      ['pai', session('pai', 'assistente', options.parent ?? { owner: { id: 'ana' }, project: 'pessoal' })],
      // Uma conversa de outro pai com a Maya, no mesmo projeto de destino.
      ['alheia', session('alheia', 'maya', { owner: { id: 'ana' }, project: 'logiccus', delegatedBy: 'outro-pai' })],
    ])
    const created: ICreateSessionInput[] = []
    let next = 0
    const provider: IAgentProvider = {
      createSession: async (input) => {
        created.push(input)
        const id = `ponte-${++next}`
        sessions.set(id, session(id, input.agentId ?? '', input.metadata))
        return { id, provider: EProvider.CLAUDE, mode: EMode.CHAT, createdAt: new Date() }
      },
      sendMessage: async function* (sessionId, input) {
        yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: `[${sessions.get(sessionId)?.agentId}] ${input.text} segredo-123` } }
      },
      cancel: async () => {},
      dispose: async () => {},
      describe: (id) => {
        const found = sessions.get(id)
        if (!found) throw new Error('not found')
        return found
      },
      list: () => [...sessions.values()],
      reconfigure: () => {
        throw new Error('not used')
      },
    }
    const agents = options.agents ?? { maya: { projectId: 'logiccus' } }
    const bridge: ITalkBridge = {
      projectName: (id) => (id === 'logiccus' ? 'Logiccus' : undefined),
      inbound: (id) => (id === 'logiccus' ? (options.inbound ?? [GRANT]) : []),
      isMember: (project, user) => project === 'logiccus' && (options.members ?? ['ana']).includes(user),
      isAdmin: (project, user) => project === 'logiccus' && (options.admins ?? []).includes(user),
      agent: (id) => (agents[id] ? { name: id === 'maya' ? 'Maya' : id, ...agents[id], runnable: agents[id].runnable ?? true, modes: [EMode.CHAT] } : undefined),
      mask: (text) => text.replaceAll('segredo-123', '***'),
    }
    const service = new DelegationService(
      provider,
      new CreateSessionUseCase(provider),
      new SendMessageUseCase(provider, new NullConversationRepository()),
      () => 2,
      () => [EMode.CHAT],
    )
    service.useBridge(bridge)
    return { service, created, sessions }
  }
  const ALLOWED = ['logiccus/maya']
  const ask = (service: DelegationService, message = 'cobre o cliente', extra: Record<string, unknown> = {}, allowed: readonly string[] = ALLOWED, to = 'logiccus/maya') =>
    service.delegate({ allowed, agentId: to, message, ...extra }, { sessionId: 'pai' })

  it('sucesso: abre a conversa NO projeto de destino, grava o calledFrom e devolve a resposta mascarada', async () => {
    const { service, created } = build()
    const result = await ask(service)

    assert.deepStrictEqual(result, { ok: true, agentId: 'logiccus/maya', sessionId: 'ponte-1', reply: '[maya] cobre o cliente ***' })
    assert.strictEqual(created[0].agentId, 'maya')
    assert.deepStrictEqual(created[0].metadata, {
      owner: { id: 'ana' },
      project: 'logiccus',
      calledFrom: { projectId: 'pessoal', agentId: 'assistente', conversationId: 'pai' },
      delegatedBy: 'pai',
      delegatedFrom: 'assistente',
      delegationDepth: 1,
      delegationChain: ['assistente', 'maya'],
    })
  })

  it('🌉 agente adminOnly: abre quando o dono administra o projeto de destino, e passa bridgeAdmin só então', async () => {
    const { service, created } = build({ agents: { maya: { projectId: 'logiccus', adminOnly: true } }, admins: ['ana'] })
    const result = await ask(service)
    assert.ok(result.ok)
    assert.strictEqual(created[0].bridgeAdmin, true)
  })

  it('⛔ agente adminOnly: o membro que não administra o projeto de destino é recusado, com o motivo', async () => {
    const { service, created } = build({ agents: { maya: { projectId: 'logiccus', adminOnly: true } } })
    const result = await ask(service)
    assert.ok(!result.ok)
    assert.strictEqual(result.error, 'Maya is for administrators of project logiccus only; the person in this conversation does not administer that project.')
    assert.strictEqual(created.length, 0)
  })

  it('⛔ agente adminOnly GLOBAL (sem projeto) ou de outro projeto: a ponte o recusa, mesmo para o admin do destino', async () => {
    for (const agents of [{ maya: { adminOnly: true } }, { maya: { projectId: 'outro', adminOnly: true } }]) {
      const { service, created } = build({ agents, admins: ['ana'] })
      const result = await ask(service)
      assert.ok(!result.ok)
      assert.match(String(result.error), /for gateway administrators only|does not work in project/)
      assert.strictEqual(created.length, 0)
    }
  })

  it('agente comum: o admin do destino abre sem mudar nada além da marca', async () => {
    const { service, created } = build({ admins: ['ana'] })
    assert.ok((await ask(service)).ok)
    assert.strictEqual(created.length, 1)
  })

  it('⛔ sem a saída (o agent:<projeto>/<agente> do chamador): recusa dizendo o que falta', async () => {
    const { service, created } = build()
    const result = await ask(service, 'oi', {}, [])
    assert.ok(!result.ok)
    assert.match(result.error, /no outbound grant: assistente does not have agent:logiccus\/maya/)
    assert.strictEqual(created.length, 0)
  })

  it('⛔ sem a entrada no projeto de destino: recusa dizendo o que falta', async () => {
    const { service, created } = build({ inbound: [] })
    const result = await ask(service)
    assert.ok(!result.ok)
    assert.match(result.error, /no inbound grant: project logiccus has not allowed assistente \(project pessoal\) to call maya/)
    assert.strictEqual(created.length, 0)
  })

  it('⛔ a entrada é do par exato: outro agente de origem, outro projeto de origem ou outro agente de destino não passam', async () => {
    for (const inbound of [
      { ...GRANT, fromAgent: 'outra' },
      { ...GRANT, fromProject: 'casa' },
      { ...GRANT, toAgent: 'zeus' },
    ]) {
      const { service, created } = build({ inbound: [inbound] })
      const result = await ask(service)
      assert.ok(!result.ok, JSON.stringify(inbound))
      assert.match(result.error, /no inbound grant/)
      assert.strictEqual(created.length, 0)
    }
  })

  it('⛔ o dono da conversa não é membro do projeto de destino: recusa', async () => {
    const { service, created } = build({ members: ['bia'] })
    const result = await ask(service)
    assert.ok(!result.ok)
    assert.match(result.error, /not a member of project logiccus/)
    assert.strictEqual(created.length, 0)
  })

  it('⛔ conversa sem dono ou sem projeto não atravessa', async () => {
    const semDono = build({ parent: { project: 'pessoal' } })
    const a = await ask(semDono.service)
    assert.ok(!a.ok)
    assert.match(a.error, /not a member/)
    const semProjeto = build({ parent: { owner: { id: 'ana' } } })
    const b = await ask(semProjeto.service)
    assert.ok(!b.ok)
    assert.match(b.error, /has no project/)
  })

  it('⛔ agente de destino errado, inexistente ou que não vale no projeto: recusa', async () => {
    const outro = build({ inbound: [{ ...GRANT, toAgent: 'zeus' }], agents: { maya: { projectId: 'logiccus' } } })
    const a = await ask(outro.service, 'oi', {}, ['logiccus/zeus'], 'logiccus/zeus')
    assert.ok(!a.ok)
    assert.match(a.error, /unknown agent/)
    const deOutroProjeto = build({ agents: { maya: { projectId: 'easy2b' } } })
    const b = await ask(deOutroProjeto.service)
    assert.ok(!b.ok)
    assert.match(b.error, /does not work in project logiccus/)
    const parado = build({ agents: { maya: { projectId: 'logiccus', runnable: false } } })
    const c = await ask(parado.service)
    assert.ok(!c.ok)
  })

  it('⛔ curinga, lista e id malformado não são alvo', async () => {
    const { service, created } = build()
    for (const to of ['logiccus/*', '*/maya', 'logiccus/maya,zeus', 'logiccus/', '/maya', 'Logiccus/Maya']) {
      const result = await ask(service, 'oi', {}, [to], to)
      assert.ok(!result.ok, to)
      assert.match(result.error, /invalid target/, to)
    }
    assert.strictEqual(created.length, 0)
  })

  it('⛔ o projeto da própria conversa não é ponte', async () => {
    const { service } = build()
    const result = await ask(service, 'oi', {}, ['pessoal/maya'], 'pessoal/maya')
    assert.ok(!result.ok)
    assert.match(result.error, /project of this conversation/)
  })

  it('⛔ projeto inexistente: recusa', async () => {
    const { service } = build()
    const result = await ask(service, 'oi', {}, ['fantasma/maya'], 'fantasma/maya')
    assert.ok(!result.ok)
    assert.match(result.error, /no such project: fantasma/)
  })

  it('continua a conversa de ponte só a partir da conversa que a abriu (e as liberações são conferidas de novo)', async () => {
    const { service, sessions } = build()
    const first = await ask(service)
    assert.ok(first.ok)
    const again = await ask(service, 'e o boleto?', { sessionId: first.ok ? first.sessionId : '' })
    assert.ok(again.ok)
    assert.strictEqual(again.ok && again.sessionId, 'ponte-1')

    // Outra conversa do mesmo agente: não continua.
    sessions.set('pai-2', session('pai-2', 'assistente', { owner: { id: 'ana' }, project: 'pessoal' }))
    const intruder = await service.delegate({ allowed: ALLOWED, agentId: 'logiccus/maya', message: 'x', sessionId: 'ponte-1' }, { sessionId: 'pai-2' })
    assert.ok(!intruder.ok)
    assert.match(intruder.error, /continues only from the conversation that opened it/)

    // Uma conversa de outro projeto que não é filha desta: não continua.
    const alheia = await ask(service, 'x', { sessionId: 'alheia' })
    assert.ok(!alheia.ok)
    assert.match(alheia.error, /only from the conversation that opened it/)

    // A entrada foi retirada depois: a conversa existente também para.
    const inbound = [GRANT]
    const sem = build({ inbound })
    const opened = await ask(sem.service)
    assert.ok(opened.ok)
    inbound.length = 0
    const revoked = await ask(sem.service, 'x', { sessionId: opened.ok ? opened.sessionId : '' })
    assert.ok(!revoked.ok)
    assert.match(revoked.error, /no inbound grant/)
  })

  it('a conversa de ponte não continua pelo agent:<id> comum', async () => {
    const { service } = build()
    const first = await ask(service)
    assert.ok(first.ok)
    const plain = await service.delegate({ allowed: ['maya'], agentId: 'maya', message: 'x', sessionId: first.ok ? first.sessionId : '' }, { sessionId: 'pai' })
    assert.ok(!plain.ok)
    assert.match(plain.error, /call into another project/)
  })

  it('profundidade e ciclo continuam valendo', async () => {
    const { service, created } = build({ parent: { owner: { id: 'ana' }, project: 'pessoal', delegationDepth: 2, delegationChain: ['topo', 'meio', 'assistente'] } })
    const deep = await ask(service)
    assert.ok(!deep.ok)
    assert.match(deep.error, /depth limit/)

    const cycle = build({ parent: { owner: { id: 'ana' }, project: 'pessoal', delegationDepth: 1, delegationChain: ['maya', 'assistente'] } })
    const loop = await ask(cycle.service)
    assert.ok(!loop.ok)
    assert.match(loop.error, /no cycles/)
    assert.strictEqual(created.length + cycle.created.length, 0)
  })

  it('wait: 0 abre a conversa e devolve pendente; a resposta chega depois na conversa que chamou', async () => {
    const { service } = build()
    const delivered: string[] = []
    service.useLateDelivery((_parent, text) => void delivered.push(text))
    const result = await ask(service, 'oi', { wait: false })
    assert.ok(result.ok && result.pending)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.strictEqual(delivered.length, 1)
    assert.match(delivered[0], /Reply from logiccus\/maya[\s\S]*\*\*\*/)
  })

  it('o talk sem nada lista só o de outro projeto que passa pelas duas liberações', async () => {
    const ok = build()
    const listed = await ok.service.directory(['logiccus/maya'], { sessionId: 'pai' })
    assert.deepStrictEqual(listed.agents, [{ id: 'logiccus/maya', name: 'Maya', project: 'Logiccus' }])

    const semEntrada = build({ inbound: [] })
    assert.deepStrictEqual((await semEntrada.service.directory(['logiccus/maya'], { sessionId: 'pai' })).agents, [])
    const semMembro = build({ members: [] })
    assert.deepStrictEqual((await semMembro.service.directory(['logiccus/maya'], { sessionId: 'pai' })).agents, [])
  })

  it('o estado de uma conversa de ponte só vale para a conversa que a abriu, com a resposta mascarada', async () => {
    const { service, sessions } = build()
    service.useLookup({
      name: () => undefined,
      find: async () => undefined,
      conversations: async () => [],
      lastReply: async () => 'resposta segredo-123',
    })
    const first = await ask(service)
    assert.ok(first.ok)
    const id = first.ok ? first.sessionId : ''
    const mine = await service.status(ALLOWED, id, { sessionId: 'pai' })
    assert.ok(mine.ok)
    assert.deepStrictEqual(mine.ok && mine.status, { conversation: id, to: 'logiccus/maya', running: false, reply: 'resposta ***' })

    sessions.set('pai-2', session('pai-2', 'assistente', { owner: { id: 'ana' }, project: 'pessoal' }))
    const other = await service.status(ALLOWED, id, { sessionId: 'pai-2' })
    assert.ok(!other.ok)
  })
})
