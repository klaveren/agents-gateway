import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { api } from '@/lib/api'
import BrowserProfilePicker from './BrowserProfilePicker.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.mocked(api).mockReset()
})

async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}

async function mount(props: { live?: boolean } = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(BrowserProfilePicker, { sessionId: 's1', interactive: true, ...props }) })
  app.mount(host)
  await flush()
  return host
}

const view = {
  keepLogin: true,
  current: 'reservas',
  profiles: [{ name: 'principal', holder: 's9', holderTitle: 'Mudança Brasil' }, { name: 'reservas' }, { name: 'voos' }],
}

describe('BrowserProfilePicker — o perfil de login da conversa', () => {
  it('agente sem keepLogin: nada aparece', async () => {
    vi.mocked(api).mockResolvedValue({ keepLogin: false, current: 'principal', profiles: [] })
    expect((await mount()).querySelector('[data-test="browser-profile"]')).toBeNull()
  })

  it('lista os perfis, mostra quem segura o ocupado (desligado) e escolhe outro por PUT', async () => {
    vi.mocked(api).mockResolvedValue(view)
    const host = await mount()
    const options = [...host.querySelectorAll('option')]
    expect(options.map((option) => option.textContent)).toEqual(['principal — em uso na conversa Mudança Brasil', 'reservas', 'voos', 'Novo perfil…'])
    expect(options[0]?.disabled).toBe(true)
    const select = host.querySelector('select') as HTMLSelectElement
    select.value = 'voos'
    select.dispatchEvent(new Event('change'))
    await flush()
    expect(api).toHaveBeenCalledWith('/sessions/s1/browser-profile', { method: 'PUT', body: { profile: 'voos' } })
  })

  it('com o navegador aberto o seletor fica desligado', async () => {
    vi.mocked(api).mockResolvedValue(view)
    const host = await mount({ live: true })
    expect((host.querySelector('select') as HTMLSelectElement).disabled).toBe(true)
    expect(host.querySelector('[data-test="browser-profile-locked"]')).not.toBeNull()
  })

  it('Novo perfil… abre o campo de nome e cria', async () => {
    vi.mocked(api).mockResolvedValue(view)
    const host = await mount()
    const select = host.querySelector('select') as HTMLSelectElement
    select.value = '__new__'
    select.dispatchEvent(new Event('change'))
    await flush()
    const input = host.querySelector('[data-test="browser-profile-name"]') as HTMLInputElement
    input.value = 'Hotel'
    input.dispatchEvent(new Event('input'))
    host.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(api).toHaveBeenCalledWith('/sessions/s1/browser-profile', { method: 'PUT', body: { profile: 'Hotel' } })
  })
})
