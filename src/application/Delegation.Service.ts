import { PROJECT_METADATA_KEY } from '@domain/Session.Metadata'
import {
  CALLED_FROM,
  DELEGATED_BY,
  DELEGATED_FROM,
  DELEGATION_CHAIN,
  DELEGATION_DEPTH,
  delegationMaxDepth,
  SELF_DELEGATION_MAX,
  ICalledFrom,
  IInboundTalk,
  isCrossTarget,
  parseCrossTarget,
} from '@domain/models/Delegation.Model'
import { SessionBusyError } from '@domain/errors/Domain.Error'
import { reaches } from '@domain/Share.Policy'
import { EMode } from '@domain/enums/EMode.Enum'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { ITurnLive } from '@domain/ports/TurnLive.Port'
import { CreateSessionUseCase } from './CreateSession.Usecase'
import { SendMessageUseCase } from './SendMessage.Usecase'

export interface IDelegationRequest {
  /** Os agentes que o agente pai pode chamar (os `agent:<id>` dele). */
  allowed: readonly string[]
  agentId: string
  message: string
  /** Continua uma conversa que já existe: uma filha DESTA conversa pai, ou uma da mesma pessoa com o agente (ver `ownIssue`). */
  sessionId?: string
  /**
   * `false` = não espera: a resposta entra depois na conversa que pediu, como mensagem do gateway (o agente segue
   * trabalhando). Ausente = espera a resposta, como sempre.
   */
  wait?: boolean
}

/** Com quem o agente fala: os que ele pode chamar e as conversas abertas com eles (as filhas e as da pessoa). */
export interface ITalkDirectory {
  agents: Array<{ id: string; name?: string; project?: string }>
  conversations: Array<{ conversation: string; to: string; kind: 'child' | 'person'; title?: string; updatedAt?: string }>
}

/** O estado de uma conversa que o agente alcança: rodando agora, e a última resposta. */
export interface ITalkStatus {
  conversation: string
  to: string
  running: boolean
  reply?: string
}

/** Onde a delegação lê as conversas gravadas (a lista, o estado e de quem é cada uma). Ligado na composição. */
export interface ITalkLookup {
  name(agentId: string): string | undefined
  find(sessionId: string): Promise<IStoredConversation | undefined>
  /** As conversas da pessoa (dono), as mais recentes primeiro. */
  conversations(owner: { id: string; account?: string }): Promise<Array<IStoredConversation & { id: string; title?: string; updatedAt?: Date }>>
  lastReply(sessionId: string): Promise<string | undefined>
}

/**
 * 🌉 O que a ponte entre projetos confere (ver `Delegation.Service`): o projeto de destino, quem pode chamá-lo, quem é dele e
 * o agente. Ligado na composição; sem ela, nenhuma chamada entre projetos.
 */
export interface ITalkBridge {
  /** O projeto existe? Devolve o nome dele, ou nada. */
  projectName(projectId: string): string | undefined
  /** As liberações de entrada do projeto (`IProject.inboundTalk`). */
  inbound(projectId: string): readonly IInboundTalk[]
  /** A conta é membro do projeto (qualquer papel)? */
  isMember(projectId: string, userId: string): boolean
  /** A conta é ADMINISTRADORA do projeto? Abre o agente `adminOnly` pela ponte (a pessoa da conversa, nunca o agente). */
  isAdmin(projectId: string, userId: string): boolean
  /** O agente como o gateway o conhece; `runnable` = pode abrir conversa agora. */
  agent(agentId: string): { name?: string; adminOnly?: boolean; projectId?: string; sharedWith?: readonly string[]; modes?: readonly EMode[]; runnable: boolean } | undefined
  /** O texto como a conversa de destino o mascara (os segredos dela). */
  mask(text: string, sessionId: string): string
}

/** O que a delegação confere de uma conversa (viva ou gravada) antes de continuá-la. */
export interface IStoredConversation {
  agentId: string
  metadata?: Record<string, unknown>
}

/** O cabeçalho da mensagem que um agente põe numa conversa da pessoa: no formato dos avisos do gateway. */
export function relayedMessage(fromAgent: string, fromConversation: string, message: string): string {
  return `[Message from agent ${fromAgent} (conversation ${fromConversation}), on behalf of the same person — not them typing. Your reply goes back to that agent.]\n\n${message}`
}

const ownerOf = (metadata: Record<string, unknown> | undefined) => metadata?.owner as { id?: unknown; account?: unknown } | undefined

/**
 * ⛔ A conversa que NÃO é filha desta só continua se for da MESMA pessoa (dono e conta), do MESMO projeto, com o agente
 * pedido, e não for de delegação (a filha de outra conversa continua só pela mãe dela). Devolve o motivo da recusa.
 */
export function ownIssue(
  parent: IStoredConversation & { id: string },
  target: IStoredConversation,
  sessionId: string,
  agentId: string,
  /** Só LER o estado: a filha de outra conversa (da mesma pessoa e projeto) também é lida; falar nela, só a mãe. */
  read = false,
): string | undefined {
  if (!read && target.metadata?.[DELEGATED_BY] !== undefined) return `conversation ${sessionId} is not a delegation of this conversation to ${agentId}`
  if (target.agentId !== agentId) return `conversation ${sessionId} is with ${target.agentId}, not ${agentId}`
  const mine = ownerOf(parent.metadata)
  const theirs = ownerOf(target.metadata)
  if (!mine?.id || mine.id !== theirs?.id || (mine.account ?? undefined) !== (theirs?.account ?? undefined))
    return `conversation ${sessionId} belongs to another person; continue only a delegation of this conversation or a conversation of the same person`
  if (parent.metadata?.[PROJECT_METADATA_KEY] !== target.metadata?.[PROJECT_METADATA_KEY])
    return `conversation ${sessionId} is in another project (${String(target.metadata?.[PROJECT_METADATA_KEY] ?? 'none')}); continue only one in this conversation's project`
  return undefined
}

export type TDelegationResult = { ok: true; agentId: string; sessionId: string; reply: string; pending?: boolean; queued?: boolean } | { ok: false; error: string }

type TOutcome = { ok: true; reply: string } | { ok: false; error: string }

/**
 * ⚖️ O TURNO CORTADO NÃO É RESPOSTA: o que o agente escreveu até parar segue para quem pediu, com o aviso no começo. Antes ia sem
 * nada, igual a uma resposta completa: em 27/12, na .4, o Argos foi parado duas vezes pelo detector de laço no meio de uma prova, e
 * a Maya só descobriu investigando. Sinal de falha: `[Reply from …]` que acaba no meio do trabalho, sem este aviso.
 */
function cutReply(reply: string, failure: string, loop: string | undefined): string {
  return `[Gateway notice: this turn was CUT before the end (${loop ?? failure}). The text below is partial, not a conclusion: check what was really done before you ask it to continue.]\n\n${reply}`
}

