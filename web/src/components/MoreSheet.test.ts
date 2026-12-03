import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createPinia } from 'pinia'
import MoreSheet, { type IMoreSection } from './MoreSheet.vue'

vi.mock('./ProjectSwitcher.vue', () => ({ default: { render: () => null } }))
vi.mock('./AccountMenu.vue', () => ({ default: { render: () => null } }))

let app: App | undefined
const SECTIONS: IMoreSection[] = [
  { title: 'Projeto', items: [{ to: '/environment', key: 'environment', label: 'Ambiente', hint: 'a', icon: 'folder' }] },
  {
    title: 'Sistema',
    items: [
      { to: '/settings', key: 'settings', label: 'Configuração', hint: 'c', icon: 'settings' },
      { key: 'models', label: 'Modelos', hint: 'm', icon: 'tokens', children: [{ to: '/models', key: 'providers', label: 'Provedores', hint: 'p', icon: 'key' }] },
    ],
  },
]

async function mount(active?: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] })
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(MoreSheet, { sections: SECTIONS, active, signedIn: true }) })
  app.use(createPinia()).use(router).mount(host)
  await nextTick()
  return host
}

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

describe('MoreSheet', () => {
  it('abre a folha com as seções e fecha no botão', async () => {
    const host = await mount()
    expect(document.body.querySelector('[data-test="more-sheet"]')).toBeNull()
    host.querySelector<HTMLButtonElement>('[data-test="more-button"]')!.click()
    await nextTick()
    expect(document.body.querySelector('[data-test="more-section-Projeto"]')).not.toBeNull()
    expect(document.body.querySelector('[data-test="more-item-settings"]')).not.toBeNull()
    // os filhos do agrupador saem na mesma lista
    expect(document.body.querySelector('[data-test="more-item-providers"]')).not.toBeNull()
    document.body.querySelector<HTMLButtonElement>('[data-test="more-close"]')!.click()
    await nextTick()
    expect(document.body.querySelector('[data-test="more-sheet"]')).toBeNull()
  })

  it('⚠️ a folha vai para o body: a barra do celular (backdrop-blur) não vira a referência dos menus fixos dela', async () => {
    const host = await mount()
    host.querySelector<HTMLButtonElement>('[data-test="more-button"]')!.click()
    await nextTick()
    const sheet = document.body.querySelector('[data-test="more-sheet"]')!
    expect(sheet).not.toBeNull()
    expect(host.contains(sheet)).toBe(false)
    expect(sheet.parentElement).toBe(document.body)
  })

  it('acende "Mais" quando a tela ativa mora na folha (inclusive filho de agrupador)', async () => {
    for (const active of ['settings', 'providers']) {
      const host = await mount(active)
      expect(host.querySelector('[data-test="more-button"]')!.className).toContain('text-emerald-300')
      app?.unmount()
      document.body.innerHTML = ''
    }
  })

  it('não acende quando a tela ativa é um destino da barra', async () => {
    const host = await mount('inbox')
    expect(host.querySelector('[data-test="more-button"]')!.className).not.toContain('text-emerald-300')
  })

  it('marca o item ativo dentro da folha', async () => {
    const host = await mount('environment')
    host.querySelector<HTMLButtonElement>('[data-test="more-button"]')!.click()
    await nextTick()
    expect(document.body.querySelector('[data-test="more-item-environment"]')!.getAttribute('aria-current')).toBe('page')
  })
})
