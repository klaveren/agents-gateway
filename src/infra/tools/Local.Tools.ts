import { afterBoardChange, type IBoardWaitDesk, settleWait, WAIT_SCHEMA } from './Board.Wait'
import { type IContextDesk, switchContextTool } from './Context.Tool'
import { BOARD_SECTIONS, boardEntryMarkdown, boardListMarkdown, planListMarkdown, statusFilter, touchedLine } from '@domain/models/BoardRead.Model'
import { applyPanelOp, BOARD_TOOL, IConversationPanel, PANEL_ITEM_STATUSES, plansMarkdown, TPanelOp } from '@domain/models/ConversationPanel.Model'
import { PLAN_TOOL } from '@domain/models/ConversationPlan.Model'
import { printsSecret } from '@domain/models/ResourceSecret.Model'
import { terminalEnv } from '@domain/Agent.Identity'
import type { IPermissionAsker, IPermissionChecker } from '@application/Permissions.Service'
import { accountOpensHost } from '@domain/AccountHosts.Policy'
import { cercoPlan, hiddenWriteNote, ICercoBase, ICercoPlan, machinePlan, repositoryFolders } from '@domain/Cerco.Plan'
import { carveDenied, ICercoLaunchRequest, setCercoLauncher } from '@infra/sandbox/Cerco.Launcher'
import { definesGitAlias, ENV_FILE_PATTERNS, hasGitDeny, matches, pathMatches, SECRET_TEMPLATES } from '@domain/Permission.Policy'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { pagedText, plainFileRead, readBudgetChars as defaultReadBudget } from '@domain/Reading.Policy'
import { type IWorktreePlace, mainRepositoryNote } from '@domain/Worktree.Policy'
import { exec } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { envSecrets } from '@domain/Env.File'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, posix, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { deniedGatewayPorts, gatewayHttpPort, gatewayReachOn } from '@infra/permissions/Gateway.Reach'
import { networkGate } from '@infra/permissions/Network.Gate'
import { analyzeShell, type IShellCommand, opaqueRefusal } from '@infra/permissions/Shell.Parse'
import { bashPolicy, privilegedOf, PRIVILEGE_ESCALATION, remoteOf, sshRemoteStart, transportRefusal, truncate, type IBashPolicy } from './Bash.Guard'
import { allowTerminalRules, exactRemoteRule, lockRefusal, REMOTE_PLAIN_WORD, remoteShape, remoteSudoGap } from './Lock.Guard'
import { projectWorkspacePath, subscriptionEnv, workspaceFor } from '@infra/adapters/support/Subscription.Workspace'
import { cliToolResultDirs } from '@infra/adapters/support/Cli.ToolResults'
import { projectAliases, repositoryDirs } from '@infra/workspace/Work.Folder'
import type { IHostApprovals } from '@application/HostApprovals.Service'
import { commandDirOf, ISshKitIdentity, removeSshKit, writeSshKit, writeSshRoute } from '@infra/accounts/Ssh.Kit'
import { commandLimits } from '@infra/sandbox/Command.Limits'
import { processRegistry } from '@infra/system/Process.Registry'
import { CLUSTER_SECRET_REFUSAL, dumpsClusterSecret } from '@domain/Secret.Mask'
import { BACKGROUND_LIMITS, backgroundMaxProcesses, BackgroundProcesses, backgroundProcesses, clipOutput, startCommand, tailOf } from './Background.Processes'
import { agentScratchKey, CONNECTOR_NAME, IProjectSandbox, ownScratch, projectSandbox, SANDBOX_SHELL, scratchDirs } from '@infra/sandbox/Project.Sandbox'
import { DOC_KINDS, IProjectDoc, READ_DOC_TOOL, SEARCH_DOCS_TOOL, TDocKind, TDocStatus } from '@domain/models/ProjectDoc.Model'
import { IDocHit } from '@domain/ports/GuidanceRepository.Port'
import { SEARCH_RESOURCES_TOOL, TUsableKind, USABLE_KINDS, USE_RESOURCE_TOOL } from '@domain/models/Resource.Model'
import { IBuilderDraft } from '@domain/models/Protocol.Model'
import { builderKindOf, PROPOSE_DRAFT_TOOL } from '@domain/Builder.Agents'
import { ITodoItem, todoIssues, todoText, UPDATE_TODOS_TOOL } from '@domain/models/ConversationTodo.Model'
import { renderDocumentTool } from './Document.Tool'
import { generateImageTool, type IImageSetup } from './Image.Tool'
import { listNotifyTool, notifyTool, type INotifyDesk } from './Notify.Tool'
import { browserProfileTool, type IBrowserProfileDesk } from './BrowserProfile.Tool'
import type { IDocumentTemplate } from '@infra/documents/Document.Renderer'
import {
  deliverFileTool,
  type IFileDeliveries,
  type IFileToolDeps,
  type IOwnFolder,
  localFileReader,
  localFileWriter,
  makeFileTools,
  realOf,
  type TAgentFileReader,
  type TAgentFileWriter,
} from './File.Tools'
import type { IEditDiagnostics } from './Edit.Diagnostics'
import type { IAgentDiagnostics } from '@domain/models/Agent.Model'
import { ILocalTool, IToolResult } from './Tool.Types'
import { fetchUrlTool } from './Web.Fetch'
import { processesTool } from './Project.Processes'
import { discoveredGitSync } from '@infra/workspace/Git.Safe'
import { gitGuard, IGitGuardOptions } from './Git.Guard'
import { IImportDesk, IRepositoryBrowser, makeImportTools } from './Import.Tools'
import { makeWatchTools, type WatchDesk } from './Watch.Tools'
import { WATCH_LIMITS } from '@domain/models/Watch.Model'

export interface IExecOptions {
  cwd: string
  timeout: number
  maxBuffer: number
  env: Record<string, string>
  /** O shell da linha; o comando cercado (`Project.Sandbox`) é montado para o bash. */
  shell?: string
}

export type TExec = (command: string, options: IExecOptions) => Promise<{ stdout: string; stderr: string }>
export type TFetchHtml = (query: string) => Promise<string>

/** Quem lê um documento para a conversa (o `GuidanceService`). */
export interface IDocReader {
  readDoc(id: string, projectId?: string): IProjectDoc | undefined
  /**
   * O documento que o agente lê pelo anexo, e por onde (ver `GuidanceService.attachedDoc`): anexado a uma skill ou
   * command que ele pode carregar, ou a um documento que ele já pode ler (`doc`).
   */
  attachedDoc?(id: string, agentId?: string, projectId?: string): { doc: IProjectDoc; via: Array<{ kind: 'skill' | 'command' | 'doc'; id: string }> } | undefined
  /** O texto que o agente recebe: o documento e os anexos dele (ver `GuidanceService.docText`). Ausente = só o documento. */
  docText?(doc: IProjectDoc, projectId?: string): string
  /** A busca de texto (ver `GuidanceService.searchDocs`). Ausente = sem `search_docs`. */
  searchDocs?(query: string, projectId?: string, kind?: TDocKind): IDocHit[]
}

/** Quem confere o rascunho do construtor sem gravar (o `GuidanceService`). */
export interface IDraftChecker {
  draftIssues(draft: IBuilderDraft, projectId?: string): { issues: Array<{ field: string; message: string }>; updates: boolean; id?: string; projectId?: string }
  /** O rascunho de agente (assíncrono: confere o registro com as regras do cadastro). Ausente = sem rascunho de agente. */
  agentDraftIssues?(draft: IBuilderDraft): Promise<{ issues: Array<{ field: string; message: string }>; updates: boolean; id?: string; projectId?: string }>
}

/** Quem carrega e busca os recursos do agente: skills, commands e triggers (o `GuidanceService`). */
export interface IResourceLoader {
  loadResource(kind: TUsableKind, id: string, agentId?: string): string | undefined
  searchResources?(query: string, kind: TUsableKind | undefined, agentId?: string): Array<{ kind: TUsableKind; id: string; description: string }>
  /** O tipo de um recurso pelo id (para o trigger `<recurso>/<trigger>` passar pela regra da skill dona). */
  resourceKindOf?(id: string): 'skill' | 'command' | undefined
}

export interface ILocalToolDeps {
  exec?: TExec
  fetchHtml?: TFetchHtml
  policy?: IBashPolicy
  /** O cerco do agente de projeto (ver `Project.Sandbox`). Ausente = o do processo. */
  sandbox?: IProjectSandbox
  /** Os recursos do agente (skills, commands, triggers). Ausente = sem `use_resource` nem `search_resources`. */
  resources?: IResourceLoader
  /** Os documentos (specs e ADRs). Ausente = sem `read_doc`. */
  docs?: IDocReader
  /** O conferente dos rascunhos do construtor. Ausente = sem `propose_draft`. */
  drafts?: IDraftChecker
  /** O modo importação do construtor (ver `Import.Tools`). Ausente = sem as ferramentas de importação. */
  imports?: IImportDesk
  /** A leitura do repositório pelo construtor fora do Importador (ver `Import.Tools`). Ausente = só o do Importador lê. */
  repositoryBrowse?: IRepositoryBrowser
  /** Onde fica a lista de tarefas da conversa (o repositório de conversas). Ausente = sem `update_todos`. */
  todos?: ITodoStore
  /** O painel da conversa (ver `ConversationPanel.Model`) e o turno em curso de cada conversa. Ausente = sem a ferramenta. */
  panels?: {
    get(sessionId: string): Promise<IConversationPanel>
    save(sessionId: string, panel: IConversationPanel): Promise<void>
    turnOf?(sessionId: string): number | undefined
    /** As esperas dos itens bloqueados (ver `Board.Wait`). Ausente = bloquear só com o motivo. */
    waits?: IBoardWaitDesk
  }
  /** Os arquivos entregues à pessoa (ver `ConversationFile.Model`). Ausente = sem `deliver_file`. */
  deliveries?: IFileDeliveries
  /**
   * Recebe a leitura dos arquivos do agente que vão a um MCP (ver `LocalFile.Arguments`), com as MESMAS travas das
   * ferramentas de arquivo. Ausente = ninguém a recebe (o caminho segue ao MCP como veio).
   */
  onFileReader?: (reader: TAgentFileReader) => void
  /**
   * Recebe a gravação, na pasta do agente, do arquivo que um MCP entrega por link (ver `RemoteFile.Results`), com as travas de
   * escrita da própria pasta. Ausente = o gateway não anuncia que baixa (o MCP segue como antes).
   */
  onFileWriter?: (writer: TAgentFileWriter) => void
  /** 📄 O modelo do documento do projeto (ver `render_document`). Ausente = o padrão. */
  documentTemplate?: (projectId: string | undefined) => IDocumentTemplate | undefined
  /** 🖼️ O modelo de imagem das Configurações (ver `generate_image`). Ausente = sem a ferramenta. */
  images?: IImageSetup
  /** 💬 As mensagens para as pessoas (ver `notify`). Ausente = sem a ferramenta. */
  messages?: INotifyDesk
  /** 🌐 Os perfis guardados do navegador (ver `browser_profile`). Ausente = sem a ferramenta. */
  browserProfiles?: IBrowserProfileDesk
  /** 🧭 Trocar o contexto da própria conversa (ver `switch_context`). Ausente = sem a ferramenta. */
  contexts?: IContextDesk
  /** O balcão das vigias (ver `Watch.Tools`). Ausente = sem `watch_start`, `wake_me`, `watch_list` nem `watch_stop`. */
  watches?: WatchDesk
  /**
   * 🖥️ A aprovação da pessoa para o comando que o cerco sempre recusa (o `sudo`, o que apaga ou desliga a máquina), só no
   * agente de máquina: aprovado, roda fora do cerco (ver `HostApproval.Model`). Ausente = a recusa de sempre.
   */
  hostApprovals?: IHostApprovals
  /** As permissões dos agentes (ver `Permission.Policy`). Ausente = sem regras (só as travas fixas valem). */
  permissions?: IPermissionChecker
  /** As variáveis de ambiente fixas de cada agente (o campo `env` dele). Ausente = nenhuma. */
  agentEnv?: (agentId: string, conversationProjectId?: string) => Readonly<Record<string, string>> | undefined
  /** O tempo e a saída do terminal de cada agente (o campo `terminal` dele). Ausente = o global. */
  agentTerminal?: (agentId: string) => { timeoutSeconds?: number; maxOutputChars?: number } | undefined
  /** ⛔ A pasta privada do agente e o que ele faz nela (ver `agentFolderAccess`): a ferramenta de arquivo e o cerco a abrem. */
  agentFolder?: (agentId: string, conversationProject?: string) => IOwnFolder | undefined
  /** ⛔ Os ids dos agentes do gateway: o rascunho (`.home/<id>`) de cada um é criado antes do comando (ver `claimScratch`). */
  agentIds?: () => string[]
  /**
   * ⛔ As pastas de arquivos das skills e commands que outro projeto COMPARTILHOU com o projeto da conversa (ver
   * `sharedResources`): só leitura, uma por item, lidas a cada chamada. Ausente = nenhuma.
   */
  sharedFolders?: (projectId: string | undefined, agentId?: string) => string[]
  /** Os processos em segundo plano (ver `Background.Processes`). Ausente = o do processo. */
  processes?: BackgroundProcesses
  /** 🌿 As travas de git desta instalação (as Configurações), lidas a cada comando. Ausente = nenhuma. */
  gitGuard?: () => IGitGuardOptions
  /** A máscara de segredos (ver `Secret.Masker`). Ausente = a saída vai como saiu. */
  mask?: ILocalMask
  /**
   * ⛔ As variáveis secretas do agente e das skills e commands carregados (ver `ResourceSecrets.Service`): o valor entra no
   * ambiente do comando, nunca na linha dele. Ausente = sem variáveis.
   */
  secrets?: {
    envFor(agentId: string | undefined, sessionId: string | undefined, conversationProject?: string): { env: Record<string, string> }
    sources(agentId: string | undefined, sessionId: string | undefined, conversationProject?: string): Array<{ name: string }>
    markLoaded(sessionId: string | undefined, kind: 'skill' | 'command', id: string): void
  }
  /** O detector de laço (ver `Loop.Guard`): recusa a chamada repetida antes de ela rodar. Ausente = sem detector. */
  loops?: { check(sessionId: string | undefined, tool: string, args: unknown): string | undefined }
  /** O diagnóstico depois de editar (ver `Edit.Diagnostics`): vai junto do `write_file`/`edit_file`. Ausente = nenhum. */
  diagnostics?: IEditDiagnostics
  /** O diagnóstico de cada agente (o campo `diagnostics` dele). Ausente = desligado. */
  agentDiagnostics?: (agentId: string) => IAgentDiagnostics | undefined
  /** As contas do projeto que vão para cada comando (ver `ProjectAccounts.Service`). Ausente = nenhuma. */
  accounts?: {
    commandEnv(projectId: string, allowed: (id: string) => boolean): Promise<{ env: Record<string, string>; problems: string[]; ssh?: ISshKitIdentity[]; hosts?: string[] }>
    /** A assinatura com a chave SSH importada (`ssh_sign`). Ausente = sem a ferramenta. */
    sign?(projectId: string, id: string, namespace: string, data: string): Promise<string>
  }
}