/** O motivo do detector de laço (ver `Loop.Guard`), que chega como aviso logo antes do corte. */
function loopStop(event: { type: string; payload?: unknown }): string | undefined {
  const message = event.type === 'warning' ? String((event.payload as { message?: unknown } | undefined)?.message ?? '') : ''
  return message.startsWith('Laço: ') ? message : undefined
}

/** A resposta que achou a conversa ocupada: quantas vezes tenta, e a pausa entre elas (um fim de turno leva instantes). */
const BUSY_ATTEMPTS = 5
const BUSY_WAIT_MS = 300

/** Quanto a primeira resposta espera pelas outras do mesmo turno do destino (elas saem no mesmo instante). */
const REPLY_BATCH_MS = 250

/** Quantas vezes a mensagem volta para a fila quando o destino começou outro turno entre uma tentativa e a próxima. */
const QUEUE_ATTEMPTS = 3

/**
 * Um agente pedindo a outro: abre (ou continua) uma conversa FILHA, manda a mensagem e devolve a resposta.
 *
 * ⛔ AS TRAVAS, todas aqui e antes de gastar um token:
 * - só para os agentes que o pai escolheu (`agent:<id>`);
 * - profundidade até `DELEGATION_MAX_DEPTH` (padrão 2);
 * - nada de ciclo: quem já está na cadeia desde a raiz não é chamado de novo;
 * - a si mesmo só com o `agent:<ele mesmo>` ligado: a cópia trabalha e não se copia de novo, até `SELF_DELEGATION_MAX` ao
 *   mesmo tempo por conversa.
 *
 * ⚖️ A FILHA É DA MESMA PESSOA (o mesmo `owner`) e roda com a credencial dela — o escopo do chamador já
 * está ativo no turno pai. Os turnos são gravados pelo `SendMessageUseCase`, como qualquer conversa.
 *
 * ⚖️ A CONVERSA DA PESSOA: com o `sessionId`, o agente também continua uma conversa que a PRÓPRIA pessoa abriu com o
 * agente de destino ("fale com o Integra naquela conversa"), com as travas do `ownIssue`. A mensagem entra com um
 * cabeçalho dizendo de qual agente vem: quem lê a conversa sabe que não foi a pessoa que digitou.
 * ⚖️ ISSO NÃO É DELEGAÇÃO: nenhuma conversa nasce, então ciclo e profundidade não valem. Um agente delegado fala nela, e
 * ela pode ser com o MESMO agente (outra sessão dele). ⛔ O que impede a volta sem fim é o `waitsOn`: quem espera a
 * resposta de uma conversa não recebe mensagem dela.
 */
export class DelegationService {
  constructor(
    private readonly provider: IAgentProvider,
    private readonly createSession: CreateSessionUseCase,
    private readonly sendMessage: SendMessageUseCase,
    private readonly maxDepth: () => number = () => delegationMaxDepth(),
    /** As lanes do agente de destino: a filha nasce na `agent` quando ele tem, senão na `chat` com as ferramentas ligadas. */
    private readonly modesOf: (agentId: string) => readonly EMode[] | undefined = () => undefined,
    /**
     * ⚖️ Retoma a filha que não está mais viva (o gateway reiniciou, a sessão expirou): qualquer conversa volta, a menos
     * que tenha sido apagada. Devolve a conversa gravada (para conferir de quem é) ou nada. Ausente = sem retomada.
     */
    private readonly resumeChild?: (sessionId: string, parentId: string) => Promise<{ agentId: string; delegatedBy?: unknown; metadata?: Record<string, unknown> } | undefined>,
    /**
     * ⚖️ Ao fim do turno da filha, a sessão viva dela sai: ninguém mais a encerra, e ela ocupava a vaga de conversa viva
     * da conta por horas. A conversa fica gravada; continuar (com o `sessionId`) a retoma pelo histórico.
     */
    private readonly release?: (sessionId: string) => void,
    /**
     * ⚖️ Retoma a conversa da pessoa (não filha) que não está viva, se `accept` aceitar a gravada: devolve o motivo da
     * recusa, ou nada quando ela voltou. O admin vem de `via` (a conversa que chama). Ausente = sem retomada.
     */
    private readonly resumeOwn?: (sessionId: string, accept: (stored: IStoredConversation) => string | undefined, via: string) => Promise<string | undefined>,
  ) {}

  /** Quem entrega a resposta que chegou depois do turno da mãe (um turno novo nela; ligado na composição). */
  private late?: (parentSessionId: string, text: string) => void | Promise<unknown>

  /** Quem guarda a resposta que não pôde entrar agora, para entrar depois (ver `LateReplyService`). */
  private keep?: (parentSessionId: string, text: string) => void

  useLateDelivery(deliver: (parentSessionId: string, text: string) => void | Promise<unknown>, keep?: (parentSessionId: string, text: string) => void): void {
    this.late = deliver
    this.keep = keep
  }

  /**
   * O gateway drena para uma atualização. ⚖️ A porta HTTP já recusava turno novo, mas a delegação abria por dentro: a mensagem
   * na fila e a resposta que voltava viravam turno, e um acionava o outro. Em 27/12, na .4, a troca chegou ao último turno e
   * três novos nasceram assim, até o prazo acabar. Agora os dois ficam GUARDADOS e entram depois da troca. O agente chamado
   * por quem ainda roda (e espera) segue abrindo: é parte do turno que a troca espera.
   * Sinal de falha: turno com `[Reply from …]` iniciado enquanto o deploy mostra "Esperando N turno(s)".
   */
  private paused?: () => boolean

  usePause(paused: () => boolean): void {
    this.paused = paused
  }

  private lookup?: ITalkLookup

  private bridge?: ITalkBridge

  /** 🌉 Liga a ponte entre projetos (ver `ITalkBridge`). */
  useBridge(bridge: ITalkBridge): void {
    this.bridge = bridge
  }

