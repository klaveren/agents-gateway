import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import cors, { CorsOptions } from 'cors'
import { NextFunction, Request, RequestHandler, Response } from 'express'
import { tokenFromHeader } from '@infra/mcp/Caller.Identity'
import { HttpError } from './Http.Error'

export const DEFAULT_HOST = '127.0.0.1'
/** ⛔ O corpo de QUALQUER rota: pequeno. Ele é lido antes da autenticação, então é o que um anônimo manda. */
export const DEFAULT_JSON_LIMIT = '256kb'
/** O teto grande: a mensagem de uma conversa (anexo em base64) e as rotas que gravam conteúdo (ver `Http.Server`). */
export const DEFAULT_MESSAGE_JSON_LIMIT = '25mb'

export function messageJsonLimit(): string {
  return process.env.MESSAGE_JSON_LIMIT || DEFAULT_MESSAGE_JSON_LIMIT
}

/** O padrão do corpo do import do catálogo (o pacote inteiro, JSON ou `.tar.gz`). */
export const DEFAULT_CATALOG_IMPORT_LIMIT = '25mb'
/** Quanto o `.tar.gz` pode crescer ao abrir, em vezes o limite do corpo (texto comprime ~5–10×; acima disso é bomba). */
export const CATALOG_IMPORT_UNPACK_FACTOR = 8

/**
 * ⚖️ O limite do corpo do import do catálogo é de quem administra (`CATALOG_IMPORT_LIMIT`, no formato do Express:
 * `25mb`, `512kb`): o catálogo não tem teto próprio (decisão do dono, #119/#122). ⛔ O corpo é lido antes da
 * autenticação, como nas outras rotas de conteúdo.
 */
export function catalogImportLimit(): string {
  return process.env.CATALOG_IMPORT_LIMIT || DEFAULT_CATALOG_IMPORT_LIMIT
}

/** `25mb` → bytes (o subconjunto do formato do Express: b, kb, mb, gb). Inválido: o padrão. */
export function limitBytes(limit: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(limit)
  if (!match) return limitBytes(DEFAULT_CATALOG_IMPORT_LIMIT)
  const unit = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(match[2] ?? 'b').toLowerCase() as 'b' | 'kb' | 'mb' | 'gb']
  return Math.floor(Number(match[1]) * unit)
}

/**
 * ⛔ Os cabeçalhos do navegador. `frame-ancestors 'none'` e `X-Frame-Options`: a tela de admin não abre
 * dentro do site de outro (clickjacking). A CSP só deixa rodar o que vem desta origem — um XSS que
 * escape do markdown não carrega script de fora nem manda o token para outro lugar.
 */
export function securityHeaders(): RequestHandler {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    // 🔊 A voz das mensagens toca o áudio que a tela baixa (blob) e o mudo que libera o som (data).
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
  ].join('; ')
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp)
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    // A API nunca vai para cache: as respostas carregam conversa, uso e configuração.
    if (req.path.startsWith('/v1')) res.setHeader('Cache-Control', 'no-store')
    next()
  }
}

/**
 * ⛔ Limite por ORIGEM (`clientIp`: o socket, ou o IP real se o proxy for confiável): `max` pedidos por janela.
 * Em memória, com teto de origens rastreadas. É o que segura quem troca de e-mail a cada tentativa de
 * login, e quem martela o setup.
 */
export function rateLimit(options: { windowMs: number; max: number; key?: (req: Request) => string }, now: () => number = Date.now): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>()
  return (req, res, next) => {
    // Padrão: por origem (IP). `key` troca o balde — o hook conta por hook, venha de onde vier.
    const origin = options.key ? options.key(req) : clientIp(req)
    const at = now()
    const current = hits.get(origin)
    const entry = current && current.resetAt > at ? current : { count: 0, resetAt: at + options.windowMs }
    entry.count += 1
    hits.set(origin, entry)
    if (hits.size > 10_000) for (const [key, value] of hits) if (value.resetAt <= at) hits.delete(key)

    if (entry.count > options.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - at) / 1000)))
      res.status(429).json({ ok: false, message: 'Too many requests', code: 'rate_limited' })
      return
    }
    next()
  }
}

/**
 * ⛔ Limite de FALHAS por origem: conta só a resposta cujo `code` está em `codes` (aqui, a credencial recusada) e, passado
 * `max` na janela, responde 429 antes de olhar o token. Quem conecta com o token certo nunca é contado — o vigia do
 * projeto conectado reconecta o tempo todo. Em memória; restart zera.
 */
