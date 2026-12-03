import assert from 'node:assert'
import { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { ProjectConnectionService } from '@application/ProjectConnection.Service'
import { makeAgentLocalLayers } from '@composition/factories/AgentLocalLayers.Factory'
import { makeAgents } from '@composition/factories/Agents.Factory'
import { makeResourceSecrets } from '@composition/factories/ResourceSecrets.Factory'
import { makeAuth } from '@composition/factories/Auth.Factory'
import { makeAuthController, makeController, makePermissionRequestsController, makeProjectsController, makeProvidersController } from '@composition/factories/Controller.Factory'
import { useConnectedProjects } from '@composition/factories/Projects.Factory'
import { AUTO_TOOLS } from '@domain/Auto.Tools'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgent } from '@domain/models/Agent.Model'
import { SqliteProjectConnectionRepository } from '@infra/persistence/Sqlite.ProjectConnectionRepository'
import { HttpServer } from './Http.Server'
import { ProjectConnectionsController } from './ProjectConnections.Controller'

const PASSWORD = 'frase longa o bastante'
const AUTO = AUTO_TOOLS[0]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TEnvelope = { ok: boolean; result?: any; code?: string; message?: string; details?: any }

/**
 * 🔌 A CAMADA LOCAL: no projeto conectado, o que veio da origem não muda; modelos, ferramentas, delegação e permissões
 * desta máquina — e o que veio de lá e não vale aqui — ficam numa camada por agente, que entra no agente que RODA e
 * nunca no que está gravado.
 */
