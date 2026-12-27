import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { TMcpAuth, TMcpTransport } from '@domain/models/McpServer.Model'
import { IToolDefinition, IToolResult, IToolSchema } from '@infra/tools/Tool.Types'
import { CallerTokenScope } from './Caller.TokenScope'
import { identityHeaders } from '@domain/Agent.Identity'
import { packageVersion } from '@infra/http/Gateway.About'
import { egressPolicy, guardedFetch } from '@infra/net/Guarded.Fetch'
import { fillBrowserSecrets } from '@domain/Browser.Secrets'
import { fillLocalFiles, ILocalFileField, localFileFields } from '@domain/LocalFile.Arguments'
import { GATEWAY_FILES_DOWNLOAD, GATEWAY_FILES_HEADER, receiveRemoteFiles, type TRemoteFileFetch } from '@domain/RemoteFile.Results'
import { createHash } from 'node:crypto'

const CLIENT_INFO = { name: 'agents-gateway', version: packageVersion() }

export const BASE_RETRY_MS = 1_000
export const MAX_RETRY_MS = 60_000
/** O teto da tentativa do começo de um turno (`connectWithin`): o turno não fica parado esperando um servidor caído. */
export const TURN_WAKE_MS = 3_000
const STDERR_TAIL = 600

/**
 * ⛔ B-08: as ferramentas que rodam CÓDIGO arbitrário no processo do MCP (`browser_run_code`, `browser_run_code_unsafe` do
 * Playwright: JavaScript com acesso ao Node, fora de qualquer página). Não saem na lista nem se chamam, em qualquer servidor,
 * salvo no Playwright MCP que roda no cerco do agente (`codeAllowed`, ver `Mcp.Registry.launchInCerco`).
 */
export const isArbitraryCodeTool = (name: string): boolean => /^browser_run_code/i.test(name)
const CODE_TOOL_REFUSAL = 'Blocked: this tool runs arbitrary code in the MCP server process and is never exposed.'
/** O teto do `ping` do monitor: servidor que não responde nisso conta como caído. */
export const PING_TIMEOUT_MS = 10_000
/** Enquanto um servidor segue fora, o log repete um resumo nesta cadência (e só isso — nada a cada tentativa). */
export const DOWN_SUMMARY_MS = 10 * 60_000

/** A mudança de estado de um servidor, para quem acompanha (o registro: avisos às conversas, relançar instância). */
export interface IMcpStateChange {
  up: boolean
  /** Na queda: o motivo. */
  reason?: string
  /** Na volta: quanto tempo ficou fora (ms). */
  downtimeMs?: number
}

export interface IMcpClientDeps {
  createClient?: () => Client
  /** Injetável para o teste não precisar dormir esperando o backoff. */
  now?: () => number
  /** O `fetch` de base (o teste injeta um falso para conferir os headers). */
  fetch?: typeof fetch
}

/**
 * Como o cliente fala com ESTE servidor. Padrão: `caller` (a credencial de quem conversa) e `auto`
 * (Streamable HTTP, caindo para SSE) — o comportamento de antes dos servidores virarem cadastro.
 */
export interface IMcpClientOptions {
  auth?: TMcpAuth
  /** O header fixo de `auth: header`, LIDO A CADA REQUISIÇÃO: trocar o segredo vale sem reconectar. */
  header?: () => { name: string; value: string } | undefined
  /** O token de `auth: oauth` (o da pessoa deste cliente), LIDO A CADA REQUISIÇÃO: renovado sem reconectar. */
  bearer?: () => Promise<string | undefined>
  transport?: TMcpTransport
  /** Em que header vai a credencial de `auth: caller`. Padrão `authorization`. */
  callerHeader?: string
  /** Headers fixos de toda requisição (ex.: `X-Gateway-Session`, no proxy dos MCPs em contêiner). */
  fixedHeaders?: () => Record<string, string> | undefined
  /** Envia a identidade de quem chama (agente, conversa, projeto) em cabeçalhos (ver `Agent.Identity`). */
  identity?: boolean
  /** O nome no log (o id do servidor). */
  label?: string
  /** Em vez de HTTP: um processo (o `docker run` de um MCP em contêiner, ou o próprio MCP) falando MCP pelo stdio. */
  stdio?: { command: string; args: string[]; env: Record<string, string>; cwd?: string }
  /** Cada queda e cada volta (só as transições, nunca as tentativas). */
  onChange?: (change: IMcpStateChange) => void
}

