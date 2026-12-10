import assert from 'node:assert'
import { describe, it } from 'node:test'
import { TConversationEvent } from '@domain/ports/ConversationEvents.Port'
import { SqlitePersonMessageRepository } from '@infra/persistence/Sqlite.PersonMessageRepository'
import { PersonMessageError, PersonMessagesService } from './PersonMessages.Service'

const ACCOUNTS = [
  { id: 'u_root', email: 'root@x.test', name: 'Root', role: 'admin', disabled: false },
  { id: 'u_ana', email: 'ana@x.test', name: 'Ana', role: 'member', disabled: false },
  { id: 'u_bia', email: 'bia@x.test', name: 'Bia', role: 'member', disabled: false },
  { id: 'u_caio', email: 'caio@x.test', name: 'Caio', role: 'member', disabled: false },
]
const MEMBERS: Record<string, Array<{ userId: string; role: 'admin' | 'member' }>> = {
  alfa: [
    { userId: 'u_ana', role: 'admin' },
    { userId: 'u_bia', role: 'admin' },
    { userId: 'u_caio', role: 'member' },
  ],
}

function build() {
  const events: TConversationEvent[] = []
  const service = new PersonMessagesService({
    repository: new SqlitePersonMessageRepository(':memory:'),
    events: { publish: (event) => void events.push(event), subscribe: () => () => undefined },
    conversation: async (sessionId) =>
      sessionId === 'gw_alfa'
        ? { ownerId: 'u_caio', projectId: 'alfa' }
        : sessionId === 'gw_solta'
          ? { ownerId: 'u_ana' }
          : sessionId === 'gw_filha'
            ? { ownerId: 'u_caio', projectId: 'alfa', delegated: true }
            : undefined,
    members: (projectId) => MEMBERS[projectId] ?? [],
    accounts: () => ACCOUNTS,
  })
  return { service, events }
}

