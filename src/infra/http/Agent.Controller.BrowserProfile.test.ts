import assert from 'node:assert'
import { describe, it } from 'node:test'
import { Request, Response } from 'express'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { SessionNotFoundError } from '@domain/errors/Domain.Error'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { withCaller } from '@infra/mcp/Caller.Identity'
import { browserProfiles } from '@infra/mcp/BrowserProfiles.Service'
import { NullSettingsRepository } from '@infra/persistence/Null.SettingsRepository'
import { SqliteConversationRepository } from '@infra/persistence/Sqlite.ConversationRepository'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { GOOGLE_TEST_AGENT, testAgentCatalog } from '../../testing/Agents.Fixture'
import { AgentController } from './Agent.Controller'

/** 🙋 PUT /sessions/:id/browser-profile: só a pessoa dona, pela tela, escolhe o perfil de login da conversa. */
describe('AgentController — perfil de login do navegador por conversa', () => {
  const ALICE = { token: 'good-alice', id: 'alice', email: 'alice@x.test' }
  const BOB = { token: 'good-bob', id: 'bob', email: 'bob@x.test' }
  const AGENT = `perfil-${process.pid}`
  const live: Record<string, { agentId: string; status: string; metadata: Record<string, unknown> }> = {
    p1: { agentId: AGENT, status: 'idle', metadata: { owner: { id: 'alice', email: 'alice@x.test' } } },
    p2: { agentId: AGENT, status: 'idle', metadata: { owner: { id: 'alice', email: 'alice@x.test' } } },
  }
  const provider = {
    describe: (id: string) => {
      if (!live[id]) throw new SessionNotFoundError(id)
      return { id, ...live[id] }
    },
    list: () => [],
  } as unknown as IAgentProvider
  const conversations = new SqliteConversationRepository(':memory:')
  const agents = testAgentCatalog()
  Object.assign(agents, { get: (id: string) => (id === AGENT ? { ...GOOGLE_TEST_AGENT, id: AGENT, browser: { keepLogin: true } } : undefined) })
  const controller = new AgentController({
    agents,
    catalog: { mcpUrl: '', mcpConnected: false, mcp: { list: () => [] }, list: async () => [] } as unknown as ToolCatalog,
    createSession: new CreateSessionUseCase(provider),
    sendMessage: new SendMessageUseCase(provider, conversations),
    cancelSession: new CancelSessionUseCase(provider),
    reconfigureSession: new ReconfigureSessionUseCase(provider),
    deleteSession: new DeleteSessionUseCase(provider),
    getSession: new GetSessionUseCase(provider),
    listSessions: new ListSessionsUseCase(provider),
    proof: { prove: async (token) => token.startsWith('good-') },
    settings: new NullSettingsRepository(),
    conversations,
  })

  const call = async (who: typeof ALICE, route: 'setBrowserProfile' | 'browserProfilesOfSession', id: string, body: unknown = {}, screen = true) => {
    const out = { status: 200, body: undefined as { ok?: boolean; code?: string; result?: { current?: string; profiles?: { name: string; holder?: string }[] } } | undefined }
    const res = {
      locals: screen ? { viaSessionCookie: true } : {},
      status(code: number) {
        out.status = code
        return this
      },
      json(data: typeof out.body) {
        out.body = data
        return this
      },
      setHeader: () => undefined,
    } as unknown as Response
    await withCaller(who, () => controller[route]({ params: { id }, body, headers: {}, query: {} } as unknown as Request, res))
    return out
  }

  it('o dono escolhe pela tela; novo nome cria o perfil e a lista o mostra', async () => {
    const put = await call(ALICE, 'setBrowserProfile', 'p1', { profile: 'Reservas' })
    assert.equal(put.status, 200)
    assert.equal(put.body?.result?.current, 'reservas')
    assert.equal(browserProfiles().chosen('p1'), 'reservas')
    const list = await call(ALICE, 'browserProfilesOfSession', 'p1')
    assert.equal(list.body?.result?.current, 'reservas')
    assert.deepEqual(
      list.body?.result?.profiles?.map((p) => p.name),
      ['principal', 'reservas'],
    )
  })

  it('⛔ token de integração (fora da tela) recebe 403; quem não é dono, 404; nada muda', async () => {
    assert.equal((await call(ALICE, 'setBrowserProfile', 'p1', { profile: 'outro' }, false)).status, 403)
    assert.equal((await call(BOB, 'setBrowserProfile', 'p1', { profile: 'outro' })).status, 404)
    assert.equal(browserProfiles().chosen('p1'), 'reservas')
  })

  it('⛔ com o navegador da conversa aberto, recusa (409); o mesmo perfil em outra conversa é busy, outro perfil abre junto', async () => {
    const held = browserProfiles().acquire('p1', '/t/p1', { agentId: AGENT, keepLogin: true })
    assert.equal((await call(ALICE, 'setBrowserProfile', 'p1', { profile: 'principal' })).status, 409)
    assert.equal(browserProfiles().chosen('p1'), 'reservas')
    await call(ALICE, 'setBrowserProfile', 'p2', { profile: 'reservas' })
    assert.throws(() => browserProfiles().acquire('p2', '/t/p2', { agentId: AGENT, keepLogin: true }))
    await call(ALICE, 'setBrowserProfile', 'p2', { profile: 'principal' })
    const other = browserProfiles().acquire('p2', '/t/p2', { agentId: AGENT, keepLogin: true })
    assert.notEqual(other.userDataDir, held.userDataDir)
    assert.equal(browserProfiles().remove(AGENT, undefined, 'reservas'), false)
    other.release()
    held.release()
    assert.equal(browserProfiles().remove(AGENT, undefined, 'reservas'), true)
    browserProfiles().clear(AGENT, null)
  })

  it('o agente não tem caminho para trocar: nome inválido é 422', async () => {
    assert.equal((await call(ALICE, 'setBrowserProfile', 'p1', { profile: '***' })).status, 422)
  })
})
