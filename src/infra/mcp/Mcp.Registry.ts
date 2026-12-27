import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { caller } from './Caller.Identity'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { IMcpServerConfig, isLaunchedMcp, mcpAsksProject, mcpFixedVars, mcpSecretKey, mcpServerKey, mcpServesProject, mcpVarNames } from '@domain/models/McpServer.Model'
import { PROJECT_METADATA_KEY } from '@domain/Session.Metadata'
import { BrowserProfileBusyError, BrowserProfiles, browserProfiles } from './BrowserProfiles.Service'
import { containerArgs, instanceName, openEgress } from '@infra/sandbox/Docker.Sandbox'
import { browserEgressProxy, releaseBrowserEgress } from '@infra/permissions/Network.Gate'
import { resolveAllowedHosts } from '@infra/sandbox/Egress.Proxy'
import { ICredentialSource } from '@domain/ports/CredentialStore.Port'
import { IMcpServerRepository } from '@domain/ports/McpServerRepository.Port'
import { IToolDefinition } from '@infra/tools/Tool.Types'
import { INSTALL_PASSTHROUGH, isWritable, projectWorkspacePath } from '@infra/adapters/support/Subscription.Workspace'
import { installDir, resolveCommand } from './Mcp.Install'
import { IMcpClientOptions, IMcpStateChange, McpServerClient, TURN_WAKE_MS } from './McpServer.Client'
import {
  argsForEgress,
  argsForEndpoint,
  browserFlags,
  argsForOutputDir,
  chromiumExecutable,
  isPlaywrightMcp,
  LiveBrowser,
  liveBrowserEnabled,
  liveBrowsers,
  systemChromium,
  takesExternalBrowser,
} from './LiveBrowser.Adapter'
import type { IBrowserLaunch } from './PersonBrowsers.Service'
import { cercoLauncher } from '@infra/sandbox/Cerco.Launcher'
import { freeLoopbackPort, cercoBrowserFailure, cercoBrowserScript } from './Cerco.Browser'

export interface IMcpServerStatus {
  /** A chave (`mcpServerKey`). */
  key: string
  id: string
  projectId?: string
  name: string
  enabled: boolean
  connected: boolean
  lastError?: string
  /** Só em contêiner e processo: quantas instâncias (conversas) estão de pé agora. */
  instances?: number
}

/** O que o lançador devolve: o cliente, a limpeza e, no do cerco, a ligação da tela no CDP depois de conectado (falso: não respondeu). */
interface ILaunched {
  client: McpServerClient
  cleanup: () => Promise<void>
  refusedBy?: string
  connected?: () => Promise<boolean>
}

interface IInstance {
  client: McpServerClient
  sessionId: string
  lastUsed: number
  /** A conversa que segurava o login guardado quando esta instância subiu recusando (ver `McpServerClient.refusal`). */
  refusedBy?: string
  close: () => Promise<void>
}

const MINUTE = 60_000
/** Quanto a tela espera o navegador do cerco responder de novo depois que a ligação com ele cai. */
const CERCO_REATTACH_MS = 10_000
/** A chave da instância única de um processo `shared`. */
const SHARED = '*'
const maxInstances = () => Number.parseInt(process.env.MCP_CONTAINER_MAX ?? '', 10) || 10
/** ⏳ Sem turno e sem uso do navegador por este tempo, o perfil guardado que a conversa segura é largado (`BROWSER_IDLE_RELEASE_MS` no teste). */
export const BROWSER_IDLE_RELEASE_MS = 15 * MINUTE
const idleBrowserMs = () => Number.parseInt(process.env.BROWSER_IDLE_RELEASE_MS ?? '', 10) || BROWSER_IDLE_RELEASE_MS
const idleMs = () => (Number.parseInt(process.env.MCP_CONTAINER_IDLE_MINUTES ?? '', 10) || 15) * MINUTE

/** A cadência padrão do monitor dos MCPs (segundos). */
export const MCP_MONITOR_DEFAULT_SECONDS = 60
/** A variável do gateway que ajusta a cadência (segundos; `0` desliga o monitor). */
export const MCP_MONITOR_SETTING = 'MCP_MONITOR_SECONDS'
/** Quantas conversas, no máximo, guardam a falha de um mesmo servidor à espera do aviso de volta. */
const OUTAGE_SESSIONS_MAX = 500

/** A cadência em vigor (ms): a da variável, se for um número ≥ 0; senão a padrão. `0`: desligado. */
export function mcpMonitorMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env[MCP_MONITOR_SETTING]
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw)
  return Math.round((Number.isFinite(value) && value >= 0 ? value : MCP_MONITOR_DEFAULT_SECONDS) * 1000)
}

/** Só o que o `docker` precisa para falar com o daemon — ⛔ nada do ambiente do gateway (chaves, `.env`). */
function dockerEnv(): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment() }
  for (const name of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  return env
}

export type TMcpClientFactory = (config: IMcpServerConfig, options: IMcpClientOptions) => McpServerClient

/** O que `launchCaged` usa de uma instância recém-lançada. */
export interface ICagedLaunch {
  client: Pick<McpServerClient, 'connect' | 'close'> & { lastError?: string }
  connected?: () => Promise<boolean>
  cleanup: () => Promise<void>
}

/**
 * 🧱 Sobe no cerco; o que não conectou, ou cujo navegador não respondeu, sai, e o MCP sobe como antes (fora, sem `run_code`).
 * ⚖️ O cerco que falhou AO MONTAR (`bwrap: …`) tenta mais uma vez, isolado, antes disso: em 27/12, na .4, uma pasta temporária de
 * `/tmp` sumiu entre a lista do cerco e a montagem dele ("Can't mkdir /tmp/tmp.X: Read-only file system"), e a conversa seguiu
 * com o navegador fora do cerco. Só esse erro: ele volta na hora; o navegador que não responde já gastou a espera dele.
 * Sinal de falha: `segue fora dele … bwrap:` no log.
 */
export async function launchCaged<T extends ICagedLaunch>(inside: () => Promise<T>, outside: () => Promise<T>, label: string): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const launched = await inside()
    if (!launched.connected || ((await launched.client.connect()) && (await launched.connected()))) return launched
    const reason = launched.client.lastError ?? ''
    await launched.client.close()
    await launched.cleanup()
    if (attempt === 1 && /\bbwrap: /.test(reason)) {
      console.warn(`[McpRegistry] ${label}: o cerco do navegador não montou; tento de novo`, reason)
      continue
    }
    console.warn(`[McpRegistry] ${label}: o navegador no cerco não respondeu; segue fora dele`, reason)
    return outside()
  }
}

