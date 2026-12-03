import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { emptyPanel, IConversationPanel, TPanelOp } from '@domain/models/ConversationPanel.Model'
import { boardDecisionNotice, boardDecisionOf, BoardDecisionNoticeService, TBoardDecision } from './BoardDecisionNotice.Service'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const panel = (): IConversationPanel => ({
  ...emptyPanel(),
  questions: [{ id: 'q1', text: 'Qual janela?', answer: 'sexta', answeredBy: 'person', delivered: false }],
  plans: [{ id: 'pl1', title: 'Migrar', body: '', steps: [], status: 'changes', version: 1, feedback: { kind: 'changes', text: 'menos risco', by: 'x', at: '' } }],
})

describe('boardDecisionOf — o que a pessoa decidiu no board', () => {
  it('plan_approve, plan_changes e answer viram decisão', () => {
    assert.deepStrictEqual(boardDecisionOf(panel(), { op: 'plan_approve', id: 'pl1' }, 'person'), { kind: 'approved', id: 'pl1', title: 'Migrar' })
    assert.deepStrictEqual(boardDecisionOf(panel(), { op: 'plan_changes', id: 'pl1', text: 'menos risco' }, 'person'), {
      kind: 'changes',
      id: 'pl1',
      title: 'Migrar',
      text: 'menos risco',
    })
    assert.deepStrictEqual(boardDecisionOf(panel(), { op: 'answer', id: 'q1', answer: 'sexta' }, 'person'), { kind: 'answer', id: 'q1', answer: 'sexta' })
  })

  it('mudança do próprio agente não avisa ninguém', () => {
    for (const op of [
      { op: 'plan_approve', id: 'pl1', note: 'ok' },
      { op: 'answer', id: 'q1', answer: 'sexta' },
    ] as TPanelOp[])
      assert.strictEqual(boardDecisionOf(panel(), op, 'agent'), undefined)
  })

  it('as outras operações da pessoa (mover, descartar) não avisam', () => {
    assert.strictEqual(boardDecisionOf(panel(), { op: 'set_goal', goal: 'x' }, 'person'), undefined)
    assert.strictEqual(boardDecisionOf(panel(), { op: 'decide', text: 'x' }, 'person'), undefined)
  })
})

describe('boardDecisionNotice — o texto', () => {
  it('um aviso do gateway por decisão, em inglês', () => {
    const decisions: TBoardDecision[] = [
      { kind: 'approved', id: 'pl1', title: 'Migrar' },
      { kind: 'changes', id: 'pl2', title: 'Outro', text: 'menos risco' },
      { kind: 'answer', id: 'q1', answer: 'sexta' },
    ]
    const lines = boardDecisionNotice(decisions).split('\n')
    assert.strictEqual(lines.length, 3)
    assert.ok(lines.every((line) => line.startsWith('[Gateway notice — not from the person: ')))
    assert.match(lines[0], /approved plan pl1 "Migrar"\. Execute its steps through `board`/)
    assert.match(lines[1], /asked for changes to plan pl2 "Outro": menos risco\. Revise it with `plan` and submit again\./)
    assert.match(lines[2], /answered your question q1: sexta\. Continue\./)
  })
})

describe('BoardDecisionNoticeService — lote', () => {
  const build = () => {
    const sent: Array<{ conversationId: string; ids: readonly string[]; text: string }> = []
    let bound = 0
    const service = new BoardDecisionNoticeService({
      delayMs: 10,
      maxDelayMs: 200,
      delivery: () => {
        bound++
        return async (conversationId, ids, render) => void sent.push({ conversationId, ids, text: render() })
      },
    })
    return { service, sent, bound: () => bound }
  }

  it('decisões da mesma conversa em poucos segundos saem num aviso só; conversas diferentes, avisos diferentes', async () => {
    const { service, sent } = build()
    service.decided('c1', { kind: 'approved', id: 'pl1', title: 'A' })
    service.decided('c1', { kind: 'answer', id: 'q1', answer: 'x' })
    service.decided('c2', { kind: 'answer', id: 'q1', answer: 'y' })
    await wait(60)
    assert.strictEqual(sent.length, 2)
    const first = sent.find((entry) => entry.conversationId === 'c1')!
    assert.deepStrictEqual(first.ids, ['pl1', 'q1'])
    assert.strictEqual(first.text.split('\n').length, 2)
  })

  it('a entrega é amarrada na decisão (dentro da requisição)', async () => {
    const { service, bound } = build()
    service.decided('c1', { kind: 'answer', id: 'q1', answer: 'x' })
    assert.strictEqual(bound(), 1)
  })

  it('o aviso que não entrou não derruba nada', async () => {
    const service = new BoardDecisionNoticeService({ delayMs: 5, delivery: () => async () => Promise.reject(new Error('cheia')) })
    const warn = console.warn
    console.warn = () => undefined
    try {
      service.decided('c1', { kind: 'answer', id: 'q1', answer: 'x' })
      await wait(40)
    } finally {
      console.warn = warn
    }
  })
})
