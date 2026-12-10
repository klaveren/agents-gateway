import { conversationOf, makePersonMessages } from './PersonMessages.Factory'
import { pushMessage } from './Push.Factory'
import { makeProviders } from './Providers.Factory'
import { makeProjects } from './Projects.Factory'
import { projectMcpEnv } from './ProjectVariables.Factory'
import { makeSecretMasker } from './SecretMask.Factory'
import { ResumeSessionUseCase } from '@application/ResumeSession.Usecase'
import { CancelSessionUseCase } from '@application/CancelSession.Usecase'
import { ReconfigureSessionUseCase } from '@application/ReconfigureSession.Usecase'
import { CreateSessionUseCase } from '@application/CreateSession.Usecase'
import { DeleteSessionUseCase } from '@application/DeleteSession.Usecase'
import { GetSessionUseCase } from '@application/GetSession.Usecase'
import { messageKeyOf } from '@domain/models/PersonMessage.Model'
import { ListSessionsUseCase } from '@application/ListSessions.Usecase'
import { SendMessageUseCase } from '@application/SendMessage.Usecase'
import { UsageCapService } from '@application/UsageCap.Service'
import { mediaUsageRowsOf } from './MediaUsage.Factory'
import { makeModelCatalog } from './Catalog.Factory'
import { InMemoryConversationEvents } from '@infra/events/InMemory.ConversationEvents'
import { TurnLive } from '@infra/events/Turn.Live'
import { NotifyingConversationRepository } from '@infra/persistence/Notifying.ConversationRepository'
import { makeClassifier } from './Classifier.Factory'
import { makeSuggester } from './Suggester.Factory'
import { makeConversationRepository } from './Conversations.Factory'
import { makeOrchestrator } from './Orchestrator.Factory'
import { makeTools } from './Tools.Factory'
import { makePermissions } from './Permissions.Factory'
import { deniedGatewayPorts } from '@infra/permissions/Gateway.Reach'
import { setBrowserExactRule } from '@infra/permissions/Network.Gate'
import { makeAgents } from './Agents.Factory'
import { browserProfiles } from '@infra/mcp/BrowserProfiles.Service'
import { keepsBrowserLogin } from '@domain/models/Agent.Model'
import { PROJECT_METADATA_KEY } from '@domain/Session.Metadata'
import { DelegationService } from '@application/Delegation.Service'
import { backgroundProcesses } from '@infra/tools/Background.Processes'

