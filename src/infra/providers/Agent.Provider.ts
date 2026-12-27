import { gatewayNotice } from '@domain/Gateway.Notice'
import { DELIVER_FILE_TOOL } from '@domain/models/ConversationFile.Model'
import { emptyTurnSummary, type ITurnFailure } from '@domain/EmptyTurn.Policy'
import { BOARD_TOOL, freshIds, IConversationPanel, LEGACY_BOARD_TOOL, panelMarkdown, panelTurnNote } from '@domain/models/ConversationPanel.Model'
import { ITodoItem, todoTurnNote, UPDATE_TODOS_TOOL } from '@domain/models/ConversationTodo.Model'
import { closingNotice, closingStep, closingWarning, hasOpenWork, IOpenWork, newClosing } from '@domain/Turn.Closing'
import { PLAN_TOOL } from '@domain/models/ConversationPlan.Model'
import { deprecatedCitedIn } from '@domain/Tool.Deprecations'
import { autoToolOff, isAutoToolOff, withoutOffMarks } from '@domain/Auto.Tools'
import { reaches, runsUnder } from '@domain/Share.Policy'

/** O painel para o provider: ler e marcar como vistas as respostas que a pessoa deu nele. */
export interface IPanelAccess {
  get(sessionId: string): Promise<IConversationPanel>
  markDelivered?(sessionId: string, ids: readonly string[]): Promise<void>
  /** O to-do gravado da conversa. */
  todos?(sessionId: string): Promise<ITodoItem[]>
  /** O fechamento do turno (ver `Turn.Closing`). Ausente = sem cobrança. */
  closing?: {
    open(sessionId: string, delegated: boolean): Promise<IOpenWork>
    markLeft(sessionId: string, ids: readonly string[]): Promise<void>
    /** O gateway está drenando para um deploy: a cobrança fica para depois. */
    paused(): boolean
  }
}
import { DELEGATE_TOOL_NAME, DELEGATED_BY, delegatesOf } from '@domain/models/Delegation.Model'
import { modelFamily, offers, targetFor } from '@domain/Agent.Policy'
import { browserProfileChangedNote, conversationNote, IAmbient, IAmbientSecrets, mcpBackNote, mcpDownNote, secretNamesOf, secretsChangedNote } from '@domain/Ambient.Policy'
import { agentFolderAccess, hasTerminal, hasWatch, resolveCapabilities } from '@domain/Capability.Catalog'
import { COMPACT_REQUEST, compactHandoff, shouldCompact } from '@domain/Compaction.Policy'
import {
  benchKeyOf,
  connectedTargets,
  DEFAULT_COOLDOWN_MINUTES,
  defaultModelOf,
  fallbackChain,
  groupOf,
  IFallbackStep,
  IModelGroup,
  IModelGroupSettings,
  nextStep,
  resolveConnected,
  stepKey,
  switchesOn,
  withGroupTargets,
} from '@domain/Fallback.Policy'
import { readBudgetChars } from '@domain/Reading.Policy'
import { HANDOFF_MAX_CHARS, handoffText, ITranscriptTurn } from '@domain/Handoff.Policy'
import type { TProviderFailure } from '@domain/Provider.Failure'
import { INTERJECTION_QUEUE_MAX, interjectionRound } from '@domain/Interjection.Policy'
import { resolveSessionMode } from '@domain/Session.Policy'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import {
  AdapterNotFoundError,
  ModelDisabledError,
  NoAgentAvailableError,
  AgentAdminOnlyError,
  SubagentOnlyError,
  AgentNotFoundError,
  AgentUnavailableError,
  AgentWithoutModelError,
  ModelNotConfiguredError,
  ConversationNotResumableError,
  InvalidSessionChangeError,
  ProviderNotOfferedError,
  ProviderUnavailableError,
  SessionBusyError,
  InterjectionQueueFullError,
  SessionNotFoundError,
} from '@domain/errors/Domain.Error'
import { REASONING_LEVELS } from '@domain/Reasoning.Levels'
import { isSubscription, lanesOf } from '@domain/Subscription.Policy'
import { DEFAULT_SETTINGS, IAgentSettings } from '@domain/models/Settings.Model'
import { IAgentDirectory } from '@domain/ports/AgentRepository.Port'
import { IProviderDirectory } from '@domain/ports/ProviderRepository.Port'
import { ISettingsRepository } from '@domain/ports/SettingsRepository.Port'
import { IAgent, IAgentTarget, keepsBrowserLogin } from '@domain/models/Agent.Model'
import { IAgentEvent, IUsage } from '@domain/models/AgentEvent.Model'
import { IAgentSession } from '@domain/models/AgentSession.Model'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { READ_DOC_TOOL, SEARCH_DOCS_TOOL } from '@domain/models/ProjectDoc.Model'
import { LEDGER_TOOLS } from '@domain/models/Ledger.Model'
import { BROWSER_PROFILE_TOOL } from '@domain/models/BrowserProfile.Model'
import { SEARCH_RESOURCES_TOOL, USE_RESOURCE_TOOL } from '@domain/models/Resource.Model'
import { PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY, WORKTREE_METADATA_KEY } from '@domain/Session.Metadata'
import { resolveReplyLanguage } from '@domain/ReplyLanguage.Policy'
import { gatewayReachOn } from '@infra/permissions/Gateway.Reach'
import { projectWorkspace, projectWorkspacePath } from '@infra/adapters/support/Subscription.Workspace'
import { currentBranch, listWorktrees, resolveWorkFolder, WorkFolderError } from '@infra/workspace/Work.Folder'
import { placedMetadata } from '@infra/tools/Context.Tool'
import { IContextWorkFolder, IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { caller } from '@infra/mcp/Caller.Identity'
import { IFileAttachment, IMessageInput } from '@domain/models/MessageInput.Model'
import { INativeSnapshot, IStoredUsage } from '@domain/models/Conversation.Model'
import { ISession, usageKey } from '@domain/models/Session.Model'
import { IAgentProvider, IResumeInput, ISessionChange } from '@domain/ports/AgentProvider.Port'
import { IAgentAdapter } from '@domain/ports/AgentAdapter.Port'
import { ISessionRecord, SessionStore } from '@infra/session/Session.Store'
import { LoopGuard } from '@infra/tools/Loop.Guard'
import { liveTurnTokens } from '@infra/auth/Live.TurnTokens'
import { ProviderBench } from './Provider.Bench'

/** Chave do mapa de adapters: cada provider tem uma implementação por lane. */
export function adapterKey(provider: EProvider, mode: EMode): string {
  return `${provider}:${mode}`
}

const swapNotice = (before: string, now: { provider: string; model?: string }): string =>
  `O modelo ${before} não está mais disponível; a conversa segue em ${now.provider} · ${now.model}.`

export class AgentProvider implements IAgentProvider {
  /**
   * As sessões abertas por administrador provado, com o escopo que ele administra (o projeto do agente; `null` = o
   * global, do gateway) — é o que a filha de uma delegação herda, e só no MESMO escopo.
   */
  private readonly adminSessions = new Map<string, string | null>()

  constructor(
    private readonly adapters: Map<string, IAgentAdapter>,
    private readonly sessions: SessionStore,

    /**
     * As configurações de operação vivem AQUI, na camada agnóstica.
     *
     * ⚖️ Nem no adapter, nem no controller. O adapter não pode ter opinião sobre quem atende ou com
     * qual modelo — se tivesse, cada um teria a sua, que foi exatamente o que aconteceu com a
     * credencial. O controller é transporte: colocar regra ali a tornaria invisível para quem chama
     * o provider por outro caminho.
     *
     * Opcional para o teste montar o provider sem infraestrutura; ausente, valem os padrões.
     */
    private readonly settings: ISettingsRepository | undefined,

    /** De onde vêm os agentes: o catálogo do banco (ver `makeAgents`). Sem padrão: o seed não é fonte. */
    private readonly agents: IAgentDirectory,

    /**
     * Os providers configurados: o agente aponta para um id, e é o PROTOCOLO dele que escolhe o adapter
     * (um `openrouter` que fala OpenAI vai para os adapters da OpenAI). Ausente, só os oficiais.
     */
    private readonly providers?: IProviderDirectory,

    /**
     * As rules e os documentos do ambiente (ver `GuidanceService`): o texto que vai no system prompt da conversa
     * e se ela tem documento para o `read_doc`. Ausente = sem nada disso.
     */
    private readonly guidance?: {
      environmentFor(projectId?: string, agentId?: string): string | undefined
      hasDocs(projectId?: string, agentId?: string): boolean
      hasResources?(agentId?: string): boolean
      hasLedger?(): boolean
    },

    /** Os provedores sem cota agora (ver `Provider.Bench`). Ausente = sem troca de provedor. */
    private readonly bench?: ProviderBench,

    /** A janela de contexto do modelo (`ModelCatalogService.contextOf`): é o que dispara a compactação. Ausente = não compacta sozinho. */
    private readonly contextOf?: (provider: string, model: string) => number | undefined,

    /** O detector de laço (ver `Loop.Guard`): aberto a cada turno, para o turno que repete a mesma chamada. Ausente = sem detector. */
    private readonly loops?: LoopGuard,

    /** O nome de um projeto, para o "## Ambiente" do system prompt (ver `Ambient.Policy`). Ausente = só o id. */
    private readonly projectName?: (projectId: string) => string | undefined,

    /** A janela que o runtime informou num turno (`IUsage.contextWindow`): vai ao catálogo de modelos. Ausente = não se guarda. */
    private readonly learnContext?: (provider: string, model: string, window: number) => void,
  ) {
    /**
     * Uma leitura no boot, e depois só quando muda.
     *
     * ⚖️ A ALTERNATIVA ERA LER A CADA SESSÃO. Com cache curto isso funciona, mas põe um `await` de
     * rede no caminho de toda conversa para responder uma pergunta que quase nunca muda — e ainda
     * faz a alteração demorar até o cache expirar. Aqui ela vale no instante em que é salva.
     *
     * `void`: o boot não espera pelo banco. Até a primeira leitura chegar valem os padrões, que é o
     * comportamento certo de um serviço que não pode deixar de subir por causa disso.
     */
    void this.settings?.read().then((stored) => {
      this.current = stored
    })
    this.settings?.subscribe((stored) => {
      this.current = stored
    })
  }

  /** A cópia viva das configurações. Vazia até a primeira leitura — e aí valem os padrões. */
  private current?: IAgentSettings

  async createSession(input: ICreateSessionInput): Promise<IAgentSession> {
    /**
     * A cópia viva quando existe; senão, uma leitura; senão, o default.
     *
     * ⚠️ O `??` do meio não é zelo: entre o boot e a primeira leitura voltar há uma janela em que
     * `current` está vazia, e cair direto nos padrões faria uma sessão dessa janela ser decidida por
     * uma audiência que não é a configurada.
     */
    const settings = this.current ?? (await this.settings?.read()) ?? DEFAULT_SETTINGS

    /**
     * ⛔ `off` fecha para TODOS, e por isso vale aqui, na camada que qualquer caminho atravessa.
     * Fechar impede SESSÃO NOVA, e só: conversa em andamento termina o turno — matá-la no meio
     * deixaria a pessoa com meia resposta e registraria um erro que não foi erro.
     *
     * ⚖️ `restricted` e `all` dependem de QUEM chama e de a identidade ter sido PROVADA, e o provider
     * só enxerga a identidade afirmada do `caller()`. Essa decisão mora no controller (ver
     * `Agent.Controller.createSession`), que resolve a prova antes. Quem abrir sessão por outro
     * caminho que não o HTTP precisa decidir a audiência por si.
     */
    if (settings.audience === 'off') throw new AgentUnavailableError()

    // Corpo → configuração → padrão do registry. O corpo só vence quando alguém escolheu de propósito.
    const agent = this.getAgent(input.agentId || settings.agentId, projectOf(input.metadata), ownerIdOf(input.metadata))
    // ⛔ O agente de um projeto só conversa num OUTRO projeto se foi compartilhado com ele (parou de compartilhar = sem acesso).
    if (!reaches(agent, projectOf(input.metadata))) throw new AgentNotFoundError(agent.id)
    const choice = this.chooseTarget(agent, input, settings, projectOf(input.metadata))
    const protocol = this.protocolOf(choice.provider)
    const mode = resolveSessionMode(agent, input, lanesOf(protocol))
    // A filha de uma delegação vale o que a mãe vale: admin só se a mãe foi aberta por admin.
    // ⛔ E só no mesmo escopo: o admin de um projeto não herda o agente global (nem o de outro projeto) pela delegação.
    const scope = agent.projectId ?? null
    const admin =
      !!input.adminAccess ||
      (!!input.delegated && !!input.parentSessionId && this.adminSessions.has(input.parentSessionId) && this.adminSessions.get(input.parentSessionId) === scope)
    // ⛔ Só admin quando QUEM CRIOU o agente marcou — nunca inferido do provider ou das ferramentas.
    // 🌉 `bridgeAdmin` (a ponte entre projetos) só vale para o agente do PRÓPRIO projeto da conversa: o `adminOnly` global fica fechado.
    const bridgeAdmin = !!input.bridgeAdmin && !!agent.projectId && agent.projectId === projectOf(input.metadata)
    if (agent.adminOnly && !admin && !bridgeAdmin) throw new AgentAdminOnlyError(agent.id)
    // ⛔ Subagente: só pela delegação. Aqui, e não na tela, porque é por aqui que todo caminho passa.
    if (agent.role === 'subagent' && !input.delegated) throw new SubagentOnlyError(agent.id)

    const { adminAccess: _access, bridgeAdmin: _bridge, delegated: _delegated, parentSessionId: _parent, environment: _environment, ambient: _ambient, ...rest } = input
    // ⚖️ O projeto da CONVERSA (o controller o carimba), não o do agente: o Atlas no XPTO recebe as do XPTO.
    const environment = this.guidance?.environmentFor(projectOf(input.metadata), agent.id)
    const ambient = this.ambientOf(agent, input.metadata)
    const created = await this.getAdapter(protocol, mode).createSession(this.prepare(agent, projectOf(input.metadata), choice.provider, protocol, mode).agent, {
      ...rest,
      ...(environment ? { environment } : {}),
      ambient,
      // 🌐 O `language` do corpo vence; senão a conta dona; senão o padrão do sistema; senão `pt-BR`.
      language: input.language ?? this.replyLanguageFor(input.metadata, settings),
      agentId: agent.id,
      provider: choice.provider,
      model: choice.model,
      mode,
    })
    // 🔑 Os nomes que o prompt da abertura levou: o turno compara com os de agora (ver `secretsChangedNote`).
    const opened = this.sessions.get(created.id)
    if (opened) {
      opened.secretNames = secretNamesOf(ambient.secrets)
      opened.browserProfile = ambient.browserProfile
    }
    if (admin) {
      this.adminSessions.set(created.id, scope)
      // Sessão que o store já despejou não precisa mais da marca.
      if (this.adminSessions.size > 1000) for (const id of this.adminSessions.keys()) if (!this.sessions.get(id)) this.adminSessions.delete(id)
    }
    return created
  }

  /**
   * O store sabe de que agente e de que lane é a sessão, então o chamador só precisa do id.
   * Antes o `agentId` viajava no path da requisição e nada garantia que ele batia com a
   * sessão — dava para pedir o agente errado e receber um "Session not found" sem sentido.
   */
  async *sendMessage(sessionId: string, input: IMessageInput): AsyncIterable<IAgentEvent> {
    const record = this.requireSession(sessionId)
    const conversationProject = projectOf(record.metadata)
    // ⛔ A conversa antiga de um projeto com um agente que ele já não recebe fica no histórico, mas não continua.
    if (!reaches(this.agentOf(record), conversationProject)) throw new AgentNotFoundError(record.agentId)
    let { agent, unavailable } = this.prepare(this.agentOf(record), conversationProject, record.provider, record.protocol, record.mode)
    // ⚖️ O modelo da conversa foi desativado (ou sumiu do provider) depois que ela começou: a conversa SEGUE no modelo que
    // o agente escolheria hoje (o grupo de modelos, as configurações, o padrão), com aviso no turno. Antes era erro, e a
    // conversa retomada por quem orquestra (a esteira) travava sem ninguém para trocar o modelo à mão.
    // `agent.models` já vem só com os utilizáveis. Sem nenhum modelo ativo, o erro de antes.
    let swapped: string | undefined
    if (record.model && !offers(agent, record.provider, record.model)) {
      const before = `${record.provider} · ${record.model}`
      const settings = this.current ?? (await this.settings?.read()) ?? DEFAULT_SETTINGS
      const next = this.replacementFor(this.agentOf(record), record.provider, record.model, settings, conversationProject)
      try {
        if (!next) throw new ModelDisabledError(record.provider, record.model)
        this.reconfigure(sessionId, next)
      } catch {
        throw new ModelDisabledError(record.provider, record.model)
      }
      ;({ agent, unavailable } = this.prepare(this.agentOf(record), conversationProject, record.provider, record.protocol, record.mode))
      swapped = swapNotice(before, record)
    }
    // A troca feita na retomada (ver `resume`) é avisada no primeiro turno.
    swapped ??= record.swapNotice
    record.swapNotice = undefined
    // 📁 A worktree da conversa foi removida (o trabalho entrou e a pasta foi apagada): a conversa SEGUE na raiz do
    // repositório, com aviso ao agente e à pessoa. Antes cada mensagem dava "Internal error" e a conversa morria.
    const worktreeGone = leaveGoneWorktree(record, conversationProject)
    let adapter = this.getAdapter(record.protocol, record.mode)
    // Acabou de trocar de provider: a transcrição vai antes da mensagem, só para o modelo — o turno
    // gravado continua o que a pessoa escreveu (quem grava é o `SendMessageUseCase`, com o input dele).
    let handoff = record.handoff
    // O contexto do sistema que não foi na mensagem (ver `SendMessageUseCase.withContext`): volta com o repasse feito
    // no meio do turno, quando o modelo recomeça do zero. O adapter nunca o recebe solto.
    const { context: systemContext, compactOnly, ...asked } = input
    // ⚖️ O PAINEL DA CONVERSA no começo de cada turno (ver `ConversationPanel.Model`): a rota — objetivo, em andamento,
    // fila, perguntas —, e o aviso quando o turno anterior não o atualizou. Só na entrada do modelo, nunca no turno gravado.
    const panelNow = this.panels ? await this.panels.get(record.id).catch(() => undefined) : undefined
    const todoNote = todoTurnNote((await this.panels?.todos?.(record.id).catch(() => [])) ?? [])
    const panelNote = this.panels ? [panelTurnNote(panelNow, record.panelLast ?? { skipped: record.panelSkipped }), todoNote].filter(Boolean).join('\n\n') : ''
    // A resposta que a pessoa deu no painel vai UMA vez: entregue neste turno, sai do próximo aviso.
    const delivered = panelNow ? freshIds(panelNow) : []
    if (delivered.length) await this.panels?.markDelivered?.(record.id, delivered).catch(() => undefined)
    // ⚖️ Os servidores MCP do agente tentam conectar agora (ver `ToolCatalog.wakeMcp`); o que segue fora vira aviso, ao
    // agente (na entrada do modelo) e à pessoa (no turno).
    const mcpDown = this.mcpWake ? await this.mcpWake(agent.allowedTools, conversationProject, sessionId).catch(() => []) : []
    // ⚖️ O que esta conversa viu fora e já voltou: o agente fica sabendo, uma vez — sem isto seguia preso no "indisponível".
    const mcpBack = (this.mcpRecovered?.(sessionId) ?? []).filter((id) => !mcpDown.includes(id))
    // ⚠️ O projeto liberou a leitura dos `.env` para este agente: os valores entram na máscara da conversa já no começo do turno — a leitura
    // nativa do Claude e do Codex não passa pelo terminal do gateway (que também registra, a cada comando).
    if (this.envMask && conversationProject) {
      const dir = workFolderOf(record.metadata, conversationProject)?.dir ?? projectWorkspacePath(conversationProject)
      await this.envMask(sessionId, conversationProject, agent.id, dir).catch(() => undefined)
    }
    // 🔑 Secreta criada ou apagada depois da abertura: o valor já está no terminal, mas a lista de nomes do prompt é a velha.
    const secretsNow = this.secrets ? secretNamesOf(this.secrets.ambientFor(agent, conversationProject)) : undefined
    const secretsNote = secretsNow ? secretsChangedNote(record.secretNames, secretsNow) : ''
    if (secretsNow) record.secretNames = secretsNow
    // 🌐 A pessoa trocou o perfil de login do navegador depois da abertura: o agente fica sabendo, uma vez.
    const profileNow = this.browserProfile?.(agent, sessionId)
    const profileNote = profileNow && record.browserProfile && profileNow !== record.browserProfile ? browserProfileChangedNote(profileNow) : ''
    if (profileNow) record.browserProfile = profileNow
    const lead = [worktreeGone?.agent ?? '', profileNote, panelNote, mcpDown.length ? mcpDownNote(mcpDown) : '', mcpBack.length ? mcpBackNote(mcpBack) : '', secretsNote]
      .filter(Boolean)
      .join('\n\n')
    const message = lead ? { ...asked, text: `${lead}\n\n${asked.text}` } : asked
    let panelTouched = false
    // ⚖️ O id da conversa vai UMA VEZ por histórico do modelo: no primeiro turno e quando ele recomeça (repasse, compactação,
    // retomada, troca de provedor). Só na entrada do modelo: a transcrição e o turno gravado ficam com o `input`.
    const note = conversationNote(record.id)
    const opening = (block: string | undefined): IMessageInput => (block ? { ...message, text: [note, block, systemContext, message.text].filter(Boolean).join('\n\n') } : message)
    let sent = handoff || record.turns === 0 ? { ...message, text: [note, handoff, message.text].filter(Boolean).join('\n\n') } : message
    const turn = { text: '', tools: [] as string[], by: `${record.provider} · ${record.model}`, completed: false }
    // ⛔ UM TURNO POR VEZ: o segundo rodaria por cima do primeiro (o cancelar só alcançava o último, e a transcrição e o
    // estado nativo se misturavam). A tela e a API recebem 409 `session_busy`.
    if (record.status === 'running') throw new SessionBusyError(sessionId)
    const workFolder = workFolderOf(record.metadata, conversationProject)

    record.status = 'running'
    this.loops?.open(sessionId)
    record.turns += 1
    // Os passos já tentados neste turno (ver `benchKeyOf`): na cota, o provedor inteiro sai; no erro do modelo, só ele.
    const tried = new Set<string>([stepKey(record)])
    // As mensagens que a pessoa mandou com o turno rodando (ver `Interjection.Policy`): as que entraram, e as que entraram
    // e ainda não saíram como evento (a lane as tira da fila no meio da chamada; o evento sai antes do próximo dela).
    const interjections: string[] = []
    const unannounced: string[] = []
    const take = (): string[] => {
      // 📎 Anexo na fila: nada entra no meio da chamada (a lane leva só texto ali); tudo vai na rodada seguinte, com ele.
      if (record.queuedFiles?.length) return []
      const texts = record.queued ?? []
      record.queued = undefined
      interjections.push(...texts)
      unannounced.push(...texts)
      return texts
    }
    const announce = (): IAgentEvent[] => unannounced.splice(0).map((text) => ({ type: 'message.injected', sessionId, timestamp: new Date(), payload: { text } }))
    /** Já houve rodada a mais: o `message.started` dela não sai (o turno é um só). */
    let extraRound = false
    const discard = (why: string): IAgentEvent[] => {
      const left = record.queued?.length ?? 0
      record.queued = undefined
      record.queuedFiles = undefined
      return left ? [{ type: 'warning', sessionId, timestamp: new Date(), payload: { message: `${left} mensagem(ns) que esperavam o turno não entraram: ${why}.` } }] : []
    }

    /** Passa a conversa para o próximo passo da cadeia: o mesmo pedido, com a transcrição e o que o turno já fez. */
    const switchTo = (next: IFallbackStep, partial: boolean): string => {
      const from = `${record.provider} · ${record.model}`
      this.moveTo(record, next)
      const done: ITranscriptTurn[] = partial && (turn.text || turn.tools.length) ? [{ request: '(a mensagem abaixo)', text: turn.text, tools: turn.tools, by: turn.by }] : []
      handoff = handoffText([...(record.transcript ?? []), ...done], HANDOFF_MAX_CHARS, partial ? 'quota' : 'switch')
      record.handoff = handoff
      record.handoffKind = partial ? 'quota' : 'switch'
      sent = opening(handoff)
      turn.by = `${record.provider} · ${record.model}`
      tried.add(stepKey(record))
      ;({ agent, unavailable } = this.prepare(this.agentOf(record), conversationProject, record.provider, record.protocol, record.mode))
      adapter = this.getAdapter(record.protocol, record.mode)
      return from
    }

    // ⚖️ Sair da conta no meio não derruba este turno: o login dele vale nas rotas internas até o fim (`Live.TurnTokens`).
    const releaseTurnToken = liveTurnTokens().hold(caller()?.token)
    try {
      /**
       * A credencial de quem chamou, resolvida AQUI e em nenhum outro lugar.
       *
       * ⚖️ O provider é a camada agnóstica: é dele a decisão do que vale para esta chamada, e os
       * adapters só recebem. Enquanto cada adapter resolvia por conta própria, uns resolviam e
       * outros não — e os que não resolviam falavam com o MCP sem identidade, o que aparece como
       * "não consegui consultar" e parece problema do provider.
       */
      const context: IExecutionContext = {
        token: caller()?.token,
        sessionId,
        agentId: record.agentId,
        ...(agent.projectId ? { projectId: agent.projectId } : {}),
        ...(conversationProject ? { conversationProjectId: conversationProject } : {}),
        // O global (não o compartilhado, que roda "como global") vê os MCPs do projeto da conversa: a camada pode dar um.
        ...(conversationProject && !this.agents.get(record.agentId)?.projectId ? { mcpProjectId: conversationProject } : {}),
        ...(workFolder ? { workFolder } : {}),
        readBudgetChars: readBudgetChars(this.contextOf?.(record.provider, record.model)),
      }
      // ⛔ As variáveis secretas do turno (ver `ResourceSecret.Model`), para os terminais nativos: já entram na máscara.
      const secretEnv = this.secrets?.envFor(record.agentId, sessionId, conversationProject).env
      if (secretEnv && Object.keys(secretEnv).length) context.secretEnv = secretEnv

      // O passo da conversa ficou de lado em outra conversa (cota, modelo fora): este turno já começa no próximo do grupo.
      if (this.isStepBenched(record)) {
        const next = this.nextFallback(record, tried)
        if (next) {
          const from = switchTo(next, false)
          yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `${from} está sem cota agora; a conversa segue em ${turn.by}.` } }
        }
      }

      if (swapped) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: swapped } }
      if (worktreeGone) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: worktreeGone.person } }
      if (mcpDown.length) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `MCP fora do ar neste turno: ${mcpDown.join(', ')}.` } }

      // O contexto passou do gatilho, ou a compactação foi pedida: o turno começa com o resumo (ver `Compaction.Policy`).
      // Com repasse pendente não: o provedor novo já recomeça só com a transcrição.
      const window = this.contextOf?.(record.provider, record.model)
      if (compactOnly) record.compactNext = true
      const before = record.usage.contextTokens
      let compacted = false
      if (!handoff && !adapter.compactsItself && record.native !== undefined && (record.compactNext || shouldCompact(record.usage.contextTokens, window))) {
        compacted = true
        const share = window && record.usage.contextTokens ? ` (${Math.round((record.usage.contextTokens / window) * 100)}% da janela de ${window} tokens)` : ''
        yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `Compactando o contexto${share}…` } }
        const summary = yield* this.summarize(record, agent, adapter, context)
        record.compactNext = false
        record.native = undefined
        record.compactSummary = summary
        handoff = summary ? compactHandoff(summary, record.transcript ?? []) : handoffText(record.transcript ?? [], HANDOFF_MAX_CHARS, 'compact')
        // O painel inteiro vai junto: o que foi entregue e decidido não se perde no resumo.
        const panel = this.panels ? await this.panels.get(record.id).catch(() => undefined) : undefined
        if (panel && (panel.goal || panel.items.length || panel.decisions.length)) handoff = `${handoff}\n\n${panelMarkdown(panel)}`
        record.handoff = handoff
        record.handoffKind = 'compact'
        sent = opening(handoff)
        yield {
          type: 'warning',
          sessionId,
          timestamp: new Date(),
          payload: {
            message: summary
              ? 'Contexto compactado: a conversa segue com um resumo e os últimos turnos por extenso.'
              : 'O resumo do contexto falhou: a conversa segue com a transcrição dos turnos mais recentes.',
          },
        }
      }

      // O que o agente tem e não roda neste provedor: avisa no primeiro turno e quando a conversa troca de provedor.
      if (unavailable.length && (record.turns === 1 || handoff))
        yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `Indisponível em ${record.provider}: ${unavailable.join(', ')}.` } }

      // ⚖️ O TURNO SÓ DE COMPACTAÇÃO acaba aqui: o resumo fica como repasse para a próxima mensagem (o `finally` o mantém,
      // porque este turno não "concluiu" um turno do modelo). O medidor cai para o tamanho do resumo.
      if (compactOnly) {
        record.compactNext = false
        const after = compacted && record.handoff ? Math.ceil(record.handoff.length / 4) : undefined
        if (after !== undefined) record.usage.contextTokens = after
        const text = !compacted
          ? record.native === undefined
            ? 'Nada para compactar agora: o modelo ainda não tem histórico desta conversa (ou ela já recomeça com um resumo).'
            : 'Esta conversa não pode ser compactada aqui.'
          : `Contexto compactado${before ? `: de ~${before.toLocaleString('pt-BR')} para ~${(after ?? 0).toLocaleString('pt-BR')} tokens` : ''}. A próxima mensagem já começa com o resumo.`
        yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text } }
        yield { type: 'message.completed', sessionId, timestamp: new Date() }
        return
      }

      let closing = newClosing()
      let textGap = false
      // A última ferramenta que terminou, se falhou: o turno que acaba vazio depois dela é fechado com o motivo.
      let lastFailure: ITurnFailure | undefined
      for (;;) {
        let exhausted: { message: string; resetsAt?: string; kind: TProviderFailure; next: IFallbackStep } | undefined
        // O fim da rodada fica retido: com mensagem na fila, o turno ainda não acabou.
        let completed: IAgentEvent | undefined
        let stopped = false
        for await (const event of adapter.sendMessage(agent, sessionId, { ...sent, interjections: take }, context)) {
          let shown: IAgentEvent = event
          // ⚖️ A FALHA QUE O GRUPO TROCA (cota, limite, modelo fora…) com um próximo nele: o erro não sai, o turno segue no
          // próximo (ver `Fallback.Policy`). O passo que falhou sai do turno: o provedor inteiro na cota, só o modelo no erro dele.
          const kind = event.type === 'error' ? event.payload.kind : undefined
          if (event.type === 'error' && kind && switchesOn(this.groupFor(record), kind)) {
            tried.add(benchKeyOf(record, kind))
            const next = this.nextFallback(record, tried)
            if (next) {
              exhausted = { message: event.payload.message, ...(event.payload.resetsAt ? { resetsAt: event.payload.resetsAt } : {}), kind, next }
              break
            }
          }
          // ⚖️ A mensagem que entrou junto do resultado de uma ferramenta (o `PostToolUse` do Claude a tira da fila ANTES de o
          // resultado chegar aqui) sai depois dele: na tela, o balão vem depois da ferramenta concluída.
          const toolEnd = event.type === 'tool.result' || event.type === 'tool.error'
          // ⚖️ A DELEGAÇÃO CORTADA PELO CLIENTE DO MODELO não é a conversa cortada: o outro agente segue no gateway, e a
          // resposta dele entra aqui quando chegar (ver `Delegation.Service`). O agente fica sabendo agora, em vez de só
          // ver "interrupted" e refazer o pedido ou desistir.
          if (toolEnd && event.payload.tool === DELEGATE_TOOL_NAME && interruptedCall(event)) {
            ;(record.queued ??= []).push(DELEGATION_CUT_NOTICE)
            console.warn(`[delegação] o cliente do modelo cortou a chamada de ${record.agentId} (${sessionId}); a outra conversa segue`)
          }
          if (!toolEnd) yield* announce()
          if (event.type === 'message.started' && extraRound) continue
          if (event.type === 'message.completed') {
            turn.completed = true
            completed = event
            continue
          }
          if (event.type === 'message.aborted' || event.type === 'error') stopped = true
          // Somar o usage aqui vale para as seis implementações de uma vez.
          if (event.type === 'usage') this.noteUsage(record, event.payload)
          else if (event.type === 'text.delta') {
            // ⚖️ O TEXTO DEPOIS DE UMA FERRAMENTA (ou de uma mensagem que entrou no meio) é outro parágrafo: sem a quebra, o
            // fim do anterior colava no começo dele ("…no sandbox.Entendido: …"), na tela e no que fica gravado.
            const text = textGap && turn.text && !/\s$/.test(turn.text) && !/^\s/.test(event.payload.text) ? `\n\n${event.payload.text}` : event.payload.text
            if (text !== event.payload.text) shown = { ...event, payload: { text } }
            textGap = false
            turn.text += text
          } else if (event.type === 'tool.result' || event.type === 'tool.error' || event.type === 'message.injected') textGap = true
          if (event.type === 'tool.error') lastFailure = { tool: event.payload.tool, reason: event.payload.message }
          else if (event.type === 'tool.result') lastFailure = undefined
          else if (event.type === 'tool.started') turn.tools.push(event.payload.tool)
          if (event.type === 'tool.started') this.loops?.observe(sessionId, { type: 'tool.started', tool: event.payload.tool, args: event.payload.args })
          if (event.type === 'tool.started' && [BOARD_TOOL, LEGACY_BOARD_TOOL, PLAN_TOOL].includes(event.payload.tool)) panelTouched = true
          else if (event.type === 'tool.error' || event.type === 'tool.result') this.loops?.observe(sessionId, { type: event.type })
          yield shown
          if (toolEnd) yield* announce()
          // ⛔ LAÇO: a mesma chamada repetida (ou erros seguidos) além do limite para o turno (ver `Loop.Policy`).
          const loop = this.loops?.stopReason(sessionId)
          if (loop) {
            await adapter.cancel(sessionId).catch(() => undefined)
            yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: loop } }
            yield* discard('o turno parou')
            yield { type: 'message.aborted', sessionId, timestamp: new Date() }
            return
          }
        }
        if (!exhausted) {
          yield* announce()
          if (stopped || !completed) {
            yield* discard('o turno parou')
            break
          }
          // ⚖️ O modelo terminou com mensagem na fila: mais uma rodada no MESMO turno, com elas como a próxima fala.
          const files = record.queuedFiles
          record.queuedFiles = undefined
          const rest = take()
          if (rest.length) {
            yield* announce()
            sent = { text: interjectionRound(rest), ...(files?.length ? { files } : {}) }
            extraRound = true
            continue
          }
          // ⚖️ O FECHAMENTO DO TURNO (o porquê e o que havia antes: `Turn.Closing`): sobrou trabalho aberto no board ou no to-do,
          // o gateway cobra um destino para cada item, em mais uma rodada do mesmo turno.
          const closingDesk = agent.closeOpenWork === false ? undefined : this.panels?.closing
          const delegated = Boolean(record.metadata?.[DELEGATED_BY])
          const open = closingDesk && !closingDesk.paused() ? await closingDesk.open(sessionId, delegated).catch(() => undefined) : undefined
          if (closingDesk && open) {
            const boardTools = [BOARD_TOOL, LEGACY_BOARD_TOOL, PLAN_TOOL, UPDATE_TODOS_TOOL]
            const step = closingStep(closing, open, {
              touched: turn.tools.some((tool) => boardTools.includes(tool)),
              worked: turn.tools.some((tool) => !boardTools.includes(tool)),
              ...(record.leftOpen ? { leftBefore: record.leftOpen } : {}),
            })
            closing = step.state
            if (!hasOpenWork(open)) record.leftOpen = undefined
            if (step.action !== 'none') yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: closingWarning(step.action, open) } }
            if (step.action === 'ask') {
              sent = { text: closingNotice(open, new Date(), delegated) }
              extraRound = true
              textGap = true
              continue
            }
            if (step.action === 'left') {
              record.leftOpen = closing.last
              await closingDesk
                .markLeft(
                  sessionId,
                  open.items.map((item) => item.id),
                )
                .catch(() => undefined)
            }
          }
          // ⛔ O TURNO VAZIO DEPOIS DE UMA FERRAMENTA QUE FALHOU, em qualquer lane: a conversa e quem delegou recebem o que
          // falhou, marcado como do gateway, em vez de nada (ver `emptyTurnSummary`).
          if (!turn.text.trim() && lastFailure) {
            const text = emptyTurnSummary(lastFailure)
            turn.text += text
            yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text } }
          }
          yield completed
          break
        }

        this.benchStep(record, exhausted.kind, exhausted.resetsAt)
        const from = switchTo(exhausted.next, true)
        yield {
          type: 'warning',
          sessionId,
          timestamp: new Date(),
          payload: { message: `${FAILURE_LABEL[exhausted.kind]} em ${from} (${exhausted.message.slice(0, 200)}); a conversa segue em ${turn.by}.` },
        }
        if (unavailable.length) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `Indisponível em ${record.provider}: ${unavailable.join(', ')}.` } }
      }
    } finally {
      releaseTurnToken()
      // A pessoa falou e o painel não mudou: o próximo turno começa com o aviso (o agente corrige sozinho).
      // E o fechamento: trabalhou sem tocar no board, ou anotou passos (update_todos) sem item no board.
      if (this.panels) {
        const boardTools = [BOARD_TOOL, LEGACY_BOARD_TOOL, PLAN_TOOL]
        record.panelLast = {
          skipped: !panelTouched && !!asked.text.trim(),
          touched: panelTouched,
          worked: turn.tools.some((tool) => !boardTools.includes(tool) && tool !== UPDATE_TODOS_TOOL),
          todos: turn.tools.includes(UPDATE_TODOS_TOOL),
        }
        record.panelSkipped = undefined
      }
      record.status = 'idle'
      record.queued = undefined
      record.queuedFiles = undefined
      this.loops?.close(sessionId)
      // ⚖️ O turno entra na transcrição mesmo interrompido (o que saiu, saiu).
      if (turn.text || turn.tools.length) {
        record.transcript = [
          ...(record.transcript ?? []),
          {
            request: input.text,
            files: input.files?.map((file) => file.name),
            text: turn.text,
            tools: turn.tools,
            by: turn.by,
            ...(interjections.length ? { interjections } : {}),
          },
        ]
      }
      // O repasse só se dá por entregue quando o provider novo CONCLUIU um turno. Falhou antes: o estado
      // nativo é zerado de novo e o próximo turno leva a transcrição de agora — com o que falhou dentro, e
      // sem o risco de o SDK já ter guardado metade do repasse e recebê-lo duas vezes.
      if (handoff && record.handoff === handoff) {
        if (turn.completed) {
          record.handoff = undefined
          record.compactSummary = undefined
        } else {
          record.native = undefined
          record.handoff =
            record.handoffKind === 'compact' && record.compactSummary
              ? compactHandoff(record.compactSummary, record.transcript ?? [])
              : handoffText(record.transcript ?? [], HANDOFF_MAX_CHARS, record.handoffKind === 'quota' ? 'switch' : record.handoffKind)
        }
      }
    }
  }

  /**
   * A mensagem para o turno que está rodando (ver `Interjection.Policy`): a posição dela na fila, ou nada quando a conversa
   * não está rodando (aí quem chamou manda como um turno normal).
   */
  enqueue(sessionId: string, text: string, files?: IFileAttachment[]): number | undefined {
    const record = this.requireSession(sessionId)
    if (record.status !== 'running') return undefined
    const queue = (record.queued ??= [])
    if (queue.length >= INTERJECTION_QUEUE_MAX) throw new InterjectionQueueFullError(sessionId, INTERJECTION_QUEUE_MAX)
    queue.push(text)
    if (files?.length) (record.queuedFiles ??= []).push(...files)
    return queue.length
  }

  /**
   * O TURNO OCULTO da compactação: o mesmo adapter, com o histórico inteiro, pede o resumo. Nada dele sai nem é gravado
   * como turno, só o consumo. ⛔ Ferramenta ou erro no meio: desiste, e vale a transcrição recortada. Nas lanes de chat o
   * `return` encerra o gerador antes de a ferramenta rodar; nas de SDK (OpenAI Agents, ADK) ela pode já ter rodado.
   */
  /** O consumo entra na conta da sessão; a janela que veio junto (ver `IUsage.contextWindow`) vai ao catálogo. */
  private noteUsage(record: ISessionRecord, usage: IUsage): void {
    this.sessions.addUsage(record, usage)
    if (usage.contextWindow) this.learnContext?.(record.provider, record.model, usage.contextWindow)
  }

  private async *summarize(record: ISessionRecord, agent: IAgent, adapter: IAgentAdapter, context: IExecutionContext): AsyncGenerator<IAgentEvent, string | undefined> {
    let text = ''
    try {
      for await (const event of adapter.sendMessage(agent, record.id, { text: COMPACT_REQUEST }, context)) {
        if (event.type === 'usage') {
          this.noteUsage(record, event.payload)
          yield event
        } else if (event.type === 'text.delta') text += event.payload.text
        else if (event.type === 'tool.started' || event.type === 'error') return undefined
      }
    } catch {
      return undefined
    }
    return text.trim() || undefined
  }

  /**
   * Pede a compactação À MÃO: o próximo turno começa com o resumo, passe ou não do gatilho. ⛔ A lane que compacta sozinha
   * (Codex, Antigravity) recusa: o gateway não mexe no contexto dela.
   */
  requestCompaction(sessionId: string): ISession {
    const record = this.requireSession(sessionId)
    if (this.getAdapter(record.protocol, record.mode).compactsItself)
      throw new InvalidSessionChangeError([{ field: 'session', message: `${record.provider} (${record.mode}) compacts its own context` }])
    record.compactNext = true
    return this.view(record)
  }

  /** O grupo de modelos da conversa: o do agente, senão o padrão (ver `Fallback.Policy`). */
  private groupFor(record: Pick<ISessionRecord, 'agentId' | 'metadata'>): IModelGroup | undefined {
    const agent = this.agents.get(record.agentId)
    return this.groupIn(agent ?? {}, projectOf(record.metadata) ?? agent?.projectId)
  }

  /** 🔌 O grupo do agente no projeto: no CONECTADO, a cascata desta máquina (ver `resolveConnected`); fora dele, o de sempre. */
  private groupIn(agent: Pick<IAgent, 'modelGroup'>, projectId: string | undefined): IModelGroup | undefined {
    const project = this.projectGroupsOf(projectId)
    if (!this.isConnected(projectId)) return groupOf(agent, this.current, project)
    return resolveConnected(agent, this.current, project, (step) => this.runsHere(step)).group
  }

  /** 🔌 O passo roda nesta máquina: provedor configurado e ligado, modelo ativo no catálogo. */
  private runsHere(step: IFallbackStep): boolean {
    if (this.providers ? !this.providers.get(step.provider)?.enabled : !Object.values(EProvider).some((value) => value === step.provider)) return false
    return this.agents.isModelUsable?.(step.provider, step.model) ?? true
  }

  /** 🔌 Quem diz se o projeto é conectado (a cópia do de outro gateway). Ligado na composição; ausente = nenhum. */
  useConnected(connected: (projectId: string) => boolean): void {
    this.connected = connected
  }

  private connected?: (projectId: string) => boolean

  private isConnected(projectId: string | undefined): projectId is string {
    return !!projectId && !!this.connected?.(projectId)
  }

  /** 🔁 Os grupos de fallback do projeto da conversa (ver `IProjectModels.modelGroups`). Ligados na composição. */
  useProjectGroups(groups: (projectId: string) => IModelGroupSettings | undefined): void {
    this.projectGroups = groups
  }

  private projectGroups?: (projectId: string) => IModelGroupSettings | undefined

  private projectGroupsOf(projectId: string | undefined): IModelGroupSettings | undefined {
    return projectId ? this.projectGroups?.(projectId) : undefined
  }

  /** O próximo passo do grupo que pode rodar agora, ou nada (aí o erro sai como sempre). */
  private nextFallback(record: ISessionRecord, tried: ReadonlySet<string>): IFallbackStep | undefined {
    if (!this.bench) return undefined
    const agent = this.agentOf(record)
    return nextStep(fallbackChain(this.groupFor(record)), tried, (step) => this.canRun(agent, record.mode, step))
  }

  /** O passo está de lado: o provedor inteiro (cota) ou só o modelo (erro dele). */
  private isStepBenched(step: IFallbackStep): boolean {
    return !!this.bench && (this.bench.isBenched(step.provider) || this.bench.isBenched(stepKey(step)))
  }

  /** O passo roda nesta lane, com chave (ou assinatura), fora do banco de reservas e com o provider ligado. */
  private canRun(agent: IAgent, mode: EMode, step: IFallbackStep): boolean {
    if (this.isStepBenched(step)) return false
    try {
      const protocol = this.protocolOf(step.provider)
      if (!lanesOf(protocol).includes(mode) || !this.adapters.has(adapterKey(protocol, mode))) return false
      if (!isSubscription(protocol) && this.providers && !this.providers.connection(step.provider)?.key) return false
      const target = agent.providers.find((candidate) => candidate.provider === step.provider)
      return !!target && (this.agents.isTargetRunnable?.(agent, target) ?? true)
    } catch {
      return false
    }
  }

  /** O passo que falhou fica de lado até voltar (quando o erro diz) ou pelo tempo do grupo: o provedor na cota, o modelo no erro dele. */
  private benchStep(record: ISessionRecord, kind: TProviderFailure, resetsAt: string | undefined): void {
    const back = resetsAt ? Date.parse(resetsAt) : Number.NaN
    const cooldown = (this.groupFor(record)?.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES) * 60_000
    this.bench?.bench(benchKeyOf(record, kind), Number.isFinite(back) && back > Date.now() ? back : Date.now() + cooldown)
  }

  /** A sessão passa para outro provedor e modelo: o estado nativo do anterior fica para trás (ver `reconfigure`). */
  private moveTo(record: ISessionRecord, step: IFallbackStep): void {
    const protocol = this.protocolOf(step.provider)
    record.provider = step.provider
    record.protocol = protocol
    record.model = step.model
    // O nível que o protocolo novo não aceita cai: o adapter o descartaria em silêncio.
    if (record.reasoning && !REASONING_LEVELS[protocol].includes(record.reasoning)) record.reasoning = undefined
    record.native = undefined
  }

  /**
   * Onde a conversa opera, para o "## Ambiente" do system prompt: o diretório pela MESMA regra das lanes — a pasta do
   * repositório ou da worktree (`workFolderOf`), senão a do projeto do agente, senão a pasta vazia da conversa.
   */
  /** A pasta dos arquivos do agente (ver `ResourceFile.Model`), para o "## Ambiente". Ligada na composição. */
  useAgentFiles(dirOf: (agent: IAgent) => string | undefined): void {
    this.agentFiles = dirOf
  }

  /** O painel da conversa (ver `ConversationPanel.Model`): a ferramenta em todo agente, a rota no começo do turno. */
  usePanels(panels: IPanelAccess): void {
    this.panels = panels
  }

  /** Registra na máscara da conversa os valores dos `.env` que o projeto deixou ler (ver `IProject.envFileAgents`). */
  useEnvMask(register: (sessionId: string, projectId: string, agentId: string, dir: string) => Promise<void>): void {
    this.envMask = register
  }

  private envMask?: (sessionId: string, projectId: string, agentId: string, dir: string) => Promise<void>

  /** Acorda os servidores MCP do agente no começo do turno; devolve os que seguem fora (ver `ToolCatalog.wakeMcp`). */
  useMcpWake(wake: (allowedTools: readonly string[], projectId?: string, sessionId?: string) => Promise<string[]>): void {
    this.mcpWake = wake
  }

  private mcpWake?: (allowedTools: readonly string[], projectId?: string, sessionId?: string) => Promise<string[]>

  /** Os MCPs que a conversa viu fora e já voltaram (consumidos: cada volta, um aviso). */
  useMcpRecovered(recovered: (sessionId: string) => string[]): void {
    this.mcpRecovered = recovered
  }

  private mcpRecovered?: (sessionId: string) => string[]

  /**
   * 🌐 O perfil de login do navegador que a PESSOA escolheu para a conversa (`undefined`: o agente não guarda login).
   * Ligado na composição; o agente só lê (a escolha nunca passa por ferramenta dele).
   */
  useBrowserProfile(profile: (agent: IAgent, sessionId?: string) => string | undefined): void {
    this.browserProfile = profile
  }

  private browserProfile?: (agent: IAgent, sessionId?: string) => string | undefined

  /** 🌐 O PRÓPRIO agente trocou o perfil (`browser_profile`): a conversa já o sabe, então o aviso de "a pessoa trocou" não vem. */
  knowBrowserProfile(sessionId: string, profile: string): void {
    const record = this.sessions.get(sessionId)
    if (record) record.browserProfile = profile
  }

  private panels?: IPanelAccess

  /** As variáveis secretas (ver `ResourceSecrets.Service`): o ambiente do turno e os nomes do prompt. Ligadas na composição. */
  useSecrets(secrets: {
    envFor(agentId: string, sessionId: string, conversationProject?: string): { env: Record<string, string> }
    ambientFor(agent: IAgent, conversationProject?: string): IAmbientSecrets | undefined
  }): void {
    this.secrets = secrets
  }

  private secrets?: {
    envFor(agentId: string, sessionId: string, conversationProject?: string): { env: Record<string, string> }
    ambientFor(agent: IAgent, conversationProject?: string): IAmbientSecrets | undefined
  }

  private agentFiles?: (agent: IAgent) => string | undefined

  /** As variáveis FIXAS do projeto da conversa (ver `IProject.env`): por baixo das do agente. Ligadas na composição. */
  private projectEnv?: (projectId: string) => Readonly<Record<string, string>> | undefined

  /** 🌐 O idioma de resposta da conta dona da conversa (ver `ReplyLanguage.Policy`). Ligado na composição. */
  private ownerLanguage?: (ownerId: string) => string | undefined

  useOwnerLanguage(ownerLanguage: (ownerId: string) => string | undefined): void {
    this.ownerLanguage = ownerLanguage
  }

  useProjectEnv(projectEnv: (projectId: string) => Readonly<Record<string, string>> | undefined): void {
    this.projectEnv = projectEnv
  }

  /** 🖥️ O agente é de máquina no projeto da conversa (marcado e o sistema permite)? Vai no "## Ambiente". Ligado na composição. */
  useMachine(machineOf: (projectId: string, agentId: string) => boolean): void {
    this.machineOf = machineOf
  }

  private machineOf?: (projectId: string, agentId: string) => boolean

  /** A pasta privada no "## Ambiente", só para o agente que a alcança (Ler, Escrever arquivos ou Terminal). */
  private agentFolderOf(agent: IAgent, conversationProject?: string): { files?: { dir: string; write: boolean } } {
    const dir = this.agentFiles?.(agent)
    const access = agentFolderAccess(agent.allowedTools)
    // ⛔ Agente compartilhado numa conversa de outro projeto: a pasta dele é só leitura.
    return dir && access.read ? { files: { dir, write: access.write && runsUnder(agent, conversationProject) === agent.projectId } } : {}
  }

  private replyLanguageFor(metadata: Record<string, unknown> | undefined, settings: IAgentSettings): string {
    const ownerId = ownerIdOf(metadata)
    return resolveReplyLanguage(ownerId ? this.ownerLanguage?.(ownerId) : undefined, settings.replyLanguage)
  }

  private ambientOf(agent: IAgent, metadata: Record<string, unknown> | undefined): IAmbient {
    const projectId = projectOf(metadata) ?? agent.projectId
    // ⛔ Agente compartilhado numa conversa de outro projeto: nada da origem (a pasta, o "é o dele") — como o global.
    const home = runsUnder(agent, projectOf(metadata))
    let folder: IContextWorkFolder | undefined
    try {
      folder = workFolderOf(metadata, projectOf(metadata))
    } catch {
      // A worktree que sumiu falha o turno, com o motivo (ver `workFolderOf`); aqui só não se diz que ela existe.
      folder = undefined
    }
    const name = projectId ? this.projectName?.(projectId) : undefined
    const branch = folder?.repository ? currentBranch(folder) : undefined
    return {
      agentId: agent.id,
      ...(projectId ? { project: { id: projectId, ...(name ? { name } : {}), own: home === projectId } } : {}),
      ...(folder?.repository
        ? {
            repository: {
              name: folder.repository,
              ...(folder.worktree ? { worktree: folder.worktree } : {}),
              ...(branch ? { branch } : {}),
              ...(folder.worktree && folder.repositoryDir ? { main: folder.repositoryDir } : {}),
            },
          }
        : {}),
      ...(folder ? { directory: folder.dir } : home ? { directory: projectWorkspacePath(home) } : {}),
      ...this.agentFolderOf(agent, projectOf(metadata)),
      ...(hasTerminal(agent.allowedTools) ? { terminal: true } : {}),
      ...(delegatesOf(agent.allowedTools).length ? { talk: true } : {}),
      // ⚖️ O prompt ainda cita uma ferramenta obsoleta (ver `Tool.Deprecations`): a linha diz o nome novo e quando o velho sai.
      ...(deprecatedCitedIn(agent.systemPrompt).length ? { deprecated: deprecatedCitedIn(agent.systemPrompt) } : {}),
      // ⛔ Na conversa de delegação a vigia recusa (quem arma é a conversa principal): a regra não a oferece.
      ...(hasWatch(agent.allowedTools) && !metadata?.[DELEGATED_BY] ? { watch: true } : {}),
      ...(this.secrets?.ambientFor(agent, projectOf(metadata)) ? { secrets: this.secrets.ambientFor(agent, projectOf(metadata))! } : {}),
      ...(this.panels ? { panel: true } : {}),
      ...(projectId && this.machineOf?.(projectId, agent.id) ? { machine: true } : {}),
      ...(gatewayReachOn() ? { gatewayReach: true } : {}),
      ...(keepsBrowserLogin(agent.browser) ? { browserProfile: this.browserProfile?.(agent) ?? 'principal' } : {}),
    }
  }

  /**
   * O agente como o adapter o recebe: com as ferramentas implícitas (`withDocs`) e as CAPACIDADES (`cap:`) já trocadas
   * pelo que roda neste provedor e modo (`Capability.Catalog`). Os adapters nunca veem `cap:`.
   */
  private prepare(agent: IAgent, projectId: string | undefined, providerId: string, protocol: EProvider, mode: EMode): { agent: IAgent; unavailable: string[] } {
    const official = this.providers?.get(providerId)?.official ?? Object.values(EProvider).includes(providerId as EProvider)
    const { allowedTools, unavailable } = resolveCapabilities(this.withDocs(agent, projectId).allowedTools, { protocol, official, mode })
    // ⛔ Agente compartilhado numa conversa do projeto que o recebe: para o adapter ele é como o GLOBAL naquele projeto (a pasta,
    // o cerco, as regras, as contas e os MCPs são os da conversa); as skills, os commands e as specs dele seguem os da origem
    // (o guidance lê o agente do cadastro, não este).
    const { sharedWith: _shared, ...plain } = agent
    // ⚖️ As fixas do projeto da conversa por baixo das do agente: o terminal nativo (o CLI) recebe as duas, o agente vence.
    const fixed = projectId ? this.projectEnv?.(projectId) : undefined
    const env = fixed && Object.keys(fixed).length ? { ...fixed, ...agent.env } : agent.env
    const base = runsUnder(agent, projectId) === agent.projectId ? agent : { ...plain, projectId: undefined }
    return { agent: { ...base, allowedTools, ...(env ? { env } : {}) }, unavailable }
  }

  /**
   * O agente com o `read_doc` quando a conversa tem documento no índice, com o `use_resource` e o `search_resources`
   * quando ele tem skill, command ou trigger, e com o `ledger_read`/`ledger_write` quando o gateway tem ledger: o prompt
   * manda usar, então a ferramenta vem junto, sem ninguém ter de escolhê-la no cadastro do agente.
   */
  private withDocs(agent: IAgent, projectId: string | undefined): IAgent {
    const extra = [
      ...(this.guidance?.hasDocs(projectId, agent.id) ? [READ_DOC_TOOL, SEARCH_DOCS_TOOL] : []),
      ...(this.guidance?.hasResources?.(agent.id) ? [USE_RESOURCE_TOOL, SEARCH_RESOURCES_TOOL] : []),
      // O ledger: todo agente lê e escreve o PRÓPRIO (o dono é o agente do turno, ver `Ledger.Tools`).
      ...(this.guidance?.hasLedger?.() ? LEDGER_TOOLS : []),
      // O board e os planos da conversa: todo agente mantém os da conversa em que está.
      ...(this.panels ? [BOARD_TOOL, PLAN_TOOL] : []),
      // A entrega de arquivo: guarda no mesmo banco do painel.
      ...(this.panels ? [DELIVER_FILE_TOOL] : []),
      // 🌐 O agente que guarda o login do navegador troca os perfis da própria conversa.
      ...(keepsBrowserLogin(agent.browser) ? [BROWSER_PROFILE_TOOL] : []),
      // ⚖️ Desligada no cadastro (`off:<ferramenta>`, ver `Auto.Tools`): não vem.
    ].filter((tool) => !agent.allowedTools.includes(tool) && !autoToolOff(agent.allowedTools, tool))
    const marks = agent.allowedTools.some(isAutoToolOff)
    if (!extra.length && !marks) return agent
    return { ...agent, allowedTools: [...withoutOffMarks(agent.allowedTools), ...extra] }
  }

  /**
   * ⚖️ A RETOMADA: a sessão vive na memória e some depois de horas parada ou num reinício; a conversa, não — está no
   * banco. Reabre pelo caminho normal (`createSession`: valem as regras de hoje — agente apagado, modelo desligado,
   * só admin), devolve a sessão ao id da conversa e semeia o que o banco tinha (turnos, consumo, transcrição), para o
   * próximo `saveSession` não zerar os totais nem regravar o título. O modelo recebe a transcrição no próximo turno.
   * ⛔ Conversa de subagente não volta: só a delegação abre uma.
   */
  async resume(input: IResumeInput): Promise<void> {
    const stored = input.session
    if (this.sessions.get(stored.id)) return
    // ⛔ Conversa de delegação só volta pela MÃE dela (a delegação continuando, ver `Delegation.Service`).
    const parent = stored.metadata?.delegatedBy
    if (parent && parent !== input.delegatedBy) throw new ConversationNotResumableError(stored.id, 'it belongs to a delegation, resumed only by the conversation that opened it')

    const last = input.turns[input.turns.length - 1]
    const via = input.adminVia
    const inherited = !!via && this.adminSessions.has(via) && this.adminSessions.get(via) === (this.getAgent(stored.agentId).projectId ?? null)
    // ⚖️ O agente já não oferece o modelo da conversa: ela volta no que o substitui (`replacementFor`), com aviso no turno.
    // Antes a troca só valia com a sessão na memória (`sendMessage`), e a retomada recusava. Em 27/12/2026 dois projetos
    // passaram os agentes do Claude 5.5 para o 5.6 logo depois de um reinício: as conversas paradas recusavam toda mensagem, e
    // com elas as vigias e as respostas de outros agentes. Sinal de que voltou: "is no longer enabled for" ao escrever.
    const before = { provider: last?.provider ?? stored.provider, model: last?.model ?? stored.model }
    const project = projectOf(stored.metadata)
    const today = this.agentOf({ agentId: stored.agentId, metadata: stored.metadata })
    const next = offers(today, before.provider, before.model)
      ? undefined
      : this.replacementFor(today, before.provider, before.model, this.current ?? (await this.settings?.read()) ?? DEFAULT_SETTINGS, project)
    const created = await this.createSession({
      agentId: stored.agentId,
      ...(next ?? before),
      mode: stored.mode as EMode,
      // O nível é do provider de antes: noutro, vale o padrão dele.
      ...(last?.effort && (!next || next.provider === before.provider) ? { reasoning: last.effort } : {}),
      ...(stored.metadata ? { metadata: stored.metadata } : {}),
      ...(input.adminAccess || inherited ? { adminAccess: true } : {}),
      ...(typeof parent === 'string' ? { delegated: true, parentSessionId: parent } : {}),
    })
    if (!this.sessions.adopt(created.id, stored.id)) return
    const adminScope = this.adminSessions.get(created.id)
    if (this.adminSessions.delete(created.id)) this.adminSessions.set(stored.id, adminScope ?? null)

    const record = this.sessions.get(stored.id)!
    if (next) record.swapNotice = swapNotice(`${before.provider} · ${before.model}`, record)
    const transcript = input.turns.map((turn) => ({
      request: turn.request,
      ...(turn.files?.length ? { files: turn.files.map((file) => file.name) } : {}),
      text: turn.text,
      tools: turn.toolCalls.map((call) => call.tool),
      by: `${turn.provider ?? stored.provider} · ${turn.model ?? stored.model}`,
    }))
    record.turns = stored.turns
    record.usage = liveUsage(stored.usage)
    record.usageByModel = stored.usageByModel
      ? Object.fromEntries(Object.entries(stored.usageByModel).map(([key, usage]) => [key, liveUsage(usage)]))
      : { [usageKey(stored.provider, stored.model)]: liveUsage(stored.usage) }
    record.transcript = transcript
    // ⚖️ A MEMÓRIA DO SDK, quando ainda serve (mesma lane, e o adapter confirma que o estado existe): a conversa segue
    // inteira, com o que as ferramentas devolveram e o raciocínio — sem a transcrição. Senão, a transcrição.
    const native = input.native
    const adapter = this.getAdapter(record.protocol, record.mode)
    if (native && native.protocol === record.protocol && native.mode === record.mode && adapter.restoreNative?.(stored.id, native.data)) return
    record.handoff = handoffText(transcript, HANDOFF_MAX_CHARS, 'resume')
    record.handoffKind = 'resume'
  }

  /** O estado do SDK da sessão para guardar com a conversa (só a lane que exporta, e depois que começou). */
  nativeSnapshot(sessionId: string): INativeSnapshot | null {
    const record = this.sessions.get(sessionId)
    if (!record) return null
    const data = this.getAdapter(record.protocol, record.mode).exportNative?.(sessionId)
    return data === undefined ? null : { protocol: record.protocol, mode: record.mode, data }
  }

  async cancel(sessionId: string): Promise<void> {
    const record = this.requireSession(sessionId)
    return this.getAdapter(record.protocol, record.mode).cancel(sessionId)
  }

  /** Encerrar inclui abortar o que estiver em curso: quem faz as duas coisas é o store. */
  async dispose(sessionId: string): Promise<void> {
    if (!this.sessions.delete(sessionId)) throw new SessionNotFoundError(sessionId)
  }

  describe(sessionId: string): ISession {
    return this.view(this.requireSession(sessionId))
  }

  list(): ISession[] {
    return this.sessions.list().map((record) => this.view(record))
  }

  /** A sessão para fora, com o que só o adapter sabe: se a lane compacta o próprio contexto. */
  private view(record: ISessionRecord): ISession {
    const session = toSession(record)
    return this.adapters.get(adapterKey(record.protocol, record.mode))?.compactsItself ? { ...session, compactsItself: true } : session
  }

  /**
   * Troca o modelo, o raciocínio e/ou o PROVIDER de uma sessão viva.
   *
   * Mesmo provider: os adapters leem modelo e raciocínio do registro a cada turno, então basta mudar o
   * registro — o histórico segue o mesmo.
   *
   * Outro provider: o histórico do anterior mora no SDK dele, e o novo não o lê. O estado nativo é
   * zerado (cada adapter recomeça o seu sozinho, ver `nativeOf`) e o próximo turno leva a transcrição
   * (`Handoff.Policy`): o que foi pedido, respondido e que ferramentas rodaram.
   *
   * ⛔ Só provider e modelo que o agente oferece AGORA (os ativados no catálogo, que já vêm filtrados).
   * ⛔ O provider novo precisa estar ligado, com chave, e rodar a lane da sessão (sessão chat não vai para
   * assinatura, que só tem a lane agent). Quem pode conversar já foi decidido na criação (`adminOnly`).
   * ⛔ Nunca no meio de um turno: metade da resposta sairia de um modelo e o custo de outro.
   */
  reconfigure(sessionId: string, change: ISessionChange): ISession {
    const record = this.requireSession(sessionId)
    if (record.status === 'running') throw new SessionBusyError(sessionId)

    const agent = this.agentOf(record)
    const provider = change.provider ?? record.provider
    const switching = provider !== record.provider
    const target = agent.providers.find((candidate) => candidate.provider === provider)
    if (!target) throw new ProviderNotOfferedError(agent.id, provider)

    const model = change.model ?? (switching ? target.models[0] : record.model)
    const issues: Array<{ field: string; message: string }> = []
    if (!model || ((change.model !== undefined || switching) && !target.models.includes(model)))
      issues.push({ field: 'model', message: `not offered by ${agent.id} on ${provider}: ${model ?? '(none)'}` })

    const protocol = switching ? this.protocolOf(provider) : record.protocol
    if (switching) {
      if (!lanesOf(protocol).includes(record.mode)) issues.push({ field: 'provider', message: `${provider} does not run the ${record.mode} lane` })
      if (!isSubscription(protocol) && this.providers && !this.providers.connection(provider)?.key) issues.push({ field: 'provider', message: `${provider} has no API key` })
    }

    const levels = REASONING_LEVELS[protocol]
    if (change.reasoning && !levels.includes(change.reasoning))
      issues.push({
        field: 'reasoning',
        message: levels.length ? `not a ${protocol} reasoning level: ${change.reasoning}` : `${protocol} has no reasoning control here`,
      })
    if (issues.length) throw new InvalidSessionChangeError(issues)
    if (switching) this.getAdapter(protocol, record.mode)

    record.model = model!
    if (change.reasoning !== undefined) record.reasoning = change.reasoning || undefined
    // O nível que o protocolo novo não aceita cai: o adapter o descartaria em silêncio.
    else if (record.reasoning && !levels.includes(record.reasoning)) record.reasoning = undefined
    if (switching) {
      record.provider = provider
      record.protocol = protocol
      record.native = undefined
      record.handoff = handoffText(record.transcript ?? [])
      record.handoffKind = 'switch'
    }
    return toSession(record)
  }

  /**
   * O provider e o modelo com que a sessão nasce.
   *
   * ⛔ Pedido explícito que o agente não oferece é erro, não troca muda. Sem pedido, valem as
   * configurações e, depois, o padrão do agente — sempre entre os providers que PODEM rodar agora, para
   * um provider desligado no topo da lista não derrubar toda conversa nova.
   */
  private chooseTarget(agent: IAgent, input: ICreateSessionInput, settings: IAgentSettings, projectId?: string): { provider: string; model: string } {
    if (input.provider && !agent.providers.some((target) => target.provider === input.provider)) throw new ProviderNotOfferedError(agent.id, input.provider)
    if (input.model && !(input.provider ? offers(agent, input.provider, input.model) : agent.providers.some((target) => target.models.includes(input.model!))))
      throw new ModelDisabledError(input.provider ?? agent.providers[0]?.provider ?? '', input.model)

    const asked = input.provider || input.model
    // ⚖️ Sem escolha, com grupo de modelos: o primeiro passo dele que pode rodar agora (fora da reserva, modelo ativo).
    if (!asked) {
      const step = fallbackChain(this.groupIn(agent, projectId ?? agent.projectId)).find((candidate) => {
        if (this.isStepBenched(candidate)) return false
        const target = agent.providers.find((item) => item.provider === candidate.provider)
        return !!target && target.models.includes(candidate.model) && (this.agents.isTargetRunnable?.(agent, { ...target, models: [candidate.model] }) ?? true)
      })
      if (step) return step
    }
    // O provedor sem cota agora (ver `Provider.Bench`) não abre conversa nova enquanto houver outro.
    const runnable = (target: IAgentTarget) => !this.bench?.isBenched(target.provider) && (this.agents.isTargetRunnable?.(agent, target) ?? true)
    const choice = asked
      ? targetFor(agent, input.provider, input.model)
      : (targetFor(agent, settings.provider, settings.model, runnable) ?? targetFor(agent, settings.provider, settings.model))
    // Os modelos do agente já vêm filtrados pelo catálogo: sem nenhum ativado, não há com o que conversar.
    // 🔌 No projeto conectado, o que falta é configuração DESTA máquina: a mensagem diz onde.
    const scope = projectId ?? agent.projectId
    if (!choice && this.isConnected(scope)) throw new ModelNotConfiguredError(agent.id, scope, agent.modelGroup)
    if (!choice) throw new AgentWithoutModelError(agent.id)
    return choice
  }

  /**
   * O modelo que assume uma conversa cujo modelo o agente já não oferece: o da MESMA linha no mesmo provider (Opus segue em
   * Opus, Sonnet em Sonnet), senão o que o agente escolheria hoje. Ausente = nenhum pode rodar.
   */
  private replacementFor(agent: IAgent, provider: string, model: string, settings: IAgentSettings, projectId?: string): { provider: string; model: string } | undefined {
    const target = agent.providers.find((candidate) => candidate.provider === provider)
    const same = target?.models.find((candidate) => modelFamily(candidate) === modelFamily(model))
    if (target && same && !this.bench?.isBenched(provider) && (this.agents.isTargetRunnable?.(agent, { ...target, models: [same] }) ?? true)) return { provider, model: same }
    try {
      return this.chooseTarget(agent, {}, settings, projectId)
    } catch {
      return undefined
    }
  }

  private requireSession(sessionId: string): ISessionRecord {
    const record = this.sessions.get(sessionId)
    if (!record) throw new SessionNotFoundError(sessionId)
    return record
  }

  /**
   * Sem `agentId` em lugar nenhum, vale o padrão do diretório: o primeiro que PODE abrir conversa.
   * ⚠️ Antes era o primeiro da lista, que podia estar desligado ou ser subagente.
   */
  /** O agente da conversa como ela o vê: no projeto dela e com os modelos que a pessoa dona dela pode usar. */
  private agentOf(record: Pick<ISessionRecord, 'agentId' | 'metadata'>): IAgent {
    return this.getAgent(record.agentId, projectOf(record.metadata), ownerIdOf(record.metadata))
  }

  /**
   * 🔐 Os modelos que a pessoa pode usar no projeto (ver `ModelAccess.Policy`): o filtro sai daqui e vale em tudo o que usa
   * o agente — a escolha da conversa nova, a troca, o grupo de fallback, o modelo que saiu no meio da conversa.
   */
  useModelAccess(access: (projectId: string | undefined, ownerId: string | undefined) => ((provider: string, model: string) => boolean) | undefined): void {
    this.modelAccess = access
  }

  private modelAccess?: (projectId: string | undefined, ownerId: string | undefined) => ((provider: string, model: string) => boolean) | undefined

  private getAgent(agentId?: string, projectId?: string, ownerId?: string): IAgent {
    if (!agentId) {
      const fallback = this.agents.fallback ? this.agents.fallback() : this.agents.list()[0]
      if (!fallback) throw new NoAgentAvailableError()
      return fallback
    }
    // ⚖️ O agente como roda NO PROJETO da conversa: o global ganha a camada daquele projeto (modelos, ferramentas, regras).
    const agent = this.agents.getIn ? this.agents.getIn(agentId, projectId) : this.agents.get(agentId)
    if (!agent) throw new AgentNotFoundError(agentId)

    // ⚖️ Os passos do grupo de modelos entram como alvos do agente (só os modelos ativos): é o que a troca e a conversa
    // sem escolha usam, com o sandbox do agente (ver `withGroupTargets`).
    const allows = this.modelAccess?.(projectId, ownerId)
    const usable = (step: IFallbackStep) => (this.agents.isModelUsable?.(step.provider, step.model) ?? true) && (!allows || allows(step.provider, step.model))
    const scope = projectId ?? agent.projectId
    const project = this.projectGroupsOf(scope)
    // 🔌 O agente de projeto CONECTADO nunca roda o modelo da origem: os alvos dele são os desta máquina (ver `connectedTargets`).
    if (this.isConnected(scope)) {
      const here = (step: IFallbackStep) => usable(step) && this.runsHere(step)
      const resolution = resolveConnected(agent, this.current, project, here)
      const local = (this.agents.localTargetsOf?.(agent.id) ?? []).map((target) => ({
        ...target,
        models: target.models.filter((model) => !allows || allows(target.provider, model)),
      }))
      return {
        ...agent,
        providers: connectedTargets(
          agent,
          local.filter((target) => target.models.length),
          resolution,
          here,
        ),
      }
    }
    const group = groupOf(agent, this.current, project)
    const withGroup = withGroupTargets(agent, group && { ...group, steps: group.steps.filter(usable) })
    // ⛔ O que o projeto ou a pessoa não podem usar sai dos alvos: o agente fica só com o permitido.
    const providers = allows
      ? withGroup.providers.map((target) => ({ ...target, models: target.models.filter((model) => allows(target.provider, model)) })).filter((target) => target.models.length)
      : withGroup.providers
    // 🎯 Sem nenhum modelo que rode, o modelo padrão (do projeto, senão do gateway) é o último recurso antes do erro.
    if (!providers.some((target) => target.models.length)) {
      const fallback = defaultModelOf(this.current, project, usable)
      if (fallback) return withGroupTargets({ ...withGroup, providers: [] }, { id: 'default', name: 'default', steps: [fallback.step] }, agent.providers[0])
    }
    return allows ? { ...withGroup, providers } : withGroup
  }

  /**
   * ⛔ Provider desligado ou removido não abre sessão: a mensagem diz onde resolver, em vez de a
   * primeira chamada falhar com um 401 de lugar nenhum.
   */
  private protocolOf(providerId: string): EProvider {
    if (!this.providers) {
      const official = Object.values(EProvider).find((value) => value === providerId)
      if (!official) throw new ProviderUnavailableError(providerId)
      return official
    }

    const provider = this.providers.get(providerId)
    if (!provider?.enabled) throw new ProviderUnavailableError(providerId)
    return provider.protocol
  }

  private getAdapter(provider: EProvider, mode: EMode): IAgentAdapter {
    const adapter = this.adapters.get(adapterKey(provider, mode))
    if (!adapter) throw new AdapterNotFoundError(provider, mode)
    return adapter
  }
}

