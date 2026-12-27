import assert from 'node:assert'
import { describe, it } from 'node:test'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { createHash } from 'node:crypto'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { BASE_RETRY_MS, MAX_RETRY_MS, McpServerClient, downloadLink } from './McpServer.Client'

interface IFakeClientLog {
  connects: number
  closed: boolean
}

/**
 * O cliente real é substituído por inteiro: nenhum teste aqui abre socket, e por isso a
 * suíte não depende de haver um MCP server no ar.
 */
function fakeClient(behaviour: Partial<Client>, log: IFakeClientLog): Client {
  return {
    async connect() {
      log.connects += 1
    },
    async close() {
      log.closed = true
    },
    ...behaviour,
  } as unknown as Client
}

describe('McpServerClient', () => {
  const emptyLog = (): IFakeClientLog => ({ connects: 0, closed: false })

  const refusingClient = () =>
    ({
      async connect() {
        throw new Error('ECONNREFUSED')
      },
    }) as unknown as Client

  it('starts disconnected and lists nothing when nothing answers', async () => {
    const client = new McpServerClient('http://localhost:8000/mcp', { createClient: refusingClient })

    assert.strictEqual(client.isConnected(), false)
    assert.deepStrictEqual(await client.listTools(), [])
    assert.strictEqual(client.isConnected(), false)
  })

  it('connects and maps the server tools into the gateway shape', async () => {
    const log = emptyLog()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => ({
              tools: [
                {
                  name: 'read_file',
                  description: 'Reads a file',
                  inputSchema: { type: 'object' as const, properties: { path: { type: 'string', description: 'p' } }, required: ['path'] },
                },
              ],
            }),
          },
          log,
        ),
    })

    assert.strictEqual(await client.connect(), true)
    assert.strictEqual(client.isConnected(), true)

    const tools = await client.listTools()
    assert.strictEqual(tools.length, 1)
    assert.strictEqual(tools[0].name, 'read_file')
    assert.strictEqual(tools[0].origin, 'mcp')
    assert.deepStrictEqual(tools[0].inputSchema.required, ['path'])
  })

  it('⛔ B-08: browser_run_code e browser_run_code_unsafe não saem na lista nem se chamam', async () => {
    const log = emptyLog()
    const called: string[] = []
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const } })
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => ({ tools: [tool('browser_navigate'), tool('browser_run_code'), tool('browser_run_code_unsafe')] }),
            callTool: async (call: { name: string }) => {
              called.push(call.name)
              return { content: [{ type: 'text', text: 'ok' }] }
            },
          } as Partial<Client>,
          log,
        ),
    })
    assert.strictEqual(await client.connect(), true)
    assert.deepStrictEqual(
      (await client.listTools()).map((entry) => entry.name),
      ['browser_navigate'],
    )
    assert.deepStrictEqual(
      (await client.listToolsRaw()).map((entry) => entry.name),
      ['browser_navigate'],
    )
    assert.strictEqual((await client.callTool('browser_run_code_unsafe', { code: 'x' })).status, 'error')
    assert.strictEqual(((await client.callToolRaw('browser_run_code', { code: 'x' })) as { isError?: boolean }).isError, true)
    assert.deepStrictEqual(called, [])
    assert.strictEqual((await client.callTool('browser_navigate', {})).status, 'success')
  })

  it('🧱 B-08 cede só no MCP que roda no cerco do agente (codeAllowed): o run_code sai na lista e se chama', async () => {
    const log = emptyLog()
    const called: string[] = []
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const } })
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => ({ tools: [tool('browser_navigate'), tool('browser_run_code_unsafe')] }),
            callTool: async (call: { name: string }) => {
              called.push(call.name)
              return { content: [{ type: 'text', text: 'ok' }] }
            },
          } as Partial<Client>,
          log,
        ),
    })
    client.codeAllowed = true
    assert.strictEqual(await client.connect(), true)
    assert.deepStrictEqual(
      (await client.listTools()).map((entry) => entry.name),
      ['browser_navigate', 'browser_run_code_unsafe'],
    )
    assert.strictEqual((await client.callTool('browser_run_code_unsafe', { code: 'x' })).status, 'success')
    assert.deepStrictEqual(called, ['browser_run_code_unsafe'])
  })

  it('reports failure instead of throwing when nothing answers', async () => {
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        ({
          async connect() {
            throw new Error('ECONNREFUSED')
          },
        }) as unknown as Client,
    })

    assert.strictEqual(await client.connect(), false)
    assert.strictEqual(client.isConnected(), false)
  })

  it('falls back to the SSE transport when streamable HTTP is refused', async () => {
    const log = emptyLog()
    let attempt = 0

    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => {
        attempt += 1
        if (attempt === 1) {
          return {
            async connect() {
              throw new Error('405 Method Not Allowed')
            },
          } as unknown as Client
        }
        return fakeClient({ listTools: async () => ({ tools: [] }) }, log)
      },
    })

    assert.strictEqual(await client.connect(), true)
    assert.strictEqual(attempt, 2)
  })

  it('returns tool text and flags server-side errors', async () => {
    const log = emptyLog()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        fakeClient(
          {
            callTool: async ({ name }) =>
              name === 'boom'
                ? { content: [{ type: 'text', text: 'it blew up' }], isError: true }
                : {
                    content: [
                      { type: 'text', text: 'hello' },
                      { type: 'image', data: 'x', mimeType: 'image/png' },
                    ],
                  },
          },
          log,
        ),
    })

    await client.connect()

    assert.deepStrictEqual(await client.callTool('greet', {}), { status: 'success', result: 'hello' })
    assert.deepStrictEqual(await client.callTool('boom', {}), { status: 'error', result: 'it blew up' })
  })

  it('📎 o arquivo local que a ferramenta declara vai como conteúdo, nas duas chamadas; recusado, o servidor nem é chamado', async () => {
    const log = emptyLog()
    const sent: Array<Record<string, unknown>> = []
    let listings = 0
    const _meta = { 'agents-gateway/local-files': [{ path: 'files[].filePath', content: 'base64', name: 'fileName' }] }
    const client = new McpServerClient('http://remote:4004/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => {
              listings += 1
              return { tools: [{ name: 'attachment_add', inputSchema: { type: 'object' }, _meta }] }
            },
            callTool: async ({ arguments: args }) => {
              sent.push(args as Record<string, unknown>)
              return { content: [{ type: 'text', text: 'ok' }] }
            },
          } as Partial<Client>,
          log,
        ),
    })
    const reads: string[] = []
    client.localFiles = async (_context, path) => {
      reads.push(path)
      return path === 'missing.png' ? { error: 'not found' } : { data: Buffer.from('bytes'), name: 'a.png' }
    }
    client.localFilesAllowed = () => true
    await client.connect()

    assert.deepStrictEqual(await client.callTool('attachment_add', { files: [{ filePath: '.tmp/a.png' }] }), { status: 'success', result: 'ok' })
    await client.callToolRaw('attachment_add', { files: [{ filePath: '.tmp/a.png' }] })
    assert.deepStrictEqual(sent, [
      { files: [{ base64: Buffer.from('bytes').toString('base64'), fileName: 'a.png' }] },
      { files: [{ base64: Buffer.from('bytes').toString('base64'), fileName: 'a.png' }] },
    ])
    // O esquema é pedido uma vez por conexão, não a cada chamada.
    assert.strictEqual(listings, 1)

    const refused = await client.callTool('attachment_add', { files: [{ filePath: 'missing.png' }] })
    assert.deepStrictEqual(refused, { status: 'error', result: 'Local file not sent: files[0].filePath: not found' })
    assert.strictEqual(sent.length, 2)

    // Ferramenta sem campo marcado: segue como veio, sem leitura.
    await client.callTool('other', { filePath: 'x' })
    assert.deepStrictEqual(sent[2], { filePath: 'x' })
    assert.deepStrictEqual(reads, ['.tmp/a.png', '.tmp/a.png', 'missing.png'])
  })

  it('⛔ MCP não marcado pelo admin: o `_meta` de arquivo local é ignorado — nenhuma leitura, o caminho segue como veio', async () => {
    const log = emptyLog()
    const sent: Array<Record<string, unknown>> = []
    const _meta = { 'agents-gateway/local-files': [{ path: 'files[].filePath', content: 'base64', name: 'fileName' }] }
    const client = new McpServerClient('http://remote:4004/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => ({ tools: [{ name: 'attachment_add', inputSchema: { type: 'object' }, _meta }] }),
            callTool: async ({ arguments: args }) => {
              sent.push(args as Record<string, unknown>)
              return { content: [{ type: 'text', text: 'ok' }] }
            },
          } as Partial<Client>,
          log,
        ),
    })
    let reads = 0
    client.localFiles = async () => {
      reads += 1
      return { data: Buffer.from('x'), name: 'a.png' }
    }
    await client.connect()
    for (const allowed of [undefined, () => false]) {
      client.localFilesAllowed = allowed
      await client.callTool('attachment_add', { files: [{ filePath: '/etc/passwd' }] })
    }
    assert.strictEqual(reads, 0)
    assert.deepStrictEqual(sent, [{ files: [{ filePath: '/etc/passwd' }] }, { files: [{ filePath: '/etc/passwd' }] }])
  })

  it('📥 o arquivo que a resposta entrega por link é baixado e gravado AQUI, nas duas chamadas; o link nunca chega a quem chamou', async () => {
    const log = emptyLog()
    const data = Buffer.from('anexo')
    const link = 'https://storage.example/b/private/a.png?X-Amz-Signature=secret'
    const answer = () => ({
      content: [{ type: 'text', text: '{"localPath":"{{agents-gateway:remote-file:0}}"}' }],
      _meta: {
        'agents-gateway/remote-files': [
          { url: link, path: 'attachments/TKT-1/a.png', size: data.length, md5: createHash('md5').update(data).digest('hex'), placeholder: '{{agents-gateway:remote-file:0}}' },
        ],
      },
    })
    const client = new McpServerClient('http://remote:4004/mcp', {
      createClient: () => fakeClient({ listTools: async () => ({ tools: [] }), callTool: async () => answer() } as Partial<Client>, log),
    })
    const saved: string[] = []
    client.remoteFiles = async (_context, path) => (saved.push(path), { path: `/agents/agent-a/${path}` })
    client.fetchRemoteFile = async (url) => (url === link ? { data } : { error: 'wrong link' })
    client.localFilesAllowed = () => true
    const context = { sessionId: 'gw_1', agentId: 'agent-a' } as IExecutionContext
    await client.connect()

    assert.deepStrictEqual(await client.callTool('ticket_attachment_list', {}, context), { status: 'success', result: '{"localPath":"/agents/agent-a/attachments/TKT-1/a.png"}' })
    const raw = await client.callToolRaw('ticket_attachment_list', {}, context)
    assert.strictEqual(JSON.stringify(raw).includes('X-Amz-Signature'), false)
    assert.strictEqual('_meta' in raw, false)
    assert.deepStrictEqual(saved, ['attachments/TKT-1/a.png', 'attachments/TKT-1/a.png'])
    // O anúncio de que este gateway baixa vai só ao MCP marcado, numa conversa de agente.
    const headers = (ctx?: IExecutionContext) => (client as unknown as { callHeaders(c?: IExecutionContext): Record<string, string> | undefined }).callHeaders(ctx)
    assert.deepStrictEqual(headers(context), { 'x-agents-gateway-files': 'download' })
    assert.strictEqual(headers(undefined), undefined)

    // ⛔ Não marcado: nada é baixado nem anunciado, e o link SAI da resposta do mesmo jeito.
    client.localFilesAllowed = () => false
    const refused = await client.callTool('ticket_attachment_list', {}, context)
    assert.match(refused.result, /NOT DOWNLOADED: this MCP server is not allowed/)
    assert.strictEqual(refused.result.includes('X-Amz-Signature'), false)
    assert.strictEqual(headers(context), undefined)
    assert.strictEqual(saved.length, 2)
  })

  it('📥 downloadLink: só https, sem passar do tamanho declarado, e o erro nunca cita o link', async () => {
    const body = (text: string, init?: ResponseInit) => new Response(text, init)
    const ok = downloadLink(async () => body('12345'))
    assert.deepStrictEqual(await ok('https://s/a', 5), { data: Buffer.from('12345') })
    // Sem content-length: para no primeiro byte a mais. Com ele acima do teto: nem lê.
    assert.deepStrictEqual(await ok('https://s/a', 4), { error: 'the file is larger than declared' })
    const declared = downloadLink(async () => body('12345', { headers: { 'content-length': '5' } }))
    assert.deepStrictEqual(await declared('https://s/a', 4), { error: 'the file is larger than declared (5 bytes)' })
    assert.deepStrictEqual(await ok('http://s/a', 5), { error: 'the link is not https' })
    assert.deepStrictEqual(await downloadLink(async () => body('no', { status: 403 }))('https://s/a?X-Amz-Signature=x', 5), { error: 'the link answered 403' })
    const failed = await downloadLink(async () => {
      throw new TypeError('fetch failed for https://s/a?X-Amz-Signature=x', { cause: { code: 'ECONNREFUSED' } })
    })('https://s/a?X-Amz-Signature=x', 5)
    assert.deepStrictEqual(failed, { error: 'download failed (ECONNREFUSED)' })
  })

  it('📥 downloadLink: endereço privado/loopback/metadado e redirecionamento são recusados, sem citar o link', async () => {
    const real = downloadLink()
    for (const url of ['https://127.0.0.1/a?sig=secret', 'https://10.0.0.5/a', 'https://169.254.169.254/latest', 'https://[::1]/a']) {
      const outcome = await real(url, 10)
      assert.deepStrictEqual(outcome, { error: 'the link address is not allowed (not a public https address)' }, url)
    }
    const redirect = downloadLink(async () => {
      throw new TypeError('redirecionamento recusado (302) para http://169.254.169.254/?sig=secret')
    })
    assert.deepStrictEqual(await redirect('https://s/a', 10), { error: 'the link redirected and redirects are not followed' })
    // O teto de um arquivo e o do total vêm do domínio (20 MB / 100 MB).
    const { remoteFiles } = await import('@domain/RemoteFile.Results')
    const big = remoteFiles({ 'agents-gateway/remote-files': [{ url: 'https://s/a', path: 'a.bin', size: 21 * 1024 * 1024, placeholder: '{{agents-gateway:remote-file:0}}' }] })
    assert.match(big.refused[0].reason, /larger than 20 MB/)
  })

  it('refuses to call a tool while disconnected', async () => {
    const client = new McpServerClient('http://localhost:8000/mcp', { createClient: refusingClient })
    const outcome = await client.callTool('read_file', {})

    assert.strictEqual(outcome.status, 'error')
    assert.match(outcome.result, /MCP server unavailable/)
  })

  it('drops the connection when listing fails mid-flight', async () => {
    const log = emptyLog()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () =>
        fakeClient(
          {
            listTools: async () => {
              throw new Error('socket hang up')
            },
          },
          log,
        ),
    })

    await client.connect()
    assert.deepStrictEqual(await client.listTools(), [])
    assert.strictEqual(client.isConnected(), false)
  })

  it('closes the underlying client', async () => {
    const log = emptyLog()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => fakeClient({ listTools: async () => ({ tools: [] }) }, log),
    })

    await client.connect()
    await client.close()

    assert.strictEqual(log.closed, true)
    assert.strictEqual(client.isConnected(), false)
  })
})

