import { randomUUID } from 'node:crypto'
import { WorkFolderError } from '@infra/workspace/Work.Folder'
import { AgentDeltaTooLargeError, AgentListDeltaError } from '@domain/AgentPatchDelta.Policy'
import {
  AdapterNotFoundError,
  AgentNotFoundError,
  AgentUnavailableError,
  UsageCapReachedError,
  AgentWithoutModelError,
  ModelNotConfiguredError,
  InvalidAgentError,
  InvalidModelError,
  InvalidSessionChangeError,
  SessionBusyError,
  InterjectionQueueFullError,
  ModelNotFoundError,
  InvalidProviderError,
  ProviderInUseError,
  InvalidMcpServerError,
  InvalidHookError,
  HookNotFoundError,
  InvalidScheduleError,
  InvalidPermissionsError,
  ScheduleNotFoundError,
  McpServerNotFoundError,
  McpServerInUseError,
  InvalidProjectError,
  InvalidGuidanceError,
  ConversationNotResumableError,
  GuidanceNotFoundError,
  InvalidLedgerError,
  LedgerNotFoundError,
  ProjectNotFoundError,
  ProjectInUseError,
  ProviderNotFoundError,
  ProviderUnavailableError,
  AgentInUseError,
  AgentAdminOnlyError,
  ModelDisabledError,
  ProviderNotOfferedError,
  NoAgentAvailableError,
  SubagentOnlyError,
  InvalidCredentialsError,
  InvalidUserError,
  InvalidAccessTokenError,
  AccessTokenNotFoundError,
  LoginLockedError,
  SetupUnavailableError,
  UserNotFoundError,
  InvalidSettingsError,
  ModeNotSupportedError,
  SessionNotFoundError,
  ToolsNotSupportedError,
  CatalogImportBlockedError,
  CatalogPlanChangedError,
  CatalogRestoreInvalidError,
  CatalogPrivilegedMcpError,
  CatalogShareForbiddenError,
  CatalogRevisionConflictError,
  CatalogRevisionNotFoundError,
  CatalogWideningConfirmationError,
  CatalogWideningForbiddenError,
  PermissionRequestClosedError,
  PermissionRequestForbiddenError,
  PermissionRequestNotFoundError,
  ProjectConnectionError,
} from '@domain/errors/Domain.Error'

export type TErrorCode =
  | 'validation_error'
  | 'browser_closed'
  | 'browser_unavailable'
  | 'browser_disabled'
  | 'browser_in_use'
  | 'browser_no_profiles'
  | 'url_blocked'
  | 'not_resumable'
  | 'agent_not_found'
  | 'provider_in_use'
  | 'mcp_server_in_use'
  | 'project_in_use'
  | 'provider_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'subagent_only'
  | 'agent_admin_only'
  | 'agent_in_use'
  | 'no_agent_available'
  | 'model_disabled'
  | 'work_folder_gone'
  | 'provider_not_offered'
  | 'upstream_error'
  | 'agent_without_model'
  | 'model_not_configured'
  | 'invalid_credentials'
  | 'login_locked'
  | 'session_not_found'
  | 'conversation_deleted'
  | 'session_busy'
  | 'draining'
  | 'queue_full'
  | 'package_busy'
  | 'repository_busy'
  | 'hook_unauthorized'
  | 'hook_owner_inactive'
  | 'mode_not_supported'
  | 'tools_not_supported'
  | 'adapter_not_found'
  | 'agent_unavailable'
  | 'usage_cap_reached'
  | 'unauthorized'
  | 'forbidden'
  | 'machine_agents_off'
  | 'not_found'
  | 'revision_conflict'
  | 'widening_confirmation_required'
  | 'plan_changed'
  | 'delta_required'
  | 'too_many_changes'
  | 'permission_request_closed'
  | 'import_blocked'
  | 'import_state_conflict'
  | 'import_source_changed'
  | 'builder_unavailable'
  | 'connection_exists'
  | 'connection_unauthorized'
  | 'connection_unavailable'
  | 'connection_busy'
  | 'project_read_only'
  | 'variable_exists'
  | 'speech_unavailable'
  | 'speech_failed'
  | 'internal_error'

