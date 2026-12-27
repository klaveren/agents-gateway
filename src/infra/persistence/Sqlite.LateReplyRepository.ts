import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ILateReply } from '@domain/models/LateReply.Model'
import { ILateReplyRepository } from '@domain/ports/LateReplyRepository.Port'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS late_replies (
    id          TEXT    NOT NULL PRIMARY KEY,
    session_id  TEXT    NOT NULL,
    text        TEXT    NOT NULL,
    created_at  TEXT    NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    next_at     TEXT    NOT NULL
  );
`

/** As respostas guardadas, no mesmo arquivo das conversas (uma conexão a mais; a tabela é só dela). A entregue sai. */
export class SqliteLateReplyRepository implements ILateReplyRepository {
  private readonly db: DatabaseSync

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
  }

  insert(reply: ILateReply): void {
    this.db
      .prepare('INSERT INTO late_replies (id, session_id, text, created_at, attempts, next_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(reply.id, reply.sessionId, reply.text, reply.createdAt.toISOString(), reply.attempts, reply.nextAt.toISOString())
  }

  listDue(now: Date): ILateReply[] {
    const rows = this.db.prepare('SELECT * FROM late_replies WHERE next_at <= ? ORDER BY created_at, rowid').all(now.toISOString()) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      text: String(row.text),
      createdAt: new Date(String(row.created_at)),
      attempts: Number(row.attempts),
      nextAt: new Date(String(row.next_at)),
    }))
  }

  postpone(id: string, attempts: number, nextAt: Date): void {
    this.db.prepare('UPDATE late_replies SET attempts = ?, next_at = ? WHERE id = ?').run(attempts, nextAt.toISOString(), id)
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM late_replies WHERE id = ?').run(id)
  }
}
