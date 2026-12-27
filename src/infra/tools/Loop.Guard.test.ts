import assert from 'node:assert'
import { describe, it } from 'node:test'
import { callSignature } from '@domain/Loop.Policy'
import { makeLocalTools } from './Local.Tools'
import { LoopGuard } from './Loop.Guard'

describe('LoopGuard — o detector de laço', () => {
  const limits = () => ({ refuseAt: 4, stopAt: 6, maxErrors: 8 })

  it('a espera com tempo do bash_logs tem folga, mas não é infinita; sem tempo, recusa na 4ª', () => {
    const guard = new LoopGuard(() => ({ refuseAt: 4, stopAt: 6, maxErrors: 8 }))
    guard.open('s')
    const wait = { id: 'a', waitSeconds: 150 }
    for (let turn = 1; turn < 40; turn++) assert.strictEqual(guard.check('s', 'bash_logs', wait), undefined)
    assert.match(guard.check('s', 'bash_logs', wait)!, /loop detector/)
    assert.strictEqual(guard.stopReason('s'), undefined)
    for (let turn = 1; turn < 4; turn++) assert.strictEqual(guard.check('s', 'bash_logs', { id: 'b' }), undefined)
    assert.match(guard.check('s', 'bash_logs', { id: 'b' })!, /loop detector/)
  })

  it('a 4ª chamada idêntica é recusada; a 6ª para o turno; argumentos diferentes contam à parte', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    const verdicts = Array.from({ length: 6 }, () => guard.check('s', 'run_bash', { command: 'cat x' }))
    assert.deepStrictEqual(
      verdicts.map((verdict) => !!verdict),
      [false, false, false, true, true, true],
    )
    assert.match(verdicts[3]!, /identical call #4 in this turn \(3 before\)/)
    assert.match(verdicts[3]!, /1 more refusal, then identical call #6 stops your turn/)
    assert.match(verdicts[4]!, /The next identical call \(#6\) stops your turn/)
    assert.match(verdicts[3]!, /bash_start and bash_logs/)
    // ⛔ Nada de "encerre dizendo quando retomar": sem vigia armada, o agente não promete avisar.
    assert.match(verdicts[3]!, /arm a watch \(watch_start, wake_me\)/)
    assert.match(verdicts[3]!, /Without an armed watch, do not promise to notify/)
    assert.match(guard.stopReason('s') ?? '', /run_bash \{"command":"cat x"\} repetido 6 vezes/)
    assert.strictEqual(guard.check('s', 'run_bash', { command: 'cat y' }), undefined)
  })

  it('navegador: a mesma medição em outra janela ou outro endereço não é laço; no mesmo estado, é', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    const call = (tool: string, args: unknown) => {
      guard.observe('s', { type: 'tool.started', tool: `mcp__mcp_playwright__${tool}`, args })
      return guard.check('s', `mcp__mcp_playwright__${tool}`, args)
    }
    for (const url of ['https://a.test', 'https://b.test']) {
      call('browser_navigate', { url })
      for (const width of [390, 768, 1440]) {
        call('browser_resize', { width })
        assert.strictEqual(call('browser_evaluate', { function: '() => innerWidth' }), undefined)
        assert.strictEqual(call('browser_wait_for', { time: 7 }), undefined)
      }
    }
    assert.strictEqual(guard.stopReason('s'), undefined)
    // No mesmo estado, a conta segue: a 1ª foi no laço acima.
    for (let index = 2; index < 4; index += 1) assert.strictEqual(call('browser_evaluate', { function: '() => innerWidth' }), undefined)
    assert.match(call('browser_evaluate', { function: '() => innerWidth' })!, /identical call #4/)
  })

  it('navegador: esperar e ler o console depois de cada ação diferente não é laço', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    for (let index = 0; index < 8; index += 1) {
      assert.strictEqual(guard.check('s', 'browser_click', { target: `e${index}` }), undefined)
      assert.strictEqual(guard.check('s', 'browser_wait_for', { time: 2 }), undefined)
      assert.strictEqual(guard.check('s', 'browser_console_messages', { level: 'error' }), undefined)
    }
    assert.strictEqual(guard.stopReason('s'), undefined)
  })

  it('⛔ navegador: o mesmo clique com a mesma espera e o mesmo script, sem nada novo, ainda para o turno', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    for (let index = 0; index < 7; index += 1) {
      guard.check('s', 'browser_click', { target: 'e1' })
      guard.check('s', 'browser_wait_for', { time: 2 })
      guard.check('s', 'browser_evaluate', { function: 'x' })
    }
    assert.match(guard.stopReason('s') ?? '', /repetido 6 vezes/)
  })

  it('⛔ navegador: ir e voltar entre os mesmos estados ainda é laço', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    for (let round = 0; round < 6; round += 1)
      for (const url of ['https://a.test', 'https://b.test']) {
        guard.check('s', 'browser_navigate', { url })
        guard.check('s', 'browser_evaluate', { function: 'x' })
      }
    assert.match(guard.stopReason('s') ?? '', /repetido 6 vezes/)
  })

  it('a chamada vista na execução E no fluxo de eventos conta uma vez só', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    for (let index = 0; index < 5; index += 1) {
      guard.observe('s', { type: 'tool.started', tool: 'read_file', args: { path: 'a' } })
      guard.check('s', 'read_file', { path: 'a' })
    }
    assert.strictEqual(guard.stopReason('s'), undefined)
    guard.observe('s', { type: 'tool.started', tool: 'read_file', args: { path: 'a' } })
    assert.match(guard.stopReason('s') ?? '', /repetido 6 vezes/)
  })

  it('8 erros seguidos param o turno; um sucesso no meio zera', () => {
    const guard = new LoopGuard(limits)
    guard.open('s')
    for (let index = 0; index < 7; index += 1) guard.observe('s', { type: 'tool.error' })
    guard.observe('s', { type: 'tool.result' })
    for (let index = 0; index < 7; index += 1) guard.observe('s', { type: 'tool.error' })
    assert.strictEqual(guard.stopReason('s'), undefined)
    guard.observe('s', { type: 'tool.error' })
    assert.match(guard.stopReason('s') ?? '', /8 erros de ferramenta seguidos/)
  })

  it('cada turno começa do zero; fora de um turno aberto não conta nem recusa', () => {
    const guard = new LoopGuard(limits)
    for (let index = 0; index < 5; index += 1) assert.strictEqual(guard.check('s', 't', {}), undefined)
    guard.open('s')
    for (let index = 0; index < 3; index += 1) guard.check('s', 't', {})
    guard.close('s')
    guard.open('s')
    assert.strictEqual(guard.check('s', 't', {}), undefined)
  })

  it('a ordem das chaves não muda a assinatura', () => {
    assert.strictEqual(callSignature('t', { a: 1, b: { c: [1, { d: 2, e: 3 }] } }), callSignature('t', { b: { c: [1, { e: 3, d: 2 }] }, a: 1 }))
  })

  it('⛔ a ferramenta local recusada não roda: o modelo recebe o motivo como erro', async () => {
    let ran = false
    const tools = makeLocalTools({
      loops: { check: (_session, tool) => (tool === 'run_bash' ? 'laço' : undefined) },
      exec: async () => ((ran = true), { stdout: 'x', stderr: '' }),
    })
    const bash = tools.find((tool) => tool.name === 'run_bash')!
    assert.deepStrictEqual(await bash.execute({ command: 'ls' }, { sessionId: 's' }), { status: 'error', result: 'laço' })
    assert.strictEqual(ran, false)
  })
})
