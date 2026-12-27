import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { LiveBrowser, LiveBrowsers } from '@infra/mcp/LiveBrowser.Adapter'
import { SqliteOpenBrowserRepository } from '@infra/persistence/Sqlite.OpenBrowserRepository'
import { BROWSER_CUT_NOTICE, OpenBrowserService } from './OpenBrowser.Service'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('OpenBrowserService: o navegador que o reinício fechou', () => {
  const setup = (file: string, watching: string[], forgetMs?: number) => {
    const told: Array<[string, string]> = []
    const repository = new SqliteOpenBrowserRepository(file)
    const service = new OpenBrowserService({ repository, watching: (id) => watching.includes(id), notify: (id, text) => void told.push([id, text]), forgetMs })
    return { service, repository, told }
  }

  it('o processo novo avisa, uma vez, só quem tinha navegador aberto e vigia ativa', () => {
    const dir = mkdtempSync(join(tmpdir(), 'browsers-'))
    try {
      const file = join(dir, 'gateway.db')
      const old = setup(file, [])
      old.service.opened('com-vigia')
      old.service.opened('sem-vigia')

      const fresh = setup(file, ['com-vigia', 'sem-navegador'])
      assert.strictEqual(fresh.service.recover(), 1)
      assert.deepStrictEqual(fresh.told, [['com-vigia', BROWSER_CUT_NOTICE]])
      assert.strictEqual(fresh.service.recover(), 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fechado de propósito sai do registro; caído junto com o gateway, ainda não', async () => {
    const { service, repository } = setup(':memory:', [], 20)
    service.opened('a')
    service.closed('a')
    assert.deepStrictEqual(repository.list(), ['a'])
    await pause(60)
    assert.deepStrictEqual(repository.list(), [])
  })

  it('reaberto dentro do prazo continua no registro', async () => {
    const { service, repository } = setup(':memory:', [], 20)
    service.opened('a')
    service.closed('a')
    service.opened('a')
    await pause(60)
    assert.deepStrictEqual(repository.list(), ['a'])
  })

  it('o balcão anota quem abre e quem fecha, e ignora o navegador que já não é o da conversa', () => {
    const seen: string[] = []
    const desk = new LiveBrowsers()
    desk.useLedger({ opened: (id) => seen.push(`abriu ${id}`), closed: (id) => seen.push(`fechou ${id}`) })
    const first = {} as LiveBrowser
    const second = {} as LiveBrowser
    desk.register('a', first)
    desk.register('a', second)
    desk.unregister('a', first)
    desk.unregister('a', second)
    assert.deepStrictEqual(seen, ['abriu a', 'abriu a', 'fechou a'])
  })

  it('o banco com defeito não impede o navegador nem o boot', () => {
    const boom = () => {
      throw new Error('disco cheio')
    }
    const service = new OpenBrowserService({ repository: { add: boom, remove: boom, list: boom }, watching: () => true, notify: () => undefined })
    service.opened('a')
    assert.strictEqual(service.recover(), 0)
  })
})
