import { setTimeout as sleep } from 'node:timers/promises'
import { printsSecret } from '@domain/models/ResourceSecret.Model'
import { cliTerminalEnv } from '@domain/Agent.Identity'
import { sessionChoice } from '@domain/Agent.Policy'
import { errorPayload } from '@domain/Provider.Failure'
import { HANDOFF_MAX_CHARS, handoffText } from '@domain/Handoff.Policy'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { nativeToolsOf } from '@domain/Native.Tools'
import { IConnectionSource, requireConnection, UnavailableProviderError } from './support/Keyed.Client'
import { conversationWorkspace, dataDir, workspaceFor, subscriptionEnv } from './support/Subscription.Workspace'
import { query, type CanUseTool, type EffortLevel, type Options, type HookCallback, type PermissionResult, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { IProjectSandbox, ownScratch, PATH_FIELDS, projectPathIssue, projectSandbox, releaseConversationWorkspace } from '@infra/sandbox/Project.Sandbox'
import { deniedPath, type IOwnFolder, isCapture, realOf } from '@infra/tools/File.Tools'
import { askerOf } from '@infra/tools/Local.Tools'
import type { IPermissionChecker } from '@application/Permissions.Service'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { reasoningLevel } from '@domain/Reasoning.Levels'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { interjectionNote, interjectionRound } from '@domain/Interjection.Policy'
import { mcpPendingNote, mcpWaitEnv, unavailableMcpServers } from '@domain/McpConnection.Policy'
import { DEFAULT_DIAGNOSTICS_SECONDS, diagnosticsOn, IAgent } from '@domain/models/Agent.Model'
import type { IEditDiagnostics } from '@infra/tools/Edit.Diagnostics'
import { IAgentEvent } from '@domain/models/AgentEvent.Model'
import { IAgentSession } from '@domain/models/AgentSession.Model'
import { ICreateSessionInput } from '@domain/models/CreateSessionInput.Model'
import { IFileAttachment, IMessageInput } from '@domain/models/MessageInput.Model'
import { IAgentAdapter } from '@domain/ports/AgentAdapter.Port'
import { ISessionRecord, SessionStore } from '@infra/session/Session.Store'
import { cliToolResultDirs, trackCliToolResults } from './support/Cli.ToolResults'
import { buildClaudeMcpServers, claudeHiddenTools, claudeMcpServerName, LOCAL_SERVER_NAME, usesGatewayCredential, withLocalNames } from '@infra/tools/bridges/Claude.ToolBridge'
import { turnGrants } from '@infra/tools/Turn.Grants'
import { IAgentMcpServer, ToolCatalog } from '@infra/tools/Tool.Catalog'
import { composeSystemPrompt, maxToolTurns } from './support/Prompt.Helper'
import { agentFolderOwner, isResourceFilePath, readOnlyResourceDirs } from '@infra/workspace/Resource.Files'
import { networkGate } from '@infra/permissions/Network.Gate'
import { projectAliases } from '@infra/workspace/Work.Folder'

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
type TImageType = (typeof IMAGE_TYPES)[number]

type TQuery = typeof query

/**
 * O id que o CLI do Claude conhece. É um UUID nosso, plantado via `options.sessionId`
 * no primeiro turno e reapresentado via `options.resume` nos seguintes.
 */
interface IClaudeAgentNative {
  sdkSessionId: string
  started: boolean
}

export interface IClaudeAgentAdapterDeps {
  query?: TQuery
  /**
   * De onde vêm a chave e a URL em cada turno. Ausente = o subprocesso herda o ambiente, como antes.
   *
   * ⚠️ O CLI do Claude é um SUBPROCESSO: ele não vê a store, só o `env` que recebe. A chave vai em
   * `options.env` a cada turno — é o que faz a troca pela tela valer sem reiniciar.
   */
  connections?: IConnectionSource
  store?: SessionStore
  catalog?: ToolCatalog
  /** As permissões dos agentes: o portão confere as regras de leitura e escrita nas nativas de arquivo. */
  permissions?: IPermissionChecker
  /** O detector de laço (ver `Loop.Guard`): o `PreToolUse` recusa a chamada repetida. Ausente = sem detector. */
  loops?: { check(sessionId: string | undefined, tool: string, args: unknown): string | undefined }
  /**
   * ⛔ A máscara de segredos (ver `Secret.Mask`): o resultado das nativas (Read, Grep, Glob…) vai ao modelo pelo CLI, fora das
   * ferramentas do gateway; o `PostToolUse` troca o resultado pelo mascarado. Ausente = o resultado vai como veio.
   */
  mask?: { deep<T>(value: T, sessionId?: string): T }
  /** O diagnóstico depois de editar (ver `Edit.Diagnostics`): o `PostToolUse` das nativas de edição. Ausente = nenhum. */
  diagnostics?: IEditDiagnostics
  /** ⛔ A pasta privada do agente e o que ele faz nela (ver `agentFolderAccess`): as nativas de arquivo a alcançam. */
  agentFolder?: (agentId: string, conversationProject?: string) => IOwnFolder | undefined
  /** ⛔ As pastas de skills e commands que outro projeto compartilhou com o projeto: o Read e o LS as leem, só leitura. */
  sharedFolders?: (projectId: string | undefined, agentId?: string) => string[]
  /**
   * Pela ASSINATURA (Claude Pro/Max), protocolo `claude-sub`: nenhuma chave de API vai ao CLI, que usa o
   * login do host — ou o `CLAUDE_CODE_OAUTH_TOKEN` (de `claude setup-token`) salvo no lugar da chave.
   * ⛔ O CLI recebe o ambiente mínimo, não o `.env` do gateway, e roda num diretório vazio por conversa.
   */
  subscription?: boolean
  /** O cerco do agente de projeto (ver `Project.Sandbox`). Ausente = o do processo. */
  sandbox?: IProjectSandbox
}

/**
 * Lane `agent` do Claude, sobre o `@anthropic-ai/claude-agent-sdk`.
 *
 * Quem conduz o loop agêntico é o SDK — ele fala com um subprocesso `claude` que o
 * pacote entrega junto (~310 MB, uma optionalDependency por plataforma). Não há
 * `while` de tool aqui, e é esse justamente o ponto do experimento.
 */
export class ClaudeAgentAdapter implements IAgentAdapter {
  private readonly query: TQuery
  private readonly store: SessionStore
  private readonly catalog?: ToolCatalog
  private readonly sandbox: IProjectSandbox
  private readonly permissions?: IPermissionChecker
  private readonly loops?: IClaudeAgentAdapterDeps['loops']
  private readonly diagnostics?: IEditDiagnostics
  private readonly mask?: IClaudeAgentAdapterDeps['mask']
  private readonly agentFolder?: (agentId: string, conversationProject?: string) => IOwnFolder | undefined
  private readonly sharedFolders?: (projectId: string | undefined, agentId?: string) => string[]

  private readonly connections?: IConnectionSource
  private readonly protocol: EProvider

  constructor(deps: IClaudeAgentAdapterDeps = {}) {
    this.query = deps.query ?? query
    this.connections = deps.connections
    this.protocol = deps.subscription ? EProvider.CLAUDE_SUB : EProvider.CLAUDE
    this.store = deps.store ?? new SessionStore()
    this.catalog = deps.catalog
    this.sandbox = deps.sandbox ?? projectSandbox()
    this.permissions = deps.permissions
    this.loops = deps.loops
    this.diagnostics = deps.diagnostics
    this.mask = deps.mask
    this.agentFolder = deps.agentFolder
    this.sharedFolders = deps.sharedFolders
  }

  async createSession(agent: IAgent, input: ICreateSessionInput): Promise<IAgentSession> {
    const choice = sessionChoice(agent, input)
    const record = this.store.create({
      agentId: agent.id,
      provider: choice.provider,
      protocol: this.protocol,
      mode: EMode.AGENT,
      // O modelo vem resolvido pelo provider de sessões (o pedido, ou o padrão do agente).
      model: choice.model,
      reasoning: input.reasoning,
      language: input.language,
      tools: false,
      systemPrompt: composeSystemPrompt(agent, input),
      metadata: input.metadata,
      // O SDK exige um UUID limpo aqui; o id do gateway leva prefixo e não serve.
      native: { sdkSessionId: randomUUID(), started: false },
    })

    return {
      id: record.id,
      provider: record.provider,
      mode: record.mode,
      createdAt: record.createdAt,
      metadata: record.metadata,
    }
  }

  async *sendMessage(agent: IAgent, sessionId: string, input: IMessageInput, context: IExecutionContext): AsyncIterable<IAgentEvent> {
    const record = this.store.get(sessionId)
    if (!record) {
      yield { type: 'error', sessionId, timestamp: new Date(), payload: { message: `Session not found: ${sessionId}` } }
      return
    }

    let native = this.nativeOf(record)
    const abort = new AbortController()
    record.abort = abort

    let turnInput = input
    const built = this.buildBlocks(input)
    const warnings = built.warnings
    let blocks = built.blocks

    yield { type: 'message.started', sessionId, timestamp: new Date() }
    for (const message of warnings) {
      yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message } }
    }

    let env: Record<string, string | undefined> | undefined
    try {
      env =
        this.protocol === EProvider.CLAUDE_SUB
          ? this.subscriptionEnv(record.provider)
          : this.connections
            ? cliEnv(requireConnection(record.provider, EProvider.CLAUDE, this.connections))
            : undefined
    } catch (error: unknown) {
      yield { type: 'error', sessionId, timestamp: new Date(), payload: { message: error instanceof Error ? error.message : String(error) } }
      return
    }

    // A pasta da conversa (repositório ou worktree, ver `Work.Folder`) vence a do projeto inteiro.
    const workDir = context.workFolder?.dir ?? workspaceFor(agent.projectId, sessionId)
    // ⛔ O `cwd` do CLI: sem repositório, uma pasta SÓ desta conversa dentro do projeto, nunca a raiz — o sandbox do CLI cria no `cwd`
    // arquivos vazios (`package.json`, `.env*`) que quebravam o build de quem morava abaixo (ver `conversationWorkspace`). As regras
    // e o filtro do projeto seguem contando da raiz (`workDir`); o caminho relativo resolve no `cwd`, como o CLI resolve.
    const cliDir = !context.workFolder && agent.projectId ? conversationWorkspace(agent.projectId, sessionId) : workDir

    const configDir = env?.CLAUDE_CONFIG_DIR ?? (this.protocol === EProvider.CLAUDE_SUB ? join(homedir(), '.claude') : undefined)
    // ⚠️ O CLI já não tem a conversa (o turno caiu antes de ele gravar, ou a pasta se perdeu): o `resume` falharia com
    // "No conversation found". Começa outra, com a transcrição na frente, como na retomada depois de um reinício. O CLI só
    // retoma a conversa da pasta do `cwd` dele: a que ficou no `cwd` antigo (a raiz do projeto) recomeça assim também.
    if (native.started && configDir && !cliSessionExists(native.sdkSessionId, configDir, cliDir)) {
      record.native = undefined
      native = this.nativeOf(record)
      const handoff = handoffText(record.transcript ?? [], HANDOFF_MAX_CHARS, 'resume')
      if (handoff) {
        turnInput = { ...input, text: `${handoff}\n\n${input.text}` }
        blocks = this.buildBlocks(turnInput).blocks
      }
    }

    const local = this.catalog?.localFor(agent.allowedTools) ?? []
    const natives = nativeToolsOf(agent.allowedTools, EProvider.CLAUDE).flatMap((tool) => tool.sdkNames ?? [tool.sdkName])
    const remotes = (await this.catalog?.mcpServersFor(agent.allowedTools, context)) ?? []

    const gateIn = (folder: IExecutionContext['workFolder']) => {
      const root = folder?.dir ?? workspaceFor(agent.projectId, sessionId)
      return this.makeGate(
        [...agent.allowedTools, ...natives, ...local.map((tool) => tool.name)],
        remotes,
        agent.projectId || folder ? { projectId: agent.projectId ?? context.conversationProjectId ?? '', dir: root } : undefined,
        { asker: askerOf(context), cwd: cliDir, root, ...(folder ? { folder } : {}) },
        Object.keys(context.secretEnv ?? {}),
        this.agentFolder?.(agent.id, context.conversationProjectId),
        agent.adminOnly === true,
        // Lida a cada chamada: parou de compartilhar, a pasta sai na próxima. Junto, a saída grande que o CLI guardou desta conversa.
        () => [...(this.sharedFolders?.(askerOf(context).projectId, agent.id) ?? []), ...cliToolResultDirs(sessionId)],
      )
    }
    // ⚖️ O portão segue a pasta de AGORA: `switch_context` troca `context.workFolder` no meio do turno. Antes ele ficava com a do começo,
    // e o Read, Edit e Write recusavam a worktree nova até o turno seguinte (31 vezes numa semana, na .4, em turnos de horas),
    // enquanto a antiga continuava aberta. O `cwd` do CLI é que não muda: o caminho relativo ainda resolve na pasta do começo, e
    // cai fora da nova. Sinal de falha: `_worktrees/<a atual>/… (gateway data): this file is protected` depois da troca.
    let gated = { folder: context.workFolder, gate: gateIn(context.workFolder) }
    const gate: CanUseTool = (tool, args, options) => {
      if (gated.folder !== context.workFolder) gated = { folder: context.workFolder, gate: gateIn(context.workFolder) }
      return gated.gate(tool, args, options)
    }
    const trackResults = () => configDir && trackCliToolResults(sessionId, { configDir, cwd: cliDir, cliSessionId: native.sdkSessionId })
    trackResults()
    // ⛔ O CLI é um processo filho: o header do MCP do gateway fica no argv dele, ao alcance do agente. Leva a CONCESSÃO do
    // turno (ver `Grant.Credential`), nunca o token de quem conversa.
    const grant = remotes.some(usesGatewayCredential) ? turnGrants().register({ tools: [], context: { ...context, sessionId } }) : undefined
    // Os servidores remotos do agente pelo nome no CLI: o `init` diz quais ligaram, e o aviso usa o nome que o agente conhece.
    const expectedServers = new Map(remotes.map((remote) => [claudeMcpServerName(remote.config.id), remote.config.name || remote.config.id]))
    let reportMcp!: (note: string | undefined) => void
    const mcpNote = new Promise<string | undefined>((resolve) => (reportMcp = resolve))
    const turnFeed = new TurnFeed()
    const options: Options = {
      model: record.model,
      // ⚖️ No Claude, as do gateway vêm com prefixo: o modelo chamava `use_resource` (sem ele) e inventava `mcp__local__Read`.
      systemPrompt: local.length ? `${withLocalNames(record.systemPrompt, local)}\n\n${CLAUDE_TOOL_NAMES}` : record.systemPrompt,
      // Os built-ins do Claude Code que ESTE agente tem ligados (ferramentas nativas, `sdk:*`) — e só
      // eles. Vazio = nenhum: sem isto o agente ganharia Bash/Read/Edit sobre a máquina do host. As
      // tools nossas (locais e do MCP) chegam por `mcpServers`.
      tools: natives,
      mcpServers: buildClaudeMcpServers(local, remotes, context.token, context, grant),
      // ⛔ As ferramentas de um servidor que o agente NÃO escolheu saem do contexto do modelo: o SDK lista o servidor
      // inteiro, e o portão só recusava depois de o modelo tentar (uma ida perdida, e ele achando que podia).
      disallowedTools: claudeHiddenTools(remotes),
      // Nomes soltos em `allowedTools` aprovam antes de o callback rodar e o SDK
      // avisa que o `canUseTool` foi sombreado; por isso o gate fica só aqui.
      // As locais montadas entram pelo NOME — o `talk` vem de `agent:<id>`, não de um nome em `allowedTools`.
      canUseTool: gate,
      // ⛔ A MESMA decisão também no PreToolUse, que roda em toda ferramenta e em TODO agente — o SDK libera leitura
      // (Read, Glob, Grep) sem passar pelo `canUseTool`, e o filtro de caminho (projeto) e a lista protegida (.env,
      // chaves, dados do gateway) seriam pulados.
      // O detector de laço (ver `Loop.Guard`) vale aqui para as nativas e as do MCP; as locais já passam por ele ao rodar.
      hooks: {
        // O servidor que não ligou a tempo vira aviso ao modelo, no mesmo turno (ver `McpConnection.Policy`).
        ...(expectedServers.size ? { UserPromptSubmit: [{ hooks: [mcpPendingContext(mcpNote)] }] } : {}),
        PreToolUse: [{ hooks: [preToolUse(gate, (tool, args) => (tool.startsWith(`mcp__${LOCAL_SERVER_NAME}__`) ? undefined : this.loops?.check(sessionId, tool, args)))] }],
        PostToolUse: [
          // ⛔ O que as nativas leem (Read, Grep…) sai mascarado antes de chegar ao modelo.
          ...(this.mask ? [{ hooks: [postMask(this.mask, sessionId)] }] : []),
          // A mensagem que a pessoa mandou com o turno rodando entra depois da próxima ferramenta (ver `Interjection.Policy`).
          ...(input.interjections ? [{ hooks: [postInterjection(input.interjections, (text) => turnFeed.push(text))] }] : []),
          // O diagnóstico depois de editar nas nativas (as locais já o trazem no resultado).
          ...(this.diagnostics && diagnosticsOn(agent.diagnostics)
            ? [
                {
                  matcher: [...EDIT_NATIVES].join('|'),
                  // As ferramentas rodam juntas: o tempo de uma, e uma folga.
                  timeout: (agent.diagnostics.timeoutSeconds ?? DEFAULT_DIAGNOSTICS_SECONDS) + 15,
                  hooks: [postEdit((file) => this.diagnostics!.after(resolve(cliDir, file), workDir, agent.diagnostics, context))],
                },
              ]
            : []),
        ],
      },
      // Isolamento: sem isto o subprocesso lê o ~/.claude e o CLAUDE.md da máquina.
      settingSources: [],
      includePartialMessages: true,
      // Sem teto: o SDK não leva `maxTurns`.
      ...(maxToolTurns() !== undefined ? { maxTurns: maxToolTurns() } : {}),
      abortController: abort,
      ...(native.started ? { resume: native.sdkSessionId } : { sessionId: native.sdkSessionId }),
      // As variáveis do agente e a identidade de quem chama vão para o terminal do CLI (o Bash nativo) — ver `Agent.Identity`.
      // ⚖️ Sempre, também sem conexão montada (aí o ambiente é o do gateway, como o SDK já faria): o CLI espera os MCPs
      // antes do 1.º turno, com teto (ver `McpConnection.Policy`).
      env: cliTerminalEnv(agent.env, { ...(env ?? process.env), ...mcpWaitEnv(), ...CLI_PROCESS_ENV }, context),
      // Toda lane num diretório por conversa (ou no repositório dela): o `cwd` do processo é a pasta do gateway (`.env`, banco).
      cwd: cliDir,
    }

    const effort = this.toEffort(record.reasoning)
    if (effort) options.effort = effort

    /**
     * ⛔ A ENTRADA FICA ABERTA ATÉ O `result` DO TURNO. Com o pedido em texto (`prompt: string`), o SDK fecha a entrada do CLI
     * assim que ACHA que o turno acabou — e uma tarefa lateral do CLI (o título da conversa) bastava: a ferramenta local que
     * estava rodando (a delegação esperando o Zeus) perdia a resposta, "The tool call was interrupted", e o turno
     * da Maya acabava sem ler o que o outro agente disse. Pelo iterável, quem fecha somos nós, no fim de verdade.
     */
    let releaseInput!: () => void
    const inputHeld = new Promise<void>((resolve) => (releaseInput = resolve))
    abort.signal.addEventListener('abort', () => releaseInput(), { once: true })
    turnFeed.open(typeof blocks === 'string' ? turnInput.text : blocks, inputHeld)
    const stream = this.query({ prompt: turnFeed.messages(), options })

    // O bloco `tool_result` só traz o `tool_use_id`. Sem guardar o nome da chamada, o
    // evento de resultado sairia identificado por um id opaco.
    const toolNames = new Map<string, string>()
    /** A entrada da última chamada ao modelo neste turno (ver `IUsage.contextTokens`). */
    let lastContext: number | undefined
    /** O limite do plano (ou da API) que o CLI avisou: a falha do turno é ela, e diz quando a cota volta. */
    let rateLimit: Error | undefined

    try {
      for await (const message of stream) {
        if (message.type === 'system' && message.subtype === 'init') {
          // O CLI é a autoridade sobre o id da sessão; adotamos o que ele devolve.
          native.sdkSessionId = message.session_id
          native.started = true
          trackResults()

          // O `init` diz o que o CLI de fato ligou. Nativa pedida e ausente (um compatível que não a
          // suporta, uma versão do CLI que a renomeou) vira aviso — em vez de um agente que só não usa.
          const enabled = new Set((message as { tools?: string[] }).tools ?? [])
          const missing = natives.filter((name) => !enabled.has(name))
          if (missing.length) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `O SDK do Claude não ligou: ${missing.join(', ')}.` } }

          const pending = unavailableMcpServers((message as { mcp_servers?: { name: string; status: string }[] }).mcp_servers, expectedServers)
          reportMcp(pending.length ? mcpPendingNote(pending) : undefined)
          if (pending.length) yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `MCP sem conexão neste turno: ${pending.join(', ')}.` } }
          continue
        }

        // O CLI compactou o próprio contexto (a rede de segurança perto do fim da janela; antes disso o gateway já
        // compactou, ver `Compaction.Policy`): aparece no turno, com os tokens de antes e depois.
        if (message.type === 'system' && message.subtype === 'compact_boundary') {
          const { pre_tokens: before, post_tokens: after } = message.compact_metadata
          yield { type: 'warning', sessionId, timestamp: new Date(), payload: { message: `Contexto compactado pelo SDK do Claude (${before} → ${after ?? '?'} tokens).` } }
          continue
        }

        if (message.type === 'rate_limit_event') {
          const info = message.rate_limit_info
          if (info.status === 'rejected')
            rateLimit = Object.assign(new Error(`usage limit reached (${info.rateLimitType ?? 'plan'})`), info.resetsAt ? { resetsAt: info.resetsAt } : {})
          continue
        }

        if (message.type === 'stream_event') {
          const event = message.event
          if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') {
              yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: event.delta.text } }
            } else if (event.delta.type === 'thinking_delta') {
              yield { type: 'reasoning.delta', sessionId, timestamp: new Date(), payload: { text: event.delta.thinking } }
            }
          }
          continue
        }

        // O texto já saiu pelos deltas; da mensagem inteira só aproveitamos as tools.
        if (message.type === 'assistant') {
          // O consumo DESTA chamada ao modelo: a entrada dela (com cache) é o contexto em uso agora. O `result`
          // traz a soma do turno, que não serve para isso.
          const failed = (message as { error?: string }).error
          if (failed === 'rate_limit' || failed === 'billing_error') rateLimit ??= new Error(failed === 'rate_limit' ? 'rate limit' : 'usage limit reached (billing)')
          const call = message.message.usage
          if (call) lastContext = call.input_tokens + (call.cache_creation_input_tokens ?? 0) + (call.cache_read_input_tokens ?? 0)
          for (const block of message.message.content) {
            if (block.type === 'tool_use') {
              const tool = this.bareToolName(block.name)
              toolNames.set(block.id, tool)
              yield {
                type: 'tool.started',
                sessionId,
                timestamp: new Date(),
                payload: { tool, args: this.toArgs(block.input) },
              }
            }
          }
          continue
        }

        if (message.type === 'user') {
          const content = message.message.content
          if (typeof content === 'string') continue
          for (const block of content) {
            if (block.type === 'tool_result') {
              const tool = toolNames.get(block.tool_use_id) ?? block.tool_use_id
              // ⚠️ Recusada pelo portão ou falhou (`is_error`): sai como erro — antes saía como resultado, e a tela
              // marcava ✓ numa chamada que nem rodou.
              if (block.is_error) {
                yield { type: 'tool.error', sessionId, timestamp: new Date(), payload: { tool, message: resultText(block.content) } }
                continue
              }
              yield {
                type: 'tool.result',
                sessionId,
                timestamp: new Date(),
                payload: { tool, result: block.content },
              }
            }
          }
          continue
        }

        if (message.type === 'result') {
          native.started = true
          releaseInput()

          yield {
            type: 'usage',
            sessionId,
            timestamp: new Date(),
            payload: {
              /**
               * ⚠️ A ENTRADA DO CLAUDE VEM EM TRÊS CAMPOS, e `input_tokens` é o MENOR deles: só o que não
               * passou pelo cache. O que já foi enviado antes vira `cache_read_input_tokens`, o que acabou
               * de entrar no cache vira `cache_creation_input_tokens`. Lendo só o primeiro, uma conversa
               * inteira aparecia com dezenas de tokens de entrada — um número plausível e errado.
               *
               * ⚖️ Somados como entrada porque entrada é o que são, e as duas parcelas saem também
               * SEPARADAS: o preço delas difere (leitura custa uma fração, gravação custa mais).
               */
              inputTokens: message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0) + (message.usage.cache_read_input_tokens ?? 0),
              cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
              cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
              outputTokens: message.usage.output_tokens,
              ...(lastContext !== undefined ? { contextTokens: lastContext } : {}),
              ...windowOf(message.modelUsage, record.model),
            },
          }

          if (message.subtype !== 'success' || message.is_error) {
            const detail = message.subtype === 'success' ? message.result : message.errors.join('; ')
            yield {
              type: 'error',
              sessionId,
              timestamp: new Date(),
              // O limite do plano chega como texto no `result`; o `rate_limit_event` (acima) traz quando a cota volta.
              payload: errorPayload(rateLimit ?? detail ?? '', detail || `Claude Agent SDK stopped: ${message.subtype}`),
            }
            return
          }
        }
      }

      yield { type: 'message.completed', sessionId, timestamp: new Date() }
    } catch (error: unknown) {
      if (abort.signal.aborted) {
        yield { type: 'message.aborted', sessionId, timestamp: new Date() }
        return
      }

      const message = error instanceof Error ? error.message : String(error)
      console.error('[ClaudeAgent] Error:', message)
      yield { type: 'error', sessionId, timestamp: new Date(), payload: errorPayload(rateLimit ?? error, message) }
    } finally {
      if (grant) turnGrants().release(grant)
      releaseInput()
      record.abort = undefined
      // ⛔ O CLI saiu do turno: os pontos de montagem do sandbox dele saem da pasta da conversa, e ela também, se ficou vazia.
      const ended = stream.return(undefined).catch(() => undefined)
      if (cliDir !== workDir) void ended.finally(() => releaseConversationWorkspace(cliDir))
    }
  }

  /**
   * Deixa passar o que o agente declarou e o que veio do MCP server — quem escolheu
   * subir aquele server foi o operador. Qualquer outra coisa é recusada com motivo.
   */
  /**
   * O store é compartilhado pelos seis adapters, então o slot nativo é `unknown`. Este é o
   * único ponto do adapter que sabe o formato do que ele guardou lá.
   */
  /** O id do CLI, depois que ele começou: é o que a retomada reapresenta com `options.resume`. */
  exportNative(sessionId: string): unknown {
    const native = this.store.get(sessionId)?.native as IClaudeAgentNative | undefined
    return native?.started ? { sdkSessionId: native.sdkSessionId } : undefined
  }

  /**
   * ⚖️ Planta o id guardado SÓ se o CLI ainda tem a conversa (`<config>/projects/<pasta>/<id>.jsonl`): sem o arquivo,
   * o `resume` falharia no meio do turno — e a transcrição é o que vale. A pasta é procurada em todas, sem depender de
   * como o CLI codifica o `cwd`.
   */
  restoreNative(sessionId: string, data: unknown): boolean {
    const record = this.store.get(sessionId)
    const id = (data as { sdkSessionId?: unknown } | undefined)?.sdkSessionId
    if (!record || typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || !cliSessionExists(id)) return false
    record.native = { sdkSessionId: id, started: true } satisfies IClaudeAgentNative
    return true
  }

  private nativeOf(record: ISessionRecord): IClaudeAgentNative {
    if (!record.native) record.native = { sdkSessionId: randomUUID(), started: false }
    return record.native as IClaudeAgentNative
  }

  /**
   * O nome da tool sem o prefixo do SDK.
   *
   * ⚖️ O SDK do Claude nomeia tool de MCP como `mcp__<servidor>__<tool>`. A execução já tirava isso;
   * o EVENTO não, então o turno gravava o nome cheio e quem agrega contava a mesma tool sob dois
   * nomes. Um ponto só, usado no gate e na emissão, mantém o nome consistente.
   */
  private bareToolName(name: string): string {
    if (!name.startsWith('mcp__')) return name
    const [, , ...rest] = name.split('__')
    return rest.join('__') || name
  }

  /**
   * ⛔ O portão: tool local ou nativa só se o agente a tem; de servidor MCP, só as escolhidas nele (ou
   * todas, com `mcp:<id>/*`). Servidor que o agente não escolheu nem é montado.
   */
  private makeGate(
    allowed: string[],
    remotes: readonly IAgentMcpServer[] = [],
    project?: { projectId: string; dir: string },
    who?: { asker: ReturnType<typeof askerOf>; cwd: string; root?: string; folder?: { dir: string; projectDir: string } },
    secretNames: readonly string[] = [],
    own?: IOwnFolder,
    adminOnly = false,
    sharedDirs: () => readonly string[] = () => [],
  ): CanUseTool {
    const byServer = new Map(remotes.map((remote) => [claudeMcpServerName(remote.config.id), remote]))
    return async (toolName, input) => {
      const [, server] = toolName.split('__')
      const isMcp = toolName.startsWith('mcp__')
      const bare = this.bareToolName(toolName)

      const remote = isMcp ? byServer.get(server) : undefined
      if (remote && (!remote.tools || remote.tools.includes(bare))) {
        // ⛔ De novo na chamada (mediação completa): a lista já veio filtrada, mas a regra é conferida e registrada aqui.
        const verdict = who && this.permissions ? this.permissions.check(who.asker, { category: 'mcp', value: `${remote.config.id}/${bare}` }, { log: true }) : undefined
        return verdict && !verdict.allowed ? { behavior: 'deny', message: `${bare}: ${verdict.reason}.` } : { behavior: 'allow' }
      }
      if (!remote && allowed.includes(bare)) {
        // ⛔ A pasta privada: a de outro agente nunca; a própria pela capacidade, sem passar pelas regras nem pelo filtro
        // da pasta do projeto (o agente global numa conversa de projeto também alcança a dele).
        const folder = agentFolderVerdict(bare, input, who?.cwd ?? project?.dir ?? process.cwd(), own, ownScratch(who?.folder, who?.asker.agentId, own))
        if (folder.refused) return { behavior: 'deny', message: folder.refused }
        // ⛔ A pasta de uma skill ou command compartilhado com o projeto: Read e LS leem (sem regra); nada grava; o resto do dado, fechado.
        const shared = sharedFolderVerdict(bare, input, who?.cwd ?? project?.dir ?? process.cwd(), sharedDirs())
        if (shared.refused) return { behavior: 'deny', message: shared.refused }
        if (shared.allowed) return { behavior: 'allow' }
        // 📸 A captura do navegador (ver `IFileToolDeps.captureDir`): o agente em worktree a tirava e o Read a recusava como dado do
        // gateway, enquanto o `read_file` a lia. Sinal de falha: `.tmp/<captura>.png (gateway data)`.
        const captures = who?.folder && who.asker.agentId ? join(who.folder.projectDir, '.tmp') : undefined
        if (bare === 'Read' && typeof input.file_path === 'string' && isCapture(captures, realOf(resolve(who!.cwd, input.file_path)))) return { behavior: 'allow' }
        // 📚 As pastas de skills e commands do PRÓPRIO projeto, numa worktree ou na pasta do projeto: o cerco já as abre para ler no terminal
        // (`readOnlyResourceDirs`), e o Read as recusava como dado do gateway (8 vezes numa semana, na .4). Só ler; a negação explícita
        // de uma regra e os nomes de segredo seguem valendo. Sinal de falha: `skills/<id>/… (gateway data)` ou
        // `no read rule allows "skills/…"` no projeto do agente (a segunda, na Clara em 27/12, que trabalha na pasta do projeto).
        const home = who?.folder?.projectDir ?? project?.dir
        if (bare === 'Read' && who && home && typeof input.file_path === 'string') {
          const target = realOf(resolve(who.cwd, input.file_path))
          const dir = readOnlyResourceDirs(home)
            .map(realOf)
            .find((item) => target.startsWith(item + sep))
          const rule = !dir
            ? undefined
            : this.permissions?.check(
                who.asker,
                { category: 'read', value: target, aliases: who.folder ? projectAliases(target, who.folder) : [relative(realOf(home), target)] },
                { log: false },
              ).rule
          if (dir && !deniedPath(target, dir) && rule?.decision !== 'deny') return { behavior: 'allow' }
        }
        // ⛔ Em qualquer agente, de projeto ou global: as nativas de arquivo nunca tocam .env, chaves nem os dados do gateway.
        // Na própria pasta, ela é a raiz (a do agente de projeto mora nos dados, fora da worktree): só os nomes protegidos valem.
        // 🖥️ O agente de máquina: a lista de proteção dele também (a instalação do gateway), a mesma das ferramentas do gateway.
        const machine = !!who && this.permissions?.layers?.(who.asker).machine === true
        const protectedPath = protectedPathOf(bare, input, folder.mine ?? project?.dir, folder.mine || !project ? undefined : who?.cwd, machine && !folder.mine)
        if (protectedPath) return { behavior: 'deny', message: `${protectedPath}: this file is protected.` }
        // ⛔ Bash, Grep e Glob do CLI rodam FORA do cerco e das regras (`terminal`/`read`/`write`, SYSTEM_RULES, Bash.Guard, rede
        // com token): leem o ambiente do gateway (/proc), o HOME e as pastas de outros agentes. Só o agente GLOBAL e `adminOnly`
        // (o admin do gateway) os tem; os demais usam as locais, que passam pelo mesmo caminho das regras.
        const unguarded = HOST_NATIVES[bare]
        // ⛔ O Bash nativo nem para o admin: roda sem cerco e lê `/proc/$PPID/environ`. O `run_bash` local cobre.
        if (unguarded && (bare === 'Bash' || !(adminOnly && !project))) {
          return { behavior: 'deny', message: `${bare}: unavailable to this agent (it runs on the server, outside the sandbox and the rules). Use ${unguarded}.` }
        }
        // ⛔ O Bash que só mostra uma variável secreta (ver `printsSecret`): use a variável, não a imprima.
        const printing = bare === 'Bash' ? printsSecret(String(input.command ?? ''), secretNames) : undefined
        if (printing) return { behavior: 'deny', message: `Refused: ${printing}. Use the variable in the command ($NAME), never print it.` }
        if (folder.mine) return { behavior: 'allow' }
        const refused = who && this.permissions ? this.fileRefusal(bare, input, who) : undefined
        if (refused) return { behavior: 'deny', message: refused }
        // ⛔ O WebFetch passa pelo MESMO portão de rede do cerco (loopback, porta do gateway, link-local/metadados, rede local só com regra exata).
        const fetchRefused = bare === 'WebFetch' ? await this.fetchRefusal(input, who) : undefined
        if (fetchRefused) return { behavior: 'deny', message: fetchRefused }
        // 🖥️ O agente de máquina não fica na pasta do projeto: as regras (e as do sistema, com os dados do gateway) já decidiram.
        return project && !machine ? this.confined(bare, input, project, who?.cwd) : { behavior: 'allow' }
      }

      return { behavior: 'deny', message: `Tool "${bare}" is not enabled for this agent.` }
    }
  }

  /**
   * As regras (`Permission.Policy`) nas nativas: leitura e escrita pelo caminho canônico, relativo à pasta; o WebFetch
   * pelo destino da URL (a regra de rede). ⚠️ O WebFetch roda no processo do CLI, fora do cerco: a regra é a trava.
   */
  private fileRefusal(
    bare: string,
    input: Record<string, unknown>,
    who: { asker: ReturnType<typeof askerOf>; cwd: string; root?: string; folder?: { dir: string; projectDir: string } },
  ): string | undefined {
    if (bare === 'WebFetch') {
      let target: URL
      try {
        target = new URL(String(input.url ?? ''))
      } catch {
        return 'WebFetch: invalid URL.'
      }
      const port = target.port || (target.protocol === 'http:' ? '80' : '443')
      const verdict = this.permissions!.check(who.asker, { category: 'network', value: `${target.hostname.replace(/^\[|\]$/g, '')}:${port}` }, { log: true })
      return verdict.allowed ? undefined : `WebFetch: ${verdict.reason}.`
    }
    const kind = bare === 'Read' ? 'read' : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(bare) ? 'write' : undefined
    if (!kind) return undefined
    for (const field of PATH_FIELDS[bare] ?? []) {
      const value = input[field]
      if (typeof value !== 'string' || !value) continue
      // O relativo resolve no `cwd` do CLI; a regra conta da raiz (a do projeto, quando o `cwd` é a pasta da conversa).
      const root = realOf(who.root ?? who.cwd)
      const target = realOf(resolve(who.cwd, value))
      const inside = relative(root, target)
      const path = inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : target
      // Numa worktree, o mesmo arquivo também a partir da pasta do projeto: é de lá que as regras do projeto costumam vir.
      const aliases = projectAliases(target, who.folder)
      const verdict = this.permissions!.check(who.asker, { category: kind, value: path, ...(aliases.length ? { aliases } : {}) }, { log: true })
      if (!verdict.allowed) return `${bare}: ${verdict.reason}.`
    }
    return undefined
  }

  /** O WebFetch contra o `NetworkGate` (o mesmo do cerco): resolve o host e recusa o que o portão recusa. */
  private async fetchRefusal(input: Record<string, unknown>, who?: { asker: ReturnType<typeof askerOf> }): Promise<string | undefined> {
    let target: URL
    try {
      target = new URL(String(input.url ?? ''))
    } catch {
      return 'WebFetch: invalid URL.'
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return 'WebFetch: only http and https.'
    const port = Number(target.port || (target.protocol === 'http:' ? '80' : '443'))
    const gate = networkGate()
    const token = gate.register((host, number) =>
      who && this.permissions ? this.permissions.check(who.asker, { category: 'network', value: `${host}:${number}` }) : { allowed: true, reason: 'sem regras' },
    )
    try {
      const verdict = await gate.decide(token, target.hostname, port)
      return verdict.allowed ? undefined : `WebFetch: ${verdict.reason}.`
    } finally {
      gate.release(token)
    }
  }

  /**
   * ⛔ O AGENTE DE PROJETO SÓ ALCANÇA A PASTA DELE: o Bash roda embrulhado no cerco do sistema operacional
   * (sem cerco, não roda), e as ferramentas de arquivo passam pelo filtro de caminho.
   */
  private async confined(bare: string, input: Record<string, unknown>, project: { projectId: string; dir: string }, cwd = project.dir): Promise<PermissionResult> {
    const issue = projectPathIssue(project.dir, cwd, bare, input)
    return issue ? { behavior: 'deny', message: `${issue}: this project's agent can only read and write inside its own folder.` } : { behavior: 'allow' }
  }

  /** Sem chave de API: o login do host, ou o token OAuth salvo no lugar da chave. */
  private subscriptionEnv(providerId: string): Record<string, string> {
    const connection = this.connections?.connection(providerId)
    if (this.connections && !connection) throw new UnavailableProviderError(providerId)
    // ⛔ Sem os conectores da conta claude.ai de quem fez o login (Docs, Drive…): com o login do host o CLI
    // os carregava, e eles apareciam para os agentes do gateway.
    // ⛔ Com o token do cofre, as conversas do CLI vão para o volume de dados (`claudeConfigDir`): no pod o HOME é só
    // leitura, o CLI não gravava a conversa e a mensagem seguinte falhava com "No conversation found". Com o login do
    // host (sem token), a pasta padrão: no macOS o Keychain procura o login por ela.
    return subscriptionEnv({
      HOME: process.env.HOME,
      CLAUDE_CODE_OAUTH_TOKEN: connection?.key,
      CLAUDE_CONFIG_DIR: connection?.key ? claudeConfigDir() : undefined,
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      ...CLI_PROCESS_ENV,
    })
  }

  async cancel(sessionId: string): Promise<void> {
    // O objeto Query não expõe `.abort()` — o que existe é o AbortController e `.close()`.
    this.store.get(sessionId)?.abort?.abort()
  }

  private buildBlocks(input: IMessageInput): { blocks: SDKUserMessage['message']['content']; warnings: string[] } {
    const files = input.files ?? []
    if (files.length === 0) return { blocks: input.text, warnings: [] }

    // Texto vazio não vira bloco: a API recusa bloco de texto vazio, e anexo sem frase é mensagem válida.
    const blocks: Exclude<SDKUserMessage['message']['content'], string> = input.text.trim() ? [{ type: 'text', text: input.text }] : []
    const warnings: string[] = []

    for (const file of files) {
      if (this.isImageType(file.mimeType)) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: file.mimeType, data: file.data } })
      } else if (file.mimeType === 'application/pdf') {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data } })
      } else {
        warnings.push(this.unsupported(file))
      }
    }

    return { blocks, warnings }
  }

  private unsupported(file: IFileAttachment): string {
    return `Attachment "${file.name}" (${file.mimeType}) is not supported by Claude and was skipped.`
  }

  private isImageType(mimeType: string): mimeType is TImageType {
    return (IMAGE_TYPES as readonly string[]).includes(mimeType)
  }

  private toArgs(input: unknown): Record<string, unknown> {
    return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  }

  private toEffort(reasoning: string | undefined): EffortLevel | undefined {
    return reasoningLevel(EProvider.CLAUDE, reasoning) as EffortLevel | undefined
  }
}

