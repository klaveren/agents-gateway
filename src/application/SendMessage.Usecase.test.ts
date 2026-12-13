import assert from 'node:assert'
import { describe, it } from 'node:test'
import { SessionBusyError } from '@domain/errors/Domain.Error'
import { EMode } from '@domain/enums/EMode.Enum'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { IAgentProvider } from '@domain/ports/AgentProvider.Port'
import { IConversationSession, IConversationTurn } from '@domain/models/Conversation.Model'
import { ISession } from '@domain/models/Session.Model'
import { TClassification } from '@domain/models/Classification.Model'
import { ITurnClassifier } from '@domain/ports/TurnClassifier.Port'
import { NullConversationRepository } from '@infra/persistence/Null.ConversationRepository'
import { TurnLive } from '@infra/events/Turn.Live'
import { TConversationEvent } from '@domain/ports/ConversationEvents.Port'
import { TLiveTurnSignal } from '@domain/ports/TurnLive.Port'
import { SendMessageUseCase } from './SendMessage.Usecase'

/** Repositório que só anota o que recebeu, e avisa quando a gravação terminou. */
class RecordingRepository extends NullConversationRepository {
  readonly turns: IConversationTurn[] = []
  readonly sessions: IConversationSession[] = []
  private resolve?: () => void

  /** A gravação é disparada com `void` no `finally`; sem isto o teste assertaria antes dela. */
  recorded(): Promise<void> {
    return new Promise((resolve) => {
      this.resolve = resolve
    })
  }

  readonly natives: unknown[] = []

  async saveSession(session: IConversationSession): Promise<void> {
    this.sessions.push(session)
  }

  async saveNative(_sessionId: string, snapshot: unknown): Promise<void> {
    this.natives.push(snapshot)
  }

  async appendTurn(turn: IConversationTurn): Promise<number | undefined> {
    this.turns.push(turn)
    this.resolve?.()
    return turn.index
  }
}

const session = (over: Partial<ISession> = {}): ISession =>
  ({
    id: 's',
    agentId: 'pesquisa-teste',
    provider: EProvider.OPENAI,
    mode: EMode.CHAT,
    model: 'model-x',
    turns: 1,
    usage: { inputTokens: 8, outputTokens: 16, reasoningTokens: 4 },
    createdAt: new Date(),
    ...over,
  }) as ISession

const stubProvider = (overrides: Partial<IAgentProvider> = {}): IAgentProvider => ({
  createSession: async () => ({ id: 's', provider: EProvider.OPENAI, mode: EMode.CHAT, createdAt: new Date() }),
  sendMessage: async function* () {},
  cancel: async () => {},
  dispose: async () => {},
  describe: () => ({}) as ISession,
  reconfigure: () => {
    throw new Error('not used')
  },
  list: () => [],
  ...overrides,
})