/**
 * A tradução do registro de infra para a visão do domínio.
 *
 * É trabalho do adapter, e é por isso que ela mora aqui: o `ISessionRecord` carrega
 * `abort`, `native` e o prompt já composto, que são maquinário e não pertencem ao contrato.
 * Note que `lastActivityAt` deixa de ser epoch em milissegundo — aritmética de TTL é
 * problema do store, não do domínio.
 */
function toSession(record: ISessionRecord): ISession {
  return {
    id: record.id,
    agentId: record.agentId,
    provider: record.provider,
    mode: record.mode,
    model: record.model,
    reasoning: record.reasoning,
    language: record.language,
    tools: record.tools,
    status: record.status,
    turns: record.turns,
    usage: record.usage,
    usageByModel: record.usageByModel,
    ...(record.handoff ? { handoff: true } : {}),
    ...(record.compactNext ? { compactNext: true } : {}),
    createdAt: record.createdAt,
    lastActivityAt: new Date(record.lastActivityAt),
    metadata: record.metadata,
  }
}

/** O projeto que o controller carimbou na conversa. */
/** A pessoa dona da conversa (`metadata.owner.id`): a delegação herda a da conversa mãe; sem dono, nenhuma. */
function ownerIdOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const id = (metadata?.owner as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id ? id : undefined
}

function projectOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const value = metadata?.[PROJECT_METADATA_KEY]
  return typeof value === 'string' && value ? value : undefined
}

/** O consumo gravado de volta ao formato da sessão (o `totalTokens` é calculado, não se semeia). */
function liveUsage(stored: IStoredUsage | undefined): IUsage {
  const { totalTokens: _total, ...usage } = stored ?? {}
  return usage
}

/**
 * ⛔ A PASTA DE TRABALHO da conversa aberta num repositório ou worktree (gravados na metadata pelo servidor): resolvida
 * de novo a cada turno, pela mesma regra da criação. A worktree que sumiu falha o turno com o motivo, nunca cai na
 * pasta do projeto inteiro.
 */
export function workFolderOf(metadata: Record<string, unknown> | undefined, projectId: string | undefined): IContextWorkFolder | undefined {
  const repository = metadata?.[REPOSITORY_METADATA_KEY]
  if (typeof repository !== 'string' || !projectId) return undefined
  const worktree = metadata?.[WORKTREE_METADATA_KEY]
  const projectDir = projectWorkspace(projectId)
  const folder = resolveWorkFolder(projectDir, repository, typeof worktree === 'string' ? worktree : undefined)
  return { ...folder, projectDir }
}

/**
 * 📁 A worktree que sumiu: se o repositório da conversa segue de pé e a worktree não está mais na lista dele, a conversa
 * passa para o checkout principal (a metadata viva vai ao banco no fim do turno). Outra falha (repositório apagado, `.git`
 * estranho) segue como erro, com o motivo (ver `Http.Error`).
 */
