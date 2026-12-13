import type { INextStepSuggester } from '@domain/ports/NextStepSuggester.Port'
import { SessionBusyError, UsageCapReachedError } from '@domain/errors/Domain.Error'
import { IAgentEvent, IUsage } from '@domain/models/AgentEvent.Model'
import { IStoredUsage } from '@domain/models/Conversation.Model'
import { base64Bytes, IFileAttachment, IMessageInput } from '@domain/models/MessageInput.Model'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { IConversationRepository } from '@domain/ports/ConversationRepository.Port'
import { ITurnClassifier } from '@domain/ports/TurnClassifier.Port'
import { ITurnLive } from '@domain/ports/TurnLive.Port'
import { aggregateTurn } from './Turn.Aggregator'
import { deltaEvent, StreamMask } from './Stream.Mask'

const TITLE_MAX = 60
/** O título que quem abre a conversa escolhe (`POST /sessions` ou renomear): mais folga que o tirado da pergunta. */
export const CHOSEN_TITLE_MAX = 120

/**
 * Normaliza o consumo para o formato gravado: os campos, mais o total.
 *
 * O total NÃO soma o cache: ele já está dentro de `inputTokens` (ver `IStoredUsage`).
 */
function usageOf(usage?: IUsage): IStoredUsage {
  const inputTokens = usage?.inputTokens ?? 0
  const outputTokens = usage?.outputTokens ?? 0
  const reasoningTokens = usage?.reasoningTokens ?? 0

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens + reasoningTokens,
    cacheReadTokens: usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
    ...(usage?.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
  }
}

/**
 * Descritivo dos anexos, para o registro.
 *
 * ⛔ SEM o `data`: o turno gravado é lido por quem monitora, e o conteúdo de um arquivo não precisa
 * morar no banco para provar que ele chegou. Nome, tipo e tamanho bastam — e é o que responde, depois,
 * "a imagem chegou ao agente?".
 */
function filesOf(input: IMessageInput): Array<{ name: string; mimeType: string; size: number }> | undefined {
  if (!input.files?.length) return undefined

  return input.files.map((file) => ({ name: file.name, mimeType: file.mimeType, size: base64Bytes(file.data ?? '') }))
}

/** Tempo do turno, medido pelos próprios eventos: até o último, e até o primeiro texto. */
function timingOf(startedAt: number, events: IAgentEvent[]): { durationMs?: number; firstTextMs?: number } {
  const last = events[events.length - 1]?.timestamp
  const firstText = events.find((event) => event.type === 'text.delta')?.timestamp

  return {
    durationMs: last ? Math.max(last.getTime() - startedAt, 0) : undefined,
    firstTextMs: firstText ? Math.max(firstText.getTime() - startedAt, 0) : undefined,
  }
}

/** Primeira linha da pergunta, cortada. Vazio vira `undefined` para não gravar título em branco. */
function titleFrom(text?: string): string | undefined {
  const first = (text ?? '').trim().split('\n')[0]?.trim()
  if (!first) return undefined

  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first
}

/** De quanto em quanto tempo o andamento do turno vai ao banco (ver `checkpoint`). */
const CHECKPOINT_MS = 20_000

export class SendMessageUseCase {
  constructor(
    private agentProvider: IAgentProvider,
    private conversations: IConversationRepository,
    /** Opcional: sem classificador, a conversa é gravada sem rótulo e nada mais muda. */
    private classifier?: ITurnClassifier,
    /** A máscara de segredos (ver `Secret.Mask`): vale para o que a tela recebe e para o que se grava. */
    private mask?: ITurnMask,
    /** O turno ao vivo (ver `Turn.Live`): quem abre a conversa o vê andando, venha da tela ou da API. */
    private live?: ITurnLive,
    /** O teto de uso do mês (ver `UsageCap.Service`): bateu, o turno não começa. */
    private cap?: IUsageCapGate,
    /** A sugestão de próximo passo (ver `INextStepSuggester`): só no turno que a pessoa mandou pela tela. */
    private suggester?: INextStepSuggester,
  ) {}

