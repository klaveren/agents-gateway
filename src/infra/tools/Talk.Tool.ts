import { DelegationService } from '@application/Delegation.Service'
import { DELEGATE_TOOL_NAME, isCrossTarget } from '@domain/models/Delegation.Model'
import { deniedExplicitly } from '@domain/Permission.Policy'
import { ILocalTool } from './Tool.Types'
import type { IPermissionChecker } from '@application/Permissions.Service'
import { askerOf } from './Local.Tools'

/**
 * Onde a ferramenta encontra o serviço de delegação. ⚖️ PREENCHIDO DEPOIS: o serviço precisa do provider
 * de sessões, que precisa dos adapters, que precisam do catálogo de ferramentas — resolver na hora da
 * chamada corta esse círculo da composição.
 */
export class DelegationSlot {
  private service?: DelegationService

  bind(service: DelegationService): void {
    this.service = service
  }

  get(): DelegationService | undefined {
    return this.service
  }
}

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/**
 * ⚖️ O `talk` de UM agente: a ÚNICA ferramenta para falar com outro agente (o lugar do antigo `delegate_to_agent`). O
 * `to` só aceita os que ele pode chamar (`agent:<id>`; de outro projeto, `agent:<projeto>/<id>`, que só abre com a liberação nos DOIS lados). Os casos saem dos campos:
 * - nada → com quem ele fala e as conversas abertas com cada um;
 * - `conversation` sem `message` → o estado dela (rodando? a última resposta);
 * - `message` → fala: numa conversa nova (`to`), na filha dele ou na da mesma pessoa (`conversation`), com o outro agente ou
 *   com ele mesmo (outra sessão dele). A conversa da pessoa não é delegação: sem ciclo nem profundidade (ver `Delegation.Service`);
 *   `wait: 0` não espera — a resposta entra depois nesta conversa, como mensagem do gateway. O destino ocupado (num
 *   turno) não recusa: a mensagem entra na fila dele e a resposta chega do mesmo jeito, sem esperar.
 * ⛔ As travas são as da delegação (`Delegation.Service`) e a regra `delegate` do projeto e do agente, aqui.
 */
export function makeTalkTool(allowed: readonly string[], slot: DelegationSlot, permissions?: IPermissionChecker): ILocalTool {
  return {
    origin: 'local',
    name: DELEGATE_TOOL_NAME,
    description:
      'Talk to another agent — the ONLY way (no start_conversation, send_message nor delegate_to_agent). A target may be `<projectId>/<agentId>`: an agent of ANOTHER project, opened there under its rules and resources (you get only the reply text); needs the grant on both sides, and `conversation` only continues one you opened. ' +
      "No arguments: who you can talk to and the conversations open with each (yours, and the same person's in this project, including other sessions of yourself). `to`+`message`: new conversation (`to` = yourself, when listed: a copy of you for a sub-task; copies cannot copy again). `conversation`+`message`: continue it (yours, or the person's own in this project, e.g. an id they gave you: use it to post progress to an existing session). `conversation` alone: running? and last reply. " +
      '`wait: 0`: do not wait; the reply comes later as a gateway message. A busy agent queues the message (never refused) and replies the same way: do not resend. Put everything the agent needs in `message`: it does not see this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', enum: [...allowed], description: 'Agent to talk to (new conversation)' },
        message: { type: 'string', description: 'Full request' },
        conversation: { type: 'string', description: 'Id (gw_…) to continue, or to check without message' },
        wait: { type: 'number', description: 'Absent: wait for the reply. 0: do not wait' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context) {
      const service = slot.get()
      if (!service) return { status: 'error', result: 'talk is not available in this process' }
      const to = str(args.to)
      const message = str(args.message)
      const conversation = str(args.conversation)
      if (!message && !conversation) {
        const directory = await service.directory(to ? allowed.filter((id) => id === to) : allowed, context)
        return { status: 'success', result: JSON.stringify(directory) }
      }
      if (!message) {
        const outcome = await service.status(allowed, conversation!, context)
        return outcome.ok ? { status: 'success', result: JSON.stringify(outcome.status) } : { status: 'error', result: outcome.error }
      }
      const agentId = to ?? (conversation ? await service.agentOf(conversation) : undefined)
      if (!agentId)
        return {
          status: 'error',
          result: conversation ? `conversation ${conversation} was deleted or does not exist` : 'say who to talk to (`to`), or the conversation to continue',
        }
      // ⛔ A regra de delegação do projeto e do agente (ver `Permission.Policy`), na hora de falar.
      // 🌉 Para `<projeto>/<agente>` as liberações de saída e de entrada (conferidas no serviço) bastam: a regra `delegate` não é
      // exigida, mas uma NEGAÇÃO explícita dela continua valendo.
      // O próprio agente (a cópia dele, ou outra sessão dele) segue a mesma regra: a liberação é o `agent:<ele mesmo>` ou a
      // conversa ser da mesma pessoa (conferidas no serviço); só a negação explícita barra.
      const asker = askerOf(context)
      const verdict = permissions?.check(asker, { category: 'delegate', value: agentId }, { log: true })
      if (verdict && !verdict.allowed && ((!isCrossTarget(agentId) && agentId !== asker.agentId) || deniedExplicitly(verdict)))
        return { status: 'error', result: `Not permitted: ${verdict.reason}` }
      const outcome = await service.delegate(
        { allowed, agentId, message, ...(conversation ? { sessionId: conversation } : {}), ...(args.wait === 0 || args.wait === '0' ? { wait: false } : {}) },
        context,
      )
      if (!outcome.ok) return { status: 'error', result: outcome.error }
      return {
        status: 'success',
        result: JSON.stringify(
          outcome.queued
            ? {
                to: outcome.agentId,
                conversation: outcome.sessionId,
                status: 'queued',
                note: `${outcome.agentId} is busy; your message is queued and the reply will arrive in this conversation. Do not resend.`,
              }
            : outcome.pending
              ? { to: outcome.agentId, conversation: outcome.sessionId, status: 'pending', note: 'the reply will come into this conversation as a gateway message' }
              : { to: outcome.agentId, conversation: outcome.sessionId, reply: outcome.reply },
        ),
      }
    },
  }
}