describe('SendMessageUseCase', () => {
  it('⛔ o teto de uso alcançado recusa ANTES do turno: o provider não roda e nada é gravado; o dono é o da conversa', async () => {
    const repository = new RecordingRepository()
    let ran = false
    const asked: Array<string | undefined> = []
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ metadata: { owner: { id: 'ana' } } }),
        sendMessage: async function* (sessionId) {
          ran = true
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
      undefined,
      undefined,
      undefined,
      { refusal: async (ownerId) => (asked.push(ownerId), 'Você atingiu o teto de uso do mês (US$ 10).') },
    )
    await assert.rejects(
      async () => {
        for await (const _event of usecase.execute('s', { text: 'oi' })) void _event
      },
      { name: 'UsageCapReachedError', message: /teto de uso do mês/ },
    )
    assert.strictEqual(ran, false)
    assert.deepStrictEqual(asked, ['ana'])
    assert.strictEqual(repository.sessions.length + repository.turns.length, 0)
  })

  it('⛔ com a máscara, o que a tela recebe e o que se grava saem mascarados (inclusive o segredo partido entre pedaços)', async () => {
    const repository = new RecordingRepository()
    const mask = {
      text: (text: string) => text.split('segredo-xyz-123').join('[segredo:x]'),
      deep: <T>(value: T) => JSON.parse(JSON.stringify(value).split('segredo-xyz-123').join('[segredo:x]')) as T,
    }
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        sendMessage: async function* (sessionId) {
          yield { type: 'tool.started', sessionId, payload: { tool: 'run_bash', args: { command: 'echo segredo-xyz-123' } }, timestamp: new Date() }
          yield { type: 'tool.result', sessionId, payload: { tool: 'run_bash', result: 'segredo-xyz-123' }, timestamp: new Date() }
          yield { type: 'text.delta', sessionId, payload: { text: 'o valor é segredo-' }, timestamp: new Date() }
          yield { type: 'text.delta', sessionId, payload: { text: 'xyz-123' }, timestamp: new Date() }
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
      undefined,
      mask,
    )
    const recorded = repository.recorded()
    const events = []
    for await (const event of usecase.execute('s', { text: 'oi' })) events.push(event)
    await recorded
    assert.ok(!JSON.stringify(events.slice(0, 2)).includes('segredo-xyz-123'))
    assert.strictEqual(repository.turns[0].text, 'o valor é [segredo:x]')
    assert.ok(!JSON.stringify(repository.turns[0].toolCalls).includes('segredo-xyz-123'))
  })

  it('⛔ o aviso e o erro do turno também saem mascarados: o provedor devolve a chave recusada no texto do erro', async () => {
    const repository = new RecordingRepository()
    const mask = { text: (text: string) => text.split('segredo-xyz-123').join('[segredo:x]'), deep: <T>(value: T) => value }
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        sendMessage: async function* (sessionId) {
          yield { type: 'warning', sessionId, payload: { message: 'tentando de novo com segredo-xyz-123' }, timestamp: new Date() }
          yield { type: 'error', sessionId, payload: { message: 'Incorrect API key provided: segredo-xyz-123', kind: 'auth' }, timestamp: new Date() }
        },
      }),
      repository,
      undefined,
      mask,
    )
    const recorded = repository.recorded()
    const events = []
    for await (const event of usecase.execute('s', { text: 'oi' })) events.push(event)
    await recorded
    assert.ok(!JSON.stringify(events).includes('segredo-xyz-123'))
    assert.deepStrictEqual(events[1].payload, { message: 'Incorrect API key provided: [segredo:x]', kind: 'auth' })
    assert.ok(!JSON.stringify(repository.turns[0]).includes('segredo-xyz-123'))
    assert.strictEqual(repository.turns[0].error, 'Incorrect API key provided: [segredo:x]')
  })

  it('o turno ao vivo: quem assina vê o começo, os eventos já mascarados e o fim só depois de gravado', async () => {
    const repository = new RecordingRepository()
    const inbox: TConversationEvent[] = []
    const live = new TurnLive({ publish: (event) => inbox.push(event), subscribe: () => () => undefined })
    const signals: Array<TLiveTurnSignal & { storedTurns: number }> = []
    live.subscribe('s', (signal) => signals.push({ ...signal, storedTurns: repository.turns.length }))
    let middle: ReturnType<TurnLive['snapshot']>
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ metadata: { owner: { id: 'u1' } } }),
        sendMessage: async function* (sessionId) {
          yield { type: 'text.delta', sessionId, payload: { text: 'olá, ' }, timestamp: new Date() }
          yield { type: 'text.delta', sessionId, payload: { text: 'chave-abc' }, timestamp: new Date() }
          middle = live.snapshot('s')
          yield { type: 'tool.started', sessionId, payload: { tool: 'run_bash', args: { command: 'ls' } }, timestamp: new Date() }
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
      undefined,
      { text: (text: string) => text.replace('chave-abc', '[segredo:k]'), deep: <T>(value: T) => value },
      live,
    )
    for await (const _ of usecase.execute('s', { text: 'oi' })) void _
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.deepStrictEqual(
      signals.map((signal) => signal.type),
      ['turn.started', 'turn.event', 'turn.event', 'turn.event', 'turn.event', 'turn.finished'],
    )
    assert.strictEqual(signals[0].type === 'turn.started' && signals[0].turn.request, 'oi')
    assert.ok(!JSON.stringify(signals).includes('chave-abc'))
    // ⛔ A última palavra fica retida (um segredo pode estar partido entre os pedaços): o retrato do meio ainda não a tem, e ela
    // sai inteira e mascarada antes da ferramenta.
    assert.deepStrictEqual(
      middle?.events.map((event) => [event.type, event.payload]),
      [['text.delta', { text: 'olá, ' }]],
    )
    assert.strictEqual(signals[signals.length - 1].storedTurns, 1)
    assert.strictEqual(live.snapshot('s'), undefined)
    assert.deepStrictEqual(
      inbox.map((event) => [event.type, 'metadata' in event ? event.metadata : undefined]),
      [
        ['conversation.running', { owner: { id: 'u1' } }],
        ['conversation.idle', { owner: { id: 'u1' } }],
      ],
    )
    // O aviso de início leva a hora: é com ela que a lista sobe a conversa antes de a resposta acabar.
    assert.ok(inbox[0].type === 'conversation.running' && inbox[0].at instanceof Date)
  })

  it('o fim atrasado de um turno não encerra o seguinte', () => {
    const live = new TurnLive()
    const first = live.start('s', 'um')
    live.start('s', 'dois')
    live.finish('s', first)
    assert.strictEqual(live.snapshot('s')?.request, 'dois')
    assert.deepStrictEqual(
      live.running().map((turn) => [turn.sessionId, turn.startedAt instanceof Date]),
      [['s', true]],
    )
  })

  it('⛔ a conversa já respondendo: a mensagem nova é recusada sem apagar o turno ao vivo que roda', async () => {
    const live = new TurnLive()
    const running = live.start('s', 'o turno de verdade')
    let reached = false
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ status: 'running' }),
        // eslint-disable-next-line require-yield
        sendMessage: async function* () {
          reached = true
        },
      }),
      new RecordingRepository(),
      undefined,
      undefined,
      live,
    )
    await assert.rejects(async () => {
      for await (const _ of usecase.execute('s', { text: 'outra' })) void _
    }, SessionBusyError)
    assert.strictEqual(reached, false)
    assert.strictEqual(live.snapshot('s')?.request, 'o turno de verdade')
    live.finish('s', running)
    assert.strictEqual(live.snapshot('s'), undefined)
  })

  it('⛔ dois pedidos juntos: o recusado pelo provedor sai e o turno ao vivo do primeiro volta', async () => {
    const live = new TurnLive()
    live.start('s', 'o turno de verdade')
    const signals: TLiveTurnSignal[] = []
    live.subscribe('s', (signal) => signals.push(signal))
    const repository = new RecordingRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        // eslint-disable-next-line require-yield
        sendMessage: async function* (sessionId) {
          throw new SessionBusyError(sessionId)
        },
      }),
      repository,
      undefined,
      undefined,
      live,
    )
    await assert.rejects(async () => {
      for await (const _ of usecase.execute('s', { text: 'outra' })) void _
    }, SessionBusyError)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.strictEqual(live.snapshot('s')?.request, 'o turno de verdade')
    assert.deepStrictEqual(
      signals.map((signal) => (signal.type === 'turn.started' ? `${signal.type}:${signal.turn.request}` : signal.type)),
      ['turn.started:outra', 'turn.started:o turno de verdade'],
    )
    assert.strictEqual(repository.turns.length, 0)
  })

  it('o turno recusado sem outro antes dele sai como fim', () => {
    const live = new TurnLive()
    const ticket = live.start('s', 'sozinho')
    live.withdraw('s', ticket)
    assert.strictEqual(live.snapshot('s'), undefined)
  })

  it('passes the stream through in order, keyed only by session id', async () => {
    let seenSessionId: string | undefined

    const usecase = new SendMessageUseCase(
      stubProvider({
        sendMessage: async function* (sessionId) {
          seenSessionId = sessionId
          yield { type: 'message.started', sessionId, timestamp: new Date() }
          yield { type: 'text.delta', sessionId, payload: { text: 'Hello' }, timestamp: new Date() }
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      new NullConversationRepository(),
    )

    const events = []
    for await (const event of usecase.execute('sess-1', { text: 'Hi' })) events.push(event)

    assert.strictEqual(seenSessionId, 'sess-1')
    assert.strictEqual(events.length, 3)
    assert.strictEqual(events[0].type, 'message.started')
    assert.strictEqual(events[1].type, 'text.delta')
    assert.strictEqual(events[1].payload.text, 'Hello')
    assert.strictEqual(events[2].type, 'message.completed')
  })

  it('records the turn with the three token fields kept apart, plus their total', async () => {
    // ⚠️ Os três SEPARADOS. Guardar o raciocínio dentro da saída daria o total certo e apagaria a
    // informação que interessa: quanto do gasto foi o modelo pensando.
    const repository = new RecordingRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* () {
          yield { type: 'usage' as const, sessionId: 's', timestamp: new Date(), payload: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5 } }
        },
      }),
      repository,
    )

    const done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'quanto custou?' })) void _event
    await done

    assert.deepStrictEqual(repository.turns[0].usage, { inputTokens: 100, outputTokens: 20, reasoningTokens: 5, totalTokens: 125, cacheReadTokens: 0, cacheWriteTokens: 0 })
    assert.strictEqual(repository.turns[0].request, 'quanto custou?')
  })

  it('guarda o estado do SDK da sessão depois do turno (para a retomada); sem estado, limpa', async () => {
    const repository = new RecordingRepository()
    let snapshot: unknown = { protocol: 'claude', mode: 'agent', data: { sdkSessionId: 'abc' } }
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        nativeSnapshot: () => snapshot as never,
        sendMessage: async function* () {
          yield { type: 'message.completed' as const, sessionId: 's', timestamp: new Date() }
        },
      }),
      repository,
    )
    let done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'oi' })) void _event
    await done
    snapshot = null
    done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'de novo' })) void _event
    await done
    assert.deepStrictEqual(repository.natives, [{ protocol: 'claude', mode: 'agent', data: { sdkSessionId: 'abc' } }, null])
  })

  it('records how long the turn took and the cache apart from the input', async () => {
    const repository = new RecordingRepository()
    const at = (ms: number) => new Date(Date.now() + ms)
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* (sessionId) {
          yield { type: 'message.started' as const, sessionId, timestamp: at(0) }
          yield { type: 'text.delta' as const, sessionId, payload: { text: 'Oi' }, timestamp: at(400) }
          yield { type: 'usage' as const, sessionId, payload: { inputTokens: 1000, cacheReadTokens: 700, outputTokens: 20 }, timestamp: at(900) }
          yield { type: 'message.completed' as const, sessionId, timestamp: at(1000) }
        },
      }),
      repository,
    )

    const done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'Oi' })) void _event
    await done

    const turn = repository.turns[0]
    assert.ok(turn.firstTextMs !== undefined && turn.durationMs !== undefined)
    assert.ok(turn.firstTextMs >= 400 && turn.firstTextMs < turn.durationMs)
    assert.ok(turn.durationMs >= 1000 && turn.durationMs < 1500)
    // O cache é parcela da entrada: o total não muda, e as parcelas aparecem — zero quando não vêm.
    assert.deepStrictEqual(turn.usage, { inputTokens: 1000, outputTokens: 20, reasoningTokens: 0, totalTokens: 1020, cacheReadTokens: 700, cacheWriteTokens: 0 })
  })

  it('records what was attached — name, type and size, never the content', async () => {
    const repository = new RecordingRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* (sessionId) {
          yield { type: 'text.delta' as const, sessionId, payload: { text: 'Li o arquivo' }, timestamp: new Date() }
        },
      }),
      repository,
    )

    // Tamanhos com e sem padding no base64: 11 bytes (`=`), 10 (`==`) e 12 (sem padding).
    const files = ['hello world', 'hello worl', 'hello world!'].map((content, i) => ({ name: `f${i}.txt`, mimeType: 'text/plain', data: Buffer.from(content).toString('base64') }))

    const done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'segue', files })) void _event
    await done

    assert.deepStrictEqual(repository.turns[0].files, [
      { name: 'f0.txt', mimeType: 'text/plain', size: 11 },
      { name: 'f1.txt', mimeType: 'text/plain', size: 10 },
      { name: 'f2.txt', mimeType: 'text/plain', size: 12 },
    ])
    assert.ok(
      files.every((file) => !JSON.stringify(repository.turns[0]).includes(file.data)),
      'o base64 não pode ir para o registro',
    )
  })

  it('records no files field when nothing was attached', async () => {
    const repository = new RecordingRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* (sessionId) {
          yield { type: 'text.delta' as const, sessionId, payload: { text: 'Oi' }, timestamp: new Date() }
        },
      }),
      repository,
    )

    const done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'oi' })) void _event
    await done

    assert.strictEqual(repository.turns[0].files, undefined)
  })

  it('records the turn even when the reader walks away mid-stream', async () => {
    // ⚠️ É o `finally` fazendo efeito: fechar a aba encerra o gerador por fora, e o turno
    // interrompido é justamente o que alguém vai querer investigar depois.
    const repository = new RecordingRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* () {
          yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'come' } }
          yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ço' } }
        },
      }),
      repository,
    )

    const done = repository.recorded()
    // O `break` no primeiro evento é o teste: quem lê some no meio, e o turno tem que ficar.
    for await (const first of usecase.execute('s', { text: 'oi' })) {
      assert.strictEqual(first.type, 'text.delta')
      break
    }
    await done

    assert.strictEqual(repository.turns.length, 1)
    assert.strictEqual(repository.turns[0].text, 'come')
  })

  it('titles the conversation from the first question, and only that once', async () => {
    const repository = new RecordingRepository()
    const build = (turns: number) =>
      new SendMessageUseCase(
        stubProvider({
          describe: () => session({ turns }),
          reconfigure: () => {
            throw new Error('not used')
          },
          sendMessage: async function* () {
            yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ok' } }
          },
        }),
        repository,
      )

    let done = repository.recorded()
    for await (const _event of build(0).execute('s', { text: 'primeira pergunta' })) void _event
    await done

    done = repository.recorded()
    for await (const _event of build(1).execute('s', { text: 'segunda pergunta' })) void _event
    await done

    // Todo turno grava o cabeçalho ao COMEÇAR (a conversa sobe na lista na hora) e de novo ao acabar; o título é do primeiro.
    assert.deepStrictEqual(
      repository.sessions.map((item) => item.title),
      ['primeira pergunta', 'primeira pergunta', undefined, undefined],
    )
  })

  it('⚖️ o título escolhido antes do primeiro turno vence o tirado da pergunta, e vale só uma vez', async () => {
    const repository = new RecordingRepository()
    const build = (turns: number) =>
      new SendMessageUseCase(
        stubProvider({
          describe: () => session({ turns }),
          sendMessage: async function* () {
            yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ok' } }
          },
        }),
        repository,
      )
    const useCase = build(0)
    useCase.chooseTitle('s', '  Relatório de vendas  ')
    let done = repository.recorded()
    for await (const _event of useCase.execute('s', { text: 'primeira pergunta' })) void _event
    await done
    assert.deepStrictEqual(
      repository.sessions.map((item) => item.title),
      ['Relatório de vendas', 'Relatório de vendas'],
    )
    // Consumido: outra conversa (ou o mesmo id de novo) volta à regra de sempre.
    done = repository.recorded()
    for await (const _event of useCase.execute('s', { text: 'outra pergunta' })) void _event
    await done
    assert.strictEqual(repository.sessions.at(-1)?.title, 'outra pergunta')
  })

  it('grava o cabeçalho antes do primeiro turno (a conversa do importador), com as marcas e sem título; sessão fora do store não grava', async () => {
    const repository = new RecordingRepository()
    const metadata = { builder: 'knowledge', import: { job: 'j', keys: ['knowledge:a'] } }
    const useCase = new SendMessageUseCase(stubProvider({ describe: () => session({ turns: 0, metadata }) }), repository)

    assert.strictEqual(await useCase.saveHeader('s'), true)
    assert.strictEqual(repository.sessions.length, 1)
    assert.deepStrictEqual(repository.sessions[0].metadata, metadata)
    assert.strictEqual(repository.sessions[0].title, undefined)
    assert.strictEqual(repository.sessions[0].turns, 0)

    const gone = new SendMessageUseCase(
      stubProvider({
        describe: () => {
          throw new Error('Session not found')
        },
      }),
      repository,
    )
    assert.strictEqual(await gone.saveHeader('s'), false)
    assert.strictEqual(repository.sessions.length, 1)
  })

  it('takes the turn index before the provider accepts the turn, so a lost session cannot rewind it', async () => {
    const repository = new RecordingRepository()
    let describable = true
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => {
          if (!describable) throw new Error('Session not found')
          return session({ turns: 3 })
        },
        sendMessage: async function* () {
          // A sessão sai do store no meio do turno (cancelada, ou o processo a perdeu).
          describable = false
          yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ok' } }
        },
      }),
      repository,
    )

    const done = repository.recorded()
    for await (const _event of usecase.execute('s', { text: 'quarta' })) void _event
    await done

    // Antes, sem sessão para descrever, o índice virava 0 e o turno apagava o primeiro.
    assert.strictEqual(repository.turns[0].index, 3)
  })

  describe('contexto da primeira mensagem', () => {
    const CONTEXT = '[contexto do sistema]'

    /** Provider que anota o texto recebido e conta turnos como o real: o turno soma ao começar. */
    const counting = (sent: string[], turns = { n: 0 }) =>
      stubProvider({
        describe: () => session({ turns: turns.n }),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* (_id, input) {
          turns.n += 1
          sent.push(input.text)
          yield { type: 'text.delta' as const, sessionId: 's', timestamp: new Date(), payload: { text: 'ok' } }
        },
      })

    it('goes before the text on the first message only', async () => {
      const sent: string[] = []
      const usecase = new SendMessageUseCase(counting(sent), new NullConversationRepository())

      for await (const _ of usecase.execute('s', { text: 'Quantos pedidos?', context: CONTEXT })) void _
      for await (const _ of usecase.execute('s', { text: 'E clientes?', context: CONTEXT })) void _

      assert.deepStrictEqual(sent, [`${CONTEXT}\n\nQuantos pedidos?`, 'E clientes?'])
    })

    it('never reaches the adapter as a field, and is not recorded in the turn or the title', async () => {
      const repository = new RecordingRepository()
      const seen: Array<Record<string, unknown>> = []
      const turns = { n: 0 }
      const provider = counting([], turns)
      const usecase = new SendMessageUseCase({ ...provider, sendMessage: (id, input) => (seen.push({ ...input }), provider.sendMessage(id, input)) }, repository)

      const done = repository.recorded()
      for await (const _ of usecase.execute('s', { text: 'Quantos pedidos?', context: CONTEXT })) void _
      await done

      assert.strictEqual('context' in seen[0], false)
      assert.strictEqual(repository.turns[0].request, 'Quantos pedidos?')
      assert.strictEqual(repository.sessions[0].title, 'Quantos pedidos?')
    })

    it('an attachment with no text still carries the context', async () => {
      const sent: string[] = []
      const usecase = new SendMessageUseCase(counting(sent), new NullConversationRepository())

      for await (const _ of usecase.execute('s', { text: '', files: [{ name: 'a.png', mimeType: 'image/png', data: 'AA==' }], context: CONTEXT })) void _

      assert.deepStrictEqual(sent, [CONTEXT])
    })

    it('no context, no change', async () => {
      const sent: string[] = []
      const usecase = new SendMessageUseCase(counting(sent), new NullConversationRepository())

      for await (const _ of usecase.execute('s', { text: 'oi' })) void _

      assert.deepStrictEqual(sent, ['oi'])
    })
  })

  describe('classification', () => {
    /** Repositório que também anota os rótulos, e avisa quando um chegou. */
    class LabelingRepository extends RecordingRepository {
      readonly labels: Array<{ sessionId: string; index: number; classification: TClassification }> = []
      private labeled?: () => void

      whenLabeled(): Promise<void> {
        return new Promise((resolve) => {
          this.labeled = resolve
        })
      }

      async classifyTurn(sessionId: string, index: number, classification: TClassification): Promise<void> {
        this.labels.push({ sessionId, index, classification })
        this.labeled?.()
      }
    }

    const talking = () =>
      stubProvider({
        describe: () => session({ turns: 3 }),
        reconfigure: () => {
          throw new Error('not used')
        },
        sendMessage: async function* (sessionId) {
          yield { type: 'text.delta' as const, sessionId, payload: { text: 'resposta' }, timestamp: new Date() }
          yield { type: 'tool.started' as const, sessionId, payload: { tool: 'orders_search', args: {} }, timestamp: new Date() }
        },
      })

    const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

    it('labels the turn after saving it, with the request, the answer and the tool names', async () => {
      const repository = new LabelingRepository()
      const order: string[] = []
      const appended = repository.appendTurn.bind(repository)
      repository.appendTurn = async (turn) => {
        const stored = await appended(turn)
        order.push('saved')
        return stored
      }
      let seen: unknown
      const classifier: ITurnClassifier = {
        classify: async (input) => {
          order.push('classified')
          seen = input
          return 'blue'
        },
      }

      const labeled = repository.whenLabeled()
      for await (const _ of new SendMessageUseCase(talking(), repository, classifier).execute('s', { text: 'minha pergunta' })) void _
      await labeled

      assert.deepStrictEqual(order, ['saved', 'classified'])
      assert.deepStrictEqual(seen, { request: 'minha pergunta', answer: 'resposta', tools: ['orders_search'] })
      assert.deepStrictEqual(repository.labels, [{ sessionId: 's', index: 3, classification: 'blue' }])
    })

    it('does not hold the stream: the reader finishes while the classifier is still thinking', async () => {
      const repository = new LabelingRepository()
      const gate: { release?: () => void } = {}
      let started: () => void = () => {}
      const classifierStarted = new Promise<void>((resolve) => (started = resolve))
      const classifier: ITurnClassifier = {
        classify: () =>
          new Promise((resolve) => {
            gate.release = () => resolve('green')
            started()
          }),
      }

      const events: string[] = []
      for await (const event of new SendMessageUseCase(talking(), repository, classifier).execute('s', { text: 'oi' })) events.push(event.type)

      assert.ok(events.length > 0)
      assert.deepStrictEqual(repository.labels, [])

      await classifierStarted
      const labeled = repository.whenLabeled()
      gate.release?.()
      await labeled
      assert.deepStrictEqual(JSON.stringify(repository.labels.slice()), JSON.stringify([{ sessionId: 's', index: 3, classification: 'green' }]))
    })

    it('a classifier that throws: the turn is saved and has no label', async () => {
      const repository = new LabelingRepository()
      const original = console.warn
      console.warn = () => {}
      try {
        const classifier: ITurnClassifier = {
          classify: async () => {
            throw new Error('provider down')
          },
        }

        const done = repository.recorded()
        for await (const _ of new SendMessageUseCase(talking(), repository, classifier).execute('s', { text: 'oi' })) void _
        await done
        await settle()

        assert.strictEqual(repository.turns.length, 1)
        assert.deepStrictEqual(repository.labels, [])
      } finally {
        console.warn = original
      }
    })

    it('no label from the classifier: nothing is written', async () => {
      const repository = new LabelingRepository()
      const done = repository.recorded()
      for await (const _ of new SendMessageUseCase(talking(), repository, { classify: async () => undefined }).execute('s', { text: 'oi' })) void _
      await done
      await settle()

      assert.deepStrictEqual(repository.labels, [])
    })

    it('no classifier: the turn is saved and nothing else happens', async () => {
      const repository = new LabelingRepository()
      const done = repository.recorded()
      for await (const _ of new SendMessageUseCase(talking(), repository).execute('s', { text: 'oi' })) void _
      await done
      await settle()

      assert.strictEqual(repository.turns.length, 1)
      assert.deepStrictEqual(repository.labels, [])
    })

    it('⚖️ a sugestão de próximo passo: só no turno mandado pela tela, gravada no turno e avisada a quem está com a conversa aberta', async () => {
      const repository = new LabelingRepository()
      const suggested: Array<{ index: number; text: string }> = []
      Object.assign(repository, { suggestTurn: async (_sessionId: string, index: number, text: string) => void suggested.push({ index, text }) })
      const live = new TurnLive({ publish: () => undefined, subscribe: () => () => undefined })
      const signals: TLiveTurnSignal[] = []
      live.subscribe('s', (signal) => signals.push(signal))
      const seen: unknown[] = []
      const suggester = { suggest: async (input: unknown) => (seen.push(input), 'Pode seguir') }
      const run = async (input: { text: string; suggestNext?: boolean }) => {
        const done = repository.recorded()
        for await (const _ of new SendMessageUseCase(talking(), repository, undefined, undefined, live, undefined, suggester).execute('s', input)) void _
        await done
        await settle()
      }

      await run({ text: 'de uma tarefa' })
      assert.deepStrictEqual([seen, suggested], [[], []], 'turno sem a pessoa na tela: nenhuma chamada')

      await run({ text: 'minha pergunta', suggestNext: true })
      assert.deepStrictEqual(seen, [{ request: 'minha pergunta', answer: 'resposta' }])
      assert.deepStrictEqual(suggested, [{ index: 3, text: 'Pode seguir' }])
      assert.deepStrictEqual(
        signals.filter((signal) => signal.type === 'turn.suggestion'),
        [{ type: 'turn.suggestion', index: 3, text: 'Pode seguir' }],
      )
    })
  })
})

