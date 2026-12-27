import { ILateReply } from '../models/LateReply.Model'

export interface ILateReplyRepository {
  insert(reply: ILateReply): void
  /** As que já podem ser tentadas, da mais antiga para a mais nova. */
  listDue(now: Date): ILateReply[]
  postpone(id: string, attempts: number, nextAt: Date): void
  remove(id: string): void
}