/** A branch atual da pasta (o alvo do `git push` sem refspec); fora de um repositório, nada. */
function currentBranchOf(dir: string): string | undefined {
  const branch = discoveredGitSync(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 })?.trim()
  return branch && branch !== 'HEAD' ? branch : undefined
}

/** Quem pede, a partir do contexto do turno: o agente e o projeto da CONVERSA. */
export function askerOf(context: IExecutionContext | undefined) {
  const projectId = context?.conversationProjectId ?? context?.projectId
  return { ...(context?.agentId ? { agentId: context.agentId } : {}), ...(projectId ? { projectId } : {}), ...(context?.sessionId ? { sessionId: context.sessionId } : {}) }
}

export interface ITodoStore {
  saveTodos?(sessionId: string, items: ITodoItem[]): Promise<void>
}

const EXEC_BUFFER_BYTES = 1024 * 1024
/** As ferramentas que editam arquivo: as que ganham o diagnóstico. */
const EDIT_TOOLS = new Set(['write_file', 'edit_file'])

const defaultExec: TExec = promisify(exec) as unknown as TExec

const defaultFetchHtml: TFetchHtml = async (query) => {
  const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  })
  if (!response.ok) throw new Error(`DuckDuckGo answered ${response.status}`)
  return response.text()
}

/**
 * O toolset embutido do gateway.
 *
 * Existe para que o gateway continue útil sem nenhum MCP server no ar — foi a falta
 * disso que motivou o revert da primeira tentativa de MCP real. Cada Agents SDK
 * registra estas mesmas implementações no seu próprio formato.
 */
