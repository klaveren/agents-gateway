import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api, ApiError } from '@/lib/api'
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
import type { IOutgoingFile } from '@/stores/thread'

/** 💬 Uma mensagem de um fio (ver `PersonMessage.Model` no servidor). */
export interface IPersonMessage {
  id: string
  conversationId: string
  projectId?: string
  agentId: string
  from: 'agent' | 'person'
  authorId?: string
  title?: string
  body: string
  level: 'info' | 'attention' | 'urgent'
  turn?: number
  createdAt: string
  readAt?: string
  /** Só no pedido (`attention`/`urgent`): pendente, respondido ou resolvido. */
  status?: 'pending' | 'answered' | 'resolved'
  answeredAt?: string
  /** Quem deu o pedido por resolvido (o agente ou a pessoa) e quando. */
  resolvedBy?: 'agent' | 'person'
  resolvedAt?: string
  /** Na resposta da pessoa: o id do pedido a que ela respondeu. */
  replyTo?: string
  /** 📎 Na resposta da pessoa: os anexos que foram com ela (o nome, o tipo e o tamanho). */
  files?: Array<{ name: string; mimeType: string; size: number }>
}

/** Uma resposta da pessoa a caminho (ver `outbox`). `confirmed`: o fio já a trouxe do servidor (a bolha dela é a de lá). */
/**
 * ✅ O item já foi tratado e pode ir para as arquivadas: o pedido, quando nada dele está em aberto (`open === 0`; respondido
 * sem a pessoa dar por resolvido ainda conta); o item de avisos, quando já foi lido. Item de projeto conectado cuja origem
 * não manda `open` (versão antiga) não entra: não dá para saber.
 */
export function isResolved(thread: IPersonThread): boolean {
  if (thread.open === undefined && (thread.origin || thread.requestId)) return false
  if (thread.requestId) return thread.open === 0
  return !thread.unread && !thread.open
}

export interface IOutgoingReply {
  id: string
  key: string
  body: string
  replyTo?: string
  /** 📎 Os nomes dos anexos que vão junto. */
  files?: string[]
  createdAt: string
  state: 'sending' | 'sent' | 'failed'
  error?: string
  queued?: boolean
  confirmed?: boolean
  /** Quantas mensagens do agente o item tinha quando ela foi: chegou mais uma, ele respondeu. */
  agentsBefore?: number
}

/**
 * 🔑 O item a que a mensagem pertence (o mesmo `messageKeyOf` do servidor): o pedido é o próprio item; a resposta a ele
 * (da pessoa ou o retorno do agente) vai para o item dele; o resto, para o item da conversa.
 */
export function messageKeyOf(message: Pick<IPersonMessage, 'id' | 'from' | 'status' | 'replyTo' | 'conversationId'>): string {
  if (message.from === 'agent' && message.status) return message.id
  return message.replyTo ?? message.conversationId
}

/** 💬 Um item da caixa: um pedido do agente (com as respostas) ou os avisos de uma conversa. */
export interface IPersonThread {
  /** O id do item: o do pedido ou o da conversa. */
  id: string
  /** No item de pedido: o id do pedido. */
  requestId?: string
  conversationId: string
  agentId: string
  projectId?: string
  title?: string
  last: IPersonMessage
  unread: number
  /** Quantos pedidos do fio ainda estão pendentes. */
  pending: number
  /** Quantos pedidos do item estão em aberto (pendente ou respondido sem resolver); sem o campo, origem antiga: não se sabe. */
  open?: number
  archived: boolean
  /** 🔌 Só nos itens de um projeto conectado: a conversa mora na origem (`stale`: a origem não respondeu, é a última lista). */
  origin?: { projectId: string; url: string; stale?: boolean }
  /** 🌐 No app do Mac: de que servidor o item veio (a etiqueta da linha). `id` já vem prefixado quando `current` é falso. */
  server?: { id: string; name: string; current: boolean; projectName?: string }
}

