import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { BrowserProfiles, type IBrowserProfile } from './BrowserProfiles.Service'
import { LiveBrowser, liveBrowsers } from './LiveBrowser.Adapter'
import { McpRegistry } from './Mcp.Registry'

/** Um navegador de mentira que solta o perfil ao fechar, como o de verdade. */
class FakeBrowser {
  watchers = 0
  touchedAt = 0
  closed = 0
  alive = true
  private hooks: Array<() => void> = []
  async close() {
    this.closed++
    this.alive = false
    for (const hook of this.hooks.splice(0)) hook()
  }
  onClosed(hook: () => void) {
    this.hooks.push(hook)
  }
}

let base: string
let previous: string | undefined
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gw-idle-'))
  previous = process.env.BROWSER_IDLE_RELEASE_MS
  process.env.BROWSER_IDLE_RELEASE_MS = '1000'
})
afterEach(() => {
  if (previous === undefined) delete process.env.BROWSER_IDLE_RELEASE_MS
  else process.env.BROWSER_IDLE_RELEASE_MS = previous
  rmSync(base, { recursive: true, force: true })
})

function setup(sessionId: string) {
  const registry = new McpRegistry(new SqliteMcpServerRepository(':memory:'), { get: () => undefined })
  const profiles = new BrowserProfiles({ root: () => join(base, 'profiles') })
  profiles.useOwner(() => ({ agentId: 'clara', projectId: 'alfa', keepLogin: true }))
  registry.profiles = profiles
  const running = new Set<string>()
  profiles.useRunning((id) => running.has(id))
  const fake = new FakeBrowser()
  const held: IBrowserProfile = profiles.acquire(sessionId, '/t')
  fake.onClosed(() => held.release())
  const browser = fake as unknown as LiveBrowser
  liveBrowsers().register(sessionId, browser)
  return { registry, profiles, running, fake, browser }
}

const OLD = () => Date.now() - 5000

describe('McpRegistry — perfil guardado de conversa parada', () => {
  it('parada além do prazo: o navegador fecha e o perfil é largado', async () => {
    const { registry, profiles, fake } = setup('idle-1')
    fake.touchedAt = OLD()
    assert.equal(await registry.releaseIdleBrowsers(), 1)
    assert.equal(fake.closed, 1)
    assert.ok(!profiles.heldBy('idle-1'))
  })

  it('uso recente: não larga', async () => {
    const { registry, profiles, fake } = setup('idle-2')
    fake.touchedAt = Date.now()
    assert.equal(await registry.releaseIdleBrowsers(), 0)
    assert.ok(profiles.heldBy('idle-2'))
  })

  it('turno rodando: nunca larga, por mais velho que seja', async () => {
    const { registry, profiles, fake, running } = setup('idle-3')
    fake.touchedAt = OLD()
    running.add('idle-3')
    assert.equal(await registry.releaseIdleBrowsers(), 0)
    assert.equal(fake.closed, 0)
    assert.ok(profiles.heldBy('idle-3'))
  })

  it('a tela da pessoa aberta no navegador bloqueia a soltura (prazo e sob demanda)', async () => {
    const { registry, profiles, fake } = setup('idle-4')
    fake.touchedAt = OLD()
    fake.watchers = 1
    assert.equal(await registry.releaseIdleBrowsers(), 0)
    assert.equal(await registry.releaseIdleBrowser('idle-4'), 'the open browser panel')
    assert.equal(fake.closed, 0)
    assert.ok(profiles.heldBy('idle-4'))
    fake.watchers = 0
    assert.equal(await registry.releaseIdleBrowser('idle-4'), undefined)
    assert.ok(!profiles.heldBy('idle-4'))
  })

  it('vigia ativa: nem o prazo nem a soltura sob demanda largam', async () => {
    const { registry, profiles, fake } = setup('idle-5')
    registry.useKeepAlive(() => true)
    fake.touchedAt = OLD()
    assert.equal(await registry.releaseIdleBrowsers(), 0)
    assert.equal(await registry.releaseIdleBrowser('idle-5'), 'an active watch')
    assert.equal(fake.closed, 0)
    assert.ok(profiles.heldBy('idle-5'))
  })
})
