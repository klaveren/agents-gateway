import * as servers from '@/lib/servers'
import { ApiError } from '@/lib/api'

/**
 * 🌐 OS OUTROS SERVIDORES do app do Mac, para as listas de Notificações e Mensagens: um adaptador fino sobre a ponte
 * (`lib/servers`). Fora do app (navegador) nada existe aqui e as telas ficam como sempre foram.
 * ⛔ Nada de credencial: a ponte do app fala com cada servidor com o login que a janela guarda de lá.
 * ⚖️ As funções da ponte são lidas por nome, com checagem: com o app (ou o `servers.ts`) sem elas, a tela segue no navegador.
 */
export type TRemoteState = 'ok' | 'login' | 'offline'

export interface IRemoteServer {
  id: string
  name: string
}

export interface IRemoteEvent {
  serverId: string
  serverName: string
  current: boolean
  type: 'message.created' | 'catalog.changed'
  data: unknown
}

interface IBridgeApi {
  bridgeAvailable?: () => boolean
  serverRequest?: <T>(serverId: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: T }>
  onServerEvent?: (listener: (event: IRemoteEvent) => void) => () => void
}

const bridgeApi = () => servers as unknown as IBridgeApi

/** Dentro do app, com a ponte nova? */
export function remoteAvailable(): boolean {
  try {
    const api = bridgeApi()
    // ⚖️ O app diz se esta tela junta os outros servidores (`aggregate`): a deste Mac sempre; a de um servidor salvo, no app
    // novo. O app antigo só deixa a deste Mac (`manage`).
    const list = servers.serverList.value
    return typeof api.serverRequest === 'function' && api.bridgeAvailable?.() === true && (list === undefined || list.aggregate === true)
  } catch {
    return false
  }
}

/** Os servidores salvos que NÃO estão na janela (a lista deste fica na API de sempre). Fora do app: nenhum. */
export function otherServers(): IRemoteServer[] {
  if (!remoteAvailable()) return []
  const list = servers.serverList.value
  if (!list) return []
  return list.servers.filter((server) => server.id !== list.current).map((server) => ({ id: server.id, name: server.name }))
}

/** O nome do servidor da janela (a etiqueta uniforme das linhas). */
export function currentServer(): IRemoteServer | undefined {
  const list = servers.serverList.value
  const found = list?.servers.find((server) => server.id === list.current)
  return found ? { id: found.id, name: found.name } : undefined
}

/** A lista do app pode ainda não ter sido lida: lê (uma vez). */
export function ensureServers(): Promise<void> {
  return remoteAvailable() ? servers.loadServers() : Promise.resolve()
}

interface IEnvelope<T> {
  ok?: boolean
  result?: T
  code?: string
  message?: string
  details?: unknown
}

/**
 * Uma leitura de outro servidor: nunca lança. `login` = sem login lá; `offline` = não respondeu (ou deu erro do servidor).
 */
export async function remoteRead<T>(serverId: string, path: string): Promise<{ state: TRemoteState; result?: T }> {
  const call = bridgeApi().serverRequest
  if (!call) return { state: 'offline' }
  try {
    const reply = await call<IEnvelope<T> | { error?: string }>(serverId, 'GET', `/v1${path}`)
    if (reply.status === 401 || (reply.body as { error?: string } | undefined)?.error === 'login') return { state: 'login' }
    if (reply.status === 0 || reply.status >= 500) return { state: 'offline' }
    const envelope = reply.body as IEnvelope<T>
    if (reply.status >= 400 || !envelope?.ok) return { state: 'offline' }
    return { state: 'ok', result: envelope.result as T }
  } catch {
    return { state: 'offline' }
  }
}

/** Uma gravação no servidor de origem: devolve o resultado ou lança `ApiError` (a tela mostra o motivo, como numa chamada daqui). */
export async function remoteWrite<T>(serverId: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
  const call = bridgeApi().serverRequest
  if (!call) throw new ApiError(0, 'offline', 'Este app não fala com outros servidores.')
  const reply = await call<IEnvelope<T> | { error?: string }>(serverId, method, `/v1${path}`, body)
  const marker = (reply.body as { error?: string } | undefined)?.error
  if (reply.status === 401 || marker === 'login') throw new ApiError(401, 'login', 'Entre neste servidor para continuar.')
  if (reply.status === 0 || marker === 'offline') throw new ApiError(0, 'offline', 'O servidor não respondeu.')
  const envelope = reply.body as IEnvelope<T>
  if (reply.status >= 400 || !envelope?.ok) throw new ApiError(reply.status, envelope?.code, envelope?.message ?? `HTTP ${reply.status}`, envelope?.details)
  return envelope.result as T
}

/** Os avisos de OUTROS servidores (`current: false`); devolve o cancelamento. */
export function onOtherServerEvent(listener: (event: IRemoteEvent) => void): () => void {
  const subscribe = bridgeApi().onServerEvent
  if (!subscribe || !remoteAvailable()) return () => undefined
  return subscribe((event) => {
    if (!event.current) listener(event)
  })
}

/** A chave de uma linha de outro servidor: `<servidor>::<id>` (nada colide entre servidores). */
export const SEPARATOR = '::'
export const remoteKey = (serverId: string, id: string) => `${serverId}${SEPARATOR}${id}`
export function splitRemoteKey(key: string): { serverId?: string; id: string } {
  const at = key.indexOf(SEPARATOR)
  return at === -1 ? { id: key } : { serverId: key.slice(0, at), id: key.slice(at + SEPARATOR.length) }
}

/** Os nomes dos projetos de um servidor (barato: uma leitura); sem ela, o id serve. */
export async function remoteProjectNames(serverId: string): Promise<Record<string, string>> {
  const read = await remoteRead<Array<{ id: string; name: string }>>(serverId, '/projects')
  const names: Record<string, string> = {}
  for (const project of read.result ?? []) if (project?.id) names[project.id] = project.name
  return names
}

/** Junta as chamadas em rajada (o aviso de várias mudanças vira uma leitura só). */
export function debounced(run: () => void, ms = 400): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  return () => {
    clearTimeout(timer)
    timer = setTimeout(run, ms)
  }
}
