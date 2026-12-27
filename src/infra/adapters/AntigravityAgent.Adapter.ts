import { cliTerminalEnv } from '@domain/Agent.Identity'
import { sessionChoice } from '@domain/Agent.Policy'
import { errorPayload } from '@domain/Provider.Failure'
import { emptyTurnSummary, ITurnFailure } from '@domain/EmptyTurn.Policy'
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgent } from '@domain/models/Agent.Model'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { IAgentSession } from '@domain/models/AgentSession.Model'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { IMessageInput } from '@domain/models/MessageInput.Model'
import { IAgentAdapter } from '@domain/ports/AgentAdapter.Port'
import { ISessionRecord, SessionStore } from '@infra/session/Session.Store'
import { ToolCatalog } from '@infra/tools/Tool.Catalog'
import { ITurnTool, TurnGrants, turnGrants } from '@infra/tools/Turn.Grants'
import { IConnectionSource, UnavailableProviderError } from './support/Keyed.Client'
import { composeSystemPrompt, maxToolTurns } from './support/Prompt.Helper'
import { subscriptionEnv, subscriptionHome, workspaceFor } from './support/Subscription.Workspace'

type TSpawn = typeof nodeSpawn

/** O id da conversa que o `agy` devolve no `init` — é por ele que os turnos seguintes retomam. */
interface IAntigravityNative {
  conversationId?: string
}

export interface IAntigravityAgentAdapterDeps {
  store?: SessionStore
  connections?: IConnectionSource
  /** Injetável para o teste não subir o binário. */
  spawn?: TSpawn
  home?: () => string
  catalog?: ToolCatalog
  /** Onde o `agy` chama as ferramentas do gateway (`/v1/turn-tools`). Ausente = sem terminal nem arquivos. */
  turnTools?: { url: string; grants?: TurnGrants }
}

/** O binário: `ANTIGRAVITY_BIN`, ou `agy` do PATH. */
export function antigravityBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.ANTIGRAVITY_BIN?.trim() || 'agy'
}

const TURN_TIMEOUT_S = 600

/** Quantas vezes o gateway segue um turno que acabou mudo depois de uma ferramenta que falhou (ver `sendMessage`). */
export const ANTIGRAVITY_FOLLOW_UPS = 1

const SANDBOX_DENIED = 'Negado pelo sandbox:'

/** A mensagem que segue o turno mudo: o que falhou e por onde continuar. */
export function followUpMessage(failure: ITurnFailure | undefined): string | undefined {
  if (!failure) return undefined
  return `The tool failed (${`${failure.tool}: ${failure.reason}`.split('\n')[0].slice(0, 300)}). Continue with the gateway tools (${ANTIGRAVITY_TURN_TOOLS_SERVER}): the terminal is run_bash; files are read_file, write_file and edit_file. The native terminal (run_command) is off.`
}

/**
 * Os argumentos de um turno.
 *
 * ⛔ SEMPRE `--sandbox` e NUNCA `--dangerously-skip-permissions`: em modo headless, o que pede permissão é negado
 * sozinho. Verificado no `agy` 1.4.5: terminal, escrita e leitura FORA da pasta, negados; leitura DENTRO da pasta,
 * liberada — inclusive o `.env`. Por isso a pasta é sempre a vazia da conversa (ver `sendMessage`). Sem `--sandbox`, o
 * `agy` 0.65 deixou passar um `ls` "inofensivo". `--disable-slash-commands`: a mensagem de quem conversa nunca vira
 * comando do CLI.
 */
