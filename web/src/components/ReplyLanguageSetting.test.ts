import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createPinia } from 'pinia'
import { api } from '@/lib/api'
import ReplyLanguageSetting from './ReplyLanguageSetting.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve))
    await nextTick()
  }
}
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function mount() {
  vi.mocked(api).mockResolvedValue({ replyLanguage: 'pt-BR' } as never)
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(ReplyLanguageSetting) })
  app.use(createPinia()).mount(host)
  await flush()
  return host
}

describe('ReplyLanguageSetting', () => {
  it('♿ o select tem nome acessível e salvar mostra "Salvo." em role=status', async () => {
    const host = await mount()
    const select = host.querySelector<HTMLSelectElement>('[data-test="reply-language-default"]')!
    expect(select.getAttribute('aria-label')).toBe('Idioma de resposta padrão')
    expect(host.querySelector('[role="status"]')).toBeNull()
    select.value = select.options[select.options.length - 1]!.value
    select.dispatchEvent(new Event('change'))
    await flush()
    expect(vi.mocked(api)).toHaveBeenCalledWith('/settings', expect.objectContaining({ method: 'PUT' }))
    expect(host.querySelector('[role="status"]')!.textContent).toBe('Salvo.')
  })

  it('falha: sem "Salvo.", com o erro em alerta', async () => {
    const host = await mount()
    vi.mocked(api).mockRejectedValueOnce(new Error('sem rede'))
    host.querySelector<HTMLSelectElement>('[data-test="reply-language-default"]')!.dispatchEvent(new Event('change'))
    await flush()
    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('sem rede')
  })
})
