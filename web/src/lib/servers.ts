import { computed, ref } from 'vue'

/**
 * ⚖️ TROCAR DE SERVIDOR é do app do Mac: a mesma janela carrega a tela de outro gateway, com o login dele — nada é
 * sincronizado e nada passa pelo gateway daqui. A tela só fala com a ponte nativa (`gatewayServers`, ver
 * `installers/macos/App.swift`); no navegador a ponte não existe e nada disto aparece.
 * ⛔ O app guarda só o nome e o endereço (nunca senha nem token), e só a tela deste Mac cadastra, remove e vê endereço:
 * a de outro servidor recebe os nomes e troca pelo id.
 */
export interface IServer {
  id: string
  name: string
  /** Só na tela deste Mac. */
  url?: string
  /** O gateway que o app sobe ("Este Mac"): fixo, o primeiro da lista. */
  local?: boolean
}

export interface IServerList {
  /** O servidor que está na janela. */
  current: string
  /** A tela pode cadastrar e remover (é a deste Mac). */
  manage: boolean
  /** A tela pode juntar projetos e mensagens dos outros servidores (a deste Mac e, no app novo, a de um servidor salvo). */
  aggregate: boolean
  servers: IServer[]
}

interface IBridge {
  postMessage(message: Record<string, unknown>): Promise<unknown>
}

function bridge(): IBridge | undefined {
  return (globalThis as { webkit?: { messageHandlers?: { gatewayServers?: IBridge } } }).webkit?.messageHandlers?.gatewayServers
}

/** Dentro do app do Mac (a ponte existe)? Lá o ícone da barra de menus é quem fala as mensagens. */
export function inMacApp(): boolean {
  return bridge() !== undefined
}

function parse(reply: unknown): IServerList | undefined {
  const value = reply as Partial<IServerList> | undefined
  if (!value || typeof value.current !== 'string' || !Array.isArray(value.servers)) return undefined
  const servers = value.servers.filter((server): server is IServer => typeof server?.id === 'string' && typeof server?.name === 'string')
  return { current: value.current, manage: value.manage === true, aggregate: value.aggregate === true || value.manage === true, servers }
}

const list = ref<IServerList>()
let reading: Promise<void> | undefined

/** A lista do app; `undefined` fora dele (navegador) ou antes da primeira leitura. */
export const serverList = computed(() => list.value)

/** O pedido à ponte: toda resposta é a lista como ficou. A recusa do app (endereço inválido, nome repetido) vem como erro, com o motivo. */
async function ask(message: Record<string, unknown>): Promise<void> {
  const native = bridge()
  if (!native) return
  const next = parse(await native.postMessage(message))
  if (next) list.value = next
}

/** Lê a lista uma vez (os dois menus pedem ao montar); a ponte que falha deixa a tela como no navegador. */
export function loadServers(): Promise<void> {
  return (reading ??= ask({ op: 'list' }).catch(() => undefined))
}

/** A janela passa a mostrar o início desse servidor (com `project`, já nele): esta tela sai. */
export function switchServer(id: string, project?: string, path?: 'notifications' | 'messages'): Promise<void> {
  return ask({ op: 'switch', id, ...(project ? { project } : {}), ...(path ? { path } : {}) })
}

/** A janela passa a mostrar UMA conversa de outro servidor, no turno pedido (o app antigo não conhece o caminho e abre o início de lá). */
export function openServerConversation(id: string, conversationId: string, options: { project?: string; turn?: number } = {}): Promise<void> {
  const { project, turn } = options
  return ask({ op: 'switch', id, path: `c/${conversationId}`, ...(project ? { project } : {}), ...(turn === undefined ? {} : { turn }) })
}

/**
 * 🗂️ Abre uma ABA NOVA do app (Cmd+clique no menu de projetos): no servidor `id`, já no projeto. A aba em que se está não muda.
 * Fora do app (ou app antigo, sem a operação), devolve `false` e quem chamou segue como um clique normal.
 */
export async function openTab(id: string, project?: string): Promise<boolean> {
  const native = bridge()
  if (!native) return false
  try {
    await native.postMessage({ op: 'openTab', id, ...(project ? { project } : {}) })
    return true
  } catch {
    return false
  }
}

/** Os projetos de um OUTRO servidor, como o app os leu com o login que a janela guarda de lá. */
export interface IServerProjects {
  id: string
  name: string
  /** `login`: sem login lá (a tela oferece "Entrar"); `offline`: não respondeu. */
  state: 'ok' | 'login' | 'offline'
  projects?: Array<{ id: string; name: string; color?: string }>
}

const others = ref<IServerProjects[]>()
/** Os projetos dos outros servidores (fora do app, nada). */
export const otherServerProjects = computed(() => others.value)

/** Pede ao app os projetos dos outros servidores (a cada abertura do menu: login e lista mudam). */
export async function loadOtherProjects(): Promise<void> {
  const native = bridge()
  if (!native) return
  try {
    const reply = (await native.postMessage({ op: 'projects' })) as { servers?: IServerProjects[] } | undefined
    if (Array.isArray(reply?.servers)) others.value = reply.servers.filter((server) => typeof server?.id === 'string')
  } catch {
    // App antigo (sem a operação) ou ponte fora: o menu fica como antes.
  }
}

export function addServer(name: string, url: string): Promise<void> {
  return ask({ op: 'add', name, url })
}

export function removeServer(id: string): Promise<void> {
  return ask({ op: 'remove', id })
}

/** O motivo que o app deu ao recusar (a ponte rejeita com um `Error`). */
export function bridgeReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Se a ponte do app existe (falso no navegador comum). */
export function bridgeAvailable(): boolean {
  return bridge() !== undefined
}

/**
 * 🔁 Pedido a QUALQUER servidor da lista (ou "local"), feito pelo app com o login que a janela guarda de lá.
 * `path` começa em `/v1/`. Resposta: `{ status, body }`; sem login `401 { error: 'login' }`, fora do ar `0 { error: 'offline' }`.
 * Fora do app rejeita com erro (não há ponte).
 */
export async function serverRequest<T = unknown>(serverId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const native = bridge()
  if (!native) throw new Error('Fora do app do Mac.')
  const reply = (await native.postMessage({ op: 'request', serverId, method, path, ...(body === undefined ? {} : { body }) })) as { status?: unknown; body?: unknown } | undefined
  return { status: typeof reply?.status === 'number' ? reply.status : 0, body: reply?.body as T }
}

/** Evento de um servidor, repassado pelo app (`message.created`, `catalog.changed`). `current`: é o servidor da janela. */
export interface IServerEvent {
  serverId: string
  serverName: string
  type: string
  data: unknown
  current: boolean
}

const eventListeners = new Set<(event: IServerEvent) => void>()

/** Ouve os eventos de todos os servidores; devolve a função que para de ouvir. Fora do app nunca dispara. */
export function onServerEvent(listener: (event: IServerEvent) => void): () => void {
  eventListeners.add(listener)
  const host = globalThis as { __gatewayServerEvent?: (event: IServerEvent) => void }
  host.__gatewayServerEvent ??= (event) => {
    for (const each of [...eventListeners]) {
      try {
        each(event)
      } catch {
        // Um ouvinte com defeito não derruba os outros.
      }
    }
  }
  return () => {
    eventListeners.delete(listener)
  }
}

/** Só para os testes: volta ao estado de antes da primeira leitura. */
export function forgetServers(): void {
  list.value = undefined
  reading = undefined
}