export function antigravityArgs(model: string, conversationId?: string): string[] {
  return [
    // 📥 O prompt vai pela ENTRADA PADRÃO (`--input-format stream-json`, uma linha `{"event":"user","message":{"content"}}`),
    // e não como argumento: o Linux recusa um argumento acima de 128 KiB (`MAX_ARG_STRLEN`) e o prompt de um agente com
    // rules, specs e contexto passava disso. `-p=` vazio liga o modo print; texto no `-p` com stdin o CLI recusa.
    // Verificado no `agy` 1.4.10 (o formato existe desde o 1.1.15): 172 KB de prompt, turno inteiro, sai no fim da entrada.
    '-p=',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print-timeout',
    `${TURN_TIMEOUT_S}s`,
    '--sandbox',
    '--disable-slash-commands',
    ...(model ? ['--model', model] : []),
    ...(conversationId ? ['--conversation', conversationId] : []),
  ]
}

/** A linha que leva o prompt ao `agy` pela entrada padrão (ver `antigravityArgs`). */
export function antigravityInput(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
}

/**
 * Lane `agent` do Google pela ASSINATURA, sobre o Antigravity CLI (`agy -p --output-format stream-json`).
 *
 * ⛔ HOME próprio do gateway (o login feito pela tela; nunca o `~/.gemini` da pessoa, com os MCPs e as
 * regras dela), diretório vazio por conversa, ambiente mínimo. O terminal, os arquivos, as tarefas e os MCPs do agente
 * chegam pelo GATEWAY, num plugin gravado na pasta da conversa a cada turno (ver `writeTurnToolsPlugin`).
 *
 * ⚠️ O CLI não tem flag de system prompt: as instruções do agente vão no PRIMEIRO turno, antes da
 * mensagem; a conversa retomada já as tem.
 */
export class AntigravityAgentAdapter implements IAgentAdapter {
  /** O CLI compacta o próprio contexto (ver `Compaction.Policy`). */
  readonly compactsItself = true
  private readonly store: SessionStore
  private readonly connections?: IConnectionSource
  private readonly spawn: TSpawn
  private readonly home: () => string
  private readonly catalog?: ToolCatalog
  private readonly turnTools?: { url: string; grants?: TurnGrants }

  constructor(deps: IAntigravityAgentAdapterDeps = {}) {
    this.store = deps.store ?? new SessionStore()
    this.connections = deps.connections
    this.spawn = deps.spawn ?? nodeSpawn
    this.home = deps.home ?? (() => subscriptionHome('antigravity'))
    this.catalog = deps.catalog
    this.turnTools = deps.turnTools
  }

  async createSession(agent: IAgent, input: ICreateSessionInput): Promise<IAgentSession> {
    const choice = sessionChoice(agent, input)
    const record = this.store.create({
      agentId: agent.id,
      provider: choice.provider,
      protocol: EProvider.ANTIGRAVITY,
      mode: EMode.AGENT,
      model: choice.model,
      reasoning: input.reasoning,
      language: input.language,
      tools: false,
      systemPrompt: composeSystemPrompt(agent, input),
      metadata: input.metadata,
      native: {},
    })
    return { id: record.id, provider: record.provider, mode: record.mode, createdAt: record.createdAt, metadata: record.metadata }
  }

