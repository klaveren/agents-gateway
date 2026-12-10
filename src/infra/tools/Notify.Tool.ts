import { IInboxItem, ISentNotify, LIST_NOTIFY_TOOL, NOTIFY_TOOL, PERSON_MESSAGE_LEVELS, SENT_STATUS_FILTERS, TSentStatusFilter } from '@domain/models/PersonMessage.Model'
import type { ILocalTool, IToolResult } from './Tool.Types'

/** O que a ferramenta usa: mandar (o serviço) e o turno em curso da conversa (o ponto do contexto). */
export interface INotifyDesk {
  send(input: { sessionId: string; agentId: string; to: string; title?: string; body: string; level?: string; turn?: number; replyTo?: string }): Promise<string[]>
  /** Dá por resolvido um pedido do próprio agente (ver `PersonMessagesService.resolveByAgent`). */
  resolve?(input: { sessionId: string; agentId: string; messageId: string; note?: string; projectId?: string }): { resolved: boolean; id: string }
  turnOf?(sessionId: string): number | undefined
  /** 📤 O que o agente mandou (ver `PersonMessagesService.sentByAgent`). Ausente = sem o `list_notify`. */
  sent?(input: {
    sessionId: string
    agentId: string
    status?: TSentStatusFilter
    since?: Date
    onlyThisConversation?: boolean
    info?: boolean
    limit?: number
  }): Promise<{ items: ISentNotify[]; more: number }>
  /** 📬 A caixa de uma pessoa que liberou a leitura a este agente (ver `PersonMessagesService.inboxForAgent`). */
  inbox?(input: {
    sessionId: string
    agentId: string
    person: string
    status?: TSentStatusFilter
    since?: Date
    info?: boolean
    limit?: number
  }): Promise<{ person: string; items: IInboxItem[]; more: number }>
}

/**
 * 💬 `notify`: o agente escreve para uma pessoa — e ela responde da tela Mensagens, sem voltar à conversa; a resposta entra
 * aqui como mensagem dela. Para quando o agente PRECISA de alguém (uma decisão, um acesso, um "pronto") ou para avisar o
 * que terminou num agendamento ou hook, onde ninguém está olhando.
 */
