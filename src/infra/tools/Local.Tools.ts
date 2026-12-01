import { BOARD_SECTIONS, boardEntryMarkdown, boardListMarkdown, planListMarkdown, touchedLine } from '@domain/models/BoardRead.Model'
import {
  applyPanelOp,
  BOARD_TOOL,
  IConversationPanel,
  LEGACY_BOARD_TOOL,
  PANEL_ITEM_STATUSES,
  plansMarkdown,
  TPanelItemStatus,
  TPanelOp,
} from '@domain/models/ConversationPanel.Model'
import { PLAN_TOOL } from '@domain/models/ConversationPlan.Model'
import { aliasWarning, deprecatedTool } from '@domain/Tool.Deprecations'
import { printsSecret } from '@domain/models/ResourceSecret.Model'
import { terminalEnv } from '@domain/Agent.Identity'
import type { IPermissionAsker, IPermissionChecker } from '@application/Permissions.Service'
import { accountOpensHost } from '@domain/AccountHosts.Policy'
import { cercoPlan, hiddenWriteNote, ICercoPlan, machinePlan, repositoryFolders } from '@domain/Cerco.Plan'
import { definesGitAlias, ENV_FILE_PATTERNS, hasGitDeny, matches, pathMatches, SECRET_TEMPLATES } from '@domain/Permission.Policy'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { pagedText, plainFileRead, readBudgetChars as defaultReadBudget } from '@domain/Reading.Policy'
import { type IWorktreePlace, mainRepositoryNote } from '@domain/Worktree.Policy'
import { exec } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { subscriptionEnv, workspaceFor } from '@infra/adapters/support/Subscription.Workspace'
import { cliToolResultDirs } from '@infra/adapters/support/Cli.ToolResults'
import { projectAliases, repositoryDirs, siblingReader } from '@infra/workspace/Work.Folder'
import type { IHostApprovals } from '@application/HostApprovals.Service'
import { commandDirOf, ISshKitIdentity, removeSshKit, writeSshKit, writeSshRoute } from '@infra/accounts/Ssh.Kit'
import { CLUSTER_SECRET_REFUSAL, dumpsClusterSecret } from '@domain/Secret.Mask'
import { BACKGROUND_LIMITS, backgroundMaxProcesses, BackgroundProcesses, backgroundProcesses, clipOutput, startCommand, tailOf } from './Background.Processes'
import { CONNECTOR_NAME, IProjectSandbox, projectSandbox, SANDBOX_SHELL } from '@infra/sandbox/Project.Sandbox'
import { DOC_KINDS, IProjectDoc, READ_DOC_TOOL, SEARCH_DOCS_TOOL, TDocKind, TDocStatus } from '@domain/models/ProjectDoc.Model'
import { IDocHit } from '@domain/ports/GuidanceRepository.Port'
import { AGENT_TRIGGER_TOOL, SEARCH_RESOURCES_TOOL, TUsableKind, USABLE_KINDS, USE_RESOURCE_TOOL } from '@domain/models/Resource.Model'
import type { IAgentTrigger } from '@domain/models/Agent.Model'
import { IBuilderDraft } from '@domain/models/Protocol.Model'
import { builderKindOf, PROPOSE_DRAFT_TOOL } from '@domain/Builder.Agents'
import { ITodoItem, todoIssues, todoText, UPDATE_TODOS_TOOL } from '@domain/models/ConversationTodo.Model'
import { renderDocumentTool } from './Document.Tool'
import { generateImageTool, type IImageSetup } from './Image.Tool'
import { notifyTool, type INotifyDesk } from './Notify.Tool'
import type { IDocumentTemplate } from '@infra/documents/Document.Renderer'
import { deliverFileTool, type IFileDeliveries, type IFileToolDeps, type IOwnFolder, localFileReader, makeFileTools, realOf, type TAgentFileReader } from './File.Tools'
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

/** Onde moram os triggers dos agentes (o catálogo de agentes). */
export interface ITriggerStore {
  /** Os triggers do agente; `undefined` = agente que não existe (ou de fábrica, que não se edita). */
  triggersOf(agentId: string): IAgentTrigger[] | undefined
  /** Grava a lista inteira; lança com os problemas quando ela não passa pela regra. */
  saveTriggers(agentId: string, triggers: IAgentTrigger[], by: string): void
  /** O projeto do agente (`null` = global). Presente: o `agent_trigger` só alcança agentes do MESMO projeto de quem chama. */
  projectOf?(agentId: string): string | null
  /**
   * O trigger veio de uma fonte do repositório (`importedFrom`): o Importador do projeto do agente marca o item como
   * importado (ver `ImportJobService.markImported`). Lança com o motivo; ausente = sem a marca.
   */
  markImported?(agentId: string, triggerId: string, source: { path: string; repository?: string }, who: { agentId?: string; conversationId?: string }): void
}

