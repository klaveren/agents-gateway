/**
 * Erros que o domínio sabe nomear.
 *
 * O domínio segue sem saber o que é HTTP: quem traduz para status e código de resposta é o
 * mapper em `@infra/http/Http.Error`. O que importa aqui é que "agente inexistente" e
 * "falhou por qualquer motivo" deixem de ser a mesma coisa.
 */
export abstract class DomainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

export class AgentNotFoundError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent not found: ${agentId}`)
  }
}

export class SessionNotFoundError extends DomainError {
  constructor(public readonly sessionId: string) {
    super(`Session not found: ${sessionId}`)
  }
}

export class ModeNotSupportedError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly mode: string,
  ) {
    super(`Agent ${agentId} does not support mode: ${mode}`)
  }
}

export class AdapterNotFoundError extends DomainError {
  constructor(
    public readonly provider: string,
    public readonly mode: string,
  ) {
    super(`Adapter not found for provider: ${provider} (mode: ${mode})`)
  }
}

export class ToolsNotSupportedError extends DomainError {
  constructor(public readonly mode: string) {
    super(`The manual tool loop is only available on the chat lane, not on "${mode}"`)
  }
}

/**
 * O agente existe, funciona, e não atende agora.
 *
 * ⚖️ NÃO É "não encontrado" nem "sem permissão": é uma DECISÃO de operação, tomada na
 * configuração. A distinção importa no relato — quem lê "indisponível" não sai procurando
 * servidor caído nem pedindo acesso.
 */
export class AgentUnavailableError extends DomainError {
  constructor(message = 'O agente está indisponível no momento.') {
    super(message)
    this.name = 'AgentUnavailableError'
  }
}

/** O teto de uso do mês foi alcançado (ver `Usage.Cap`): o turno novo não começa. A mensagem já diz qual e o que fazer. */
export class UsageCapReachedError extends DomainError {
  constructor(message: string) {
    super(message)
    this.name = 'UsageCapReachedError'
  }
}

/**
 * Uma alteração de configuração que não faz sentido — por exemplo, apagar um campo obrigatório.
 * É erro de quem pediu (422), e não do serviço.
 */
export class InvalidSettingsError extends DomainError {
  constructor(
    public readonly field: string,
    reason?: string,
  ) {
    super(reason ? `Invalid settings field ${field}: ${reason}` : `Settings field cannot be cleared: ${field}`)
  }
}

/**
 * Um agente que não pode ser salvo como veio. Carrega TODOS os problemas, campo a campo: a tela
 * mostra cada um onde ele está, em vez de um de cada vez a cada tentativa.
 */
export class InvalidAgentError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Agent is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

/** Uma conta que não pode ser criada ou mudada como veio. Todos os problemas, campo a campo. */
export class InvalidUserError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`User change is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class UserNotFoundError extends DomainError {
  constructor(public readonly userId: string) {
    super(`User not found: ${userId}`)
  }
}

/**
 * Login recusado. ⛔ UMA mensagem só para e-mail inexistente, senha errada e conta desativada:
 * distinguir contaria a quem tenta quais e-mails têm conta.
 */
export class InvalidCredentialsError extends DomainError {
  constructor() {
    super('Invalid e-mail or password')
  }
}

/** Tentativas demais para o mesmo e-mail: espera antes de tentar de novo. */
export class LoginLockedError extends DomainError {
  constructor(public readonly retryAfterSeconds: number) {
    super('Too many attempts. Try again later.')
  }
}

/** O setup do primeiro admin não está disponível: já há conta, ou o pedido não veio desta máquina. */
export class SetupUnavailableError extends DomainError {
  constructor() {
    super('Setup is not available')
  }
}

export class InvalidProviderError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Provider is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class ProviderNotFoundError extends DomainError {
  constructor(public readonly providerId: string) {
    super(`Provider not found: ${providerId}`)
  }
}

/** Provider que algum agente usa não se apaga: troque o provider desses agentes antes. */
export class ProviderInUseError extends DomainError {
  constructor(
    public readonly providerId: string,
    public readonly agents: string[],
  ) {
    super(`Provider ${providerId} is used by: ${agents.join(', ')}`)
  }
}

/** O provider do agente não existe ou está desligado: nenhuma sessão nasce nele. */
export class ProviderUnavailableError extends DomainError {
  constructor(public readonly providerId: string) {
    super(`Provider ${providerId} is not available (missing or disabled). Check it in Providers.`)
  }
}

