import assert from 'node:assert'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { IMcpProcess, IMcpServerConfig } from '@domain/models/McpServer.Model'
import { SqliteCredentialStore } from '@infra/persistence/Sqlite.CredentialStore'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { SecretBox } from '@infra/secrets/Aes.SecretBox'
import { installDir, exactPackageSpec, installPackage, installStatus, resolveCommand } from './Mcp.Install'
import { McpRegistry } from './Mcp.Registry'
import { projectWorkspacePath } from '@infra/adapters/support/Subscription.Workspace'

/** Um MCP de verdade, pelo stdio: `whoami` devolve o pid, o cwd e a variável `FIXTURE_TOKEN`. */
const SERVER_SOURCE = `
const { Server } = require(${JSON.stringify(resolve('node_modules/@modelcontextprotocol/sdk/dist/cjs/server/index.js'))})
const { StdioServerTransport } = require(${JSON.stringify(resolve('node_modules/@modelcontextprotocol/sdk/dist/cjs/server/stdio.js'))})
const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(resolve('node_modules/@modelcontextprotocol/sdk/dist/cjs/types.js'))})
const server = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'whoami', inputSchema: { type: 'object', properties: {} } }] }))
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, cwd: process.cwd(), token: process.env.FIXTURE_TOKEN ?? null, key: process.env.OPENAI_API_KEY ?? null }) }],
}))
server.connect(new StdioServerTransport())
`