/**
 * Os servidores MCP cadastrados, cada um com o SEU cliente (conexão, backoff e credencial próprios).
 *
 * ⛔ TUDO AQUI É PELA CHAVE (`mcpServerKey`), nunca pelo id solto: cliente, instâncias, segredo e pacote do `n8n` do
 * projeto A não são os do `n8n` do projeto B. Quem parte de um `mcp:<id>/…` passa por `resolve`, com o projeto do agente.
 *
 * ⚖️ O CADASTRO É LIDO NA HORA: trocar URL, transporte ou credencial pela tela recria o cliente daquele
 * servidor na próxima chamada (a impressão digital da configuração mudou); desligar o some. Sem reiniciar.
 * O segredo de `auth: header` é lido a cada requisição, então trocá-lo nem reconecta.
 */
export class McpRegistry {
  private readonly clients = new Map<string, { fingerprint: string; client: McpServerClient }>()

  /**
   * ⛔ CONTÊINER E PROCESSO: UMA INSTÂNCIA POR CONVERSA (chave `servidor + sessão`). Navegador, cookies e
   * arquivos de uma conversa nunca são vistos por outra; a instância morre por ociosidade. O processo em
   * `shared` é a exceção escolhida no cadastro: uma instância só (`servidor + *`).
   */
  private readonly instances = new Map<string, IInstance>()
  /** As ferramentas que cada servidor por conversa listou por último, por agente e projeto (ver `listed`). */
  private readonly listings = new Map<string, { definitions?: IToolDefinition[]; raw?: Array<Record<string, unknown>> }>()
  /**
   * 🧱 O contexto com que o turno listou cada servidor por conversa: a listagem já não abre o processo, e a chamada que o
   * abre pode vir sem contexto (o proxy MCP). ⛔ Sem isto, o navegador do agente subiria FORA do cerco.
   */
  private readonly contexts = new Map<string, IExecutionContext>()
  private readonly starting = new Map<string, Promise<IInstance | undefined>>()
  private sessionLookup: (sessionId: string) => { agentId: string; metadata?: Record<string, unknown> } | undefined = () => undefined
  /**
   * ⛔ Os valores que o PROJETO deu às variáveis do servidor (visíveis e secretos), para o ambiente do processo — nunca o
   * terminal do agente. `sessionId`: a conversa cuja máscara aprende os secretos. Ligado na composição; ausente, nenhum.
   */
  private projectEnv: (config: IMcpServerConfig, projectId: string | undefined, sessionId?: string) => Record<string, string> = () => ({})
  /** O token OAuth de cada pessoa (ver `McpOAuth`). Ligado na composição; ausente, `auth: oauth` não tem cliente. */
  private oauth?: { accessToken(serverKey: string, userId: string): Promise<string | undefined> }
  /** A leitura dos arquivos do agente que vão aos MCPs (ver `useLocalFiles`). Ausente = o caminho segue como veio. */
  private localFiles?: McpServerClient['localFiles']
  /** A gravação dos arquivos que os MCPs entregam por link (ver `useRemoteFiles`). Ausente = o gateway não baixa. */
  private remoteFiles?: McpServerClient['remoteFiles']
  private reaper?: NodeJS.Timeout
  private monitor?: NodeJS.Timeout
  private ticking?: Promise<void>
  /**
   * ⚖️ O AVISO DE VOLTA: as conversas que viram um servidor fora (a chave dele) e ainda não souberam que voltou. Na volta,
   * passam para `recovered` (o id que o agente conhece), que o próximo turno de cada uma leva UMA vez.
   */
  private readonly outages = new Map<string, Set<string>>()
  private readonly recovered = new Map<string, Set<string>>()
  /** A conversa precisa da instância viva mesmo sem uso (ex.: tem vigia ativa): não é fechada por ociosidade. Ligado na composição. */
  private keepAlive: (sessionId: string) => boolean = () => false

  /** Os perfis guardados do navegador (o mesmo do navegador da pessoa). Trocável no teste. */
  profiles: BrowserProfiles = browserProfiles()

  constructor(
    private readonly servers: IMcpServerRepository,
    private readonly secrets: ICredentialSource,
    private readonly make: TMcpClientFactory = (config, options) => new McpServerClient(config.url, {}, options),
    /** Headers fixos por servidor (ninguém usa na composição; fica para o teste e para quem monta à mão). */
    readonly fixedHeaders: (config: IMcpServerConfig) => Record<string, string> | undefined = () => undefined,
  ) {}

  /** Quem diz que uma conversa segura a instância aberta (ver `keepAlive`). Terminada a razão, a contagem de ociosidade recomeça dali. */
  useKeepAlive(keepAlive: (sessionId: string) => boolean): void {
    this.keepAlive = keepAlive
  }

  /** De onde vem uma conversa viva (agente e `metadata`, para `{meta:chave}` e o proxy). Ligado na composição. */
  setSessionLookup(lookup: (sessionId: string) => { agentId: string; metadata?: Record<string, unknown> } | undefined): void {
    this.sessionLookup = lookup
  }

  useProjectEnv(values: (config: IMcpServerConfig, projectId: string | undefined, sessionId?: string) => Record<string, string>): void {
    this.projectEnv = values
  }

  /** O projeto da conversa viva (o que ela carimbou), ou nenhum. */
  private projectOf(sessionId: string | undefined): string | undefined {
    const project = sessionId ? this.sessionLookup(sessionId)?.metadata?.[PROJECT_METADATA_KEY] : undefined
    return typeof project === 'string' && project ? project : undefined
  }

  /** 🔑 Os valores dos secrets de quem chama, para o `$NOME` no navegador (ver `Browser.Secrets`). Ligado na composição. */
  private secretValues?: (context: IExecutionContext | undefined) => Readonly<Record<string, string>> | undefined
  useSecretValues(values: (context: IExecutionContext | undefined) => Readonly<Record<string, string>> | undefined): void {
    this.secretValues = values
  }

  useOAuth(oauth: { accessToken(serverKey: string, userId: string): Promise<string | undefined> }): void {
    this.oauth = oauth
  }

  /**
   * ⚖️ A leitura dos arquivos do agente que vão aos MCPs (ver `LocalFile.Arguments`): todo cliente, o remoto e a instância,
   * passa a trocar o caminho marcado pelo conteúdo. Ligada na composição, com as travas das ferramentas de arquivo.
   */
  useLocalFiles(reader: McpServerClient['localFiles']): void {
    this.localFiles = reader
    for (const { client } of this.clients.values()) client.localFiles = reader
    for (const { client } of this.instances.values()) client.localFiles = reader
  }

