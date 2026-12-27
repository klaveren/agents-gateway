import { keepsBrowserLogin } from '@domain/models/Agent.Model'
import { browserProfiles } from '@infra/mcp/BrowserProfiles.Service'
import { IProjectModels, readsEnvFiles } from '@domain/models/Project.Model'
import { isConnectedProject } from '@infra/http/Project.Access'
import { conversationModelFilter } from '@domain/ModelAccess.Policy'
import { projectFixedEnv } from './ProjectVariables.Factory'
import { openWork } from '@domain/Turn.Closing'
import { drain } from '@infra/http/Drain.State'
import { makePersonMessages } from './PersonMessages.Factory'
import { markAnswersDelivered, markLeft } from '@domain/models/ConversationPanel.Model'
import type { IConversationRepository } from '@domain/ports/ConversationRepository.Port'
import { makeConversationRepository } from './Conversations.Factory'
import { makeResourceSecrets } from './ResourceSecrets.Factory'
import { makePermissions } from './Permissions.Factory'
import { makeGuidance } from './Guidance.Factory'
import { setTracingDisabled } from '@openai/agents'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgentAdapter } from '@domain/ports/AgentAdapter.Port'
import { AntigravityAgentAdapter } from '@infra/adapters/AntigravityAgent.Adapter'
import { ClaudeAgentAdapter } from '@infra/adapters/ClaudeAgent.Adapter'
import { ClaudeChatAdapter } from '@infra/adapters/ClaudeChat.Adapter'
import { CodexAgentAdapter } from '@infra/adapters/CodexAgent.Adapter'
import { GoogleAgentAdapter } from '@infra/adapters/GoogleAgent.Adapter'
import { GoogleChatAdapter } from '@infra/adapters/GoogleChat.Adapter'
import { OpenAIAgentAdapter } from '@infra/adapters/OpenAIAgent.Adapter'
import { OpenAIChatAdapter } from '@infra/adapters/OpenAIChat.Adapter'
import { adapterKey, AgentProvider } from '@infra/providers/Agent.Provider'
import { ProviderBench } from '@infra/providers/Provider.Bench'
import { SessionStore } from '@infra/session/Session.Store'
import { makeAgents } from './Agents.Factory'
import { makeProjects } from './Projects.Factory'
import { makeSecretMasker } from './SecretMask.Factory'
import { projectSandbox } from '@infra/sandbox/Project.Sandbox'
import { envSecrets } from '@domain/Env.File'
import { readFile } from 'node:fs/promises'
import { makeProviders } from './Providers.Factory'
import { makeSettings } from './Settings.Factory'
import { makeModelCatalog } from './Catalog.Factory'
import { makeAuth } from './Auth.Factory'
import { agentFolderOf, editDiagnostics, loopGuard, makeTools, selfUrl, sharedFoldersOf } from './Tools.Factory'

let store: SessionStore | undefined

/**
 * Um store para todo o gateway. É ele que sabe de que agente e de que lane é cada sessão,
 * e por isso `sendMessage` e `cancel` precisam só do id.
 */
export function makeSessionStore(): SessionStore {
  store ??= new SessionStore()
  return store
}

/**
 * Monta as duas lanes: `chat` sobre os SDKs normais, `agent` sobre os Agents SDKs.
 *
 * Cada provider aparece duas vezes no mapa, uma por lane — é essa a comparação que o
 * projeto existe para fazer.
 */