/**
 * ⛔ O que o processo do CLI sempre leva, com e sem conexão montada.
 *
 * - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0'`: o modo de limpeza do CLI DESLIGADO (explícito: no entrypoint `local-agent` ele
 *   liga sozinho). Ele tirava a credencial do CLI do ambiente dos subprocessos, mas, no Linux, também cercava o `cwd` e o HOME
 *   com bwrap: `package.json`, lockfiles, `.npmrc`, `node_modules/.bin`… viravam device ilegível dentro do comando e arquivo
 *   vazio no host — o Vitest e o esbuild, que sobem as pastas lendo `package.json`, abortavam. O que ele garantia, o gateway
 *   garante: o Bash nativo do CLI é sempre recusado (o terminal do agente é o `run_bash`, que roda no gateway, no cerco, com o
 *   ambiente de `terminalEnv` — sem nada do processo do CLI), os MCPs remotos são HTTP (nada é lançado), e a pasta de
 *   configuração do CLI (`claudeConfigDir`, nos dados do gateway; ou o `~/.claude`) fica no `denyRead` do cerco.
 * - `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1'`: o CLI não roda `git status` no `cwd` ao começar. Era o único programa que ele
 *   lançava sozinho, no host e fora do cerco — e o git executa o que o `.git/config` da pasta mandar (`core.fsmonitor`), agora
 *   com a credencial do CLI no ambiente.
 */
