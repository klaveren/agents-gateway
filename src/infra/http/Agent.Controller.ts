import { processRegistry } from '@infra/system/Process.Registry'
import { SEARCH_LIMIT, searchTurns } from '@domain/ConversationSearch.Policy'
import { LiveBrowser, liveBrowsers, MAX_INPUT_BATCH, TLiveBrowserInput } from '@infra/mcp/LiveBrowser.Adapter'
import { browserProfiles, IBrowserProfileOwner, PRINCIPAL_PROFILE, profileSlug } from '@infra/mcp/BrowserProfiles.Service'
import { PersonBrowsers } from '@infra/mcp/PersonBrowsers.Service'
import { NOTIFY_TOOL } from '@domain/models/PersonMessage.Model'
import { boardDecisionOf, type TBoardDecision } from '@application/BoardDecisionNotice.Service'
import { PersonMessageError, type PersonMessagesService } from '@application/PersonMessages.Service'
import type { ProjectConnectionService } from '@application/ProjectConnection.Service'
import { RemoteRequestError } from '@domain/ports/RemoteCatalog.Port'
import { applyPanelOp, emptyPanel, markAnswersDelivered, panelMarkdown, TPanelOp } from '@domain/models/ConversationPanel.Model'
import { AUDIT_ERROR_LOCAL, AUDIT_STATUS_LOCAL } from './Audit.Controller'
import type { UsageCapService } from '@application/UsageCap.Service'
import { usageCaps } from '@domain/Usage.Cap'
import { ERROR_KINDS, REFUSAL_STATUSES, type TRefusalOrigin } from '@domain/models/ErrorLog.Model'
import { maskText } from '@domain/Secret.Mask'
import type { ResourceSecretsService } from '@application/ResourceSecrets.Service'
import { IFallbackStep, IModelGroup, missingGroups, modelGroupIssues, NO_MODEL_GROUP, stepUnavailable, TStepUnavailable } from '@domain/Fallback.Policy'
import { agentFolderAccess, CAPABILITIES, hasTerminal, hasWatch, CAPABILITY_PREFIX, CAPABILITY_TOOLS, capability, capabilityRuns, toCapabilities } from '@domain/Capability.Catalog'
import { agentUnavailable, IAvailabilityFacts, TAgentUnavailable, targetUnavailable, UNAVAILABLE_LABEL } from '@domain/Agent.Availability'
import { clientMetadata } from '@domain/Session.Metadata'
import { metaPlaceholderKeys } from '@infra/sandbox/Egress.Proxy'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { ResumeSessionUseCase } from '@application/ResumeSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { aggregateTurn } from '@application/Turn.Aggregator'
import { AsyncResource } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { AgentCatalog } from '@application/Agent.Catalog'
import { ModelCatalogService } from '@application/ModelCatalog.Service'
import { agentIssues, IAgentRules, offers, targetFor } from '@domain/Agent.Policy'
import { CLI_ARG_PROTOCOLS } from '@domain/CliArgument.Policy'
import { projectAllows } from '@domain/ModelAccess.Policy'
import { NATIVE_TOOLS } from '@domain/Native.Tools'
import { dangerousToolsOf } from '@domain/Tool.Policy'
import { isSubscription } from '@domain/Subscription.Policy'
import { delegatesOf, delegationMaxDepth } from '@domain/models/Delegation.Model'
import { DEPRECATED_TOOLS, deprecatedCitedIn, deprecatedTool } from '@domain/Tool.Deprecations'
import type { IWatch } from '@domain/models/Watch.Model'
import { mcpServerKey, mcpServesProject } from '@domain/models/McpServer.Model'
import { compactAtPercent } from '@domain/Compaction.Policy'
import { loopLimits } from '@domain/Loop.Policy'
import { composeSystemPrompt, maxOutputTokens, maxToolTurns } from '@infra/adapters/support/Prompt.Helper'
import { ambientSection, IAmbient } from '@domain/Ambient.Policy'
import { estimateTokens } from '@domain/Token.Estimate'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { bashPolicy } from '@infra/tools/Bash.Guard'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { diagnosticsOn, IAgent, IAgentTarget, keepsBrowserLogin } from '@domain/models/Agent.Model'
import { AgentUnavailableError } from '@domain/errors/Domain.Error'
import { AgentNotFoundError } from '@domain/errors/Domain.Error'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { IConversationScope, toSharedConversation } from '@domain/models/Conversation.Model'
import { base64Bytes, IFileAttachment, IMessageInput } from '@domain/models/MessageInput.Model'
import { MODEL_PRICING, TModelPricing } from '@domain/models/Model.Pricing'
import { allowsCaller, audienceRolesInEffect, IAgentSettings, mergeSettings } from '@domain/models/Settings.Model'
import { LIMIT_BOUNDS, liveLimit, UNLIMITED } from '@domain/models/Limits.Model'
import { ICatalogEvents } from '@domain/ports/CatalogEvents.Port'
import { IConversationEvents, TConversationEvent } from '@domain/ports/ConversationEvents.Port'
import { ITurnLive } from '@domain/ports/TurnLive.Port'
import { IProviderDirectory } from '@domain/ports/ProviderRepository.Port'
import { IConversationRepository, ITurnWindow, turnWindow } from '@domain/ports/ConversationRepository.Port'
import { ISettingsRepository } from '@domain/ports/SettingsRepository.Port'
import { ISessionContextProvider } from '@domain/ports/SessionContextProvider.Port'
import { drain, DRAIN_RETRY_SECONDS, fromThisHostDirectly, refuseWhenDraining } from './Drain.State'
import { SessionBusyError, SessionNotFoundError } from '@domain/errors/Domain.Error'
import { IProjectCaller, ProjectsService } from '@application/Projects.Service'
import { agentFootprint } from '@application/Agent.Footprint'
import { caller as currentCaller } from '@infra/mcp/Caller.Identity'
import { GuidanceService } from '@application/Guidance.Service'
import { IDockerStatus } from '@infra/sandbox/Docker.Sandbox'
import { IProjectSandbox } from '@infra/sandbox/Project.Sandbox'
import { CALLBACK_METADATA_KEY, declaredMetadata, PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY, START_COMMIT_METADATA_KEY, WORKTREE_METADATA_KEY } from '@domain/Session.Metadata'
import { CHANGE_SCOPES, changesOf, fileDiff, headOf, TChangeScope } from '@infra/workspace/Git.Changes'
import { projectWorkspacePath } from '@infra/adapters/support/Subscription.Workspace'
import { currentBranch, IWorkFolder, listWorktrees, resolveWorkFolder, WorkFolderError } from '@infra/workspace/Work.Folder'

/** O checkout principal, na escolha de pasta do editor (não é nome válido de worktree). */
const MAIN_FOLDER = '@main'
import {
  copyRepositoryFile,
  deleteRepositoryFile,
  IFileAccess,
  listFolder,
  listRepositoryFiles,
  readRepositoryFile,
  renameRepositoryFile,
  RepositoryFileError,
  writeRepositoryFile,
} from '@infra/workspace/Repository.Files'
import type { ILintResult } from '@infra/tools/Editor.Lint'
import { ISearchQuery, replaceInRepository, searchRepository } from '@infra/workspace/Repository.Search'
import { scmBlame, scmCommit, scmDiff, scmHistory, scmStage, scmState, scmUnstage } from '@infra/workspace/Repository.Scm'
import { deliverCallback } from './Turn.Callbacks'
import { BUILDER_METADATA_KEY, builderKindOf, CORE_AGENT_IDS, IMPORT_METADATA_KEY } from '@domain/Builder.Agents'
import { IAgentProviderFacts, toAgentDetailDto, toAgentDto } from './Agent.Dto'
import { importIssueMatchSchema } from './Guidance.Controller'
import { assertNoAdkTemplateCollision } from '@infra/adapters/GoogleAgent.Adapter'
import { IConversationView, toConversationDto, toStatsDto, toTurnDto } from './Conversation.Dto'
import { metadataFilter, parsePageQuery } from './Monitor.Query'
import { IResolvedCaller, ownerOf, ownsSession, resolveCaller } from './Caller.Access'
import { checkAdminAccess } from './Caller.Admin'
import { ICallerProof } from './Caller.Proof'
import { audienceRules, envAudienceRoles, envDeniedRoles } from './Caller.Roles'
import { gatewayAbout } from './Gateway.About'
import { HttpError, toHttpFailure } from './Http.Error'
import { fail, ok } from './Http.Response'
import { administers, adminView, IAdminView, isConnectedProject, requireAnyAdmin, requireProjectAdmin, requireProjectsAdmin } from './Project.Access'
import { normalizeShares, reaches, sharedInto } from '@domain/Share.Policy'
import { parseBody, replyToOf, resolveOf } from './Request.Parser'
import {
  agentBodySchema,
  browserClearSchema,
  browserProfileSchema,
  createSessionSchema,
  renameConversationSchema,
  channelAckSchema,
  channelSchema,
  followTurnSchema,
  replyMessageSchema,
  sendMessageSchema,
  shareAgentSchema,
  shareConversationSchema,
  TAgentBody,
  updateSettingsSchema,
  reconfigureSessionSchema,
  projectModelGroupsSchema,
} from './Request.Schema'
import { toSessionDto } from './Session.Dto'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { normalizeTags } from '@domain/Tag.Policy'
import { FramePacer } from './Frame.Pacer'
import { SseStream } from './Sse.Stream'
import { NextFunction, Request, Response } from 'express'
import { viaAccessToken } from './Auth.Controller'
import { cameViaSessionCookie, viaSessionCookie } from './Session.Cookie'
import { localTerminalEnabled, localTerminals } from '@infra/terminal/Local.Terminal'
import { fromThisMachine } from './Drain.State'
import { PushError, type WebPushSender } from '@infra/push/WebPush.Sender'
import { z } from 'zod'
import type { IHostApprovals } from '@application/HostApprovals.Service'
import { ReplyMirror } from './Reply.Mirror'

/**
 * As tools LOCAIS que um agente PODE receber — o perímetro, decidido no deploy.
 *
 * ⛔ `LOCAL_TOOLS_ENABLED` (lista separada por vírgula) é o perímetro, e a tela não o amplia: tirar o
 * `run_bash` dali tira o `run_bash` do gateway, para qualquer agente criado ou editado. Sem a variável,
 * todas as locais.
 */
export function localToolPerimeter(all: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const declared = env.LOCAL_TOOLS_ENABLED?.split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  if (declared?.length) return all.filter((name) => declared.includes(name))
  return [...all]
}
const STARTED_AT = Date.now()

/** 🖥️ A resposta da pessoa a um pedido do agente de máquina. A senha só com `sudo`; o tamanho é o de uma senha. */
const hostApprovalSchema = z.object({ approve: z.boolean(), password: z.string().min(1).max(512).optional() })

export interface IAgentControllerDeps {
  /** O navegador que a pessoa abre pela tela; sem ele, o padrão (o Chromium do Playwright MCP ou do sistema). */
  personBrowsers?: PersonBrowsers
  /** Injetado, e não buscado no singleton da composição: é o que torna o controller testável sem rede. */
  catalog: ToolCatalog
  createSession: CreateSessionUseCase
  sendMessage: SendMessageUseCase
  cancelSession: CancelSessionUseCase
  reconfigureSession: ReconfigureSessionUseCase
  deleteSession: DeleteSessionUseCase
  getSession: GetSessionUseCase
  listSessions: ListSessionsUseCase
  /** Retoma a conversa gravada cuja sessão expirou ou caiu num reinício. Ausente = a sessão morta fica morta (404). */
  resumeSession?: ResumeSessionUseCase
  /**
   * A estratégia que prova a credencial. Ausente = prova desligada: a identidade é só afirmada, e
   * o que exige identidade PROVADA recusa (ver `resolveCaller`).
   */
  proof?: ICallerProof
  /**
   * As configurações de operação. O MESMO repositório que o provider escuta (ver `makeSettings`):
   * com duas instâncias, a tela salvaria numa e o provider leria a outra.
   */
  settings: ISettingsRepository
  /** Escreve o contexto que abre a conversa. Ausente = nenhum contexto. */
  sessionContext?: ISessionContextProvider
  /**
   * O MESMO repositório em que o `SendMessageUseCase` grava (ver `makeUsecases`): com dois, a tela
   * leria um arquivo e o turno seria gravado no outro.
   */
  conversations: IConversationRepository
  /** O teto de uso do mês (o mesmo do `SendMessageUseCase`): a tela Uso lê dele. */
  usageCap?: UsageCapService
  /** A tabela de preços ativa (de fábrica + `MODEL_PRICING_FILE`). Ausente = a de fábrica. */
  pricing?: TModelPricing
  /** Por onde chegam as mudanças nas conversas gravadas. Ausente = `/conversations/events` só mantém a conexão. */
  events?: IConversationEvents
  /** O que mudou no catálogo (ver `CatalogHistory.Service`): o mesmo stream avisa a tela (`catalog.changed`). */
  catalogEvents?: ICatalogEvents
  /** Os provedores sem cota agora (ver `Provider.Bench`), para a tela de configurações. */
  bench?: { list(): Array<{ provider: string; until: Date }> }
  /** O turno ao vivo (ver `Turn.Live`). Ausente = `/sessions/:id/live` só mantém a conexão. */
  live?: ITurnLive
  /** O agente foi apagado: o que é dele e mora fora do cadastro (os hooks) vai junto. */
  agentRemoved?: (agentId: string) => void
  /** Os projetos e quem é membro. Ausente = sem projetos (tudo como antes: um espaço só). */
  projects?: ProjectsService
  /** 💬 As mensagens dos agentes para as pessoas (a tela Mensagens). Ausente = sem a tela. */
  personMessages?: PersonMessagesService
  /** 🔌 Os projetos conectados: as mensagens que a origem mandou à conta que conectou entram na tela Mensagens (ver `ProjectConnectionService`). */
  connections?: Pick<ProjectConnectionService, 'remoteInbox' | 'findMessage' | 'readRemoteMessage' | 'archiveRemoteMessage' | 'setRemoteMessageStatus' | 'replyRemoteMessage'>
  /** 📱 O Web Push (o aviso de mensagem nova no aparelho). */
  push?: WebPushSender
  /** O cerco dos agentes de projeto, para a tela mostrar se funciona neste servidor. */
  sandbox?: IProjectSandbox
  /** O Docker responde aqui? (o MCP "Contêiner isolado" precisa dele). Ausente = não se informa. */
  docker?: () => Promise<IDockerStatus>
  /** As rules e os documentos — o que o ambiente põe no prompt (a guia Tamanho do agente pesa). Ausente = nada. */
  guidance?: GuidanceService
  /** As variáveis secretas dos recursos (ver `ResourceSecrets.Service`): o `/skill` e o `/command` as liberam na conversa. */
  secrets?: Pick<ResourceSecretsService, 'markLoaded' | 'ambientFor'>
  /** Os providers configurados — para o agente apontar para um que existe. Ausente = só os oficiais. */
  providers?: IProviderDirectory
  /** O catálogo de modelos: preços por provider, e os modelos que um agente pode oferecer. */
  models?: ModelCatalogService
  /** Os agentes do banco: o MESMO catálogo do provider (ver `makeAgents`). */
  agents: AgentCatalog
  /** O agente pode ser ativado neste repositório do projeto (permissão `repository`)? Ausente = sim. */
  repositoryAllowed?: (agentId: string, projectId: string, repository: string) => boolean
  /** O nome e o e-mail de uma conta da tela (o autor do commit feito pelo controle de versão). */
  accountOf?: (userId: string) => { name: string; email: string } | undefined
  /** O ESLint do repositório sobre um arquivo, no cerco das regras do agente da conversa (o editor da tela). */
  lintFile?: (input: {
    agentId?: string
    projectId: string
    sessionId: string
    folder: { dir: string; projectDir: string; repository?: string; worktree?: string; gitCommonDir?: string; worktreeGitDir?: string }
    path: string
  }) => Promise<ILintResult>
  /** A conversa foi apagada: o que roda por ela (os processos em segundo plano, as vigias) para. */
  sessionEnded?: (sessionId: string) => void
  /** As vigias das conversas (ver `Watch.Model`), para a tela. Ausente = a rota responde vazio. */
  watches?: { list(sessionId: string, limit?: number): IWatch[]; hasActive?(sessionId: string): boolean; stop(sessionId: string, id: string, reason?: string): IWatch | undefined }
  /** Os processos em segundo plano rodando numa conversa (ver `Background.Processes`). Ausente = nenhum. */
  processes?: (sessionId: string) => number
  /**
   * O segredo do aviso de fim de turno para este endereço: o do projeto da conversa (a conta `turn-callback`), senão o da
   * instalação (`TURN_CALLBACK_HOSTS`). Ausente, ou sem segredo = o endereço não serve.
   */
  callbackSecret?: (url: string, projectId?: string) => string | undefined
  /** ⛔ A máscara de segredos (`SecretMasker.text`) da mensagem das recusas de turno. Ausente = só as camadas de forma e de formato. */
  maskText?: (text: string) => string
  /** 🖥️ Os pedidos do agente de máquina para rodar fora do cerco (ver `HostApproval.Model`). Ausente = a rota responde vazio. */
  hostApprovals?: IHostApprovals
}

/**
 * O id do LINK público: 12 bytes aleatórios em base64url (16 caracteres, 96 bits), sem prefixo de
 * provider.
 *
 * ⚖️ Curto porque uma pessoa vê e cola; imprevisível porque É o segredo do link.
 */
function newShareId(): string {
  return randomBytes(12).toString('base64url')
}

/** Conversas vivas por conta (configurações, senão `SESSIONS_PER_OWNER`, padrão 50). Anônimos contam como uma conta só. */
function sessionsPerOwner(): number {
  return liveLimit('sessionsPerOwner') ?? (Number(process.env.SESSIONS_PER_OWNER) || 50)
}

/** Streams de eventos abertos por conta (configurações, senão `STREAMS_PER_OWNER`, padrão 20). */
function streamsPerOwner(): number {
  return liveLimit('streamsPerOwner') ?? (Number(process.env.STREAMS_PER_OWNER) || 20)
}

/** De quanto em quanto tempo um stream aberto confere de novo a credencial e o acesso de quem o abriu. */
export const STREAM_RECHECK_MS = 30_000

/**
 * ⛔ Quem pediu o stream já desistiu (a conexão fechou enquanto a credencial era conferida)? O `close` do `res` já
 * passou e não dispara de novo: abrir o stream agora prenderia a vaga da conta, as inscrições e o relógio do
 * heartbeat até o processo reiniciar.
 */