  /**
   * ⚖️ O sentido inverso (ver `RemoteFile.Results`): o arquivo que a resposta de um MCP marcado entrega por link é baixado
   * AQUI e gravado na pasta do agente desta máquina. Ligada na composição, com as travas de escrita da própria pasta.
   */
  useRemoteFiles(writer: McpServerClient['remoteFiles']): void {
    this.remoteFiles = writer
    for (const { client } of this.clients.values()) client.remoteFiles = writer
    for (const { client } of this.instances.values()) client.remoteFiles = writer
  }

  session(sessionId: string): { agentId: string; metadata?: Record<string, unknown> } | undefined {
    return this.sessionLookup(sessionId)
  }

  /**
   * O servidor que um agente deste projeto (`undefined` = global) chama de `id`: o do projeto dele ou o global.
   * ⛔ Nunca o de outro projeto. O cadastro proíbe global e de projeto com o mesmo id; se ainda assim houver os dois,
   * vale o do projeto (nenhum dos dois vaza para fora do escopo).
   */
  resolve(id: string, projectId: string | undefined): IMcpServerConfig | undefined {
    const own = projectId ? this.servers.get(mcpServerKey({ id, projectId })) : undefined
    if (own) return own
    const global = this.servers.get(id)
    return global && mcpServesProject(global, projectId) ? global : undefined
  }

  /** Os servidores que um agente deste projeto enxerga: os globais e os do projeto dele. */
  visibleTo(projectId: string | undefined): IMcpServerConfig[] {
    return this.servers.list().filter((server) => mcpServesProject(server, projectId))
  }

  /** O cliente certo: o compartilhado (remoto) ou a instância DESTA conversa (contêiner, processo). `key`: ver `mcpServerKey`. */
  async clientFor(key: string, sessionId?: string, context?: IExecutionContext): Promise<McpServerClient | undefined> {
    const config = this.servers.get(key)
    if (!config || !isLaunchedMcp(config)) return this.client(key)
    const project = this.projectOf(sessionId)
    // ⚖️ O `shared` que pede valor ao projeto vira UM POR PROJETO: o processo de um projeto nunca roda com a chave de outro.
    const instance = config.kind === 'process' && config.process?.scope === 'shared' ? (mcpAsksProject(config) ? `${SHARED}@${project ?? ''}` : SHARED) : sessionId
    if (!config.enabled || !instance) return undefined
    const own = instance === sessionId ? (context ?? this.contexts.get(`${key}\u0000${instance}`)) : undefined
    return (await this.instance(config, instance, project, own))?.client
  }

  private async instance(config: IMcpServerConfig, sessionId: string, project?: string, context?: IExecutionContext): Promise<IInstance | undefined> {
    const key = `${mcpServerKey(config)}\u0000${sessionId}`
    const current = this.instances.get(key)
    // ⚖️ PROCESSO MORTO (o stdio fechou, o `ping` do monitor não voltou): a instância sai e uma nova sobe agora.
    if (current && !current.client.isConnected()) {
      console.warn(`[mcp] ${mcpServerKey(config)}: instância parada; relançando`)
      await current.close().catch(() => undefined)
    } else if (current?.refusedBy && !this.profiles.heldBy(current.refusedBy)) {
      // Quem segurava o login guardado largou: esta instância, que recusava, sobe de novo com o perfil.
      await current.close().catch(() => undefined)
    } else if (current) {
      current.lastUsed = Date.now()
      return current
    }
    const pending = this.starting.get(key)
    if (pending) return pending

    const start = this.startInstance(config, sessionId, key, project, context).finally(() => this.starting.delete(key))
    this.starting.set(key, start)
    return start
  }

  private async startInstance(config: IMcpServerConfig, sessionId: string, key: string, project?: string, context?: IExecutionContext): Promise<IInstance | undefined> {
    if (!sessionId.startsWith(SHARED)) await this.makeRoom(key, sessionId)
    // As fixas por baixo, as do projeto por cima. A conversa (não a instância compartilhada nem o teste) aprende os secretos.
    const conversation = sessionId.startsWith(SHARED) || sessionId.startsWith('probe:') ? undefined : sessionId
    const vars = { ...mcpFixedVars(config), ...this.projectEnv(config, project, conversation) }
    const launch = (inside?: IExecutionContext) =>
      config.kind === 'process' ? this.launchProcess(config, sessionId, vars, project, inside) : this.launchContainer(config, sessionId, vars)
    const launched = await launchCaged(
      () => launch(context),
      () => launch(undefined),
      mcpServerKey(config),
    )
    const { client, cleanup, refusedBy } = launched
    if (!client.isConnected() && !(await client.connect())) {
      await client.close()
      await cleanup()
      throw new Error(client.lastError ?? `could not start the ${mcpServerKey(config)} MCP`)
    }

    client.localFiles = this.localFiles
    client.remoteFiles = this.remoteFiles
    client.localFilesAllowed = () => this.servers.get(mcpServerKey(config))?.localFiles === true
    const entry: IInstance = {
      client,
      sessionId,
      lastUsed: Date.now(),
      refusedBy,
      close: async () => {
        this.instances.delete(key)
        await client.close()
        await cleanup()
      },
    }
    this.instances.set(key, entry)
    this.startReaper()
    this.cameBack(mcpServerKey(config))
    return entry
  }

  /**
   * ⚖️ O teto conta só as instâncias de conversa (as compartilhadas são uma por servidor). Cheio, sai a parada há mais
   * tempo — nunca a de turno rodando, de tela aberta ou de vigia ativa. ⛔ Em 26/12 o teto só recusava: navegadores
   * parados seguravam as vagas, e as conversas novas do Zeus nasciam com o Playwright ligado e zero ferramentas.
   */
  private async makeRoom(own: string, ownSession: string): Promise<void> {
    const ofConversation = (key: string) => key !== own && !(key.split('\u0000')[1] ?? '').startsWith(SHARED)
    const others = () => new Set([...this.instances.keys(), ...this.starting.keys()].filter(ofConversation)).size
    while (others() >= maxInstances()) {
      const idle = [...this.instances.entries()]
        .filter(([key, entry]) => ofConversation(key) && entry.sessionId !== ownSession && !this.busy(entry.sessionId))
        .map(([, entry]) => ({ entry, at: Math.max(entry.lastUsed, liveBrowsers().get(entry.sessionId)?.touchedAt ?? 0) }))
        .sort((a, b) => a.at - b.at)[0]
      if (!idle) throw new Error(`too many MCP instances running (MCP_CONTAINER_MAX=${maxInstances()}), all in use; try again later`)
      await idle.entry.close().catch(() => undefined)
    }
  }

  /** A conversa usa as instâncias dela agora: turno rodando, a pessoa na tela do navegador, ou uma vigia que depende dele. */
  private busy(sessionId: string): boolean {
    return this.profiles.isRunning(sessionId) || (liveBrowsers().get(sessionId)?.watchers ?? 0) > 0 || this.safeKeepAlive(sessionId)
  }

