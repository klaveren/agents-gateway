import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import type { IRemoteEvent } from '@/lib/remoteServers'
import { useMessagesStore } from './messages'
import { usePermissionRequestsStore } from './permissionRequests'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

type TReply = { state: 'ok' | 'login' | 'offline'; result?: unknown }
const reads = new Map<string, TReply>()
const writes: Array<{ serverId: string; method: string; path: string; body?: unknown }> = []
let listener: ((event: IRemoteEvent) => void) | undefined

vi.mock('@/lib/remoteServers', async (original) => {
  const real = await original<typeof import('@/lib/remoteServers')>()
  return {
    ...real,
    remoteAvailable: () => true,
    ensureServers: async () => undefined,
    currentServer: () => ({ id: 'here', name: 'Este Mac' }),
    otherServers: () => [
      { id: 'b', name: 'Servidor B' },
      { id: 'c', name: 'Servidor C' },
    ],
    remoteProjectNames: async (serverId: string) => (serverId === 'b' ? { p1: 'Projeto Um' } : {}),
    remoteRead: async (serverId: string, path: string) => reads.get(`${serverId} ${path}`) ?? { state: 'offline' },
    remoteWrite: async (serverId: string, method: string, path: string, body?: unknown) => {
      writes.push({ serverId, method, path, body })
      const reply = reads.get(`${method} ${serverId} ${path}`)
      if (reply?.state === 'login') throw new ApiError(401, 'login', 'entre')
      return reply?.result
    },
    onOtherServerEvent: (fn: (event: IRemoteEvent) => void) => {
      listener = fn
      return () => undefined
    },
  }
})

const request = (id: string, batchId = 'lote') => ({
  id,
  kind: 'agent-rules',
  agentId: 'ana',
  projectId: 'p1',
  add: [],
  remove: [],
  widenings: [],
  requestedWidenings: [],
  changed: false,
  reason: 'x',
  batchId,
  requestedBy: { by: 'u' },
  createdAt: '2026-12-01T10:00:00Z',
  expiresAt: '2026-12-08T10:00:00Z',
  status: 'pending',
})

const thread = (id: string, at: string, unread = 1) => ({
  id,
  conversationId: `conv-${id}`,
  agentId: 'ana',
  projectId: 'p1',
  last: { id: 'm', conversationId: `conv-${id}`, agentId: 'ana', from: 'agent', body: 'oi', level: 'info', createdAt: at },
  unread,
  pending: 0,
  archived: false,
})

beforeEach(() => {
  setActivePinia(createPinia())
  reads.clear()
  writes.length = 0
  listener = undefined
  vi.mocked(api).mockImplementation((async (path: string, init?: { query?: Record<string, unknown> }) => {
    if (path === '/permission-requests') return [request('r1')]
    // A caixa e as arquivadas: aqui nada arquivado.
    if (path === '/messages') return init?.query?.archived ? { threads: [], unread: 2 } : { threads: [thread('t1', '2026-12-01T09:00:00Z')], unread: 2 }
    return {}
  }) as never)
})
afterEach(() => vi.mocked(api).mockReset())

