import { browserProfiles } from '@infra/mcp/BrowserProfiles.Service'
import { makePersonMessages } from './PersonMessages.Factory'
import { makeProjects } from './Projects.Factory'
import { conversationModelFilter } from '@domain/ModelAccess.Policy'
import type { IProjectModels } from '@domain/models/Project.Model'
import { makeProviders } from './Providers.Factory'
import { makeSettings } from './Settings.Factory'
import { makeImageUsage } from './ImageUsage.Factory'
import { makeHostApprovals } from './HostApprovals.Factory'
import { projectFixedEnv } from './ProjectVariables.Factory'
import { realAgentFolder } from '@infra/workspace/Resource.Files'
import { McpOAuth } from '@infra/mcp/Mcp.OAuth'
import { agentFolderAccess } from '@domain/Capability.Catalog'
import { makeResourceSecrets } from './ResourceSecrets.Factory'
import type { IPermissionChecker } from '@application/Permissions.Service'
import { makePermissions } from './Permissions.Factory'
import { makeProjectAccounts } from './ProjectAccounts.Factory'
import { makeSecretMasker } from './SecretMask.Factory'
import { makeGuidance } from './Guidance.Factory'
import { runsUnder } from '@domain/Share.Policy'
import { makeResourceFiles } from './ResourceFiles.Factory'
import { makeConversationRepository } from './Conversations.Factory'
import { IMcpServerConfig } from '@domain/models/McpServer.Model'
import { IConversationRepository } from '@domain/ports/ConversationRepository.Port'
import { IMcpServerRepository } from '@domain/ports/McpServerRepository.Port'
import { McpRegistry } from '@infra/mcp/Mcp.Registry'
import { DEFAULT_DB_PATH } from '@infra/persistence/Sqlite.ConversationRepository'
import { SqliteMcpServerRepository } from '@infra/persistence/Sqlite.McpServerRepository'
import { isCrossTarget } from '@domain/models/Delegation.Model'
import { DelegationSlot, makeTalkTool } from '@infra/tools/Talk.Tool'
import { ILocalToolDeps, ITodoStore, makeLocalTools } from '@infra/tools/Local.Tools'
import { makeSessionStore } from './Orchestrator.Factory'
import { projectWorkspace } from '@infra/adapters/support/Subscription.Workspace'
import { placedMetadata } from '@infra/tools/Context.Tool'
import { connectedLedgerDesk } from './Connected.Ledger'
import { gitGuardOptions, installationSettings } from './Installation.Settings'
import { useBaseBranch } from '@infra/workspace/Git.Changes'
import { makeLedgerTools } from '@infra/tools/Ledger.Tools'
import { makeLedger } from './Ledger.Factory'
import { LoopGuard } from '@infra/tools/Loop.Guard'
import { IEditDiagnostics, makeEditDiagnostics } from '@infra/tools/Edit.Diagnostics'
import { DEFAULT_MCP_SERVER, ToolCatalog } from '@infra/tools/Tool.Catalog'
import { makeAgents } from './Agents.Factory'
import { makeCredentials } from './Credentials.Factory'
import { makeImportBuild, makeRepositoryBrowse } from './ImportBuild.Factory'
import { DELEGATED_BY } from '@domain/models/Delegation.Model'
import { watchDesk } from './Watches.Factory'

export interface ITools {
  /** Onde a ferramenta `talk` do agente encontra o serviço (preenchido em `makeUsecases`). */
  delegation: DelegationSlot
  mcp: McpRegistry
  /** O login OAuth de cada pessoa nos MCPs remotos (ver `McpOAuth`). */
  oauth: McpOAuth
  servers: IMcpServerRepository
  catalog: ToolCatalog
}

let instance: ITools | undefined

let loops: LoopGuard | undefined
/** O detector de laço (ver `Loop.Guard`): um só, para as ferramentas locais, o Claude e o provider. */
export function loopGuard(): LoopGuard {
  loops ??= new LoopGuard()
  return loops
}

let diagnostics: IEditDiagnostics | undefined
/** O diagnóstico depois de editar (ver `Edit.Diagnostics`): um só, para as ferramentas locais e o Claude. */
export function editDiagnostics(): IEditDiagnostics {
  diagnostics ??= makeEditDiagnostics({ permissions: lazyPermissions })
  return diagnostics
}

