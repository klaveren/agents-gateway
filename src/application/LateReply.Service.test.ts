import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { SqliteLateReplyRepository } from '@infra/persistence/Sqlite.LateReplyRepository'
import { LateReplyService, TLateReplyOutcome } from './LateReply.Service'

describe('LateReplyService: a resposta que não pôde entrar', () => {
  it('⛔ drenando nada entra; o processo novo entrega o que o anterior guardou, uma vez', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'late-'))
    try {
      const file = join(dir, 'gateway.db')
      const before: string[] = []
      const old = new LateReplyService({
        repository: new SqliteLateReplyRepository(file),
        draining: () => true,
        deliver: async (_id, text) => (before.push(text), 'delivered'),
      })
      old.keep('mae', 'pronto')
      await old.tick()
      assert.deepStrictEqual(before, [])

      const after: Array<[string, string]> = []
      const fresh = new LateReplyService({ repository: new SqliteLateReplyRepository(file), deliver: async (id, text) => (after.push([id, text]), 'delivered') })
      await fresh.tick()
      await fresh.tick()
      assert.deepStrictEqual(after, [['mae', 'pronto']])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const setup = (answer: () => TLateReplyOutcome | Error) => {
    let now = new Date('2026-12-26T12:00:00Z')
    const seen: string[] = []
    const service = new LateReplyService({
      repository: new SqliteLateReplyRepository(),
      now: () => now,
      deliver: async (_id, text) => {
        seen.push(text)
        const outcome = answer()
        if (outcome instanceof Error) throw outcome
        return outcome
      },
    })
    return { service, seen, pass: (minutes: number) => (now = new Date(now.getTime() + minutes * 60_000)) }
  }

  it('conversa ocupada: espera quanto for, sem gastar tentativa; duas para a mesma conversa entram na ordem, uma por vez', async () => {
    let outcome: TLateReplyOutcome = 'busy'
    const { service, seen } = setup(() => outcome)
    service.keep('mae', 'um')
    service.keep('mae', 'dois')
    for (let i = 0; i < 20; i++) await service.tick()
    assert.ok(seen.every((text) => text === 'um'))
    outcome = 'delivered'
    seen.length = 0
    await service.tick()
    assert.deepStrictEqual(seen, ['um'])
    await service.tick()
    assert.deepStrictEqual(seen, ['um', 'dois'])
  })

  it('falha: espera mais a cada vez e desiste no fim; conversa apagada ou arquivada sai na hora', async () => {
    const failing = setup(() => new Error('fora'))
    failing.service.keep('mae', 'um')
    await failing.service.tick()
    await failing.service.tick()
    assert.strictEqual(failing.seen.length, 1)
    for (let i = 0; i < 30; i++) {
      failing.pass(31)
      await failing.service.tick()
    }
    assert.strictEqual(failing.seen.length, 12)

    const archived = setup(() => 'archived')
    archived.service.keep('mae', 'um')
    await archived.service.tick()
    await archived.service.tick()
    assert.strictEqual(archived.seen.length, 1)
  })
})