export const CLI_PROCESS_ENV = { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0', CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1' } as const

/**
 * O ambiente do subprocesso do CLI para uma conexão.
 *
 * ⚖️ OFICIAL: `ANTHROPIC_API_KEY`. COMPATÍVEL (OpenRouter e afins): `ANTHROPIC_BASE_URL` mais a chave
 * como `ANTHROPIC_AUTH_TOKEN` (Bearer), com `ANTHROPIC_API_KEY` VAZIA — é o que esses gateways
 * documentam, e o que impede o CLI de mandar a chave no cabeçalho da Anthropic a um terceiro.
 */
export function cliEnv(connection: { key: string; baseUrl?: string; compatible: boolean }): Record<string, string | undefined> {
  // ⛔ Ambiente MÍNIMO, nunca `{ ...process.env }`: com `sdk:Bash`/`sdk:Read` o CLI levaria as outras chaves,
  // o `AUTH_SECRET` e o `SECRETS_KEY`. O `cwd` é o da conversa.
  // ⚖️ `CLAUDE_CONFIG_DIR` no volume de dados: as conversas do CLI sobrevivem ao reinício (no pod o HOME é só
  // leitura) — é o que deixa a retomada continuar com a memória dele —, e ele não lê a configuração pessoal do
  // `~/.claude` de quem roda o gateway (MCPs, CLAUDE.md).
  const base = subscriptionEnv({ HOME: process.env.HOME, CLAUDE_CONFIG_DIR: claudeConfigDir(), ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ...CLI_PROCESS_ENV })
  if (!connection.compatible) return { ...base, ANTHROPIC_API_KEY: connection.key }

  return { ...base, ANTHROPIC_BASE_URL: connection.baseUrl, ANTHROPIC_AUTH_TOKEN: connection.key, ANTHROPIC_API_KEY: '' }
}