  private async launchContainer(config: IMcpServerConfig, sessionId: string, vars: Record<string, string>): Promise<ILaunched> {
    const container = config.container!
    const serverKey = mcpServerKey(config)
    const instance = instanceName()
    const egress =
      container.network === 'allowlist' ? await openEgress(serverKey, instance, resolveAllowedHosts(container.allowedHosts, this.sessionLookup(sessionId)?.metadata)) : undefined

    const env = dockerEnv()
    const names = mcpVarNames(config).filter((name) => vars[name] !== undefined)
    for (const name of names) env[name] = vars[name]
    const args = containerArgs({
      image: container.image,
      args: container.args,
      writable: container.writable,
      memoryMb: container.memoryMb,
      cpus: container.cpus,
      envNames: names,
      network: egress ? { mode: 'allowlist', name: egress.name, proxyUrl: egress.proxyUrl } : { mode: 'none' },
      serverId: serverKey,
      instance,
    })
    const client = new McpServerClient(`container://${serverKey}`, {}, { auth: 'none', label: serverKey, stdio: { command: 'docker', args, env } })
    return { client, cleanup: async () => void (await egress?.close()) }
  }

  /**
   * ⚖️ PROCESSO DO GATEWAY, SEM TRAVA: quem cadastrou escolheu o alcance. ⛔ Só o ambiente: o básico
   * (`PATH`, `HOME`…) e as variáveis declaradas — o `.env` do gateway (chaves de API, segredo do JWT) não vai.
   * Por conversa, uma pasta de trabalho vazia, apagada junto com a instância; em `shared`, a do servidor.
   */
  private async launchProcess(config: IMcpServerConfig, sessionId: string, vars: Record<string, string>, project?: string, context?: IExecutionContext): Promise<ILaunched> {
    const proc = config.process!
    const serverKey = mcpServerKey(config)
    const command = resolveCommand(serverKey, proc)
    const env: Record<string, string> = { ...getDefaultEnvironment() }
    // Onde os gerenciadores instalam (o PVC): um `npx` dentro do MCP acha o que o `npm i -g` deixou.
    for (const name of INSTALL_PASSTHROUGH) if (process.env[name]) env[name] = process.env[name] as string
    for (const name of mcpVarNames(config)) if (vars[name] !== undefined) env[name] = vars[name]
    const shared = sessionId.startsWith(SHARED)
    // 📸 O Playwright MCP de um projeto grava no `.tmp` do projeto (o `$TMPDIR` dos comandos), legível pelo agente.
    const output = !shared && project && isPlaywrightMcp(proc.package) ? join(projectWorkspacePath(project), '.tmp') : undefined
    // O compartilhado por projeto trabalha na pasta do projeto: os arquivos de um não aparecem para o outro. O por
    // conversa tem a pasta temporária dele (HOME sem gravação, perfil do navegador), apagada no fim.
    const scratch = shared ? join(installDir(serverKey), 'work', ...(sessionId === SHARED ? [] : [project || '_'])) : mkdtempSync(join(tmpdir(), `gw-mcp-${serverKey}-`))
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    // ⚠️ O nome relativo do `browser_take_screenshot` (`./x.png`) resolve contra o CWD do processo, não o `--output-dir`:
    // no temporário a captura sumia (fora do alcance do agente e apagada no fim). Com projeto, o cwd é o `.tmp` dele.
    if (output) mkdirSync(output, { recursive: true, mode: 0o700 })
    const cwd = output ?? scratch
    // ⚠️ No pod o HOME é só leitura (`readOnlyRootFilesystem`), e MCP grava nele (o Playwright, em `~/.cache`).
    // Sem HOME gravável, o processo ganha um próprio: a pasta temporária dele (nunca o `.tmp` do projeto).
    if (!isWritable(env.HOME)) env.HOME = scratch
    // 🧱 O MCP e o Chromium dele NO CERCO do agente da conversa (o `browser_run_code` volta, com o alcance do terminal dele).
    // Sem cerco (sem projeto, sem o terminal cercado, falhou ao montar): como antes, fora, e o `run_code` segue bloqueado.
    if (!shared && output && context) {
      const inside = await this.launchInCerco(config, sessionId, command, output, scratch, vars, context).catch((error: unknown) => {
        console.warn(`[McpRegistry] ${serverKey}: no cerco do agente não subiu; segue fora dele:`, error instanceof Error ? error.message : error)
        return undefined
      })
      if (inside) return inside
    }
    const opened = shared ? undefined : await this.openLiveBrowser(config, sessionId, scratch, env)
    const browser = opened && 'browser' in opened ? opened.browser : undefined
    let args = browser ? argsForEndpoint(proc.args, browser.endpoint) : proc.args
    // 🌐 O navegador do próprio MCP (sem o do gateway) também passa pelo portão de rede.
    if (!browser && isPlaywrightMcp(proc.package) && !(opened && 'refusal' in opened)) args = argsForEgress(args, await browserEgressProxy(sessionId))
    // Sem projeto, como estava.
    if (output) args = argsForOutputDir(args, output)
    const client = new McpServerClient(`process://${serverKey}`, {}, { auth: 'none', label: serverKey, stdio: { command, args, env, cwd } })
    // 🌐 O login guardado está com outra conversa: as ferramentas seguem listadas, mas cada chamada devolve o motivo ao agente.
    if (opened && 'refusal' in opened) client.refusal = opened.refusal
    if (isPlaywrightMcp(proc.package) && this.secretValues) client.secretValues = this.secretValues
    return {
      client,
      refusedBy: opened && 'refusal' in opened ? opened.holder : undefined,
      cleanup: async () => {
        await this.dropBrowser(sessionId, opened && 'browser' in opened ? opened : undefined)
        // ⛔ Só a temporária: o `.tmp` do projeto (o cwd do Playwright) fica, com as capturas.
        if (!shared) rmSync(scratch, { recursive: true, force: true })
      },
    }
  }