  /**
   * Repassa os eventos e, ao final, registra o turno.
   *
   * ⚖️ O REGISTRO MORA AQUI, e não no controller, porque é aqui que os dois caminhos de entrega se
   * encontram. O controller agrega o turno só na resposta JSON; a lane SSE não passa por
   * `aggregateTurn` nenhuma. Registrar lá gravaria exatamente as conversas que ninguém tem, e
   * perderia as de verdade.
   *
   * ⚠️ O `finally` é o ponto: cliente que fecha a aba encerra o gerador por fora (o `return()` do
   * iterador), e sem ele o turno interrompido não seria gravado — justamente o que alguém vai
   * querer investigar depois.
   */
  async *execute(sessionId: string, input: IMessageInput): AsyncIterable<IAgentEvent> {
    const events: IAgentEvent[] = []
    const startedAt = Date.now()

    // `input` sem o contexto é o que se REGISTRA; `sent` é o que vai ao modelo. Decidido antes do
    // primeiro evento: o provider soma o turno ao começar, e depois disso a sessão já não tem zero.
    const recorded: IMessageInput = { ...input }
    delete recorded.context
    const sent = this.withContext(sessionId, input)

    /**
     * O índice deste turno é o número de turnos ANTES dele, lido agora — antes de o provider
     * aceitar o turno. Lido depois, no `record()` assíncrono, ele dependia de a sessão ainda estar no
     * store (cancelada ou perdida virava 0) e de nenhum turno concorrente ter andado o contador.
     */
    const described = this.describeQuietly(sessionId)
    // ⛔ O TETO vem antes de tudo: nem o turno ao vivo nem o cabeçalho nascem para o que não vai rodar. Vale para todo
    // turno (tela, API, delegação, hook, agendamento): todos passam por aqui. O dono é o da conversa.
    // ⛔ A CONVERSA JÁ RESPONDE: recusa ANTES do turno ao vivo. Aberto e fechado, ele apagava o turno que roda de verdade
    // — a tela via a conversa parada e cada mensagem nova dava 409.
    if (described?.status === 'running') throw new SessionBusyError(sessionId)
    const project = described?.metadata?.project
    const refused = await this.cap?.refusal((described?.metadata?.owner as { id?: string } | undefined)?.id, typeof project === 'string' ? project : undefined)
    if (refused) throw new UsageCapReachedError(refused)
    const index = described?.turns
    const ticket = this.live?.start(sessionId, recorded.recordAs ?? recorded.text ?? '', described?.metadata)
    // O turno ao vivo acaba quando o turno está GRAVADO (a tela relê o histórico nesse aviso), antes do rótulo.
    const finished = () => (ticket !== undefined ? this.live?.finish(sessionId, ticket) : undefined)
    // ⚖️ O PRIMEIRO TURNO JÁ APARECE: o cabeçalho vai ao banco agora, não só no fim. Sem isso a conversa que roda pela
    // primeira vez — a delegada, sobretudo, que ninguém abriu na tela — não estava na lista nem no MCP até acabar.
    // ⚖️ E TODO TURNO SOBE A CONVERSA NA LISTA AO COMEÇAR (`updatedAt`), não só ao acabar: a ordem é a da última interação.
    // ⛔ E A MENSAGEM VAI AO BANCO JÁ (`startTurn`), depois do cabeçalho (o turno pertence à conversa): o processo que cai no
    // meio do turno não leva mais o pedido junto. Rodando, ela fica fora do histórico; na subida seguinte vira interrompida.
    await this.saveHeader(sessionId, index === 0 ? this.firstTitle(sessionId, recorded.recordAs ?? recorded.text) : undefined).catch(() => undefined)
    const opened = index === undefined ? undefined : await this.openTurn(sessionId, index, recorded).catch(() => undefined)

    let busy = false
    // O andamento vai ao banco de tempos em tempos, só quando mudou: a queda leva no máximo o último intervalo.
    let saved = 0
    const checkpoints =
      opened === undefined
        ? undefined
        : setInterval(() => {
            if (events.length === saved) return
            saved = events.length
            void this.checkpoint(sessionId, opened, recorded, events, startedAt).catch(() => undefined)
          }, CHECKPOINT_MS)
    checkpoints?.unref?.()
    // A mensagem que chega na fila deste turno (`enqueue`) pede gravação na hora.
    if (opened !== undefined)
      this.flushers.set(sessionId, () => {
        saved = events.length
        void this.checkpoint(sessionId, opened, recorded, events, startedAt).catch(() => undefined)
      })
    try {
      // ⛔ O texto e o raciocínio passam por uma janela (ver `StreamMask`): o segredo partido entre dois deltas não escapa.
      const stream = this.mask ? new StreamMask(this.mask, sessionId) : undefined
      const deliver = (shown: IAgentEvent) => {
        events.push(shown)
        this.live?.push(sessionId, shown)
        // ⛔ A mensagem da pessoa no meio do turno vai ao banco NA HORA, sem esperar o próximo checkpoint.
        if (shown.type === 'message.injected' && opened !== undefined) {
          // Entrou no turno: sai da fila (passa a vir dos eventos).
          const waiting = this.queued.get(sessionId)
          const at = waiting?.indexOf(shown.payload.text) ?? -1
          if (waiting && at >= 0) waiting.splice(at, 1)
          saved = events.length
          void this.checkpoint(sessionId, opened, recorded, events, startedAt).catch(() => undefined)
        }
        return shown
      }
      let last: IAgentEvent | undefined
      for await (const event of this.agentProvider.sendMessage(sessionId, sent)) {
        last = event
        if (stream && (event.type === 'text.delta' || event.type === 'reasoning.delta')) {
          // Trocou de tipo (raciocínio → texto): o que o outro segurava sai antes, para manter a ordem.
          for (const rest of stream.flush(event.type === 'text.delta' ? 'reasoning.delta' : 'text.delta')) yield deliver(deltaEvent(event, rest.kind, rest.text))
          const out = stream.push(event.type, event.payload.text)
          if (out) yield deliver(deltaEvent(event, event.type, out))
          continue
        }
        // Qualquer outro evento (ferramenta, fim, erro): o que a janela segurava sai primeiro.
        if (stream) for (const rest of stream.flush()) yield deliver(deltaEvent(event, rest.kind, rest.text))
        // ⛔ O que sai daqui (a tela, o histórico) já sai mascarado: o argumento e o resultado das ferramentas e o texto.
        yield deliver(this.mask ? maskEvent(event, this.mask, sessionId) : event)
      }
      if (stream && last) for (const rest of stream.flush()) yield deliver(deltaEvent(last, rest.kind, rest.text))
    } catch (error: unknown) {
      // Dois pedidos juntos passaram pela conferência acima: o segundo sai sem tocar no turno ao vivo do primeiro.
      busy = error instanceof SessionBusyError && !events.length
      throw error
    } finally {
      // `void`: gravação não segura a resposta de quem está lendo o stream, e o repositório já
      // engole o próprio erro — banco fora do ar não pode derrubar a conversa.
      if (checkpoints) clearInterval(checkpoints)
      this.flushers.delete(sessionId)
      this.queued.delete(sessionId)
      if (busy) {
        // Recusado, não perdido: quem mandou recebe o 409 e o pedido não entra no histórico.
        if (opened !== undefined) void this.conversations.dropTurn?.(sessionId, opened).catch(() => undefined)
        if (ticket !== undefined && this.live?.withdraw) this.live.withdraw(sessionId, ticket)
        else finished()
      } else if (index === undefined) finished()
      else
        void this.record(sessionId, index, recorded, events, startedAt, finished, opened)
          .catch(() => undefined)
          .finally(finished)
    }
  }