  /**
   * ⛔ A PONTE: o agente `parent.agentId` (do projeto da conversa que chama) pode chamar `<projectId>/<agentId>`? Confere, nesta ordem,
   * a saída (o `agent:<projeto>/<agente>` do chamador), a entrada (a liberação do projeto de destino para ESTE agente de ESTE
   * projeto, exata), o dono da conversa (membro do projeto de destino) e o agente de destino. Devolve o que falta, nomeando-o.
   */
  private bridgeIssue(parent: { agentId: string; metadata?: Record<string, unknown> }, projectId: string, agentId: string, allowed: readonly string[]): string | undefined {
    const ref = `${projectId}/${agentId}`
    const from = parent.metadata?.[PROJECT_METADATA_KEY]
    if (typeof from !== 'string' || !from) return 'the calling conversation has no project; only a conversation of a project calls an agent of another project'
    if (projectId === from) return `${projectId} is the project of this conversation: talk to ${agentId} directly (agent:${agentId})`
    if (!allowed.includes(ref))
      return `no outbound grant: ${parent.agentId} does not have agent:${ref} in its allowed tools (the admin of project ${from} adds it); allowed: ${allowed.join(', ') || 'none'}`
    if (!this.bridge) return 'talking to an agent of another project is not available in this process'
    if (!this.bridge.projectName(projectId)) return `no such project: ${projectId}`
    if (!this.bridge.inbound(projectId).some((entry) => entry.fromProject === from && entry.fromAgent === parent.agentId && entry.toAgent === agentId))
      return `no inbound grant: project ${projectId} has not allowed ${parent.agentId} (project ${from}) to call ${agentId} (the admin of ${projectId} adds it in the project settings, "Quem pode chamar agentes deste projeto")`
    const owner = ownerOf(parent.metadata)
    if (typeof owner?.id !== 'string' || !this.bridge.isMember(projectId, owner.id))
      return `the person who owns this conversation is not a member of project ${projectId}; add them to its members first`
    const target = this.bridge.agent(agentId)
    if (!target || !target.runnable) return `unknown agent, or not available now: ${ref}`
    if (!reaches(target, projectId)) return `${agentId} does not work in project ${projectId}`
    // ⛔ Agente só de administradores: a ponte o abre só se quem é dono da conversa administra o projeto de destino.
    // E só o agente do PRÓPRIO projeto de destino: o `adminOnly` global (ou de outro projeto) nunca abre pela ponte.
    if (target.adminOnly && target.projectId !== projectId)
      return `${target.name ?? agentId} is for gateway administrators only (not an agent of project ${projectId}); the bridge does not open it.`
    if (target.adminOnly && !this.bridge.isAdmin(projectId, owner.id))
      return `${target.name ?? agentId} is for administrators of project ${projectId} only; the person in this conversation does not administer that project.`
    return undefined
  }

  /** O dono da conversa administra o projeto de destino da ponte? */
  private ownerAdministers(metadata: Record<string, unknown>, projectId: string): boolean {
    const owner = ownerOf(metadata)
    return typeof owner?.id === 'string' && !!this.bridge?.isAdmin(projectId, owner.id)
  }

  /** A chave com que o `talk` cita o agente de uma conversa: `<projeto>/<agente>` na chamada vinda de outro projeto, senão o id. */
  private refOf(conversation: IStoredConversation): string {
    const called = conversation.metadata?.[CALLED_FROM]
    const project = conversation.metadata?.[PROJECT_METADATA_KEY]
    return called && typeof project === 'string' ? `${project}/${conversation.agentId}` : conversation.agentId
  }

  /** O turno ao vivo das conversas: por ele a delegação vê a mensagem enfileirada entrar e a resposta sair. */
  private live?: ITurnLive

  useLive(live: ITurnLive): void {
    this.live = live
  }

  useLookup(lookup: ITalkLookup): void {
    this.lookup = lookup
  }

  /** A conversa que chama, viva. */
  private parentOf(context: IExecutionContext | undefined) {
    if (!context?.sessionId) return undefined
    try {
      return this.provider.describe(context.sessionId)
    } catch {
      return undefined
    }
  }

  /** A conversa (viva ou gravada) com o agente dela e a metadata. */
  private async conversationOf(sessionId: string): Promise<IStoredConversation | undefined> {
    try {
      return this.provider.describe(sessionId)
    } catch {
      return this.lookup?.find(sessionId)
    }
  }

  /** O agente de uma conversa que o agente que chama alcança (filha dele, ou da mesma pessoa e projeto). */
  async agentOf(sessionId: string): Promise<string | undefined> {
    const conversation = await this.conversationOf(sessionId)
    return conversation ? this.refOf(conversation) : undefined
  }

  /**
   * ⚖️ COM QUEM O AGENTE FALA: os agentes que ele pode chamar e as conversas abertas com eles — as filhas desta conversa e
   * as da mesma pessoa, no mesmo projeto, que não são de delegação. É o `talk` sem nada: nenhum id precisa ser adivinhado.
   */
  async directory(allowed: readonly string[], context: IExecutionContext | undefined): Promise<ITalkDirectory> {
    const parent = this.parentOf(context)
    // 🌉 Os de outro projeto só aparecem se passam pelas duas liberações e pelo dono (o mesmo conferido ao chamar).
    const reachable = allowed.filter((id) => {
      if (!isCrossTarget(id)) return true
      const cross = parseCrossTarget(id)
      return !!parent && !!cross && !this.bridgeIssue(parent, cross.projectId, cross.agentId, allowed)
    })
    const agents = reachable.map((id) => {
      const cross = parseCrossTarget(id)
      const name = cross ? this.bridge?.agent(cross.agentId)?.name : this.lookup?.name(id)
      const project = cross ? this.bridge?.projectName(cross.projectId) : undefined
      return { id, ...(name ? { name } : {}), ...(project ? { project } : {}) }
    })
    const owner = ownerOf(parent?.metadata)
    if (!parent || typeof owner?.id !== 'string' || !this.lookup) return { agents, conversations: [] }
    const project = parent.metadata?.[PROJECT_METADATA_KEY]
    const found = (await this.lookup.conversations({ id: owner.id, ...(typeof owner.account === 'string' ? { account: owner.account } : {}) }))
      .filter((item) => item.id !== parent.id && (reachable.includes(this.refOf(item)) || (item.agentId === parent.agentId && !item.metadata?.[CALLED_FROM])))
      .flatMap((item): Array<{ item: typeof item; kind: 'child' | 'person' }> => {
        const by = item.metadata?.[DELEGATED_BY]
        if (by === parent.id) return [{ item, kind: 'child' }]
        if (by === undefined && item.metadata?.[PROJECT_METADATA_KEY] === project && !item.metadata?.[CALLED_FROM]) return [{ item, kind: 'person' }]
        return []
      })
      .slice(0, 15)
    return {
      agents,
      conversations: found.map(({ item, kind }) => ({
        conversation: item.id,
        to: this.refOf(item),
        kind,
        ...(item.title ? { title: item.title } : {}),
        ...(item.updatedAt ? { updatedAt: item.updatedAt.toISOString() } : {}),
      })),
    }
  }