/**
 * O `PreToolUse` com a decisão do portão: nega o que o portão nega e aplica o `updatedInput` (o Bash cercado).
 *
 * ⛔ O portão que LANÇA nega: para `Read`/`Glob`/`Grep` este hook é a única conferência, e um erro de hook não pode virar "sem decisão".
 */
export function preToolUse(gate: CanUseTool, loop: (tool: string, args: unknown) => string | undefined = () => undefined): HookCallback {
  return async (input, _toolUseId, { signal }) => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const repeated = loop(input.tool_name, input.tool_input ?? {})
    if (repeated) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: repeated } }
    const decision = await Promise.resolve()
      .then(() => gate(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, { signal, toolUseID: input.tool_use_id } as Parameters<CanUseTool>[2]))
      .catch((error: unknown) => {
        console.error(`[claude] o portão falhou em ${input.tool_name}: ${error instanceof Error ? error.message : String(error)}`)
        return { behavior: 'deny' as const, message: 'The permission check failed: the tool did not run.' }
      })
    if (decision?.behavior === 'allow')
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', ...(decision.updatedInput ? { updatedInput: decision.updatedInput } : {}) } }
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision && 'message' in decision ? decision.message : 'denied' },
    }
  }
}

/**
 * A janela de contexto do modelo DA CONVERSA, como o runtime a informa no `result` (`modelUsage`, uma entrada por modelo
 * usado no turno: o da conversa e os dos subagentes). A chave pode vir com sufixo (`claude-opus-5-5[1m]`) ou datada.
 * Sem entrada do modelo da conversa, nada: a janela de um subagente não é a dela.
 */