  async *sendMessage(agent: IAgent, sessionId: string, input: IMessageInput, context: IExecutionContext): AsyncIterable<IAgentEvent> {
    const now = () => new Date()
    const record = this.store.get(sessionId)
    if (!record) {
      yield { type: 'error', sessionId, timestamp: now(), payload: { message: `Session not found: ${sessionId}` } }
      return
    }
    if (this.connections && !this.connections.connection(record.provider)) {
      yield { type: 'error', sessionId, timestamp: now(), payload: { message: new UnavailableProviderError(record.provider).message } }
      return
    }

    const native = this.nativeOf(record)
    const prompt = native.conversationId ? input.text : `${record.systemPrompt}\n\n---\n\n${input.text}`
    const abort = new AbortController()
    record.abort = abort
    yield { type: 'message.started', sessionId, timestamp: now() }
    if (input.files?.length) yield { type: 'warning', sessionId, timestamp: now(), payload: { message: 'O Antigravity não recebe anexos por aqui: eles ficaram de fora.' } }

    const home = this.home()
    // ⛔ A pasta VAZIA da conversa, nunca a do projeto: o `agy` lê tudo o que está na pasta dele, sem as permissões do
    // agente (o `.env` inclusive). O projeto chega ao Gemini só pelas ferramentas do gateway, que seguem as permissões.
    const workspace = workspaceFor(undefined, sessionId)
    const tools = await this.turnToolsOf(agent, { ...context, sessionId })
    const grants = this.turnTools?.grants ?? turnGrants()
    const grant = tools.length && this.turnTools && allowTurnTools(home) ? grants.register({ tools, context: { ...context, sessionId } }) : undefined
    if (tools.length && !grant)
      yield { type: 'warning', sessionId, timestamp: now(), payload: { message: 'As ferramentas do gateway não chegam ao Antigravity aqui: ficam de fora.' } }
    const plugin = turnToolsPluginDir(workspace)
    rmSync(plugin, { recursive: true, force: true })
    if (grant)
      writeTurnToolsPlugin(
        workspace,
        this.turnTools!.url,
        { 'X-Turn-Grant': grant },
        tools.map((tool) => tool.name),
      )
    let message = prompt
    try {
      // ⚖️ O turno que PARA logo depois de uma ferramenta negada ou com erro (o `run_command` nativo, que o sandbox do CLI
      // nega e encerra o turno) segue mais uma vez, com o motivo, em vez de acabar vazio. Teto: `ANTIGRAVITY_FOLLOW_UPS`.
      let spoke = false
      let failed: ITurnFailure | undefined
      for (let round = 0; ; round += 1) {
        const outcome: IAntigravityRound = yield* this.runOnce(agent, record, message, workspace, home, abort, context)
        if (outcome.stop) return
        spoke ||= outcome.spoke
        failed = outcome.failure ?? failed
        const followUp = round < ANTIGRAVITY_FOLLOW_UPS && native.conversationId ? followUpMessage(outcome.failure) : undefined
        if (!followUp) break
        yield {
          type: 'warning',
          sessionId,
          timestamp: now(),
          payload: { message: `O Antigravity parou logo depois de uma ferramenta que falhou: o gateway seguiu o turno com o motivo.` },
        }
        message = followUp
      }
      // ⛔ Seguiu e parou de novo sem uma palavra: o gateway fecha o turno com o que falhou (ver `emptyTurnSummary`).
      if (!spoke && failed) yield { type: 'text.delta', sessionId, timestamp: now(), payload: { text: emptyTurnSummary(failed) } }
      yield { type: 'message.completed', sessionId, timestamp: now() }
    } catch (error: unknown) {
      if (abort.signal.aborted) {
        yield { type: 'message.aborted', sessionId, timestamp: now() }
        return
      }
      yield { type: 'error', sessionId, timestamp: now(), payload: errorPayload(error) }
    } finally {
      record.abort = undefined
      if (grant) grants.release(grant)
      rmSync(plugin, { recursive: true, force: true })
    }
  }