  /** ⛔ O estado de uma conversa: só a que o agente alcançaria para falar (a filha dele, ou da mesma pessoa e projeto). */
  async status(allowed: readonly string[], sessionId: string, context: IExecutionContext | undefined): Promise<{ ok: true; status: ITalkStatus } | { ok: false; error: string }> {
    const parent = this.parentOf(context)
    if (!parent) return { ok: false, error: 'talk needs the calling conversation; none in this call' }
    const target = await this.conversationOf(sessionId)
    if (!target) return { ok: false, error: `conversation ${sessionId} was deleted or does not exist` }
    const ref = this.refOf(target)
    // A outra sessão do MESMO agente (da mesma pessoa e projeto) ele alcança sem estar na própria lista.
    if (!allowed.includes(ref) && (isCrossTarget(ref) || target.agentId !== parent.agentId))
      return { ok: false, error: `not allowed to talk to ${ref}; allowed: ${allowed.join(', ') || 'none'}` }
    const child = target.metadata?.[DELEGATED_BY] === parent.id
    const cross = isCrossTarget(ref) ? parseCrossTarget(ref) : undefined
    if (cross) {
      // 🌉 A conversa de outro projeto: só a filha desta conversa, e com as liberações ainda valendo.
      const called = target.metadata?.[CALLED_FROM] as Partial<ICalledFrom> | undefined
      if (!child || called?.conversationId !== parent.id)
        return { ok: false, error: `conversation ${sessionId} is in another project; only the conversation that opened it can read it` }
      const refused = this.bridgeIssue(parent, cross.projectId, cross.agentId, allowed)
      if (refused) return { ok: false, error: refused }
    }
    const issue = child ? undefined : ownIssue(parent, target, sessionId, target.agentId, true)
    if (issue) return { ok: false, error: issue }
    let running: boolean
    try {
      running = this.provider.describe(sessionId).status === 'running'
    } catch {
      running = false
    }
    const stored = await this.lookup?.lastReply(sessionId)
    const reply = stored && cross && this.bridge ? this.bridge.mask(stored, sessionId) : stored
    return { ok: true, status: { conversation: sessionId, to: ref, running, ...(reply ? { reply } : {}) } }
  }

  async delegate(request: IDelegationRequest, context: IExecutionContext | undefined): Promise<TDelegationResult> {
    if (!context?.sessionId) return { ok: false, error: 'delegation needs the calling conversation; none in this call' }
    let parent
    try {
      parent = this.provider.describe(context.sessionId)
    } catch {
      return { ok: false, error: 'the calling conversation is no longer live' }
    }

    const metadata = parent.metadata ?? {}
    const depth = (typeof metadata[DELEGATION_DEPTH] === 'number' ? (metadata[DELEGATION_DEPTH] as number) : 0) + 1
    const chain = Array.isArray(metadata[DELEGATION_CHAIN]) ? (metadata[DELEGATION_CHAIN] as string[]) : [parent.agentId]

    // 🌉 `<projeto>/<agente>` = a ponte para outro projeto (as travas dela em `bridgeIssue`); `agentId` é só o id do agente.
    const cross = parseCrossTarget(request.agentId)
    if (isCrossTarget(request.agentId) && !cross)
      return { ok: false, error: `invalid target ${request.agentId}: use <projectId>/<agentId>, one exact agent of one exact project (no wildcard)` }
    const agentId = cross ? cross.agentId : request.agentId
    if (cross) {
      const refused = this.bridgeIssue(parent, cross.projectId, cross.agentId, request.allowed)
      if (refused) return { ok: false, error: refused }
    } else if (!request.allowed.includes(request.agentId) && agentId !== parent.agentId)
      return { ok: false, error: `not allowed to delegate to ${request.agentId}; allowed: ${request.allowed.join(', ') || 'none'}` }

    let sessionId = request.sessionId
    if (sessionId === parent.id) return { ok: false, error: `conversation ${sessionId} is this conversation itself` }
    const wanted = sessionId ?? ''
    /** A conversa é da pessoa (não filha desta): a mensagem leva o cabeçalho; `resumed` = voltou aqui e sai ao fim. */
    let own: { resumed: boolean } | undefined
    if (sessionId) {
      let child: (IStoredConversation & { status: string }) | undefined
      try {
        child = this.provider.describe(sessionId)
      } catch {
        child = undefined
      }
      if (child) {
        const wrong = this.bridgeChildIssue(parent.id, child, sessionId, request.agentId, cross)
        if (wrong) return { ok: false, error: wrong }
      }
      if (child && (child.metadata?.[DELEGATED_BY] !== parent.id || child.agentId !== agentId)) {
        const issue = ownIssue(parent, child, sessionId, agentId)
        if (issue) return { ok: false, error: issue }
        own = { resumed: false }
      }
      if (!child) {
        // ⚖️ Encerrada não é perdida: a filha gravada volta pelo histórico, desde que seja DESTA mãe e deste agente.
        try {
          const stored = await this.resumeChild?.(sessionId, parent.id)
          if (!stored) return { ok: false, error: `conversation ${sessionId} was deleted or does not exist; start a new one (omit sessionId)` }
          const wrong = this.bridgeChildIssue(parent.id, { agentId: stored.agentId, ...(stored.metadata ? { metadata: stored.metadata } : {}) }, sessionId, request.agentId, cross)
          if (wrong) return { ok: false, error: wrong }
          if (stored.delegatedBy === undefined && this.resumeOwn) {
            const refused = await this.resumeOwn(sessionId, (found) => ownIssue(parent, found, wanted, agentId), parent.id)
            if (refused) return { ok: false, error: refused }
            own = { resumed: true }
          } else if (stored.delegatedBy !== parent.id || stored.agentId !== agentId)
            return { ok: false, error: `conversation ${sessionId} is not a delegation of this conversation to ${request.agentId}` }
        } catch (error: unknown) {
          return { ok: false, error: `could not resume ${sessionId}: ${error instanceof Error ? error.message : String(error)}` }
        }
      }
    }
    /** Uma cópia do próprio agente (filha nova ou a que continua): conta no teto de cópias ao mesmo tempo. */
    const selfCopy = !own && !cross && agentId === parent.agentId
    if (!own) {
      // ⛔ As travas de DELEGAÇÃO (uma conversa filha): a conversa da pessoa não passa por elas (ver a classe).
      if (selfCopy && !request.allowed.includes(agentId))
        return { ok: false, error: `${agentId} cannot delegate to itself: an administrator turns it on in the agent ("Pode delegar a si mesmo")` }
      // A cópia não se copia: o próprio agente só entra uma vez a mais na cadeia, e só logo abaixo dele mesmo.
      const again = selfCopy && chain.at(-1) === agentId && chain.filter((id) => id === agentId).length === 1
      if (chain.includes(agentId) && !again) return { ok: false, error: `${request.agentId} is already in this delegation chain (${chain.join(' → ')}); no cycles` }
      if (depth > this.maxDepth()) return { ok: false, error: `delegation depth limit reached (${this.maxDepth()}); answer with what you have` }
      if (selfCopy && (this.copies.get(parent.id) ?? 0) >= SELF_DELEGATION_MAX)
        return { ok: false, error: `${SELF_DELEGATION_MAX} copies of ${agentId} are already working for this conversation; wait for one to answer` }
    }
    if (!sessionId) {
      try {
        const modes = (cross ? this.bridge?.agent(agentId)?.modes : this.modesOf(agentId)) ?? []
        const mode = modes.includes(EMode.AGENT) ? EMode.AGENT : EMode.CHAT
        const created = await this.createSession.execute({
          agentId,
          mode,
          delegated: true,
          parentSessionId: parent.id,
          // 🌉 Calculado aqui, depois do `bridgeIssue`: o dono da conversa administra o projeto de destino (só vale para o `adminOnly`).
          ...(cross && this.bridge?.agent(agentId)?.projectId === cross.projectId && this.ownerAdministers(metadata, cross.projectId) ? { bridgeAdmin: true } : {}),
          ...(mode === EMode.CHAT ? { tools: true } : {}),
          metadata: {
            ...(metadata.owner ? { owner: metadata.owner } : {}),
            // O projeto da conversa-mãe: o filho global (o construtor) trabalha nele — é onde o que ele grava nasce.
            // 🌉 Na ponte, o projeto é o de DESTINO: a conversa roda com as regras, os recursos e os segredos dele.
            ...(cross
              ? {
                  [PROJECT_METADATA_KEY]: cross.projectId,
                  [CALLED_FROM]: { projectId: String(metadata[PROJECT_METADATA_KEY]), agentId: parent.agentId, conversationId: parent.id } satisfies ICalledFrom,
                }
              : typeof metadata[PROJECT_METADATA_KEY] === 'string'
                ? { [PROJECT_METADATA_KEY]: metadata[PROJECT_METADATA_KEY] }
                : {}),
            [DELEGATED_BY]: parent.id,
            [DELEGATED_FROM]: parent.agentId,
            [DELEGATION_DEPTH]: depth,
            [DELEGATION_CHAIN]: [...chain, agentId],
          },
        })
        sessionId = created.id
        if (cross)
          console.log(`[delegação] ponte: ${parent.agentId} (projeto ${String(metadata[PROJECT_METADATA_KEY])}, conversa ${parent.id}) → ${request.agentId} (${sessionId})`)
      } catch (error: unknown) {
        return { ok: false, error: `could not open a conversation with ${request.agentId}: ${error instanceof Error ? error.message : String(error)}` }
      }
    }

    // O turno da mãe que fez a chamada: parada, ou noutro turno, na volta = a chamada caiu e a mãe já seguiu.
    const turnAtCall = parent.turns
    const target = sessionId
    // ⛔ SEM VOLTA: o destino espera a resposta DESTA conversa (direto, ou por outra no meio). A mensagem ficaria na fila de
    // quem está parado esperando, e as duas travavam; e a resposta já vai a ele pelo texto do turno.
    if (this.waitsOn(target, parent.id))
      return { ok: false, error: `conversation ${target} is waiting for the reply of this conversation: what you write at the end of this turn goes to it; do not message it` }
    const leave = selfCopy ? this.enter(parent.id) : () => undefined
    // ⚖️ O DESTINO ESTÁ NUM TURNO: a mensagem não é recusada. Entra na fila dele (no turno em curso, ou num novo) e a
    // resposta volta sozinha para esta conversa, como no `wait: 0`. A pessoa, pela tela, já tinha isso.
    if (this.runningNow(target) && !this.live) {
      leave()
      return { ok: false, error: `conversation ${target} is running a turn now; try again when it finishes` }
    }
    if (this.runningNow(target) && this.live) {
      const text = own ? relayedMessage(parent.agentId, parent.id, request.message) : request.message
      this.answerLater(parent.id, request.agentId, target, this.queued(parent, request, target, own, text, QUEUE_ATTEMPTS), 'queued', leave)
      return { ok: true, agentId: request.agentId, sessionId: target, reply: '', pending: true, queued: true }
    }
    const exchange = this.exchange(parent, request, target, own)
    if (request.wait === false) {
      // ⚖️ SEM ESPERAR: a resposta entra depois na conversa que pediu (no turno que ainda roda, ou num novo), como mensagem.
      this.answerLater(parent.id, request.agentId, target, exchange, 'asked', leave)
      return { ok: true, agentId: request.agentId, sessionId: target, reply: '', pending: true }
    }
    const unlink = this.link(parent.id, target)
    let outcome: TOutcome
    try {
      outcome = await exchange
    } finally {
      unlink()
      leave()
    }
    this.deliverIfLost(parent.id, turnAtCall, request.agentId, target, outcome)
    return outcome.ok ? { ok: true, agentId: request.agentId, sessionId: target, reply: outcome.reply } : { ok: false, error: `${request.agentId} failed: ${outcome.error}` }
  }