/** O agente não roda neste provider: ele não está entre os `providers` do agente. */
export class ProviderNotOfferedError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly providerId: string,
  ) {
    super(`Agent ${agentId} does not run on provider ${providerId}: add it to the agent's providers.`)
  }
}

/** ⛔ Agente que outro usa (delegação) ou que é o padrão das configurações: apagar quebraria quem depende dele. */
export class AgentInUseError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly delegators: string[],
    public readonly isDefault: boolean,
  ) {
    super(
      [delegators.length ? `delegated to by ${delegators.join(', ')}` : '', isDefault ? 'it is the default agent in Settings' : '']
        .filter(Boolean)
        .join('; ')
        .replace(/^/, `Agent ${agentId} is in use: `),
    )
  }
}

/** ⛔ Nenhum agente pode abrir conversa agora (provider desligado, sem modelo, sem chave). */
export class NoAgentAvailableError extends DomainError {
  constructor() {
    super('No agent is available right now: enable a provider, a model and save a key in Providers.')
  }
}

/** ⛔ O modelo da conversa foi desativado (ou sumiu do provider) depois que ela começou. */
export class ModelDisabledError extends DomainError {
  constructor(
    public readonly providerId: string,
    public readonly modelId: string,
  ) {
    super(`Model ${modelId} is no longer enabled for ${providerId}: switch the conversation model or enable it in Providers.`)
  }
}

/** ⛔ Agente que quem o criou marcou como só para admin (`IAgent.adminOnly`), para quem não administra. */
export class AgentAdminOnlyError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent ${agentId} is for administrators only.`)
  }
}

/** ⛔ Subagente só é chamado por outro agente: conversa direta com ele é recusada. */
export class SubagentOnlyError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent ${agentId} is a subagent: it is only called by another agent (talk), never in a direct conversation.`)
  }
}

export class ModelNotFoundError extends DomainError {
  constructor(
    public readonly providerId: string,
    public readonly modelId: string,
  ) {
    super(`Model not found in the catalog of ${providerId}: ${modelId}`)
  }
}

export class InvalidModelError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Model change is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

/** O agente não tem nenhum modelo ativado no catálogo do provider: nenhuma sessão nasce nele. */
export class AgentWithoutModelError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent ${agentId} has no enabled model. Enable one in Providers → Models, then pick it in the agent.`)
  }
}

/**
 * 🔌 O agente do projeto CONECTADO não tem com o que rodar nesta máquina: nem o grupo dele, nem grupo padrão, nem modelo
 * padrão configurados aqui (ver `resolveConnected`). A conversa não abre, e a mensagem diz onde resolver.
 */
export class ModelNotConfiguredError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly projectId: string,
    public readonly modelGroup?: string,
  ) {
    super(
      `O agente ${agentId} não tem modelo nesta máquina${modelGroup ? ` (o grupo "${modelGroup}" não está configurado aqui)` : ''}: configure um grupo ou um modelo padrão em Projeto → Configurações (projeto ${projectId}).`,
    )
  }
}

/** O que se pediu trocar numa sessão viva não vale (modelo fora do agente, nível fora do protocolo). */
export class InvalidSessionChangeError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Session change is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

/** A sessão está no meio de um turno: trocar agora valeria pela metade. */
export class SessionBusyError extends DomainError {
  constructor(public readonly sessionId: string) {
    super(`Session ${sessionId} is answering; wait for the turn to finish.`)
  }
}

/** A fila das mensagens durante o turno está cheia (ver `Interjection.Policy`). */
export class InterjectionQueueFullError extends DomainError {
  constructor(
    public readonly sessionId: string,
    public readonly max: number,
  ) {
    super(`Session ${sessionId} already has ${max} messages waiting for the turn; wait for it to take them.`)
  }
}

/** O token de acesso pedido não vale (nome, validade, limite por conta). */
export class InvalidAccessTokenError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Access token is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class AccessTokenNotFoundError extends DomainError {
  constructor(public readonly tokenId: string) {
    super(`Access token not found: ${tokenId}`)
  }
}

/** O servidor MCP pedido não vale (id, nome, URL, autenticação). Todos os problemas de uma vez. */
export class InvalidMcpServerError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`MCP server is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

/** O hook pedido não vale (nome, prompt, verificação). Todos os problemas de uma vez. */
export class InvalidHookError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Hook is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

