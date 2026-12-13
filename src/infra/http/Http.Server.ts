import { PermissionsService } from '@application/Permissions.Service'
import { ConnectController } from './Connect.Controller'
import { requestScope } from './Request.Scope'
import { applyServerTimeouts } from './Server.Timeouts'
import { ProjectConnectionsController } from './ProjectConnections.Controller'
import { ProjectVariablesController } from './ProjectVariables.Controller'
import { AgentProjectLayerController } from './AgentProjectLayer.Controller'
import { AuditController } from './Audit.Controller'
import { SqliteAuditRepository } from '@infra/persistence/Sqlite.AuditRepository'
import { SqlitePermissionRepository } from '@infra/persistence/Sqlite.PermissionRepository'
import { ProjectAccountsService } from '@application/ProjectAccounts.Service'
import { SqliteProjectAccountRepository } from '@infra/persistence/Sqlite.ProjectAccountRepository'
import { PermissionsController } from './Permissions.Controller'
import { PermissionRequestsController } from './PermissionRequests.Controller'
import { LedgerController } from './Ledger.Controller'
import { ProjectAccountsController } from './ProjectAccounts.Controller'
import { SecretMaskController } from './SecretMask.Controller'
import { SecretMasker } from '@infra/secrets/Secret.Masker'
import { SchedulesController } from './Schedules.Controller'
import { AgentSchedulesService } from '@application/AgentSchedules.Service'
import { ScheduleRunner } from '@application/Schedule.Runner'
import { SqliteAgentScheduleRepository } from '@infra/persistence/Sqlite.AgentScheduleRepository'
import { grantCredential } from './Grant.Credential'
import { cookieCredential } from './Session.Cookie'
import { AgentController } from './Agent.Controller'
import { AuthController } from './Auth.Controller'
import { ProvidersController } from './Providers.Controller'
import { UsageController } from './Usage.Controller'
import { SpeechController } from './Speech.Controller'
import { SpeechService } from '@application/Speech.Service'
import { SqliteUserPreferenceRepository } from '@infra/persistence/Sqlite.UserPreferenceRepository'
import { McpServersController } from './McpServers.Controller'
import { McpProxyController } from './McpProxy.Controller'
import { TurnToolsController } from './TurnTools.Controller'
import { PackagesController } from './Packages.Controller'
import { HOOK_PATH, HooksController } from './Hooks.Controller'
import { ProjectsController } from './Projects.Controller'
import { ImportController } from './Import.Controller'
import { CatalogController } from './Catalog.Controller'
import { CatalogHistoryQuery } from '@application/CatalogHistory.Query'
import { SqliteCatalogHistoryRepository } from '@infra/persistence/Sqlite.CatalogHistoryRepository'
import { ImportScanUseCase } from '@application/ImportScan.Usecase'
import { GuidanceController } from './Guidance.Controller'
import { GuidanceService } from '@application/Guidance.Service'
import { SqliteGuidanceRepository } from '@infra/persistence/Sqlite.GuidanceRepository'
import { ProjectsService } from '@application/Projects.Service'
import { SqliteProjectRepository } from '@infra/persistence/Sqlite.ProjectRepository'
import { AgentHooksService } from '@application/AgentHooks.Service'
import { SqliteAgentHookRepository } from '@infra/persistence/Sqlite.AgentHookRepository'
import { randomBytes } from 'node:crypto'
import { McpServersService } from '@application/McpServers.Service'
import { ProvidersService } from '@application/Providers.Service'
import { McpRegistry } from '@infra/mcp/Mcp.Registry'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { SqliteCredentialStore } from '@infra/persistence/Sqlite.CredentialStore'
import { SqliteProviderRepository } from '@infra/persistence/Sqlite.ProviderRepository'
import { SecretBox } from '@infra/secrets/Aes.SecretBox'
import express, { Express, NextFunction, Request, RequestHandler, Response } from 'express'
import { Server } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { toHttpFailure } from './Http.Error'
import { fail } from './Http.Response'
import { OPENAPI_DOCUMENT } from './Openapi.Schema'
import { identityFromToken, tokenFromHeader, withCaller } from '@infra/mcp/Caller.Identity'
import { handleSelfMcp, rejectSelfMcp } from './SelfMcp.Controller'
import {
  CALLER_HEADER,
  catalogImportLimit,
  corsMiddleware,
  host,
  jsonLimit,
  requireCaller,
  messageJsonLimit,
  failureLimit,
  hostAllowlist,
  rateLimit,
  securityHeaders,
  trustProxySetting,
} from './Security.Middleware'
import { compressJson, gzipStatic } from './Compression.Middleware'

export const API_PREFIX = '/v1'

/**
 * As ÚNICAS rotas que respondem sem credencial de quem chama.
 *
 * ⚖️ CURTA PARA CABER NUM OLHAR: ninguém abre uma rota por distração. `/health` é o que o
 * orquestrador e o monitor chamam, e não tem credencial de usuário nenhuma. Fora ele:
 *
 * · `/shared/:id` é a conversa que alguém abriu por link, para quem não tem conta: o `:id` é o `shareId`
 * (o segredo do link), a resposta é só leitura e só a projeção pública, e fechar o compartilhamento a
 * revoga.
 *
 * · `/auth/status`, `/auth/setup` e `/auth/login` são a porta de entrada: sem credencial ainda, por
 * definição. O setup só funciona com zero contas e pedido desta máquina; o login tem trava de força bruta.
 *
 * Rota pública nova entra aqui — e só aqui, de propósito.
 */
/** A mensagem de uma conversa: leva anexo, por isso o teto de corpo grande. */
/** A mensagem da conversa e a resposta pela caixa de Mensagens: as duas levam anexos (📎). */
const MESSAGE_ROUTE = /^\/v1\/(sessions\/[^/]+\/messages|messages\/[^/]+\/reply)\/?$/
/**
 * ⚖️ As rotas que gravam CONTEÚDO, cujo tamanho é de quem escreve (o sistema não impõe teto): o agente (prompt, soul,
 * triggers), os hooks e agendamentos dele (o prompt), rules, documentos, skills/commands e o complemento dos protocolos.
 * Também o MCP próprio (as mesmas gravações, como ferramenta) e o `turn-tools` (o rascunho do construtor num CLI).
 */
const CONTENT_ROUTES: readonly RegExp[] = [
  /^\/v1\/agents(?:\/[^/]+)?\/?$/,
  /^\/v1\/agents\/[^/]+\/(?:hooks|schedules)(?:\/[^/]+)?\/?$/,
  /^\/v1\/(?:rules|docs|resources)(?:\/[^/]+)?\/?$/,
  /^\/v1\/protocols\/[^/]+\/addendum\/?$/,
  /^\/v1\/(?:mcp|turn-tools)\/?$/,
  // Os arquivos de recurso: o conteúdo (base64, até 1 MB) e a lista de um recurso ou agente.
  /^\/v1\/files\/?$/,
  /^\/v1\/(?:resources|agents)\/[^/]+\/files\/?$/,
  // O editor de arquivos da conversa (até 1 MB de texto).
  /^\/v1\/sessions\/[^/]+\/files\/?$/,
]
const HOOK_ROUTE = /^\/v1\/hook\/[^/]+\/[^/]+\/?$/
/** O import do catálogo: o pacote inteiro, em JSON ou `.tar.gz`, com o limite próprio (`CATALOG_IMPORT_LIMIT`). */
const CATALOG_IMPORT_ROUTE = /^\/v1\/catalog\/import\/(?:plan|apply)\/?$/
/** Os tipos do `.tar.gz` do export (o resto vai pelo JSON). */
const ARCHIVE_TYPES = ['application/gzip', 'application/x-gzip', 'application/x-tar', 'application/octet-stream']
/** As rotas com limite por origem (ver `rateLimit`). */
export const THROTTLED_PATHS = ['/auth/login', '/auth/setup', '/auth/password']