/** O evento de entrada do navegador, conferido campo a campo (nada além do que o CDP precisa). */
function parseBrowserInput(body: unknown): TLiveBrowserInput | undefined {
  const raw = (body ?? {}) as Record<string, unknown>
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const str = (value: unknown, max = 64) => (typeof value === 'string' && value.length <= max ? value : undefined)
  const x = num(raw.x)
  const y = num(raw.y)
  const modifiers = num(raw.modifiers)
  switch (raw.type) {
    case 'move':
      return x === undefined || y === undefined ? undefined : { type: 'move', x, y }
    case 'click': {
      const button = raw.button === 'right' || raw.button === 'middle' ? raw.button : 'left'
      const clickCount = Math.min(3, Math.max(1, num(raw.clickCount) ?? 1))
      return x === undefined || y === undefined ? undefined : { type: 'click', x, y, button, clickCount, modifiers, ...(raw.probe === true ? { probe: true } : {}) }
    }
    case 'wheel': {
      const deltaX = num(raw.deltaX) ?? 0
      const deltaY = num(raw.deltaY) ?? 0
      return x === undefined || y === undefined ? undefined : { type: 'wheel', x, y, deltaX, deltaY }
    }
    case 'text': {
      const text = str(raw.text, 10_000)
      return text ? { type: 'text', text } : undefined
    }
    case 'back':
    case 'forward':
    case 'reload':
      return { type: raw.type }
    case 'tab-select':
    case 'tab-close': {
      const targetId = str(raw.targetId, 128)
      return targetId ? { type: raw.type, targetId } : undefined
    }
    case 'tab-new':
      return { type: 'tab-new' }
    case 'navigate': {
      // ⛔ Só http(s): nada de `javascript:`, `file:` ou `chrome:` pela barra.
      const url = str(raw.url, 4000)?.trim()
      if (!url) return undefined
      const full = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`
      return /^https?:\/\//i.test(full) ? { type: 'navigate', url: full } : undefined
    }
    case 'key': {
      const key = str(raw.key)
      return key ? { type: 'key', key, code: str(raw.code), keyCode: num(raw.keyCode), text: str(raw.text, 4), modifiers } : undefined
    }
    default:
      return undefined
  }
}

function gaveUp(res: Response): boolean {
  return res.destroyed === true
}

/** Um stream aberto da caixa de entrada: de quem é, como escrever nele e a conversa que ele acompanha ao vivo (`followTurn`). */
interface IInboxStream {
  owner: string
  emit: (type: string, data: object) => void
  /** O controle de vazão da conexão (ver `SseStream.congested`): o vídeo do navegador espera ela andar. */
  flow?: IStreamFlow
  following?: string
  unfollow?: () => void
  /** Os canais ligados (`browser:<conversa>`, `terminal:<id>`): a conferência que vale para cada um e como parar. */
  channels: Map<string, { recheck: () => Promise<void>; stop: () => void; ack?: (seq: number) => void }>
}

/** 🚦 A vazão de uma conexão SSE: atrasada agora? E o aviso de quando andar. */
interface IStreamFlow {
  congested: () => boolean
  onDrain: (fn: () => void) => void
}

/** O teto de canais ligados num stream da caixa de entrada. */
const MAX_CHANNELS = 8

/** Um turno assíncrono rodando: o que já saiu, para o `GET` do estado. */
interface ILiveTurn {
  turn: number
  startedAt: number
  text: string
  tools: string[]
}

/** Para onde vai o aviso de fim do turno, e o que ele leva da conversa (ver `Turn.Callbacks`). */
interface ITurnCallbackTarget {
  url: string
  agentId: string
  metadata: Record<string, unknown>
  /** O projeto da conversa: o segredo do endereço sai dele (ver `callbackSecret`). */
  project?: string
}

/** O recorte do monitor (ver `IConversationScope`): nenhum para quem administra tudo (sem papéis registrados). */
function scopeOfView(view: IAdminView): { scope?: IConversationScope } {
  return view.projects === 'all' ? {} : { scope: { projects: [...view.projects], unscoped: view.gateway } }
}

/** O projeto carimbado pelo servidor na conversa (`metadata.project`); sem ele, a conversa é do escopo global. */
function projectKeyOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const project = metadata?.[PROJECT_METADATA_KEY]
  return typeof project === 'string' && project ? project : undefined
}

/**
 * ⛔ Delegar só para quem pode abrir conversa agora; um alvo inativo devolvia erro ao modelo-pai.
 * ⚖️ Os construtores do core (`builder-*`) valem sempre: rodam no modelo do construtor ou no do Atlas, e o Atlas sem
 * modelo ativo travava o próprio salvamento (para trocar o modelo, delegava a quem dependia do modelo velho — e que, sem
 * modelo que rode, nem existe).
 */
export function delegable(id: string, agents: Pick<AgentCatalog, 'get' | 'isRunnable'>): boolean {
  // O construtor nem existe sem modelo que rode (ver `coreAgents`): vale pelo id.
  if (CORE_AGENT_IDS.includes(id)) return true
  const target = agents.get(id)
  return !!target && agents.isRunnable(target)
}

/** Quantas conversas por pedido de `GET /conversations/activity` (a página da lista). */
const ACTIVITY_MAX_IDS = 100

export class AgentController {
  /** Os turnos assíncronos rodando (por conversa) e o resultado do último de cada uma, até o gravado chegar. */
  private readonly liveTurns = new Map<string, ILiveTurn>()
  private readonly finishedTurns = new Map<string, Record<string, unknown> & { turn: number }>()
  /** A resposta pela caixa com a conversa rodando: uma espera por conversa, o mesmo turno uma vez só (ver `ReplyMirror`). */
  private replyMirrorOwn?: ReplyMirror
  private get replyMirror(): ReplyMirror | undefined {
    const events = this.usecases.events
    if (!events) return undefined
    return (this.replyMirrorOwn ??= new ReplyMirror({
      events,
      lastTurn: async (conversationId) => {
        const last = (await this.usecases.conversations.listTurns(conversationId)).at(-1)
        return last ? { index: last.index, text: last.text, notified: (last.toolCalls ?? []).some((call) => call.tool === NOTIFY_TOOL) } : undefined
      },
      mirror: (conversationId, agentId, text, options) => this.usecases.personMessages?.mirror(conversationId, agentId, text, options?.level ?? 'info', options?.replyTo),
      answered: (conversationId, requestId) => this.usecases.personMessages?.answeredAfterReply(conversationId, requestId) ?? true,
    }))
  }

  constructor(private readonly usecases: IAgentControllerDeps) {
    this.health = this.health.bind(this)
    this.about = this.about.bind(this)
    this.drain = this.drain.bind(this)
    this.getAgents = this.getAgents.bind(this)
    this.getAgentTools = this.getAgentTools.bind(this)
    this.getAgentFootprint = this.getAgentFootprint.bind(this)
    this.getAgentSystemPrompt = this.getAgentSystemPrompt.bind(this)
    this.getAgentCommands = this.getAgentCommands.bind(this)
    this.getTools = this.getTools.bind(this)
    this.getDeprecatedTools = this.getDeprecatedTools.bind(this)
    this.createSession = this.createSession.bind(this)
    this.listSessions = this.listSessions.bind(this)
    this.getSession = this.getSession.bind(this)
    this.deleteSession = this.deleteSession.bind(this)
    this.sendMessage = this.sendMessage.bind(this)
    this.startTurn = this.startTurn.bind(this)
    this.turnStatus = this.turnStatus.bind(this)
    this.changes = this.changes.bind(this)
    this.cancelSession = this.cancelSession.bind(this)
    this.reconfigureSession = this.reconfigureSession.bind(this)
    this.compactSession = this.compactSession.bind(this)
    this.guardCaller = this.guardCaller.bind(this)
    this.availability = this.availability.bind(this)
    this.getSettings = this.getSettings.bind(this)
    this.getModelGroups = this.getModelGroups.bind(this)
    this.getProjectModelGroups = this.getProjectModelGroups.bind(this)
    this.setProjectModelGroups = this.setProjectModelGroups.bind(this)
    this.updateSettings = this.updateSettings.bind(this)
    this.listConversations = this.listConversations.bind(this)
    this.conversationStats = this.conversationStats.bind(this)
    this.getConversationTurns = this.getConversationTurns.bind(this)
    this.searchConversation = this.searchConversation.bind(this)
    this.browserClear = this.browserClear.bind(this)
    this.browserProfilesOfAgent = this.browserProfilesOfAgent.bind(this)
    this.browserProfilesOfSession = this.browserProfilesOfSession.bind(this)
    this.deleteBrowserProfile = this.deleteBrowserProfile.bind(this)
    this.editorFolders = this.editorFolders.bind(this)
    this.setBrowserProfile = this.setBrowserProfile.bind(this)
    this.getConversationTodos = this.getConversationTodos.bind(this)
    this.listWatches = this.listWatches.bind(this)
    this.listHostApprovals = this.listHostApprovals.bind(this)
    this.answerHostApproval = this.answerHostApproval.bind(this)
    this.stopWatch = this.stopWatch.bind(this)
    this.shareConversation = this.shareConversation.bind(this)
    this.deleteConversation = this.deleteConversation.bind(this)
    this.archiveConversation = this.archiveConversation.bind(this)
    this.listMessages = this.listMessages.bind(this)
    this.messageThread = this.messageThread.bind(this)
    this.readMessages = this.readMessages.bind(this)
    this.archiveMessages = this.archiveMessages.bind(this)
    this.pushKey = this.pushKey.bind(this)
    this.pushSubscribe = this.pushSubscribe.bind(this)
    this.pushUnsubscribe = this.pushUnsubscribe.bind(this)
    this.pushConfig = this.pushConfig.bind(this)
    this.updatePushConfig = this.updatePushConfig.bind(this)
    this.rotatePushKeys = this.rotatePushKeys.bind(this)
    this.replyMessage = this.replyMessage.bind(this)
    this.replyAs = this.replyAs.bind(this)
    this.setMessageStatus = this.setMessageStatus.bind(this)
    this.listInboxGrants = this.listInboxGrants.bind(this)
    this.grantInbox = this.grantInbox.bind(this)
    this.revokeInbox = this.revokeInbox.bind(this)
    this.conversationActivity = this.conversationActivity.bind(this)
    this.renameConversation = this.renameConversation.bind(this)
    this.listErrors = this.listErrors.bind(this)
    this.listProcesses = this.listProcesses.bind(this)
    this.getConversationPanel = this.getConversationPanel.bind(this)
    this.updateConversationPanel = this.updateConversationPanel.bind(this)
    this.listConversationFiles = this.listConversationFiles.bind(this)
    this.downloadConversationFile = this.downloadConversationFile.bind(this)
    this.viewConversationFile = this.viewConversationFile.bind(this)
    this.getSharedConversation = this.getSharedConversation.bind(this)
    this.conversationEvents = this.conversationEvents.bind(this)
    this.sessionLive = this.sessionLive.bind(this)
    this.sessionBrowser = this.sessionBrowser.bind(this)
    this.files = this.files.bind(this)
    this.filesFolder = this.filesFolder.bind(this)
    this.terminalStatus = this.terminalStatus.bind(this)
    this.terminalOpen = this.terminalOpen.bind(this)
    this.terminalStream = this.terminalStream.bind(this)
    this.terminalAction = this.terminalAction.bind(this)
    this.scm = this.scm.bind(this)
    this.scmDiff = this.scmDiff.bind(this)
    this.scmBlame = this.scmBlame.bind(this)
    this.scmHistory = this.scmHistory.bind(this)
    this.search = this.search.bind(this)
    this.searchReplace = this.searchReplace.bind(this)
    this.lint = this.lint.bind(this)
    this.scmAction = this.scmAction.bind(this)
    this.saveFile = this.saveFile.bind(this)
    this.renameFile = this.renameFile.bind(this)
    this.deleteFile = this.deleteFile.bind(this)
    this.browserViewport = this.browserViewport.bind(this)
    this.browserInput = this.browserInput.bind(this)
    this.browserInspect = this.browserInspect.bind(this)
    this.browserOpen = this.browserOpen.bind(this)
    this.browserClose = this.browserClose.bind(this)
    this.followTurn = this.followTurn.bind(this)
    this.eventChannel = this.eventChannel.bind(this)
    this.channelAck = this.channelAck.bind(this)
    this.getAgent = this.getAgent.bind(this)
    this.createAgent = this.createAgent.bind(this)
    this.updateAgent = this.updateAgent.bind(this)
    this.deleteAgent = this.deleteAgent.bind(this)
    this.resolveAgentImportIssue = this.resolveAgentImportIssue.bind(this)
    this.shareAgent = this.shareAgent.bind(this)
    this.agents = usecases.agents
  }

  private readonly agents: AgentCatalog
  /** Streams de eventos abertos por conta (ver `conversationEvents`). */
  private readonly openStreams = new Map<string, number>()
  /** Conversas que estão NASCENDO agora, por conta: contam no teto antes de entrar na lista (ver `createSession`). */
  private readonly openingSessions = new Map<string, number>()
  /** Os streams da caixa de entrada abertos agora, pelo id que cada um recebeu ao conectar (ver `followTurn`). */
  private readonly inboxStreams = new Map<string, IInboxStream>()

  /** O repositório das conversas — o mesmo do `SendMessageUseCase`; o uso (`UsageController`) lê dele. */
  get conversations(): IConversationRepository {
    return this.usecases.conversations
  }

  /** O teto de uso do mês — o mesmo que trava o turno; o `UsageController` mostra o consumo contra ele. */
  get usageCap(): UsageCapService | undefined {
    return this.usecases.usageCap
  }

  async health(req: Request, res: Response) {
    await this.respond(res, async () => {
      // ⚖️ Do PRÓPRIO servidor (o deploy, antes de reiniciar): quantos turnos estão rodando. O deploy espera zerar — uma
      // conversa nunca é cortada por um reinício.
      if (fromThisHostDirectly(req)) {
        const running = (await this.usecases.listSessions.execute()).filter((session) => session.status === 'running').length
        if (req.query.turns !== undefined) return { status: 'ok', running, draining: drain.active() }
      }
      // ⛔ Rota pública e BARATA: sem reconectar MCP (cada chamada abria conexão com todos os servidores
      // — amplificação de graça para quem martelar) e sem contagens. O detalhe é só para admin.
      if (!(await checkAdminAccess(this.usecases.proof)).allowed) return { status: 'ok' }

      void this.usecases.catalog.mcp.connectAll()
      const servers = this.usecases.catalog.mcp.status().filter((server) => server.enabled)
      return {
        status: 'ok',
        uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
        mcp: { connected: servers.some((server) => server.connected), servers: servers.length },
        sessions: (await this.usecases.listSessions.execute()).length,
      }
    })
  }

  /** A versão e o build que estão rodando (o "Sobre" da tela). Para quem está logado: o `/health` público não conta nada disso. */
  async about(_req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireCaller()
      return gatewayAbout()
    })
  }

  /**
   * ⚖️ O DRENO do deploy (`POST /health/drain`; o corpo `{ "on": true }` liga e `{ "on": false }` desliga): com ele ligado,
   * turno novo é 503 `draining` e os em andamento seguem. ⛔ Só do PRÓPRIO servidor, sem proxy nem navegador no meio
   * (`fromThisHostDirectly`), e sem credencial nova: quem fala com a porta a partir da máquina já é dono dela. De outro
   * lugar: 404. ⛔ O `on` é obrigatório: um POST vazio (o único que um formulário ou um `no-cors` consegue mandar) não liga nada.
   */
  async drain(req: Request, res: Response) {
    if (!fromThisHostDirectly(req)) return void res.status(404).json(fail('Not found', 'not_found'))
    const on = (req.body as { on?: unknown } | undefined)?.on
    if (typeof on !== 'boolean') return void res.status(422).json(fail('Request body is invalid', 'validation_error', [{ field: 'on', message: 'true or false' }]))
    drain.set(on)
    res.json(ok({ draining: drain.active() }))
  }

  /**
   * Portão das rotas que não são do controller (o `openapi.json`): mesma regra de identidade, como
   * middleware. Recusa com 401 pelo handler de erro do servidor.
   */
  /** A prova de quem chama, para o servidor decidir o teto do corpo antes de lê-lo (ver `AuthController.provenBeforeBody`). */
  get callerProof(): ICallerProof | undefined {
    return this.usecases.proof
  }

  async guardCaller(_req: Request, _res: Response, next: NextFunction) {
    try {
      if (!(await resolveCaller(this.usecases.proof))) throw unauthorized()
      next()
    } catch (error: unknown) {
      next(error)
    }
  }

  /**
   * ⛔ SÓ O QUE ESTÁ ATIVO para quem não administra: agente com provider desligado, sem modelo, sem chave
   * ou que exige admin não aparece — antes aparecia, e falhava só ao abrir a conversa. O admin vê todos,
   * cada inativo com o motivo (`unavailable`), para saber o que ligar.
   */
  async getAgents(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const view = await adminView(this.usecases.proof)
      const caller = this.callerOf(resolved)
      const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      if (project) this.requireProject(caller, project)
      return (
        this.agents
          .entries()
          // ⛔ Com `?project`, os dele e os globais. Sem, tudo o que a pessoa pode usar (os globais e os dos projetos dela).
          .filter((entry) => this.agentVisible(entry.agent, caller, project))
          // ⚖️ Administra ESTE agente: o admin do projeto dele (o global, o do gateway) — não mais "é admin de algo".
          // ⛔ O compartilhado com o projeto pedido: quem o recebe só CONVERSA (nunca administra, nem o admin do projeto que recebe).
          .map((entry) => ({ entry, admin: !!view && administers(view, entry.agent.projectId), unavailable: undefined as TAgentUnavailable | undefined }))
          .map((item) => ({ ...item, unavailable: this.unavailableOf(item.entry.agent, item.admin) }))
          .filter(({ admin, unavailable }) => admin || !unavailable)
          .map(({ entry, admin, unavailable }) => ({
            // ⛔ Quem não administra só vê os providers que rodam para ele: um desligado não é escolha.
            ...this.connectedTools(this.listedAgent(entry.agent, admin)),
            // ⚖️ Só a origem vê com quem o agente é compartilhado; quem recebe vê de onde ele veio (somente leitura).
            ...(admin && entry.agent.sharedWith?.length ? { sharedWith: entry.agent.sharedWith } : {}),
            ...(project && sharedInto(entry.agent, project) ? { sharedFrom: entry.agent.projectId } : {}),
            // Só quem administra vê que há problema da importação (a tela marca a lista); o texto vem no detalhe.
            ...(admin && entry.agent.importIssues?.length ? { importIssueCount: entry.agent.importIssues.length } : {}),
            // O grupo de modelos, para a tela dos grupos contar quem usa cada um sem abrir agente por agente.
            ...(admin && entry.agent.modelGroup ? { modelGroup: entry.agent.modelGroup } : {}),
            ...(unavailable ? { unavailable: { reason: unavailable, label: UNAVAILABLE_LABEL[unavailable] } } : {}),
          }))
      )
    })
  }

  /** O que as configurações novas apontam e não está ativo: agente, modelo do agente, classificador. */
  private async settingsIssues(body: {
    agentId?: string | null
    provider?: string | null
    model?: string | null
    classifierModel?: string | null
    classifierProvider?: string | null
    suggestProvider?: string | null
    suggestModel?: string | null
    imageProvider?: string | null
    imageModel?: string | null
    speechProvider?: string | null
    speechModel?: string | null
    builderProvider?: string | null
    builderModel?: string | null
    modelGroups?: IModelGroup[] | null
    defaultModelGroup?: string | null
    defaultModel?: IFallbackStep | null
  }) {
    const issues: Array<{ field: string; message: string }> = []
    const current = await this.usecases.settings.read()
    // Os grupos: bem formados e só com provedor que existe. O padrão tem de ser um deles; o grupo que um agente usa não sai.
    const groups = body.modelGroups === undefined ? (current.modelGroups ?? []) : (body.modelGroups ?? [])
    // ⛔ Cada passo de uma sequência que MUDOU é um modelo HABILITADO de um provedor LIGADO. As que não mudaram passam: já saíram
    // limpas pela retirada automática, e quem edita outra coisa nas configurações não pode ficar preso numa sequência velha.
    const stored = current.modelGroups ?? []
    const shape = (group: IModelGroup | undefined) =>
      JSON.stringify(
        group && [group.id, group.name, group.description ?? null, group.steps.map((step) => [step.provider, step.model]), group.switchOn ?? null, group.cooldownMinutes ?? null],
      )
    const changed = (group: IModelGroup) => shape(stored.find((item) => item.id === group.id)) !== shape(group)
    const providers = this.usecases.providers
    const models = this.usecases.models
    issues.push(
      ...modelGroupIssues(groups, providers ? (provider) => !!providers.get(provider) : undefined, (step, group) => {
        if (!changed(group)) return undefined
        if (providers && !providers.get(step.provider)?.enabled) return 'provider is disabled'
        if (models && !models.isEnabled(step.provider, step.model)) return 'model is not enabled in the catalog'
        return undefined
      }),
    )
    const defaultGroup = body.defaultModelGroup === undefined ? current.defaultModelGroup : body.defaultModelGroup || undefined
    if (defaultGroup && !groups.some((group) => group.id === defaultGroup)) issues.push({ field: 'defaultModelGroup', message: `unknown model group: ${defaultGroup}` })
    // 🎯 O modelo padrão do gateway: um modelo habilitado de um provedor ligado (só confere quando muda).
    if (body.defaultModel) {
      const { provider, model } = body.defaultModel
      if (providers && !providers.get(provider)) issues.push({ field: 'defaultModel', message: `unknown provider: ${provider}` })
      else if (providers && !providers.get(provider)?.enabled) issues.push({ field: 'defaultModel', message: `${provider}/${model}: provider is disabled` })
      else if (models && !models.isEnabled(provider, model)) issues.push({ field: 'defaultModel', message: `${provider}/${model}: model is not enabled in the catalog` })
    }
    for (const agent of this.agents.list())
      if (
        agent.modelGroup &&
        agent.modelGroup !== NO_MODEL_GROUP &&
        // 🔌 No conectado o grupo é só o nome da origem: o que falta aqui é alerta, não trava.
        !isConnectedProject(agent.projectId) &&
        !groups.some((group) => group.id === agent.modelGroup) &&
        // 🔁 O grupo do PROJETO do agente não depende dos do gateway.
        !(agent.projectId && this.projectModels(agent.projectId)?.modelGroups?.some((group) => group.id === agent.modelGroup))
      )
        issues.push({ field: 'modelGroups', message: `${agent.modelGroup} is used by agent ${agent.id}` })
    const agentId = body.agentId === undefined ? current.agentId : body.agentId || undefined
    const agent = agentId ? this.agents.get(agentId) : this.agents.fallback()
    if (body.agentId && agent && !this.agents.isRunnable(agent))
      issues.push({ field: 'agentId', message: `${agent.id} is not available (${UNAVAILABLE_LABEL[this.unavailableOf(agent, true) ?? 'no_model']})` })
    const provider = body.provider === undefined ? current.provider : body.provider || undefined
    if (body.provider && agent && !agent.providers.some((target) => target.provider === body.provider))
      issues.push({ field: 'provider', message: `${agent.id} does not run on ${body.provider}` })
    if (body.model && agent && !(provider ? offers(agent, provider, body.model) : agent.providers.some((target) => target.models.includes(body.model!))))
      issues.push({ field: 'model', message: `${body.model} is not an enabled model of ${agent.id}${provider ? ` on ${provider}` : ''}` })

    const classifierProvider = body.classifierProvider === undefined ? current.classifierProvider : body.classifierProvider || undefined
    const classifierModel = body.classifierModel === undefined ? current.classifierModel : body.classifierModel || undefined
    const classifier = body.classifierProvider ? this.usecases.providers?.connection(body.classifierProvider) : undefined
    if (body.classifierProvider && !classifier) issues.push({ field: 'classifierProvider', message: `${body.classifierProvider} is disabled or does not exist` })
    // O classificador fala o SDK plano com chave de API: assinatura não serve, e sem chave nada classifica.
    else if (classifier && isSubscription(classifier.protocol))
      issues.push({ field: 'classifierProvider', message: `${classifier.providerId} is a subscription: the classifier needs an API key` })
    else if (classifier && !classifier.key) issues.push({ field: 'classifierProvider', message: `${classifier.providerId} has no API key` })
    if (
      (body.classifierModel || body.classifierProvider) &&
      classifierProvider &&
      classifierModel &&
      this.usecases.models &&
      !this.usecases.models.isEnabled(classifierProvider, classifierModel)
    ) {
      issues.push({ field: 'classifierModel', message: `${classifierModel} is not enabled in ${classifierProvider}` })
    }

    // A sugestão de próximo passo: os dois juntos (ou nenhum = sem sugestão), com chave de API, como o classificador.
    const suggestProvider = body.suggestProvider === undefined ? current.suggestProvider : body.suggestProvider || undefined
    const suggestModel = body.suggestModel === undefined ? current.suggestModel : body.suggestModel || undefined
    if (body.suggestProvider !== undefined || body.suggestModel !== undefined) {
      const suggester = suggestProvider ? this.usecases.providers?.connection(suggestProvider) : undefined
      if (!!suggestProvider !== !!suggestModel) issues.push({ field: 'suggestModel', message: 'choose the provider and the model together (or neither: no suggestion)' })
      else if (suggestProvider && this.usecases.providers && !suggester) issues.push({ field: 'suggestProvider', message: `${suggestProvider} is disabled or does not exist` })
      else if (suggester && isSubscription(suggester.protocol))
        issues.push({ field: 'suggestProvider', message: `${suggester.providerId} is a subscription: the suggestion needs an API key` })
      else if (suggester && !suggester.key) issues.push({ field: 'suggestProvider', message: `${suggester.providerId} has no API key` })
      else if (suggestProvider && suggestModel && this.usecases.models && !this.usecases.models.isEnabled(suggestProvider, suggestModel))
        issues.push({ field: 'suggestModel', message: `${suggestModel} is not enabled in ${suggestProvider}` })
    }

    // 🖼️ O modelo de imagem: os dois juntos (ou nenhum = sem imagem), provider OpenAI ou Google com chave e modelo ativado.
    const imageProvider = body.imageProvider === undefined ? current.imageProvider : body.imageProvider || undefined
    const imageModel = body.imageModel === undefined ? current.imageModel : body.imageModel || undefined
    if (body.imageProvider !== undefined || body.imageModel !== undefined) {
      const image = imageProvider ? this.usecases.providers?.connection(imageProvider) : undefined
      if (!!imageProvider !== !!imageModel) issues.push({ field: 'imageModel', message: 'choose the provider and the model together (or neither: no images)' })
      else if (imageProvider && this.usecases.providers && !image) issues.push({ field: 'imageProvider', message: `${imageProvider} is disabled or does not exist` })
      else if (image && image.protocol !== EProvider.OPENAI && image.protocol !== EProvider.GOOGLE)
        issues.push({ field: 'imageProvider', message: `${image.providerId} does not generate images here: use an OpenAI or Google provider (API key)` })
      else if (image && !image.key) issues.push({ field: 'imageProvider', message: `${image.providerId} has no API key` })
      else if (imageProvider && imageModel && this.usecases.models && !this.usecases.models.isEnabled(imageProvider, imageModel))
        issues.push({ field: 'imageModel', message: `${imageModel} is not enabled in ${imageProvider}` })
    }

    // 🔊 A voz: os dois juntos (ou nenhum = sem voz), provider OpenAI com chave. O modelo é texto livre: os de voz não estão no catálogo.
    const speechProvider = body.speechProvider === undefined ? current.speechProvider : body.speechProvider || undefined
    const speechModel = body.speechModel === undefined ? current.speechModel : body.speechModel || undefined
    if (body.speechProvider !== undefined || body.speechModel !== undefined) {
      const speech = speechProvider ? this.usecases.providers?.connection(speechProvider) : undefined
      if (!!speechProvider !== !!speechModel) issues.push({ field: 'speechModel', message: 'choose the provider and the model together (or neither: no voice)' })
      else if (speechProvider && this.usecases.providers && !speech) issues.push({ field: 'speechProvider', message: `${speechProvider} is disabled or does not exist` })
      else if (speech && speech.protocol !== EProvider.OPENAI)
        issues.push({ field: 'speechProvider', message: `${speech.providerId} does not speak here: use an OpenAI-protocol provider (API key)` })
      else if (speech && !speech.key) issues.push({ field: 'speechProvider', message: `${speech.providerId} has no API key` })
    }

    // O construtor: os dois juntos, provider ligado e modelo ativado nele (ou nenhum dos dois = o do Atlas).
    const builderProvider = body.builderProvider === undefined ? current.builderProvider : body.builderProvider || undefined
    const builderModel = body.builderModel === undefined ? current.builderModel : body.builderModel || undefined
    if (body.builderProvider !== undefined || body.builderModel !== undefined) {
      if (!!builderProvider !== !!builderModel) issues.push({ field: 'builderModel', message: 'choose the provider and the model together (or neither: the ones of Atlas)' })
      else if (builderProvider && builderModel) {
        if (this.usecases.providers && !this.usecases.providers.get(builderProvider)?.enabled)
          issues.push({ field: 'builderProvider', message: `${builderProvider} is disabled or does not exist` })
        else if (this.usecases.models && !this.usecases.models.isEnabled(builderProvider, builderModel))
          issues.push({ field: 'builderModel', message: `${builderModel} is not enabled in ${builderProvider}` })
      }
    }
    return issues
  }

  /**
   * O projeto da conversa — ⛔ escrito SÓ pelo servidor. Agente de projeto: o dele, e quem não pode usar o
   * projeto recebe 404 como de agente inexistente. Agente global: o do corpo (o seletor da tela), se a
   * pessoa puder usá-lo.
   */
  private async sessionProject(caller: IProjectCaller, agentId: string | undefined, requested: string | undefined): Promise<string | undefined> {
    if (!this.usecases.projects) return undefined
    const agent = this.sessionAgent(agentId, (await this.usecases.settings.read()).agentId)
    if (agent?.projectId) {
      // ⛔ Agente COMPARTILHADO com o projeto pedido: a conversa é do projeto que recebe (a pasta, as regras e as contas dele),
      // para quem o usa. Quem não usa o projeto cai na regra de sempre (o projeto do agente, se for membro dele).
      if (requested && sharedInto(agent, requested) && this.usecases.projects.canUse(caller, requested)) return requested
      if (!this.usecases.projects.canUse(caller, agent.projectId)) throw new AgentNotFoundError(agent.id)
      return agent.projectId
    }
    if (!requested) return undefined
    this.requireProject(caller, requested)
    return requested
  }

  /**
   * ⛔ O repositório e a worktree da conversa, conferidos no servidor: só numa conversa de projeto, com a permissão
   * `repository` do agente, e a pasta resolvida dentro do projeto (ver `Work.Folder`). Ausentes = a pasta de sempre.
   */
  private async workPlace(agentId: string | undefined, project: string | undefined, repository?: string, worktree?: string): Promise<IWorkFolder | undefined> {
    if (!repository && !worktree) return undefined
    const invalid = (field: string, message: string) => new HttpError(422, 'validation_error', 'Request body is invalid', [{ field, message }])
    if (!project || !this.usecases.projects) throw invalid('repository', 'only in a project conversation')
    const configured = agentId || (await this.usecases.settings.read()).agentId || this.agents.fallback()?.id
    if (repository && configured && this.usecases.repositoryAllowed && !this.usecases.repositoryAllowed(configured, project, repository))
      throw invalid('repository', `the agent has no permission for repository ${repository}`)
    try {
      return resolveWorkFolder(this.usecases.projects.folderOf(project), repository, worktree)
    } catch (error: unknown) {
      if (error instanceof WorkFolderError) throw invalid(error.message.split(':')[0], error.message)
      throw error
    }
  }

  /** Onde a conversa trabalha, para a tela: o repositório, a worktree e o branch de agora. Pasta que sumiu: sem branch. */
  private placeOf(metadata: Record<string, unknown> | undefined): { repository: string; worktree?: string; branch?: string } | undefined {
    const repository = metadata?.[REPOSITORY_METADATA_KEY]
    const projectId = metadata?.[PROJECT_METADATA_KEY]
    if (typeof repository !== 'string' || typeof projectId !== 'string' || !this.usecases.projects?.exists(projectId)) return undefined
    const worktree = typeof metadata?.[WORKTREE_METADATA_KEY] === 'string' ? (metadata[WORKTREE_METADATA_KEY] as string) : undefined
    try {
      const branch = currentBranch(resolveWorkFolder(this.usecases.projects.folderOf(projectId), repository, worktree))
      return { repository, ...(worktree ? { worktree } : {}), ...(branch ? { branch } : {}) }
    } catch {
      return { repository, ...(worktree ? { worktree } : {}) }
    }
  }

  /** O agente da conversa nova: o do corpo, senão o das configurações, senão o padrão do registro. */
  private sessionAgent(agentId: string | undefined, defaultId?: string): IAgent | undefined {
    const configured = agentId || defaultId
    return configured ? this.agents.get(configured) : this.agents.fallback()
  }

  /** Quem pergunta, para as regras de membro. ⛔ O passe do admin acabou: `canUse` só conhece o membro (ver `Project.Access`). */
  private callerOf(resolved: IResolvedCaller): IProjectCaller {
    return { userId: resolved.identity?.id, admin: false }
  }

  /**
   * ⛔ O admin do AGENTE: o do projeto dele; o global, o do gateway; que não existe, passa pelo gateway (o serviço dá o
   * 404 de sempre). `alsoProject`: o projeto pedido na tela (`?project=`) para ler um agente global dentro de um
   * projeto — o gateway não lê dado de projeto que não administra, então os DOIS escopos.
   */
  private requireAgentAdmin(agentId: string, operation: string, alsoProject?: string): Promise<string> {
    const projectId = this.agents.get(agentId)?.projectId ?? null
    // ⚠️ `null`, nunca `undefined`, na lista: `requireProjectsAdmin` acha o escopo negado com `find` e confunde `undefined` com "nenhum".
    return requireProjectsAdmin(this.usecases.proof, projectId || !alsoProject || !this.usecases.projects?.exists(alsoProject) ? [projectId] : [projectId, alsoProject], operation)
  }

  /** ⛔ Agente só de admin (`adminOnly`): os comandos e as ferramentas dele só para quem o administra (a mesma regra de abrir conversa). */
  private async opensAdminOnly(agent: IAgent): Promise<boolean> {
    if (!agent.adminOnly) return true
    const view = await adminView(this.usecases.proof)
    return !!view && administers(view, agent.projectId)
  }

  /** O agente aparece para esta pessoa (neste projeto, se pedido)? O global aparece em todos. */
  private agentVisible(agent: IAgent, caller: IProjectCaller, project?: string): boolean {
    if (!agent.projectId) return true
    // ⛔ Com `?project`, os dele e os que outro projeto compartilhou com ele (a lista já exigiu que a pessoa o use).
    if (project) return agent.projectId === project || !!agent.sharedWith?.includes(project)
    return !this.usecases.projects || this.usecases.projects.canUse(caller, agent.projectId)
  }

  /**
   * ⛔ O agente atende esta pessoa neste projeto? O dele (membro), ou compartilhado com o projeto pedido que ela usa. O que
   * não passa responde como inexistente.
   */
  private agentReachable(agent: IAgent, caller: IProjectCaller, requested?: string): boolean {
    if (this.agentVisible(agent, caller)) return true
    return !!requested && sharedInto(agent, requested) && !!this.usecases.projects?.canUse(caller, requested)
  }

  /** ⛔ Projeto que a pessoa não pode usar responde como inexistente (404): a lista diz que projetos existem. */
  private requireProject(caller: IProjectCaller, projectId: string): void {
    if (this.usecases.projects && !this.usecases.projects.canUse(caller, projectId)) throw new HttpError(404, 'not_found', `Project not found: ${projectId}`)
  }

  /** O projeto do agente existe e as delegações dele ficam no mesmo projeto (ou vão a um global). */
  projectIssues(agent: IAgent): Array<{ field: string; message: string }> {
    const issues: Array<{ field: string; message: string }> = []
    if (agent.projectId && this.usecases.projects && !this.usecases.projects.exists(agent.projectId))
      issues.push({ field: 'projectId', message: `no such project: ${agent.projectId}` })
    // ⛔ No projeto, nada de sandbox `full`: o Codex e o Antigravity rodariam soltos, fora da pasta do projeto.
    if (agent.projectId)
      for (const target of agent.providers.filter((candidate) => candidate.sandbox === 'full'))
        issues.push({ field: 'providers', message: `${target.provider}: a project agent cannot use the full sandbox (it would run outside the project folder)` })
    for (const entry of agent.allowedTools.filter((tool) => tool.startsWith('agent:'))) {
      const target = this.agents.get(entry.slice('agent:'.length))
      if (target?.projectId && target.projectId !== agent.projectId) issues.push({ field: 'allowedTools', message: `${entry} is in another project (${target.projectId})` })
    }
    return issues
  }

  /** Por que o agente não abre conversa para este chamador agora (ver `agentUnavailable`). */
  private unavailableOf(agent: IAgent, admin: boolean): TAgentUnavailable | undefined {
    if (!this.usecases.providers) return agent.providers.some((target) => target.models.length) ? undefined : 'no_model'
    return agentUnavailable(agent, (providerId) => this.availabilityFacts(providerId, admin))
  }

  /** Por que ESTE provider do agente não roda para este chamador agora. */
  private targetUnavailableOf(agent: IAgent, target: IAgentTarget, admin: boolean): TAgentUnavailable | undefined {
    if (!this.usecases.providers) return target.models.length ? undefined : 'no_model'
    return targetUnavailable(agent, target, this.availabilityFacts(target.provider, admin))
  }

  private availabilityFacts(providerId: string, admin: boolean): IAvailabilityFacts {
    const directory = this.usecases.providers
    return { provider: directory?.get(providerId), hasKey: !!directory?.connection(providerId)?.key, admin }
  }

  /**
   * O agente na listagem. O admin vê todos os providers, cada inativo com o motivo; quem não administra
   * só vê os que rodam para ele.
   */
  private listedAgent(agent: IAgent, admin: boolean) {
    const unavailable = new Map(agent.providers.map((target) => [target.provider, this.targetUnavailableOf(agent, target, admin)]))
    const visible = admin ? agent : { ...agent, providers: agent.providers.filter((target) => !unavailable.get(target.provider)) }
    return toAgentDto(visible, (providerId) => {
      const reason = unavailable.get(providerId)
      return { ...this.providerFacts(providerId), ...(reason ? { unavailable: { reason, label: UNAVAILABLE_LABEL[reason] } } : {}) }
    })
  }

  /**
   * ⛔ 🔌 O agente de projeto CONECTADO na listagem: a lista é a que roda AQUI (origem + camada desta máquina), e um
   * `allowedTools` com ela foi lido como a da origem — uma agente regravou 11 agentes da origem com a efetiva do Mac e
   * derrubou 171 ferramentas (26/11). Sai `allowedTools`; entram `originAllowedTools` (a da origem) e `effectiveAllowedTools`.
   */
  private connectedTools<T extends { id: string; projectId?: string; allowedTools: string[] }>(dto: T): Omit<T, 'allowedTools'> | T {
    if (!isConnectedProject(dto.projectId)) return dto
    const { allowedTools, ...rest } = dto
    return { ...rest, originAllowedTools: this.agents.entry(dto.id)?.agent.allowedTools ?? allowedTools, effectiveAllowedTools: allowedTools }
  }

  /** Nome e protocolo do banco (não um rótulo fixo no código), preços e raciocínio do catálogo. */
  private providerFacts(providerId: string, disabled: Record<string, string[]> = {}): IAgentProviderFacts {
    const models = this.usecases.models
    const provider = this.usecases.providers?.get(providerId)
    return {
      name: provider?.name ?? providerId,
      protocol: provider?.protocol ?? Object.values(EProvider).find((value) => value === providerId),
      pricing: this.pricingOf(providerId),
      reasoningOf: models ? (model) => models.reasoningOf(providerId, model) : undefined,
      contextOf: models ? (model) => models.contextOf(providerId, model) : undefined,
      disabledModels: disabled[providerId],
    }
  }

  /**
   * O agente inteiro, com o prompt — a tela de edição.
   *
   * ⛔ SÓ ADMINISTRADOR, e 404 para os demais (como `/settings`): o prompt é o produto, e a listagem
   * pública existe justamente para não entregá-lo.
   */
  async getAgent(req: Request, res: Response) {
    await this.respond(res, async () => {
      const received = await this.receivedBy(req.params.agentId as string)
      if (!received) await this.requireAgentAdmin(req.params.agentId as string, 'getAgent')
      const entry = this.agents.entry(req.params.agentId as string)
      if (!entry) throw new AgentNotFoundError(req.params.agentId as string)
      // ⛔ Quem administra um projeto que RECEBEU o agente o lê, só leitura: vê de onde veio e com quais dos projetos dele é
      // compartilhado (a tela trava o formulário). Os outros projetos da lista não aparecem. A edição segue só na origem (404).
      if (received) {
        const disabled = this.agents.unusableModels(entry.agent)
        const { sharedWith: _all, ...rest } = entry.agent
        // ⛔ Sem o hash dos arquivos: com ele, quem recebe punha o arquivo privado da origem na lista de um agente seu
        // (o depósito é um só) e o lia por lá. O nome e o tamanho ficam; o conteúdo já era 404 (`GET /files/:sha256`).
        const files = rest.files?.map((file) => ({ ...file, sha256: '' }))
        return {
          ...toAgentDetailDto({ ...entry, agent: { ...rest, ...(files ? { files } : {}) } }, (providerId) => this.providerFacts(providerId, disabled)),
          sharedFrom: entry.agent.projectId,
          sharedWith: received,
        }
      }

      const disabled = this.agents.unusableModels(entry.agent)
      // ⚖️ A guia Arquivos mostra a pasta como está no disco: o que a tela pôs e o que o agente gravou.
      const live = this.agents.liveFiles(entry.agent)
      const detail = toAgentDetailDto(live ? { ...entry, agent: { ...entry.agent, files: live } } : entry, (providerId) => this.providerFacts(providerId, disabled))
      // 🔌 Projeto conectado: `allowedTools` aqui é a da ORIGEM (o formulário só leitura); as duas listas vêm com nome próprio.
      if (!isConnectedProject(entry.agent.projectId)) return detail
      return { ...detail, originAllowedTools: entry.agent.allowedTools, effectiveAllowedTools: this.agents.get(entry.agent.id)?.allowedTools ?? entry.agent.allowedTools }
    })
  }

  /**
   * O TAMANHO do agente (`?project=` para um global): o que ele carrega antes da primeira mensagem, parte a parte.
   * As ferramentas do MCP `caller` (o do gateway) são pedidas com a credencial de quem está na tela.
   */
  /**
   * Os `/commands` e as skills que a pessoa pode usar com este agente — o autocompletar da caixa de mensagem. ⚖️ De
   * quem pode conversar com o agente, não só admin: só o nome, o tipo e a descrição, nunca o texto.
   */
  async getAgentCommands(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const caller = this.callerOf(resolved)
      const agent = this.agents.get(req.params.agentId as string)
      const requested = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      if (!agent || !this.agentReachable(agent, caller, requested) || !(await this.opensAdminOnly(agent))) throw new AgentNotFoundError(req.params.agentId as string)
      // Os commands e as skills: a caixa sugere os dois ao digitar `/` (a skill escolhida vai inteira, já carregada).
      const guidance = this.usecases.guidance
      const resources = [...(guidance?.usableResourceHints('command', agent.id) ?? []), ...(guidance?.usableResourceHints('skill', agent.id) ?? [])].map((resource) => ({
        id: resource.id,
        kind: resource.kind,
        description: resource.description,
      }))
      // E os documentos da conversa (os globais e os do projeto dela, como o índice do prompt): `/spec:<id>` o anexa inteiro.
      // ⚖️ Título e resumo só — o mesmo que o agente já vê no índice. O projeto vem da tela, e só vale o que a pessoa usa.
      // ⛔ Compartilhado: os documentos são os do projeto que recebe (a conversa é dele); as skills e os commands, os da origem liberados ao agente.
      const receiving = !!requested && sharedInto(agent, requested) && !!this.usecases.projects?.canUse(caller, requested)
      const project = receiving
        ? requested
        : (agent.projectId ?? (requested && this.usecases.projects?.exists(requested) && this.usecases.projects.canUse(caller, requested) ? requested : undefined))
      const docs = guidance ? [...guidance.docHints(null), ...(project ? guidance.docHints(project) : [])] : []
      return [...resources, ...docs.map((doc) => ({ id: `${doc.kind}:${doc.id}`, kind: doc.kind, description: doc.summary ? `${doc.title} — ${doc.summary}` : doc.title }))]
    })
  }

  async getAgentFootprint(req: Request, res: Response) {
    await this.respond(res, async () => {
      const requested = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      await this.requireAgentAdmin(req.params.agentId as string, 'getAgentFootprint', requested)
      // O agente que RODA aqui (com a camada local do projeto conectado), como no `getAgentSystemPrompt`.
      const agent = this.agents.get(req.params.agentId as string)
      if (!agent) throw new AgentNotFoundError(req.params.agentId as string)
      const projectId = agent.projectId ?? (requested && this.usecases.projects?.exists(requested) ? requested : undefined)
      const token = currentCaller()?.token
      const catalog = this.usecases.catalog
      // Os provedores que rodam num CLI (o prompt vai por argumento): com eles, a conta do limite do Linux.
      const cli = agent.providers
        .map((target) => ({
          provider: target.provider,
          protocol: this.usecases.providers?.get(target.provider)?.protocol ?? Object.values(EProvider).find((value) => value === target.provider),
        }))
        .filter((target): target is { provider: string; protocol: EProvider } => !!target.protocol && CLI_ARG_PROTOCOLS.includes(target.protocol))
      return agentFootprint(agent, projectId, {
        cli: { providers: cli.map((target) => target.provider), protocols: [...new Set(cli.map((target) => target.protocol))] },
        guidance: this.usecases.guidance,
        localFor: (allowed) => catalog.localFor(allowed),
        projectName: (id) => (this.usecases.projects?.exists(id) ? this.usecases.projects.get(id).name : undefined),
        projectDir: (id) => projectWorkspacePath(id),
        // ⛔ O servidor do escopo do AGENTE (não o do projeto pedido na tela): global só vê global.
        mcpTools: async (server) => {
          const config = catalog.mcp.resolve(server, agent.projectId)
          const tools = config ? await catalog.mcp.probeTools(mcpServerKey(config), token).catch(() => []) : []
          return tools.length ? tools : undefined
        },
      })
    })
  }

  /**
   * `GET /agents/:agentId/system-prompt?project=` — o system prompt FINAL de uma conversa nova (o `preview_system_prompt`):
   * montado pelo MESMO `composeSystemPrompt` das lanes, com o "## Ambiente" e as seções do ambiente como o `AgentProvider`
   * os passa, e o tamanho de cada parte. ⚖️ Fora de repositório (o repositório e o branch só a conversa sabe). Só admin.
   */
  async getAgentSystemPrompt(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.agentId as string
      const requested = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      await this.requireAgentAdmin(id, 'getAgentSystemPrompt', requested)
      // O global num projeto: com a camada daquele projeto (é como ele roda lá).
      const agent = this.agents.getIn(id, requested && this.usecases.projects?.exists(requested) ? requested : undefined)
      if (!agent) throw new AgentNotFoundError(id)
      const projectId = agent.projectId ?? (requested && this.usecases.projects?.exists(requested) ? requested : undefined)
      const name = projectId && this.usecases.projects?.exists(projectId) ? this.usecases.projects.get(projectId).name : undefined
      const dir = this.agents.filesDir(agent)
      const access = agentFolderAccess(agent.allowedTools)
      const files = dir && access.read ? { dir, write: access.write } : undefined
      const ambient: IAmbient = {
        agentId: agent.id,
        ...(projectId ? { project: { id: projectId, ...(name ? { name } : {}), own: agent.projectId === projectId } } : {}),
        ...(agent.projectId ? { directory: projectWorkspacePath(agent.projectId) } : {}),
        ...(files ? { files } : {}),
        ...(hasTerminal(agent.allowedTools) ? { terminal: true } : {}),
        ...(hasWatch(agent.allowedTools) ? { watch: true } : {}),
        ...(delegatesOf(agent.allowedTools).length ? { talk: true } : {}),
        ...(deprecatedCitedIn(agent.systemPrompt).length ? { deprecated: deprecatedCitedIn(agent.systemPrompt) } : {}),
      }
      // As variáveis secretas (só os nomes), como o `AgentProvider` põe na conversa.
      const secrets = this.usecases.secrets?.ambientFor(agent.id, [
        ...(this.usecases.guidance?.usableResources('skill', agent.id) ?? []).map((resource) => ({ kind: 'skill' as const, id: resource.id })),
        ...(this.usecases.guidance?.usableResources('command', agent.id) ?? []).map((resource) => ({ kind: 'command' as const, id: resource.id })),
      ])
      if (secrets) ambient.secrets = secrets
      const guidance = this.usecases.guidance
      const environment = guidance?.environmentFor(projectId, agent.id)
      const prompt = composeSystemPrompt(agent, { ambient, ...(environment ? { environment } : {}) } as ICreateSessionInput)
      const env = guidance?.environmentParts(projectId, agent.id) ?? {}
      const soul = agent.soul?.trim()
      const parts = [
        ['soul', 'Soul', soul ? `## Identity\n${soul}\n\n## How you work\n` : undefined],
        ['instructions', 'System Prompt', agent.systemPrompt],
        ['ambient', 'Ambiente', ambientSection(ambient)],
        ['rules', 'Rules', env.rules],
        ['projectSpecs', 'Contexto inicial do projeto', env.projectSpecs],
        ['agentSpecs', 'Contexto inicial do agente', env.agentSpecs],
        ['skills', 'Índice de skills', env.skills],
        ['triggers', 'Índice de triggers', env.triggers],
        ['commands', 'Índice de commands', env.commands],
        ['index', 'Índice de documentos', env.index],
        ['ledger', 'Índice do ledger', env.ledger],
        ['protocol', 'Complemento do protocolo', env.protocol],
        ['existing', 'O que já existe', env.existing],
      ].filter((part): part is [string, string, string] => !!part[2]?.trim())
      // `?part=<chave>`: só o texto daquela parte (o prompt inteiro de um agente grande passa de 60 mil caracteres).
      const wanted = typeof req.query.part === 'string' ? req.query.part : undefined
      if (wanted) {
        const found = parts.find(([key]) => key === wanted)
        if (!found) throw new HttpError(422, 'validation_error', 'Request query is invalid', [{ field: 'part', message: `one of ${parts.map(([key]) => key).join(', ')}` }])
        const [key, label, text] = found
        return { agentId: agent.id, ...(projectId ? { projectId } : {}), part: { key, label, chars: text.length, tokens: estimateTokens(text), text } }
      }
      const sizes = parts.map(([key, label, text]) => ({ key, label, chars: text.length, tokens: estimateTokens(text) }))
      return { agentId: agent.id, ...(projectId ? { projectId } : {}), prompt, chars: prompt.length, tokens: estimateTokens(prompt), parts: sizes }
    })
  }

  /**
   * Cria um agente. ⛔ Só administrador: dar uma tool a um agente é dar a tool a quem conversa com ele.
   * O que vale como tool, modelo e id é regra do domínio (`agentIssues`) — todos os problemas voltam
   * juntos, em `details`, campo a campo.
   */
  async createAgent(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const body = parseBody(agentBodySchema, req.body)
        // ⛔ O admin do projeto do corpo (sem projeto = agente global, só o gateway).
        const by = await requireProjectAdmin(this.usecases.proof, body.projectId, 'createAgent')
        const input = toAgentInput(body.id ?? '', body)
        const issues = this.projectIssues(input)
        if (issues.length) throw new HttpError(422, 'validation_error', 'Request body is invalid', issues)

        const saved = this.agents.save(input, { rules: await this.agentRules(), by, creating: true })

        return toAgentDetailDto({ agent: saved, updatedAt: saved.updatedAt, updatedBy: saved.updatedBy }, (providerId) => this.providerFacts(providerId))
      },
      { status: 201, message: 'Agent created' },
    )
  }

  /**
   * Os problemas de um registro de agente, SEM gravar — as mesmas regras de `createAgent`/`updateAgent` (o corpo, o
   * projeto, as ferramentas, os modelos ativados, a delegação). É o que o construtor usa para conferir o rascunho.
   * ⚖️ Id que já existe é ajuste (`exists`): vale a regra da atualização, não a do id livre.
   */
  async agentDraftIssues(body: Record<string, unknown>): Promise<{ issues: Array<{ field: string; message: string }>; exists: boolean }> {
    let parsed: TAgentBody
    try {
      parsed = parseBody(agentBodySchema, body)
    } catch (error: unknown) {
      const details = error instanceof HttpError && Array.isArray(error.details) ? (error.details as Array<{ field: string; message: string }>) : undefined
      return { issues: details ?? [{ field: 'agent', message: error instanceof Error ? error.message : String(error) }], exists: false }
    }
    const id = parsed.id ?? ''
    const exists = !!this.agents.entry(id)
    const raw = toAgentInput(id, parsed)
    const input = { ...raw, allowedTools: toCapabilities(raw.allowedTools) }
    const takenIds = exists ? [] : [...this.agents.list().map((agent) => agent.id), ...CORE_AGENT_IDS]
    return { issues: [...this.projectIssues(input), ...agentIssues(input, { ...(await this.agentRules()), takenIds })], exists }
  }

  /** Substitui um agente. */
  async updateAgent(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const body = parseBody(agentBodySchema, req.body)
        // ⛔ Mover o agente de projeto exige ser admin dos DOIS (o de onde sai e o de onde chega); o global é o do gateway.
        const existing = this.agents.get(req.params.agentId as string)
        const by = await requireProjectsAdmin(this.usecases.proof, existing ? [existing.projectId ?? null, body.projectId ?? null] : [body.projectId ?? null], 'updateAgent')
        const parsed = toAgentInput(req.params.agentId as string, body)
        // ⚖️ Quem edita sem mandar as permissões (o MCP, um script) não as apaga: ficam as que o agente já tem.
        const current = body.permissions === undefined ? this.agents.get(parsed.id)?.permissions : undefined
        // O mesmo para o terminal: ausente mantém; `null` volta ao global.
        const terminal = body.terminal === undefined ? this.agents.get(parsed.id)?.terminal : undefined
        const modelGroup = body.modelGroup === undefined ? this.agents.get(parsed.id)?.modelGroup : undefined
        const diagnostics = body.diagnostics === undefined ? this.agents.get(parsed.id)?.diagnostics : undefined
        const browser = body.browser === undefined ? this.agents.get(parsed.id)?.browser : undefined
        const closeOpenWork = body.closeOpenWork === undefined ? this.agents.get(parsed.id)?.closeOpenWork : undefined
        const triggers = body.triggers === undefined ? this.agents.get(parsed.id)?.triggers : undefined
        const tags = body.tags === undefined ? this.agents.get(parsed.id)?.tags : undefined
        const env = body.env === undefined ? this.agents.get(parsed.id)?.env : undefined
        // Os arquivos têm guia própria: o formulário que não os manda não os apaga.
        const files = body.files === undefined ? this.agents.get(parsed.id)?.files : undefined
        // Os problemas da importação só saem pelo "resolvido" (ou por uma importação nova): a edição os mantém.
        const importIssues = this.agents.entry(parsed.id)?.agent.importIssues
        const input = {
          ...parsed,
          ...(current ? { permissions: current } : {}),
          ...(terminal ? { terminal } : {}),
          ...(modelGroup ? { modelGroup } : {}),
          ...(diagnostics ? { diagnostics } : {}),
          ...(keepsBrowserLogin(browser) ? { browser } : {}),
          ...(closeOpenWork === false ? { closeOpenWork } : {}),
          ...(triggers?.length ? { triggers } : {}),
          ...(tags?.length ? { tags } : {}),
          ...(env && Object.keys(env).length ? { env } : {}),
          ...(files?.length ? { files } : {}),
          ...(importIssues?.length ? { importIssues } : {}),
        }
        const issues = this.projectIssues(input)
        if (issues.length) throw new HttpError(422, 'validation_error', 'Request body is invalid', issues)

        const saved = this.agents.save(input, {
          rules: await this.agentRules(),
          by,
          creating: false,
        })

        return toAgentDetailDto({ agent: saved, updatedAt: saved.updatedAt, updatedBy: saved.updatedBy }, (providerId) => this.providerFacts(providerId))
      },
      { message: 'Agent updated' },
    )
  }

  /**
   * Os projetos que RECEBERAM o agente e que a pessoa administra, quando ela NÃO administra a origem (vazio = não é o caso).
   * `undefined` = não recebe: a regra de sempre (o admin da origem).
   */
  private async receivedBy(agentId: string): Promise<string[] | undefined> {
    const agent = this.agents.get(agentId)
    if (!agent?.projectId || !agent.sharedWith?.length) return undefined
    const view = await adminView(this.usecases.proof)
    if (!view || administers(view, agent.projectId)) return undefined
    const mine = agent.sharedWith.filter((project) => administers(view, project))
    return mine.length ? mine : undefined
  }

  /**
   * `PUT /agents/:agentId/shares { projects }` — com quais projetos o agente é compartilhado (ver `Share.Policy`): os membros
   * deles conversam com ele, e só. ⛔ O admin da origem e, de cada projeto que ENTRA na lista, o admin dele também; tirar da
   * lista basta a origem. Agente global não se compartilha (já vale em todos). Devolve o agente (detalhe), com `sharedWith`.
   */
  async shareAgent(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.agentId as string
      const entry = this.agents.entry(id)
      const { projects } = parseBody(shareAgentSchema, req.body)
      const added = normalizeShares(projects).filter((project) => !(entry?.agent.sharedWith ?? []).includes(project))
      const by = await requireProjectsAdmin(this.usecases.proof, [this.agents.get(id)?.projectId ?? null, ...added], 'shareAgent')
      if (!entry) throw new AgentNotFoundError(id)
      const saved = this.agents.share(id, projects, by)
      const fresh = this.agents.entry(saved.id)!
      return toAgentDetailDto(fresh, (providerId) => this.providerFacts(providerId, this.agents.unusableModels(fresh.agent)))
    })
  }

  /**
   * `POST /agents/:agentId/import-issues/resolve { code, target? }` — "resolvido": tira do agente os problemas da
   * importação que casam; `{ pending: true }` descarta todos os pendentes (o alcance guardado neles é esquecido). Só
   * admin; a revisão vai para o histórico. Devolve o agente inteiro.
   */
  async resolveAgentImportIssue(req: Request, res: Response) {
    await this.respond(res, async () => {
      const by = await this.requireAgentAdmin(req.params.agentId as string, 'resolveAgentImportIssue')
      const match = parseBody(importIssueMatchSchema, req.body)
      const saved = this.agents.resolveImportIssue(req.params.agentId as string, match, by)
      const entry = this.agents.entry(saved.id)!
      return toAgentDetailDto(entry, (providerId) => this.providerFacts(providerId, this.agents.unusableModels(entry.agent)))
    })
  }

  /**
   * Apaga um agente criado. ⚠️ As conversas gravadas com ele ficam (o histórico é de quem conversou),
   * e uma sessão viva termina com o agente com que nasceu; só não nasce sessão nova.
   */
  async deleteAgent(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const by = await this.requireAgentAdmin(req.params.agentId as string, 'deleteAgent')
        this.agents.remove(req.params.agentId as string, by, { defaultAgentId: (await this.usecases.settings.read()).agentId })
        this.usecases.agentRemoved?.(req.params.agentId as string)

        return null
      },
      { message: 'Agent deleted' },
    )
  }

  /**
   * Os fatos que a regra do agente precisa, lidos AGORA: as tools do catálogo neste instante (o MCP
   * pode ter subido ou caído) e o que cada provider recusa no prompt. O modelo é conferido no
   * catálogo do provider (`modelEnabled`), nunca pelo prefixo do id.
   */
  /** Os modelos do projeto (ver `IProject.models`); projeto que não existe = sem lista. */
  private projectModels(projectId: string) {
    try {
      return this.usecases.projects?.get(projectId).models
    } catch {
      return undefined
    }
  }

  async agentRules(): Promise<Omit<IAgentRules, 'takenIds'>> {
    const tools = await this.usecases.catalog.list(this.localTools)
    const settings = await this.usecases.settings.read()

    return {
      knownTools: tools.map((tool) => tool.name),
      connected: (projectId) => isConnectedProject(projectId),
      modelGroupExists: (id, projectId) =>
        !!settings.modelGroups?.some((group) => group.id === id) || (!!projectId && !!this.projectModels(projectId)?.modelGroups?.some((group) => group.id === id)),
      // ⛔ Servidor DESLIGADO não serve: o agente o perdia em silêncio na hora de rodar. E só o do escopo do agente:
      // o global ou o do projeto dele — nunca o de outro projeto.
      mcpServerExists: (id, projectId) => this.usecases.catalog.mcp.resolve(id, projectId)?.enabled === true,
      agentExists: (id) => delegable(id, this.agents),
      crossTargetIssue: (projectId, agentId) => {
        if (!this.usecases.projects?.exists(projectId)) return `unknown project to delegate to: ${projectId}`
        const target = this.agents.get(agentId)
        if (!target || !delegable(agentId, this.agents)) return `unknown agent to delegate to: ${projectId}/${agentId}`
        return reaches(target, projectId) ? undefined : `${agentId} does not work in project ${projectId}`
      },
      modelEnabled: this.usecases.models ? (provider, model) => this.usecases.models!.isEnabled(provider, model) : undefined,
      // 🔐 O modelo liberado ao projeto do agente (ver `ModelAccess.Policy`): projeto sem lista libera tudo.
      // O modelo de um provider do PRÓPRIO projeto não passa pela lista do gateway (o provider é do projeto).
      projectModelAllowed: (projectId, provider, model) =>
        this.usecases.providers?.get(provider)?.projectId === projectId || projectAllows(this.projectModels(projectId), provider, model),
      providerProject: (provider) => this.usecases.providers?.get(provider)?.projectId,
      protocolOf: (id) => this.usecases.providers?.get(id)?.protocol ?? Object.values(EProvider).find((value) => value === id),
      promptIssue: (agent) => {
        const protocols = agent.providers.map((target) => this.usecases.providers?.get(target.provider)?.protocol ?? target.provider)
        if (!protocols.includes(EProvider.GOOGLE)) return undefined
        try {
          // O soul vai junto no prompt: as mesmas `{chaves}` quebrariam o ADK nele também.
          assertNoAdkTemplateCollision(`${agent.soul ?? ''}\n${agent.systemPrompt}`)
          return undefined
        } catch (error: unknown) {
          return error instanceof Error ? error.message : String(error)
        }
      },
    }
  }

  async getAgentTools(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const agentId = req.params.agentId as string
      // `?project=`: o global como roda naquele projeto (com a camada dele e os MCPs do projeto).
      const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      const inProject = project && this.usecases.projects?.exists(project) && this.usecases.projects.canUse(this.callerOf(resolved), project) ? project : undefined
      const agent = this.agents.getIn(agentId, inProject)
      // ⛔ O agente de um projeto (e os MCPs dele) não existe para quem não é do projeto.
      if (!agent || !this.agentVisible(agent, this.callerOf(resolved)) || !(await this.opensAdminOnly(agent))) throw new AgentNotFoundError(agentId)

      // As capacidades entram pelas ferramentas do gateway que as implementam (a lista é a mesma em todo provedor).
      // ⛔ Os MCPs: só os do escopo do agente (os globais e os do projeto dele).
      return this.catalogFor([...agent.allowedTools, ...agent.allowedTools.flatMap((tool) => capability(tool)?.local ?? [])], (server) =>
        mcpServesProject(server, agent.projectId ?? inProject),
      )
    })
  }

  /** `GET /tools/deprecated`: as ferramentas obsoletas (ver `Tool.Deprecations`) — o nome novo e a versão em que saem. */
  async getDeprecatedTools(_req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireCaller()
      return DEPRECATED_TOOLS
    })
  }

  async getTools(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const caller = this.callerOf(resolved)
      const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined
      if (project) this.requireProject(caller, project)
      // ⛔ MCP de projeto só para quem é do projeto: com `?project`, os globais e os dele; sem, os dos projetos da pessoa.
      const serves = (server: { projectId?: string }) =>
        !server.projectId || (project ? server.projectId === project : !this.usecases.projects || this.usecases.projects.canUse(caller, server.projectId))
      // As nativas vão junto, todas liberadas. `dangerous`: alcança este servidor — a tela avisa quem configura.
      const dangerous = (id: string) => dangerousToolsOf([id]).length > 0
      // ⚖️ O que virou CAPACIDADE (Terminal, Arquivos, Busca…) não aparece solto: vem em `capabilities`, com o que roda em
      // cada provedor. Ficam as nativas que só um provedor tem (os "extras") e as locais que não são capacidade.
      const native = NATIVE_TOOLS.filter((tool) => !CAPABILITY_TOOLS.has(tool.id)).map((tool) => ({ ...tool, dangerous: dangerous(tool.id) }))
      const catalog = await this.catalogFor(this.localTools, serves)
      // As que o servidor oferece de fato (o perímetro `LOCAL_TOOLS_ENABLED` já aplicado).
      const perimeter = catalog.tools.filter((tool) => tool.origin === 'local').map((tool) => tool.name)
      const capabilities = CAPABILITIES.filter((item) => !item.local.length || item.local.some((tool) => perimeter.includes(tool))).map((item) => ({
        id: `${CAPABILITY_PREFIX}${item.id}`,
        label: item.label,
        description: item.description,
        risk: item.risk,
        dangerous: item.risk.startsWith('server-'),
        runs: Object.fromEntries(Object.values(EProvider).map((protocol) => [protocol, capabilityRuns(item, protocol)])),
      }))
      return {
        ...catalog,
        // ⚠️ O alias obsoleto não se escolhe: o gateway o liga sozinho para o prompt que ainda o cita (ver `Tool.Deprecations`).
        tools: catalog.tools.filter((tool) => !CAPABILITY_TOOLS.has(tool.name) && !deprecatedTool(tool.name)).map((tool) => ({ ...tool, dangerous: dangerous(tool.name) })),
        capabilities,
        native,
        limits: { delegationMaxDepth: delegationMaxDepth() },
      }
    })
  }

  async createSession(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        refuseWhenDraining()
        const resolved = await this.requireCaller()

        // ⛔ A AUDIÊNCIA vem ANTES do corpo: quem é recusado não precisa saber se o corpo estava
        // certo, e uma sessão não nasce para quem o agente não atende.
        if (!(await this.admits(resolved))) throw new AgentUnavailableError()

        const body = parseBody(createSessionSchema, req.body)
        // ⚖️ O papel PROVADO de administrador, POR ITEM (ver `Project.Access`) — não mais um "é admin de algo" que valia para tudo:
        //  · `agentAdmin`: administra o agente (o projeto dele; o global, o gateway). Libera `adminOnly`, a herança da delegação
        //    e trocar o `systemPrompt`;
        //  · `scopeAdmin`: administra o escopo da conversa (o projeto do agente ou, no agente global, o projeto pedido; sem
        //    projeto, o gateway). Libera as chaves protegidas do `metadata` (a rede de um contêiner);
        //  · `gatewayAdmin`: o construtor do core e o que é do sistema — só o gateway.
        const view = await adminView(this.usecases.proof)
        const gatewayAdmin = !!view?.gateway
        const sessionAgent = this.sessionAgent(body.agentId, (await this.usecases.settings.read()).agentId)
        const agentAdmin = !!view && administers(view, sessionAgent?.projectId)
        // ⛔ Agente compartilhado numa conversa do projeto que o recebe: o escopo dela é o desse projeto, não o da origem.
        const receiving = !!sessionAgent && !!body.projectId && sharedInto(sessionAgent, body.projectId)
        const scopeAdmin = !!view && administers(view, receiving ? body.projectId : (sessionAgent?.projectId ?? body.projectId))
        const adminAccess = agentAdmin

        // ⛔ Trocar as instruções do agente é decisão de quem o administra: um membro descartaria as
        // regras que o admin escreveu (as travas do agente vivem no prompt).
        if (body.systemPrompt?.trim() && !agentAdmin) {
          throw new HttpError(422, 'validation_error', 'Request body is invalid', [{ field: 'systemPrompt', message: 'only administrators can replace the agent instructions' }])
        }

        // ⛔ O `owner` (e a delegação) do corpo são descartados SEMPRE: só o servidor os escreve. Para
        // quem não é admin, também as chaves que abrem a rede de um contêiner (`{meta:…}`).
        // ⛔ O construtor é do core e só de admin: para quem não é, ele nem existe (o `adminOnly` do provider é a segunda trava).
        if (builderKindOf(body.agentId) && !gatewayAdmin) throw new AgentNotFoundError(body.agentId!)

        const { metadata, issues } = clientMetadata(body.metadata, { admin: scopeAdmin, protectedKeys: this.egressMetadataKeys() })
        if (issues.length) throw new HttpError(422, 'validation_error', 'Request body is invalid', issues)
        const owner = ownerOf(resolved)

        // ⛔ Teto por dono: sem ele, 500 sessões de uma pessoa despejavam as de todo mundo.
        const mine = (await this.usecases.listSessions.execute()).filter((session) => (session.metadata?.owner as { id?: string } | undefined)?.id === owner?.id).length
        // ⛔ As que estão nascendo contam: sem isso, pedidos em paralelo passavam todos pela conta acima antes de a primeira entrar na lista.
        const account = owner?.id ?? ''
        const opening = this.openingSessions.get(account) ?? 0
        if (mine + opening >= sessionsPerOwner()) throw new HttpError(429, 'rate_limited', `At most ${sessionsPerOwner()} live conversations per account: close one first`)
        this.openingSessions.set(account, opening + 1)
        try {
          const { projectId: requested, repository, worktree, callbackUrl, title, ...session } = body
          const project = await this.sessionProject(this.callerOf(resolved), body.agentId, requested)
          const place = await this.workPlace(body.agentId, project, repository, worktree)
          const startCommit = place ? await headOf(place).catch(() => undefined) : undefined
          if (callbackUrl && !this.usecases.callbackSecret?.(callbackUrl, project))
            throw new HttpError(422, 'validation_error', 'Request body is invalid', [
              { field: 'callbackUrl', message: "address not registered: add it in the project's turn callbacks (or TURN_CALLBACK_HOSTS)" },
            ])
          // ⛔ A marca de construção também é só do servidor: vem do agente, nunca do corpo (esconderia a conversa da caixa).
          // A marca da importação idem: só a rota do Importador a escreve.
          const { [BUILDER_METADATA_KEY]: _builder, [IMPORT_METADATA_KEY]: _import, ...declared } = metadata ?? {}
          const building = builderKindOf(body.agentId)
          const stamped = {
            ...declared,
            ...(owner ? { owner } : {}),
            ...(project ? { [PROJECT_METADATA_KEY]: project } : {}),
            ...(building ? { [BUILDER_METADATA_KEY]: building } : {}),
            ...(place?.repository ? { [REPOSITORY_METADATA_KEY]: place.repository } : {}),
            ...(place?.worktree ? { [WORKTREE_METADATA_KEY]: place.worktree } : {}),
            ...(startCommit ? { [START_COMMIT_METADATA_KEY]: startCommit } : {}),
            ...(callbackUrl ? { [CALLBACK_METADATA_KEY]: callbackUrl } : {}),
          }
          // ⛔ `bridgeAdmin` (e os outros internos) nunca vêm do corpo: só a delegação os preenche.
          const {
            bridgeAdmin: _bridge,
            delegated: _delegated,
            parentSessionId: _parent,
            ...fromBody
          } = session as typeof session & { bridgeAdmin?: unknown; delegated?: unknown; parentSessionId?: unknown }
          const created = await this.usecases.createSession.execute({ ...fromBody, metadata: stamped, adminAccess })
          if (title) this.usecases.sendMessage.chooseTitle(created.id, title)
          return created
        } finally {
          const left = (this.openingSessions.get(account) ?? 1) - 1
          if (left > 0) this.openingSessions.set(account, left)
          else this.openingSessions.delete(account)
        }
      },
      { status: 201, message: 'Session created successfully', refusal: { req } },
    )
  }

  /**
   * O agente atende ESTE chamador agora?
   *
   * ⚖️ ABERTA A QUALQUER CHAMADOR AUTENTICADO, ao contrário das rotas de administração: é o que a
   * tela consulta para decidir se mostra o botão do assistente, e quem a consulta não é
   * administrador.
   *
   * ⛔ Só devolve SIM ou NÃO. Qual modelo está em uso e para quem o agente está aberto continuam
   * sendo assunto de quem opera. Credencial que não passa na prova responde NÃO, em vez de 401: é a
   * mesma resposta que a porta de `POST /sessions` daria, só que sem barulho para a tela.
   */
  async availability(_req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await resolveCaller(this.usecases.proof)

      return { available: resolved ? await this.admits(resolved) : false }
    })
  }

  /**
   * As configurações de operação — leitura.
   *
   * ⛔ SÓ ADMINISTRADOR (`checkAdminAccess`), e quem não é recebe 404, não 403: a existência da rota
   * é informação, e quem lê sabe qual modelo está em uso e para quem o agente está aberto.
   */
  /**
   * `GET /model-groups` — as sequências de modelos, só leitura: quem administra um projeto escolhe a do agente (gravar
   * as sequências segue nas configurações, do administrador do gateway).
   */
  async getModelGroups(_req: Request, res: Response) {
    await this.respond(res, async () => {
      await requireAnyAdmin(this.usecases.proof, 'getModelGroups')
      const settings = await this.usecases.settings.read()
      return {
        groups: settings.modelGroups ?? [],
        ...(settings.defaultModelGroup ? { defaultModelGroup: settings.defaultModelGroup } : {}),
        ...(settings.defaultModel ? { defaultModel: settings.defaultModel } : {}),
      }
    })
  }

  /** `GET /projects/:id/model-groups` — 🔁 os grupos de fallback do projeto e o padrão dele (quem administra o projeto). */
  async getProjectModelGroups(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await requireProjectAdmin(this.usecases.proof, id, 'getProjectModelGroups')
      return this.projectGroupsView(id, await this.usecases.settings.read())
    })
  }

  /**
   * 🔁 Os grupos do projeto como a tela os mostra: os do projeto e o padrão dele, o modelo padrão, o que vale do gateway por
   * baixo, ⚠️ os grupos que os agentes pedem e que não estão configurados nesta máquina (`requested`) e os passos que não
   * rodam aqui, com o motivo (`unavailable`: provedor ausente, desligado, modelo desativado).
   */
  private projectGroupsView(id: string, settings: IAgentSettings) {
    const models = this.projectModels(id)
    const providers = this.usecases.providers
    const catalog = this.usecases.models
    const facts = {
      provider: (provider: string) => (providers ? providers.get(provider) : { enabled: true }),
      ...(catalog ? { modelEnabled: (provider: string, model: string) => catalog.isEnabled(provider, model) } : {}),
    }
    const agents = this.agents.list().filter((agent) => agent.projectId === id)
    const where = (group: string) =>
      models?.modelGroups?.some((item) => item.id === group) ? 'project' : settings.modelGroups?.some((item) => item.id === group) ? 'gateway' : undefined
    const requested = [...new Set(agents.map((agent) => agent.modelGroup).filter((group): group is string => !!group && group !== NO_MODEL_GROUP))]
      .sort()
      .map((group) => ({ id: group, agents: agents.filter((agent) => agent.modelGroup === group).map((agent) => agent.id), configured: where(group) ?? null }))
    const unavailable: Record<string, Array<{ index: number; provider: string; model: string; reason: TStepUnavailable }>> = {}
    for (const group of models?.modelGroups ?? [])
      group.steps.forEach((step, index) => {
        const reason = stepUnavailable(step, facts)
        if (reason) (unavailable[group.id] ??= []).push({ index, provider: step.provider, model: step.model, reason })
      })
    const defaultModelReason = models?.defaultModel ? stepUnavailable(models.defaultModel, facts) : undefined
    return {
      groups: models?.modelGroups ?? [],
      ...(models?.defaultModelGroup ? { defaultModelGroup: models.defaultModelGroup } : {}),
      ...(models?.defaultModel ? { defaultModel: models.defaultModel } : {}),
      ...(defaultModelReason ? { defaultModelUnavailable: defaultModelReason } : {}),
      connected: isConnectedProject(id),
      gateway: {
        groups: (settings.modelGroups ?? []).map((group) => ({ id: group.id, name: group.name })),
        ...(settings.defaultModelGroup ? { defaultModelGroup: settings.defaultModelGroup } : {}),
        ...(settings.defaultModel ? { defaultModel: settings.defaultModel } : {}),
      },
      requested,
      missing: missingGroups(agents, settings, models),
      unavailable,
    }
  }

  /**
   * `PUT /projects/:id/model-groups { groups, defaultModelGroup }` — 🔁 as listas inteiras. Cada passo tem de ser um modelo
   * que o projeto recebeu, de provider ligado e modelo ativo; o padrão pode ser um grupo do projeto ou do gateway.
   */
  async setProjectModelGroups(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const by = await requireProjectAdmin(this.usecases.proof, id, 'setProjectModelGroups')
      if (!this.usecases.projects) throw new HttpError(404, 'not_found', 'Projects are not enabled')
      const body = parseBody(projectModelGroupsSchema, req.body)
      const providers = this.usecases.providers
      const models = this.usecases.models
      const settings = await this.usecases.settings.read()
      const connected = isConnectedProject(id)
      this.usecases.projects.setModelGroups(
        id,
        {
          modelGroups: body.groups,
          ...(body.defaultModelGroup ? { defaultModelGroup: body.defaultModelGroup } : {}),
          ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
        },
        by,
        {
          known: providers ? (provider) => !!providers.get(provider) : undefined,
          unusable: (step) => {
            if (providers && !providers.get(step.provider)?.enabled) return 'provider is disabled'
            if (models && !models.isEnabled(step.provider, step.model)) return 'model is not enabled in the catalog'
            return undefined
          },
          gatewayGroups: (settings.modelGroups ?? []).map((group) => group.id),
          // 🔌 No conectado o grupo que sai e que um agente pede vira alerta ("não configurado nesta máquina"), não recusa.
          usedBy: connected ? undefined : (group) => this.agents.list().find((agent) => agent.projectId === id && agent.modelGroup === group)?.id,
        },
      )
      return this.projectGroupsView(id, settings)
    })
  }

  async getSettings(_req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireAdmin('getSettings')

      /**
       * Junto do que está GRAVADO vai o que VALE quando o campo está vazio.
       *
       * ⚖️ Sem isso a tela mostra selects em branco e não há como saber o que está rodando — "não
       * configurado" e "não sei" ficam iguais, e a pessoa configura no escuro.
       */
      const fallback = this.agents.fallback()

      const bash = bashPolicy()
      const loop = loopLimits()
      const caps = usageCaps()

      const stored = await this.usecases.settings.read()

      return {
        ...stored,
        // 🔐 Quem passa sob `restricted` e de onde vem cada papel (tela ou ambiente); os negados são só do ambiente.
        audienceInEffect: { roles: audienceRolesInEffect(stored, envAudienceRoles()), envRoles: envAudienceRoles(), deniedRoles: envDeniedRoles() },
        defaults: { agentId: fallback?.id, ...(fallback ? targetFor(fallback, undefined, undefined, (target) => this.agents.isTargetRunnable(fallback, target)) : {}) },
        // O que vale AGORA (a tela, senão o `.env`, senão o padrão) e a faixa que a gravação aceita.
        limitsInEffect: {
          maxToolTurns: maxToolTurns() ?? UNLIMITED,
          maxOutputTokens: maxOutputTokens(),
          delegationMaxDepth: delegationMaxDepth(),
          bashTimeoutMs: bash.timeoutMs,
          bashMaxOutputChars: bash.maxOutputChars,
          sessionsPerOwner: sessionsPerOwner(),
          streamsPerOwner: streamsPerOwner(),
          compactAtPercent: compactAtPercent(),
          loopRefuseAt: loop.refuseAt,
          loopStopAt: loop.stopAt,
          loopMaxErrors: loop.maxErrors,
          // O teto de uso do mês (ver `Usage.Cap`): -1 = sem teto.
          monthlyCostCapUsd: caps.monthlyCostUsd ?? UNLIMITED,
          userMonthlyCostCapUsd: caps.userMonthlyCostUsd ?? UNLIMITED,
          monthlyTokenCap: caps.monthlyTokens ?? UNLIMITED,
          userMonthlyTokenCap: caps.userMonthlyTokens ?? UNLIMITED,
        },
        limitBounds: LIMIT_BOUNDS,
        // Os provedores sem cota agora (ver `Provider.Bench`) e quando voltam.
        benched: this.usecases.bench?.list() ?? [],
        // ⛔ Decisões de implantação e de segurança: a tela MOSTRA, e só o deploy muda.
        deployment: {
          localToolsEnabled: process.env.LOCAL_TOOLS_ENABLED?.trim() || undefined,
          allowAnonymous: process.env.ALLOW_ANONYMOUS === '1',
          // 🖥️ O deploy escondeu "Permitir agentes de máquina" (`MACHINE_AGENTS=off`): a tela não oferece a opção.
          machineAgentsLocked: process.env.MACHINE_AGENTS?.trim().toLowerCase() === 'off',
          // O cerco dos agentes de projeto funciona AQUI? Sem ele, o Bash deles fica bloqueado.
          ...(this.usecases.sandbox ? { sandbox: await this.usecases.sandbox.status() } : {}),
          // Sem Docker, o MCP em contêiner não sobe: a tela desliga a opção e avisa nos que existem.
          ...(this.usecases.docker ? { docker: await this.usecases.docker() } : {}),
        },
      }
    })
  }

  /** Escrita parcial. Mesma porta da leitura: quem escreve desliga o agente para todo mundo. */
  async updateSettings(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const admin = await this.requireAdmin('updateSettings')
        const body = parseBody(updateSettingsSchema, req.body)

        // ⚠️ Agente que não existe aqui faria TODA sessão nova falhar com `agent_not_found` — e a
        // tela teria dito "salvo". Recusa na gravação, onde a causa ainda está à vista.
        if (typeof body.agentId === 'string' && body.agentId && !this.agents.get(body.agentId)) {
          throw new HttpError(422, 'validation_error', 'Request body is invalid', [{ field: 'agentId', message: `unknown agent: ${body.agentId}` }])
        }
        // O construtor é do core: abre só pela tela de construção, nunca como o padrão.
        if (typeof body.agentId === 'string' && CORE_AGENT_IDS.includes(body.agentId)) {
          throw new HttpError(422, 'validation_error', 'Request body is invalid', [
            { field: 'agentId', message: `${body.agentId} is a core agent: it cannot be the default agent` },
          ])
        }
        // Subagente como padrão faria toda conversa sem agente escolhido falhar com `subagent_only`.
        if (typeof body.agentId === 'string' && body.agentId && this.agents.get(body.agentId)?.role === 'subagent') {
          throw new HttpError(422, 'validation_error', 'Request body is invalid', [{ field: 'agentId', message: `${body.agentId} is a subagent: it cannot be the default agent` }])
        }
        // ⛔ Nada que não esteja ATIVO: antes o modelo inválido era trocado em silêncio pelo primeiro do agente.
        const issues = await this.settingsIssues(body)
        if (issues.length) throw new HttpError(422, 'validation_error', 'Request body is invalid', issues)

        // Merge, não substituição: a tela manda o que mudou. O repositório SUBSTITUI o documento.
        const current = await this.usecases.settings.read()
        await this.usecases.settings.save(mergeSettings(current, body, admin.email ?? admin.id))

        return this.usecases.settings.read()
      },
      { message: 'Settings updated' },
    )
  }

  /**
   * As conversas GRAVADAS (as que sobrevivem ao processo), em oposição a `GET /sessions`, que lista as
   * VIVAS. Uma sessão viva pode não ter turno ainda; uma conversa gravada quase sempre não tem sessão
   * viva (o processo reiniciou, o TTL expirou). A tela de histórico quer esta.
   *
   * ⛔ O RECORTE POR DONO NÃO VEM DA QUERY. Vem da credencial provada, e qualquer `owner*` na query é
   * descartado — `?owner=<outro>` seria todo o trabalho necessário para ler a conversa alheia. O resto
   * da query vira filtro sobre `metadata`: são rótulos, não identidade.
   *
   * `?scope=all` é o monitor: caminho SEPARADO e explícito, só para administrador. Deixá-lo como
   * ausência de filtro faria a rota irrestrita ser a fácil de alcançar por engano.
   */
  async listConversations(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const query = req.query as Record<string, unknown>
        if (query.scope === 'all') return this.listAllConversations(query)

        const resolved = await this.requireCaller()
        const identity = resolved.identity
        // `?project=` filtra pela chave `project` do metadata (escrita só pelo servidor); quem não pode usar o projeto, 404.
        if (typeof query.project === 'string' && query.project) this.requireProject(this.callerOf(resolved), query.project)

        const limit = Number.parseInt(String(query.limit ?? ''), 10)
        // `?archived=1`: só as arquivadas; sem, a caixa de entrada (sem elas) e quantas estão arquivadas.
        const archived = query.archived === '1' || query.archived === 'true'
        const owner = identity?.id ? { id: identity.id, account: identity.account } : null
        const sessions = await this.usecases.conversations.listSessions({
          limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
          // `archived` é o recorte acima (a coluna `archived_at`), não um rótulo: como filtro do metadata, nunca casaria.
          filter: metadataFilter(query, ['archived']),
          // Sem identidade (anônimo) = só as SEM dono; com identidade = só as dela.
          owner,
          archived,
        })

        // Cinto e suspensório: o SQL já recortou, e a mesma regra do resto da API confere de novo.
        const view = this.viewFor(false)
        const archivedCount = archived ? undefined : await this.usecases.conversations.countArchived?.(owner)

        return {
          sessions: sessions.filter((session) => this.ownsConversation(resolved, session.metadata)).map((session) => toConversationDto(session, view)),
          ...(archivedCount !== undefined ? { archivedCount } : {}),
        }
      },
      { message: 'Conversations listed' },
    )
  }

  /**
   * TODAS as conversas que o chamador ADMINISTRA — o monitor.
   *
   * ⛔ É A EXCEÇÃO AO ISOLAMENTO desta API, e a única junto de `stats`: administrador PROVADO ou 404, sem distinguir os
   * motivos. ⚖️ E só do que ele administra (ver `Project.Access`): as conversas dos projetos de que é admin; as sem projeto,
   * o gateway. O admin do gateway NÃO vê a conversa de projeto que não é dele. Com `page`, a paginação é no servidor.
   *
   * O recorte vai para o banco (`IConversationScope`): a lista, o total e as contagens das abas são só do recorte.
   */
  private async listAllConversations(query: Record<string, unknown>) {
    const view = await requireAnyAdmin(this.usecases.proof, 'listAllConversations')
    const identity = (await this.requireCaller()).identity
    // Cada conversa sai na projeção de quem LÊ: custo e rótulo só onde ele administra.
    const viewOf = (metadata: Record<string, unknown> | undefined) => this.viewFor(administers(view, projectKeyOf(metadata)))

    if (query.page !== undefined) {
      // ⚖️ `?mine=1`: a CAIXA DE ENTRADA do admin, só as dele, com a busca e as contagens do monitor. O dono sai da
      // credencial; sem `mine`, de todos (o filtro "De todos" da tela).
      const mine = (query.mine === '1' || query.mine === 'true') && identity?.id ? { id: identity.id, ...(identity.account ? { account: identity.account } : {}) } : undefined
      const asked = parsePageQuery(query)
      // ⛔ `?project=` é o escopo pedido: só o admin dele (a caixa de entrada própria dispensa — são as dele).
      if (!mine && asked.project) await requireProjectAdmin(this.usecases.proof, asked.project, 'listAllConversations')
      const paging = { ...asked, ...(mine ? { owner: mine } : {}) }
      const page = await this.usecases.conversations.pageSessions({ ...paging, ...(mine ? {} : scopeOfView(view)) })
      // As arquivadas são sempre as DO CHAMADOR, com ou sem "De todos": a lista delas (`?archived=1`) é só dele, e o número
      // tem de bater com ela.
      const archivedCount = identity?.id
        ? await this.usecases.conversations.countArchived?.({ id: identity.id, ...(identity.account ? { account: identity.account } : {}) })
        : undefined

      return {
        ...page,
        sessions: page.sessions.map((session) => toConversationDto(session, viewOf(session.metadata))),
        page: paging.page,
        pageSize: paging.pageSize,
        scope: mine ? 'mine' : 'all',
        ...(archivedCount !== undefined ? { archivedCount } : {}),
      }
    }

    const limit = Number.parseInt(String(query.limit ?? ''), 10)
    const size = Number.isFinite(limit) && limit > 0 ? limit : 100
    const filter = metadataFilter(query, ['page', 'pageSize', 'q', 'classification', 'provider', 'agentId'])
    if (typeof filter?.[PROJECT_METADATA_KEY] === 'string') await requireProjectAdmin(this.usecases.proof, filter[PROJECT_METADATA_KEY], 'listAllConversations')
    const sessions = await this.usecases.conversations.listSessions({ limit: size, filter, ...scopeOfView(view) })

    return { sessions: sessions.map((session) => toConversationDto(session, viewOf(session.metadata))), scope: 'all' }
  }

  /**
   * As mudanças nas conversas gravadas, ao vivo (SSE) — o que mantém a caixa de entrada em dia.
   *
   * ⛔ A MESMA REGRA DA LISTAGEM, aplicada evento a evento: administrador vê todas; os demais, só as
   * suas (`ownsSession`). O veredito é tomado ao conectar e CONFERIDO DE NOVO a cada `STREAM_RECHECK_MS`
   * (`guardStream`): quem saiu, foi desativado ou teve a sessão encerrada perde o stream; quem perdeu um
   * papel ou um projeto deixa de receber o que era dele.
   *
   * ⚠️ `conversation.updated` sai na projeção de quem LÊ (`toConversationDto`): o não administrador
   * não recebe rótulo nem custo por aqui, do mesmo jeito que não recebe pela listagem.
   */
  async conversationEvents(req: Request, res: Response) {
    let resolved: IResolvedCaller
    let adminOf: IAdminView | undefined
    const requested = (req.query as Record<string, unknown> | undefined)?.project
    const project = typeof requested === 'string' && requested ? requested : undefined
    try {
      resolved = await this.requireCaller()
      adminOf = await adminView(this.usecases.proof)
      if (project) this.requireProject(this.callerOf(resolved), project)
    } catch (error: unknown) {
      return this.sendFailure(res, error, '[AgentController.conversationEvents]')
    }
    if (gaveUp(res)) return

    const key = ownerOf(resolved)?.id ?? ''
    if (!this.holdStream(key)) return this.sendFailure(res, new HttpError(429, 'rate_limited', 'Too many open event streams'), '[AgentController.conversationEvents]')

    const stream = new SseStream(res)
    stream.open()
    // O id deste stream: é por ele que a tela pede o turno ao vivo da conversa aberta (`followTurn`), sem outra conexão.
    const streamId = randomUUID()
    const inbox: IInboxStream = { owner: key, emit: (type, data) => stream.emit(type, data), flow: stream, channels: new Map() }
    this.inboxStreams.set(streamId, inbox)
    stream.emit('stream.ready', { streamId })

    // ⚖️ Admin DO ESCOPO da conversa (o projeto dela; sem projeto, o gateway) — não mais "é admin de algo".
    const adminOfScope = (projectId: string | undefined) => !!adminOf && administers(adminOf, projectId)
    const viewOf = (metadata: Record<string, unknown> | undefined) => this.viewFor(adminOfScope(projectKeyOf(metadata)))
    // ⚖️ `?mine=1`: o admin com a PRÓPRIA caixa de entrada recebe só as suas, como qualquer pessoa. Sem, o monitor (as que ele administra).
    const everyone = !!adminOf && !(req.query?.mine === '1' || req.query?.mine === 'true')
    const visible = (metadata: Record<string, unknown> | undefined) =>
      ((everyone && adminOfScope(projectKeyOf(metadata))) || this.ownsConversation(resolved, metadata)) &&
      // Com `?project`, só as conversas daquele projeto.
      (!project || metadata?.[PROJECT_METADATA_KEY] === project) &&
      // As construções não entram na caixa de entrada (a guia Construir as lista).
      !metadata?.[BUILDER_METADATA_KEY]
    const unsubscribe =
      this.usecases.events?.subscribe((event: TConversationEvent) => {
        // 💬 A mensagem para uma pessoa só chega a ELA (nem o admin que monitora a vê).
        if (event.type === 'message.created') {
          if (event.recipientId === key) stream.emit(event.type, { conversationId: event.conversationId, unread: event.unread })
          return
        }
        if (!visible(event.type === 'conversation.updated' ? event.session.metadata : event.metadata)) return
        if (event.type === 'conversation.updated') stream.emit(event.type, { session: toConversationDto(event.session, viewOf(event.session.metadata)) })
        else stream.emit(event.type, { sessionId: event.sessionId, ...(event.type === 'conversation.running' && event.at ? { at: event.at } : {}) })
      }) ?? (() => undefined)
    // ⛔ O catálogo: só o que a pessoa pode ver — o global, e o projeto de que ela é membro (nem o admin do gateway entra).
    const member = new Map<string, boolean>()
    const sees = (projectId: string | undefined) => {
      if (!projectId) return true
      if (!member.has(projectId))
        member.set(
          projectId,
          (() => {
            try {
              this.requireProject(this.callerOf(resolved), projectId)
              return true
            } catch {
              return false
            }
          })(),
        )
      return member.get(projectId)!
    }
    const unsubscribeCatalog =
      this.usecases.catalogEvents?.subscribe((changes) => {
        // ⛔ O pedido de permissão é assunto de quem administra: o membro do projeto nem fica sabendo que existe.
        const visible = changes.filter((change) => (change.kind === 'permission-request' ? adminOfScope(change.projectId) : sees(change.projectId)))
        if (visible.length) stream.emit('catalog.changed', { changes: visible })
      }) ?? (() => undefined)
    // Quem conecta (ou reconecta) fica sabendo das que JÁ estão rodando.
    for (const running of this.usecases.live?.running() ?? [])
      if (visible(running.metadata)) stream.emit('conversation.running', { sessionId: running.sessionId, at: running.startedAt })

    this.guardStream(
      res,
      stream,
      async () => {
        await this.requireCaller()
        const view = await adminView(this.usecases.proof)
        if (project) this.requireProject(this.callerOf(resolved), project)
        adminOf = view
        // A pertença aos projetos é lida de novo no próximo aviso do catálogo.
        member.clear()
        // ⛔ Os canais (navegador, terminal) valem só enquanto a conferência da abertura de cada um passa.
        for (const [name, channel] of [...inbox.channels]) {
          try {
            await channel.recheck()
          } catch {
            channel.stop()
            inbox.channels.delete(name)
          }
        }
        const followed = inbox.following
        if (!followed) return
        try {
          await this.requireLiveAccess(followed)
        } catch {
          // A conversa acompanhada deixou de ser dele: para de acompanhar; o stream segue.
          if (inbox.following === followed) this.unfollow(inbox)
        }
      },
      () => {
        unsubscribe()
        unsubscribeCatalog()
        this.unfollow(inbox)
        this.stopChannels(inbox)
        this.inboxStreams.delete(streamId)
        this.releaseStream(key)
      },
    )
  }

  /**
   * `PUT /conversations/events/:streamId/follow` — o turno ao vivo de UMA conversa, no stream da caixa de entrada já
   * aberto (`{ sessionId }`; `null` para de acompanhar). Os mesmos `turn.*` do `/sessions/:id/live`, com o `sessionId`,
   * e `turn.idle` quando não há turno rodando ao começar a acompanhar.
   *
   * ⚖️ NA MESMA CONEXÃO, e não numa segunda: o navegador abre no máximo seis por host em HTTP/1.1, e duas permanentes
   * por aba travavam todas as chamadas com três abas abertas.
   *
   * ⛔ O stream tem de ser de quem pede, e a conversa, dele (ou admin): 404 nos dois casos.
   */
  async followTurn(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const streamId = String(req.params.streamId ?? '')
      const inbox = this.inboxStreams.get(streamId)
      if (!inbox || inbox.owner !== (ownerOf(resolved)?.id ?? '')) throw new HttpError(404, 'not_found', 'Stream not found')
      const { sessionId } = parseBody(followTurnSchema, req.body)
      this.unfollow(inbox)
      if (!sessionId) return { following: null }
      await this.requireLiveAccess(sessionId)
      // ⛔ A conferência acima espera, e nesse meio o stream pode ter fechado (ninguém cancelaria a assinatura feita
      // aqui) e outro pedido pode ter começado a acompanhar (a assinatura dele ficaria órfã): vale o último que chega.
      if (this.inboxStreams.get(streamId) !== inbox) throw new HttpError(404, 'not_found', 'Stream not found')
      this.unfollow(inbox)
      inbox.following = sessionId
      inbox.unfollow = this.watchTurn(sessionId, (type, data) => inbox.emit(type, { sessionId, ...data }), true)
      return { following: sessionId }
    })
  }

  /**
   * `PUT /conversations/events/:streamId/channels` — liga (`on: true`) ou desliga um canal no stream da caixa de entrada
   * já aberto: `browser:<conversa>` (a tela do navegador ao vivo) e `terminal:<id>` (o shell local). Os mesmos quadros do
   * `/sessions/:id/browser` e do `/terminal/:id/stream` (`browser.frame`, `browser.tabs`, `browser.state`, `terminal.data`,
   * `terminal.exit`), com o campo `channel`, na MESMA conexão — as telas não abrem uma conexão por painel.
   *
   * ⛔ A mesma regra dos streams antigos: stream de quem pede; navegador, de conversa dele (ou admin); terminal, só o
   * local do admin, pela tela. Conferida de novo a cada `STREAM_RECHECK_MS`. 404 em qualquer recusa.
   */
  async eventChannel(req: Request, res: Response) {
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()
      const streamId = String(req.params.streamId ?? '')
      const inbox = this.inboxStreams.get(streamId)
      if (!inbox || inbox.owner !== (ownerOf(resolved)?.id ?? '')) throw new HttpError(404, 'not_found', 'Stream not found')
      const { channel, on, ack } = parseBody(channelSchema, req.body)
      inbox.channels.get(channel)?.stop()
      inbox.channels.delete(channel)
      if (!on) return { channel, on: false }
      if (inbox.channels.size >= MAX_CHANNELS) throw new HttpError(429, 'rate_limited', 'Too many open channels')
      const target = channel.slice(channel.indexOf(':') + 1)
      const emit = (type: string, data: object) => inbox.emit(type, { channel, ...data })
      let entry: { recheck: () => Promise<void>; stop: () => void; ack?: (seq: number) => void }
      if (channel.startsWith('browser:')) {
        await this.requireLiveAccess(target)
        // 🚦 A tela que confirma cada quadro (`ack: true`) recebe no ritmo dela; a que não confirma (versão antiga), pela vazão.
        const pacer = ack ? new FramePacer<object>((frame, seq) => emit('browser.frame', { ...frame, seq })) : undefined
        const unwatch = this.watchBrowser(target, emit, inbox.flow, pacer)
        entry = {
          recheck: async () => void (await this.requireLiveAccess(target)),
          stop: () => {
            pacer?.stop()
            unwatch()
          },
          ...(pacer ? { ack: (seq: number) => pacer.ack(seq) } : {}),
        }
      } else {
        await this.requireLocalTerminal(req, res)
        const stop = localTerminals().watch(target, (event) => {
          if (event.type === 'data') emit('terminal.data', { data: event.data })
          else {
            emit('terminal.exit', { code: event.code })
            inbox.channels.delete(channel)
          }
        })
        if (!stop) throw new HttpError(404, 'not_found', 'Terminal not found')
        entry = { recheck: () => this.requireLocalTerminal(req, res), stop }
      }
      // ⛔ A conferência espera, e nesse meio o stream pode ter fechado (ninguém cancelaria a assinatura) ou o canal ter sido religado.
      if (this.inboxStreams.get(streamId) !== inbox || inbox.channels.has(channel)) {
        entry.stop()
        throw new HttpError(404, 'not_found', 'Stream not found')
      }
      inbox.channels.set(channel, entry)
      return { channel, on: true }
    })
  }

  /**
   * `POST /conversations/events/:streamId/ack` — 🚦 a tela mostrou o quadro `seq` do canal (ver `FramePacer`): o próximo
   * pode sair. Sem corpo de volta (204). ⛔ Stream de quem pede; canal que não confirma, ou que não existe, ignora.
   */
  async channelAck(req: Request, res: Response) {
    try {
      const resolved = await this.requireCaller()
      const inbox = this.inboxStreams.get(String(req.params.streamId ?? ''))
      if (!inbox || inbox.owner !== (ownerOf(resolved)?.id ?? '')) throw new HttpError(404, 'not_found', 'Stream not found')
      const { channel, seq } = parseBody(channelAckSchema, req.body)
      inbox.channels.get(channel)?.ack?.(seq)
      res.status(204).end()
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.channelAck]')
    }
  }

  /**
   * Os quadros do navegador ao vivo de uma conversa (o mesmo do `/sessions/:id/browser` e do canal `browser:`).
   * 🚦 Com `flow`: conexão atrasada não empilha quadro. Fica só o último, e ele sai quando a conexão andar; a tela mostra o
   * agora, não uma fila de quadros velhos (era o atraso de segundos na rede lenta).
   */
  private watchBrowser(sessionId: string, emit: (type: string, data: object) => void, flow?: IStreamFlow, pacer?: FramePacer<object>): () => void {
    let latest: object | undefined
    let waiting = false
    const sendFrame = (frame: object) => {
      if (pacer) return pacer.push(frame)
      if (!flow?.congested()) return emit('browser.frame', frame)
      latest = frame
      if (waiting) return
      waiting = true
      flow.onDrain(() => {
        waiting = false
        const next = latest
        latest = undefined
        if (next) sendFrame(next)
      })
    }
    return liveBrowsers().watch(sessionId, (event) =>
      event.type === 'frame'
        ? sendFrame(event.frame)
        : event.type === 'tabs'
          ? emit('browser.tabs', { tabs: event.tabs, current: event.current })
          : emit('browser.state', { live: event.live }),
    )
  }

  private stopChannels(inbox: IInboxStream): void {
    for (const channel of inbox.channels.values()) channel.stop()
    inbox.channels.clear()
  }

  /**
   * `GET /sessions/:id/live` — o turno da conversa AO VIVO (SSE), venha da tela, da API, de um agendamento ou de uma
   * delegação. Ao conectar, o turno em curso (`turn.started`, com o que já saiu); depois cada evento (`turn.event`, já
   * mascarado) e o fim (`turn.finished`, com o turno já gravado). Fica aberta esperando o próximo.
   *
   * ⛔ Dono ou administrador (404 aos demais), e o mesmo teto de streams por conta da caixa de entrada.
   */
  async sessionLive(req: Request, res: Response) {
    const sessionId = req.params.id as string
    let key: string
    try {
      key = ownerOf(await this.requireLiveAccess(sessionId))?.id ?? ''
    } catch (error: unknown) {
      return this.sendFailure(res, error, '[AgentController.sessionLive]')
    }
    if (gaveUp(res)) return
    if (!this.holdStream(key)) return this.sendFailure(res, new HttpError(429, 'rate_limited', 'Too many open event streams'), '[AgentController.sessionLive]')

    const stream = new SseStream(res)
    stream.open()
    stream.comment('ready')
    const unwatch = this.watchTurn(sessionId, (type, data) => stream.emit(type, data), false)

    this.guardStream(
      res,
      stream,
      async () => void (await this.requireLiveAccess(sessionId)),
      () => {
        unwatch()
        this.releaseStream(key)
      },
    )
  }

  /**
   * `GET /sessions/:id/browser` — 👁️ a tela do navegador da conversa AO VIVO (SSE): `browser.state` (`live`: aberto ou
   * não) e `browser.frame` (JPEG em base64, com o endereço). Abre antes do navegador e espera ele aparecer.
   *
   * ⛔ Dono ou administrador (404 aos demais), como o `/live`, e o mesmo teto de streams por conta.
   */
  async sessionBrowser(req: Request, res: Response) {
    const sessionId = req.params.id as string
    let key: string
    try {
      key = ownerOf(await this.requireLiveAccess(sessionId))?.id ?? ''
    } catch (error: unknown) {
      return this.sendFailure(res, error, '[AgentController.sessionBrowser]')
    }
    if (gaveUp(res)) return
    if (!this.holdStream(key)) return this.sendFailure(res, new HttpError(429, 'rate_limited', 'Too many open event streams'), '[AgentController.sessionBrowser]')

    const stream = new SseStream(res)
    stream.open()
    stream.comment('ready')
    const unwatch = this.watchBrowser(sessionId, (type, data) => stream.emit(type, data), stream)

    this.guardStream(
      res,
      stream,
      async () => void (await this.requireLiveAccess(sessionId)),
      () => {
        unwatch()
        this.releaseStream(key)
      },
    )
  }

  private personBrowsersOwn?: PersonBrowsers

  private personBrowsers(): PersonBrowsers {
    return (this.personBrowsersOwn ??=
      this.usecases.personBrowsers ??
      new PersonBrowsers({ resolve: () => this.usecases.catalog.mcp.browserLaunch(), keepAlive: (id) => this.usecases.watches?.hasActive?.(id) ?? false }))
  }

  /** ⛔ Só o DONO da conversa mexe no navegador dela (404 aos demais), com ou sem navegador aberto. */
  private async requireBrowserOwner(sessionId: string): Promise<IBrowserProfileOwner> {
    const resolved = await this.requireCaller()
    let found: { agentId: string; metadata?: Record<string, unknown> } | undefined
    try {
      found = await this.usecases.getSession.execute(sessionId)
    } catch {
      found = await this.usecases.conversations.findSession(sessionId).catch(() => undefined)
    }
    const metadata = found?.metadata
    if (!found || !metadata || !this.ownsConversation(resolved, metadata)) throw new SessionNotFoundError(sessionId)
    // 🌐 De quem é o perfil do navegador (a conversa pode não estar viva na memória: o dono vem do que está gravado).
    const project = metadata[PROJECT_METADATA_KEY]
    return {
      agentId: found.agentId,
      ...(typeof project === 'string' && project ? { projectId: project } : {}),
      keepLogin: keepsBrowserLogin(this.agents.get(found.agentId)?.browser),
    }
  }

  /**
   * `POST /sessions/:id/browser/open` — 🙋 a PESSOA abre o navegador da conversa (para entrar num site), sem esperar o
   * agente usar o Playwright; o agente usa depois este mesmo navegador. Com navegador já aberto, só leva ao `url`.
   */
  async browserOpen(req: Request, res: Response) {
    try {
      const id = req.params.id as string
      const owner = await this.requireBrowserOwner(id)
      await this.personBrowsers().open(id, ((req.body ?? {}) as { url?: unknown }).url, owner)
      res.json(ok({ live: true }))
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.browserOpen]')
    }
  }

  /**
   * `POST /agents/:agentId/browser/clear` — 🧹 apaga as sessões guardadas do navegador do agente: as do projeto pedido
   * (`projectId`; ausente = as das conversas sem projeto) ou, com `all: true`, as de todos. ⛔ Só quem administra o agente
   * (ou, no agente global, o admin do projeto pedido); 409 com o navegador aberto.
   */
  async browserClear(req: Request, res: Response) {
    await this.respond(res, async () => {
      const agentId = req.params.agentId as string
      const body = parseBody(browserClearSchema, req.body ?? {})
      await this.requireBrowserAdmin(agentId, body.projectId || undefined, !!body.all, 'browserClear')
      const projectId = body.all ? null : body.projectId || undefined
      if (!browserProfiles().clear(agentId, projectId))
        throw new HttpError(409, 'browser_in_use', 'The browser of this agent is open; close the conversation browser and try again')
      return { cleared: true }
    })
  }

  /** Quem mexe nos logins guardados do agente: o admin dele (no global, num projeto: o admin daquele projeto; o "todos" é do gateway). */
  private async requireBrowserAdmin(agentId: string, projectId: string | undefined, all: boolean, operation: string): Promise<void> {
    const agent = this.agents.get(agentId)
    if (agent && !agent.projectId && projectId && !all) await requireProjectsAdmin(this.usecases.proof, [projectId], operation)
    else await this.requireAgentAdmin(agentId, operation)
    if (!agent) throw new AgentNotFoundError(agentId)
  }

  /** Os perfis do agente no projeto, com a conversa que segura cada um (id e título). */
  private async profileList(agentId: string, projectId: string | undefined) {
    const profiles = await Promise.all(
      browserProfiles()
        .list(agentId, projectId)
        .map(async ({ name, holder }) => {
          if (!holder) return { name }
          const title = await this.usecases.conversations.findSession(holder).then(
            (session) => session?.title,
            () => undefined,
          )
          return { name, holder, ...(title ? { holderTitle: title } : {}) }
        }),
    )
    return profiles
  }

  /** `GET /sessions/:id/browser/profiles` — 🙋 os perfis de login do agente neste projeto e o que esta conversa usa. Só o dono da conversa. */
  async browserProfilesOfSession(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const owner = await this.requireBrowserOwner(id)
      if (!owner.keepLogin) return { keepLogin: false, current: PRINCIPAL_PROFILE, profiles: [] }
      return { keepLogin: true, current: browserProfiles().chosen(id), profiles: await this.profileList(owner.agentId, owner.projectId) }
    })
  }

  /**
   * `PUT /sessions/:id/browser-profile` — 🙋 a PESSOA escolhe o perfil de login que esta conversa usa (`principal` ou um nome;
   * nome novo cria o perfil). ⛔ Só o dono da conversa, entrando pela tela (nunca um token de integração, e o agente não tem
   * ferramenta para isso). ⚖️ Recusa (409) com o navegador da conversa aberto: feche-o antes; a escolha vale no próximo uso.
   */
  async setBrowserProfile(req: Request, res: Response) {
    await this.respond(res, async () => {
      if (!fromScreen(res)) throw new HttpError(403, 'forbidden', 'Só o dono da conversa, entrando pela tela, escolhe o perfil do navegador.')
      const id = req.params.id as string
      const owner = await this.requireBrowserOwner(id)
      const body = parseBody(browserProfileSchema, req.body ?? {})
      const name = body.profile.trim().toLowerCase() === PRINCIPAL_PROFILE ? PRINCIPAL_PROFILE : profileSlug(body.profile)
      if (!name) throw new HttpError(422, 'validation_error', 'Perfil inválido: use letras e números.')
      if (!owner.keepLogin) throw new HttpError(409, 'browser_no_profiles', 'Este agente não guarda login do navegador (browser.keepLogin).')
      if (!browserProfiles().choose(id, owner, name)) throw new HttpError(409, 'browser_in_use', 'O navegador desta conversa está aberto: feche-o e escolha o perfil de novo.')
      return { current: name, profiles: await this.profileList(owner.agentId, owner.projectId) }
    })
  }

  /** `GET /agents/:agentId/browser/profiles?projectId=` — os perfis de login do agente no projeto. Só quem administra o agente. */
  async browserProfilesOfAgent(req: Request, res: Response) {
    await this.respond(res, async () => {
      const agentId = req.params.agentId as string
      const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined
      await this.requireBrowserAdmin(agentId, projectId, false, 'browserProfiles')
      return { profiles: await this.profileList(agentId, projectId) }
    })
  }

  /** `DELETE /agents/:agentId/browser/profiles/:profile?projectId=` — 🧹 apaga os logins de UM perfil (tela; 409 com ele aberto). */
  async deleteBrowserProfile(req: Request, res: Response) {
    await this.respond(res, async () => {
      if (!fromScreen(res)) throw new HttpError(403, 'forbidden', 'Só quem administra o agente, entrando pela tela, apaga os logins de um perfil.')
      const agentId = req.params.agentId as string
      const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined
      await this.requireBrowserAdmin(agentId, projectId, false, 'deleteBrowserProfile')
      const raw = req.params.profile as string
      const name = raw === PRINCIPAL_PROFILE ? PRINCIPAL_PROFILE : profileSlug(raw)
      if (!name) throw new HttpError(422, 'validation_error', 'Perfil inválido.')
      if (!browserProfiles().remove(agentId, projectId, name))
        throw new HttpError(409, 'browser_in_use', 'Este perfil está aberto em uma conversa; feche o navegador dela e tente de novo.')
      return { deleted: true }
    })
  }

  /** `POST /sessions/:id/browser/close` — fecha o navegador que a pessoa abriu (409 se o agente está usando). */
  async browserClose(req: Request, res: Response) {
    try {
      const id = req.params.id as string
      await this.requireBrowserOwner(id)
      await this.personBrowsers().close(id)
      res.json(ok({ live: false }))
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.browserClose]')
    }
  }

  /** ⛔ Mexer no navegador é só do DONO da conversa (o admin que abre a conversa de outro só olha). 404 aos demais. */
  private async requireOwnBrowser(sessionId: string): Promise<LiveBrowser> {
    const resolved = await this.requireCaller()
    let metadata: Record<string, unknown> | undefined
    try {
      metadata = (await this.usecases.getSession.execute(sessionId)).metadata
    } catch {
      metadata = (await this.usecases.conversations.findSession(sessionId).catch(() => undefined))?.metadata
    }
    if (!metadata || !this.ownsConversation(resolved, metadata)) throw new SessionNotFoundError(sessionId)
    const browser = liveBrowsers().get(sessionId)
    if (!browser) throw new HttpError(409, 'browser_closed', 'The browser of this conversation is not open')
    return browser
  }

  /** `POST /sessions/:id/browser/viewport` — o tamanho da gaveta (`width`, `height`, `scale`): a aba renderiza nele enquanto alguém olha. */
  async browserViewport(req: Request, res: Response) {
    try {
      const body = (req.body ?? {}) as { width?: unknown; height?: unknown; scale?: unknown }
      const int = (value: unknown, min: number, max: number) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : undefined)
      const width = int(body.width, 240, 2560)
      const height = int(body.height, 240, 2560)
      const scale = typeof body.scale === 'number' && Number.isFinite(body.scale) ? Math.min(3, Math.max(1, body.scale)) : 1
      if (!width || !height) throw new HttpError(422, 'validation_error', 'width and height are required numbers')
      const browser = await this.requireOwnBrowser(req.params.id as string)
      await browser.setViewport({ width, height, scale })
      res.json(ok({ width, height, scale }))
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.browserViewport]')
    }
  }

  /** `POST /sessions/:id/browser/input` — 🖱️ clique, rolagem, tecla ou texto da pessoa na aba (ver `TLiveBrowserInput`). */
  async browserInput(req: Request, res: Response) {
    try {
      const body = (req.body ?? {}) as { events?: unknown }
      // ⚡ O lote (`{ events: [...] }`) da tela; o evento solto segue aceito.
      if (Array.isArray(body.events)) {
        if (!body.events.length || body.events.length > MAX_INPUT_BATCH) throw new HttpError(422, 'validation_error', `events must have 1 to ${MAX_INPUT_BATCH} items`)
        const events = body.events.map(parseBrowserInput)
        if (events.some((event) => !event)) throw new HttpError(422, 'validation_error', 'Invalid browser input')
        const browser = await this.requireOwnBrowser(req.params.id as string)
        const batch = await browser.inputBatch(events as TLiveBrowserInput[])
        res.json(ok({ done: true, ...batch }))
        return
      }
      const event = parseBrowserInput(req.body)
      if (!event) throw new HttpError(422, 'validation_error', 'Invalid browser input')
      const browser = await this.requireOwnBrowser(req.params.id as string)
      const result = await browser.input(event)
      res.json(ok({ done: true, ...(result ?? {}) }))
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.browserInput]')
    }
  }

  /** `POST /sessions/:id/browser/inspect { x, y, shot? }` — 🎯 o elemento em `x`, `y` (a seta da barra do navegador); `shot`: com o print. */
  async browserInspect(req: Request, res: Response) {
    try {
      const body = (req.body ?? {}) as { x?: unknown; y?: unknown; shot?: unknown }
      if (typeof body.x !== 'number' || typeof body.y !== 'number' || !Number.isFinite(body.x) || !Number.isFinite(body.y)) {
        throw new HttpError(422, 'validation_error', 'x and y are required numbers')
      }
      const browser = await this.requireOwnBrowser(req.params.id as string)
      // 📸 `shot: true` (o clique): o elemento vem com o print dele.
      res.json(ok({ element: (await browser.inspect(body.x, body.y, { shot: body.shot === true })) ?? null }))
    } catch (error: unknown) {
      this.sendFailure(res, error, '[AgentController.browserInspect]')
    }
  }

  /** Para de acompanhar o turno ao vivo no stream da caixa de entrada. */
  private unfollow(inbox: IInboxStream): void {
    inbox.unfollow?.()
    inbox.unfollow = undefined
    inbox.following = undefined
  }

  /**
   * O fim de um stream de eventos, UMA vez só: quando a conexão fecha, ou quando a conferência periódica falha.
   *
   * ⛔ O stream fica aberto por horas, e a credencial que o abriu pode deixar de valer no meio (a pessoa saiu, a conta
   * foi desativada, a sessão venceu, o acesso foi tirado). A cada `STREAM_RECHECK_MS` o `recheck` refaz a conferência
   * da abertura; se ela falha, o stream FECHA — quem reconecta recebe a resposta de quem é agora.
   */
  private guardStream(res: Response, stream: SseStream, recheck: () => Promise<void>, release: () => void): void {
    let open = true
    let busy = false
    // No contexto de quem abriu o stream (a credencial e a rota dele), dispare o relógio de onde disparar.
    const check = AsyncResource.bind(recheck)
    const close = () => {
      if (!open) return
      open = false
      clearInterval(timer)
      release()
      stream.close()
    }
    const timer = setInterval(() => {
      if (busy) return
      busy = true
      check()
        .catch(close)
        .finally(() => (busy = false))
    }, STREAM_RECHECK_MS)
    timer.unref?.()
    // Em `res`, não em `req` — ver `sendMessageAsStream`: o `close` do request dispara cedo demais.
    res.on('close', close)
  }

  /** Dono da conversa ou admin DO PROJETO dela (sem projeto, o do gateway), ou 404. A sessão viva primeiro: a conversa nova só chega ao banco no fim do primeiro turno. */
  private async requireLiveAccess(sessionId: string): Promise<IResolvedCaller> {
    const resolved = await this.requireCaller()
    let metadata: Record<string, unknown> | undefined
    let found = true
    try {
      metadata = (await this.usecases.getSession.execute(sessionId)).metadata
    } catch {
      const stored = await this.usecases.conversations.findSession(sessionId).catch(() => undefined)
      found = !!stored
      metadata = stored?.metadata
    }
    if (!found || !(this.ownsConversation(resolved, metadata) || (await this.administersConversation(metadata)))) throw new SessionNotFoundError(sessionId)
    return resolved
  }

  /** Assina o turno ao vivo da conversa e manda o que já está rodando. Devolve quem cancela. */
  private watchTurn(sessionId: string, emit: (type: string, data: object) => void, sayIdle: boolean): () => void {
    const live = this.usecases.live
    const unsubscribe =
      live?.subscribe(sessionId, (signal) => {
        if (signal.type === 'turn.started') emit(signal.type, { turn: signal.turn })
        else if (signal.type === 'turn.event') emit(signal.type, { event: signal.event })
        else if (signal.type === 'turn.suggestion') emit(signal.type, { index: signal.index, text: signal.text })
        else emit(signal.type, {})
      }) ?? (() => undefined)
    const current = live?.snapshot(sessionId)
    if (current) emit('turn.started', { turn: current })
    // Quem passa a acompanhar no meio de uma reconexão fica sabendo que o turno que via já acabou.
    else if (sayIdle) emit('turn.idle', {})
    return unsubscribe
  }

  /** ⛔ Teto de streams abertos por conta: cada um segura uma inscrição e um relógio de heartbeat. */
  private holdStream(key: string): boolean {
    const open = this.openStreams.get(key) ?? 0
    if (open >= streamsPerOwner()) return false
    this.openStreams.set(key, open + 1)
    return true
  }

  private releaseStream(key: string): void {
    const left = (this.openStreams.get(key) ?? 1) - 1
    if (left > 0) this.openStreams.set(key, left)
    else this.openStreams.delete(key)
  }

  /** As chaves de `metadata` que algum contêiner usa no egresso (`{meta:chave}`). */
  private egressMetadataKeys(): string[] {
    return this.usecases.catalog.mcp.list().flatMap((server) => metaPlaceholderKeys(server.container?.allowedHosts ?? []))
  }

  /**
   * O retrato agregado — totais, por modelo, por sinal e o custo estimado.
   *
   * ⛔ MESMA PORTA DO MONITOR. Não é conteúdo, mas é o retrato de quem usa e quanto custa — e isso
   * não é de qualquer um. Registrada ANTES de `/conversations/:id` para o `stats` nunca ser lido como id.
   */
  async conversationStats(_req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const view = await requireAnyAdmin(this.usecases.proof, 'conversationStats')
        // ⚖️ Só o que ele administra (o recorte vai para o banco).
        const stats = await this.usecases.conversations.stats(scopeOfView(view).scope)

        return toStatsDto(stats, (provider) => this.pricingOf(provider))
      },
      { message: 'Stats computed' },
    )
  }

  /** Os turnos de uma conversa gravada. Dono ou administrador; qualquer outro recebe 404. */
  async getConversationTurns(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        const { conversation, admin, owns } = await this.requireConversationAccess(id)
        const view = this.viewFor(admin)

        // ⚖️ A JANELA: com `limit`, só os mais recentes (antes de `before`); com `after`, os que vieram depois. Sem nada, todos.
        const window = turnWindowOf(req.query)
        const page = window
          ? this.usecases.conversations.listTurnsPage
            ? await this.usecases.conversations.listTurnsPage(id, window)
            : turnWindow(await this.usecases.conversations.listTurns(id), window)
          : undefined
        const turns = page?.turns ?? (await this.usecases.conversations.listTurns(id))

        // `agentId`: a tela sabe de quem é a conversa mesmo quando ela é de outro projeto que o atual (o autocompletar de `/`).
        // `conversation`: o cabeçalho (título, consumo, de quem foi delegada), para a conversa que NÃO está na caixa de
        // entrada — a delegada, a de outra pessoa aberta pelo admin.
        return {
          sessionId: id,
          agentId: conversation.agentId,
          conversation: toConversationDto(conversation, view),
          turns: turns.map((turn) => toTurnDto(turn, conversation, view)),
          ...(page ? { hasMore: page.hasMore } : {}),
          // ⚖️ O admin que abre a conversa de OUTRA pessoa só lê: mandar mensagem nela é recusado (ver `requireOwnedSession`).
          ...(owns ? {} : { readOnly: true }),
        }
      },
      { message: 'Turns listed' },
    )
  }

  /**
   * `GET /conversations/:id/search?q=` — 🔎 a frase nos pedidos e nas respostas da conversa inteira (sem acento e sem caixa),
   * do turno mais recente ao mais antigo, até 50 achados. Quem pode ler os turnos pode buscar; o que se vê é o mesmo dos turnos.
   */
  async searchConversation(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const query = typeof req.query?.q === 'string' ? req.query.q.slice(0, 200) : ''
      const { conversation, admin } = await this.requireConversationAccess(id)
      const view = this.viewFor(admin)
      const turns = (await this.usecases.conversations.listTurns(id)).map((turn) => ({ ...turn, ...toTurnDto(turn, conversation, view) }))
      const hits = searchTurns(turns, query)
      return { sessionId: id, query, hits: hits.map((hit) => ({ ...hit, at: hit.at.toISOString() })), ...(hits.length >= SEARCH_LIMIT ? { truncated: true } : {}) }
    })
  }

  /** A lista de tarefas da conversa (a do `update_todos`). Dono ou administrador; qualquer outro recebe 404. */
  async getConversationTodos(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireConversationAccess(id)
      const todos = (await this.usecases.conversations.todos?.(id)) ?? { items: [] }
      return { sessionId: id, items: todos.items, ...(todos.updatedAt ? { updatedAt: todos.updatedAt } : {}) }
    })
  }

  /**
   * As vigias ATIVAS da conversa (ver `Watch.Model`): o que o agente deixou o gateway conferindo. ⛔ Só a conversa de quem
   * pede (de outra pessoa é 404, como o resto da sessão): a vigia mostra o comando que o agente roda.
   */
  /** `GET /sessions/:id/host-approvals` — 🖥️ os comandos que o agente de máquina espera a pessoa aprovar (sem nada secreto). */
  async listHostApprovals(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireOwnedConversation(id)
      return (this.usecases.hostApprovals?.pending(id) ?? []).map((approval) => ({
        id: approval.id,
        ...(approval.agentId ? { agentId: approval.agentId } : {}),
        command: this.usecases.maskText?.(approval.command) ?? approval.command,
        reason: approval.reason,
        password: approval.password,
        createdAt: approval.createdAt,
        expiresAt: approval.expiresAt,
      }))
    })
  }

  /**
   * `POST /sessions/:id/host-approvals/:approvalId { approve, password? }` — 🖥️ a resposta da pessoa. ⛔ Só de quem é a
   * conversa e só na TELA (token e agente: 403): o agente não aprova o próprio pedido. A senha vai direto para o comando.
   */
  async answerHostApproval(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const { resolved } = await this.requireOwnedConversation(id)
      if (!(viaSessionCookie(res) && !viaAccessToken(res))) throw new HttpError(403, 'forbidden', 'Só quem é dono da conversa, entrando pela tela, aprova o comando.')
      const body = parseBody(hostApprovalSchema, req.body)
      const by = resolved.identity?.email ?? resolved.identity?.id
      const answered = this.usecases.hostApprovals?.answer(id, req.params.approvalId as string, {
        approved: body.approve,
        ...(body.approve && body.password ? { password: body.password } : {}),
        ...(by ? { by } : {}),
      })
      if (!answered) throw new HttpError(404, 'not_found', 'Este pedido já não existe: foi respondido, venceu ou o turno acabou.')
      return { approved: body.approve }
    })
  }

  async listWatches(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireOwnedConversation(id)
      const active = (this.usecases.watches?.list(id, 50) ?? []).filter((watch) => watch.status === 'active')
      return { sessionId: id, watches: active.map((watch) => this.toWatchDto(watch)) }
    })
  }

  /**
   * `GET /conversations/activity?ids=a,b` — o que roda EM SEGUNDO PLANO em cada conversa, fora do turno: vigias armadas,
   * processos em segundo plano e outros agentes trabalhando num pedido dela (a conversa filha rodando). É o que a lista
   * mostra para a conversa não parecer parada. Só as da pessoa; as outras, e as sem nada, ficam de fora.
   */
  async conversationActivity(req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireCaller()
      const ids = [
        ...new Set(
          String(req.query.ids ?? '')
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ].slice(0, ACTIVITY_MAX_IDS)
      const live = await this.usecases.listSessions.execute()
      const waitingOn = new Map<string, number>()
      for (const session of live) {
        const parent = session.metadata?.delegatedBy
        if (typeof parent === 'string' && session.status === 'running') waitingOn.set(parent, (waitingOn.get(parent) ?? 0) + 1)
      }
      const activity: Record<string, { watches: number; processes: number; agents: number; plans?: { waiting: number; total: number }; doing?: number }> = {}
      for (const id of ids) {
        const owned = await this.requireOwnedConversation(id).then(
          () => true,
          () => false,
        )
        if (!owned) continue
        const watches = (this.usecases.watches?.list(id, 50) ?? []).filter((watch) => watch.status === 'active').length
        const processes = this.usecases.processes?.(id) ?? 0
        const agents = waitingOn.get(id) ?? 0
        // 📋 Os planos esperando aprovação (`review`, de quantos: o selo 1/3) e os itens do quadro em andamento (`doing`).
        const panel = await this.usecases.conversations.panel?.(id).catch(() => undefined)
        const plans = (panel?.plans ?? []).filter((plan) => plan.status !== 'dropped')
        const waiting = plans.filter((plan) => plan.status === 'review').length
        const doing = (panel?.items ?? []).filter((item) => item.status === 'doing').length
        const planned = waiting ? { waiting, total: plans.length } : undefined
        if (watches || processes || agents || planned || doing) activity[id] = { watches, processes, agents, ...(planned ? { plans: planned } : {}), ...(doing ? { doing } : {}) }
      }
      return activity
    })
  }

  /** A pessoa cancela uma vigia da conversa dela, pela tela. A vigia encerrada (ou de outra conversa) é 404. */
  async stopWatch(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const watchId = req.params.watchId as string
      await this.requireOwnedConversation(id)
      const stopped = this.usecases.watches?.stop(id, watchId, 'cancelada pela pessoa, na tela')
      if (!stopped) throw new HttpError(404, 'not_found', `Watch not found: ${watchId}`)
      return this.toWatchDto(stopped)
    })
  }

  private toWatchDto(watch: IWatch) {
    return {
      id: watch.id,
      kind: watch.kind,
      label: watch.label,
      ...(watch.command ? { command: this.usecases.maskText?.(watch.command) ?? watch.command } : {}),
      ...(watch.titleMatches ? { titleMatches: watch.titleMatches } : {}),
      ...(watch.everySeconds ? { everySeconds: watch.everySeconds } : {}),
      status: watch.status,
      createdAt: watch.createdAt,
      deadlineAt: watch.deadlineAt,
      checks: watch.checks,
      ...(watch.endReason ? { endReason: watch.endReason } : {}),
    }
  }

  /**
   * Abre ou fecha a conversa por link. Dono ou administrador.
   *
   * ⚠️ O administrador também pode: quem já lê a conversa inteira não ganha poder novo
   * compartilhando-a. O que não pode é um terceiro abrir a conversa de outro por conhecer o id.
   *
   * O `shareId` nasce no primeiro compartilhamento e é REUSADO: religar devolve o mesmo link, e
   * desligar não o apaga — só a leitura pública passa a recusá-lo.
   */
  async shareConversation(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        const { conversation } = await this.requireConversationAccess(id)
        const { shared } = parseBody(shareConversationSchema, req.body)

        const shareId = conversation.shareId ?? newShareId()
        await this.usecases.conversations.setShared(id, shared, shared ? shareId : undefined)

        return { sessionId: id, shared, shareId: shared ? shareId : undefined }
      },
      { message: 'Conversation sharing updated' },
    )
  }

  /**
   * A conversa compartilhada, para quem NÃO tem credencial. A única rota desta API sem dono (ver
   * `PUBLIC_PATHS`).
   *
   * ⛔ SÓ LEITURA, e só a projeção pública — ver `toSharedConversation`. Devolver o turno gravado
   * publicaria retorno cru de ferramenta, raciocínio do modelo, anexos e o rótulo da conversa.
   *
   * ⚠️ NÃO EXISTE e NÃO COMPARTILHADA respondem IGUAL (404): distinguir contaria a quem sondasse quais
   * links existem. O `:id` é o `shareId`; o id da sessão não abre nada por aqui.
   */
  async getSharedConversation(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const conversation = await this.usecases.conversations.findByShareId(req.params.id as string)
        if (!conversation?.shared || !conversation.shareId) throw new HttpError(404, 'not_found', 'Shared conversation not found')

        const turns = await this.usecases.conversations.listTurns(conversation.id)

        return toSharedConversation({ ...conversation, shareId: conversation.shareId }, turns)
      },
      { message: 'Shared conversation' },
    )
  }

  /**
   * Apaga o registro (cabeçalho e turnos). Dono ou administrador.
   *
   * ⚠️ A sessão VIVA, se houver, segue: quem a encerra é `DELETE /sessions/:id`. São coisas distintas.
   */
  /**
   * `PUT /conversations/:id/archive { archived }` — ⚖️ ARQUIVAR não apaga: a conversa sai da caixa de entrada (fica em
   * "Arquivadas"), não é retomada sozinha (a delegação recusa) e volta ao desarquivar — ou quando a pessoa manda mensagem
   * nela. Quem pode é quem pode apagar.
   */
  /**
   * `PATCH /conversations/:id { title }` — renomeia. Quem pode é quem pode arquivar. A conversa que ainda não tem turno
   * (a sessão viva, fora do banco) guarda o título para o primeiro turno — e o turno que roda o primeiro também.
   */
  async renameConversation(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const { title } = parseBody(renameConversationSchema, req.body)
      const stored = await this.usecases.conversations.findSession(id).catch(() => undefined)
      if (stored) await this.requireConversationAccess(id)
      else await this.requireOwnedSession(id)
      const live = await this.usecases.getSession.execute(id).catch(() => undefined)
      if (live && (live.turns === 0 || (live.turns === 1 && live.status === 'running'))) this.usecases.sendMessage.chooseTitle(id, title)
      if (stored) await this.usecases.conversations.setTitle?.(id, title)
      return { id, title }
    })
  }

  /** 💬 As mensagens são da PESSOA que as recebeu: sem conta, nada (nem o admin vê a caixa dos outros). */
  private async messagesOf(): Promise<{ service: PersonMessagesService; recipientId: string; email?: string }> {
    const service = this.usecases.personMessages
    if (!service) throw new HttpError(404, 'not_found', 'Not found')
    const owner = ownerOf(await this.requireCaller())
    const recipientId = owner?.id
    if (!recipientId) throw new HttpError(401, 'unauthorized', 'Sign in to see your messages')
    return { service, recipientId, email: owner.email }
  }

  /**
   * 🔌 O item é de um projeto conectado? Só quando NÃO é um item daqui (o daqui vale sempre, como antes) e a origem de uma das
   * conexões DA CONTA o tem. Devolve o projeto e, de graça, as mensagens dele.
   */
  private async remoteItemOf(service: PersonMessagesService, recipientId: string, email: string | undefined, key: string) {
    const connections = this.usecases.connections
    if (!connections || service.resolve(recipientId, key)) return undefined
    return connections.findMessage(email, key)
  }

  /** A recusa da origem (404, 422…) na língua daqui; a queda dela já vem como `ProjectConnectionError`. */
  private async remote<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error: unknown) {
      if (!(error instanceof RemoteRequestError)) throw error
      const details = Array.isArray(error.details) ? error.details : undefined
      throw new HttpError(error.status, error.status === 404 ? 'not_found' : 'validation_error', error.message, details)
    }
  }

  /** 📱 O aviso no aparelho é da pessoa, ligado pela tela dela (nunca por um token de integração). */
  private async pushOf(res: Response): Promise<{ push: WebPushSender; userId: string }> {
    const push = this.usecases.push
    if (!push) throw new HttpError(404, 'not_found', 'Not found')
    if (!fromScreen(res)) throw new HttpError(403, 'forbidden', 'Push notifications are turned on from the screen')
    const userId = ownerOf(await this.requireCaller())?.id
    if (!userId) throw new HttpError(401, 'unauthorized', 'Sign in to receive notifications')
    return { push, userId }
  }

  /** `GET /push/key` — 📱 a chave pública VAPID (para o navegador assinar) e quantos aparelhos da pessoa recebem. */
  async pushKey(_req: Request, res: Response) {
    await this.respond(res, async () => {
      const { push, userId } = await this.pushOf(res)
      return { publicKey: push.publicKey(), devices: push.devices(userId) }
    })
  }

  /** `POST /push/subscriptions { endpoint, keys }` — 📱 este aparelho passa a receber o aviso de mensagem nova. */
  async pushSubscribe(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { push, userId } = await this.pushOf(res)
      try {
        push.subscribe(userId, (req.body ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }, String(req.headers['user-agent'] ?? ''))
      } catch (error) {
        if (error instanceof PushError) throw new HttpError(422, 'validation_error', error.message)
        throw error
      }
      return { devices: push.devices(userId) }
    })
  }

  /** `DELETE /push/subscriptions { endpoint }` — 📱 este aparelho para de receber. */
  async pushUnsubscribe(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { push, userId } = await this.pushOf(res)
      const endpoint = (req.body as { endpoint?: unknown } | undefined)?.endpoint
      if (typeof endpoint === 'string') push.unsubscribe(userId, endpoint)
      return { devices: push.devices(userId) }
    })
  }

  /** 🔐 A configuração do push é do administrador, pela tela (a privada entra por aqui e nunca volta). */
  private async pushAdmin(res: Response, operation: string): Promise<WebPushSender> {
    const push = this.usecases.push
    if (!push) throw new HttpError(404, 'not_found', 'Not found')
    if (!fromScreen(res)) throw new HttpError(403, 'forbidden', 'Push settings are changed from the screen')
    await this.requireAdmin(operation)
    return push
  }

  /** `GET /push/config` — 🔐 a chave pública VAPID, o contato e quantos aparelhos recebem. */
  async pushConfig(_req: Request, res: Response) {
    await this.respond(res, async () => (await this.pushAdmin(res, 'pushConfig')).config())
  }

  /** `PUT /push/config { contact?, publicKey?, privateKey? }` — 🔐 o contato e, se vier, o par VAPID trazido de fora. */
  async updatePushConfig(req: Request, res: Response) {
    await this.respond(res, async () => {
      const push = await this.pushAdmin(res, 'updatePushConfig')
      const body = (req.body ?? {}) as { contact?: unknown; publicKey?: unknown; privateKey?: unknown }
      try {
        if (body.contact !== undefined) push.setContact(typeof body.contact === 'string' ? body.contact : undefined)
        if (body.publicKey !== undefined || body.privateKey !== undefined) {
          if (typeof body.publicKey !== 'string' || typeof body.privateKey !== 'string') throw new PushError('send publicKey and privateKey together')
          push.importKeys(body.publicKey, body.privateKey)
        }
      } catch (error) {
        if (error instanceof PushError) throw new HttpError(422, 'validation_error', error.message)
        throw error
      }
      return push.config()
    })
  }

  /** `POST /push/config/rotate` — 🔐 um par VAPID novo; os aparelhos precisam religar o aviso. */
  async rotatePushKeys(_req: Request, res: Response) {
    await this.respond(res, async () => {
      const push = await this.pushAdmin(res, 'rotatePushKeys')
      push.rotate()
      return push.config()
    })
  }

  /** `GET /messages?archived=1` — 💬 os fios da pessoa (um por conversa que lhe escreveu), o mais recente primeiro, e o total não lido. */
  async listMessages(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId, email } = await this.messagesOf()
      const archived = req.query?.archived === '1' || req.query?.archived === 'true'
      const local = service.threads(recipientId, archived)
      // 🔌 As da origem (só da conta que conectou) entram juntas, cada uma com a sua `origin`; o mais recente primeiro.
      const remote = this.usecases.connections ? await this.usecases.connections.remoteInbox(email, archived) : undefined
      const unread = service.unread(recipientId)
      const pending = service.pending(recipientId)
      if (!remote?.threads.length) return { threads: local, unread: unread + (remote?.unread ?? 0), pending: pending + (remote?.pending ?? 0) }
      const threads = [...local, ...remote.threads].sort((a, b) => new Date(b.last.createdAt).getTime() - new Date(a.last.createdAt).getTime())
      return { threads, unread: unread + remote.unread, pending: pending + remote.pending }
    })
  }

  /** `GET /messages/:conversationId` — 💬 as mensagens de um fio da pessoa, em ordem. */
  async messageThread(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId, email } = await this.messagesOf()
      const key = req.params.conversationId as string
      const messages = service.thread(recipientId, key)
      if (!messages.length) {
        const remote = await this.remoteItemOf(service, recipientId, email, key)
        if (remote) return { messages: remote.messages }
        throw new HttpError(404, 'not_found', 'Not found')
      }
      return { messages }
    })
  }

  /** `POST /messages/:conversationId/read` — 💬 a pessoa abriu o fio. */
  async readMessages(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId, email } = await this.messagesOf()
      const key = req.params.conversationId as string
      const remote = await this.remoteItemOf(service, recipientId, email, key)
      if (remote) return { unread: service.unread(recipientId) + (await this.remote(() => this.usecases.connections!.readRemoteMessage(remote.projectId, key))).unread }
      service.markRead(recipientId, key)
      return { unread: service.unread(recipientId) }
    })
  }

  /** `PUT /messages/:conversationId/archive { archived }` — 💬 arquiva (ou desarquiva) o fio; mensagem nova o reabre. */
  /** 📬 Os agentes que leem a MINHA caixa (cada um num projeto). Só a de quem está logado. */
  async listInboxGrants(_req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId } = await this.messagesOf()
      return {
        grants: service.inboxGrants(recipientId).map((grant) => ({
          agentId: grant.agentId,
          agentName: this.agents.get(grant.agentId)?.name ?? grant.agentId,
          projectId: grant.projectId,
          createdAt: grant.createdAt.toISOString(),
        })),
      }
    })
  }

  /**
   * 📬 Libero a um agente a leitura da MINHA caixa, num projeto meu. ⛔ O dono é sempre quem está logado: não há como
   * liberar a caixa de outra pessoa. O projeto tem de ser da pessoa e o agente tem de atender nele.
   */
  async grantInbox(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId } = await this.messagesOf()
      const body = (req.body ?? {}) as { agentId?: unknown; projectId?: unknown }
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
      const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : ''
      if (!agentId || !projectId)
        throw new HttpError(422, 'validation_error', 'agentId and projectId are required', [
          ...(agentId ? [] : [{ field: 'agentId', message: 'required' }]),
          ...(projectId ? [] : [{ field: 'projectId', message: 'required' }]),
        ])
      const caller = this.callerOf(await this.requireCaller())
      // ⛔ Liberar um agente para ler a caixa da pessoa é só na TELA (nem token nem agente), como as outras liberações.
      if (!fromScreen(res)) throw new HttpError(403, 'forbidden', 'Só a própria pessoa, entrando pela tela, libera um agente para ler a caixa dela.')
      this.requireProject(caller, projectId)
      const agent = this.agents.get(agentId)
      if (!agent || !this.agentVisible(agent, caller, projectId)) throw new AgentNotFoundError(agentId)
      try {
        service.setInboxGrant(recipientId, agentId, projectId, true)
      } catch (error: unknown) {
        if (error instanceof PersonMessageError) throw new HttpError(422, 'validation_error', error.message, [{ field: error.field ?? 'projectId', message: error.message }])
        throw error
      }
      return { agentId, projectId }
    })
  }

  /** 📬 Tiro a leitura da MINHA caixa de um agente num projeto. */
  async revokeInbox(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId } = await this.messagesOf()
      service.setInboxGrant(recipientId, req.params.agentId as string, req.params.projectId as string, false)
      return { removed: true }
    })
  }

  async archiveMessages(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId, email } = await this.messagesOf()
      const key = req.params.conversationId as string
      const archived = (req.body as { archived?: unknown } | undefined)?.archived !== false
      const remote = await this.remoteItemOf(service, recipientId, email, key)
      if (remote)
        return { unread: service.unread(recipientId) + (await this.remote(() => this.usecases.connections!.archiveRemoteMessage(remote.projectId, key, archived))).unread }
      service.setArchived(recipientId, key, archived)
      return { unread: service.unread(recipientId) }
    })
  }

  /**
   * `POST /messages/:conversationId/reply { message, replyTo?, resolve? }` (`resolve: true` = "Responder e resolver": o pedido vai a resolvido pela pessoa) — 💬 a pessoa responde pela caixa: a resposta entra na conversa de
   * origem como mensagem dela (mesmo na conversa de OUTRA pessoa — quem recebeu o fio foi chamado pelo agente) e o turno
   * roda no servidor; o que o agente responder volta para o fio. Turno rodando: a resposta entra na fila dele.
   */
  async replyMessage(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const { service, recipientId, email } = await this.messagesOf()
        // O id do item: o de um pedido (a resposta é a ele) ou o da conversa.
        const key = req.params.conversationId as string
        // 📎 Os anexos com as mesmas regras do `POST /sessions/:id/messages` (quantos, o tamanho, o formato).
        const { message: text, files } = parseBody(replyMessageSchema, req.body ?? {})
        const replyTo = replyToOf(req.body)
        const resolve = resolveOf(req.body)
        // 🔌 Item da origem: a resposta vai para lá, e é lá que ela entra na conversa.
        const remote = await this.remoteItemOf(service, recipientId, email, key)
        if (remote) {
          if (!text.trim()) throw new HttpError(422, 'validation_error', 'message is required')
          if (files?.length)
            throw new HttpError(422, 'validation_error', 'attachments do not reach a connected project yet', [{ field: 'files', message: 'not supported for a connected project' }])
          return this.remote(() => this.usecases.connections!.replyRemoteMessage(remote.projectId, key, text, replyTo, resolve))
        }
        const resolved = await this.requireCaller()
        const authorName = (resolved.identity as { name?: string } | undefined)?.name || resolved.identity?.email || 'a pessoa'
        return this.replyAs({ recipientId, key, text, replyTo, authorName, files, resolve })
      },
      { status: 202, message: 'Reply sent to the conversation' },
    )
  }

  /**
   * 💬 O núcleo da resposta pela caixa (a rota daqui e a `/connect/:projectId/messages/:key/reply` da origem): confere o item da
   * pessoa, grava a resposta no fio, RETOMA a conversa se ela saiu da memória e roda o turno (ou entra na fila dele).
   */
  async replyAs(input: {
    recipientId: string
    key: string
    text: string
    replyTo?: string
    authorName: string
    files?: IFileAttachment[]
    resolve?: boolean
  }): Promise<{ queued: boolean }> {
    const service = this.usecases.personMessages
    if (!service) throw new HttpError(404, 'not_found', 'Not found')
    const { recipientId, key: conversationId, text, replyTo } = input
    // A conversa primeiro: se ela não roda mais, a resposta nem entra no fio (não fica "respondido" sem ter ido).
    if (!service.thread(recipientId, conversationId).length) throw new HttpError(404, 'not_found', 'Not found')
    const files = input.files?.length ? input.files : undefined
    if (!text.trim() && !files) throw new HttpError(422, 'validation_error', 'message is required')
    try {
      service.checkReplyTo(recipientId, conversationId, replyTo)
    } catch (error: unknown) {
      if (error instanceof PersonMessageError && error.field) throw new HttpError(422, 'validation_error', error.message, [{ field: error.field, message: error.message }])
      throw error
    }
    const session = await this.sessionForReply(service.resolve(recipientId, conversationId)?.conversationId ?? conversationId)
    let reply: { input: string; agentId: string; conversationId: string; requestId?: string }
    try {
      reply = service.reply(
        recipientId,
        conversationId,
        text,
        input.authorName,
        replyTo,
        files?.map((file) => ({ name: file.name, mimeType: file.mimeType, size: base64Bytes(file.data) })),
        input.resolve === true,
      )
    } catch (error: unknown) {
      if (error instanceof PersonMessageError && error.field) throw new HttpError(422, 'validation_error', error.message, [{ field: error.field, message: error.message }])
      throw new HttpError(
        error instanceof Error && /no such thread/.test(error.message) ? 404 : 422,
        error instanceof Error && /no such thread/.test(error.message) ? 'not_found' : 'validation_error',
        error instanceof Error ? error.message : String(error),
      )
    }
    const message: IMessageInput = { text: reply.input, ...(files ? { files } : {}) }
    // 🎯 O pedido respondido espera o fim do turno: o agente responde a ele com `notify` + `replyTo`, ou recebe o texto final.
    this.replyMirror?.expect(reply.conversationId, reply.requestId)
    // Conversa rodando: entra na fila do turno (os anexos juntos, na rodada seguinte); quando ela parar, fecha os pedidos.
    if (session.status === 'running' || this.liveTurns.has(reply.conversationId)) {
      this.usecases.sendMessage.enqueue(reply.conversationId, reply.input, files)
      void this.replyMirror?.whenIdle(reply.conversationId, reply.agentId)
      return { queued: true }
    }
    const { done } = this.launch(reply.conversationId, session, message, undefined)
    void done.then(() => this.mirrorFinished(reply.conversationId, reply.agentId)).catch(() => undefined)
    return { queued: false }
  }

  /**
   * 💬 A conversa que a resposta continua. Fora da memória (expirou, ou o gateway reiniciou), ela é RETOMADA da gravada,
   * como no envio normal: antes, responder depois de um deploy dava "Session not found". Quem pode responder já foi
   * conferido pelo item (a mensagem é da pessoa).
   */
  private async sessionForReply(conversationId: string): Promise<{ status: string; turns: number }> {
    try {
      return await this.usecases.getSession.execute(conversationId)
    } catch (error: unknown) {
      const stored = this.usecases.resumeSession ? await this.usecases.conversations.findSession(conversationId).catch(() => undefined) : undefined
      // 🗑️ A conversa foi APAGADA (ou nunca foi gravada): a mensagem segue na caixa, mas não há para onde a resposta ir.
      // Antes vazava o "Session not found" cru; agora o motivo, e a tela diz o que fazer (resolver ou arquivar o item).
      if (!stored && this.usecases.resumeSession)
        throw new HttpError(
          410,
          'conversation_deleted',
          'The conversation of this message no longer exists (it was deleted), so it cannot receive replies. Resolve or archive the item.',
        )
      if (!stored) throw error
      const view = await adminView(this.usecases.proof)
      // 🧵 A mensagem pode ter vindo de um subagente: a conversa dele volta como filha da mãe (a pessoa responde a ele).
      await this.usecases.resumeSession!.execute(stored, !!view && administers(view, this.agents.get(stored.agentId)?.projectId), { asChild: true })
      return this.usecases.getSession.execute(conversationId)
    }
  }

  /** `PUT /messages/:conversationId/:messageId/status { status }` — 📌 a pessoa dá o pedido por tratado (`resolved`) ou o reabre (`pending`). */
  async setMessageStatus(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { service, recipientId, email } = await this.messagesOf()
      const status = (req.body as { status?: unknown } | undefined)?.status
      if (status !== 'resolved' && status !== 'pending')
        throw new HttpError(422, 'validation_error', 'status must be resolved or pending', [{ field: 'status', message: 'resolved or pending' }])
      const remote = await this.remoteItemOf(service, recipientId, email, req.params.conversationId as string)
      if (remote) {
        const done = await this.remote(() =>
          this.usecases.connections!.setRemoteMessageStatus(remote.projectId, req.params.conversationId as string, req.params.messageId as string, status),
        )
        return { status, pending: service.pending(recipientId) + done.pending }
      }
      try {
        service.setStatus(recipientId, req.params.conversationId as string, req.params.messageId as string, status)
      } catch (error: unknown) {
        if (!(error instanceof PersonMessageError)) throw error
        if (error.field) throw new HttpError(422, 'validation_error', error.message, [{ field: error.field, message: error.message }])
        throw new HttpError(404, 'not_found', 'Not found')
      }
      return { status, pending: service.pending(recipientId) }
    })
  }

  /** 💬 O turno que a resposta abriu terminou: o texto dele volta para o fio (a menos que o agente já tenha escrito com `notify`). */
  private mirrorFinished(conversationId: string, agentId: string): void {
    const finished = this.finishedTurns.get(conversationId) as { turn: number; tools?: string[]; status?: string; error?: string; text?: string } | undefined
    if (!finished) return
    this.replyMirror?.settle(conversationId, agentId, {
      index: finished.turn,
      text: finished.text ?? '',
      notified: (finished.tools ?? []).includes(NOTIFY_TOOL),
      ...(finished.status === 'error' ? { error: finished.error ?? '' } : {}),
    })
  }

  async archiveConversation(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const { resolved } = await this.requireConversationAccess(id)
      const archived = (req.body as { archived?: unknown } | undefined)?.archived !== false
      if (!this.usecases.conversations.setArchived) throw new HttpError(404, 'not_found', 'Not found')
      await this.usecases.conversations.setArchived(id, archived, resolved.identity?.email ?? resolved.identity?.id)
      return { id, archived }
    })
  }

  /**
   * `GET /system/processes` — 🔭 o explorador de processos (só admin do gateway): cada comando de agente em curso com a CPU e a
   * memória de agora, quem o abriu (pessoa, projeto, agente, conversa), e os processos da máquina fora deles. Só leitura.
   */
  async listProcesses(_req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireAdmin('listProcesses')
      const snapshot = await processRegistry().fresh()
      const owners = new Map<string, string | undefined>()
      for (const sessionId of new Set(snapshot.commands.map((item) => item.sessionId).filter((id): id is string => !!id))) {
        const metadata = await this.usecases.getSession
          .execute(sessionId)
          .then((session) => session.metadata)
          .catch(() => undefined)
        const owner = metadata?.owner as { id?: unknown; email?: unknown } | undefined
        const label = typeof owner?.email === 'string' && owner.email ? owner.email : typeof owner?.id === 'string' ? owner.id : undefined
        owners.set(sessionId, label)
      }
      const projectName = (id: string | undefined) => {
        if (!id || !this.usecases.projects?.exists(id)) return undefined
        return this.usecases.projects.get(id).name
      }
      return {
        ...snapshot,
        commands: snapshot.commands.map((item) => {
          const user = item.sessionId ? owners.get(item.sessionId) : undefined
          const agentName = item.agentId ? this.agents.get(item.agentId)?.name : undefined
          const project = projectName(item.projectId)
          return { ...item, ...(user ? { user } : {}), ...(agentName ? { agentName } : {}), ...(project ? { projectName: project } : {}) }
        }),
      }
    })
  }

  /**
   * `GET /errors?days=&agentId=&tool=&kind=&limit=` — ⚖️ O REGISTRO DE ERROS (ver `ErrorLog.Model`): o que falhou nas
   * conversas, do mais recente, com as contagens por tipo e por ferramenta. Só admin (as mensagens são de todo mundo).
   */
  async listErrors(req: Request, res: Response) {
    await this.respond(res, async () => {
      const view = await requireAnyAdmin(this.usecases.proof, 'listErrors')
      const query = req.query as Record<string, unknown>
      const days = Number.parseInt(String(query.days ?? ''), 10)
      const limit = Number.parseInt(String(query.limit ?? ''), 10)
      const id = (value: unknown) => (typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value) ? value : undefined)
      const kind = ERROR_KINDS.find((item) => item === query.kind)
      const since = new Date(Date.now() - (Number.isFinite(days) && days > 0 ? Math.min(days, 90) : 7) * 86_400_000)
      const wanted = Number.isFinite(limit) && limit > 0 ? limit : undefined
      const log = (await this.usecases.conversations.errors?.({
        since,
        ...(id(query.agentId) ? { agentId: id(query.agentId) } : {}),
        ...(id(query.tool) ? { tool: id(query.tool) } : {}),
        ...(kind ? { kind } : {}),
        ...(wanted ? { limit: wanted } : {}),
        // ⛔ A mensagem de erro é conteúdo da conversa: só a das conversas que ele administra (o recorte vai para o banco).
        ...scopeOfView(view),
      })) ?? { items: [], byKind: { tool: 0, turn: 0, aborted: 0, refused: 0 }, byTool: [] }
      return log
    })
  }

  /**
   * `GET /conversations/:id/panel` (`?format=md` = o Markdown) e `PATCH /conversations/:id/panel { op, … }` — ⚖️ o PAINEL
   * DA CONVERSA (ver `ConversationPanel.Model`): o agente o mantém pela ferramenta; aqui a pessoa lê e corrige (reordena,
   * descarta, reabre). Quem pode é quem pode ver a conversa.
   */
  async getConversationPanel(req: Request, res: Response) {
    const id = req.params.id as string
    if (req.query.format === 'md') {
      try {
        await this.requireConversationAccess(id)
        const panel = (await this.usecases.conversations.panel?.(id)) ?? emptyPanel()
        res.type('text/markdown').send(panelMarkdown(panel))
      } catch (error: unknown) {
        this.sendFailure(res, error, '[AgentController.getConversationPanel]')
      }
      return
    }
    await this.respond(res, async () => {
      await this.requireConversationAccess(id)
      return (await this.usecases.conversations.panel?.(id)) ?? emptyPanel()
    })
  }

  async updateConversationPanel(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      const { resolved } = await this.requireConversationAccess(id)
      if (!this.usecases.conversations.panel || !this.usecases.conversations.savePanel) throw new HttpError(404, 'not_found', 'Not found')
      const current = await this.usecases.conversations.panel(id)
      let next
      try {
        next = applyPanelOp(current, req.body as TPanelOp, { by: resolved.identity?.email ?? resolved.identity?.id ?? 'pessoa', now: new Date(), actor: 'person' })
      } catch (error: unknown) {
        throw new HttpError(422, 'validation_error', error instanceof Error ? error.message : String(error))
      }
      await this.usecases.conversations.savePanel(id, next.panel)
      // ⚖️ A decisão da pessoa (plano aprovado, ajustes, resposta) avisa a conversa sozinha, sem ela digitar.
      const decision = boardDecisionOf(next.panel, req.body as TPanelOp, 'person')
      if (decision) this.boardNotices?.decided(id, decision)
      return next.panel
    })
  }

  /** O ouvinte das decisões do board (ver `BoardDecisionNoticeService`); montado na fábrica. */
  private boardNotices: { decided(conversationId: string, decision: TBoardDecision): void } | undefined

  useBoardNotices(notices: { decided(conversationId: string, decision: TBoardDecision): void }): void {
    this.boardNotices = notices
  }

  /**
   * O AVISO de decisões do board: só a conversa de quem decidiu (`requireOwnedConversation`: o admin que olha a de outra pessoa
   * não dispara; conversa que sumiu ou arquivada, nada). Marca as decisões como vistas ANTES, para o começo do turno não as
   * repetir; se o aviso não entrou, desfaz a marca e o próximo turno as leva.
   */
  async boardNotice(conversationId: string, ids: readonly string[], render: () => string): Promise<'queued' | 'turn' | 'archived'> {
    const repository = this.usecases.conversations
    if (!repository.panel || !repository.savePanel) throw new HttpError(404, 'not_found', 'Not found')
    await this.requireOwnedConversation(conversationId)
    const mark = async (delivered: boolean) =>
      repository.savePanel!(conversationId, markAnswersDelivered((await repository.panel!(conversationId)) ?? emptyPanel(), ids, delivered))
    await mark(true)
    try {
      const result = await this.serverNotice(conversationId, render())
      if (result === 'archived') await mark(false)
      return result
    } catch (error: unknown) {
      await mark(false).catch(() => undefined)
      throw error
    }
  }

  /** `GET /conversations/:id/files`: os arquivos que o agente entregou (ver `ConversationFile.Model`), sem o conteúdo. */
  async listConversationFiles(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireConversationAccess(id)
      return (await this.usecases.conversations.files?.(id)) ?? []
    })
  }

  /**
   * `GET /conversations/:id/files/:fileId`: o download. ⛔ Quem pode é quem vê a conversa. Sempre como ANEXO e sem
   * interpretar (`nosniff`, CSP fechada): um HTML ou SVG entregue não roda na origem do gateway.
   */
  async downloadConversationFile(req: Request, res: Response) {
    await this.sendConversationFile(req, res, 'attachment')
  }

  /**
   * `GET /conversations/:id/files/:fileId/view`: o conteúdo para o VISUALIZADOR da tela, que o busca com `fetch` e monta
   * um blob (nunca abre esta URL no documento do gateway). ⛔ A mesma regra de acesso do download. `inline` só diz que
   * é para ver; quem abrir a URL direto continua sem script nem recurso (`sandbox; default-src 'none'`, `nosniff`).
   */
  async viewConversationFile(req: Request, res: Response) {
    await this.sendConversationFile(req, res, 'inline')
  }

  private async sendConversationFile(req: Request, res: Response, disposition: 'attachment' | 'inline') {
    try {
      const id = req.params.id as string
      await this.requireConversationAccess(id)
      const found = await this.usecases.conversations.file?.(id, req.params.fileId as string)
      if (!found) throw new HttpError(404, 'not_found', 'File not found')
      const ascii = found.file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
      res.setHeader('Content-Type', found.file.mime)
      res.setHeader('Content-Disposition', `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(found.file.name)}`)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
      res.setHeader('Cache-Control', 'private, no-store')
      res.send(found.data)
    } catch (error: unknown) {
      this.sendFailure(res, error, `[AgentController.${disposition === 'inline' ? 'viewConversationFile' : 'downloadConversationFile'}]`)
    }
  }

  async deleteConversation(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        const { resolved } = await this.requireConversationAccess(id)

        await this.usecases.conversations.deleteSession(id, resolved.identity?.email ?? resolved.identity?.id)
        void this.personBrowsers().closeFor(id)
        return null
      },
      { message: 'Conversation deleted' },
    )
  }

  async listSessions(_req: Request, res: Response) {
    // ⛔ SÓ AS DO PRÓPRIO CHAMADOR. Listar tudo entregaria os ids vivos de todo mundo, e o id é a
    // única coisa que separa uma pessoa de dirigir a sessão de outra.
    await this.respond(res, async () => {
      const resolved = await this.requireCaller()

      return (await this.usecases.listSessions.execute()).filter((session) => this.ownsConversation(resolved, session.metadata)).map(toSessionDto)
    })
  }

  async getSession(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireOwnedSession(id)

      const session = await this.usecases.getSession.execute(id)
      const place = this.placeOf(session.metadata)
      return { ...toSessionDto(session), ...(place ? { place } : {}) }
    })
  }

  async deleteSession(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        await this.requireOwnedSession(id)

        await this.usecases.deleteSession.execute(id)
        // Os processos em segundo plano da conversa vão junto.
        this.usecases.sessionEnded?.(id)
        void this.personBrowsers().closeFor(id)
        return null
      },
      { message: 'Session deleted successfully' },
    )
  }

  /**
   * Troca o modelo e/ou o raciocínio da conversa, a partir do próximo turno. Mesma regra de
   * dono das outras rotas da sessão: de outra pessoa é 404.
   */
  async reconfigureSession(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        const body = parseBody(reconfigureSessionSchema, req.body)
        // Fora da memória (expirou, ou o gateway reiniciou): é retomada, como ao mandar mensagem. A troca vale para a próxima.
        await this.requireOwnedSession(id).catch(() => this.requireOwnedSession(id, { resume: true }))

        return toSessionDto(this.usecases.reconfigureSession.execute(id, body))
      },
      { message: 'Session updated' },
    )
  }

  /**
   * Compacta o contexto da conversa (ver `Compaction.Policy`). Mesma regra de dono.
   * ⚖️ Com `{ now: true }` e a conversa PARADA, compacta NA HORA: um turno só de compactação (gravado no histórico como
   * "Compactar o contexto", com o resultado). Rodando, ou sem `now`, fica para o começo do próximo turno, como antes.
   */
  async compactSession(req: Request, res: Response) {
    await this.respond(res, async () => {
      const id = req.params.id as string
      await this.requireOwnedSession(id)
      const now = (req.body as { now?: unknown } | undefined)?.now === true
      const running = (await this.usecases.getSession.execute(id)).status === 'running'
      const scheduled = toSessionDto(this.usecases.reconfigureSession.compact(id))
      if (!now || running) return { ...scheduled, compaction: 'next-turn' as const }
      let text = ''
      for await (const event of this.usecases.sendMessage.execute(id, { text: '', recordAs: 'Compactar o contexto', compactOnly: true }))
        if (event.type === 'text.delta') text += event.payload.text
      return { ...toSessionDto(await this.usecases.getSession.execute(id)), compaction: 'done' as const, message: text }
    })
  }

  async cancelSession(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = req.params.id as string
        // O cancelamento por aba fechada (`res.on('close')`, abaixo) vai direto ao use case, sem
        // passar por aqui: fechar a própria aba continua funcionando.
        await this.requireOwnedSession(id)

        await this.usecases.cancelSession.execute(id)
        return null
      },
      { message: 'Session cancelled successfully' },
    )
  }

  /**
   * `Accept` decide o formato: `text/event-stream` (default) transmite evento a evento,
   * `application/json` devolve o turno agregado de uma vez — que é o que torna a API
   * utilizável de curl, de script e de teste automatizado.
   */
  async sendMessage(req: Request, res: Response) {
    const sessionId = req.params.id as string

    // ⛔ ANTES de qualquer corpo ou modelo: mandar mensagem GASTA modelo, e numa sessão alheia gasta no
    // nome de outra pessoa. O dono é conferido primeiro, e a resposta é a mesma de sessão inexistente.
    let resolved: IResolvedCaller
    try {
      resolved = await this.requireOwnedSession(sessionId, { resume: true })
    } catch (error: unknown) {
      return this.refused(res, error, req, sessionId)
    }

    let body
    try {
      body = parseBody(sendMessageSchema, req.body)
    } catch (error: unknown) {
      return this.refused(res, error, req, sessionId)
    }

    let input: IMessageInput
    try {
      input = { ...(await this.turnInput(sessionId, resolved, body)), ...(fromScreen(res) ? { suggestNext: true } : {}) }
    } catch (error: unknown) {
      return this.refused(res, error, req, sessionId)
    }
    // ⚖️ Com o turno rodando e `whileBusy: 'queue'`, a mensagem espera na fila dele e entra no MESMO turno (ver
    // `Interjection.Policy`). Conversa parada: segue como um turno normal.
    try {
      const position = body.whileBusy === 'queue' ? this.queue(sessionId, body, input) : undefined
      if (position !== undefined) return res.status(202).json(ok({ queued: true, position }, 'Message queued for the running turn'))
    } catch (error: unknown) {
      return this.refused(res, error, req, sessionId)
    }
    try {
      refuseWhenDraining()
    } catch (error: unknown) {
      return this.refused(res, error, req, sessionId)
    }
    const wantsJson = req.accepts(['text/event-stream', 'application/json']) === 'application/json'

    return wantsJson ? this.sendMessageAsJson(res, sessionId, input, req) : this.sendMessageAsStream(res, sessionId, input, req)
  }

  private async refused(res: Response, error: unknown, req: Request, sessionId: string) {
    await this.noteRefusal(error, req, sessionId)
    this.sendFailure(res, error, '[AgentController.sendMessage]')
  }

  /**
   * A mensagem como o turno a recebe: o contexto da primeira (a identidade) e o `/command` expandido. O projeto, o
   * repositório e o diretório vão no system prompt ("## Ambiente", ver `Ambient.Policy`). ⛔ Command que existe mas não
   * está liberado para este agente é recusado (422).
   */
  private async turnInput(sessionId: string, resolved: IResolvedCaller, body: { message: string; files?: IMessageInput['files'] }): Promise<IMessageInput> {
    // O contexto sai da identidade já resolvida e é aplicado pelo use case, só na primeira mensagem.
    const context = this.usecases.sessionContext?.({ ...resolved.identity }) || undefined
    // `/nome argumentos`: o command liberado ao agente vira o texto dele (com os documentos anexados); o turno grava o
    // que a pessoa digitou.
    const session = await this.usecases.getSession.execute(sessionId)
    // Mandar mensagem numa conversa arquivada a desarquiva: ela volta à caixa de entrada.
    const stored = this.usecases.conversations.setArchived ? await this.usecases.conversations.findSession(sessionId).catch(() => undefined) : undefined
    if (stored?.archivedAt) await this.usecases.conversations.setArchived!(sessionId, false, resolved.identity?.email ?? resolved.identity?.id)
    const project = session.metadata?.[PROJECT_METADATA_KEY]
    const expanded = this.usecases.guidance?.expandCommand(body.message, session.agentId, typeof project === 'string' ? project : undefined)
    // `/skill` e `/command` carregam o recurso: as variáveis secretas dele passam a valer nesta conversa.
    const kind = expanded?.command ? this.usecases.guidance?.resourceKindOf(expanded.command) : undefined
    if (kind && expanded?.command) this.usecases.secrets?.markLoaded(sessionId, kind, expanded.command)
    return { text: expanded?.text ?? body.message, files: body.files, context, ...(expanded ? { recordAs: expanded.label } : {}) }
  }

  /** A mensagem na fila do turno rodando: a posição, ou nada (conversa parada). Anexo não entra na fila: segue o 409. */
  private queue(sessionId: string, body: { files?: unknown[] }, input: IMessageInput): number | undefined {
    if (body.files?.length) return undefined
    return this.usecases.sendMessage.enqueue(sessionId, input.text)
  }

  /**
   * `POST /sessions/:id/turns` — ⛔ O TURNO ASSÍNCRONO, para quem orquestra agentes (a esteira): responde 202 na hora e o
   * turno roda no servidor, sem cliente ligado. O estado sai em `GET …/turns/:turn`, e o fim vai para o `callbackUrl` da
   * conversa (POST assinado). Um turno por conversa: o segundo, com o primeiro rodando, é 409.
   */
  async startTurn(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const sessionId = req.params.id as string
        const resolved = await this.requireOwnedSession(sessionId, { resume: true })
        const body = parseBody(sendMessageSchema, req.body)
        const session = await this.usecases.getSession.execute(sessionId)
        const input = { ...(await this.turnInput(sessionId, resolved, body)), ...(fromScreen(res) ? { suggestNext: true } : {}) }
        const position = body.whileBusy === 'queue' ? this.queue(sessionId, body, input) : undefined
        if (position !== undefined) return { conversationId: sessionId, turn: this.liveTurns.get(sessionId)?.turn ?? session.turns - 1, status: 'queued' as const, position }
        const url = session.metadata?.[CALLBACK_METADATA_KEY]
        const project = typeof session.metadata?.[PROJECT_METADATA_KEY] === 'string' ? (session.metadata[PROJECT_METADATA_KEY] as string) : undefined
        const declared = declaredMetadata(session.metadata, [BUILDER_METADATA_KEY, IMPORT_METADATA_KEY])
        const callback = typeof url === 'string' ? { url, agentId: session.agentId, metadata: declared, ...(project ? { project } : {}) } : undefined
        const { live } = this.launch(sessionId, session, input, callback)
        return { conversationId: sessionId, turn: live.turn, status: 'running' as const }
      },
      { status: 202, message: 'Turn started', refusal: { req, sessionId: req.params.id as string } },
    )
  }

  /**
   * `GET /sessions/:id/changes` — ⛔ O QUE O AGENTE MUDOU, como nas IDEs: os arquivos e os commits do recorte (`scope`:
   * nesta conversa, não commitado, o branch inteiro) ou de um `commit`; com `file`, o diff daquele arquivo. Só numa
   * conversa aberta num repositório, para o dono dela; git só de leitura (ver `Git.Changes`).
   */
  async changes(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { metadata } = await this.requireOwnedConversation(sessionId)
      const dir = this.conversationFolder(metadata)
      const scope = String(req.query.scope ?? 'conversation') as TChangeScope
      if (!CHANGE_SCOPES.includes(scope)) throw new HttpError(422, 'validation_error', `scope: one of ${CHANGE_SCOPES.join(', ')}`)
      const commit = typeof req.query.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(req.query.commit) ? req.query.commit : undefined
      if (req.query.commit !== undefined && !commit) throw new HttpError(422, 'validation_error', 'commit: a commit sha')
      const startCommit = typeof metadata?.[START_COMMIT_METADATA_KEY] === 'string' ? (metadata[START_COMMIT_METADATA_KEY] as string) : undefined
      let changes
      try {
        changes = await changesOf(dir, scope, { ...(startCommit ? { startCommit } : {}), ...(commit ? { commit } : {}) })
      } catch (error: unknown) {
        throw new HttpError(422, 'validation_error', error instanceof Error ? error.message : String(error))
      }
      const file = typeof req.query.file === 'string' ? req.query.file : undefined
      if (!file) return changes
      try {
        return { file, ...(await fileDiff(dir, changes, file)) }
      } catch (error: unknown) {
        throw new HttpError(404, 'not_found', error instanceof Error ? error.message : String(error))
      }
    })
  }

  /** A pasta do repositório da conversa (ou da worktree dela). 404 se a conversa não foi aberta num repositório. */
  private conversationFolder(metadata: Record<string, unknown> | undefined): IWorkFolder {
    const repository = metadata?.[REPOSITORY_METADATA_KEY]
    const projectId = metadata?.[PROJECT_METADATA_KEY]
    if (typeof repository !== 'string' || typeof projectId !== 'string' || !this.usecases.projects?.exists(projectId))
      throw new HttpError(404, 'not_found', 'Esta conversa não foi aberta num repositório')
    const worktree = typeof metadata?.[WORKTREE_METADATA_KEY] === 'string' ? (metadata[WORKTREE_METADATA_KEY] as string) : undefined
    try {
      return resolveWorkFolder(this.usecases.projects.folderOf(projectId), repository, worktree)
    } catch (error: unknown) {
      throw new HttpError(404, 'not_found', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 🔐 Segredo (`.env`, `.credentials/`, chaves) pelo editor: só o ADMIN DO PROJETO da conversa abre, salva, move ou
   * busca dentro. O admin do gateway não entra por ser admin do gateway; os demais veem só o nome.
   */
  private fileAccess(resolved: IResolvedCaller, metadata: Record<string, unknown> | undefined): IFileAccess {
    const projectId = metadata?.[PROJECT_METADATA_KEY]
    const userId = resolved.identity?.id
    return { secrets: typeof projectId === 'string' && !!userId && this.usecases.projects?.roleOf(projectId, userId) === 'admin' }
  }

  /**
   * ⛔ A pasta que o EDITOR mostra: a da conversa, ou — com `?folder=` — uma pasta do MESMO repositório que o git lista
   * (`@main` = o checkout principal; senão o nome da worktree). Nunca um caminho: o nome só vale se `resolveWorkFolder`
   * o achar em `git worktree list` e conferir o `.git` dele, dentro do projeto. Mesmas regras de arquivo e segredo.
   */
  private editorFolder(req: Request, metadata: Record<string, unknown> | undefined): IWorkFolder {
    const choice = req.query.folder
    if (choice === undefined || choice === '') return this.conversationFolder(metadata)
    if (typeof choice !== 'string') throw new HttpError(422, 'validation_error', 'folder: the name of a worktree of this repository')
    const repository = metadata?.[REPOSITORY_METADATA_KEY]
    const projectId = metadata?.[PROJECT_METADATA_KEY]
    if (typeof repository !== 'string' || typeof projectId !== 'string' || !this.usecases.projects?.exists(projectId))
      throw new HttpError(404, 'not_found', 'Esta conversa não foi aberta num repositório')
    try {
      return resolveWorkFolder(this.usecases.projects.folderOf(projectId), repository, choice === MAIN_FOLDER ? undefined : choice)
    } catch (error: unknown) {
      throw new HttpError(404, 'not_found', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * `GET /sessions/:id/folders` — 🌳 as pastas do repositório da conversa que o editor pode abrir: o checkout principal e
   * cada worktree que o git lista (com o branch), marcando a da conversa. Só o dono; sem caminho absoluto na resposta.
   */
  async editorFolders(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { metadata } = await this.requireOwnedConversation(req.params.id as string)
      const own = this.conversationFolder(metadata)
      if (!own.repositoryDir || !own.repository) throw new HttpError(404, 'not_found', 'Esta conversa não foi aberta num repositório')
      const main = resolveWorkFolder(this.usecases.projects!.folderOf(metadata?.[PROJECT_METADATA_KEY] as string), own.repository)
      const folders = [{ id: MAIN_FOLDER, name: own.repository, branch: currentBranch(main), main: true, current: !own.worktree, writable: true }]
      for (const entry of listWorktrees(own.repositoryDir)) {
        try {
          const folder = resolveWorkFolder(this.usecases.projects!.folderOf(metadata?.[PROJECT_METADATA_KEY] as string), own.repository, entry.name)
          if (folder.worktree !== entry.name) continue
          folders.push({ id: entry.name, name: entry.name, branch: entry.branch ?? currentBranch(folder), main: false, current: own.worktree === entry.name, writable: true })
        } catch {
          // worktree fora do projeto ou sem o .git conferido: não é aberta pelo editor
        }
      }
      return { folders }
    })
  }

  /** `GET /sessions/:id/files/folder?path=` — o que tem numa pasta (um nível): para abrir uma pasta ignorada. Só o dono. */
  async filesFolder(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { metadata } = await this.requireOwnedConversation(req.params.id as string)
      try {
        return listFolder(this.editorFolder(req, metadata), typeof req.query.path === 'string' ? req.query.path : '')
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /** O erro do editor de arquivos, em HTTP. */
  private fileFailure(error: unknown): never {
    if (error instanceof RepositoryFileError) {
      if (error.kind === 'conflict') throw new HttpError(409, 'revision_conflict', error.message, error.current ? { current: error.current } : undefined)
      if (error.kind === 'too_large') throw new HttpError(413, 'payload_too_large', error.message)
      if (error.kind === 'invalid') throw new HttpError(422, 'validation_error', error.message)
      if (error.kind === 'forbidden') throw new HttpError(403, 'forbidden', error.message)
      throw new HttpError(404, 'not_found', error.message)
    }
    throw error
  }

  /**
   * `GET /sessions/:id/files` — 📁 os arquivos do repositório da conversa (versionados e novos, pelo `.gitignore`), sem os
   * de segredo. Com `path`, o conteúdo de um (texto até 1 MB; binário só avisa). ⛔ Só o dono da conversa.
   */
  async files(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { resolved, metadata } = await this.requireOwnedConversation(req.params.id as string)
      const access = this.fileAccess(resolved, metadata)
      const dir = this.editorFolder(req, metadata)
      const path = typeof req.query.path === 'string' ? req.query.path : undefined
      try {
        return path ? readRepositoryFile(dir, path, access) : { ...(await listRepositoryFiles(dir)), canOpenSecrets: !!access.secrets }
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /**
   * `POST /sessions/:id/files/rename` (`from`, `to`) e `DELETE /sessions/:id/files?path=` — ✏️ renomear e apagar um arquivo
   * do repositório pela árvore do editor. ⛔ Só o dono; nunca com o agente rodando; nunca segredo, `.git` ou fora da pasta.
   */
  async renameFile(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { resolved, metadata } = await this.requireOwnedConversation(sessionId)
      const access = this.fileAccess(resolved, metadata)
      const dir = this.editorFolder(req, metadata)
      const body = (req.body ?? {}) as { from?: unknown; to?: unknown }
      if (typeof body.from !== 'string' || typeof body.to !== 'string') throw new HttpError(422, 'validation_error', 'from and to are required strings')
      if (this.usecases.live?.snapshot(sessionId)) throw new HttpError(409, 'session_busy', 'The agent is running a turn in this conversation; wait for it to finish')
      try {
        return req.path.endsWith('/copy') ? copyRepositoryFile(dir, body.from, body.to, access) : renameRepositoryFile(dir, body.from, body.to, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  async deleteFile(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { resolved, metadata } = await this.requireOwnedConversation(sessionId)
      const access = this.fileAccess(resolved, metadata)
      const dir = this.editorFolder(req, metadata)
      const path = typeof req.query.path === 'string' ? req.query.path : ''
      if (!path) throw new HttpError(422, 'validation_error', 'path: the file to delete')
      if (this.usecases.live?.snapshot(sessionId)) throw new HttpError(409, 'session_busy', 'The agent is running a turn in this conversation; wait for it to finish')
      try {
        return deleteRepositoryFile(dir, path, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /**
   * `PUT /sessions/:id/files` — ✏️ grava um arquivo do repositório (`path`, `content`, `baseHash` do que foi aberto).
   * ⛔ Só o dono; nunca com o agente rodando um turno (409 `session_busy`); nunca segredo, `.git` ou fora da pasta;
   * se o arquivo mudou desde que foi aberto, 409 `revision_conflict` com o atual.
   */
  async saveFile(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { resolved, metadata } = await this.requireOwnedConversation(sessionId)
      const access = this.fileAccess(resolved, metadata)
      const dir = this.editorFolder(req, metadata)
      const body = (req.body ?? {}) as { path?: unknown; content?: unknown; baseHash?: unknown }
      if (typeof body.path !== 'string' || typeof body.content !== 'string') throw new HttpError(422, 'validation_error', 'path and content are required strings')
      if (body.baseHash !== undefined && typeof body.baseHash !== 'string') throw new HttpError(422, 'validation_error', 'baseHash: a string')
      if (this.usecases.live?.snapshot(sessionId)) throw new HttpError(409, 'session_busy', 'The agent is running a turn in this conversation; save when it finishes')
      try {
        return writeRepositoryFile(dir, body.path, body.content, body.baseHash as string | undefined, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /** `GET /sessions/:id/scm` — 🌿 a branch, à frente/atrás do remoto e o que está preparado ou não (sem segredo). Só o dono. */
  async scm(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { metadata } = await this.requireOwnedConversation(req.params.id as string)
      return scmState(this.editorFolder(req, metadata))
    })
  }

  /** `GET /sessions/:id/scm/diff?path=&staged=` — o original e o atual de um arquivo, para o diff lado a lado. */
  async scmDiff(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { resolved, metadata } = await this.requireOwnedConversation(req.params.id as string)
      const access = this.fileAccess(resolved, metadata)
      const path = typeof req.query.path === 'string' ? req.query.path : ''
      try {
        const commit = typeof req.query.commit === 'string' && req.query.commit ? req.query.commit : undefined
        return await scmDiff(this.editorFolder(req, metadata), path, req.query.staged === 'true' || req.query.staged === '1', commit, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /** `GET /sessions/:id/scm/history?path=` — 🕘 a Timeline do arquivo: os commits que mexeram nele. Só o dono. */
  async scmHistory(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { resolved, metadata } = await this.requireOwnedConversation(req.params.id as string)
      const access = this.fileAccess(resolved, metadata)
      try {
        return { commits: await scmHistory(this.editorFolder(req, metadata), String(req.query.path ?? ''), 50, access) }
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /** A busca pedida na tela (`q`, `case`, `word`, `regex`, `include`, `exclude`). */
  private searchQuery(source: Record<string, unknown>): ISearchQuery {
    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined)
    const flag = (value: unknown) => value === true || value === 'true' || value === '1'
    const query = text(source.q ?? source.query, 1000) ?? ''
    if (!query) throw new HttpError(422, 'validation_error', 'q: what to search for')
    return {
      query,
      caseSensitive: flag(source.case ?? source.caseSensitive),
      wholeWord: flag(source.word ?? source.wholeWord),
      regex: flag(source.regex),
      include: text(source.include, 1000),
      exclude: text(source.exclude, 1000),
    }
  }

  /** `GET /sessions/:id/search` — 🔍 buscar nos arquivos do repositório da conversa (sem segredo). Só o dono. */
  async search(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { resolved, metadata } = await this.requireOwnedConversation(req.params.id as string)
      const access = this.fileAccess(resolved, metadata)
      const query = this.searchQuery(req.query as Record<string, unknown>)
      try {
        return await searchRepository(this.editorFolder(req, metadata), query, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /**
   * `POST /sessions/:id/search/replace` — troca nos arquivos que a busca acha (`replace`; `paths` limita). ⛔ Só o dono,
   * nunca com o agente rodando, nunca segredo.
   */
  async searchReplace(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { resolved, metadata } = await this.requireOwnedConversation(sessionId)
      const access = this.fileAccess(resolved, metadata)
      const body = (req.body ?? {}) as Record<string, unknown>
      const query = this.searchQuery(body)
      if (typeof body.replace !== 'string') throw new HttpError(422, 'validation_error', 'replace: the new text')
      const paths = Array.isArray(body.paths) ? body.paths.filter((path): path is string => typeof path === 'string') : undefined
      if (this.usecases.live?.snapshot(sessionId)) throw new HttpError(409, 'session_busy', 'The agent is running a turn in this conversation; wait for it to finish')
      try {
        return await replaceInRepository(this.editorFolder(req, metadata), query, body.replace, paths, access)
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /** `GET /sessions/:id/lint?path=` — 🔎 o ESLint do repositório sobre o arquivo (no cerco do agente da conversa). Só o dono. */
  async lint(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { metadata } = await this.requireOwnedConversation(sessionId)
      const folder = this.editorFolder(req, metadata)
      const path = String(req.query.path ?? '')
      if (!path || path.startsWith('/') || path.split('/').includes('..')) throw new HttpError(422, 'validation_error', 'path: a relative path inside the repository')
      const projectId = metadata?.[PROJECT_METADATA_KEY] as string
      if (!this.usecases.lintFile || !this.usecases.projects) return { status: 'unavailable', messages: [], reason: 'sem ESLint neste servidor' }
      const agentId = await this.usecases.getSession
        .execute(sessionId)
        .then((session) => session.agentId)
        .catch(() => undefined)
      return this.usecases.lintFile({ agentId, projectId, sessionId, folder: { ...folder, projectDir: this.usecases.projects.folderOf(projectId) }, path })
    })
  }

  /** `GET /sessions/:id/scm/blame?path=&line=` — quem mudou a linha por último (a barra de status do editor). */
  async scmBlame(req: Request, res: Response) {
    await this.respond(res, async () => {
      const { resolved, metadata } = await this.requireOwnedConversation(req.params.id as string)
      const access = this.fileAccess(resolved, metadata)
      try {
        return { blame: (await scmBlame(this.editorFolder(req, metadata), String(req.query.path ?? ''), Number(req.query.line), access)) ?? null }
      } catch (error: unknown) {
        return this.fileFailure(error)
      }
    })
  }

  /**
   * `POST /sessions/:id/scm/:action` — `stage` / `unstage` (`paths`) ou `commit` (`message`). ⛔ Só o dono; nunca com o
   * agente rodando um turno; o commit sai com o nome e o e-mail da conta, sem hook e sem segredo.
   */
  async scmAction(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      const { resolved, metadata } = await this.requireOwnedConversation(sessionId)
      const folder = this.editorFolder(req, metadata)
      const action = req.params.action as string
      if (this.usecases.live?.snapshot(sessionId)) throw new HttpError(409, 'session_busy', 'The agent is running a turn in this conversation; wait for it to finish')
      const body = (req.body ?? {}) as { paths?: unknown; message?: unknown }
      try {
        if (action === 'stage' || action === 'unstage') {
          if (!Array.isArray(body.paths) || !body.paths.every((path) => typeof path === 'string') || body.paths.length > 5000)
            throw new HttpError(422, 'validation_error', 'paths: a list of file paths')
          await (action === 'stage' ? scmStage : scmUnstage)(folder, body.paths as string[])
          return scmState(folder)
        }
        if (action === 'commit') {
          if (typeof body.message !== 'string' || body.message.length > 10_000) throw new HttpError(422, 'validation_error', 'message: the commit message')
          const userId = resolved.identity?.id
          const account = userId ? this.usecases.accountOf?.(userId) : undefined
          const email = account?.email ?? resolved.identity?.email
          if (!email) throw new HttpError(422, 'validation_error', 'the account has no e-mail for the commit author')
          const done = await scmCommit(folder, body.message, { name: account?.name || email, email })
          return { ...done, state: await scmState(folder) }
        }
        throw new HttpError(404, 'not_found', 'Not found')
      } catch (error: unknown) {
        if (error instanceof HttpError) throw error
        return this.fileFailure(error)
      }
    })
  }

  /**
   * ⌨️ O terminal local só abre para o ADMIN do gateway, pela TELA (cookie da sessão, nunca token de API, de turno ou de
   * agente) e quando a tela está na MESMA máquina do gateway (o app do Mac). Pela rede, pela .4, por proxy: 404.
   */
  private async requireLocalTerminal(req: Request, res: Response): Promise<void> {
    // Ler (GET) basta vir da tela; mexer (POST) pede a prova de navegador (origem e CSRF).
    const screen = req.method === 'GET' ? cameViaSessionCookie(res) : viaSessionCookie(res)
    if (!localTerminalEnabled() || !fromThisMachine(req) || !screen) throw new HttpError(404, 'not_found', 'Not found')
    await this.requireAdmin('terminal')
  }

  /** `GET /terminal` — se o terminal local existe aqui e os que estão abertos. 200 com `available: false` fora do Mac local. */
  async terminalStatus(req: Request, res: Response) {
    await this.respond(res, async () => {
      try {
        await this.requireLocalTerminal(req, res)
      } catch {
        return { available: false, sessions: [] }
      }
      const terminals = localTerminals()
      return { available: terminals.available(), sessions: terminals.list() }
    })
  }

  /** `POST /terminal` — abre um shell de login (`cols`, `rows`; `conversation`: começa na pasta do repositório dela). */
  async terminalOpen(req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireLocalTerminal(req, res)
      const body = (req.body ?? {}) as { cols?: unknown; rows?: unknown; conversation?: unknown }
      const cols = typeof body.cols === 'number' && body.cols > 0 ? body.cols : 100
      const rows = typeof body.rows === 'number' && body.rows > 0 ? body.rows : 30
      let cwd: string | undefined
      if (typeof body.conversation === 'string' && body.conversation) {
        try {
          const { metadata } = await this.requireOwnedConversation(body.conversation)
          cwd = this.conversationFolder(metadata).dir
        } catch {
          cwd = undefined
        }
      }
      try {
        const session = localTerminals().open({ cwd, cols, rows })
        console.warn(`[terminal] aberto por ${currentCaller()?.email ?? currentCaller()?.id ?? '?'} em ${session.cwd}`)
        return session
      } catch (error: unknown) {
        throw new HttpError(422, 'validation_error', error instanceof Error ? error.message : String(error))
      }
    })
  }

  /** `GET /terminal/:tid/stream` — a saída do shell (SSE): `terminal.data` `{ data }` e `terminal.exit` `{ code }`. */
  async terminalStream(req: Request, res: Response) {
    try {
      await this.requireLocalTerminal(req, res)
    } catch (error: unknown) {
      return this.sendFailure(res, error, '[AgentController.terminalStream]')
    }
    if (gaveUp(res)) return
    const stream = new SseStream(res)
    let unwatch: (() => void) | undefined
    unwatch = localTerminals().watch(req.params.tid as string, (event) => {
      if (event.type === 'data') stream.emit('terminal.data', { data: event.data })
      else {
        stream.emit('terminal.exit', { code: event.code })
        stream.close()
      }
    })
    if (!unwatch) return this.sendFailure(res, new HttpError(404, 'not_found', 'Terminal not found'), '[AgentController.terminalStream]')
    stream.open()
    stream.comment('ready')
    res.on('close', () => {
      unwatch?.()
      unwatch = undefined
      stream.close()
    })
  }

  /** `POST /terminal/:tid/:action` — `input` (`data`), `resize` (`cols`, `rows`) ou `close`. */
  async terminalAction(req: Request, res: Response) {
    await this.respond(res, async () => {
      await this.requireLocalTerminal(req, res)
      const id = req.params.tid as string
      const body = (req.body ?? {}) as { data?: unknown; cols?: unknown; rows?: unknown }
      const terminals = localTerminals()
      let done: boolean
      if (req.params.action === 'input') {
        if (typeof body.data !== 'string' || body.data.length > 64_000) throw new HttpError(422, 'validation_error', 'data: the typed text')
        done = terminals.write(id, body.data)
      } else if (req.params.action === 'resize') {
        if (typeof body.cols !== 'number' || typeof body.rows !== 'number') throw new HttpError(422, 'validation_error', 'cols and rows')
        done = terminals.resize(id, body.cols, body.rows)
      } else if (req.params.action === 'close') done = terminals.close(id)
      else throw new HttpError(404, 'not_found', 'Not found')
      if (!done) throw new HttpError(404, 'not_found', 'Terminal not found')
      return { done }
    })
  }

  /** `GET /sessions/:id/turns/:turn` — o estado de um turno: rodando (com o que já saiu) ou terminado (o gravado). */
  async turnStatus(req: Request, res: Response) {
    await this.respond(res, async () => {
      const sessionId = req.params.id as string
      await this.requireOwnedConversation(sessionId)
      const turn = Number(req.params.turn)
      if (!Number.isInteger(turn) || turn < 0) throw new HttpError(422, 'validation_error', 'turn: a non-negative integer')
      const live = this.liveTurns.get(sessionId)
      if (live?.turn === turn) return { conversationId: sessionId, turn, status: 'running' as const, text: live.text, tools: live.tools, durationMs: Date.now() - live.startedAt }
      const finished = this.finishedTurns.get(sessionId)
      if (finished?.turn === turn) return finished
      const stored = (await this.usecases.conversations.listTurns(sessionId)).find((item) => item.index === turn)
      if (!stored) throw new HttpError(404, 'not_found', `Turn not found: ${turn}`)
      return {
        conversationId: sessionId,
        turn,
        status: stored.aborted ? ('aborted' as const) : stored.error ? ('error' as const) : ('ok' as const),
        text: stored.text,
        tools: stored.toolCalls.map((call) => call.tool),
        ...(stored.error ? { error: stored.error } : {}),
        ...(stored.usage ? { usage: stored.usage } : {}),
        ...(stored.durationMs !== undefined ? { durationMs: stored.durationMs } : {}),
      }
    })
  }

  /** O turno em segundo plano: consome os eventos, guarda o resultado para o `GET` e avisa quem pediu. Nunca lança. */
  /**
   * ⛔ O turno pedido pelo PRÓPRIO gateway em nome de quem está na requisição (o "Preparar tudo" do Importador): as mesmas
   * regras do `POST …/turns` (dono, retomada, `/command`, um turno por conversa). Resolve quando o turno acaba.
   */
  async serverTurn(sessionId: string, message: string): Promise<{ status: 'ok' | 'error' | 'aborted'; error?: string }> {
    const resolved = await this.requireOwnedSession(sessionId, { resume: true })
    const session = await this.usecases.getSession.execute(sessionId)
    const input = await this.turnInput(sessionId, resolved, { message })
    await this.launch(sessionId, session, input, undefined).done
    const finished = this.finishedTurns.get(sessionId) as { status?: 'ok' | 'error' | 'aborted'; error?: string } | undefined
    return { status: finished?.status ?? 'ok', ...(finished?.error ? { error: finished.error } : {}) }
  }

  /**
   * ⛔ O AVISO do gateway numa conversa, em nome de quem está na requisição (quem decidiu um pedido de permissão na tela):
   * as mesmas regras do `POST …/turns` — só a conversa de quem decide, nunca a de delegação. O id da conversa veio de um
   * RÓTULO do pedido: sem esta conferência, quem pede escolheria em que conversa alheia o texto entra.
   * ⚖️ Com um turno rodando, entra na FILA dele (não derruba nada); parada, vira um turno novo, que segue sozinho. A
   * arquivada fica como está: o aviso não a traz de volta.
   */
  /**
   * 🔐 A DECISÃO DE UM PEDIDO DE PERMISSÃO volta a UM lugar só: à conversa que pediu, se ela é da pessoa ou se é uma
   * subconversa ainda RODANDO (entra na fila do turno dela); subconversa parada passa o aviso à mãe, dizendo de qual
   * subconversa era e como continuá-la. Mãe também subconversa e parada: sobe a cadeia.
   */
  async permissionNotice(conversationId: string, render: (via?: { conversationId: string; agentId: string }) => string): Promise<'queued' | 'turn' | 'archived'> {
    let id = conversationId
    let via: { conversationId: string; agentId: string } | undefined
    for (let hop = 0; hop < 8; hop++) {
      const { metadata } = await this.requireOwnedConversation(id)
      const parent = metadata?.delegatedBy
      if (typeof parent !== 'string') return this.serverNotice(id, render(via))
      if (this.usecases.sendMessage.enqueue(id, render(via)) !== undefined) return 'queued'
      if (!via) {
        const stored = await this.usecases.conversations.findSession(id).catch(() => undefined)
        via = { conversationId: id, agentId: stored?.agentId ?? 'subagente' }
      }
      id = parent
    }
    throw new SessionNotFoundError(conversationId)
  }

  async serverNotice(sessionId: string, message: string): Promise<'queued' | 'turn' | 'archived'> {
    // Conferida sem reabrir: a arquivada de quem decide não volta à memória só para ser pulada.
    await this.requireOwnedConversation(sessionId)
    const stored = await this.usecases.conversations.findSession(sessionId).catch(() => undefined)
    if (stored?.archivedAt) return 'archived'
    const resolved = await this.requireOwnedSession(sessionId, { resume: true })
    if (this.usecases.sendMessage.enqueue(sessionId, message) !== undefined) return 'queued'
    const session = await this.usecases.getSession.execute(sessionId)
    const input = await this.turnInput(sessionId, resolved, { message })
    this.launch(sessionId, session, input, undefined)
    return 'turn'
  }

  /** Começa o turno assíncrono (um por conversa: rodando, é 409). */
  private launch(
    sessionId: string,
    session: { status: string; turns: number },
    input: IMessageInput,
    callback: ITurnCallbackTarget | undefined,
  ): { live: ILiveTurn; done: Promise<void> } {
    if (session.status === 'running' || this.liveTurns.has(sessionId)) throw new SessionBusyError(sessionId)
    refuseWhenDraining()
    const live: ILiveTurn = { turn: session.turns, startedAt: Date.now(), text: '', tools: [] }
    this.liveTurns.set(sessionId, live)
    return { live, done: this.runTurn(sessionId, input, live, callback) }
  }

  private async runTurn(sessionId: string, input: IMessageInput, live: ILiveTurn, callback: ITurnCallbackTarget | undefined): Promise<void> {
    const events: IAgentEvent[] = []
    let failure: string | undefined
    try {
      for await (const event of this.usecases.sendMessage.execute(sessionId, input)) {
        if (event.type === 'text.delta') live.text += event.payload.text
        else if (event.type === 'tool.started') live.tools.push(event.payload.tool)
        if (event.type !== 'text.delta' && event.type !== 'reasoning.delta') events.push(event)
      }
    } catch (error: unknown) {
      failure = toHttpFailure(error).message
    }
    const result = aggregateTurn(sessionId, events)
    const error = failure ?? result.error
    const status = result.aborted ? ('aborted' as const) : error ? ('error' as const) : ('ok' as const)
    const durationMs = Date.now() - live.startedAt
    // O gravado chega um instante depois (o `record` do use case é assíncrono): o resultado fica aqui para o `GET`.
    this.finishedTurns.set(sessionId, {
      conversationId: sessionId,
      turn: live.turn,
      status,
      text: live.text,
      tools: live.tools,
      ...(error ? { error } : {}),
      usage: result.usage,
      durationMs,
    })
    if (this.finishedTurns.size > 2000) this.finishedTurns.delete(this.finishedTurns.keys().next().value!)
    this.liveTurns.delete(sessionId)
    if (callback) {
      const { url, agentId, metadata, project } = callback
      const lookup = this.usecases.callbackSecret
      const options = lookup ? { secretFor: (target: string) => lookup(target, project) } : {}
      void deliverCallback(
        url,
        {
          conversationId: sessionId,
          turn: live.turn,
          status,
          ...(error ? { error } : {}),
          usage: result.usage,
          durationMs,
          agentId,
          metadata,
          at: new Date().toISOString(),
        },
        options,
      )
    }
  }

  private async sendMessageAsJson(res: Response, sessionId: string, input: IMessageInput, req: Request) {
    try {
      const events: IAgentEvent[] = []
      for await (const event of this.usecases.sendMessage.execute(sessionId, input)) {
        events.push(event)
      }
      res.json(ok(aggregateTurn(sessionId, events), 'Turn completed'))
    } catch (error: unknown) {
      await this.noteRefusal(error, req, sessionId)
      this.sendFailure(res, error, '[AgentController.sendMessage]')
    }
  }

  private async sendMessageAsStream(res: Response, sessionId: string, input: IMessageInput, req: Request) {
    const stream = new SseStream(res)
    stream.open()

    // ⛔ A CONVERSA NÃO É CORTADA quando a tela sai: trocar de conversa derruba o stream (`leave`), e o
    // celular o derruba ao pôr o navegador no fundo. O turno segue no servidor até o fim, gravado, e a
    // tela que voltar o pega pelo turno ao vivo. Parar é só pelo botão (`POST /sessions/:id/cancel`).
    //
    // O laço continua consumindo sem o cliente: parar de iterar encerraria o gerador, e com ele o turno.
    // O listener vai em `res`, não em `req`: o `close` do request dispara assim que o corpo do POST
    // termina de ser lido.
    let detached = false
    res.on('close', () => {
      detached = true
    })

    try {
      for await (const event of this.usecases.sendMessage.execute(sessionId, input)) {
        if (!detached) stream.send(event)
      }
    } catch (error: unknown) {
      // No stream o 409/422/429 vira evento `error` (os headers já saíram): é aqui que a recusa é vista.
      await this.noteRefusal(error, req, sessionId)
      const failure = toHttpFailure(error)
      // A auditoria anota o status da recusa, não o 200 do stream que já tinha começado (ver `Audit.Controller`).
      res.locals[AUDIT_STATUS_LOCAL] = failure.status
      res.locals[AUDIT_ERROR_LOCAL] = failure.message
      console.error('[AgentController.sendMessage] Error:', failure.message)
      stream.send({ type: 'error', sessionId, timestamp: new Date(), payload: { message: failure.message } })
    } finally {
      stream.close()
    }
  }

  /** Quem chamou, ou 401. Ver `resolveCaller` para o que passa. */
  private async requireCaller(): Promise<IResolvedCaller> {
    const resolved = await resolveCaller(this.usecases.proof)
    if (!resolved) throw unauthorized()

    return resolved
  }

  /**
   * A sessão existe E é do chamador — senão, a MESMA resposta para os dois casos.
   *
   * ⚠️ 404 igual para "não existe" e "não é sua": distinguir contaria a quem sondasse quais ids
   * existem. O 401 de quem não tem identidade aceita não distingue nada — vale para qualquer id.
   */
  /**
   * O dono da sessão, conferido. Com `resume` (mandar mensagem), a sessão que já não está na memória (expirou, ou o
   * gateway reiniciou) é RETOMADA da conversa gravada.
   * ⛔ O dono é conferido ANTES de reabrir, pela metadata gravada: ninguém retoma conversa alheia, e a resposta para
   * uma conversa alheia é a mesma de uma inexistente.
   */
  private async requireOwnedSession(sessionId: string, options: { resume?: boolean } = {}): Promise<IResolvedCaller> {
    const resolved = await this.requireCaller()

    let metadata: Record<string, unknown> | undefined
    try {
      metadata = (await this.usecases.getSession.execute(sessionId)).metadata
    } catch {
      const stored = options.resume && this.usecases.resumeSession ? await this.usecases.conversations.findSession(sessionId).catch(() => undefined) : undefined
      if (!stored || !this.ownsConversation(resolved, stored.metadata) || stored.metadata?.delegatedBy) throw new SessionNotFoundError(sessionId)
      // ⚖️ O papel de admin da sessão retomada é o do AGENTE dela (o projeto dele; o global, o gateway), como na criação.
      const view = await adminView(this.usecases.proof)
      await this.usecases.resumeSession!.execute(stored, !!view && administers(view, this.agents.get(stored.agentId)?.projectId))
      return resolved
    }

    if (!this.ownsConversation(resolved, metadata)) throw new SessionNotFoundError(sessionId)
    // ⛔ A conversa de DELEGAÇÃO (a do subagente) só recebe mensagem de quem a abriu (a conversa-mãe, pelo serviço), nunca
    // direto pelo id: quem tem o id não conversa com o subagente fora do fluxo, com as ferramentas dele.
    if (options.resume && metadata?.delegatedBy) throw new SessionNotFoundError(sessionId)

    return resolved
  }

  /**
   * ⛔ LER NÃO REABRE: a conversa do chamador, viva ou só gravada, sem trazê-la de volta à memória. As rotas de leitura
   * (o estado do turno, as alterações) passam por aqui; só mandar mensagem retoma (`requireOwnedSession` com `resume`).
   * Antes, ler o turno depois do `DELETE /sessions/:id` ressuscitava a sessão, e quem fecha ao fim do turno (a esteira)
   * via o fechamento não pegar.
   */
  private async requireOwnedConversation(sessionId: string): Promise<{ resolved: IResolvedCaller; metadata: Record<string, unknown> | undefined }> {
    const resolved = await this.requireCaller()
    let metadata: Record<string, unknown> | undefined
    try {
      metadata = (await this.usecases.getSession.execute(sessionId)).metadata
    } catch {
      const stored = await this.usecases.conversations.findSession(sessionId).catch(() => undefined)
      if (!stored || !this.ownsConversation(resolved, stored.metadata)) throw new SessionNotFoundError(sessionId)
      return { resolved, metadata: stored.metadata }
    }
    if (!this.ownsConversation(resolved, metadata)) throw new SessionNotFoundError(sessionId)
    return { resolved, metadata }
  }

  /** A tabela de preços em vigor. */
  private get pricing(): TModelPricing {
    return this.usecases.pricing ?? MODEL_PRICING
  }

  private get localTools(): string[] {
    return localToolPerimeter(this.usecases.catalog.localNames?.() ?? [])
  }

  /** Os preços de um provider: os do catálogo, ou a tabela de fábrica quando não há catálogo injetado. */
  private pricingOf(provider: string): TModelPricing {
    return this.usecases.models?.pricing(provider) ?? this.pricing
  }

  /**
   * A conversa é do chamador E, se é de um projeto, ele ainda o usa. ⛔ Sair do projeto tira o acesso às conversas dele:
   * o dono removido não manda mensagem, não lê turno nem roda o agente no cerco do projeto. O admin do projeto passa
   * por `administersConversation` (e é membro).
   */
  private ownsConversation(resolved: IResolvedCaller, metadata: Record<string, unknown> | undefined): boolean {
    if (!ownsSession(resolved, metadata)) return false
    const project = projectKeyOf(metadata)
    return !project || !this.usecases.projects || this.usecases.projects.canUse(this.callerOf(resolved), project)
  }

  /** O chamador administra o escopo desta conversa (o projeto do carimbo; sem projeto, o gateway)? */
  private async administersConversation(metadata: Record<string, unknown> | undefined): Promise<boolean> {
    const view = await adminView(this.usecases.proof)
    return !!view && administers(view, projectKeyOf(metadata))
  }

  private viewFor(admin: boolean): IConversationView {
    return { admin, pricingOf: (provider) => this.pricingOf(provider) }
  }

  /**
   * A conversa gravada existe E é do chamador, ou ele administra o projeto dela — senão, a MESMA resposta
   * (404) para os dois casos.
   *
   * ⛔ FILTRAR A LISTAGEM NÃO PROTEGE NADA se o detalhe abre por id. Ids aparecem em log, em print, no
   * histórico do navegador de outra pessoa; sem esta conferência um deles é a conversa inteira de
   * outro. ⚠️ 404 igual para "não existe" e "não é sua": distinguir contaria quais ids existem.
   *
   * `admin` volta junto porque quem lê decide o que mostrar (custo, rótulo) pelo mesmo veredito.
   */
  private async requireConversationAccess(id: string) {
    const resolved = await this.requireCaller()

    const conversation = await this.usecases.conversations.findSession(id)
    if (!conversation) throw new HttpError(404, 'not_found', `Conversation not found: ${id}`)
    // ⛔ O admin abre a conversa dos PROJETOS QUE ADMINISTRA (a sem projeto, o gateway), não a de qualquer um.
    const admin = await this.administersConversation(conversation.metadata)
    const owns = this.ownsConversation(resolved, conversation.metadata)
    if (!admin && !owns) throw new HttpError(404, 'not_found', `Conversation not found: ${id}`)

    return { resolved, admin, owns, conversation }
  }

  /** A audiência configurada admite este chamador? Ver `allowsCaller` para a ordem das regras. */
  private async admits(resolved: IResolvedCaller): Promise<boolean> {
    const settings = await this.usecases.settings.read()

    return allowsCaller(settings.audience, { identified: resolved.identity !== undefined, proven: resolved.proven, role: resolved.identity?.role }, audienceRules(settings))
  }

  /**
   * Administrador, ou 404 — sem distinguir os motivos na resposta (ver `checkAdminAccess`).
   *
   * ⚠️ O motivo vai para o log: sem ele a diferença entre "não é administrador", "sem credencial" e
   * "a prova não rodou" — que mandam para lugares opostos — desaparece do relato.
   */
  private async requireAdmin(operation: string): Promise<NonNullable<Awaited<ReturnType<typeof checkAdminAccess>>['identity']>> {
    const access = await checkAdminAccess(this.usecases.proof)

    if (!access.allowed || !access.identity) {
      console.warn(`[admin] acesso negado a ${operation}:`, access.reason)
      throw new HttpError(404, 'not_found', 'Not found')
    }

    return access.identity
  }

  /**
   * A listagem vem primeiro de propósito: é ela que pode reconectar, e ler o status antes
   * devolvia um `connected` sempre um passo atrás das tools que a própria resposta trazia.
   */
  private async catalogFor(allowed: string[], serves: (server: { projectId?: string }) => boolean) {
    const { catalog } = this.usecases
    const tools = await catalog.list(allowed)
    // Sem `lastError`: a mensagem pode trazer endereço interno, e esta rota é de qualquer chamador.
    // ⛔ Só os LIGADOS: o desligado não roda, e o nome dele não é assunto de quem não administra.
    // ⛔ E só os do escopo pedido (`serves`): o MCP de um projeto não aparece para quem não é dele.
    const servers = catalog.mcp
      .status()
      .filter((server) => server.enabled && serves(server))
      .map(({ key, id, projectId, name, enabled, connected }) => ({ key, id, ...(projectId ? { projectId } : {}), name, enabled, connected }))

    return { mcp: { connected: servers.some((server) => server.connected), servers }, tools }
  }

  /** Um lugar só para o envelope de sucesso e para a tradução de erro em status e código. */
  private async respond<T>(res: Response, work: () => Promise<T>, options: { status?: number; message?: string; refusal?: { req: Request; sessionId?: string } } = {}) {
    try {
      const result = await work()
      res.status(options.status ?? 200).json(ok(result, options.message))
    } catch (error: unknown) {
      if (options.refusal) await this.noteRefusal(error, options.refusal.req, options.refusal.sessionId)
      this.sendFailure(res, error, '[AgentController]')
    }
  }

  /**
   * ⚖️ O TURNO QUE NEM COMEÇOU: o início recusado com 409/422/429 (`POST /sessions`, `/messages`, `/turns`) fica no registro
   * de erros (`turn_refusals`), no ponto em que a rota responde — a resposta não muda. ⛔ A mensagem passa pela máscara de
   * segredos antes de gravar. Nunca lança: perder o registro é melhor que perder a resposta.
   */
  private async noteRefusal(error: unknown, req: Request, sessionId?: string): Promise<void> {
    try {
      const failure = toHttpFailure(error)
      // O agente desligado/indisponível responde 403 `agent_unavailable` (ver `toHttpFailure`): é recusa de início, como as outras.
      if (!(REFUSAL_STATUSES.includes(failure.status) || failure.code === 'agent_unavailable') || !this.usecases.conversations.recordRefusal) return
      const body = (req.body ?? {}) as Record<string, unknown>
      const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
      const session = sessionId ? await this.usecases.getSession.execute(sessionId).catch(() => undefined) : undefined
      const agentId = session?.agentId ?? text(body.agentId) ?? this.sessionAgent(undefined, (await this.usecases.settings.read().catch(() => undefined))?.agentId)?.id
      const agent = agentId ? this.agents.get(agentId) : undefined
      const projectId = projectKeyOf(session?.metadata) ?? agent?.projectId ?? text(body.projectId)
      const resolved = await resolveCaller(this.usecases.proof).catch(() => undefined)
      const owner = resolved ? ownerOf(resolved) : undefined
      const header = String(req.headers['x-gateway-origin'] ?? '')
      const origin: TRefusalOrigin = header === 'hook' || header === 'schedule' ? header : req.headers['x-gateway-client'] === 'web' ? 'ui' : 'api'
      const mask = this.usecases.maskText ?? ((value: string) => maskText(value, []))
      await this.usecases.conversations.recordRefusal({
        at: new Date(),
        ...(sessionId ? { conversationId: sessionId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(owner?.id ? { ownerId: owner.id } : {}),
        ...(owner?.email ? { ownerEmail: owner.email } : {}),
        status: failure.status,
        code: failure.code,
        message: mask(failure.message),
        origin,
      })
    } catch (failure) {
      console.warn('[AgentController] recusa de turno não registrada:', failure)
    }
  }

  private sendFailure(res: Response, error: unknown, scope: string) {
    const failure = toHttpFailure(error)
    if (failure.status >= 500 && failure.code !== 'draining') console.error(`${scope} Error:`, failure.message)
    if (failure.code === 'draining') res.setHeader('Retry-After', String(DRAIN_RETRY_SECONDS))
    res.status(failure.status).json(fail(failure.message, failure.code, failure.details))
  }
}

/** O corpo validado vira o agente. O `id` vem de fora: do corpo na criação, do caminho na atualização. */
function toAgentInput(id: string, body: TAgentBody): IAgent {
  return {
    id,
    name: body.name,
    providers: body.providers.map((target) => ({
      provider: target.provider,
      models: [...new Set(target.models)],
      ...(target.sandbox ? { sandbox: target.sandbox } : {}),
      ...(target.network ? { network: true } : {}),
    })),
    systemPrompt: body.systemPrompt,
    ...(body.soul?.trim() ? { soul: body.soul.trim() } : {}),
    reasoningEfforts: body.reasoningEfforts?.length ? [...new Set(body.reasoningEfforts)] : undefined,
    modes: [...new Set(body.modes)],
    allowedTools: [...new Set(body.allowedTools)],
    ...(body.role ? { role: body.role } : {}),
    ...(body.adminOnly ? { adminOnly: true } : {}),
    ...(body.projectId ? { projectId: body.projectId } : {}),
    ...(normalizeTags(body.tags ?? undefined).length ? { tags: normalizeTags(body.tags ?? undefined) } : {}),
    ...(body.permissions ? { permissions: body.permissions } : {}),
    ...(body.terminal && (body.terminal.timeoutSeconds || body.terminal.maxOutputChars) ? { terminal: body.terminal } : {}),
    ...(body.diagnostics && diagnosticsOn(body.diagnostics) ? { diagnostics: body.diagnostics } : {}),
    ...(body.browser && keepsBrowserLogin(body.browser) ? { browser: { keepLogin: true } } : {}),
    ...(body.closeOpenWork === false ? { closeOpenWork: false } : {}),
    ...(body.triggers?.length ? { triggers: body.triggers.map((trigger) => ({ id: trigger.id.trim(), when: trigger.when.trim(), body: trigger.body })) } : {}),
    ...(body.env && Object.keys(body.env).length ? { env: { ...body.env } } : {}),
    ...(body.files?.length ? { files: body.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })) } : {}),
    // Ausente é o grupo padrão: não se grava.
    ...(body.modelGroup ? { modelGroup: body.modelGroup } : {}),
  }
}

function unauthorized(): HttpError {
  return new HttpError(401, 'unauthorized', 'Missing or unverifiable caller credential')
}

/** A janela pedida na query (`limit` 1–200, `before` e `after` como índice de turno); nada pedido = a conversa inteira. */
function turnWindowOf(query: Request['query']): ITurnWindow | undefined {
  const int = (value: unknown, min: number, max: number) => {
    const parsed = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : undefined
    if (parsed === undefined) return undefined
    if (parsed < min || parsed > max) throw new HttpError(422, 'validation_error', 'Query is invalid', [{ field: 'query', message: `between ${min} and ${max}` }])
    return parsed
  }
  const limit = int(query.limit, 1, 200)
  const before = int(query.before, 0, Number.MAX_SAFE_INTEGER)
  const after = int(query.after, -1, Number.MAX_SAFE_INTEGER)
  if (limit === undefined && before === undefined && after === undefined) return undefined
  return { ...(limit !== undefined ? { limit } : {}), ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) }
}

/** A pessoa na tela (o cookie de sessão, não um token de acesso de integração): é quem recebe a sugestão de próximo passo. */
function fromScreen(res: Response): boolean {
  return !!res.locals && viaSessionCookie(res) && !viaAccessToken(res)
}
