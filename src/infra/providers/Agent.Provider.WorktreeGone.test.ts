import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY, WORKTREE_METADATA_KEY } from '@domain/Session.Metadata'
import { projectWorkspace } from '@infra/adapters/support/Subscription.Workspace'
import { leaveGoneWorktree } from './Agent.Provider'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  })

describe('leaveGoneWorktree — a conversa cuja worktree foi removida', () => {
  const projectId = `wt-gone-${process.pid}`
  const repo = join(projectWorkspace(projectId), 'repositories', 'abc')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'a')
  git(repo, 'worktree', 'add', '-q', '-b', 'viva', join(repo, '_worktrees', 'viva'))
  git(repo, 'worktree', 'add', '-q', '-b', 'feita', join(repo, '_worktrees', 'feita'))
  git(repo, 'worktree', 'remove', join(repo, '_worktrees', 'feita'))
  const metadata = (worktree: string, repository = 'abc') => ({ [PROJECT_METADATA_KEY]: projectId, [REPOSITORY_METADATA_KEY]: repository, [WORKTREE_METADATA_KEY]: worktree })

  it('📁 worktree removida: a conversa passa ao checkout principal, com aviso ao agente e à pessoa', () => {
    const record = { metadata: metadata('feita') }
    const gone = leaveGoneWorktree(record, projectId)
    assert.ok(gone?.agent.includes('feita') && gone.person.includes('checkout principal'))
    assert.strictEqual(record.metadata[WORKTREE_METADATA_KEY], undefined)
    assert.strictEqual(record.metadata[REPOSITORY_METADATA_KEY], 'abc')
  })

  it('a worktree que existe fica como está', () => {
    const record = { metadata: metadata('viva') }
    assert.strictEqual(leaveGoneWorktree(record, projectId), undefined)
    assert.strictEqual(record.metadata[WORKTREE_METADATA_KEY], 'viva')
  })

  it('repositório que sumiu não vira checkout principal: segue o erro de antes', () => {
    const record = { metadata: metadata('feita', 'nao-existe') }
    assert.strictEqual(leaveGoneWorktree(record, projectId), undefined)
    assert.strictEqual(record.metadata[WORKTREE_METADATA_KEY], 'feita')
  })
})
