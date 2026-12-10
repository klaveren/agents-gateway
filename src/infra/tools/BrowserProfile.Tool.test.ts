import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { BrowserProfiles, type IBrowserProfile, type IBrowserProfileOwner } from '@infra/mcp/BrowserProfiles.Service'
import { browserProfileTool } from './BrowserProfile.Tool'

let base: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gw-bp-tool-'))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const theo: IBrowserProfileOwner = { agentId: 'theo', projectId: 'alfa', keepLogin: true }

function setup(owners: Record<string, IBrowserProfileOwner> = { s1: theo, s2: theo }) {
  const profiles = new BrowserProfiles({ root: () => join(base, 'browser-profiles') })
  profiles.useOwner((id) => owners[id])
  const open = new Map<string, IBrowserProfile>()
  const closed: string[] = []
  const running = new Set<string>()
  const panels = new Set<string>()
  const watches = new Set<string>()
  profiles.useRunning((id) => running.has(id))
  const tool = browserProfileTool({
    profiles,
    releaseIdle: async (id) => {
      if (panels.has(id)) return 'the open browser panel'
      if (watches.has(id)) return 'an active watch'
      closed.push(id)
      open.get(id)?.release()
      open.delete(id)
      return undefined
    },
    closeBrowser: async (id) => {
      closed.push(id)
      open.get(id)?.release()
      open.delete(id)
    },
  })
  const openBrowser = (id: string) => open.set(id, profiles.acquire(id, '/tmp/x'))
  const run = (id: string, args: Record<string, unknown> = {}) => tool.execute(args, { sessionId: id, agentId: 'theo' } as never)
  return { profiles, tool, run, closed, openBrowser, running, panels, watches }
}

describe('browser_profile', () => {
  it('lista: o principal, os criados, qual a conversa usa e quem segura', async () => {
    const { run, profiles, openBrowser } = setup()
    profiles.choose('s2', theo, 'viagem')
    openBrowser('s2')
    const listed = await run('s1')
    assert.strictEqual(listed.status, 'success')
    assert.match(listed.result, /- principal \(this conversation\)/)
    assert.match(listed.result, /- viagem \(in use by another conversation\)/)
    assert.doesNotMatch(listed.result, /s2/)
  })

  it('cria e troca: slug, escolha gravada (a tela lê a mesma), sem navegador aberto não fecha nada', async () => {
    const { run, profiles, closed } = setup()
    const done = await run('s1', { name: 'Viagem Férias' })
    assert.strictEqual(done.status, 'success')
    assert.match(done.result, /"viagem-ferias"/)
    assert.strictEqual(profiles.chosen('s1'), 'viagem-ferias')
    assert.ok(profiles.list('theo', 'alfa').some((info) => info.name === 'viagem-ferias'))
    assert.strictEqual(profiles.chosen('s2'), 'principal')
    assert.deepStrictEqual(closed, ['s1'])
  })

  it('com o navegador aberto: fecha, larga o perfil e troca', async () => {
    const { run, profiles, closed, openBrowser } = setup()
    openBrowser('s1')
    assert.ok(profiles.heldBy('s1'))
    const done = await run('s1', { name: 'viagem' })
    assert.strictEqual(done.status, 'success')
    assert.deepStrictEqual(closed, ['s1'])
    assert.ok(!profiles.heldBy('s1'))
    assert.strictEqual(profiles.chosen('s1'), 'viagem')
  })

  it('perfil de OUTRA conversa: recusa, diz para usar outro, e não fecha o navegador desta', async () => {
    const { run, profiles, closed, openBrowser, running } = setup()
    openBrowser('s1') // principal, segurado por s1
    running.add('s1')
    const refused = await run('s2', { name: 'principal' })
    assert.strictEqual(refused.status, 'error')
    assert.match(refused.result, /running turn in another conversation/)
    assert.doesNotMatch(refused.result, /s1/, 'R7: o id da conversa de outra pessoa não vaza')
    assert.match(refused.result, /browser_profile/)
    assert.deepStrictEqual(closed, [])
    assert.strictEqual(profiles.chosen('s2'), 'principal')
    // criar outro funciona
    assert.strictEqual((await run('s2', { name: 'viagem' })).status, 'success')
    assert.strictEqual(profiles.chosen('s2'), 'viagem')
  })

  it('o mesmo perfil: nada muda e nada fecha', async () => {
    const { run, closed, openBrowser } = setup()
    openBrowser('s1')
    for (const name of ['principal', 'Principal']) {
      const same = await run('s1', { name })
      assert.strictEqual(same.status, 'success')
      assert.match(same.result, /already uses/)
    }
    assert.deepStrictEqual(closed, [])
  })

  it('sem keepLogin (ou fora de conversa): recusa; o aviso de troca do agente chega ao ouvinte', async () => {
    const { run, profiles } = setup({ s1: { ...theo, keepLogin: false }, s2: theo })
    assert.strictEqual((await run('s1', { name: 'x' })).status, 'error')
    assert.strictEqual((await run('nenhuma')).status, 'error')
    const heard: string[] = []
    profiles.onAgentChoice((id, profile) => heard.push(`${id}:${profile}`))
    await run('s2', { name: 'viagem' })
    profiles.choose('s2', theo, 'outro') // a pessoa: não avisa
    assert.deepStrictEqual(heard, ['s2:viagem'])
  })

  it('nome inválido: erro, nada gravado', async () => {
    const { run, profiles } = setup()
    assert.strictEqual((await run('s1', { name: '***' })).status, 'error')
    assert.strictEqual(profiles.chosen('s1'), 'principal')
  })

  it('o dono PARADO: o perfil é largado na hora e a conversa o usa', async () => {
    const { run, profiles, closed, openBrowser } = setup()
    openBrowser('s1')
    const done = await run('s2', { name: 'principal' })
    assert.strictEqual(done.status, 'success')
    assert.deepStrictEqual(closed, ['s1'])
    assert.ok(!profiles.heldBy('s1'))
  })

  it('o dono parado, mas com a tela aberta no navegador: recusa e não fecha', async () => {
    const { run, closed, openBrowser, panels } = setup()
    openBrowser('s1')
    panels.add('s1')
    const refused = await run('s2', { name: 'principal' })
    assert.strictEqual(refused.status, 'error')
    assert.match(refused.result, /open browser panel/)
    assert.deepStrictEqual(closed, [])
  })

  it('o dono parado, mas com vigia ativa: recusa e não fecha', async () => {
    const { run, closed, openBrowser, watches } = setup()
    openBrowser('s1')
    watches.add('s1')
    const refused = await run('s2', { name: 'principal' })
    assert.strictEqual(refused.status, 'error')
    assert.match(refused.result, /active watch/)
    assert.deepStrictEqual(closed, [])
  })
})
