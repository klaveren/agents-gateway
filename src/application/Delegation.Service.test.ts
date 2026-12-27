import assert from 'node:assert'
import { SessionBusyError } from '@domain/errors/Domain.Error'
import { describe, it } from 'node:test'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { ISession } from '@domain/models/Session.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { ITurnLive, TLiveTurnSignal } from '@domain/ports/TurnLive.Port'
import { NullConversationRepository } from '@infra/persistence/Null.ConversationRepository'
import { CreateSessionUseCase } from './CreateSession.Usecase'
import { DelegationService, IStoredConversation, ownIssue } from './Delegation.Service'
import { SendMessageUseCase } from './SendMessage.Usecase'

const until = async (done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('DelegationService', () => {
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

  const build = (parentMetadata: Record<string, unknown> = { owner: { id: 'ana' } }) => {
    const sessions = new Map<string, ISession>([['pai', session('pai', 'redator', parentMetadata)]])
    const created: ICreateSessionInput[] = []
    let next = 0
    const provider: IAgentProvider = {
      createSession: async (input) => {
        created.push(input)
        const id = `filha-${++next}`
        sessions.set(id, session(id, input.agentId ?? '', input.metadata))
        return { id, provider: EProvider.CLAUDE, mode: EMode.CHAT, createdAt: new Date() }
      },
      sendMessage: async function* (sessionId, input) {
        yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: `[${sessions.get(sessionId)?.agentId}] ${input.text}` } }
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
    const service = new DelegationService(
      provider,
      new CreateSessionUseCase(provider),
      new SendMessageUseCase(provider, new NullConversationRepository()),
      () => 2,
      (id) => (id === 'pong' ? [EMode.AGENT] : [EMode.CHAT]),
    )
    return { service, created, sessions }
  }

  it('abre a filha com o mesmo dono e os metadados da delegação, e devolve a resposta', async () => {
    const { service, created } = build()
    const result = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'traduza oi' }, { sessionId: 'pai' })

    assert.deepStrictEqual(result, { ok: true, agentId: 'tradutor', sessionId: 'filha-1', reply: '[tradutor] traduza oi' })
    assert.deepStrictEqual(created[0].metadata, {
      owner: { id: 'ana' },
      delegatedBy: 'pai',
      delegatedFrom: 'redator',
      delegationDepth: 1,
      delegationChain: ['redator', 'tradutor'],
    })
    // É a marca que deixa abrir um subagente (ver `AgentProvider.createSession`).
    assert.strictEqual(created[0].delegated, true)
  })

  it('⚖️ a resposta não se perde: chegou depois do turno da mãe, vira um turno novo dela; noutro turno dela, entra na fila', async () => {
    const { service, sessions } = build()
    const late: Array<{ parent: string; text: string }> = []
    service.useLateDelivery((parent, text) => void late.push({ parent, text }))
    const parent = sessions.get('pai')!
    // A mãe no mesmo turno que delegou: a resposta volta pela ferramenta, nada a mais.
    parent.status = 'running'
    parent.turns = 3
    await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'um' }, { sessionId: 'pai' })
    assert.strictEqual(late.length, 0)

    // A chamada caiu e o turno da mãe acabou enquanto a filha trabalhava.
    const original = (service as unknown as { sendMessage: { execute: (id: string, input: { text: string }) => AsyncIterable<unknown> } }).sendMessage
    const execute = original.execute.bind(original)
    original.execute = async function* (id: string, input: { text: string }) {
      parent.status = 'idle'
      yield* execute(id, input)
    }
    await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'dois' }, { sessionId: 'pai' })
    assert.strictEqual(late.length, 1)
    assert.strictEqual(late[0].parent, 'pai')
    assert.match(late[0].text, /Reply from tradutor \(conversation filha-2\), that arrived after your turn ended[\s\S]*\[tradutor\] dois/)
  })

  it('⚖️ o turno cortado no meio volta com o aviso e o motivo; sem texto nenhum, volta como falha', async () => {
    const { service } = build()
    const { provider } = service as unknown as { provider: IAgentProvider }
    let text = 'Gravado. Agora a prova.'
    provider.sendMessage = async function* (sessionId) {
      const timestamp = new Date()
      if (text) yield { type: 'text.delta', sessionId, timestamp, payload: { text } }
      yield { type: 'warning', sessionId, timestamp, payload: { message: 'Laço: run_bash {} repetido 6 vezes; turno parado.' } }
      yield { type: 'message.aborted', sessionId, timestamp }
    }
    const cut = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'oi' }, { sessionId: 'pai' })
    assert.ok(cut.ok)
    assert.match(cut.reply ?? '', /^\[Gateway notice: this turn was CUT before the end \(Laço: run_bash .*6 vezes.*partial[\s\S]*Gravado\. Agora a prova\.$/)
    text = ''
    const failed = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'oi' }, { sessionId: 'pai' })
    assert.deepStrictEqual(failed, { ok: false, error: 'tradutor failed: the turn was interrupted' })
  })

  it('⚖️ a filha sai da memória ao fim do turno dela (não ocupa a vaga de conversa viva); a mãe, não', async () => {
    const { service: base } = build()
    const internals = base as unknown as { provider: IAgentProvider; createSession: CreateSessionUseCase; sendMessage: SendMessageUseCase }
    const released: string[] = []
    const service = new DelegationService(
      internals.provider,
      internals.createSession,
      internals.sendMessage,
      () => 2,
      () => [EMode.CHAT],
      undefined,
      (id) => void released.push(id),
    )
    const result = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'oi' }, { sessionId: 'pai' })
    assert.ok(result.ok)
    assert.deepStrictEqual(released, [result.sessionId])
  })

  it('⚖️ a filha encerrada (o gateway reiniciou) volta pelo histórico; a de outra mãe e a apagada, não', async () => {
    const { sessions, service: base } = build()
    const internals = base as unknown as { provider: IAgentProvider; createSession: CreateSessionUseCase; sendMessage: SendMessageUseCase }
    const stored = new Map<string, { agentId: string; delegatedBy?: unknown }>([
      ['filha-velha', { agentId: 'tradutor', delegatedBy: 'pai' }],
      ['de-outra', { agentId: 'tradutor', delegatedBy: 'outra-mae' }],
    ])
    const resumed: string[] = []
    const service = new DelegationService(
      internals.provider,
      internals.createSession,
      internals.sendMessage,
      () => 2,
      () => [EMode.CHAT],
      async (id, parentId) => {
        const found = stored.get(id)
        if (found && found.delegatedBy === parentId) {
          resumed.push(id)
          // A retomada põe a filha de volta na memória do provider.
          sessions.set(id, session(id, found.agentId, { delegatedBy: parentId }))
        }
        return found
      },
    )
    const back = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'filha-velha', message: 'continue' }, { sessionId: 'pai' })
    assert.deepStrictEqual([back.ok, resumed], [true, ['filha-velha']])
    const other = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'de-outra', message: 'x' }, { sessionId: 'pai' })
    assert.deepStrictEqual(other, { ok: false, error: 'conversation de-outra is not a delegation of this conversation to tradutor' })
    const gone = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'apagada', message: 'x' }, { sessionId: 'pai' })
    assert.match(gone.ok ? '' : gone.error, /was deleted or does not exist/)
  })

  it('a filha trabalha no projeto da conversa-mãe (o construtor grava nele)', async () => {
    const { service, created } = build({ owner: { id: 'ana' }, project: 'xpto' })
    await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'x' }, { sessionId: 'pai' })
    assert.strictEqual(created[0].metadata?.project, 'xpto')
  })

  it('⛔ recusa: fora da lista, ciclo (inclusive o próprio agente) e acima da profundidade', async () => {
    const { service } = build()
    assert.match(JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'outro', message: 'x' }, { sessionId: 'pai' })), /not allowed/)
    // O próprio agente, sem o `agent:<ele mesmo>` ligado.
    assert.match(JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'redator', message: 'x' }, { sessionId: 'pai' })), /cannot delegate to itself/)

    const deep = build({ delegationDepth: 2, delegationChain: ['a', 'b', 'redator'] })
    assert.match(JSON.stringify(await deep.service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'x' }, { sessionId: 'pai' })), /depth limit/)
    assert.match(JSON.stringify(await deep.service.delegate({ allowed: ['a'], agentId: 'a', message: 'x' }, { sessionId: 'pai' })), /no cycles/)
  })

  it('continua a filha desta conversa; recusa a de outra conversa e chamada sem sessão', async () => {
    const { service, sessions } = build()
    const first = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'um' }, { sessionId: 'pai' })
    const childId = first.ok ? first.sessionId : ''
    const again = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'dois', sessionId: childId }, { sessionId: 'pai' })
    assert.deepStrictEqual(again.ok && again.sessionId, childId)

    sessions.set('estranha', session('estranha', 'tradutor', { delegatedBy: 'outra-pai' }))
    assert.match(
      JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'x', sessionId: 'estranha' }, { sessionId: 'pai' })),
      /not a delegation/,
    )
    assert.match(JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'x' }, {})), /needs the calling conversation/)
  })
  it('⚖️ continua a conversa da PESSOA com o agente: mensagem com cabeçalho, e a conversa viva não sai da memória', async () => {
    const { sessions, service: base } = build({ owner: { id: 'ana' }, project: 'bh' })
    const internals = base as unknown as { provider: IAgentProvider; createSession: CreateSessionUseCase; sendMessage: SendMessageUseCase }
    const released: string[] = []
    const service = new DelegationService(
      internals.provider,
      internals.createSession,
      internals.sendMessage,
      () => 2,
      () => [EMode.CHAT],
      undefined,
      (id) => released.push(id),
    )
    sessions.set('da-ana', session('da-ana', 'integra', { owner: { id: 'ana' }, project: 'bh' }))
    const result = await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'da-ana', message: 'oi' }, { sessionId: 'pai' })
    assert.ok(result.ok)
    assert.match(result.reply, /^\[integra\] \[Message from agent redator \(conversation pai\), on behalf of the same person/)
    assert.match(result.reply, /\n\noi$/)
    assert.deepStrictEqual(released, [])

    sessions.set('rodando', { ...session('rodando', 'integra', { owner: { id: 'ana' }, project: 'bh' }), status: 'running' })
    assert.match(JSON.stringify(await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'rodando', message: 'x' }, { sessionId: 'pai' })), /running a turn/)
  })

  it('⛔ a conversa que não é filha: só da mesma pessoa e conta, no mesmo projeto, com o agente pedido, e nunca a filha de outra', () => {
    const parent = { id: 'pai', agentId: 'atlas', metadata: { owner: { id: 'ana', account: 'c1' }, project: 'bh' } }
    const target = (metadata: Record<string, unknown>, agentId = 'integra'): IStoredConversation => ({ agentId, metadata })
    assert.strictEqual(ownIssue(parent, target({ owner: { id: 'ana', account: 'c1' }, project: 'bh' }), 's', 'integra'), undefined)
    assert.match(ownIssue(parent, target({ owner: { id: 'bia', account: 'c1' }, project: 'bh' }), 's', 'integra') ?? '', /another person/)
    assert.match(ownIssue(parent, target({ owner: { id: 'ana', account: 'c2' }, project: 'bh' }), 's', 'integra') ?? '', /another person/)
    assert.match(ownIssue(parent, target({ project: 'bh' }), 's', 'integra') ?? '', /another person/)
    assert.match(ownIssue(parent, target({ owner: { id: 'ana', account: 'c1' }, project: 'xpto' }), 's', 'integra') ?? '', /another project/)
    assert.match(ownIssue(parent, target({ owner: { id: 'ana', account: 'c1' }, project: 'bh' }, 'outro'), 's', 'integra') ?? '', /is with outro/)
    assert.match(ownIssue(parent, target({ owner: { id: 'ana', account: 'c1' }, project: 'bh', delegatedBy: 'x' }), 's', 'integra') ?? '', /not a delegation/)
    // Sem dono na conversa que chama, nada continua.
    assert.match(ownIssue({ ...parent, metadata: {} }, target({}), 's', 'integra') ?? '', /another person/)
  })

  it('⚖️ a conversa da pessoa que não está viva volta pelo histórico (e sai ao fim); a recusada não volta', async () => {
    const { sessions, service: base } = build({ owner: { id: 'ana' }, project: 'bh' })
    const internals = base as unknown as { provider: IAgentProvider; createSession: CreateSessionUseCase; sendMessage: SendMessageUseCase }
    const stored = new Map<string, IStoredConversation>([
      ['gravada', { agentId: 'integra', metadata: { owner: { id: 'ana' }, project: 'bh' } }],
      ['de-outro', { agentId: 'integra', metadata: { owner: { id: 'bia' }, project: 'bh' } }],
    ])
    const resumed: Array<[string, string]> = []
    const released: string[] = []
    const service = new DelegationService(
      internals.provider,
      internals.createSession,
      internals.sendMessage,
      () => 2,
      () => [EMode.CHAT],
      async (id) => {
        const found = stored.get(id)
        return found && { agentId: found.agentId, delegatedBy: found.metadata?.delegatedBy }
      },
      (id) => released.push(id),
      async (id, accept, via) => {
        const found = stored.get(id)!
        const issue = accept(found)
        if (issue) return issue
        resumed.push([id, via])
        sessions.set(id, session(id, found.agentId, found.metadata))
        return undefined
      },
    )
    const back = await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'gravada', message: 'oi' }, { sessionId: 'pai' })
    assert.deepStrictEqual([back.ok, resumed, released], [true, [['gravada', 'pai']], ['gravada']])
    const other = await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'de-outro', message: 'x' }, { sessionId: 'pai' })
    assert.match(other.ok ? '' : other.error, /another person/)
    assert.strictEqual(resumed.length, 1)
  })

  it('⚖️ `wait: false` não espera: volta pendente, e a resposta entra depois — num turno novo, ou na fila do turno que roda', async () => {
    const { service, sessions } = build()
    const late: string[] = []
    service.useLateDelivery((_parent, text) => void late.push(text))
    const result = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'um', wait: false }, { sessionId: 'pai' })
    assert.deepStrictEqual(result, { ok: true, agentId: 'tradutor', sessionId: 'filha-1', reply: '', pending: true })
    await until(() => late.length > 0)
    assert.match(late[0], /^\[Reply from tradutor \(conversation filha-1\), that you requested without waiting[\s\S]*\[tradutor\] um$/)

    const queued: string[] = []
    const internals = service as unknown as { provider: IAgentProvider }
    internals.provider.enqueue = (_id, text) => queued.push(text)
    sessions.get('pai')!.status = 'running'
    await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'dois', wait: false }, { sessionId: 'pai' })
    await until(() => queued.length > 0)
    assert.match(queued[0], /that you requested without waiting[\s\S]*\[tradutor\] dois$/)
    assert.strictEqual(late.length, 1)
  })

  describe('o `talk` sem mensagem: com quem falar e o estado de uma conversa', () => {
    const lookupFor = (stored: Array<IStoredConversation & { id: string; title?: string }>, replies: Record<string, string> = {}) => ({
      name: (id: string) => ({ integra: 'Integra' })[id],
      find: async (id: string) => stored.find((item) => item.id === id),
      conversations: async () => stored,
      lastReply: async (id: string) => replies[id],
    })

    it('lista os agentes que ele chama e as conversas abertas: as filhas dele e as da pessoa no mesmo projeto', async () => {
      const { service } = build({ owner: { id: 'ana' }, project: 'bh' })
      service.useLookup(
        lookupFor([
          { id: 'pai', agentId: 'redator', metadata: { owner: { id: 'ana' }, project: 'bh' } },
          { id: 'filha', agentId: 'tradutor', metadata: { owner: { id: 'ana' }, project: 'bh', delegatedBy: 'pai' } },
          { id: 'da-ana', agentId: 'integra', title: 'Notas', metadata: { owner: { id: 'ana' }, project: 'bh' } },
          { id: 'outro-projeto', agentId: 'integra', metadata: { owner: { id: 'ana' }, project: 'xpto' } },
          { id: 'filha-de-outra', agentId: 'integra', metadata: { owner: { id: 'ana' }, project: 'bh', delegatedBy: 'outra' } },
          { id: 'fora-da-lista', agentId: 'secreto', metadata: { owner: { id: 'ana' }, project: 'bh' } },
        ]),
      )
      // A outra sessão do MESMO agente aparece, mesmo sem ele na própria lista.
      const mine = build({ owner: { id: 'ana' }, project: 'bh' }).service
      mine.useLookup(lookupFor([{ id: 'outra-sessao', agentId: 'redator', title: 'Dias atrás', metadata: { owner: { id: 'ana' }, project: 'bh' } }]))
      assert.deepStrictEqual((await mine.directory(['integra'], { sessionId: 'pai' })).conversations, [
        { conversation: 'outra-sessao', to: 'redator', kind: 'person', title: 'Dias atrás' },
      ])
      assert.deepStrictEqual(await service.directory(['tradutor', 'integra'], { sessionId: 'pai' }), {
        agents: [{ id: 'tradutor' }, { id: 'integra', name: 'Integra' }],
        conversations: [
          { conversation: 'filha', to: 'tradutor', kind: 'child' },
          { conversation: 'da-ana', to: 'integra', kind: 'person', title: 'Notas' },
        ],
      })
      // Sem a conversa que chama, só os agentes.
      assert.deepStrictEqual((await service.directory(['integra'], {})).conversations, [])
    })

    it('⛔ o estado só da conversa que ele alcançaria: a filha ou a da mesma pessoa; a de outra pessoa e fora da lista, não', async () => {
      const { service, sessions } = build({ owner: { id: 'ana' }, project: 'bh' })
      service.useLookup(
        lookupFor(
          [
            { id: 'gravada', agentId: 'integra', metadata: { owner: { id: 'ana' }, project: 'bh' } },
            { id: 'da-bia', agentId: 'integra', metadata: { owner: { id: 'bia' }, project: 'bh' } },
          ],
          { gravada: 'pronto', 'filha-de-outra': 'entregue', 'outra-sessao': 'sigo' },
        ),
      )
      // ⚖️ Só LER: a filha de outra conversa (mesma pessoa e projeto) e a outra sessão do mesmo agente.
      sessions.set('filha-de-outra', session('filha-de-outra', 'integra', { owner: { id: 'ana' }, project: 'bh', delegatedBy: 'outra' }))
      sessions.set('outra-sessao', session('outra-sessao', 'redator', { owner: { id: 'ana' }, project: 'bh' }))
      assert.deepStrictEqual(await service.status(['integra'], 'filha-de-outra', { sessionId: 'pai' }), {
        ok: true,
        status: { conversation: 'filha-de-outra', to: 'integra', running: false, reply: 'entregue' },
      })
      assert.deepStrictEqual(await service.status(['integra'], 'outra-sessao', { sessionId: 'pai' }), {
        ok: true,
        status: { conversation: 'outra-sessao', to: 'redator', running: false, reply: 'sigo' },
      })
      sessions.set('viva', { ...session('viva', 'integra', { owner: { id: 'ana' }, project: 'bh' }), status: 'running' })
      assert.deepStrictEqual(await service.status(['integra'], 'gravada', { sessionId: 'pai' }), {
        ok: true,
        status: { conversation: 'gravada', to: 'integra', running: false, reply: 'pronto' },
      })
      assert.deepStrictEqual(await service.status(['integra'], 'viva', { sessionId: 'pai' }), { ok: true, status: { conversation: 'viva', to: 'integra', running: true } })
      assert.match(JSON.stringify(await service.status(['integra'], 'da-bia', { sessionId: 'pai' })), /another person/)
      assert.match(JSON.stringify(await service.status(['tradutor'], 'gravada', { sessionId: 'pai' })), /not allowed to talk to integra/)
      assert.match(JSON.stringify(await service.status(['integra'], 'sumiu', { sessionId: 'pai' })), /was deleted or does not exist/)
      assert.match(JSON.stringify(await service.status(['integra'], 'gravada', {})), /needs the calling conversation/)
    })
  })

  describe('⚖️ destino ocupado: a mensagem entra na fila e a resposta volta sozinha', () => {
    /** O turno ao vivo de mentira: o teste diz o que o destino faz (a mensagem entra, o texto sai, o turno acaba). */
    const fakeLive = () => {
      const listeners = new Map<string, Set<(signal: TLiveTurnSignal) => void>>()
      const live = {
        subscribe: (id: string, listener: (signal: TLiveTurnSignal) => void) => {
          const set = listeners.get(id) ?? new Set()
          listeners.set(id, set.add(listener))
          return () => void set.delete(listener)
        },
      } as unknown as ITurnLive
      const emit = (id: string, signal: TLiveTurnSignal) => [...(listeners.get(id) ?? [])].forEach((listener) => listener(signal))
      const event = (id: string, type: string, payload: Record<string, unknown>) =>
        emit(id, { type: 'turn.event', event: { type, sessionId: id, timestamp: new Date(), payload } as never })
      return { live, emit, event, watching: (id: string) => listeners.get(id)?.size ?? 0 }
    }

    const build2 = () => {
      const { service, sessions } = build()
      const late: string[] = []
      service.useLateDelivery((_parent, text) => void late.push(text))
      return { service, sessions, late }
    }
    const busy = () => {
      const { service, sessions } = build()
      const provider = (service as unknown as { provider: IAgentProvider }).provider
      const queued: Array<{ id: string; text: string }> = []
      provider.enqueue = (id, text) => {
        if (sessions.get(id)?.status !== 'running') return undefined
        queued.push({ id, text })
        return queued.filter((item) => item.id === id).length
      }
      sessions.set('ocupada', { ...session('ocupada', 'tradutor', { owner: { id: 'ana' }, delegatedBy: 'pai' }), status: 'running' })
      const late: Array<{ parent: string; text: string }> = []
      service.useLateDelivery((parent, text) => void late.push({ parent, text }))
      const fake = fakeLive()
      service.useLive(fake.live)
      return { service, sessions, queued, late, ...fake }
    }
    const tick = () => new Promise((resolve) => setImmediate(resolve))

    it('⛔ quem pediu é uma FILHA: a resposta entra num turno dela, nunca pela porta da pessoa (que a recusa)', async () => {
      const { service, sessions, late } = build2()
      sessions.set('filha', session('filha', 'meio', { owner: { id: 'ana' }, delegatedBy: 'pai' }))
      const turns: string[] = []
      const provider = (service as unknown as { provider: IAgentProvider }).provider
      const original = provider.sendMessage.bind(provider)
      provider.sendMessage = (id, input) => {
        if (id === 'filha') turns.push(input.text)
        return original(id, input)
      }
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'um', wait: false }, { sessionId: 'filha' })
      await until(() => turns.length > 0)
      assert.match(turns[0], /^\[Reply from tradutor[\s\S]*\[tradutor\] um$/)
      assert.deepStrictEqual(late, [])
    })

    it('⛔ conversa ocupada: tenta de novo; recusada de outro jeito (o dreno), fica guardada e não some', async () => {
      const { service } = build2()
      const kept: string[] = []
      let calls = 0
      service.useLateDelivery(
        (parent) => {
          calls += 1
          if (calls === 1) return Promise.reject(new SessionBusyError(parent))
          return Promise.reject(new Error('The gateway is restarting for an update'))
        },
        (_parent, text) => void kept.push(text),
      )
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'um', wait: false }, { sessionId: 'pai' })
      const deadline = Date.now() + 3000
      while (!kept.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
      assert.strictEqual(calls, 2)
      assert.strictEqual(kept.length, 1)
      assert.match(kept[0], /\[tradutor\] um$/)
    })

    it('⛔ drenando: a resposta e a mensagem que não entrou ficam guardadas, e nenhum turno novo nasce', async () => {
      const { service, sessions, late, emit } = busy()
      const kept: Array<{ id: string; text: string }> = []
      let direct = 0
      service.useLateDelivery(
        (_parent, text) => void late.push({ parent: 'pai', text }),
        (id, text) => void kept.push({ id, text }),
      )
      service.usePause(() => true)
      const provider = (service as unknown as { provider: IAgentProvider }).provider
      const original = provider.sendMessage.bind(provider)
      provider.sendMessage = (id, input) => {
        direct += 1
        return original(id, input)
      }
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'um' }, { sessionId: 'pai' })
      // O destino acaba sem a mensagem ter entrado.
      sessions.get('ocupada')!.status = 'idle'
      emit('ocupada', { type: 'turn.finished' })
      await until(() => kept.length > 1)
      assert.deepStrictEqual(kept[0], { id: 'ocupada', text: 'um' })
      assert.strictEqual(kept[1].id, 'pai')
      assert.match(kept[1].text, /Your message is saved/)
      assert.strictEqual(direct, 0)
      assert.deepStrictEqual(late, [])
    })

    it('⚖️ várias mensagens lidas no MESMO turno do destino: a resposta chega uma vez só', async () => {
      const { service, sessions, late, event, emit } = busy()
      for (const message of ['um', 'dois', 'três']) await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message }, { sessionId: 'pai' })
      event('ocupada', 'message.injected', { text: 'um' })
      event('ocupada', 'text.delta', { text: 'li a primeira. ' })
      event('ocupada', 'message.injected', { text: 'dois' })
      event('ocupada', 'message.injected', { text: 'três' })
      event('ocupada', 'text.delta', { text: 'pronto' })
      sessions.get('ocupada')!.status = 'idle'
      emit('ocupada', { type: 'turn.finished' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.strictEqual(late.length, 1)
      assert.match(late[0].text, /li a primeira\. pronto$/)
    })

    it('📬 a guardada para uma FILHA abre o turno dela e a conclusão vai à mãe; a que não é filha, não é com este serviço', async () => {
      const { service, sessions, late } = build2()
      sessions.set('filha', session('filha', 'tradutor', { owner: { id: 'ana' }, delegatedBy: 'pai' }))
      assert.strictEqual(await service.kept('pai', 'oi'), false)
      assert.strictEqual(await service.kept('filha', 'segue'), true)
      await until(() => late.length > 0)
      assert.match(late[0], /^\[Reply from tradutor \(conversation filha\), that arrived after your turn ended[\s\S]*\[tradutor\] segue$/)
    })

    it('🌉 a guardada para a filha de OUTRO projeto: a conclusão sai mascarada', async () => {
      const { service, sessions, late } = build2()
      sessions.set('filha', session('filha', 'tradutor', { owner: { id: 'ana' }, delegatedBy: 'pai', calledFrom: { conversationId: 'pai' } }))
      service.useBridge({ mask: (text: string) => text.replace('segredo', '***') } as unknown as Parameters<typeof service.useBridge>[0])
      assert.strictEqual(await service.kept('filha', 'segredo'), true)
      await until(() => late.length > 0)
      assert.match(late[0], /\*\*\*$/)
    })

    it('⛔ a guardada que não conseguiu começar o turno da filha falha, para ser tentada de novo', async () => {
      const { service, sessions, late } = build2()
      sessions.set('filha', session('filha', 'tradutor', { owner: { id: 'ana' }, delegatedBy: 'pai' }))
      const provider = (service as unknown as { provider: IAgentProvider }).provider
      // eslint-disable-next-line require-yield
      provider.sendMessage = async function* () {
        throw new SessionBusyError('filha')
      }
      await assert.rejects(service.kept('filha', 'segue'))
      assert.deepStrictEqual(late, [])
    })

    it('não recusa: enfileira e devolve na hora; a resposta ao que entrou vira um turno novo da mãe parada', async () => {
      const { service, sessions, queued, late, event, emit } = busy()
      const result = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'traduza oi' }, { sessionId: 'pai' })
      assert.deepStrictEqual(result, { ok: true, agentId: 'tradutor', sessionId: 'ocupada', reply: '', pending: true, queued: true })
      assert.deepStrictEqual(queued, [{ id: 'ocupada', text: 'traduza oi' }])

      event('ocupada', 'text.delta', { text: 'antes, de outro pedido. ' })
      event('ocupada', 'message.injected', { text: 'traduza oi' })
      event('ocupada', 'text.delta', { text: 'hello' })
      sessions.get('ocupada')!.status = 'idle'
      emit('ocupada', { type: 'turn.finished' })
      await tick()
      assert.strictEqual(late.length, 1)
      assert.strictEqual(late[0].parent, 'pai')
      assert.match(late[0].text, /^\[Reply from tradutor \(conversation ocupada\), to the message queued for it[^\]]*\]\n\nhello$/)
    })

    it('⛔ a resposta que chegou no último instante do turno da mãe e não entrou não some: vira um turno novo dela', async () => {
      const { service, sessions, queued, late, event, emit } = busy()
      sessions.get('pai')!.status = 'running'
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'um' }, { sessionId: 'pai' })
      event('ocupada', 'message.injected', { text: 'um' })
      event('ocupada', 'text.delta', { text: 'one' })
      emit('ocupada', { type: 'turn.finished' })
      await tick()
      assert.strictEqual(queued[1].id, 'pai')
      // O turno da mãe acaba sem a mensagem ter entrado (a fila dele é apagada).
      sessions.get('pai')!.status = 'idle'
      emit('pai', { type: 'turn.finished' })
      await tick()
      assert.strictEqual(late.length, 1)
      assert.match(late[0].text, /Reply from tradutor[\s\S]*\n\none$/)
    })

    it('com a mãe rodando, a resposta entra no turno dela (a fila da mãe)', async () => {
      const { service, sessions, queued, late, event, emit } = busy()
      sessions.get('pai')!.status = 'running'
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'um' }, { sessionId: 'pai' })
      event('ocupada', 'message.injected', { text: 'um' })
      event('ocupada', 'text.delta', { text: 'one' })
      emit('ocupada', { type: 'turn.finished' })
      await tick()
      assert.deepStrictEqual(late, [])
      assert.strictEqual(queued[1].id, 'pai')
      assert.match(queued[1].text, /Reply from tradutor[\s\S]*\n\none$/)
    })

    it('duas mensagens para o mesmo destino seguem a ordem da fila; lidas no mesmo turno, a resposta das duas é uma só', async () => {
      const { service, queued, late, event, emit } = busy()
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'primeira' }, { sessionId: 'pai' })
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'segunda' }, { sessionId: 'pai' })
      assert.deepStrictEqual(
        queued.map((item) => item.text),
        ['primeira', 'segunda'],
      )
      event('ocupada', 'message.injected', { text: 'primeira' })
      event('ocupada', 'message.injected', { text: 'segunda' })
      event('ocupada', 'text.delta', { text: 'as duas' })
      emit('ocupada', { type: 'turn.finished' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.strictEqual(late.length, 1)
      assert.ok(late[0].text.endsWith('as duas'))
    })

    it('o turno acabou sem ela entrar (parou): vai como turno novo, como com o destino parado', async () => {
      const { service, sessions, late, emit, watching } = busy()
      await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'de novo' }, { sessionId: 'pai' })
      assert.strictEqual(watching('ocupada'), 1)
      sessions.get('ocupada')!.status = 'idle'
      emit('ocupada', { type: 'turn.finished' })
      await tick()
      await tick()
      assert.strictEqual(watching('ocupada'), 0)
      assert.strictEqual(late.length, 1)
      assert.match(late[0].text, /\n\n\[tradutor\] de novo$/)
    })

    it('parado: igual a antes (espera e devolve a resposta), sem fila', async () => {
      const { service, sessions, queued } = busy()
      sessions.get('ocupada')!.status = 'idle'
      const result = await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'oi' }, { sessionId: 'pai' })
      assert.deepStrictEqual(result, { ok: true, agentId: 'tradutor', sessionId: 'ocupada', reply: '[tradutor] oi' })
      assert.deepStrictEqual(queued, [])
    })

    it('⛔ as travas valem antes da fila: fora da lista, ciclo, profundidade e a conversa de outra pessoa', async () => {
      const { service, sessions, queued } = busy()
      assert.match(JSON.stringify(await service.delegate({ allowed: ['outro'], agentId: 'tradutor', sessionId: 'ocupada', message: 'x' }, { sessionId: 'pai' })), /not allowed/)
      assert.match(
        JSON.stringify(await service.delegate({ allowed: ['redator'], agentId: 'redator', sessionId: 'ocupada', message: 'x' }, { sessionId: 'pai' })),
        /not a delegation of this conversation to redator/,
      )
      sessions.get('pai')!.metadata = { owner: { id: 'ana' }, delegationChain: ['tradutor', 'redator'] }
      assert.match(JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'x' }, { sessionId: 'pai' })), /no cycles/)
      sessions.get('pai')!.metadata = { owner: { id: 'ana' }, delegationDepth: 2 }
      assert.match(JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'ocupada', message: 'x' }, { sessionId: 'pai' })), /depth limit/)
      sessions.get('pai')!.metadata = { owner: { id: 'ana' }, project: 'bh' }
      sessions.set('da-bia', { ...session('da-bia', 'tradutor', { owner: { id: 'bia' }, project: 'bh' }), status: 'running' })
      assert.match(
        JSON.stringify(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'da-bia', message: 'x' }, { sessionId: 'pai' })),
        /another person/,
      )
      assert.deepStrictEqual(queued, [])
    })

    it('a conversa da pessoa ocupada: entra na fila com o cabeçalho de quem manda', async () => {
      const { service, sessions, queued } = busy()
      sessions.get('pai')!.metadata = { owner: { id: 'ana' }, project: 'bh' }
      sessions.set('da-ana', { ...session('da-ana', 'integra', { owner: { id: 'ana' }, project: 'bh' }), status: 'running' })
      const result = await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'da-ana', message: 'oi' }, { sessionId: 'pai' })
      assert.ok(result.ok && result.queued)
      assert.match(queued[0].text, /^\[Message from agent redator \(conversation pai\), on behalf of the same person[\s\S]*\n\noi$/)
    })
  })

  it('⚖️ a si mesmo, com o `agent:<ele mesmo>`: a cópia trabalha, não se copia de novo, e há um teto de cópias ao mesmo tempo', async () => {
    const { service, created, sessions } = build()
    const first = await service.delegate({ allowed: ['redator'], agentId: 'redator', message: 'parte 1' }, { sessionId: 'pai' })
    assert.deepStrictEqual(first, { ok: true, agentId: 'redator', sessionId: 'filha-1', reply: '[redator] parte 1' })
    assert.deepStrictEqual(created[0].metadata?.delegationChain, ['redator', 'redator'])
    // A cópia continua pela mãe, mas não abre outra cópia dela.
    assert.ok((await service.delegate({ allowed: ['redator'], agentId: 'redator', sessionId: 'filha-1', message: 'mais' }, { sessionId: 'pai' })).ok)
    assert.match(JSON.stringify(await service.delegate({ allowed: ['redator'], agentId: 'redator', message: 'x' }, { sessionId: 'filha-1' })), /no cycles/)

    // O teto: cinco trabalhando ao mesmo tempo; a sexta é recusada, e a vaga volta quando uma responde.
    const provider = (service as unknown as { provider: IAgentProvider }).provider
    const release: Array<() => void> = []
    provider.sendMessage = async function* (sessionId) {
      await new Promise<void>((resolve) => release.push(resolve))
      yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'feito' } }
    }
    sessions.get('pai')!.status = 'running'
    const working = [1, 2, 3, 4, 5].map((n) => service.delegate({ allowed: ['redator'], agentId: 'redator', message: `parte ${n}` }, { sessionId: 'pai' }))
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.match(
      JSON.stringify(await service.delegate({ allowed: ['redator'], agentId: 'redator', message: 'sexta' }, { sessionId: 'pai' })),
      /5 copies of redator are already working/,
    )
    release.forEach((go) => go())
    assert.ok((await Promise.all(working)).every((result) => result.ok))
    const again = service.delegate({ allowed: ['redator'], agentId: 'redator', message: 'agora cabe' }, { sessionId: 'pai' })
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    release.forEach((go) => go())
    assert.ok((await again).ok)
  })

  it('⚖️ a conversa da pessoa não é delegação: o agente delegado no fundo da cadeia fala nela, e ela pode ser do MESMO agente', async () => {
    // O chamador é uma filha no limite da profundidade, e o agente da conversa de destino está na cadeia.
    const { service, sessions, created } = build({ owner: { id: 'ana' }, project: 'bh', delegatedBy: 'raiz', delegationDepth: 2, delegationChain: ['maya', 'zeus', 'redator'] })
    sessions.set('da-ana-maya', session('da-ana-maya', 'maya', { owner: { id: 'ana' }, project: 'bh' }))
    const up = await service.delegate({ allowed: ['maya'], agentId: 'maya', sessionId: 'da-ana-maya', message: 'andamento: 50%' }, { sessionId: 'pai' })
    assert.ok(up.ok)
    assert.match(up.reply, /^\[maya\] \[Message from agent redator \(conversation pai\)[\s\S]*andamento: 50%$/)
    // Outra sessão do MESMO agente, sem ele estar na própria lista.
    sessions.set('outra-sessao', session('outra-sessao', 'redator', { owner: { id: 'ana' }, project: 'bh' }))
    const same = await service.delegate({ allowed: ['maya'], agentId: 'redator', sessionId: 'outra-sessao', message: 'atualizei o card' }, { sessionId: 'pai' })
    assert.ok(same.ok)
    assert.match(same.reply, /^\[redator\] \[Message from agent redator/)
    assert.strictEqual(created.length, 0)
    // ⛔ Continuam fechadas: a própria conversa, a de outra pessoa, a filha de outra conversa, e o agente fora da lista.
    assert.match(
      JSON.stringify(await service.delegate({ allowed: ['maya'], agentId: 'redator', sessionId: 'pai', message: 'x' }, { sessionId: 'pai' })),
      /this conversation itself/,
    )
    sessions.set('da-bia', session('da-bia', 'redator', { owner: { id: 'bia' }, project: 'bh' }))
    assert.match(JSON.stringify(await service.delegate({ allowed: ['maya'], agentId: 'redator', sessionId: 'da-bia', message: 'x' }, { sessionId: 'pai' })), /another person/)
    sessions.set('filha-de-outra', session('filha-de-outra', 'redator', { owner: { id: 'ana' }, project: 'bh', delegatedBy: 'outra' }))
    assert.match(
      JSON.stringify(await service.delegate({ allowed: ['maya'], agentId: 'redator', sessionId: 'filha-de-outra', message: 'x' }, { sessionId: 'pai' })),
      /not a delegation/,
    )
    sessions.set('da-ana-zeus', session('da-ana-zeus', 'zeus', { owner: { id: 'ana' }, project: 'bh' }))
    assert.match(JSON.stringify(await service.delegate({ allowed: ['maya'], agentId: 'zeus', sessionId: 'da-ana-zeus', message: 'x' }, { sessionId: 'pai' })), /not allowed/)
  })

  it('⛔ sem volta: quem espera a resposta de uma conversa não recebe mensagem dela (as duas travariam)', async () => {
    const { service, sessions } = build({ owner: { id: 'ana' }, project: 'bh' })
    const provider = (service as unknown as { provider: IAgentProvider }).provider
    sessions.set('da-ana', session('da-ana', 'integra', { owner: { id: 'ana' }, project: 'bh' }))
    sessions.set('terceira', session('terceira', 'tradutor', { owner: { id: 'ana' }, project: 'bh' }))
    const back: unknown[] = []
    provider.sendMessage = async function* (sessionId) {
      // A conversa chamada tenta falar com quem a chamou, direto e por uma terceira no meio.
      if (sessionId === 'da-ana') {
        back.push(await service.delegate({ allowed: ['redator'], agentId: 'redator', sessionId: 'pai', message: 'e aí?' }, { sessionId }))
        back.push(await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', sessionId: 'terceira', message: 'pergunte ao pai' }, { sessionId }))
      }
      if (sessionId === 'terceira') back.push(await service.delegate({ allowed: ['redator'], agentId: 'redator', sessionId: 'pai', message: 'e aí?' }, { sessionId }))
      yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'ok' } }
    }
    sessions.get('pai')!.status = 'running'
    const result = await service.delegate({ allowed: ['integra'], agentId: 'integra', sessionId: 'da-ana', message: 'oi' }, { sessionId: 'pai' })
    assert.ok(result.ok)
    assert.match(JSON.stringify(back[0]), /is waiting for the reply of this conversation/)
    assert.match(JSON.stringify(back[1]), /is waiting for the reply of this conversation/)
    assert.strictEqual((back[2] as { ok: boolean }).ok, true)
    // Acabou a espera: a mensagem volta a entrar.
    provider.sendMessage = async function* (sessionId, input) {
      yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: `[${sessions.get(sessionId)?.agentId}] ${input.text}` } }
    }
    sessions.get('pai')!.status = 'idle'
    assert.ok((await service.delegate({ allowed: ['redator'], agentId: 'redator', sessionId: 'pai', message: 'agora sim' }, { sessionId: 'da-ana' })).ok)
  })

  it('⚖️ a conclusão sobe: o agente chamado terminou esperando outro agente; a chamada aguarda o turno que lê a resposta', async () => {
    const { service, sessions } = build()
    const provider = (service as unknown as { provider: IAgentProvider }).provider
    const listeners = new Map<string, Set<(signal: TLiveTurnSignal) => void>>()
    service.useLive({
      subscribe: (id: string, listener: (signal: TLiveTurnSignal) => void) => {
        const set = listeners.get(id) ?? new Set()
        listeners.set(id, set.add(listener))
        return () => void set.delete(listener)
      },
    } as unknown as ITurnLive)
    const emit = (id: string, signal: TLiveTurnSignal) => [...(listeners.get(id) ?? [])].forEach((listener) => listener(signal))
    const late: string[] = []
    let answer: () => void = () => undefined
    const slow = new Promise<void>((resolve) => (answer = resolve))
    // O do meio fala com o tradutor SEM esperar e termina o turno; o tradutor só responde depois.
    provider.sendMessage = async function* (sessionId, input) {
      const agent = sessions.get(sessionId)?.agentId
      if (agent === 'meio' && input.text.startsWith('[Reply from')) {
        late.push(input.text)
        // Em produção quem emite é o `SendMessageUseCase`; aqui, o turno que leu a resposta.
        emit(sessionId, { type: 'turn.event', event: { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'conclusão: hello' } } as never })
        yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'conclusão: hello' } }
        emit(sessionId, { type: 'turn.finished' })
        return
      }
      if (agent === 'meio') {
        await service.delegate({ allowed: ['tradutor'], agentId: 'tradutor', message: 'traduza', wait: false }, { sessionId })
        yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'pedi ao tradutor, aguardo' } }
        return
      }
      await slow
      yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: `[${agent}] ${input.text}` } }
    }
    // ⛔ A resposta atrasada vira um turno novo do meio, que conclui — nunca pela porta da pessoa (ele é filha).
    service.useLateDelivery(() => assert.fail('a filha não passa pela porta da pessoa'))

    sessions.get('pai')!.status = 'running'
    let result: unknown
    const call = service.delegate({ allowed: ['meio'], agentId: 'meio', message: 'resolva' }, { sessionId: 'pai' }).then((value) => (result = value))
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
    // ⛔ O "pedi, aguardo" não volta como resposta: a chamada segue aberta.
    assert.strictEqual(result, undefined)
    answer()
    await call
    assert.deepStrictEqual(result, { ok: true, agentId: 'meio', sessionId: 'filha-1', reply: 'conclusão: hello' })
    assert.strictEqual(late.length, 1)
    assert.match(late[0], /Reply from tradutor[\s\S]*\[tradutor\] traduza$/)
  })
})
