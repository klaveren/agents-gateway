import assert from 'node:assert'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { startMemoryWatch, topStacks } from './Memory.Watch'

describe('Memory.Watch', () => {
  it('topStacks soma por pilha e ordena pelo que mais segura memória', () => {
    const frame = (functionName: string, url = '/opt/agents-gateway/dist/x.js') => ({ functionName, url, lineNumber: 9 })
    const head = {
      callFrame: frame('(root)', ''),
      selfSize: 0,
      children: [
        { callFrame: frame('push'), selfSize: 300, children: [{ callFrame: frame('grow'), selfSize: 700 }] },
        { callFrame: frame('small'), selfSize: 10 },
      ],
    }
    const top = topStacks(head)
    assert.deepStrictEqual(
      top.map((item) => item.bytes),
      [700, 300, 10],
    )
    assert.strictEqual(top[0].stack, 'grow dist/x.js:10 ← push dist/x.js:10')
  })

  it('passou do degrau: escreve no log as pilhas e grava o perfil', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memwatch-'))
    const lines: string[] = []
    const hold: unknown[] = []
    for (let i = 0; i < 2000; i += 1) hold.push(new Array(256).fill(i))
    const stop = startMemoryWatch({ dir, fromMb: 0, stepMb: 100_000, everyMs: 20, samplingBytes: 1024, log: (line) => lines.push(line) })
    for (let i = 0; i < 2000; i += 1) hold.push(new Array(256).fill(i))
    await new Promise((resolve) => setTimeout(resolve, 300))
    stop()
    assert.ok(hold.length)
    assert.ok(
      lines.some((line) => line.startsWith('[memória] heap')),
      lines.join('\n'),
    )
    assert.strictEqual(readdirSync(dir).filter((name) => name.endsWith('.heapprofile')).length, 1)
    rmSync(dir, { recursive: true, force: true })
  })
})