describe('projeto conectado: variáveis secretas desta máquina (integração)', () => {
  let base: string
  let stop: () => void
  let admin = ''
  let jar = ''
  let csrf = ''

  const bearer = () => ({ 'X-Tool-Authorization': `Bearer ${admin}` })
  const origin = () => `http://${new URL(base).host}`
  const screen = () => ({ Cookie: jar, Origin: origin(), 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'X-CSRF': csrf })
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer()) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as TEnvelope }
  }
  const agent = (input: Partial<IAgent> & { id: string }) =>
    makeAgents().save(
      { name: input.id, providers: [{ provider: EProvider.CLAUDE, models: ['claude-sonnet-5'] }], systemPrompt: 'faça', modes: [EMode.AGENT], allowedTools: [], ...input },
      { rules: { knownTools: [], agentExists: () => true }, by: 'seed', creating: true },
    )
  const agentUpdate = () =>
    makeAgents().save(
      {
        name: 'sre',
        providers: [{ provider: EProvider.CLAUDE, models: ['claude-sonnet-5'] }],
        systemPrompt: 'faça de novo',
        modes: [EMode.AGENT],
        allowedTools: [],
        id: 'sre',
        projectId: 'logiccus',
      },
      { rules: { knownTools: [], agentExists: () => true }, by: 'seed', creating: false },
    )

  before(async () => {
    const repository = new SqliteProjectConnectionRepository(':memory:')
    const connections = new ProjectConnectionService({ repository, box: { seal: (plain: string) => plain, open: (box: string) => box }, layers: makeAgentLocalLayers() } as never)
    const u = undefined
    const server = new HttpServer(
      makeController(),
      makeAuthController(),
      makeProvidersController(),
      ...[u, u, u, u, u],
      makeProjectsController(),
      ...[u, u, u, u, u, u, u],
      makePermissionRequestsController(),
      u,
      u,
      u,
      new ProjectConnectionsController({ connections, layers: makeAgentLocalLayers(), proof: makeAuth().proof }),
    ).start(0)
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    server.unref()
    stop = () => {
      server.closeAllConnections()
      server.close()
      useConnectedProjects(() => undefined)
    }
    const setup = await call('POST', '/auth/setup', { code: makeAuth().accounts?.setupCode, email: 'root@x.test', name: 'Root', password: PASSWORD }, {})
    admin = setup.body.result.token
    const login = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gateway-Client': 'web', Origin: origin() },
      body: JSON.stringify({ email: 'root@x.test', password: PASSWORD }),
    })
    const cookies = login.headers.getSetCookie().map((line) => line.split(';')[0])
    jar = cookies.find((item) => item.startsWith('gw_session_')) ?? ''
    csrf = decodeURIComponent((cookies.find((item) => item.startsWith('gw_csrf_')) ?? '').split('=')[1] ?? '')
    // Delegar pede um alvo que RODA: provedor com chave (a de teste, no cofre em memória) e modelo ativo.
    assert.strictEqual((await call('PUT', '/providers/claude/key', { key: 'sk-ant-chave-de-teste-da-camada-local-0000' })).status, 200)
    for (const modelId of ['claude-sonnet-5', 'claude-haiku-5']) {
      await call('POST', '/providers/claude/models', { modelId })
      await call('PUT', '/providers/claude/models', { modelId, enabled: true })
    }
    for (const id of ['logiccus', 'outro']) assert.strictEqual((await call('POST', '/projects', { id, name: id })).status, 201)
    agent({ id: 'ajudante' })
    agent({ id: 'de-fora', projectId: 'outro' })
    agent({ id: 'ops', projectId: 'logiccus', allowedTools: ['agent:ajudante'] })
    agent({
      id: 'sre',
      projectId: 'logiccus',
      allowedTools: [`off:${AUTO}`],
      permissions: [{ category: 'terminal', pattern: 'git push *', decision: 'deny' }],
    })
    repository.insert(
      {
        projectId: 'logiccus',
        url: 'http://origem.test',
        remoteProjectId: 'logiccus',
        syncedVersion: 1,
        latestVersion: 1,
        state: 'ok',
        changes: [],
        skipped: [],
        secrets: [],
        modelMap: {},
        autoUpdate: true,
        createdAt: new Date(),
        createdBy: 'dev',
      },
      'agc_x',
    )
    // O que a origem declara (só os nomes): vem da sincronização.
    repository.update('logiccus', {
      secrets: [
        { kind: 'agent', id: 'sre', name: 'NEXTCLOUD_APP_PASSWORD', description: 'senha de app' },
        { kind: 'agent', id: 'sre', name: 'OUTRA_CHAVE' },
      ],
    })
    useConnectedProjects((projectId) => connections.get(projectId))
  })

  after(() => stop())

  const names = async () =>
    ((await call('GET', '/agents/sre/secrets')).body.result as Array<{ name: string; configured: boolean }>).map((item) => `${item.name}:${item.configured}`)

  it('lista: o que a origem declara e falta aqui aparece como não cadastrado; nunca o valor', async () => {
    assert.deepStrictEqual(await names(), ['NEXTCLOUD_APP_PASSWORD:false', 'OUTRA_CHAVE:false'])
  })

  it('request_secret no projeto conectado: pede, a tela aprova e o valor fica nesta máquina', async () => {
    const asked = await call('POST', '/secret-requests', { scope: 'agent', scopeId: 'sre', name: 'NEXTCLOUD_APP_PASSWORD', reason: 'abrir o Nextcloud' })
    assert.strictEqual(asked.status, 200, JSON.stringify(asked.body))
    const approved = await call(
      'POST',
      `/permission-requests/${asked.body.result.id}/approve`,
      { confirm: ['secret/agent/sre#NEXTCLOUD_APP_PASSWORD'], value: 'valor-so-desta-maquina' },
      screen(),
    )
    assert.strictEqual(approved.status, 200, JSON.stringify(approved.body))
    assert.deepStrictEqual(await names(), ['NEXTCLOUD_APP_PASSWORD:true', 'OUTRA_CHAVE:false'])
    assert.ok(!JSON.stringify(approved.body).includes('valor-so-desta-maquina'))
  })

  it('a atualização do catálogo não apaga nem troca o valor local', async () => {
    // Reaplica o agente como a sincronização faz (salvar por cima do que veio da origem).
    agentUpdate()
    assert.deepStrictEqual(await names(), ['NEXTCLOUD_APP_PASSWORD:true', 'OUTRA_CHAVE:false'])
  })

  it('o catálogo continua só leitura: o que muda o agente segue recusado', async () => {
    const project = await call('POST', '/projects/logiccus/permission-rules', { add: [{ category: 'network', pattern: '*.x.com', decision: 'deny' }], reason: 'x' })
    assert.deepStrictEqual([project.status, project.body.code], [409, 'project_read_only'])
  })

  it('o prompt diz o que falta nesta máquina', () => {
    const ambient = makeResourceSecrets().ambientFor('sre', [])
    assert.deepStrictEqual(ambient?.missing, [{ owner: 'agent', name: 'OUTRA_CHAVE' }])
    assert.deepStrictEqual(ambient?.agent, ['NEXTCLOUD_APP_PASSWORD'])
  })
})