export function failureLimit(options: { windowMs: number; max: number; codes: readonly string[] }, now: () => number = Date.now): RequestHandler {
  const counter = new WindowCounter(options.windowMs, options.max, now)
  return (req, res, next) => {
    const origin = clientIp(req)
    const wait = counter.over(origin)
    if (wait !== undefined) {
      res.setHeader('Retry-After', String(wait))
      res.status(429).json({ ok: false, message: 'Too many requests', code: 'rate_limited' })
      return
    }
    const json = res.json.bind(res)
    res.json = (body: unknown) => {
      const code = (body as { code?: unknown } | undefined)?.code
      if (res.statusCode >= 400 && typeof code === 'string' && options.codes.includes(code)) counter.hit(origin)
      return json(body)
    }
    next()
  }
}

/**
 * Janela fixa por chave, em memória: `over` só olha (não conta), `hit` conta. Para quem precisa contar DEPOIS de decidir
 * (o hook público conta a falha por IP e o sucesso por hook, em baldes separados).
 */
export class WindowCounter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>()

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Passou do teto? Em segundos, quanto falta para a janela virar; senão `undefined`. */
  over(key: string): number | undefined {
    const entry = this.hits.get(key)
    const at = this.now()
    return entry && entry.resetAt > at && entry.count >= this.max ? Math.ceil((entry.resetAt - at) / 1000) : undefined
  }

  hit(key: string): void {
    const at = this.now()
    const current = this.hits.get(key)
    const entry = current && current.resetAt > at ? current : { count: 0, resetAt: at + this.windowMs }
    entry.count += 1
    this.hits.set(key, entry)
    if (this.hits.size > 10_000) for (const [name, value] of this.hits) if (value.resetAt <= at) this.hits.delete(name)
  }
}

/** Os nomes de faixa que o `proxy-addr` (o `trust proxy` do Express) entende. */
const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal']
/**
 * O prefixo mais curto que ainda é uma rede de proxies: `10.0.0.0/8` e `fc00::/7`. Mais largo que isso é confiar em
 * qualquer um — o `X-Forwarded-For` voltaria a ser escrito pelo atacante.
 */
const WIDEST_PREFIX = { 4: 8, 6: 7 }
const ADDRESS_BITS = { 4: 32, 6: 128 }

/** `4` ou `6`; `0` no que não é endereço. O IPv4 escrito como IPv6 (`::ffff:10.0.0.0`) fica de fora: o prefixo dele engana. */
function proxyFamily(address: string): 0 | 4 | 6 {
  const family = isIP(address)
  if (family === 4) return 4
  return family === 6 && !address.includes('.') ? 6 : 0
}

/**
 * ⛔ Em QUEM o gateway confia para dizer o IP real (`X-Forwarded-For`) e o protocolo (`X-Forwarded-Proto`):
 * só nos proxies listados em `TRUST_PROXY` — IPs, CIDRs ou `loopback`/`linklocal`/`uniquelocal`.
 * Sem a variável, ninguém: vale o endereço do socket, que é o certo sem proxy na frente.
 */
export function trustProxyIssue(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  if (/^(true|\*|\d+)$/i.test(value)) return `TRUST_PROXY=${value} would trust any client: list the proxy addresses or CIDRs (e.g. 10.42.0.0/16)`
  for (const entry of value.split(',').map((part) => part.trim())) {
    if (PROXY_NAMES.includes(entry)) continue
    const [address, prefix, ...rest] = entry.split('/')
    const family = proxyFamily(address)
    if (!family || rest.length) return `TRUST_PROXY entry is not an IP, CIDR or ${PROXY_NAMES.join('/')}: ${entry}`
    if (prefix === undefined) continue
    const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN
    if (!(bits <= ADDRESS_BITS[family])) return `TRUST_PROXY entry has an invalid prefix: ${entry}`
    if (bits < WIDEST_PREFIX[family]) return `TRUST_PROXY entry ${entry} is too wide to be a proxy network: it would trust clients (at most /${WIDEST_PREFIX[family]} here)`
  }
  return undefined
}

/** O valor do `trust proxy` do Express, ou `undefined` (desligado). */
export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const value = env.TRUST_PROXY?.trim()
  if (!value || trustProxyIssue(value)) return undefined
  return value.split(',').map((part) => part.trim())
}

/**
 * O IP de quem chama: `req.ip`, que com `TRUST_PROXY` é o primeiro endereço NÃO confiável do
 * `X-Forwarded-For` (lido da direita) e, sem ele, o do socket. Um só lugar para limite e trava de login.
 */
export function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || ''
}

