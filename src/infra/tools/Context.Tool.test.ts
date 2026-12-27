import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { clientMetadata } from '@domain/Session.Metadata'
import { MAIN_CHECKOUT, placedMetadata, PROJECT_ROOT, switchContextTool } from './Context.Tool'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  })

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'a')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'a')
}

describe('switch_context (o contexto da própria conversa)', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gw-ctx-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gw-ctx-fora-')))
  const app = join(project, 'repositories', 'app')
  const lib = join(project, 'repositories', 'lib')
  before(() => {
    initRepo(app)
    initRepo(lib)
    git(app, 'worktree', 'add', '-q', '-b', 'feat-x', join(app, '_worktrees', 'x'))
    git(app, 'worktree', 'add', '-q', '-b', 'fora', join(outside, 'wt-fora'))
    git(app, 'branch', 'solto')
  })
  after(() => {
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  function setup(metadata: Record<string, unknown> = { project: 'alfa', repository: 'app' }, denied: readonly string[] = []) {
    const sessions: Record<string, Record<string, unknown> | undefined> = { s1: metadata }
    const tool = switchContextTool({
      metadataOf: (id) => sessions[id],
      place: (id, repository, worktree) => void (sessions[id] = placedMetadata(sessions[id], repository, worktree)),
      projectDir: () => project,
      repositoryAllowed: (_session, _project, repository) => !denied.includes(repository),
    })
    const context: IExecutionContext = {
      sessionId: 's1',
      agentId: 'dev',
      projectId: 'alfa',
      ...(typeof metadata.repository === 'string'
        ? { workFolder: { dir: join(project, 'repositories', metadata.repository), projectDir: project, repository: metadata.repository } }
        : {}),
    }
    return { tool, sessions, context }
  }

  it('worktree pelo nome: grava na conversa e o contexto do turno já aponta para ela', async () => {
    const { tool, sessions, context } = setup()
    const out = await tool.execute({ worktree: 'x' }, context)
    assert.strictEqual(out.status, 'success', String(out.result))
    assert.match(String(out.result), /worktree x of app.*branch feat-x/)
    assert.strictEqual(sessions.s1?.worktree, 'x')
    assert.strictEqual(sessions.s1?.contextOrigin, undefined, 'começou num repositório: sem origem na raiz')
    assert.strictEqual(context.workFolder?.dir, join(app, '_worktrees', 'x'))
    assert.ok(context.workFolder?.worktreeGitDir)
  })

  it('na raiz de um projeto com um repositório só, a worktree basta', async () => {
    const single = realpathSync(mkdtempSync(join(tmpdir(), 'gw-ctx-um-')))
    try {
      const only = join(single, 'repositories', 'unico')
      initRepo(only)
      git(only, 'worktree', 'add', '-q', '-b', 'feat-y', join(only, '_worktrees', 'y'))
      let placed: unknown
      const tool = switchContextTool({
        metadataOf: () => ({ project: 'alfa' }),
        place: (_id, repository, worktree) => void (placed = [repository, worktree]),
        projectDir: () => single,
      })
      const out = await tool.execute({ worktree: 'y' }, { sessionId: 's1', agentId: 'dev', projectId: 'alfa' })
      assert.strictEqual(out.status, 'success', String(out.result))
      assert.deepStrictEqual(placed, ['unico', 'y'])
    } finally {
      rmSync(single, { recursive: true, force: true })
    }
  })

  it('pelo branch: vai à worktree que está nele; o do checkout principal volta a ele; branch sem worktree recusa', async () => {
    const { tool, sessions, context } = setup()
    assert.strictEqual((await tool.execute({ branch: 'feat-x' }, context)).status, 'success')
    assert.strictEqual(sessions.s1?.worktree, 'x')
    assert.strictEqual((await tool.execute({ branch: 'main' }, context)).status, 'success')
    assert.strictEqual(sessions.s1?.worktree, undefined)
    const loose = await tool.execute({ branch: 'solto' }, context)
    assert.strictEqual(loose.status, 'error')
    assert.match(String(loose.result), /no worktree of app is on branch solto/)
    assert.strictEqual(context.workFolder?.dir, app)
  })

  it('⛔ a regra `repository` do agente vale na troca: repositório negado recusa e a conversa fica onde estava', async () => {
    const { tool, sessions, context } = setup({ project: 'alfa', repository: 'app' }, ['lib'])
    const out = await tool.execute({ repository: 'lib' }, context)
    assert.strictEqual(out.status, 'error')
    assert.match(String(out.result), /not allowed in repository lib/)
    assert.strictEqual(sessions.s1?.repository, 'app')
    assert.strictEqual(context.workFolder?.dir, app)
  })

  it('outro repositório: vai ao checkout principal dele; @main sai da worktree', async () => {
    const { tool, sessions, context } = setup({ project: 'alfa', repository: 'app', worktree: 'x' })
    assert.strictEqual((await tool.execute({ repository: 'lib' }, context)).status, 'success')
    assert.deepStrictEqual([sessions.s1?.repository, sessions.s1?.worktree], ['lib', undefined])
    assert.strictEqual(context.workFolder?.dir, lib)
    assert.strictEqual((await tool.execute({ repository: 'app', worktree: 'x' }, context)).status, 'success')
    assert.strictEqual((await tool.execute({ worktree: MAIN_CHECKOUT }, context)).status, 'success')
    assert.deepStrictEqual([sessions.s1?.repository, sessions.s1?.worktree], ['app', undefined])
  })

  it('começou na raiz: entra num repositório, marca a origem e volta com @project', async () => {
    const { tool, sessions, context } = setup({ project: 'alfa' })
    const bare = await tool.execute({ worktree: 'x' }, context)
    assert.strictEqual(bare.status, 'error')
    assert.match(String(bare.result), /pass repository/)
    assert.strictEqual((await tool.execute({ repository: 'app', worktree: 'x' }, context)).status, 'success')
    assert.strictEqual(sessions.s1?.contextOrigin, 'project')
    assert.strictEqual((await tool.execute({ repository: 'lib' }, context)).status, 'success')
    assert.strictEqual(sessions.s1?.contextOrigin, 'project', 'a origem fica nas trocas seguintes')
    const back = await tool.execute({ worktree: PROJECT_ROOT }, context)
    assert.strictEqual(back.status, 'success', String(back.result))
    assert.strictEqual(sessions.s1?.repository, undefined)
    assert.strictEqual(context.workFolder, undefined)
  })

  it('⛔ @project para quem começou num repositório: recusa', async () => {
    const { tool, sessions, context } = setup()
    assert.strictEqual((await tool.execute({ worktree: PROJECT_ROOT }, context)).status, 'error')
    assert.strictEqual(sessions.s1?.repository, 'app')
  })

  it('⛔ a origem não vem de quem abre a conversa (chave reservada)', () => {
    assert.deepStrictEqual(clientMetadata({ contextOrigin: 'project', x: 1 }, { admin: true, protectedKeys: [] }).metadata, { x: 1 })
  })

  it('sem argumento, lista repositórios, worktrees e branches, e marca o contexto atual', async () => {
    const { tool, context } = setup({ project: 'alfa', repository: 'app', worktree: 'x' })
    const out = String((await tool.execute({}, context)).result)
    assert.match(out, /- app \(@main \[main\]\)\n/)
    assert.match(out, / {2}- x \[feat-x\] ← this conversation/)
    assert.match(out, /- lib \(@main \[main\]\)/)
    assert.doesNotMatch(out, /@project/)
    assert.match(String((await setup({ project: 'alfa' }).tool.execute({}, context)).result), /- @project ← this conversation/)
  })

  it('⛔ worktree inexistente, fora do projeto, `..` ou repositório inválido: recusa e não mexe em nada', async () => {
    const cases: Array<Record<string, string>> = [
      { worktree: 'nao-existe' },
      { worktree: 'wt-fora' },
      { worktree: '../../x' },
      { repository: '../app' },
      { repository: '/etc' },
      { repository: 'nao-tem' },
    ]
    for (const args of cases) {
      const { tool, sessions, context } = setup()
      assert.strictEqual((await tool.execute(args, context)).status, 'error', JSON.stringify(args))
      assert.deepStrictEqual([sessions.s1?.repository, sessions.s1?.worktree], ['app', undefined], JSON.stringify(args))
      assert.strictEqual(context.workFolder?.dir, app, JSON.stringify(args))
    }
  })

  it('⛔ fora de conversa de projeto: recusa', async () => {
    assert.strictEqual((await setup().tool.execute({ worktree: 'x' }, { sessionId: 'sem-projeto', agentId: 'dev' })).status, 'error')
  })
})