describe('PersonMessagesService', () => {
  it('💬 admins: todos os do projeto da conversa, cada um com a sua cópia; o sino de cada um ao vivo', async () => {
    const { service, events } = build()
    assert.deepStrictEqual(
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Preciso de um OK', body: 'Posso subir?', level: 'attention', turn: 7 }),
      ['Ana', 'Bia'],
    )
    assert.deepStrictEqual(
      events.map((event) => event.type === 'message.created' && [event.recipientId, event.unread]),
      [
        ['u_ana', 1],
        ['u_bia', 1],
      ],
    )
    const [thread] = service.threads('u_ana')
    assert.deepStrictEqual(
      [thread.conversationId, thread.agentId, thread.title, thread.unread, thread.last.turn, thread.last.level],
      ['gw_alfa', 'zeus', 'Preciso de um OK', 1, 7, 'attention'],
    )
    assert.strictEqual(thread.id, thread.requestId, 'o pedido é o próprio item')
    service.markRead('u_ana', thread.id)
    assert.strictEqual(service.unread('u_ana'), 0)
    assert.strictEqual(service.unread('u_bia'), 1, 'ler é de cada um')
  })

  it('🔒 o assunto do item é o primeiro título: a resposta do agente com outro título não o troca', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Relatório da semana', body: 'Segue.' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Outro assunto', body: 'Mais um ponto.' })
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Sem título.' })
    const titles = service.threads('u_ana').map((thread) => thread.title)
    assert.deepStrictEqual(titles, ['Relatório da semana'])
  })

  it('⛔ subconversa (delegação) não manda mensagem à pessoa, nem aviso: reporta a quem delegou', async () => {
    const { service, events } = build()
    for (const level of ['info', 'attention'])
      await assert.rejects(service.send({ sessionId: 'gw_filha', agentId: 'zeus', to: 'owner', body: 'Terminei', level }), /delegated conversation/)
    assert.deepStrictEqual([events.length, service.unread('u_caio')], [0, 0])
  })

  it('owner: a dona da conversa; uma pessoa só se for do projeto (pelo nome ou e-mail)', async () => {
    const { service } = build()
    assert.deepStrictEqual(await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', body: 'Terminei' }), ['Caio'])
    assert.deepStrictEqual(await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'BIA@x.test', body: 'oi' }), ['Bia'])
    assert.deepStrictEqual(await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'ana', body: 'oi' }), ['Ana'])
    await assert.rejects(
      service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'root@x.test', body: 'oi' }),
      /is not in this project. Use admins, owner or one of: Ana, Bia, Caio/,
    )
  })

  it('sem projeto: admins são os do gateway; mensagem vazia e conversa que não existe são recusadas', async () => {
    const { service } = build()
    assert.deepStrictEqual(await service.send({ sessionId: 'gw_solta', agentId: 'atlas', to: 'admins', body: 'x' }), ['Root'])
    await assert.rejects(service.send({ sessionId: 'gw_solta', agentId: 'atlas', to: 'admins', body: '  ' }), /message is required/)
    await assert.rejects(service.send({ sessionId: 'gw_sumiu', agentId: 'atlas', to: 'admins', body: 'x' }), /not found/)
  })

  it('arquivar tira da lista; mensagem nova reabre o fio', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', body: 'um' })
    service.setArchived('u_caio', 'gw_alfa', true)
    assert.deepStrictEqual([service.threads('u_caio').length, service.threads('u_caio', true).length], [0, 1])
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', body: 'dois' })
    assert.deepStrictEqual(
      service.threads('u_caio').map((thread) => thread.last.body),
      ['dois'],
    )
    assert.deepStrictEqual(
      service.thread('u_caio', 'gw_alfa').map((message) => message.body),
      ['um', 'dois'],
    )
  })

  it('🎯 notify com replyTo: a resposta do agente fica no item do pedido, na cópia de cada um; pedido novo com replyTo, erro', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Preciso de um OK', body: 'Posso subir?', level: 'attention' })
    const asked = service.thread('u_ana', 'gw_alfa')[0]
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Subi.', replyTo: asked.id })
    for (const who of ['u_ana', 'u_bia']) {
      const [request, answer] = service.thread(who, 'gw_alfa')
      assert.deepStrictEqual([answer.body, answer.replyTo], ['Subi.', request.id])
    }
    await assert.rejects(service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'x', replyTo: 'm_nada' }), /not a request/)
    await assert.rejects(service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'x', level: 'urgent', replyTo: asked.id }), /info answer/)
  })

  it('🎯 sem pedido, a resposta é à última mensagem do ITEM que a pessoa via, não ao pedido mais novo da conversa', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', title: 'Apagar a tabela', body: 'Apague a tabela X.' })
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', title: 'Trocar o token', body: 'Gere um token.', level: 'attention' })
    const reply = service.reply('u_caio', 'gw_alfa', 'Conseguiu?', 'Caio')
    assert.match(reply.input, /to your message "Apagar a tabela"/)
    assert.doesNotMatch(reply.input, /Trocar o token/)
  })

  it('💬 a resposta da pessoa vai para o fio de todos (lida para quem escreveu) e vira o texto da conversa, com quem e sobre o quê', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Preciso de um OK', body: 'Posso subir?' })
    const reply = service.reply('u_ana', 'gw_alfa', 'Pode, sim', 'Ana')
    const sent = service.thread('u_ana', 'gw_alfa')[0]
    assert.deepStrictEqual(reply, {
      input: `[Reply from Ana via the Messages inbox to your message "Preciso de um OK" (${sent.id})]\n\nPode, sim`,
      agentId: 'zeus',
      conversationId: 'gw_alfa',
    })
    assert.deepStrictEqual(
      service.thread('u_bia', 'gw_alfa').map((message) => [message.from, message.body, message.authorId]),
      [
        ['agent', 'Posso subir?', undefined],
        ['person', 'Pode, sim', 'u_ana'],
      ],
    )
    assert.ok(service.thread('u_ana', 'gw_alfa').at(-1)?.readAt, 'lida para quem escreveu')
    assert.throws(() => service.reply('u_caio', 'gw_alfa', 'eu também', 'Caio'), /no such thread/, 'quem não recebeu não responde')
    service.mirror('gw_alfa', 'zeus', 'Subindo agora.')
    assert.deepStrictEqual(service.thread('u_ana', 'gw_alfa').at(-1)?.body, 'Subindo agora.')
    assert.strictEqual(service.unread('u_ana'), 2, 'a primeira e a resposta do agente')
  })
})