export interface ILocalToolDeps {
  exec?: TExec
  fetchHtml?: TFetchHtml
  policy?: IBashPolicy
  /** O cerco do agente de projeto (ver `Project.Sandbox`). Ausente = o do processo. */
  sandbox?: IProjectSandbox
  /** Os triggers dos agentes, para o `agent_trigger`. Ausente = sem a ferramenta. */
  triggers?: ITriggerStore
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
  }
  /** Os arquivos entregues à pessoa (ver `ConversationFile.Model`). Ausente = sem `deliver_file`. */
  deliveries?: IFileDeliveries
  /**
   * Recebe a leitura dos arquivos do agente que vão a um MCP (ver `LocalFile.Arguments`), com as MESMAS travas das
   * ferramentas de arquivo. Ausente = ninguém a recebe (o caminho segue ao MCP como veio).
   */
  onFileReader?: (reader: TAgentFileReader) => void
  /** 📄 O modelo do documento do projeto (ver `render_document`). Ausente = o padrão. */
  documentTemplate?: (projectId: string | undefined) => IDocumentTemplate | undefined
  /** 🖼️ O modelo de imagem das Configurações (ver `generate_image`). Ausente = sem a ferramenta. */
  images?: IImageSetup
  /** 💬 As mensagens para as pessoas (ver `notify`). Ausente = sem a ferramenta. */
  messages?: INotifyDesk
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
  async function prepareSandboxed(command: string, context: IExecutionContext | undefined, permissions: IPermissionChecker): Promise<IPrepared | IToolResult> {
    const asker = askerOf(context)
    const folder = context?.workFolder
    const root = realOf(folder?.dir ?? (context?.projectId ? workspaceFor(context.projectId, '') : policy.cwd || workspaceFor(undefined, context?.sessionId ?? 'run_bash')))
    // O rascunho (HOME, caches, as contas) fica na pasta do projeto, fora da worktree; o `.git` comum entra no cerco.
    const own = context?.agentId ? deps.agentFolder?.(context.agentId, context.conversationProjectId) : undefined
    const shared = [...(deps.sharedFolders?.(asker.projectId, context?.agentId) ?? []), ...cliToolResultDirs(context?.sessionId)]
    const repositories = repositoryDirs(folder?.projectDir ?? root)
    const place: { repositories?: string[]; scratchBase?: string; gitCommonDir?: string; worktreeGitDir?: string; agentFolder?: IOwnFolder; sharedFolders?: string[] } = {
      ...(folder
        ? {
            scratchBase: realOf(folder.projectDir),
            ...(folder.gitCommonDir ? { gitCommonDir: realOf(folder.gitCommonDir) } : {}),
            ...(folder.worktreeGitDir ? { worktreeGitDir: realOf(folder.worktreeGitDir) } : {}),
          }
        : {}),
      // Os repositórios do projeto: irmãos só leitura e o `.git` de cada um protegido (ver `ICercoBase.repositories`).
      ...(repositories.length ? { repositories } : {}),
      ...(own ? { agentFolder: { ...own, dir: realOf(own.dir) } } : {}),
      ...(shared.length ? { sharedFolders: shared } : {}),
    }
    // 🖥️ O agente de máquina (o projeto o marcou e o sistema permite): o cerco aberto, o `/tmp` do host e a casa de verdade.
    const machine = permissions.layers?.(asker).machine === true
    // O `/tmp` do comando só é privado onde o cerco o monta vazio (Linux, ver `hostSocketDirs`); no Mac é o do host.
    const refusal = await terminalRefusal(command, root, permissions, asker, folder, {
      privateTmp: !!sandbox.wrapWith && process.platform === 'linux' && !machine,
      // ⚖️ O que o cerco define para ESTE comando (ver `scoped` em `wrapWithPlan`): `> $TMPDIR/x` vale o caminho real.
      variables: { TMPDIR: join(place.scratchBase ?? root, '.tmp'), HOME: join(place.scratchBase ?? root, '.home') },
      // As pastas de rascunho que o cerco deixa gravar sempre (`$TMPDIR`, `$HOME`): sem regra, como no próprio cerco.
      ...(sandbox.wrapWith ? { scratch: [join(place.scratchBase ?? root, '.tmp'), join(place.scratchBase ?? root, '.home')] } : {}),
      // A pasta privada do agente: o cerco já a abre no que ele pode (ler; gravar com a escrita de arquivos).
      ...(sandbox.wrapWith && own?.read ? { own: { dirs: [...new Set([own.dir, realOf(own.dir)])], write: own.write } } : {}),
    })
    if (refusal) return { status: 'error', result: `Not permitted: ${refusal}` }
    // 🌿 As travas de git desta instalação (ver `Git.Guard`): a pasta principal não troca de branch; protegida só por PR.
    const git = deps.gitGuard ? gitGuard((await analyzeShell(command)).commands, root, deps.gitGuard(), currentBranchOf) : { notes: [] }
    if (git.refusal) return { status: 'error', result: `Not permitted: ${git.refusal}` }
    if (!sandbox.wrapWith) return { status: 'error', result: 'O terminal fica bloqueado: este servidor não monta o cerco das permissões.' }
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
        ? [
            `⚠️ a porta ${gatewayHttpPort()} é a API do próprio gateway: fica sempre negada para os comandos, a menos que o admin ligue "Agentes alcançam a API deste gateway" (Sistema → Configurações).`,
          ]
        : []),
      ...(literal ? [`⚠️ o comando tem um segredo escrito por extenso (${literal}): use a variável de ambiente, não o valor.`] : []),
    ]
      .map((line) => `${line}\n`)
      .join('')
    const gate = networkGate()
    let wrapped: string | undefined
    let released = false
    const token = gate.register((host, port) => {
      // O portão quer o PADRÃO que liberou: rede local só passa com regra exata (sem `*`).
      const verdict = permissions.check(asker, { category: 'network', value: `${host}:${port}` }, { log: true })
      // ⚖️ A conta liberada abre a rede para o servidor dela (o GitHub, o host do Git HTTPS) sem regra `network`. Só onde nenhuma
      // regra decidiu (`default`): negar, do agente ou do projeto, e as travas do sistema seguem vencendo.
      if (accountOpensHost(verdict, accounts?.hosts, host, port)) return { allowed: true, reason: `permitido pela conta liberada (${host})`, ...(machine ? { open: true } : {}) }
      return { allowed: verdict.allowed, reason: verdict.reason, ...(verdict.rule ? { pattern: verdict.rule.pattern } : {}), ...(machine && verdict.allowed ? { open: true } : {}) }
    })
    // ⛔ O token de rede deste comando também é segredo da conversa: se aparecer em qualquer saída (`processes`, `run_bash`), sai mascarado.
    if (context?.sessionId) deps.mask?.register(context.sessionId, [{ value: token, label: 'NETWORK.token' }])
    // ⛔ A pasta PRIVADA deste comando (a chave SSH, o proxychains com o token de rede): na pasta de dados, que nenhum comando
    // lê; o cerco libera só esta, só para ele. Sai com o comando.
    const privateDir = commandDirOf(runDir(), token)
    // Uma vez só: o processo pode avisar a saída duas vezes (`error` e depois `close`), e a limpeza do cerco conta.
    const release = () => {
      if (released) return
      released = true
      gate.release(token)
      removeSshKit(privateDir)
      if (wrapped !== undefined) sandbox.done?.(wrapped)
    }
    try {
      // ⛔ A chave SSH do comando numa pasta PRIVADA do servidor (a de dados, que nenhum comando lê; só este recebe leitura
      // dela), nunca no HOME do projeto que os agentes dividem. Escrita ANTES do cerco, que a libera só para este comando.
      // Entre aspas: no app do Mac o Node mora em "Agents Gateway.app" (o ProxyCommand roda num shell).
      const viaGate = `"${process.execPath}" "${join(place.scratchBase ?? root, '.home', CONNECTOR_NAME)}" %h %p`
      // No Mac, sem conta SSH, o ssh comum também sai pela porta do gateway (lá não há o interceptador de TCP do Linux).
      const kitBin = accounts?.ssh?.length ? writeSshKit(privateDir, accounts.ssh, viaGate).bin : process.platform === 'darwin' ? writeSshRoute(privateDir, viaGate).bin : undefined
      let plan: ICercoPlan | undefined
      const line = await sandbox.wrapWith(command, root, (base) => (plan = machine ? machinePlan(layers, { ...base, system }) : cercoPlan(layers, { ...base, system })), token, {
        ...place,
        localPorts,
        tcp,
        tcpPorts,
        ...(machine ? { machine } : {}),
      })
      wrapped = line
      // As variáveis do agente por baixo, a identidade de quem chama por cima (ver `Agent.Identity`); as contas do projeto vêm depois.
      // ⛔ As variáveis secretas por cima das contas (a do recurso é mais específica), lidas AGORA: a skill carregada no meio
      // do turno já vale aqui. A máscara as recebe antes do processo nascer.
      const secrets = deps.secrets?.envFor(context?.agentId, context?.sessionId, context?.conversationProjectId).env
      const env: Record<string, string> = { ...terminalEnv(envOf(context), subscriptionEnv({ HOME: root }), context), ...accounts?.env, ...secrets }
      if (kitBin) env.PATH = `${kitBin}:${env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'}`
      const hidden = plan && process.platform === 'linux' && !machine ? hiddenWriteNote(plan, root, command) : ''
      return { line, root, env, notes: `${notes}${hidden}`, release, logDir: logDirOf(context?.sessionId) }
    } catch (error: unknown) {
      release()
      return { status: 'error', result: `${toMessage(error)}. O terminal fica bloqueado até o cerco funcionar.` }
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
    const result = await startCommand(prepared.line, { cwd: prepared.root, env: prepared.env, shell: SANDBOX_SHELL, timeoutMs, logFile, onExit: prepared.release }).done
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
      return { status: 'error', result: `${prepared.notes}Tempo esgotado (${Math.round(timeoutMs / 1000)}s): o comando e os filhos dele foram parados.\n${body}${note}` }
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
    if (!answer.approved) return { status: 'error', result: `Not permitted: ${reason}. A pessoa não aprovou (ou não respondeu a tempo): não rode de novo sem ela pedir.` }
    if (password && !answer.password) return { status: 'error', result: 'Aprovado sem a senha: o sudo não roda. Peça de novo se for preciso.' }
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
      const head = `Aprovado pela pessoa${answer.by ? ` (${answer.by})` : ''}: rodou fora do cerco.\n`
      if (result.timedOut) return { status: 'error', result: `${head}Tempo esgotado (${Math.round(timeoutMs / 1000)}s).\n${body}` }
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
    if (!sessionId) return { status: 'error', result: 'bash_start só funciona dentro de uma conversa.' }
    const printing = secretPrintRefusal(command, context, deps.secrets)
    if (printing) return { status: 'error', result: printing }
    // ⛔ A vaga é guardada ANTES da preparação (que espera): chamadas juntas não passam todas pela conta (`reserve`).
    const slot = processes.reserve(sessionId)
    if (slot === 'session') return { status: 'error', result: `Já há ${BACKGROUND_LIMITS.perSession} processos em segundo plano nesta conversa: pare um com bash_stop.` }
    // ⛔ O teto do gateway inteiro: cinco por conversa, em muitas conversas, ainda enchia a máquina.
    if (slot === 'total') return { status: 'error', result: `O servidor já tem ${backgroundMaxProcesses()} processos em segundo plano (somadas as conversas): espere um acabar.` }
    try {
      const prepared = await prepareSandboxed(command, context, permissions)
      if ('status' in prepared) return prepared
      const id = processes.newId()
      const entry = processes.start(sessionId, id, (name ?? command).slice(0, 80), command, prepared.line, {
        cwd: prepared.root,
        env: prepared.env,
        shell: SANDBOX_SHELL,
        logFile: join(prepared.logDir, `${id}.log`),
        onExit: prepared.release,
      })
      return {
        status: 'success',
        result: `${prepared.notes}Iniciado em segundo plano: id ${entry.id} (${entry.name}). Leia com bash_logs id ${entry.id}; pare com bash_stop id ${entry.id}. Vive até 8 h.`,
      }
    } finally {
      slot()
    }
  }

  /**
   * ⚖️ O repositório liberado dá a pasta de trabalho (ver `repositoryFolders`): o arquivo dentro dela, sem regra de leitura ou
   * escrita que decida, vale. Na escrita, o `.git` que roda código fora do cerco (config, hooks…) segue fechado.
   */
  function openedByRepository(context: IExecutionContext | undefined, kind: 'read' | 'write', path: string): boolean {
    const layers = deps.permissions?.layers?.(askerOf(context))
    const folder = context?.workFolder
    if (!layers || !folder) return false
    const root = fileRoot(context)
    const { work, siblings } = repositoryFolders(layers, { root: realOf(root), repositories: repositoryDirs(folder.projectDir) })
    const abs = realOf(resolve(root, path))
    const within = (dirs: readonly string[]) => dirs.some((dir) => abs === dir || abs.startsWith(`${dir}/`))
    if (kind === 'read') return within(work) || within(siblings)
    return within(work) && !/(^|\/)\.git(\/(config|config\.worktree|hooks|modules|info\/attributes|worktrees\/[^/]+\/(config\.worktree|commondir|gitdir))(\/|$)|$)/.test(abs)
  }

  // As travas dos arquivos: as mesmas no `read_file` e no `deliver_file`.
  const fileDeps: IFileToolDeps = {
    rootFor: fileRoot,
    // 🖥️ O agente de máquina: o caminho absoluto fora da pasta vale (ver `IFileToolDeps.machine`).
    machine: (context) => deps.permissions?.layers?.(askerOf(context)).machine === true,
    ownFolder: (context) => (context?.agentId ? deps.agentFolder?.(context.agentId, context.conversationProjectId) : undefined),
    // ⛔ Só leitura: o repositório irmão liberado por regra (ver `siblingReader`).
    siblingRead: (context) => siblingReader(context?.workFolder, deps.permissions?.layers?.(askerOf(context))),
    // Junto das pastas compartilhadas, a saída grande que o CLI do Claude guardou DESTA conversa (ver `Cli.ToolResults`).
    sharedFolders: (context) => [...(deps.sharedFolders?.(askerOf(context).projectId, context?.agentId) ?? []), ...cliToolResultDirs(context?.sessionId)],
    ...(deps.permissions
      ? {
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
        return { status: 'error', result: `${toMessage(error)}. O run_bash de agente de projeto fica bloqueado até o cerco funcionar.` }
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
      description: 'Searches the internet for up-to-date information. Each result has a title, the URL of the source (cite it, or open it) and a snippet.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
          limit: { type: 'number', description: 'How many results to return (default 5, max 10)' },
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
        'Executes a bash command in the working folder. Long outputs keep the start and the end (where errors are); the full log is readable with bash_logs. For long jobs (builds, test suites) pass timeoutSeconds; for servers and watchers use bash_start.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The bash command to run' },
          timeoutSeconds: { type: 'number', description: 'Optional time limit for this command (up to the agent limit)' },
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
    ...(deps.triggers ? [agentTriggerTool(deps.triggers, deps.permissions)] : []),
    ...(deps.drafts ? [proposeDraftTool(deps.drafts)] : []),
    ...(deps.imports ? makeImportTools(deps.imports, deps.repositoryBrowse) : []),
    ...(deps.todos?.saveTodos ? [updateTodosTool(deps.todos)] : []),
    ...(deps.panels ? [boardTool(deps.panels), boardTool(deps.panels, LEGACY_BOARD_TOOL), planTool(deps.panels)] : []),
    ...(deps.deliveries ? [deliverFileTool(fileDeps, deps.deliveries, (sessionId) => workspaceFor(undefined, sessionId))] : []),
    ...(deps.deliveries ? [renderDocumentTool(deps.deliveries, deps.documentTemplate)] : []),
    ...(deps.deliveries && deps.images ? [generateImageTool(deps.deliveries, deps.images)] : []),
    ...(deps.messages ? [notifyTool(deps.messages)] : []),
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
  if (!analysis.commands.length && !analysis.redirects.length) return 'nenhum comando'
  // ⛔ O programa que o transporte do ssh lança (`-o ProxyCommand`, `rsync -e`, `GIT_SSH_COMMAND`…) não passa pela análise: só o `ssh` simples.
  const transport = transportRefusal(analysis.commands, command)
  if (transport) return transport
  // ⛔ Com negação de git ativa, criar um apelido (`git config alias.p push`) é criar o desvio dela: `git p` vale como qualquer subcomando.
  const layers = permissions.layers?.(asker)
  if (hasGitDeny([...(layers?.agent ?? []), ...(layers?.project ?? [])])) {
    if (analysis.commands.some((part) => definesGitAlias(part.argv)) || /\bGIT_CONFIG_KEY_\d+\s*=\s*["']?alias\./i.test(command))
      return 'apelido do git (alias.*) não pode ser criado enquanto há regra que nega comandos do git'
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
    ? ". ⚠️ O comando remoto foi solto, sem aspas em volta: o ssh junta as palavras e o shell de lá relê `>`, `|`, aspas e `$` (o `'a>b'` vira gravação em arquivo). Ponha o comando remoto INTEIRO entre aspas duplas: `ssh host \"sudo comando 'arg>com>sinal'\"` — uma regra como `ssh * sudo *` cobre essa forma"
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
  'peça a regra (com save_permission_rules, se você tem a ferramenta; senão, a quem coordena você): no PROJETO se ela serve a vários agentes dele, no agente se é só de um. O pedido fica pendente até uma pessoa aprovar na tela (menu da conta → Notificações)'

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
    '\n\nℹ️ No cerco, "Read-only file system" quer dizer que você não tem regra de escrita nesse caminho; o disco do servidor não está somente leitura. ' +
    `Arquivo NOVO por regra com curinga (\`**/*.test.ts\`) se cria pela ferramenta de escrita (Write), não pelo terminal. Fora disso, ${RULE_HINT}.`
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
    description:
      'Keeps the task list of this conversation, which the person sees next to the chat: the STEPS of the panel item you are working on (the request itself lives in board). When an item has 2 or more steps, write its steps at the start, keep exactly one in_progress, and mark each done as soon as it is finished (send the whole list every time). Short steps, a few words each; no prose. Skip it for one-step items.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'The whole list, in order.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'The task, short and concrete.' },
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
 *
 * ⚠️ Com `name = conversation_panel`, o ALIAS OBSOLETO (ver `Tool.Deprecations`): os mesmos argumentos, e a resposta avisa.
 */
function boardTool(panels: NonNullable<ILocalToolDeps['panels']>, name: string = BOARD_TOOL): ILocalTool {
  const deprecated = name === BOARD_TOOL ? undefined : deprecatedTool(name)
  const warn = (text: string) => (deprecated ? `${aliasWarning(deprecated)}\n\n${text}` : text)
  return {
    origin: 'local',
    name,
    description: deprecated
      ? `DEPRECATED alias of \`${BOARD_TOOL}\` (removed in ${deprecated.removeIn}): same arguments — call \`${BOARD_TOOL}\` instead.`
      : 'The BOARD of this conversation, which the person sees next to the chat: the goal, what is being done, the queue, what was delivered (with links), decisions and questions for the person. Keep it up to date WITHOUT being asked: split the person message into its distinct requests and `add` ONE item per request (a short title of what was asked; never one generic item bundling several) — except a request that becomes a plan or a plan step (`plan`): the step is already the item; the steps of an item go in update_todos, not here; when you start it → `update` status doing; when it is delivered → `update` status done with `note` (what was delivered) and `links` (PR, file, conversation); blocked → status blocked with the reason; the person changed course → `set_goal`; something was agreed → `decide`; you need the person → `ask`. Delegated to another agent → `delegatedTo`. Items of an approved plan (`plan`) show their plan step; run them like any item. `read` lists the board, one line per entry (id, status, title; no detail, note or links), with totals per status; filter by `status` (one or several) or `q` (part of the title), page with `limit` (default 30, max 100) and `page`, and `section` switches to decisions or questions. `get` with `id` returns ONE entry in full (item, decision or question). Writes answer with the changed entry only. Its summary comes at the start of every turn — follow it, do not drift.',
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
        before: { type: 'string', description: 'move: put the item before this one (absent = at the end).' },
        text: { type: 'string', description: 'decide/ask: the decision or the question.' },
        why: { type: 'string', description: 'decide: the reason.' },
        answer: { type: 'string', description: 'answer: what the person answered.' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      if (!context?.sessionId) return { status: 'error', result: `${name} only works inside a conversation.` }
      // ⛔ As operações de plano são do `plan`: aqui, só as do board.
      if (typeof args.op === 'string' && args.op.startsWith('plan_')) return { status: 'error', result: `Plans are kept with \`${PLAN_TOOL}\`.` }
      const result = await runBoardOp(panels, context, args)
      return { ...result, result: warn(result.result) }
    },
  }
}

/** O `board`: `read` e `get` só leem (compactos); o resto grava e devolve a linha do que mudou. */
async function runBoardOp(panels: NonNullable<ILocalToolDeps['panels']>, context: { sessionId?: string; agentId?: string }, args: Record<string, unknown>) {
  if (args.op === 'read') {
    const raw = args.status
    const status = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) as TPanelItemStatus[]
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
      'The PLANS of this conversation, which the person sees in the board next to the chat. When the person asks for a plan, a strategy or a design to approve: `create` it (title; body in Markdown — context, approach, risks, what is out of scope; steps), then `submit` it for approval. The person approves or asks for changes in the board; the decision comes at the start of the next turn. Changes asked → `update` and `submit` again. Approved → each step is a board item (p…): run them with `board`; the plan follows its items (in progress, done). The person asks for more that belongs to an approved plan → `add_steps` (each new step becomes a board item at once, linked to the plan; say why in `note`); a new subject → a new plan. Do NOT also `board add` an item for the planning request itself ("draft the plan", "add X to the plan"): the plan and its steps are the record. The person approved in the chat instead → `approve` with `note` quoting her. Work finished or abandoned outside the items → `close`. `read` without `id` lists the plans, one line each (id, title, status, steps done), paged with `limit` and `page`; `read` with `id` returns that whole plan. Writes answer with the line of the plan touched. Several plans per conversation are fine: one per planning request.',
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
  try {
    const { panel, changed } = applyPanelOp(current, op, { ...(turn !== undefined ? { turn } : {}), by: context.agentId ?? 'agent', now: new Date() })
    await panels.save(sessionId, panel)
    return { status: 'success', result: `Saved: ${changed}\n${touchedLine(panel, op)}` }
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
      'Hands the draft to the person, who reviews it next to the conversation. Nothing is saved by this tool. It checks the draft with the same rules as saving and returns the problems field by field: fix them and call it again. Fields by kind — rule: title, body; spec/adr/knowledge: id, title, summary, body, docIds, docRefs; skill/command: id, description, body, docIds, docRefs; agent: agent (the record exactly as save_agent takes it), initialContext, resources.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'spec/adr/skill/command: slug of lowercase letters, digits or hyphens. An existing id of the same kind means adjusting it.' },
        title: { type: 'string', description: 'rule/spec/adr: the short title.' },
        summary: { type: 'string', description: 'spec/adr: one line — what shows in the conversation index.' },
        description: { type: 'string', description: 'skill/command: one concrete line — what it does and when to use it.' },
        body: { type: 'string', description: 'The body, following the protocol (markdown; a rule is one or two imperative sentences).' },
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'skill/command/spec/adr/knowledge: other documents to attach (ids from the document index) — how a document relates to another, never a path in the text.',
        },
        docRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Which of docIds go by reference (listed with id, title and size; read with read_doc only if needed) instead of in full. For large docs.',
        },
        global: { type: 'boolean', description: 'true = global (all projects). Default: the project of the conversation.' },
        agent: {
          type: 'object',
          description:
            'agent: the record exactly as save_agent takes it (id, name, soul, systemPrompt, providers, modes, reasoningEfforts, allowedTools, role, adminOnly, projectId).',
        },
        initialContext: { type: 'array', items: { type: 'string' }, description: 'agent: spec ids it loads in full, in order (set_agent_initial_context).' },
        resources: { type: 'object', description: 'agent: { skills, commands } — ids, ["*"] = all, [] = none (set_agent_resources). Absent = the default (all).' },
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
  return reason ? `Recusado: ${reason}. Use a variável no comando ($NOME), nunca a imprima.` : undefined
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
      'Loads, by kind and id, a resource listed in your instructions: a skill (a way of doing something), a command or a trigger (an action you run on demand: one of yours, or one of a loaded skill or command, id `<skill>/<trigger>`). Load it before doing what it covers, and follow it.',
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
    description: 'Finds the skills, commands and triggers you can load, by words in their id and description. Then load one with use_resource.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for (every word must appear)' },
        kind: { type: 'string', enum: [...USABLE_KINDS], description: 'Only this kind (optional)' },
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

const TRIGGER_ACTIONS = ['list', 'get', 'create', 'update', 'delete'] as const

/**
 * `agent_trigger`: lista, lê, cria, edita e apaga os triggers de um agente (o próprio, sem `agentId`).
 * ⛔ Cada ação passa pela regra `trigger <id do agente>` — sem regra, negado, inclusive no próprio: um agente que reescreve
 * os próprios triggers muda o próprio comportamento. Sem regras de permissão no servidor, a ferramenta recusa tudo.
 */
function agentTriggerTool(store: ITriggerStore, permissions?: IPermissionChecker): ILocalTool {
  return {
    origin: 'local',
    name: AGENT_TRIGGER_TOOL,
    description:
      "Lists, reads, creates, updates and deletes an agent's triggers (actions run on demand: a name, a one-line 'when' and the procedure). Without agentId it acts on your own. Allowed only where your 'trigger' permission rules allow that agent.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...TRIGGER_ACTIONS], description: 'list, get, create, update or delete' },
        agentId: { type: 'string', description: 'The agent whose triggers to act on. Default: you' },
        id: { type: 'string', description: 'The trigger id (get, create, update, delete): lowercase letters, digits and hyphens' },
        when: { type: 'string', description: 'create/update: one line, when to use it (goes into the agent prompt index)' },
        body: { type: 'string', description: 'create/update: the procedure, in markdown' },
        importedFrom: {
          type: 'object',
          description:
            'create/update: you migrated this trigger from the repository yourself — the source path (the file, as the importer lists it). The importer marks it as imported (by you), and it leaves the queue.',
          properties: { path: { type: 'string' }, repository: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, context) => {
      const action = TRIGGER_ACTIONS.find((item) => item === args.action)
      if (!action) return { status: 'error', result: `action: one of ${TRIGGER_ACTIONS.join(', ')}` }
      const target = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : context?.agentId
      if (!target) return { status: 'error', result: 'agentId is required outside an agent conversation.' }
      if (!permissions) return { status: 'error', result: 'Not permitted: this server has no permission rules for triggers.' }
      // ⛔ Só o projeto de quem chama: uma regra `trigger *` não alcança agente de OUTRO projeto (o global só o chamador global).
      if (target !== context?.agentId && store.projectOf) {
        const own = context?.agentId ? store.projectOf(context.agentId) : (context?.projectId ?? null)
        if (store.projectOf(target) !== own) return { status: 'error', result: `Not permitted: ${target} belongs to another project (or scope) than yours.` }
      }
      const verdict = permissions.check(askerOf(context), { category: 'trigger', value: target }, { log: true })
      if (!verdict.allowed) return { status: 'error', result: `Not permitted: ${verdict.reason}` }
      const current = store.triggersOf(target)
      if (!current) return { status: 'error', result: `Agent not found: ${target}` }
      if (action === 'list') return { status: 'success', result: current.length ? current.map((item) => `- ${item.id} — ${item.when}`).join('\n') : 'No triggers.' }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) return { status: 'error', result: 'id is required.' }
      const existing = current.find((item) => item.id === id)
      if (action === 'get')
        return existing
          ? { status: 'success', result: `# Trigger: ${existing.id}\n\nQuando: ${existing.when}\n\n${existing.body}` }
          : { status: 'error', result: `Trigger not found: ${id}` }
      if (action !== 'create' && !existing) return { status: 'error', result: `Trigger not found: ${id}` }
      if (action === 'create' && existing) return { status: 'error', result: `Trigger already exists: ${id} (use update)` }
      const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
      const next =
        action === 'delete'
          ? current.filter((item) => item.id !== id)
          : action === 'create'
            ? [...current, { id, when: text(args.when)?.trim() ?? '', body: text(args.body) ?? '' }]
            : current.map((item) => (item.id === id ? { id, when: text(args.when)?.trim() ?? item.when, body: text(args.body) ?? item.body } : item))
      try {
        store.saveTriggers(target, next, `agent:${context?.agentId ?? '?'}${context?.sessionId ? ` (conversa ${context.sessionId})` : ''}`)
      } catch (error: unknown) {
        const issues = (error as { issues?: Array<{ message: string }> }).issues
        return { status: 'error', result: issues?.length ? issues.map((issue) => issue.message).join('; ') : toMessage(error) }
      }
      const done = { create: 'Created', update: 'Updated', delete: 'Deleted' }[action]
      // A gravação vale sozinha: se a marca no Importador falhar, a resposta diz por quê.
      const source = args.importedFrom as { path?: unknown; repository?: unknown } | undefined
      let importer = ''
      if (action !== 'delete' && source && typeof source.path === 'string' && source.path.trim()) {
        if (!store.markImported) importer = ' Importer: not marked (the importer is not available here).'
        else
          try {
            store.markImported(
              target,
              id,
              { path: source.path.trim(), ...(typeof source.repository === 'string' && source.repository ? { repository: source.repository } : {}) },
              { ...(context?.agentId ? { agentId: context.agentId } : {}), ...(context?.sessionId ? { conversationId: context.sessionId } : {}) },
            )
            importer = ' Importer: marked as imported.'
          } catch (error: unknown) {
            importer = ` Importer: NOT marked — ${toMessage(error)}`
          }
      }
      return { status: 'success', result: `${done} trigger ${id} of ${target}. It applies to conversations from now on.${importer}` }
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
      'Searches the reference documents (specs, ADRs and knowledge studies) by subject — in the title, the summary and the full text — and returns the best matches with the excerpt that matched. Then read one in full with read_doc.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words about the subject, in any order (accents optional)' },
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
const STATUS_LABEL: Readonly<Record<TDocStatus, string>> = { proposed: 'proposta', accepted: 'aceita', superseded: 'SUBSTITUÍDA', archived: 'ARQUIVADA' }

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
    description: 'Reads the full markdown of a spec or ADR listed under "Documentos de referência" in your instructions, by its id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The document id, as listed' } },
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
    description: 'Signs data with an SSH key of this project (Project → Accounts) without exposing it. Returns the signature in the `ssh-keygen -Y sign` format.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'The id of the SSH key account' },
        namespace: { type: 'string', description: 'The signature namespace (e.g. "git", "file", or the one the verifier expects)' },
        data: { type: 'string', description: 'The exact text to sign' },
      },
      required: ['account', 'namespace', 'data'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const asker = askerOf(context)
      const account = String(args.account ?? '').trim()
      const namespace = String(args.namespace ?? '').trim()
      if (!asker.projectId) return { status: 'error', result: 'ssh_sign só funciona numa conversa de projeto.' }
      if (!/^[A-Za-z0-9@._-]{1,64}$/.test(namespace)) return { status: 'error', result: 'namespace: letras, números, @ . _ -' }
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
interface IPrepared {
  line: string
  root: string
  env: Record<string, string>
  notes: string
  release: () => void
  logDir: string
}

/** O aviso do tempo cortado: o que valeu e o caminho para o comando longo. */
export function capNotice(askedSeconds: number, ceilingMs: number): string {
  const ceiling = Math.round(ceilingMs / 1000)
  return `Aviso: você pediu ${askedSeconds}s, mas o limite do run_bash deste agente é ${ceiling}s; o comando roda com ${ceiling}s. Para comando longo (build, testes, pre-commit), use bash_start e acompanhe com bash_logs.\n`
}

/** `bash_logs`, `bash_stop` e `bash_list`: os processos da conversa (cada uma só vê os seus). */
function backgroundTools(
  processes: BackgroundProcesses,
  start: (command: string, name: string | undefined, context: IExecutionContext | undefined) => Promise<IToolResult>,
  guardRefusal: (command: string, context: IExecutionContext | undefined) => Promise<string | undefined>,
): ILocalTool[] {
  const describe = (entry: { id: string; name: string; status: string; code?: number | null; startedAt: Date; background: boolean }) =>
    `${entry.id} · ${entry.background ? 'segundo plano' : 'comando'} · ${entry.status}${entry.code !== undefined && entry.code !== null ? ` (código ${entry.code})` : ''} · ${entry.name} · desde ${entry.startedAt.toISOString().slice(11, 19)}`
  return [
    {
      origin: 'local',
      name: 'bash_start',
      description: 'Starts a long-running command in the background (a dev server, a watcher, a long test run), with the same rules and sandbox as run_bash. Returns an id.',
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
      description: 'Reads the output of a background process (bash_start) or the full log of a long run_bash output, by id. Use tail for the last lines and grep to filter.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          tail: { type: 'number', description: 'How many last lines (default 200, max 2000)' },
          grep: { type: 'string', description: 'Only the lines containing this text' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async execute(args, context) {
        const entry = context?.sessionId ? processes.get(context.sessionId, String(args.id ?? '')) : undefined
        if (!entry?.logFile) return { status: 'error', result: `Não há processo com o id ${String(args.id)} nesta conversa.` }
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
        return { status: 'success', result: `${describe(entry)}\n${clipOutput(picked || '(sem saída ainda)', 20_000)}${main}` }
      },
    },
    {
      origin: 'local',
      name: 'bash_stop',
      description: 'Stops a background process (and its children) by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      async execute(args, context) {
        const entry = context?.sessionId ? processes.stop(context.sessionId, String(args.id ?? '')) : undefined
        if (!entry) return { status: 'error', result: `Não há processo com o id ${String(args.id)} nesta conversa.` }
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
        return { status: 'success', result: entries.length ? entries.map(describe).join('\n') : 'Nenhum processo nesta conversa.' }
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
  if (/só passa com regra exata/.test(denied)) return `${base} Para liberar, ${RULE_HINT}.`
  if (!/privilege escalation|host power control/.test(denied)) return base
  return /(^|[\s;&|(])ssh\s/.test(command)
    ? `${base} No host remoto, sudo/su/reboot só passam com uma regra de terminal que os libere E cite (ex.: \`ssh 10.10.0.1 sudo k3s kubectl *\`); peça a regra (com save_permission_rules, se você tem a ferramenta; senão, a quem coordena você); uma pessoa aprova.`
    : `${base} Local, só com uma regra de terminal exata que o cite (ex.: \`sudo systemctl restart nginx\`); peça a regra (com save_permission_rules, se você tem a ferramenta; senão, a quem coordena você); uma pessoa aprova.`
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

/** Embutidos do shell sem efeito fora do próprio comando (a saída e o diretório dele). */
const HARMLESS_BUILTINS: ReadonlySet<string> = new Set(['echo', 'printf', 'pwd', 'cd', 'true', 'false', 'test', '[', ':'])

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
  return (line) => (plain ? `Continue com read_file (path: ${path}, offset: ${line + shift}).` : `Continue com read_file (path: ${path}) a partir de onde parou.`)
}