/**
 * Uma instância só, compartilhada: o catálogo, o cadastro de servidores MCP e os clientes deles.
 *
 * ⚖️ `MCP_SERVER_URL` VIRA O PRIMEIRO SERVIDOR (`default`, credencial de quem conversa), UMA VEZ por
 * banco: quem já usava o MCP do `.env` o encontra cadastrado. Depois disso, quem manda é a tela.
 */
export function makeTools(): ITools {
  if (!instance) {
    // 🌿 A base das worktrees desta instalação (as Configurações), lida na hora de cada comparação.
    useBaseBranch(() => installationSettings()?.baseBranch)
    const configured = process.env.CONVERSATIONS_DB?.trim()
    const servers = new SqliteMcpServerRepository(configured === 'off' ? ':memory:' : configured || DEFAULT_DB_PATH)
    servers.seedOnce([...seedFromEnv(), selfServer()])
    keepSelfUrl(servers)

    const mcp = new McpRegistry(servers, makeCredentials())
    // O login OAuth de cada pessoa nos MCPs remotos: o token vai do cofre para o cliente dela (ver `McpOAuth`).
    const oauth = new McpOAuth(servers, makeCredentials())
    mcp.useOAuth(oauth)
    // 🔑 O `$NOME` no navegador do agente vira o valor do secret dele (o mesmo do terminal; a máscara da conversa aprende).
    mcp.useSecretValues((context) => makeResourceSecrets().envFor(context?.agentId, context?.sessionId, context?.conversationProjectId ?? context?.projectId).env)
    const delegation = new DelegationSlot()
    // Os SDKs agênticos chegam aos MCPs em contêiner pelo proxy do próprio gateway (`/v1/mcp-proxy/<id>`).
    const containerProxy = { base: selfUrl().replace(/\/v1\/mcp$/, '/v1/mcp-proxy') }
    instance = {
      delegation,
      mcp,
      oauth,
      servers,
      catalog: new ToolCatalog(
        mcp,
        [
          ...makeLocalTools({
            // 📎 O arquivo do agente que vai a um MCP sai DESTA máquina como conteúdo, lido com as travas de leitura dele.
            onFileReader: (reader) => mcp.useLocalFiles(reader),
            // 📥 E o sentido inverso: o arquivo que o MCP entrega por link é baixado AQUI e gravado na pasta do agente.
            onFileWriter: (writer) => mcp.useRemoteFiles(writer),
            gitGuard: gitGuardOptions,
            docs: makeGuidance(),
            resources: makeGuidance(),
            drafts: makeGuidance(),
            imports: {
              listText: (conversationId) => makeImportBuild().listText(conversationId),
              readSource: (conversationId, key, options) => makeImportBuild().readSource(conversationId, key, options),
              propose: (conversationId, key, meta, ops) => makeImportBuild().propose(conversationId, key, meta, ops),
              reclassify: (conversationId, key, kind, reason) => makeImportBuild().reclassify(conversationId, key, kind, reason),
              listRepository: (conversationId, options) => makeImportBuild().listRepository(conversationId, options),
              readRepository: (conversationId, options) => makeImportBuild().readRepository(conversationId, options),
            },
            repositoryBrowse: makeRepositoryBrowse(),
            todos: todoStore(),
            panels: panelStore(),
            deliveries: deliveryStore(),
            // 💬 O agente escreve para as pessoas (o turno em curso marca o ponto do contexto).
            messages: {
              send: (input) => makePersonMessages().send(input),
              resolve: (input) => makePersonMessages().resolveByAgent(input),
              sent: (input) => makePersonMessages().sentByAgent(input),
              inbox: (input) => makePersonMessages().inboxForAgent(input),
              turnOf: panelStore().turnOf,
            },
            // 🌐 O agente que guarda o login lista e troca os perfis do navegador da própria conversa.
            browserProfiles: {
              profiles: browserProfiles(),
              closeBrowser: (sessionId) => mcp.closeBrowserOf(sessionId),
              releaseIdle: (sessionId) => mcp.releaseIdleBrowser(sessionId),
            },
            // 🧭 A troca de contexto da própria conversa: grava na metadata viva (vai ao banco no fim do turno).
            contexts: {
              metadataOf: (sessionId) => makeSessionStore().get(sessionId)?.metadata,
              place: (sessionId, repository, worktree) => {
                const record = makeSessionStore().get(sessionId)
                if (record) record.metadata = placedMetadata(record.metadata, repository, worktree)
              },
              projectDir: (projectId) => projectWorkspace(projectId),
              repositoryAllowed: (sessionId, projectId, repository) => {
                const agentId = makeSessionStore().get(sessionId)?.agentId
                return !agentId || makePermissions().test({ agentId, projectId }, { category: 'repository', value: repository }).allowed
              },
            },
            // 📄 O modelo dos documentos do projeto da conversa: sem organização própria, o nome do projeto.
            documentTemplate: (projectId) => {
              if (!projectId) return undefined
              try {
                const project = makeProjects().get(projectId)
                return { organization: project.name, ...project.documentTemplate }
              } catch {
                return undefined
              }
            },
            // 🖼️ O modelo de imagem das Configurações, lido a cada chamada; o projeto da conversa ainda precisa liberá-lo.
            images: {
              current: async () => {
                const settings = await makeSettings()
                  .read()
                  .catch(() => undefined)
                if (!settings?.imageProvider || !settings.imageModel) return undefined
                const connection = makeProviders().connection(settings.imageProvider)
                if (!connection) return `${settings.imageProvider} is disabled`
                if (!connection.key) return `${settings.imageProvider} has no API key`
                return { connection, model: settings.imageModel }
              },
              allows: (projectId, provider, model) => {
                let models: IProjectModels | undefined
                try {
                  models = projectId ? makeProjects().get(projectId).models : undefined
                } catch {
                  models = undefined
                }
                return conversationModelFilter(projectId, models, {}, (id) => makeProviders().get(id)?.projectId)(provider, model)
              },
              // 📊 O uso vai para a pessoa dona da conversa (a viva primeiro: o cabeçalho só é gravado no fim do turno); sem dono, não se anota.
              record: async (sessionId, entry) => {
                const live = makeSessionStore().get(sessionId)?.metadata
                todos ??= makeConversationRepository()
                const ownerId = await ownerOfConversation(live, todos, sessionId)
                if (!ownerId) return
                makeImageUsage().record({
                  at: new Date(),
                  userId: ownerId,
                  ...(entry.projectId ? { projectId: entry.projectId } : {}),
                  ...(entry.agentId ? { agentId: entry.agentId } : {}),
                  provider: entry.provider,
                  model: entry.model,
                  inputTokens: entry.usage?.inputTokens ?? 0,
                  outputTokens: entry.usage?.outputTokens ?? 0,
                  totalTokens: entry.usage?.totalTokens ?? 0,
                })
              },
            },
            watches: watchDesk(),
            // 🖥️ O agente de máquina pede à pessoa o comando que o cerco sempre recusa (ver `HostApproval.Model`).
            hostApprovals: makeHostApprovals(),
            permissions: lazyPermissions,
            agentTerminal: (agentId) => makeAgents().get(agentId)?.terminal,
            agentFolder: (agentId, conversationProject) => agentFolderOf(agentId, conversationProject),
            agentIds: () =>
              makeAgents()
                .list()
                .map((agent) => agent.id),
            sharedFolders: sharedFoldersOf,
            // As fixas do projeto da conversa por baixo, as do agente por cima.
            agentEnv: (agentId, project) => {
              const own = makeAgents().get(agentId)?.env
              const fixed = projectFixedEnv(project)
              return fixed && Object.keys(fixed).length ? { ...fixed, ...own } : own
            },
            mask: makeSecretMasker(),
            secrets: {
              envFor: (agentId, sessionId, project) => makeResourceSecrets().envFor(agentId, sessionId, project),
              sources: (agentId, sessionId, project) => makeResourceSecrets().sources(agentId, sessionId, project),
              markLoaded: (sessionId, kind, id) => makeResourceSecrets().markLoaded(sessionId, kind, id),
            },
            loops: loopGuard(),
            diagnostics: editDiagnostics(),
            agentDiagnostics: (agentId) => makeAgents().get(agentId)?.diagnostics,
            accounts: {
              commandEnv: (projectId, allowed) => makeProjectAccounts().commandEnv(projectId, allowed),
              sign: (projectId, id, namespace, data) => makeProjectAccounts().sign(projectId, id, namespace, data),
            },
          }),
          // O ledger do agente (ver `Ledger.Tools`): toda conversa recebe as duas (ver `AgentProvider.withDocs`).
          ...makeLedgerTools(connectedLedgerDesk(makeLedger(), (agentId) => makeAgents().get(agentId)?.projectId)),
        ],
        (allowed) => makeTalkTool(runnableTargets(allowed), delegation, lazyPermissions),
        containerProxy,
        lazyPermissions,
      ),
    }
    const masker = makeSecretMasker()
    instance.catalog.useMask((text, sessionId) => masker.text(text, sessionId))
  }
  return instance
}

