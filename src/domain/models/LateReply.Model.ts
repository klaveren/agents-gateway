/** Uma resposta de agente que não pôde entrar na conversa que a pediu, guardada para entrar depois (ver `LateReply.Service`). */
export interface ILateReply {
  id: string
  /** A conversa que pediu. */
  sessionId: string
  text: string
  createdAt: Date
  attempts: number
  nextAt: Date
}
