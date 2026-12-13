import assert from 'node:assert'
import { describe, it } from 'node:test'
import { FramePacer, IPacerTimers } from './Frame.Pacer'

function fakeTimers() {
  const pending = new Map<number, () => void>()
  let next = 0
  const timers: IPacerTimers = {
    setTimeout: (fn) => {
      next += 1
      pending.set(next, fn)
      return next
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
  }
  const fire = () => {
    const due = [...pending.entries()]
    pending.clear()
    for (const [, fn] of due) fn()
  }
  return { timers, fire, armed: () => pending.size }
}

describe('FramePacer', () => {
  it('🚦 manda até a janela sem confirmação; o resto fica só o último, que sai na confirmação', () => {
    const sent: Array<[string, number]> = []
    const { timers } = fakeTimers()
    const pacer = new FramePacer<string>((frame, seq) => sent.push([frame, seq]), 2, 3_000, timers)
    for (const frame of ['a', 'b', 'c', 'd', 'e']) pacer.push(frame)
    assert.deepStrictEqual(sent, [
      ['a', 1],
      ['b', 2],
    ])
    pacer.ack(1)
    assert.deepStrictEqual(sent.at(-1), ['e', 3])
    pacer.ack(3)
    assert.strictEqual(sent.length, 3)
    pacer.push('f')
    assert.deepStrictEqual(sent.at(-1), ['f', 4])
  })

  it('🔢 confirmação velha, repetida ou de quadro que não saiu não abre a janela', () => {
    const sent: number[] = []
    const { timers } = fakeTimers()
    const pacer = new FramePacer<string>((_frame, seq) => sent.push(seq), 1, 3_000, timers)
    pacer.push('a')
    pacer.push('b')
    pacer.ack(5)
    pacer.ack(0)
    pacer.ack(Number.NaN)
    assert.deepStrictEqual(sent, [1])
    pacer.ack(1)
    pacer.ack(1)
    assert.deepStrictEqual(sent, [1, 2])
  })

  it('⏱️ sem confirmação no tempo, o último sai assim mesmo (a tela nunca congela); tudo confirmado, o relógio para', () => {
    const sent: string[] = []
    const { timers, fire, armed } = fakeTimers()
    const pacer = new FramePacer<string>((frame) => sent.push(frame), 1, 3_000, timers)
    pacer.push('a')
    pacer.push('b')
    assert.strictEqual(armed(), 1)
    fire()
    assert.deepStrictEqual(sent, ['a', 'b'])
    pacer.ack(2)
    assert.strictEqual(armed(), 0)
  })

  it('🛑 parado, nada mais sai e o relógio some', () => {
    const sent: string[] = []
    const { timers, armed } = fakeTimers()
    const pacer = new FramePacer<string>((frame) => sent.push(frame), 1, 3_000, timers)
    pacer.push('a')
    pacer.push('b')
    pacer.stop()
    assert.strictEqual(armed(), 0)
    pacer.ack(1)
    assert.deepStrictEqual(sent, ['a'])
  })
})
