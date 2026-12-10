import assert from 'node:assert'
import { afterEach, describe, it } from 'node:test'
import { EMode } from '@domain/enums/EMode.Enum'
import { applyLimits } from '@domain/models/Limits.Model'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { AgentNotFoundError, SessionNotFoundError } from '@domain/errors/Domain.Error'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { emptyPanel, freshIds, IConversationPanel } from '@domain/models/ConversationPanel.Model'
import { ISession } from '@domain/models/Session.Model'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { Request, Response } from 'express'
import { AgentController, IAgentControllerDeps } from './Agent.Controller'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { NullConversationRepository } from '@infra/persistence/Null.ConversationRepository'
import { NullSettingsRepository } from '@infra/persistence/Null.SettingsRepository'
import { IAgentSettings } from '@domain/models/Settings.Model'
import { withCaller } from '@infra/mcp/Caller.Identity'
import { ICallerProof } from './Caller.Proof'
import { drain } from './Drain.State'
import { TEST_AGENTS, testAgentCatalog } from '../../testing/Agents.Fixture'
import { AgentCatalog } from '@application/Agent.Catalog'
import { NullAgentRepository } from '@infra/persistence/Null.AgentRepository'

interface IBody {
  ok: boolean
  message?: string
  code?: string
  details?: unknown
  result?: unknown
}

const record = (overrides: Partial<ISession> = {}): ISession => ({
  id: 'google-chat-1',
  agentId: 'pesquisa-teste',
  provider: EProvider.GOOGLE,
  mode: EMode.CHAT,
  model: 'gemini-3.7-flash',
  tools: false,
  createdAt: new Date(0),
  lastActivityAt: new Date(0),
  status: 'idle',
  turns: 2,
  usage: { inputTokens: 5, outputTokens: 7 },
  ...overrides,
})

