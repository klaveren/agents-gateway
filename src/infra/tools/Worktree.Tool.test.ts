import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { MAIN_CHECKOUT, switchWorktreeTool } from './Worktree.Tool'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  })

describe('switch_worktree (a worktree da própria conversa)', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gw-swt-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gw-swt-fora-')))
  const repo = join(project, 'repositories', 'app')
  before(() => {
    mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'a')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'a')
    git(repo, 'worktree', 'add', '-q', '-b', 'feat-x', join(repo, '_worktrees', 'x'))
    git(repo, 'worktree', 'add', '-q', '-b', 'fora', join(outside, 'wt-fora'))
  })
  after(() => {
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  function setup(metadata: Record<string, unknown> | undefined = { project: 'alfa', repository: 'app' }) {
    const sessions: Record<string, Record<string, unknown> | undefined> = { s1: metadata }
    const tool = switchWorktreeTool({
      metadataOf: (id) => sessions[id],
      place: (id, repository, worktree) => {
        const { worktree: _old, ...rest } = sessions[id] ?? {}
        sessions[id] = { ...rest, repository, ...(worktree ? { worktree } : {}) }
      },
      projectDir: () => project,
    })
    const context: IExecutionContext = { sessionId: 's1', agentId: 'dev', projectId: 'alfa', workFolder: { dir: repo, projectDir: project, repository: 'app' } }
    return { tool, sessions, context }
  }

  it('troca para a worktree: grava na conversa e o contexto do turno já aponta para ela', async () => {
    const { tool, sessions, context } = setup()
    const out = await tool.execute({ worktree: 'x' }, context)
    assert.strictEqual(out.status, 'success', String(out.result))
    assert.match(String(out.result), /worktree x.*branch feat-x/)
    assert.strictEqual(sessions.s1?.worktree, 'x')
    assert.strictEqual(context.workFolder?.dir, join(repo, '_worktrees', 'x'))
    assert.strictEqual(context.workFolder?.projectDir, project)
    assert.ok(context.workFolder?.worktreeGitDir)
  })

  it('pelo branch também; @main volta ao checkout principal e tira a worktree', async () => {
    const { tool, sessions, context } = setup()
    assert.strictEqual((await tool.execute({ worktree: 'feat-x' }, context)).status, 'success')
    assert.strictEqual(sessions.s1?.worktree, 'x')
    const back = await tool.execute({ worktree: MAIN_CHECKOUT }, context)
    assert.strictEqual(back.status, 'success', String(back.result))
    assert.strictEqual(sessions.s1?.worktree, undefined)
    assert.strictEqual(sessions.s1?.repository, 'app')
    assert.strictEqual(context.workFolder?.dir, repo)
  })

  it('sem worktree, lista as do repositório e marca a da conversa', async () => {
    const { tool, context } = setup({ project: 'alfa', repository: 'app', worktree: 'x' })
    const out = await tool.execute({}, context)
    assert.strictEqual(out.status, 'success')
    assert.match(String(out.result), /- x \[feat-x\] \(this conversation\)/)
    assert.doesNotMatch(String(out.result), /@main \(this conversation\)/)
  })

  it('⛔ worktree que não existe, fora do projeto, ou nome com ..: recusa e não mexe em nada', async () => {
    for (const worktree of ['nao-existe', 'wt-fora', '../../x']) {
      const { tool, sessions, context } = setup()
      const out = await tool.execute({ worktree }, context)
      assert.strictEqual(out.status, 'error', worktree)
      assert.strictEqual(sessions.s1?.worktree, undefined, worktree)
      assert.strictEqual(context.workFolder?.dir, repo, worktree)
    }
  })

  it('⛔ repositório fora de repositories/ ou caminho: recusa', async () => {
    const { tool, context } = setup()
    for (const repository of ['../app', '/etc', 'nao-tem']) assert.strictEqual((await tool.execute({ repository, worktree: 'x' }, context)).status, 'error', repository)
  })

  it('⛔ fora de conversa de projeto, ou conversa sem repositório e sem repository: recusa', async () => {
    assert.strictEqual((await setup().tool.execute({ worktree: 'x' }, { sessionId: 'sem-projeto', agentId: 'dev' })).status, 'error')
    const { tool, context } = setup({ project: 'alfa' })
    const out = await tool.execute({ worktree: 'x' }, context)
    assert.strictEqual(out.status, 'error')
    assert.match(String(out.result), /pass repository/)
    assert.strictEqual((await tool.execute({ repository: 'app', worktree: 'x' }, context)).status, 'success')
  })
})
