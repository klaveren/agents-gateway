import assert from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { LiveBrowser, LiveBrowsers } from './LiveBrowser.Adapter'
import { BrowserProfileBusyError, BrowserProfiles, IBrowserProfileOwner } from './BrowserProfiles.Service'
import { PersonBrowsers } from './PersonBrowsers.Service'

let base: string
let root: string
let tmp: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gw-profiles-test-'))
  root = join(base, 'data', 'browser-profiles')
  tmp = join(base, 'tmp')
  mkdirSync(tmp)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const make = (owners: Record<string, IBrowserProfileOwner>) => {
  const profiles = new BrowserProfiles({ root: () => root })
  profiles.useOwner((sessionId) => owners[sessionId])
  return profiles
}

const theo = (projectId?: string): IBrowserProfileOwner => ({ agentId: 'theo', ...(projectId ? { projectId } : {}), keepLogin: true })

describe('BrowserProfiles — o perfil guardado do navegador', () => {
  it('desligado (ou conversa desconhecida): a pasta temporária de sempre, que o chamador apaga', () => {
    const profiles = make({ s1: { agentId: 'theo', projectId: 'alfa', keepLogin: false } })
    for (const id of ['s1', 'nenhuma']) {
      const profile = profiles.acquire(id, '/tmp/x/.browser')
      assert.equal(profile.kind, 'temp')
      assert.equal(profile.userDataDir, '/tmp/x/.browser')
      profile.release()
    }
    assert.equal(existsSync(root), false)
  })

  it('ligado: um perfil fixo por agente e por projeto (0700), que fica ao largar e volta na próxima conversa', () => {
    const profiles = make({ s1: theo('alfa'), s2: theo('alfa'), s3: theo('beta'), s4: theo() })
    const first = profiles.acquire('s1', '/t/1')
    assert.equal(first.kind, 'fixed')
    assert.equal(first.userDataDir, join(root, 'theo', 'alfa'))
    assert.equal(statSync(first.userDataDir).mode & 0o777, 0o700)
    assert.equal(statSync(root).mode & 0o777, 0o700)
    writeFileSync(join(first.userDataDir, 'Cookies'), 'login')
    first.release()
    first.release()
    assert.equal(readFileSync(join(root, 'theo', 'alfa', 'Cookies'), 'utf8'), 'login')

    const again = profiles.acquire('s2', '/t/2')
    assert.equal(again.kind, 'fixed')
    assert.equal(again.userDataDir, first.userDataDir)
    assert.equal(profiles.acquire('s3', '/t/3').userDataDir, join(root, 'theo', 'beta'))
    assert.equal(profiles.acquire('s4', '/t/4').userDataDir, join(root, 'theo', '_'))
  })

  it('o id não escapa da pasta dos perfis', () => {
    const profiles = make({ s1: { agentId: '../../etc', projectId: '../x', keepLogin: true } })
    assert.equal(profiles.acquire('s1', '/t').userDataDir, join(root, '______etc', '___x'))
  })

  it('apaga as travas de um Chromium que já fechou (outro host no pod novo, ou um que caiu)', () => {
    const dir = join(root, 'theo', 'alfa')
    mkdirSync(dir, { recursive: true })
    symlinkSync('outro-host-123', join(dir, 'SingletonLock'))
    writeFileSync(join(dir, 'DevToolsActivePort'), '9999\n/devtools/browser/velho')
    writeFileSync(join(dir, 'Cookies'), 'login')
    make({ s1: theo('alfa') }).acquire('s1', '/t')
    assert.equal(existsSync(join(dir, 'DevToolsActivePort')), false)
    assert.throws(() => statSync(join(dir, 'SingletonLock')))
    assert.equal(readFileSync(join(dir, 'Cookies'), 'utf8'), 'login')
  })

  it('em uso por outra conversa: recusa com o id de quem segura, sem criar cópia; a mesma conversa repete; largar libera', () => {
    const profiles = make({ s1: theo('alfa'), s2: theo('alfa') })
    const first = profiles.acquire('s1', '/t/1')
    writeFileSync(join(first.userDataDir, 'Cookies'), 'login')

    assert.throws(
      () => profiles.acquire('s2', '/t/2'),
      (error: unknown) =>
        error instanceof BrowserProfileBusyError &&
        error.holder === 's1' &&
        error.profile === 'principal' &&
        error.message.includes('Browser profile "principal" of theo') &&
        error.message.includes('browser_profile') &&
        error.message.includes('another conversation') &&
        !error.message.includes('s1'),
    )
    assert.equal(readdirSync(tmp).length, 0)

    // A mesma conversa pede de novo (a tela e o MCP dela): segue o fixo; só libera quando os dois largam.
    const again = profiles.acquire('s1', '/t/1')
    assert.equal(again.kind, 'fixed')
    assert.equal(profiles.heldBy('s1'), true)
    first.release()
    assert.throws(() => profiles.acquire('s2', '/t/2'), BrowserProfileBusyError)
    again.release()
    again.release()
    assert.equal(profiles.heldBy('s1'), false)

    const second = profiles.acquire('s2', '/t/2')
    assert.equal(second.kind, 'fixed')
    assert.equal(readFileSync(join(second.userDataDir, 'Cookies'), 'utf8'), 'login')
  })

  it('limpar: recusa com o perfil aberto; apaga o do projeto ou, com `null`, os de todos', () => {
    const profiles = make({ s1: theo('alfa'), s2: theo('beta') })
    const alfa = profiles.acquire('s1', '/t/1')
    const beta = profiles.acquire('s2', '/t/2')
    assert.equal(profiles.clear('theo', 'alfa'), false)
    assert.equal(profiles.clear('theo', null), false)
    alfa.release()
    assert.equal(profiles.clear('theo', 'alfa'), true)
    assert.equal(existsSync(join(root, 'theo', 'alfa')), false)
    assert.equal(existsSync(join(root, 'theo', 'beta')), true)
    assert.equal(profiles.clear('theo', null), false)
    beta.release()
    assert.equal(profiles.clear('theo', null), true)
    assert.equal(existsSync(join(root, 'theo')), false)
    // Nada guardado: limpar não é erro.
    assert.equal(profiles.clear('ninguem', 'alfa'), true)
  })
})

