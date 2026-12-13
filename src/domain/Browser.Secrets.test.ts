import assert from 'node:assert'
import { describe, it } from 'node:test'
import { fillBrowserSecrets, secretReference } from './Browser.Secrets'

const values = () => ({ SELLER_TEST_PASSWORD: 's3nh4', OTHER: 'x' })

describe('Browser.Secrets — o $NOME no navegador do agente', () => {
  it('🔑 browser_type: o valor que é só $NOME (ou ${NOME}) vira o secret', () => {
    assert.deepStrictEqual(fillBrowserSecrets('browser_type', { target: 'e1', text: '$SELLER_TEST_PASSWORD' }, values), { args: { target: 'e1', text: 's3nh4' } })
    assert.deepStrictEqual(fillBrowserSecrets('mcp__playwright__browser_type', { text: '${OTHER}' }, values), { args: { text: 'x' } })
  })

  it('🔑 browser_fill_form: só os campos com $NOME mudam', () => {
    const out = fillBrowserSecrets(
      'browser_fill_form',
      {
        fields: [
          { name: 'E-mail', value: 'a@b.c' },
          { name: 'Senha', value: '$SELLER_TEST_PASSWORD' },
        ],
      },
      values,
    )
    assert.deepStrictEqual(out, {
      args: {
        fields: [
          { name: 'E-mail', value: 'a@b.c' },
          { name: 'Senha', value: 's3nh4' },
        ],
      },
    })
  })

  it('⛔ nome que o agente não tem: recusa, sem digitar nada e sem valores no erro', () => {
    const out = fillBrowserSecrets('browser_type', { text: '$NAO_TENHO' }, values)
    assert.ok('error' in out && out.error.includes('$NAO_TENHO') && !out.error.includes('s3nh4'))
  })

  it('texto que só contém $X, minúsculas ou outra ferramenta: segue literal, sem consultar os valores', () => {
    const never = () => assert.fail('não devia ler os valores') as never
    for (const text of ['senha $SELLER_TEST_PASSWORD', '$home', 'R$ 10', 'abc']) assert.deepStrictEqual(fillBrowserSecrets('browser_type', { text }, never), { args: { text } })
    assert.deepStrictEqual(fillBrowserSecrets('browser_navigate', { url: '$SELLER_TEST_PASSWORD' }, never), { args: { url: '$SELLER_TEST_PASSWORD' } })
    assert.strictEqual(secretReference(' $A_B '), 'A_B')
  })
})