  /** Uma rodada do `agy` (um processo, uma mensagem). `stop`: já terminou (erro, cancelamento) e não há o que completar. */
  private async *runOnce(
    agent: IAgent,
    record: ISessionRecord,
    message: string,
    workspace: string,
    home: string,
    abort: AbortController,
    context: IExecutionContext,
  ): AsyncGenerator<IAgentEvent, IAntigravityRound> {
    const sessionId = record.id
    const now = () => new Date()
    const native = this.nativeOf(record)
    const child = this.spawn(antigravityBin(), antigravityArgs(record.model, native.conversationId), {
      cwd: workspace,
      env: cliTerminalEnv(agent.env, subscriptionEnv({ HOME: home }), context),
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: abort.signal,
    })
    // Uma mensagem e o fim da entrada: o `agy` roda o turno e sai. CLI que morre antes de ler não derruba o gateway.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(antigravityInput(message))
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)))
    const exited = new Promise<number | null>((resolve) => {
      child.on('close', (code) => resolve(code))
      child.on('error', () => resolve(null))
    })

    const state: IAntigravityTurn = { native, toolSteps: new Set(), sawResult: false, turns: 0 }
    // A última ferramenta, enquanto nada veio depois dela: o que a rodada deixou pendurado.
    let last: { tool: string; error?: string } | undefined
    let denied: string | undefined
    let spoke = false
    const failure = (): ITurnFailure | undefined =>
      last ? { tool: last.tool, reason: last.error ?? (denied ? `denied by the Antigravity sandbox (${denied})` : 'did not finish') } : undefined
    try {
      for await (const line of createInterface({ input: child.stdout! })) {
        for (const event of antigravityEvents(line, sessionId, state)) {
          yield event
          if (event.type === 'error') {
            yield* closeOpenSteps(sessionId, state)
            return { stop: true }
          }
          // Só a ferramenta que FECHOU a rodada conta: com texto ou um resultado depois dela, o modelo seguiu.
          if (event.type === 'tool.started') last = { tool: event.payload.tool }
          else if (event.type === 'tool.error' && last) last.error = event.payload.message.split('\n')[0]
          else if (event.type === 'tool.result' || (event.type === 'text.delta' && event.payload.text.trim())) last = undefined
          if (event.type === 'text.delta' && event.payload.text.trim()) spoke = true
          else if (event.type === 'warning' && event.payload.message.startsWith(SANDBOX_DENIED))
            denied = event.payload.message.slice(SANDBOX_DENIED.length).trim().replace(/\.$/, '')
        }
        const limit = maxToolTurns()
        if (limit !== undefined && state.turns > limit) {
          child.kill('SIGTERM')
          yield* closeOpenSteps(sessionId, state, 'interrupted: the turn went over the step limit')
          yield { type: 'error', sessionId, timestamp: now(), payload: { message: `Antigravity passed ${limit} tool steps.` } }
          return { stop: true }
        }
      }
      // ⛔ O passo que a rodada deixou aberto (o `agy` saiu no `--print-timeout` com a ferramenta rodando) fecha AQUI, com o
      // motivo: no registro, a chamada fica com o desfecho, e o resumo do turno diz por que parou.
      // Negado pelo sandbox do CLI (o `result` lista a ação), o passo nunca fecha: o motivo é a negação.
      const reason = abort.signal.aborted ? 'interrupted: the turn was canceled' : denied ? `denied by the Antigravity sandbox (${denied})` : UNFINISHED_STEP_MESSAGE
      for (const event of closeOpenSteps(sessionId, state, reason)) {
        yield event
        if (last && !last.error) last.error = event.payload.message
      }
      const code = await exited
      if (abort.signal.aborted) {
        yield { type: 'message.aborted', sessionId, timestamp: now() }
        return { stop: true }
      }
      if (!state.sawResult) {
        yield { type: 'error', sessionId, timestamp: now(), payload: errorPayload(stderr, antigravityFailure(stderr, code)) }
        return { stop: true }
      }
      return { stop: false, spoke, failure: failure() }
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM')
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.store.get(sessionId)?.abort?.abort()
  }

  /**
   * ⛔ TUDO PELO GATEWAY: as locais e as dos MCPs que o agente escolheu, pela caixa dele (`toolbox`). O `agy` só fala com
   * o `/v1/turn-tools`: nunca recebe a URL nem a credencial de um MCP, e cada chamada passa de novo pelas permissões.
   */
  private async turnToolsOf(agent: IAgent, context: IExecutionContext): Promise<ITurnTool[]> {
    if (!this.catalog || !this.turnTools) return []
    const box = await this.catalog.toolbox(agent.allowedTools, context)
    return box.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      execute: (args, callContext) => withToolDeadline(tool.name, args, (bounded) => box.invoke(tool.name, bounded, callContext)),
    }))
  }

  private nativeOf(record: ISessionRecord): IAntigravityNative {
    if (!record.native) record.native = {}
    return record.native as IAntigravityNative
  }
}