export function windowOf(modelUsage: Record<string, { contextWindow?: number }> | undefined, model: string): { contextWindow?: number } {
  const bare = (id: string) => id.replace(/\[.*\]$/, '')
  const entries = Object.entries(modelUsage ?? {})
  const match = entries.find(([id]) => id === model) ?? entries.find(([id]) => bare(id) === model || bare(id).startsWith(`${model}-`))
  const window = match?.[1].contextWindow
  return typeof window === 'number' && window > 0 ? { contextWindow: window } : {}
}

/**
 * O `PostToolUse` das nativas: o resultado passa pela máscara (`deep`: cada texto dentro dele) e só vai ao modelo trocado se
 * algo mudou. As ferramentas do gateway (`mcp__…`) já saem mascaradas por quem as roda.
 */
export function postMask(mask: { deep<T>(value: T, sessionId?: string): T }, sessionId: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse' || input.tool_name.startsWith('mcp__')) return {}
    try {
      const masked = mask.deep(input.tool_response, sessionId)
      if (JSON.stringify(masked) === JSON.stringify(input.tool_response)) return {}
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: masked } }
    } catch {
      return {}
    }
  }
}

/** Quanto a mensagem do meio do turno espera o SDK lê-la; passou disso, vai como contexto do resultado. */
const FEED_WAIT_MS = 2_000

