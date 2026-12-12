import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

describe('startEventLoopWatchdog — o vigia pega a pilha da thread presa', () => {
  it('⛔ num laço síncrono, escreve no stderr a pilha com a função que trava, e avisa quando volta', () => {
    const script = `
      import { startEventLoopWatchdog } from './src/infra/system/EventLoop.Watchdog.ts'
      startEventLoopWatchdog({ stallMs: 1000, repeatMs: 60_000 })
      function laçoQueNaoAcaba() { const end = Date.now() + 3500; while (Date.now() < end) {} }
      setTimeout(() => { laçoQueNaoAcaba(); setTimeout(() => process.exit(0), 2500) }, 1500)
    `
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
    assert.match(run.stderr, /\[vigia\] event loop TRAVADO/)
    assert.match(run.stderr, /laçoQueNaoAcaba/)
    assert.match(run.stderr, /\[vigia\] event loop voltou depois de \d+ s/)
  })
})
