import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { nextTick } from 'vue'
import { useConversationsStore } from './conversations'
import { useProjectsStore } from './projects'

vi.mock('@/lib/api', () => ({
  api: vi.fn(),
  openStream: vi.fn(),
  ApiError: class extends Error {},
  authHeaders: () => ({}),
  setUnauthorizedHandler: vi.fn(),
  CALLER_TOKEN_KEY: 'k',
}))

describe('useProjectsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(api).mockReset()
    localStorage.clear()
    sessionStorage.clear()
  })

  it('🗂️ o projeto que muda por fora do seletor (o guardado que sumiu) relê a caixa de entrada já lida, com o projeto novo', async () => {
    localStorage.setItem('gw.project', 'sumiu')
    vi.mocked(api).mockResolvedValue({ sessions: [], archivedCount: 0 } as never)
    const conversations = useConversationsStore()
    const projects = useProjectsStore()
    await conversations.load(false)
    expect(vi.mocked(api).mock.calls.at(-1)?.[1]).toMatchObject({ query: { project: 'sumiu' } })

    vi.mocked(api).mockResolvedValueOnce([{ id: 'alfa', name: 'Alfa' }] as never)
    await projects.load()
    await nextTick()
    expect(vi.mocked(api).mock.calls.at(-1)).toEqual(['/conversations', { query: { limit: 500, project: 'alfa' } }])
  })

  it('a caixa de entrada que ainda não foi lida não é lida pela troca de projeto', async () => {
    vi.mocked(api).mockResolvedValueOnce([{ id: 'alfa', name: 'Alfa' }] as never)
    await useProjectsStore().load()
    await nextTick()
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('quem pede enquanto a leitura não volta espera a mesma: uma chamada só', async () => {
    let release: (value: unknown) => void = () => undefined
    vi.mocked(api).mockReturnValueOnce(new Promise((resolve) => (release = resolve)) as never)
    const projects = useProjectsStore()
    const both = Promise.all([projects.load(), projects.load()])
    release([{ id: 'alfa', name: 'Alfa' }])
    await both
    expect(api).toHaveBeenCalledTimes(1)
    vi.mocked(api).mockResolvedValueOnce([{ id: 'alfa', name: 'Alfa' }])
    await projects.load()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('o guardado que não existe mais (ou de que a pessoa saiu) cai no primeiro que ela tem', async () => {
    localStorage.setItem('gw.project', 'sumiu')
    vi.mocked(api).mockResolvedValueOnce([
      { id: 'alfa', name: 'Alfa' },
      { id: 'beta', name: 'Beta' },
    ])
    const projects = useProjectsStore()
    await projects.load()
    expect(projects.current).toBe('alfa')
    expect(projects.query).toEqual({ project: 'alfa' })
    expect(localStorage.getItem('gw.project')).toBe('alfa')
  })

  it('o guardado que continua valendo fica; sem projeto nenhum, a consulta vai sem `project`', async () => {
    localStorage.setItem('gw.project', 'beta')
    vi.mocked(api).mockResolvedValueOnce([
      { id: 'alfa', name: 'Alfa' },
      { id: 'beta', name: 'Beta' },
    ])
    const projects = useProjectsStore()
    await projects.load()
    expect(projects.currentProject?.name).toBe('Beta')

    vi.mocked(api).mockResolvedValueOnce([])
    await projects.load()
    expect([projects.current, projects.query]).toEqual([undefined, {}])
  })

  it('🗂️ o projeto é da aba: o desta aba vence o guardado das outras; a escolha grava nos dois (a aba nova começa nela)', async () => {
    localStorage.setItem('gw.project', 'alfa')
    sessionStorage.setItem('gw.project', 'beta')
    vi.mocked(api).mockResolvedValue([
      { id: 'alfa', name: 'Alfa' },
      { id: 'beta', name: 'Beta' },
      { id: 'gama', name: 'Gama' },
    ] as never)
    const projects = useProjectsStore()
    await projects.load()
    expect(projects.current).toBe('beta')
    await projects.select('gama')
    expect([sessionStorage.getItem('gw.project'), localStorage.getItem('gw.project')]).toEqual(['gama', 'gama'])

    // A aba nova (sem nada dela ainda) começa no último escolhido.
    sessionStorage.clear()
    setActivePinia(createPinia())
    expect(useProjectsStore().current).toBe('gama')
  })
})

describe('useProjectsStore — membros', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(api).mockReset()
    localStorage.clear()
    sessionStorage.clear()
  })

  it('salvar os membros guarda a resposta (e a contagem na lista) sem reler', async () => {
    vi.mocked(api).mockResolvedValueOnce([{ id: 'alfa', name: 'Alfa', members: 0 }])
    const projects = useProjectsStore()
    await projects.ensure()
    await projects.ensure()
    vi.mocked(api).mockResolvedValueOnce([{ projectId: 'alfa', userId: 'u1', role: 'admin', addedAt: '' }])
    await projects.setMembers('alfa', [{ userId: 'u1', role: 'admin' }])
    expect(api).toHaveBeenLastCalledWith('/projects/alfa/members', { method: 'PUT', body: { members: [{ userId: 'u1', role: 'admin' }] } })
    await projects.members('alfa')

    expect(api).toHaveBeenCalledTimes(2)
    expect(projects.memberLists.get('alfa')?.map((member) => member.userId)).toEqual(['u1'])
    expect(projects.list[0]?.members).toBe(1)
  })
})
