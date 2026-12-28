import type { TWatchChecker, TWatchDeliverer } from '@application/Watch.Service'
import type { IContextWorkFolder, IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { WATCH_LIMITS, compileTitleMatches, type IWatch, type IWatchCheck } from '@domain/models/Watch.Model'
import { PROJECT_METADATA_KEY } from '@domain/Session.Metadata'

/** O que a conferência e a entrega precisam saber da conversa: a que está na memória, ou a gravada. */
export interface IWatchedConversation {
  agentId: string
  metadata?: Record<string, unknown>
  archived: boolean
}

export interface IWatchExecutorDeps {
  conversation(sessionId: string): Promise<IWatchedConversation | undefined>
  /** O projeto do agente: `null` = global; `undefined` = o agente não existe mais. */
  agentProject(agentId: string): string | null | undefined
  /** A pasta de trabalho da conversa (ver `workFolderOf`, no provider). Lança se a worktree sumiu. */
  workFolder(metadata: Record<string, unknown> | undefined, projectId: string | undefined): IContextWorkFolder | undefined
  secretEnv(agentId: string, sessionId: string, projectId: string | undefined): Readonly<Record<string, string>> | undefined
  /** O terminal do agente, lido como conferência (ver `WatchDesk.check`). */
  bash(command: string, context: IExecutionContext): Promise<IWatchCheck>
  /**
   * As abas (título e endereço) do navegador DESTA conversa, ou `undefined` se não há navegador aberto nela.
   * ⛔ Só a conversa da vigia: nunca o navegador de outra conversa ou de outro agente.
   */
  browserTabs(sessionId: string): Promise<Array<{ title: string; url: string }> | undefined>
  /** Uma sessão da conta dona, sem senha (ver `AccountsService.sessionForHook`). `undefined` = conta fora. */
  sessionFor(userId: string): { token: string } | undefined
  /** Entrega o aviso na conversa, em nome de quem tem este token (ver `AgentController.serverNotice`). */
  notice(token: string, sessionId: string, text: string): Promise<'queued' | 'turn' | 'archived'>
}

const refused = (output: string): IWatchCheck => ({ verdict: 'refused', output })

/**
 * A conferência de uma vigia `browser`: lê os títulos das abas do navegador da conversa (perguntados ao
 * navegador na hora, ver `LiveBrowser.freshTabs`; nenhum código roda na página).
 *
 * ⚖️ Dispara na TRANSIÇÃO de "não casa" para "casa": o título lido agora casa e o da conferência anterior (`lastOutput`)
 * não casava. A primeira leitura (ao armar, `checks === 0`) é só a base e nunca dispara. Razão: o agente rearma DEPOIS de ler
 * as mensagens, com o título já limpo; se rearmasse com o título ainda casando, "dispara se casa" acordaria a cada
 * conferência com o mesmo título. Custo aceito: com o título casando desde o armar, "(3)" virando "(4)" não acorda; só a
 * volta a "não casa" e um novo casar. ⚠️ A aba mostrada é a primeira que casa (senão a primeira do filtro de endereço).
 */
function checkBrowser(watch: IWatch, tabs: Array<{ title: string; url: string }> | undefined): IWatchCheck {
  if (!watch.titleMatches) return refused('Esta vigia não tem padrão de título.')
  const compiled = compileTitleMatches(watch.titleMatches)
  if ('issue' in compiled) return refused(compiled.issue)
  if (!tabs) return refused('Não há navegador aberto nesta conversa: abra a página antes (o gateway não abre nem lê o de outra conversa).')
  const scoped = watch.urlContains ? tabs.filter((tab) => tab.url.includes(watch.urlContains!)) : tabs
  const titleOf = (tab: { title: string }) => tab.title.slice(0, WATCH_LIMITS.titleChars)
  const matching = scoped.find((tab) => compiled.regex.test(titleOf(tab)))
  const seen = titleOf(matching ?? scoped[0] ?? { title: '' })
  if (!matching) return { verdict: 'unmet', output: seen }
  const baseline = watch.checks === 0
  const matchedBefore = watch.lastOutput !== undefined && compiled.regex.test(watch.lastOutput.slice(0, WATCH_LIMITS.titleChars))
  return { verdict: baseline || matchedBefore ? 'unmet' : 'met', output: seen }
}

/**
 * A CONFERÊNCIA e a ENTREGA de uma vigia, fora de qualquer turno.
 *
 * ⛔ A conferência refaz o contexto do turno (agente, projeto, pasta de trabalho, segredos) pela MESMA regra do provider,
 * e roda no terminal do agente: a vigia não alcança nada que o `run_bash` dele não alcance. Sem token: o comando confere
 * pelo terminal, não fala com MCP em nome de ninguém.
 * ⚖️ A entrega é em nome da conta DONA da conversa, como o agendamento roda em nome de quem o criou: é ela que a
 * conversa reconhece, e a conta desativada leva a vigia junto.
 */
export function makeWatchExecutor(deps: IWatchExecutorDeps): { check: TWatchChecker; deliver: TWatchDeliverer } {
  return {
    async check(watch) {
      if (watch.kind === 'browser') return checkBrowser(watch, await deps.browserTabs(watch.sessionId))
      if (!watch.command) return refused('Esta vigia não tem comando.')
      const conversation = await deps.conversation(watch.sessionId)
      if (!conversation) return refused('A conversa desta vigia não existe mais.')
      const agentProject = deps.agentProject(conversation.agentId)
      if (agentProject === undefined) return refused(`O agente ${conversation.agentId} não existe mais.`)
      const stamped = conversation.metadata?.[PROJECT_METADATA_KEY]
      const conversationProject = typeof stamped === 'string' && stamped ? stamped : undefined
      let workFolder: IContextWorkFolder | undefined
      try {
        workFolder = deps.workFolder(conversation.metadata, conversationProject)
      } catch (error) {
        return refused(`A pasta de trabalho da conversa não abre: ${error instanceof Error ? error.message : String(error)}`)
      }
      const context: IExecutionContext = {
        sessionId: watch.sessionId,
        agentId: conversation.agentId,
        ...(agentProject ? { projectId: agentProject } : {}),
        ...(conversationProject ? { conversationProjectId: conversationProject } : {}),
        ...(workFolder ? { workFolder } : {}),
      }
      const secretEnv = deps.secretEnv(conversation.agentId, watch.sessionId, conversationProject)
      if (secretEnv && Object.keys(secretEnv).length) context.secretEnv = { ...secretEnv }
      return deps.bash(watch.command, context)
    },

    async deliver(watch, text) {
      const conversation = await deps.conversation(watch.sessionId)
      if (!conversation) return 'gone'
      if (conversation.archived) return 'archived'
      const session = deps.sessionFor(watch.runAs)
      if (!session) return 'no-owner'
      return deps.notice(session.token, watch.sessionId, text)
    },
  }
}
