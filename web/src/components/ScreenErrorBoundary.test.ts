import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ScreenErrorBoundary from './ScreenErrorBoundary.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

describe('ScreenErrorBoundary', () => {
  it('a tela que quebra ao montar mostra o erro em vez de ficar em branco; trocar de tela limpa', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const Broken = defineComponent({
      setup() {
        throw new Error('quebrou ao montar')
      },
      render: () => null,
    })
    const Fine = defineComponent({ render: () => h('p', 'ok') })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/a', component: Broken },
        { path: '/b', component: Fine },
      ],
    })
    await router.push('/a')
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(ScreenErrorBoundary, null, { default: () => h(Broken) }) })
    app.use(router).mount(host)
    await nextTick()
    expect(host.querySelector('[data-test="screen-error"]')?.textContent).toContain('Esta tela falhou: quebrou ao montar')
    await router.push('/b')
    await nextTick()
    expect(host.querySelector('[data-test="screen-error"]')).toBeNull()
  })
})