/** ⚠️ O hook é público: a credencial dele é a chave do hook (ver `Hooks.Controller`), não uma conta. */
export const PUBLIC_PATHS: readonly string[] = ['/health', '/health/drain', '/shared/:id', '/auth/status', '/auth/setup', '/auth/login', HOOK_PATH, '/oauth/callback']

/** As rotas da origem dos projetos conectados: o token de conexão é conferido no controller (`Connect.Controller`). */
const CONNECT_PREFIX = '/connect/'

export type TRouteMethod = 'get' | 'post' | 'put' | 'patch' | 'delete'

export interface IRoute {
  method: TRouteMethod
  /** Caminho sem o prefixo de versão, no estilo do Express (`/sessions/:id`). */
  path: string
  handler: RequestHandler
}

export class HttpServer {
  public readonly app: Express
  private readonly routes: IRoute[]

  constructor(
    private readonly controller: AgentController,
    private readonly auth: AuthController = new AuthController({}),
    providers: ProvidersController = defaultProvidersController(),
    usage?: UsageController,
    mcpServers: McpServersController = defaultMcpServersController(),
    mcpProxy?: McpProxyController,
    packages: PackagesController = new PackagesController(),
    hooks?: HooksController,
    projects?: ProjectsController,
    guidance?: GuidanceController,
    schedules?: SchedulesController,
    permissions?: PermissionsController,
    accounts?: ProjectAccountsController,
    secretMask?: SecretMaskController,
    importer?: ImportController,
    catalog?: CatalogController,
    permissionRequests?: PermissionRequestsController,
    ledger?: LedgerController,
    /** A auditoria (ver `Audit.Controller`): grava as rotas que mudam algo e mostra em `GET /audit`. */
    private readonly audit: AuditController = new AuditController({ repository: new SqliteAuditRepository() }),
    /** 🔌 A origem dos projetos conectados (ver `Connect.Controller`): o gateway de um dev usa um projeto desta instalação. */
    connect: ConnectController = new ConnectController({}),
    /** 🔌 Os projetos conectados, do lado do dev (ver `ProjectConnections.Controller`). */
    connections: ProjectConnectionsController = new ProjectConnectionsController({}),
    /** As variáveis do projeto (ver `ProjectVariables.Controller`): as secretas e os valores que os MCPs pedem. */
    variables: ProjectVariablesController = new ProjectVariablesController({}),
    /** A camada do projeto dos agentes globais (ver `AgentProjectLayer.Controller`). */
    agentLayers: AgentProjectLayerController = new AgentProjectLayerController({}),
    /** 🔊 A voz das mensagens (ver `Speech.Controller`). */
    speech: SpeechController = defaultSpeech(),
  ) {
    this.app = express()
    this.app.disable('x-powered-by')
    // Atrás de um proxy listado em `TRUST_PROXY`, `req.ip` e `req.secure` vêm do `X-Forwarded-*` dele.
    const trusted = trustProxySetting()
    if (trusted) this.app.set('trust proxy', trusted)
    this.app.use(hostAllowlist())
    this.app.use(securityHeaders())
    this.app.use(corsMiddleware())
    this.app.use(compressJson())
    // ⛔ Dois tetos: o pequeno vale para tudo (o corpo é lido ANTES da autenticação); o grande, só para a
    // mensagem de uma conversa, que leva anexo, e para as rotas que gravam conteúdo (`CONTENT_ROUTES`).
    const small = express.json({ limit: jsonLimit() })
    const large = express.json({ limit: messageJsonLimit() })
    // ⚖️ O hook lê o corpo CRU: a assinatura HMAC é dos bytes exatos, e o serviço que chama manda o que quiser.
    const raw = express.raw({ type: () => true, limit: '256kb' })
    // O pacote do catálogo: o `.tar.gz` cru (o controller abre) ou o JSON, os dois com o limite do import.
    const importArchive = express.raw({ type: ARCHIVE_TYPES, limit: catalogImportLimit() })
    const importJson = express.json({ limit: catalogImportLimit() })
    // ⛔ A concessão do turno (agente de CLI) vira a credencial do dono do turno, por dentro: o agente nunca leva o token.
    this.app.use(grantCredential())
    // A sessão da tela chega no cookie HttpOnly; daqui em diante é a mesma credencial do cabeçalho.
    // ⛔ ANTES dos parsers: o teto do corpo depende de saber se há credencial (o cookie só vira header aqui).
    this.app.use(cookieCredential())
    // "Manter conectado": o uso pela tela renova a sessão longa (no máximo 1×/hora) e anota o último uso.
    this.app.use(this.auth.sessionKeepAlive)
    const isLarge = (path: string) => MESSAGE_ROUTE.test(path) || CONTENT_ROUTES.some((route) => route.test(path))
    this.app.use((req, res, next) => {
      if (HOOK_ROUTE.test(req.path)) return raw(req, res, next)
      const importing = CATALOG_IMPORT_ROUTE.test(req.path)
      if (!importing && !isLarge(req.path)) return small(req, res, next)
      // ⛔ O corpo grande (25 MB, e o pacote do import) só é lido de quem tem credencial PROVADA: antes, `POST /v1/agents` sem login parseava 20 MB (DoS).
      const parse = (proven: boolean) =>
        !proven ? small(req, res, next) : importing ? importArchive(req, res, (error?: unknown) => (error ? next(error) : importJson(req, res, next))) : large(req, res, next)
      this.auth.provenBeforeBody(req, controller.callerProof).then(parse, () => parse(false))
    })

    this.routes = buildRoutes(
      controller,
      auth,
      providers,
      usage ?? new UsageController({ conversations: controller.conversations }),
      mcpServers,
      mcpProxy ??
        new McpProxyController({ registry: new McpRegistry(new SqliteMcpServerRepository(), { get: () => undefined }), session: () => undefined, agent: () => undefined }),
      packages,
      hooks ?? new HooksController({ hooks: defaultHooks(), sessionFor: () => undefined }),
      projects ?? new ProjectsController({ projects: defaultProjects() }),
      guidance ?? new GuidanceController({ guidance: new GuidanceService(new SqliteGuidanceRepository(), () => false) }),
      schedules ?? defaultSchedules(),
      permissions ?? defaultPermissions(),
      accounts ?? defaultAccounts(),
      secretMask ?? new SecretMaskController({ masker: new SecretMasker(new SecretBox(randomBytes(32))) }),
      importer ?? defaultImporter(),
      catalog ?? defaultCatalog(),
      permissionRequests ?? new PermissionRequestsController({}),
      ledger ?? new LedgerController({}),
    )
    this.routes.push({ method: 'get', path: '/audit', handler: this.audit.list })
    this.routes.push(
      { method: 'get', path: '/messages/:conversationId/:messageId/speech', handler: speech.messageSpeech },
      { method: 'get', path: '/me/voice', handler: speech.getVoice },
      { method: 'put', path: '/me/voice', handler: speech.putVoice },
      { method: 'get', path: '/me/voice/sample', handler: speech.voiceSample },
    )
    this.routes.push(
      { method: 'get', path: '/connect/:projectId/version', handler: connect.version },
      { method: 'get', path: '/connect/:projectId/changes', handler: connect.changes },
      { method: 'get', path: '/connect/:projectId/events', handler: connect.events },
      { method: 'get', path: '/connect/:projectId/package', handler: connect.catalogPackage },
      { method: 'get', path: '/connect/:projectId/files/:sha256', handler: connect.file },
      { method: 'get', path: '/connect/:projectId/ledger/:agentId', handler: connect.ledgerIndex },
      { method: 'get', path: '/connect/:projectId/ledger/:agentId/contexts/:topic', handler: connect.ledgerContext },
      { method: 'get', path: '/connect/:projectId/ledger/:agentId/search', handler: connect.ledgerSearch },
      { method: 'post', path: '/connect/:projectId/ledger/:agentId/write', handler: connect.ledgerWrite },
      { method: 'post', path: '/connect/:projectId/usage', handler: connect.usage },
      { method: 'get', path: '/connect/:projectId/messages', handler: connect.listMessages },
      { method: 'get', path: '/connect/:projectId/messages/:key', handler: connect.messageItem },
      { method: 'post', path: '/connect/:projectId/messages/:key/read', handler: connect.readMessage },
      { method: 'put', path: '/connect/:projectId/messages/:key/archive', handler: connect.archiveMessage },
      { method: 'post', path: '/connect/:projectId/messages/:key/reply', handler: connect.replyMessage },
      { method: 'put', path: '/connect/:projectId/messages/:key/:messageId/status', handler: connect.setMessageStatus },
      { method: 'get', path: '/connections', handler: connections.list },
      { method: 'post', path: '/connections', handler: connections.connect },
      { method: 'get', path: '/connections/:projectId', handler: connections.get },
      { method: 'post', path: '/connections/:projectId/check', handler: connections.check },
      { method: 'post', path: '/connections/:projectId/sync', handler: connections.sync },
      { method: 'put', path: '/connections/:projectId/token', handler: connections.replaceToken },
      { method: 'put', path: '/connections/:projectId/models', handler: connections.setModels },
      { method: 'put', path: '/connections/:projectId/auto-update', handler: connections.setAutoUpdate },
      { method: 'post', path: '/connections/:projectId/update-seen', handler: connections.markUpdateSeen },
      { method: 'put', path: '/connections/:projectId/env', handler: connections.setEnv },
      { method: 'put', path: '/connections/:projectId/secrets', handler: connections.setSecrets },
      { method: 'delete', path: '/connections/:projectId', handler: connections.disconnect },
      { method: 'get', path: '/connections/:projectId/agents/:agentId/local', handler: connections.getLocal },
      { method: 'put', path: '/connections/:projectId/agents/:agentId/local', handler: connections.saveLocal },
      { method: 'patch', path: '/connections/:projectId/agents/:agentId/local', handler: connections.adjustLocal },
      { method: 'delete', path: '/connections/:projectId/agents/:agentId/local', handler: connections.removeLocal },
      { method: 'get', path: '/projects/:projectId/secrets', handler: variables.secrets },
      { method: 'put', path: '/projects/:projectId/secrets/:name', handler: variables.saveSecret },
      { method: 'delete', path: '/projects/:projectId/secrets/:name', handler: variables.removeSecret },
      { method: 'get', path: '/projects/:projectId/mcp-variables', handler: variables.mcpVariables },
      { method: 'put', path: '/projects/:projectId/mcp-variables/:server/:name', handler: variables.saveMcpVariable },
      { method: 'delete', path: '/projects/:projectId/mcp-variables/:server/:name', handler: variables.removeMcpVariable },
      { method: 'post', path: '/projects/:projectId/accounts/:accountId/move-to-variables', handler: variables.moveAccount },
      { method: 'get', path: '/projects/:projectId/agents/:agentId/layer', handler: agentLayers.get },
      { method: 'put', path: '/projects/:projectId/agents/:agentId/layer', handler: agentLayers.save },
      { method: 'delete', path: '/projects/:projectId/agents/:agentId/layer', handler: agentLayers.remove },
    )
    this.setupRoutes()
    this.setupFrontend()
  }

