import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import ConfirmDialog from './ConfirmDialog.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

describe('ConfirmDialog', () => {
  it('♿ o diálogo aponta para o título com aria-labelledby', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(ConfirmDialog, { open: true, title: 'Apagar o servidor "X"?' }) })
    app.mount(host)
    await nextTick()
    const dialog = document.querySelector('[role="alertdialog"]')!
    const id = dialog.getAttribute('aria-labelledby')!
    expect(id).toBeTruthy()
    expect(document.getElementById(id)!.textContent).toBe('Apagar o servidor "X"?')
  })

  it('♿ foco: destrutivo abre em Cancelar, Tab fica preso, e fechar devolve o foco a quem abriu', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const open = ref(false)
    app = createApp({ render: () => h(ConfirmDialog, { open: open.value, title: 'Apagar o servidor "X"?', onCancel: () => (open.value = false) }) })
    app.mount(host)
    open.value = true
    await nextTick()
    await nextTick()
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
    expect(document.activeElement).toBe(buttons[0])
    buttons[1]!.focus()
    document.querySelector('[role="alertdialog"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(buttons[0])
    open.value = false
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(opener)
  })
})