/**
 * A entrada do SDK num turno: a mensagem que o abriu e as que chegam com ele rodando (`push`), até `held`.
 *
 * ⚖️ A MENSAGEM DO MEIO DO TURNO É MENSAGEM. Antes ela ia como contexto do resultado da ferramenta, com um rótulo "da pessoa":
 * o modelo aprende a desconfiar de ordem que vem em resultado de ferramenta, e com razão. Em 27/12, na .4, a Maya recusou
 * assim um recado e um "continuar", e pediu a confirmação no chat. Pela entrada do SDK ela entra no mesmo turno, antes da
 * próxima chamada ao modelo, com o papel de quem escreve. O contexto do resultado fica só para quando a entrada já fechou.
 * Sinal de falha: o agente responde que a mensagem "chegou dentro do resultado de uma ferramenta".
 */
export class TurnFeed {
  private first?: SDKUserMessage
  private held: Promise<void> = Promise.resolve()
  private closed = true
  private waiting: Array<{ text: string; read: () => void }> = []
  private wake: () => void = () => undefined

  open(content: SDKUserMessage['message']['content'], held: Promise<void>): void {
    this.first = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
    this.held = held
    this.closed = false
    void held.then(() => {
      this.closed = true
      this.wake()
    })
  }

  /** `true` = o SDK leu a mensagem; `false` = a entrada fechou ou não a leu a tempo (ela não vai mais por aqui). */
  async push(text: string, waitMs = FEED_WAIT_MS): Promise<boolean> {
    if (this.closed) return false
    return new Promise<boolean>((resolve) => {
      const item = { text, read: () => (clearTimeout(timer), resolve(true)) }
      const giveUp = () => {
        const at = this.waiting.indexOf(item)
        if (at < 0) return
        this.waiting.splice(at, 1)
        resolve(false)
      }
      const timer = setTimeout(giveUp, waitMs)
      this.waiting.push(item)
      this.wake()
    })
  }

