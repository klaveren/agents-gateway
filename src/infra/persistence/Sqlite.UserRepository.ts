import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ILoginSession } from '@domain/models/LoginSession.Model'
import { IStoredUser, TUserRole } from '@domain/models/User.Model'
import { IUserRepository, TUserPatch } from '@domain/ports/UserRepository.Port'

/**
 * ⚖️ `email` ÚNICO no banco, e não só na regra: dois cadastros simultâneos com o mesmo e-mail passariam
 * pela conferência da regra juntos; o índice é o que garante. `auth_secret` tem uma linha só (o
 * `CHECK`): é a chave que assina os tokens quando `AUTH_SECRET` não vem do ambiente.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id             TEXT    NOT NULL PRIMARY KEY,
    email          TEXT    NOT NULL UNIQUE,
    name           TEXT    NOT NULL,
    role           TEXT    NOT NULL,
    disabled       INTEGER NOT NULL DEFAULT 0,
    password_hash  TEXT    NOT NULL,
    created_at     TEXT    NOT NULL,
    updated_at     TEXT    NOT NULL,
    updated_by     TEXT,
    last_login_at  TEXT,
    session_version INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS revoked_sessions (
    sid         TEXT    NOT NULL PRIMARY KEY,
    expires_at  TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS login_sessions (
    sid           TEXT    NOT NULL PRIMARY KEY,
    user_id       TEXT    NOT NULL,
    ver           INTEGER NOT NULL,
    keep          INTEGER NOT NULL DEFAULT 0,
    device        TEXT    NOT NULL,
    created_at    TEXT    NOT NULL,
    last_used_at  TEXT    NOT NULL,
    expires_at    TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS login_sessions_user ON login_sessions (user_id);

  CREATE TABLE IF NOT EXISTS auth_secret (
    id      INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
    secret  TEXT    NOT NULL
  );
`

type TRow = Record<string, unknown>

const COLUMNS: Record<keyof TUserPatch, string> = {
  name: 'name',
  language: 'language',
  role: 'role',
  disabled: 'disabled',
  passwordHash: 'password_hash',
  lastLoginAt: 'last_login_at',
  updatedAt: 'updated_at',
  updatedBy: 'updated_by',
  sessionVersion: 'session_version',
}

export class SqliteUserRepository implements IUserRepository {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })

    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
    // Coluna nova: bancos de antes não a têm.
    if (!(this.db.prepare('PRAGMA table_info(users)').all() as TRow[]).some((column) => column.name === 'language')) this.db.exec('ALTER TABLE users ADD COLUMN language TEXT')
  }

  revokeSession(sid: string, until: Date): void {
    // As vencidas saem aqui: o token delas já não vale por si, a linha não guarda mais nada.
    this.db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(new Date().toISOString())
    this.db.prepare('INSERT OR REPLACE INTO revoked_sessions (sid, expires_at) VALUES (?, ?)').run(sid, until.toISOString())
  }

  sessionRevoked(sid: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM revoked_sessions WHERE sid = ?').get(sid)
  }

  saveSession(session: ILoginSession): void {
    // As vencidas saem aqui (pelo relógio de quem grava): a lista só mostra o que ainda vale.
    this.db.prepare('DELETE FROM login_sessions WHERE expires_at <= ?').run(session.lastUsedAt.toISOString())
    this.db
      .prepare(
        `INSERT OR REPLACE INTO login_sessions (sid, user_id, ver, keep, device, created_at, last_used_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.userId,
        session.ver,
        session.keep ? 1 : 0,
        session.device,
        session.createdAt.toISOString(),
        session.lastUsedAt.toISOString(),
        session.expiresAt.toISOString(),
      )
  }

  findSession(sid: string): ILoginSession | undefined {
    const row = this.db.prepare('SELECT * FROM login_sessions WHERE sid = ?').get(sid) as TRow | undefined
    return row ? toSession(row) : undefined
  }

  listSessions(userId: string, now: Date): ILoginSession[] {
    return (this.db.prepare('SELECT * FROM login_sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_used_at DESC, sid ASC').all(userId, now.toISOString()) as TRow[]).map(
      toSession,
    )
  }

  touchSession(sid: string, at: Date, minGapMs: number): void {
    // ⚖️ O `WHERE` faz a escrita só quando o último uso anotado já ficou para trás: no resto, nenhuma página muda.
    this.db.prepare('UPDATE login_sessions SET last_used_at = ? WHERE sid = ? AND last_used_at < ?').run(at.toISOString(), sid, new Date(at.getTime() - minGapMs).toISOString())
  }

  deleteSession(sid: string): void {
    this.db.prepare('DELETE FROM login_sessions WHERE sid = ?').run(sid)
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as TRow).n)
  }

  list(): IStoredUser[] {
    return (this.db.prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC').all() as TRow[]).map(toUser)
  }

  findById(id: string): IStoredUser | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as TRow | undefined
    return row ? toUser(row) : undefined
  }

  findByEmail(email: string): IStoredUser | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as TRow | undefined
    return row ? toUser(row) : undefined
  }

  insert(user: IStoredUser): void {
    this.db
      .prepare(
        `INSERT INTO users (id, email, name, role, disabled, password_hash, created_at, updated_at, updated_by, last_login_at, session_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        user.email,
        user.name,
        user.role,
        user.disabled ? 1 : 0,
        user.passwordHash,
        user.createdAt.toISOString(),
        user.updatedAt.toISOString(),
        user.updatedBy ?? null,
        user.lastLoginAt?.toISOString() ?? null,
        user.sessionVersion,
      )
  }

  update(id: string, patch: TUserPatch): IStoredUser | undefined {
    // As colunas vêm de um mapa FIXO, nunca da entrada: só os valores viram parâmetro.
    const entries = Object.entries(patch).filter(([key, value]) => value !== undefined && key in COLUMNS) as Array<[keyof TUserPatch, unknown]>
    if (entries.length) {
      const sql = entries.map(([key]) => `${COLUMNS[key]} = ?`).join(', ')
      const values = entries.map(([, value]) => (value instanceof Date ? value.toISOString() : typeof value === 'boolean' ? (value ? 1 : 0) : (value as string | number)))
      this.db.prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(...values, id)
    }
    return this.findById(id)
  }

  /** A chave que assina os tokens: lida do banco, ou gerada uma vez e guardada. */
  signingSecret(): string {
    const row = this.db.prepare('SELECT secret FROM auth_secret WHERE id = 1').get() as TRow | undefined
    if (row) return String(row.secret)

    const secret = randomBytes(32).toString('base64url')
    this.db.prepare('INSERT OR IGNORE INTO auth_secret (id, secret) VALUES (1, ?)').run(secret)
    return String((this.db.prepare('SELECT secret FROM auth_secret WHERE id = 1').get() as TRow).secret)
  }

  close(): void {
    this.db.close()
  }
}

function toUser(row: TRow): IStoredUser {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role: String(row.role) as TUserRole,
    disabled: Number(row.disabled) === 1,
    passwordHash: String(row.password_hash),
    createdAt: new Date(String(row.created_at)),
    updatedAt: new Date(String(row.updated_at)),
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : undefined,
    language: typeof row.language === 'string' && row.language ? row.language : undefined,
    lastLoginAt: typeof row.last_login_at === 'string' ? new Date(row.last_login_at) : undefined,
    sessionVersion: Number(row.session_version ?? 0),
  }
}

function toSession(row: TRow): ILoginSession {
  return {
    id: String(row.sid),
    userId: String(row.user_id),
    ver: Number(row.ver),
    keep: Number(row.keep) === 1,
    device: String(row.device),
    createdAt: new Date(String(row.created_at)),
    lastUsedAt: new Date(String(row.last_used_at)),
    expiresAt: new Date(String(row.expires_at)),
  }
}