/** O banco que grava a mensagem no envio (`startTurn`) e fecha o turno no mesmo índice. */
class OpeningRepository extends RecordingRepository {
  readonly opened: IConversationTurn[] = []
  readonly finished: IConversationTurn[] = []
  readonly dropped: number[] = []
  private done?: () => void

  closed(): Promise<void> {
    return new Promise((resolve) => {
      this.done = resolve
    })
  }

  async startTurn(turn: IConversationTurn): Promise<number | undefined> {
    this.opened.push(turn)
    return turn.index
  }

  async finishTurn(turn: IConversationTurn): Promise<void> {
    this.finished.push(turn)
    this.done?.()
  }

  async dropTurn(_sessionId: string, index: number): Promise<void> {
    this.dropped.push(index)
    this.done?.()
  }
}

describe('SendMessageUseCase — a mensagem gravada no envio', () => {
  it('⛔ o pedido vai ao banco ANTES de o provider responder; o fim fecha o mesmo turno, sem acrescentar outro', async () => {
    const repository = new OpeningRepository()
    let openedBeforeFirstEvent = false
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ turns: 3 }),
        sendMessage: async function* (sessionId) {
          openedBeforeFirstEvent = repository.opened.length === 1
          yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'feito' } }
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
    )

    const closed = repository.closed()
    for await (const _event of usecase.execute('s', { text: 'publica os três planos' })) void _event
    await closed

    assert.ok(openedBeforeFirstEvent, 'a mensagem estava no banco antes do primeiro evento')
    assert.deepStrictEqual([repository.opened[0].index, repository.opened[0].request, repository.opened[0].text], [3, 'publica os três planos', ''])
    assert.deepStrictEqual([repository.finished[0].index, repository.finished[0].text], [3, 'feito'])
    assert.strictEqual(repository.turns.length, 0, 'nada de appendTurn: o turno aberto é que fecha')
  })

  it('a conversa que já respondia (409 na corrida) não deixa o pedido no banco', async () => {
    const repository = new OpeningRepository()
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session(),
        // eslint-disable-next-line require-yield
        sendMessage: async function* (sessionId) {
          throw new SessionBusyError(sessionId)
        },
      }),
      repository,
    )

    const dropped = repository.closed()
    await assert.rejects(async () => {
      for await (const _event of usecase.execute('s', { text: 'oi' })) void _event
    }, SessionBusyError)
    await dropped
    assert.deepStrictEqual(repository.dropped, [1])
    assert.strictEqual(repository.finished.length, 0)
  })
})