  async *messages(): AsyncGenerator<SDKUserMessage> {
    if (this.first) yield this.first
    while (!this.closed) {
      const item = this.waiting.shift()
      if (!item) {
        await new Promise<void>((resolve) => {
          this.wake = resolve
          if (this.closed || this.waiting.length) resolve()
        })
        continue
      }
      // `next`: entra antes da próxima chamada ao modelo. O SDK a escreve ao CLI assim que a recebe:
      // no `setImmediate` ela já saiu, antes da resposta do gancho.
      const sent = { type: 'user' as const, message: { role: 'user' as const, content: item.text }, parent_tool_use_id: null, priority: 'next' as const }
      setImmediate(item.read)
      yield sent
    }
  }
}

/**
 * O `PostToolUse` de toda ferramenta do agente: a mensagem que chegou com o turno rodando entra como mensagem (ver `TurnFeed`).
 * A ferramenta de um subagente não a tira da fila: quem conversa com a pessoa é o agente, não ele.
 */
export function postInterjection(take: () => string[], push: (text: string) => Promise<boolean>): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse' || input.agent_id) return {}
    const arrived = take()
    if (arrived.length && (await push(interjectionRound(arrived)))) return {}
    return arrived.length ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: interjectionNote(arrived) } } : {}
  }
}

/** Quanto o aviso de MCP espera o `init` do turno: o `init` vem antes do pedido, isto é só a rede se ele faltar. */
const MCP_NOTE_WAIT_MS = 5_000

/** O `UserPromptSubmit`: o aviso dos MCPs que não ligaram vai ao modelo junto com o pedido. */
export function mcpPendingContext(note: Promise<string | undefined>, waitMs: number = MCP_NOTE_WAIT_MS): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'UserPromptSubmit') return {}
    const stop = new AbortController()
    const late = sleep(waitMs, undefined, { signal: stop.signal }).catch(() => undefined)
    const text = await Promise.race([note, late]).finally(() => stop.abort())
    return text ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } } : {}
  }
}

/** As nativas do Claude que editam arquivo: as que ganham o diagnóstico. */
const EDIT_NATIVES = new Set(['Write', 'Edit', 'MultiEdit'])

