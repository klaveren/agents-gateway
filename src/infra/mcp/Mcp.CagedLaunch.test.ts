import assert from 'node:assert'
import { describe, it } from 'node:test'
import { type ICagedLaunch, launchCaged } from './Mcp.Registry'

describe('launchCaged — o navegador no cerco', () => {
  const setup = (errors: Array<string | undefined>) => {
    const log: string[] = []
    const make = (place: string, error: string | undefined, caged: boolean): ICagedLaunch & { place: string } => ({
      place,
      client: {
        connect: async () => error === undefined,
        close: async () => void log.push(`fechou ${place}`),
        ...(error ? { lastError: error } : {}),
      },
      ...(caged ? { connected: async () => true } : {}),
      cleanup: async () => void log.push(`limpou ${place}`),
    })
    let at = 0
    const run = () =>
      launchCaged(
        async () => make(`dentro ${at + 1}`, errors[at++], true),
        async () => make('fora', undefined, false),
        'playwright',
      )
    return { run, log }
  }
  const race = "MCP error -32000: Connection closed — bwrap: Can't mkdir /tmp/tmp.X: Read-only file system"

  it('o cerco que falhou ao montar tenta mais uma vez, isolado, e a tentativa perdida é limpa', async () => {
    const { run, log } = setup([race, undefined])
    assert.strictEqual((await run()).place, 'dentro 2')
    assert.deepStrictEqual(log, ['fechou dentro 1', 'limpou dentro 1'])
  })

  it('falhou de novo, ou o navegador não respondeu: segue fora, sem laço', async () => {
    assert.strictEqual((await setup([race, race]).run()).place, 'fora')
    const slow = setup(['MCP error -32001: Request timed out', undefined])
    assert.strictEqual((await slow.run()).place, 'fora')
    assert.deepStrictEqual(slow.log, ['fechou dentro 1', 'limpou dentro 1'])
  })
})