describe('MCP processo local', () => {
  let root: string
  let script: string
  const previousDb = process.env.CONVERSATIONS_DB

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'gw-mcp-test-'))
    // A pasta de dados (e a de instalação) vem do banco: aqui, a temporária.
    process.env.CONVERSATIONS_DB = join(root, 'gateway.db')
    script = join(root, 'fixture-server.cjs')
    writeFileSync(script, SERVER_SOURCE)
  })
  after(() => {
    process.env.CONVERSATIONS_DB = previousDb
    rmSync(root, { recursive: true, force: true })
  })

  const registryWith = (proc: Partial<IMcpProcess>) => {
    const servers = new SqliteMcpServerRepository(':memory:')
    const secrets = new SqliteCredentialStore(new SecretBox(randomBytes(32)), ':memory:')
    const config: IMcpServerConfig = {
      id: 'fx',
      name: 'Fixture',
      kind: 'process',
      process: { command: process.execPath, args: [script], env: ['FIXTURE_TOKEN'], scope: 'conversation', ...proc },
      url: '',
      transport: 'auto',
      auth: 'none',
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    servers.insert(config)
    const registry = new McpRegistry(servers, secrets)
    // A conversa diz o projeto; o projeto dá o valor (ver `projectMcpEnv`). `s-c` é do projeto beta.
    registry.setSessionLookup((sessionId) => ({ agentId: 'a', metadata: { project: sessionId === 's-c' ? 'beta' : 'alfa' } }))
    registry.useProjectEnv((config, project) => (project && config.process?.env.includes('FIXTURE_TOKEN') ? { FIXTURE_TOKEN: `tok-${project}` } : ({} as Record<string, string>)))
    return registry
  }
  const whoami = async (registry: McpRegistry, sessionId: string) => {
    const client = await registry.clientFor('fx', sessionId)
    assert.ok(client, 'sem cliente')
    const result = (await client.callToolRaw('whoami', {})) as { content: Array<{ text: string }> }
    return JSON.parse(result.content[0].text) as { pid: number; cwd: string; token: string | null; key: string | null }
  }

  it('⛔ uma instância por conversa: processos e pastas separados; o valor do projeto da conversa chega, o `.env` do gateway não', async () => {
    const previousKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-nao-pode-vazar'
    const registry = registryWith({})
    try {
      const a = await whoami(registry, 's-a')
      const b = await whoami(registry, 's-b')
      assert.notStrictEqual(a.pid, b.pid)
      assert.notStrictEqual(a.cwd, b.cwd)
      assert.deepStrictEqual([a.token, a.key], ['tok-alfa', null])
      assert.strictEqual((await whoami(registry, 's-c')).token, 'tok-beta')
      assert.strictEqual((await whoami(registry, 's-a')).pid, a.pid)
      assert.strictEqual(registry.status()[0].instances, 3)

      assert.strictEqual(await registry.closeInstances({ serverId: 'fx' }), 3)
      assert.strictEqual(existsSync(a.cwd), false)
    } finally {
      process.env.OPENAI_API_KEY = previousKey
      await registry.closeInstances()
    }
  })

  it('⚖️ processo morto: a instância sai e a próxima chamada relança (sozinha, e também pelo monitor)', async () => {
    const registry = registryWith({})
    const silence = console.warn
    console.warn = () => undefined
    try {
      const first = await whoami(registry, 's-dead')
      process.kill(first.pid, 'SIGKILL')
      // O stdio fecha: o cliente cai na hora (sem esperar o monitor).
      const client = await registry.clientFor('fx', 's-dead')
      for (let i = 0; i < 100 && client?.isConnected(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
      assert.strictEqual(client?.isConnected(), false)
      const second = await whoami(registry, 's-dead')
      assert.notStrictEqual(second.pid, first.pid)
      assert.strictEqual(registry.status()[0].instances, 1)

      // Pelo monitor: a instância que não responde sai, e a conversa que viu a falha é avisada quando a nova sobe.
      process.kill(second.pid, 'SIGKILL')
      await new Promise((resolve) => setTimeout(resolve, 200))
      await registry.monitorTick()
      assert.strictEqual(registry.status()[0].instances, 0)
      registry.noteOutage('fx', 's-dead')
      const third = await whoami(registry, 's-dead')
      assert.notStrictEqual(third.pid, second.pid)
      assert.deepStrictEqual(registry.takeRecovered('s-dead'), ['fx'])
    } finally {
      console.warn = silence
      await registry.closeInstances()
    }
  })

  it('HOME só leitura (o do pod): o processo ganha a pasta de trabalho como HOME', async () => {
    const readOnly = join(root, 'home-ro')
    mkdirSync(readOnly, { mode: 0o500 })
    const previousHome = process.env.HOME
    process.env.HOME = readOnly
    // O fixture devolve o HOME no lugar do token.
    writeFileSync(join(root, 'home.cjs'), SERVER_SOURCE.replace('process.env.FIXTURE_TOKEN', 'process.env.HOME'))
    const registry = registryWith({ args: [join(root, 'home.cjs')] })
    try {
      const seen = await whoami(registry, 's-h')
      assert.strictEqual(realpathSync(seen.token ?? ''), realpathSync(seen.cwd))
    } finally {
      process.env.HOME = previousHome
      await registry.closeInstances()
    }
  })

  it('📸 Playwright MCP com projeto: o cwd é o `.tmp` do projeto (o `./x.png` cai lá), que fica; o HOME é a temporária, que vai', async () => {
    const readOnly = join(root, 'home-ro-pw')
    mkdirSync(readOnly, { mode: 0o500 })
    const previous = { home: process.env.HOME, live: process.env.GATEWAY_LIVE_BROWSER }
    process.env.HOME = readOnly
    process.env.GATEWAY_LIVE_BROWSER = '0'
    // O "pacote" instalado é o fixture (com shebang), que devolve o HOME e os argumentos.
    const dir = installDir('fx')
    const bin = join(root, 'pw-fixture.cjs')
    writeFileSync(bin, `#!${process.execPath}\n${SERVER_SOURCE.replace('process.env.FIXTURE_TOKEN', 'JSON.stringify({ home: process.env.HOME, argv: process.argv.slice(2) })')}`)
    chmodSync(bin, 0o755)
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', '@playwright', 'mcp'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '@playwright', 'mcp', 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '1.0.0', bin: { mcp: 'cli.js' } }))
    symlinkSync(bin, join(dir, 'node_modules', '.bin', 'mcp'))
    writeFileSync(join(dir, 'gateway-install.json'), JSON.stringify({ spec: '@playwright/mcp', name: '@playwright/mcp', version: '1.0.0', installedAt: new Date().toISOString() }))
    const registry = registryWith({ package: '@playwright/mcp', command: undefined, args: ['--headless'] })
    const output = join(projectWorkspacePath('alfa'), '.tmp')
    try {
      const seen = await whoami(registry, 's-pw')
      const { home, argv } = JSON.parse(seen.token ?? '{}') as { home: string; argv: string[] }
      assert.strictEqual(realpathSync(seen.cwd), realpathSync(output))
      assert.deepStrictEqual(argv.slice(-2), ['--output-dir', output])
      // ⛔ O HOME do pod (só leitura) não vira o `.tmp` do projeto: é a pasta temporária do processo.
      assert.notStrictEqual(realpathSync(home), realpathSync(output))
      await registry.closeInstances()
      assert.strictEqual(existsSync(output), true)
      assert.strictEqual(existsSync(home), false)
    } finally {
      process.env.HOME = previous.home
      if (previous.live === undefined) delete process.env.GATEWAY_LIVE_BROWSER
      else process.env.GATEWAY_LIVE_BROWSER = previous.live
      await registry.closeInstances()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('`shared` sem valor do projeto: um processo só para todas as conversas, na pasta do servidor', async () => {
    const registry = registryWith({ scope: 'shared', env: [] })
    try {
      const a = await whoami(registry, 's-a')
      const c = await whoami(registry, 's-c')
      assert.strictEqual(a.pid, c.pid)
      assert.ok(a.cwd.endsWith(join('mcp', 'fx', 'work')), a.cwd)
      assert.strictEqual(registry.status()[0].instances, 1)
    } finally {
      await registry.closeInstances()
    }
  })

  it('⛔ `shared` que pede valor ao projeto: UM POR PROJETO, cada um com o valor e a pasta do seu', async () => {
    const registry = registryWith({ scope: 'shared' })
    try {
      const a = await whoami(registry, 's-a')
      const b = await whoami(registry, 's-b')
      const c = await whoami(registry, 's-c')
      assert.strictEqual(a.pid, b.pid)
      assert.notStrictEqual(a.pid, c.pid)
      assert.deepStrictEqual([a.token, c.token], ['tok-alfa', 'tok-beta'])
      assert.ok(a.cwd.endsWith(join('mcp', 'fx', 'work', 'alfa')), a.cwd)
      assert.ok(c.cwd.endsWith(join('mcp', 'fx', 'work', 'beta')), c.cwd)
      assert.strictEqual(registry.status()[0].instances, 2)
    } finally {
      await registry.closeInstances()
    }
  })

  it('as fixas do MCP chegam a todo projeto, com o valor do cadastro', async () => {
    const registry = registryWith({ env: [], vars: { FIXTURE_TOKEN: 'fixo' } })
    try {
      assert.strictEqual((await whoami(registry, 's-a')).token, 'fixo')
    } finally {
      await registry.closeInstances()
    }
  })

  it('"Testar conexão" abre uma instância descartável (com os valores do projeto escolhido) e lista as ferramentas', async () => {
    const registry = registryWith({})
    const result = await registry.test('fx', undefined, 'alfa')
    assert.deepStrictEqual([result.ok, result.tools.map((tool) => tool.name)], [true, ['whoami']])
    assert.strictEqual(registry.status()[0].instances, 0)
  })

  it('comando que não sobe vira erro legível, com o stderr', async () => {
    writeFileSync(join(root, 'quebrado.cjs'), "console.error('faltou o navegador'); process.exit(3)")
    const registry = registryWith({ args: [join(root, 'quebrado.cjs')] })
    const result = await registry.test('fx')
    assert.strictEqual(result.ok, false)
    assert.match(result.message ?? '', /faltou o navegador/)
  })

  describe('instalação', () => {
    const fakeInstall = (id: string, name: string, bin: string | Record<string, string>, spec = `${name}@1.0.0`) => {
      const dir = installDir(id)
      const pkg = join(dir, 'node_modules', name)
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin }))
      for (const entry of typeof bin === 'string' ? [name.replace(/^@[^/]+\//, '')] : Object.keys(bin)) symlinkSync(script, join(dir, 'node_modules', '.bin', entry))
      writeFileSync(join(dir, 'gateway-install.json'), JSON.stringify({ spec, name, version: '1.0.0', installedAt: new Date().toISOString() }))
    }

    it('o bin do pacote: único, o de nome igual ao do pacote, ou o escolhido no `command`', () => {
      fakeInstall('um', '@escopo/mcp-um', 'cli.js')
      assert.ok(resolveCommand('um', { package: '@escopo/mcp-um@1.0.0' }).endsWith(join('.bin', 'mcp-um')))

      fakeInstall('varios', 'mcp-varios', { outro: 'a.js', 'mcp-varios': 'b.js' })
      assert.ok(resolveCommand('varios', { package: 'mcp-varios' }).endsWith(join('.bin', 'mcp-varios')))
      assert.ok(resolveCommand('varios', { package: 'mcp-varios', command: 'outro' }).endsWith(join('.bin', 'outro')))
      assert.throws(() => resolveCommand('varios', { package: 'mcp-varios', command: 'nao-tem' }), /has no bin named nao-tem/)
    })

    it('sem instalar: erro que manda instalar; pacote trocado no cadastro: `stale`', () => {
      assert.throws(() => resolveCommand('nunca', { package: 'x' }), /not installed yet/)
      assert.deepStrictEqual(installStatus('nunca', 'x'), { installed: false })
      fakeInstall('trocado', 'mcp-trocado', 'cli.js')
      assert.strictEqual(installStatus('trocado', 'mcp-trocado@1.0.0').stale, undefined)
      assert.strictEqual(installStatus('trocado', 'mcp-trocado@2.0.0').stale, true)
    })

    it('`npm install` de um pacote local (sem rede): instala, registra a versão e acha o bin', async () => {
      const source = join(root, 'pacote-local')
      mkdirSync(source, { recursive: true })
      writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'mcp-local-teste', version: '3.2.1', bin: { 'mcp-local-teste': 'server.cjs' } }))
      writeFileSync(join(source, 'server.cjs'), `#!/usr/bin/env node\n${SERVER_SOURCE}`, { mode: 0o755 })

      const result = await installPackage('local', source)
      assert.deepStrictEqual([result.ok, result.version], [true, '3.2.1'], result.log)
      assert.deepStrictEqual([installStatus('local', source).installed, installStatus('local', source).version], [true, '3.2.1'])
      assert.ok(resolveCommand('local', { package: source }).endsWith(join('.bin', 'mcp-local-teste')))

      // ⛔ C-2: do registro, só com versão exata (e o `npm install` vai com `--ignore-scripts`).
      for (const spec of ['@playwright/mcp', '@playwright/mcp@latest', 'mcp-x@^1.2.0', 'mcp-x@1'])
        assert.strictEqual((await installPackage('nunca-registro', spec)).ok, false, spec)
      assert.ok(exactPackageSpec('@playwright/mcp@0.0.41') && exactPackageSpec('mcp-x@1.2.3-beta.1'))

      const failed = await installPackage('local', join(root, 'nao-existe'))
      assert.strictEqual(failed.ok, false)
      assert.strictEqual(installStatus('local', source).version, '3.2.1', 'a instalação anterior fica de pé')
    })
  })
})
