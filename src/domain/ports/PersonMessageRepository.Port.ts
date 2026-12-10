import { IPersonMessage, IPersonThread, TPersonMessageStatus } from '@domain/models/PersonMessage.Model'

/** Onde as mensagens das pessoas ficam (ver `PersonMessage.Model`). */
export interface IPersonMessageRepository {
  insert(message: IPersonMessage): void
  /** Os itens da pessoa (ver `messageKeyOf`), o mais recente primeiro. */
  threads(recipientId: string, options?: { archived?: boolean }): IPersonThread[]
  /** Todas as mensagens da pessoa numa conversa, em ordem. */
  thread(recipientId: string, conversationId: string): IPersonMessage[]
  /** As mensagens de um item da pessoa (o id de um pedido ou de uma conversa), em ordem. */
  item(recipientId: string, key: string): IPersonMessage[]
  markRead(recipientId: string, key: string, at: Date): number
  setArchived(recipientId: string, key: string, archived: boolean, at: Date): number
  /** Quantas não lidas a pessoa tem (o sino). */
  unread(recipientId: string): number
  /** Quantos pedidos pendentes a pessoa tem (os fios arquivados não contam). */
  pending(recipientId: string): number
  /** Muda o estado de um pedido da pessoa (`by`: quem o deu por resolvido); devolve quantos foram alterados (0 = não há tal pedido). */
  setStatus(recipientId: string, conversationId: string, messageId: string, status: TPersonMessageStatus, at: Date, by?: 'agent' | 'person'): number
  /** Os destinatários de um fio (a resposta de um vai para a conversa; os outros veem no fio deles). */
  recipientsOf(conversationId: string): string[]
  /** Uma mensagem pelo id, na cópia de qualquer destinatário (o pedido que o agente quer fechar de outra conversa dele). */
  byId?(messageId: string): IPersonMessage | undefined
  /**
   * 📤 Tudo o que circulou nas mensagens de um AGENTE (o que ele mandou e as respostas das pessoas), em ordem, no projeto
   * `projectId` (`null` = sem projeto) e, se vier, só na conversa `conversationId` e a partir de `since`.
   */
  /** 📬 As liberações da pessoa: os agentes que leem a caixa dela, cada um num projeto. Só ela as muda. */
  inboxGrants(userId: string): Array<{ agentId: string; projectId: string; createdAt: Date }>
  setInboxGrant(userId: string, agentId: string, projectId: string, granted: boolean, at: Date): void
  byAgent(agentId: string, options: { projectId: string | null; conversationId?: string; since?: Date }): IPersonMessage[]
}