/**
 * Cliente MCP de verdade, sobre o `@modelcontextprotocol/sdk`.
 *
 * Três regras de convivência: nenhuma tentativa de conexão lança — o gateway segue com o
 * toolset local; a descoberta devolve lista vazia em vez de derrubar a sessão; e a conexão
 * se recupera sozinha, com backoff, porque o MCP server pode subir depois do gateway ou
 * cair no meio do expediente.
 */
export class McpServerClient {
  private client?: Client

  /** A credencial da chamada em curso. Ver `callTool` — vive entre a chamada e o `finally`. */
  private readonly tokenScope = new CallerTokenScope()
  private connected = false
  private generation = 0
  private failures = 0
  private nextAttemptAt = 0
  private inFlight?: Promise<boolean>
  private readonly createClient: () => Client
  private readonly now: () => number
  private readonly baseFetch: typeof fetch
  /** O último erro de conexão ou de chamada, para a tela de MCPs. */
  lastError?: string
  private stderrTail = ''
  /** Desde quando está fora (a primeira falha depois de estar de pé, ou do boot). `undefined`: de pé, ou nunca tentou. */
  private downSince?: number
  private lastSummaryAt = 0
  private checking?: Promise<boolean>
  /** Os campos de arquivo local de cada ferramenta, como o servidor os declarou na conexão de agora (`generation`). */
  private fileFields?: { generation: number; byName: Map<string, ILocalFileField[]> }
  /**
   * ⚖️ A leitura dos arquivos do agente (ver `LocalFile.Arguments`): o campo que o servidor declara como arquivo local é
   * lido AQUI, na máquina da conversa, e vai como conteúdo. Ausente = o caminho segue como veio. Ligada pelo registro.
   */
  localFiles?: (context: IExecutionContext | undefined, path: string, maxBytes: number) => Promise<{ data: Buffer; name: string } | { error: string }>
  /**
   * ⛔ O admin marcou este MCP para receber arquivos (`IMcpServerConfig.localFiles`)? Lido a CADA chamada. Ausente ou falso: o
   * `_meta` `agents-gateway/local-files` é IGNORADO (o MCP sozinho não escolhe o que sai da máquina) e o caminho segue como veio.
   */
  localFilesAllowed?: () => boolean
  /**
   * ⚖️ A gravação, na pasta do agente DESTA máquina, do arquivo que a resposta do MCP entrega por link temporário (ver
   * `RemoteFile.Results`). Só vale com `localFilesAllowed`; ausente = o gateway não anuncia que baixa. Ligada pelo registro.
   */
  remoteFiles?: (context: IExecutionContext | undefined, path: string, data: Buffer) => Promise<{ path: string } | { error: string }>
  /** O download do link (teste: um falso). Padrão: `downloadLink`, https, sem redirecionar, com teto e prazo. */
  fetchRemoteFile?: TRemoteFileFetch

  constructor(
    public readonly serverUrl: string,
    deps: IMcpClientDeps = {},
    private readonly options: IMcpClientOptions = {},
  ) {
    this.createClient = deps.createClient ?? (() => new Client(CLIENT_INFO))
    this.now = deps.now ?? Date.now
    this.baseFetch =
      deps.fetch ??
      // ⚖️ O endereço é o que quem cadastrou o MCP configurou (global ou de projeto): loopback e rede local passam.
      // ⛔ Link-local e metadado da nuvem, nunca.
      guardedFetch(egressPolicy({ allowPrivate: true, listed: () => false }))
  }

  isConnected(): boolean {
    return this.connected
  }

  /**
   * Muda a cada conexão bem-sucedida.
   *
   * Quem guarda recurso derivado da conexão — o adapter do GPT cacheia os MCP servers do
   * SDK — compara a geração para saber que precisa reconstruir.
   */
  get connectionGeneration(): number {
    return this.generation
  }

  /** Tenta agora, ignorando o backoff. É o que o boot chama. */
  async connect(): Promise<boolean> {
    if (this.connected) return true
    return this.attempt()
  }

  /**
   * Tenta apenas quando a janela de backoff já passou.
   *
   * É o que as chamadas normais usam: sem isto, com o server fora do ar, toda requisição
   * pagaria o custo de um handshake que vai falhar.
   */
  async ensureConnected(): Promise<boolean> {
    if (this.connected) return true
    if (this.inFlight) return this.inFlight
    if (this.now() < this.nextAttemptAt) return false
    return this.attempt()
  }