export function makeOrchestrator(): AgentProvider {
  // Importar o @openai/agents já registra o exportador de tracing da OpenAI, que manda
  // prompts e resultados de tool para api.openai.com usando a OPENAI_API_KEY. Num gateway
  // local isso é vazamento, não telemetria.
  setTracingDisabled(true)

  const { catalog } = makeTools()
  const sessions = makeSessionStore()
  // O MESMO diretório da tela de Providers: chave e URL salvas lá valem na próxima chamada de qualquer lane.
  const connections = makeProviders()

  // O terminal e os arquivos do gateway para os CLIs por assinatura (Codex, Gemini), por MCP.
  const turnTools = { url: selfUrl().replace(/\/v1\/mcp$/, '/v1/turn-tools') }
  const adapters = new Map<string, IAgentAdapter>([
    [adapterKey(EProvider.CLAUDE, EMode.CHAT), new ClaudeChatAdapter({ store: sessions, catalog, connections })],
    [adapterKey(EProvider.OPENAI, EMode.CHAT), new OpenAIChatAdapter({ store: sessions, catalog, connections })],
    [adapterKey(EProvider.GOOGLE, EMode.CHAT), new GoogleChatAdapter({ store: sessions, catalog, connections })],
    [
      adapterKey(EProvider.CLAUDE, EMode.AGENT),
      new ClaudeAgentAdapter({
        store: sessions,
        catalog,
        connections,
        permissions: makePermissions(),
        loops: loopGuard(),
        mask: makeSecretMasker(),
        diagnostics: editDiagnostics(),
        agentFolder: agentFolderOf,
        sharedFolders: sharedFoldersOf,
      }),
    ],
    [adapterKey(EProvider.OPENAI, EMode.AGENT), new OpenAIAgentAdapter({ store: sessions, catalog, connections })],
    [adapterKey(EProvider.GOOGLE, EMode.AGENT), new GoogleAgentAdapter({ store: sessions, catalog, connections })],
    // As assinaturas: só a lane agent (ver `Subscription.Policy`).
    [
      adapterKey(EProvider.CLAUDE_SUB, EMode.AGENT),
      new ClaudeAgentAdapter({
        store: sessions,
        catalog,
        connections,
        subscription: true,
        permissions: makePermissions(),
        loops: loopGuard(),
        mask: makeSecretMasker(),
        diagnostics: editDiagnostics(),
        agentFolder: agentFolderOf,
        sharedFolders: sharedFoldersOf,
      }),
    ],
    [adapterKey(EProvider.CODEX, EMode.AGENT), new CodexAgentAdapter({ store: sessions, catalog, connections, turnTools })],
    [adapterKey(EProvider.ANTIGRAVITY, EMode.AGENT), new AntigravityAgentAdapter({ store: sessions, catalog, connections, turnTools })],
  ])

  /**
   * A MESMA instância que o controller recebe (ver `makeSettings`): a tela salva num repositório e o
   * provider escuta o mesmo, e é isso que faz a mudança valer no instante em que é gravada.
   */
  const models = makeModelCatalog()
  const provider = new AgentProvider(
    adapters,
    sessions,
    makeSettings(),
    makeAgents(),
    connections,
    makeGuidance(),
    providerBench(),
    (provider, model) => models.contextOf(provider, model),
    loopGuard(),
    (projectId) => {
      const projects = makeProjects()
      return projects.exists(projectId) ? projects.get(projectId).name : undefined
    },
    (provider, model, window) => models.learnContext(provider, model, window),
  )
  // 🌐 O idioma de resposta é da conta dona da conversa (sem contas, só o padrão do sistema).
  const accounts = makeAuth().accounts
  if (accounts) provider.useOwnerLanguage((ownerId) => accounts.languageOf(ownerId))
  provider.useAgentFiles((agent) => makeAgents().filesDir(agent))
  // O painel da conversa: lido do banco das conversas (quem grava é a ferramenta, ver `Tools.Factory`).
  const panelRepository: IConversationRepository = makeConversationRepository()
  if (panelRepository.panel)
    provider.usePanels({
      get: (sessionId) => panelRepository.panel!(sessionId),
      ...(panelRepository.savePanel
        ? { markDelivered: async (sessionId, ids) => panelRepository.savePanel!(sessionId, markAnswersDelivered(await panelRepository.panel!(sessionId), ids)) }
        : {}),
      todos: async (sessionId) => (await panelRepository.todos?.(sessionId))?.items ?? [],
      // ⚖️ O fechamento do turno (ver `Turn.Closing`): o que ficou aberto, lido na hora do banco das conversas.
      closing: {
        open: async (sessionId, delegated) =>
          openWork(await panelRepository.panel!(sessionId), (await panelRepository.todos?.(sessionId))?.items ?? [], {
            now: new Date(),
            delegated,
            pendingRequest: (id) => makePersonMessages().isPending(sessionId, id),
          }),
        markLeft: async (sessionId, ids) => {
          if (ids.length) await panelRepository.savePanel?.(sessionId, markLeft(await panelRepository.panel!(sessionId), ids))
        },
        // ⛔ Drenando para um deploy: a cobrança seguraria o reinício. O que ficou aberto é cobrado num próximo turno.
        paused: drain.active,
      },
    })
  // O começo do turno: os MCPs do agente que caíram e voltaram entram já (sem esperar o backoff); os que seguem fora, avisados.
  provider.useMcpWake((allowedTools, projectId, sessionId) => catalog.wakeMcp(allowedTools, projectId, sessionId))
  // O MCP que esta conversa viu fora e já voltou: o agente é avisado uma vez (ver `McpRegistry.takeRecovered`).
  provider.useMcpRecovered((sessionId) => catalog.mcp.takeRecovered(sessionId))
  // ⚠️ Os `.env` que o admin do projeto deixou o agente ler: os valores mascarados na conversa desde o começo do turno.
  provider.useEnvMask(async (sessionId, projectId, agentId, dir) => {
    const projects = makeProjects()
    if (!projects.exists(projectId) || !readsEnvFiles(projects.get(projectId), agentId)) return
    for (const file of (await projectSandbox().envFiles?.(dir)) ?? []) {
      const text = await readFile(file, 'utf8').catch(() => '')
      makeSecretMasker().register(sessionId, envSecrets(text))
    }
  })
  provider.useProjectEnv((projectId) => projectFixedEnv(projectId))
  // 🖥️ O agente de máquina sabe que é (o "## Ambiente"): a mesma decisão das permissões.
  provider.useMachine((projectId, agentId) => makePermissions().layers({ projectId, agentId }).machine === true)
  // 🔐 Os modelos do projeto e da pessoa (ver `ModelAccess.Policy`): projeto sem lista não filtra nada.
  // ⛔ O provider de um PROJETO só roda em conversa dele (ver `IProviderConfig.projectId`): fora, nunca; dentro, a lista do
  // papel ou da pessoa ainda vale, e a do gateway (`allowed`) não — o provider é do projeto.
  provider.useModelAccess((projectId, ownerId) => {
    const ownerOf = (providerId: string) => makeProviders().get(providerId)?.projectId
    if (!projectId) return conversationModelFilter(undefined, undefined, {}, ownerOf)
    const projects = makeProjects()
    let models: IProjectModels | undefined
    try {
      models = projects.get(projectId).models
    } catch {
      models = undefined
    }
    const role = projects.roleOf(projectId, ownerId)
    return conversationModelFilter(projectId, models, { ...(ownerId ? { userId: ownerId } : {}), ...(role ? { role } : {}) }, ownerOf)
  })
  // 🔌 O projeto conectado resolve os modelos pela cascata desta máquina (ver `resolveConnected`).
  provider.useConnected((projectId) => isConnectedProject(projectId))
  // 🔁 Os grupos de fallback do projeto da conversa: procurados antes dos do gateway.
  provider.useProjectGroups((projectId) => {
    try {
      const models = makeProjects().get(projectId).models
      return models?.modelGroups || models?.defaultModelGroup || models?.defaultModel
        ? { modelGroups: models.modelGroups, defaultModelGroup: models.defaultModelGroup, defaultModel: models.defaultModel }
        : undefined
    } catch {
      return undefined
    }
  })
  // 🌐 O perfil de login do navegador da conversa (a escolha da pessoa; `principal` por padrão): o agente só lê.
  provider.useBrowserProfile((agent, sessionId) => (keepsBrowserLogin(agent.browser) ? (sessionId ? browserProfiles().chosen(sessionId) : 'principal') : undefined))
  browserProfiles().onAgentChoice((sessionId, profile) => provider.knowBrowserProfile(sessionId, profile))
  provider.useSecrets({
    envFor: (agentId, sessionId, project) => makeResourceSecrets().envFor(agentId, sessionId, project),
    // Os nomes das skills e commands que o agente pode carregar: os liberados para ele (o índice do prompt).
    ambientFor: (agent, project) =>
      makeResourceSecrets().ambientFor(
        agent.id,
        [
          ...makeGuidance()
            .usableResources('skill', agent.id)
            .map((resource) => ({ kind: 'skill' as const, id: resource.id })),
          ...makeGuidance()
            .usableResources('command', agent.id)
            .map((resource) => ({ kind: 'command' as const, id: resource.id })),
        ],
        project,
      ),
  })
  return provider
}

let bench: ProviderBench | undefined
/** O banco de reservas (ver `Provider.Bench`): um só, para o provider e para a tela de configurações. */
export function providerBench(): ProviderBench {
  bench ??= new ProviderBench()
  return bench
}