export function makeLocalTools(deps: ILocalToolDeps = {}): ILocalTool[] {
  const run = deps.exec ?? defaultExec
  const fetchHtml = deps.fetchHtml ?? defaultFetchHtml
  const policy = deps.policy ?? bashPolicy()
  const sandbox = deps.sandbox ?? projectSandbox()
  const processes = deps.processes ?? backgroundProcesses()

  /**
   * ⛔ O TERMINAL COM PERMISSÕES, em duas travas:
   * 1. a ANÁLISE: cada comando da linha (`git status; rm -rf x` são dois) passa pela regra de terminal, e cada
   *    redirecionamento pela de leitura ou escrita; o que não dá para analisar (`eval`, nome vindo de variável) é negado;
   * 2. o CERCO montado das mesmas regras (`Cerco.Plan`): o que rodou só lê e grava o que elas liberam — um `node -e`
   *    lendo o `.env` falha no sistema operacional —, e a rede só sai pela porta do gateway, destino a destino.
   * Vale para TODO agente; sem cerco no servidor, o terminal fica bloqueado.
   */
  // Os arquivos na MESMA pasta do `run_bash`: a do projeto, ou a da conversa (ou o `BASH_CWD`).
  const fileRoot = (context?: IExecutionContext) =>
    context?.workFolder?.dir ?? (context?.projectId ? workspaceFor(context.projectId, '') : policy.cwd || workspaceFor(undefined, context?.sessionId ?? 'files'))
  const masked = (text: string, context: IExecutionContext | undefined) => (deps.mask ? deps.mask.text(text, context?.sessionId) : text)

  /** As variáveis fixas do agente que chama (ver `IAgent.env`). */
  function envOf(context: IExecutionContext | undefined): Readonly<Record<string, string>> | undefined {
    return context?.agentId ? deps.agentEnv?.(context.agentId, context.conversationProjectId ?? context.projectId) : undefined
  }

  /** A pasta do servidor que nenhum comando lê (a de dados do cerco); sem o cerco que a diga (testes), uma temporária. */
  const runDir = () => sandbox.runDir?.() ?? join(tmpdir(), 'gateway-run')

  /**
   * ⛔ Os logs dos comandos, por CONVERSA, na pasta do servidor — o gateway é quem grava e quem lê (`bash_logs`), então
   * nenhum comando alcança o de outra conversa (no `.cache` do projeto, dividido, qualquer agente lia o log sem máscara).
   */
  const logDirOf = (sessionId: string | undefined) => join(runDir(), 'logs', (sessionId ?? 'sem-conversa').replace(/[^A-Za-z0-9_-]/g, '_'))

  /** O tempo e a saída deste agente (o campo `terminal` dele), ou o global. */
  function terminalOf(context: IExecutionContext | undefined): { timeoutMs: number; maxOutputChars: number } {
    const own = context?.agentId ? deps.agentTerminal?.(context.agentId) : undefined
    return {
      timeoutMs: own?.timeoutSeconds ? own.timeoutSeconds * 1000 : policy.timeoutMs,
      maxOutputChars: own?.maxOutputChars ?? policy.maxOutputChars,
    }
  }

  /**
   * O comando pronto para rodar CERCADO: a análise por partes, o cerco das regras, as contas do projeto e o token de rede.
   * ⛔ Quem recebe é dono de chamar `release` quando o processo sair (o token morre, o kit SSH sai).
   */
  async function prepareSandboxed(
    command: string,
    context: IExecutionContext | undefined,
    permissions: IPermissionChecker,
    kind: 'run' | 'background' = 'run',
    /** 🧱 Um processo do GATEWAY no cerco do agente (ver `Cerco.Launcher`): sem a política de texto do terminal. */
    launch?: Omit<ICercoLaunchRequest, 'command' | 'context'>,
  ): Promise<IPrepared | IToolResult> {
    const asker = askerOf(context)
    const folder = context?.workFolder
    const root = realOf(folder?.dir ?? (context?.projectId ? workspaceFor(context.projectId, '') : policy.cwd || workspaceFor(undefined, context?.sessionId ?? 'run_bash')))
    // O rascunho (HOME, caches, as contas) fica na pasta do projeto, fora da worktree; o `.git` comum entra no cerco.
    const own = context?.agentId ? deps.agentFolder?.(context.agentId, context.conversationProjectId) : undefined
    const shared = [...(deps.sharedFolders?.(asker.projectId, context?.agentId) ?? []), ...cliToolResultDirs(context?.sessionId)]
    const repositories = repositoryDirs(folder?.projectDir ?? root)
    const place: {
      repositories?: string[]
      scratchBase?: string
      agentKey?: string
      gitCommonDir?: string
      worktreeGitDir?: string
      agentFolder?: IOwnFolder
      sharedFolders?: string[]
    } = {
      ...(folder
        ? {
            scratchBase: realOf(folder.projectDir),
            ...(folder.gitCommonDir ? { gitCommonDir: realOf(folder.gitCommonDir) } : {}),
            ...(folder.worktreeGitDir ? { worktreeGitDir: realOf(folder.worktreeGitDir) } : {}),
          }
        : {}),
      // Os repositórios do projeto: irmãos só leitura e o `.git` de cada um protegido (ver `ICercoBase.repositories`).
      ...(repositories.length ? { repositories } : {}),
      ...(agentScratchKey(context?.agentId) ? { agentKey: agentScratchKey(context?.agentId)! } : {}),
      ...(deps.agentIds
        ? {
            agentKeys: deps
              .agentIds()
              .map(agentScratchKey)
              .filter((key): key is string => !!key),
          }
        : {}),
      ...(own ? { agentFolder: { ...own, dir: realOf(own.dir) } } : {}),
      ...(shared.length ? { sharedFolders: shared } : {}),
    }
    // 🖥️ O agente de máquina (o projeto o marcou e o sistema permite): o cerco aberto, o `/tmp` do host e a casa de verdade.
    const machine = permissions.layers?.(asker).machine === true
    // O `/tmp` do comando só é privado onde o cerco o monta vazio (Linux, ver `hostSocketDirs`); no Mac é o do host.
    const refusal = launch
      ? undefined
      : await terminalRefusal(command, root, permissions, asker, folder, {
          privateTmp: !!sandbox.wrapWith && process.platform === 'linux' && !machine,
          // ⚖️ O que o cerco define para ESTE comando (ver `scoped` em `wrapWithPlan`): `> $TMPDIR/x` vale o caminho real.
          variables: { TMPDIR: scratchDirs(place.scratchBase ?? root, place.agentKey)[1], HOME: scratchDirs(place.scratchBase ?? root, place.agentKey)[0] },
          // As pastas de rascunho que o cerco deixa gravar sempre (`$TMPDIR`, `$HOME`): sem regra, como no próprio cerco.
          ...(sandbox.wrapWith ? { scratch: scratchDirs(place.scratchBase ?? root, place.agentKey).slice(0, 2) } : {}),
          // A pasta privada do agente: o cerco já a abre no que ele pode (ler; gravar com a escrita de arquivos).
          ...(sandbox.wrapWith && own?.read ? { own: { dirs: [...new Set([own.dir, realOf(own.dir)])], write: own.write } } : {}),
        })
    if (refusal) return { status: 'error', result: `Not permitted: ${refusal}` }
    // 🌿 As travas de git desta instalação (ver `Git.Guard`): a pasta principal não troca de branch; protegida só por PR.
    const git = deps.gitGuard && !launch ? gitGuard((await analyzeShell(command)).commands, root, deps.gitGuard(), currentBranchOf) : { notes: [] }
    if (git.refusal) return { status: 'error', result: `Not permitted: ${git.refusal}` }
    if (!sandbox.wrapWith) return { status: 'error', result: 'Terminal blocked: this server does not set up the permission sandbox.' }
    const { system, ...layers } = permissions.layers?.(asker) ?? { system: [] }
    // ⚠️ O projeto liberou a leitura dos `.env` para este agente (ver `IProject.envFileAgents`): os valores deles passam a ser mascarados em tudo
    // o que a conversa mostra e grava ANTES de o comando rodar (um `cat .env`, ou o log que imprime o valor).
    if (layers.envFiles && context?.sessionId && deps.mask && sandbox.envFiles) {
      const files = await sandbox.envFiles(root).catch(() => [])
      for (const file of files) {
        const text = await readFile(file, 'utf8').catch(() => '')
        deps.mask.register(context.sessionId, envSecrets(text))
      }
    }
    // As portas locais que as regras liberam EXATAS (`localhost:27017`): no Linux, um encaminhador por porta; no Mac, a porta
    // aberta no perfil para ouvir e conectar (o servidor de desenvolvimento sobe nela).
    const localPorts = [...(layers.agent ?? []), ...(layers.project ?? [])]
      .filter((rule) => rule.category === 'network' && rule.decision === 'allow')
      .map((rule) => /^(?:localhost|127\.0\.0\.1):(\d{1,5})$/.exec(rule.pattern.trim())?.[1])
      .filter((port): port is string => !!port)
      .map(Number)
      // ⛔ A porta do próprio gateway só ganha encaminhador com "Agentes alcançam a API deste gateway" ligado (até lá o portão
      // a nega): o cliente recebe a recusa. Trade-off: ligado, o processo alcança a API com o token que tiver.
      .filter((port) => !deniedGatewayPorts().includes(port))
    // 🧱 O processo do gateway: as portas em que ele ouve (o CDP) e as do host que ele alcança (o portão do navegador).
    if (launch) localPorts.push(...launch.listen, ...launch.reach)
    // TCP fora do HTTP liberado por regra EXATA (`10.10.0.1:32017`): o comando ganha o interceptador (ver `tcpInterceptor`).
    // No Mac, as portas dessas regras abrem direto no perfil (ver `withMacTcpPorts`).
    const tcpRules = [...(layers.agent ?? []), ...(layers.project ?? [])].filter((rule) => rule.category === 'network' && rule.decision === 'allow' && exactTcpTarget(rule.pattern))
    const tcp = tcpRules.length > 0
    const tcpPorts = tcpRules.map((rule) => Number(/:(\d{1,5})$/.exec(rule.pattern.trim())?.[1])).filter((port) => port > 0)
    // ⛔ As contas do projeto DA CONVERSA que este agente pode usar (`account <id>`), em variáveis do processo — nunca na
    // linha do comando, que aparece na lista de processos.
    const accounts =
      asker.projectId && deps.accounts ? await deps.accounts.commandEnv(asker.projectId, (id) => permissions.check(asker, { category: 'account', value: id }).allowed) : undefined
    // ⛔ O que as contas entregaram a ESTE comando passa a ser mascarado em tudo o que a conversa mostra e grava.
    if (accounts && context?.sessionId)
      deps.mask?.register(context.sessionId, [
        ...Object.entries(accounts.env)
          .filter(([name]) => !name.startsWith('GIT_CONFIG_'))
          .map(([name, value]) => ({ value, label: `ACCOUNT.${name}` })),
        ...(accounts.ssh ?? []).map((identity) => ({ value: identity.privateKey, label: `SSH.${identity.id}` })),
      ])
    const literal = deps.mask?.literalIn(command, context?.sessionId)
    const notes = [
      ...git.notes,
      ...(accounts?.problems ?? []).map((problem) => `⚠️ ${problem}`),
      // A porta do próprio gateway é negada sempre, salvo a Configuração do admin: o agente fica sabendo o porquê.
      ...(!gatewayReachOn() && new RegExp(`(?:localhost|127\\.0\\.0\\.1|\\[?::1\\]?):${gatewayHttpPort()}(?!\\d)`).test(command)
        ? [`⚠️ Port ${gatewayHttpPort()} is the gateway's own API: always denied to commands unless the admin enables "Agents reach this gateway's API" (System → Settings).`]
        : []),
      ...(literal ? [`⚠️ The command contains a secret written out literally (${literal}). Use the environment variable, not the value.`] : []),
    ]
      .map((line) => `${line}\n`)
      .join('')
    const gate = networkGate()
    let wrapped: string | undefined
    let released = false
    const token = gate.register((host, port) => {
      // 🧱 As portas do loopback que SÓ este processo do gateway alcança, sem regra do agente: o portão do navegador e o CDP
      // dele (no Mac o Node do MCP vai ao CDP pelo portão; no Linux, direto). ANTES das regras: depois delas, cada acesso
      // liberado aqui ficava gravado como negado na auditoria (27/12: 146 linhas falsas em 5 min).
      if ((launch?.reach.includes(port) || launch?.listen.includes(port)) && host === 'localhost')
        return { allowed: true, reason: 'the sandboxed browser reaches its network gate', pattern: `localhost:${port}` }
      // O portão quer o PADRÃO que liberou: rede local só passa com regra exata (sem `*`).
      const verdict = permissions.check(asker, { category: 'network', value: `${host}:${port}` }, { log: true })
      // ⚖️ A conta liberada abre a rede para o servidor dela (o GitHub, o host do Git HTTPS) sem regra `network`. Só onde nenhuma
      // regra decidiu (`default`): negar, do agente ou do projeto, e as travas do sistema seguem vencendo.
      if (accountOpensHost(verdict, accounts?.hosts, host, port)) return { allowed: true, reason: `allowed by the opened account (${host})`, ...(machine ? { open: true } : {}) }
      const pattern = loopbackPattern(verdict.allowed ? verdict.rule?.pattern : undefined, host, port, localPorts) ?? verdict.rule?.pattern
      return { allowed: verdict.allowed, reason: verdict.reason, ...(pattern ? { pattern } : {}), ...(machine && verdict.allowed ? { open: true } : {}) }
    })
    // ⛔ O token de rede deste comando também é segredo da conversa: se aparecer em qualquer saída (`processes`, `run_bash`), sai mascarado.
    if (context?.sessionId) deps.mask?.register(context.sessionId, [{ value: token, label: 'NETWORK.token' }])
    // ⛔ A pasta PRIVADA deste comando (a chave SSH, o proxychains com o token de rede): na pasta de dados, que nenhum comando
    // lê; o cerco libera só esta, só para ele. Sai com o comando.
    const privateDir = commandDirOf(runDir(), token)
    // Uma vez só: o processo pode avisar a saída duas vezes (`error` e depois `close`), e a limpeza do cerco conta.
    let limits: { prelude: string; dir: string; close: () => void } | undefined
    let tracked: { track: (pid: number) => void; close: () => void } | undefined
    const release = () => {
      if (released) return
      released = true
      tracked?.close()
      limits?.close()
      gate.release(token)
      removeSshKit(privateDir)
      if (wrapped !== undefined) sandbox.done?.(wrapped)
    }
    try {
      // ⛔ A chave SSH do comando numa pasta PRIVADA do servidor (a de dados, que nenhum comando lê; só este recebe leitura
      // dela), nunca no HOME do projeto que os agentes dividem. Escrita ANTES do cerco, que a libera só para este comando.
      // Entre aspas: no app do Mac o Node mora em "Agents Gateway.app" (o ProxyCommand roda num shell).
      const viaGate = `"${process.execPath}" "${join(privateDir, CONNECTOR_NAME)}" %h %p`
      // No Mac, sem conta SSH, o ssh comum também sai pela porta do gateway (lá não há o interceptador de TCP do Linux).
      const kitBin = accounts?.ssh?.length ? writeSshKit(privateDir, accounts.ssh, viaGate).bin : process.platform === 'darwin' ? writeSshRoute(privateDir, viaGate).bin : undefined
      let plan: ICercoPlan | undefined
      const planFor = (base: ICercoBase): ICercoPlan => {
        const planned = machine ? machinePlan(layers, { ...base, system }) : cercoPlan(layers, { ...base, system })
        return launch ? withLaunchPaths(planned, launch, root) : planned
      }
      const line = await sandbox.wrapWith(command, root, (base) => (plan = planFor(base)), token, {
        ...place,
        localPorts,
        // ⛔ Publicar a porta no host exige a decisão final de rede (agente, projeto e sistema; a negação vence) em allow.
        // O CDP do processo do gateway publica sempre: é dele, sorteado livre, e só a tela se liga nele.
        publishablePorts: [
          ...localPorts.filter((port) => !launch?.listen.includes(port) && permissions.check(asker, { category: 'network', value: `localhost:${port}` }).allowed),
          ...(launch?.listen ?? []),
        ],
        tcp,
        tcpPorts,
        ...(machine ? { machine } : {}),
      })
      wrapped = line
      // 🧱 O teto de CPU, memória e processos do comando (Linux com o cgroup delegado; ver `Command.Limits`).
      limits = commandLimits().open()
      // 🔭 O explorador de processos (só admin): o comando com quem o abriu, o texto já mascarado.
      const asking = askerOf(context)
      tracked = processRegistry().register({
        token,
        kind,
        command: masked(command, context).slice(0, 300),
        startedAt: new Date(),
        ...asking,
        ...(limits ? { cgroup: limits.dir } : {}),
      })
      // As variáveis do agente por baixo, a identidade de quem chama por cima (ver `Agent.Identity`); as contas do projeto vêm depois.
      // ⛔ As variáveis secretas por cima das contas (a do recurso é mais específica), lidas AGORA: a skill carregada no meio
      // do turno já vale aqui. A máscara as recebe antes do processo nascer.
      const secrets = deps.secrets?.envFor(context?.agentId, context?.sessionId, context?.conversationProjectId).env
      const env: Record<string, string> = { ...terminalEnv(envOf(context), subscriptionEnv({ HOME: root }), context), ...accounts?.env, ...secrets }
      if (kitBin) env.PATH = `${kitBin}:${env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'}`
      const hidden = plan && process.platform === 'linux' && !machine ? hiddenWriteNote(plan, root, command) : ''
      const track = tracked.track
      return { line: limits ? `${limits.prelude}${line}` : line, root, env, notes: `${notes}${hidden}`, release, track, logDir: logDirOf(context?.sessionId) }
    } catch (error: unknown) {
      release()
      return { status: 'error', result: `${toMessage(error)}. The terminal stays blocked until the sandbox works.` }
    }
  }

  /**
   * A trava do `Bash.Guard`, que cede à regra EXATA do admin (ver `lockRefusal`): a de texto (`rm -rf`, `mkfs`…), o privilegiado
   * local ou remoto e a linha remota opaca. ⛔ O comando que RODA decide, não o texto: `su''do`, `${x}o`, `doas`, `su -c`, `pkexec`,
   * `reboot` montado por aspas — local ou na linha do ssh — são o mesmo que o literal. O agente de máquina leva o sudo local ao
   * cartão da pessoa (com a senha), não à regra.
   */
  async function guardRefusal(command: string, context: IExecutionContext | undefined): Promise<string | undefined> {
    const machine = !!deps.permissions && deps.permissions.layers?.(askerOf(context)).machine === true
    const refused = await lockRefusal(command, deps.permissions, askerOf(context), { localPrivilege: !machine })
    if (!refused) return undefined
    const analysis = await analyzeShell(command)
    return `${refused}${analysis.opaque.length ? '' : looseRemoteHint(analysis.commands)}`
  }

  // 🧱 O cerco do terminal empresta-se ao processo do gateway que roda pelo agente (o Playwright MCP; ver `Cerco.Launcher`).
  if (sandbox.wrapWith && deps.permissions) {
    const checker = deps.permissions
    setCercoLauncher(async (request) => {
      const { command, context, ...launch } = request
      const prepared = await prepareSandboxed(command, context, checker, 'background', launch)
      if ('status' in prepared) return { refusal: prepared.result }
      return { line: prepared.line, shell: SANDBOX_SHELL, env: prepared.env, cwd: prepared.root, release: prepared.release }
    })
  }

  async function guardedBash(command: string, context: IExecutionContext | undefined, permissions: IPermissionChecker, askedSeconds?: number): Promise<IToolResult> {
    const prepared = await prepareSandboxed(command, context, permissions)
    if ('status' in prepared) return prepared
    const limits = terminalOf(context)
    // O modelo pode pedir menos tempo, ou mais até o teto do agente.
    const ceiling = Math.max(limits.timeoutMs, policy.timeoutMs)
    const timeoutMs = askedSeconds && askedSeconds > 0 ? Math.min(askedSeconds * 1000, ceiling) : limits.timeoutMs
    // ⚠️ Pediu mais que o teto: o corte não é calado. Sem o aviso, o agente lia "Tempo esgotado" sem saber que o tempo
    // pedido nem valeu, e repetia (um pre-commit de 40 s morto aos 20 deixou lock órfão no repositório).
    if (askedSeconds && askedSeconds * 1000 > ceiling) prepared.notes += capNotice(askedSeconds, ceiling)
    if (deps.exec) return legacyRun(prepared, timeoutMs, limits.maxOutputChars, command, context?.workFolder)
    const id = processes.newId()
    const logFile = join(prepared.logDir, `${id}.log`)
    const result = await startCommand(prepared.line, {
      cwd: prepared.root,
      env: prepared.env,
      shell: SANDBOX_SHELL,
      timeoutMs,
      logFile,
      onExit: prepared.release,
      onSpawn: prepared.track,
    }).done
    // Mascarado ANTES do corte: um segredo partido no limite escaparia.
    const raw = masked(result.output, context) || (result.timedOut ? '' : 'Command executed successfully with no output.')
    // 📖 Só LER um arquivo (`cat spec.md`): vai inteiro, em partes, até o teto da leitura (ver `Reading.Policy`).
    const reading = !result.timedOut && result.code === 0 ? fileReadOf(command) : undefined
    if (reading) {
      rmSync(logFile, { force: true })
      return { status: 'success', result: prepared.notes + pagedText(raw, readBudgetChars(context), reading).text + readOnlyNote(raw, command, context?.workFolder) }
    }
    const long = raw.length > limits.maxOutputChars
    if (long && context?.sessionId)
      processes.remember({ id, sessionId: context.sessionId, name: command.slice(0, 80), command, startedAt: new Date(), code: result.code, timedOut: result.timedOut, logFile })
    else rmSync(logFile, { force: true })
    const body = clipOutput(raw, limits.maxOutputChars, long && context?.sessionId ? `o log inteiro: bash_logs id ${id}` : undefined)
    const note = readOnlyNote(raw, command, context?.workFolder)
    if (result.timedOut)
      return { status: 'error', result: `${prepared.notes}Timed out (${Math.round(timeoutMs / 1000)}s): the command and its children were stopped.\n${body}${note}` }
    if (result.code !== 0) return { status: 'error', result: `${prepared.notes}Exit code ${result.code ?? 1}: ${body.trim()}${note}` }
    return { status: 'success', result: prepared.notes + body + note }
  }

  /**
   * 🖥️ O COMANDO APROVADO PELA PESSOA, FORA DO CERCO: só o agente de máquina, só o comando exato que ela viu no cartão. Com
   * `sudo`, a senha vai por um auxiliar (`SUDO_ASKPASS`) numa pasta privada que some no fim; o `sudo` do comando vira
   * `sudo -A`. ⛔ A senha entra na máscara da conversa antes de o comando rodar e nunca volta pela API. Sem resposta no
   * prazo, ou recusado, nada roda.
   */
  async function onHost(command: string, reason: string, context: IExecutionContext, askedSeconds?: number): Promise<IToolResult> {
    const password = /\bsudo\b/.test(command)
    const answer = await deps.hostApprovals!.request({
      sessionId: context.sessionId!,
      ...(context.agentId ? { agentId: context.agentId } : {}),
      ...(askerOf(context).projectId ? { projectId: askerOf(context).projectId } : {}),
      command,
      reason,
      password,
    })
    if (!answer.approved)
      return { status: 'error', result: `Not permitted: ${reason}. The person did not approve (or did not answer in time). Do not run it again unless they ask.` }
    if (password && !answer.password) return { status: 'error', result: 'Approved without the password: sudo does not run. Ask again if needed.' }
    const limits = terminalOf(context)
    const timeoutMs = askedSeconds && askedSeconds > 0 ? Math.min(askedSeconds * 1000, Math.max(limits.timeoutMs, policy.timeoutMs)) : limits.timeoutMs
    const own = commandDirOf(runDir(), `host-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const env: Record<string, string> = { ...terminalEnv(envOf(context), subscriptionEnv({ HOME: homedir() }), context) }
    let line = command
    try {
      if (password) {
        mkdirSync(own, { recursive: true, mode: 0o700 })
        const secret = join(own, 'senha')
        writeFileSync(secret, `${answer.password}\n`, { mode: 0o600 })
        const helper = join(own, 'askpass')
        writeFileSync(helper, `#!/bin/sh\ncat '${secret.replace(/'/g, "'\\''")}'\n`, { mode: 0o700 })
        env.SUDO_ASKPASS = helper
        deps.mask?.register(context.sessionId!, [{ value: answer.password!, label: 'MACHINE.password' }])
        line = `sudo() { command sudo -A "$@"; }; ${command}`
      }
      const logDir = logDirOf(context.sessionId)
      mkdirSync(logDir, { recursive: true })
      const logFile = join(logDir, `host-${Date.now()}.log`)
      const result = await startCommand(line, { cwd: fileRoot(context), env, shell: SANDBOX_SHELL, timeoutMs, logFile }).done
      rmSync(logFile, { force: true })
      const body = clipOutput(masked(result.output, context) || (result.timedOut ? '' : 'Command executed successfully with no output.'), limits.maxOutputChars)
      const head = `Approved by the person${answer.by ? ` (${answer.by})` : ''}: ran outside the sandbox.\n`
      if (result.timedOut) return { status: 'error', result: `${head}Timed out (${Math.round(timeoutMs / 1000)}s).\n${body}` }
      if (result.code !== 0) return { status: 'error', result: `${head}Exit code ${result.code ?? 1}: ${body.trim()}` }
      return { status: 'success', result: head + body }
    } finally {
      rmSync(own, { recursive: true, force: true })
    }
  }

  /** O caminho do `exec` injetado (os testes): a mesma preparação, a saída de uma vez. */
  async function legacyRun(prepared: IPrepared, timeoutMs: number, maxOutputChars: number, command: string, place?: IWorktreePlace): Promise<IToolResult> {
    try {
      const { stdout, stderr } = await run(prepared.line, { cwd: prepared.root, timeout: timeoutMs, maxBuffer: EXEC_BUFFER_BYTES, env: prepared.env, shell: SANDBOX_SHELL })
      // Os avisos ficam fora do corte, como no caminho de verdade (`guardedBash`).
      return { status: 'success', result: prepared.notes + clipOutput(stdout || stderr || 'Command executed successfully with no output.', maxOutputChars) }
    } catch (error: unknown) {
      // A linha embrulhada (a política do cerco) não interessa a quem lê; a saída de erro, sim.
      const failure = error as { stderr?: string; stdout?: string; code?: number }
      const output = [failure.stdout?.trim(), failure.stderr?.trim()].filter(Boolean).join('\n')
      if (output)
        return { status: 'error', result: prepared.notes + clipOutput(`Exit code ${failure.code ?? 1}: ${output}`, maxOutputChars) + readOnlyNote(output, command, place) }
      return { status: 'error', result: `Execution failed: ${toMessage(error)}` }
    } finally {
      prepared.release()
    }
  }

  /** `bash_start`: o comando em segundo plano, com o mesmo cerco e as mesmas regras do `run_bash`. */
  async function startBackground(command: string, name: string | undefined, context: IExecutionContext | undefined, permissions: IPermissionChecker): Promise<IToolResult> {
    const sessionId = context?.sessionId
    if (!sessionId) return { status: 'error', result: 'bash_start only works inside a conversation.' }
    const printing = secretPrintRefusal(command, context, deps.secrets)
    if (printing) return { status: 'error', result: printing }
    // ⛔ A vaga é guardada ANTES da preparação (que espera): chamadas juntas não passam todas pela conta (`reserve`).
    const slot = processes.reserve(sessionId)
    if (slot === 'session')
      return { status: 'error', result: `There are already ${BACKGROUND_LIMITS.perSession} background processes in this conversation. Stop one with bash_stop.` }
    // ⛔ O teto do gateway inteiro: cinco por conversa, em muitas conversas, ainda enchia a máquina.
    if (slot === 'total')
      return { status: 'error', result: `The server already has ${backgroundMaxProcesses()} background processes (all conversations combined). Wait for one to finish.` }
    try {
      const prepared = await prepareSandboxed(command, context, permissions, 'background')
      if ('status' in prepared) return prepared
      const id = processes.newId()
      const entry = processes.start(sessionId, id, (name ?? command).slice(0, 80), command, prepared.line, {
        cwd: prepared.root,
        env: prepared.env,
        shell: SANDBOX_SHELL,
        logFile: join(prepared.logDir, `${id}.log`),
        onExit: prepared.release,
        onSpawn: prepared.track,
      })
      return {
        status: 'success',
        result: `${prepared.notes}Started in background: id ${entry.id} (${entry.name}). Read with bash_logs id ${entry.id} (waitSeconds waits for it to end); stop with bash_stop id ${entry.id}. Lives up to 8 h.`,
      }
    } finally {
      slot()
    }
  }

  /** As pastas de trabalho já calculadas para as regras deste trecho (ver `openedByRepository`). */
  const steadyWork = new WeakMap<object, { root: string; projectDir: string; work: readonly string[] }>()

  /**
   * ⚖️ O repositório liberado dá a pasta de trabalho (ver `repositoryFolders`): o arquivo dentro dela, sem regra de leitura ou
   * escrita que decida, vale. Na escrita, o `.git` que roda código fora do cerco (config, hooks…) segue fechado.
   */
  function openedByRepository(context: IExecutionContext | undefined, kind: 'read' | 'write', path: string): boolean {
    const layers = deps.permissions?.layers?.(askerOf(context))
    const folder = context?.workFolder
    if (!layers || !folder) return false
    const root = fileRoot(context)
    // ⚡ As mesmas regras (o mesmo objeto, só dentro de `steady`): os repositórios do projeto não são listados de novo a cada arquivo.
    const known = steadyWork.get(layers)
    const work =
      known?.root === root && known.projectDir === folder.projectDir
        ? known.work
        : repositoryFolders(layers, { root: realOf(root), repositories: repositoryDirs(folder.projectDir) }).work
    steadyWork.set(layers, { root, projectDir: folder.projectDir, work })
    const abs = realOf(resolve(root, path))
    const within = (dirs: readonly string[]) => dirs.some((dir) => abs === dir || abs.startsWith(`${dir}/`))
    if (kind === 'read') return within(work)
    return within(work) && !/(^|\/)\.git(\/(config|config\.worktree|hooks|modules|info\/attributes|worktrees\/[^/]+\/(config\.worktree|commondir|gitdir))(\/|$)|$)/.test(abs)
  }

  // As travas dos arquivos: as mesmas no `read_file` e no `deliver_file`.
  const fileDeps: IFileToolDeps = {
    rootFor: fileRoot,
    // 🖥️ O agente de máquina: o caminho absoluto fora da pasta vale (ver `IFileToolDeps.machine`).
    machine: (context) => deps.permissions?.layers?.(askerOf(context)).machine === true,
    ownFolder: (context) => (context?.agentId ? deps.agentFolder?.(context.agentId, context.conversationProjectId) : undefined),
    scratch: (context) => (context?.agentId ? ownScratch(context.workFolder, context.agentId, deps.agentFolder?.(context.agentId, context.conversationProjectId)) : undefined),
    // Junto das pastas compartilhadas, a saída grande que o CLI do Claude guardou DESTA conversa (ver `Cli.ToolResults`).
    sharedFolders: (context) => [...(deps.sharedFolders?.(askerOf(context).projectId, context?.agentId) ?? []), ...cliToolResultDirs(context?.sessionId)],
    // 📸 As capturas do navegador (o `--output-dir` do Playwright é a `.tmp` do projeto): o terminal já as lê; o read_file e o deliver_file também.
    captureDir: (context) => {
      const project = context?.conversationProjectId ?? context?.projectId
      return project && context?.agentId ? join(projectWorkspacePath(project), '.tmp') : undefined
    },
    ...(deps.permissions
      ? {
          steady: (fn) => (deps.permissions!.steady ? deps.permissions!.steady(fn) : fn()),
          access: (context, kind, path, log) => {
            // Numa worktree, o mesmo arquivo também a partir da pasta do projeto (ver `projectAliases`).
            const aliases = projectAliases(resolve(fileRoot(context), path), context?.workFolder)
            const verdict = deps.permissions!.check(askerOf(context), { category: kind, value: path, ...(aliases.length ? { aliases } : {}) }, { log })
            // ⚠️ O `.env` que o projeto deixou ler: os valores entram na máscara da conversa antes de o conteúdo voltar.
            if (verdict.allowed && kind === 'read' && context?.sessionId && deps.mask && isEnvFile(path)) {
              let text = ''
              try {
                text = readFileSync(resolve(fileRoot(context), path), 'utf8')
              } catch {
                // Sem o arquivo, nada a mascarar: a leitura responde o erro dela.
              }
              deps.mask.register(context.sessionId, envSecrets(text))
            }
            if (!verdict.allowed && verdict.layer === 'default' && openedByRepository(context, kind, path)) return undefined
            return verdict.allowed ? undefined : verdict.reason
          },
        }
      : {}),
  }
  if (deps.onFileReader) {
    const read = localFileReader(fileDeps, (sessionId) => workspaceFor(undefined, sessionId))
    deps.onFileReader(async (context, path, maxBytes) => {
      // ⛔ Só dentro de uma conversa de agente: sem ela não há travas de leitura a aplicar.
      if (!context?.sessionId || !context.agentId) return { error: 'local files are only sent from an agent conversation' }
      // ⛔ O arquivo sai SEM máscara para outro servidor: `.env` nunca, e nada que contenha um segredo da conversa.
      if (isEnvFile(path)) return { error: 'a .env file is never sent to an MCP server' }
      const outcome = await read(context, path, maxBytes)
      if ('error' in outcome || !deps.mask) return outcome
      const text = outcome.data.toString('utf8')
      return deps.mask.text(text, context.sessionId) === text ? outcome : { error: 'the file contains a secret of this conversation and is not sent' }
    })
  }
  if (deps.onFileWriter) {
    const write = localFileWriter(fileDeps, (sessionId) => workspaceFor(undefined, sessionId))
    deps.onFileWriter(async (context, path, data) => {
      // ⛔ Só dentro de uma conversa de agente: o arquivo vai para a pasta DELE, com as travas de escrita dele.
      if (!context?.sessionId || !context.agentId) return { error: 'files are only received in an agent conversation' }
      if (isEnvFile(path)) return { error: 'a .env file is never saved from an MCP server' }
      return write(context, path, data)
    })
  }
  /** O `run_bash` inteiro (recusas, cerco, segredos), sem o detector de laço nem a máscara: quem chama aplica a sua. */
  async function bashCore(command: string, context: IExecutionContext | undefined, askedSeconds?: number): Promise<IToolResult> {
    const denied = await guardRefusal(command, context)
    if (denied) {
      // 🖥️ O agente de máquina pede à pessoa: aprovado, roda fora do cerco (com a senha dela, se é `sudo`).
      const machine = !!deps.permissions && deps.permissions.layers?.(askerOf(context)).machine === true
      if (machine && deps.hostApprovals && context?.sessionId) return onHost(command, denied, context, askedSeconds)
      return { status: 'error', result: policyRefusal(denied, command) }
    }
    if (dumpsClusterSecret(command)) return { status: 'error', result: CLUSTER_SECRET_REFUSAL }
    const printing = secretPrintRefusal(command, context, deps.secrets)
    if (printing) return { status: 'error', result: printing }
    if (deps.permissions) return guardedBash(command, context, deps.permissions, askedSeconds)

    // ⛔ Agente de projeto: o comando roda PRESO à pasta do projeto, ou não roda (sem cerco, recusa).
    let line = command
    if (context?.projectId) {
      try {
        line = await sandbox.wrap(command, context.projectId)
      } catch (error: unknown) {
        return { status: 'error', result: `${toMessage(error)}. run_bash for project agents stays blocked until the sandbox works.` }
      }
    }

    try {
      // ⛔ Ambiente MÍNIMO: o shell herdava o `process.env` inteiro — chaves de API, `AUTH_SECRET`,
      // `SECRETS_KEY` —, e um `env` bastava para levar tudo. E o `cwd` é o diretório vazio da conversa —
      // ou, no agente de projeto, a pasta do projeto (que vence o `BASH_CWD`: é nela que o cerco deixa gravar).
      const cwd = context?.projectId ? workspaceFor(context.projectId, '') : policy.cwd || workspaceFor(undefined, context?.sessionId ?? 'run_bash')
      const { stdout, stderr } = await run(line, {
        cwd,
        timeout: policy.timeoutMs,
        maxBuffer: EXEC_BUFFER_BYTES,
        env: terminalEnv(envOf(context), subscriptionEnv({ HOME: cwd }), context),
        ...(context?.projectId ? { shell: SANDBOX_SHELL } : {}),
      })
      const output = stdout || stderr || 'Command executed successfully with no output.'
      return { status: 'success', result: truncate(output, policy.maxOutputChars) }
    } catch (error: unknown) {
      // Comando cercado: a linha embrulhada (a política do cerco) não interessa a quem lê; a saída de erro, sim.
      const failure = error as { stderr?: string; code?: number }
      if (context?.projectId && failure.stderr) return { status: 'error', result: truncate(`Exit code ${failure.code ?? 1}: ${failure.stderr.trim()}`, policy.maxOutputChars) }
      return { status: 'error', result: `Execution failed: ${toMessage(error)}` }
    } finally {
      if (line !== command) sandbox.done?.(line)
    }
  }
  // ⚖️ A conferência da vigia é o MESMO terminal do agente, no limite dela e já mascarada (ver `Watch.Tools`).
  deps.watches?.useBash(async (command, context) => {
    const outcome = await bashCore(command, context, WATCH_LIMITS.checkTimeoutSeconds)
    return deps.mask ? { ...outcome, result: deps.mask.text(outcome.result, context.sessionId) } : outcome
  })

  const tools: ILocalTool[] = [
    {
      origin: 'local',
      name: 'search_web',
      description: 'Searches the web. Each result: title, source URL (cite or open it), snippet.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Query' },
          limit: { type: 'number', description: 'Results (default 5, max 10)' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async execute(args): Promise<IToolResult> {
        const query = String(args.query ?? '').trim()
        if (!query) return { status: 'error', result: 'search_web requires a non-empty query.' }

        try {
          return { status: 'success', result: parseResults(await fetchHtml(query), searchLimit(args.limit)) }
        } catch (error: unknown) {
          return { status: 'error', result: `Search failed: ${toMessage(error)}` }
        }
      },
    },
    fetchUrlTool(deps.permissions),
    {
      origin: 'local',
      name: 'run_bash',
      description:
        'Runs a bash command in the working folder. Long output keeps the start and end; the full log is in bash_logs. Long jobs: pass timeoutSeconds. Servers and watchers: bash_start.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command' },
          timeoutSeconds: { type: 'number', description: 'Time limit (up to the agent limit)' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      async execute(args, context): Promise<IToolResult> {
        const asked = Number(args.timeoutSeconds)
        return bashCore(String(args.command ?? ''), context, Number.isFinite(asked) ? asked : undefined)
      },
    },
    ...(deps.permissions && !deps.exec ? backgroundTools(processes, (command, name, context) => startBackground(command, name, context, deps.permissions!), guardRefusal) : []),
    // ⛔ Os processos do PROJETO (a pasta dele, não a da conversa): o cerco não deixa o comando sinalizar os de fora dele.
    ...(deps.permissions && !deps.exec
      ? [
          processesTool(
            (context) => (context?.workFolder?.projectDir ? realOf(context.workFolder.projectDir) : context?.projectId ? realOf(workspaceFor(context.projectId, '')) : undefined),
            masked,
            undefined,
            (context) => deps.permissions?.layers?.(askerOf(context)).machine === true,
          ),
        ]
      : []),
    ...(deps.accounts?.sign && deps.permissions ? [sshSignTool(deps.accounts.sign.bind(deps.accounts), deps.permissions)] : []),
    ...makeFileTools(fileDeps),
    ...(deps.docs ? [readDocTool(deps.docs, deps.permissions)] : []),
    ...(deps.docs?.searchDocs ? [searchDocsTool(deps.docs)] : []),
    ...(deps.resources ? [useResourceTool(deps.resources, deps.permissions, deps.secrets)] : []),
    ...(deps.resources?.searchResources ? [searchResourcesTool(deps.resources)] : []),
    ...(deps.drafts ? [proposeDraftTool(deps.drafts)] : []),
    ...(deps.imports ? makeImportTools(deps.imports, deps.repositoryBrowse) : []),
    ...(deps.todos?.saveTodos ? [updateTodosTool(deps.todos)] : []),
    ...(deps.panels ? [boardTool(deps.panels), planTool(deps.panels)] : []),
    ...(deps.contexts ? [switchContextTool(deps.contexts)] : []),
    ...(deps.deliveries ? [deliverFileTool(fileDeps, deps.deliveries, (sessionId) => workspaceFor(undefined, sessionId), deps.mask)] : []),
    ...(deps.deliveries ? [renderDocumentTool(deps.deliveries, deps.documentTemplate)] : []),
    ...(deps.deliveries && deps.images ? [generateImageTool(deps.deliveries, deps.images)] : []),
    ...(deps.messages ? [notifyTool(deps.messages), ...(deps.messages.sent ? [listNotifyTool(deps.messages)] : [])] : []),
    ...(deps.browserProfiles ? [browserProfileTool(deps.browserProfiles)] : []),
    ...(deps.watches ? makeWatchTools(deps.watches) : []),
  ]
  // ⛔ A chamada repetida é recusada antes de rodar (ver `Loop.Policy`); a edição que deu certo ganha o diagnóstico do
  // pacote (ver `Edit.Diagnostics`); e toda saída passa pela máscara (ver `Secret.Mask`): o `read_file` de uma config, a
  // busca, os logs, a saída do tsc.
  const { mask, loops, diagnostics } = deps
  if (!mask && !loops && !diagnostics) return tools
  return tools.map((tool) => ({
    ...tool,
    async execute(args: Record<string, unknown>, context?: IExecutionContext) {
      const refusal = loops?.check(context?.sessionId, tool.name, args)
      if (refusal) return { status: 'error' as const, result: refusal }
      let outcome = await tool.execute(args, context)
      if (diagnostics && EDIT_TOOLS.has(tool.name) && outcome.status === 'success' && typeof args.path === 'string') {
        const root = fileRoot(context)
        const settings = context?.agentId ? deps.agentDiagnostics?.(context.agentId) : undefined
        const note = await diagnostics.after(resolve(root, args.path), root, settings, context)
        if (note) outcome = { ...outcome, result: `${outcome.result}\n\n${note}` }
      }
      return mask ? { ...outcome, result: mask.text(outcome.result, context?.sessionId) } : outcome
    },
  }))
}

