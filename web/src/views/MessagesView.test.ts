import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '@/lib/api'
import { forgetServers } from '@/lib/servers'
import { useMessagesStore } from '@/stores/messages'
import MessagesView from './MessagesView.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined

async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}

const agentMessage = {
  id: 'm1',
  conversationId: 's1',
  agentId: 'zeus',
  from: 'agent',
  title: 'Preciso do acesso',
  body: 'Libera o **banco**?',
  level: 'attention',
  turn: 4,
  createdAt: '2026-11-19T10:00:00Z',
}
const thread = { id: 's1', conversationId: 's1', agentId: 'zeus', title: 'Preciso do acesso', last: agentMessage, unread: 1, pending: 0, archived: false }

async function mount(id?: string, threads: unknown[] = [thread], fio: unknown[] = [agentMessage], extra: Record<string, unknown> = {}) {
  const calls: Array<{ path: string; init?: Record<string, unknown> }> = []
  vi.mocked(api).mockImplementation((async (path: string, init?: Record<string, unknown>) => {
    calls.push({ path, init })
    if (path in extra) return extra[path]
    if (path === '/agents') return [{ id: 'zeus', name: 'Zeus', providers: [] }]
    // A loja lê a caixa e as arquivadas: cada chamada leva só o seu lado.
    if (path === '/messages') {
      const stored = !!(init?.query as Record<string, unknown> | undefined)?.archived
      return { threads: (threads as Array<{ archived?: boolean }>).filter((item) => !!item.archived === stored), unread: 1, pending: 2 }
    }
    if (path.endsWith('/archive')) return { unread: 1 }
    if (path === '/messages/s1') return { messages: fio }
    if (path.endsWith('/status')) return { status: (init?.body as { status: string }).status, pending: 1 }
    if (path === '/messages/s1/read') return { unread: 0 }
    if (path === '/messages/s1/reply') return { queued: false }
    if (path === '/conversations/s1/turns')
      return { turns: [{ index: 3, request: 'Sobe a migração', text: 'Preciso de acesso ao banco.' }], conversation: { title: 'Migração do banco' } }
    return {}
  }) as never)
  setActivePinia(createPinia())
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] })
  await router.push(id ? `/messages/${id}` : '/messages')
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(MessagesView, { id }) })
  app.use(router).mount(host)
  await flush()
  return { host, calls, router }
}

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.mocked(api).mockReset()
})