  /**
   * A tela (Vue, `web/dist`) na raiz.
   *
   * ⚖️ DEPOIS DA API, de propósito: o fallback do SPA devolve `index.html` para qualquer GET que
   * peça HTML, e registrado antes ele responderia no lugar de uma rota da API. Rota desconhecida em
   * `/v1` continua sendo da API (404 dela), nunca a tela.
   *
   * Sem `web/dist` (o front não foi compilado), sobe só a API.
   */
  private setupFrontend() {
    const web = resolveWebDir()
    if (!web) return

    this.app.use(gzipStatic(web))
    this.app.use(express.static(web, { index: false }))
    this.app.get(/^(?!\/v1(\/|$)).*/, (req, res, next) => {
      if (!req.accepts('html')) return next()
      // ⚠️ `no-cache` no index: é ele que aponta o bundle (com hash no nome). Em cache, o navegador seguia
      // abrindo a tela ANTIGA depois de cada deploy, até alguém forçar o recarregamento.
      res.setHeader('Cache-Control', 'no-cache')
      res.sendFile(path.join(web, 'index.html'))
    })
  }

  /** A tabela de rotas como dado, para o teste conferir contra o OpenAPI. */
  get routeTable(): ReadonlyArray<{ method: TRouteMethod; path: string }> {
    return this.routes.map(({ method, path: routePath }) => ({ method, path: routePath }))
  }

