import { caller } from '@infra/mcp/Caller.Identity'
import { clientIp } from './Security.Middleware'
import { gatewayEdition } from '@domain/Edition.Policy'
import { cameViaSessionCookie, clearSessionCookie, setSessionCookie, wantsCookieOnly } from './Session.Cookie'
import { deviceLabel } from '@domain/LoginSession.Policy'
import { ILoginSession } from '@domain/models/LoginSession.Model'
import { identityFromToken, tokenFromHeader, withCaller } from '@infra/mcp/Caller.Identity'
import { AccessTokensService } from '@application/AccessTokens.Service'
import { AccountsService, ISession } from '@application/Accounts.Service'
import { IAccessToken, isAccessToken } from '@domain/models/AccessToken.Model'
import { IUser } from '@domain/models/User.Model'
import { NextFunction, Request, Response } from 'express'
import { provenCaller, resolveCaller } from './Caller.Access'
import { checkAdminAccess } from './Caller.Admin'
import { requireAnyAdmin } from './Project.Access'
import { ICallerProof } from './Caller.Proof'
import { HttpError, toHttpFailure } from './Http.Error'
import { fail, ok } from './Http.Response'
import { parseBody } from './Request.Parser'
import { CALLER_HEADER } from './Security.Middleware'
import { languageSchema, createAccessTokenSchema, changePasswordSchema, createUserSchema, loginSchema, resetPasswordSchema, setupSchema, updateUserSchema } from './Request.Schema'

export interface IAuthControllerDeps {
  /** 🖥️ Os agentes de máquina valem nesta instalação? Vai no status, para a tela oferecer a marcação. Ausente = não. */
  machineAgentsOn?: () => boolean
  /** Ausente = sem contas locais (`CONVERSATIONS_DB=off`): as rotas respondem 404, o status diz que não há. */
  accounts?: AccountsService
  proof?: ICallerProof
  /** Os tokens de acesso pessoais. Ausente junto com as contas locais. */
  accessTokens?: AccessTokensService
  /** O papel da conta no projeto (o token de conexão só sai para quem é dele). Ausente = nenhum token de conexão. */
  projectRole?: (projectId: string, userId: string) => string | undefined
}

/** Marca, em `res.locals`, que a requisição chegou com um token de acesso (trocado na porta). */
const VIA_ACCESS_TOKEN = 'viaAccessToken'

/**
 * O pedido chegou com um TOKEN DE ACESSO (`agw_…`, o CI), trocado na porta (`accessTokenGate`), e não com a sessão de
 * login de uma pessoa na tela. ⛔ É a régua das ações que só a pessoa faz: gerir tokens, aceitar ampliação de permissão.
 */
export function viaAccessToken(res: Response): boolean {
  return res.locals[VIA_ACCESS_TOKEN] === true
}

/** O JWT de sessão carrega a marca `via: 'agw'` (ver `ISessionClaims`)? Só lê o payload; quem confere é a prova. */
function isDerivedFromAccessToken(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { via?: unknown }
    return payload?.via === 'agw'
  } catch {
    return false
  }
}

/** Login, sessão e a tela de Usuários. Separado do `AgentController`: é outro assunto, com outra porta. */
export class AuthController {
  constructor(private readonly deps: IAuthControllerDeps) {
    for (const name of [
      'status',
      'setup',
      'sessionCookie',
      'login',
      'logout',
      'me',
      'changePassword',
      'setLanguage',
      'listUsers',
      'createUser',
      'updateUser',
      'resetPassword',
      'revokeSessions',
      'listTokens',
      'createToken',
      'revokeToken',
      'listSessions',
      'endSession',
      'endOtherSessions',
    ] as const) {
      this[name] = this[name].bind(this)
    }
    this.accessTokenGate = this.accessTokenGate.bind(this)
    this.provenBeforeBody = this.provenBeforeBody.bind(this)
    this.sessionKeepAlive = this.sessionKeepAlive.bind(this)
  }

  /**
   * A cada pedido da TELA (sessão no cookie): anota o último uso e, no "Manter conectado", renova o cookie (30 dias de
   * novo, no máximo uma vez por hora; ver `AccountsService.keepAlive`). ⛔ Só o cookie: o que chega pelo cabeçalho (agente,
   * MCP, `agw_`, curl) não renova nem conta como uso do aparelho. Nunca barra o pedido: quem decide acesso é a prova.
   */
  sessionKeepAlive(req: Request, res: Response, next: NextFunction) {
    const token = cameViaSessionCookie(res) ? tokenFromHeader(req.headers[CALLER_HEADER]) : undefined
    if (token && this.deps.accounts && !isAccessToken(token)) {
      try {
        const renewed = this.deps.accounts.keepAlive(token)
        if (renewed) setSessionCookie(req, res, renewed)
      } catch (error: unknown) {
        console.warn('[AuthController] sessão não renovada:', error instanceof Error ? error.message : String(error))
      }
    }
    next()
  }