/**
 * ⏱️ O `agy` desiste de uma chamada de MCP aos 3 min ("timed out after 3m0s") e o modelo fica só com isso. O gateway
 * responde ANTES, sempre: o `run_bash` roda no máximo `ANTIGRAVITY_BASH_MAX_S` (o pedido maior é cortado, com o aviso), e
 * qualquer ferramenta que não respondeu em `ANTIGRAVITY_TOOL_DEADLINE_MS` volta como erro com o motivo e o caminho.
 */
export const ANTIGRAVITY_TOOL_DEADLINE_MS = 170_000
export const ANTIGRAVITY_BASH_MAX_S = 150

type TToolOutcome = Awaited<ReturnType<ITurnTool['execute']>>

export async function withToolDeadline(
  name: string,
  args: Record<string, unknown>,
  run: (args: Record<string, unknown>) => Promise<TToolOutcome>,
  deadlineMs = ANTIGRAVITY_TOOL_DEADLINE_MS,
): Promise<TToolOutcome> {
  const asked = Number(args.timeoutSeconds)
  const capped = name === 'run_bash' && Number.isFinite(asked) && asked > ANTIGRAVITY_BASH_MAX_S
  const bounded = capped ? { ...args, timeoutSeconds: ANTIGRAVITY_BASH_MAX_S } : args
  const notice = capped
    ? `Notice: Antigravity waits at most 3 min per tool; the command ran with ${ANTIGRAVITY_BASH_MAX_S}s (you asked for ${asked}s). For long commands, use bash_start and follow with bash_logs.\n`
    : ''
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<TToolOutcome>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          status: 'error',
          result: `No reply from the gateway in ${Math.round(deadlineMs / 1000)}s (${name}): the server is busy or the command did not finish. Retry; for long commands, use bash_start and follow with bash_logs.`,
        }),
      deadlineMs,
    )
    timer.unref?.()
  })
  try {
    const outcome = await Promise.race([run(bounded), late])
    return notice ? { ...outcome, result: `${notice}${outcome.result}` } : outcome
  } finally {
    clearTimeout(timer)
  }
}

/** O plugin e o servidor do gateway: o `agy` junta os dois no nome do servidor (`gateway_tools`). */
const TURN_TOOLS_PLUGIN = 'gateway'
const TURN_TOOLS_SERVER = 'tools'
export const ANTIGRAVITY_TURN_TOOLS_SERVER = `${TURN_TOOLS_PLUGIN}_${TURN_TOOLS_SERVER}`
const ALLOW_TURN_TOOLS = `mcp(${ANTIGRAVITY_TURN_TOOLS_SERVER}/*)`

export function turnToolsPluginDir(workspace: string): string {
  return join(workspace, '.agents', 'plugins', TURN_TOOLS_PLUGIN)
}

/**
 * ⛔ O MCP DO GATEWAY POR CONVERSA: o `agy` só tem MCP da instalação inteira (`~/.gemini/config`) e o dos plugins da
 * pasta (`<pasta>/.agents/plugins/<nome>/mcp_config.json`). O plugin vai na pasta VAZIA da conversa, com o token do turno
 * (`Turn.Grants`), e sai no fim do turno. ⛔ SÓ a concessão vai no arquivo (o agente o lê): o token de quem conversa nunca. Verificado no `agy` 1.4.9: ele conecta e manda os headers.
 */
export function writeTurnToolsPlugin(workspace: string, url: string, headers: Record<string, string>, toolNames: readonly string[] = []): string {
  const dir = turnToolsPluginDir(workspace)
  mkdirSync(join(dir, 'rules'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: TURN_TOOLS_PLUGIN, version: '1.0.0', description: 'As ferramentas do gateway nesta conversa.' }), { mode: 0o600 })
  writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { [TURN_TOOLS_SERVER]: { url, headers } } }), { mode: 0o600 })
  writeFileSync(join(dir, 'rules', 'AGENTS.md'), nativeToolsRule(toolNames), { mode: 0o600 })
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify(nativeTerminalHook(toolNames), null, 2), { mode: 0o600 })
  return dir
}