describe('Mensagens: o aviso no aparelho', () => {
  it('cada mensagem do agente vai para o push de quem recebe; a resposta da pessoa não', async () => {
    const { service } = build()
    const pushed: Array<{ to: string; title?: string; from: string }> = []
    service.usePush((to, message) => void pushed.push({ to, title: message.title, from: message.from }))
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Acesso', body: 'Libera?' })
    assert.deepStrictEqual(pushed.map((item) => item.to).sort(), ['u_ana', 'u_bia'])
    service.reply('u_ana', 'gw_alfa', 'Liberado', 'Ana')
    assert.strictEqual(pushed.length, 2)
    service.mirror('gw_alfa', 'zeus', 'Feito.')
    assert.strictEqual(pushed.length, 4)
    assert.ok(pushed.every((item) => item.from === 'agent'))
  })

  it('o push falhar não desfaz a mensagem', async () => {
    const { service } = build()
    service.usePush(() => {
      throw new Error('push fora')
    })
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Oi' })
    assert.strictEqual(service.unread('u_ana'), 1)
  })
})

describe('Mensagens: um pedido por vez', () => {
  const request = (service: PersonMessagesService, title: string, level = 'attention') =>
    service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title, body: `Corpo de ${title}`, level })

  it('attention/urgent nascem pending; info não tem estado; a contagem de pendentes vai no fio e no total', async () => {
    const { service } = build()
    await request(service, 'A')
    await request(service, 'B', 'urgent')
    await request(service, 'C', 'info')
    const messages = service.thread('u_ana', 'gw_alfa')
    assert.deepStrictEqual(
      messages.map((message) => message.status),
      ['pending', 'pending', undefined],
    )
    // Cada pedido é um item; o aviso comum fica no item da conversa.
    assert.deepStrictEqual(
      service.threads('u_ana').map((thread) => [thread.id === 'gw_alfa' ? 'conversa' : 'pedido', thread.pending]),
      [
        ['conversa', 0],
        ['pedido', 1],
        ['pedido', 1],
      ],
    )
    assert.strictEqual(service.pending('u_ana'), 2)
  })

  it('responder com replyTo: o pedido vira answered (só para quem respondeu), a resposta leva replyTo e o texto nomeia o pedido', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    await request(service, 'Apagar?')
    const [first] = service.thread('u_ana', 'gw_alfa')
    const reply = service.reply('u_ana', 'gw_alfa', 'Pode', 'Ana', first.id)
    assert.strictEqual(
      reply.input,
      `[Reply from Ana via the Messages inbox to "Subir?" (request ${first.id})]\nReply to THIS request with notify using replyTo: "${first.id}".\n\nPode\n\n[When you finish what this reply asks, mark request ${first.id} as resolved with notify resolve.]`,
    )
    assert.strictEqual(reply.requestId, first.id)
    const mine = service.thread('u_ana', 'gw_alfa')
    assert.deepStrictEqual([mine[0].status, mine[1].status, mine[0].answeredAt instanceof Date], ['answered', 'pending', true])
    assert.strictEqual(mine.at(-1)?.replyTo, first.id)
    const items = new Map(service.threads('u_ana').map((thread) => [thread.id, thread]))
    assert.deepStrictEqual([items.get(first.id)?.pending, items.get(mine[1].id)?.pending], [0, 1])
    assert.deepStrictEqual(
      service.thread('u_ana', first.id).map((message) => message.from),
      ['agent', 'person'],
      'o item do pedido traz a resposta a ele',
    )
    const bia = service.thread('u_bia', 'gw_alfa')
    assert.strictEqual(bia[0].status, 'pending', 'o pedido do outro destinatário segue pendente')
    assert.strictEqual(bia.at(-1)?.replyTo, bia[0].id, 'a cópia dele aponta para o pedido dele')
  })

  it('sem título o rótulo usa os primeiros 60 caracteres do corpo; sem replyTo nada muda de estado', async () => {
    const { service } = build()
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', body: 'x'.repeat(100), level: 'urgent' })
    const [asked] = service.thread('u_caio', 'gw_alfa')
    assert.ok(service.reply('u_caio', 'gw_alfa', 'ok', 'Caio', asked.id).input.includes(`"${'x'.repeat(60)}" (request`))
    await request(service, 'Outro')
    service.reply('u_ana', 'gw_alfa', 'solta', 'Ana')
    assert.strictEqual(service.thread('u_ana', 'gw_alfa')[0].status, 'pending')
  })

  it('replyTo inválido (info, pessoa, inexistente, de outro fio) é recusado com o campo replyTo', async () => {
    const { service } = build()
    await request(service, 'Pedido')
    await request(service, 'Aviso', 'info')
    const [, info] = service.thread('u_ana', 'gw_alfa')
    for (const bad of [info.id, 'm_nao_existe']) {
      assert.throws(
        () => service.reply('u_ana', 'gw_alfa', 'x', 'Ana', bad),
        (error: unknown) => error instanceof PersonMessageError && error.field === 'replyTo',
      )
    }
    const otherThread = service.thread('u_bia', 'gw_alfa')[0].id
    assert.throws(
      () => service.reply('u_ana', 'gw_alfa', 'x', 'Ana', otherThread),
      (error: unknown) => error instanceof PersonMessageError && error.field === 'replyTo',
      'id da cópia de outro',
    )
  })

  it('resolver e reabrir: só pedido do próprio fio; info e inexistente são recusados', async () => {
    const { service } = build()
    await request(service, 'Pedido')
    await request(service, 'Aviso', 'info')
    const [asked, info] = service.thread('u_ana', 'gw_alfa')
    service.setStatus('u_ana', 'gw_alfa', asked.id, 'resolved')
    assert.deepStrictEqual([service.thread('u_ana', 'gw_alfa')[0].status, service.pending('u_ana')], ['resolved', 0])
    service.setStatus('u_ana', 'gw_alfa', asked.id, 'pending')
    assert.strictEqual(service.pending('u_ana'), 1)
    assert.throws(
      () => service.setStatus('u_ana', 'gw_alfa', info.id, 'resolved'),
      (error: unknown) => error instanceof PersonMessageError && error.field === 'status',
    )
    assert.throws(() => service.setStatus('u_bia', 'gw_alfa', asked.id, 'resolved'), /no such message/, 'o id é da cópia da Ana')
    assert.throws(() => service.setStatus('u_ana', 'gw_alfa', asked.id, 'answered' as never), /status must be/)
  })
})

