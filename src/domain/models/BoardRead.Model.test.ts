import assert from 'node:assert'
import { describe, it } from 'node:test'
import { boardEntryMarkdown, itemRow, statusFilter } from './BoardRead.Model'
import { IConversationPanel, IPanelItem } from './ConversationPanel.Model'

const item = (patch: Partial<IPanelItem>): IPanelItem => ({ id: 'p1', title: 'Alertas', status: 'blocked', ...patch }) as IPanelItem

describe('BoardRead — o que o agente vê do item bloqueado', () => {
  it('a linha e o `get` dizem o que ele espera e quando acorda; o item solto não diz nada', () => {
    const waiting = item({ waitsFor: { kind: 'time', until: '2026-12-28T13:30:00.000Z' } })
    assert.strictEqual(itemRow(waiting), '- p1 [blocked] Alertas (waits for time, wakes at 2026-12-28T13:30:00.000Z)')
    const panel = { items: [waiting, item({ id: 'p2', waitsFor: { kind: 'person', request: 'm_1' } })], decisions: [], questions: [], history: [] } as unknown as IConversationPanel
    assert.match(boardEntryMarkdown(panel, 'p1'), /\nWaits for: time, wakes at 2026-12-28T13:30:00.000Z/)
    assert.match(boardEntryMarkdown(panel, 'p2'), /\nWaits for: person \(m_1\)/)
    assert.strictEqual(itemRow(item({ status: 'doing', waitsFor: { kind: 'later' } })), '- p1 [doing] Alertas')
  })

  it('o filtro de status aceita um, a lista, a lista em texto e a separada por vírgula', () => {
    const both = ['blocked', 'doing']
    for (const raw of [both, '["blocked","doing"]', 'blocked,doing', 'blocked, doing']) assert.deepStrictEqual(statusFilter(raw), both)
    assert.deepStrictEqual(statusFilter('doing'), ['doing'])
    assert.deepStrictEqual(statusFilter(undefined), [])
    assert.deepStrictEqual(statusFilter('xx'), ['xx'])
  })
})