/** Um navegador de mentira: o teste nunca abre um Chromium de verdade. */
class FakeBrowser {
  person = false
  leases = 0
  touchedAt = 0
  watchers = 0
  private hooks: Array<() => void> = []
  alive = true
  readonly endpoint = 'http://127.0.0.1:9'
  lease() {
    this.leases += 1
  }
  release() {}
  onClosed(hook: () => void) {
    this.hooks.push(hook)
  }
  async navigate() {}
  async close() {
    this.alive = false
    for (const hook of this.hooks.splice(0)) hook()
  }
}

describe('PersonBrowsers com perfil guardado — a pessoa entra no site e vale para o agente', () => {
  it('abre no perfil do agente (o dono vem da rota), não apaga ao fechar e solta a trava', async () => {
    const profiles = make({})
    const launched: string[] = []
    const removed: string[] = []
    const fakes: FakeBrowser[] = []
    const service = new PersonBrowsers({
      desk: new LiveBrowsers(),
      resolve: () => ({ executable: '/fake/chrome', noSandbox: true, env: { HOME: '/h' } }),
      launch: async (options) => {
        launched.push(options.userDataDir)
        const fake = new FakeBrowser()
        fakes.push(fake)
        return fake as unknown as LiveBrowser
      },
      enabled: () => true,
      tmp: tmp,
      remove: (path) => removed.push(path),
      profiles,
    })
    await service.open('s1', undefined, theo('alfa'))
    assert.deepEqual(launched, [join(root, 'theo', 'alfa')])
    assert.equal(profiles.inUse('theo', 'alfa'), true)
    assert.equal(profiles.clear('theo', 'alfa'), false)
    await service.close('s1')
    assert.deepEqual(removed, [])
    assert.equal(existsSync(join(root, 'theo', 'alfa')), true)
    assert.equal(profiles.inUse('theo', 'alfa'), false)

    // Desligado: o temporário de sempre, apagado ao fechar.
    await service.open('s2', undefined, { agentId: 'theo', projectId: 'alfa', keepLogin: false })
    assert.equal(launched[1], join(tmp, 'gw-browser-s2'))
    await service.close('s2')
    assert.deepEqual(removed, [join(tmp, 'gw-browser-s2')])
  })

  it('perfil aberto em OUTRA conversa: a tela recusa (409) em vez de copiar', async () => {
    const profiles = make({})
    const service = new PersonBrowsers({
      desk: new LiveBrowsers(),
      resolve: () => ({ executable: '/fake/chrome', noSandbox: true, env: { HOME: '/h' } }),
      launch: async () => new FakeBrowser() as unknown as LiveBrowser,
      enabled: () => true,
      tmp,
      profiles,
    })
    await service.open('s1', undefined, theo('alfa'))
    await assert.rejects(
      () => service.open('s2', undefined, theo('alfa')),
      (error: unknown) => (error as { status?: number }).status === 409 && /another conversation/.test((error as Error).message) && !/s1/.test((error as Error).message),
    )
    // A mesma conversa reaproveita o navegador que já tem.
    await service.open('s1', undefined, theo('alfa'))
  })

  it('não fecha por ociosidade com razão para ficar (vigia); volta a contar depois', async () => {
    let clock = 0
    let keep = true
    const fake = new FakeBrowser()
    const service = new PersonBrowsers({
      desk: new LiveBrowsers(),
      resolve: () => ({ executable: '/fake/chrome', noSandbox: true, env: { HOME: '/h' } }),
      launch: async () => fake as unknown as LiveBrowser,
      enabled: () => true,
      tmp,
      remove: () => undefined,
      idleMs: 1000,
      now: () => clock,
      keepAlive: () => keep,
    })
    await service.open('s1', undefined, { agentId: 'theo', keepLogin: false })
    clock = 5000
    assert.equal(await service.sweep(), 0)
    keep = false
    clock = 5500
    assert.equal(await service.sweep(), 0)
    clock = 6100
    assert.equal(await service.sweep(), 1)
    service.stop()
  })

  describe('perfis nomeados', () => {
    it('sem escolha: o principal é o caminho antigo, sem mover nada', () => {
      const profiles = make({ s1: theo('alfa') })
      const legacy = join(root, 'theo', 'alfa')
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'Cookies'), 'whatsapp')
      const profile = profiles.acquire('s1', '/t/1')
      assert.equal(profile.userDataDir, legacy)
      assert.equal(readFileSync(join(legacy, 'Cookies'), 'utf8'), 'whatsapp')
      assert.equal(profiles.chosen('s1'), 'principal')
      assert.deepEqual(profiles.list('theo', 'alfa'), [{ name: 'principal', holder: 's1' }])
    })

    it('duas conversas com perfis diferentes abrem ao mesmo tempo; o mesmo perfil continua exclusivo', () => {
      const profiles = make({ s1: theo('alfa'), s2: theo('alfa'), s3: theo('alfa') })
      assert.equal(profiles.choose('s2', theo('alfa'), 'Reservas'), true)
      assert.equal(profiles.choose('s3', theo('alfa'), 'reservas'), true)
      const a = profiles.acquire('s1', '/t/1')
      const b = profiles.acquire('s2', '/t/2')
      assert.equal(a.userDataDir, join(root, 'theo', 'alfa'))
      assert.equal(b.userDataDir, join(root, 'theo', 'alfa~reservas'))
      assert.throws(
        () => profiles.acquire('s3', '/t/3'),
        (error: unknown) => error instanceof BrowserProfileBusyError && error.holder === 's2' && error.profile === 'reservas' && error.message.includes('"reservas"'),
      )
      assert.deepEqual(profiles.list('theo', 'alfa'), [
        { name: 'principal', holder: 's1' },
        { name: 'reservas', holder: 's2' },
      ])
      b.release()
      assert.equal(profiles.acquire('s3', '/t/3').userDataDir, b.userDataDir)
    })

    it('a escolha persiste, recusa com o navegador aberto e nome ruim vira slug ou erro', () => {
      const profiles = make({ s1: theo('alfa') })
      assert.equal(profiles.choose('s1', theo('alfa'), 'Reservas & Voos'), true)
      assert.equal(profiles.chosen('s1'), 'reservas-voos')
      assert.equal(new BrowserProfiles({ root: () => root }).chosen('s1'), 'reservas-voos')
      const open = profiles.acquire('s1', '/t/1')
      assert.equal(profiles.choose('s1', theo('alfa'), 'principal'), false)
      assert.equal(profiles.chosen('s1'), 'reservas-voos')
      open.release()
      assert.equal(profiles.choose('s1', theo('alfa'), 'principal'), true)
      assert.equal(profiles.chosen('s1'), 'principal')
      assert.equal(profiles.choose('s1', theo('alfa'), '../../etc'), true)
      assert.equal(profiles.chosen('s1'), 'etc')
      assert.equal(existsSync(join(root, 'theo', 'alfa~etc')), true)
      assert.throws(() => profiles.choose('s1', theo('alfa'), '***'), /invalid/)
    })

    it('apagar um perfil: recusa em uso, apaga só ele e a conversa volta ao principal', () => {
      const profiles = make({ s1: theo('alfa'), s2: theo('alfa') })
      profiles.choose('s2', theo('alfa'), 'reservas')
      const open = profiles.acquire('s2', '/t/2')
      writeFileSync(join(open.userDataDir, 'Cookies'), 'x')
      assert.equal(profiles.remove('theo', 'alfa', 'reservas'), false)
      assert.equal(existsSync(open.userDataDir), true)
      open.release()
      assert.equal(profiles.remove('theo', 'alfa', 'reservas'), true)
      assert.equal(existsSync(open.userDataDir), false)
      assert.equal(profiles.chosen('s2'), 'principal')
      assert.equal(profiles.clear('theo', 'alfa'), true)
    })

    it('limpar o projeto apaga todos os perfis dele, e nenhum de outro projeto', () => {
      const profiles = make({ s1: theo('alfa'), s2: theo('beta') })
      profiles.choose('s1', theo('alfa'), 'reservas')
      profiles.acquire('s1', '/t/1').release()
      profiles.acquire('s2', '/t/2').release()
      assert.equal(profiles.clear('theo', 'alfa'), true)
      assert.equal(existsSync(join(root, 'theo', 'alfa~reservas')), false)
      assert.equal(existsSync(join(root, 'theo', 'beta')), true)
    })
  })
})