describe('Mensagens: um item por pedido', () => {
  const request = (service: PersonMessagesService, title: string) => service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title, body: title, level: 'attention' })

  it('responder pelo item do pedido responde a ele; o retorno do agente volta para o mesmo item', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    await request(service, 'Apagar?')
    const [first] = service.thread('u_ana', 'gw_alfa')
    const reply = service.reply('u_ana', first.id, 'Pode', 'Ana')
    assert.strictEqual(reply.conversationId, 'gw_alfa')
    assert.strictEqual(service.thread('u_ana', first.id)[0].status, 'answered')
    assert.strictEqual(service.answeredAfterReply('gw_alfa', first.id), false)
    service.mirror('gw_alfa', 'zeus', 'Subi.', 'info', reply.requestId)
    assert.strictEqual(service.answeredAfterReply('gw_alfa', first.id), true)
    assert.deepStrictEqual(
      service.thread('u_ana', first.id).map((message) => [message.from, message.body]),
      [
        ['agent', 'Subir?'],
        ['person', 'Pode'],
        ['agent', 'Subi.'],
      ],
    )
    const item = service.threads('u_ana').find((thread) => thread.id === first.id)
    assert.deepStrictEqual([item?.unread, item?.last.body], [2, 'Subi.'], 'o pedido e o retorno, não lidos')
  })

  it('arquivar um pedido não leva os outros; mensagem nova no pedido o reabre', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    await request(service, 'Apagar?')
    const [first, second] = service.thread('u_ana', 'gw_alfa')
    service.setArchived('u_ana', first.id, true)
    assert.deepStrictEqual(
      service.threads('u_ana').map((thread) => thread.id),
      [second.id],
    )
    assert.deepStrictEqual(
      service.threads('u_ana', true).map((thread) => thread.id),
      [first.id],
    )
    service.reply('u_bia', 'gw_alfa', 'Pode', 'Bia', service.thread('u_bia', 'gw_alfa')[0].id)
    assert.ok(
      service.threads('u_ana').some((thread) => thread.id === first.id),
      'a resposta de outra pessoa ao pedido reabre o item',
    )
  })

  it('o id da conversa segue valendo: a conversa inteira (voz e app do Mac) e o status pelo pedido', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    const [first] = service.thread('u_ana', 'gw_alfa')
    assert.deepStrictEqual(service.resolve('u_ana', first.id), { conversationId: 'gw_alfa', requestId: first.id })
    assert.deepStrictEqual(service.resolve('u_ana', 'gw_alfa'), { conversationId: 'gw_alfa' })
    assert.strictEqual(service.resolve('u_ana', 'm_nada'), undefined)
    service.setStatus('u_ana', first.id, first.id, 'resolved')
    assert.strictEqual(service.thread('u_ana', 'gw_alfa')[0].status, 'resolved')
  })
})

