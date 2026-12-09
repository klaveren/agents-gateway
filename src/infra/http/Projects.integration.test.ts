import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { ProjectsService } from '@application/Projects.Service'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { ResumeSessionUseCase } from '@application/ResumeSession.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { IMessageInput } from '@domain/models/MessageInput.Model'
import { ISession } from '@domain/models/Session.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { HmacTokenIssuer } from '@infra/auth/Hmac.TokenIssuer'
import { NullSettingsRepository } from '@infra/persistence/Null.SettingsRepository'
import { SqliteConversationRepository } from '@infra/persistence/Sqlite.ConversationRepository'
import { SqliteProjectRepository } from '@infra/persistence/Sqlite.ProjectRepository'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { CLAUDE_TEST_AGENT, GOOGLE_TEST_AGENT, OPENAI_TEST_AGENT, testAgentCatalog } from '../../testing/Agents.Fixture'
import { AgentController } from './Agent.Controller'
import { McpServersService } from '@application/McpServers.Service'
import { McpRegistry } from '@infra/mcp/Mcp.Registry'
import { SqliteCredentialStore } from '@infra/persistence/Sqlite.CredentialStore'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { SecretBox } from '@infra/secrets/Aes.SecretBox'
import { McpServersController } from './McpServers.Controller'
import { HttpServer } from './Http.Server'
import { ProjectsController } from './Projects.Controller'
import { GuidanceController } from './Guidance.Controller'
import { GuidanceService } from '@application/Guidance.Service'
import { SqliteGuidanceRepository } from '@infra/persistence/Sqlite.GuidanceRepository'
import { builderAgent } from '@domain/Builder.Agents'

/**
 * Projetos de ponta a ponta: o membro de um projeto não vê nada do outro, o agente global aparece nos dois,
 * e a conversa leva o projeto escrito pelo servidor (o cliente não forja).
 */
