import assert from 'node:assert'
import { describe, it } from 'node:test'
import type { ISelfReply, TSelfApi } from './Self.Api'
import { administers } from './SelfMcp.Controller'

/** A API de mentira: as respostas de cada caminho, na ordem (a última se repete). */
function api(answers: Record<string, Array<ISelfReply | Error>>): { call: TSelfApi; asked: string[] } {
  const asked: string[] = []
  const call: TSelfApi = async (_method, path) => {
    asked.push(path)
    const list = answers[path]!
    const answer = list.length > 1 ? list.shift()! : list[0]!
    if (answer instanceof Error) throw answer
    return answer
  }
  return { call, asked }
}
const ok = (result: unknown = {}): ISelfReply => ({ ok: true, status: 200, result })
const no = (status: number): ISelfReply => ({ ok: false, status })

describe('administers — quem vê as ferramentas de administrador no MCP do gateway', () => {
  it('o admin do gateway, o de um projeto e quem não administra nada', async () => {
    assert.deepStrictEqual(await administers(api({ '/settings': [ok()] }).call), { gateway: true, admin: true })
    assert.deepStrictEqual(await administers(api({ '/settings': [no(404)], '/projects': [ok([{ role: 'member' }, { role: 'admin' }])] }).call), { gateway: false, admin: true })
    for (const status of [401, 403, 404]) {
      const { call, asked } = api({ '/settings': [no(status)], '/projects': [ok([{ role: 'member' }])] })
      assert.deepStrictEqual(await administers(call), { gateway: false, admin: false })
      assert.deepStrictEqual(asked, ['/settings', '/projects'], 'o "não" vale na primeira')
    }
  })

  it('⛔ a API que falhou não quer dizer "não administra": pergunta de novo', async () => {
    for (const failure of [no(500), no(503), no(429), new Error('fetch failed')]) {
      const { call, asked } = api({ '/settings': [failure, ok()] })
      assert.deepStrictEqual(await administers(call, [0, 0]), { gateway: true, admin: true })
      assert.strictEqual(asked.length, 2)
    }
  })

  it('⛔ falhou sempre: erro, e nunca uma lista sem as ferramentas de admin', async () => {
    await assert.rejects(administers(api({ '/settings': [no(500)] }).call, [0, 0]), /GET \/settings failed \(500\)/)
    await assert.rejects(administers(api({ '/settings': [no(404)], '/projects': [new Error('fetch failed')] }).call, [0, 0]), /GET \/projects failed \(0\)/)
  })
})
