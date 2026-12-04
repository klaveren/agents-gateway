import { afterEach, describe, expect, it, vi } from 'vitest'
import { addServer, bridgeAvailable, forgetServers, loadServers, onServerEvent, serverList, serverRequest, switchServer } from './servers'

type TWindow = { webkit?: unknown }
const LIST = {
  current: 'local',
  manage: true,
  servers: [
    { id: 'local', name: 'Este Mac', local: true },
    { id: 's4', name: 'Servidor 4', url: 'https://quatro.exemplo.com' },
  ],
}

function install(postMessage: (message: Record<string, unknown>) => Promise<unknown>) {
  const spy = vi.fn(postMessage)
  ;(globalThis as TWindow).webkit = { messageHandlers: { gatewayServers: { postMessage: spy } } }
  return spy
}

afterEach(() => {
  delete (globalThis as TWindow).webkit
  forgetServers()
})

describe('servers — a ponte do app do Mac', () => {
  it('no navegador (sem a ponte) não há lista, e trocar não faz nada', async () => {
    await loadServers()
    await switchServer('s4')
    expect(serverList.value).toBeUndefined()
  })

  it('lê a lista uma vez só, mesmo pedida pelos dois menus', async () => {
    const post = install(async () => LIST)
    await Promise.all([loadServers(), loadServers()])
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith({ op: 'list' })
    expect(serverList.value?.servers.map((server) => server.name)).toEqual(['Este Mac', 'Servidor 4'])
  })

  it('aggregate: a tela de um servidor salvo junta os outros no app novo; no antigo, só a deste Mac', async () => {
    install(async () => ({ ...LIST, current: 's4', manage: false, aggregate: true }))
    await loadServers()
    expect(serverList.value?.aggregate).toBe(true)
    forgetServers()
    install(async () => ({ ...LIST, current: 's4', manage: false }))
    await loadServers()
    expect(serverList.value?.aggregate).toBe(false)
    forgetServers()
    install(async () => LIST)
    await loadServers()
    expect(serverList.value?.aggregate).toBe(true)
  })

  it('a recusa do app chega como erro, com o motivo, e a lista fica como estava', async () => {
    install(async (message) => {
      if (message.op === 'add') throw new Error('Esse endereço já está cadastrado.')
      return LIST
    })
    await loadServers()
    await expect(addServer('Outro', 'https://quatro.exemplo.com')).rejects.toThrow('Esse endereço já está cadastrado.')
    expect(serverList.value?.servers).toHaveLength(2)
  })

  it('a ponte que falha na leitura deixa a tela como no navegador', async () => {
    install(async () => {
      throw new Error('recusado')
    })
    await loadServers()
    expect(serverList.value).toBeUndefined()
  })

  it('resposta fora do formato não vira lista', async () => {
    install(async () => ({ servers: 'x' }))
    await loadServers()
    expect(serverList.value).toBeUndefined()
  })
})

describe('servers — pedidos e eventos de qualquer servidor', () => {
  it('no navegador a ponte não existe: bridgeAvailable é falso e o pedido rejeita', async () => {
    expect(bridgeAvailable()).toBe(false)
    await expect(serverRequest('s4', 'GET', '/v1/permission-requests')).rejects.toThrow()
  })

  it('manda o op request e devolve status e corpo', async () => {
    const post = install(async () => ({ status: 200, body: { result: [] } }))
    expect(bridgeAvailable()).toBe(true)
    const reply = await serverRequest('s4', 'POST', '/v1/x', { a: 1 })
    expect(post).toHaveBeenCalledWith({ op: 'request', serverId: 's4', method: 'POST', path: '/v1/x', body: { a: 1 } })
    expect(reply).toEqual({ status: 200, body: { result: [] } })
  })

  it('onServerEvent recebe o que o app empurra e para ao cancelar', () => {
    const seen: string[] = []
    const off = onServerEvent((event) => seen.push(event.type))
    const push = (globalThis as { __gatewayServerEvent?: (e: unknown) => void }).__gatewayServerEvent!
    push({ serverId: 's4', serverName: 'S', type: 'catalog.changed', data: {}, current: false })
    off()
    push({ serverId: 's4', serverName: 'S', type: 'message.created', data: {}, current: false })
    expect(seen).toEqual(['catalog.changed'])
  })
})
