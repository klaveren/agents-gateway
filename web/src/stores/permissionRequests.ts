import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api, ApiError } from '@/lib/api'
import { type IPermissionRequest, needsOwnScreen, requestsKey } from '@/lib/permissionRequests'
import { keyedResource } from '@/lib/resource'
import { useConnectionsStore } from './connections'
import {
  currentServer,
  debounced,
  ensureServers,
  onOtherServerEvent,
  otherServers,
  remoteAvailable,
  remoteKey,
  remoteProjectNames,
  remoteRead,
  remoteWrite,
  splitRemoteKey,
  type TRemoteState,
} from '@/lib/remoteServers'
import type { IPermissionRule } from '@/lib/types'

/**
 * Os pedidos de permissão dos agentes (só admin): os ABERTOS (pendentes e vencidos), por agente (`agent:<id>`), pelas
 * regras de um projeto (`project:<id>`) e de todos (`''`, o selo da lista de agentes; ver `requestsKey`). ⚖️ Aprovar e recusar põem a resposta em toda chave já lida, sem reler; o
 * pedido novo (feito por um agente numa conversa) chega pelo `catalog.changed` (ver `catalogSync`).
 */
export const usePermissionRequestsStore = defineStore('permissionRequests', () => {
  const lists = keyedResource((key) => {
    const [scope, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
    if (scope === 'agent') return api<IPermissionRequest[]>(`/agents/${encodeURIComponent(id)}/permission-requests`)
    if (scope === 'project') return api<IPermissionRequest[]>(`/projects/${encodeURIComponent(id)}/permission-requests`)
    return api<IPermissionRequest[]>('/permission-requests')
  })

  /**
   * 🌐 No app do Mac: os pedidos dos OUTROS servidores salvos, cada servidor no seu ritmo (um lento ou fora do ar não segura
   * os outros). As linhas daqui têm o id (e o lote) prefixado com o servidor: nada colide, e aprovar/recusar vai à origem.
   */
  interface IRemote {
    name: string
    state: TRemoteState
    items: IPermissionRequest[]
  }
  const remote = ref<Record<string, IRemote>>({})
  let watching: (() => void) | undefined

  const tag = (request: IPermissionRequest, server: { id: string; name: string; current: boolean }, projectName?: string): IPermissionRequest => ({
    ...request,
    server: { ...server, ...(projectName ? { projectName } : {}) },
  })

  async function readRemote(serverId: string, name: string): Promise<void> {
    const [read, names] = await Promise.all([remoteRead<IPermissionRequest[]>(serverId, '/permission-requests'), remoteProjectNames(serverId)])
    const items =
      read.state === 'ok'
        ? (read.result ?? []).map((request) =>
            tag(
              { ...request, id: remoteKey(serverId, request.id), ...(request.batchId ? { batchId: remoteKey(serverId, request.batchId) } : {}) },
              { id: serverId, name, current: false },
              (request.projectId && names[request.projectId]) || request.projectName || request.projectId,
            ),
          )
        : (remote.value[serverId]?.items ?? [])
    remote.value = { ...remote.value, [serverId]: { name, state: read.state, items } }
  }

  /** Lê os outros servidores em paralelo e liga o aviso (uma vez). */
  async function loadRemote(): Promise<void> {
    if (!remoteAvailable()) return
    await ensureServers()
    const others = otherServers()
    const known = new Set(others.map((server) => server.id))
    remote.value = Object.fromEntries(Object.entries(remote.value).filter(([id]) => known.has(id)))
    watching ??= onOtherServerEvent((event) => {
      if (event.type === 'catalog.changed') refreshers.get(event.serverId)?.()
    })
    await Promise.allSettled(others.map((server) => readRemote(server.id, server.name)))
    for (const server of others)
      if (!refreshers.has(server.id))
        refreshers.set(
          server.id,
          debounced(() => void readRemote(server.id, server.name)),
        )
  }
  const refreshers = new Map<string, () => void>()

  /** Os pedidos abertos de todos os servidores, cada um com a etiqueta do servidor. */
  const all = computed<IPermissionRequest[] | undefined>(() => {
    const here = lists.get('')
    if (here === undefined && !Object.keys(remote.value).length) return here
    const server = remoteAvailable() ? currentServer() : undefined
    const own = (here ?? []).map((request) => (server ? tag(request, { ...server, current: true }) : request))
    return [...own, ...Object.values(remote.value).flatMap((entry) => entry.items)]
  })

  /** Servidores que não deram a lista (para o aviso "entrar" / "fora do ar"). */
  const serverStates = computed(() =>
    Object.entries(remote.value)
      .filter(([, entry]) => entry.state !== 'ok')
      .map(([id, entry]) => ({ id, name: entry.name, state: entry.state })),
  )

  function putRemote(serverId: string, request: IPermissionRequest): void {
    const entry = remote.value[serverId]
    if (!entry) return
    const open = request.status === 'pending' || request.status === 'expired'
    const key = remoteKey(serverId, request.id)
    const items = open
      ? entry.items.map((item) =>
          item.id === key
            ? tag(
                { ...request, id: key, ...(request.batchId ? { batchId: remoteKey(serverId, request.batchId) } : {}) },
                item.server ?? { id: serverId, name: entry.name, current: false },
                item.server?.projectName,
              )
            : item,
        )
      : entry.items.filter((item) => item.id !== key)
    remote.value = { ...remote.value, [serverId]: { ...entry, items } }
  }

  /** Troca o pedido (ou o tira, se não está mais aberto) em toda lista lida. */
  function put(request: IPermissionRequest): void {
    const open = request.status === 'pending' || request.status === 'expired'
    const own = request.agentId ? requestsKey({ agentId: request.agentId }) : requestsKey({ projectId: request.projectId })
    for (const key of lists.keys()) {
      if (key && key !== own) continue
      lists.update(key, (current) => (open ? current.map((item) => (item.id === request.id ? request : item)) : current.filter((item) => item.id !== request.id)))
    }
  }

  /**
   * ⛔ Aprovar: só passa pela sessão da tela (o cookie). `confirm` = as chaves de `widenings`, todas. `value` é o valor
   * digitado de um pedido `secret` (só ele leva; não fica na store).
   */
  async function approve(id: string, confirm: string[], value?: string): Promise<{ request: IPermissionRequest; permissions?: IPermissionRule[] }> {
    const origin = splitRemoteKey(id)
    if (origin.serverId) {
      // ⛔ A ponte leva `{note?, confirm?}` (o app mostra as ampliações na própria confirmação); o VALOR de uma variável
      // secreta nunca atravessa servidores: ela se aprova na tela do servidor de origem.
      const entry = remote.value[origin.serverId]?.items.find((item) => item.id === id)
      if (value !== undefined || (entry && needsOwnScreen(entry))) throw new ApiError(0, 'own_screen', 'Abra no servidor de origem para aprovar.')
      const result = await remoteWrite<{ request: IPermissionRequest; permissions?: IPermissionRule[] }>(
        origin.serverId,
        'POST',
        `/permission-requests/${encodeURIComponent(origin.id)}/approve`,
        confirm.length ? { confirm } : {},
      )
      putRemote(origin.serverId, result.request)
      return result
    }
    const result = await api<{ request: IPermissionRequest; permissions?: IPermissionRule[] }>(`/permission-requests/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: value === undefined ? { confirm } : { confirm, value },
    })
    put(result.request)
    // Valor de secreta gravado: a contagem de pendentes do projeto conectado muda.
    if (value !== undefined)
      void useConnectionsStore()
        .refresh()
        .catch(() => undefined)
    return result
  }

  async function reject(id: string, note?: string): Promise<IPermissionRequest> {
    const origin = splitRemoteKey(id)
    if (origin.serverId) {
      const done = await remoteWrite<IPermissionRequest>(origin.serverId, 'POST', `/permission-requests/${encodeURIComponent(origin.id)}/reject`, note ? { note } : {})
      putRemote(origin.serverId, done)
      return done
    }
    const request = await api<IPermissionRequest>(`/permission-requests/${encodeURIComponent(id)}/reject`, { method: 'POST', body: note ? { note } : {} })
    put(request)
    return request
  }

  /** O servidor recalculou as ampliações (o agente mudou no meio): a lista nova entra no pedido, para confirmar de novo. */
  function recomputed(id: string, widenings: IPermissionRequest['widenings']): void {
    for (const key of lists.keys()) lists.update(key, (current) => current.map((item) => (item.id === id ? { ...item, widenings, changed: true } : item)))
    const origin = splitRemoteKey(id)
    const entry = origin.serverId ? remote.value[origin.serverId] : undefined
    if (origin.serverId && entry)
      remote.value = { ...remote.value, [origin.serverId]: { ...entry, items: entry.items.map((item) => (item.id === id ? { ...item, widenings, changed: true } : item)) } }
  }

  /** Esquece o que veio dos outros servidores (o logout). */
  function resetRemote(): void {
    remote.value = {}
  }

  return { lists, approve, reject, recomputed, all, serverStates, loadRemote, resetRemote }
})