export function makeUsecases() {
  const agentProvider = makeOrchestrator()

  // Toda escrita passa pelo decorador, que avisa a caixa de entrada; a leitura vai direto.
  const events = new InMemoryConversationEvents()
  const conversations = new NotifyingConversationRepository(makeConversationRepository(), events)
  // 💬 As mensagens das pessoas avisam a mesma caixa de entrada (o sino ao vivo).
  makePersonMessages().useEvents(events)
  makePersonMessages().useConversations((sessionId) => conversationOf(conversations, sessionId))
  // 📱 E chegam no aparelho de quem ligou o aviso (Web Push): o nome do agente e o assunto, o toque abre o fio.
  makePersonMessages().usePush((recipientId, message) => pushMessage(recipientId, { ...message, key: messageKeyOf(message) }))

  // O turno ao vivo avisa a mesma caixa de entrada (quem está rodando).
  const live = new TurnLive(events)

  const createSession = new CreateSessionUseCase(agentProvider)
  // O teto de uso do mês: as linhas da tela Uso, precificadas pelo catálogo na hora (o catálogo lê os agentes ao nascer).
  const usageCap = new UsageCapService(
    // 🎞️ O teto conta também a voz e as imagens (as mesmas linhas da tela Uso), não só as conversas.
    async (query) => [...(await conversations.usage(query)), ...mediaUsageRowsOf(query)],
    (provider) => makeModelCatalog().pricing(provider),
    undefined,
    undefined,
    {
      projectCaps: (projectId) => {
        try {
          return makeProjects().get(projectId).models?.caps
        } catch {
          return undefined
        }
      },
      providerProject: (providerId) => makeProviders().get(providerId)?.projectId,
    },
  )
  const sendMessage = new SendMessageUseCase(agentProvider, conversations, makeClassifier(), makeSecretMasker(), live, usageCap, makeSuggester())
  // A delegação usa os MESMOS casos de uso: a conversa filha é gravada e avisada como qualquer outra.
  makeTools().delegation.bind(
    new DelegationService(
      agentProvider,
      createSession,
      sendMessage,
      undefined,
      (id) => makeAgents().get(id)?.modes,
      // A filha encerrada volta pelo histórico, como a conversa da tela: só a desta mãe (o provider confere de novo).
      async (sessionId, parentId) => {
        const stored = await conversations.findSession(sessionId)
        if (!stored) return undefined
        const delegatedBy = stored.metadata?.delegatedBy
        if (delegatedBy !== parentId) return { agentId: stored.agentId, delegatedBy, ...(stored.metadata ? { metadata: stored.metadata } : {}) }
        // ⛔ Arquivada não volta sozinha: quem arquivou decide (desarquiva pela tela).
        if (stored.archivedAt) throw new Error('the conversation is archived; unarchive it on the screen to continue')
        const [turns, native] = await Promise.all([conversations.listTurns(sessionId), conversations.findNative?.(sessionId)])
        await agentProvider.resume?.({ session: stored, turns, delegatedBy: parentId, ...(native ? { native } : {}) })
        return { agentId: stored.agentId, delegatedBy, ...(stored.metadata ? { metadata: stored.metadata } : {}) }
      },
      // A filha sai da memória quando para: com processo em segundo plano dela rodando, ou outro turno já em curso, fica.
      (sessionId) => {
        try {
          if (agentProvider.describe(sessionId).status === 'running' || backgroundProcesses().running(sessionId).length) return
        } catch {
          return
        }
        void agentProvider.dispose(sessionId).catch(() => undefined)
      },
      // A conversa da PESSOA com o agente (não filha): volta pelo histórico se o serviço aceitar a gravada.
      async (sessionId, accept, via) => {
        const stored = await conversations.findSession(sessionId)
        if (!stored) return `conversation ${sessionId} was deleted or does not exist`
        const issue = accept(stored)
        if (issue) return issue
        if (stored.archivedAt) return `conversation ${sessionId} is archived; the person unarchives it on the screen to continue`
        const [turns, native] = await Promise.all([conversations.listTurns(sessionId), conversations.findNative?.(sessionId)])
        await agentProvider.resume?.({ session: stored, turns, adminVia: via, ...(native ? { native } : {}) })
        return undefined
      },
    ),
  )
  // 🌉 A ponte entre projetos: as liberações de entrada, quem é membro e a máscara de segredos da conversa de destino.
  makeTools()
    .delegation.get()
    ?.useBridge({
      projectName: (projectId) => {
        try {
          return makeProjects().get(projectId).name
        } catch {
          return undefined
        }
      },
      inbound: (projectId) => {
        try {
          return makeProjects().get(projectId).inboundTalk ?? []
        } catch {
          return []
        }
      },
      isMember: (projectId, userId) => makeProjects().isMember(projectId, userId),
      isAdmin: (projectId, userId) => makeProjects().isAdmin(projectId, userId),
      agent: (agentId) => {
        const agent = makeAgents().get(agentId)
        return agent
          ? {
              name: agent.name,
              ...(agent.adminOnly ? { adminOnly: true } : {}),
              ...(agent.projectId ? { projectId: agent.projectId } : {}),
              ...(agent.sharedWith ? { sharedWith: agent.sharedWith } : {}),
              modes: agent.modes,
              runnable: makeAgents().isRunnable(agent),
            }
          : undefined
      },
      mask: (text, sessionId) => makeSecretMasker().text(text, sessionId),
    })
  // Com o destino num turno, a mensagem do `talk` entra na fila dele: pelo turno ao vivo a delegação vê a resposta sair.
  makeTools().delegation.get()?.useLive(live)
  // O `talk` sem mensagem: com quem o agente fala, as conversas abertas com cada um e o estado de uma delas.
  makeTools()
    .delegation.get()
    ?.useLookup({
      name: (agentId) => makeAgents().get(agentId)?.name,
      find: async (sessionId) => {
        const stored = await conversations.findSession(sessionId)
        return stored ? { agentId: stored.agentId, ...(stored.metadata ? { metadata: stored.metadata } : {}) } : undefined
      },
      conversations: async (owner) =>
        (await conversations.listSessions({ owner, limit: 60, archived: false })).map((session) => ({
          id: session.id,
          agentId: session.agentId,
          ...(session.metadata ? { metadata: session.metadata } : {}),
          ...(session.title ? { title: session.title } : {}),
          updatedAt: session.updatedAt,
        })),
      lastReply: async (sessionId) => {
        const turns = await conversations.listTurns(sessionId)
        return turns[turns.length - 1]?.text || undefined
      },
    })
  // Os MCPs em contêiner leem a conversa (agente e `metadata`) para os domínios `{meta:…}` e para o proxy.
  // ⛔ O que o projeto da conversa deu às variáveis do MCP: só para o processo dele (ver `projectMcpEnv`).
  makeTools().mcp.useProjectEnv((config, project, sessionId) => projectMcpEnv(config, project, sessionId))
  makeTools().mcp.setSessionLookup((id) => {
    try {
      return agentProvider.describe(id)
    } catch {
      return undefined
    }
  })
  // 🌐 O navegador alcança `localhost:<porta>` só com a regra EXATA liberada (a mesma do terminal; a negação vence; nunca curinga).
  setBrowserExactRule((sessionId, host, port) => {
    if (!sessionId || deniedGatewayPorts().includes(port)) return false
    const name = host.trim().toLowerCase()
    try {
      const live = agentProvider.describe(sessionId)
      const project = live.metadata?.[PROJECT_METADATA_KEY]
      const asker = { agentId: live.agentId, sessionId, ...(typeof project === 'string' && project ? { projectId: project } : {}) }
      const { system, ...layers } = makePermissions().layers(asker)
      const accepted = name === 'localhost' ? [`localhost:${port}`, `127.0.0.1:${port}`] : [`${name}:${port}`]
      const declared = [...system, ...(layers.agent ?? []), ...(layers.project ?? [])].some(
        (rule) => rule.category === 'network' && rule.decision === 'allow' && accepted.includes(rule.pattern.trim().toLowerCase()),
      )
      return declared && makePermissions().check(asker, { category: 'network', value: `${name}:${port}` }).allowed
    } catch {
      return false
    }
  })
  // 🌐 O perfil guardado do navegador: o agente da conversa liga `browser.keepLogin`; um por agente e projeto da conversa.
  browserProfiles().useRunning((id) => agentProvider.describe(id).status === 'running')
  browserProfiles().useOwner((id) => {
    const live = agentProvider.describe(id)
    const project = live.metadata?.[PROJECT_METADATA_KEY]
    return {
      agentId: live.agentId,
      ...(typeof project === 'string' && project ? { projectId: project } : {}),
      keepLogin: keepsBrowserLogin(makeAgents().get(live.agentId)?.browser),
    }
  })

  return {
    /** O MESMO repositório do `SendMessageUseCase`: o controller lê o que ele grava. */
    conversations,
    /** O MESMO barramento em que o repositório publica: a rota SSE assina este. */
    events,
    /** O MESMO barramento em que o `SendMessageUseCase` publica o turno: a rota `/live` assina este. */
    live,
    /** O MESMO teto que trava o turno: a tela Uso mostra o consumo contra ele. */
    usageCap,
    createSessionUseCase: createSession,
    sendMessageUseCase: sendMessage,
    cancelSessionUseCase: new CancelSessionUseCase(agentProvider),
    reconfigureSessionUseCase: new ReconfigureSessionUseCase(agentProvider),
    deleteSessionUseCase: new DeleteSessionUseCase(agentProvider),
    getSessionUseCase: new GetSessionUseCase(agentProvider),
    listSessionsUseCase: new ListSessionsUseCase(agentProvider),
    resumeSessionUseCase: new ResumeSessionUseCase(agentProvider, conversations),
  }
}
