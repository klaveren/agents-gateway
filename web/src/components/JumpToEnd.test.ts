import { describe, expect, it } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import JumpToEnd from './JumpToEnd.vue'

function mount(unseen: boolean) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const state = reactive({ unseen, jumps: 0 })
  createApp({ render: () => h(JumpToEnd, { unseen: state.unseen, onJump: () => (state.jumps += 1) }) }).mount(host)
  return { state, button: () => host.querySelector<HTMLElement>('[data-test="thread-to-bottom"]') }
}

async function drag(button: HTMLElement, by: number) {
  button.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100 }))
  button.dispatchEvent(new PointerEvent('pointermove', { clientX: 100 + by }))
  button.dispatchEvent(new PointerEvent('pointerup'))
  // O navegador manda o clique ao soltar, mesmo tendo arrastado.
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await nextTick()
}

describe('JumpToEnd', () => {
  it('o clique desce a conversa, mesmo com um tremor', async () => {
    const { state, button } = mount(true)
    await drag(button()!, 3)
    expect(state.jumps).toBe(1)
  })

  it('arrastar para o lado tira sem descer; mensagem nova traz de volta', async () => {
    const { state, button } = mount(false)
    await drag(button()!, -80)
    expect(button()).toBeNull()
    expect(state.jumps).toBe(0)
    state.unseen = true
    await nextTick()
    expect(button()!.textContent).toContain('Novas mensagens')
  })

  it('arrasto curto volta ao lugar, sem descer', async () => {
    const { state, button } = mount(true)
    await drag(button()!, 20)
    expect(button()).not.toBeNull()
    expect(state.jumps).toBe(0)
  })
})
