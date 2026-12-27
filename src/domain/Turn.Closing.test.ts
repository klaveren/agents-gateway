import assert from 'node:assert'
import { describe, it } from 'node:test'
import { applyPanelOp, emptyPanel, IConversationPanel, IPanelItem, nextReview } from '@domain/models/ConversationPanel.Model'
import { CLOSING_ROUNDS_MAX, closingNotice, closingStep, IOpenWork, newClosing, openWork } from './Turn.Closing'

const now = new Date('2026-12-26T12:00:00Z')
const item = (id: string, status: IPanelItem['status'], extra: Partial<IPanelItem> = {}): IPanelItem => ({ id, title: `item ${id}`, status, ...extra })
const panel = (...items: IPanelItem[]): IConversationPanel => ({ ...emptyPanel(), items })
const context = { now, pendingRequest: (id: string) => id === 'm_viva' }
const ids = (open: IOpenWork) => open.items.map((entry) => entry.id)
const later = '2026-12-26T13:00:00Z'
const earlier = '2026-12-26T11:00:00Z'

describe('Turn.Closing — o que está aberto sem destino', () => {
  it('fila, em andamento e bloqueado sem espera contam; entregue e descartado, não', () => {
    assert.deepStrictEqual(
      ids(openWork(panel(item('p1', 'queued'), item('p2', 'doing'), item('p3', 'blocked', { note: 'x' }), item('p4', 'done'), item('p5', 'dropped')), [], context)),
      ['p1', 'p2', 'p3'],
    )
  })

  it('a espera de pé cobre o item; a que acabou (hora, resposta) volta a contar', () => {
    const open = openWork(
      panel(
        item('p1', 'blocked', { waitsFor: { kind: 'time', until: later } }),
        item('p2', 'blocked', { waitsFor: { kind: 'agent', until: earlier } }),
        item('p3', 'blocked', { waitsFor: { kind: 'person', request: 'm_viva' } }),
        item('p4', 'blocked', { waitsFor: { kind: 'person', request: 'm_respondida' } }),
      ),
      [],
      context,
    )
    assert.deepStrictEqual(ids(open), ['p2', 'p4'])
    assert.strictEqual(open.waitOver, true)
  })

  it('a pergunta aberta do board também é uma espera', () => {
    const asked = { ...panel(item('p1', 'blocked', { waitsFor: { kind: 'person' as const, request: 'q1' } })), questions: [{ id: 'q1', text: 'pode?' }] }
    assert.deepStrictEqual(ids(openWork(asked, [], context)), [])
    assert.deepStrictEqual(ids(openWork({ ...asked, questions: [{ id: 'q1', text: 'pode?', answer: 'sim' }] }, [], context)), ['p1'])
  })

  it('o que a pessoa deixou para depois não é cobrado', () => {
    assert.deepStrictEqual(ids(openWork(panel(item('p1', 'blocked', { waitsFor: { kind: 'later' } })), [], context)), [])
  })

  it('o to-do aberto conta, menos quando o board espera algo', () => {
    const todos = [
      { title: 'a', status: 'done' as const },
      { title: 'b', status: 'pending' as const },
    ]
    assert.deepStrictEqual(
      openWork(panel(), todos, context).todos.map((todo) => todo.title),
      ['b'],
    )
    assert.deepStrictEqual(openWork(panel(item('p1', 'blocked', { waitsFor: { kind: 'time', until: later } })), todos, context).todos, [])
  })

  it('na delegação, bloquear com o motivo basta', () => {
    assert.deepStrictEqual(ids(openWork(panel(item('p1', 'blocked', { note: 'falta acesso' }), item('p2', 'blocked')), [], { ...context, delegated: true })), ['p2'])
  })
})

describe('Turn.Closing — cobrar, largar ou nada', () => {
  const open = (...items: IPanelItem[]) => openWork(panel(...items), [], context)
  const touched = { touched: true, worked: true }

  it('conversa que não mexeu no board nem trabalhou não é cobrada; a espera que acabou, sim', () => {
    const idle = { touched: false, worked: false }
    assert.strictEqual(closingStep(newClosing(), open(item('p1', 'doing')), idle).action, 'none')
    assert.strictEqual(closingStep(newClosing(), open(item('p1', 'queued')), { touched: false, worked: true }).action, 'none')
    assert.strictEqual(closingStep(newClosing(), open(item('p1', 'doing')), { touched: false, worked: true }).action, 'ask')
    assert.strictEqual(closingStep(newClosing(), open(item('p1', 'blocked', { waitsFor: { kind: 'time', until: earlier } })), idle).action, 'ask')
  })

  it('duas cobranças sem progresso e larga; o mesmo resto não é cobrado no turno seguinte', () => {
    const stuck = open(item('p1', 'doing'))
    const first = closingStep(newClosing(), stuck, touched)
    const second = closingStep(first.state, stuck, touched)
    const third = closingStep(second.state, stuck, touched)
    assert.deepStrictEqual([first.action, second.action, third.action], ['ask', 'ask', 'left'])
    assert.strictEqual(closingStep(newClosing(), stuck, { ...touched, leftBefore: third.state.last }).action, 'none')
    assert.strictEqual(closingStep(newClosing(), open(item('p1', 'doing'), item('p2', 'queued')), { ...touched, leftBefore: third.state.last }).action, 'ask')
  })

  it('com progresso, segue até acabar a lista, no teto de rodadas', () => {
    let state = newClosing()
    let asked = 0
    for (let round = 0; round < 50; round++) {
      const step = closingStep(state, open(item(`p${round}`, 'doing')), touched)
      if (step.action !== 'ask') break
      state = step.state
      asked++
    }
    assert.strictEqual(asked, CLOSING_ROUNDS_MAX)
  })

  it('a cobrança se identifica como do gateway e não manda furar aprovação', () => {
    const text = closingNotice(open(item('p1', 'doing')), now)
    assert.match(text, /^\[Gateway notice — not from the person: /)
    assert.match(text, /p1 \(doing\)/)
    assert.match(text, /still needs it/)
  })
})

describe('Board — a espera no item', () => {
  const at = { by: 'dev', now }
  it('sai quando o item deixa de estar bloqueado, e qualquer mudança limpa o "largado"', () => {
    const before = panel(item('p1', 'blocked', { waitsFor: { kind: 'time', until: later }, left: true }))
    assert.strictEqual(nextReview(before, now)?.toISOString(), new Date(later).toISOString())
    const after = applyPanelOp(before, { op: 'update', id: 'p1', status: 'doing' }, at).panel
    assert.strictEqual(after.items[0].waitsFor, undefined)
    assert.strictEqual(after.items[0].left, undefined)
    assert.strictEqual(nextReview(after, now), undefined)
  })
})