/** As permissões, pedidas na hora (a fábrica delas lê os agentes, que leem o catálogo de ferramentas ao nascer). */
const lazyPermissions: IPermissionChecker = {
  check: (asker, subject, options) => makePermissions().check(asker, subject, options),
  layers: (asker) => makePermissions().layers(asker),
}

/** O dono (`metadata.owner.id`) da conversa: o da sessão viva, ou o da gravada. */
async function ownerOfConversation(live: Record<string, unknown> | undefined, repository: IConversationRepository, sessionId: string): Promise<string | undefined> {
  const idOf = (metadata: Record<string, unknown> | undefined) => {
    const id = (metadata?.owner as { id?: unknown } | undefined)?.id
    return typeof id === 'string' && id ? id : undefined
  }
  return idOf(live) ?? idOf((await repository.findSession(sessionId).catch(() => undefined))?.metadata)
}

/** Onde o `update_todos` grava: o banco das conversas, aberto na primeira tarefa (uma conexão a mais no mesmo arquivo). */
let todos: IConversationRepository | undefined
function todoStore(): ITodoStore {
  return {
    saveTodos: async (sessionId, items) => {
      todos ??= makeConversationRepository()
      if (!todos.saveTodos) throw new Error('Conversations are not being recorded on this gateway')
      await todos.saveTodos(sessionId, items)
    },
  }
}