export function leaveGoneWorktree(record: { metadata?: Record<string, unknown> }, projectId: string | undefined): { agent: string; person: string } | undefined {
  const repository = record.metadata?.[REPOSITORY_METADATA_KEY]
  const worktree = record.metadata?.[WORKTREE_METADATA_KEY]
  if (typeof repository !== 'string' || typeof worktree !== 'string' || !projectId) return undefined
  const projectDir = projectWorkspace(projectId)
  let root: IContextWorkFolder | undefined
  try {
    resolveWorkFolder(projectDir, repository, worktree)
    return undefined
  } catch (error: unknown) {
    if (!(error instanceof WorkFolderError)) throw error
    try {
      root = { ...resolveWorkFolder(projectDir, repository), projectDir }
    } catch {
      return undefined
    }
    if (listWorktrees(root.repositoryDir!).some((entry) => entry.name === worktree || entry.branch === worktree)) return undefined
  }
  record.metadata = placedMetadata(record.metadata, repository, undefined)
  return {
    agent: gatewayNotice(
      `the worktree ${worktree} of ${repository} that this conversation worked in no longer exists (removed, probably after its work was merged). This conversation now works in the main checkout of ${repository}. Do not resume work meant for that branch here without checking; use switch_context to move to another worktree if needed.`,
    ),
    person: `A worktree ${worktree} de ${repository} não existe mais; a conversa segue no checkout principal de ${repository}.`,
  }
}

/** A falha que trocou o passo, como a pessoa lê no aviso do turno. */
const FAILURE_LABEL: Readonly<Record<TProviderFailure, string>> = {
  quota: 'Cota esgotada',
  rate_limit: 'Limite de uso',
  model: 'Modelo indisponível',
  overloaded: 'Provedor sobrecarregado',
  auth: 'Credencial recusada',
  other: 'Falha',
}

/** O aviso que entra no turno quando o cliente do modelo corta a chamada de delegação (ver o laço do `sendMessage`). */
const DELEGATION_CUT_NOTICE = gatewayNotice(
  'your talk call was cut off by the model client, but the conversation with the other agent CONTINUES in the gateway. Do not repeat the request: its reply arrives in this conversation as a message when it finishes. Meanwhile continue with what does not depend on it, or tell the person you are waiting.',
)

/** O resultado de ferramenta que o CLI inventa quando a chamada cai no meio ("The tool call was interrupted…"). */
function interruptedCall(event: IAgentEvent): boolean {
  const payload = event.payload as { result?: unknown; message?: unknown }
  const text = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload.result ?? '')
  return /tool call was interrupted|interrupted before a result|session ended before this call/i.test(text)
}
