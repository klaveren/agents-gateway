import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import TabBar from './TabBar.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

const items = [
  { id: 'a', label: 'Alfa' },
  { id: 'b', label: 'Beta', count: 3, alert: 'Corrija' },
  { id: 'c', label: 'Gama', unsaved: true },
]

async function mount(initial = 'a') {
  const model = ref(initial)
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(TabBar, { modelValue: model.value, items, 'onUpdate:modelValue': (v: string) => (model.value = v) }) })
  app.mount(host)
  await nextTick()
  return { host, model }
}
const tabs = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')]

describe('TabBar', () => {
  it('é um tablist com tabs e aria-selected', async () => {
    const { host } = await mount('b')
    expect(host.querySelector('[role="tablist"]')).not.toBeNull()
    expect(tabs(host).map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
  })

  it('só a guia acesa entra na ordem do Tab (tabindex)', async () => {
    const { host } = await mount('b')
    expect(tabs(host).map((t) => t.tabIndex)).toEqual([-1, 0, -1])
  })

  it('mostra contagem, alerta e "não salva"', async () => {
    const { host } = await mount()
    expect(tabs(host)[1]!.querySelector('.badge-count')?.textContent).toBe('3')
    expect(tabs(host)[1]!.querySelector('[title="Corrija"]')).not.toBeNull()
    expect(tabs(host)[2]!.querySelector('[title="Mudança não salva"]')).not.toBeNull()
  })

  it('clique troca a guia', async () => {
    const { host, model } = await mount()
    tabs(host)[2]!.click()
    await nextTick()
    expect(model.value).toBe('c')
  })

  it('setas, Home e End navegam e dão a volta', async () => {
    const { host, model } = await mount('a')
    const press = async (key: string) => {
      const current = tabs(host).find((t) => t.getAttribute('aria-selected') === 'true')!
      current.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await nextTick()
      await nextTick()
    }
    await press('ArrowRight')
    expect(model.value).toBe('b')
    await press('End')
    expect(model.value).toBe('c')
    await press('ArrowRight')
    expect(model.value).toBe('a')
    await press('ArrowLeft')
    expect(model.value).toBe('c')
    await press('Home')
    expect(model.value).toBe('a')
    expect(document.activeElement).toBe(tabs(host)[0])
  })

  it('o data-test de cada guia usa o prefixo', async () => {
    const { host } = await mount()
    expect(host.querySelector('[data-test="tab-b"]')).not.toBeNull()
  })

  it('com `to`, as guias são links (nav + aria-current), sem tablist', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
    await router.push('/x')
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({
      render: () =>
        h(TabBar, {
          modelValue: 'b',
          items: [
            { id: 'a', label: 'Alfa', to: '/a' },
            { id: 'b', label: 'Beta', to: '/b' },
          ],
        }),
    })
    app.use(router)
    app.mount(host)
    await nextTick()
    expect(host.querySelector('nav')).not.toBeNull()
    expect(host.querySelector('[role="tablist"]')).toBeNull()
    const links = [...host.querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/a', '/b'])
    expect(links[1]?.getAttribute('aria-current')).toBe('page')
    expect(links[0]?.getAttribute('aria-current')).toBeNull()
  })
})