  private setupRoutes() {
    /**
     * Abre o escopo da credencial de quem chamou, e o mantém pelo turno inteiro.
     *
     * ⚠️ ENVOLVE O HANDLER, não só o começo dele. Um turno agêntico é um stream que vive minutos: o
     * SDK do provider chama a tool, a tool chama o MCP, e é ali no fundo que a credencial é usada.
     * Encerrar o escopo antes disso faria a chamada cair no que estiver configurado no ambiente do
     * MCP — que pode ser a conta de outra pessoa.
     *
     * ⚖️ HEADER PRÓPRIO (`X-Tool-Authorization`), e não o `Authorization`: é a credencial que o gateway
     * REPASSA às ferramentas, e um proxy na frente que mexa no `Authorization` não a toca. Na tela, vem do
     * cookie HttpOnly (ver `Session.Cookie`).
     *
     * ⛔ E é a ÚNICA fonte de identidade. Nada que venha no corpo ou na query pode dizer quem o
     * chamador é: seria pedir para a pessoa declarar a própria conta.
     */
    const callerScope = (req: Request, _res: Response, next: NextFunction) => {
      const token = tokenFromHeader(req.headers[CALLER_HEADER])

      // ⚠️ A identidade lida aqui é só RÓTULO (o token não é verificado). Quem decide acesso passa por
      // `resolveCaller`, que exige a prova.
      return withCaller(token ? { token, ...identityFromToken(token) } : {}, () => next())
    }

    const identity = requireCaller()
    // O token de acesso vira sessão ANTES de tudo que lê a credencial (ver `AuthController.accessTokenGate`).
    const exchange = this.auth.accessTokenGate

    // O contrato também é fechado: entrega o mapa de todas as rotas, e presença de header não é
    // identidade — então passa pelo mesmo portão e pela mesma resolução do chamador.
    this.app.get(`${API_PREFIX}/openapi.json`, exchange, identity, callerScope, this.controller.guardCaller, (_req, res) => {
      res.json(OPENAPI_DOCUMENT)
    })

    // ⛔ Login e setup: 20 por minuto por origem. A trava por e-mail não segura quem troca de e-mail.
    const throttled = rateLimit({ windowMs: 60_000, max: Number(process.env.AUTH_RATE_LIMIT) || 20 })
    // ⛔ Hook: a cota fica no `HooksController.receive` — a de sucesso por hook (`HOOK_RATE_LIMIT`), a de falha por IP
    // (`HOOK_FAIL_LIMIT`), contadas DEPOIS de conferir a chave: um anônimo não esgota a cota do webhook legítimo.
    // ⛔ `/connect`: token de conexão errado, vencido ou de outro projeto, 10 por minuto por origem (`CONNECT_FAIL_LIMIT`); depois, 429.
    // Só a recusa conta: o gateway conectado com o token certo faz poll e SSE sem limite.
    const connectGuard = failureLimit({ windowMs: 60_000, max: Number(process.env.CONNECT_FAIL_LIMIT) || 10, codes: ['unauthorized', 'connection_unauthorized'] })
    for (const { method, path: routePath, handler } of this.routes) {
      // A auditoria anota a rota DENTRO do escopo da credencial (quem fez), e no fim da resposta (como terminou).
      const trail = this.audit.trail(method, routePath)
      const done = trail ? [trail, handler] : [handler]
      // 🔌 O `/connect` tem portão próprio (o token de conexão nunca vira sessão): nada do portão de sempre.
      const open = routePath.startsWith(CONNECT_PREFIX)
        ? [connectGuard, handler]
        : PUBLIC_PATHS.includes(routePath)
          ? [exchange, callerScope, ...done]
          : [exchange, identity, callerScope, ...done]
      const chain = THROTTLED_PATHS.includes(routePath) ? [throttled, ...open] : open
      // A rota em atendimento, para quem decide acesso lá no fundo (a trava do projeto conectado, em `Project.Access`).
      this.app[method](`${API_PREFIX}${routePath}`, requestScope(method, routePath), ...chain)
    }

    // Último recurso: erro que escapou de um middleware (token, corpo malformado) ainda
    // sai no mesmo envelope que o resto da API.
    this.app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) return next(error)
      const failure = toHttpFailure(error)
      res.status(failure.status).json(fail(failure.message, failure.code, failure.details))
    })
  }

  /** Devolve o servidor para quem sobe poder derrubar — é o que torna o teste de integração possível. */
  start(port: number): Server {
    return applyServerTimeouts(
      this.app.listen(port, host(), () => {
        console.log(`Gateway API listening on http://${host()}:${port}${API_PREFIX}`)
      }),
    )
  }
}

/** As ferramentas do gateway para os CLIs, pela concessão do turno (ver `Turn.Grants`). */
const turnTools = new TurnToolsController()