/** O `PostToolUse` das nativas de edição: o diagnóstico do arquivo vai ao modelo como contexto do resultado. */
function postEdit(diagnose: (file: string) => Promise<string | undefined>): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse' || !EDIT_NATIVES.has(input.tool_name)) return {}
    const file = (input.tool_input as { file_path?: unknown } | undefined)?.file_path
    if (typeof file !== 'string' || !file) return {}
    const note = await diagnose(file)
    return note ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } } : {}
  }
}

/** Onde o CLI do Claude guarda configuração e conversas: `<dados>/claude-cli` (no pod, o PVC). O CLI cria a pasta. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), 'claude-cli')
}

/** O tamanho do nome de pasta que o CLI guarda inteiro (acima, corta e põe um sufixo). */
const CLI_SLUG_MAX = 200

/** O CLI ainda tem a conversa `id`? (`<config>/projects/<qualquer pasta>/<id>.jsonl`). */
export function cliSessionExists(id: string, root = claudeConfigDir(), cwd?: string): boolean {
  const projects = join(root, 'projects')
  if (!existsSync(projects)) return false
  // Com o `cwd`: só a pasta dele (o nome que o CLI dá, do caminho como veio e do real), que é onde o `resume` procura. ⚠️ Nome
  // longo o CLI corta (e põe um sufixo): vale o começo.
  const wanted = cwd ? [...new Set([cwd, realOf(cwd)].map((path) => path.replace(/[^a-zA-Z0-9]/g, '-')))] : undefined
  const fits = (dir: string) => !wanted || wanted.some((slug) => dir === slug || (slug.length > CLI_SLUG_MAX && dir.startsWith(slug.slice(0, CLI_SLUG_MAX))))
  return readdirSync(projects).some((dir) => fits(dir) && existsSync(join(projects, dir, `${id}.jsonl`)))
}

/** O texto de um `tool_result` (string ou blocos), para a mensagem de erro. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return (
      content
        .map((block) => (block && typeof block === 'object' && 'text' in block ? String(block.text) : ''))
        .join('\n')
        .trim() || 'tool failed'
    )
  return 'tool failed'
}

/** O caminho protegido que uma nativa de arquivo do Claude pediu (ver `deniedPath`), ou nada. Glob relativo não aponta para fora. */
function protectedPathOf(toolName: string, input: Record<string, unknown>, root = PROTECTED_ROOT, cwd?: string, machine = false): string | undefined {
  for (const field of PATH_FIELDS[toolName] ?? []) {
    const value = input[field]
    if (typeof value !== 'string' || !value || ((field === 'pattern' || field === 'glob') && !isAbsolute(value))) continue
    // O relativo resolve onde o CLI resolve: no `cwd` dele (a pasta da conversa), quando é outro que a raiz.
    const abs = resolve(cwd ?? (root === PROTECTED_ROOT ? process.cwd() : root), value)
    const reason = deniedPath(abs, root, machine)
    if (reason) return `${toolName}: ${value} (${reason})`
    if (WRITE_TOOLS.has(toolName) && isResourceFilePath(abs)) return `${toolName}: ${value} (resource files are read-only: edit them in the gateway)`
  }
  return undefined
}

/** As nativas que só leem e que a pasta compartilhada admite (Grep e Glob rodam no servidor, fora do cerco: ficam de fora). */
const SHARED_READ_TOOLS = new Set(['Read', 'LS'])

/**
 * ⛔ A PASTA COMPARTILHADA nas nativas de arquivo: com TODOS os caminhos dentro de pastas de itens compartilhados com o
 * projeto, `Read` e `LS` passam (`allowed`), conferidos os nomes protegidos; qualquer outra ferramenta recusa (`refused`).
 * Caminho misto ou fora delas segue o fluxo normal (e o filtro do projeto o recusa).
 */
function sharedFolderVerdict(toolName: string, input: Record<string, unknown>, cwd: string, dirs: readonly string[]): { refused?: string; allowed?: true } {
  if (!dirs.length) return {}
  const real = dirs.map((dir) => realOf(resolve(dir)))
  let paths = 0
  let inside = 0
  for (const field of PATH_FIELDS[toolName] ?? []) {
    const value = input[field]
    if (typeof value !== 'string' || !value || ((field === 'pattern' || field === 'glob') && !isAbsolute(value))) continue
    paths += 1
    const abs = realOf(resolve(cwd, value))
    const dir = real.find((item) => abs === item || abs.startsWith(item + sep))
    if (!dir) continue
    if (!SHARED_READ_TOOLS.has(toolName))
      return { refused: `${toolName}: ${value} (this folder is read-only here: shared resource files are edited in the gateway by the project that owns them)` }
    const reason = deniedPath(abs, dir)
    if (reason) return { refused: `${toolName}: ${value} (${reason})` }
    inside += 1
  }
  return paths > 0 && inside === paths ? { allowed: true } : {}
}

/**
 * ⛔ A PASTA PRIVADA nas nativas de arquivo: um caminho na pasta de OUTRO agente recusa a chamada; todos na do próprio
 * (`mine`, a pasta: a privada ou o `$TMPDIR` dele, ver `ownScratch`) dispensam as regras e valem pela capacidade (gravar pede `write`). Glob relativo não sai do cwd.
 */
function agentFolderVerdict(toolName: string, input: Record<string, unknown>, cwd: string, own: IOwnFolder | undefined, scratch?: IOwnFolder): { refused?: string; mine?: string } {
  let paths = 0
  const mine: string[] = []
  for (const field of PATH_FIELDS[toolName] ?? []) {
    const value = input[field]
    if (typeof value !== 'string' || !value || ((field === 'pattern' || field === 'glob') && !isAbsolute(value))) continue
    paths += 1
    const abs = realOf(resolve(cwd, value))
    const inScratch = !!scratch && (abs === scratch.dir || abs.startsWith(scratch.dir + sep))
    const owner = inScratch ? undefined : agentFolderOwner(abs)
    if (!owner && !inScratch) continue
    if (!own || (owner && realOf(owner.dir) !== realOf(own.dir))) return { refused: `${toolName}: ${value} (private folder of another agent: only that agent reaches it)` }
    if (WRITE_TOOLS.has(toolName) && !own.write) return { refused: `${toolName}: ${value} (your folder is read-only for you: writing in it needs the Write files capability)` }
    mine.push(inScratch ? scratch!.dir : own.dir)
  }
  // Todos na MESMA pasta: ela vira a raiz da conferência.
  return paths > 0 && mine.length === paths && mine.every((dir) => dir === mine[0]) ? { mine: mine[0] } : {}
}

/** O nome das ferramentas no Claude: as do gateway com o prefixo do servidor local; as nativas, sem prefixo. */
export const CLAUDE_TOOL_NAMES = `## Tool names
Here the gateway's tools carry the prefix \`mcp__${LOCAL_SERVER_NAME}__\` (e.g. \`mcp__${LOCAL_SERVER_NAME}__use_resource\`, \`mcp__${LOCAL_SERVER_NAME}__read_doc\`); native tools (Read, Write, Edit, Bash, Glob, Grep) have no prefix. When a text names a tool by its short name, call it by the full name in your list.`

/** As nativas do CLI que rodam no servidor sem cerco, e o que o agente usa no lugar. */
const HOST_NATIVES: Readonly<Record<string, string>> = {
  Bash: 'run_bash',
  Grep: 'search_files',
  Glob: 'list_files',
}

/** As nativas que gravam: nas pastas de arquivos de recurso, recusadas. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** Agente global: nenhuma pasta liberada dentro dos dados do gateway. O de projeto libera a pasta dele (o cerco faz o resto). */
const PROTECTED_ROOT = '/nonexistent-root'