describe('Mensagens', () => {
  it('lista os fios com o assunto, o trecho e as não lidas', async () => {
    const { host } = await mount()
    const item = host.querySelector('[data-testid=list-row-link]')
    expect(item?.textContent).toContain('Preciso do acesso')
    expect(item?.textContent).toContain('Libera o **banco**?')
    expect(item?.getAttribute('href')).toBe('/messages/s1')
  })

  it('o fio aberto: marca como lida, mostra o contexto até o turno e o link que abre a conversa nele', async () => {
    const { host, calls } = await mount('s1')
    expect(calls.some((call) => call.path === '/messages/s1/read')).toBe(true)
    const turns = calls.find((call) => call.path === '/conversations/s1/turns')
    expect(turns?.init).toMatchObject({ query: { before: 5 } })
    expect(host.querySelector('[data-test="message-context"]')?.textContent).toContain('Sobe a migração')
    expect(host.querySelector('[data-test="message-context-title"]')?.textContent).toBe('Migração do banco')
    expect(host.querySelector('[data-test="message-open-turn"]')?.getAttribute('href')).toBe('/c/s1?turn=4')
    expect(host.querySelector('[data-test="thread-open"]')?.getAttribute('href')).toBe('/c/s1?turn=4')
    expect(host.querySelector('[data-test="message-agent"] .prose-agent strong')?.textContent).toBe('banco')
  })

  /** Uma resposta do servidor que o teste solta quando quiser. */
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (failure: unknown) => void
    const promise = new Promise<T>((ok, fail) => ((resolve = ok), (reject = fail)))
    return { promise, resolve, reject }
  }
  async function type(host: HTMLElement, text: string) {
    const box = host.querySelector<HTMLTextAreaElement>('[data-test="message-reply"]')!
    box.value = text
    box.dispatchEvent(new Event('input'))
    await nextTick()
    host.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    return box
  }

  it('⚡ a resposta entra no fio NA HORA, antes de o servidor responder; a caixa limpa e libera; vem os três pontos até o agente responder', async () => {
    const reply = deferred<{ queued: boolean }>()
    const fio: unknown[] = [agentMessage]
    const { host, calls } = await mount('s1', [thread], fio, { '/messages/s1/reply': reply.promise })
    const box = await type(host, 'Liberado.')

    expect(calls.find((call) => call.path === '/messages/s1/reply')?.init).toMatchObject({ method: 'POST', body: { message: 'Liberado.' } })
    const bubble = host.querySelector('[data-test="message-outgoing"]')
    expect(bubble?.textContent).toContain('Liberado.')
    expect(bubble?.textContent).toContain('Enviando…')
    expect(box.value).toBe('')
    expect(host.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(true) // só por estar vazia
    box.value = 'outra'
    box.dispatchEvent(new Event('input'))
    await nextTick()
    expect(host.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(false)

    // O servidor aceitou e o fio trouxe a resposta gravada: a bolha passa a ser a de lá, e os pontos esperam o agente.
    fio.push({ id: 'p1', conversationId: 's1', agentId: 'zeus', from: 'person', body: 'Liberado.', level: 'info', createdAt: '2026-11-19T11:00:00Z' })
    reply.resolve({ queued: false })
    await flush()
    expect(host.querySelector('[data-test="message-outgoing"]')).toBeNull()
    expect(host.querySelectorAll('[data-test="message-person"]')).toHaveLength(1)
    expect(host.querySelector('[data-test="message-awaiting"]')).not.toBeNull()

    // O agente respondeu: os pontos saem.
    fio.push({ ...agentMessage, id: 'm2', title: undefined, body: 'Subi.', level: 'info', createdAt: '2026-11-19T11:05:00Z' })
    await useMessagesStore().openThread('s1')
    await flush()
    expect(host.querySelector('[data-test="message-awaiting"]')).toBeNull()
    expect(host.textContent).toContain('Subi.')
  })

  it('falhou: a bolha fica marcada com o erro e o texto volta para a caixa', async () => {
    const reply = deferred<never>()
    const { host } = await mount('s1', [thread], [agentMessage], { '/messages/s1/reply': reply.promise })
    const box = await type(host, 'Liberado.')
    expect(box.value).toBe('')

    reply.reject(new Error('sem conexão'))
    await flush()
    const bubble = host.querySelector('[data-test="message-outgoing"]')
    expect(bubble?.getAttribute('data-state')).toBe('failed')
    expect(host.querySelector('[data-test="message-outgoing-error"]')?.textContent).toContain('sem conexão')
    expect(host.querySelector('[data-test="message-awaiting"]')).toBeNull()
    expect(box.value).toBe('Liberado.')
  })

  describe('📎 anexos na resposta', () => {
    const settle = async () => {
      for (let index = 0; index < 10; index++) await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }
    const withData = (type: string, field: 'clipboardData' | 'dataTransfer', files: File[]) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, field, { value: { files, types: files.length ? ['Files'] : ['text/plain'] } })
      return event
    }
    const chips = (host: HTMLElement) => Array.from(host.querySelectorAll('[data-test="message-reply-files"] > span')).map((chip) => chip.textContent?.trim())

    it('colar e soltar anexam; só com o anexo, enviar libera e o arquivo vai junto (base64), com a bolha mostrando o nome', async () => {
      const reply = deferred<{ queued: boolean }>()
      const { host, calls } = await mount('s1', [thread], [agentMessage], { '/messages/s1/reply': reply.promise })
      const box = host.querySelector<HTMLTextAreaElement>('[data-test="message-reply"]')!
      const submit = () => host.querySelector<HTMLButtonElement>('form button[type="submit"]')!
      // A caixa vazia (o rascunho de outro teste pode ter ficado no navegador).
      box.value = ''
      box.dispatchEvent(new Event('input'))
      await nextTick()
      expect(submit().disabled).toBe(true)
      box.dispatchEvent(withData('paste', 'clipboardData', [new File(['x'], 'image.png', { type: 'image/png' })]))
      const form = host.querySelector('[data-test="message-reply-form"]')!
      form.dispatchEvent(withData('drop', 'dataTransfer', [new File(['abc'], 'log.txt', { type: 'text/plain' })]))
      await settle()
      expect(chips(host)).toEqual([expect.stringMatching(/^imagem-\d{6}-1\.png$/), 'log.txt'])
      expect(submit().disabled).toBe(false)

      form.dispatchEvent(new Event('submit'))
      await flush()
      const body = calls.find((call) => call.path === '/messages/s1/reply')?.init?.body as { message: string; files: Array<{ name: string; data: string }> }
      expect(body.message).toBe('')
      expect(body.files.map((file) => file.name)).toEqual([expect.stringMatching(/^imagem-/), 'log.txt'])
      expect(body.files[1].data).toBe('YWJj')
      expect(chips(host)).toEqual([])
      expect(host.querySelector('[data-test="message-outgoing-files"]')?.textContent).toContain('log.txt')
      reply.resolve({ queued: false })
      await flush()
    })

    it('falhou: os anexos voltam para a caixa junto com o texto', async () => {
      const reply = deferred<never>()
      const { host } = await mount('s1', [thread], [agentMessage], { '/messages/s1/reply': reply.promise })
      host.querySelector('[data-test="message-reply-form"]')!.dispatchEvent(withData('drop', 'dataTransfer', [new File(['a'], 'print.png', { type: 'image/png' })]))
      await settle()
      const box = await type(host, 'Olha')
      expect(chips(host)).toEqual([])
      reply.reject(new Error('sem conexão'))
      await flush()
      expect([box.value, chips(host)]).toEqual(['Olha', ['print.png']])
    })

    it('a bolha da pessoa mostra os anexos gravados', async () => {
      const fio = [
        agentMessage,
        {
          id: 'p1',
          conversationId: 's1',
          agentId: 'zeus',
          from: 'person',
          body: '',
          files: [{ name: 'log.txt', mimeType: 'text/plain', size: 3 }],
          level: 'info',
          createdAt: '2026-11-19T11:00:00Z',
        },
      ]
      const { host } = await mount('s1', [thread], fio)
      expect(host.querySelector('[data-test="message-person-files"]')?.textContent).toContain('log.txt')
    })
  })

  it('✍️ a resposta em escrita sobrevive à troca de tela; enviar limpa', async () => {
    localStorage.clear()
    let { host } = await mount('s1')
    let box = host.querySelector<HTMLTextAreaElement>('[data-test="message-reply"]')!
    box.value = 'Metade da respo'
    box.dispatchEvent(new Event('input'))
    await flush()
    app?.unmount()
    ;({ host } = await mount('s1'))
    box = host.querySelector<HTMLTextAreaElement>('[data-test="message-reply"]')!
    expect(box.value).toBe('Metade da respo')
    host.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(localStorage.getItem('gw-draft:message:s1')).toBeNull()
  })

  it('🗂️ arquiva direto da lista, sem abrir o fio', async () => {
    const { host, calls } = await mount()
    host.querySelector<HTMLButtonElement>('[data-action=menu]')!.click()
    await flush()
    document.querySelector<HTMLButtonElement>('[data-action=menu-archive]')!.click()
    await flush()
    expect(calls.find((call) => call.path === '/messages/s1/archive')?.init).toMatchObject({ method: 'PUT', body: { archived: true } })
    // Arquivado sai dos Pendentes e entra nas Arquivadas (Todos mostra tudo).
    host.querySelector<HTMLButtonElement>('[data-test="filter-open"]')!.click()
    await flush()
    expect(host.querySelectorAll('[data-testid=list-row-link]')).toHaveLength(0)
    host.querySelector<HTMLButtonElement>('[data-test="filter-archived"]')!.click()
    await flush()
    expect(host.querySelectorAll('[data-testid=list-row-link]')).toHaveLength(1)
  })

  it('"Arquivar resolvidas" (no menu ao lado da busca) leva o pedido resolvido e o aviso lido; pendente, respondido e não lido ficam', async () => {
    const item = (id: string, over: Record<string, unknown>) => ({ ...thread, id, conversationId: 'c', unread: 0, last: { ...agentMessage, id }, ...over })
    const threads = [
      thread, // aviso não lido
      item('info', {}), // aviso lido
      item('m_pend', { requestId: 'm_pend', pending: 1, open: 1 }),
      item('m_resp', { requestId: 'm_resp', pending: 0, open: 1 }), // respondido, não resolvido
      item('m_res', { requestId: 'm_res', pending: 0, open: 0 }),
      item('m_old', { requestId: 'm_old', pending: 0, origin: { projectId: 'p', url: 'http://x' } }), // origem antiga, sem `open`
    ]
    const { host, calls } = await mount(undefined, threads)
    expect(host.querySelector('[data-test="archive-resolved"]')).toBeNull()
    host.querySelector<HTMLButtonElement>('[data-testid="messages-menu"]')!.click()
    await flush()
    expect(host.querySelector('[data-test="resolved-count"]')?.textContent).toBe('2')
    host.querySelector<HTMLButtonElement>('[data-test="archive-resolved"]')!.click()
    await flush()
    expect(calls.filter((call) => call.path.endsWith('/archive')).map((call) => call.path)).toEqual(['/messages/info/archive', '/messages/m_res/archive'])
  })

  it('📬 Não lidas junta a caixa e as arquivadas; o selo do sino conta os Pendentes, não as não lidas', async () => {
    const make = (id: string, patch: object) => ({ ...thread, id, last: { ...agentMessage, id }, unread: 0, ...patch })
    const { host } = await mount(undefined, [
      make('aviso', { title: 'Aviso lido' }),
      make('m_novo', { title: 'Pedido novo', requestId: 'm_novo', open: 1, unread: 1 }),
      make('m_feito', { title: 'Resolvido na caixa', requestId: 'm_feito', open: 0, unread: 4 }),
      make('m_arq', { title: 'Resolvido arquivado', requestId: 'm_arq', open: 0, unread: 2, archived: true }),
    ])
    const count = (id: string) => host.querySelector(`[data-test="filter-${id}"]`)?.textContent?.replace(/\D/g, '')
    expect([count('open'), count('unread')]).toEqual(['2', '3'])
    expect(useMessagesStore().totalPending).toBe(2)
    host.querySelector<HTMLButtonElement>('[data-test="filter-unread"]')!.click()
    await flush()
    const text = host.querySelector('[data-test="messages-list"]')?.textContent
    for (const title of ['Pedido novo', 'Resolvido na caixa', 'Resolvido arquivado']) expect(text).toContain(title)
    expect(text).not.toContain('Aviso lido')
  })

  it('o filtro Arquivadas leva às arquivadas e Todos volta; sem resolvidas, o menu não aparece', async () => {
    const { host, calls } = await mount()
    expect(host.querySelector('[data-testid="messages-menu"]')).toBeNull()
    host.querySelector<HTMLButtonElement>('[data-test="filter-archived"]')!.click()
    await flush()
    expect(calls.some((call) => call.path === '/messages' && (call.init?.query as Record<string, unknown> | undefined)?.archived === 1)).toBe(true)
    expect(host.querySelector('h1')?.textContent).toBe('Arquivadas')
    host.querySelector<HTMLButtonElement>('[data-test="filter-all"]')!.click()
    await flush()
    expect(host.querySelector('h1')?.textContent).toBe('Mensagens')
  })

  it('na tela estreita o fio aberto também arquiva (pela barra de cima)', async () => {
    const { host } = await mount('s1')
    expect(host.querySelector('[data-test="thread-header"]')?.className).not.toContain('max-lg:hidden')
    expect(host.querySelector('[data-test="thread-archive"]')).not.toBeNull()
  })

  describe('📌 cada pedido é um item', () => {
    const pending = { ...agentMessage, id: 'm1', status: 'pending' }
    const person = { id: 'p1', conversationId: 's1', agentId: 'zeus', from: 'person', body: 'Pode', level: 'info', createdAt: '2026-11-19T11:00:00Z', replyTo: 'm1' }
    const back = { ...agentMessage, id: 'm9', title: undefined, body: 'Subi.', level: 'info', turn: undefined, replyTo: 'm1', createdAt: '2026-11-19T11:05:00Z' }
    const info = { ...agentMessage, id: 'm4', title: 'Aviso', level: 'info', createdAt: '2026-11-19T10:07:00Z' }
    const item = { ...thread, id: 'm1', requestId: 'm1', pending: 1 }

    const served = {
      '/messages/m1': { messages: [pending, person, back] },
      '/messages/m1/reply': { queued: false },
      '/messages/m1/m1/status': { status: 'resolved', pending: 0 },
      '/conversations/s1/turns': { turns: [] },
    }

    it('o item do pedido: o pedido, a resposta e o retorno do agente; o contexto vai para a conversa de origem', async () => {
      const { host, calls } = await mount('m1', [item], [], served)
      expect(host.querySelectorAll('[data-test="message-agent"]')).toHaveLength(2)
      expect(host.querySelectorAll('[data-test="message-person"]')).toHaveLength(1)
      expect(host.querySelector('[data-test="message-status-pending"]')?.textContent).toContain('Pendente')
      expect(host.querySelector('[data-test="thread-pending"]')?.textContent).toContain('1 pendente')
      expect(host.querySelector('[data-testid=list-row-link]')?.getAttribute('href')).toBe('/messages/m1')
      expect(calls.some((call) => call.path === '/conversations/s1/turns')).toBe(true)
      expect(host.querySelector('[data-test="message-open-turn"]')?.getAttribute('href')).toBe('/c/s1?turn=4')
    })

    it('Responder vai pelo id do pedido; Marcar resolvido muda o estado dele e tira a contagem', async () => {
      const { host, calls } = await mount('m1', [item], [], served)
      const box = host.querySelector<HTMLTextAreaElement>('[data-test="message-reply"]')!
      box.value = 'Liberado.'
      box.dispatchEvent(new Event('input'))
      await nextTick()
      host.querySelector('form')!.dispatchEvent(new Event('submit'))
      await flush()
      expect(calls.find((call) => call.path === '/messages/m1/reply')?.init).toMatchObject({ method: 'POST', body: { message: 'Liberado.' } })
      host.querySelector<HTMLButtonElement>('[data-test="message-resolve"]')!.click()
      await flush()
      expect(calls.find((call) => call.path === '/messages/m1/m1/status')?.init).toMatchObject({ method: 'PUT', body: { status: 'resolved' } })
      expect(host.querySelector('[data-test="message-status-resolved"]')).not.toBeNull()
      expect(host.querySelector('[data-test="thread-pending"]')).toBeNull()
    })

    it('✅ resolver fica só no cabeçalho do item: a caixa de resposta não tem mais "Responder e resolver"', async () => {
      const { host } = await mount('m1', [{ ...item, open: 1 }], [], served)
      expect(host.querySelector('[data-test="message-reply-resolve"]')).toBeNull()
      expect(host.querySelector('[data-test="thread-resolve"]')).not.toBeNull()
    })

    it('✅ o selo verde "Resolvido" diz quem resolveu e quando; a linha mostra o estado resolvido', async () => {
      const done = { ...pending, status: 'resolved', resolvedBy: 'agent', resolvedAt: '2026-11-19T12:00:00Z' }
      const { host } = await mount('m1', [{ ...item, pending: 0, open: 0 }], [], { ...served, '/messages/m1': { messages: [done, person] } })
      const badge = host.querySelector('[data-test="message-status-resolved"]')!
      expect(badge.className).toContain('badge-ok')
      expect(badge.textContent).toContain('Resolvido · pelo agente')
      // A lista abre nos Pendentes: a linha resolvida está nos Resolvidos.
      host.querySelector<HTMLButtonElement>('[data-test="filter-resolved"]')!.click()
      await flush()
      expect(host.querySelector('[data-test="thread-resolved"]')).not.toBeNull()
      expect(host.querySelector('[data-test="message-reply-resolve"]')).toBeNull()
    })

    it('🏷️ o cabeçalho mostra o estado do pedido e o botão contrário: Resolvido → Reabrir; Arquivado → Desarquivar', async () => {
      const done = { ...pending, status: 'resolved', resolvedBy: 'agent', resolvedAt: '2026-11-19T12:00:00Z' }
      const { host, calls } = await mount('m1', [{ ...item, pending: 0, open: 0 }], [], { ...served, '/messages/m1': { messages: [done, person] } })
      expect(host.querySelector('[data-test="thread-status"]')?.textContent).toContain('Resolvido · pelo agente')
      expect(host.querySelector('[data-test="thread-resolve"]')).toBeNull()
      expect(host.querySelector('[data-test="thread-archive"]')?.getAttribute('title')).toBe('Arquivar')
      host.querySelector<HTMLButtonElement>('[data-test="thread-reopen"]')!.click()
      await flush()
      expect(calls.find((call) => call.path === '/messages/m1/m1/status')?.init).toMatchObject({ method: 'PUT', body: { status: 'pending' } })
    })

    it('🔎 os filtros sobre a caixa e as arquivadas juntas: Todos é tudo, cada um com a sua contagem', async () => {
      const open = { ...item, id: 'm2', requestId: 'm2', title: 'Em aberto', open: 1, last: { ...agentMessage, id: 'm2' } }
      const closed = { ...item, id: 'm3', requestId: 'm3', title: 'Fechado', pending: 0, open: 0, archived: true, last: { ...agentMessage, id: 'm3' } }
      const { host, calls } = await mount(undefined, [open, closed])
      expect(calls.some((call) => call.path === '/messages' && (call.init?.query as Record<string, unknown> | undefined)?.archived === 1)).toBe(true)
      const rows = () => [...host.querySelectorAll('[data-testid=list-row-link]')].map((row) => row.getAttribute('href'))
      const count = (id: string) => host.querySelector(`[data-test="filter-${id}"]`)?.textContent?.replace(/\D/g, '')
      expect([count('open'), count('resolved'), count('all'), count('archived')]).toEqual(['1', '1', '2', '1'])
      // Abre nas Não lidas, que é a primeira guia.
      expect(host.querySelector('[data-test="messages-filter"] button')?.getAttribute('data-test')).toBe('filter-unread')
      expect(rows()).toEqual(['/messages/m2', '/messages/m3'])
      host.querySelector<HTMLButtonElement>('[data-test="filter-open"]')!.click()
      await flush()
      expect(rows()).toEqual(['/messages/m2'])
      host.querySelector<HTMLButtonElement>('[data-test="filter-all"]')!.click()
      await flush()
      expect(rows()).toEqual(['/messages/m2', '/messages/m3'])
      host.querySelector<HTMLButtonElement>('[data-test="filter-open"]')!.click()
      await flush()
      expect(rows()).toEqual(['/messages/m2'])
      host.querySelector<HTMLButtonElement>('[data-test="filter-resolved"]')!.click()
      await flush()
      expect(rows()).toEqual(['/messages/m3'])
    })

    it('o item da conversa mostra só os avisos (o pedido fica no item dele)', async () => {
      const { host } = await mount('s1', [thread, item], [pending, info])
      const cards = [...host.querySelectorAll('[data-test="message-agent"]')]
      expect(cards).toHaveLength(1)
      expect(cards[0].textContent).toContain('Aviso')
    })

    it('o link antigo com o id da conversa leva ao pedido dela', async () => {
      const { router } = await mount('s1', [item], [pending], served)
      await flush()
      expect(router.currentRoute.value.path).toBe('/messages/m1')
    })
  })
})

