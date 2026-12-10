import assert from 'node:assert'
import { afterEach, describe, it } from 'node:test'
import { NextFunction, Request, Response } from 'express'
import { HttpError } from './Http.Error'
import { corsOptions, failureLimit, hostAllowlist, requireCaller, securityHeaders } from './Security.Middleware'

describe('security middleware', () => {
  it('blocks every cross-origin request by default', () => {
    delete process.env.CORS_ORIGINS
    // `origin: false` faz o cors não emitir Access-Control-Allow-Origin nenhum. A UI
    // embutida é same-origin, então segue funcionando.
    assert.deepStrictEqual(corsOptions(), { origin: false })
  })

  it('opens only the origins that were listed', () => {
    process.env.CORS_ORIGINS = 'http://localhost:5173, https://studio.example '
    try {
      assert.deepStrictEqual(corsOptions(), {
        origin: ['http://localhost:5173', 'https://studio.example'],
        credentials: true,
      })
    } finally {
      delete process.env.CORS_ORIGINS
    }
  })

  it('⛔ CSP sem domínio de fonte externo: as fontes saem do próprio gateway', () => {
    const headers: Record<string, string> = {}
    securityHeaders()(
      { path: '/', url: '/' } as Request,
      { setHeader: (name: string, value: string) => (headers[name] = value) } as unknown as Response,
      (() => {}) as NextFunction,
    )
    const csp = headers['Content-Security-Policy']
    assert.ok(csp.includes("font-src 'self';"))
    assert.ok(!/google|gstatic/.test(csp))
    // A voz toca o áudio baixado (blob) e o mudo que libera o som (data); nada de fora.
    assert.ok(csp.includes("media-src 'self' data: blob:;"))
  })

  describe('requireCaller', () => {
    const run = (headers: Record<string, string | string[] | undefined>) => {
      let passed = false
      let error: unknown
      const next: NextFunction = ((value?: unknown) => {
        if (value) error = value
        else passed = true
      }) as NextFunction

      requireCaller()({ headers } as unknown as Request, {} as Response, next)
      return { passed, error }
    }

    afterEach(() => delete process.env.ALLOW_ANONYMOUS)

    it('401 sem a credencial do chamador', () => {
      const { passed, error } = run({})

      assert.strictEqual(passed, false)
      assert.ok(error instanceof HttpError)
      assert.strictEqual(error.status, 401)
      assert.strictEqual(error.code, 'unauthorized')
    })

    it('o `Authorization` do serviço NÃO é a credencial do chamador', () => {
      // É o ponto de existir: o proxy satisfaz o `Authorization` por todo mundo.
      assert.strictEqual(run({ authorization: 'Bearer s3cret' }).passed, false)
    })

    it('header vazio ou só "Bearer" também é ausência', () => {
      for (const value of ['', '   ', 'Bearer ', 'Bearer    ']) {
        assert.strictEqual(run({ 'x-tool-authorization': value }).passed, false, JSON.stringify(value))
      }
    })

    it('passa com o header, com e sem Bearer', () => {
      assert.strictEqual(run({ 'x-tool-authorization': 'Bearer abc' }).passed, true)
      assert.strictEqual(run({ 'x-tool-authorization': 'abc' }).passed, true)
    })

    it('ALLOW_ANONYMOUS=1 reabre; qualquer outro valor não', () => {
      process.env.ALLOW_ANONYMOUS = '1'
      assert.strictEqual(run({}).passed, true)

      for (const value of ['0', 'true', '']) {
        process.env.ALLOW_ANONYMOUS = value
        assert.strictEqual(run({}).passed, false, value)
      }
    })
  })
})

describe('hostAllowlist (GATEWAY_ALLOWED_HOSTS)', () => {
  const run = (env: NodeJS.ProcessEnv, host: string | undefined, path = '/v1/agents') => {
    let status = 200
    let passed = false
    const res = { status: (code: number) => ((status = code), { json: () => undefined }) } as unknown as Response
    hostAllowlist(env)({ headers: { host }, path } as unknown as Request, res, () => (passed = true))
    return { status, passed }
  }

  it('sem a variável, qualquer Host passa (o comportamento de antes)', () => {
    assert.strictEqual(run({}, 'qualquer.coisa').passed, true)
  })

  it('Host fora da lista leva 421; dentro (com ou sem porta, caixa qualquer) passa', () => {
    const env = { GATEWAY_ALLOWED_HOSTS: 'gateway.example.com, localhost:3100' }
    assert.deepStrictEqual(run(env, 'evil.example'), { status: 421, passed: false })
    assert.deepStrictEqual(run(env, undefined), { status: 421, passed: false })
    assert.strictEqual(run(env, 'Gateway.Example.com:8443').passed, true)
    assert.strictEqual(run(env, 'localhost:3100').passed, true)
    assert.strictEqual(run(env, 'localhost:9999').passed, false)
  })

  it('a sonda de saúde não depende do Host', () => {
    assert.strictEqual(run({ GATEWAY_ALLOWED_HOSTS: 'a.test' }, '10.1.2.3:3100', '/v1/health').passed, true)
  })
})

describe('failureLimit', () => {
  const make = () => {
    let clock = 0
    return { limit: failureLimit({ windowMs: 60_000, max: 2, codes: ['unauthorized'] }, () => clock), tick: (ms: number) => (clock += ms) }
  }
  const hit = (limit: ReturnType<typeof failureLimit>, code?: string) => {
    let status = 200
    const fake = {
      statusCode: 200,
      setHeader: () => undefined,
      status(value: number) {
        status = value
        fake.statusCode = value
        return fake
      },
      json: (body: unknown) => body,
    }
    const res = fake as unknown as Response
    let passed = false
    limit({ ip: '1.2.3.4', socket: {} } as unknown as Request, res, () => (passed = true))
    if (passed && code) {
      fake.status(401)
      res.json({ ok: false, code })
    }
    return { passed, status }
  }

  it('só a credencial recusada conta: depois do teto, 429 — e a janela vira', () => {
    const { limit, tick } = make()
    for (let n = 0; n < 5; n++) assert.strictEqual(hit(limit).passed, true) // sucesso nunca conta
    assert.strictEqual(hit(limit, 'unauthorized').passed, true)
    assert.strictEqual(hit(limit, 'unauthorized').passed, true)
    assert.deepStrictEqual(hit(limit), { passed: false, status: 429 })
    tick(61_000)
    assert.strictEqual(hit(limit).passed, true)
  })
})