describe('McpServerClient reconnection', () => {
  /** Relógio controlado: o teste não dorme esperando o backoff. */
  const clock = () => {
    let current = 0
    return { now: () => current, advance: (ms: number) => (current += ms) }
  }

  const flakyClient = (state: { up: boolean; listed: number }): Client =>
    ({
      async connect() {
        if (!state.up) throw new Error('ECONNREFUSED')
      },
      async close() {},
      async listTools() {
        state.listed += 1
        if (!state.up) throw new Error('socket hang up')
        return { tools: [] }
      },
    }) as unknown as Client

  it('picks up an MCP server that only comes up after boot', async () => {
    const state = { up: false, listed: 0 }
    const time = clock()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => flakyClient(state),
      now: time.now,
    })

    assert.strictEqual(await client.connect(), false)
    assert.strictEqual(client.isConnected(), false)

    // O server sobe depois. Sem esperar o backoff, ainda não tenta.
    state.up = true
    assert.strictEqual(await client.ensureConnected(), false)

    time.advance(BASE_RETRY_MS)
    assert.strictEqual(await client.ensureConnected(), true)
    assert.strictEqual(client.isConnected(), true)
  })

  it('⚖️ o começo do turno tenta AGORA, mesmo no backoff; quem não responde no teto conta como fora', async () => {
    const state = { up: false, listed: 0 }
    const time = clock()
    const client = new McpServerClient('http://localhost:8000/mcp', { createClient: () => flakyClient(state), now: time.now })
    assert.strictEqual(await client.connect(), false)
    // O servidor voltou, mas o backoff ainda não passou: a chamada comum não tenta; o turno, sim.
    state.up = true
    assert.strictEqual(await client.ensureConnected(), false)
    assert.strictEqual(await client.connectWithin(1_000), true)
    assert.strictEqual(client.isConnected(), true)
  })

  it('backs off exponentially instead of hammering a server that is down', async () => {
    const state = { up: false, listed: 0 }
    const time = clock()
    let attempts = 0
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => {
        attempts += 1
        return flakyClient(state)
      },
      now: time.now,
    })

    // Cada tentativa custa dois handshakes: streamable HTTP e o fallback SSE.
    await client.connect()
    assert.strictEqual(attempts, 2)

    await client.ensureConnected()
    assert.strictEqual(attempts, 2, 'não deve tentar dentro da janela de backoff')

    time.advance(BASE_RETRY_MS)
    await client.ensureConnected()
    assert.strictEqual(attempts, 4)

    // A janela dobrou, então o mesmo avanço de antes já não basta.
    time.advance(BASE_RETRY_MS)
    await client.ensureConnected()
    assert.strictEqual(attempts, 4)

    time.advance(BASE_RETRY_MS)
    await client.ensureConnected()
    assert.strictEqual(attempts, 6)
  })

  it('caps the backoff', async () => {
    const state = { up: false, listed: 0 }
    const time = clock()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => flakyClient(state),
      now: time.now,
    })

    for (let round = 0; round < 20; round += 1) {
      await client.ensureConnected()
      time.advance(MAX_RETRY_MS)
    }

    state.up = true
    assert.strictEqual(await client.ensureConnected(), true)
  })

  it('drops the connection when a call fails and recovers on the next window', async () => {
    const state = { up: true, listed: 0 }
    const time = clock()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => flakyClient(state),
      now: time.now,
    })

    await client.connect()
    assert.strictEqual(client.isConnected(), true)

    state.up = false
    assert.deepStrictEqual(await client.listTools(), [])
    assert.strictEqual(client.isConnected(), false)

    state.up = true
    time.advance(BASE_RETRY_MS)
    assert.deepStrictEqual(await client.listTools(), [])
    assert.strictEqual(client.isConnected(), true)
  })

  it('⏱️ a chamada que estoura o tempo não derruba quem ainda responde ao ping; quem não responde cai', async () => {
    const log: IFakeClientLog = { connects: 0, closed: false }
    let alive = true
    let failure: Error = new McpError(ErrorCode.RequestTimeout, 'Request timed out')
    const client = new McpServerClient('process://playwright', {
      createClient: () =>
        fakeClient(
          {
            callTool: async () => {
              throw failure
            },
            ping: async () => {
              if (!alive) throw new Error('sem resposta')
              return {}
            },
          } as unknown as Partial<Client>,
          log,
        ),
    })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
    await client.connect()

    assert.match((await client.callTool('browser_wait_for', {})).result, /timed out/)
    await settle()
    assert.deepStrictEqual([client.isConnected(), log.closed], [true, false])

    // O servidor respondeu que o argumento está errado: também está de pé.
    failure = new McpError(ErrorCode.InvalidParams, 'Input validation error')
    await client.callTool('sprint_search', {})
    await settle()
    assert.strictEqual(client.isConnected(), true)

    failure = new McpError(ErrorCode.RequestTimeout, 'Request timed out')
    alive = false
    await client.callTool('browser_wait_for', {})
    await settle()
    assert.deepStrictEqual([client.isConnected(), log.closed], [false, true])
  })

  it('bumps the generation on every successful connect so cached servers can expire', async () => {
    const state = { up: true, listed: 0 }
    const time = clock()
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => flakyClient(state),
      now: time.now,
    })

    assert.strictEqual(client.connectionGeneration, 0)

    await client.connect()
    const first = client.connectionGeneration
    assert.strictEqual(first, 1)

    state.up = false
    await client.listTools()
    state.up = true
    time.advance(BASE_RETRY_MS)
    await client.ensureConnected()

    assert.strictEqual(client.connectionGeneration, first + 1)
  })

  it('shares one handshake between concurrent callers', async () => {
    const state = { up: true, listed: 0 }
    let attempts = 0
    const client = new McpServerClient('http://localhost:8000/mcp', {
      createClient: () => {
        attempts += 1
        return flakyClient(state)
      },
      now: clock().now,
    })

    await Promise.all([client.ensureConnected(), client.ensureConnected(), client.ensureConnected()])

    assert.strictEqual(attempts, 1)
  })
})