/**
 * A primeira trava do terminal: o motivo da negação, ou nada se cada parte da linha é permitida. Registra cada decisão.
 * Redirecionamento: o caminho canônico, relativo à pasta de trabalho (ou absoluto, se fora dela).
 */
export async function terminalRefusal(
  command: string,
  root: string,
  permissions: IPermissionChecker,
  asker: IPermissionAsker,
  folder?: { dir: string; projectDir: string },
  options: {
    privateTmp?: boolean
    variables?: Readonly<Record<string, string>>
    scratch?: readonly string[]
    own?: { dirs: readonly string[]; write: boolean }
  } = {},
): Promise<string | undefined> {
  const analysis = await analyzeShell(command, options.variables)
  if (analysis.opaque.length) return opaqueRefusal(analysis.opaque)
  if (!analysis.commands.length && !analysis.redirects.length) return 'no command'
  // ⛔ O programa que o transporte do ssh lança (`-o ProxyCommand`, `rsync -e`, `GIT_SSH_COMMAND`…) não passa pela análise: só o `ssh` simples.
  const transport = transportRefusal(analysis.commands, command)
  if (transport) return transport
  // ⛔ Com negação de git ativa, criar um apelido (`git config alias.p push`) é criar o desvio dela: `git p` vale como qualquer subcomando.
  const layers = permissions.layers?.(asker)
  if (hasGitDeny([...(layers?.agent ?? []), ...(layers?.project ?? [])])) {
    if (analysis.commands.some((part) => definesGitAlias(part.argv)) || /\bGIT_CONFIG_KEY_\d+\s*=\s*["']?alias\./i.test(command))
      return 'git aliases (alias.*) cannot be created while a rule denies git commands'
  }
  const moved = leadingCd(command, analysis.commands, [...(options.scratch ?? []), ...(options.own?.dirs ?? [])])
  for (const part of analysis.commands) {
    // ⚖️ Os embutidos do shell que não fazem nada sozinhos (`echo ---` como separador, `cd`, `pwd`) passam sem regra: o
    // redirecionamento deles é checado abaixo, e uma negação explícita do agente ou do projeto continua valendo.
    if (HARMLESS_BUILTINS.has(part.argv[0] ?? '') && !explicitlyDenied(permissions, asker, part)) continue
    // ⚖️ O `ssh` com o comando remoto entre aspas: a regra é conferida também contra as PALAVRAS de cada comando remoto (ver
    // `remoteRuleVerdict`). Sem isto `ssh * sudo *` nunca casava `ssh h "sudo …"` (a aspa grudava no sudo) e o agente pedia
    // regra nova a cada comando. A negação da pessoa num comando remoto vale mesmo com `ssh *` liberado.
    const remote = part.name === 'ssh' ? await remoteRuleVerdict(part, command, permissions, asker) : undefined
    if (remote?.denied) return remote.denied
    const verdict = permissions.check(asker, { category: 'terminal', value: part.text, argv: part.argv }, { log: !remote?.allowed })
    if (remote?.allowed && verdict.rule?.decision !== 'deny') {
      remote.record()
      continue
    }
    // ⚖️ O que o `sudo` local embrulha (`sudo rm -rf /x` → `rm -rf /x`) é coberto pela regra que liberou o `sudo …` inteiro, como no
    // remoto: a pessoa aprovou o comando por extenso. A negação do agente ou do projeto contra o de dentro segue valendo.
    if (!verdict.allowed && sudoCovers(part, analysis.commands, permissions, asker)) continue
    // ⚖️ Depois de `cd repositories/x && …`, o caminho relativo do comando é o da pasta nova: a regra escrita da pasta do
    // projeto (`node repositories/x/tools/*`) vale também para `node tools/a.mjs`. Negar, em qualquer das duas formas, vence.
    const shifted = moved && shiftArgv(part.argv, moved)
    if (shifted) {
      const there = permissions.check(asker, { category: 'terminal', value: shifted.join(' '), argv: shifted }, { log: false })
      if (verdict.rule?.decision === 'deny' || there.rule?.decision === 'deny') {
        const denied = verdict.rule?.decision === 'deny' ? verdict : there
        return denied.layer === 'system' ? denied.reason : `${denied.reason}; ${RULE_HINT}`
      }
      if (verdict.allowed || there.allowed) continue
    }
    if (!verdict.allowed) return verdict.layer === 'system' ? verdict.reason : `${verdict.reason}; ${RULE_HINT}`
  }
  for (const original of analysis.redirects) {
    // O redirecionamento depois do `cd` grava na pasta nova (antes, era conferido como se fosse na raiz).
    const redirect = moved && !isAbsolute(original.target) && !original.target.startsWith('~') ? { ...original, target: posix.join(moved, original.target) } : original
    // ⚖️ `/tmp/**` e `/var/tmp/**` DENTRO do cerco são do próprio comando (vazios, descartados no fim): não tocam o servidor.
    if (options.privateTmp && inPrivateTmp(root, redirect.target)) continue
    // ⚖️ O rascunho do cerco (`$TMPDIR`, `$HOME` do comando): o cerco já o deixa gravar para qualquer agente.
    if (options.scratch && inScratch(root, redirect.target, options.scratch)) continue
    // ⚖️ A pasta privada do agente, como a ferramenta de arquivo e o cerco a veem: o Rui não gravava na dele pelo terminal (07/11).
    if (options.own && (redirect.kind === 'read' || options.own.write) && inScratch(root, redirect.target, options.own.dirs)) continue
    const aliases = redirect.target.startsWith('~') ? [] : projectAliases(resolve(root, redirect.target), folder)
    const verdict = permissions.check(asker, { category: redirect.kind, value: workPath(root, redirect.target), ...(aliases.length ? { aliases } : {}) }, { log: true })
    if (!verdict.allowed) return verdict.reason
  }
  return undefined
}

/**
 * ⚠️ O comando remoto do `ssh` SOLTO (sem aspas em volta) com palavra que o shell de lá relê (`>`, `|`, aspas, `$`, `*`…): o
 * ssh junta as palavras com espaço e o `'a>b'` vira um redirecionamento lá. A recusa diz isso e o jeito certo (o Argos leu
 * "sem regra" e pediu regra atrás de regra para `ssh h sudo grub-set-default 'x>y'`, 16/11).
 */
export function looseRemoteHint(commands: readonly IShellCommand[]): string {
  const loose = commands.some((part) => {
    if (part.name !== 'ssh') return false
    const words = part.argv.slice(sshRemoteStart(part.argv))
    return words.length > 1 && words.some((word) => !REMOTE_PLAIN_WORD.test(word))
  })
  return loose
    ? ". ⚠️ The remote command is unquoted: ssh joins the words and the remote shell re-reads `>`, `|`, quotes and `$` (`'a>b'` becomes a file write). Put the WHOLE remote command in double quotes: `ssh host \"sudo command 'arg>with>sign'\"`. A rule like `ssh * sudo *` covers that form"
    : ''
}

/**
 * ⚖️ AS REGRAS DE TERMINAL CONTRA O COMANDO REMOTO DO `ssh`, palavra por palavra: cada comando da linha remota vale como
 * `[ssh, opções, host, …argv dele]` (`ssh h "sudo update-grub | tail -5"` → `ssh h sudo update-grub` e `ssh h tail -5`).
 * - O que o `sudo` embrulha (`sudo X` → `X`) é coberto pela regra do `sudo X`.
 * - ⚖️ A regra que libera o comando COM sudo cobre o mesmo comando sem sudo: quem liberou `ssh * sudo *` liberou rodar
 *   qualquer coisa como root lá; o `tail` do pipe não precisa de outra regra.
 * - Negação explícita de qualquer comando remoto vence (`denied`). Linha opaca: só a regra exata (`exactRemoteRule`); montada pelo
 *   shell local, nada a dizer.
 * O sudo e o reboot remotos seguem passando também pela trava própria (`remoteSudoGap`), que exige a regra que os cite.
 */
async function remoteRuleVerdict(
  part: IShellCommand,
  full: string,
  permissions: IPermissionChecker,
  asker: IPermissionAsker,
): Promise<{ allowed: boolean; denied?: string; record: () => void } | undefined> {
  const remote = await remoteOf(part, full)
  if (!remote) return undefined
  if (remote.opaque) {
    // ⚖️ A linha opaca (`bash -s` lendo o script do stdin) só com a regra EXATA (ver `exactRemoteRule`); a negação vence.
    if (!exactRemoteRule(part.argv, remote, allowTerminalRules(permissions, asker))) return undefined
    const shape = remoteShape(part.argv, remote)
    const verdict = permissions.check(asker, { category: 'terminal', value: shape.join(' '), argv: shape }, { log: false })
    if (!verdict.allowed && verdict.rule?.decision === 'deny') return { allowed: false, denied: verdict.reason, record: () => undefined }
    return { allowed: true, record: () => void permissions.check(asker, { category: 'terminal', value: shape.join(' '), argv: shape }, { log: true }) }
  }
  if (!remote.commands.length) return undefined
  const prefix = part.argv.slice(0, sshRemoteStart(part.argv))
  const outer = remote.commands.filter(
    (command) => !remote.commands.some((other) => other !== command && other.argv.length > command.argv.length && endsWith(other.argv, command.argv)),
  )
  const matched: Array<readonly string[]> = []
  let allowed = true
  for (const command of outer) {
    const tries = [[...prefix, ...command.argv], ...(command.argv[0] === 'sudo' ? [] : [[...prefix, 'sudo', ...command.argv]])]
    const verdicts = tries.map((argv) => ({ argv, verdict: permissions.check(asker, { category: 'terminal', value: argv.join(' '), argv }, { log: false }) }))
    // A negação vale contra o comando como ele roda (a do `sudo X` não fecha o `X` sem sudo).
    const denied = verdicts[0]!.verdict
    if (!denied.allowed && denied.rule?.decision === 'deny') return { allowed: false, denied: denied.reason, record: () => undefined }
    const ok = verdicts.find(({ verdict }) => verdict.allowed)
    if (ok) matched.push(ok.argv)
    else if (!HARMLESS_BUILTINS.has(command.argv[0] ?? '')) allowed = false
  }
  return {
    allowed,
    record: () => {
      for (const argv of matched) permissions.check(asker, { category: 'terminal', value: argv.join(' '), argv: [...argv] }, { log: true })
    },
  }
}

/**
 * ⚖️ O PRIVILEGIADO NO HOST REMOTO (`ssh 10.10.0.1 "sudo k3s kubectl …"`, `ssh h "sudo reboot"`): o `Bash.Guard` recusa o sudo e o
 * reboot em qualquer ponto da linha, e no cerco o sudo local nem roda. Dentro da string do `ssh` ele passa só com uma regra de
 * terminal que LIBERA e CITA o comando (`ssh * sudo*k3s kubectl*`, `ssh * reboot`), aprovada pela pessoa: o `terminal *` não
 * basta. O local segue recusado. O nome do teste é do sudo, de quando só ele passava; vale para a lista de `privilegedOf`.
 */
export async function remoteSudoAllowed(command: string, permissions: IPermissionChecker, asker: IPermissionAsker): Promise<boolean> {
  return (await remoteSudoGap(command, permissions, asker)) === undefined
}

export { remoteSudoGap }

/** O comando é o que um `sudo`/`doas` da mesma linha embrulha, e a regra liberou o de fora (sem negação de quem o roda). */
function sudoCovers(part: IShellCommand, commands: readonly IShellCommand[], permissions: IPermissionChecker, asker: IPermissionAsker): boolean {
  const layers = permissions.layers?.(asker)
  const subject = { category: 'terminal' as const, value: part.text, argv: part.argv }
  if ([...(layers?.agent ?? []), ...(layers?.project ?? [])].some((rule) => rule.decision === 'deny' && matches(rule, subject))) return false
  return commands.some(
    (outer) =>
      outer !== part &&
      privilegedOf(outer)?.reason === PRIVILEGE_ESCALATION &&
      outer.argv.length > part.argv.length &&
      endsWith(outer.argv, part.argv) &&
      permissions.check(asker, { category: 'terminal', value: outer.text, argv: outer.argv }, { log: false }).allowed,
  )
}

const endsWith = (whole: readonly string[], tail: readonly string[]) => tail.every((word, index) => whole[whole.length - tail.length + index] === word)

/** Pedir a regra: a saída que o agente tem quando o terminal nega (a ferramenta é a do MCP do gateway, quando ele a tem). */
const RULE_HINT =
  'request the rule (with save_permission_rules if you have it; otherwise ask whoever coordinates you): at PROJECT level if several of its agents need it, at agent level if only you do. The request stays pending until a person approves it on screen (account menu → Notifications)'

/**
 * ⚠️ No cerco, "Read-only file system" é o caminho SEM regra de escrita para o agente, não o disco: o `/proc/mounts` de
 * dentro mostra `/` somente leitura. Sem a nota, o Argos leu isso e pediu fsck do servidor seis vezes (07/11), e a Vera
 * não entendia por que a ferramenta de escrita criava o arquivo que o terminal recusava (ver `withWriteGlobsExpanded`).
 */
export function readOnlyNote(output: string, command = '', place?: IWorktreePlace): string {
  if (!/Read-only file system|EROFS/.test(output)) return ''
  // O principal, na conversa em worktree: não é regra que falta, é a pasta errada (ver `mainRepositoryNote`).
  const main = mainRepositoryNote(output, command, place)
  if (main) return main
  return (
    '\n\nℹ️ In the sandbox, "Read-only file system" means you have no write rule for that path; the server disk is not read-only. ' +
    `A NEW file matched by a wildcard rule (\`**/*.test.ts\`) is created with the write tool (Write), not the terminal. Otherwise, ${RULE_HINT}.`
  )
}

/** O alvo do redirecionamento está dentro de uma destas pastas (caminho já normalizado, sem `..` que escape). */
function inScratch(root: string, target: string, scratch: readonly string[]): boolean {
  if (target.startsWith('~')) return false
  const abs = posix.resolve(root, target)
  return scratch.some((dir) => abs.startsWith(`${posix.resolve(dir)}/`))
}

function inPrivateTmp(root: string, target: string): boolean {
  if (target.startsWith('~')) return false
  const under = (path: string) => PRIVATE_TMP.some((dir) => path === dir || path.startsWith(`${dir}/`))
  // ⛔ Pasta de trabalho dentro de /tmp (teste, instalação fora do padrão): o /tmp do comando não é só dele — vale a regra.
  if (under(posix.resolve(root))) return false
  return under(posix.resolve(root, target)) && posix.resolve(root, target) !== posix.resolve(root)
}

const PRIVATE_TMP = ['/tmp', '/var/tmp']

function workPath(root: string, target: string): string {
  if (target.startsWith('~')) return target
  const abs = realOf(resolve(root, target))
  const rel = relative(root, abs)
  return rel === '' ? '.' : !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs
}

/**
 * `update_todos`: a lista de tarefas da conversa, trocada inteira a cada chamada (o formato que os modelos já conhecem do
 * TodoWrite, sem estado parcial). Grava na conversa — a tela mostra — e devolve a lista, para o modelo ver o estado.
 */
function updateTodosTool(store: ITodoStore): ILocalTool {
  return {
    origin: 'local',
    name: UPDATE_TODOS_TOOL,
    description: 'The steps of the board item you are working on, shown beside the chat. Send the whole list every call; skip it for one-step items.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'The whole list, in order',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short, concrete' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'cancelled'] },
            },
            required: ['title', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      if (!context?.sessionId) return { status: 'error', result: `${UPDATE_TODOS_TOOL} only works inside a conversation.` }
      const issues = todoIssues(args.items)
      if (issues.length) return { status: 'error', result: `Not saved — fix and call again: ${issues.join('; ')}` }
      const items = (args.items as ITodoItem[]).map((item) => ({ title: item.title.trim(), status: item.status }))
      try {
        await store.saveTodos!(context.sessionId, items)
      } catch (error: unknown) {
        return { status: 'error', result: `Could not save the task list: ${toMessage(error)}` }
      }
      return { status: 'success', result: todoText(items) }
    },
  }
}