export function notifyTool(desk: INotifyDesk): ILocalTool {
  return {
    origin: 'local',
    name: NOTIFY_TOOL,
    description:
      'Message a person in their Messages inbox (and phone, if enabled): when you need someone (decision, access, confirmation) or to report what finished when nobody watches (schedule, hook). ' +
      'Their reply returns here as a message from them. Write a short title and a self-contained message (what you need and why). ' +
      'Answering a reply that names a request ("pedido m_…")? Pass replyTo with that id and level info: your answer stays in its item. ' +
      'Resolving: once you FINISHED what the reply to your request asked, call with resolve = the request id (m_…) and an optional note (short closing line): it leaves their inbox as resolved by you. ' +
      'Only your own requests; never resolve without having done it, nor while the work is open or blocked. Resolving sends nothing else (no to/message). ' +
      'Not for delegated conversations: report to the delegating agent in your reply.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '"admins" (project administrators), "owner" (owner of this conversation), or name/e-mail of a project person' },
        title: { type: 'string', description: 'Short subject' },
        message: { type: 'string', description: 'Markdown message, self-contained' },
        level: { type: 'string', enum: [...PERSON_MESSAGE_LEVELS], description: 'info (default), attention (needs answer) or urgent' },
        replyTo: { type: 'string', description: 'Id (m_…) of the request you answer' },
        resolve: { type: 'string', description: 'Id (m_…) of YOUR finished request (use alone, optional note)' },
        note: { type: 'string', description: 'With resolve: short closing line' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      if (!sessionId || !context?.agentId) return { status: 'error', result: `${NOTIFY_TOOL} only works inside a conversation.` }
      if (typeof args.resolve === 'string' && args.resolve.trim()) {
        if (!desk.resolve) return { status: 'error', result: 'Resolving is not available here.' }
        try {
          const done = desk.resolve({
            sessionId,
            agentId: context.agentId,
            messageId: args.resolve.trim(),
            ...((context.conversationProjectId ?? context.projectId) ? { projectId: context.conversationProjectId ?? context.projectId } : {}),
            ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
          })
          return { status: 'success', result: done.resolved ? `Request ${done.id} marked as resolved.` : `Request ${done.id} was already resolved.` }
        } catch (error: unknown) {
          return { status: 'error', result: `Could not resolve: ${error instanceof Error ? error.message : String(error)}` }
        }
      }
      if (typeof args.to !== 'string' || typeof args.message !== 'string')
        return { status: 'error', result: 'to and message are required (or resolve, to close a request of yours).' }
      try {
        const names = await desk.send({
          sessionId,
          agentId: context.agentId,
          to: typeof args.to === 'string' ? args.to : '',
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          body: typeof args.message === 'string' ? args.message : '',
          ...(typeof args.level === 'string' ? { level: args.level } : {}),
          ...(typeof args.replyTo === 'string' && args.replyTo.trim() ? { replyTo: args.replyTo.trim() } : {}),
          ...(desk.turnOf?.(sessionId) !== undefined ? { turn: desk.turnOf!(sessionId) } : {}),
        })
        return { status: 'success', result: `Sent to ${names.join(', ')}. Their reply, if any, will arrive in this conversation as a message from them.` }
      } catch (error: unknown) {
        return { status: 'error', result: `Could not send: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }
}

/**
 * 📤 `list_notify`: o agente lê o que ELE mandou com `notify` — os pedidos no projeto da conversa, o estado em cada pessoa
 * e a última resposta. Serve para conciliar: não repetir pedido vivo e fechar (`notify` com `resolve`) o que já foi feito.
 * ⛔ Só os envios deste agente; a caixa da pessoa e os de outros agentes ficam de fora.
 */
export function listNotifyTool(desk: INotifyDesk): ILocalTool {
  return {
    origin: 'local',
    name: LIST_NOTIFY_TOOL,
    description:
      `List what YOU sent with ${NOTIFY_TOOL} in this project: each request once, its status per person (pending, answered, resolved) and the latest reply. ` +
      `Use it before asking again (do not repeat a live request) and to find requests you already handled (close them with ${NOTIFY_TOOL} resolve). ` +
      "Only your own messages by default. With inbox = e-mail or name of a person, lists THAT person's Messages inbox in this project (items from any agent: status, unread, last message) — only if they allowed you in their profile.",
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...SENT_STATUS_FILTERS], description: 'open (default: pending or answered), pending, answered, resolved or all' },
        since: { type: 'string', description: 'Only sent on or after this date (ISO, e.g. 2026-12-01)' },
        conversation: { type: 'string', enum: ['any', 'this'], description: 'any (default: every conversation of this project) or this conversation only' },
        info: { type: 'boolean', description: 'Also list plain info messages (no status); only with status all or open' },
        limit: { type: 'number', description: 'Max items, newest first (default 20, max 100)' },
        inbox: { type: 'string', description: 'E-mail or name of a person who allowed you to read their inbox (this project only)' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      if (!sessionId || !context?.agentId) return { status: 'error', result: `${LIST_NOTIFY_TOOL} only works inside a conversation.` }
      const status = typeof args.status === 'string' && (SENT_STATUS_FILTERS as readonly string[]).includes(args.status) ? (args.status as TSentStatusFilter) : undefined
      if (args.status !== undefined && !status) return { status: 'error', result: `status must be one of: ${SENT_STATUS_FILTERS.join(', ')}` }
      let since: Date | undefined
      if (typeof args.since === 'string' && args.since.trim()) {
        since = new Date(args.since.trim())
        if (Number.isNaN(since.getTime())) return { status: 'error', result: 'since must be a date (ISO, e.g. 2026-12-01)' }
      }
      const person = typeof args.inbox === 'string' ? args.inbox.trim() : ''
      if (person) {
        if (!desk.inbox) return { status: 'error', result: 'Reading an inbox is not available here.' }
        try {
          const read = await desk.inbox({
            sessionId,
            agentId: context.agentId,
            person,
            ...(status ? { status } : {}),
            ...(since ? { since } : {}),
            ...(args.info === true ? { info: true } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          })
          if (!read.items.length) return { status: 'success', result: `Nothing in ${read.person}'s inbox with these filters.` }
          return { status: 'success', result: JSON.stringify(read.more ? read : { person: read.person, items: read.items }) }
        } catch (error: unknown) {
          return { status: 'error', result: `Could not read: ${error instanceof Error ? error.message : String(error)}` }
        }
      }
      if (!desk.sent) return { status: 'error', result: 'Listing is not available here.' }
      try {
        const { items, more } = await desk.sent({
          sessionId,
          agentId: context.agentId,
          ...(status ? { status } : {}),
          ...(since ? { since } : {}),
          ...(args.conversation === 'this' ? { onlyThisConversation: true } : {}),
          ...(args.info === true ? { info: true } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
        if (!items.length) return { status: 'success', result: 'Nothing found with these filters.' }
        return { status: 'success', result: JSON.stringify(more ? { items, more } : { items }) }
      } catch (error: unknown) {
        return { status: 'error', result: `Could not list: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }
}