  /**
   * A TROCA NA PORTA: um token de acesso (`agw_…`) no header da conta vira, só nesta requisição, um token de
   * sessão novo da conta (ver `AccessTokensService.exchange`). Dali em diante prova, dono e admin funcionam
   * sem saber que houve troca — e o MCP repassa o header já trocado às próprias chamadas.
   *
   * ⛔ Token de acesso que não vale é 401 AQUI, e não "sem identidade" mais adiante: com ele no header, a
   * pessoa quis se identificar, e cair no anônimo esconderia que o token foi revogado.
   */
  accessTokenGate(req: Request, res: Response, next: NextFunction) {
    const header = req.headers[CALLER_HEADER]
    const raw = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '').trim() : ''
    if (!isAccessToken(raw)) {
      // ⛔ A sessão DERIVADA de um `agw_` (o JWT que a troca gera) também é "por token de acesso", venha no header ou
      // no cookie: sem isto, `POST /auth/cookie` a lavava em sessão de pessoa. A marca é lida sem conferir a
      // assinatura de propósito: só restringe, e quem a forja só se limita.
      if (isDerivedFromAccessToken(raw)) res.locals[VIA_ACCESS_TOKEN] = true
      return next()
    }

    const session = this.deps.accessTokens?.exchange(raw)
    if (!session) return next(new HttpError(401, 'unauthorized', 'Access token is invalid, expired or revoked'))