/**
 * `board`: o BOARD DA CONVERSA (ver `ConversationPanel.Model`) — o agente registra o que a pessoa pede, o andamento, o que
 * entregou (com os links), as decisões e as perguntas. Cada chamada é UMA operação: `read` lista (uma linha por entrada, filtrada e
 * paginada), `get` traz uma entrada inteira, e a gravação devolve só a linha do que mudou. Quem grava é o agente do turno.
 */
function boardTool(panels: NonNullable<ILocalToolDeps['panels']>): ILocalTool {
  return {
    origin: 'local',
    name: BOARD_TOOL,
    description:
      'The conversation board, shown beside the chat. One op per call. `read`: one line per entry (id, status, title) plus totals per status; filter by `status` (one or several) or `q`; `section` picks decisions or questions; page with `limit`/`page`. `get` + `id`: one entry in full. Writes: `set_goal`, `add`/`update`/`move` (items), `decide`, `ask`, `answer`; they return only the changed entry.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['read', 'get', 'set_goal', 'add', 'update', 'move', 'decide', 'ask', 'answer'] },
        id: { type: 'string', description: 'get: any entry (p1…, d1…, q1…); update/move: the item (p1, p2…); answer: the question (q1…).' },
        section: { type: 'string', enum: [...BOARD_SECTIONS], description: 'read: what to list (default items); open questions come first.' },
        q: { type: 'string', description: 'read: only entries whose title (item) or text (decision, question) contains this, case-insensitive.' },
        limit: { type: 'number', description: 'read: entries per page (default 30, max 100).' },
        page: { type: 'number', description: 'read: the page, from 1.' },
        goal: { type: 'string', description: 'set_goal: what this conversation wants to achieve, in one or two sentences.' },
        title: { type: 'string', description: 'add/update: the request, short.' },
        detail: { type: 'string', description: 'add/update: more of what was asked.' },
        status: {
          // `anyOf`, não `oneOf`: o modo estrito da OpenAI só aceita `anyOf` (com `oneOf` o SDK recusava e o turno caía).
          anyOf: [
            { type: 'string', enum: [...PANEL_ITEM_STATUSES] },
            { type: 'array', items: { type: 'string', enum: [...PANEL_ITEM_STATUSES] } },
          ],
          description: 'add/update: the status. read: filter by one status or an array of statuses.',
        },
        note: { type: 'string', description: 'update: what was delivered, or why it is blocked or dropped.' },
        links: {
          type: 'array',
          items: { type: 'object', properties: { label: { type: 'string' }, href: { type: 'string' } }, required: ['label'], additionalProperties: false },
          description: 'update: where the delivery is (PR url, file path, conversation id).',
        },
        delegatedTo: {
          type: 'object',
          properties: { agentId: { type: 'string' }, sessionId: { type: 'string' } },
          required: ['agentId'],
          additionalProperties: false,
          description: 'add/update: the agent (and its conversation) doing it.',
        },
        waitsFor: WAIT_SCHEMA,
        before: { type: 'string', description: 'move: put the item before this one (absent = at the end).' },
        text: { type: 'string', description: 'decide/ask: the decision or the question.' },
        why: { type: 'string', description: 'decide: the reason.' },
        answer: { type: 'string', description: 'answer: what the person answered.' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      if (!context?.sessionId) return { status: 'error', result: `${BOARD_TOOL} only works inside a conversation.` }
      // ⛔ As operações de plano são do `plan`: aqui, só as do board.
      if (typeof args.op === 'string' && args.op.startsWith('plan_')) return { status: 'error', result: `Plans are kept with \`${PLAN_TOOL}\`.` }
      return runBoardOp(panels, context, args)
    },
  }
}