  /**
   * A mensagem para o turno que está rodando (ver `Interjection.Policy`): a posição na fila, ou nada quando a conversa não
   * está rodando (aí é um turno normal). Entra crua: o evento `message.injected` é que sai mascarado, como o resto.
   */
  enqueue(sessionId: string, text: string, files?: IFileAttachment[]): number | undefined {
    const position = this.agentProvider.enqueue?.(sessionId, text, files)
    // ⛔ Na fila ela ainda só existia na memória: vai ao banco agora, no turno aberto.
    if (position !== undefined) {
      this.queued.set(sessionId, [...(this.queued.get(sessionId) ?? []), text])
      this.flushers.get(sessionId)?.()
    }
    return position
  }

  /**
   * O contexto do sistema vai na PRIMEIRA mensagem só: dali em diante ele já está no histórico do
   * modelo, e repeti-lo pagaria os mesmos tokens a cada turno para dizer a mesma coisa.
   *
   * A exceção é a troca de provider (`session.handoff`): o modelo novo começa sem histórico, e o
   * contexto vai de novo, junto da transcrição. Fora dela, o contexto segue no campo `context`: o provider o põe
   * de volta quando o modelo recomeça NO MEIO do turno (compactação, cota esgotada) e o tira antes do adapter.
   *
   * ⚠️ Sessão que não se consegue descrever (saiu do store) conta como "já tem turno": na dúvida não
   * se injeta nada — o provider vai recusar a sessão de qualquer forma.
   */
  private withContext(sessionId: string, input: IMessageInput): IMessageInput {
    const { context, ...rest } = input
    if (!context) return rest

    const session = this.describeQuietly(sessionId)
    if (!session || (session.turns > 0 && !session.handoff)) return input

    return { ...rest, text: rest.text.trim() ? `${context}\n\n${rest.text}` : context }
  }

