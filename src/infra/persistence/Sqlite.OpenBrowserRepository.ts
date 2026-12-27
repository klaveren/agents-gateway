import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { IOpenBrowserRepository } from '@domain/ports/OpenBrowserRepository.Port'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS open_browsers (
    session_id  TEXT NOT NULL PRIMARY KEY,
    opened_at   TEXT NOT NULL
  );
`

/** As conversas com navegador aberto, no mesmo arquivo das conversas (uma conexão a mais; a tabela é só dela). */
export class SqliteOpenBrowserRepository implements IOpenBrowserRepository {
  private readonly db: DatabaseSync

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
  }

  add(sessionId: string, openedAt: Date): void {
    this.db.prepare('INSERT OR REPLACE INTO open_browsers (session_id, opened_at) VALUES (?, ?)').run(sessionId, openedAt.toISOString())
  }

  remove(sessionId: string): void {
    this.db.prepare('DELETE FROM open_browsers WHERE session_id = ?').run(sessionId)
  }

  list(): string[] {
    return (this.db.prepare('SELECT session_id FROM open_browsers ORDER BY opened_at').all() as Array<Record<string, unknown>>).map((row) => String(row.session_id))
  }
}