/** O `board`: `read` e `get` só leem (compactos); o resto grava e devolve a linha do que mudou. */
async function runBoardOp(panels: NonNullable<ILocalToolDeps['panels']>, context: { sessionId?: string; agentId?: string }, args: Record<string, unknown>) {
  if (args.op === 'read') {
    const status = statusFilter(args.status)
    return runPanelOp(panels, context, undefined, (panel) =>
      boardListMarkdown(panel, {
        ...(typeof args.section === 'string' ? { section: args.section as (typeof BOARD_SECTIONS)[number] } : {}),
        status,
        ...(typeof args.q === 'string' ? { q: args.q } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.page === 'number' ? { page: args.page } : {}),
      }),
    )
  }
  if (args.op === 'get') {
    if (typeof args.id !== 'string' || !args.id.trim()) return { status: 'error' as const, result: 'id: required (p…, d…, q…)' }
    const id = args.id.trim()
    return runPanelOp(panels, context, undefined, (panel) => boardEntryMarkdown(panel, id))
  }
  return runPanelOp(panels, context, args as unknown as TPanelOp)
}

/**
 * `plan`: os PLANOS da conversa (ver `ConversationPlan.Model`) — o agente escreve a estratégia e pede a aprovação; a
 * pessoa aprova ou pede ajustes no board; aprovado, cada passo vira um item do board. Uma operação por chamada.
 */
function planTool(panels: NonNullable<ILocalToolDeps['panels']>): ILocalTool {
  const steps = {
    type: 'array',
    items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'], additionalProperties: false },
    description: 'create/update: the steps, in order (each becomes a board item when the plan is approved). add_steps: only the NEW steps, appended.',
  }
  return {
    origin: 'local',
    name: PLAN_TOOL,
    description:
      'The conversation plans, shown in the board. One op per call. `create` (title, Markdown `body`, `steps`), `update`, `submit` (for approval), `add_steps` (only the new steps; `note` = why), `approve` (`note` quotes the person), `close` (`status` done/dropped; `note` = why). `read` without `id`: one line per plan (id, title, status, steps done; `limit`/`page`); with `id`: the whole plan. Writes return the plan line.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['read', 'create', 'update', 'add_steps', 'submit', 'approve', 'close'] },
        id: { type: 'string', description: 'The plan (pl1, pl2…). read: absent = list of all plans (one line each).' },
        limit: { type: 'number', description: 'read without id: plans per page (default 30, max 100).' },
        page: { type: 'number', description: 'read without id: the page, from 1.' },
        title: { type: 'string', description: 'create/update: the plan title, short.' },
        body: { type: 'string', description: 'create/update: the plan itself, in Markdown.' },
        steps,
        status: { type: 'string', enum: ['done', 'dropped'], description: 'close: how it ended.' },
        note: { type: 'string', description: 'approve: the person approving in the chat (quote). add_steps: why (what the person asked). close: why.' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      if (!context?.sessionId) return { status: 'error', result: `${PLAN_TOOL} only works inside a conversation.` }
      const id = typeof args.id === 'string' ? args.id : undefined
      if (args.op === 'read')
        return runPanelOp(panels, context, undefined, (panel) =>
          id
            ? plansMarkdown(panel, id)
            : planListMarkdown(panel, { ...(typeof args.limit === 'number' ? { limit: args.limit } : {}), ...(typeof args.page === 'number' ? { page: args.page } : {}) }),
        )
      const op = typeof args.op === 'string' && ['create', 'update', 'add_steps', 'submit', 'approve', 'close'].includes(args.op) ? `plan_${args.op}` : undefined
      if (!op) return { status: 'error', result: 'op: one of read, create, update, add_steps, submit, approve, close' }
      return runPanelOp(panels, context, { ...args, op } as unknown as TPanelOp)
    },
  }
}

/** Lê o board, aplica a operação (ausente = só leitura, com `show`), grava e devolve o texto: só a linha do que mudou. */
async function runPanelOp(
  panels: NonNullable<ILocalToolDeps['panels']>,
  context: { sessionId?: string; agentId?: string },
  op: TPanelOp | undefined,
  show?: (panel: IConversationPanel) => string,
): Promise<{ status: 'success' | 'error'; result: string }> {
  const sessionId = context.sessionId!
  let current: IConversationPanel
  try {
    current = await panels.get(sessionId)
  } catch (error: unknown) {
    return { status: 'error', result: `Could not read the board: ${toMessage(error)}` }
  }
  if (!op) {
    try {
      return { status: 'success', result: show ? show(current) : '' }
    } catch (error: unknown) {
      return { status: 'error', result: toMessage(error) }
    }
  }
  const turn = panels.turnOf?.(sessionId)
  const now = new Date()
  const agentId = context.agentId ?? 'agent'
  const at = { ...(turn !== undefined ? { turn } : {}), by: agentId, now }
  try {
    // ⚖️ Quem marca bloqueado diz o que espera (ver `Turn.Closing`). O id e o título são conferidos ANTES de o pedido sair.
    const waits = panels.waits && !(await panels.waits.delegated(sessionId)) ? panels.waits : undefined
    if ((op.op === 'add' || op.op === 'update') && (op.status === 'blocked' || op.waitsFor !== undefined)) {
      const { waitsFor, ...plain } = op
      const dry = applyPanelOp(current, plain as TPanelOp, at).panel
      const id = op.op === 'update' ? op.id : undefined
      const item = dry.items.find((candidate) => candidate.id === id) ?? dry.items[dry.items.length - 1]
      const wait =
        waits && item.status === 'blocked' ? await settleWait(waits, current, { title: item.title, current: item.waitsFor }, waitsFor, { sessionId, agentId, now }) : undefined
      op = { ...plain, ...(wait ? { waitsFor: wait } : {}) } as TPanelOp
      current = await panels.get(sessionId)
    }
    const { panel, changed } = applyPanelOp(current, op, at)
    await panels.save(sessionId, panel)
    const note = waits ? await afterBoardChange(waits, current, panel, { sessionId, agentId, now }) : ''
    return { status: 'success', result: `Saved: ${changed}\n${touchedLine(panel, op)}${note}` }
  } catch (error: unknown) {
    return { status: 'error', result: `Not saved — fix and call again: ${toMessage(error)}` }
  }
}

