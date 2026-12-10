import type { IProjectMcpVar } from '@domain/models/Project.Model'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { IConnectionUpdate, IProjectConnection } from '@domain/models/ProjectConnection.Model'
import { ILedgerOutboxEntry, IProjectConnectionRepository, TConnectionPatch } from '@domain/ports/ProjectConnectionRepository.Port'

/** ⛔ O token da conexão fica SELADO (`SecretBox`, dono `connect:<projeto>`): com o banco nas mãos, ninguém o usa. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_connections (
    project_id         TEXT NOT NULL PRIMARY KEY,
    url                TEXT NOT NULL,
    remote_project_id  TEXT NOT NULL,
    token_sealed       TEXT NOT NULL,
    synced_version     INTEGER NOT NULL DEFAULT 0,
    latest_version     INTEGER NOT NULL DEFAULT 0,
    state              TEXT NOT NULL DEFAULT 'ok',
    last_error         TEXT,
    changes            TEXT NOT NULL DEFAULT '[]',
    changes_truncated  INTEGER NOT NULL DEFAULT 0,
    skipped            TEXT NOT NULL DEFAULT '[]',
    secrets            TEXT NOT NULL DEFAULT '[]',
    model_map          TEXT NOT NULL DEFAULT '{}',
    created_at         TEXT NOT NULL,
    created_by         TEXT NOT NULL,
    last_checked_at    TEXT,
    last_synced_at     TEXT
  );
  CREATE TABLE IF NOT EXISTS ledger_outbox (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id       TEXT NOT NULL,
    agent_id         TEXT NOT NULL,
    change           TEXT NOT NULL,
    conversation_id  TEXT,
    created_at       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ledger_outbox_project ON ledger_outbox (project_id, id);
  CREATE TABLE IF NOT EXISTS ledger_cache (
    project_id  TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    key         TEXT NOT NULL,
    value       TEXT NOT NULL,
    at          TEXT NOT NULL,
    PRIMARY KEY (project_id, agent_id, key)
  );
`

type TRow = Record<string, unknown>

/** As conexões dos projetos conectados, no mesmo arquivo das conversas. */
export class SqliteProjectConnectionRepository implements IProjectConnectionRepository {
  private readonly db: DatabaseSync

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
    const columns = this.db.prepare('PRAGMA table_info(project_connections)').all() as TRow[]
    if (!columns.some((column) => column.name === 'usage_sent_at')) this.db.exec('ALTER TABLE project_connections ADD COLUMN usage_sent_at TEXT')
    // As fixas desta máquina (ver `IProjectConnection.localEnv`).
    if (!columns.some((column) => column.name === 'local_env')) this.db.exec("ALTER TABLE project_connections ADD COLUMN local_env TEXT NOT NULL DEFAULT '{}'")
    // Os valores "Do projeto" dos MCPs desta máquina (ver `IProjectConnection.localMcpEnv`).
    if (!columns.some((column) => column.name === 'local_mcp_env')) this.db.exec("ALTER TABLE project_connections ADD COLUMN local_mcp_env TEXT NOT NULL DEFAULT '[]'")
    // 🔄 A atualização automática: ligada também nas conexões que já existiam (ver `IProjectConnection.autoUpdate`).
    if (!columns.some((column) => column.name === 'auto_update')) this.db.exec('ALTER TABLE project_connections ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 1')
    // 🔌 Desde quando os modelos são desta máquina (ver `IProjectConnection.modelsLocalAt`): as que já existiam ficam sem, para a manutenção.
    if (!columns.some((column) => column.name === 'models_local_at')) this.db.exec('ALTER TABLE project_connections ADD COLUMN models_local_at TEXT')
    if (!columns.some((column) => column.name === 'pending_widenings')) this.db.exec("ALTER TABLE project_connections ADD COLUMN pending_widenings TEXT NOT NULL DEFAULT '[]'")
    if (!columns.some((column) => column.name === 'last_update')) this.db.exec('ALTER TABLE project_connections ADD COLUMN last_update TEXT')
  }

  insert(connection: IProjectConnection, tokenSealed: string): void {
    this.db
      .prepare(
        'INSERT INTO project_connections (project_id, url, remote_project_id, token_sealed, created_at, created_by, model_map, models_local_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        connection.projectId,
        connection.url,
        connection.remoteProjectId,
        tokenSealed,
        connection.createdAt.toISOString(),
        connection.createdBy,
        JSON.stringify(connection.modelMap),
        connection.modelsLocalAt?.toISOString() ?? null,
      )
  }

  get(projectId: string): IProjectConnection | undefined {
    const row = this.db.prepare('SELECT * FROM project_connections WHERE project_id = ?').get(projectId) as TRow | undefined
    return row ? toConnection(row) : undefined
  }

  list(): IProjectConnection[] {
    return (this.db.prepare('SELECT * FROM project_connections ORDER BY project_id').all() as TRow[]).map(toConnection)
  }

  tokenSealed(projectId: string): string | undefined {
    const row = this.db.prepare('SELECT token_sealed FROM project_connections WHERE project_id = ?').get(projectId) as TRow | undefined
    return row ? String(row.token_sealed) : undefined
  }

  update(projectId: string, patch: TConnectionPatch): void {
    const columns: Array<[string, string | number | null]> = []
    const set = (column: string, value: string | number | null | undefined) => {
      if (value !== undefined) columns.push([column, value])
    }
    set('url', patch.url)
    set('token_sealed', patch.tokenSealed)
    set('synced_version', patch.syncedVersion)
    set('latest_version', patch.latestVersion)
    set('state', patch.state)
    if ('lastError' in patch) columns.push(['last_error', patch.lastError ?? null])
    set('changes', patch.changes && JSON.stringify(patch.changes))
    if ('changesTruncated' in patch) columns.push(['changes_truncated', patch.changesTruncated ? 1 : 0])
    set('skipped', patch.skipped && JSON.stringify(patch.skipped))
    set('pending_widenings', patch.pendingWidenings && JSON.stringify(patch.pendingWidenings))
    set('secrets', patch.secrets && JSON.stringify(patch.secrets))
    set('model_map', patch.modelMap && JSON.stringify(patch.modelMap))
    set('local_env', patch.localEnv && JSON.stringify(patch.localEnv))
    set('local_mcp_env', patch.localMcpEnv && JSON.stringify(patch.localMcpEnv))
    set('last_checked_at', patch.lastCheckedAt?.toISOString())
    set('last_synced_at', patch.lastSyncedAt?.toISOString())
    set('usage_sent_at', patch.usageSentAt?.toISOString())
    set('models_local_at', patch.modelsLocalAt?.toISOString())
    if (patch.autoUpdate !== undefined) columns.push(['auto_update', patch.autoUpdate ? 1 : 0])
    if ('lastUpdate' in patch) columns.push(['last_update', patch.lastUpdate ? JSON.stringify(patch.lastUpdate) : null])
    if (!columns.length) return
    this.db
      .prepare(`UPDATE project_connections SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE project_id = ?`)
      .run(...columns.map(([, value]) => value), projectId)
  }

  remove(projectId: string): void {
    this.db.prepare('DELETE FROM project_connections WHERE project_id = ?').run(projectId)
    this.db.prepare('DELETE FROM ledger_outbox WHERE project_id = ?').run(projectId)
    this.db.prepare('DELETE FROM ledger_cache WHERE project_id = ?').run(projectId)
  }

  ledgerCacheGet(projectId: string, agentId: string, key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM ledger_cache WHERE project_id = ? AND agent_id = ? AND key = ?').get(projectId, agentId, key) as TRow | undefined
    return row ? String(row.value) : undefined
  }

  ledgerCachePut(projectId: string, agentId: string, key: string, json: string, at: Date): void {
    this.db
      .prepare(
        'INSERT INTO ledger_cache (project_id, agent_id, key, value, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, agent_id, key) DO UPDATE SET value = excluded.value, at = excluded.at',
      )
      .run(projectId, agentId, key, json, at.toISOString())
  }

  ledgerCacheList(projectId: string, agentId: string, prefix: string): string[] {
    const rows = this.db
      .prepare('SELECT value FROM ledger_cache WHERE project_id = ? AND agent_id = ? AND substr(key, 1, ?) = ?')
      .all(projectId, agentId, prefix.length, prefix) as TRow[]
    return rows.map((row) => String(row.value))
  }

  enqueueLedger(entry: Omit<ILedgerOutboxEntry, 'id'>): void {
    this.db
      .prepare('INSERT INTO ledger_outbox (project_id, agent_id, change, conversation_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(entry.projectId, entry.agentId, JSON.stringify(entry.change), entry.conversationId ?? null, entry.createdAt.toISOString())
  }

  pendingLedger(projectId: string): ILedgerOutboxEntry[] {
    return (this.db.prepare('SELECT * FROM ledger_outbox WHERE project_id = ? ORDER BY id').all(projectId) as TRow[]).map((row) => ({
      id: Number(row.id),
      projectId: String(row.project_id),
      agentId: String(row.agent_id),
      change: JSON.parse(String(row.change)),
      ...(typeof row.conversation_id === 'string' ? { conversationId: row.conversation_id } : {}),
      createdAt: new Date(String(row.created_at)),
    }))
  }

  dropLedger(id: number): void {
    this.db.prepare('DELETE FROM ledger_outbox WHERE id = ?').run(id)
  }
}