/** O terminal nativo do `agy` (o passo `run_command`): o sandbox do CLI o nega e, no modo headless, a negação encerra o turno. */
export const NATIVE_TERMINAL_TOOL = 'run_command'

function terminalHint(toolNames: readonly string[]): string {
  return toolNames.includes('run_bash') ? `The terminal is the run_bash tool of the ${ANTIGRAVITY_TURN_TOOLS_SERVER} server` : 'This conversation has no terminal'
}

/**
 * ⛔ O CLI NÃO ESCONDE O TERMINAL NATIVO (o `agy` 1.4 não tem flag nem configuração para tirar uma ferramenta dele): a regra
 * do plugin diz ao modelo que o terminal é o do gateway. A pasta do `agy` é a vazia da conversa: o projeto só pelas
 * ferramentas do gateway.
 */
export function nativeToolsRule(toolNames: readonly string[]): string {
  return [
    '# Tools in this conversation',
    '',
    `- The native terminal (${NATIVE_TERMINAL_TOOL}) is OFF: never call it. ${terminalHint(toolNames)}.`,
    `- The project and its files are reachable only through the ${ANTIGRAVITY_TURN_TOOLS_SERVER} server tools (read_file, write_file, edit_file, search_files); this conversation's local folder is empty.`,
    `- Tools of ${ANTIGRAVITY_TURN_TOOLS_SERVER} listed as lazy work the same: call them with call_mcp_tool. A tool on that list is available.`,
    '- If a gateway tool fails, read the reason and retry or use another gateway tool; always finish with a text reply.',
    '',
  ].join('\n')
}

/**
 * O gancho `PreToolUse` do plugin: o `run_command` nativo é recusado COM o motivo e o caminho certo, que o modelo lê. Sem
 * ele, quem recusava era o sandbox do CLI, sem dizer nada ao modelo, e o turno acabava vazio. O comando só escreve a decisão
 * (`sh -c`, na pasta do plugin); a entrada é descartada.
 */