/**
 * `propose_draft`: o construtor entrega o rascunho. ⛔ NÃO GRAVA: confere com as regras do cadastro e devolve os
 * problemas ao modelo (para ele corrigir) ou o aceite. A tela lê o rascunho dos argumentos da chamada e a pessoa salva.
 * O tipo vem do agente (o construtor de skills só propõe skill); outro agente não tem o que propor.
 */
function proposeDraftTool(drafts: IDraftChecker): ILocalTool {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  return {
    origin: 'local',
    name: PROPOSE_DRAFT_TOOL,
    description:
      'Hands the draft to the person to review beside the conversation; saves nothing. Checks it with the save rules and returns problems per field: fix and call again. Fields by kind — rule: title, body; spec/adr/knowledge: id, title, summary, body, docIds, docRefs; skill/command: id, description, body, docIds, docRefs; agent: agent (the record exactly as save_agent takes it), initialContext, resources.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'spec/adr/skill/command: slug (lowercase, digits, hyphens). Existing id of the same kind = adjusting it' },
        title: { type: 'string', description: 'rule/spec/adr: short title' },
        summary: { type: 'string', description: 'spec/adr: one line shown in the conversation index' },
        description: { type: 'string', description: 'skill/command: one concrete line: what it does and when to use it' },
        body: { type: 'string', description: 'Body per the protocol (markdown; a rule = one or two imperative sentences)' },
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'skill/command/spec/adr/knowledge: documents to attach (ids from the document index); never a path in the text',
        },
        docRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'docIds to attach by reference (id, title, size; read_doc if needed) instead of in full, for large docs',
        },
        global: { type: 'boolean', description: 'true = global (all projects); default: the conversation project' },
        agent: {
          type: 'object',
          description:
            'agent: the record exactly as save_agent takes it (id, name, soul, systemPrompt, providers, modes, reasoningEfforts, allowedTools, role, adminOnly, projectId).',
        },
        initialContext: { type: 'array', items: { type: 'string' }, description: 'agent: spec ids loaded in full, in order (set_agent_initial_context)' },
        resources: { type: 'object', description: 'agent: { skills, commands } — ids, ["*"] = all, [] = none (set_agent_resources); absent = all' },
      },
      required: [],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const kind = builderKindOf(context?.agentId)
      if (!kind) return { status: 'error', result: `${PROPOSE_DRAFT_TOOL} is only for the core builder.` }
      const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined)
      const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined)
      if (kind === 'agent') {
        if (!drafts.agentDraftIssues) return { status: 'error', result: 'Agent drafts are not available here.' }
        const resources = record(args.resources)
        const draft = {
          kind,
          agent: record(args.agent),
          initialContext: ids(args.initialContext),
          ...(resources ? { resources: { skills: ids(resources.skills), commands: ids(resources.commands) } } : {}),
        }
        const checked = await drafts.agentDraftIssues(draft)
        if (checked.issues.length)
          return { status: 'error', result: `The draft has problems — fix and call again:\n${checked.issues.map((issue) => `- ${issue.field}: ${issue.message}`).join('\n')}` }
        return {
          status: 'success',
          result: `Draft delivered (${checked.updates ? `adjusts the existing agent ${checked.id}` : `new agent ${checked.id}`}, ${checked.projectId ? `project ${checked.projectId}` : 'global'}). Nothing was saved: the person reviews it next to the conversation. Save it only after they confirm here.`,
        }
      }
      if (typeof args.body !== 'string') return { status: 'error', result: 'The draft has problems — fix and call again:\n- body: required' }
      const draft = {
        kind,
        id: text(args.id),
        title: text(args.title),
        summary: text(args.summary),
        description: text(args.description),
        body: text(args.body),
        docIds: Array.isArray(args.docIds) ? args.docIds.filter((id): id is string => typeof id === 'string') : undefined,
        docRefs: ids(args.docRefs),
        global: args.global === true,
      }
      const { issues, updates, id, projectId } = drafts.draftIssues(draft, context?.conversationProjectId)
      if (issues.length)
        return { status: 'error', result: `The draft has problems — fix and call again:\n${issues.map((issue) => `- ${issue.field}: ${issue.message}`).join('\n')}` }
      const scope = projectId ? `project ${projectId}` : 'global'
      const what = updates ? `adjusts the existing ${kind} ${id}` : `new ${kind}${id ? ` ${id}` : ''}`
      return {
        status: 'success',
        result: `Draft delivered (${what}, ${scope}). Nothing was saved: the person reviews it next to the conversation. Save it only after they confirm here.`,
      }
    },
  }
}

/** ⛔ O comando que só mostra uma variável secreta que vale agora (ver `printsSecret`): o motivo da recusa, ou nada. */
function secretPrintRefusal(command: string, context: IExecutionContext | undefined, secrets: ILocalToolDeps['secrets']): string | undefined {
  const names = secrets?.sources(context?.agentId, context?.sessionId, context?.conversationProjectId).map((source) => source.name) ?? []
  const reason = printsSecret(command, names)
  return reason ? `Refused: ${reason}. Use the variable in the command ($NAME); never print it.` : undefined
}

/**
 * `use_resource`: um recurso inteiro, dos que o índice do prompt lista — a skill e o command liberados (com os documentos
 * anexados) ou um trigger do próprio agente. ⛔ Só o que ESTE agente (o `agentId` do contexto) pode usar; o resto responde
 * como inexistente. A skill ainda passa pela regra de permissão `skill`.
 */
function useResourceTool(resources: IResourceLoader, permissions?: IPermissionChecker, secrets?: ILocalToolDeps['secrets']): ILocalTool {
  return {
    origin: 'local',
    name: USE_RESOURCE_TOOL,
    description:
      'Loads a resource listed in your instructions, by kind and id: skill, command, or trigger (an on-demand action of yours or of a loaded skill/command, id `<skill>/<trigger>`). Load before doing what it covers, and follow it.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...USABLE_KINDS], description: 'skill, command or trigger' },
        id: { type: 'string', description: 'The id, as listed' },
      },
      required: ['kind', 'id'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const kind = USABLE_KINDS.find((item) => item === args.kind)
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!kind) return { status: 'error', result: `kind: one of ${USABLE_KINDS.join(', ')}` }
      // ⛔ O trigger de uma skill passa pela regra da skill dona: negada a skill, negados os triggers dela.
      const owner = kind === 'trigger' && id.includes('/') ? id.split('/')[0] : undefined
      const skill = kind === 'skill' ? id : owner && resources.resourceKindOf?.(owner) === 'skill' ? owner : undefined
      if (skill) {
        const verdict = permissions?.check(askerOf(context), { category: 'skill', value: skill }, { log: true })
        if (verdict && !verdict.allowed) return { status: 'error', result: `Not permitted: ${verdict.reason}` }
      }
      const body = id ? resources.loadResource(kind, id, context?.agentId) : undefined
      if (!body) return { status: 'error', result: `${kind} not found: ${id || '(no id)'}` }
      // As variáveis secretas da skill ou do command passam a valer nesta conversa (ver `ResourceSecret.Model`).
      if (kind === 'skill' || kind === 'command') secrets?.markLoaded(context?.sessionId, kind, id)
      return { status: 'success', result: body }
    },
  }
}

/** `search_resources`: acha, por palavras no id e na descrição, o recurso que o agente pode carregar (o índice pode não bastar). */
function searchResourcesTool(resources: IResourceLoader): ILocalTool {
  return {
    origin: 'local',
    name: SEARCH_RESOURCES_TOOL,
    description: 'Finds loadable skills, commands and triggers by words in id and description; load with use_resource.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Every word must appear' },
        kind: { type: 'string', enum: [...USABLE_KINDS], description: 'Only this kind' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const query = typeof args.query === 'string' ? args.query : ''
      const kind = USABLE_KINDS.find((item) => item === args.kind)
      const found = resources.searchResources?.(query, kind, context?.agentId) ?? []
      if (!found.length) return { status: 'success', result: 'Nothing found.' }
      return { status: 'success', result: found.map((item) => `- ${item.kind} ${item.id} — ${item.description}`).join('\n') }
    },
  }
}

/**
 * `search_docs`: acha documentos pelo ASSUNTO — no título, no resumo e no texto —, com o trecho que casou. O índice do
 * prompt só tem título e resumo (e, com muitos documentos, só os recentes): é por aqui que o agente chega no resto.
 * ⛔ Só os globais e os do projeto da conversa, como o `read_doc`.
 */
function searchDocsTool(docs: IDocReader): ILocalTool {
  return {
    origin: 'local',
    name: SEARCH_DOCS_TOOL,
    description:
      'Searches reference documents (specs, ADRs, knowledge) by title, summary and full text; returns the best matches with the matching excerpt. Read one in full with read_doc.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words, any order (accents optional)' },
        kind: { type: 'string', description: 'Optional: only spec, adr or knowledge' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) return { status: 'error', result: 'search_docs requires a non-empty query.' }
      const kind = DOC_KINDS.find((item) => item === args.kind)
      const hits = docs.searchDocs!(query, context?.conversationProjectId, kind)
      if (!hits.length) return { status: 'success', result: `No document matches "${query}".` }
      return {
        status: 'success',
        result: hits
          .map((hit) => `- [${hit.kind}${hit.status ? ` · ${STATUS_LABEL[hit.status]}` : ''}] ${hit.id} — ${hit.title}${hit.summary ? `: ${hit.summary}` : ''}\n  …${hit.excerpt}…`)
          .join('\n'),
      }
    },
  }
}

/** O status na linha da busca: o substituído e o arquivado aparecem, mas marcados (não aplique). */
const STATUS_LABEL: Readonly<Record<TDocStatus, string>> = { proposed: 'proposed', accepted: 'accepted', superseded: 'SUPERSEDED', archived: 'ARCHIVED' }

/**
 * `read_doc`: o documento inteiro (markdown) de uma spec ou ADR do índice que a conversa recebeu no prompt.
 * ⛔ Só o global ou o do projeto da conversa; o de outro projeto responde como inexistente — a não ser que esteja
 * anexado a uma skill ou command que ESTE agente pode carregar, ou a um documento que ele já pode ler (a cadeia de
 * anexos, ver `GuidanceService.attachedDoc`). Pela skill, vale ainda a regra de permissão `skill`, como no
 * `use_resource`: o anexo não abre mais do que o recurso, ou o documento pai, carregado entregaria.
 * O texto devolvido traz os anexos do documento (inteiros e por referência).
 */
function readDocTool(docs: IDocReader, permissions?: IPermissionChecker): ILocalTool {
  return {
    origin: 'local',
    name: READ_DOC_TOOL,
    description: 'Reads a spec or ADR listed under "Reference documents" in your instructions, in full, by id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Document id, as listed' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      const attached = (docId: string) => {
        const found = docs.attachedDoc?.(docId, context?.agentId, context?.conversationProjectId)
        const open = found?.via.some((item) => item.kind !== 'skill' || !permissions || permissions.check(askerOf(context), { category: 'skill', value: item.id }).allowed)
        return open ? found!.doc : undefined
      }
      const doc = id ? (docs.readDoc(id, context?.conversationProjectId) ?? attached(id)) : undefined
      if (!doc) return { status: 'error', result: `Document not found: ${id || '(no id)'}` }
      return { status: 'success', result: docs.docText ? docs.docText(doc, context?.conversationProjectId) : `# ${doc.title} [${doc.kind}]\n\n${doc.body}` }
    },
  }
}

const SEARCH_LIMIT_DEFAULT = 5
const SEARCH_LIMIT_MAX = 10

/** O HTML do DuckDuckGo é estável o bastante para os primeiros resultados: título, URL do destino e trecho. */
export function parseResults(html: string, limit = SEARCH_LIMIT_DEFAULT): string {
  const results: string[] = []
  const blocks = html.split('result__body').slice(1)

  for (const block of blocks) {
    if (results.length >= limit) break
    const anchor = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    const title = stripTags(anchor?.[1] ?? '')
    const url = targetUrl(/\bhref="([^"]*)"/.exec(anchor?.[0] ?? '')?.[1] ?? '')
    const snippet = stripTags(match(block, /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/))
    if (title && snippet) results.push(`Title: ${title}\n${url ? `URL: ${url}\n` : ''}Snippet: ${snippet}`)
  }

  return results.join('\n\n') || 'No results found.'
}