  /** O turno em andamento no banco, com o pedido e sem resposta (ver `startTurn`): o índice em que ficou. */
  private async openTurn(sessionId: string, index: number, input: IMessageInput): Promise<number | undefined> {
    if (!this.conversations.startTurn) return undefined
    const session = this.describeQuietly(sessionId)
    return this.conversations.startTurn({
      sessionId,
      index,
      at: new Date(),
      request: input.recordAs ?? input.text ?? '',
      files: filesOf(input),
      text: '',
      toolCalls: [],
      provider: session ? String(session.provider) : undefined,
      model: session?.model,
      effort: session?.reasoning,
    })
  }

  /** O que o turno andou até agora, no turno aberto. Com o estado do SDK, para a retomada depois de uma queda ter a memória dele. */
  private async checkpoint(sessionId: string, index: number, input: IMessageInput, events: IAgentEvent[], startedAt: number): Promise<void> {
    if (!this.conversations.checkpointTurn) return
    const turn = aggregateTurn(sessionId, [...events])
    const interjections = [...turn.interjections, ...(this.queued.get(sessionId) ?? []).map((text) => ({ at: turn.text.length, text }))]
    if (!events.length && !interjections.length) return
    const session = this.describeQuietly(sessionId)
    await this.conversations.checkpointTurn({
      sessionId,
      index,
      at: new Date(startedAt),
      request: input.recordAs ?? input.text ?? '',
      files: filesOf(input),
      text: this.mask ? this.mask.text(turn.text, sessionId) : turn.text,
      reasoning: (this.mask ? this.mask.text(turn.reasoning, sessionId) : turn.reasoning) || undefined,
      provider: session ? String(session.provider) : undefined,
      model: session?.model,
      effort: session?.reasoning,
      toolCalls: turn.toolCalls,
      usage: usageOf(turn.usage),
      warnings: turn.warnings?.length ? turn.warnings : undefined,
      // ⛔ A mensagem mandada com o turno rodando também vai ao banco no checkpoint: a queda não a leva. A que ainda espera na
      // fila (o agente não chegou ao próximo passo) entra junto, no ponto em que o texto está.
      ...(interjections.length ? { interjections } : {}),
    })
    const native = this.agentProvider.nativeSnapshot?.(sessionId)
    if (native) await this.conversations.saveNative?.(sessionId, native)
  }