function buildRoutes(
  controller: AgentController,
  auth: AuthController,
  providers: ProvidersController,
  usage: UsageController,
  mcpServers: McpServersController,
  mcpProxy: McpProxyController,
  packages: PackagesController,
  hooks: HooksController,
  projects: ProjectsController,
  guidance: GuidanceController,
  schedules: SchedulesController,
  permissions: PermissionsController,
  accounts: ProjectAccountsController,
  secretMask: SecretMaskController,
  importer: ImportController,
  catalog: CatalogController,
  permissionRequests: PermissionRequestsController,
  ledger: LedgerController,
): IRoute[] {
  return [
    // O ledger de cada agente (a guia Memória; só admin). O agente lê e escreve o dele pelas ferramentas `ledger_*`.
    { method: 'get', path: '/agents/:agentId/ledger', handler: ledger.index },
    { method: 'get', path: '/agents/:agentId/ledger/search', handler: ledger.search },
    { method: 'get', path: '/agents/:agentId/ledger/export', handler: ledger.exportLedger },
    { method: 'post', path: '/agents/:agentId/ledger/contexts', handler: ledger.createContext },
    { method: 'get', path: '/agents/:agentId/ledger/contexts/:topic', handler: ledger.context },
    { method: 'put', path: '/agents/:agentId/ledger/contexts/:topic', handler: ledger.updateContext },
    { method: 'delete', path: '/agents/:agentId/ledger/contexts/:topic', handler: ledger.deleteContext },
    { method: 'get', path: '/agents/:agentId/ledger/contexts/:topic/revisions', handler: ledger.revisions },
    { method: 'post', path: '/agents/:agentId/ledger/contexts/:topic/lines', handler: ledger.addLine },
    { method: 'put', path: '/agents/:agentId/ledger/contexts/:topic/lines/:lineId', handler: ledger.updateLine },
    { method: 'delete', path: '/agents/:agentId/ledger/contexts/:topic/lines/:lineId', handler: ledger.deleteLine },
    // Os pedidos de permissão dos agentes (só admin). ⛔ Aprovar, só pela sessão da tela (ver `PermissionRequests.Controller`).
    { method: 'get', path: '/agents/:agentId/permission-rules', handler: permissionRequests.rules },
    { method: 'post', path: '/agents/:agentId/permission-rules', handler: permissionRequests.change },
    { method: 'get', path: '/agents/:agentId/permission-requests', handler: permissionRequests.listForAgent },
    { method: 'post', path: '/agents/:agentId/local-tool-requests', handler: permissionRequests.requestLocalTools },
    { method: 'get', path: '/projects/:projectId/permission-rules', handler: permissionRequests.rules },
    { method: 'post', path: '/projects/:projectId/permission-rules', handler: permissionRequests.change },
    { method: 'get', path: '/projects/:projectId/permission-requests', handler: permissionRequests.listForProject },
    // O `patch_agent`: só os campos pedidos; o que amplia vira pedido de permissão.
    { method: 'patch', path: '/agents/:agentId', handler: permissionRequests.patchAgent },
    { method: 'get', path: '/agents/:agentId/system-prompt', handler: controller.getAgentSystemPrompt },
    { method: 'get', path: '/permission-requests', handler: permissionRequests.list },
    { method: 'post', path: '/permission-requests/:requestId/approve', handler: permissionRequests.approve },
    { method: 'post', path: '/permission-requests/:requestId/reject', handler: permissionRequests.reject },
    // As variáveis secretas dos agentes, skills e commands (só admin; gravar e apagar, só na tela). ⛔ Nenhuma devolve valor.
    { method: 'get', path: '/agents/:agentId/secrets', handler: permissionRequests.listSecrets },
    { method: 'put', path: '/agents/:agentId/secrets/:name', handler: permissionRequests.saveSecret },
    { method: 'delete', path: '/agents/:agentId/secrets/:name', handler: permissionRequests.removeSecret },
    { method: 'get', path: '/resources/:resourceId/secrets', handler: permissionRequests.listSecrets },
    { method: 'put', path: '/resources/:resourceId/secrets/:name', handler: permissionRequests.saveSecret },
    { method: 'delete', path: '/resources/:resourceId/secrets/:name', handler: permissionRequests.removeSecret },
    { method: 'post', path: '/secret-requests', handler: permissionRequests.requestSecret },
    // O histórico do catálogo (só leitura). O item vai na query: o id do complemento de protocolo tem barra.
    { method: 'get', path: '/catalog/history', handler: catalog.history },
    { method: 'get', path: '/catalog/history/diff', handler: catalog.diff },
    { method: 'get', path: '/catalog/history/revisions/:revision', handler: catalog.revision },
    // O rollback (só admin): restaurar uma revisão (o item vai no corpo, como na query acima) e reverter um lote.
    { method: 'post', path: '/catalog/history/restore', handler: catalog.restore },
    { method: 'post', path: '/catalog/batches/:batchId/revert', handler: catalog.revertBatch },
    // O export do pacote (só admin): `.tar.gz` ou `{ manifest, files }` (`format=json`).
    { method: 'get', path: '/catalog/export', handler: catalog.exportCatalog },
    // O plano de import (só admin, dry-run: nada grava): o pacote do export → operações, diffs, ampliações e `planHash`.
    { method: 'post', path: '/catalog/import/plan', handler: catalog.importPlan },
    // Aplicar o import (só admin): refaz o plano, confere o `planHash` e o `confirm`, e grava em lote, na ordem do plano.
    { method: 'post', path: '/catalog/import/apply', handler: catalog.importApply },
    // Os lotes (só admin): a lista, com o estado e as ampliações aceitas, e um lote com as revisões dele.
    { method: 'get', path: '/catalog/batches', handler: catalog.batchList },
    { method: 'get', path: '/catalog/batches/:batchId', handler: catalog.batchDetail },
    { method: 'get', path: '/secret-mask', handler: secretMask.get },
    { method: 'put', path: '/secret-mask/values/:id', handler: secretMask.saveValue },
    { method: 'delete', path: '/secret-mask/values/:id', handler: secretMask.removeValue },
    { method: 'put', path: '/secret-mask/names', handler: secretMask.saveNames },
    { method: 'post', path: '/secret-mask/test', handler: secretMask.test },
    { method: 'get', path: '/projects/:projectId/accounts', handler: accounts.list },
    { method: 'put', path: '/projects/:projectId/accounts/:accountId', handler: accounts.save },
    { method: 'delete', path: '/projects/:projectId/accounts/:accountId', handler: accounts.remove },
    { method: 'post', path: '/projects/:projectId/accounts/:accountId/test', handler: accounts.test },
    { method: 'post', path: '/permissions/warnings', handler: permissions.warnings },
    { method: 'get', path: '/projects/:projectId/permissions', handler: permissions.get },
    { method: 'put', path: '/projects/:projectId/permissions', handler: permissions.save },
    { method: 'post', path: '/projects/:projectId/permissions/test', handler: permissions.test },
    { method: 'get', path: '/projects/:projectId/permissions/decisions', handler: permissions.decisions },
    { method: 'get', path: '/rules', handler: guidance.listRules },
    { method: 'post', path: '/rules', handler: guidance.createRule },
    { method: 'put', path: '/rules/:id', handler: guidance.updateRule },
    { method: 'delete', path: '/rules/:id', handler: guidance.deleteRule },
    { method: 'post', path: '/rules/:id/move', handler: guidance.moveRule },
    { method: 'get', path: '/docs', handler: guidance.listDocs },
    { method: 'post', path: '/docs', handler: guidance.createDoc },
    { method: 'get', path: '/docs/:id', handler: guidance.getDoc },
    { method: 'put', path: '/docs/:id', handler: guidance.updateDoc },
    { method: 'delete', path: '/docs/:id', handler: guidance.deleteDoc },
    { method: 'put', path: '/docs/:id/shares', handler: guidance.shareDoc },
    { method: 'post', path: '/docs/:id/import-issues/resolve', handler: guidance.resolveDocImportIssue },
    { method: 'get', path: '/projects/:id/initial-context', handler: guidance.getInitialContext },
    { method: 'put', path: '/projects/:id/initial-context', handler: guidance.setInitialContext },
    { method: 'get', path: '/resources', handler: guidance.listResources },
    { method: 'post', path: '/resources', handler: guidance.createResource },
    { method: 'get', path: '/resources/:id', handler: guidance.getResource },
    { method: 'put', path: '/resources/:id', handler: guidance.updateResource },
    { method: 'delete', path: '/resources/:id', handler: guidance.deleteResource },
    { method: 'put', path: '/resources/:id/shares', handler: guidance.shareResource },
    { method: 'post', path: '/resources/:id/import-issues/resolve', handler: guidance.resolveResourceImportIssue },
    { method: 'post', path: '/files', handler: guidance.uploadFile },
    { method: 'get', path: '/files/:sha256', handler: guidance.readFile },
    { method: 'put', path: '/resources/:id/files', handler: guidance.setResourceFiles },
    { method: 'put', path: '/agents/:agentId/files', handler: guidance.setAgentFiles },
    // O gateway copia os arquivos de uma pasta do projeto (o repositório) para o recurso: o agente só aponta o caminho.
    { method: 'post', path: '/resources/:id/files/import', handler: guidance.importFiles },
    { method: 'post', path: '/agents/:agentId/files/import', handler: guidance.importFiles },
    { method: 'get', path: '/agents/:agentId/resources', handler: guidance.getAgentResources },
    { method: 'put', path: '/agents/:agentId/resources', handler: guidance.setAgentResources },
    { method: 'get', path: '/protocols/:kind', handler: guidance.getProtocol },
    { method: 'put', path: '/protocols/:kind/addendum', handler: guidance.setProtocolAddendum },
    { method: 'get', path: '/agents/:agentId/initial-context', handler: guidance.getAgentContext },
    { method: 'put', path: '/agents/:agentId/initial-context', handler: guidance.setAgentContext },
    { method: 'get', path: '/projects', handler: projects.list },
    { method: 'post', path: '/projects', handler: projects.create },
    { method: 'put', path: '/projects/:id', handler: projects.update },
    { method: 'put', path: '/projects/:id/color', handler: projects.setColor },
    { method: 'get', path: '/projects/:id/env-warnings', handler: projects.envWarnings },
    { method: 'put', path: '/projects/:id/env-files', handler: projects.setEnvFiles },
    { method: 'put', path: '/projects/:id/machine-agents', handler: projects.setMachineAgents },
    { method: 'put', path: '/projects/:id/inbound-talk', handler: projects.setInboundTalk },
    { method: 'get', path: '/projects/:id/models', handler: projects.models },
    { method: 'put', path: '/projects/:id/models', handler: projects.setAllowedModels },
    { method: 'put', path: '/projects/:id/member-models', handler: projects.setMemberModels },
    { method: 'put', path: '/projects/:id/caps', handler: projects.setCaps },
    { method: 'put', path: '/projects/:id/document-template', handler: projects.setDocumentTemplate },
    { method: 'delete', path: '/projects/:id', handler: projects.remove },
    { method: 'get', path: '/projects/:id/members', handler: projects.members },
    { method: 'get', path: '/projects/:id/repositories', handler: projects.repositories },
    { method: 'post', path: '/projects/:id/repositories', handler: projects.addRepository },
    { method: 'delete', path: '/projects/:id/repositories/:name', handler: projects.removeRepository },
    { method: 'post', path: '/projects/:id/import/scan', handler: importer.scan },
    { method: 'post', path: '/projects/:id/import/plan', handler: importer.plan },
    { method: 'get', path: '/projects/:id/import/ignore', handler: importer.getIgnore },
    { method: 'put', path: '/projects/:id/import/ignore', handler: importer.setIgnore },
    { method: 'get', path: '/projects/:id/import/scope', handler: importer.getScope },
    { method: 'put', path: '/projects/:id/import/scope', handler: importer.setScope },
    { method: 'get', path: '/projects/:id/import/jobs', handler: importer.listJobs },
    { method: 'post', path: '/projects/:id/import/imported', handler: importer.markImported },
    { method: 'post', path: '/projects/:id/import/jobs', handler: importer.createJob },
    { method: 'get', path: '/projects/:id/import/jobs/:job', handler: importer.getJob },
    { method: 'get', path: '/projects/:id/import/jobs/:job/items', handler: importer.getItems },
    { method: 'patch', path: '/projects/:id/import/jobs/:job/items', handler: importer.updateItem },
    { method: 'post', path: '/projects/:id/import/jobs/:job/builder', handler: importer.openBuilder },
    { method: 'post', path: '/projects/:id/import/jobs/:job/items/approve', handler: importer.approveItem },
    { method: 'post', path: '/projects/:id/import/jobs/:job/items/adjust', handler: importer.adjustItem },
    { method: 'post', path: '/projects/:id/import/jobs/:job/batches/plan', handler: importer.planBatch },
    { method: 'get', path: '/projects/:id/import/jobs/:job/batches', handler: importer.listBatches },
    { method: 'post', path: '/projects/:id/import/jobs/:job/batches', handler: importer.createBatch },
    { method: 'get', path: '/projects/:id/import/jobs/:job/batches/:batch', handler: importer.getBatch },
    { method: 'post', path: '/projects/:id/import/jobs/:job/batches/:batch/prepare', handler: importer.prepareBatch },
    { method: 'get', path: '/projects/:id/import/jobs/:job/batches/:batch/conversations', handler: importer.batchConversations },
    { method: 'post', path: '/projects/:id/import/jobs/:job/batches/:batch/items', handler: importer.addBatchItems },
    { method: 'post', path: '/projects/:id/import/jobs/:job/apply/plan', handler: importer.planApply },
    { method: 'post', path: '/projects/:id/import/jobs/:job/apply/fix', handler: importer.fixApply },
    { method: 'post', path: '/projects/:id/import/jobs/:job/apply', handler: importer.applyItems },
    { method: 'put', path: '/projects/:id/members', handler: projects.setMembers },
    { method: 'post', path: HOOK_PATH, handler: hooks.receive },
    { method: 'get', path: '/agents/:agentId/hooks', handler: hooks.list },
    { method: 'post', path: '/agents/:agentId/hooks', handler: hooks.create },
    { method: 'put', path: '/agents/:agentId/hooks/:hookName', handler: hooks.update },
    { method: 'delete', path: '/agents/:agentId/hooks/:hookName', handler: hooks.remove },
    { method: 'post', path: '/agents/:agentId/hooks/:hookName/rotate', handler: hooks.rotate },
    { method: 'get', path: '/agents/:agentId/hooks/:hookName/deliveries', handler: hooks.deliveries },
    { method: 'get', path: '/schedules', handler: schedules.listAll },
    { method: 'get', path: '/agents/:agentId/schedules', handler: schedules.list },
    { method: 'post', path: '/agents/:agentId/schedules', handler: schedules.create },
    { method: 'put', path: '/agents/:agentId/schedules/:scheduleName', handler: schedules.update },
    { method: 'delete', path: '/agents/:agentId/schedules/:scheduleName', handler: schedules.remove },
    { method: 'post', path: '/agents/:agentId/schedules/:scheduleName/run', handler: schedules.run },
    { method: 'get', path: '/agents/:agentId/schedules/:scheduleName/runs', handler: schedules.runs },
    { method: 'get', path: '/packages', handler: packages.list },
    { method: 'get', path: '/packages/search', handler: packages.search },
    { method: 'post', path: '/packages', handler: packages.install },
    { method: 'delete', path: '/packages/:name', handler: packages.remove },
    // A ponte dos SDKs agênticos até os MCPs em contêiner (ver `McpProxy.Controller`).
    { method: 'post', path: '/mcp-proxy/:serverId', handler: mcpProxy.handle },
    { method: 'post', path: '/turn-tools', handler: turnTools.handle },
    { method: 'get', path: '/mcp-servers', handler: mcpServers.list },
    { method: 'post', path: '/mcp-servers', handler: mcpServers.create },
    { method: 'put', path: '/mcp-servers/:id', handler: mcpServers.update },
    { method: 'delete', path: '/mcp-servers/:id', handler: mcpServers.remove },
    { method: 'put', path: '/mcp-servers/:id/secret', handler: mcpServers.saveSecret },
    { method: 'delete', path: '/mcp-servers/:id/secret', handler: mcpServers.clearSecret },
    { method: 'post', path: '/mcp-servers/:id/test', handler: mcpServers.test },
    { method: 'get', path: '/mcp-servers/:id/tools', handler: mcpServers.tools },
    { method: 'post', path: '/mcp-servers/:id/stop', handler: mcpServers.stopInstances },
    { method: 'post', path: '/mcp-servers/:id/install', handler: mcpServers.install },
    // O login OAuth de cada pessoa num MCP remoto (ver `McpOAuth`): conectar, desconectar e o retorno do provedor.
    { method: 'post', path: '/mcp-servers/:id/oauth', handler: mcpServers.oauthStart },
    { method: 'delete', path: '/mcp-servers/:id/oauth', handler: mcpServers.oauthDisconnect },
    { method: 'get', path: '/oauth/callback', handler: mcpServers.oauthCallback },
    // O gateway como servidor MCP (ver `SelfMcp.Controller`): só POST; sem estado, GET e DELETE são 405.
    { method: 'post', path: '/mcp', handler: handleSelfMcp },
    { method: 'get', path: '/mcp', handler: rejectSelfMcp },
    { method: 'delete', path: '/mcp', handler: rejectSelfMcp },
    { method: 'get', path: '/usage/me', handler: usage.mine },
    { method: 'get', path: '/usage/all', handler: usage.all },
    { method: 'get', path: '/usage/cap', handler: usage.cap },
    { method: 'get', path: '/usage/users', handler: usage.users },
    { method: 'get', path: '/usage/users/:ownerId', handler: usage.user },
    { method: 'get', path: '/usage/by/:key', handler: usage.byKey },
    { method: 'get', path: '/usage/by/:key/:value', handler: usage.byKeyValue },
    { method: 'get', path: '/protocols', handler: providers.protocols },
    { method: 'get', path: '/providers', handler: providers.list },
    { method: 'post', path: '/providers', handler: providers.create },
    { method: 'post', path: '/projects/:id/providers', handler: providers.createForProject },
    { method: 'put', path: '/providers/:id', handler: providers.update },
    { method: 'delete', path: '/providers/:id', handler: providers.remove },
    { method: 'put', path: '/providers/:id/key', handler: providers.saveKey },
    { method: 'delete', path: '/providers/:id/key', handler: providers.clearKey },
    { method: 'post', path: '/providers/:id/test', handler: providers.test },
    { method: 'get', path: '/providers/:id/models', handler: providers.listModels },
    { method: 'post', path: '/providers/:id/models/sync', handler: providers.syncModels },
    { method: 'get', path: '/providers/:id/voices', handler: providers.providerVoices },
    { method: 'put', path: '/providers/:id/models', handler: providers.updateModel },
    { method: 'post', path: '/providers/:id/models', handler: providers.addModel },
    { method: 'get', path: '/providers/:id/login', handler: providers.loginStatus },
    { method: 'post', path: '/providers/:id/login', handler: providers.loginStart },
    { method: 'post', path: '/providers/:id/login/code', handler: providers.loginCode },
    { method: 'delete', path: '/providers/:id/login', handler: providers.loginCancel },
    { method: 'get', path: '/health', handler: controller.health },
    { method: 'post', path: '/health/drain', handler: controller.drain },
    { method: 'get', path: '/about', handler: controller.about },
    { method: 'get', path: '/auth/status', handler: auth.status },
    { method: 'post', path: '/auth/setup', handler: auth.setup },
    { method: 'post', path: '/auth/login', handler: auth.login },
    { method: 'post', path: '/auth/logout', handler: auth.logout },
    { method: 'get', path: '/auth/me', handler: auth.me },
    { method: 'post', path: '/auth/cookie', handler: auth.sessionCookie },
    { method: 'put', path: '/auth/password', handler: auth.changePassword },
    { method: 'put', path: '/auth/language', handler: auth.setLanguage },
    { method: 'get', path: '/auth/tokens', handler: auth.listTokens },
    { method: 'post', path: '/auth/tokens', handler: auth.createToken },
    { method: 'delete', path: '/auth/tokens/:id', handler: auth.revokeToken },
    { method: 'get', path: '/auth/sessions', handler: auth.listSessions },
    { method: 'delete', path: '/auth/sessions', handler: auth.endOtherSessions },
    { method: 'delete', path: '/auth/sessions/:id', handler: auth.endSession },
    { method: 'get', path: '/users', handler: auth.listUsers },
    { method: 'post', path: '/users', handler: auth.createUser },
    { method: 'put', path: '/users/:id', handler: auth.updateUser },
    { method: 'post', path: '/users/:id/password', handler: auth.resetPassword },
    { method: 'delete', path: '/users/:id/sessions', handler: auth.revokeSessions },
    { method: 'get', path: '/agents', handler: controller.getAgents },
    { method: 'post', path: '/agents', handler: controller.createAgent },
    { method: 'get', path: '/agents/:agentId', handler: controller.getAgent },
    { method: 'get', path: '/agents/:agentId/footprint', handler: controller.getAgentFootprint },
    { method: 'get', path: '/agents/:agentId/commands', handler: controller.getAgentCommands },
    { method: 'put', path: '/agents/:agentId', handler: controller.updateAgent },
    { method: 'delete', path: '/agents/:agentId', handler: controller.deleteAgent },
    { method: 'post', path: '/agents/:agentId/browser/clear', handler: controller.browserClear },
    { method: 'get', path: '/agents/:agentId/browser/profiles', handler: controller.browserProfilesOfAgent },
    { method: 'delete', path: '/agents/:agentId/browser/profiles/:profile', handler: controller.deleteBrowserProfile },
    { method: 'post', path: '/agents/:agentId/import-issues/resolve', handler: controller.resolveAgentImportIssue },
    { method: 'put', path: '/agents/:agentId/shares', handler: controller.shareAgent },
    { method: 'get', path: '/agents/:agentId/tools', handler: controller.getAgentTools },
    { method: 'get', path: '/tools', handler: controller.getTools },
    { method: 'get', path: '/tools/deprecated', handler: controller.getDeprecatedTools },
    { method: 'get', path: '/availability', handler: controller.availability },
    { method: 'get', path: '/settings', handler: controller.getSettings },
    { method: 'get', path: '/model-groups', handler: controller.getModelGroups },
    { method: 'get', path: '/projects/:id/model-groups', handler: controller.getProjectModelGroups },
    { method: 'put', path: '/projects/:id/model-groups', handler: controller.setProjectModelGroups },
    { method: 'put', path: '/settings', handler: controller.updateSettings },
    // ⚠️ `/conversations/stats` e `/events` ANTES de qualquer `/conversations/:id`: senão seriam lidos como id.
    { method: 'get', path: '/conversations', handler: controller.listConversations },
    { method: 'get', path: '/conversations/activity', handler: controller.conversationActivity },
    { method: 'get', path: '/conversations/stats', handler: controller.conversationStats },
    { method: 'get', path: '/conversations/events', handler: controller.conversationEvents },
    { method: 'put', path: '/conversations/events/:streamId/follow', handler: controller.followTurn },
    { method: 'put', path: '/conversations/events/:streamId/channels', handler: controller.eventChannel },
    { method: 'post', path: '/conversations/events/:streamId/ack', handler: controller.channelAck },
    { method: 'get', path: '/conversations/:id/turns', handler: controller.getConversationTurns },
    { method: 'get', path: '/conversations/:id/search', handler: controller.searchConversation },
    { method: 'get', path: '/conversations/:id/todos', handler: controller.getConversationTodos },
    { method: 'put', path: '/conversations/:id/share', handler: controller.shareConversation },
    { method: 'delete', path: '/conversations/:id', handler: controller.deleteConversation },
    { method: 'put', path: '/conversations/:id/archive', handler: controller.archiveConversation },
    { method: 'get', path: '/inbox-grants', handler: controller.listInboxGrants },
    { method: 'put', path: '/inbox-grants', handler: controller.grantInbox },
    { method: 'delete', path: '/inbox-grants/:projectId/:agentId', handler: controller.revokeInbox },
    { method: 'get', path: '/messages', handler: controller.listMessages },
    { method: 'get', path: '/messages/:conversationId', handler: controller.messageThread },
    { method: 'post', path: '/messages/:conversationId/read', handler: controller.readMessages },
    { method: 'put', path: '/messages/:conversationId/archive', handler: controller.archiveMessages },
    { method: 'post', path: '/messages/:conversationId/reply', handler: controller.replyMessage },
    { method: 'put', path: '/messages/:conversationId/:messageId/status', handler: controller.setMessageStatus },
    { method: 'get', path: '/push/key', handler: controller.pushKey },
    { method: 'post', path: '/push/subscriptions', handler: controller.pushSubscribe },
    { method: 'delete', path: '/push/subscriptions', handler: controller.pushUnsubscribe },
    { method: 'get', path: '/push/config', handler: controller.pushConfig },
    { method: 'put', path: '/push/config', handler: controller.updatePushConfig },
    { method: 'post', path: '/push/config/rotate', handler: controller.rotatePushKeys },
    { method: 'patch', path: '/conversations/:id', handler: controller.renameConversation },
    // O painel da conversa (ver `ConversationPanel.Model`): o agente mantém; a pessoa lê e corrige.
    { method: 'get', path: '/conversations/:id/panel', handler: controller.getConversationPanel },
    { method: 'patch', path: '/conversations/:id/panel', handler: controller.updateConversationPanel },
    // Os arquivos que o agente entregou (ver `ConversationFile.Model`): a lista e o download, para quem vê a conversa.
    { method: 'get', path: '/conversations/:id/files', handler: controller.listConversationFiles },
    { method: 'get', path: '/conversations/:id/files/:fileId', handler: controller.downloadConversationFile },
    { method: 'get', path: '/conversations/:id/files/:fileId/view', handler: controller.viewConversationFile },
    // O registro de erros (só admin): ferramentas que falharam, turnos com erro, interrompidos.
    { method: 'get', path: '/errors', handler: controller.listErrors },
    // O explorador de processos (só admin): CPU e memória de cada comando de agente, e da máquina.
    { method: 'get', path: '/system/processes', handler: controller.listProcesses },
    { method: 'get', path: '/shared/:id', handler: controller.getSharedConversation },
    { method: 'post', path: '/sessions', handler: controller.createSession },
    { method: 'get', path: '/sessions', handler: controller.listSessions },
    { method: 'get', path: '/sessions/:id', handler: controller.getSession },
    { method: 'delete', path: '/sessions/:id', handler: controller.deleteSession },
    { method: 'patch', path: '/sessions/:id', handler: controller.reconfigureSession },
    { method: 'post', path: '/sessions/:id/compact', handler: controller.compactSession },
    { method: 'post', path: '/sessions/:id/messages', handler: controller.sendMessage },
    { method: 'post', path: '/sessions/:id/turns', handler: controller.startTurn },
    { method: 'get', path: '/sessions/:id/turns/:turn', handler: controller.turnStatus },
    { method: 'get', path: '/sessions/:id/changes', handler: controller.changes },
    { method: 'get', path: '/sessions/:id/files', handler: controller.files },
    { method: 'get', path: '/sessions/:id/folders', handler: controller.editorFolders },
    { method: 'get', path: '/sessions/:id/files/folder', handler: controller.filesFolder },
    { method: 'get', path: '/terminal', handler: controller.terminalStatus },
    { method: 'post', path: '/terminal', handler: controller.terminalOpen },
    { method: 'get', path: '/terminal/:tid/stream', handler: controller.terminalStream },
    { method: 'post', path: '/terminal/:tid/:action', handler: controller.terminalAction },
    { method: 'put', path: '/sessions/:id/files', handler: controller.saveFile },
    { method: 'post', path: '/sessions/:id/files/rename', handler: controller.renameFile },
    { method: 'post', path: '/sessions/:id/files/copy', handler: controller.renameFile },
    { method: 'delete', path: '/sessions/:id/files', handler: controller.deleteFile },
    { method: 'get', path: '/sessions/:id/scm', handler: controller.scm },
    { method: 'get', path: '/sessions/:id/scm/diff', handler: controller.scmDiff },
    { method: 'get', path: '/sessions/:id/scm/blame', handler: controller.scmBlame },
    { method: 'get', path: '/sessions/:id/scm/history', handler: controller.scmHistory },
    { method: 'get', path: '/sessions/:id/search', handler: controller.search },
    { method: 'post', path: '/sessions/:id/search/replace', handler: controller.searchReplace },
    { method: 'get', path: '/sessions/:id/lint', handler: controller.lint },
    { method: 'post', path: '/sessions/:id/scm/:action', handler: controller.scmAction },
    { method: 'get', path: '/sessions/:id/watches', handler: controller.listWatches },
    { method: 'get', path: '/sessions/:id/host-approvals', handler: controller.listHostApprovals },
    { method: 'post', path: '/sessions/:id/host-approvals/:approvalId', handler: controller.answerHostApproval },
    { method: 'delete', path: '/sessions/:id/watches/:watchId', handler: controller.stopWatch },
    { method: 'get', path: '/sessions/:id/live', handler: controller.sessionLive },
    { method: 'get', path: '/sessions/:id/browser', handler: controller.sessionBrowser },
    { method: 'get', path: '/sessions/:id/browser/profiles', handler: controller.browserProfilesOfSession },
    { method: 'put', path: '/sessions/:id/browser-profile', handler: controller.setBrowserProfile },
    { method: 'post', path: '/sessions/:id/browser/open', handler: controller.browserOpen },
    { method: 'post', path: '/sessions/:id/browser/close', handler: controller.browserClose },
    { method: 'post', path: '/sessions/:id/browser/viewport', handler: controller.browserViewport },
    { method: 'post', path: '/sessions/:id/browser/input', handler: controller.browserInput },
    { method: 'post', path: '/sessions/:id/browser/inspect', handler: controller.browserInspect },
    { method: 'post', path: '/sessions/:id/cancel', handler: controller.cancelSession },
  ]
}