  /**
   * 🧱 O Playwright MCP e o Chromium dele no CERCO do agente da conversa: um comando só (o Chromium em segundo plano, o MCP
   * na frente, falando MCP pelo stdio), com as regras do terminal do agente. O CDP ouve no loopback do cerco e se publica
   * no host (Linux) para a tela; a rede do navegador vai ao portão do navegador da conversa, como antes. ⛔ O `run_code`
   * só volta aqui: o código roda com o alcance do agente, nunca com o do gateway. `undefined`: não se aplica (segue fora).
   */
  private async launchInCerco(
    config: IMcpServerConfig,
    sessionId: string,
    command: string,
    output: string,
    scratch: string,
    vars: Record<string, string>,
    context: IExecutionContext,
  ): Promise<ILaunched | undefined> {
    const proc = config.process!
    const launcher = cercoLauncher()
    const serverKey = mcpServerKey(config)
    // ⚖️ Só no Linux: no Mac o seatbelt do cerco não deixa o Chromium criar a pasta do socket dele (fica como antes, fora).
    if (process.platform !== 'linux' || !launcher || !liveBrowserEnabled() || !isPlaywrightMcp(proc.package) || takesExternalBrowser(proc.args) || sessionId.startsWith('probe:'))
      return undefined
    // 🙋 A pessoa já abriu o navegador desta conversa pela tela (fora do cerco): o MCP o adota, como antes, sem `run_code`.
    if (liveBrowsers().get(sessionId)) return undefined
    const executable = chromiumExecutable(installDir(serverKey), { ...getDefaultEnvironment(), ...process.env } as Record<string, string>)
    if (!executable) return undefined
    // ⚠️ Sem login guardado, o perfil é o da pasta temporária DESTA instância: no `.tmp` do projeto, os agentes do projeto
    // dividiam um perfil só, e o segundo Chromium morria na trava do primeiro.
    const profile = await this.profiles.acquireReclaiming(sessionId, join(scratch, '.browser'))
    let released = false
    const releaseProfile = () => {
      if (released) return
      released = true
      profile.release()
    }
    try {
      mkdirSync(profile.userDataDir, { recursive: true, mode: 0o700 })
      const port = await freeLoopbackPort()
      const egress = await browserEgressProxy(sessionId)
      const gatePort = Number(new URL(egress).port)
      const endpoint = `http://127.0.0.1:${port}`
      // ⚠️ `--no-sandbox`: o sandbox do Chromium não sobe dentro do cerco (namespaces aninhados); o cerco é o sandbox.
      const flags = browserFlags({ executable, userDataDir: profile.userDataDir, proxyServer: egress, port, noSandbox: true, extra: ['--disable-dev-shm-usage'] })
      const mcp = argsForOutputDir(argsForEndpoint(proc.args, endpoint), output)
      const script = cercoBrowserScript({ executable, flags, profileDir: profile.userDataDir, tmpDir: scratch, node: process.execPath, command, args: mcp })
      const launch = await launcher({
        command: script,
        context,
        readable: [installDir(serverKey), chromiumRoot(executable)],
        writable: [profile.userDataDir, output, scratch],
        listen: [port],
        reach: [gatePort],
      })
      if ('refusal' in launch) {
        console.warn(`[McpRegistry] ${serverKey}: o cerco recusou o navegador: ${launch.refusal}`)
        releaseProfile()
        return undefined
      }
      const env: Record<string, string> = { ...launch.env }
      for (const name of mcpVarNames(config)) if (vars[name] !== undefined) env[name] = vars[name]
      const client = new McpServerClient(
        `process://${serverKey}`,
        {},
        { auth: 'none', label: serverKey, stdio: { command: launch.shell, args: ['-c', launch.line], env, cwd: output } },
      )
      client.codeAllowed = true
      if (this.secretValues) client.secretValues = this.secretValues
      let browser: LiveBrowser | undefined
      let ended = false
      // 👁️ A tela liga no CDP publicado. ⚠️ A ligação pode cair com o navegador de pé (conexão fechada no caminho): sem religar,
      // a tela mostrava "Abrir navegador" e o estado "com rede" deixava de valer para as páginas novas.
      const attach = async (timeoutMs?: number): Promise<void> => {
        const next = await LiveBrowser.attach(endpoint, timeoutMs, { online: true })
        if (ended) return void next.close().catch(() => undefined)
        browser = next
        next.lease()
        liveBrowsers().register(sessionId, next)
        next.onClosed(() => {
          liveBrowsers().unregister(sessionId, next)
          if (ended) return
          void attach(CERCO_REATTACH_MS).catch(() => console.warn(`[McpRegistry] ${serverKey}: a tela perdeu o navegador do cerco e ele não respondeu de novo`))
        })
      }
      return {
        client,
        // Sem resposta, o navegador do cerco não abriu: quem chama sobe o MCP fora dele.
        connected: async () => {
          try {
            await attach()
            return true
          } catch (error: unknown) {
            console.warn(
              `[McpRegistry] ${serverKey}: o navegador do cerco não respondeu:`,
              error instanceof Error ? error.message : error,
              '·',
              cercoBrowserFailure(profile.userDataDir),
            )
            return false
          }
        },
        cleanup: async () => {
          ended = true
          if (browser) {
            liveBrowsers().unregister(sessionId, browser)
            await browser.close().catch(() => undefined)
          }
          launch.release()
          releaseBrowserEgress(sessionId)
          releaseProfile()
          rmSync(scratch, { recursive: true, force: true })
        },
      }
    } catch (error: unknown) {
      releaseProfile()
      throw error
    }
  }

  /** ⛔ O MCP só fecha o navegador que ELE abriu: o da pessoa (adotado) segue com ela, e o MCP só o larga. */
  private async dropBrowser(sessionId: string, opened: { browser: LiveBrowser; launched: boolean } | undefined): Promise<void> {
    if (!opened) return
    if (opened.launched) {
      liveBrowsers().unregister(sessionId, opened.browser)
      await opened.browser.close()
    } else opened.browser.release()
  }

  /**
   * 👁️ O Playwright MCP de uma conversa usa o navegador que o GATEWAY abre (headless, CDP local), para a tela poder ver o
   * que o agente vê (`LiveBrowser`). ⚖️ Quem já aponta o MCP para outro navegador, o teste do cadastro e a falha ao abrir
   * seguem como antes: o MCP abre o dele.
   */
  private async openLiveBrowser(
    config: IMcpServerConfig,
    sessionId: string,
    cwd: string,
    env: Record<string, string>,
  ): Promise<{ browser: LiveBrowser; launched: boolean } | { refusal: string; holder: string } | undefined> {
    const proc = config.process!
    if (!liveBrowserEnabled() || !isPlaywrightMcp(proc.package) || takesExternalBrowser(proc.args) || sessionId.startsWith('probe:')) return undefined
    // 🙋 A pessoa já abriu o navegador desta conversa (a tela): o MCP usa ESSE, com o login dela, e não abre outro.
    const adopted = liveBrowsers().get(sessionId)
    if (adopted) {
      adopted.lease()
      return { browser: adopted, launched: false }
    }
    const executable = chromiumExecutable(installDir(mcpServerKey(config)), env)
    if (!executable) return undefined
    try {
      // 🌐 O agente que guarda o login usa o perfil dele no projeto (ver `BrowserProfiles`); o resto, o temporário de sempre.
      const profile = await this.profiles.acquireReclaiming(sessionId, join(cwd, '.browser'))
      let browser: LiveBrowser
      try {
        browser = await LiveBrowser.launch({ executable, userDataDir: profile.userDataDir, noSandbox: proc.args.includes('--no-sandbox'), env, sessionId })
      } catch (error: unknown) {
        profile.release()
        throw error
      }
      browser.onClosed(() => profile.release())
      browser.lease()
      liveBrowsers().register(sessionId, browser)
      return { browser, launched: true }
    } catch (error: unknown) {
      // ⛔ Nunca uma cópia do login em uso: o MCP sobe sem navegador nosso e recusa as chamadas com o motivo.
      if (error instanceof BrowserProfileBusyError) return { refusal: error.message, holder: error.holder }
      console.warn(`[McpRegistry] live browser for ${mcpServerKey(config)} did not open; the MCP opens its own:`, error instanceof Error ? error.message : error)
      return undefined
    }
  }