  private async record(
    sessionId: string,
    index: number,
    input: IMessageInput,
    events: IAgentEvent[],
    startedAt: number,
    stored: () => void = () => undefined,
    opened?: number,
  ): Promise<void> {
    if (!events.length) {
      // ⛔ O turno aberto sem nenhum evento (cancelado antes de começar) não some: fica o pedido, como interrompido.
      if (opened !== undefined)
        await this.conversations.finishTurn?.({
          sessionId,
          index: opened,
          at: new Date(),
          request: input.recordAs ?? input.text ?? '',
          files: filesOf(input),
          text: '',
          toolCalls: [],
          aborted: true,
        })
      return
    }

    const turn = aggregateTurn(sessionId, events)
    // Um segredo partido entre dois pedaços do stream escapa da máscara por pedaço: o texto inteiro passa de novo.
    if (this.mask) {
      turn.text = this.mask.text(turn.text, sessionId)
      turn.reasoning = this.mask.text(turn.reasoning, sessionId)
    }
    const session = this.describeQuietly(sessionId)

    // Cabeçalho gravado a cada turno: é o que mantém `updatedAt` e o acumulado em dia, e cria a
    // conversa no banco mesmo quando ela nasceu antes de o banco estar de pé.
    /**
     * Título só no PRIMEIRO turno — depois `saveSession` o omite e o banco o preserva.
     *
     * Sai da pergunta que abriu a conversa porque é o que a pessoa reconhece numa lista. Deixá-lo
     * `undefined` obrigaria quem lista a abrir o primeiro turno de cada conversa só para ter um
     * rótulo — uma leitura por linha da lista.
     */
    const title = index === 0 ? this.firstTitle(sessionId, input.recordAs ?? input.text) : undefined
    if (index === 0) this.chosenTitles.delete(sessionId)
    if (await this.saveHeader(sessionId, title)) {
      // O estado do SDK (o id da sessão do CLI do Claude), para a retomada continuar com a memória dele. `null` limpa:
      // a conversa trocou para uma lane que não exporta.
      await this.conversations.saveNative?.(sessionId, this.agentProvider.nativeSnapshot?.(sessionId) ?? null)
    }

    const row = {
      sessionId,
      index: opened ?? index,
      at: new Date(),
      request: input.recordAs ?? input.text ?? '',
      files: filesOf(input),
      text: turn.text,
      reasoning: turn.reasoning || undefined,
      // O provider, o modelo e o nível em vigor NESTE turno: a sessão pode trocar entre um turno e outro.
      provider: session ? String(session.provider) : undefined,
      model: session?.model,
      effort: session?.reasoning,
      toolCalls: turn.toolCalls,
      usage: usageOf(turn.usage),
      ...timingOf(startedAt, events),
      warnings: turn.warnings?.length ? turn.warnings : undefined,
      ...(turn.interjections.length ? { interjections: turn.interjections } : {}),
      aborted: turn.aborted || undefined,
      error: turn.error,
    }
    // O turno aberto no envio fecha no mesmo índice; sem ele (banco sem `startTurn`), acrescenta como antes.
    let at: number | undefined
    if (opened !== undefined && this.conversations.finishTurn) {
      await this.conversations.finishTurn(row)
      at = opened
    } else at = await this.conversations.appendTurn(row)

    stored()
    // O rótulo e a sugestão vão para onde o turno FICOU: com o índice pedido ocupado, o banco o pôs no próximo.
    if (at !== undefined) await Promise.all([this.classify(sessionId, at, input, turn), this.suggestNext(sessionId, at, input, turn)])
  }

