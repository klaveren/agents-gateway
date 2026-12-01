import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InvalidLedgerError, LedgerQueuedError } from '@domain/errors/Domain.Error'
import type { ILedgerWrite } from '@domain/models/Ledger.Model'
import { IRemoteCatalog, RemoteRequestError, RemoteUnavailableError } from '@domain/ports/RemoteCatalog.Port'
import { SqliteProjectConnectionRepository } from '@infra/persistence/Sqlite.ProjectConnectionRepository'
import { ProjectConnectionService } from './ProjectConnection.Service'

/** A origem falsa: guarda as escritas na ordem; `down` = fora do ar; `refuse` = recusa com campos. */
function origin() {
  const state = { down: false, refuse: false, written: [] as Array<{ agentId: string; topic: string; conversationId?: string }>, usage: [] as unknown[] }
  const client: IRemoteCatalog = {
    version: async () => 1,
    changes: async () => ({ version: 1, changes: [] }),
    package: async () => {
      throw new Error('not used')
    },
    file: async () => Buffer.from(''),
    events: async () => undefined,
    messages: async () => ({ threads: [], unread: 0, pending: 0 }),
    message: async () => ({ messages: [] }),
    readMessage: async () => ({ unread: 0 }),
    archiveMessage: async () => ({ unread: 0 }),
    setMessageStatus: async () => ({ status: 'resolved', pending: 0 }),
    replyMessage: async () => ({ queued: false }),
    usage: async (rows) => {
      if (state.down) throw new RemoteUnavailableError('down')
      state.usage.push(...rows)
      return { received: rows.length }
    },
    ledger: (agentId) => ({
      index: async () => {
        if (state.down) throw new RemoteUnavailableError('down')
        return {
          index: {
            agentId,
            contexts: [{ topic: 'build-oom', trigger: 'quando o build estourar', updatedAt: new Date('2026-11-11T10:00:00Z') }],
            lineCount: state.written.length,
            warnings: [],
          },
          prompt: `## Ledger de ${agentId}`,
        }
      },
      context: async (topic: string) => {
        if (state.down) throw new RemoteUnavailableError('down')
        return {
          topic,
          trigger: 'quando o build estourar',
          playbook: '',
          updatedAt: new Date('2026-11-11T10:00:00Z'),
          lines: [{ id: 1, trigger: 'no CI', learning: 'aumentar a memória do node', ref: '' }],
        }
      },
      search: async () => {
        if (state.down) throw new RemoteUnavailableError('down')
        return {}
      },
      write: async (change: ILedgerWrite, conversationId?: string) => {
        if (state.down) throw new RemoteUnavailableError('down')
        if (state.refuse) throw new RemoteRequestError(422, 'Ledger change is invalid', [{ field: 'trigger', message: 'too short' }])
        state.written.push({ agentId, topic: change.topic, ...(conversationId ? { conversationId } : {}) })
        return { action: change.action, topic: change.topic, changed: true }
      },
    }),
  }
  return { state, client }
}

function build() {
  const { state, client } = origin()
  const seen: unknown[] = []
  const repository = new SqliteProjectConnectionRepository(':memory:')
  const service = new ProjectConnectionService({
    repository,
    box: { seal: (plain) => plain, open: (box) => box },
    client: () => client,
    projects: { exists: () => false, create: () => undefined },
    files: { has: () => true, put: () => ({ sha256: '' }) },
    applier: {} as never,
    reader: { list: () => [] },
    remove: async () => undefined,
    models: async () => ({ enabled: () => true }),
    usage: async (query) => {
      seen.push(query)
      return [{ day: '2026-11-11', conversationId: 'gw_1', agentId: 'maya', provider: 'claude', model: 'sonnet', turns: 3, usage: { totalTokens: 90 } }]
    },
  })
  repository.insert(
    {
      projectId: 'logiccus',
      url: 'http://origem',
      remoteProjectId: 'logiccus',
      syncedVersion: 1,
      latestVersion: 1,
      state: 'ok',
      changes: [],
      skipped: [],
      secrets: [],
      modelMap: {},
      autoUpdate: true,
      createdAt: new Date(),
      createdBy: 'dev',
    },
    'agc_x',
  )
  return { state, service, repository, seen }
}

const change = (topic: string): ILedgerWrite => ({ action: 'criar', topic, trigger: 'quando acontecer de novo no CI' })