/** Compara dois segredos sem vazar, pelo tempo, quantos caracteres batem. */
export function sameSecret(given: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

export function host(): string {
  return process.env.HOST || DEFAULT_HOST
}

export function jsonLimit(): string {
  return process.env.JSON_LIMIT || DEFAULT_JSON_LIMIT
}

/**
 * Sem allowlist, nenhuma origem cruzada é aceita.
 *
 * A UI embutida é servida pelo próprio gateway, então é same-origin e não precisa de CORS.
 * O default antigo (`cors()` sem argumento) liberava qualquer origem — e como o gateway
 * executa `run_bash`, qualquer página aberta no navegador podia criar uma sessão aqui,
 * rodar comando na máquina e ler a saída.
 */
export function corsOptions(): CorsOptions {
  const allowed = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

  if (allowed.length === 0) return { origin: false }
  return { origin: allowed, credentials: true }
}

export function corsMiddleware(): RequestHandler {
  return cors(corsOptions())
}

/** As rotas que a sonda de saúde chama com o `Host` que ela tiver (IP do pod): ficam fora da lista de hosts. */
const HOST_EXEMPT = /\/health(?:\/drain)?\/?$/

/** A lista de `GATEWAY_ALLOWED_HOSTS` (vírgulas, minúsculas); vazia = sem lista. */
export function allowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.GATEWAY_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * ⛔ Allowlist de `Host` (`GATEWAY_ALLOWED_HOSTS`, vírgulas; `host` ou `host:porta`). Fecha o DNS rebinding e o `Host`
 * forjado por proxy mal configurado: pedido com `Host` fora da lista leva 421. Sem a variável, nada muda.
 * Entrada sem porta vale para qualquer porta do host. A lista é lida a cada pedido (o teste e o operador mudam o ambiente).
 */
export function hostAllowlist(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  return (req, res, next) => {
    const allowed = allowedHosts(env)
    if (!allowed.length || HOST_EXEMPT.test(req.path)) return next()
    const given = (req.headers.host ?? '').trim().toLowerCase()
    const name = given.startsWith('[') ? given.slice(0, given.indexOf(']') + 1) : given.split(':')[0]
    if (given && (allowed.includes(given) || allowed.includes(name))) return next()
    res.status(421).json({ ok: false, message: 'Host not allowed', code: 'host_not_allowed' })
  }
}

/** O header com a credencial do PRÓPRIO chamador — a que o gateway repassa às tools. */
export const CALLER_HEADER = 'x-tool-authorization'

/** Em `res.locals`: o contexto do turno quando a credencial veio de uma concessão (`X-Turn-Grant`), não de uma conta. */
export const TURN_GRANT_LOCAL = 'turnGrantContext'

/**
 * ⛔ EXIGE A CREDENCIAL DE QUEM CHAMA — fechado por padrão, com escape explícito.
 *
 * Sem ela, qualquer um que alcance a porta (ou um proxy na frente) teria um cano até aqui — e um
 * `curl` anônimo criaria sessão e faria o agente rodar, gastando de verdade.
 *
 * ⚠️ CORS NÃO RESOLVE ISTO, e é a conclusão errada mais fácil de tirar: ele impede o NAVEGADOR de
 * ler resposta de outra origem; `curl` não tem navegador e ignora tudo.
 *
 * ⚖️ CONFERE PRESENÇA, não validade. Provar custa uma chamada real, e as rotas que dependem de
 * identidade já resolvem o chamador (`resolveCaller`). Aqui basta fechar a porta para quem não
 * apresenta nada — é de graça, e é o caso que ficava aberto.
 *
 * ⚖️ FECHADO POR PADRÃO. Uma trava opt-in vale em lugar nenhum: o deploy nasce aberto porque
 * ninguém ligou uma variável. `ALLOW_ANONYMOUS=1` reabre, de propósito, para o `curl` local e a UI
 * de demonstração.
 *
 * ⚠️ QUEM É PÚBLICO NÃO PASSA POR AQUI: este middleware simplesmente não é anexado àquelas rotas
 * (ver `PUBLIC_PATHS` em `Http.Server`). Casar caminho aqui dentro dependeria de `req.route.path`,
 * que traz o prefixo de versão — e um dia alguém mexe no prefixo e abre a API sem perceber.
 */
export function requireCaller(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    // Lido a cada chamada, não uma vez no boot: o teste liga e desliga entre casos.
    if (process.env.ALLOW_ANONYMOUS === '1') return next()
    if (tokenFromHeader(req.headers[CALLER_HEADER])) return next()
    // A concessão do turno (já conferida em `grantCredential`) é a credencial das rotas que ela abre.
    if (res.locals?.[TURN_GRANT_LOCAL]) return next()

    // 401, e não 404: aqui a ausência de credencial é a resposta honesta — não há id nenhum a proteger.
    return next(new HttpError(401, 'unauthorized', 'Missing caller credential'))
  }
}
