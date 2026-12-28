import assert from 'node:assert'
import { describe, it } from 'node:test'
import { IWatch } from '@domain/models/Watch.Model'
import { IWatchExecutorDeps, makeWatchExecutor } from './Watch.Executor'

type TTab = { title: string; url: string }

const watch = (patch: Partial<IWatch> = {}): IWatch => ({
  id: 'w-1',
  sessionId: 's1',
  agentId: 'clara',
  runAs: 'u',
  kind: 'browser',
  label: 'mensagem nova',
  titleMatches: '^\\(\\d+\\)',
  everySeconds: 45,
  then: 'ler',
  status: 'active',
  createdAt: new Date('2026-01-01T10:00:00Z'),
  deadlineAt: new Date('2026-01-01T11:00:00Z'),
  checks: 1,
  failures: 0,
  delivered: false,
  deliveryAttempts: 0,
  ...patch,
})

const setup = (browsers: Record<string, TTab[]>) => {
  const asked: string[] = []
  const deps = {
    browserTabs: async (sessionId: string) => {
      asked.push(sessionId)
      return browsers[sessionId]
    },
  } as unknown as IWatchExecutorDeps
  return { asked, executor: makeWatchExecutor(deps) }
}

const wa = (title: string): TTab => ({ title, url: 'https://web.whatsapp.com/' })

describe('Watch.Executor: vigia de título de aba', () => {
  it('o título que passa a casar dispara, com o título no resultado', async () => {
    const { executor } = setup({ s1: [wa('(2) WhatsApp Business')] })
    const result = await executor.check(watch({ lastOutput: 'WhatsApp Business' }))
    assert.deepStrictEqual(result, { verdict: 'met', output: '(2) WhatsApp Business' })
  })

  it('o título que não casa não dispara e vira a base', async () => {
    const { executor } = setup({ s1: [wa('WhatsApp Business')] })
    assert.deepStrictEqual(await executor.check(watch()), { verdict: 'unmet', output: 'WhatsApp Business' })
  })

  it('o mesmo título (ou outro que também casa) não dispara de novo até rearmar', async () => {
    const { executor } = setup({ s1: [wa('(2) WhatsApp Business')] })
    assert.strictEqual((await executor.check(watch({ lastOutput: '(2) WhatsApp Business' }))).verdict, 'unmet')
    const other = setup({ s1: [wa('(3) WhatsApp Business')] })
    assert.strictEqual((await other.executor.check(watch({ lastOutput: '(2) WhatsApp Business' }))).verdict, 'unmet')
  })

  it('a leitura ao armar é só a base: nunca dispara, mesmo casando', async () => {
    const { executor } = setup({ s1: [wa('(2) WhatsApp Business')] })
    assert.strictEqual((await executor.check(watch({ checks: 0 }))).verdict, 'unmet')
  })

  it('sai de "casa" para "não casa" e volta a casar: dispara', async () => {
    const { executor } = setup({ s1: [wa('(1) WhatsApp Business')] })
    assert.strictEqual((await executor.check(watch({ lastOutput: 'WhatsApp Business' }))).verdict, 'met')
  })

  it('urlContains escolhe a aba', async () => {
    const tabs = [{ title: '(9) Outra coisa', url: 'https://example.com/' }, wa('WhatsApp Business')]
    const { executor } = setup({ s1: tabs })
    assert.deepStrictEqual(await executor.check(watch({ urlContains: 'web.whatsapp.com', lastOutput: 'WhatsApp Business' })), { verdict: 'unmet', output: 'WhatsApp Business' })
    assert.strictEqual((await executor.check(watch({ lastOutput: 'x' }))).verdict, 'met')
  })

  it('sem navegador aberto, a conferência não roda', async () => {
    const { executor } = setup({})
    const result = await executor.check(watch())
    assert.strictEqual(result.verdict, 'refused')
    assert.match(result.output, /navegador/)
  })

  it('só olha o navegador da própria conversa da vigia', async () => {
    const { asked, executor } = setup({ s1: [wa('WhatsApp Business')], outra: [wa('(5) WhatsApp Business')] })
    const result = await executor.check(watch({ sessionId: 's1', lastOutput: 'WhatsApp Business' }))
    assert.strictEqual(result.verdict, 'unmet')
    assert.deepStrictEqual(asked, ['s1'])
    // A conversa sem navegador não herda o de outra.
    assert.strictEqual((await executor.check(watch({ sessionId: 's2' }))).verdict, 'refused')
  })

  it('regex gravada inválida não roda', async () => {
    const { executor } = setup({ s1: [wa('x')] })
    assert.strictEqual((await executor.check(watch({ titleMatches: '(' }))).verdict, 'refused')
  })
})
