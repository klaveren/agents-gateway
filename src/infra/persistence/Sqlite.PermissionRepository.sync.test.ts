import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { SqlitePermissionRepository } from './Sqlite.PermissionRepository'

describe('SqlitePermissionRepository: o registro de decisões', () => {
  it('⚡ grava a linha para as outras conexões e devolve a gravação confirmada às regras', () => {
    const dir = mkdtempSync(join(tmpdir(), 'permissoes-'))
    try {
      const file = join(dir, 'p.db')
      const repository = new SqlitePermissionRepository(file)
      const db = (repository as unknown as { db: DatabaseSync }).db
      const synchronous = () => Number((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)
      const FULL = 2
      repository.logDecision({ at: new Date(), projectId: 'p1', category: 'terminal', subject: 'git status', allowed: true, layer: 'project' })
      assert.strictEqual(synchronous(), FULL)
      assert.strictEqual(new SqlitePermissionRepository(file).decisions('p1').length, 1)

      // A gravação que falha não deixa transação aberta nem o modo trocado.
      db.exec('DROP TABLE permission_decisions')
      assert.throws(() => repository.logDecision({ at: new Date(), projectId: 'p1', category: 'terminal', subject: 'x', allowed: true, layer: 'project' }))
      assert.strictEqual(synchronous(), FULL)
      repository.saveProjectRules('p1', [], 'ana')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
