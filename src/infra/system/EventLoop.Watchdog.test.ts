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

  it('📈 CPU alta sem trava: a função que gasta vai ao log, uma vez por janela; parado, nada', () => {
    const run = (body: string) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import { startEventLoopWatchdog } from './src/infra/system/EventLoop.Watchdog.ts'
           startEventLoopWatchdog({ busyWindowMs: 2000 })
           ${body}
           setTimeout(() => process.exit(0), 10_500)`,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      ).stderr
    // Recursiva: a função simples o V8 embute em quem chama, e o nome some da amostra.
    const busy = run(
      'function gastaCpu(n) { return n < 2 ? n : gastaCpu(n - 1) + gastaCpu(n - 2) }; setInterval(() => { const end = Date.now() + 90; while (Date.now() < end) gastaCpu(22) }, 100)',
    )
    assert.match(busy, /\[vigia\] CPU em \d+% no último minuto/)
    assert.match(busy, /% gastaCpu/)
    assert.strictEqual(busy.match(/CPU em/g)?.length, 1)
    assert.doesNotMatch(run(''), /CPU em/)
  })
})