const date = (value: unknown) => (typeof value === 'string' ? new Date(value) : undefined)
const json = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === 'string' ? (JSON.parse(value) as T) : fallback
  } catch {
    return fallback
  }
}

function toConnection(row: TRow): IProjectConnection {
  const lastCheckedAt = date(row.last_checked_at)
  const lastSyncedAt = date(row.last_synced_at)
  const usageSentAt = date(row.usage_sent_at)
  const modelsLocalAt = date(row.models_local_at)
  const localEnv = json<Record<string, string>>(row.local_env, {})
  const localMcpEnv = json<IProjectMcpVar[]>(row.local_mcp_env, [])
  const lastUpdate = json<IConnectionUpdate | undefined>(row.last_update, undefined)
  return {
    projectId: String(row.project_id),
    url: String(row.url),
    remoteProjectId: String(row.remote_project_id),
    syncedVersion: Number(row.synced_version),
    latestVersion: Number(row.latest_version),
    state: String(row.state) as IProjectConnection['state'],
    ...(typeof row.last_error === 'string' ? { lastError: row.last_error } : {}),
    changes: json(row.changes, []),
    ...(Number(row.changes_truncated) ? { changesTruncated: true } : {}),
    skipped: json(row.skipped, []),
    pendingWidenings: json(row.pending_widenings, []),
    secrets: json(row.secrets, []),
    modelMap: json(row.model_map, {}),
    ...(localEnv && typeof localEnv === 'object' && Object.keys(localEnv).length ? { localEnv } : {}),
    ...(Array.isArray(localMcpEnv) && localMcpEnv.length ? { localMcpEnv } : {}),
    autoUpdate: row.auto_update === undefined || row.auto_update === null ? true : Number(row.auto_update) === 1,
    ...(lastUpdate ? { lastUpdate } : {}),
    createdAt: new Date(String(row.created_at)),
    createdBy: String(row.created_by),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(lastSyncedAt ? { lastSyncedAt } : {}),
    ...(usageSentAt ? { usageSentAt } : {}),
    ...(modelsLocalAt ? { modelsLocalAt } : {}),
  }
}
