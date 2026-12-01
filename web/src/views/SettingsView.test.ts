import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import SettingsView from './SettingsView.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined

async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.mocked(api).mockReset()
})

describe('SettingsView — grupo de modelos padrão', () => {
  async function mount(defaultModelGroup?: string) {
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().isAdmin = true
    const calls: Array<{ path: string; init?: { method?: string; body?: unknown } }> = []
    vi.mocked(api).mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      calls.push({ path, init })
      if (path === '/settings' && !init?.method)
        return {
          audience: 'all',
          modelGroups: [
            { id: 'padrao', name: 'Padrão', steps: [] },
            { id: 'rapido', name: 'Rápido', steps: [] },
          ],
          ...(defaultModelGroup ? { defaultModelGroup } : {}),
        }
      return []
    })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => h('div') } },
        { path: '/model-groups', component: { render: () => h('div') } },
      ],
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(SettingsView) })
    app.use(pinia).use(router).mount(host)
    await flush()
    return { host, calls, router }
  }
  const select = (host: HTMLElement) => host.querySelector<HTMLSelectElement>('select[aria-label="Sequência padrão"]')!
  const save = () => [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Salvar configurações')!
  const putOf = (calls: Array<{ path: string; init?: { method?: string; body?: unknown } }>) => calls.find((call) => call.init?.method === 'PUT')?.init?.body

  it('mostra Nenhum + os grupos, o atual selecionado, e o link para gerenciar', async () => {
    const { host } = await mount('rapido')
    expect([...select(host).options].map((option) => option.textContent?.trim())).toEqual(['Nenhum', 'Padrão', 'Rápido'])
    expect(select(host).value).toBe('rapido')
    expect(host.querySelector('a[href="/model-groups"]')?.textContent).toContain('Gerenciar as sequências')
  })

  it('salva o grupo escolhido como defaultModelGroup, e Nenhum como null', async () => {
    const { host, calls } = await mount()
    select(host).value = 'padrao'
    select(host).dispatchEvent(new Event('change'))
    save().click()
    await flush()
    expect(putOf(calls)).toMatchObject({ defaultModelGroup: 'padrao' })
    calls.length = 0
    select(host).value = ''
    select(host).dispatchEvent(new Event('change'))
    save().click()
    await flush()
    expect(putOf(calls)).toMatchObject({ defaultModelGroup: null })
  })

  it('guias: Geral abre primeiro; a guia vai para o endereço; o salvar some onde não vale', async () => {
    const { host, router } = await mount()
    const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-test="settings-tab-${id}"]`)!
    const visible = (element: Element | null) => !!element && (element as HTMLElement).style.display !== 'none'
    expect(tab('general').getAttribute('aria-selected')).toBe('true')
    expect(visible(select(host).closest('section'))).toBe(false)
    tab('models').click()
    await flush()
    expect(router.currentRoute.value.hash).toBe('#models')
    expect(visible(select(host).closest('section'))).toBe(true)
    expect(save()).toBeTruthy()
    tab('notices').click()
    await flush()
    expect(save()).toBeUndefined()
    await router.replace({ hash: '#limits' })
    await flush()
    expect(tab('limits').getAttribute('aria-selected')).toBe('true')
  })
})

describe('SettingsView — modelo de imagem', () => {
  it('🖼️ o select de imagem lista só os ativados que geram imagem; os "só imagem" ficam fora das listas de conversa', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().isAdmin = true
    const model = (modelId: string, image?: object, enabled = true) => ({ modelId, enabled, available: true, updatedAt: '', image })
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/settings') return { audience: 'all' }
      if (path === '/providers') return [{ id: 'openai', name: 'OpenAI', protocol: 'openai', official: true, enabled: true, credential: { configured: true, source: 'stored' } }]
      if (path === '/providers/openai/models')
        return [
          model('gpt-5.6', { output: false, source: 'heuristic' }),
          model('gpt-image-2', { output: true, only: true, source: 'heuristic' }),
          model('dall-e-3', { output: true, only: true, source: 'heuristic' }, false),
        ]
      return []
    })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h('div') } }] })
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(SettingsView) })
    app.use(pinia).use(router).mount(host)
    await flush()
    const options = (test: string) => [...host.querySelectorAll(`[data-test="${test}"] option`)].map((option) => option.textContent?.trim())
    expect(options('image-model')).toEqual(['Nenhum (sem geração de imagem)', 'OpenAI · gpt-image-2'])
    expect(options('suggest-model')).toEqual(['Nenhum (sem sugestão)', 'OpenAI · gpt-5.6'])
  })
})

describe('SettingsView — voz', () => {
  it('🔊 a lista de modelos de voz usa a flag speech; 🎙️ as vozes da conta entram na lista de vozes', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().isAdmin = true
    const model = (modelId: string, speech: object) => ({ modelId, enabled: true, available: true, updatedAt: '', speech })
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/settings') return { audience: 'all', speechProvider: 'qwen', speechModel: 'qwen-audio-3.0-tts-plus' }
      if (path === '/providers')
        return [
          {
            id: 'qwen',
            name: 'Qwen',
            protocol: 'openai',
            baseUrl: 'https://x.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
            official: false,
            enabled: true,
            credential: { configured: true, source: 'stored' },
          },
        ]
      if (path === '/providers/qwen/models')
        return [
          model('qwen-audio-3.0-tts-plus', { output: true, source: 'heuristic' }),
          model('voz-estranha', { output: true, source: 'heuristic' }),
          model('qwen-tts-falso', { output: false, source: 'heuristic' }),
        ]
      if (path === '/providers/qwen/voices')
        return {
          voices: [
            { id: 'minha-voz', model: 'qwen-audio-3.0-tts-plus' },
            { id: 'de-outro', model: 'cosyvoice-tts-v3' },
          ],
        }
      return []
    })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h('div') } }] })
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(SettingsView) })
    app.use(pinia).use(router).mount(host)
    await flush()
    const options = (test: string) => [...host.querySelectorAll(`[data-test="${test}"] option`)].map((option) => option.textContent?.trim())
    expect(options('speech-model-select').join('|')).toMatch(/qwen-audio-3.0-tts-plus.*\|voz-estranha\|/)
    expect(options('speech-model-select')).not.toContain('qwen-tts-falso')
    expect(options('speech-voice-select')).toContain('minha-voz · voz da conta')
    expect(options('speech-voice-select')).not.toContain('de-outro · voz da conta')
  })
})

describe('SettingsView — padrão salvo que não existe mais', () => {
  it('mostra "Não encontrado" em vez de deixar o seletor em branco', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().isAdmin = true
    vi.mocked(api).mockImplementation(async (path: string) => (path === '/settings' ? { audience: 'all', agentId: 'sumiu', model: 'm-velho', provider: 'p' } : []))
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h('div') } }] })
    const host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp({ render: () => h(SettingsView) })
    app.use(pinia).use(router).mount(host)
    await flush()
    const selects = [...host.querySelectorAll<HTMLSelectElement>('select')]
    const agentSelect = selects.find((item) => item.textContent?.includes('Não encontrado (sumiu)'))
    expect(agentSelect).toBeTruthy()
    expect(agentSelect!.selectedIndex).toBeGreaterThanOrEqual(0)
    expect(selects.some((item) => item.textContent?.includes('Não encontrado (m-velho)'))).toBe(true)
  })
})