/** A conversa gravada não volta: é de um subagente (só a delegação a abre). O resto (agente apagado, modelo desligado) sai com o erro de sempre. */
export class ConversationNotResumableError extends DomainError {
  constructor(
    public readonly sessionId: string,
    public readonly reason: string,
  ) {
    super(`Conversation ${sessionId} cannot be resumed: ${reason}`)
  }
}

/** A rule ou o documento pedido não vale. Todos os problemas de uma vez. */
export class InvalidGuidanceError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Guidance is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class GuidanceNotFoundError extends DomainError {
  constructor(
    public readonly kind: 'rule' | 'doc' | 'resource' | 'import issue',
    public readonly id: string,
  ) {
    super(`${kind === 'rule' ? 'Rule' : kind === 'doc' ? 'Document' : kind === 'resource' ? 'Resource' : 'Import issue'} not found: ${id}`)
  }
}

export class InvalidScheduleError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Schedule is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class InvalidPermissionsError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Permissions are invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class ScheduleNotFoundError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly scheduleName: string,
  ) {
    super(`Schedule not found: ${agentId}/${scheduleName}`)
  }
}

export class HookNotFoundError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly hookName: string,
  ) {
    super(`Hook not found: ${agentId}/${hookName}`)
  }
}

export class McpServerNotFoundError extends DomainError {
  constructor(public readonly serverId: string) {
    super(`MCP server not found: ${serverId}`)
  }
}

/** Ainda há agente usando o servidor: tirar dele primeiro (como `ProviderInUseError`). */
/** O projeto pedido não vale (id, nome, membros). Todos os problemas de uma vez. */
export class InvalidProjectError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Project is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class ProjectNotFoundError extends DomainError {
  constructor(public readonly projectId: string) {
    super(`Project not found: ${projectId}`)
  }
}

/** ⛔ Projeto com agente não se apaga: os agentes ficariam apontando para o nada. */
export class ProjectInUseError extends DomainError {
  constructor(
    public readonly projectId: string,
    public readonly agents: string[],
  ) {
    super(`Project ${projectId} still has agents: ${agents.join(', ')}`)
  }
}

export class McpServerInUseError extends DomainError {
  constructor(
    public readonly serverId: string,
    public readonly agents: string[],
  ) {
    super(`MCP server ${serverId} is used by: ${agents.join(', ')}`)
  }
}

/** A revisão (ou o lote) pedida para restaurar não existe. */
export class CatalogRevisionNotFoundError extends DomainError {
  constructor(what: string) {
    super(`Not found: ${what}`)
  }
}

/**
 * ⛔ CONCORRÊNCIA OTIMISTA: alguém mexeu no item depois da revisão que a pessoa viu (`expectedRevision`), ou ele mudou
 * fora do histórico. Volta o estado atual para ela rever o diff antes de tentar de novo.
 */
export class CatalogRevisionConflictError extends DomainError {
  constructor(
    message: string,
    public readonly current: { revision: number; exists: boolean; hash?: string } | Record<string, unknown>,
  ) {
    super(message)
  }
}

/** Uma ampliação de permissão a confirmar: a chave estável e o texto para quem confirma (ver `Catalog.Widening`). */
export interface IWideningRef {
  key: string
  description: string
}

/** ⛔ A troca amplia acesso e o `confirm` do pedido não é EXATAMENTE o conjunto calculado (ausente, a mais ou a menos). */
export class CatalogWideningConfirmationError extends DomainError {
  constructor(public readonly widenings: readonly IWideningRef[]) {
    super(`This change widens access: confirm exactly these keys: ${widenings.map((item) => item.key).join(', ')}`)
  }
}

/** ⛔ Ampliação só por um admin na tela (sessão de login): token de acesso (CI) não aceita, nem com `confirm`. */
export class CatalogWideningForbiddenError extends DomainError {
  constructor(public readonly widenings: readonly IWideningRef[]) {
    super('This change widens access: only an administrator signed in on the screen can accept it; an access token cannot')
  }
}

/** ⛔ A troca ACRESCENTA projetos ao `sharedWith` que quem pede não administra: compartilhar é só com projeto que se administra. */
export class CatalogShareForbiddenError extends DomainError {
  constructor(public readonly projects: readonly string[]) {
    super(`This change shares an item with projects you do not administer: ${projects.join(', ')}`)
  }
}

/**
 * ⛔ A troca grava um MCP PRIVILEGIADO (roda no host: `process`, `container`; ou recebe a credencial de quem conversa:
 * `auth: caller`) e quem pede não é o admin do gateway — a mesma regra do cadastro pela tela de MCPs.
 */
