import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Request, Response } from 'express'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY } from '@domain/Session.Metadata'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { SessionNotFoundError } from '@domain/errors/Domain.Error'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { withCaller } from '@infra/mcp/Caller.Identity'
import { NullSettingsRepository } from '@infra/persistence/Null.SettingsRepository'
import { SqliteConversationRepository } from '@infra/persistence/Sqlite.ConversationRepository'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { AgentController } from './Agent.Controller'
import { testAgentCatalog } from '../../testing/Agents.Fixture'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  })

interface IBody {
  ok: boolean
  code?: string
  result?: any // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** O seletor de pasta do editor: só as worktrees que o git lista para o repositório da conversa. */
describe('AgentController — pastas do editor (worktrees)', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gw-ef-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gw-ef-out-')))
  const repo = join(project, 'repositories', 'app')
  const other = join(project, 'repositories', 'irmao')
  const ALICE = { token: 'good-alice', id: 'alice', email: 'alice@x.test', account: 'acc-1' }

  before(() => {
    for (const dir of [repo, other]) {
      mkdirSync(dir, { recursive: true })
      git(dir, 'init', '-q', '-b', 'main')
      writeFileSync(join(dir, 'a.txt'), dir === repo ? 'principal' : 'irmao')
      git(dir, 'add', '.')
      git(dir, 'commit', '-q', '-m', 'a')
    }
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', join(project, '_worktrees', 'x'))
    writeFileSync(join(project, '_worktrees', 'x', 'a.txt'), 'da worktree')
    writeFileSync(join(outside, 'segredo.txt'), 'fora')
  })
  after(() => {
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  const build = async () => {
    const conversations = new SqliteConversationRepository(':memory:')
    await conversations.saveSession({
      id: 'c1',
      agentId: 'pesquisa-teste',
      provider: 'claude',
      model: 'm',
      mode: 'chat',
      turns: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      usage: { inputTokens: 0, outputTokens: 0 },
      metadata: { owner: { id: 'alice', email: 'alice@x.test', account: 'acc-1' }, [PROJECT_METADATA_KEY]: 'p1', [REPOSITORY_METADATA_KEY]: 'app' },
    })
    const provider = {
      createSession: async () => ({ id: 'x', provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }),
      sendMessage: async function* () {},
      cancel: async () => {},
      dispose: async () => {},
      describe: (id: string) => {
        throw new SessionNotFoundError(id)
      },
      reconfigure: () => {
        throw new Error('not used')
      },
      list: () => [],
    } as unknown as IAgentProvider
    const catalog = {
      mcpUrl: '',
      mcpConnected: false,
      mcpEndpoint: async () => undefined,
      list: async () => [],
      invoke: async () => ({ status: 'success', result: '' }),
    } as unknown as ToolCatalog
    return new AgentController({
      agents: testAgentCatalog(),
      catalog,
      createSession: new CreateSessionUseCase(provider),
      sendMessage: new SendMessageUseCase(provider, conversations),
      cancelSession: new CancelSessionUseCase(provider),
      reconfigureSession: new ReconfigureSessionUseCase(provider),
      deleteSession: new DeleteSessionUseCase(provider),
      getSession: new GetSessionUseCase(provider),
      listSessions: new ListSessionsUseCase(provider),
      proof: { prove: async (token: string) => token.startsWith('good-') },
      settings: new NullSettingsRepository(),
      conversations,
      projects: { exists: () => true, canUse: () => true, isMember: () => true, folderOf: () => project, roleOf: () => 'admin' } as never,
    })
  }

  const request = (query: Record<string, unknown> = {}, body: unknown = {}) => ({ params: { id: 'c1' }, query, body, headers: {} }) as unknown as Request
  const call = async (run: (res: Response) => Promise<void>) => {
    const out = { status: 200, body: undefined as IBody | undefined }
    const res = {
      status(code: number) {
        out.status = code
        return this
      },
      json(data: IBody) {
        out.body = data
        return this
      },
    } as unknown as Response
    await withCaller(ALICE, () => run(res))
    return out
  }

  it('lista o checkout principal e cada worktree, marcando a da conversa', async () => {
    const controller = await build()
    const out = await call((res) => controller.editorFolders(request(), res))
    assert.deepStrictEqual(
      out.body?.result.folders.map((f: { id: string; branch?: string; current: boolean }) => [f.id, f.branch, f.current]),
      [
        ['@main', 'main', true],
        ['x', 'feat/x', false],
      ],
    )
    assert.ok(!JSON.stringify(out.body).includes(project), 'sem caminho absoluto')
  })

  it('os arquivos vêm da worktree escolhida, e do principal por padrão', async () => {
    const controller = await build()
    const main = await call((res) => controller.files(request({ path: 'a.txt' }), res))
    assert.strictEqual(main.body?.result.content, 'principal')
    const wt = await call((res) => controller.files(request({ folder: 'x', path: 'a.txt' }), res))
    assert.strictEqual(wt.body?.result.content, 'da worktree')
    const back = await call((res) => controller.files(request({ folder: '@main', path: 'a.txt' }), res))
    assert.strictEqual(back.body?.result.content, 'principal')
  })

  it('o estado do git e a gravação valem na worktree', async () => {
    const controller = await build()
    const scm = await call((res) => controller.scm(request({ folder: 'x' }), res))
    assert.strictEqual(scm.body?.result.branch, 'feat/x')
    const saved = await call((res) => controller.saveFile(request({ folder: 'x' }, { path: 'novo.txt', content: 'oi' }), res))
    assert.strictEqual(saved.status, 200)
    assert.strictEqual(readFileSync(join(project, '_worktrees', 'x', 'novo.txt'), 'utf8'), 'oi')
  })

  it('⛔ recusa pasta que o git não lista: travessia, repositório irmão, caminho absoluto', async () => {
    const controller = await build()
    for (const folder of ['../irmao', '../../repositories/irmao', other, outside, '/etc', 'irmao', '..', 'x/../../irmao', '@outro']) {
      for (const run of [
        (res: Response) => controller.files(request({ folder, path: 'a.txt' }), res),
        (res: Response) => controller.scm(request({ folder }), res),
        (res: Response) => controller.search(request({ folder, q: 'irmao' }), res),
        (res: Response) => controller.lint(request({ folder, path: 'a.txt' }), res),
        (res: Response) => controller.saveFile(request({ folder }, { path: 'x.txt', content: 'x' }), res),
      ]) {
        const out = await call(run)
        assert.strictEqual(out.body?.ok, false, folder)
        assert.ok(out.status === 404 || out.status === 422, `${folder}: ${out.status}`)
      }
    }
    assert.throws(() => readFileSync(join(other, 'x.txt')))
  })
})
