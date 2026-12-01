import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import StateBadge from './StateBadge.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

async function mount(on: boolean) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(StateBadge, { on, 'data-test': 'estado' } as never, () => 'Texto') })
  app.mount(host)
  await nextTick()
  return host.querySelector<HTMLElement>('[data-test="estado"]')!
}

describe('StateBadge', () => {
  it('ligado = âmbar (chama a atenção)', async () => {
    const badge = await mount(true)
    expect(badge.className).toContain('badge-warn')
    expect(badge.textContent).toBe('Texto')
  })
  it('desligado = cinza', async () => {
    expect((await mount(false)).className).toContain('badge-neutral')
  })
})
