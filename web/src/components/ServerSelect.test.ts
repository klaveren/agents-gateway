import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ServerSelect from './ServerSelect.vue'
import { forgetServers } from '@/lib/servers'
import { reportRead, reportState } from '@/lib/reportRead'
import { useReportServer } from '@/composables/useReportServer'

const SERVERS = [
  { id: 'local', name: 'Mac', local: true },
  { id: 's4', name: 'Servidor 4' },
]
let app: App | undefined
let request: ReturnType<typeof vi.fn>

function bridge(servers = SERVERS) {
  request = vi.fn(async (message: { op: string; path?: string }) => {
    if (message.op === 'list') return { current: 'local', manage: true, servers }
    return { status: 200, body: { ok: true, result: { items: [] } } }
  })
  ;(globalThis as { webkit?: unknown }).webkit = { messageHandlers: { gatewayServers: { postMessage: request } } }
}

async function mount(query = '') {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  await router.push(`/x${query}`)
  const host = document.createElement('div')
  let picked: ReturnType<typeof useReportServer> | undefined
  app = createApp({
    setup() {
      picked = useReportServer()
      return () => h(ServerSelect, { modelValue: picked!.serverId.value, 'onUpdate:modelValue': picked!.choose })
    },
  })
  app.use(router).mount(host)
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
  return { host, router, picked: picked! }
}

beforeEach(() => forgetServers())
afterEach(() => {
  app?.unmount()
  app = undefined
  delete (globalThis as { webkit?: unknown }).webkit
})

describe('ServerSelect', () => {
  it('fica escondido no navegador', async () => {
    const { host } = await mount()
    expect(host.querySelector('select')).toBeNull()
  })

  it('fica escondido com um servidor só', async () => {
    bridge([SERVERS[0]])
    const { host } = await mount()
    expect(host.querySelector('select')).toBeNull()
  })

  it('aparece com 2+ servidores; o padrão é o da janela, e o rótulo local é "Este Mac"', async () => {
    bridge()
    const { host } = await mount()
    const select = host.querySelector('select')!
    expect(select.value).toBe('local')
    expect([...select.options].map((option) => option.textContent)).toEqual(['Este Mac', 'Servidor 4'])
  })

  it('escolher outro põe ?server na rota; voltar ao da janela tira', async () => {
    bridge()
    const { host, router } = await mount()
    const select = host.querySelector('select')!
    select.value = 's4'
    select.dispatchEvent(new Event('change'))
    await new Promise((resolve) => setTimeout(resolve))
    expect(router.currentRoute.value.query.server).toBe('s4')
    select.value = 'local'
    select.dispatchEvent(new Event('change'))
    await new Promise((resolve) => setTimeout(resolve))
    expect(router.currentRoute.value.query.server).toBeUndefined()
  })

  it('um ?server desconhecido é ignorado', async () => {
    bridge()
    const { picked } = await mount('?server=zzz')
    expect(picked.serverId.value).toBeUndefined()
  })

  it('mostra "entrar" e "fora do ar" conforme a última leitura', async () => {
    bridge()
    const { host } = await mount('?server=s4')
    reportState.value = 'login'
    await nextTick()
    expect(host.textContent).toContain('entrar')
    reportState.value = 'offline'
    await nextTick()
    expect(host.textContent).toContain('fora do ar')
  })
})

describe('reportRead', () => {
  it('outro servidor: vai à ponte com o caminho e a consulta', async () => {
    bridge()
    await import('@/lib/servers').then((module) => module.loadServers())
    await reportRead('s4', '/errors', { days: 7, kind: 'tool', tool: '' })
    expect(request).toHaveBeenCalledWith({ op: 'request', serverId: 's4', method: 'GET', path: '/v1/errors?days=7&kind=tool' })
    expect(reportState.value).toBe('ok')
  })

  it('401 vira "login" e 0 vira "offline"', async () => {
    bridge()
    request.mockResolvedValueOnce({ status: 401, body: { error: 'login' } })
    await expect(reportRead('s4', '/audit')).rejects.toMatchObject({ code: 'login' })
    expect(reportState.value).toBe('login')
    request.mockResolvedValueOnce({ status: 0, body: { error: 'offline' } })
    await expect(reportRead('s4', '/audit')).rejects.toMatchObject({ code: 'offline' })
    expect(reportState.value).toBe('offline')
  })
})