/**
 * A tela nova, compilada pelo Vite em `web/dist`. Do `dist/infra/http` (build) e do `src/infra/http`
 * (dev) a raiz do projeto fica três níveis acima. Ausente = não compilada.
 */
function resolveWebDir(): string | undefined {
  const candidates = [path.resolve(__dirname, '../../../web/dist'), path.resolve(process.cwd(), 'web/dist')]

  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html')))
}

/** Sem providers injetado: tudo em memória, sobre o ambiente — o teste e quem monta à mão. */
/** Sem composição (testes que sobem só o servidor): cadastro em memória, vazio. */
function defaultMcpServersController(): McpServersController {
  const credentials = new SqliteCredentialStore(new SecretBox(randomBytes(32)))
  const servers = new SqliteMcpServerRepository()
  return new McpServersController({ service: new McpServersService(servers, credentials, () => []), registry: new McpRegistry(servers, credentials) })
}

function defaultProvidersController(): ProvidersController {
  const credentials = new SqliteCredentialStore(new SecretBox(randomBytes(32)))
  return new ProvidersController({ providers: new ProvidersService(new SqliteProviderRepository(), credentials), credentials, agents: { list: () => [], get: () => undefined } })
}

/** Sem composição: agendamentos em memória, sem agentes, e um relógio que nunca liga. */
function defaultSchedules(): SchedulesController {
  const schedules = new AgentSchedulesService(
    new SqliteAgentScheduleRepository(),
    () => undefined,
    () => false,
  )
  return new SchedulesController({ schedules, runner: new ScheduleRunner(schedules, async () => ({})), agentProject: () => undefined })
}

