import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import EditorFolderPicker from './EditorFolderPicker.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

const folders = [
  { id: '@main', name: 'app', branch: 'main', main: true, current: true, writable: true },
  { id: 'x', name: 'x', branch: 'feat/x', main: false, current: false, writable: true },
]

describe('EditorFolderPicker', () => {
  it('♿ modal, foco inicial na pasta aberta e o foco volta ao botão ao fechar', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(EditorFolderPicker, { folders, selected: 'x', label: 'feat/x' }) })
    app.mount(host)
    const button = host.querySelector<HTMLButtonElement>('[data-test="files-folder-button"]')!
    button.focus()
    button.click()
    await nextTick()
    await nextTick()
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-modal')).toBe('true')
    const options = [...document.querySelectorAll<HTMLElement>('[data-test="files-folder-option"]')]
    expect(document.activeElement).toBe(options[1])
    document.querySelector('[data-test="files-folder-sheet"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    await nextTick()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(button)
  })
})