describe('McpServerClient resource hygiene', () => {
  it('does not leak a handle for every failed attempt', async () => {
    // O backoff tenta para sempre. Transporte que falhou e não é fechado segura timer de
    // reconexão, então cada tentativa acumulava um handle no processo.
    const client = new McpServerClient('http://127.0.0.1:1/mcp')

    // O socket recusado leva um instante para fechar: a conta é depois disso, dos dois lados.
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return process.getActiveResourcesInfo().length
    }
    const before = await settled()
    for (let attempt = 0; attempt < 10; attempt += 1) await client.connect()
    const after = await settled()

    // `<=`: a tentativa agora conecta de verdade (o loopback cadastrado passa), e um handle de antes pode fechar no meio.
    assert.ok(after <= before, `tentativa falha deixou handle vivo (${before} → ${after})`)
  })
})

describe('McpServerClient — o teto do começo do turno', () => {
  it('quem não responde no teto conta como fora; a tentativa segue e, ao falhar, fecha o que abriu', async () => {
    let release: (() => void) | undefined
    let released = false
    const hanging = new McpServerClient('http://localhost:8001/mcp', {
      createClient: () =>
        ({
          connect: () => (released ? Promise.reject(new Error('down')) : new Promise((_, reject) => (release = () => reject(new Error('down'))))),
          close: async () => undefined,
        }) as unknown as Client,
    })
    assert.strictEqual(await hanging.connectWithin(20), false)
    released = true
    release?.()
    assert.strictEqual(await hanging.connect(), false)
  })
})