  /**
   * Onde abrir o navegador que a PESSOA pede (a tela, sem o agente ter usado o Playwright): o Chromium do Playwright MCP
   * instalado e, sem ele, um do sistema. ⚖️ `noSandbox` como o MCP: a opção dele, ou rodando como root (contêiner).
   */
  browserLaunch(): IBrowserLaunch | undefined {
    const env: Record<string, string> = { ...getDefaultEnvironment() }
    for (const name of INSTALL_PASSTHROUGH) if (process.env[name]) env[name] = process.env[name] as string
    const playwright = this.servers
      .list()
      .find((config) => config.enabled && config.process && isPlaywrightMcp(config.process.package) && !takesExternalBrowser(config.process.args))
    const executable = (playwright && chromiumExecutable(installDir(mcpServerKey(playwright)), env)) || systemChromium(process.env)
    if (!executable) return undefined
    if (!isWritable(env.HOME)) delete env.HOME
    return { executable, noSandbox: !!playwright?.process?.args.includes('--no-sandbox') || process.getuid?.() === 0, env }
  }

  /**
   * 🌐 Fecha o navegador desta conversa (o do MCP e o da pessoa) e larga o perfil guardado: o próximo uso abre no perfil
   * escolhido agora. As instâncias do Playwright dela saem (a próxima chamada relança); as demais ficam.
   */
  async closeBrowserOf(sessionId: string): Promise<void> {
    const victims = [...this.instances.entries()].filter(([key, entry]) => {
      if (entry.sessionId !== sessionId) return false
      const config = this.servers.get(key.split('\u0000')[0] ?? '')
      return !!config?.process && isPlaywrightMcp(config.process.package)
    })
    await Promise.all(victims.map(([, entry]) => entry.close().catch(() => undefined)))
    // O navegador adotado da pessoa só é solto pelo MCP: fecha aqui (nada o usa mais).
    await liveBrowsers().get(sessionId)?.close()
  }

  /**
   * ⚖️ Larga o navegador de uma conversa PARADA. Devolve o motivo de NÃO largar (tela aberta nele, vigia ativa que depende
   * dele) ou `undefined` ao largar. Quem chama já conferiu que não há turno rodando. O próximo uso reabre no mesmo perfil.
   */
  async releaseIdleBrowser(sessionId: string): Promise<string | undefined> {
    if ((liveBrowsers().get(sessionId)?.watchers ?? 0) > 0) return 'the open browser panel'
    if (this.safeKeepAlive(sessionId)) return 'an active watch'
    await this.closeBrowserOf(sessionId)
    return undefined
  }

  /**
   * ⏳ O perfil guardado que a conversa parada segura sai sozinho: sem turno, sem tela aberta, sem vigia e sem uso do navegador
   * por `idleBrowserMs()`. Devolve quantas conversas largou.
   */
  async releaseIdleBrowsers(): Promise<number> {
    const now = Date.now()
    let released = 0
    for (const sessionId of this.profiles.heldSessions()) {
      if (this.profiles.isRunning(sessionId) || this.safeKeepAlive(sessionId)) continue
      const live = liveBrowsers().get(sessionId)
      if ((live?.watchers ?? 0) > 0) continue
      const used = [...this.instances.values()].filter((entry) => entry.sessionId === sessionId).map((entry) => entry.lastUsed)
      if (live) used.push(live.touchedAt)
      if (now - Math.max(0, ...used) < idleBrowserMs()) continue
      await this.closeBrowserOf(sessionId).catch(() => undefined)
      released++
    }
    return released
  }

  /** Encerra as instâncias ociosas (ou todas, de um servidor — `serverId` é a chave). */
  async closeInstances(filter: { serverId?: string; idleOnly?: boolean } = {}): Promise<number> {
    const now = Date.now()
    const victims = [...this.instances.entries()].filter(([key, entry]) => {
      if (filter.serverId && !key.startsWith(`${filter.serverId}\u0000`)) return false
      if (!filter.idleOnly) return true
      // ⏳ Com razão para ficar (vigia ativa): conta como em uso agora; a ociosidade só corre depois que ela acaba.
      if (this.safeKeepAlive(entry.sessionId)) {
        entry.lastUsed = now
        return false
      }
      return now - entry.lastUsed > idleMs()
    })
    await Promise.all(victims.map(([, entry]) => entry.close()))
    return victims.length
  }

  /**
   * ⚖️ O MONITOR: a cada `MCP_MONITOR_SECONDS` (padrão 60 s), confere cada MCP ligado que o gateway mantém aberto — o
   * remoto compartilhado com um `ping` (e reconecta sozinho se não responder) e cada instância viva de processo/contêiner
   * (a que não responde sai, e a próxima chamada relança). Sem isto, o servidor que reiniciava (o ambiente reativo
   * reinicia a cada alteração) ficava "indisponível" até alguém usar, ou clicar em conectar.
   * ⛔ O `caller` (o MCP do próprio gateway) fica de fora: sem a credencial de quem conversa, o `ping` seria recusado e
   * pareceria queda.
   */
  startMonitor(intervalMs = mcpMonitorMs()): void {
    if (this.monitor || intervalMs <= 0) return
    this.monitor = setInterval(() => void this.monitorTick(), intervalMs)
    this.monitor.unref()
  }

  stopMonitor(): void {
    if (this.monitor) clearInterval(this.monitor)
    this.monitor = undefined
  }

