import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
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
})