describe('Mensagens: cada resposta volta ao pedido certo', () => {
  const request = (service: PersonMessagesService, title: string) => service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title, body: title, level: 'attention' })

  it('🎯 o retorno com replyTo vai para dentro daquele pedido, na cópia de cada destinatário; sem replyTo, para o item da conversa', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    await request(service, 'Apagar?')
    const [first, second] = service.thread('u_ana', 'gw_alfa')
    service.reply('u_ana', first.id, 'Pode', 'Ana')
    service.reply('u_ana', second.id, 'Não', 'Ana')
    service.mirror('gw_alfa', 'zeus', 'Subi.', 'info', first.id)
    service.mirror('gw_alfa', 'zeus', 'Nada apagado.', 'info', second.id)
    service.mirror('gw_alfa', 'zeus', 'Resumo.')
    assert.deepStrictEqual(
      service.thread('u_ana', first.id).map((message) => message.body),
      ['Subir?', 'Pode', 'Subi.'],
    )
    assert.deepStrictEqual(
      service.thread('u_ana', second.id).map((message) => message.body),
      ['Apagar?', 'Não', 'Nada apagado.'],
    )
    const [biaFirst] = service.thread('u_bia', 'gw_alfa')
    assert.deepStrictEqual(
      service.thread('u_bia', biaFirst.id).map((message) => message.body),
      ['Subir?', 'Pode', 'Subi.'],
      'a cópia da Bia, no pedido dela',
    )
    assert.deepStrictEqual(
      service
        .thread('u_ana', 'gw_alfa')
        .filter((message) => !message.replyTo && !message.status)
        .map((message) => message.body),
      ['Resumo.'],
    )
  })

  it('respondido de novo pela pessoa, o pedido volta a esperar o agente', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    const [first] = service.thread('u_ana', 'gw_alfa')
    service.reply('u_ana', first.id, 'Pode', 'Ana')
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Subi.', replyTo: first.id })
    assert.strictEqual(service.answeredAfterReply('gw_alfa', first.id), true)
    service.reply('u_ana', first.id, 'E o outro?', 'Ana')
    assert.strictEqual(service.answeredAfterReply('gw_alfa', first.id), false)
  })

  it('📎 a resposta com anexos: os nomes ficam na bolha da pessoa (sem o conteúdo) e o texto ao agente os cita', async () => {
    const { service } = build()
    await request(service, 'Manda o log?')
    const [first] = service.thread('u_ana', 'gw_alfa')
    const reply = service.reply('u_ana', first.id, '', 'Ana', undefined, [{ name: 'log.txt', mimeType: 'text/plain', size: 12 }])
    assert.match(reply.input, /\(attachments: log\.txt\)/)
    const mine = service.thread('u_ana', first.id).at(-1)
    assert.deepStrictEqual([mine?.from, mine?.files], ['person', [{ name: 'log.txt', mimeType: 'text/plain', size: 12 }]])
    assert.deepStrictEqual(service.thread('u_bia', service.thread('u_bia', 'gw_alfa')[0].id).at(-1)?.files?.[0].name, 'log.txt')
    assert.throws(() => service.reply('u_ana', first.id, '  ', 'Ana'), /message is required/, 'sem texto e sem anexo, não')
  })
})

