import assert from 'node:assert'
import { describe, it } from 'node:test'
import { maskText } from '@domain/Secret.Mask'
import { StreamMask } from './Stream.Mask'

const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
const source = {
  text: (text: string) => maskText(text, [{ value: 'SEGREDO-DO-GATEWAY-9876', label: 'SECRET.X' }]),
  knownValues: () => ['SEGREDO-DO-GATEWAY-9876'],
}

/** Passa os pedaços pelo stream e junta o que saiu (com o resto no fim). */
function run(chunks: string[], mask = new StreamMask(source, 's1')): string {
  const out = chunks.map((chunk) => mask.push('text.delta', chunk))
  out.push(...mask.flush().map((rest) => rest.text))
  return out.join('')
}

describe('StreamMask', () => {
  it('⛔ segredo conhecido partido entre deltas não escapa', () => {
    const text = `a chave é SEGREDO-DO-GATEWAY-9876 e pronto ${'.'.repeat(300)}`
    for (let cut = 1; cut < 40; cut += 1) {
      const out = run([text.slice(0, 10 + cut), text.slice(10 + cut)])
      assert.ok(!out.includes('SEGREDO-DO'), `corte ${cut}: ${out}`)
      assert.ok(out.includes('[MASKED: SECRET.X]'), `corte ${cut}`)
    }
  })

  it('⛔ token de formato conhecido partido em vários deltas', () => {
    const text = `x ${SECRET} y ${'.'.repeat(300)}`
    const out = run(text.split(/(?<=.{5})/))
    assert.ok(!out.includes('ghp_abcdef'), out)
    assert.ok(out.includes('[MASKED: GITHUB_TOKEN]') || out.includes('[MASKED: FORMAT.GITHUB_TOKEN]'), out)
  })

  it('o texto sem segredo sai inteiro e na ordem', () => {
    const text = 'um texto qualquer, '.repeat(60)
    assert.strictEqual(run(text.split(/(?<=.{7})/)), text)
  })

  it('texto que termina em espaço ou quebra de linha, sem ser começo de segredo, sai na hora', () => {
    const mask = new StreamMask(source, 's1')
    assert.strictEqual(mask.push('text.delta', 'olá, mundo '), 'olá, mundo ')
    assert.strictEqual(mask.push('text.delta', 'segunda linha\n'), 'segunda linha\n')
    assert.ok(mask.idle)
  })

  it('segura só a última palavra e o prefixo de valor conhecido', () => {
    const mask = new StreamMask(source, 's1')
    assert.strictEqual(mask.push('text.delta', 'veja o resultado fi'), 'veja o resultado ')
    assert.strictEqual(mask.push('text.delta', 'nal. SEGREDO-DO'), 'final. ')
    assert.strictEqual(mask.flush()[0]!.text, 'SEGREDO-DO')
  })

  it('a palavra retida tem teto de 512 caracteres', () => {
    const mask = new StreamMask(source, 's1')
    const first = mask.push('text.delta', 'x'.repeat(1000))
    assert.strictEqual(first.length, 488)
    assert.strictEqual(first + mask.flush()[0]!.text, 'x'.repeat(1000))
  })

  it('bloco de chave privada aberto fica retido até fechar', () => {
    const mask = new StreamMask({ text: (text) => maskText(text, []) }, 's1')
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(40)
    const out = [
      mask.push('text.delta', `antes ${'.'.repeat(400)}-----BEGIN PRIVATE KEY-----\n`),
      mask.push('text.delta', body),
      mask.push('text.delta', '\n-----END PRIVATE KEY----- depois'),
    ]
    out.push(...mask.flush().map((rest) => rest.text))
    const joined = out.join('')
    assert.ok(!joined.includes('MIIEvQ'), joined.slice(0, 200))
    assert.ok(joined.includes('MASKED'), joined.slice(-120))
  })

  it('texto e raciocínio têm janelas separadas', () => {
    const mask = new StreamMask(source, 's1')
    assert.strictEqual(mask.push('reasoning.delta', 'pensando'), '')
    assert.strictEqual(mask.push('text.delta', 'falando'), '')
    assert.deepEqual(
      mask.flush().map((rest) => [rest.kind, rest.text]),
      [
        ['reasoning.delta', 'pensando'],
        ['text.delta', 'falando'],
      ],
    )
    assert.ok(mask.idle)
  })
})