describe('Mensagens: item de projeto conectado', () => {
  const remote = { ...thread, id: 'm_r1', conversationId: 'c_origem', origin: { projectId: 'logiccus', url: 'http://servidor:3000/v1' } }
  const remoteMessage = { ...agentMessage, id: 'm_r1', conversationId: 'c_origem', status: 'pending' }

  it('não pede o contexto à conversa local e o link abre a conversa na origem, em outra aba', async () => {
    const { host, calls } = await mount('m_r1', [remote], [remoteMessage], {
      '/messages/m_r1': { messages: [remoteMessage] },
      '/messages/m_r1/read': { unread: 0 },
    })
    expect(calls.some((call) => call.path.endsWith('/turns'))).toBe(false)
    expect(host.querySelector('[data-test="message-context"]')).toBeNull()
    const link = host.querySelector('[data-test="message-open-origin"]')
    expect(link?.getAttribute('href')).toBe('http://servidor:3000/c/c_origem?turn=4')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(host.querySelector('[data-test="thread-open"]')?.getAttribute('href')).toBe('http://servidor:3000/c/c_origem?turn=4')
    expect(host.querySelector('[data-test="message-open-turn"]')).toBeNull()
  })

  it('resolver e responder usam as mesmas rotas daqui', async () => {
    const { calls } = await mount('m_r1', [remote], [remoteMessage], {
      '/messages/m_r1': { messages: [remoteMessage] },
      '/messages/m_r1/read': { unread: 0 },
      '/messages/m_r1/reply': { queued: false },
    })
    const store = (await import('@/stores/messages')).useMessagesStore()
    await store.reply('m_r1', 'Pode seguir')
    await store.setStatus('m_r1', 'm_r1', 'resolved')
    expect(calls.map((call) => call.path)).toEqual(expect.arrayContaining(['/messages/m_r1/reply', '/messages/m_r1/m_r1/status']))
  })
})

