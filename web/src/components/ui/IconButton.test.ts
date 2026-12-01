import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import IconButton from './IconButton.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

interface IProps {
  label: string
  size?: 'sm' | 'md' | 'lg' | 'touch'
  class?: string
  disabled?: boolean
  'data-test'?: string
}

async function mount(props: IProps) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(IconButton, props, () => h('i', 'x')) })
  app.mount(host)
  await nextTick()
  return host.querySelector('button')!
}

describe('IconButton', () => {
  it('label vira aria-label e title, e o tipo é button', async () => {
    const button = await mount({ label: 'Atualizar' })
    expect(button.getAttribute('aria-label')).toBe('Atualizar')
    expect(button.title).toBe('Atualizar')
    expect(button.type).toBe('button')
  })

  it('tem 32 px por padrão e aceita 28 e 44', async () => {
    expect((await mount({ label: 'a' })).className).toContain('h-8 w-8')
    app?.unmount()
    expect((await mount({ label: 'a', size: 'sm' })).className).toContain('h-7 w-7')
    app?.unmount()
    expect((await mount({ label: 'a', size: 'touch' })).className).toContain('h-11 w-11')
  })

  it('é redondo, salvo se a chamada traz o próprio rounded', async () => {
    expect((await mount({ label: 'a' })).className).toContain('rounded-full')
    app?.unmount()
    expect((await mount({ label: 'a', class: 'rounded-md' })).className).not.toContain('rounded-full')
  })

  it('repassa disabled e data-test', async () => {
    const button = await mount({ label: 'a', disabled: true, 'data-test': 'x' })
    expect(button.disabled).toBe(true)
    expect(button.dataset.test).toBe('x')
  })
})
