import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '@/lib/api'
import InboxGrants from './InboxGrants.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve))
    await nextTick()
  }
}

async function mount() {
  let grants = [{ agentId: 'maya', agentName: 'Maya', projectId: 'logiccus', createdAt: '2026-12-07T00:00:00Z' }]
  vi.mocked(api).mockImplementation((async (path: string, request?: { method?: string; body?: { agentId: string; projectId: string } }) => {
    if (path === '/projects')
      return [
        { id: 'logiccus', name: 'Logiccus', role: 'admin' },
        { id: 'alheio', name: 'Alheio' },
      ]
    if (path === '/agents') return [{ id: 'zeus', name: 'Zeus' }]
    if (path === '/inbox-grants' && request?.method === 'PUT') {
      grants = [...grants, { agentId: request.body!.agentId, agentName: 'Zeus', projectId: request.body!.projectId, createdAt: '' }]
      return {}
    }
    if (path.startsWith('/inbox-grants/') && request?.method === 'DELETE') {
      grants = grants.filter((grant) => `/inbox-grants/${grant.projectId}/${grant.agentId}` !== path)
      return { removed: true }
    }
    if (path === '/inbox-grants') return { grants }
    return undefined
  }) as never)
  setActivePinia(createPinia())
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(InboxGrants) })
  app.use(router).mount(host)
  await flush()
  return host
}

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('InboxGrants', () => {
  it('📬 lista, libera (só nos meus projetos) e tira', async () => {
    const host = await mount()
    expect([...host.querySelectorAll('[data-test="inbox-grant-row"]')].map((row) => row.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['MayaLogiccus Remover'])
    const project = host.querySelector<HTMLSelectElement>('[data-test="inbox-grant-project"]')!
    expect([...project.options].map((option) => option.value)).toEqual(['', 'logiccus'])
    project.value = 'logiccus'
    project.dispatchEvent(new Event('change'))
    await flush()
    const agent = host.querySelector<HTMLSelectElement>('[data-test="inbox-grant-agent"]')!
    agent.value = 'zeus'
    agent.dispatchEvent(new Event('change'))
    await flush()
    host.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(vi.mocked(api)).toHaveBeenCalledWith('/inbox-grants', { method: 'PUT', body: { agentId: 'zeus', projectId: 'logiccus' } })
    expect(host.querySelectorAll('[data-test="inbox-grant-row"]')).toHaveLength(2)
    host.querySelector<HTMLButtonElement>('[data-test="inbox-grant-remove"]')!.click()
    await flush()
    expect(vi.mocked(api)).toHaveBeenCalledWith('/inbox-grants/logiccus/maya', { method: 'DELETE' })
    expect(host.querySelectorAll('[data-test="inbox-grant-row"]')).toHaveLength(1)
  })
})

describe('InboxGrants — guia de texto', () => {
  it('usa "Remover" (nunca "Tirar"), "Liberar" é a ação principal e a lista é InlineRows', async () => {
    const host = await mount()
    const remove = host.querySelector<HTMLButtonElement>('[data-test="inbox-grant-remove"]')!
    expect(remove.textContent?.trim()).toBe('Remover')
    expect(remove.getAttribute('aria-label')).toBe('Remover Maya do projeto Logiccus')
    expect(host.textContent).not.toContain('Tirar')
    expect(host.querySelector('[data-test="inbox-grant-add"]')!.className).toContain('btn-primary')
    expect(host.querySelector('ul')!.className).toContain('[&>li]:px-3')
  })
})