/** Onde o `board` e o `plan` gravam: o mesmo banco das conversas; o turno em curso vem da sessão viva. */
function panelStore(): NonNullable<ILocalToolDeps['panels']> {
  const store = () => {
    todos ??= makeConversationRepository()
    if (!todos.panel || !todos.savePanel) throw new Error('Conversations are not being recorded on this gateway')
    return todos as Required<Pick<IConversationRepository, 'panel' | 'savePanel'>>
  }
  return {
    get: (sessionId) => store().panel(sessionId),
    save: (sessionId, panel) => store().savePanel(sessionId, panel),
    turnOf: (sessionId) => {
      const turns = makeSessionStore().get(sessionId)?.turns
      return turns !== undefined ? Math.max(turns - 1, 0) : undefined
    },
    waits: {
      delegated: async (sessionId) => {
        todos ??= makeConversationRepository()
        const metadata = makeSessionStore().get(sessionId)?.metadata ?? (await todos.findSession(sessionId).catch(() => undefined))?.metadata
        return Boolean(metadata?.[DELEGATED_BY])
      },
      ask: (input) => makePersonMessages().ask(input),
      isPending: (sessionId, id) => makePersonMessages().isPending(sessionId, id),
      resolve: async (sessionId, agentId, messageId) => void makePersonMessages().resolveByAgent({ sessionId, agentId, messageId }),
      review: async (sessionId, at) => (await watchDesk().get()?.review(sessionId, at)) ?? {},
    },
  }
}

/** Onde o `deliver_file` guarda a cópia: o mesmo banco das conversas; o turno, o mesmo do painel. */
function deliveryStore(): NonNullable<ILocalToolDeps['deliveries']> {
  const store = () => {
    todos ??= makeConversationRepository()
    if (!todos.files || !todos.saveFile) throw new Error('Conversations are not being recorded on this gateway')
    return todos as Required<Pick<IConversationRepository, 'files' | 'saveFile'>>
  }
  return {
    files: (sessionId) => store().files(sessionId),
    saveFile: (file, data) => store().saveFile(file, data),
    turnOf: panelStore().turnOf,
  }
}

/** O MCP do PRÓPRIO gateway (`/v1/mcp`), cadastrado como servidor do sistema: é dele que o Atlas tira as ferramentas. */
export const SELF_MCP_SERVER = 'gateway'
const SYSTEM = 'system'

/**
 * Os alvos de delegação que PODEM abrir conversa agora — a ferramenta só anuncia esses ao modelo. Pedido
 * na hora (os agentes mudam), e sem nenhum ativo fica a lista original: a delegação explica o motivo.
 */
function runnableTargets(allowed: readonly string[]): string[] {
  const agents = makeAgents()
  const active = allowed.filter((id) => {
    // 🌉 `<projeto>/<agente>` é conferido na hora de chamar (as liberações mudam): a ferramenta o anuncia sempre.
    if (isCrossTarget(id)) return true
    const agent = agents.get(id)
    return !!agent && agents.isRunnable(agent)
  })
  return active.length ? active : [...allowed]
}