  /** Um ciclo do monitor (o teste chama direto). Dois ciclos nunca se sobrepõem. */
  monitorTick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = undefined
    })
    return this.ticking
  }

  private async runTick(): Promise<void> {
    const shared = this.servers.list().filter((config) => config.enabled && !isLaunchedMcp(config) && config.auth !== 'caller')
    const checks = shared.flatMap((config) => {
      const key = mcpServerKey(config)
      // OAuth: o cliente de cada pessoa que já existe (o monitor não tem pessoa para criar um).
      const clients = config.auth === 'oauth' ? [...this.clients].filter(([slot]) => slot.startsWith(`${key}\u0000`)).map(([, entry]) => entry.client) : [this.client(key)]
      return clients.filter((client): client is McpServerClient => !!client).map(async (client) => ((await client.check().catch(() => false)) ? this.cameBack(key) : undefined))
    })
    const instances = [...this.instances.entries()].map(async ([key, entry]) => {
      if (await entry.client.check({ reconnect: false }).catch(() => false)) return
      console.warn(`[mcp] ${key.split('\u0000')[0]}: instância não responde; sai e a próxima chamada relança`)
      await entry.close().catch(() => undefined)
    })
    await Promise.all([...checks, ...instances])
  }

  /** Uma conversa viu este servidor fora (a falha de uma ferramenta, o aviso do começo do turno): ela será avisada da volta. */
  noteOutage(key: string, sessionId: string | undefined): void {
    if (!sessionId || sessionId.startsWith('probe:')) return
    const sessions = this.outages.get(key) ?? new Set<string>()
    if (sessions.size >= OUTAGE_SESSIONS_MAX) sessions.delete(sessions.values().next().value as string)
    sessions.add(sessionId)
    this.outages.set(key, sessions)
  }

  /** Os servidores que voltaram desde que esta conversa os viu fora — UMA vez: quem leu, consumiu. Ids como o agente os conhece. */
  takeRecovered(sessionId: string): string[] {
    const ids = this.recovered.get(sessionId)
    this.recovered.delete(sessionId)
    return ids ? [...ids].sort() : []
  }

  /** O servidor está de pé: as conversas que o viram fora passam a ter o aviso de volta. */
  private cameBack(key: string): void {
    const sessions = this.outages.get(key)
    if (!sessions) return
    this.outages.delete(key)
    const id = this.servers.get(key)?.id ?? key
    for (const sessionId of sessions) {
      const ids = this.recovered.get(sessionId) ?? new Set<string>()
      ids.add(id)
      this.recovered.set(sessionId, ids)
    }
  }

  private changed(key: string, change: IMcpStateChange): void {
    if (change.up) this.cameBack(key)
  }

  private safeKeepAlive(sessionId: string): boolean {
    try {
      return this.keepAlive(sessionId)
    } catch {
      return false
    }
  }

  private startReaper(): void {
    if (this.reaper) return
    this.reaper = setInterval(() => void this.closeInstances({ idleOnly: true }).then(() => this.releaseIdleBrowsers()), MINUTE)
    this.reaper.unref()
  }

  list(): IMcpServerConfig[] {
    return this.servers.list()
  }

  /** Pela chave (`mcpServerKey`): um id solto só acha o global. */
  get(key: string): IMcpServerConfig | undefined {
    return this.servers.get(key)
  }

  /**
   * O começo de um turno: o servidor COMPARTILHADO (remoto, sem OAuth) tenta conectar agora, mesmo no backoff (ver
   * `connectWithin`). `false`: segue fora do ar. `undefined`: não se aplica (desligado, contêiner, processo, OAuth).
   */
  async wake(key: string, waitMs = TURN_WAKE_MS): Promise<boolean | undefined> {
    const config = this.servers.get(key)
    if (!config?.enabled || isLaunchedMcp(config) || config.auth === 'oauth') return undefined
    return this.client(key)?.connectWithin(waitMs)
  }

  /** O cliente de um servidor LIGADO; `undefined` se não existe ou está desligado. */
  client(key: string): McpServerClient | undefined {
    const config = this.servers.get(key)
    // Contêiner e processo não têm cliente compartilhado: sobem instâncias (`clientFor`).
    if (!config?.enabled || isLaunchedMcp(config)) {
      this.forget(key)
      return undefined
    }

    // ⛔ OAUTH: UM CLIENTE POR PESSOA. A sessão MCP aberta com o token de uma pessoa nunca atende outra; quem chama é
    // a pessoa do escopo da credencial (a da tela, ou a dona do turno). Sem pessoa, não há cliente.
    const person = config.auth === 'oauth' ? caller()?.id : undefined
    if (config.auth === 'oauth' && (!person || !this.oauth)) return undefined
    const slot = person ? `${key}\u0000${person}` : key
    const fingerprint = [
      config.url,
      config.transport,
      config.auth,
      config.headerName ?? '',
      config.identity ? 'identity' : '',
      config.localFiles ? 'local-files' : '',
      config.oauth?.clientId ?? '',
      config.oauth?.scopes ?? '',
    ].join('\u0000')
    const current = this.clients.get(slot)
    if (current?.fingerprint === fingerprint) return current.client

    if (current) void current.client.close()
    const oauth = this.oauth
    const client = this.make(config, {
      auth: config.auth,
      transport: config.transport,
      label: key,
      callerHeader: config.auth === 'caller' ? config.headerName : undefined,
      ...(config.identity ? { identity: true } : {}),
      header: () => this.header(key),
      ...(person && oauth ? { bearer: () => oauth.accessToken(key, person) } : {}),
      fixedHeaders: () => this.fixedHeaders(this.servers.get(key) ?? config),
      onChange: (change) => this.changed(key, change),
    })
    client.localFiles = this.localFiles
    client.remoteFiles = this.remoteFiles
    client.localFilesAllowed = () => this.servers.get(key)?.localFiles === true
    this.clients.set(slot, { fingerprint, client })
    return client
  }

  /** O header de `auth: header` agora, ou nada sem segredo salvo. */
  header(key: string): { name: string; value: string } | undefined {
    const config = this.servers.get(key)
    const value = this.secrets.get(mcpSecretKey(key))
    if (config?.auth !== 'header' || !value) return undefined
    return { name: config.headerName || 'Authorization', value }
  }

  /** O cliente, conectado agora (respeitando o backoff), ou `undefined`. Com `token`, conecta como quem chama (ver `ensureConnectedAs`). */
  async connected(key: string, sessionId?: string, token?: string, context?: IExecutionContext): Promise<McpServerClient | undefined> {
    const client = await this.clientFor(key, sessionId, context).catch(() => undefined)
    const auth = this.servers.get(key)?.auth
    return client && (await client.ensureConnectedAs(auth === 'caller' ? token : undefined)) ? client : undefined
  }

  /** As ferramentas do servidor. `token`: a credencial de quem pede, que um servidor `caller` exige até para listar. */
  async tools(key: string, sessionId?: string, token?: string, context?: IExecutionContext): Promise<IToolDefinition[]> {
    const caller = this.servers.get(key)?.auth === 'caller' ? token : undefined
    return this.listed(key, 'definitions', sessionId, context, async () => (await this.connected(key, sessionId, caller, context))?.listToolsAs(caller) ?? [])
  }

  /** As ferramentas como o servidor as descreve, para o proxy MCP (ver `McpServerClient.listToolsRaw`). */
  async toolsRaw(key: string, sessionId: string, token?: string): Promise<Array<Record<string, unknown>>> {
    return this.listed(key, 'raw', sessionId, undefined, async () => (await this.clientFor(key, sessionId))?.listToolsRaw(token) ?? [])
  }

  /**
   * ⚡ Listar não abre: um servidor por conversa que este agente já listou responde da lembrança, e o processo (com o
   * navegador dele) só sobe na primeira CHAMADA. Antes, todo turno de quem tinha o Playwright abria um navegador, usasse ou
   * não. Com a instância no ar, a lista vem dela e renova a lembrança; se a listagem falhar, vale a última que deu certo.
   */
  private async listed<K extends 'definitions' | 'raw', T>(
    key: string,
    form: K,
    sessionId: string | undefined,
    context: IExecutionContext | undefined,
    live: () => Promise<T[]>,
  ): Promise<T[]> {
    const config = this.servers.get(key)
    if (!config?.enabled || !sessionId || !isLaunchedMcp(config) || config.process?.scope === 'shared') return live()
    const slot = `${key}\u0000${sessionId}`
    if (context) this.rememberContext(slot, context)
    const known = JSON.stringify([key, config.updatedAt, this.sessionLookup(sessionId)?.agentId ?? context?.agentId ?? '', this.projectOf(sessionId) ?? ''])
    const last = this.listings.get(known)?.[form] as T[] | undefined
    if (last && !this.instances.has(slot)) return last
    try {
      const tools = await live()
      if (tools.length) {
        this.listings.set(known, { ...this.listings.get(known), [form]: tools })
        return tools
      }
      console.warn(`[mcp] ${key}: a listagem veio vazia${last ? '; vale a última' : ''} (${sessionId})`)
    } catch (error: unknown) {
      console.warn(`[mcp] ${key}: a listagem falhou${last ? '; vale a última' : ''} (${sessionId}):`, error instanceof Error ? error.message : error)
      if (!last) throw error
    }
    return last ?? []
  }

  private rememberContext(slot: string, context: IExecutionContext): void {
    this.contexts.delete(slot)
    this.contexts.set(slot, context)
    if (this.contexts.size > OUTAGE_SESSIONS_MAX) this.contexts.delete(this.contexts.keys().next().value as string)
  }

  /**
   * Para a tela: as ferramentas de um contêiner ou processo numa instância DESCARTÁVEL (aberta e fechada aqui). `project`:
   * de onde vêm os valores que o servidor pede ao projeto (o seletor da tela).
   */
  async probeTools(key: string, token?: string, project?: string): Promise<IToolDefinition[]> {
    const config = this.servers.get(key)
    if (!isLaunchedMcp(config)) return this.tools(key, undefined, token)
    const result = await this.test(key, token, project)
    return result.tools
  }

  /**
   * "Testar conexão": tenta AGORA, ignorando o backoff, e lista as ferramentas.
   * ⚖️ `token`: a credencial de quem está na tela. Um servidor `caller` (o MCP do próprio gateway) recusa a conexão
   * anônima — sem ela, o teste dava sempre "Error POSTing to endpoint", embora nas conversas funcionasse.
   */
  async test(key: string, token?: string, project?: string): Promise<{ ok: boolean; tools: IToolDefinition[]; message?: string }> {
    const config = this.servers.get(key)
    if (config && isLaunchedMcp(config)) {
      if (!config.enabled) return { ok: false, tools: [], message: 'server is disabled' }
      const probe = `probe:${instanceName()}`
      try {
        const entry = await this.instance(config, probe, project)
        const tools = (await entry?.client.listTools()) ?? []
        await entry?.close()
        return { ok: true, tools }
      } catch (error: unknown) {
        return { ok: false, tools: [], message: error instanceof Error ? error.message : String(error) }
      }
    }
    const client = this.client(key)
    if (!client && config?.auth === 'oauth' && config.enabled) return { ok: false, tools: [], message: 'connect your account first (Connect, on this server)' }
    if (!client) return { ok: false, tools: [], message: 'server is disabled or does not exist' }
    const caller = config?.auth === 'caller' ? token : undefined
    await client.close()
    // Sem credencial, `connect` (ignora o backoff, como o botão promete); com ela, a conexão como quem chama.
    if (!(caller ? await client.ensureConnectedAs(caller) : await client.connect())) return { ok: false, tools: [], message: client.lastError ?? 'could not connect' }
    return { ok: true, tools: await client.listToolsAs(caller) }
  }

  /** Conecta os ligados, sem bloquear quem chamou por um servidor fora do ar. */
  async connectAll(): Promise<void> {
    // Contêiner e processo não conectam no boot: a instância nasce na primeira ferramenta de cada conversa.
    await Promise.all(
      this.servers
        .list()
        .filter((config) => !isLaunchedMcp(config))
        .map((config) => this.client(mcpServerKey(config))?.connect()),
    )
  }

  status(): IMcpServerStatus[] {
    return this.servers.list().map((config) => {
      const key = mcpServerKey(config)
      const scope = { key, id: config.id, ...(config.projectId ? { projectId: config.projectId } : {}) }
      if (isLaunchedMcp(config)) {
        const instances = [...this.instances.keys()].filter((entry) => entry.startsWith(`${key}\u0000`)).length
        return { ...scope, name: config.name, enabled: config.enabled, connected: config.enabled, instances }
      }
      const client = config.enabled ? this.client(key) : undefined
      return { ...scope, name: config.name, enabled: config.enabled, connected: client?.isConnected() ?? false, ...(client?.lastError ? { lastError: client.lastError } : {}) }
    })
  }

  /** Fecha o cliente do servidor — e, no `oauth`, o de cada pessoa. `person`: só o dessa pessoa (desconectou). */
  forget(key: string, person?: string): void {
    for (const [slot, current] of this.clients) {
      const mine = person ? slot === `${key}\u0000${person}` : slot === key || slot.startsWith(`${key}\u0000`)
      if (!mine) continue
      this.clients.delete(slot)
      void current.client.close()
    }
  }
}

/** A pasta da instalação do Chromium (a revisão inteira do `ms-playwright`, ou a pasta do executável do sistema). */
function chromiumRoot(executable: string): string {
  const marker = /^(.*\/ms-playwright\/[^/]+)\//.exec(executable)
  return marker ? marker[1]! : dirname(executable)
}