describe('Projetos (integração)', () => {
  const tokens = new HmacTokenIssuer(randomBytes(32).toString('hex'))
  const token = (id: string, role: 'admin' | 'member') => tokens.issue({ sub: id, email: `${id}@x.test`, role, ver: 0 }).token
  const ADMIN = token('u_root', 'admin')
  const ANA = token('u_ana', 'member')
  const BIA = token('u_bia', 'member')

  const sessions = new Map<string, ISession>()
  const received: Array<{ sessionId: string; text: string }> = []
  const provider = {
    createSession: async (input: ICreateSessionInput) => {
      const id = `s-${sessions.size + 1}`
      const now = new Date()
      sessions.set(id, {
        id,
        agentId: input.agentId!,
        provider: EProvider.CLAUDE,
        mode: EMode.AGENT,
        model: 'm',
        tools: false,
        status: 'idle',
        turns: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        lastActivityAt: now,
        metadata: input.metadata,
      } as ISession)
      return { id, provider: EProvider.CLAUDE, mode: EMode.AGENT, createdAt: now, metadata: input.metadata }
    },
    sendMessage: async function* (sessionId: string, input: IMessageInput): AsyncIterable<IAgentEvent> {
      received.push({ sessionId, text: `${input.context ?? ''}\n${input.text}` })
      yield { type: 'message.completed', sessionId, timestamp: new Date() } as IAgentEvent
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
    describe: (id: string) => {
      const session = sessions.get(id)
      if (!session) throw Object.assign(new Error(`Session not found: ${id}`), { name: 'SessionNotFoundError' })
      return session
    },
    reconfigure: () => {
      throw new Error('not used')
    },
    list: () => [...sessions.values()],
    // A retomada de verdade está nos testes do AgentProvider; aqui basta devolver a sessão ao mapa.
    resume: async ({ session }: { session: { id: string; agentId: string; metadata?: Record<string, unknown> } }) => {
      resumed.push(session.id)
      const now = new Date()
      sessions.set(session.id, {
        id: session.id,
        agentId: session.agentId,
        provider: EProvider.CLAUDE,
        mode: EMode.AGENT,
        model: 'm',
        tools: false,
        status: 'idle',
        turns: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        lastActivityAt: now,
        metadata: session.metadata,
      } as ISession)
    },
  } as unknown as IAgentProvider
  const resumed: string[] = []

  const folders = mkdtempSync(join(tmpdir(), 'gw-projects-test-'))
  const agents = testAgentCatalog(undefined, undefined, () => [builderAgent('skill', { provider: EProvider.CLAUDE, models: ['m'] })])
  const projects = new ProjectsService(
    new SqliteProjectRepository(':memory:'),
    () => agents.list(),
    (id) => ['u_root', 'u_ana', 'u_bia'].includes(id),
    {
      create: (id) => (mkdirSync(join(folders, id), { recursive: true }), join(folders, id)),
      remove: (id) => rmSync(join(folders, id), { recursive: true, force: true }),
    },
  )
  const proof = { prove: async (value: string) => !!tokens.verify(value) }
  const guidance = new GuidanceService(
    new SqliteGuidanceRepository(':memory:'),
    (id) => projects.exists(id),
    (id) => {
      const agent = agents.get(id)
      return agent ? { id: agent.id, ...(agent.projectId ? { projectId: agent.projectId } : {}) } : undefined
    },
  )
  /** `projeto/repositório` com conversa em turno (o que o `busy` do controller responde). */
  const inTurn = new Set<string>()
  let base = ''
  let stop = () => undefined as void

  before(async () => {
    const conversations = new SqliteConversationRepository(':memory:')
    const mcpRepository = new SqliteMcpServerRepository(':memory:')
    const mcpSecrets = new SqliteCredentialStore(new SecretBox(randomBytes(32)), ':memory:')
    const mcpRegistry = new McpRegistry(mcpRepository, mcpSecrets)
    const controller = new AgentController({
      agents,
      catalog: {
        mcpConnected: false,
        list: async () => [],
        localFor: () => [],
        mcp: { list: () => [], probeTools: async () => [], resolve: (id: string, projectId?: string) => mcpRegistry.resolve(id, projectId) },
      } as unknown as ToolCatalog,
      createSession: new CreateSessionUseCase(provider),
      sendMessage: new SendMessageUseCase(provider, conversations),
      cancelSession: new CancelSessionUseCase(provider),
      reconfigureSession: new ReconfigureSessionUseCase(provider),
      deleteSession: new DeleteSessionUseCase(provider),
      getSession: new GetSessionUseCase(provider),
      listSessions: new ListSessionsUseCase(provider),
      resumeSession: new ResumeSessionUseCase(provider, conversations),
      proof,
      settings: new NullSettingsRepository(),
      conversations,
      projects,
      guidance,
    })
    const mcpServers = new McpServersController({
      service: new McpServersService(
        mcpRepository,
        mcpSecrets,
        () => agents.list(),
        (id) => projects.exists(id),
      ),
      registry: mcpRegistry,
      proof,
      projects,
    })
    const server = new HttpServer(
      controller,
      undefined,
      undefined,
      undefined,
      mcpServers,
      undefined,
      undefined,
      undefined,
      new ProjectsController({
        projects,
        proof,
        busy: (projectId, repository) => inTurn.has(`${projectId}/${repository}`),
        installation: async () => ({ baseBranch: 'develop', name: 'gateway de teste' }),
        envWarnings: async () => [{ file: 'apps/api/.env', name: 'MINIO_ACCESS_KEY' }],
        gitCredentials: async (_projectId, accountId) => {
          if (accountId === 'sem-segredo') throw new Error('conta sem-segredo: o segredo não abre; cadastre de novo')
          return undefined
        },
      }),
      new GuidanceController({ guidance, proof }),
    ).start(0)
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    server.unref()
    stop = () => {
      server.closeAllConnections()
      server.close()
    }
  })
  after(() => {
    stop()
    rmSync(folders, { recursive: true, force: true })
  })

  const call = (as: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'X-Tool-Authorization': `Bearer ${as}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(
      async (res) => ({ status: res.status, body: (await res.json()) as { ok: boolean; result?: any; code?: string; details?: any } }), // eslint-disable-line @typescript-eslint/no-explicit-any
    )
  const agentIds = async (as: string, project?: string) =>
    ((await call(as, 'GET', `/agents${project ? `?project=${project}` : ''}`)).body.result as Array<{ id: string }>).map((agent) => agent.id).sort()

  it('o admin cria projetos (com a pasta) e escolhe os membros; cada um vê só os seus', async () => {
    assert.strictEqual((await call(ADMIN, 'POST', '/projects', { id: 'alfa', name: 'Alfa' })).status, 201)
    assert.strictEqual((await call(ADMIN, 'POST', '/projects', { id: 'beta', name: 'Beta' })).status, 201)
    assert.strictEqual((await call(ANA, 'POST', '/projects', { id: 'gama', name: 'Gama' })).status, 404, 'membro não cria projeto')
    assert.ok(existsSync(join(folders, 'alfa')))
    // Quem cria é o primeiro administrador; os membros entram com o papel.
    assert.deepStrictEqual(
      ((await call(ADMIN, 'GET', '/projects/alfa/members')).body.result as Array<{ userId: string; role: string }>).map((member) => [member.userId, member.role]),
      [['u_root', 'admin']],
    )
    await call(ADMIN, 'PUT', '/projects/alfa/members', {
      members: [
        { userId: 'u_root', role: 'admin' },
        { userId: 'u_ana', role: 'member' },
      ],
    })
    await call(ADMIN, 'PUT', '/projects/beta/members', {
      members: [
        { userId: 'u_root', role: 'admin' },
        { userId: 'u_bia', role: 'member' },
      ],
    })
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/beta/members', { userIds: ['u_root', 'u_fantasma'] })).status, 422)
    // ⛔ Sem administrador: recusado; e o membro comum não mexe nos membros (404).
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/beta/members', { members: [{ userId: 'u_bia', role: 'member' }] })).status, 422)
    assert.strictEqual((await call(BIA, 'PUT', '/projects/beta/members', { userIds: ['u_root', 'u_bia', 'u_ana'] })).status, 404)

    assert.deepStrictEqual(
      ((await call(ANA, 'GET', '/projects')).body.result as Array<{ id: string; folder?: string }>).map((project) => [project.id, project.folder]),
      [['alfa', undefined]],
    )
    assert.deepStrictEqual(
      ((await call(ADMIN, 'GET', '/projects')).body.result as Array<{ id: string }>).map((project) => project.id),
      ['alfa', 'beta'],
    )
  })

  it('🎨 a cor do projeto: o admin escolhe uma paleta, todo membro a vê; valor fora da lista é 422; null volta ao tema', async () => {
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/alfa/color', { color: 'violet' })).body.result.color, 'violet')
    assert.strictEqual(((await call(ANA, 'GET', '/projects')).body.result as Array<{ id: string; color?: string }>).find((project) => project.id === 'alfa')?.color, 'violet')
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/alfa/color', { color: 'red' })).status, 422, 'vermelho é cor de erro')
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/color', { color: 'sky' })).status, 404, 'o membro não muda')
    const cleared = await call(ADMIN, 'PUT', '/projects/alfa/color', { color: null })
    assert.strictEqual(cleared.status, 200)
    assert.strictEqual(cleared.body.result.color, undefined)
  })

  it('⚠️ o aviso de senha fraca do .env: o admin lê (nome e arquivo, sem valor); o membro comum, 404', async () => {
    const seen = await call(ADMIN, 'GET', '/projects/alfa/env-warnings')
    assert.strictEqual(seen.status, 200)
    assert.match(JSON.stringify(seen.body.result), /MINIO_ACCESS_KEY em apps\/api\/\.env tem valor fraco/)
    assert.strictEqual((await call(ANA, 'GET', '/projects/alfa/env-warnings')).status, 404)
  })

  it('⚠️ a leitura dos .env: ⛔ só na tela — com token (agente, integração) é 403; membro comum, 404', async () => {
    const refused = await call(ADMIN, 'PUT', '/projects/alfa/env-files', { agents: ['zeus'] })
    assert.strictEqual(refused.status, 403)
    assert.match(JSON.stringify(refused.body), /entrando pela tela/)
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/env-files', { agents: ['zeus'] })).status, 404)
    assert.strictEqual(
      ((await call(ADMIN, 'GET', '/projects')).body.result as Array<{ id: string; envFileAgents?: string[] }>).find((project) => project.id === 'alfa')?.envFileAgents,
      undefined,
    )
  })

  it('🖥️ os agentes de máquina: ⛔ só na tela — com token é 403; membro comum, 404', async () => {
    const refused = await call(ADMIN, 'PUT', '/projects/alfa/machine-agents', { agents: ['zeus'] })
    assert.strictEqual(refused.status, 403)
    assert.match(JSON.stringify(refused.body), /entrando pela tela/)
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/machine-agents', { agents: ['zeus'] })).status, 404)
    assert.strictEqual(
      ((await call(ADMIN, 'GET', '/projects')).body.result as Array<{ id: string; machineAgents?: string[] }>).find((project) => project.id === 'alfa')?.machineAgents,
      undefined,
    )
  })

  it('🌉 quem pode chamar os agentes do projeto: membro comum 404; ⛔ só na tela — com token é 403, mesmo curinga ou vazio', async () => {
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/inbound-talk', { entries: [] })).status, 404)
    const refused = await call(ADMIN, 'PUT', '/projects/alfa/inbound-talk', { entries: [] })
    assert.strictEqual(refused.status, 403)
    assert.match(JSON.stringify(refused.body), /entrando pela tela/)
    const wild = await call(ADMIN, 'PUT', '/projects/alfa/inbound-talk', { entries: [{ fromProject: 'beta', fromAgent: '*', toAgent: 'zeus' }] })
    assert.strictEqual(wild.status, 403)
  })

  it('⛔ PARIDADE: toda rota /projects/:id/* que muda capacidade (amplia acesso) exige a tela — token é 403', async () => {
    // Ao criar rota nova que amplia acesso no projeto, entre nesta lista (e exija `viaSessionCookie && !viaAccessToken` no controller).
    const SCREEN_ONLY: Array<{ path: string; body: unknown }> = [
      { path: '/projects/alfa/env-files', body: { agents: ['zeus'] } },
      { path: '/projects/alfa/machine-agents', body: { agents: ['zeus'] } },
      { path: '/projects/alfa/inbound-talk', body: { entries: [] } },
      { path: '/projects/alfa/models', body: { allowed: ['claude/opus'] } },
      { path: '/projects/alfa/member-models', body: { byRole: { member: [] } } },
      {
        path: '/projects/alfa/members',
        body: {
          members: [
            { userId: 'u_root', role: 'admin' },
            { userId: 'u_ana', role: 'admin' },
          ],
        },
      },
    ]
    for (const route of SCREEN_ONLY) {
      const refused = await call(ADMIN, 'PUT', route.path, route.body)
      assert.strictEqual(refused.status, 403, `${route.path} deveria exigir a tela`)
    }
  })

  it('🔐 os modelos do projeto: ⛔ liberar só na tela (token é 403, membro 404); cada um lê o que pode usar', async () => {
    const refused = await call(ADMIN, 'PUT', '/projects/alfa/models', { allowed: ['claude/opus'] })
    assert.strictEqual(refused.status, 403)
    assert.match(JSON.stringify(refused.body), /entrando pela tela/)
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/models', { allowed: ['claude/opus'] })).status, 404)
    assert.strictEqual((await call(ANA, 'PUT', '/projects/alfa/member-models', { byRole: { member: [] } })).status, 404)
    // Sem lista: tudo do gateway, para todos.
    assert.deepStrictEqual((await call(ANA, 'GET', '/projects/alfa/models')).body.result, { allowed: null, effective: null })

    // A lista gravada (o que a tela faria): o membro lê só o que ele pode; quem administra lê as listas.
    projects.setAllowedModels('alfa', ['claude/haiku', 'claude/opus'], 'teste')
    projects.setMemberModels('alfa', { byRole: { member: ['claude/haiku'] } }, 'teste')
    assert.deepStrictEqual((await call(ANA, 'GET', '/projects/alfa/models')).body.result, { allowed: ['claude/haiku', 'claude/opus'], effective: ['claude/haiku'] })
    const admin = (await call(ADMIN, 'GET', '/projects/alfa/models')).body.result as { byRole: unknown; effective: unknown }
    assert.deepStrictEqual([admin.byRole, admin.effective], [{ member: ['claude/haiku'] }, ['claude/haiku', 'claude/opus']])
    assert.strictEqual((await call(BIA, 'GET', '/projects/alfa/models')).status, 404, 'quem não é do projeto')
    projects.setAllowedModels('alfa', undefined, 'teste')
    projects.setMemberModels('alfa', {}, 'teste')
  })

  it('⛔ o agente de projeto só aparece para os membros dele; o global aparece em todos', async () => {
    agents.moveToProject(CLAUDE_TEST_AGENT.id, 'alfa', 'teste')
    agents.moveToProject(OPENAI_TEST_AGENT.id, 'beta', 'teste')
    assert.deepStrictEqual(await agentIds(ANA, 'alfa'), [CLAUDE_TEST_AGENT.id, GOOGLE_TEST_AGENT.id].sort())
    assert.deepStrictEqual(await agentIds(ANA), [CLAUDE_TEST_AGENT.id, GOOGLE_TEST_AGENT.id].sort(), 'sem ?project, o que ela pode usar')
    assert.strictEqual((await call(ANA, 'GET', '/agents?project=beta')).status, 404, 'projeto alheio responde como inexistente')
    assert.deepStrictEqual(await agentIds(BIA), [GOOGLE_TEST_AGENT.id, OPENAI_TEST_AGENT.id].sort(), 'e a Bia, só o do projeto dela e o global')
    assert.deepStrictEqual(await agentIds(ADMIN, 'beta'), [GOOGLE_TEST_AGENT.id, OPENAI_TEST_AGENT.id].sort())
  })

  it('⛔ abrir conversa no agente de outro projeto: 404; no do próprio, a conversa leva o projeto — e o forjado some', async () => {
    assert.strictEqual((await call(ANA, 'POST', '/sessions', { agentId: OPENAI_TEST_AGENT.id })).status, 404)

    const opened = await call(ANA, 'POST', '/sessions', { agentId: CLAUDE_TEST_AGENT.id, metadata: { project: 'beta', origem: 'tela' } })
    assert.strictEqual(opened.status, 201)
    const session = sessions.get(opened.body.result.id)!
    assert.deepStrictEqual([session.metadata?.project, session.metadata?.origem], ['alfa', 'tela'])

    // O projeto e a pasta vão no system prompt ("## Ambiente", ver `Agent.Provider.Ambient.test`), não na mensagem.
    await call(ANA, 'POST', `/sessions/${opened.body.result.id}/messages`, { message: 'oi' })
    assert.doesNotMatch(received.at(-1)!.text, /Projeto|pasta de trabalho/)
  })

  it('o agente global aberto dentro de um projeto fica nele; num projeto alheio, 404', async () => {
    const opened = await call(ANA, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id, projectId: 'alfa' })
    assert.strictEqual(sessions.get(opened.body.result.id)?.metadata?.project, 'alfa')
    await call(ANA, 'POST', `/sessions/${opened.body.result.id}/messages`, { message: 'crie um agente' })
    assert.doesNotMatch(received.at(-1)!.text, /Projeto atual/)

    assert.strictEqual((await call(ANA, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id, projectId: 'beta' })).status, 404)
    const loose = await call(ANA, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id })
    assert.strictEqual(sessions.get(loose.body.result.id)?.metadata?.project, undefined, 'sem projeto pedido, o global fica sem projeto')
  })

  it('a caixa de entrada filtra pelo projeto, e o projeto alheio dá 404', async () => {
    const mine = (await call(ANA, 'GET', '/conversations?project=alfa')).body.result.sessions as Array<{ metadata: { project?: string } }>
    assert.ok(mine.length >= 2)
    assert.ok(mine.every((session) => session.metadata.project === 'alfa'))
    assert.strictEqual((await call(ANA, 'GET', '/conversations?project=beta')).status, 404)
    const page = (await call(ADMIN, 'GET', '/conversations?scope=all&page=1&project=alfa')).body.result
    assert.ok(page.sessions.length >= 2 && page.sessions.every((session: { metadata: { project?: string } }) => session.metadata.project === 'alfa'))
  })

  it('⛔ salvar agente: projeto inexistente e delegação para outro projeto são recusados; apagar projeto com agente, 409', async () => {
    const detail = (await call(ADMIN, 'GET', `/agents/${CLAUDE_TEST_AGENT.id}`)).body.result
    const body = { ...detail, providers: detail.providers.map((target: { id: string; models: string[] }) => ({ provider: target.id, models: target.models })) }
    const ghost = await call(ADMIN, 'PUT', `/agents/${CLAUDE_TEST_AGENT.id}`, { ...body, projectId: 'nao-existe' })
    assert.strictEqual(ghost.status, 422)
    assert.ok((ghost.body.details as Array<{ field: string }>).some((issue) => issue.field === 'projectId'))
    const crossing = await call(ADMIN, 'PUT', `/agents/${CLAUDE_TEST_AGENT.id}`, { ...body, allowedTools: [`agent:${OPENAI_TEST_AGENT.id}`] })
    assert.ok((crossing.body.details as Array<{ message: string }>).some((issue) => /another project/.test(issue.message)))

    const busy = await call(ADMIN, 'DELETE', '/projects/beta')
    assert.deepStrictEqual([busy.status, busy.body.code], [409, 'project_in_use'])
  })

  it('⛔ rules e documentos são só do admin: para o membro, nem existem (404)', async () => {
    const rule = await call(ADMIN, 'POST', '/rules', { title: 'Português', body: 'Responda em português.' })
    assert.deepStrictEqual([rule.status, rule.body.result.position], [201, 1])
    const doc = await call(ADMIN, 'POST', '/docs', { id: 'api', kind: 'adr', title: 'API', summary: 'REST', body: '# API' })
    assert.strictEqual(doc.status, 201)
    assert.strictEqual((await call(ADMIN, 'GET', '/docs?project=global')).body.result[0].body, undefined)
    assert.strictEqual((await call(ADMIN, 'GET', '/docs/api')).body.result.body, '# API')

    for (const [method, path] of [
      ['GET', '/rules'],
      ['POST', '/rules'],
      ['GET', '/docs'],
      ['GET', '/docs/api'],
      ['DELETE', `/rules/${rule.body.result.id}`],
    ])
      assert.strictEqual((await call(ANA, method, path, method === 'POST' ? { title: 'x', body: 'y' } : undefined)).status, 404, `${method} ${path}`)
  })

  it('⛔ o contexto inicial do projeto é do admin: grava e lê; para o membro, 404', async () => {
    await call(ADMIN, 'POST', '/projects', { id: 'ctx', name: 'Ctx' })
    await call(ADMIN, 'POST', '/docs', { id: 'seg', kind: 'spec', title: 'Segurança', summary: 's', body: 'Nunca exponha segredos.' })
    const saved = await call(ADMIN, 'PUT', '/projects/ctx/initial-context', { docIds: ['seg'] })
    assert.deepStrictEqual([saved.status, saved.body.result.totalTokens], [200, 6])
    assert.deepStrictEqual(
      (await call(ADMIN, 'GET', '/projects/ctx/initial-context')).body.result.docs.map((doc: { id: string }) => doc.id),
      ['seg'],
    )
    assert.deepStrictEqual((await call(ADMIN, 'GET', '/docs')).body.result.find((doc: { id: string }) => doc.id === 'seg').loadedIn.projects, ['ctx'])
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/ctx/initial-context', { docIds: ['api'] })).status, 422)
    assert.strictEqual((await call(ANA, 'GET', '/projects/ctx/initial-context')).status, 404)
    assert.strictEqual((await call(ANA, 'PUT', '/projects/ctx/initial-context', { docIds: [] })).status, 404)
  })

  it('⛔ o contexto inicial do agente é do admin; agente que não existe é 404', async () => {
    await call(ADMIN, 'POST', '/docs', { id: 'arq', kind: 'spec', title: 'Arquitetura', summary: 'a', body: 'Hexagonal.' })
    const saved = await call(ADMIN, 'PUT', `/agents/${CLAUDE_TEST_AGENT.id}/initial-context`, { docIds: ['arq'] })
    assert.deepStrictEqual([saved.status, saved.body.result.docs.map((doc: { id: string }) => doc.id)], [200, ['arq']])
    assert.deepStrictEqual((await call(ADMIN, 'GET', '/docs')).body.result.find((doc: { id: string }) => doc.id === 'arq').loadedIn.agents, [CLAUDE_TEST_AGENT.id])
    assert.strictEqual((await call(ADMIN, 'GET', '/agents/nao-existe/initial-context')).status, 404)
    assert.strictEqual((await call(ANA, 'GET', `/agents/${CLAUDE_TEST_AGENT.id}/initial-context`)).status, 404)
  })

  it('⛔ a conversa cuja sessão expirou é retomada pelo dono ao mandar mensagem; por outra pessoa, 404 e nada reabre', async () => {
    const opened = await call(ANA, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id, projectId: 'alfa' })
    const id = opened.body.result.id as string
    await call(ANA, 'POST', `/sessions/${id}/messages`, { message: 'primeira' })
    sessions.delete(id)

    assert.strictEqual((await call(BIA, 'POST', `/sessions/${id}/messages`, { message: 'invadir' })).status, 404)
    assert.deepStrictEqual(resumed, [])

    const again = await call(ANA, 'POST', `/sessions/${id}/messages`, { message: 'segunda' })
    assert.strictEqual(again.status, 200)
    assert.deepStrictEqual(resumed, [id])
    const turns = (await call(ANA, 'GET', `/conversations/${id}/turns`)).body.result.turns as Array<{ request: string }>
    assert.deepStrictEqual(
      turns.map((turn) => turn.request),
      ['primeira', 'segunda'],
    )
  })

  it('⛔ o tamanho do agente é do admin: as partes e o total; para o membro, 404', async () => {
    const result = await call(ADMIN, 'GET', `/agents/${CLAUDE_TEST_AGENT.id}/footprint`)
    assert.strictEqual(result.status, 200)
    assert.ok(result.body.result.sections.some((section: { key: string }) => section.key === 'instructions'))
    assert.ok(result.body.result.total > 0)
    assert.strictEqual((await call(ANA, 'GET', `/agents/${CLAUDE_TEST_AGENT.id}/footprint`)).status, 404)
    assert.strictEqual((await call(ADMIN, 'GET', '/agents/nao-existe/footprint')).status, 404)
  })

  it('skills e commands: o cadastro é do admin; o membro vê os commands do agente e o /command chega expandido, gravado como digitado', async () => {
    const created = await call(ADMIN, 'POST', '/resources', { id: 'saudar', kind: 'command', description: 'Cumprimenta alguém', body: 'Diga olá para $ARGUMENTS.' })
    assert.strictEqual(created.status, 201)
    assert.strictEqual((await call(ANA, 'POST', '/resources', { id: 'x', kind: 'skill', description: 'x', body: 'x' })).status, 404)
    assert.strictEqual((await call(ANA, 'GET', '/resources')).status, 404)
    assert.strictEqual((await call(ADMIN, 'PUT', `/agents/${GOOGLE_TEST_AGENT.id}/resources`, { skills: [], commands: ['saudar'] })).status, 200)

    const listed = await call(ANA, 'GET', `/agents/${GOOGLE_TEST_AGENT.id}/commands`)
    assert.deepStrictEqual(
      [listed.status, (listed.body.result as Array<{ kind: string }>).filter((item) => item.kind === 'command' || item.kind === 'skill')],
      [200, [{ id: 'saudar', kind: 'command', description: 'Cumprimenta alguém' }]],
    )

    const opened = await call(ANA, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id, projectId: 'alfa' })
    const id = opened.body.result.id as string
    assert.strictEqual((await call(ANA, 'POST', `/sessions/${id}/messages`, { message: '/saudar Maria' })).status, 200)
    assert.match(received.at(-1)!.text, /Diga olá para Maria\.$/)
    const turns = (await call(ANA, 'GET', `/conversations/${id}/turns`)).body.result.turns as Array<{ request: string }>
    assert.strictEqual(turns.at(-1)!.request, '/saudar Maria')

    // Os documentos da conversa também: os globais e os do projeto pedido (o alheio, não).
    await call(ADMIN, 'POST', '/docs', { id: 'tom', kind: 'spec', title: 'Tom de voz', summary: 'Como falar', body: 'Seja breve.', projectId: 'alfa' })
    const withDocs = (await call(ANA, 'GET', `/agents/${GOOGLE_TEST_AGENT.id}/commands?project=alfa`)).body.result as Array<{ id: string; kind: string }>
    assert.ok(withDocs.some((item) => item.id === 'spec:tom' && item.kind === 'spec'))
    const elsewhere = (await call(ANA, 'GET', `/agents/${GOOGLE_TEST_AGENT.id}/commands?project=beta`)).body.result as Array<{ id: string }>
    assert.ok(!elsewhere.some((item) => item.id === 'spec:tom'))
    await call(ANA, 'POST', `/sessions/${id}/messages`, { message: '/spec:tom responda oi' })
    assert.match(received.at(-1)!.text, /# Tom de voz \[spec\]\n\nSeja breve\.\n\n# Request\n\nresponda oi$/)
  })

  it('⛔ o construtor: só o admin abre; a conversa nasce marcada (a marca do corpo não vale) e fica fora da caixa de entrada', async () => {
    assert.strictEqual((await call(ANA, 'POST', '/sessions', { agentId: 'builder-skill', projectId: 'alfa' })).status, 404)
    assert.ok(!(await agentIds(ADMIN)).includes('builder-skill'), 'o construtor não aparece em Agentes')

    const opened = await call(ADMIN, 'POST', '/sessions', { agentId: 'builder-skill', projectId: 'alfa' })
    assert.strictEqual(opened.status, 201)
    const id = opened.body.result.id as string
    assert.deepStrictEqual([sessions.get(id)?.metadata?.builder, sessions.get(id)?.metadata?.project], ['skill', 'alfa'])
    await call(ADMIN, 'POST', `/sessions/${id}/messages`, { message: 'quero uma skill' })

    const forged = await call(ADMIN, 'POST', '/sessions', { agentId: GOOGLE_TEST_AGENT.id, projectId: 'alfa', metadata: { builder: 'skill' } })
    assert.strictEqual(sessions.get(forged.body.result.id)?.metadata?.builder, undefined)

    // O turno chega ao banco um instante depois do stream.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const inbox = (await call(ADMIN, 'GET', '/conversations?project=alfa')).body.result.sessions as Array<{ id: string }>
    assert.ok(!inbox.some((session) => session.id === id))
    const monitor = (await call(ADMIN, 'GET', '/conversations?scope=all&page=1&project=alfa')).body.result.sessions as Array<{ id: string }>
    assert.ok(!monitor.some((session) => session.id === id), 'nem na lista paginada do admin')
    const builds = (await call(ADMIN, 'GET', '/conversations?project=alfa&builder=skill')).body.result.sessions as Array<{ id: string }>
    assert.deepStrictEqual(
      builds.map((session) => session.id),
      [id],
    )
  })

  it('⚖️ o conteúdo não tem teto: rule, documento, skill e complemento de 300 KB passam pela rota e voltam inteiros', async () => {
    const big = 'x'.repeat(300_000)
    const rule = await call(ADMIN, 'POST', '/rules', { title: 'Grande', body: big })
    assert.strictEqual(rule.status, 201)
    assert.strictEqual((await call(ADMIN, 'GET', '/rules')).body.result.find((item: { id: string }) => item.id === rule.body.result.id).body, big)
    assert.strictEqual((await call(ADMIN, 'POST', '/docs', { id: 'enorme', kind: 'spec', title: 'Enorme', summary: 'grande', body: big })).status, 201)
    assert.strictEqual((await call(ADMIN, 'GET', '/docs/enorme')).body.result.body, big)
    assert.strictEqual((await call(ADMIN, 'POST', '/resources', { id: 'longa', kind: 'skill', description: 'Uma skill longa', body: big })).status, 201)
    assert.strictEqual((await call(ADMIN, 'GET', '/resources/longa')).body.result.body, big)
    assert.strictEqual((await call(ADMIN, 'PUT', '/protocols/skill/addendum', { body: big })).body.result.addenda.global.body, big)
    // ⛔ O corpo grande é só das rotas de conteúdo: o resto continua com o teto pequeno.
    assert.strictEqual((await call(ADMIN, 'POST', '/projects', { id: 'grande', name: 'Grande', description: big })).status, 413)
  })

  it('⛔ o protocolo é do admin: o do core e o complemento por escopo; para o membro, 404', async () => {
    const core = await call(ADMIN, 'GET', '/protocols/skill?project=alfa')
    assert.strictEqual(core.status, 200)
    assert.match(core.body.result.core.body, /Skill building protocol/)
    const saved = await call(ADMIN, 'PUT', '/protocols/skill/addendum', { projectId: 'alfa', body: 'O id começa com alfa-.' })
    assert.deepStrictEqual([saved.status, saved.body.result.addenda.project.body], [200, 'O id começa com alfa-.'])
    assert.strictEqual((await call(ADMIN, 'GET', '/protocols/agente')).status, 422)
    const adr = await call(ADMIN, 'GET', '/protocols/adr')
    assert.match(adr.body.result.core.body, /ADR building protocol/)
    const rule = await call(ADMIN, 'PUT', '/protocols/rule/addendum', { projectId: 'alfa', body: 'Rule em português.' })
    assert.strictEqual(rule.body.result.addenda.project.body, 'Rule em português.')
    assert.strictEqual((await call(ANA, 'GET', '/protocols/skill')).status, 404)
    assert.strictEqual((await call(ANA, 'PUT', '/protocols/skill/addendum', { body: 'x' })).status, 404)
  })

  it('⛔ MCP de projeto: o mesmo id em dois projetos; o membro vê só os do projeto dele; colisão com global, 422', async () => {
    const n8n = (projectId?: string) => ({
      id: 'n8n',
      name: 'n8n',
      url: 'https://n8n.x.com/mcp',
      auth: 'header',
      secret: `chave-${projectId ?? 'global'}`,
      ...(projectId ? { projectId } : {}),
    })
    assert.strictEqual((await call(ADMIN, 'POST', '/mcp-servers', n8n('alfa'))).status, 201)
    assert.strictEqual((await call(ADMIN, 'POST', '/mcp-servers', n8n('beta'))).status, 201)
    assert.strictEqual((await call(ADMIN, 'POST', '/mcp-servers', n8n())).status, 422)
    assert.strictEqual((await call(ADMIN, 'POST', '/mcp-servers', { ...n8n('gama'), id: 'outro' })).status, 422)
    assert.strictEqual((await call(ADMIN, 'POST', '/mcp-servers', { id: 'pw', name: 'Playwright', url: 'https://pw.x.com/mcp' })).status, 201)
    assert.strictEqual((await call(ANA, 'POST', '/mcp-servers', { ...n8n('alfa'), id: 'meu' })).status, 404, 'membro não cadastra')

    const keys = async (as: string, query = '') =>
      ((await call(as, 'GET', `/mcp-servers${query}`)).body.result as Array<{ key: string }> | undefined)?.map((server) => server.key).sort()
    assert.deepStrictEqual(await keys(ADMIN), ['alfa.n8n', 'beta.n8n', 'pw'])
    assert.deepStrictEqual(await keys(ADMIN, '?project=alfa'), ['alfa.n8n', 'pw'])
    // ⛔ O membro: só o projeto dele, só os MCPs dele (nem o global); sem projeto ou em projeto alheio, 404.
    assert.deepStrictEqual(await keys(ANA, '?project=alfa'), ['alfa.n8n'])
    assert.strictEqual((await call(ANA, 'GET', '/mcp-servers?project=beta')).status, 404)
    assert.strictEqual((await call(ANA, 'GET', '/mcp-servers')).status, 404)
    const listed = await call(ANA, 'GET', '/mcp-servers?project=alfa')
    assert.ok(!JSON.stringify(listed.body).includes('chave-alfa'), 'a credencial continua mascarada')
    // ⛔ O membro sabe que há chave, não o fim dela (a configuração é de quem administra).
    assert.deepStrictEqual(listed.body.result[0].secret, { configured: true })
    assert.strictEqual((await call(ANA, 'PUT', '/mcp-servers/alfa.n8n', { name: 'x' })).status, 404, 'membro não edita')
    assert.strictEqual((await call(ANA, 'GET', '/mcp-servers/alfa.n8n/tools')).status, 404)

    assert.strictEqual((await call(ADMIN, 'PUT', '/mcp-servers/alfa.n8n', { name: 'n8n do Alfa' })).status, 200)
    assert.strictEqual((await call(ADMIN, 'PUT', '/mcp-servers/alfa.n8n', { projectId: 'beta' })).status, 422, 'beta já tem n8n')

    // O agente: `mcp:n8n/…` resolve no projeto DELE; global não tem n8n; mudar o agente de projeto revalida.
    const detail = (await call(ADMIN, 'GET', `/agents/${CLAUDE_TEST_AGENT.id}`)).body.result
    const body = { ...detail, providers: detail.providers.map((target: { id: string; models: string[] }) => ({ provider: target.id, models: target.models })) }
    const save = (change: object) => call(ADMIN, 'PUT', `/agents/${CLAUDE_TEST_AGENT.id}`, { ...body, ...change })
    assert.strictEqual((await save({ projectId: 'alfa', allowedTools: ['mcp:n8n/*', 'mcp:pw/*'] })).status, 200)
    assert.strictEqual((await save({ projectId: 'beta', allowedTools: ['mcp:n8n/*'] })).status, 200, 'beta tem o seu n8n')
    const global = await save({ projectId: null, allowedTools: ['mcp:n8n/*'] })
    assert.strictEqual(global.status, 422, 'agente global não usa MCP de projeto')
    assert.ok((global.body.details as Array<{ message: string }>).some((issue) => /unknown MCP server: n8n/.test(issue.message)))
    assert.strictEqual((await save({ projectId: 'alfa', allowedTools: ['mcp:n8n/*', 'mcp:pw/*'] })).status, 200)
    // ⛔ Mover o MCP global para beta deixaria o agente de alfa sem ele: 409, dizendo quem.
    const stranded = await call(ADMIN, 'PUT', '/mcp-servers/pw', { projectId: 'beta' })
    assert.deepStrictEqual([stranded.status, stranded.body.code], [409, 'mcp_server_in_use'])
    assert.ok(JSON.stringify(stranded.body).includes('alfa'))
    assert.strictEqual((await save({ allowedTools: [], projectId: detail.projectId ?? null })).status, 200)

    assert.strictEqual((await call(ADMIN, 'DELETE', '/mcp-servers/beta.n8n')).status, 200)
    assert.deepStrictEqual(await keys(ADMIN), ['alfa.n8n', 'pw'])
  })

  it('🌿 repositórios: o admin do projeto cria o git local e remove; o clone é só https e fora da rede interna; o membro só lê', async () => {
    assert.strictEqual((await call(ADMIN, 'POST', '/projects', { id: 'repos', name: 'Repos' })).status, 201)
    const members = [
      { userId: 'u_root', role: 'admin' },
      { userId: 'u_bia', role: 'admin' },
      { userId: 'u_ana', role: 'member' },
    ]
    // ⛔ Fazer alguém admin é só na tela: pelo token, 403; a preparação vai direto ao serviço.
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/repos/members', { members })).status, 403)
    projects.setMembers('repos', members as Array<{ userId: string; role: 'admin' | 'member' }>, 'teste')
    const add = (as: string, body: object) => call(as, 'POST', '/projects/repos/repositories', body)
    const issue = (response: { status: number; body: { details?: Array<{ field: string }> } }) => [response.status, response.body.details?.[0]?.field]

    // Git local: sem remoto. A branch é a base desta instalação; o primeiro commit leva o nome dela.
    const local = await add(BIA, { name: 'notas' })
    assert.deepStrictEqual([local.status, local.body.result], [201, { name: 'notas', branch: 'develop', worktrees: [] }])
    const folder = join(folders, 'repos', 'repositories', 'notas')
    assert.strictEqual(execFileSync('git', ['-C', folder, 'log', '-1', '--format=%an'], { encoding: 'utf8' }).trim(), 'gateway de teste')
    assert.strictEqual(execFileSync('git', ['-C', folder, 'remote'], { encoding: 'utf8' }).trim(), '')
    assert.strictEqual((await add(BIA, { name: 'rascunho', branch: 'trunk' })).body.result.branch, 'trunk')
    assert.deepStrictEqual(issue(await add(BIA, {})), [422, 'name'], 'o git local precisa de nome')
    assert.deepStrictEqual(issue(await add(BIA, { name: 'notas' })), [422, 'name'], 'já existe')
    assert.deepStrictEqual(issue(await add(BIA, { name: '_worktrees' })), [422, 'name'], 'reservado')
    assert.deepStrictEqual(issue(await add(BIA, { name: 'x', account: 'gh' })), [422, 'account'], 'a conta é só do clone')

    // ⛔ O clone: só https, nunca a própria máquina, e a conta tem de ser do git deste projeto. Nada disso chega à rede.
    assert.deepStrictEqual(issue(await add(BIA, { url: 'http://github.com/a/b.git' })), [422, 'url'])
    assert.deepStrictEqual(issue(await add(BIA, { url: 'https://token@github.com/a/b.git' })), [422, 'url'])
    assert.deepStrictEqual(issue(await add(BIA, { url: 'https://127.0.0.1/a/b.git' })), [422, 'url'])
    assert.deepStrictEqual(issue(await add(BIA, { url: 'https://169.254.169.254/a/b.git' })), [422, 'url'])
    assert.deepStrictEqual(issue(await add(BIA, { url: 'https://github.com/a/b.git', account: 'nao-existe' })), [422, 'account'])
    const broken = await add(BIA, { url: 'https://github.com/a/b.git', account: 'sem-segredo' })
    assert.deepStrictEqual(issue(broken), [422, 'account'])
    assert.match(JSON.stringify(broken.body.details), /o segredo não abre/)

    // O membro abre conversa neles (lê a lista); criar e remover são de quem administra o projeto.
    const listed = await call(ANA, 'GET', '/projects/repos/repositories')
    assert.deepStrictEqual(
      (listed.body.result as Array<{ name: string }>).map((item) => item.name),
      ['notas', 'rascunho'],
    )
    assert.strictEqual((await add(ANA, { name: 'da-ana' })).status, 404)
    assert.strictEqual((await call(ANA, 'DELETE', '/projects/repos/repositories/notas')).status, 404)
    assert.strictEqual((await call(BIA, 'POST', '/projects/fantasma/repositories', { name: 'x' })).status, 404)

    // ⛔ Remover: nunca no meio de um turno; depois a pasta some. O nome é só o da pasta.
    inTurn.add('repos/notas')
    const busy = await call(BIA, 'DELETE', '/projects/repos/repositories/notas')
    assert.deepStrictEqual([busy.status, busy.body.code], [409, 'repository_busy'])
    assert.ok(existsSync(folder))
    inTurn.clear()
    const removed = await call(BIA, 'DELETE', '/projects/repos/repositories/notas')
    assert.deepStrictEqual([removed.status, removed.body.result], [200, { kept: [] }])
    assert.ok(!existsSync(folder))
    assert.strictEqual((await call(BIA, 'DELETE', '/projects/repos/repositories/notas')).status, 404)
    assert.strictEqual((await call(BIA, 'DELETE', '/projects/repos/repositories/..%2Fnotas')).status, 422)
    assert.ok(existsSync(join(folders, 'repos', 'repositories', 'rascunho')))
  })

  it('⛔ repositórios: o admin do gateway que não é do projeto não cria nem remove (para entrar, põe-se nos membros)', async () => {
    assert.strictEqual((await call(ADMIN, 'POST', '/projects', { id: 'alheio', name: 'Alheio' })).status, 201)
    projects.setMembers('alheio', [{ userId: 'u_bia', role: 'admin' }], 'teste')
    assert.strictEqual((await call(BIA, 'POST', '/projects/alheio/repositories', { name: 'da-bia' })).status, 201)
    const folder = join(folders, 'alheio', 'repositories')

    assert.strictEqual((await call(ADMIN, 'POST', '/projects/alheio/repositories', { name: 'do-root' })).status, 404)
    assert.ok(!existsSync(join(folder, 'do-root')))
    assert.strictEqual((await call(ADMIN, 'DELETE', '/projects/alheio/repositories/da-bia')).status, 404)
    assert.ok(existsSync(join(folder, 'da-bia')))

    // O resgate continua: ele lê os membros e, NA TELA, põe-se como admin (pelo token é 403); como membro admin passa a mexer.
    assert.strictEqual((await call(ADMIN, 'GET', '/projects/alheio/members')).status, 200)
    const members = [
      { userId: 'u_bia', role: 'admin' as const },
      { userId: 'u_root', role: 'admin' as const },
    ]
    assert.strictEqual((await call(ADMIN, 'PUT', '/projects/alheio/members', { members })).status, 403)
    projects.setMembers('alheio', members, 'teste')
    assert.strictEqual((await call(ADMIN, 'DELETE', '/projects/alheio/repositories/da-bia')).status, 200)
  })
})
