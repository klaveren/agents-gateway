import assert from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { BrowserProfiles } from './BrowserProfiles.Service'
import { McpRegistry } from './Mcp.Registry'

const sdk = (path: string) => JSON.stringify(resolve(`node_modules/@modelcontextprotocol/sdk/dist/cjs/${path}`))
const SERVER = `
const { Server } = require(${sdk('server/index.js')})
const { StdioServerTransport } = require(${sdk('server/stdio.js')})
const { ListToolsRequestSchema } = require(${sdk('types.js')})
const server = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'open', inputSchema: { type: 'object', properties: {} } }] }))
server.connect(new StdioServerTransport())
`

describe('MCP por conversa — o teto e a listagem que não abre', () => {
  let root: string
  let script: string
  const env = { db: process.env.CONVERSATIONS_DB, max: process.env.MCP_CONTAINER_MAX }
  let registry: McpRegistry
  let running: Set<string>
  let watched: Set<string>

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'gw-mcp-cap-'))
    process.env.CONVERSATIONS_DB = join(root, 'gateway.db')
    script = join(root, 'server.cjs')
    writeFileSync(script, SERVER)
  })
  after(() => {
    if (env.db === undefined) delete process.env.CONVERSATIONS_DB
    else process.env.CONVERSATIONS_DB = env.db
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    process.env.MCP_CONTAINER_MAX = '2'
    const servers = new SqliteMcpServerRepository(':memory:')
    const at = new Date()
    const base = { url: '', transport: 'auto' as const, auth: 'none' as const, enabled: true, createdAt: at, updatedAt: at, kind: 'process' as const }
    const process_ = { command: process.execPath, args: [script], env: [] }
    servers.insert({ ...base, id: 'fx', name: 'fx', process: { ...process_, scope: 'conversation' } })
    servers.insert({ ...base, id: 'sh', name: 'sh', process: { ...process_, scope: 'shared' } })
    registry = new McpRegistry(servers, { get: () => undefined })
    registry.setSessionLookup((id) => ({ agentId: id.split('-')[0]!, metadata: {} }))
    running = new Set()
    watched = new Set()
    const profiles = new BrowserProfiles({ root: () => join(root, 'profiles') })
    profiles.useRunning((id) => running.has(id))
    registry.profiles = profiles
    registry.useKeepAlive((id) => watched.has(id))
  })
  afterEach(async () => {
    await registry.closeInstances()
    if (env.max === undefined) delete process.env.MCP_CONTAINER_MAX
    else process.env.MCP_CONTAINER_MAX = env.max
  })

  const open = async (id: string) => {
    await registry.clientFor('fx', id)
    await new Promise((done) => setTimeout(done, 3))
  }
  /** Quantas instâncias por conversa estão no ar, e de quem. */
  const alive = () => [...(registry as unknown as { instances: Map<string, { sessionId: string }> }).instances.values()].map((entry) => entry.sessionId).sort()

  it('cheio: sai a conversa parada há mais tempo, e a nova sobe', async () => {
    await open('a-1')
    await open('b-1')
    await open('a-1') // usada de novo: a mais antiga agora é a b-1
    await open('c-1')
    assert.deepEqual(alive(), ['a-1', 'c-1'])
  })

  it('⛔ nunca sai a de turno rodando nem a de vigia ativa; todas em uso, recusa dizendo o motivo', async () => {
    await open('a-1')
    await open('b-1')
    running.add('a-1')
    watched.add('b-1')
    await assert.rejects(() => registry.clientFor('fx', 'c-1'), /too many MCP instances running.*all in use/)
    assert.deepEqual(alive(), ['a-1', 'b-1'])
  })

  it('a compartilhada não ocupa vaga nem é despejada', async () => {
    await registry.clientFor('sh', 'a-1')
    await open('a-1')
    await open('b-1')
    await open('c-1')
    assert.deepEqual(alive(), ['*', 'b-1', 'c-1'])
  })

  it('⚡ o agente que já listou: a conversa nova tem as ferramentas sem abrir processo', async () => {
    assert.deepEqual(
      (await registry.toolsRaw('fx', 'a-1')).map((tool) => tool.name),
      ['open'],
    )
    assert.deepEqual(
      (await registry.tools('fx', 'a-1')).map((tool) => tool.name),
      ['open'],
    )
    await registry.closeInstances()
    assert.deepEqual(
      (await registry.toolsRaw('fx', 'a-2')).map((tool) => tool.name),
      ['open'],
    )
    assert.deepEqual(
      (await registry.tools('fx', 'a-2')).map((tool) => tool.name),
      ['open'],
    )
    assert.deepEqual(alive(), [])
  })

  it('⛔ o teto cheio não tira mais as ferramentas de quem começa; a lembrança é de cada agente', async () => {
    await registry.toolsRaw('fx', 'a-1')
    await open('b-1')
    running.add('a-1').add('b-1')
    assert.deepEqual(
      (await registry.toolsRaw('fx', 'a-2')).map((tool) => tool.name),
      ['open'],
    )
    await assert.rejects(() => registry.toolsRaw('fx', 'c-1'), /all in use/)
  })

  it('🧱 a chamada sem contexto abre com o contexto que o turno usou ao listar', async () => {
    const seen: unknown[] = []
    const inner = registry as unknown as { launchProcess: (...args: unknown[]) => unknown }
    const launch = inner.launchProcess.bind(registry)
    inner.launchProcess = (...args) => (seen.push(args[4]), launch(...args))
    await registry.tools('fx', 'a-1', undefined, { sessionId: 'a-1', agentId: 'a' })
    await registry.closeInstances()
    const context = { sessionId: 'a-2', agentId: 'a' }
    await registry.tools('fx', 'a-2', undefined, context)
    assert.equal(seen.length, 1)
    await registry.clientFor('fx', 'a-2')
    assert.equal(seen[1], context)
  })
})