describe('notificações de vários servidores', () => {
  it('junta os servidores com etiqueta, ids sem colisão e estado por servidor', async () => {
    reads.set('b /permission-requests', { state: 'ok', result: [request('r1')] })
    reads.set('c /permission-requests', { state: 'login' })
    const store = usePermissionRequestsStore()
    await store.lists.ensure('')
    await store.loadRemote()
    const ids = (store.all ?? []).map((item) => item.id)
    expect(ids).toEqual(['r1', 'b::r1'])
    const remote = store.all?.find((item) => item.id === 'b::r1')
    expect(remote?.server).toMatchObject({ name: 'Servidor B', projectName: 'Projeto Um', current: false })
    expect(remote?.batchId).toBe('b::lote')
    expect(store.all?.[0].server).toMatchObject({ name: 'Este Mac', current: true })
    expect(store.serverStates).toEqual([{ id: 'c', name: 'Servidor C', state: 'login' }])
  })

  it('aprova na origem e tira o pedido da lista com a resposta', async () => {
    reads.set('b /permission-requests', { state: 'ok', result: [request('r1')] })
    reads.set('POST b /permission-requests/r1/approve', { state: 'ok', result: { request: { ...request('r1'), status: 'approved' } } })
    const store = usePermissionRequestsStore()
    await store.loadRemote()
    await store.approve('b::r1', [])
    expect(writes).toEqual([{ serverId: 'b', method: 'POST', path: '/permission-requests/r1/approve', body: {} }])
    expect(api).not.toHaveBeenCalledWith(expect.stringContaining('approve'), expect.anything())
    expect(store.all?.find((item) => item.id === 'b::r1')).toBeUndefined()
  })

  it('ampliação de outro servidor aprova pela ponte com as chaves marcadas; o VALOR de variável secreta nunca vai: pede a tela de origem', async () => {
    reads.set('b /permission-requests', {
      state: 'ok',
      result: [request('r1'), { ...request('r2'), kind: 'secret' }, { ...request('r3'), widenings: [{ key: 'k', description: 'd' }] }],
    })
    reads.set('POST b /permission-requests/r3/approve', { state: 'ok', result: { request: { ...request('r3'), status: 'approved' } } })
    const store = usePermissionRequestsStore()
    await store.loadRemote()
    await expect(store.approve('b::r1', [], 'segredo')).rejects.toThrow(/Abra no servidor/)
    await expect(store.approve('b::r2', [])).rejects.toThrow(/Abra no servidor/)
    expect(writes).toEqual([])
    await store.approve('b::r3', ['k'])
    expect(writes).toEqual([{ serverId: 'b', method: 'POST', path: '/permission-requests/r3/approve', body: { confirm: ['k'] } }])
  })

  it('evento de outro servidor relê só a lista dele', async () => {
    vi.useFakeTimers()
    reads.set('b /permission-requests', { state: 'ok', result: [] })
    const store = usePermissionRequestsStore()
    await store.loadRemote()
    reads.set('b /permission-requests', { state: 'ok', result: [request('r9')] })
    listener?.({ serverId: 'b', serverName: 'B', current: false, type: 'catalog.changed', data: {} })
    await vi.advanceTimersByTimeAsync(600)
    vi.useRealTimers()
    expect(store.all?.map((item) => item.id)).toContain('b::r9')
  })
})

describe('mensagens de vários servidores', () => {
  it('soma o selo, etiqueta as linhas e mostra o estado de cada servidor', async () => {
    reads.set('b /messages', { state: 'ok', result: { threads: [thread('t1', '2026-12-01T11:00:00Z')], unread: 3, pending: 1 } })
    reads.set('c /messages', { state: 'offline' })
    const store = useMessagesStore()
    await store.load()
    await vi.waitFor(() => expect(store.threads).toHaveLength(2))
    expect(store.threads.map((item) => item.id)).toEqual(['b::t1', 't1'])
    expect(store.threads[0].server).toMatchObject({ name: 'Servidor B', projectName: 'Projeto Um' })
    expect(store.totalPending).toBe(2)
    expect(store.serverStates).toEqual([{ id: 'c', name: 'Servidor C', state: 'offline' }])
  })

  it('abre, responde, arquiva e muda o estado na origem', async () => {
    reads.set('b /messages', { state: 'ok', result: { threads: [thread('t1', '2026-12-01T11:00:00Z')], unread: 1 } })
    const message = { id: 'm1', conversationId: 't1', agentId: 'ana', from: 'agent', body: 'oi', level: 'info', createdAt: '2026-12-01T11:00:00Z' }
    reads.set('GET b /messages/t1', { state: 'ok', result: { messages: [message] } })
    reads.set('POST b /messages/t1/read', { state: 'ok', result: { unread: 0 } })
    reads.set('POST b /messages/t1/reply', { state: 'ok', result: { queued: false } })
    reads.set('PUT b /messages/t1/archive', { state: 'ok', result: { unread: 0 } })
    const store = useMessagesStore()
    await store.load()
    await vi.waitFor(() => expect(store.threads).toHaveLength(2))
    await store.openThread('b::t1')
    expect(store.open?.key).toBe('b::t1')
    expect(store.threads.find((item) => item.id === 'b::t1')?.unread).toBe(0)
    await store.reply('b::t1', 'oi de volta')
    expect(writes.some((write) => write.path === '/messages/t1/reply' && (write.body as { message: string }).message === 'oi de volta')).toBe(true)
    await store.archive('b::t1')
    // Arquivado continua na lista (os filtros da tela o põem nas Arquivadas), com a marca.
    expect(store.threads.find((item) => item.id === 'b::t1')?.archived).toBe(true)
    expect(api).not.toHaveBeenCalledWith(expect.stringContaining('/messages/t1/'), expect.anything())
  })
})