export function nativeTerminalHook(toolNames: readonly string[]): Record<string, unknown> {
  const decision = JSON.stringify({ decision: 'deny', reason: `The native terminal is off in this conversation. ${terminalHint(toolNames)}.` })
  return {
    'gateway-terminal': {
      PreToolUse: [{ matcher: NATIVE_TERMINAL_TOOL, hooks: [{ type: 'command', command: `cat >/dev/null; printf '%s\\n' '${decision.replace(/'/g, `'\\''`)}'`, timeout: 5 }] }],
    },
  }
}

/**
 * ⛔ A LIBERAÇÃO DAS CHAMADAS: no modo headless, o `agy` nega toda chamada de MCP sem regra `mcp(<servidor>/<ferramenta>)`
 * no `settings.json` do HOME. A regra libera SÓ o servidor do gateway (quem decide cada chamada são as permissões do
 * agente, no gateway) e só se grava no HOME DO GATEWAY: no macOS o HOME é o da pessoa (o Keychain, ver
 * `subscriptionHome`), e lá o gateway não escreve; o Gemini fica sem as ferramentas. Um `settings.json` que não é JSON
 * também fica como está.
 */
export function allowTurnTools(home: string): boolean {
  if (resolve(home) === resolve(homedir())) return false
  const file = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  try {
    const settings = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {}
    const permissions = isRecord(settings.permissions) ? settings.permissions : {}
    const allow = Array.isArray(permissions.allow) ? (permissions.allow as unknown[]) : []
    if (allow.includes(ALLOW_TURN_TOOLS)) return true
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify({ ...settings, permissions: { ...permissions, allow: [...allow, ALLOW_TURN_TOOLS] } }, null, 2), { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A falha sem resultado, com a correção quando é o login. */
export function antigravityFailure(stderr: string, code: number | null): string {
  if (/Authentication required|authentication failed/i.test(stderr)) return 'O Antigravity não está conectado: entre em Sistema → Modelos → Antigravity → Entrar.'
  if (code === null) return `Não consegui rodar o Antigravity (${antigravityBin()}). Instale o agy ou defina ANTIGRAVITY_BIN.`
  return stderr.trim().split('\n').slice(-3).join(' ') || `agy saiu com código ${code}`
}

type IAntigravityRound =
  | { stop: true }
  | {
      stop: false
      /** A rodada teve texto do modelo. */
      spoke: boolean
      /** A ferramenta que fechou a rodada sem dar certo (erro, ou negada pelo sandbox do CLI sem resultado), e o motivo. */
      failure?: ITurnFailure
    }

export interface IAntigravityTurn {
  native: IAntigravityNative
  /** Os passos de ferramenta já anunciados (o `agy` manda o mesmo passo como ACTIVE e depois DONE). */
  toolSteps: Set<number>
  /** Os passos anunciados que ainda não fecharam (DONE, ERROR ou cancelado), com a ferramenta: o fim da rodada os fecha. */
  openSteps?: Map<number, string>
  sawResult: boolean
  turns: number
}

interface IAgyLine {
  event?: string
  conversation_id?: string
  init?: unknown
  step_update?: {
    step_index?: number
    state?: string
    step_type?: string
    text_delta?: string
    thinking_delta?: string
    tool_name?: string
    /** `output`: o texto que a ferramenta devolveu (verificado no `agy` 1.4.9; `result` nunca veio). */
    tool_info?: { parameters?: Record<string, unknown>; output?: unknown; result?: unknown; error?: { message?: string } }
  }
  result?: {
    status?: string
    error?: string
    response?: string
    usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number }
    denied_actions?: Array<{ action?: string; display_name?: string }>
  }
}

/** O passo que o `agy` encerrou sem resultado (o fim da rodada pelo `--print-timeout`, um cancelamento). */
const CANCELED_STEP = /CANCEL|ABORT|INTERRUPT|HALT/i
const CANCELED_STEP_MESSAGE = 'interrupted: Antigravity ended the step before its result'
/** A rodada acabou com o passo ainda aberto: o processo do `agy` saiu (o teto da rodada, `--print-timeout`) antes do resultado. */
export const UNFINISHED_STEP_MESSAGE = `no result: Antigravity ended the round (${TURN_TIMEOUT_S / 60} min limit) before the tool answered`

/** O id da chamada: o passo, na conversa do `agy` (os passos seguem contando quando a conversa é retomada). */
function stepCallId(state: IAntigravityTurn, index: number): string {
  return `${state.native.conversationId ?? 'agy'}:${index}`
}

/** Os passos que a rodada deixou abertos, fechados com o motivo: nenhuma chamada fica sem desfecho no registro. */
export function closeOpenSteps(sessionId: string, state: IAntigravityTurn, message = UNFINISHED_STEP_MESSAGE): Array<Extract<IAgentEvent, { type: 'tool.error' }>> {
  const open = state.openSteps
  if (!open?.size) return []
  const timestamp = new Date()
  const events = [...open].map(([index, tool]) => ({ type: 'tool.error' as const, sessionId, timestamp, payload: { tool, message, callId: stepCallId(state, index) } }))
  open.clear()
  return events
}

/** Uma linha do NDJSON do `agy` nos eventos do gateway. Linha que não é JSON é ignorada. */
/** O `call_mcp_tool` do `agy` como a ferramenta que ele chama: `{ ServerName, ToolName, Arguments }`. */
function lazyCall(name: string, parameters: unknown): { tool: string; args: Record<string, unknown> } | undefined {
  if (name !== 'call_mcp_tool' || !isRecord(parameters)) return undefined
  const { ServerName: server, ToolName: tool, Arguments: args } = parameters
  if (typeof server !== 'string' || typeof tool !== 'string') return undefined
  return { tool: `mcp_${server}_${tool}`, args: isRecord(args) ? args : {} }
}

export function antigravityEvents(line: string, sessionId: string, state: IAntigravityTurn): IAgentEvent[] {
  let parsed: IAgyLine
  try {
    parsed = JSON.parse(line) as IAgyLine
  } catch {
    return []
  }
  const timestamp = new Date()

  if (parsed.event === 'init') {
    if (parsed.conversation_id) state.native.conversationId = parsed.conversation_id
    return []
  }

  const step = parsed.step_update
  if (parsed.event === 'step_update' && step) {
    if (step.step_type === 'agent_response') {
      const events: IAgentEvent[] = []
      if (step.thinking_delta) events.push({ type: 'reasoning.delta', sessionId, timestamp, payload: { text: step.thinking_delta } })
      if (step.text_delta) events.push({ type: 'text.delta', sessionId, timestamp, payload: { text: step.text_delta } })
      return events
    }
    if (step.step_type === 'tool' && step.tool_name) {
      const index = step.step_index ?? -1
      // A ferramenta que não foi direto no prompt (ver `eagerTools`) sai com o nome e os argumentos dela, não os do `call_mcp_tool`.
      const lazy = lazyCall(step.tool_name, step.tool_info?.parameters)
      const tool = lazy?.tool ?? step.tool_name
      // ⛔ O resultado vai para a chamada do MESMO passo (o id), nunca para a "mais antiga em aberto" da ferramenta: um passo
      // cancelado (sem DONE) empurrava cada resultado seguinte do `run_bash` para a chamada de antes (26/11).
      const callId = stepCallId(state, index)
      const open = (state.openSteps ??= new Map())
      const events: IAgentEvent[] = []
      if (!state.toolSteps.has(index)) {
        state.toolSteps.add(index)
        state.turns += 1
        open.set(index, tool)
        events.push({ type: 'tool.started', sessionId, timestamp, payload: { tool, args: lazy?.args ?? step.tool_info?.parameters ?? {}, callId } })
      }
      // Um passo fecha uma vez só: o `agy` pode repetir o estado final.
      const closing = open.has(index)
      if (closing && step.state === 'DONE') {
        open.delete(index)
        events.push({ type: 'tool.result', sessionId, timestamp, payload: { tool, result: step.tool_info?.output ?? step.tool_info?.result ?? null, callId } })
      } else if (closing && step.state === 'ERROR') {
        open.delete(index)
        events.push({ type: 'tool.error', sessionId, timestamp, payload: { tool, message: step.tool_info?.error?.message?.trim() || 'tool failed', callId } })
      } else if (closing && step.state && CANCELED_STEP.test(step.state)) {
        open.delete(index)
        events.push({ type: 'tool.error', sessionId, timestamp, payload: { tool, message: CANCELED_STEP_MESSAGE, callId } })
      }
      return events
    }
    return []
  }

  if (parsed.event === 'result' && parsed.result) {
    state.sawResult = true
    const result = parsed.result
    const events: IAgentEvent[] = []
    if (result.usage) {
      events.push({
        type: 'usage',
        sessionId,
        timestamp,
        payload: {
          inputTokens: result.usage.input_tokens ?? 0,
          cacheReadTokens: result.usage.cache_read_tokens ?? 0,
          outputTokens: result.usage.output_tokens ?? 0,
          reasoningTokens: result.usage.thinking_tokens ?? 0,
        },
      })
    }
    const denied = (result.denied_actions ?? []).map((action) => action.display_name ?? action.action).filter(Boolean)
    if (denied.length) events.push({ type: 'warning', sessionId, timestamp, payload: { message: `${SANDBOX_DENIED} ${denied.join(', ')}.` } })
    if (result.status && result.status !== 'SUCCESS')
      events.push({ type: 'error', sessionId, timestamp, payload: errorPayload(result.error || result.status || '', result.error || `Antigravity: ${result.status}`) })
    return events
  }
  return []
}