/** O MCP do próprio gateway neste processo (`http://<host>:<porta>/v1/mcp`); sem o `/mcp`, a base da API. */
export function selfUrl(env: NodeJS.ProcessEnv = process.env): string {
  const bound = env.HOST?.trim()
  const address = !bound || bound === '0.0.0.0' || bound === '::' ? '127.0.0.1' : bound
  return `http://${address.includes(':') ? `[${address}]` : address}:${Number.parseInt(env.PORT || '3000', 10)}/v1/mcp`
}

/**
 * ⚖️ CREDENCIAL DE QUEM CONVERSA, no header de conta da API (`X-Tool-Authorization`): quem fala com o Atlas
 * empresta a ELE as próprias permissões — admin escreve, membro só lê (as ferramentas de admin nem aparecem).
 */
function selfServer(): IMcpServerConfig {
  const now = new Date()
  return {
    id: SELF_MCP_SERVER,
    name: 'Gateway (este)',
    url: selfUrl(),
    transport: 'http',
    auth: 'caller',
    headerName: 'X-Tool-Authorization',
    // ⚖️ O próprio gateway recebe a identidade do agente (agente, conversa, projeto): é por ela que o pedido de
    // permissão diz à tela quem pediu. Rótulo, não credencial — quem pode é a conta do cabeçalho.
    identity: true,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    updatedBy: SYSTEM,
  }
}

/**
 * A porta pode mudar entre um boot e outro: o servidor do sistema acompanha. ⛔ E a credencial dele é sempre a de
 * quem conversa, no header que o gateway lê (`X-Tool-Authorization`): gravado com outra (pela tela, num banco
 * antigo), o MCP do gateway recusava toda chamada — "Missing caller credential" — e o Atlas ficava sem ferramenta.
 */
function keepSelfUrl(servers: IMcpServerRepository): void {
  const current = servers.get(SELF_MCP_SERVER)
  if (!current) return
  const expected = selfServer()
  const drift = current.url !== expected.url || current.auth !== expected.auth || current.headerName !== expected.headerName || !current.identity
  if (drift) servers.update(SELF_MCP_SERVER, { url: expected.url, auth: expected.auth, headerName: expected.headerName, identity: true, updatedAt: new Date(), updatedBy: SYSTEM })
}

function seedFromEnv(env: NodeJS.ProcessEnv = process.env): IMcpServerConfig[] {
  const url = env.MCP_SERVER_URL?.trim()
  if (!url) return []
  const now = new Date()
  return [{ id: DEFAULT_MCP_SERVER, name: 'MCP do .env', url, transport: 'auto', auth: 'caller', enabled: true, createdAt: now, updatedAt: now, updatedBy: 'MCP_SERVER_URL' }]
}

/** ⛔ A pasta privada do agente (criada se faltar: o cerco não abre o que não existe) e o que ele faz nela. */
export function agentFolderOf(agentId: string, conversationProject?: string): { dir: string; read: boolean; write: boolean } | undefined {
  const agent = makeAgents().get(agentId)
  const dir = agent ? makeAgents().filesDir(agent) : undefined
  if (!agent || !dir) return undefined
  const access = agentFolderAccess(agent.allowedTools)
  if (!access.read) return undefined
  // ⛔ Só a pasta de verdade: um link plantado em `agents/<id>` não vira pasta privada (ver `realAgentFolder`).
  if (!realAgentFolder(dir)) return undefined
  // ⛔ Agente compartilhado numa conversa de OUTRO projeto: a pasta dele é só leitura (escrever ali seria um recado da conversa de
  // um projeto para as do outro, que carregam essa mesma pasta).
  return { dir, ...access, write: access.write && runsUnder(agent, conversationProject) === agent.projectId }
}

/**
 * ⛔ As pastas de arquivos das skills e commands que OUTRO projeto compartilhou com este (só leitura): uma por item, lida na
 * hora da chamada — parou de compartilhar, a pasta sai na próxima. Nunca a pasta do projeto de origem inteira.
 */
export function sharedFoldersOf(projectId: string | undefined, agentId?: string): string[] {
  if (!projectId) return []
  const files = makeResourceFiles()
  // Os compartilhados com o projeto + os que o AGENTE compartilhado liberou, da origem dele (uma conversa do projeto que o recebe os lê).
  return makeGuidance()
    .readableElsewhere(projectId, agentId)
    .map((resource) => files.dirOf(resource.kind, resource.id, resource.projectId))
}
