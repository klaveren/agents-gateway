import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { useConnectionsStore } from './connections'
import { usePermissionRequestsStore } from './permissionRequests'
import { useResourceSecretsStore } from './resourceSecrets'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

/** 🔌 O valor preenchido por outro caminho muda a contagem de "falta cadastrar" da conexão, sem recarregar a página. */
describe('conexão: a contagem de pendentes acompanha as gravações de secreta', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(api).mockReset()
    vi.mocked(api).mockImplementation(
      async (path: string) => (path === '/connections' ? [] : { name: 'X', scope: 'agent', scopeId: 'a', request: { id: 'r', status: 'approved' } }) as never,
    )
  })
  const connectionReads = () => vi.mocked(api).mock.calls.filter(([path]) => path === '/connections').length

  it('gravar ou apagar uma variável relê as conexões', async () => {
    const secrets = useResourceSecretsStore()
    await secrets.save('/agents/a', 'X', { value: 'v' })
    expect(connectionReads()).toBe(1)
    await secrets.remove('/agents/a', 'X')
    expect(connectionReads()).toBe(2)
  })

  it('aprovar um pedido de secreta (com valor) relê as conexões; aprovar sem valor, não', async () => {
    const requests = usePermissionRequestsStore()
    await requests.approve('r', [], 'valor')
    expect(connectionReads()).toBe(1)
    await requests.approve('r', [])
    expect(connectionReads()).toBe(1)
  })

  it('voltar à janela relê as conexões', async () => {
    useConnectionsStore().follow()
    await Promise.resolve()
    const before = connectionReads()
    window.dispatchEvent(new Event('focus'))
    expect(connectionReads()).toBe(before + 1)
  })
})
