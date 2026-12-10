import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { canonicalize, documentFromText, ICatalogDocument, TCatalogKind } from '@domain/Catalog.Document'
import { ConnectService } from './Connect.Service'

const doc = (kind: TCatalogKind, id: string, projectId: string | undefined, body: Record<string, unknown>) =>
  documentFromText(kind, id, projectId, canonicalize({ id, ...(projectId ? { projectId } : {}), ...body } as never))

describe('ConnectService (a origem de um projeto conectado)', () => {
  it('o pacote leva os MCPs GLOBAIS que os agentes do projeto usam, como se fossem do projeto; o resto dos globais fica', () => {
    const project = [doc('agent', 'maya', 'logiccus', { allowedTools: ['mcp:agents-mcp/tickets', 'read_doc'] }), doc('mcp', 'proprio', 'logiccus', { url: 'https://p' })]
    const global = [doc('mcp', 'agents-mcp', undefined, { url: 'https://agents.local/mcp' }), doc('mcp', 'outro', undefined, { url: 'https://o' })]
    let extra: readonly ICatalogDocument[] = []
    const service = new ConnectService({
      history: { versionOf: () => 7, since: () => [] },
      exporter: {
        run: (_scope, _by, more = []) => {
          extra = more
          return { manifest: {} as never, files: {} }
        },
      },
      reader: { list: (scope) => (scope.kind === 'global' ? global : project) },
      files: { read: () => undefined },
    })
    service.package('logiccus', 'dev@x')
    assert.deepEqual(
      extra.map((item) => [item.kind, item.id, item.projectId, (item.body as { projectId?: string }).projectId]),
      [['mcp', 'agents-mcp', 'logiccus', 'logiccus']],
    )
  })

  it('⛔ o ledger do agente só de admin (`adminOnly`): a conexão de um membro comum não lê nem escreve; a de quem administra, sim', () => {
    const written: string[] = []
    const service = new ConnectService({
      history: { versionOf: () => 1, since: () => [] },
      exporter: { run: () => ({ manifest: {} as never, files: {} }) },
      reader: { list: () => [] },
      files: { read: () => undefined },
      ledger: {
        index: () => ({}) as never,
        context: () => ({}) as never,
        search: () => ({}) as never,
        promptSection: () => undefined,
        write: (agentId) => (written.push(agentId), {} as never),
      },
      agentProject: (agentId) => (agentId === 'fora' ? 'outro' : 'logiccus'),
      agentAdminOnly: (agentId) => agentId === 'restrito',
    })
    const change = { op: 'gatilho' } as never

    assert.throws(() => service.ledger('logiccus', 'restrito', 'member'), /restrito/)
    assert.throws(() => service.ledger('logiccus', 'restrito'), /restrito/)
    assert.throws(() => service.ledger('logiccus', 'fora', 'admin'), /fora/)
    service.ledger('logiccus', 'restrito', 'admin').write(change, { via: 'a@x' })
    service.ledger('logiccus', 'comum', 'member').write(change, { via: 'm@x' })
    assert.deepEqual(written, ['restrito', 'comum'])
  })
})

describe('ConnectService: ⛔ o pacote do membro não leva o agente adminOnly', () => {
  const project = [
    doc('agent', 'aberto', 'logiccus', { allowedTools: ['mcp:comum/x'] }),
    doc('agent', 'restrito', 'logiccus', { adminOnly: true, allowedTools: ['mcp:so-restrito/x'], files: [{ path: 'a.md', sha256: 'a'.repeat(64), bytes: 1 }] }),
  ]
  const global = [doc('mcp', 'comum', undefined, { url: 'https://c' }), doc('mcp', 'so-restrito', undefined, { url: 'https://r' })]
  const build = () => {
    const exported: string[][] = []
    const service = new ConnectService({
      history: {
        versionOf: () => 3,
        since: () =>
          [
            { kind: 'agent', itemId: 'restrito', op: 'update', at: new Date(), by: 'x' },
            { kind: 'agent', itemId: 'aberto', op: 'update', at: new Date(), by: 'x' },
          ] as never,
      },
      exporter: {
        run: (_scope, _by, extra = [], exclude) => {
          exported.push([...project, ...extra].filter((item) => !exclude?.(item)).map((item) => `${item.kind}/${item.id}`))
          return { manifest: {} as never, files: {} }
        },
      },
      reader: { list: (scope) => (scope.kind === 'global' ? global : project) },
      files: { read: () => undefined },
    })
    return { service, exported }
  }

  it('membro: sem o agente, sem os arquivos, sem a linha dele no "o que mudou" e sem o MCP que só ele usa', () => {
    const { service, exported } = build()
    const pack = service.package('logiccus', 'm@x', 0, 'member')
    assert.deepEqual(exported[0], ['agent/aberto', 'mcp/comum'])
    assert.deepEqual(pack.files, [])
    assert.deepEqual(
      pack.changes?.map((change) => change.id),
      ['aberto'],
    )
    assert.deepEqual(service.package('logiccus', 'm@x').package && exported[1], ['agent/aberto', 'mcp/comum'])
  })

  it('admin: recebe tudo', () => {
    const { service, exported } = build()
    const pack = service.package('logiccus', 'a@x', 0, 'admin')
    assert.deepEqual(exported[0], ['agent/aberto', 'agent/restrito', 'mcp/comum', 'mcp/so-restrito'])
    assert.equal(pack.files.length, 1)
    assert.deepEqual(
      pack.changes?.map((change) => change.id),
      ['restrito', 'aberto'],
    )
  })
})
