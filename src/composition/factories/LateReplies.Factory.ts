import { LateReplyService } from '@application/LateReply.Service'
import { drain } from '@infra/http/Drain.State'
import { DEFAULT_DB_PATH } from '@infra/persistence/Sqlite.ConversationRepository'
import { SqliteLateReplyRepository } from '@infra/persistence/Sqlite.LateReplyRepository'
import { makeAuth } from './Auth.Factory'
import { makeSessionStore } from './Orchestrator.Factory'
import { noticeAs, ownerOf, watchedConversation } from './Watches.Factory'

let service: LateReplyService | undefined

/**
 * As respostas guardadas (ver `LateReplyService`): entram em nome da conta DONA da conversa, pelo mesmo caminho das vigias.
 */
export function makeLateReplies(): LateReplyService {
  if (service) return service
  const configured = process.env.CONVERSATIONS_DB?.trim()
  service = new LateReplyService({
    repository: new SqliteLateReplyRepository(configured === 'off' ? ':memory:' : configured || DEFAULT_DB_PATH),
    draining: drain.active,
    deliver: async (sessionId, text) => {
      const conversation = await watchedConversation(sessionId)
      if (!conversation) return 'gone'
      if (conversation.archived) return 'archived'
      const owner = ownerOf(conversation.metadata)
      const session = owner ? makeAuth().accounts?.sessionForHook(owner) : undefined
      if (!session) return 'no-owner'
      // ⛔ Nunca pela fila do turno que roda: ela é apagada no fim dele, e a resposta sumiria de novo.
      if (makeSessionStore().get(sessionId)?.status === 'running') return 'busy'
      return (await noticeAs(session.token, sessionId, text)) === 'archived' ? 'archived' : 'delivered'
    },
  })
  return service
}