describe('SendMessageUseCase — a mensagem no meio do turno', () => {
  it('⛔ vai ao banco na hora (checkpoint com a interjeição), sem esperar o fim do turno', async () => {
    const checkpoints: IConversationTurn[] = []
    class CheckpointRepository extends OpeningRepository {
      async checkpointTurn(turn: IConversationTurn): Promise<void> {
        checkpoints.push(turn)
      }
    }
    const repository = new CheckpointRepository()
    let seenBeforeEnd = false
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ turns: 2 }),
        sendMessage: async function* (sessionId) {
          yield { type: 'message.injected', sessionId, timestamp: new Date(), payload: { text: 'inclui o shop também' } }
          await new Promise((resolve) => setTimeout(resolve, 5))
          seenBeforeEnd = checkpoints.some((turn) => JSON.stringify(turn.interjections ?? []).includes('inclui o shop também'))
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
    )

    const closed = repository.closed()
    for await (const _event of usecase.execute('s', { text: 'migra tudo' })) void _event
    await closed
    assert.ok(seenBeforeEnd, 'a interjeição estava no banco antes de o turno acabar')
  })
})

describe('SendMessageUseCase — a mensagem na fila do turno', () => {
  it('⛔ vai ao banco ao entrar na fila, antes de o agente pegá-la', async () => {
    const checkpoints: IConversationTurn[] = []
    class CheckpointRepository extends OpeningRepository {
      async checkpointTurn(turn: IConversationTurn): Promise<void> {
        checkpoints.push(turn)
      }
    }
    const repository = new CheckpointRepository()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const usecase = new SendMessageUseCase(
      stubProvider({
        describe: () => session({ turns: 4 }),
        enqueue: () => 1,
        sendMessage: async function* (sessionId) {
          yield { type: 'text.delta', sessionId, timestamp: new Date(), payload: { text: 'rodando' } }
          await gate
          yield { type: 'message.completed', sessionId, timestamp: new Date() }
        },
      }),
      repository,
    )

    const closed = repository.closed()
    const run = (async () => {
      for await (const _event of usecase.execute('s', { text: 'migra tudo' })) void _event
    })()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.strictEqual(usecase.enqueue('s', 'inclui o shop também'), 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(
      checkpoints.some((turn) => (turn.interjections ?? []).some((item) => item.text === 'inclui o shop também')),
      'a mensagem da fila estava no banco antes de o agente pegá-la',
    )
    release()
    await run
    await closed
  })
})