describe('Mensagens: resolver pelo agente e responder e resolver', () => {
  const request = (service: PersonMessagesService, title: string, agentId = 'zeus') =>
    service.send({ sessionId: 'gw_alfa', agentId, to: 'admins', title, body: title, level: 'attention' })
  const item = (service: PersonMessagesService, recipient: string, index = 0) => service.thread(recipient, 'gw_alfa').filter((message) => message.status)[index]

  it('a conversa que abriu o pedido terminou: o MESMO agente fecha de outra conversa dele, só no mesmo projeto', async () => {
    const { service } = build()
    await request(service, 'Liberar?')
    const asked = item(service, 'u_ana')
    // Outro agente, outro projeto ou sem projeto: recusa, e nada muda.
    assert.throws(() => service.resolveByAgent({ sessionId: 'gw_beta', agentId: 'hera', messageId: asked.id, projectId: 'alfa' }), /not a request of yours/)
    assert.throws(() => service.resolveByAgent({ sessionId: 'gw_beta', agentId: 'zeus', messageId: asked.id, projectId: 'outro' }), /another project/)
    assert.throws(() => service.resolveByAgent({ sessionId: 'gw_beta', agentId: 'zeus', messageId: asked.id }), /another project/)
    assert.strictEqual(item(service, 'u_ana').status, 'pending')
    // O dono, de outra conversa do mesmo projeto: fecha todas as cópias, e a nota entra no item de origem.
    const done = service.resolveByAgent({ sessionId: 'gw_beta', agentId: 'zeus', messageId: asked.id, projectId: 'alfa', note: 'Feito antes.' })
    assert.deepStrictEqual(done, { resolved: true, id: asked.id })
    for (const who of ['u_ana', 'u_bia']) assert.strictEqual(item(service, who).status, 'resolved')
    assert.ok(service.thread('u_ana', asked.id).some((message) => message.body === 'Feito antes.'))
  })

  it('o agente resolve o próprio pedido: todas as cópias, com quem e quando, e o item vai para as arquivadas', async () => {
    const { service, events } = build()
    await request(service, 'Subir?')
    const asked = item(service, 'u_ana')
    const done = service.resolveByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', messageId: asked.id, note: 'Subi.' })
    assert.deepStrictEqual(done, { resolved: true, id: asked.id })
    for (const who of ['u_ana', 'u_bia']) {
      const copy = item(service, who)
      assert.deepStrictEqual([copy.status, copy.resolvedBy, copy.resolvedAt instanceof Date], ['resolved', 'agent', true])
      assert.strictEqual(service.threads(who).length, 0, 'saiu da caixa')
      assert.strictEqual(service.threads(who, true).length, 1, 'foi para as arquivadas')
      assert.strictEqual(
        service.thread(who, copy.id).some((message) => message.body === 'Subi.'),
        true,
        'a nota entrou no item',
      )
    }
    assert.strictEqual(
      events.some((event) => event.type === 'message.created' && event.recipientId === 'u_bia'),
      true,
    )
    // De novo: nada a fazer.
    assert.strictEqual(service.resolveByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', messageId: asked.id }).resolved, false)
    // Desarquivar devolve; reabrir também.
    service.setArchived('u_ana', asked.id, false)
    assert.strictEqual(service.threads('u_ana').length, 1)
  })

  it('pedido de outro agente, mensagem da pessoa, aviso info e id inexistente são recusados', async () => {
    const { service } = build()
    await request(service, 'Do Zeus')
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'só aviso' })
    service.reply('u_ana', 'gw_alfa', 'ok', 'Ana', item(service, 'u_ana').id)
    const [asked] = service.thread('u_ana', 'gw_alfa')
    const person = service.thread('u_ana', 'gw_alfa').find((message) => message.from === 'person')!
    const info = service.thread('u_ana', 'gw_alfa').find((message) => message.level === 'info' && message.from === 'agent')!
    const refused =
      (messageId: string, agentId = 'zeus') =>
      () =>
        service.resolveByAgent({ sessionId: 'gw_alfa', agentId, messageId })
    assert.throws(refused(asked.id, 'hera'), (error: unknown) => error instanceof PersonMessageError && error.field === 'resolve')
    assert.throws(refused(person.id), PersonMessageError)
    assert.throws(refused(info.id), PersonMessageError)
    assert.throws(refused('m_nao_existe'), PersonMessageError)
    assert.strictEqual(item(service, 'u_ana').status, 'answered', 'nada mudou')
  })

  it('o texto da resposta termina com a linha do gateway só em pedido não resolvido', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    const asked = item(service, 'u_ana')
    const reply = service.reply('u_ana', 'gw_alfa', 'Pode', 'Ana', asked.id)
    assert.ok(reply.input.endsWith(`[When you finish what this reply asks, mark request ${asked.id} as resolved with notify resolve.]`))
    // Pedido que ela já deu por resolvido: sem a linha (nada a marcar).
    const closed = service.reply('u_ana', 'gw_alfa', 'Pode, resolvido', 'Ana', asked.id, undefined, true)
    assert.strictEqual(closed.input.includes('marque o pedido'), false)
    // Sem pedido (aviso da conversa): sem a linha.
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'aviso' })
    assert.strictEqual(service.reply('u_ana', 'gw_alfa', 'ok', 'Ana').input.includes('marque o pedido'), false)
  })

  it('responder e resolver: a resposta entra no fio, o pedido fica resolvido pela pessoa e o item é arquivado; sem pedido, 422', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    const asked = item(service, 'u_ana')
    const reply = service.reply('u_ana', asked.id, 'Pode, feito', 'Ana', undefined, undefined, true)
    assert.strictEqual(reply.requestId, asked.id)
    const mine = item(service, 'u_ana')
    assert.deepStrictEqual([mine.status, mine.resolvedBy], ['resolved', 'person'])
    assert.strictEqual(
      service.thread('u_ana', asked.id).some((message) => message.from === 'person' && message.body === 'Pode, feito'),
      true,
    )
    assert.strictEqual(service.threads('u_ana', true).length, 1)
    assert.strictEqual(item(service, 'u_bia').status, 'pending', 'o outro admin tem a cópia dele')
    await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'aviso' })
    assert.throws(
      () => service.reply('u_ana', 'gw_alfa', 'x', 'Ana', undefined, undefined, true),
      (error: unknown) => error instanceof PersonMessageError && error.field === 'resolve',
    )
  })

  it('auto-arquivar: resolver pela pessoa também arquiva; mensagem nova do agente no item o reabre; reabrir devolve à caixa', async () => {
    const { service } = build()
    await request(service, 'Subir?')
    const asked = item(service, 'u_ana')
    service.setStatus('u_ana', asked.id, asked.id, 'resolved')
    assert.strictEqual(service.threads('u_ana').length, 0)
    service.mirror('gw_alfa', 'zeus', 'Mais uma coisa', 'info', asked.id)
    assert.strictEqual(service.threads('u_ana').length, 1, 'mensagem nova reabre o item')
    service.setStatus('u_ana', asked.id, asked.id, 'resolved')
    service.setStatus('u_ana', asked.id, asked.id, 'pending')
    assert.strictEqual(service.threads('u_ana').length, 1)
    assert.strictEqual(service.pending('u_ana'), 1)
  })
  describe('📤 sentByAgent (list_notify)', () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

    it('⚖️ um item por pedido, estado por pessoa e a última resposta; open esconde o resolvido', async () => {
      const { service } = build()
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', title: 'Subir?', body: 'Posso subir a 72?', level: 'attention' })
      await tick()
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', title: 'Acesso', body: 'Preciso do token.', level: 'urgent' })
      await tick()
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Terminei a migração.' })
      const [subir] = service.threads('u_ana').filter((thread) => thread.title === 'Subir?')
      service.reply('u_ana', subir.id, 'Pode subir.', 'Ana')
      const listed = await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'zeus' })
      assert.deepStrictEqual(
        listed.items.map((item) => [item.title, item.status, item.recipients.map((r) => `${r.name}:${r.status}`).join(','), item.lastReply?.excerpt]),
        [
          ['Acesso', 'pending', 'Caio:pending', undefined],
          ['Subir?', 'pending', 'Ana:answered,Bia:pending', 'Pode subir.'],
        ],
      )
      assert.strictEqual(listed.items[1].lastReply?.by, 'Ana')
      const acesso = listed.items[0]
      service.resolveByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', messageId: acesso.id })
      assert.deepStrictEqual(
        (await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'zeus' })).items.map((item) => item.title),
        ['Subir?'],
      )
      assert.deepStrictEqual(
        (await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', status: 'resolved' })).items.map((item) => item.title),
        ['Acesso'],
      )
      const all = await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', status: 'all', info: true })
      assert.strictEqual(all.items.length, 3, 'com info, o aviso entra uma vez (não uma por admin)')
    })

    it('⛔ só o que ESTE agente mandou, só no projeto da conversa', async () => {
      const { service } = build()
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'admins', body: 'Do Zeus.', level: 'attention' })
      await service.send({ sessionId: 'gw_alfa', agentId: 'maya', to: 'admins', body: 'Da Maya.', level: 'attention' })
      await service.send({ sessionId: 'gw_solta', agentId: 'maya', to: 'owner', body: 'Sem projeto.', level: 'attention' })
      assert.deepStrictEqual(
        (await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'maya' })).items.map((item) => item.excerpt),
        ['Da Maya.'],
      )
      assert.deepStrictEqual(
        (await service.sentByAgent({ sessionId: 'gw_solta', agentId: 'maya' })).items.map((item) => item.excerpt),
        ['Sem projeto.'],
      )
    })

    it('🔢 limite e o que sobrou', async () => {
      const { service } = build()
      for (const n of [1, 2, 3]) {
        await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'owner', body: `Pedido ${n}`, level: 'attention' })
        await tick()
      }
      const listed = await service.sentByAgent({ sessionId: 'gw_alfa', agentId: 'zeus', limit: 2 })
      assert.deepStrictEqual([listed.items.map((item) => item.excerpt), listed.more], [['Pedido 3', 'Pedido 2'], 1])
    })
  })
  describe('📬 inboxForAgent (list_notify com inbox)', () => {
    it('⛔ sem a liberação da própria pessoa, recusa; com ela, lê só os itens do projeto da conversa', async () => {
      const { service } = build()
      await service.send({ sessionId: 'gw_alfa', agentId: 'zeus', to: 'Ana', title: 'Do Zeus', body: 'Aprova?', level: 'attention' })
      await service.send({ sessionId: 'gw_alfa', agentId: 'atlas', to: 'Ana', body: 'Aviso do Atlas.' })
      await service.send({ sessionId: 'gw_solta', agentId: 'zeus', to: 'owner', body: 'Fora do projeto.', level: 'attention' })
      await assert.rejects(service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'maya', person: 'ana@x.test' }), /has not let you read/)
      service.setInboxGrant('u_ana', 'maya', 'alfa', true)
      const read = await service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'maya', person: 'Ana' })
      assert.deepStrictEqual(
        read.items.map((item) => [item.agentId, item.title, item.status]),
        [['zeus', 'Do Zeus', 'pending']],
      )
      const all = await service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'maya', person: 'Ana', status: 'all', info: true })
      assert.strictEqual(all.items.length, 2, 'o aviso entra com info; o de fora do projeto nunca')
      await assert.rejects(service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'zeus', person: 'Ana' }), /has not let you read/, 'a liberação é por agente')
      await assert.rejects(service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'maya', person: 'Bia' }), /has not let you read/, 'e por pessoa')
      await assert.rejects(service.inboxForAgent({ sessionId: 'gw_solta', agentId: 'maya', person: 'Ana' }), /only in a project conversation/)
      service.setInboxGrant('u_ana', 'maya', 'alfa', false)
      await assert.rejects(service.inboxForAgent({ sessionId: 'gw_alfa', agentId: 'maya', person: 'Ana' }), /has not let you read/, 'revogada, para de ler')
    })

    it('⛔ só libera em projeto de que a pessoa é membro', () => {
      const { service } = build()
      assert.throws(() => service.setInboxGrant('u_root', 'maya', 'alfa', true), PersonMessageError)
      assert.deepStrictEqual(service.inboxGrants('u_root'), [])
    })
  })
})