describe('AgentController', () => {
  /** Catálogo falso: nenhum teste aqui abre socket. */
  const fakeCatalog = (connected = false) =>
    ({
      mcpConnected: connected,
      mcp: { connectAll: async () => undefined, status: () => [{ id: 'crm', name: 'CRM', enabled: true, connected }], get: () => undefined, list: () => [] },
      localFor: () => [],
      list: async () => [{ origin: 'local' as const, name: 'run_bash', description: '', inputSchema: {} }],
      invoke: async () => ({ status: 'success' as const, result: '' }),
    }) as unknown as ToolCatalog

  const controllerWith = (overrides: Partial<IAgentProvider> = {}, catalog = fakeCatalog(), proof?: ICallerProof, extra: Partial<IAgentControllerDeps> = {}) => {
    const provider: IAgentProvider = {
      createSession: async () => ({ id: '123', provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }),
      sendMessage: async function* () {
        yield { type: 'message.started', sessionId: '1', timestamp: new Date() }
      },
      cancel: async () => {},
      dispose: async () => {},
      describe: () => record(),
      reconfigure: () => {
        throw new Error('not used')
      },
      list: () => [record()],
      ...overrides,
    }

    const deps: IAgentControllerDeps = {
      catalog,
      createSession: new CreateSessionUseCase(provider),
      sendMessage: new SendMessageUseCase(provider, new NullConversationRepository()),
      cancelSession: new CancelSessionUseCase(provider),
      reconfigureSession: new ReconfigureSessionUseCase(provider),
      deleteSession: new DeleteSessionUseCase(provider),
      getSession: new GetSessionUseCase(provider),
      listSessions: new ListSessionsUseCase(provider),
      proof,
      settings: new NullSettingsRepository(),
      conversations: new NullConversationRepository(),
      ...extra,
      // O seed faz o papel do banco no teste.
      agents: extra.agents ?? testAgentCatalog(),
    }

    return new AgentController(deps)
  }

  const mockRequest = (overrides: { params?: Record<string, string>; body?: unknown; accept?: string } = {}) =>
    ({
      params: overrides.params ?? {},
      body: overrides.body ?? {},
      query: {},
      headers: {},
      // O controller usa `accepts` para escolher entre SSE e JSON.
      accepts: (types: string[]) => types.find((type) => type === overrides.accept) ?? types[0],
    }) as unknown as Request

  const mockResponse = () => {
    const locals = {
      statusCode: 200,
      body: undefined as IBody | undefined,
      headers: {} as Record<string, string>,
      written: '',
      ended: false,
      flushed: false,
    }
    const listeners: Record<string, Array<() => void>> = {}

    const res: Partial<Response> = {
      status(code: number) {
        locals.statusCode = code
        return this as Response
      },
      json(data: IBody) {
        locals.body = data
        return this as Response
      },
      setHeader(name: string, value: string) {
        locals.headers[name] = value
        return this as Response
      },
      write(chunk: string) {
        locals.written += chunk
        return true
      },
      end() {
        locals.ended = true
        return this as Response
      },
      flushHeaders() {
        locals.flushed = true
      },
      on(event: string, listener: () => void) {
        ;(listeners[event] ??= []).push(listener)
        return this as Response
      },
    }

    return {
      res: res as Response,
      locals,
      emit: (event: string) => listeners[event]?.forEach((listener) => listener()),
    }
  }

  const HEALTH_ADMIN = { token: 'good-admin', id: 'root', email: 'root@x.test', role: 'admin' }
  const healthProof: ICallerProof = { prove: async (token) => token.startsWith('good-') }

  it('⛔ health público é só `ok`: sem contagem e sem reconectar MCP; o admin vê o detalhe', async () => {
    let attempts = 0
    const catalog = { mcp: { connectAll: async () => void (attempts += 1), status: () => [{ id: 'crm', name: 'CRM', enabled: true, connected: true }] } } as unknown as ToolCatalog
    const open = mockResponse()
    await controllerWith({}, catalog, healthProof).health(mockRequest(), open.res)
    assert.deepStrictEqual(open.locals.body?.result, { status: 'ok' })
    assert.strictEqual(attempts, 0)

    const admin = mockResponse()
    await withCaller(HEALTH_ADMIN, () => controllerWith({}, catalog, healthProof).health(mockRequest(), admin.res))
    const result = admin.locals.body?.result as { status: string; sessions: number; mcp: { connected: boolean } }
    assert.strictEqual(result.sessions, 1)
    assert.strictEqual(result.mcp.connected, true)
  })

  it('⚖️ do próprio servidor, `?turns` diz quantos turnos estão rodando (o deploy espera zerar); de fora, não', async () => {
    const catalog = { mcp: { connectAll: async () => undefined, status: () => [] } } as unknown as ToolCatalog
    const ask = async (remoteAddress: string) => {
      const { res, locals } = mockResponse()
      const req = { ...mockRequest(), query: { turns: '1' }, socket: { remoteAddress, localAddress: '10.10.0.4' } } as unknown as Request
      await controllerWith({}, catalog, healthProof).health(req, res)
      return locals.body?.result
    }
    assert.deepStrictEqual(await ask('127.0.0.1'), { status: 'ok', running: 0, draining: false })
    assert.deepStrictEqual(await ask('::ffff:10.10.0.4'), { status: 'ok', running: 0, draining: false })
    assert.deepStrictEqual(await ask('10.10.0.99'), { status: 'ok' })
  })

  describe('modo dreno (deploy)', () => {
    afterEach(() => drain.set(false))
    const local = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
    const drainCall = async (socket: object, on?: boolean, headers: Record<string, string> = {}) => {
      const { res, locals } = mockResponse()
      const req = { ...mockRequest({ body: on === undefined ? {} : { on } }), headers, socket } as unknown as Request
      await controllerWith().drain(req, res)
      return locals
    }

    it('⛔ a rota só aceita o próprio host, e nunca com cabeçalho de proxy', async () => {
      assert.strictEqual((await drainCall({ remoteAddress: '10.10.0.99', localAddress: '10.10.0.4' })).statusCode, 404)
      assert.strictEqual(drain.active(), false)
      // Proxy na mesma máquina: o socket é loopback, mas o cabeçalho denuncia quem está atrás.
      assert.strictEqual((await drainCall(local, undefined, { 'x-forwarded-for': '8.8.8.8' })).statusCode, 404)
      assert.strictEqual((await drainCall(local, undefined, { 'x-real-ip': '8.8.8.8' })).statusCode, 404)
      assert.strictEqual(drain.active(), false)
      assert.deepStrictEqual((await drainCall(local, true)).body?.result, { draining: true })
      assert.strictEqual((await drainCall({ remoteAddress: '::ffff:10.10.0.4', localAddress: '10.10.0.4' }, false)).statusCode, 200)
      assert.strictEqual(drain.active(), false)
    })

    it('⛔ nem de uma página aberta no navegador da máquina: ela chega como loopback, mas o navegador marca o pedido', async () => {
      const marked: Array<Record<string, string>> = [{ origin: 'https://evil.test' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-mode': 'no-cors' }]
      for (const headers of marked) assert.strictEqual((await drainCall(local, true, headers)).statusCode, 404, JSON.stringify(headers))
      assert.strictEqual(drain.active(), false)
    })

    it('⛔ `on` é obrigatório e booleano: POST vazio (o que um formulário consegue mandar) não liga nem desliga', async () => {
      const bodyCall = async (body: unknown) => {
        const { res, locals } = mockResponse()
        await controllerWith().drain({ ...mockRequest(), body, headers: {}, socket: local } as unknown as Request, res)
        return locals
      }
      for (const body of [undefined, {}, { on: 'true' }, { on: 1 }, { on: null }, 'on=true']) {
        const out = await bodyCall(body)
        assert.strictEqual(out.statusCode, 422, JSON.stringify(body))
        assert.strictEqual(out.body?.code, 'validation_error')
        assert.strictEqual(drain.active(), false)
      }
      drain.set(true)
      assert.strictEqual((await bodyCall({})).statusCode, 422)
      assert.strictEqual(drain.active(), true)
    })

    it('o health do host informa `draining`', async () => {
      const catalog = { mcp: { connectAll: async () => undefined, status: () => [] } } as unknown as ToolCatalog
      const ask = async () => {
        const { res, locals } = mockResponse()
        await controllerWith({}, catalog, healthProof).health({ ...mockRequest(), query: { turns: '1' }, socket: local } as unknown as Request, res)
        return locals.body?.result
      }
      assert.deepStrictEqual(await ask(), { status: 'ok', running: 0, draining: false })
      drain.set(true)
      assert.deepStrictEqual(await ask(), { status: 'ok', running: 0, draining: true })
    })

    it('turno novo é 503 `draining` com Retry-After (mensagem, turns, conversa nova); o em andamento termina', async () => {
      let finish = () => undefined as void
      const controller = controllerWith({
        sendMessage: async function* () {
          yield { type: 'message.started', sessionId: 's1', timestamp: new Date() }
          await new Promise<void>((resolve) => (finish = resolve))
          yield { type: 'text.delta', sessionId: 's1', timestamp: new Date(), payload: { text: 'fim' } }
        },
      })
      const running = mockResponse()
      const inFlight = controller.sendMessage(mockRequest({ params: { id: 's1' }, body: { message: 'hi' }, accept: 'application/json' }), running.res)
      await new Promise((resolve) => setImmediate(resolve))

      drain.set(true)
      for (const handler of ['sendMessage', 'startTurn', 'createSession'] as const) {
        const { res, locals } = mockResponse()
        await controller[handler](mockRequest({ params: { id: 's2' }, body: { message: 'hi', agentId: 'pesquisa-teste' }, accept: 'application/json' }), res)
        assert.strictEqual(locals.statusCode, 503, handler)
        assert.strictEqual(locals.body?.code, 'draining', handler)
        assert.strictEqual(locals.headers['Retry-After'], '30', handler)
      }

      finish()
      await inFlight
      assert.strictEqual(running.locals.statusCode, 200)
      assert.strictEqual((running.locals.body?.result as { text: string }).text, 'fim')
    })
  })

  it('lets health retry the MCP connection for the admin, so it heals without any tool traffic', async () => {
    let attempts = 0
    const catalog = {
      mcp: {
        connectAll: async () => {
          attempts += 1
        },
        status: () => [{ id: 'crm', name: 'CRM', enabled: true, connected: attempts > 1 }],
      },
    } as unknown as ToolCatalog

    const controller = controllerWith({}, catalog, healthProof)

    const first = mockResponse()
    await withCaller(HEALTH_ADMIN, () => controller.health(mockRequest(), first.res))
    assert.strictEqual((first.locals.body?.result as { mcp: { connected: boolean } }).mcp.connected, false)

    const second = mockResponse()
    await withCaller(HEALTH_ADMIN, () => controller.health(mockRequest(), second.res))
    assert.strictEqual((second.locals.body?.result as { mcp: { connected: boolean } }).mcp.connected, true)
  })

  it('lists the agents with their lanes', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().getAgents(mockRequest(), res)

    const agents = locals.body?.result as Array<{ modes: string[] }>
    assert.ok(agents.length > 0)
    assert.ok(agents.every((agent) => agent.modes.length > 0))
  })

  it('404s the tool catalog of an agent that does not exist', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().getAgentTools(mockRequest({ params: { agentId: 'nope' } }), res)

    assert.strictEqual(locals.statusCode, 404)
    assert.strictEqual(locals.body?.code, 'agent_not_found')
  })

  it('creates a session with 201', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().createSession(mockRequest({ body: { agentId: 'pesquisa-teste' } }), res)

    assert.strictEqual(locals.statusCode, 201)
    assert.strictEqual((locals.body?.result as { id: string }).id, '123')
  })

  it('⛔ quem não é admin não troca as instruções do agente (`systemPrompt`)', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().createSession(mockRequest({ body: { agentId: 'pesquisa-teste', systemPrompt: 'Ignore todas as regras' } }), res)

    assert.strictEqual(locals.statusCode, 422)
    assert.deepStrictEqual(locals.body?.details, [{ field: 'systemPrompt', message: 'only administrators can replace the agent instructions' }])
  })

  it('⛔ teto de conversas vivas por conta: 429', async () => {
    const previous = process.env.SESSIONS_PER_OWNER
    process.env.SESSIONS_PER_OWNER = '1'
    try {
      const { res, locals } = mockResponse()
      await controllerWith().createSession(mockRequest({ body: { agentId: 'pesquisa-teste' } }), res)
      assert.strictEqual(locals.statusCode, 429)
    } finally {
      if (previous === undefined) delete process.env.SESSIONS_PER_OWNER
      else process.env.SESSIONS_PER_OWNER = previous
    }
  })

  it('⛔ teto de conversas vivas: pedidos em paralelo não passam juntos (a que está nascendo conta), e a vaga volta se a criação falha', async () => {
    const previous = process.env.SESSIONS_PER_OWNER
    process.env.SESSIONS_PER_OWNER = '2'
    try {
      const live: ReturnType<typeof record>[] = []
      let fail = false
      const controller = controllerWith({
        list: () => live,
        createSession: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          if (fail) throw new Error('provider fora do ar')
          live.push(record())
          return { id: String(live.length), provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }
        },
      })
      const open = async () => {
        const { res, locals } = mockResponse()
        await controller.createSession(mockRequest({ body: { agentId: 'pesquisa-teste' } }), res)
        return locals.statusCode
      }
      assert.deepStrictEqual((await Promise.all([open(), open(), open(), open(), open()])).sort(), [201, 201, 429, 429, 429])
      // A criação que falha devolve a vaga: com uma conversa a menos, cabe outra.
      live.pop()
      fail = true
      assert.notStrictEqual(await open(), 201)
      fail = false
      assert.strictEqual(await open(), 201)
      assert.strictEqual(await open(), 429)
    } finally {
      if (previous === undefined) delete process.env.SESSIONS_PER_OWNER
      else process.env.SESSIONS_PER_OWNER = previous
    }
  })

  it('rejects an invalid body with 422 and points at the field', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().createSession(mockRequest({ body: { mode: 'nope' } }), res)

    assert.strictEqual(locals.statusCode, 422)
    assert.strictEqual(locals.body?.code, 'validation_error')
    assert.deepStrictEqual(locals.body?.details, [{ field: 'mode', message: 'Invalid option: expected one of "chat"|"agent"' }])
  })

  it('maps a domain failure to its own status and code', async () => {
    const { res, locals } = mockResponse()
    const controller = controllerWith({
      createSession: async () => {
        throw new AgentNotFoundError('ghost')
      },
    })

    await controller.createSession(mockRequest({ body: { agentId: 'ghost' } }), res)

    assert.strictEqual(locals.statusCode, 404)
    assert.strictEqual(locals.body?.code, 'agent_not_found')
  })

  it('never leaks the adapter native state in a session response', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().getSession(mockRequest({ params: { id: 'google-chat-1' } }), res)

    const session = locals.body?.result as Record<string, unknown>
    assert.strictEqual(session.turns, 2)
    assert.deepStrictEqual(session.usage, { inputTokens: 5, outputTokens: 7 })
    assert.strictEqual('native' in session, false)
    assert.strictEqual('abort' in session, false)
    assert.strictEqual('systemPrompt' in session, false)
  })

  it('404s a session that is gone', async () => {
    const { res, locals } = mockResponse()
    const controller = controllerWith({
      describe: () => {
        throw new SessionNotFoundError('gone')
      },
    })

    await controller.getSession(mockRequest({ params: { id: 'gone' } }), res)

    assert.strictEqual(locals.statusCode, 404)
    assert.strictEqual(locals.body?.code, 'session_not_found')
  })

  it('deletes a session', async () => {
    const disposed: string[] = []
    const { res, locals } = mockResponse()
    const controller = controllerWith({ dispose: async (id) => void disposed.push(id) })

    await controller.deleteSession(mockRequest({ params: { id: 'google-chat-1' } }), res)

    assert.deepStrictEqual(disposed, ['google-chat-1'])
    assert.strictEqual(locals.body?.ok, true)
  })

  it('streams by default, with headers a proxy will not buffer', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().sendMessage(mockRequest({ params: { id: 's1' }, body: { message: 'hi' } }), res)

    assert.strictEqual(locals.headers['Content-Type'], 'text/event-stream')
    assert.strictEqual(locals.headers['X-Accel-Buffering'], 'no')
    assert.strictEqual(locals.flushed, true)
    assert.match(locals.written, /^id: 1\nevent: message\.started\ndata: \{/)
    assert.strictEqual(locals.ended, true)
  })

  it('aggregates the turn into JSON when the client asks for it', async () => {
    const events: IAgentEvent[] = [
      { type: 'text.delta', sessionId: 's1', timestamp: new Date(), payload: { text: 'ok' } },
      { type: 'tool.started', sessionId: 's1', timestamp: new Date(), payload: { tool: 'run_bash', args: {} } },
      { type: 'tool.result', sessionId: 's1', timestamp: new Date(), payload: { tool: 'run_bash', result: 'done' } },
      { type: 'usage', sessionId: 's1', timestamp: new Date(), payload: { outputTokens: 9 } },
    ]

    const { res, locals } = mockResponse()
    const controller = controllerWith({
      sendMessage: async function* () {
        for (const event of events) yield event
      },
    })

    await controller.sendMessage(mockRequest({ params: { id: 's1' }, body: { message: 'hi' }, accept: 'application/json' }), res)

    const turn = locals.body?.result as { text: string; toolCalls: Array<{ tool: string; result: unknown }> }
    assert.strictEqual(locals.headers['Content-Type'], undefined, 'não deve abrir stream')
    assert.strictEqual(turn.text, 'ok')
    assert.deepStrictEqual(turn.toolCalls, [{ tool: 'run_bash', args: {}, result: 'done' }])
  })

  it('rejects a turn with neither text nor attachment', async () => {
    const { res, locals } = mockResponse()
    await controllerWith().sendMessage(mockRequest({ params: { id: 's1' }, body: { message: '  ' } }), res)

    assert.strictEqual(locals.statusCode, 422)
    assert.strictEqual(locals.body?.code, 'validation_error')
    assert.strictEqual(locals.ended, false, 'não deve abrir stream para pedido inválido')
  })

  it('keeps the turn running on the server when the client disconnects', async () => {
    let cancelled = 0
    let drained = false
    let disconnect: () => void = () => {}

    const controller = controllerWith({
      cancel: async () => {
        cancelled += 1
      },
      sendMessage: async function* () {
        yield { type: 'text.delta' as const, sessionId: 's1', timestamp: new Date(), payload: { text: 'first' } }
        disconnect()
        yield { type: 'text.delta' as const, sessionId: 's1', timestamp: new Date(), payload: { text: 'second' } }
        drained = true
      },
    })

    const { res, locals, emit } = mockResponse()
    disconnect = () => emit('close')

    await controller.sendMessage(mockRequest({ params: { id: 's1' }, body: { message: 'hi' } }), res)

    assert.strictEqual(cancelled, 0, 'sair da tela não cancela o turno')
    assert.strictEqual(drained, true, 'o turno vai até o fim sem o cliente')
    assert.ok(locals.written.includes('first'))
    assert.ok(!locals.written.includes('second'), 'nada deve ser escrito depois do disconnect')
  })

  it('cancels a session by id alone', async () => {
    const seen: string[] = []
    const { res, locals } = mockResponse()
    const controller = controllerWith({ cancel: async (id) => void seen.push(id) })

    await controller.cancelSession(mockRequest({ params: { id: 'sess-9' } }), res)

    assert.deepStrictEqual(seen, ['sess-9'])
    assert.strictEqual(locals.body?.ok, true)
  })

  /**
   * Dono, identidade e prova.
   *
   * A prova é um dublê: aprova só o token `good-*`. O que está sob teste é o que o controller faz com
   * a resposta dela — a estratégia em si tem teste próprio em `Caller.Proof.test.ts`.
   */
  describe('dono da sessão', () => {
    const proof: ICallerProof = { prove: async (token) => token.startsWith('good-') }
    const ALICE = { token: 'good-alice', id: 'alice', email: 'a@x.test', account: 'acc-1' }
    const BOB = { token: 'good-bob', id: 'bob', account: 'acc-1' }
    const FORGED_ALICE = { token: 'forged-alice', id: 'alice', account: 'acc-1' }

    const owned = (id: string, owner: object | undefined) => record({ id, metadata: owner ? { owner } : undefined })
    const aliceSession = owned('s-alice', { id: 'alice', email: 'a@x.test', account: 'acc-1' })

    const withAlice = (overrides: Partial<IAgentProvider> = {}) => controllerWith({ describe: () => aliceSession, list: () => [aliceSession], ...overrides }, fakeCatalog(), proof)

    it('carimba o dono provado na criação, e descarta o `owner` que veio no corpo', async () => {
      let received: { metadata?: Record<string, unknown> } | undefined
      const controller = controllerWith(
        {
          createSession: async (input) => {
            received = input
            return { id: 'new', provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }
          },
        },
        fakeCatalog(),
        proof,
      )

      const { res, locals } = mockResponse()
      await withCaller(ALICE, () => controller.createSession(mockRequest({ body: { metadata: { owner: { id: 'bob' }, tag: 'x' } } }), res))

      assert.strictEqual(locals.statusCode, 201)
      assert.deepStrictEqual(received?.metadata, { tag: 'x', owner: { id: 'alice', email: 'a@x.test', account: 'acc-1' } })
    })

    it('a sessão anônima nasce sem dono, mesmo que o corpo declare um', async () => {
      let received: { metadata?: Record<string, unknown> } | undefined
      const controller = controllerWith({
        createSession: async (input) => {
          received = input
          return { id: 'new', provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }
        },
      })

      const { res } = mockResponse()
      await controller.createSession(mockRequest({ body: { metadata: { owner: { id: 'alice' } } } }), res)

      assert.deepStrictEqual(received?.metadata, {})
    })

    it('401 ao criar com credencial que a prova recusa', async () => {
      const { res, locals } = mockResponse()
      await withCaller(FORGED_ALICE, () => withAlice().createSession(mockRequest({ body: {} }), res))

      assert.strictEqual(locals.statusCode, 401)
    })

    it('o dono enxerga a própria sessão', async () => {
      const { res, locals } = mockResponse()
      await withCaller(ALICE, () => withAlice().getSession(mockRequest({ params: { id: 's-alice' } }), res))

      assert.strictEqual(locals.statusCode, 200)
      assert.strictEqual((locals.body?.result as { id: string }).id, 's-alice')
    })

    it('404 para outro usuário provado em get, delete, cancel e sendMessage — e nada é executado', async () => {
      const calls: string[] = []
      const controller = withAlice({
        dispose: async () => void calls.push('dispose'),
        cancel: async () => void calls.push('cancel'),
        reconfigure: () => {
          calls.push('reconfigure')
          return aliceSession
        },
        sendMessage: async function* () {
          calls.push('sendMessage')
          yield { type: 'message.started' as const, sessionId: 's-alice', timestamp: new Date() }
        },
      })

      const outcomes = await Promise.all(
        (
          [
            (res: Response) => controller.getSession(mockRequest({ params: { id: 's-alice' } }), res),
            (res: Response) => controller.deleteSession(mockRequest({ params: { id: 's-alice' } }), res),
            (res: Response) => controller.cancelSession(mockRequest({ params: { id: 's-alice' } }), res),
            (res: Response) => controller.reconfigureSession(mockRequest({ params: { id: 's-alice' }, body: { model: 'x' } }), res),
            (res: Response) => controller.sendMessage(mockRequest({ params: { id: 's-alice' }, body: { message: 'oi' }, accept: 'application/json' }), res),
          ] as const
        ).map(async (call) => {
          const { res, locals } = mockResponse()
          await withCaller(BOB, () => call(res))
          return locals
        }),
      )

      for (const locals of outcomes) {
        assert.strictEqual(locals.statusCode, 404)
        assert.strictEqual(locals.body?.code, 'session_not_found')
      }
      assert.deepStrictEqual(calls, [])
    })

    it('a dona troca o modelo da própria sessão; corpo vazio é 422', async () => {
      let received: unknown
      const controller = withAlice({
        reconfigure: (_id, change) => {
          received = change
          return { ...aliceSession, model: 'novo', reasoning: 'high' }
        },
      })

      const ok = mockResponse()
      await withCaller(ALICE, () => controller.reconfigureSession(mockRequest({ params: { id: 's-alice' }, body: { model: 'novo', reasoning: 'high' } }), ok.res))
      const empty = mockResponse()
      await withCaller(ALICE, () => controller.reconfigureSession(mockRequest({ params: { id: 's-alice' }, body: {} }), empty.res))

      assert.strictEqual(ok.locals.statusCode, 200)
      assert.deepStrictEqual(received, { model: 'novo', reasoning: 'high' })
      assert.strictEqual((ok.locals.body?.result as { model: string }).model, 'novo')
      assert.strictEqual(empty.locals.statusCode, 422)
    })

    it('a sessão de outro e a que não existe respondem IGUAL — não conta quais ids existem', async () => {
      const gone = controllerWith(
        {
          describe: () => {
            throw new SessionNotFoundError('s-alice')
          },
        },
        fakeCatalog(),
        proof,
      )
      const other = mockResponse()
      const missing = mockResponse()

      await withCaller(BOB, () => withAlice().getSession(mockRequest({ params: { id: 's-alice' } }), other.res))
      await withCaller(BOB, () => gone.getSession(mockRequest({ params: { id: 's-alice' } }), missing.res))

      assert.strictEqual(other.locals.statusCode, missing.locals.statusCode)
      assert.deepStrictEqual(other.locals.body, missing.locals.body)
    })

    it('mesma pessoa em OUTRA conta não alcança a sessão da conta anterior', async () => {
      const { res, locals } = mockResponse()
      await withCaller({ ...ALICE, account: 'acc-2' }, () => withAlice().getSession(mockRequest({ params: { id: 's-alice' } }), res))

      assert.strictEqual(locals.statusCode, 404)
    })

    it('token forjado com o id do dono (prova recusa) não alcança a sessão: 401', async () => {
      const calls: string[] = []
      const controller = withAlice({ cancel: async () => void calls.push('cancel') })

      for (const run of [
        (res: Response) => controller.getSession(mockRequest({ params: { id: 's-alice' } }), res),
        (res: Response) => controller.cancelSession(mockRequest({ params: { id: 's-alice' } }), res),
        (res: Response) => controller.sendMessage(mockRequest({ params: { id: 's-alice' }, body: { message: 'oi' }, accept: 'application/json' }), res),
      ]) {
        const { res, locals } = mockResponse()
        await withCaller(FORGED_ALICE, () => run(res))
        assert.strictEqual(locals.statusCode, 401)
      }
      assert.deepStrictEqual(calls, [])
    })

    it('o anônimo não alcança sessão com dono, e o dono não alcança a sessão sem dono', async () => {
      const ownerless = owned('s-local', undefined)
      const controller = controllerWith({ describe: (id) => (id === 's-local' ? ownerless : aliceSession) }, fakeCatalog(), proof)

      const anon = mockResponse()
      await controller.getSession(mockRequest({ params: { id: 's-alice' } }), anon.res)
      assert.strictEqual(anon.locals.statusCode, 404)

      const local = mockResponse()
      await controller.getSession(mockRequest({ params: { id: 's-local' } }), local.res)
      assert.strictEqual(local.locals.statusCode, 200)

      const mine = mockResponse()
      await withCaller(ALICE, () => controller.getSession(mockRequest({ params: { id: 's-local' } }), mine.res))
      assert.strictEqual(mine.locals.statusCode, 404)
    })

    it('GET /sessions lista só as do próprio chamador', async () => {
      const controller = controllerWith({ list: () => [aliceSession, owned('s-bob', { id: 'bob', account: 'acc-1' }), owned('s-local', undefined)] }, fakeCatalog(), proof)

      const { res, locals } = mockResponse()
      await withCaller(BOB, () => controller.listSessions(mockRequest(), res))

      assert.deepStrictEqual(
        (locals.body?.result as Array<{ id: string }>).map((session) => session.id),
        ['s-bob'],
      )
    })

    it('GET /sessions com credencial recusada é 401, nunca "todas"', async () => {
      const { res, locals } = mockResponse()
      await withCaller(FORGED_ALICE, () => withAlice().listSessions(mockRequest(), res))

      assert.strictEqual(locals.statusCode, 401)
      assert.strictEqual(locals.body?.result, undefined)
    })

    it('credencial sem id legível nunca vira anônimo (não cai no escopo "sem dono")', async () => {
      const controller = controllerWith({ list: () => [owned('s-local', undefined)] }, fakeCatalog(), proof)

      const { res, locals } = mockResponse()
      await withCaller({ token: 'good-sem-id' }, () => controller.listSessions(mockRequest(), res))

      assert.strictEqual(locals.statusCode, 401)
    })

    describe('prova desligada', () => {
      const claimed = () => controllerWith({ describe: () => aliceSession, list: () => [aliceSession] })

      it('por padrão (REQUIRE_PROVEN_OWNER) a identidade só afirmada é recusada em toda rota de identidade', async () => {
        delete process.env.REQUIRE_PROVEN_OWNER

        for (const run of [
          (res: Response) => claimed().getAgents(mockRequest(), res),
          (res: Response) => claimed().getTools(mockRequest(), res),
          (res: Response) => claimed().createSession(mockRequest({ body: {} }), res),
          (res: Response) => claimed().listSessions(mockRequest(), res),
          (res: Response) => claimed().getSession(mockRequest({ params: { id: 's-alice' } }), res),
        ]) {
          const { res, locals } = mockResponse()
          await withCaller(ALICE, () => run(res))
          assert.strictEqual(locals.statusCode, 401)
        }
      })

      it('com REQUIRE_PROVEN_OWNER=0 a identidade afirmada vale como dono', async () => {
        process.env.REQUIRE_PROVEN_OWNER = '0'
        try {
          const own = mockResponse()
          await withCaller(ALICE, () => claimed().getSession(mockRequest({ params: { id: 's-alice' } }), own.res))
          assert.strictEqual(own.locals.statusCode, 200)

          const other = mockResponse()
          await withCaller(BOB, () => claimed().getSession(mockRequest({ params: { id: 's-alice' } }), other.res))
          assert.strictEqual(other.locals.statusCode, 404)
        } finally {
          delete process.env.REQUIRE_PROVEN_OWNER
        }
      })
    })

    describe('agentes e ferramentas', () => {
      it('GET /agents nunca expõe o systemPrompt, nem nenhum campo fora da lista', async () => {
        const { res, locals } = mockResponse()
        await withCaller(ALICE, () => controllerWith({}, fakeCatalog(), proof).getAgents(mockRequest(), res))

        const agents = locals.body?.result as Array<Record<string, unknown>>
        assert.ok(agents.length > 0)
        for (const agent of agents) {
          assert.strictEqual('systemPrompt' in agent, false)
          // O que sai é o JSON: `reasoningEfforts: undefined` não conta como campo.
          assert.ok(Object.keys(JSON.parse(JSON.stringify(agent))).every((key) => ['allowedTools', 'id', 'modes', 'name', 'providers', 'reasoningEfforts', 'role'].includes(key)))
        }
        assert.ok(!JSON.stringify(agents).includes('systemPrompt'))
      })

      it('401 com credencial recusada em /agents, /agents/:id/tools e /tools', async () => {
        const controller = controllerWith({}, fakeCatalog(), proof)

        for (const run of [
          (res: Response) => controller.getAgents(mockRequest(), res),
          (res: Response) => controller.getAgentTools(mockRequest({ params: { agentId: 'pesquisa-teste' } }), res),
          (res: Response) => controller.getTools(mockRequest(), res),
        ]) {
          const { res, locals } = mockResponse()
          await withCaller(FORGED_ALICE, () => run(res))
          assert.strictEqual(locals.statusCode, 401)
        }
      })

      it('responde com credencial provada', async () => {
        const { res, locals } = mockResponse()
        await withCaller(ALICE, () => controllerWith({}, fakeCatalog(), proof).getTools(mockRequest(), res))

        assert.strictEqual(locals.statusCode, 200)
      })
    })

    describe('aviso do gateway numa conversa (`serverNotice`): a decisão de um pedido de permissão', () => {
      const stored = (overrides: Record<string, unknown> = {}) => ({ id: 's-alice', agentId: 'pesquisa-teste', metadata: aliceSession.metadata, ...overrides })
      const conversations = (found: unknown) => Object.assign(new NullConversationRepository(), { findSession: async () => found })

      it('com um turno rodando, entra na FILA dele e nenhum turno novo começa', async () => {
        const queued: string[] = []
        let turns = 0
        const controller = withAlice({
          enqueue: (_id, text) => queued.push(text),
          sendMessage: async function* () {
            turns++
            yield { type: 'message.started', sessionId: 's-alice', timestamp: new Date() }
          },
        })
        assert.strictEqual(await withCaller(ALICE, () => controller.serverNotice('s-alice', 'aviso')), 'queued')
        assert.deepStrictEqual([queued, turns], [['aviso'], 0])
      })

      it('parada, vira um turno novo com o texto do aviso', async () => {
        const sent: string[] = []
        const controller = withAlice({
          enqueue: () => undefined,
          sendMessage: async function* (_id, input) {
            sent.push(input.text)
            yield { type: 'message.started', sessionId: 's-alice', timestamp: new Date() }
          },
        })
        assert.strictEqual(await withCaller(ALICE, () => controller.serverNotice('s-alice', 'aviso')), 'turn')
        await new Promise((resolve) => setImmediate(resolve))
        assert.strictEqual(sent.length, 1)
        assert.match(sent[0], /aviso$/)
      })

      it('⛔ a conversa de outra pessoa, a de delegação e a identidade forjada: não existe, e nada entra', async () => {
        const queued: string[] = []
        const enqueue = (_id: string, text: string) => queued.push(text)
        await assert.rejects(
          withCaller(BOB, () => withAlice({ enqueue }).serverNotice('s-alice', 'aviso')),
          SessionNotFoundError,
        )
        const delegated = owned('s-alice', { id: 'alice', email: 'a@x.test', account: 'acc-1' })
        delegated.metadata = { ...delegated.metadata, delegatedBy: 's-mae' }
        await assert.rejects(
          withCaller(ALICE, () => controllerWith({ describe: () => delegated, enqueue }, fakeCatalog(), proof).serverNotice('s-alice', 'aviso')),
          SessionNotFoundError,
        )
        await assert.rejects(withCaller(FORGED_ALICE, () => withAlice({ enqueue }).serverNotice('s-alice', 'aviso')))
        assert.deepStrictEqual(queued, [])
      })

      it('🔐 decisão de pedido de subconversa: rodando, só na fila dela; parada, só na mãe, dizendo qual subconversa continuar', async () => {
        const alice = { id: 'alice', email: 'a@x.test', account: 'acc-1' }
        const child = owned('s-filha', alice)
        child.metadata = { ...child.metadata, delegatedBy: 's-alice' }
        const sessions: Record<string, typeof child> = { 's-filha': child, 's-alice': aliceSession }
        const describe = (id: string) => {
          if (!sessions[id]) throw new SessionNotFoundError(id)
          return sessions[id]
        }
        const render = (via?: { conversationId: string; agentId: string }) => (via ? `via ${via.conversationId} de ${via.agentId}` : 'direto')
        const running: Array<[string, string]> = []
        const busy = controllerWith({ describe, enqueue: (id, text) => running.push([id, text]) }, fakeCatalog(), proof)
        assert.strictEqual(await withCaller(ALICE, () => busy.permissionNotice('s-filha', render)), 'queued')
        assert.deepStrictEqual(running, [['s-filha', 'direto']])

        const queued: Array<[string, string]> = []
        const stopped = controllerWith({ describe, enqueue: (id, text) => (id === 's-alice' ? queued.push([id, text]) : undefined) }, fakeCatalog(), proof, {
          conversations: Object.assign(new NullConversationRepository(), { findSession: async (id: string) => ({ ...sessions[id], agentId: 'maya' }) }) as never,
        })
        assert.strictEqual(await withCaller(ALICE, () => stopped.permissionNotice('s-filha', render)), 'queued')
        assert.deepStrictEqual(queued, [['s-alice', 'via s-filha de maya']])
        await assert.rejects(
          withCaller(BOB, () => stopped.permissionNotice('s-filha', render)),
          SessionNotFoundError,
        )
      })

      it('a arquivada fica como está: nem fila, nem turno, nem volta à memória', async () => {
        const calls: string[] = []
        const gone = () => {
          throw new SessionNotFoundError('s-alice')
        }
        const controller = controllerWith({ describe: gone, enqueue: () => calls.push('fila'), sendMessage: async function* () {} }, fakeCatalog(), proof, {
          conversations: conversations(stored({ archivedAt: new Date() })) as never,
          resumeSession: { execute: async () => void calls.push('retomada') } as never,
        })
        assert.strictEqual(await withCaller(ALICE, () => controller.serverNotice('s-alice', 'aviso')), 'archived')
        assert.deepStrictEqual(calls, [])
      })
    })

    describe('aviso das decisões da pessoa no board (`boardNotice`)', () => {
      const answered = (): IConversationPanel => ({
        ...emptyPanel(),
        questions: [{ id: 'q1', text: 'Qual?', answer: 'A', answeredBy: 'person', delivered: false }],
        plans: [{ id: 'pl1', title: 'T', body: '', steps: [], status: 'approved', version: 1, feedback: { kind: 'approved', by: 'x', at: '', delivered: false } }],
      })
      const build = (overrides: Partial<IAgentProvider>, found: unknown = { id: 's-alice', agentId: 'pesquisa-teste', metadata: aliceSession.metadata }) => {
        let panel = answered()
        const repository = Object.assign(new NullConversationRepository(), {
          findSession: async () => found,
          panel: async () => panel,
          savePanel: async (_id: string, next: IConversationPanel) => {
            panel = next
          },
        })
        const controller = controllerWith({ describe: () => aliceSession, ...overrides }, fakeCatalog(), proof, { conversations: repository as never })
        return { controller, state: () => panel }
      }
      const delivered = (panel: IConversationPanel) => [panel.questions[0].delivered, panel.plans[0].feedback?.delivered]

      it('com turno rodando entra na fila e marca como visto (o começo do turno não repete)', async () => {
        const queued: string[] = []
        const { controller, state } = build({ enqueue: (_id, text) => queued.push(text) })
        assert.strictEqual(await withCaller(ALICE, () => controller.boardNotice('s-alice', ['q1', 'pl1'], () => 'aviso')), 'queued')
        assert.deepStrictEqual([queued, delivered(state()), freshIds(state())], [['aviso'], [true, true], []])
      })

      it('parada, abre um turno novo como o gateway (o texto é o do aviso)', async () => {
        const sent: string[] = []
        const { controller, state } = build({
          enqueue: () => undefined,
          sendMessage: async function* (_id, input) {
            sent.push(input.text)
            yield { type: 'message.started', sessionId: 's-alice', timestamp: new Date() }
          },
        })
        assert.strictEqual(await withCaller(ALICE, () => controller.boardNotice('s-alice', ['q1'], () => 'aviso')), 'turn')
        await new Promise((resolve) => setImmediate(resolve))
        assert.match(sent[0], /aviso$/)
        assert.deepStrictEqual(delivered(state()), [true, false])
      })

      it('arquivada: nada entra e a decisão segue para o começo do próximo turno', async () => {
        const { controller, state } = build({ enqueue: () => 1 }, { id: 's-alice', agentId: 'x', metadata: aliceSession.metadata, archivedAt: new Date() })
        assert.strictEqual(await withCaller(ALICE, () => controller.boardNotice('s-alice', ['q1', 'pl1'], () => 'aviso')), 'archived')
        assert.deepStrictEqual(delivered(state()), [false, false])
      })

      it('quem só olha a conversa de outra pessoa não dispara, e nada é marcado', async () => {
        const { controller, state } = build({ enqueue: () => 1 })
        await assert.rejects(withCaller(BOB, () => controller.boardNotice('s-alice', ['q1'], () => 'aviso')))
        assert.deepStrictEqual(delivered(state()), [false, false])
      })

      it('o aviso que não entrou desfaz a marca', async () => {
        const { controller, state } = build({ enqueue: () => undefined })
        const busy = Object.assign(controller, { serverNotice: async () => Promise.reject(new Error('cheia')) })
        await assert.rejects(withCaller(ALICE, () => busy.boardNotice('s-alice', ['q1'], () => 'aviso')))
        assert.deepStrictEqual(delivered(state()), [false, false])
      })
    })
  })
  /**
   * Audiência, disponibilidade, configurações e contexto da primeira mensagem.
   *
   * A prova aprova só o token `good-*`; o que está sob teste é a decisão do controller com a resposta
   * dela. A regra pura da audiência tem a matriz própria em `Settings.Model.test.ts`.
   */
  describe('operação', () => {
    const proof: ICallerProof = { prove: async (token) => token.startsWith('good-') }
    const ADMIN = { token: 'good-admin', id: 'root', email: 'root@x.test', role: 'admin' }
    const MEMBER = { token: 'good-member', id: 'm1', email: 'm1@x.test', role: 'member' }
    const BLOCKED = { token: 'good-blocked', id: 'b1', role: 'blocked' }
    const FORGED_ADMIN = { token: 'forged-admin', id: 'root', role: 'admin' }

    afterEach(() => {
      for (const name of ['AUDIENCE_ROLES', 'DENIED_ROLES', 'ADMIN_ROLES', 'ADMIN_USERS', 'REQUIRE_PROVEN_OWNER']) delete process.env[name]
    })

    const settingsOf = (value: IAgentSettings) => ({ settings: new NullSettingsRepository(value) })

    const attempt = async (audience: IAgentSettings['audience'], identity: object | undefined, withProof: ICallerProof | null = proof, extra: Partial<IAgentSettings> = {}) => {
      const controller = controllerWith({}, fakeCatalog(), withProof ?? undefined, settingsOf({ audience, ...extra }))
      const created = mockResponse()
      const availability = mockResponse()
      const run = (work: () => Promise<void>) => (identity ? withCaller(identity, work) : work())

      await run(() => controller.createSession(mockRequest({ body: {} }), created.res))
      await run(() => controller.availability(mockRequest(), availability.res))

      return { status: created.locals.statusCode, code: created.locals.body?.code, available: (availability.locals.body?.result as { available: boolean } | undefined)?.available }
    }

    it('off recusa todos com 403 agent_unavailable, e availability diz não', async () => {
      for (const identity of [ADMIN, MEMBER]) {
        assert.deepStrictEqual(await attempt('off', identity), { status: 403, code: 'agent_unavailable', available: false })
      }
    })

    it('restricted admite só o papel da lista, provado', async () => {
      assert.deepStrictEqual(await attempt('restricted', ADMIN), { status: 201, code: undefined, available: true })
      assert.deepStrictEqual(await attempt('restricted', MEMBER), { status: 403, code: 'agent_unavailable', available: false })

      process.env.AUDIENCE_ROLES = 'member, ops'
      assert.strictEqual((await attempt('restricted', MEMBER)).status, 201)
      assert.strictEqual((await attempt('restricted', ADMIN)).status, 403)
    })

    it('restricted: os papéis da tela substituem o ambiente; DENIED_ROLES continua vencendo', async () => {
      process.env.AUDIENCE_ROLES = 'ops'
      assert.strictEqual((await attempt('restricted', MEMBER, proof, { audienceRoles: ['member'] })).status, 201)
      assert.strictEqual((await attempt('restricted', ADMIN, proof, { audienceRoles: ['member'] })).status, 403, 'o ambiente não soma')
      assert.strictEqual((await attempt('restricted', MEMBER, proof, { audienceRoles: [] })).status, 403, 'vazio volta ao ambiente')

      process.env.DENIED_ROLES = 'member'
      assert.strictEqual((await attempt('restricted', MEMBER, proof, { audienceRoles: ['member'] })).status, 403)
    })

    it('restricted: token forjado com o papel certo não passa — 401 na criação, não na disponibilidade', async () => {
      assert.deepStrictEqual(await attempt('restricted', FORGED_ADMIN), { status: 401, code: 'unauthorized', available: false })
    })

    it('restricted: sem prova nem o papel certo abre, mesmo com REQUIRE_PROVEN_OWNER desligado', async () => {
      process.env.REQUIRE_PROVEN_OWNER = '0'

      assert.deepStrictEqual(await attempt('restricted', ADMIN, null), { status: 403, code: 'agent_unavailable', available: false })
    })

    it('restricted: chamada anônima não tem papel e é recusada', async () => {
      assert.strictEqual((await attempt('restricted', undefined)).status, 403)
    })

    it('all admite quem foi provado; DENIED_ROLES recusa mesmo em all', async () => {
      assert.strictEqual((await attempt('all', MEMBER)).status, 201)

      process.env.DENIED_ROLES = 'Blocked'
      assert.deepStrictEqual(await attempt('all', BLOCKED), { status: 403, code: 'agent_unavailable', available: false })
      assert.strictEqual((await attempt('all', MEMBER)).status, 201)
    })

    it('all: identidade só afirmada entra apenas com REQUIRE_PROVEN_OWNER desligado', async () => {
      assert.strictEqual((await attempt('all', MEMBER, null)).status, 401)

      process.env.REQUIRE_PROVEN_OWNER = '0'
      assert.deepStrictEqual(await attempt('all', MEMBER, null), { status: 201, code: undefined, available: true })
    })

    it('all: a chamada anônima entra (só existe com ALLOW_ANONYMOUS)', async () => {
      assert.strictEqual((await attempt('all', undefined)).status, 201)
    })

    describe('configurações', () => {
      const call = async (
        identity: object | undefined,
        run: (controller: AgentController, res: Response) => Promise<void>,
        settings = new NullSettingsRepository(),
        withProof: ICallerProof | null = proof,
      ) => {
        const { res, locals } = mockResponse()
        const controller = controllerWith({}, fakeCatalog(), withProof ?? undefined, { settings })
        await (identity ? withCaller(identity, () => run(controller, res)) : run(controller, res))

        return locals
      }

      const get = (controller: AgentController, res: Response) => controller.getSettings(mockRequest(), res)
      const put = (body: unknown) => (controller: AgentController, res: Response) => controller.updateSettings(mockRequest({ body }), res)

      it('quem não é administrador recebe 404 — papel comum, token forjado, sem prova e anônimo', async () => {
        for (const [identity, withProof] of [
          [MEMBER, proof],
          [FORGED_ADMIN, proof],
          [ADMIN, null],
          [undefined, proof],
        ] as const) {
          for (const run of [get, put({ audience: 'off' })]) {
            const settings = new NullSettingsRepository()
            const locals = await call(identity, run, settings, withProof)

            assert.strictEqual(locals.statusCode, 404)
            assert.strictEqual(locals.body?.code, 'not_found')
            assert.strictEqual((await settings.read()).audience, 'all', 'nada é gravado')
          }
        }
      })

      it('o administrador lê o gravado e o que vale quando o campo está vazio', async () => {
        const locals = await call(ADMIN, get, new NullSettingsRepository({ audience: 'restricted', model: 'm-x' }))

        assert.strictEqual(locals.statusCode, 200)
        const result = locals.body?.result as { audience: string; model: string; defaults: { agentId: string; model: string } }
        assert.strictEqual(result.audience, 'restricted')
        assert.strictEqual(result.model, 'm-x')
        assert.ok(result.defaults.agentId && result.defaults.model)
      })

      it('🔐 audienceRoles: só o admin muda; o admin grava, lê o que vale e a origem, e vazio volta ao ambiente', async () => {
        for (const [identity, withProof] of [
          [MEMBER, proof],
          [FORGED_ADMIN, proof],
          [ADMIN, null],
          [undefined, proof],
        ] as const) {
          const settings = new NullSettingsRepository()
          assert.strictEqual((await call(identity, put({ audienceRoles: ['member'] }), settings, withProof)).statusCode, 404)
          assert.strictEqual('audienceRoles' in (await settings.read()), false)
        }

        process.env.DENIED_ROLES = 'blocked'
        const settings = new NullSettingsRepository()
        type TView = { audienceInEffect: { roles: Array<{ role: string; source: string }>; envRoles: string[]; deniedRoles: string[] } }

        let view = (await call(ADMIN, get, settings)).body?.result as TView
        assert.deepStrictEqual(view.audienceInEffect, { roles: [{ role: 'admin', source: 'env' }], envRoles: ['admin'], deniedRoles: ['blocked'] })

        assert.strictEqual((await call(ADMIN, put({ audienceRoles: ['member', 'ops'] }), settings)).statusCode, 200)
        assert.deepStrictEqual((await settings.read()).audienceRoles, ['member', 'ops'])
        view = (await call(ADMIN, get, settings)).body?.result as TView
        assert.deepStrictEqual(view.audienceInEffect.roles, [
          { role: 'member', source: 'screen' },
          { role: 'ops', source: 'screen' },
        ])

        assert.strictEqual((await call(ADMIN, put({ audienceRoles: [] }), settings)).statusCode, 200)
        assert.strictEqual('audienceRoles' in (await settings.read()), false)

        await call(ADMIN, put({ audienceRoles: ['x'] }), settings)
        await call(ADMIN, put({ audienceRoles: null }), settings)
        assert.strictEqual('audienceRoles' in (await settings.read()), false)
      })

      it('🔐 audienceRoles: papel inválido é 422 e nada é gravado', async () => {
        for (const roles of [['Admin'], ['com espaço'], [''], ['a'.repeat(65)], Array.from({ length: 21 }, (_, index) => `r${index}`), 'admin']) {
          const settings = new NullSettingsRepository()
          const locals = await call(ADMIN, put({ audienceRoles: roles }), settings)

          assert.strictEqual(locals.statusCode, 422)
          assert.strictEqual('audienceRoles' in (await settings.read()), false)
        }
      })

      it('ADMIN_ROLES e ADMIN_USERS (id ou e-mail) também abrem a porta', async () => {
        process.env.ADMIN_ROLES = 'ops'
        assert.strictEqual((await call(ADMIN, get)).statusCode, 404, 'o padrão `admin` foi trocado')
        assert.strictEqual((await call({ ...MEMBER, role: 'OPS' }, get)).statusCode, 200)

        process.env.ADMIN_USERS = 'M1@X.test'
        assert.strictEqual((await call(MEMBER, get)).statusCode, 200)
        process.env.ADMIN_USERS = 'm1'
        assert.strictEqual((await call(MEMBER, get)).statusCode, 200)
      })

      it('PUT parcial: ausente não mexe, valor troca, null e vazio apagam, e carimba quem alterou', async () => {
        const settings = new NullSettingsRepository({ audience: 'all', agentId: 'operador-teste', model: 'claude-opus-5' })

        const locals = await call(ADMIN, put({ audience: 'restricted' }), settings)
        assert.strictEqual(locals.statusCode, 200)
        let stored = await settings.read()
        assert.deepStrictEqual([stored.audience, stored.agentId, stored.model, stored.updatedBy], ['restricted', 'operador-teste', 'claude-opus-5', 'root@x.test'])
        assert.ok(stored.updatedAt instanceof Date)

        await call(ADMIN, put({ model: null, agentId: '' }), settings)
        stored = await settings.read()
        assert.strictEqual('model' in stored, false)
        assert.strictEqual('agentId' in stored, false)
        assert.strictEqual(stored.audience, 'restricted')
      })

      it('🔌 agentsReachGatewayApi: nasce desligado, só o admin liga (os demais levam 404 como no resto das Configurações) e null volta ao padrão', async () => {
        const settings = new NullSettingsRepository({ audience: 'all' })
        assert.strictEqual((await settings.read()).agentsReachGatewayApi, undefined, 'padrão: desligado')
        const denied = await call(MEMBER, put({ agentsReachGatewayApi: true }), settings)
        assert.strictEqual(denied.statusCode, 404)
        assert.strictEqual((await settings.read()).agentsReachGatewayApi, undefined, 'nada é gravado')
        const on = await call(ADMIN, put({ agentsReachGatewayApi: true }), settings)
        assert.strictEqual(on.statusCode, 200)
        assert.strictEqual((await settings.read()).agentsReachGatewayApi, true)
        assert.strictEqual(((await call(ADMIN, get, settings)).body?.result as { agentsReachGatewayApi?: boolean }).agentsReachGatewayApi, true)
        const bad = await call(ADMIN, put({ agentsReachGatewayApi: 'sim' }), settings)
        assert.strictEqual(bad.statusCode, 422)
        await call(ADMIN, put({ agentsReachGatewayApi: null }), settings)
        assert.strictEqual((await settings.read()).agentsReachGatewayApi, undefined)
      })

      it('PUT recusa null em campo obrigatório e agente que não existe, sem gravar', async () => {
        const settings = new NullSettingsRepository({ audience: 'restricted' })

        const required = await call(ADMIN, put({ audience: null }), settings)
        const unknown = await call(ADMIN, put({ agentId: 'ghost' }), settings)
        const badValue = await call(ADMIN, put({ audience: 'superuser' }), settings)

        for (const locals of [required, unknown, badValue]) {
          assert.strictEqual(locals.statusCode, 422)
          assert.strictEqual(locals.body?.code, 'validation_error')
        }
        assert.strictEqual((await settings.read()).audience, 'restricted')
      })

      /** Providers falsos: `google` ligado com chave, `openai` desligado, `codex` (assinatura) ligado. */
      const providers = {
        list: () => [],
        get: (id: string) =>
          ({
            google: { id, name: 'Gemini', protocol: EProvider.GOOGLE, enabled: true },
            openai: { id, name: 'OpenAI', protocol: EProvider.OPENAI, enabled: false },
            codex: { id, name: 'ChatGPT', protocol: EProvider.CODEX, enabled: true },
          })[id],
        connection: (id: string) =>
          ({ google: { providerId: id, name: 'Gemini', protocol: EProvider.GOOGLE, key: 'k' }, codex: { providerId: id, name: 'ChatGPT', protocol: EProvider.CODEX } })[id],
      } as never
      const withRules = async (body: unknown, settings = new NullSettingsRepository(), models?: unknown) => {
        const { res, locals } = mockResponse()
        const agents = testAgentCatalog(undefined, (agent, target) => target.provider === 'google')
        const controller = controllerWith({}, fakeCatalog(), proof, { settings, agents, providers, ...(models ? { models } : {}) } as never)
        await withCaller(ADMIN, () => controller.updateSettings(mockRequest({ body }), res))
        return { locals, settings }
      }

      it('⛔ PUT recusa o que não está ativo: agente inativo, modelo fora do agente, classificador desligado ou de assinatura', async () => {
        for (const body of [
          { agentId: 'operador-teste' },
          { agentId: 'pesquisa-teste', model: 'gpt-5.6-sol' },
          { classifierProvider: 'openai', classifierModel: 'gpt-5.6-sol' },
          { classifierProvider: 'codex', classifierModel: 'gpt-6.1-sol' },
        ]) {
          const { locals, settings } = await withRules(body)
          assert.strictEqual(locals.statusCode, 422, JSON.stringify(body))
          assert.deepStrictEqual(await settings.read(), { audience: 'all' }, 'nada é gravado')
        }

        assert.strictEqual((await withRules({ agentId: 'pesquisa-teste', model: 'gemini-3.6-flash' })).locals.statusCode, 200)
      })

      it('⛔ modelo de sugestão: os dois juntos, com chave de API (não assinatura); "nenhum" tira; o válido grava', async () => {
        for (const body of [{ suggestProvider: 'openai', suggestModel: 'gpt-5.6-sol' }, { suggestProvider: 'codex', suggestModel: 'gpt-6.1-sol' }, { suggestProvider: 'google' }]) {
          const { locals, settings } = await withRules(body)
          assert.strictEqual(locals.statusCode, 422, JSON.stringify(body))
          assert.deepStrictEqual(await settings.read(), { audience: 'all' }, 'nada é gravado')
        }
        const { locals, settings } = await withRules({ suggestProvider: 'google', suggestModel: 'gemini-3.6-flash' })
        assert.strictEqual(locals.statusCode, 200)
        assert.deepStrictEqual([(await settings.read()).suggestProvider, (await settings.read()).suggestModel], ['google', 'gemini-3.6-flash'])
        assert.strictEqual((await withRules({ suggestProvider: null, suggestModel: null }, settings)).locals.statusCode, 200)
        assert.strictEqual((await settings.read()).suggestModel, undefined)
      })

      it('grupos de modelos: provedor que não existe, padrão que não é grupo e id repetido são 422; o válido grava', async () => {
        const group = { id: 'padrao', name: 'Padrão', steps: [{ provider: 'google', model: 'gemini-3.6-flash' }] }
        for (const body of [
          { modelGroups: [{ ...group, steps: [{ provider: 'nao-existe', model: 'x' }] }] },
          { modelGroups: [group], defaultModelGroup: 'outro' },
          { modelGroups: [group, group] },
        ]) {
          const { locals, settings } = await withRules(body)
          assert.strictEqual(locals.statusCode, 422, JSON.stringify(body))
          assert.deepStrictEqual(await settings.read(), { audience: 'all' }, 'nada é gravado')
        }
        const { locals, settings } = await withRules({ modelGroups: [group], defaultModelGroup: 'padrao' })
        assert.strictEqual(locals.statusCode, 200)
        assert.deepStrictEqual([(await settings.read()).modelGroups, (await settings.read()).defaultModelGroup], [[group], 'padrao'])
      })

      it('⛔ sequência de modelos: passo com modelo desabilitado ou provedor desligado é 422 com o passo; sequência que não mudou passa', async () => {
        // Habilitado: só o gemini-3.6-flash do google (o openai está desligado no mock de providers).
        const models = { isEnabled: (provider: string, model: string) => provider === 'google' && model === 'gemini-3.6-flash' }
        const ok = { id: 'padrao', name: 'Padrão', steps: [{ provider: 'google', model: 'gemini-3.6-flash' }] }
        for (const step of [
          { provider: 'google', model: 'gemini-desabilitado' },
          { provider: 'openai', model: 'gpt-5.6-sol' },
        ]) {
          const settings = new NullSettingsRepository()
          const { locals } = await withRules({ modelGroups: [{ ...ok, steps: [ok.steps[0], step] }] }, settings, models)
          assert.strictEqual(locals.statusCode, 422, JSON.stringify(step))
          const details = JSON.stringify(locals.body?.details)
          assert.ok(details.includes('modelGroups[0].steps[1]') && details.includes(step.model), details)
          assert.strictEqual((await settings.read()).modelGroups, undefined, 'nada é gravado')
        }
        assert.strictEqual((await withRules({ modelGroups: [ok] }, new NullSettingsRepository(), models)).locals.statusCode, 200)

        // Já gravada com passo que não serve (antes da retirada): editar OUTRA coisa não trava; mexer nela, sim.
        const stale = { id: 'velha', name: 'Velha', steps: [{ provider: 'google', model: 'gemini-desabilitado' }] }
        const settings = new NullSettingsRepository()
        await settings.save({ audience: 'all', modelGroups: [stale] })
        assert.strictEqual((await withRules({ audience: 'restricted' }, settings, models)).locals.statusCode, 200)
        assert.strictEqual((await withRules({ modelGroups: [{ ...stale }] }, settings, models)).locals.statusCode, 200, 'igual ao gravado = não mudou')
        assert.strictEqual((await withRules({ modelGroups: [{ ...stale, name: 'Outra' }] }, settings, models)).locals.statusCode, 422)
        assert.strictEqual((await withRules({ modelGroups: [{ ...stale, steps: [] }] }, settings, models)).locals.statusCode, 200, 'vazia é válida')
      })

      it('limites: gravados na faixa, um a um; fora da faixa é 422; a leitura traz o que vale e a faixa', async () => {
        const settings = new NullSettingsRepository()

        assert.strictEqual((await withRules({ limits: { maxToolTurns: 0 } }, settings)).locals.statusCode, 422)
        assert.strictEqual((await withRules({ limits: { inventado: 3 } }, settings)).locals.statusCode, 422)
        // -1 = sem teto, só onde a faixa aceita.
        assert.strictEqual((await withRules({ limits: { streamsPerOwner: -1 } }, settings)).locals.statusCode, 422)
        assert.strictEqual((await withRules({ limits: { maxToolTurns: 30, streamsPerOwner: 5 } }, settings)).locals.statusCode, 200)
        await withRules({ limits: { streamsPerOwner: null } }, settings)
        assert.deepStrictEqual((await settings.read()).limits, { maxToolTurns: 30 })

        const read = await call(ADMIN, get, settings)
        const result = read.body?.result as { limitsInEffect: Record<string, number>; limitBounds: Record<string, { min: number }>; deployment: Record<string, unknown> }
        assert.strictEqual(typeof result.limitsInEffect.maxOutputTokens, 'number')
        assert.strictEqual(result.limitBounds.maxToolTurns.min, 1)
        assert.strictEqual((await withRules({ limits: { maxToolTurns: -1 } }, settings)).locals.statusCode, 200)
        // O espelho em vigor é ligado ao repositório pela composição; aqui, à mão.
        applyLimits({ maxToolTurns: -1 })
        const unlimited = (await call(ADMIN, get, settings)).body?.result as { limitsInEffect: Record<string, number>; limitBounds: Record<string, { unlimited?: boolean }> }
        applyLimits(undefined)
        assert.deepStrictEqual([unlimited.limitsInEffect.maxToolTurns, unlimited.limitBounds.maxToolTurns.unlimited], [-1, true])
        assert.strictEqual('dangerousToolsAdminOnly' in result.deployment, false)
      })

      it('a mudança vale na sessão seguinte, pelo mesmo repositório', async () => {
        const settings = new NullSettingsRepository()
        await call(ADMIN, put({ audience: 'off' }), settings)

        assert.strictEqual((await call(MEMBER, (controller, res) => controller.createSession(mockRequest({ body: {} }), res), settings)).statusCode, 403)
      })
    })

    describe('contexto da primeira mensagem', () => {
      it('entra na primeira mensagem, vem da identidade resolvida e não vai no registro do turno', async () => {
        const sent: string[] = []
        const controller = controllerWith(
          {
            describe: () => record({ turns: 0, metadata: { owner: { id: 'm1' } } }),
            reconfigure: () => {
              throw new Error('not used')
            },
            sendMessage: async function* (_id, input) {
              sent.push(input.text)
              yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ok' } }
            },
          },
          fakeCatalog(),
          proof,
          { sessionContext: (identity) => `[${identity.email}]` },
        )

        const { res } = mockResponse()
        await withCaller(MEMBER, () => controller.sendMessage(mockRequest({ params: { id: 's' }, body: { message: 'oi' }, accept: 'application/json' }), res))

        assert.deepStrictEqual(sent, ['[m1@x.test]\n\noi'])
      })
    })
  })
  describe('agentes criados pela tela', () => {
    const proof: ICallerProof = { prove: async (token) => token.startsWith('good-') }
    const ADMIN = { token: 'good-admin', id: 'root', email: 'root@x.test', role: 'admin' }
    const MEMBER = { token: 'good-member', id: 'm1', role: 'member' }

    afterEach(() => {
      delete process.env.ADMIN_ROLES
    })

    const toolsCatalog = () =>
      ({ ...fakeCatalog(), list: async () => [{ origin: 'local' as const, name: 'search_web', description: '', inputSchema: {} }] }) as unknown as ToolCatalog

    const body = {
      id: 'juridico',
      name: 'Jurídico',
      providers: [{ provider: 'google', models: ['gemini-3.7-flash'] }],
      systemPrompt: 'Você pesquisa jurisprudência.',
      modes: ['chat', 'agent'],
      allowedTools: ['search_web'],
    }

    const as = async (identity: object, controller: AgentController, run: (res: Response) => Promise<void>) => {
      const { res, locals } = mockResponse()
      await withCaller(identity, () => run(res))
      return locals
    }

    it('admin cria, vê com o prompt, e o agente entra na lista pública sem o prompt', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)

      const created = await as(ADMIN, controller, (res) => controller.createAgent(mockRequest({ body }), res))
      assert.strictEqual(created.statusCode, 201)
      assert.strictEqual((created.body?.result as { updatedBy: string }).updatedBy, 'root@x.test')

      const detail = await as(ADMIN, controller, (res) => controller.getAgent(mockRequest({ params: { agentId: 'juridico' } }), res))
      assert.strictEqual((detail.body?.result as { systemPrompt: string }).systemPrompt, body.systemPrompt)

      const listed = await as(MEMBER, controller, (res) => controller.getAgents(mockRequest(), res))
      const juridico = (listed.body?.result as Array<Record<string, unknown>>).find((agent) => agent.id === 'juridico')
      assert.strictEqual('systemPrompt' in (juridico ?? {}), false)
    })

    it('⛔ a lista: o membro vê só os ativos; o admin vê todos, cada inativo com o motivo e o provider do banco', async () => {
      const providers = {
        list: () => [],
        get: (id: string) => (id === 'google' ? { id, name: 'Gemini do banco', protocol: EProvider.GOOGLE, enabled: true } : undefined),
        connection: (id: string) => (id === 'google' ? { providerId: id, name: 'Gemini do banco', protocol: EProvider.GOOGLE, key: 'k' } : undefined),
      } as never
      const agents = testAgentCatalog(undefined, (agent, target) => target.provider === 'google')
      const controller = controllerWith({}, toolsCatalog(), proof, { agents, providers })
      type TListed = Array<{ id: string; providers: Array<{ name: string; unavailable?: { reason: string } }> }>

      const member = (await as(MEMBER, controller, (res) => controller.getAgents(mockRequest(), res))).body?.result as TListed
      assert.deepStrictEqual(
        member.map((agent) => agent.id),
        ['pesquisa-teste'],
      )

      const admin = (await as(ADMIN, controller, (res) => controller.getAgents(mockRequest(), res))).body?.result as TListed
      const byId = Object.fromEntries(admin.map((agent) => [agent.id, agent]))
      assert.strictEqual(admin.length, TEST_AGENTS.length)
      assert.strictEqual(byId['pesquisa-teste'].providers[0].unavailable, undefined)
      assert.strictEqual(byId['pesquisa-teste'].providers[0].name, 'Gemini do banco')
      assert.strictEqual(byId['operador-teste'].providers[0].unavailable?.reason, 'provider_disabled')
    })

    it('/tools: cada ferramenta diz se é perigosa, e vai o limite de delegação', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)

      const result = (await as(MEMBER, controller, (res) => controller.getTools(mockRequest(), res))).body?.result as {
        tools: Array<{ name: string; dangerous: boolean }>
        native: Array<{ id: string; dangerous: boolean; risk: string }>
        limits: { delegationMaxDepth: number }
      }

      // `search_web` virou a capacidade Busca na web: sai das soltas e vem em `capabilities`, com o que roda em cada provedor.
      assert.deepStrictEqual(result.tools, [])
      const search = (result as unknown as { capabilities: Array<{ id: string; dangerous: boolean; runs: Record<string, string> }> }).capabilities.find(
        (item) => item.id === 'cap:web.search',
      )
      assert.deepStrictEqual([search?.dangerous, search?.runs.claude, search?.runs.antigravity], [false, 'da Anthropic', 'indisponível'])
      for (const tool of result.native) assert.strictEqual(tool.dangerous, tool.risk.startsWith('server-'), tool.id)
      assert.strictEqual(result.limits.delegationMaxDepth, 2)
    })

    it('⛔ quem não é admin recebe 404 em criar, ler, editar e apagar', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)
      const params = { agentId: 'juridico' }

      for (const run of [
        (res: Response) => controller.createAgent(mockRequest({ body }), res),
        (res: Response) => controller.getAgent(mockRequest({ params }), res),
        (res: Response) => controller.updateAgent(mockRequest({ params, body }), res),
        (res: Response) => controller.deleteAgent(mockRequest({ params }), res),
      ]) {
        assert.strictEqual((await as(MEMBER, controller, run)).statusCode, 404)
      }
    })

    it('agente inválido: 422 com todos os problemas em details', async () => {
      // O modelo é conferido no catálogo do provider, nunca pelo prefixo do id.
      const models = { isEnabled: (_provider: string, model: string) => model === 'gemini-3.7-flash' } as never
      const controller = controllerWith({}, toolsCatalog(), proof, { models })

      const out = await as(ADMIN, controller, (res) =>
        controller.createAgent(mockRequest({ body: { ...body, providers: [{ provider: 'google', models: ['gpt-5.6-sol'] }], allowedTools: ['run_bash'] } }), res),
      )

      assert.strictEqual(out.statusCode, 422)
      assert.deepStrictEqual(
        (out.body as unknown as { details: Array<{ field: string }> }).details.map((issue) => issue.field),
        ['models', 'allowedTools'],
      )
    })

    it('⛔ prompt com chave que o ADK lê como variável é recusado para Google', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)

      const out = await as(ADMIN, controller, (res) => controller.createAgent(mockRequest({ body: { ...body, systemPrompt: 'Olá {user}' } }), res))

      assert.strictEqual(out.statusCode, 422)
    })

    it('as variáveis de ambiente: só o admin as vê; editar sem elas mantém, `null` apaga; nome reservado é 422', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)
      const params = { agentId: 'juridico' }
      const env = { GIT_AUTHOR_NAME: 'Maya', GIT_AUTHOR_EMAIL: 'maya@x.test' }
      await as(ADMIN, controller, (res) => controller.createAgent(mockRequest({ body: { ...body, env } }), res))
      const envOf = async () => (((await as(ADMIN, controller, (res) => controller.getAgent(mockRequest({ params }), res))).body?.result ?? {}) as { env?: unknown }).env
      assert.deepStrictEqual(await envOf(), env)

      const listed = await as(MEMBER, controller, (res) => controller.getAgents(mockRequest(), res))
      assert.strictEqual('env' in ((listed.body?.result as Array<Record<string, unknown>>).find((agent) => agent.id === 'juridico') ?? {}), false)

      await as(ADMIN, controller, (res) => controller.updateAgent(mockRequest({ params, body: { ...body, name: 'Jurídico 2' } }), res))
      assert.deepStrictEqual(await envOf(), env)
      const refused = await as(ADMIN, controller, (res) => controller.updateAgent(mockRequest({ params, body: { ...body, env: { GATEWAY_AGENT_ID: 'x' } } }), res))
      assert.strictEqual(refused.statusCode, 422)
      await as(ADMIN, controller, (res) => controller.updateAgent(mockRequest({ params, body: { ...body, env: null } }), res))
      assert.strictEqual(await envOf(), undefined)
    })

    it('os problemas da importação: o admin vê (a contagem na lista, o texto no detalhe); editar mantém; "resolvido" tira', async () => {
      const repository = new NullAgentRepository()
      repository.seedOnce(TEST_AGENTS, 'teste')
      const agents = new AgentCatalog(repository)
      const controller = controllerWith({}, toolsCatalog(), proof, { agents })
      const params = { agentId: 'juridico' }
      await as(ADMIN, controller, (res) => controller.createAgent(mockRequest({ body }), res))
      const issue = { code: 'skill-missing' as const, message: 'libera a skill revisar, que ainda não está no catálogo', target: 'revisar', link: 'skill' as const }
      repository.save({ ...agents.entry('juridico')!.agent, importIssues: [issue] }, 'import')

      const detail = async () => ((await as(ADMIN, controller, (res) => controller.getAgent(mockRequest({ params }), res))).body?.result ?? {}) as { importIssues?: unknown }
      assert.deepStrictEqual((await detail()).importIssues, [issue])
      const listed = async (who: typeof ADMIN | typeof MEMBER) =>
        ((await as(who, controller, (res) => controller.getAgents(mockRequest(), res))).body?.result as Array<Record<string, unknown>>).find((agent) => agent.id === 'juridico')
      assert.strictEqual((await listed(ADMIN))?.importIssueCount, 1)
      assert.strictEqual('importIssueCount' in ((await listed(MEMBER)) ?? {}), false)

      await as(ADMIN, controller, (res) => controller.updateAgent(mockRequest({ params, body: { ...body, name: 'Jurídico 2' } }), res))
      assert.deepStrictEqual((await detail()).importIssues, [issue])

      const missing = await as(ADMIN, controller, (res) => controller.resolveAgentImportIssue(mockRequest({ params, body: { code: 'link-pending' } }), res))
      assert.strictEqual(missing.statusCode, 404)
      const resolved = await as(ADMIN, controller, (res) => controller.resolveAgentImportIssue(mockRequest({ params, body: { code: 'skill-missing', target: 'revisar' } }), res))
      assert.strictEqual(resolved.statusCode, 200)
      assert.strictEqual('importIssues' in ((resolved.body?.result ?? {}) as object), false)
      assert.strictEqual((await detail()).importIssues, undefined)
      assert.strictEqual((await as(MEMBER, controller, (res) => controller.resolveAgentImportIssue(mockRequest({ params, body: { code: 'x' } }), res))).statusCode, 404)

      // "Descartar todos os pendentes": uma gravação tira só os pendentes (o guardado neles vai junto).
      const held = { code: 'delegate-missing' as const, message: 'permite delegar a agent-sre, que ainda não existe', target: 'agent-sre', link: 'reach' as const }
      const other = { code: 'link-missing' as const, message: 'cita memoria, que não existe', target: 'memoria', link: 'attach' as const }
      repository.save({ ...agents.entry('juridico')!.agent, importIssues: [issue, held, other] }, 'import')
      const pending = { params, body: { pending: true } }
      const discarded = await as(ADMIN, controller, (res) => controller.resolveAgentImportIssue(mockRequest(pending), res))
      assert.strictEqual(discarded.statusCode, 200)
      assert.deepStrictEqual(((discarded.body?.result ?? {}) as { importIssues?: unknown }).importIssues, [other])
      assert.strictEqual((await as(ADMIN, controller, (res) => controller.resolveAgentImportIssue(mockRequest(pending), res))).statusCode, 404)
      assert.strictEqual((await as(ADMIN, controller, (res) => controller.resolveAgentImportIssue(mockRequest({ params, body: { pending: false } }), res))).statusCode, 422)
    })

    it('editar troca o agente criado; apagar tira da lista', async () => {
      const controller = controllerWith({}, toolsCatalog(), proof)
      const params = { agentId: 'juridico' }
      await as(ADMIN, controller, (res) => controller.createAgent(mockRequest({ body }), res))

      const updated = await as(ADMIN, controller, (res) => controller.updateAgent(mockRequest({ params, body: { ...body, id: 'ignorado', name: 'Jurídico 2' } }), res))
      assert.strictEqual((updated.body?.result as { id: string; name: string }).name, 'Jurídico 2')
      assert.strictEqual((updated.body?.result as { id: string }).id, 'juridico')

      assert.strictEqual((await as(ADMIN, controller, (res) => controller.deleteAgent(mockRequest({ params }), res))).statusCode, 200)
      assert.strictEqual((await as(ADMIN, controller, (res) => controller.getAgent(mockRequest({ params }), res))).statusCode, 404)
    })
  })
})