  /**
   * ⚖️ A SUGESTÃO DE PRÓXIMO PASSO, no turno JÁ GRAVADO e só no que a pessoa mandou pela tela (`suggestNext`): a frase vai para
   * o turno e para quem está com a conversa aberta. Turno interrompido, com erro ou sem texto não tem.
   * ⛔ NUNCA LANÇA (o mesmo motivo do `classify`): é conveniência, e o turno já está salvo.
   */
  private async suggestNext(sessionId: string, index: number, input: IMessageInput, turn: { text: string; aborted?: boolean; error?: string }): Promise<void> {
    if (!this.suggester || !input.suggestNext || turn.aborted || turn.error || !turn.text.trim()) return
    try {
      const suggestion = await this.suggester.suggest({ request: input.recordAs ?? input.text ?? '', answer: turn.text })
      if (!suggestion) return
      await this.conversations.suggestTurn?.(sessionId, index, suggestion)
      this.live?.suggest?.(sessionId, index, suggestion)
    } catch (error: unknown) {
      console.warn('[sugestão] o turno ficou sem sugestão:', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Rotula o turno JÁ GRAVADO.
   *
   * ⚖️ Nesta ordem, e não junto: classificar custa uma chamada a um modelo, e o registro do que
   * aconteceu não pode ficar refém dela. Se o classificador cair, demorar ou ficar caro, a conversa
   * já está salva; o rótulo é que não existe.
   *
   * ⛔ NUNCA LANÇA. O contrato do classificador já é não lançar; o `try` aqui é para o dia em que uma
   * implementação não o cumprir — `record` roda solto (`void`), e uma rejeição não tratada derrubaria
   * o processo por causa de uma observação.
   */
  private async classify(sessionId: string, index: number, input: IMessageInput, turn: { text: string; toolCalls: Array<{ tool: string }> }): Promise<void> {
    if (!this.classifier) return

    try {
      const classification = await this.classifier.classify({
        request: input.text ?? '',
        answer: turn.text,
        tools: turn.toolCalls.map((call) => call.tool),
      })

      if (classification) await this.conversations.classifyTurn(sessionId, index, classification)
    } catch (error: unknown) {
      console.warn('[classifier] o turno ficou sem rótulo:', error instanceof Error ? error.message : error)
    }
  }

  /**
   * O cabeçalho da sessão, ou nada.
   *
   * ⚠️ Silencioso de propósito: `describe` lança quando a sessão já saiu do store (foi cancelada,
   * ou o processo a perdeu). O turno ainda merece ser gravado — sem cabeçalho, mas gravado.
   */
  /**
   * Grava o cabeçalho da conversa (o upsert do banco preserva o título e o `created_at` já gravados).
   *
   * ⚖️ Público para quem abre uma conversa que precisa existir no banco ANTES do primeiro turno: a do construtor em modo
   * importação, cujas marcas a tela lê da lista para mostrar o "Começar". Devolve se a sessão ainda estava no store.
   */
  async saveHeader(sessionId: string, title?: string): Promise<boolean> {
    const session = this.describeQuietly(sessionId)
    if (!session) return false

    await this.conversations.saveSession({
      id: session.id,
      agentId: session.agentId,
      provider: String(session.provider),
      mode: String(session.mode),
      model: session.model,
      title,
      createdAt: session.createdAt,
      updatedAt: new Date(),
      turns: session.turns,
      // Zero em vez de ausente: campo que chega `undefined` vira `null` no banco, e `null` em
      // contador é o que quebra qualquer conta feita em cima dele depois.
      usage: usageOf(session.usage),
      usageByModel: session.usageByModel ? Object.fromEntries(Object.entries(session.usageByModel).map(([model, usage]) => [model, usageOf(usage)])) : undefined,
      metadata: session.metadata,
    })
    return true
  }

  /**
   * ⚖️ O TÍTULO ESCOLHIDO antes do primeiro turno (`POST /sessions` com `title`, ou renomear a conversa que ainda não tem
   * turno): a conversa só chega ao banco no primeiro turno, então ele espera aqui — e vence o tirado da pergunta.
   */
  chooseTitle(sessionId: string, title: string): void {
    this.chosenTitles.set(sessionId, title.trim().slice(0, CHOSEN_TITLE_MAX))
  }

  private readonly chosenTitles = new Map<string, string>()
  /** As mensagens na fila de cada turno que roda, ainda não entregues ao agente (ver `enqueue`). */
  private readonly queued = new Map<string, string[]>()
  /** Grava o andamento do turno que roda, na hora (ver `enqueue`). */
  private readonly flushers = new Map<string, () => void>()

  private firstTitle(sessionId: string, text?: string): string | undefined {
    return this.chosenTitles.get(sessionId) ?? titleFrom(text)
  }

  private describeQuietly(sessionId: string) {
    try {
      return this.agentProvider.describe(sessionId)
    } catch {
      return undefined
    }
  }
}

/** Quem confere o teto de uso antes do turno (ver `UsageCap.Service`). */
export interface IUsageCapGate {
  refusal(ownerId?: string, projectId?: string): Promise<string | undefined>
}

/** Quem mascara o turno (ver `Secret.Masker`). */
export interface ITurnMask {
  text(text: string, sessionId?: string): string
  /** Os valores secretos conhecidos da conversa: o fim do stream que pode ser o começo de um deles fica retido (ver `StreamMask`). */
  knownValues?(sessionId?: string): string[]
  deep<T>(value: T, sessionId?: string): T
}

function maskEvent(event: IAgentEvent, mask: ITurnMask, sessionId: string): IAgentEvent {
  switch (event.type) {
    case 'text.delta':
    case 'reasoning.delta':
    case 'message.injected':
      return { ...event, payload: { ...event.payload, text: mask.text(event.payload.text, sessionId) } }
    case 'tool.started':
    case 'tool.result':
    case 'tool.error':
      return { ...event, payload: mask.deep(event.payload, sessionId) } as IAgentEvent
    // ⛔ O texto do erro e do aviso vem de fora (o provedor devolve a chave recusada, a URL com o token): vai ao
    // histórico, à resposta e ao aviso externo como o resto.
    case 'warning':
    case 'error':
      return { ...event, payload: { ...event.payload, message: mask.text(event.payload.message, sessionId) } }
    default:
      return event
  }
}