describe('projeto conectado: o ledger mora na origem', () => {
  it('ler vai à origem e guarda; com ela fora do ar, devolve a última leitura (e o prompt também)', async () => {
    const { state, service } = build()
    const first = await service.ledgerRead<{ index: { lineCount: number } }>('logiccus', 'maya', 'index')
    assert.equal(first.index.lineCount, 0)
    assert.equal(service.ledgerPrompt('logiccus', 'maya'), '## Ledger de maya')
    state.down = true
    assert.deepEqual(await service.ledgerRead('logiccus', 'maya', 'index'), first)
    await assert.rejects(service.ledgerRead('logiccus', 'outro', 'index'), /did not answer/)
  })

  it('fora do ar e depois de reiniciar: o índice traz os contextos, a busca sai do guardado, e a conexão marca fora do ar', async () => {
    const { state, service, repository } = build()
    await service.ledgerRead('logiccus', 'maya', 'index')
    await new Promise((resolve) => setImmediate(resolve))
    state.down = true
    // Outra instância, o mesmo banco: o guardado vale depois de reiniciar.
    const again = new ProjectConnectionService({ ...(service as unknown as { deps: ConstructorParameters<typeof ProjectConnectionService>[0] }).deps })
    const context = await again.ledgerRead<{ updatedAt: Date; lines: unknown[] }>('logiccus', 'maya', 'context', 'build-oom')
    assert.ok(context.updatedAt instanceof Date)
    const found = await again.ledgerRead<{ lines: Array<{ topic: string }> }>('logiccus', 'maya', 'search', 'memória node')
    assert.deepEqual(
      found.lines.map((line) => line.topic),
      ['build-oom'],
    )
    assert.equal(again.ledgerPrompt('logiccus', 'maya'), '## Ledger de maya')
    assert.equal(repository.get('logiccus')!.state, 'offline')
    state.down = false
    await again.ledgerRead('logiccus', 'maya', 'index')
    assert.equal(repository.get('logiccus')!.state, 'ok')
  })

  it('escrever com a origem fora do ar entra na FILA, na ordem; a próxima conferência esvazia', async () => {
    const { state, service, repository } = build()
    state.down = true
    await assert.rejects(service.ledgerWrite('logiccus', 'maya', change('um'), 'gw_1'), LedgerQueuedError)
    state.down = false
    // Com fila, a nova entra atrás dela (a fila sai antes): a ordem fica.
    await service.ledgerWrite('logiccus', 'maya', change('dois'), 'gw_2')
    assert.deepEqual(
      state.written.map((entry) => entry.topic),
      ['um', 'dois'],
    )
    assert.equal(repository.pendingLedger('logiccus').length, 0)

    state.down = true
    await assert.rejects(service.ledgerWrite('logiccus', 'maya', change('tres')), LedgerQueuedError)
    state.down = false
    await service.check('logiccus')
    assert.deepEqual(state.written.at(-1), { agentId: 'maya', topic: 'tres' })
  })

  it('a recusa da origem volta com os campos; na fila, sai da fila e fica anotada na conexão', async () => {
    const { state, service, repository } = build()
    state.refuse = true
    await assert.rejects(service.ledgerWrite('logiccus', 'maya', change('ruim')), InvalidLedgerError)
    state.down = true
    await assert.rejects(service.ledgerWrite('logiccus', 'maya', change('ruim-na-fila')), LedgerQueuedError)
    state.down = false
    await service.flushLedger('logiccus')
    assert.equal(repository.pendingLedger('logiccus').length, 0)
    assert.match(repository.get('logiccus')!.skipped.at(-1)!.message, /recusou/)
  })

  it('o uso do projeto vai à origem por dia, só o deste projeto; fora do ar, não marca e reenvia depois', async () => {
    const { state, service, repository, seen } = build()
    state.down = true
    assert.equal(await service.sendUsage('logiccus'), 0)
    assert.equal(repository.get('logiccus')!.usageSentAt, undefined)
    state.down = false
    assert.equal(await service.sendUsage('logiccus'), 1)
    assert.deepEqual((seen.at(-1) as { metadata: unknown }).metadata, { project: 'logiccus' })
    assert.deepEqual(state.usage, [
      {
        day: '2026-11-11',
        conversationId: 'gw_1',
        agentId: 'maya',
        provider: 'claude',
        model: 'sonnet',
        turns: 3,
        usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 90, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ])
    assert.ok(repository.get('logiccus')!.usageSentAt)
  })
})