/** O destino real: o DuckDuckGo passa o link por `//duckduckgo.com/l/?uddg=<url>`; só http(s) sai daqui. */
function targetUrl(href: string): string {
  const raw = href.replace(/&amp;/g, '&').trim()
  if (!raw || raw.startsWith('#')) return ''
  try {
    const link = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
    const target = link.hostname.endsWith('duckduckgo.com') && link.pathname === '/l/' ? (link.searchParams.get('uddg') ?? '') : link.href
    const url = new URL(target)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

/** `limit` do agente: inteiro de 1 a 10; fora disso, o padrão (5) ou o teto. */
function searchLimit(value: unknown): number {
  const asked = Math.floor(Number(value))
  return Number.isFinite(asked) && asked >= 1 ? Math.min(asked, SEARCH_LIMIT_MAX) : SEARCH_LIMIT_DEFAULT
}

function match(source: string, pattern: RegExp): string {
  return pattern.exec(source)?.[1] ?? ''
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * `ssh_sign`: assina com a chave SSH importada de uma conta do projeto (Projeto → Contas) sem ela entrar no cerco — o
 * formato do `ssh-keygen -Y sign`, para gerar um token ou provar quem pede. ⛔ A permissão `account <id>` decide, e a
 * decisão fica registrada.
 */
function sshSignTool(sign: (projectId: string, id: string, namespace: string, data: string) => Promise<string>, permissions: IPermissionChecker): ILocalTool {
  return {
    origin: 'local',
    name: 'ssh_sign',
    description: 'Signs data with a project SSH key (Project → Accounts) without exposing it. Returns the `ssh-keygen -Y sign` signature.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'SSH key account id' },
        namespace: { type: 'string', description: 'Signature namespace ("git", "file", or what the verifier expects)' },
        data: { type: 'string', description: 'Exact text to sign' },
      },
      required: ['account', 'namespace', 'data'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const asker = askerOf(context)
      const account = String(args.account ?? '').trim()
      const namespace = String(args.namespace ?? '').trim()
      if (!asker.projectId) return { status: 'error', result: 'ssh_sign only works in a project conversation.' }
      if (!/^[A-Za-z0-9@._-]{1,64}$/.test(namespace)) return { status: 'error', result: 'namespace: letters, digits, @ . _ -' }
      const verdict = permissions.check(asker, { category: 'account', value: account }, { log: true })
      if (!verdict.allowed) return { status: 'error', result: `Not permitted: ${verdict.reason}` }
      try {
        return { status: 'success', result: await sign(asker.projectId, account, namespace, String(args.data ?? '')) }
      } catch (error: unknown) {
        return { status: 'error', result: toMessage(error) }
      }
    },
  }
}

/** O comando cercado e pronto, e quem solta o que ele segura (o token de rede, o kit SSH). */
/** 🧱 O plano do agente mais o que o processo do gateway precisa: ler o pacote e o Chromium, gravar o perfil e a saída. */
export function withLaunchPaths(
  plan: ICercoPlan,
  launch: Pick<ICercoLaunchRequest, 'readable' | 'writable'>,
  root: string,
  list: (dir: string) => string[] = listNames,
): ICercoPlan {
  const reach = [...launch.readable, ...launch.writable]
  return {
    ...plan,
    readDeny: carveDenied(plan.readDeny, launch.writable, root, list),
    readAllow: [...new Set([...plan.readAllow, ...reach])],
    writeAllow: [...new Set([...plan.writeAllow, ...launch.writable])],
    writeDeny: carveDenied(plan.writeDeny, launch.writable, root, list),
  }
}

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

interface IPrepared {
  line: string
  root: string
  env: Record<string, string>
  notes: string
  release: () => void
  /** Ata o pid do processo ao registro do explorador. */
  track: (pid: number) => void
  logDir: string
}

/** O aviso do tempo cortado: o que valeu e o caminho para o comando longo. */
export function capNotice(askedSeconds: number, ceilingMs: number): string {
  const ceiling = Math.round(ceilingMs / 1000)
  return `Notice: you asked for ${askedSeconds}s, but this agent's run_bash limit is ${ceiling}s; the command runs with ${ceiling}s. For long commands (build, tests, pre-commit), use bash_start and follow with bash_logs.\n`
}

/**
 * ⚖️ ESPERAR É DO GATEWAY, NÃO DO `sleep`. Medido na .4 em 26–27/12: 741 `run_bash` de `sleep` e 649 `bash_logs` em 12.529
 * chamadas, só para saber se um build acabou. Cada volta relê a conversa inteira no modelo, monta um cerco, e a releitura
 * igual ainda caía no detector de laço. Com `waitSeconds` a leitura volta no instante em que o processo acaba.
 * O teto é o menor limite por chamada entre os provedores (`ANTIGRAVITY_BASH_MAX_S`).
 * Sinal de falha: os `run_bash` que são só `sleep` não caem nos turnos com processo em segundo plano.
 */
const LOG_WAIT_MAX_S = 150

/** `bash_logs`, `bash_stop` e `bash_list`: os processos da conversa (cada uma só vê os seus). */
function backgroundTools(
  processes: BackgroundProcesses,
  start: (command: string, name: string | undefined, context: IExecutionContext | undefined) => Promise<IToolResult>,
  guardRefusal: (command: string, context: IExecutionContext | undefined) => Promise<string | undefined>,
): ILocalTool[] {
  const describe = (entry: { id: string; name: string; status: string; code?: number | null; startedAt: Date; background: boolean }) =>
    `${entry.id} · ${entry.background ? 'background' : 'command'} · ${entry.status}${entry.code !== undefined && entry.code !== null ? ` (code ${entry.code})` : ''} · ${entry.name} · since ${entry.startedAt.toISOString().slice(11, 19)}`
  return [
    {
      origin: 'local',
      name: 'bash_start',
      description: 'Starts a long command in the background (server, watcher, long test run) under the run_bash rules and sandbox. Returns an id.',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string', description: 'The bash command' }, name: { type: 'string', description: 'A short label' } },
        required: ['command'],
        additionalProperties: false,
      },
      async execute(args, context) {
        const command = String(args.command ?? '')
        const denied = await guardRefusal(command, context)
        if (denied) return { status: 'error', result: policyRefusal(denied, command) }
        if (dumpsClusterSecret(command)) return { status: 'error', result: CLUSTER_SECRET_REFUSAL }
        return start(command, typeof args.name === 'string' ? args.name : undefined, context)
      },
    },
    {
      origin: 'local',
      name: 'bash_logs',
      description:
        'Reads, by id, the output of a bash_start process or the full log of a long run_bash. `tail`: last lines; `grep`: filter. To wait for the process, pass waitSeconds instead of running sleep.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          tail: { type: 'number', description: 'Last lines (default 200, max 2000)' },
          grep: { type: 'string', description: 'Only lines containing this text' },
          waitSeconds: { type: 'number', description: `Wait for the process to END before reading; returns as soon as it does (max ${LOG_WAIT_MAX_S})` },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async execute(args, context) {
        const entry = context?.sessionId ? processes.get(context.sessionId, String(args.id ?? '')) : undefined
        if (!entry?.logFile) return { status: 'error', result: `No process with id ${String(args.id)} in this conversation.` }
        await processes.waitEnd(entry.id, Math.min(Math.max(Number(args.waitSeconds) || 0, 0), LOG_WAIT_MAX_S) * 1000)
        const lines = Math.min(Math.max(Number(args.tail) || 200, 1), 2000)
        const grep = typeof args.grep === 'string' && args.grep ? args.grep : undefined
        const text = tailOf(entry.logFile, grep ? 20_000 : lines)
        const picked = grep
          ? text
              .split('\n')
              .filter((line) => line.includes(grep))
              .slice(-lines)
              .join('\n')
          : text
        // O `bash_start` que escreveu no principal (conversa em worktree): a mesma nota do `run_bash`, só a dela.
        const main = mainRepositoryNote(picked, entry.command, context?.workFolder)
        return { status: 'success', result: `${describe(entry)}\n${clipOutput(picked || '(no output yet)', 20_000)}${main}` }
      },
    },
    {
      origin: 'local',
      name: 'bash_stop',
      description: 'Stops a background process (and its children) by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      async execute(args, context) {
        const entry = context?.sessionId ? processes.stop(context.sessionId, String(args.id ?? '')) : undefined
        if (!entry) return { status: 'error', result: `No process with id ${String(args.id)} in this conversation.` }
        return { status: 'success', result: describe(entry) }
      },
    },
    {
      origin: 'local',
      name: 'bash_list',
      description: 'Lists the background processes and saved logs of this conversation.',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      async execute(_args, context) {
        const entries = context?.sessionId ? processes.list(context.sessionId) : []
        return { status: 'success', result: entries.length ? entries.map(describe).join('\n') : 'No processes in this conversation.' }
      },
    },
  ]
}

/** O caminho é um `.env` (não um modelo como `.env.example`)? */
function isEnvFile(path: string): boolean {
  return ENV_FILE_PATTERNS.some((pattern) => pathMatches(pattern, path)) && !SECRET_TEMPLATES.some((template) => pathMatches(template, path))
}

/** A máscara que as ferramentas usam (ver `Secret.Masker`). */
export interface ILocalMask {
  text(text: string, sessionId?: string): string
  register(sessionId: string, secrets: ReadonlyArray<{ value: string; label: string }>): void
  literalIn(command: string, sessionId?: string): string | undefined
}

/** A regra é um destino TCP exato fora do HTTP: `host:porta`, sem `*`, porta que não é 80/443, e não o localhost (esse tem encaminhador). */
/**
 * ⚖️ O portão só abre o loopback com a regra EXATA `localhost:<porta>` (ver `Network.Gate.decide`). Uma regra mais larga que
 * também libera (`localhost`, `localhost:*`) vencia a exata na checagem e o portão recusava, mesmo com a exata liberada.
 * Liberado e com a exata entre as regras do comando (`localPorts`): o padrão que vai ao portão é a exata. A negação segue
 * vencendo (só se troca o padrão do que já foi liberado).
 */
export function loopbackPattern(allowedPattern: string | undefined, host: string, port: number, localPorts: readonly number[]): string | undefined {
  if (allowedPattern === undefined || host !== 'localhost' || !localPorts.includes(port)) return undefined
  return `localhost:${port}`
}

export function exactTcpTarget(pattern: string): boolean {
  const match = /^([^\s:*]+|\[[0-9a-f:]+\]):(\d{1,5})$/i.exec(pattern.trim())
  if (!match) return false
  const [, host, port] = match
  return !['80', '443'].includes(port) && !/^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(host)
}

/**
 * A recusa da política com a SAÍDA: o privilegiado no host remoto passa com uma regra que o libere e o cite (a pessoa
 * aprova); o local, nunca. O motivo técnico fica no começo (o log e os testes o leem).
 */
export function policyRefusal(denied: string, command: string): string {
  const base = `Refused by the gateway tool policy: ${denied}.`
  // ⚖️ A trava que cede à regra exata: a recusa já diz a regra; falta dizer como pedir.
  if (/exact rule/.test(denied)) return `${base} To allow it, ${RULE_HINT}.`
  if (!/privilege escalation|host power control/.test(denied)) return base
  return /(^|[\s;&|(])ssh\s/.test(command)
    ? `${base} On the remote host, sudo/su/reboot only pass with a terminal rule that allows them AND cites them (e.g. \`ssh 10.10.0.1 sudo k3s kubectl *\`). Request the rule (with save_permission_rules if you have it; otherwise ask whoever coordinates you); a person approves.`
    : `${base} Locally, only with an exact terminal rule that cites it (e.g. \`sudo systemctl restart nginx\`). Request the rule (with save_permission_rules if you have it; otherwise ask whoever coordinates you); a person approves.`
}

/**
 * A pasta do `cd` que abre a linha (`cd repositories/x && …`), relativa à raiz: só quando ela é LITERAL, vem seguida de `&&`
 * (se o `cd` falha, nada roda na raiz) e é a única troca de pasta da linha (sem `cd`, `pushd` nem `popd` depois). Fora disso,
 * nada: os caminhos valem a partir da raiz, como antes. A exceção é o rascunho do cerco (`cd $TMPDIR && … > x`, o Argos em
 * 09/11): a variável que o cerco define vira a pasta absoluta, e só quando cai dentro de `places`.
 */
function leadingCd(command: string, commands: readonly IShellCommand[], places: readonly string[] = []): string | undefined {
  const first = commands[0]
  if (!first || first.name !== 'cd' || first.argv.length !== 2 || first.dynamicArgs?.length) return undefined
  if (commands.slice(1).some((part) => ['cd', 'pushd', 'popd'].includes(part.name))) return undefined
  const scratch = posix.normalize(first.argv[1]!)
  if (/^\s*cd\s+"?\$\{?(TMPDIR|HOME)\}?[A-Za-z0-9_@%+=:,./-]*"?\s*&&/.test(command) && isAbsolute(scratch))
    return places.some((dir) => scratch === posix.resolve(dir) || scratch.startsWith(`${posix.resolve(dir)}/`)) ? scratch : undefined
  if (!/^\s*cd\s+[A-Za-z0-9_@%+=:,./-]+\s*&&/.test(command)) return undefined
  const dir = posix.normalize(first.argv[1]!)
  if (isAbsolute(dir) || dir === '.' || dir === '..' || dir.startsWith('../')) return undefined
  return dir
}

/** O argv com os caminhos relativos (palavras com `/`, fora opções) vistos da raiz; `undefined` se nenhum muda. */
function shiftArgv(argv: readonly string[], dir: string): string[] | undefined {
  let changed = false
  const shifted = argv.map((word) => {
    if (!word.includes('/') || /^[-/~$]/.test(word) || word.includes('=') || word.includes('://')) return word
    const path = posix.normalize(posix.join(dir, word))
    if (path.startsWith('../')) return word
    changed = true
    return path
  })
  return changed ? shifted : undefined
}

/**
 * Embutidos do shell sem efeito fora do próprio comando (a saída, o diretório e o fluxo dele). ⚖️ Os de fluxo entraram em 27/12: um
 * `break` ou `exit 1` no meio do script recusava a linha inteira por falta de regra (cerca de 40 vezes numa semana, na .4).
 * ⛔ O `read` fica de fora: grava em variável pelo nome (`read PATH <<< /x`), e a troca de uma variável perigosa não seria vista.
 */
const HARMLESS_BUILTINS: ReadonlySet<string> = new Set([
  ...['echo', 'printf', 'pwd', 'cd', 'true', 'false', 'test', '[', ':'],
  ...['break', 'continue', 'exit', 'return', 'set', 'shift', 'umask', 'wait'],
])

/** Uma regra de NEGAÇÃO (agente, projeto ou sistema) cobre a parte? Então o embutido não passa sozinho. */
function explicitlyDenied(permissions: IPermissionChecker, asker: IPermissionAsker, part: { text: string; argv: readonly string[] }): boolean {
  const verdict = permissions.check(asker, { category: 'terminal', value: part.text, argv: [...part.argv] }, { log: false })
  return !verdict.allowed && !!verdict.rule && verdict.rule.decision === 'deny'
}

/** O teto da leitura do turno (ver `Reading.Policy`). */
function readBudgetChars(context: IExecutionContext | undefined): number {
  return context?.readBudgetChars ?? defaultReadBudget()
}

/**
 * 📖 O comando que só lê um arquivo, com o jeito de continuar depois do teto: o `read_file` a partir da linha certa (no
 * `sed -n 'a,bp'`, contada do `a`). `undefined` = não é leitura simples, a saída segue o corte do terminal.
 */
function fileReadOf(command: string): ((line: number) => string) | undefined {
  const path = plainFileRead(command)
  if (!path) return undefined
  const first = /^\s*sed\s+-n\s+['"]?(\d+)/.exec(command)
  const shift = first ? Number(first[1]) - 1 : 0
  const plain = /^\s*(cat|sed)\b/.test(command)
  return (line) => (plain ? `Continue with read_file (path: ${path}, offset: ${line + shift}).` : `Continue with read_file (path: ${path}) from where you stopped.`)
}