/** O pedido sem nada em aberto. */
export const isDoneThread = (thread: IPersonThread): boolean => !!thread.requestId && thread.open === 0
/**
 * ⚖️ O QUE ESTÁ PENDENTE: na caixa e com algo em aberto. É a ÚNICA regra, do filtro "Pendentes" e do selo do sino: antes o
 * selo somava mensagens não lidas (até as de pedidos resolvidos, que o filtro esconde) e os dois números nunca batiam (26/12: 13
 * no selo, 9 pendentes, nenhum em comum). O que não foi lido tem o filtro próprio, "Não lidas".
 */
export const isPendingThread = (thread: IPersonThread): boolean => !thread.archived && !isDoneThread(thread)

/**
 * 💬 A CAIXA DE MENSAGENS da pessoa: os itens (um por pedido; os avisos, um por conversa), os pendentes (o selo da navegação) e
 * o fio aberto. O stream da caixa de entrada avisa (`message.created`) e a lista se relê.
 */
export const useMessagesStore = defineStore('messages', () => {
  const ownThreads = ref<IPersonThread[]>([])
  const unread = ref(0)
  const pending = ref(0)
  const loaded = ref(false)
  /** O item aberto: o id dele, a conversa de origem e as mensagens só dele. */
  const open = ref<{ key: string; conversationId: string; messages: IPersonMessage[] }>()

  /**
   * 🌐 No app do Mac: as caixas dos OUTROS servidores salvos, cada um no seu ritmo (um lento ou fora do ar não segura os
   * outros). Os itens de lá têm o id prefixado com o servidor (nada colide) e toda ação vai à origem.
   */
  interface IRemote {
    name: string
    state: TRemoteState
    threads: IPersonThread[]
    unread: number
    pending: number
  }
  const remote = ref<Record<string, IRemote>>({})
  let watching: (() => void) | undefined
  const refreshers = new Map<string, () => void>()
  function patchRemote(serverId: string, change: (entry: IRemote) => Partial<IRemote>): void {
    const entry = remote.value[serverId]
    if (entry) remote.value = { ...remote.value, [serverId]: { ...entry, ...change(entry) } }
  }

  async function readRemote(serverId: string, name: string): Promise<void> {
    // 🗂️ A caixa e as arquivadas juntas: os filtros (Pendentes, Resolvidos, Todos, Arquivadas) são feitos na tela.
    const [read, stored, names] = await Promise.all([
      remoteRead<{ threads: IPersonThread[]; unread: number; pending?: number }>(serverId, '/messages'),
      remoteRead<{ threads: IPersonThread[] }>(serverId, '/messages?archived=1'),
      remoteProjectNames(serverId),
    ])
    if (read.state !== 'ok' || !read.result) {
      remote.value = { ...remote.value, [serverId]: { ...(remote.value[serverId] ?? { threads: [], unread: 0, pending: 0 }), name, state: read.state } }
      return
    }
    const items = [...read.result.threads, ...(stored.result?.threads ?? [])].map((thread) => ({
      ...thread,
      id: remoteKey(serverId, thread.id),
      server: { id: serverId, name, current: false, projectName: (thread.projectId && names[thread.projectId]) || thread.projectId },
    }))
    remote.value = { ...remote.value, [serverId]: { name, state: 'ok', threads: items, unread: read.result.unread, pending: read.result.pending ?? 0 } }
  }

  /** Lê os outros servidores em paralelo e liga o aviso (uma vez). Nunca lança. */
  async function loadRemote(): Promise<void> {
    if (!remoteAvailable()) return
    await ensureServers()
    const others = otherServers()
    const known = new Set(others.map((server) => server.id))
    remote.value = Object.fromEntries(Object.entries(remote.value).filter(([id]) => known.has(id)))
    for (const server of others)
      if (!refreshers.has(server.id))
        refreshers.set(
          server.id,
          debounced(() => void readRemote(server.id, server.name)),
        )
    watching ??= onOtherServerEvent((event) => {
      if (event.type === 'message.created') refreshers.get(event.serverId)?.()
    })
    await Promise.allSettled(others.map((server) => readRemote(server.id, server.name)))
  }

  /** Os itens: os deste servidor (com a etiqueta, no app) e os dos outros. */
  const threads = computed<IPersonThread[]>({
    get() {
      const server = remoteAvailable() ? currentServer() : undefined
      const own = server ? ownThreads.value.map((thread) => ({ ...thread, server: { ...server, current: true, projectName: thread.server?.projectName } })) : ownThreads.value
      const others = Object.values(remote.value).flatMap((entry) => entry.threads)
      return others.length ? [...own, ...others].sort((a, b) => b.last.createdAt.localeCompare(a.last.createdAt)) : own
    },
    set(value) {
      ownThreads.value = value
    },
  })
  /** O selo da navegação: os itens pendentes de todos os servidores, o mesmo número do filtro "Pendentes". */
  const totalPending = computed(() => threads.value.filter(isPendingThread).length)
  /** Servidores que não deram a caixa (o aviso "entrar" / "fora do ar"). */
  const serverStates = computed(() =>
    Object.entries(remote.value)
      .filter(([, entry]) => entry.state !== 'ok')
      .map(([id, entry]) => ({ id, name: entry.name, state: entry.state })),
  )

  async function load(): Promise<void> {
    // 🌐 Os outros servidores vão por conta própria: a caixa daqui não espera por eles.
    void loadRemote().catch(() => undefined)
    // 🗂️ A caixa e as arquivadas juntas (ver `readRemote`): "Todos" é tudo, e cada filtro tem a sua contagem.
    const [result, stored] = await Promise.all([
      api<{ threads: IPersonThread[]; unread: number; pending?: number }>('/messages'),
      api<{ threads: IPersonThread[] }>('/messages', { query: { archived: 1 } }),
    ])
    ownThreads.value = [...result.threads, ...stored.threads].sort((a, b) => b.last.createdAt.localeCompare(a.last.createdAt))
    unread.value = result.unread
    pending.value = result.pending ?? 0
    loaded.value = true
  }

  /**
   * 👀 A pessoa está OLHANDO a tela: aba visível e janela em foco. ⚖️ Mensagem que chega com o fio aberto numa janela de
   * fundo (outra aba, o app do Mac atrás de outro) fica NÃO LIDA: o selo avisa, e ela vira lida quando a pessoa volta.
   */
  const looking = () => typeof document === 'undefined' || (document.visibilityState === 'visible' && document.hasFocus())

  async function openRemoteThread(serverId: string, id: string, key: string, markRead: boolean): Promise<void> {
    const read = await remoteWrite<{ messages: IPersonMessage[] }>(serverId, 'GET', `/messages/${encodeURIComponent(id)}`)
    const messages = read.messages.filter((message) => messageKeyOf(message) === id)
    open.value = { key, conversationId: read.messages[0]?.conversationId ?? id, messages }
    settleOutbox()
    if (markRead && messages.some((message) => message.from === 'agent' && !message.readAt)) {
      const done = await remoteWrite<{ unread: number }>(serverId, 'POST', `/messages/${encodeURIComponent(id)}/read`)
      patchRemote(serverId, (entry) => ({ unread: done.unread, threads: entry.threads.map((thread) => (thread.id === key ? { ...thread, unread: 0 } : thread)) }))
    }
  }

  async function openThread(key: string, markRead = true): Promise<void> {
    const origin = splitRemoteKey(key)
    if (origin.serverId) return openRemoteThread(origin.serverId, origin.id, key, markRead)
    const result = await api<{ messages: IPersonMessage[] }>(`/messages/${encodeURIComponent(key)}`)
    // O id da conversa traz a conversa inteira: o item dela é só o que não é de pedido.
    const messages = result.messages.filter((message) => messageKeyOf(message) === key)
    open.value = { key, conversationId: result.messages[0]?.conversationId ?? key, messages }
    settleOutbox()
    if (markRead && messages.some((message) => message.from === 'agent' && !message.readAt)) {
      const read = await api<{ unread: number }>(`/messages/${encodeURIComponent(key)}/read`, { method: 'POST' })
      unread.value = read.unread
      ownThreads.value = ownThreads.value.map((thread) => (thread.id === key ? { ...thread, unread: 0 } : thread))
    }
  }

  /**
   * 📤 As respostas que a pessoa mandou desta tela, antes de o fio as trazer do servidor: entram NA HORA (enviando), e a
   * enviada segue esperando a resposta do agente (os três pontos) até chegar uma mensagem dele no item. ⚖️ Só na memória:
   * o fio gravado é a verdade; isto é o que ainda não chegou nele.
   */
  const outbox = ref<IOutgoingReply[]>([])
  let outgoingSeq = 0
  const agentCount = (key: string) => (open.value?.key === key ? open.value.messages.filter((message) => message.from === 'agent').length : undefined)
  function patchOutgoing(id: string, patch: Partial<IOutgoingReply>): void {
    outbox.value = outbox.value.map((item) => (item.id === id ? { ...item, ...patch } : item))
  }
  /**
   * O fio do item foi relido: a enviada já está nele (a bolha passa a ser a do servidor) e, se o agente respondeu depois
   * dela, sai de vez. Sem a contagem de antes (foi mandada com outro item aberto), não há o que esperar: sai também.
   */
  function settleOutbox(): void {
    const current = open.value
    if (!current) return
    const agents = current.messages.filter((message) => message.from === 'agent').length
    outbox.value = outbox.value
      .filter((item) => item.key !== current.key || item.state !== 'sent' || (item.agentsBefore !== undefined && agents <= item.agentsBefore))
      .map((item) => (item.key === current.key && item.state === 'sent' ? { ...item, confirmed: true } : item))
  }
  /** Tira da tela a que falhou (o texto já voltou para a caixa). */
  function dismissOutgoing(id: string): void {
    outbox.value = outbox.value.filter((item) => item.id !== id)
  }

  /** Responde pela caixa; com `replyTo`, é a resposta a UM pedido (que vira respondido; com `resolve`, resolvido: "Responder e resolver"). 📎 `files` vão junto, para o turno. */
  async function reply(key: string, message: string, replyTo?: string, files: IOutgoingFile[] = [], resolve = false): Promise<{ queued: boolean }> {
    // A que falhou antes no mesmo item sai: a pessoa está mandando de novo.
    const item: IOutgoingReply = {
      id: `local-${++outgoingSeq}`,
      key,
      body: message,
      replyTo,
      ...(files.length ? { files: files.map((file) => file.name) } : {}),
      createdAt: new Date().toISOString(),
      state: 'sending',
    }
    outbox.value = [...outbox.value.filter((other) => other.key !== key || other.state !== 'failed'), item]
    let result: { queued: boolean }
    const origin = splitRemoteKey(key)
    const body = { message, ...(replyTo ? { replyTo } : {}), ...(files.length ? { files } : {}), ...(resolve ? { resolve: true } : {}) }
    try {
      // ⛔ A ponte do app só leva `{message, replyTo?}`: anexo se manda na tela do servidor de origem.
      if (origin.serverId && files.length) throw new ApiError(0, 'own_screen', 'Anexos só vão pela tela do servidor de origem: abra lá para responder.')
      result = origin.serverId
        ? await remoteWrite<{ queued: boolean }>(origin.serverId, 'POST', `/messages/${encodeURIComponent(origin.id)}/reply`, {
            message,
            ...(replyTo ? { replyTo } : {}),
            ...(resolve ? { resolve: true } : {}),
          })
        : await api<{ queued: boolean }>(`/messages/${encodeURIComponent(key)}/reply`, { method: 'POST', body })
    } catch (failure) {
      // 🗑️ A conversa da mensagem foi apagada: o motivo em português e o que fazer, no lugar do erro cru.
      const gone = failure instanceof ApiError && failure.code === 'conversation_deleted'
      const reason = gone ? 'a conversa desta mensagem foi apagada. Resolva ou arquive o item.' : failure instanceof Error ? failure.message : String(failure)
      patchOutgoing(item.id, { state: 'failed', error: reason })
      throw failure
    }
    patchOutgoing(item.id, { state: 'sent', queued: result.queued, agentsBefore: agentCount(key) })
    // ⚠️ Já foi: a releitura que falhar não desfaz o envio (devolver o texto faria a pessoa mandar duas vezes).
    await Promise.all([openThread(key), origin.serverId ? readRemote(origin.serverId, remote.value[origin.serverId]?.name ?? '') : load()]).catch(() => undefined)
    return result
  }

  /** 📌 Dá o pedido por tratado (`resolved`) ou o reabre (`pending`); o estado local muda sem reler tudo. */
  async function setStatus(key: string, messageId: string, status: 'resolved' | 'pending'): Promise<void> {
    const origin = splitRemoteKey(key)
    const path = (id: string) => `/messages/${encodeURIComponent(id)}/${encodeURIComponent(messageId)}/status`
    const result = origin.serverId
      ? await remoteWrite<{ status: 'resolved' | 'pending'; pending: number }>(origin.serverId, 'PUT', path(origin.id), { status })
      : await api<{ status: 'resolved' | 'pending'; pending: number }>(path(key), { method: 'PUT', body: { status } })
    const threadId = origin.serverId ? remoteKey(origin.serverId, messageId) : messageId
    if (origin.serverId) {
      patchRemote(origin.serverId, (entry) => ({
        pending: result.pending,
        threads: entry.threads.map((thread) =>
          thread.id === threadId
            ? { ...thread, pending: result.status === 'pending' ? 1 : 0, open: result.status === 'pending' ? 1 : 0, archived: result.status === 'resolved' }
            : thread,
        ),
      }))
    } else pending.value = result.pending
    if (open.value?.key === key) {
      open.value = {
        ...open.value,
        messages: open.value.messages.map((message) =>
          message.id === messageId
            ? {
                ...message,
                status: result.status,
                ...(result.status === 'pending'
                  ? { answeredAt: undefined, resolvedBy: undefined, resolvedAt: undefined }
                  : { resolvedBy: 'person' as const, resolvedAt: new Date().toISOString() }),
              }
            : message,
        ),
      }
    }
    if (!origin.serverId)
      ownThreads.value = ownThreads.value.map((thread) =>
        // O pedido resolvido vai às arquivadas (e o reaberto volta), como no servidor.
        thread.id === messageId
          ? { ...thread, pending: result.status === 'pending' ? 1 : 0, open: result.status === 'pending' ? 1 : 0, archived: result.status === 'resolved' }
          : thread,
      )
  }

  async function archive(key: string, value = true): Promise<void> {
    const origin = splitRemoteKey(key)
    if (origin.serverId) {
      const done = await remoteWrite<{ unread: number }>(origin.serverId, 'PUT', `/messages/${encodeURIComponent(origin.id)}/archive`, { archived: value })
      patchRemote(origin.serverId, (entry) => ({ unread: done.unread, threads: entry.threads.map((thread) => (thread.id === key ? { ...thread, archived: value } : thread)) }))
      return
    }
    const result = await api<{ unread: number }>(`/messages/${encodeURIComponent(key)}/archive`, { method: 'PUT', body: { archived: value } })
    unread.value = result.unread
    ownThreads.value = ownThreads.value.map((thread) => (thread.id === key ? { ...thread, archived: value } : thread))
  }

  /** O stream avisou: uma mensagem chegou (ou foi lida em outro aparelho). O fio aberto também se relê. */
  function changed(event: { conversationId: string; unread: number }): void {
    unread.value = event.unread
    void load().catch(() => undefined)
    // Sem id de conversa (aviso de projeto conectado): o fio aberto, que pode ser da origem, também se relê.
    if (open.value && (!event.conversationId || open.value.conversationId === event.conversationId)) void openThread(open.value.key, looking()).catch(() => undefined)
  }

  /** A pessoa voltou à janela com o fio aberto: o que chegou enquanto ela estava fora vira lido agora. */
  function returned(): void {
    const current = open.value
    if (!current || !looking() || !current.messages.some((message) => message.from === 'agent' && !message.readAt)) return
    void openThread(current.key).catch(() => undefined)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', returned)
    document.addEventListener('visibilitychange', returned)
  }

  function reset(): void {
    ownThreads.value = []
    remote.value = {}
    unread.value = 0
    pending.value = 0
    open.value = undefined
    outbox.value = []
    loaded.value = false
  }

  const waiting = computed(() => ownThreads.value.filter((thread) => thread.unread > 0).length)

  return {
    threads,
    unread,
    totalPending,
    serverStates,
    loadRemote,
    pending,
    loaded,
    open,
    waiting,
    outbox,
    load,
    openThread,
    reply,
    dismissOutgoing,
    setStatus,
    archive,
    changed,
    reset,
  }
})