/** Sem composição: contas em memória, sem projetos. */
function defaultAccounts(): ProjectAccountsController {
  const none = async () => Promise.reject(new Error('sem rede de contas aqui'))
  const tokens = { githubApp: none, describeGitHub: none, gcp: none, describeGcp: none }
  return new ProjectAccountsController({
    accounts: new ProjectAccountsService(new SqliteProjectAccountRepository(new SecretBox(randomBytes(32))), tokens),
    projectExists: () => false,
  })
}

/** Sem composição: permissões em memória, sem projetos. */
function defaultPermissions(): PermissionsController {
  return new PermissionsController({
    permissions: new PermissionsService(new SqlitePermissionRepository(), () => undefined),
    projectExists: () => false,
    agentExists: () => false,
    installationRules: () => [],
  })
}

/** Sem composição: preferências em memória, sem motor de voz (as rotas respondem 409) e sem caixa de mensagens. */
function defaultSpeech(): SpeechController {
  const unavailable = async () => {
    throw new Error('no voice engine')
  }
  return new SpeechController({ speech: new SpeechService({ prefs: new SqliteUserPreferenceRepository(), engine: async () => undefined, synthesize: unavailable }) })
}

/** Sem composição (testes que sobem só o servidor): hooks em memória, sem agentes. */
function defaultHooks(): AgentHooksService {
  return new AgentHooksService(new SqliteAgentHookRepository(), new SqliteCredentialStore(new SecretBox(randomBytes(32))), () => false)
}

/** Sem composição: projetos em memória, sem agentes nem contas, e a pasta só no nome. */
/** Sem composição: histórico vazio em memória, nenhum item existe agora, sem projetos (só o admin lê). */
function defaultCatalog(): CatalogController {
  return new CatalogController({ history: new CatalogHistoryQuery(new SqliteCatalogHistoryRepository(), { read: () => undefined }) })
}

/** Sem a fiação do composition root (os testes): nenhum projeto existe, então a varredura responde 404. */
function defaultImporter(): ImportController {
  return new ImportController({
    scan: new ImportScanUseCase({
      readTree: () => {
        throw new Error('importador sem fiação')
      },
      detectors: [],
      findInCatalog: () => undefined,
    }),
    projectExists: () => false,
  })
}

function defaultProjects(): ProjectsService {
  return new ProjectsService(
    new SqliteProjectRepository(),
    () => [],
    () => false,
    { create: (id) => id, remove: () => undefined },
  )
}