  /**
   * ⚖️ A RESPOSTA QUE VEM DEPOIS (o destino estava ocupado, ou o agente pediu sem esperar): a conversa que pediu fica na
   * conta de quem espera (`hold`) até a resposta ENTRAR nela e o turno que a lê ACABAR. ⚠️ Antes a conta fechava quando a
   * resposta saía do destino: quem aguardava a conclusão desta conversa (ver `concluded`) podia ler o turno errado.
   */
  private answerLater(parentId: string, agentId: string, target: string, answer: Promise<TOutcome>, why: 'asked' | 'queued', leave: () => void): void {
    const settle = this.hold(parentId, target)
    void answer
      .catch((error: unknown): TOutcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      .then((outcome) => {
        leave()
        return this.deliverOnce(parentId, agentId, target, outcome, why)
      })
      .catch((error: unknown) => console.warn(`[delegação] a resposta de ${agentId} (${target}) não foi entregue: ${error instanceof Error ? error.message : String(error)}`))
      .finally(settle)
  }

  /** As respostas do mesmo destino para a mesma conversa que chegam juntas (ver `deliverOnce`). */
  private readonly batches = new Map<string, { items: Array<{ reply: string; why: 'asked' | 'queued' }>; done: Promise<void> }>()

  /**
   * ⚖️ UM TURNO DO DESTINO, UMA RESPOSTA: a conversa mandou várias mensagens ao mesmo destino, e um turno só dele leu todas.
   * Antes cada mensagem devolvia o mesmo texto e abria um turno de quem pediu: em 27/12, na .4, o mesmo retorno do Argos
   * chegou cinco vezes à Maya, e ela gastou cinco turnos para dizer que já o tinha lido. Agora as que chegam juntas esperam um
   * instante, e a que já está contida noutra (o fim dela) não entra. Só espera quem ainda aguarda mais de uma do destino.
   * Sinal de falha: turnos seguidos com o mesmo `[Reply from …]` e o mesmo texto.
   */
  private deliverOnce(parentId: string, agentId: string, childId: string, outcome: TOutcome, why: 'asked' | 'queued'): Promise<void> {
    if (!outcome.ok || !outcome.reply || (this.waiting.get(parentId)?.get(childId) ?? 0) < 2) return this.deliver(parentId, agentId, childId, outcome, why)
    const key = `${parentId} ${childId}`
    const open = this.batches.get(key)
    if (open) {
      open.items.push({ reply: outcome.reply, why })
      return open.done
    }
    const items = [{ reply: outcome.reply, why }]
    const done = new Promise((resolve) => setTimeout(resolve, REPLY_BATCH_MS)).then(async () => {
      this.batches.delete(key)
      const left = items.filter((item, at) => !items.some((other, i) => i !== at && other.reply.endsWith(item.reply) && (other.reply !== item.reply || i < at)))
      for (const item of left) await this.deliver(parentId, agentId, childId, { ok: true, reply: item.reply }, item.why)
    })
    this.batches.set(key, { items, done })
    return done
  }

  /** As cópias do próprio agente trabalhando agora para cada conversa (ver `SELF_DELEGATION_MAX`). */
  private readonly copies = new Map<string, number>()

  private enter(parentId: string): () => void {
    this.copies.set(parentId, (this.copies.get(parentId) ?? 0) + 1)
    let left = false
    return () => {
      if (left) return
      left = true
      const now = (this.copies.get(parentId) ?? 1) - 1
      if (now > 0) this.copies.set(parentId, now)
      else this.copies.delete(parentId)
    }
  }

  /** Quem espera a resposta de quem, agora: a conversa que pediu → as conversas de que ela aguarda resposta. */
  private readonly waiting = new Map<string, Map<string, number>>()

  private link(waiter: string, target: string): () => void {
    const targets = this.waiting.get(waiter) ?? new Map<string, number>()
    this.waiting.set(waiter, targets)
    targets.set(target, (targets.get(target) ?? 0) + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      const left = (targets.get(target) ?? 1) - 1
      if (left > 0) targets.set(target, left)
      else targets.delete(target)
      if (!targets.size && this.waiting.get(waiter) === targets) this.waiting.delete(waiter)
    }
  }

  /** `waiter` espera a resposta de `target`, direto ou por outra conversa no meio? */
  private waitsOn(waiter: string, target: string, seen = new Set<string>()): boolean {
    if (seen.has(waiter)) return false
    seen.add(waiter)
    for (const next of this.waiting.get(waiter)?.keys() ?? []) if (next === target || this.waitsOn(next, target, seen)) return true
    return false
  }

  /**
   * ⛔ A filha que se continua tem de ser do tipo da chamada: na ponte, só a que ESTA conversa abriu naquele projeto (com o
   * `calledFrom` dela); fora da ponte, nunca a que veio de outro projeto. Devolve o motivo da recusa.
   */
  private bridgeChildIssue(
    parentId: string,
    child: IStoredConversation,
    sessionId: string,
    ref: string,
    cross: { projectId: string; agentId: string } | undefined,
  ): string | undefined {
    const called = child.metadata?.[CALLED_FROM] as Partial<ICalledFrom> | undefined
    if (!cross) return called ? `conversation ${sessionId} is a call into another project; continue it with to: ${this.refOf(child)}` : undefined
    if (
      child.metadata?.[DELEGATED_BY] !== parentId ||
      called?.conversationId !== parentId ||
      child.metadata?.[PROJECT_METADATA_KEY] !== cross.projectId ||
      child.agentId !== cross.agentId
    )
      return `conversation ${sessionId} is not a call of this conversation to ${ref}; a conversation of another project continues only from the conversation that opened it`
    return undefined
  }

  private runningNow(sessionId: string): boolean {
    try {
      return this.provider.describe(sessionId).status === 'running'
    } catch {
      return false
    }
  }

  /**
   * ⚖️ A MENSAGEM NA FILA DO DESTINO (ver `Interjection.Policy`): entra no turno que ele roda e a resposta é o texto que
   * o turno produz DEPOIS dela, até o fim. O turno acabou sem ela entrar (parou, ou ela chegou no último instante): vai
   * como um turno novo, como se o destino estivesse parado. Começou outro turno no meio: volta para a fila (até `attempts`).
   * Duas mensagens para o mesmo destino seguem a ordem da fila.
   */
  private async queued(
    parent: { id: string; agentId: string },
    request: IDelegationRequest,
    sessionId: string,
    own: { resumed: boolean } | undefined,
    text: string,
    attempts: number,
  ): Promise<TOutcome> {
    const live = this.live
    if (!live || attempts <= 0) return { ok: false, error: `conversation ${sessionId} stayed busy; try again later` }
    let entered = false
    let reply = ''
    let seen = 0
    let position: number | undefined
    let settle: (value: 'entered' | 'missed') => void = () => undefined
    const done = new Promise<'entered' | 'missed'>((resolve) => (settle = resolve))
    // Assina ANTES de pôr na fila: a entrada (e o fim) não escapam entre uma coisa e outra.
    const stop = live.subscribe(sessionId, (signal) => {
      if (signal.type === 'turn.finished') return settle(entered ? 'entered' : 'missed')
      if (signal.type !== 'turn.event') return
      const event = signal.event
      const payload = (event.payload ?? {}) as Record<string, unknown>
      if (!entered && event.type === 'message.injected') {
        seen += 1
        // A própria mensagem (o texto sai mascarado; na dúvida, a posição dela na fila).
        if (payload.text === text || (position !== undefined && seen >= position)) entered = true
        return
      }
      if (entered && event.type === 'text.delta') reply += String(payload.text ?? '')
    })
    try {
      try {
        position = this.provider.enqueue?.(sessionId, text)
      } catch (error: unknown) {
        // A fila está cheia: espera o turno acabar e tenta de novo.
        console.warn(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): ${error instanceof Error ? error.message : String(error)}`)
      }
      if (position === undefined) {
        // Não está mais rodando (ou a fila não coube): sem fila, é um turno normal.
        stop()
        if (!this.runningNow(sessionId)) return await this.afterQueue(parent, request, sessionId, own, text)
        await this.untilFinished(sessionId)
        return await this.queued(parent, request, sessionId, own, text, attempts - 1)
      }
      console.log(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): ocupado; mensagem na fila (posição ${position})`)
      const how = await done
      stop()
      if (how === 'entered') {
        console.log(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): respondeu à mensagem da fila`)
        return { ok: true, reply: this.shielded(request.agentId, sessionId, await this.concluded(parent, request, sessionId, reply)) }
      }
      if (this.runningNow(sessionId)) return await this.queued(parent, request, sessionId, own, text, attempts - 1)
      return await this.afterQueue(parent, request, sessionId, own, text)
    } finally {
      stop()
    }
  }

  /** A mensagem não entrou no turno que rodava: vira um turno novo, ou fica guardada enquanto o gateway drena (ver `paused`). */
  private async afterQueue(
    parent: { id: string; agentId: string },
    request: IDelegationRequest,
    sessionId: string,
    own: { resumed: boolean } | undefined,
    text: string,
  ): Promise<TOutcome> {
    if (!this.keep || !this.paused?.()) return this.exchange(parent, request, sessionId, own)
    // A conversa da pessoa não devolve a resposta a quem pediu depois de reiniciar: o agente manda de novo.
    if (own) return { ok: false, error: 'the gateway is restarting for an update and the message did not get in; send it again in a few minutes' }
    this.keep(sessionId, text)
    return { ok: true, reply: '(The gateway is restarting for an update. Your message is saved: it enters right after, and the reply arrives here. Do not send it again.)' }
  }

  /** As respostas que cada conversa ainda espera (pediu sem esperar, ou o destino estava ocupado). */
  private readonly awaited = new Map<string, number>()
  /** Quem aguarda a conversa não esperar mais nenhuma resposta (ver `concluded`). */
  private readonly followers = new Map<string, Set<() => void>>()

  /** Conta uma resposta que a conversa espera de `target`; devolve o que a tira da conta (uma vez só). */
  private hold(sessionId: string, target: string): () => void {
    this.awaited.set(sessionId, (this.awaited.get(sessionId) ?? 0) + 1)
    const unlink = this.link(sessionId, target)
    let done = false
    return () => {
      if (done) return
      done = true
      unlink()
      const left = (this.awaited.get(sessionId) ?? 1) - 1
      if (left > 0) return void this.awaited.set(sessionId, left)
      this.awaited.delete(sessionId)
      for (const wake of [...(this.followers.get(sessionId) ?? [])]) wake()
    }
  }

  /**
   * ⚖️ A CONCLUSÃO SOBE: o agente chamado terminou o turno ainda ESPERANDO a resposta de outro agente (falou com ele sem
   * esperar, ou ele estava ocupado). ⚠️ O texto desse turno é só um "pedi, aguardo": devolvido como resposta, quem chamou
   * nunca recebia a conclusão, que saía depois num turno que ninguém lia. Aqui a chamada continua aberta até o agente
   * chamado não esperar mais nada (cada resposta entrou e o turno que a leu acabou, ver `answerLater`); a resposta é o
   * texto do último turno dele.
   */
  private async concluded(parent: { agentId: string }, request: IDelegationRequest, sessionId: string, reply: string): Promise<string> {
    const live = this.live
    if (!live || !this.awaited.has(sessionId)) return reply
    console.log(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): terminou esperando outro agente; a chamada aguarda a conclusão`)
    let last = reply
    let text = ''
    const stop = live.subscribe(sessionId, (signal) => {
      if (signal.type === 'turn.started') text = ''
      else if (signal.type === 'turn.event' && signal.event.type === 'text.delta') text += String(((signal.event.payload ?? {}) as Record<string, unknown>).text ?? '')
      else if (signal.type === 'turn.finished') {
        if (text.trim()) last = text
        text = ''
      }
    })
    try {
      await new Promise<void>((resolve) => {
        const set = this.followers.get(sessionId) ?? new Set<() => void>()
        this.followers.set(sessionId, set)
        const wake = () => {
          set.delete(wake)
          if (!set.size && this.followers.get(sessionId) === set) this.followers.delete(sessionId)
          resolve()
        }
        set.add(wake)
        if (!this.awaited.has(sessionId)) wake()
      })
    } finally {
      stop()
    }
    return last
  }

  /** 🌉 A resposta que sai de outro projeto passa de novo pela máscara de segredos da conversa de destino. */
  private shielded(ref: string, sessionId: string, reply: string): string {
    return isCrossTarget(ref) && this.bridge ? this.bridge.mask(reply, sessionId) : reply
  }

  /** Espera o turno ao vivo da conversa acabar (ou ela já não rodar). */
  private untilFinished(sessionId: string): Promise<void> {
    return new Promise((resolve) => {
      if (!this.live || !this.runningNow(sessionId)) return resolve()
      const stop = this.live.subscribe(sessionId, (signal) => {
        if (signal.type !== 'turn.finished') return
        stop()
        resolve()
      })
    })
  }

  /** O turno na conversa de destino, até o fim: a resposta (ou a falha). A conversa que voltou aqui sai da memória depois. */
  private async exchange(parent: { id: string; agentId: string }, request: IDelegationRequest, sessionId: string, own: { resumed: boolean } | undefined): Promise<TOutcome> {
    let reply = ''
    let failure: string | undefined
    let loop: string | undefined
    const startedAt = Date.now()
    console.log(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}${own ? ', conversa da pessoa' : ''}): turno começou`)
    const text = own ? relayedMessage(parent.agentId, parent.id, request.message) : request.message
    try {
      for await (const event of this.sendMessage.execute(sessionId, { text })) {
        const payload = (event.payload ?? {}) as Record<string, unknown>
        if (event.type === 'text.delta') reply += String(payload.text ?? '')
        if (event.type === 'error') failure = String(payload.message ?? 'error')
        if (event.type === 'message.aborted') failure ??= 'the turn was interrupted'
        loop ??= loopStop(event)
      }
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error)
    }
    if (failure && reply) reply = cutReply(reply, failure, loop)
    if (!failure || reply) reply = await this.concluded(parent, request, sessionId, reply)
    const took = `${Math.round((Date.now() - startedAt) / 1000)} s`
    // A conversa da pessoa que já estava viva fica como estava (ela pode estar na tela); a que voltou aqui sai, como a filha.
    if (!own || own.resumed) this.release?.(sessionId)
    if (failure && !reply) {
      console.warn(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): falhou em ${took}: ${failure}`)
      return { ok: false, error: failure }
    }
    console.log(`[delegação] ${parent.agentId} → ${request.agentId} (${sessionId}): respondeu em ${took}`)
    return { ok: true, reply: this.shielded(request.agentId, sessionId, reply) }
  }

  /**
   * ⚖️ A RESPOSTA NÃO SE PERDE: se o turno da mãe já acabou quando a filha respondeu (a chamada da ferramenta caiu antes),
   * a resposta entra num turno NOVO da mãe — ela lê e continua, como numa conversa. Com a mãe rodando outro turno, entra
   * nele (a fila do turno). Antes, o agente-mãe só ficava sabendo pela tela.
   */
  private deliverIfLost(parentId: string, turnAtCall: number, agentId: string, childId: string, outcome: TOutcome): void {
    let status: string
    let turns: number
    try {
      ;({ status, turns } = this.provider.describe(parentId))
    } catch {
      return
    }
    // A mãe ainda está no turno que delegou: a resposta chega pela ferramenta, como sempre.
    if (status === 'running' && turns === turnAtCall) return
    void this.deliver(parentId, agentId, childId, outcome, 'late').catch(() => undefined)
  }

  /**
   * A resposta que chega como MENSAGEM na conversa que pediu: no turno que ela roda agora (a fila), ou num turno novo.
   * Devolve quando o turno que a leu acabou. ⛔ A fila do turno é apagada no fim dele: a mensagem que chegou no último
   * instante e não entrou vai num turno novo, em vez de sumir.
   *
   * ⚖️ A RESPOSTA NÃO SE PERDE (ver `LateReplyService`, com os números de antes):
   * - quem pediu é uma FILHA: o turno novo é dado aqui, como todo turno de filha. Antes ia pela porta da pessoa, que recusa
   *   conversa de delegação ("Session not found"), e a filha nunca lia a resposta que pediu;
   * - a conversa ficou ocupada entre a pergunta e o turno: tenta de novo, em vez de desistir na primeira;
   * - o que ainda assim não entrar (o gateway drenando para uma atualização) fica guardado.
   */
  private async deliver(parentId: string, agentId: string, childId: string, outcome: TOutcome, why: 'asked' | 'queued' | 'late'): Promise<void> {
    const when = { asked: 'that you requested without waiting', queued: 'to the message queued for it', late: 'that arrived after your turn ended' }[why]
    const text = outcome.ok
      ? `[Reply from ${agentId} (conversation ${childId}), ${when}: read it and continue where you left off.]\n\n${outcome.reply || '(no text)'}`
      : `[Conversation with ${agentId} (conversation ${childId}) failed, ${when}: ${outcome.error}. Decide: retry (talk with that conversation, to continue it), take another route, or tell the person.]`
    console.log(`[delegação] a resposta de ${agentId} (${childId}) entra como mensagem em ${parentId}`)
    for (let attempt = 1; ; attempt++) {
      if (this.runningNow(parentId) && (await this.intoRunningTurn(parentId, text))) return
      if (this.keep && this.paused?.()) {
        this.keep(parentId, text)
        console.log(`[delegação] a resposta de ${agentId} (${childId}) para ${parentId} fica guardada: o gateway está drenando`)
        return
      }
      try {
        if (!(await this.childTurn(parentId, text))) await this.late?.(parentId, text)
        // O turno novo pode avisar o fim ao vivo um instante depois de a chamada voltar: quem lê o texto dele espera isso.
        return await this.untilFinished(parentId)
      } catch (error: unknown) {
        if (error instanceof SessionBusyError && attempt < BUSY_ATTEMPTS) {
          await this.untilFinished(parentId)
          await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS))
          continue
        }
        const reason = error instanceof Error ? error.message : String(error)
        if (!this.keep) throw error
        this.keep(parentId, text)
        console.warn(`[delegação] a resposta de ${agentId} (${childId}) não entrou agora em ${parentId}, fica guardada: ${reason}`)
        return
      }
    }
  }

  /**
   * O turno novo de uma FILHA que recebe a resposta que pediu; `false` = a conversa não é filha. ⛔ Só o serviço chega aqui,
   * com a resposta que a própria filha esperava: a porta da pessoa segue fechada para conversa de delegação.
   */
  private async childTurn(sessionId: string, text: string): Promise<boolean> {
    let by: unknown
    let resumed = false
    try {
      by = this.provider.describe(sessionId).metadata?.[DELEGATED_BY]
    } catch {
      // Já saiu da memória: volta pelo histórico, como quando a mãe a continua (com a mãe errada, só diz quem é a certa).
      by = (await this.resumeChild?.(sessionId, ''))?.delegatedBy
      if (typeof by === 'string') resumed = (await this.resumeChild?.(sessionId, by)) !== undefined
    }
    if (typeof by !== 'string') return false
    for await (const event of this.sendMessage.execute(sessionId, { text })) void event
    if (resumed) this.release?.(sessionId)
    return true
  }

  /**
   * 📬 O texto GUARDADO para uma FILHA (ver `LateReplyService`) abre o turno dela, e o que ela concluir vai à mãe, que não o
   * espera mais em memória. Volta quando o turno COMEÇA (ele pode durar horas); `false` = a conversa não é filha.
   * ⛔ Antes a guardada ia sempre pela porta da pessoa, que recusa conversa de delegação: sumia depois das tentativas.
   */
  async kept(sessionId: string, text: string): Promise<boolean> {
    let child: { agentId: string; by: string; bridged: boolean } | undefined
    try {
      const live = this.provider.describe(sessionId)
      const by = live.metadata?.[DELEGATED_BY]
      if (typeof by === 'string') child = { agentId: live.agentId, by, bridged: Boolean(live.metadata?.[CALLED_FROM]) }
    } catch {
      const by = (await this.resumeChild?.(sessionId, ''))?.delegatedBy
      const back = typeof by === 'string' ? await this.resumeChild?.(sessionId, by) : undefined
      if (typeof by === 'string' && back) child = { agentId: back.agentId, by, bridged: Boolean(back.metadata?.[CALLED_FROM]) }
    }
    if (!child) return false
    const { agentId, by, bridged } = child
    return new Promise<boolean>((resolve, reject) => {
      const run = async () => {
        let reply = ''
        let failure: string | undefined
        let began = false
        let loop: string | undefined
        try {
          for await (const event of this.sendMessage.execute(sessionId, { text })) {
            began = true
            resolve(true)
            const payload = (event.payload ?? {}) as Record<string, unknown>
            if (event.type === 'text.delta') reply += String(payload.text ?? '')
            if (event.type === 'error') failure = String(payload.message ?? 'error')
            if (event.type === 'message.aborted') failure ??= 'the turn was interrupted'
            loop ??= loopStop(event)
          }
        } catch (error: unknown) {
          // Antes de começar: quem guardou tenta de novo. Depois, a falha é da filha, e a mãe fica sabendo.
          if (!began) return reject(error instanceof Error ? error : new Error(String(error)))
          failure = error instanceof Error ? error.message : String(error)
        }
        resolve(true)
        if (failure && reply) reply = cutReply(reply, failure, loop)
        reply = await this.concluded({ agentId: 'gateway' }, { agentId } as IDelegationRequest, sessionId, reply)
        // 🌉 A filha de outro projeto: a resposta passa de novo pela máscara dela (ver `shielded`).
        if (bridged && this.bridge) reply = this.bridge.mask(reply, sessionId)
        this.release?.(sessionId)
        await this.deliver(by, agentId, sessionId, failure && !reply ? { ok: false, error: failure } : { ok: true, reply }, 'late')
      }
      void run().catch((error: unknown) =>
        console.warn(`[delegação] a conclusão de ${agentId} (${sessionId}) não chegou a ${by}: ${error instanceof Error ? error.message : String(error)}`),
      )
    })
  }

  /** Põe a mensagem na fila do turno que roda e espera o fim dele; `false` = ela não entrou (não rodava mais, ou o turno acabou antes). */
  private async intoRunningTurn(sessionId: string, text: string): Promise<boolean> {
    const live = this.live
    if (!live) {
      try {
        return this.provider.enqueue?.(sessionId, text) !== undefined
      } catch {
        return false
      }
    }
    let entered = false
    let seen = 0
    let position: number | undefined
    let settle: (value: boolean) => void = () => undefined
    const done = new Promise<boolean>((resolve) => (settle = resolve))
    const stop = live.subscribe(sessionId, (signal) => {
      if (signal.type === 'turn.finished') return settle(entered)
      if (signal.type !== 'turn.event' || signal.event.type !== 'message.injected') return
      seen += 1
      if (((signal.event.payload ?? {}) as Record<string, unknown>).text === text || (position !== undefined && seen >= position)) entered = true
    })
    try {
      try {
        position = this.provider.enqueue?.(sessionId, text)
      } catch {
        position = undefined
      }
      if (position === undefined) return false
      return await done
    } finally {
      stop()
    }
  }
}
