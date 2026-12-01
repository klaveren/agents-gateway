import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { api } from '@/lib/api'
import { calledFromLabel, calledFromOf } from '@/lib/calledFrom'
import { findOrphans } from '@/lib/agentForm'
import type { IProject } from '@/lib/types'
import { useProjectsStore } from '@/stores/projects'
import ProjectInboundTalk from './ProjectInboundTalk.vue'

vi.mock('@/lib/api', () => ({
  api: vi.fn(),
  openStream: vi.fn(),
  ApiError: class extends Error {},
  authHeaders: () => ({}),
  setUnauthorizedHandler: vi.fn(),
  CALLER_TOKEN_KEY: 'k',
}))

const flush = () => new Promise((resolve) => setTimeout(resolve))
const project = (id: string, extra: Partial<IProject> = {}) => ({ id, name: id.toUpperCase(), role: 'admin', createdAt: '', updatedAt: '', ...extra }) as IProject

describe('🌉 ponte entre projetos na tela', () => {
  beforeEach(() => {
    vi.mocked(api).mockReset()
    document.body.innerHTML = ''
  })

  it('a etiqueta "chamada por …" sai do calledFrom; sem ele, nenhuma', () => {
    const called = calledFromOf({ calledFrom: { projectId: 'pessoal', agentId: 'assistente', conversationId: 'gw_1' } })
    expect(called).toEqual({ projectId: 'pessoal', agentId: 'assistente', conversationId: 'gw_1' })
    expect(calledFromLabel(called!, 'Assistente', 'Pessoal')).toBe('chamada por Assistente (projeto Pessoal)')
    expect(calledFromLabel(called!, undefined, undefined)).toBe('chamada por assistente (projeto pessoal)')
    expect(calledFromOf({ delegatedBy: 'gw_1' })).toBeUndefined()
    expect(calledFromOf({ calledFrom: { projectId: 1 } })).toBeUndefined()
  })

  it('o agente de outro projeto (agent:<projeto>/<agente>) não vira órfão; o agente que não existe, sim', () => {
    const offered = { agents: new Set(['tradutor']) }
    expect(findOrphans(['agent:logiccus/maya', 'agent:tradutor', 'agent:fantasma'], offered)).toEqual(['agent:fantasma'])
  })

  it('adiciona uma entrada exata e salva a lista inteira; curinga não deixa adicionar', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const projects = useProjectsStore()
    projects.list = [project('logiccus'), project('pessoal')]
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (String(path).endsWith('/inbound-talk')) return project('logiccus', { inboundTalk: (options as { body: { entries: never[] } }).body.entries })
      return []
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    createApp(ProjectInboundTalk, { projectId: 'logiccus' }).use(pinia).mount(host)
    await flush()

    const set = async (selector: string, value: string) => {
      const element = host.querySelector(selector) as HTMLInputElement | HTMLSelectElement
      element.value = value
      element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input'))
      await nextTick()
    }
    const add = host.querySelector('[data-test="inbound-add"]') as HTMLButtonElement
    await set('[data-test="inbound-from-project"]', 'pessoal')
    await set('[data-test="inbound-from-agent"]', '*')
    expect(add.disabled).toBe(true)
    await set('[data-test="inbound-from-agent"]', 'assistente')
    // Sem o agente chamado ainda: não completa.
    expect(add.disabled).toBe(true)
    const select = host.querySelector('[data-test="inbound-to-agent"]') as HTMLSelectElement
    select.innerHTML = '<option value="maya">Maya</option>'
    await set('[data-test="inbound-to-agent"]', 'maya')
    expect(add.disabled).toBe(false)
    add.click()
    await nextTick()
    expect(host.querySelector('[data-test="inbound-talk-list"]')?.textContent).toContain('assistente')
    ;(host.querySelector('[data-test="inbound-save"]') as HTMLButtonElement).click()
    await flush()
    expect(vi.mocked(api)).toHaveBeenCalledWith('/projects/logiccus/inbound-talk', {
      method: 'PUT',
      body: { entries: [{ fromProject: 'pessoal', fromAgent: 'assistente', toAgent: 'maya' }] },
    })
  })
})