    req.headers[CALLER_HEADER] = `Bearer ${session}`
    res.locals[VIA_ACCESS_TOKEN] = true
    next()
  }

  /**
   * Este pedido, de corpo grande, traz uma credencial que a prova aceita? ⛔ Decide o teto do corpo ANTES de lê-lo: sem
   * credencial provada, o teto pequeno — o corpo de 25 MB é só de quem entrou. Não responde nada: o portão de sempre
   * segue depois e dá o 401.
   */
  async provenBeforeBody(req: Request, fallback?: ICallerProof): Promise<boolean> {
    if (process.env.ALLOW_ANONYMOUS === '1') return true
    let token = tokenFromHeader(req.headers[CALLER_HEADER])
    if (token && isAccessToken(token)) token = this.deps.accessTokens?.exchange(token)
    if (!token) return false
    const resolved = await withCaller({ token, ...identityFromToken(token) }, () => resolveCaller(this.deps.proof ?? fallback))
    return !!resolved?.identity
  }

  /** Os tokens de acesso da própria conta. Nunca o token: só nome, prefixo e datas. */
  async listTokens(_req: Request, res: Response) {
    await this.respond(res, async () => this.tokens.list(await this.requireSelf()).map(toTokenDto))
  }

  /** ⛔ Só por sessão (login): um token de acesso não cria outro — um vazado não se multiplica. */
  async createToken(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = await this.requireSession(res)
        const body = parseBody(createAccessTokenSchema, req.body)
        // 🔌 O de conexão (`agc_`): só de quem é do projeto; o de fora ouve o mesmo que projeto inexistente.
        if (body.projectId && !this.deps.projectRole?.(body.projectId, id)) throw new HttpError(404, 'not_found', `Project not found: ${body.projectId}`)
        const created = this.tokens.create(id, body)
        return { token: created.token, ...toTokenDto(created.accessToken) }
      },
      { status: 201, message: 'Access token created. Copy it now: it is not shown again.' },
    )
  }

  async revokeToken(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        this.tokens.revoke(await this.requireSession(res), req.params.id as string)
        return null
      },
      { message: 'Access token revoked' },
    )
  }

  /** Público: a tela pergunta se precisa mostrar o setup e qual é a edição (a casca da tela). Nada sobre quem são as contas. */
  async status(_req: Request, res: Response) {
    await this.respond(res, async () => ({
      localAccounts: !!this.deps.accounts,
      setupRequired: this.deps.accounts?.setupRequired() ?? false,
      edition: gatewayEdition(),
      machineAgents: this.deps.machineAgentsOn?.() === true,
    }))
  }

  async setup(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const { code, keepSignedIn, ...body } = parseBody(setupSchema, req.body)
        return this.session(req, res, this.accounts.setup(body, code, { keep: keepSignedIn === true, device: deviceLabel(req.headers['user-agent']) }))
      },
      { status: 201, message: 'Administrator created' },
    )
  }

  async login(req: Request, res: Response) {
    await this.respond(res, async () => {
      const body = parseBody(loginSchema, req.body)
      // A origem: o socket, ou o IP real que um proxy CONFIÁVEL (`TRUST_PROXY`) informou.
      const start = { keep: body.keepSignedIn === true, device: deviceLabel(req.headers['user-agent']) }
      return this.session(req, res, await this.accounts.login(body.email, body.password, clientIp(req), start))
    })
  }

  /**
   * Sai deste navegador; `{ all: true }` sai de todos os aparelhos (nenhum token emitido antes vale). Nos dois casos, o
   * turno que já roda vai até o fim.
   */
  async logout(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const all = (req.body as { all?: unknown } | undefined)?.all === true
        this.accounts.logout(await this.requireSelf(), caller()?.token, all)
        clearSessionCookie(req, res)
        return null
      },
      { message: 'Signed out' },
    )
  }

  /** A conta da sessão. Token de fora (prova externa) não tem conta aqui: 404. */
  async me(_req: Request, res: Response) {
    await this.respond(res, async () => toUserDto(this.accounts.me(await this.requireSelf())))
  }

  /** A pessoa escolhe o idioma em que os agentes respondem a ela (vazio/`null`: o padrão do sistema). */
  async setLanguage(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = await this.requireSelf()
        const body = parseBody(languageSchema, req.body)
        return toUserDto(this.accounts.setLanguage(id, body.language || null))
      },
      { message: 'Language updated' },
    )
  }

  async changePassword(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = await this.requireSelf()
        const body = parseBody(changePasswordSchema, req.body)
        // Volta a sessão nova: esta continua, as outras caem.
        const session = await this.accounts.changeOwnPassword(id, body.current, body.password, clientIp(req), caller()?.token)
        // ⛔ Quem trocou a senha por desconfiar de alguém quer os `agw_` dele fora também.
        this.deps.accessTokens?.revokeAll(id)
        return this.session(req, res, session)
      },
      { message: 'Password changed' },
    )
  }

  /** As sessões de login abertas da conta (aparelho, último uso; `current` = esta). ⛔ Só por sessão de login. */
  async listSessions(_req: Request, res: Response) {
    await this.respond(res, async () => this.accounts.listSessions(await this.requireSession(res), caller()?.token).map(toLoginSessionDto))
  }

  /** Encerra uma sessão da conta. A desta tela também: aí é o mesmo que sair. */
  async endSession(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const id = await this.requireSession(res)
        const sid = req.params.id as string
        this.accounts.endSession(id, sid)
        if (this.deps.accounts?.isSessionOf(caller()?.token, sid)) clearSessionCookie(req, res)
        return null
      },
      { message: 'Session ended' },
    )
  }

  /** Encerra todas as outras sessões; esta continua, com o token novo (no cookie e, fora da tela, no corpo). */
  async endOtherSessions(req: Request, res: Response) {
    await this.respond(res, async () => this.session(req, res, this.accounts.endOtherSessions(await this.requireSession(res), caller()?.token)), {
      message: 'Other sessions ended',
    })
  }

  /**
   * Passa para o cookie a sessão que veio no cabeçalho — a migração de quem tinha o token guardado no
   * navegador (o `localStorage` de antes). Só com sessão local já PROVADA: a rota não é pública.
   */
  async sessionCookie(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        // ⛔ Só sessão de LOGIN vira cookie: com o `agw_` (ou o JWT derivado dele) a rota lavava o token em sessão de pessoa.
        await this.requireSession(res)
        const token = tokenFromHeader(req.headers[CALLER_HEADER])
        const expiresAt = token ? this.deps.accounts?.expiryOf(token) : undefined
        if (!token || !expiresAt) throw new HttpError(422, 'validation_error', 'Only a gateway session can become a cookie')
        setSessionCookie(req, res, { token, expiresAt })
        return null
      },
      { message: 'Session moved to a cookie' },
    )
  }

  /** A sessão nova: no cookie sempre; no corpo, só para quem não é a tela (curl, testes, outro sistema). */
  private session(req: Request, res: Response, session: ISession) {
    setSessionCookie(req, res, session)
    const dto = toSessionDto(session)
    return wantsCookieOnly(req) ? { expiresAt: dto.expiresAt, user: dto.user } : dto
  }

  async listUsers(_req: Request, res: Response) {
    await this.respond(res, async () => {
      // ⚖️ Quem administra um projeto também lista (escolhe os membros), mas só o nome: papel, datas e acesso são do gateway.
      const view = await requireAnyAdmin(this.deps.proof, 'listUsers')
      return this.accounts.list().map((user) => (view.gateway ? toUserDto(user) : { id: user.id, email: user.email, name: user.name, disabled: user.disabled }))
    })
  }

  async createUser(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const admin = await this.requireAdmin('createUser')
        const body = parseBody(createUserSchema, req.body)
        return toUserDto(this.accounts.create(body, admin.by))
      },
      { status: 201, message: 'User created' },
    )
  }

  async updateUser(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const admin = await this.requireAdmin('updateUser')
        const body = parseBody(updateUserSchema, req.body)
        return toUserDto(this.accounts.update(req.params.id as string, body, admin.id, admin.by))
      },
      { message: 'User updated' },
    )
  }

  async resetPassword(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const admin = await this.requireAdmin('resetPassword')
        const body = parseBody(resetPasswordSchema, req.body)
        this.accounts.resetPassword(req.params.id as string, body.password, admin.by)
        this.deps.accessTokens?.revokeAll(req.params.id as string)
        return null
      },
      { message: 'Password reset' },
    )
  }

  async revokeSessions(req: Request, res: Response) {
    await this.respond(
      res,
      async () => {
        const admin = await this.requireAdmin('revokeSessions')
        this.accounts.revokeSessions(req.params.id as string, admin.by)
        this.deps.accessTokens?.revokeAll(req.params.id as string)
        return null
      },
      { message: 'Sessions ended' },
    )
  }

  private get accounts(): AccountsService {
    if (!this.deps.accounts) throw new HttpError(404, 'not_found', 'Not found')
    return this.deps.accounts
  }

  private get tokens(): AccessTokensService {
    if (!this.deps.accessTokens) throw new HttpError(404, 'not_found', 'Local accounts are disabled')
    return this.deps.accessTokens
  }

  /** A conta, provada E logada por sessão — não por token de acesso. */
  private async requireSession(res: Response): Promise<string> {
    const id = await this.requireSelf()
    if (viaAccessToken(res)) throw new HttpError(403, 'forbidden', 'Sign in to manage access tokens; an access token cannot manage tokens')
    return id
  }

  private async requireSelf(): Promise<string> {
    const identity = await provenCaller(this.deps.proof)
    if (!identity?.id) throw new HttpError(401, 'unauthorized', 'Missing or unverifiable caller credential')
    return identity.id
  }

  /** Mesma porta das outras telas de operação: admin provado, ou 404. */
  private async requireAdmin(operation: string): Promise<{ id: string; by: string }> {
    const access = await checkAdminAccess(this.deps.proof)
    if (!access.allowed || !access.identity?.id) {
      console.warn(`[admin] acesso negado a ${operation}:`, access.reason)
      throw new HttpError(404, 'not_found', 'Not found')
    }
    return { id: access.identity.id, by: access.identity.email ?? access.identity.id }
  }

  private async respond<T>(res: Response, work: () => Promise<T>, options: { status?: number; message?: string } = {}) {
    try {
      res.status(options.status ?? 200).json(ok(await work(), options.message))
    } catch (error: unknown) {
      const failure = toHttpFailure(error)
      if (failure.status >= 500) console.error('[AuthController] Error:', failure.message)
      res.status(failure.status).json(fail(failure.message, failure.code, failure.details))
    }
  }
}

/** Lista explícita: o hash nunca sai, e campo novo na conta nasce privado. */
function toUserDto(user: IUser) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    disabled: user.disabled,
    language: user.language,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    updatedBy: user.updatedBy,
    lastLoginAt: user.lastLoginAt,
  }
}

/** Lista explícita: o hash nunca sai. */
function toTokenDto(token: IAccessToken) {
  return {
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    createdAt: token.createdAt,
    expiresAt: token.expiresAt,
    lastUsedAt: token.lastUsedAt,
    revokedAt: token.revokedAt,
    ...(token.projectId ? { projectId: token.projectId } : {}),
  }
}

/** Lista explícita: nunca o token, só o aparelho e as datas. */
function toLoginSessionDto(session: ILoginSession & { current: boolean }) {
  return {
    id: session.id,
    device: session.device,
    keepSignedIn: session.keep,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
    current: session.current,
  }
}

function toSessionDto(session: ISession) {
  return { token: session.token, expiresAt: session.expiresAt, user: toUserDto(session.user) }
}