  /**
   * ⚖️ O COMEÇO DE UM TURNO: tenta AGORA, ignorando o backoff (o "Testar conexão" da tela faz o mesmo), esperando no máximo
   * `waitMs`. Sem isto, o servidor que caiu e já voltou ficava de fora do turno até o backoff (até 1 min) passar — a Maya
   * abriu uma conversa sem as ferramentas de ticket (16/11) e só as recebeu depois que alguém testou a conexão na tela.
   * A tentativa que passar do teto segue sozinha e vale para o próximo turno.
   */
  async connectWithin(waitMs: number): Promise<boolean> {
    if (this.connected) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([this.attempt(), late])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * `ensureConnected` com a credencial de QUEM CHAMA.
   *
   * ⚖️ Um servidor `caller` (o MCP do próprio gateway é um) recusa a conexão anônima do boot: sem isto ele
   * ficava "fora do ar" para sempre, e o agente perdia as ferramentas dele. Com credencial, tenta agora — o
   * backoff da tentativa anônima não diz nada sobre esta.
   */
  async ensureConnectedAs(token?: string): Promise<boolean> {
    if (this.connected) return true
    if (!token) return this.ensureConnected()
    return this.tokenScope.run(token, () => this.connect())
  }

  /**
   * As ferramentas, pedidas com a credencial de QUEM CHAMA — num servidor `caller`, a listagem também precisa dela
   * (sem token o MCP responde 401). Sem token, igual a `listTools`.
   */
  async listToolsAs(token?: string): Promise<IToolDefinition[]> {
    if (!token) return this.listTools()
    return this.tokenScope.run(token, async () => ((await this.ensureConnectedAs(token)) ? this.listTools() : []))
  }

  async listTools(): Promise<IToolDefinition[]> {
    if (!(await this.ensureConnected()) || !this.client) return []

    try {
      const response = await this.withSession(this.client, (client) => client.listTools())
      this.rememberFileFields(response.tools)
      return response.tools
        .filter((tool) => this.codeAllowed || !isArbitraryCodeTool(tool.name))
        .map((tool) => ({
          origin: 'mcp' as const,
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: toSchema(tool.inputSchema),
        }))
    } catch {
      return []
    }
  }

  /**
   * As ferramentas como o servidor as descreve (esquema inteiro) — para o proxy MCP repassar sem perder nada.
   * `token`: a credencial de quem chama, que um servidor `caller` exige (o proxy a tira da concessão do turno).
   */
  async listToolsRaw(token?: string): Promise<Array<Record<string, unknown>>> {
    return this.tokenScope.run(token, async () => {
      if (!(await this.ensureConnectedAs(token)) || !this.client) return []
      try {
        const { tools } = await this.withSession(this.client, (client) => client.listTools())
        this.rememberFileFields(tools)
        return tools.filter((tool) => this.codeAllowed || !isArbitraryCodeTool(tool.name)) as Array<Record<string, unknown>>
      } catch {
        return []
      }
    })
  }

  /** Guarda, desta conexão, os campos de arquivo local que cada ferramenta declara no `_meta` (ver `LocalFile.Arguments`). */
  private rememberFileFields(tools: ReadonlyArray<{ name: string; _meta?: unknown }>): void {
    const byName = new Map<string, ILocalFileField[]>()
    for (const tool of tools) {
      const fields = localFileFields(tool._meta)
      if (fields.length) byName.set(tool.name, fields)
    }
    this.fileFields = { generation: this.generation, byName }
  }

  /**
   * Os argumentos que vão ao servidor: com o arquivo local no lugar do caminho, quando a ferramenta o declara (ver
   * `LocalFile.Arguments`). A declaração vem da listagem desta conexão; sem ela, uma listagem agora (uma vez por conexão).
   * Chamado DENTRO do escopo da credencial: a listagem de um servidor `caller` vai com o token de quem chama.
   */
  private async withLocalFiles(
    client: Client,
    name: string,
    args: Record<string, unknown>,
    context?: IExecutionContext,
  ): Promise<{ args: Record<string, unknown> } | { error: string }> {
    const read = this.localFiles
    if (!read || this.localFilesAllowed?.() !== true) return { args }
    if (this.fileFields?.generation !== this.generation) {
      try {
        this.rememberFileFields((await this.withSession(client, (current) => current.listTools())).tools)
      } catch {
        return { args }
      }
    }
    const label = this.options.label ?? this.serverUrl
    return fillLocalFiles(args, this.fileFields?.byName.get(name) ?? [], async (path, maxBytes) => {
      const outcome = await read(context, path, maxBytes)
      // 🧾 Cada arquivo que sai da máquina fica no log: o caminho que o agente deu, o tamanho e o MCP que o recebeu.
      if (!('error' in outcome)) console.log(`[mcp] arquivo local enviado: ${path} (${outcome.data.length} bytes) → ${label}/${name}`)
      return outcome
    })
  }

  /** A chamada com a resposta INTEIRA (imagens, recursos) — para o proxy MCP. `context`: a credencial e a identidade de quem chama. */
  /** Quando preenchido, toda chamada devolve este texto como erro (o motivo vai ao agente). */
  refusal?: string
  /**
   * 🧱 B-08 cede: o MCP e o Chromium dele rodam NO CERCO do agente (ver `Mcp.Registry.launchInCerco`). O código do
   * `browser_run_code` roda com o alcance do terminal do agente, não com o do gateway. Fora do cerco, nunca.
   */
  codeAllowed = false

  /**
   * 🔑 Os valores dos secrets de quem chama (o mesmo ambiente do terminal dele), para o `$NOME` do navegador (ver
   * `Browser.Secrets`). Só no MCP do Playwright; ausente = o `$NOME` segue literal.
   */
  secretValues?: (context: IExecutionContext | undefined) => Readonly<Record<string, string>> | undefined

  private withSecrets(name: string, args: Record<string, unknown>, context: IExecutionContext | undefined): { args: Record<string, unknown> } | { error: string } {
    const values = this.secretValues
    return values ? fillBrowserSecrets(name, args, () => values(context)) : { args }
  }

  async callToolRaw(name: string, args: Record<string, unknown>, context?: IExecutionContext): Promise<Record<string, unknown>> {
    return this.tokenScope.run(
      context?.token,
      async () => {
        if (this.refusal) return { content: [{ type: 'text', text: this.refusal }], isError: true }
        if (!this.codeAllowed && isArbitraryCodeTool(name)) return { content: [{ type: 'text', text: CODE_TOOL_REFUSAL }], isError: true }
        if (!(await this.ensureConnectedAs(context?.token)) || !this.client)
          return { content: [{ type: 'text', text: `MCP server unavailable; cannot run "${name}".` }], isError: true }
        try {
          const filled = this.withSecrets(name, args, context)
          if ('error' in filled) return { content: [{ type: 'text', text: filled.error }], isError: true }
          const prepared = await this.withLocalFiles(this.client, name, filled.args, context)
          if ('error' in prepared) return { content: [{ type: 'text', text: `Local file not sent: ${prepared.error}` }], isError: true }
          const response = (await this.withSession(this.client!, (client) => client.callTool({ name, arguments: prepared.args }))) as Record<string, unknown>
          return await this.withRemoteFiles(response, name, context)
        } catch (error: unknown) {
          return { content: [{ type: 'text', text: `MCP call failed: ${toMessage(error)}` }], isError: true }
        }
      },
      this.callHeaders(context),
    )
  }

  async callTool(name: string, args: Record<string, unknown>, context?: IExecutionContext): Promise<IToolResult> {
    if (this.refusal) return { status: 'error', result: this.refusal }
    if (!this.codeAllowed && isArbitraryCodeTool(name)) return { status: 'error', result: CODE_TOOL_REFUSAL }
    if (!(await this.ensureConnected()) || !this.client) {
      return { status: 'error', result: `MCP server unavailable; cannot run "${name}".` }
    }

    const client = this.client

    // A credencial vai pelo escopo da chamada, nunca por campo compartilhado (`Caller.TokenScope`).
    return this.tokenScope.run(
      context?.token,
      async () => {
        try {
          const filled = this.withSecrets(name, args, context)
          if ('error' in filled) return { status: 'error', result: filled.error }
          const prepared = await this.withLocalFiles(client, name, filled.args, context)
          if ('error' in prepared) return { status: 'error', result: `Local file not sent: ${prepared.error}` }
          const raw = await this.withSession(client, (current) => current.callTool({ name, arguments: prepared.args }))
          const response = await this.withRemoteFiles(raw as Record<string, unknown>, name, context)
          const text = readText(response.content)

          return response.isError ? { status: 'error', result: text || 'Unknown MCP error' } : { status: 'success', result: text }
        } catch (error: unknown) {
          return { status: 'error', result: `MCP call failed: ${toMessage(error)}` }
        }
      },
      this.callHeaders(context),
    )
  }

  /**
   * Os cabeçalhos de uma chamada: a identidade (só no servidor cadastrado para recebê-la) e, no MCP que o admin marcou para
   * trocar arquivos, o anúncio de que este gateway baixa o arquivo da resposta (`RemoteFile.Results`).
   */
  private callHeaders(context?: IExecutionContext): Record<string, string> | undefined {
    const identity = this.options.identity ? identityHeaders(context) : undefined
    if (!this.remoteFiles || this.localFilesAllowed?.() !== true || !context?.sessionId || !context.agentId) return identity
    return { ...identity, [GATEWAY_FILES_HEADER]: GATEWAY_FILES_DOWNLOAD }
  }

  /**
   * ⛔ A resposta com os arquivos que ela entrega por link JÁ gravados na pasta do agente desta máquina; o link sai da resposta
   * sempre, baixado ou não (ver `receiveRemoteFiles`). O log diz o caminho, o tamanho e o MCP — nunca o link.
   */
  private async withRemoteFiles<T extends Record<string, unknown>>(response: T, name: string, context?: IExecutionContext): Promise<T> {
    const write = this.remoteFiles
    const allowed = !!write && this.localFilesAllowed?.() === true && !!context?.sessionId
    const label = this.options.label ?? this.serverUrl
    return receiveRemoteFiles(
      response,
      allowed
        ? {
            fetch: this.fetchRemoteFile ?? downloadLink(),
            write: (path, data) => write!(context, path, data),
            md5: (data) => createHash('md5').update(data).digest('hex'),
          }
        : undefined,
      (file, path) => console.log(`[mcp] arquivo remoto recebido: ${path} (${file.size} bytes) ← ${label}/${name}`),
    )
  }

  /**
   * Uma operação na sessão MCP de agora. Falhou: o servidor conta como caído (o backoff de sempre).
   *
   * ⚖️ SESSÃO INVÁLIDA (o servidor reiniciou e não conhece mais o `Mcp-Session-Id`: 404, "Session not found"): reconecta
   * na hora e REPETE UMA VEZ. A requisição recusada por sessão não foi processada — repetir não executa nada duas vezes.
   * Qualquer outro erro não se repete (uma ferramenta pode ter rodado antes da resposta se perder).
   */
  private async withSession<T>(client: Client, operation: (client: Client) => Promise<T>): Promise<T> {
    try {
      return await operation(client)
    } catch (error: unknown) {
      if (isAnswered(error)) throw error
      if (isCallTimeout(error)) {
        // Sem esperar: quem chamou recebe o tempo esgotado agora; o `ping` derruba sozinho quem não responde.
        void this.check({ reconnect: false }).catch(() => undefined)
        throw error
      }
      await this.markDisconnected(reasonOf(error), client)
      if (!isSessionGone(error) || !(await this.connect()) || !this.client) throw error
      const fresh = this.client
      try {
        return await operation(fresh)
      } catch (again: unknown) {
        await this.markDisconnected(reasonOf(again), fresh)
        throw again
      }
    }
  }

  /**
   * ⚖️ O MONITOR (ver `McpRegistry.startMonitor`): de pé, um `ping` do protocolo; sem resposta, cai e tenta reconectar NA
   * HORA (o servidor que só reiniciou volta no mesmo ciclo). Fora do ar, tenta de novo ignorando o backoff — a cadência
   * do monitor já é a espera. `reconnect: false` (instância de processo): só confere; quem decide relançar é o registro.
   */
  async check(options: { reconnect?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
    this.checking ??= this.runCheck(options.reconnect ?? true, options.timeoutMs ?? PING_TIMEOUT_MS).finally(() => {
      this.checking = undefined
    })
    return this.checking
  }

  private async runCheck(reconnect: boolean, timeoutMs: number): Promise<boolean> {
    if (this.inFlight) return this.inFlight
    const client = this.client
    if (this.connected && client) {
      try {
        await client.ping({ timeout: timeoutMs })
        return true
      } catch (error: unknown) {
        await this.markDisconnected(reasonOf(error), client)
      }
    }
    if (!reconnect) return false
    const back = await this.attempt()
    if (!back) this.summarize()
    return back
  }

  /** O resumo de quem segue fora: um a cada `DOWN_SUMMARY_MS`, nunca a cada tentativa. */
  private summarize(): void {
    if (this.downSince === undefined || this.now() - this.lastSummaryAt < DOWN_SUMMARY_MS) return
    this.lastSummaryAt = this.now()
    console.warn(`[mcp] ${this.name} segue fora há ${duration(this.now() - this.downSince)}: ${this.lastError ?? 'sem resposta'}`)
  }

  /** O nome no log: o id do servidor, ou o endereço. */
  private get name(): string {
    return this.options.label ?? this.serverUrl
  }

  async close(): Promise<void> {
    this.connected = false
    this.nextAttemptAt = 0
    this.failures = 0
    await this.disposeClient()
  }

  /** Uma tentativa por vez: chamadas concorrentes compartilham o mesmo handshake. */
  private attempt(): Promise<boolean> {
    this.inFlight ??= this.handshake().finally(() => {
      this.inFlight = undefined
    })

    return this.inFlight
  }

  /**
   * Tenta o StreamableHTTP, que é o transporte atual, e cai para SSE, que muitos servers
   * ainda expõem.
   */
  private async handshake(): Promise<boolean> {
    const url = new URL(this.serverUrl)

    /**
     * `fetch` próprio para carregar a credencial DE QUEM CHAMOU em cada requisição.
     *
     * ⚖️ POR QUE AQUI, e não nos headers do transporte. O transporte é criado uma vez, na conexão,
     * e seus headers valem para sempre — o que daria uma credencial só para todos os usuários,
     * exatamente o que este desenho existe para eliminar. Um cliente MCP por pessoa seria a outra
     * saída, ao custo de uma conexão por pessoa.
     *
     * ⚠️ Sem credencial no escopo, a requisição vai SEM header: o MCP então cai no que estiver
     * configurado no ambiente dele. É isso que mantém o `curl` de diagnóstico funcionando.
     */
    const fetchWithCredential = this.credentialFetch()
    const transport = this.options.transport ?? 'auto'
    const stdio = this.options.stdio
    const makers = stdio
      ? [() => this.stdioTransport(stdio)]
      : [
          ...(transport === 'sse' ? [] : [() => new StreamableHTTPClientTransport(url, { fetch: fetchWithCredential })]),
          ...(transport === 'http' ? [] : [() => new SSEClientTransport(url, { fetch: fetchWithCredential })]),
        ]

    for (const makeTransport of makers) {
      const transport = makeTransport()

      try {
        const client = this.createClient()
        await client.connect(transport)

        await this.disposeClient()
        this.client = client
        this.connected = true
        this.failures = 0
        this.nextAttemptAt = 0
        this.generation += 1
        this.watch(client, transport)

        this.lastError = undefined
        this.cameBack()
        return true
      } catch (error: unknown) {
        this.lastError = withoutRemoteBody(toMessage(error)) + (this.stderrTail ? ` — ${this.stderrTail}` : '')
        // Transporte que falhou continua segurando timer de reconexão e socket. Sem fechar,
        // cada tentativa do backoff vaza um handle — e o backoff tenta para sempre.
        await transport.close().catch(() => undefined)
        continue
      }
    }

    this.scheduleRetry()
    return false
  }

  /**
   * ⚖️ O STDERR DO PROCESSO VAI PARA O ERRO: um MCP local que não sobe (pacote sem navegador, flag errada)
   * só explica o porquê no stderr. Guarda o fim dele, e só isso — lido sempre, para o pipe não encher.
   */
  private stdioTransport(stdio: NonNullable<IMcpClientOptions['stdio']>): StdioClientTransport {
    this.stderrTail = ''
    const transport = new StdioClientTransport({ command: stdio.command, args: stdio.args, env: stdio.env, ...(stdio.cwd ? { cwd: stdio.cwd } : {}), stderr: 'pipe' })
    transport.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL).trim()
    })
    return transport
  }

  /**
   * O `fetch` com a credencial DESTE servidor:
   * - `caller`: a de quem chamou, pelo escopo da chamada (ver `CallerTokenScope`);
   * - `header`: o segredo fixo, lido na hora;
   * - `oauth`: o token da pessoa deste cliente (ver `McpOAuth`), lido e renovado na hora;
   * - `none`: nada.
   */
  private credentialFetch(): typeof fetch {
    const auth = this.options.auth ?? 'caller'
    const fixed = this.options.fixedHeaders
    // Os cabeçalhos da chamada (`callHeaders`): a identidade só vai a quem a recebe; o anúncio de download, só ao MCP marcado.
    const plain: typeof fetch = this.tokenScope.wrapIdentity(this.baseFetch)
    const base: typeof fetch = fixed
      ? (input, init) => {
          const extra = fixed()
          if (!extra) return plain(input, init)
          const headers = new Headers(init?.headers)
          for (const [name, value] of Object.entries(extra)) headers.set(name, value)
          return plain(input, { ...init, headers })
        }
      : plain
    if (auth === 'caller') return this.tokenScope.wrap(base, this.options.callerHeader)
    if (auth === 'none') return base
    if (auth === 'oauth')
      return async (input, init) => {
        const token = await this.options.bearer?.()
        if (!token) return base(input, init)
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${token}`)
        return base(input, { ...init, headers })
      }

    return (input, init) => {
      const header = this.options.header?.()
      if (!header) return base(input, init)
      const headers = new Headers(init?.headers)
      headers.set(header.name, header.value)
      return base(input, { ...init, headers })
    }
  }

  /**
   * ⚖️ A QUEDA NA HORA: o transporte avisa. `onclose` (o processo do stdio morreu, o SSE fechou) derruba já; o `onerror`
   * do Streamable HTTP também dispara por coisa passageira (o stream GET que reconecta sozinho), então ali confere com um
   * `ping` antes. Só a conexão de agora conta: o fechamento de uma já descartada não derruba a nova.
   */
  private watch(client: Client, transport: unknown): void {
    const confirmFirst = transport instanceof StreamableHTTPClientTransport
    client.onclose = () => {
      if (this.client === client) void this.markDisconnected('conexão encerrada', client)
    }
    client.onerror = (error: unknown) => {
      if (this.client !== client) return
      if (confirmFirst) void this.check()
      else void this.markDisconnected(reasonOf(error), client)
    }
  }

  /** `stale`: a conexão que falhou — se já foi trocada por outra (uma reconexão no meio), nada a derrubar. */
  private async markDisconnected(reason?: string, stale?: Client): Promise<void> {
    if (stale && this.client !== stale) return
    this.connected = false
    if (reason) this.lastError = withoutRemoteBody(reason)
    await this.disposeClient()
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    this.failures += 1
    const delay = Math.min(BASE_RETRY_MS * 2 ** (this.failures - 1), MAX_RETRY_MS)
    this.nextAttemptAt = this.now() + delay
    this.wentDown()
  }

  /** ⚖️ LOG SÓ NA TRANSIÇÃO: a primeira falha depois de estar de pé (ou a do boot). As tentativas seguintes ficam quietas. */
  private wentDown(): void {
    if (this.downSince !== undefined) return
    this.downSince = this.now()
    this.lastSummaryAt = this.now()
    const reason = this.lastError ?? 'sem resposta'
    console.warn(`[mcp] ${this.name} ${this.generation ? 'caiu' : 'fora do ar'}: ${reason}`)
    this.options.onChange?.({ up: false, reason })
  }

  private cameBack(): void {
    if (this.downSince === undefined) {
      console.log(`[mcp] Conectado em ${this.serverUrl}`)
      return
    }
    const downtimeMs = this.now() - this.downSince
    this.downSince = undefined
    console.log(`[mcp] ${this.name} voltou após ${duration(downtimeMs)}`)
    this.options.onChange?.({ up: true, downtimeMs })
  }

  private async disposeClient(): Promise<void> {
    const stale = this.client
    this.client = undefined
    if (stale) await stale.close().catch(() => undefined)
  }
}

/** O prazo de um download por link (o link mesmo vale poucos minutos). */
export const REMOTE_FILE_TIMEOUT_MS = 60_000

/**
 * ⛔ Baixa UM arquivo pelo link temporário que o MCP entregou: só https, SEM seguir redirecionamento, no máximo `maxBytes`
 * (o tamanho declarado; um byte a mais e para), com prazo. A recusa diz o status ou o código do erro — NUNCA a URL nem a
 * mensagem crua (que poderia citá-la). A conexão passa pela política de saída SEM `allowPrivate`: o endereço
 * RESOLVIDO no momento de conectar não pode ser loopback, rede local, link-local nem metadado (a lista de exceções não vale).
 */
export function downloadLink(
  fetcher: typeof fetch = guardedFetch(egressPolicy({ allowPrivate: false, listed: () => false })),
  timeoutMs = REMOTE_FILE_TIMEOUT_MS,
): TRemoteFileFetch {
  return async (url, maxBytes) => {
    try {
      if (new URL(url).protocol !== 'https:') return { error: 'the link is not https' }
      const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined)
        return { error: `the link answered ${response.status}` }
      }
      const declared = Number(response.headers.get('content-length'))
      if (response.headers.has('content-length') && Number.isFinite(declared) && declared > maxBytes) {
        await response.body.cancel().catch(() => undefined)
        return { error: `the file is larger than declared (${declared} bytes)` }
      }
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.length
        if (total > maxBytes) return { error: 'the file is larger than declared' }
        chunks.push(Buffer.from(chunk))
      }
      return { data: Buffer.concat(chunks) }
    } catch (error: unknown) {
      const said = error instanceof Error ? error.message : ''
      // As recusas da política de saída citam o host e o endereço: o motivo que sai é genérico.
      if (said.startsWith('redirecionamento recusado')) return { error: 'the link redirected and redirects are not followed' }
      if (/aponta para|não resolveu|protocolo não suportado/.test(said)) return { error: 'the link address is not allowed (not a public https address)' }
      const code = (error as { cause?: { code?: unknown } })?.cause?.code
      return { error: `download failed (${typeof code === 'string' ? code : error instanceof Error ? error.name : 'error'})` }
    }
  }
}

function toSchema(inputSchema: unknown): IToolSchema {
  const schema = (inputSchema ?? {}) as Partial<IToolSchema>
  return {
    type: 'object',
    properties: schema.properties ?? {},
    required: schema.required ?? [],
    additionalProperties: false,
  }
}

function readText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => {
      return typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
    })
    .map((block) => block.text)
    .join('\n')
}

/**
 * O servidor não conhece mais a sessão (reiniciou): o 404 do Streamable HTTP, ou o texto que os servidores dão (o SDK
 * responde 400 "No valid session ID provided").
 */
/**
 * ⚖️ A CHAMADA QUE DEMOROU NÃO É SERVIDOR CAÍDO. Antes, todo erro fechava a conexão: o roteiro de navegador que passava dos
 * 60 s do SDK do MCP matava o Playwright da conversa, com as abas e o login (27/12, na .4: 4 vezes em 4 h, no Zeus e no
 * Argos, e a chamada seguinte recebia "Connection closed"). Agora o tempo esgotado só pede um `ping`: quem responde fica.
 * Sinal de falha: `[mcp] playwright caiu: MCP error -32001: Request timed out` no log com o navegador ainda de pé.
 */
function isCallTimeout(error: unknown): boolean {
  return error instanceof McpError && error.code === ErrorCode.RequestTimeout
}

/** O servidor RESPONDEU que o pedido está errado (argumento, ferramenta): está de pé, e a conexão é de todos. */
function isAnswered(error: unknown): boolean {
  return error instanceof McpError && (error.code === ErrorCode.InvalidParams || error.code === ErrorCode.MethodNotFound) && !isSessionGone(error)
}

export function isSessionGone(error: unknown): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) return true
  return /session not found|no valid session|invalid session|unknown session/i.test(toMessage(error))
}

function reasonOf(error: unknown): string {
  return toMessage(error) || 'erro sem mensagem'
}

/** `42s`, `3min`, `1h05` — para o log. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}min`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * ⛔ O erro do SDK traz o CORPO da resposta remota (`Error POSTing to endpoint: <corpo>`). Com uma URL
 * interna cadastrada, isso virava leitura de qualquer serviço da rede pela tela. Fica só o começo, curto.
 */
export function withoutRemoteBody(message: string): string {
  const cut = message.replace(/(Error [A-Z]+ing to endpoint)[^:]*:[\s\S]*$/, '$1 (remote body omitted)')
  return cut.length > 200 ? `${cut.slice(0, 200)}…` : cut
}