describe('🌐 mensagem de outro servidor salvo', () => {
  afterEach(() => {
    delete (globalThis as { webkit?: unknown }).webkit
    forgetServers()
  })

  it('tem o mesmo ícone no topo: o app leva a janela à conversa de lá, no projeto e no turno', async () => {
    const message = { ...agentMessage, conversationId: 'c_la' }
    const remote = { ...thread, id: 'c_la', conversationId: 'c_la', projectId: 'beta', last: message }
    const ok = (result: unknown) => ({ status: 200, body: { ok: true, result } })
    const post = vi.fn(async (sent: { op: string; path?: string }) => {
      if (sent.op !== 'request')
        return {
          current: 'local',
          manage: true,
          servers: [
            { id: 'local', name: 'Este Mac', local: true },
            { id: 's4', name: 'Servidor 4' },
          ],
        }
      if (sent.path === '/v1/messages') return ok({ threads: [remote], unread: 0, pending: 0 })
      if (sent.path === '/v1/messages?archived=1') return ok({ threads: [] })
      if (sent.path === '/v1/messages/c_la') return ok({ messages: [message] })
      if (sent.path === '/v1/projects') return ok([{ id: 'beta', name: 'Beta' }])
      return ok({ unread: 0 })
    })
    ;(globalThis as { webkit?: unknown }).webkit = { messageHandlers: { gatewayServers: { postMessage: post } } }
    const { host } = await mount('s4::c_la', [])
    await vi.waitFor(() => expect(host.querySelector('[data-test="thread-open"]')).not.toBeNull())
    await flush()
    const open = host.querySelector<HTMLButtonElement>('[data-test="thread-open"]')!
    expect(open.title).toBe('Abrir na conversa')
    open.click()
    await flush()
    expect(post).toHaveBeenCalledWith({ op: 'switch', id: 's4', path: 'c/c_la', project: 'beta', turn: 4 })
  })
})