export interface IHttpFailure {
  status: number
  code: TErrorCode
  message: string
  details?: unknown
}

/** Erro que já sabe como quer sair na resposta. Usado pelos middlewares e pela validação. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: TErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/**
 * Traduz o que o domínio lançou para status e código.
 *
 * Antes tudo virava 500, inclusive "agente inexistente" — o cliente não tinha como
 * distinguir o erro dele do erro nosso.
 */
export function toHttpFailure(error: unknown): IHttpFailure {
  if (error instanceof HttpError) {
    return { status: error.status, code: error.code, message: error.message, details: error.details }
  }

  if (error instanceof ProjectConnectionError) {
    // ⚖️ A recusa da ORIGEM nunca é 401 aqui: a tela leria como a própria sessão caída e sairia da conta.
    const status = { invalid: 422, exists: 409, unauthorized: 422, unavailable: 502, busy: 409, not_found: 404 }[error.reason]
    const code: TErrorCode = (
      {
        invalid: 'validation_error',
        exists: 'connection_exists',
        unauthorized: 'connection_unauthorized',
        unavailable: 'connection_unavailable',
        busy: 'connection_busy',
        not_found: 'not_found',
      } as const
    )[error.reason]
    return { status, code, message: error.message }
  }

  if (error instanceof CatalogRevisionNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof CatalogRevisionConflictError) {
    return { status: 409, code: 'revision_conflict', message: error.message, details: { current: error.current } }
  }

  if (error instanceof CatalogPlanChangedError) {
    return { status: 409, code: 'plan_changed', message: error.message, details: { plan: error.plan } }
  }

  if (error instanceof CatalogImportBlockedError) {
    return { status: 422, code: 'import_blocked', message: error.message, details: { blockers: error.blockers } }
  }

  if (error instanceof CatalogWideningConfirmationError) {
    return { status: 409, code: 'widening_confirmation_required', message: error.message, details: { widenings: error.widenings } }
  }

  if (error instanceof CatalogWideningForbiddenError) {
    return { status: 403, code: 'forbidden', message: error.message, details: { widenings: error.widenings } }
  }

  if (error instanceof CatalogShareForbiddenError) {
    return { status: 403, code: 'forbidden', message: error.message, details: { projects: error.projects } }
  }

  if (error instanceof CatalogPrivilegedMcpError) {
    return { status: 403, code: 'forbidden', message: error.message, details: { servers: error.servers } }
  }

  if (error instanceof PermissionRequestNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof PermissionRequestClosedError) {
    return { status: 409, code: 'permission_request_closed', message: error.message, details: { status: error.status } }
  }

  if (error instanceof PermissionRequestForbiddenError) {
    return { status: 403, code: 'forbidden', message: error.message }
  }

  if (error instanceof CatalogRestoreInvalidError) {
    return { status: 422, code: 'validation_error', message: 'The version cannot be restored', details: error.issues }
  }

  if (error instanceof AgentNotFoundError) {
    return { status: 404, code: 'agent_not_found', message: error.message }
  }

  if (error instanceof SessionNotFoundError) {
    return { status: 404, code: 'session_not_found', message: error.message }
  }

  if (error instanceof UsageCapReachedError) {
    // 429: é um limite (de uso), e o código diz qual — quem lê não procura defeito nem pede acesso.
    return { status: 429, code: 'usage_cap_reached', message: error.message }
  }

  if (error instanceof AgentUnavailableError) {
    /**
     * 403, e um código PRÓPRIO.
     *
     * ⚖️ Não é 404: o agente existe. Não é 500: ninguém quebrou — isto é uma decisão de operação, e
     * mandar quem lê procurar defeito é o erro que este código existe para não cometer. E não é 503,
     * que acenderia monitoramento de queda por um desligamento deliberado.
     *
     * ⚠️ O CÓDIGO NÃO É `unauthorized`. Ele mandaria a pessoa pedir acesso a alguém, quando o que
     * ela precisa é que alguém religue o agente. O status é o mesmo; o código é o que diz o que
     * fazer a seguir.
     */
    return { status: 403, code: 'agent_unavailable', message: error.message }
  }

  if (error instanceof ModelNotConfiguredError) {
    return { status: 422, code: 'model_not_configured', message: error.message }
  }

  if (error instanceof AgentWithoutModelError) {
    return { status: 422, code: 'agent_without_model', message: error.message }
  }

  if (error instanceof InvalidSessionChangeError) {
    return { status: 422, code: 'validation_error', message: 'Session change is invalid', details: error.issues }
  }

  if (error instanceof SessionBusyError) {
    return { status: 409, code: 'session_busy', message: error.message }
  }

  if (error instanceof InterjectionQueueFullError) {
    return { status: 409, code: 'queue_full', message: error.message }
  }

  if (error instanceof InvalidModelError) {
    return { status: 422, code: 'validation_error', message: 'Model change is invalid', details: error.issues }
  }

  if (error instanceof ModelNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof InvalidProviderError) {
    return { status: 422, code: 'validation_error', message: 'Provider is invalid', details: error.issues }
  }

  if (error instanceof ProviderNotFoundError) {
    return { status: 404, code: 'not_found', message: 'Not found' }
  }

  if (error instanceof InvalidMcpServerError) {
    return { status: 422, code: 'validation_error', message: 'MCP server is invalid', details: error.issues }
  }

  if (error instanceof InvalidHookError) {
    return { status: 422, code: 'validation_error', message: 'Hook is invalid', details: error.issues }
  }

  if (error instanceof HookNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof InvalidScheduleError) {
    return { status: 422, code: 'validation_error', message: 'Schedule is invalid', details: error.issues }
  }

  if (error instanceof InvalidPermissionsError) {
    return { status: 422, code: 'validation_error', message: 'Permissions are invalid', details: error.issues }
  }

  if (error instanceof ScheduleNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof McpServerNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof ConversationNotResumableError) {
    return { status: 409, code: 'not_resumable', message: error.message }
  }

  if (error instanceof InvalidGuidanceError) {
    return { status: 422, code: 'validation_error', message: 'Guidance is invalid', details: error.issues }
  }

  if (error instanceof InvalidLedgerError) {
    return { status: 422, code: 'validation_error', message: 'Ledger change is invalid', details: error.issues }
  }

  if (error instanceof LedgerNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof GuidanceNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof InvalidProjectError) {
    return { status: 422, code: 'validation_error', message: 'Project is invalid', details: error.issues }
  }

  if (error instanceof ProjectNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof ProjectInUseError) {
    return { status: 409, code: 'project_in_use', message: error.message, details: { agents: error.agents } }
  }

  if (error instanceof McpServerInUseError) {
    return { status: 409, code: 'mcp_server_in_use', message: error.message, details: { agents: error.agents } }
  }

  if (error instanceof ProviderInUseError) {
    return { status: 409, code: 'provider_in_use', message: error.message, details: { agents: error.agents } }
  }

  if (error instanceof AgentInUseError) {
    return { status: 409, code: 'agent_in_use', message: error.message, details: { delegators: error.delegators, isDefault: error.isDefault } }
  }

  if (error instanceof NoAgentAvailableError) {
    return { status: 503, code: 'no_agent_available', message: error.message }
  }

  if (error instanceof ProviderNotOfferedError) {
    return { status: 409, code: 'provider_not_offered', message: error.message, details: { agentId: error.agentId, providerId: error.providerId } }
  }
  // 📁 A pasta de trabalho da conversa (repositório ou worktree) não existe mais: o motivo, não "Internal error".
  if (error instanceof WorkFolderError) {
    return { status: 409, code: 'work_folder_gone', message: `A pasta de trabalho desta conversa não está disponível (${error.message}).` }
  }
  if (error instanceof ModelDisabledError) {
    return { status: 409, code: 'model_disabled', message: error.message, details: { providerId: error.providerId, modelId: error.modelId } }
  }

  if (error instanceof AgentAdminOnlyError) {
    return { status: 403, code: 'agent_admin_only', message: error.message }
  }

  if (error instanceof SubagentOnlyError) {
    return { status: 422, code: 'subagent_only', message: error.message }
  }

  if (error instanceof ProviderUnavailableError) {
    return { status: 422, code: 'provider_unavailable', message: error.message }
  }

  if (error instanceof InvalidAccessTokenError) {
    return { status: 422, code: 'validation_error', message: 'Access token is invalid', details: error.issues }
  }

  if (error instanceof AccessTokenNotFoundError) {
    return { status: 404, code: 'not_found', message: error.message }
  }

  if (error instanceof InvalidUserError) {
    return { status: 422, code: 'validation_error', message: 'User change is invalid', details: error.issues }
  }

  if (error instanceof InvalidCredentialsError) {
    return { status: 401, code: 'invalid_credentials', message: error.message }
  }

  if (error instanceof LoginLockedError) {
    return { status: 429, code: 'login_locked', message: error.message, details: { retryAfterSeconds: error.retryAfterSeconds } }
  }

  // ⚠️ 404 para os dois: setup fechado e conta inexistente não contam nada a quem sonda.
  if (error instanceof SetupUnavailableError || error instanceof UserNotFoundError) {
    return { status: 404, code: 'not_found', message: 'Not found' }
  }

  if (error instanceof AgentListDeltaError) {
    return { status: 400, code: 'delta_required', message: error.message, details: { field: error.field, ...(error.current ? { current: error.current } : {}) } }
  }

  if (error instanceof AgentDeltaTooLargeError) {
    return { status: 409, code: 'too_many_changes', message: error.message, details: { limit: error.limit, count: error.count, changes: error.changes } }
  }

  if (error instanceof InvalidAgentError) {
    return { status: 422, code: 'validation_error', message: 'Agent is invalid', details: error.issues }
  }

  if (error instanceof InvalidSettingsError) {
    return { status: 422, code: 'validation_error', message: error.message }
  }

  if (error instanceof ModeNotSupportedError) {
    return { status: 422, code: 'mode_not_supported', message: error.message }
  }

  if (error instanceof ToolsNotSupportedError) {
    return { status: 422, code: 'tools_not_supported', message: error.message }
  }

  if (error instanceof AdapterNotFoundError) {
    return { status: 500, code: 'adapter_not_found', message: error.message }
  }

  // Erro do `express.json`: corpo grande demais ou malformado é culpa do pedido, não do servidor.
  const parser = error as { type?: string; status?: number }
  if (parser?.type === 'entity.too.large') return { status: 413, code: 'payload_too_large', message: 'Request body is too large' }
  if (parser?.type === 'entity.parse.failed' || parser?.type === 'encoding.unsupported' || parser?.type === 'charset.unsupported') {
    return { status: 400, code: 'validation_error', message: 'Request body is not valid JSON' }
  }

  // ⛔ O 500 sai GENÉRICO: o texto de um erro inesperado traz caminho de arquivo, SQL, URL de MCP, corpo
  // de resposta de terceiro. O detalhe vai para o log, com o mesmo id que a resposta leva.
  const reference = randomUUID().slice(0, 8)
  console.error(`[internal ${reference}]`, error instanceof Error ? (error.stack ?? error.message) : String(error))
  return { status: 500, code: 'internal_error', message: `Internal error (ref ${reference})` }
}