describe('BrowserProfiles — tomar o perfil de quem está parado', () => {
  it('dono parado: largado na hora; dono rodando: recusa; tela aberta: recusa', async () => {
    const profiles = make({ s1: theo('alfa'), s2: theo('alfa') })
    profiles.choose('s1', theo('alfa'), 'reservas')
    profiles.choose('s2', theo('alfa'), 'reservas')
    const running = new Set<string>()
    const panels = new Set<string>()
    let held = profiles.acquire('s1', '/t/1')
    profiles.useRunning((id) => running.has(id))
    profiles.useReclaim(async (holder) => {
      if (panels.has(holder)) return 'the open browser panel'
      held.release()
      return undefined
    })
    running.add('s1')
    await assert.rejects(profiles.acquireReclaiming('s2', '/t/2'), (error: unknown) => error instanceof BrowserProfileBusyError && /running turn/.test(error.message))
    running.clear()
    panels.add('s1')
    await assert.rejects(profiles.acquireReclaiming('s2', '/t/2'), (error: unknown) => error instanceof BrowserProfileBusyError && /browser panel/.test(error.message))
    panels.clear()
    const taken = await profiles.acquireReclaiming('s2', '/t/2')
    assert.equal(taken.kind, 'fixed')
    assert.ok(profiles.heldBy('s2') && !profiles.heldBy('s1'))
    held = taken
  })

  it('o principal nunca é tomado, nem de conversa parada', async () => {
    const profiles = make({ s1: theo('alfa'), s2: theo('alfa') })
    const held = profiles.acquire('s1', '/t/1')
    let reclaimed = 0
    profiles.useRunning(() => false)
    profiles.useReclaim(async () => {
      reclaimed++
      held.release()
      return undefined
    })
    await assert.rejects(
      profiles.acquireReclaiming('s2', '/t/2'),
      (error: unknown) => error instanceof BrowserProfileBusyError && error.profile === 'principal' && /never taken/.test(error.message),
    )
    assert.equal(reclaimed, 0)
    assert.ok(profiles.heldBy('s1'))
    held.release()
  })
})
