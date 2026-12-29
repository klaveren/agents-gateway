import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { ICatalogModel, IModelImage, IModelReasoning, TPriceSource } from '@domain/models/ModelCatalog.Model'
import { IModelPrice } from '@domain/models/Model.Pricing'
import { IModelCatalogRepository, TCatalogPatch } from '@domain/ports/ModelCatalogRepository.Port'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS provider_models (
    provider_id     TEXT    NOT NULL,
    model_id        TEXT    NOT NULL,
    label           TEXT,
    enabled         INTEGER NOT NULL DEFAULT 0,
    available       INTEGER NOT NULL DEFAULT 1,
    context_length  INTEGER,
    price           TEXT,
    price_source    TEXT,
    reasoning       TEXT,
    image           TEXT,
    synced_at       TEXT,
    updated_at      TEXT    NOT NULL,
    updated_by      TEXT,
    PRIMARY KEY (provider_id, model_id)
  );
`

/** O número que sobe a cada linha gravada na tabela, por QUALQUER conexão (ver `read`). */
const REVISION = `
  CREATE TABLE IF NOT EXISTS provider_models_revision (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
  INSERT OR IGNORE INTO provider_models_revision (id, n) VALUES (1, 0);
${['INSERT', 'UPDATE', 'DELETE']
  .map(
    (event) => `  CREATE TRIGGER IF NOT EXISTS provider_models_${event.toLowerCase()}_revision AFTER ${event} ON provider_models
  BEGIN UPDATE provider_models_revision SET n = n + 1 WHERE id = 1; END;`,
  )
  .join('\n')}
`

type TRow = Record<string, unknown>

/** Colunas que um arquivo antigo ainda não tem. `ALTER ADD COLUMN` só acrescenta; nunca reescreve. */
const ADDED_COLUMNS: Array<{ column: string; definition: string }> = [
  { column: 'reasoning', definition: 'TEXT' },
  { column: 'image', definition: 'TEXT' },
]

const COLUMNS: Record<keyof TCatalogPatch, string> = {
  label: 'label',
  enabled: 'enabled',
  available: 'available',
  contextLength: 'context_length',
  price: 'price',
  priceSource: 'price_source',
  reasoning: 'reasoning',
  image: 'image',
  syncedAt: 'synced_at',
  updatedAt: 'updated_at',
  updatedBy: 'updated_by',
}

/** O catálogo lido de uma vez, e a revisão da tabela quando foi lido. */
interface ICatalogRead {
  version: number
  all: ICatalogModel[]
  byProvider: Map<string, Map<string, ICatalogModel>>
}

/** O catálogo de modelos, no mesmo arquivo das conversas. O preço vai como JSON (os campos de `IModelPrice`). */
export class SqliteModelCatalogRepository implements IModelCatalogRepository {
  private readonly db: DatabaseSync
  private readonly version: StatementSync
  private known?: ICatalogRead

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
    this.migrate()
    this.db.exec(REVISION)
    this.version = this.db.prepare('SELECT n FROM provider_models_revision WHERE id = 1')
  }

  private migrate(): void {
    const existing = this.db.prepare('PRAGMA table_info(provider_models)').all() as TRow[]
    for (const { column, definition } of ADDED_COLUMNS) {
      if (!existing.some((row) => row.name === column)) this.db.exec(`ALTER TABLE provider_models ADD COLUMN ${column} ${definition}`)
    }
  }

  list(providerId?: string): ICatalogModel[] {
    const { all, byProvider } = this.read()
    return [...(providerId ? (byProvider.get(providerId)?.values() ?? []) : all)]
  }

  get(providerId: string, modelId: string): ICatalogModel | undefined {
    return this.read().byProvider.get(providerId)?.get(modelId)
  }

  /**
   * ⚡ O catálogo inteiro, já convertido e GUARDADO até alguém gravar. A lista de agentes pergunta por modelo de cada agente
   * (preço, raciocínio, janela), e cada pergunta relia e convertia a tabela: em 28/12, na .4, era 15% da CPU do gateway num
   * minuto a 88%.
   * ⚖️ Antes a validade era o `PRAGMA data_version`, que muda com qualquer gravação no ARQUIVO: as conversas e o registro das
   * permissões gravam o tempo todo, e os ~750 modelos eram relidos a cada conferência de permissão. Decisão: um contador da
   * própria tabela, mantido por gatilho, que vale também para a gravação de outra conexão.
   * ⛔ As linhas são as mesmas para todos: ninguém as altera, troca-se pelo `update`.
   * Sinal de falha: `toModel` na amostra do `[vigia]`, ou o modelo recém-ativado que não aparece na lista.
   */
  private read(): ICatalogRead {
    const version = Number((this.version.get() as TRow).n)
    if (this.known?.version === version) return this.known
    const all = (this.db.prepare('SELECT * FROM provider_models ORDER BY provider_id ASC, enabled DESC, model_id ASC').all() as TRow[]).map(toModel)
    const byProvider = new Map<string, Map<string, ICatalogModel>>()
    for (const model of all) {
      const models = byProvider.get(model.providerId)
      if (models) models.set(model.modelId, model)
      else byProvider.set(model.providerId, new Map([[model.modelId, model]]))
    }
    return (this.known = { version, all, byProvider })
  }

  private changed(): void {
    this.known = undefined
  }

  insert(model: ICatalogModel): void {
    this.changed()
    this.db
      .prepare(
        `INSERT INTO provider_models (provider_id, model_id, label, enabled, available, context_length, price, price_source, reasoning, image, synced_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        model.providerId,
        model.modelId,
        model.label ?? null,
        model.enabled ? 1 : 0,
        model.available ? 1 : 0,
        model.contextLength ?? null,
        model.price ? JSON.stringify(model.price) : null,
        model.priceSource ?? null,
        model.reasoning ? JSON.stringify(model.reasoning) : null,
        model.image ? JSON.stringify(model.image) : null,
        model.syncedAt?.toISOString() ?? null,
        model.updatedAt.toISOString(),
        model.updatedBy ?? null,
      )
  }

  update(providerId: string, modelId: string, patch: TCatalogPatch): ICatalogModel | undefined {
    // `price`/`priceSource` podem vir `undefined` DE PROPÓSITO (apagar o preço): presença da chave decide.
    const entries = (Object.keys(patch) as Array<keyof TCatalogPatch>).filter((key) => key in COLUMNS && (patch[key] !== undefined || key === 'price' || key === 'priceSource'))
    if (entries.length) {
      this.changed()
      const values = entries.map((key) => toColumn(patch[key]))
      this.db
        .prepare(`UPDATE provider_models SET ${entries.map((key) => `${COLUMNS[key]} = ?`).join(', ')} WHERE provider_id = ? AND model_id = ?`)
        .run(...values, providerId, modelId)
    }
    return this.get(providerId, modelId)
  }

  clear(providerId: string): void {
    this.changed()
    this.db.prepare('DELETE FROM provider_models WHERE provider_id = ?').run(providerId)
  }
}

function toColumn(value: unknown): string | number | null {
  if (value === undefined || value === null) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'object') return JSON.stringify(value)
  return value as string | number
}

function json<T>(value: unknown): T | undefined {
  try {
    return typeof value === 'string' ? (JSON.parse(value) as T) : undefined
  } catch {
    return undefined
  }
}

function toModel(row: TRow): ICatalogModel {
  const price = json<IModelPrice>(row.price)

  return {
    providerId: String(row.provider_id),
    modelId: String(row.model_id),
    label: typeof row.label === 'string' ? row.label : undefined,
    enabled: Number(row.enabled) === 1,
    available: Number(row.available) === 1,
    contextLength: typeof row.context_length === 'number' ? row.context_length : undefined,
    price,
    priceSource: typeof row.price_source === 'string' ? (row.price_source as TPriceSource) : undefined,
    reasoning: json<IModelReasoning>(row.reasoning),
    image: json<IModelImage>(row.image),
    syncedAt: typeof row.synced_at === 'string' ? new Date(row.synced_at) : undefined,
    updatedAt: new Date(String(row.updated_at)),
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : undefined,
  }
}
