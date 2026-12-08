import assert from 'node:assert'
import { describe, it } from 'node:test'
import { loopbackPattern } from './Local.Tools'

describe('regra exata do loopback com uma mais larga junto', () => {
  it('liberado por `localhost` e com a exata localhost:7099: o portão recebe a exata', () => {
    assert.strictEqual(loopbackPattern('localhost', 'localhost', 7099, [7099]), 'localhost:7099')
    assert.strictEqual(loopbackPattern('localhost:*', 'localhost', 7099, [7099, 7002]), 'localhost:7099')
  })

  it('sem a exata, negado, ou fora do loopback: nada muda', () => {
    assert.strictEqual(loopbackPattern('localhost', 'localhost', 7100, [7099]), undefined)
    assert.strictEqual(loopbackPattern(undefined, 'localhost', 7099, [7099]), undefined)
    assert.strictEqual(loopbackPattern('10.10.0.3', '10.10.0.3', 7099, [7099]), undefined)
  })
})