export class CatalogPrivilegedMcpError extends DomainError {
  constructor(public readonly servers: readonly string[]) {
    super(`Only a gateway administrator writes an MCP server that runs on the host or receives the caller's credential: ${servers.join(', ')}`)
  }
}

/**
 * ⛔ O PLANO MUDOU: o `planHash` do pedido não é o do plano recalculado agora (alguém mexeu no catálogo, ou o pacote é
 * outro). Nada foi gravado; volta o plano novo para a pessoa rever.
 */
export class CatalogPlanChangedError extends DomainError {
  constructor(public readonly plan: unknown) {
    super('The import plan changed since it was computed: review the new plan and apply it again')
  }
}

/** Um item do plano que impede o import: o `error` ou o `conflict`, com os motivos; ou um arquivo fora do formato. */
export interface IImportBlocker {
  ref: string
  op: string
  issues: Array<{ field: string; message: string }>
}

/** ⛔ O plano tem item com erro ou conflito (ou arquivo fora do formato): NADA é aplicado. Corrija e planeje de novo. */
export class CatalogImportBlockedError extends DomainError {
  constructor(public readonly blockers: readonly IImportBlocker[]) {
    super(`The import has items that cannot be applied (nothing was written): ${blockers.map((item) => `${item.ref} (${item.op})`).join(', ')}`)
  }
}

/** A versão a restaurar não passa mais nas regras de hoje (ou o item não pode ser restaurado assim). Todos os problemas. */
export class CatalogRestoreInvalidError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`The version cannot be restored: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class PermissionRequestNotFoundError extends DomainError {
  constructor(public readonly requestId: string) {
    super(`Permission request not found: ${requestId}`)
  }
}

/** O pedido não está mais pendente (já decidido, ou venceu): nada muda. */
export class PermissionRequestClosedError extends DomainError {
  constructor(
    public readonly requestId: string,
    public readonly status: string,
  ) {
    super(
      status === 'expired'
        ? `Permission request ${requestId} expired: it can no longer be approved; the agent must ask again`
        : `Permission request ${requestId} is already ${status}`,
    )
  }
}

/**
 * ⛔ Aprovar pedido de permissão é só de um administrador NA TELA (a sessão de login no cookie). Agente, cliente MCP e
 * token de acesso nunca aprovam — nem o próprio pedido, nem o de outro.
 */
export class PermissionRequestForbiddenError extends DomainError {
  constructor() {
    super('Only an administrator signed in on the screen can approve a permission request; an agent, an MCP client or an access token cannot')
  }
}

/** Uma escrita no ledger que não passa pela regra (ver `Ledger.Policy`): todos os problemas, campo a campo. */
export class InvalidLedgerError extends DomainError {
  constructor(public readonly issues: Array<{ field: string; message: string }>) {
    super(`Ledger change is invalid: ${issues.map((issue) => `${issue.field} (${issue.message})`).join('; ')}`)
  }
}

export class LedgerNotFoundError extends DomainError {
  constructor(
    public readonly kind: 'context' | 'line' | 'agent',
    public readonly id: string,
  ) {
    super(`${kind === 'context' ? 'Ledger context' : kind === 'line' ? 'Ledger line' : 'Agent'} not found: ${id}`)
  }
}

/**
 * 🔌 O projeto conectado (ver `ProjectConnection.Service`):
 * - `invalid`: o pedido (id, url);
 * - `exists`: já há um projeto com esse id aqui;
 * - `unauthorized`: a origem recusou o token (revogado, vencido, a conta saiu do projeto);
 * - `unavailable`: a origem não respondeu;
 * - `busy`: já está atualizando;
 * - `not_found`: o projeto não é conectado.
 */
export type TProjectConnectionFailure = 'invalid' | 'exists' | 'unauthorized' | 'unavailable' | 'busy' | 'not_found'

export class ProjectConnectionError extends DomainError {
  constructor(
    readonly reason: TProjectConnectionFailure,
    message: string,
  ) {
    super(message)
    this.name = 'ProjectConnectionError'
  }
}

/**
 * 🔌 A escrita no ledger de um agente de projeto conectado ficou na FILA: a origem está fora do ar. Não é falha — entra
 * na ordem quando ela voltar. A ferramenta responde isso ao agente (sucesso, com o aviso).
 */
export class LedgerQueuedError extends DomainError {
  constructor(message = 'A origem do projeto está fora do ar: a escrita no ledger ficou na fila e entra quando ela voltar.') {
    super(message)
    this.name = 'LedgerQueuedError'
  }
}
