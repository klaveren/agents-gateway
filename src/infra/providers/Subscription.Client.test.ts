import assert from 'node:assert'
import { describe, it } from 'node:test'
import { claudeListed, equivalentPrice } from './Subscription.Client'

describe('equivalentPrice — o preço da API, mesmo na assinatura', () => {
  const pricing = { 'claude-opus-5': { input: 5, output: 25 }, 'claude-sonnet-5': { input: 2, output: 10 }, 'gpt-5.6-sol': { input: 1, output: 8 } }

  it('id exato, id com o nível do Antigravity no fim, e a família mais próxima', () => {
    assert.deepStrictEqual(equivalentPrice('gpt-5.6-sol', pricing), { input: 1, output: 8 })
    assert.deepStrictEqual(equivalentPrice('claude-sonnet-5-5-high', pricing), { input: 2, output: 10 })
    assert.deepStrictEqual(equivalentPrice('claude-opus-5-5', pricing), { input: 5, output: 25 })
  })

  it('sem nada parecido, sem preço — nunca zero', () => {
    assert.strictEqual(equivalentPrice('gemini-4-argon-high', pricing), undefined)
  })
})

describe('claudeListed — os modelos que o próprio Claude informa', () => {
  const row = (value: string, resolvedModel: string, displayName: string) => ({
    value,
    resolvedModel,
    displayName,
    supportsEffort: true,
    supportedEffortLevels: ['low' as const, 'max' as const],
  })

  it('entra o id de verdade, uma vez; apelido, padrão e janela longa não viram outro modelo', () => {
    const listed = claudeListed([
      row('default', 'claude-opus-5-6', 'Default (recommended)'),
      row('opus', 'claude-opus-5-6', 'Opus 5.6'),
      row('opus[1m]', 'claude-opus-5-6[1m]', 'Opus 5.6 (1M)'),
      row('claude-sonnet-5-5', 'claude-sonnet-5-5', 'Sonnet 5.5'),
    ])
    assert.deepStrictEqual(
      listed.map((model) => [model.id, model.label]),
      [
        ['claude-opus-5-6', 'Claude Opus 5.6'],
        ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ],
    )
    assert.deepStrictEqual(listed[0].reasoning, { supported: true, levels: ['low', 'max'], source: 'provider' })
  })

  it('modelo sem níveis de esforço entra sem raciocínio; apelido sem id de verdade fica fora', () => {
    const listed = claudeListed([
      { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
      { value: 'opus', displayName: 'Opus' },
    ])
    assert.deepStrictEqual(listed, [{ id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', reasoning: { supported: false, levels: [], source: 'provider' } }])
  })
})
