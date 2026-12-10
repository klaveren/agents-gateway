import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { openRowId } from '@/composables/useOpenRow'
import { api } from '@/lib/api'
import type { IConversation } from '@/lib/types'
import { useConversationsStore } from '@/stores/conversations'
import ConversationList from './ConversationList.vue'
import ConversationRow from './ConversationRow.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn(), openStream: vi.fn() }))

const conversation = (id: string, over: Partial<IConversation> = {}): IConversation => ({
  id,
  agentId: 'agente-a',
  provider: 'google',
  mode: 'chat',
  model: 'm',
  title: `Conversa ${id}`,
  createdAt: '2026-11-01T10:00:00Z',
  updatedAt: '2026-11-01T10:00:00Z',
  turns: 1,
  usage: {},
  shared: false,
  ...over,
})

let app: App | undefined

vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    disconnect() {}
  },
)
let router: Router

async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}

async function mount(component: object, props: Record<string, unknown> = {}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  await router.push('/')
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(component, props) })
  app.use(pinia).use(router).mount(host)
  await flush()
  return host
}

/** jsdom não mede layout: a linha tem 400px de largura (as ações, 144px; metade = 72px; 70% = 280px). */
function sized(host: HTMLElement) {
  const row = host.querySelector<HTMLElement>('[data-testid=conversation-row]')!
  Object.defineProperty(row, 'offsetWidth', { value: 400 })
  return host.querySelector<HTMLElement>('[data-testid=list-row-slide]')!
}

function fire(el: Element, type: string, init: MouseEventInit & { deltaX?: number; deltaY?: number } = {}) {
  const event = type === 'wheel' ? new WheelEvent(type, { bubbles: true, cancelable: true, ...init }) : new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
  el.dispatchEvent(event)
  return event
}

async function drag(slide: Element, from: number, to: number) {
  fire(slide, 'pointerdown', { clientX: from, clientY: 10 })
  fire(slide, 'pointermove', { clientX: (from + to) / 2, clientY: 10 })
  fire(slide, 'pointermove', { clientX: to, clientY: 10 })
  fire(slide, 'pointerup', { clientX: to, clientY: 10 })
  await flush()
}

const offsetOf = (slide: HTMLElement) => slide.style.transform

beforeEach(() => {
  vi.mocked(api).mockReset()
  vi.mocked(api).mockResolvedValue({})
  openRowId.value = undefined
})

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

const rowProps = (over: Record<string, unknown> = {}) => ({ conversation: conversation('a'), active: false, unread: false, showOwner: false, ...over })

describe('ConversationRow: deslizar', () => {
  it('passar da metade das ações deixa a linha aberta', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)

    // No lugar, as ações ficam invisíveis: cobertas, vazavam um fio de cor na borda arredondada da linha.
    const actions = host.querySelector('[data-testid="list-row-actions"]')!
    expect(actions.classList.contains('invisible')).toBe(true)

    await drag(slide, 300, 200)

    expect(offsetOf(slide)).toBe('translateX(-144px)')
    expect(openRowId.value).toBe('a')
    expect(actions.classList.contains('invisible')).toBe(false)
  })

  it('um arrasto curto volta ao lugar', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)

    await drag(slide, 300, 260)

    expect(offsetOf(slide)).toBe('translateX(0px)')
    expect(openRowId.value).toBeUndefined()
    expect(host.querySelector('[data-testid="list-row-actions"]')!.classList.contains('invisible')).toBe(true)
  })

  it('deslizar até o fim arquiva na hora', async () => {
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a')]
    const slide = sized(host)

    await drag(slide, 390, 50)

    expect(api).toHaveBeenCalledWith('/conversations/a/archive', { method: 'PUT', body: { archived: true } })
    expect(store.items).toEqual([])
  })

  it('abrir outra linha fecha a que estava aberta', async () => {
    const host = await mount({ render: () => h('div', [h(ConversationRow, rowProps()), h(ConversationRow, rowProps({ conversation: conversation('b') }))]) })
    const [one, two] = [...host.querySelectorAll<HTMLElement>('[data-testid=list-row-slide]')]

    await drag(one!, 300, 200)
    expect(openRowId.value).toBe('a')
    await drag(two!, 300, 200)

    expect(openRowId.value).toBe('b')
    expect(offsetOf(one!)).toBe('translateX(0px)')
  })

  it('o trackpad (wheel horizontal) abre ao assentar', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)
    vi.useFakeTimers()
    try {
      const event = fire(slide, 'wheel', { deltaX: 60, deltaY: 1 })
      fire(slide, 'wheel', { deltaX: 60, deltaY: 1 })
      expect(event.defaultPrevented).toBe(true)
      vi.advanceTimersByTime(200)
      await nextTick()

      expect(offsetOf(slide)).toBe('translateX(-144px)')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a rolagem vertical não é com a linha', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)

    const event = fire(slide, 'wheel', { deltaX: 2, deltaY: 40 })

    expect(event.defaultPrevented).toBe(false)
    expect(offsetOf(slide)).toBe('translateX(0px)')
  })
})

describe('ConversationRow: clique', () => {
  it('fechada, o clique abre a conversa', async () => {
    const host = await mount(ConversationRow, rowProps())
    sized(host)

    host.querySelector<HTMLElement>('a')!.click()
    await flush()

    expect(router.currentRoute.value.fullPath).toBe('/c/a')
  })

  it('aberta, o clique só fecha — não navega', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)
    await drag(slide, 300, 200)
    await new Promise((resolve) => setTimeout(resolve, 5))

    host.querySelector<HTMLElement>('a')!.click()
    await flush()

    expect(router.currentRoute.value.fullPath).toBe('/')
    expect(offsetOf(slide)).toBe('translateX(0px)')
  })

  it('o clique que vem logo depois de arrastar não navega', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)
    fire(slide, 'pointerdown', { clientX: 300, clientY: 10 })
    fire(slide, 'pointermove', { clientX: 280, clientY: 10 })
    fire(slide, 'pointerup', { clientX: 280, clientY: 10 })

    host.querySelector<HTMLElement>('a')!.click()
    await flush()

    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it('um toque parado (sem passar do limite) ainda é clique', async () => {
    const host = await mount(ConversationRow, rowProps())
    const slide = sized(host)
    fire(slide, 'pointerdown', { clientX: 300, clientY: 10 })
    fire(slide, 'pointermove', { clientX: 297, clientY: 11 })
    fire(slide, 'pointerup', { clientX: 297, clientY: 11 })

    host.querySelector<HTMLElement>('a')!.click()
    await flush()

    expect(router.currentRoute.value.fullPath).toBe('/c/a')
  })
})

describe('ConversationRow: ações', () => {
  it('Arquivar chama o PUT e tira a linha da lista', async () => {
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a'), conversation('b')]
    store.archivedCount = 0

    host.querySelector<HTMLElement>('[data-action=archive]')!.click()
    await flush()

    expect(api).toHaveBeenCalledWith('/conversations/a/archive', { method: 'PUT', body: { archived: true } })
    expect(store.items.map((item) => item.id)).toEqual(['b'])
    expect(store.archivedCount).toBe(1)
  })

  it('se o servidor recusar, a linha volta e a mensagem aparece', async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error('sem permissão'))
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a')]

    host.querySelector<HTMLElement>('[data-action=archive]')!.click()
    await flush()

    expect(store.items.map((item) => item.id)).toEqual(['a'])
    expect(store.archivedCount).toBe(0)
    expect(store.actionError).toContain('sem permissão')
  })

  it('Apagar pergunta antes; só confirmar chama o DELETE', async () => {
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a')]

    host.querySelector<HTMLElement>('[data-action=delete]')!.click()
    await flush()
    expect(document.body.textContent).toContain('Apagar esta conversa?')
    expect(api).not.toHaveBeenCalled()

    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>('[role=alertdialog] button')].find((button) => button.textContent?.trim() === 'Apagar')!
    confirm.click()
    await flush()

    expect(api).toHaveBeenCalledWith('/conversations/a', { method: 'DELETE' })
    expect(store.items).toEqual([])
  })

  it('cancelar não apaga nada', async () => {
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a')]

    host.querySelector<HTMLElement>('[data-action=delete]')!.click()
    await flush()
    const cancel = [...document.body.querySelectorAll<HTMLButtonElement>('[role=alertdialog] button')].find((button) => button.textContent?.trim() === 'Cancelar')!
    cancel.click()
    await flush()

    expect(api).not.toHaveBeenCalled()
    expect(store.items).toHaveLength(1)
  })

  it('o menu ⋯ tem as mesmas duas ações', async () => {
    const host = await mount(ConversationRow, rowProps())
    const store = useConversationsStore()
    store.items = [conversation('a')]

    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    // O menu vai para o `body` (fora da linha, para nenhum `overflow` o cortar).
    expect(host.querySelector('[data-action=menu-delete]')).toBeNull()
    expect(document.body.querySelector('[data-action=menu-delete]')).not.toBeNull()
    document.body.querySelector<HTMLElement>('[data-action=menu-archive]')!.click()
    await flush()

    expect(api).toHaveBeenCalledWith('/conversations/a/archive', { method: 'PUT', body: { archived: true } })
  })

  it('Copiar id põe o id da conversa na área de transferência', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const host = await mount(ConversationRow, rowProps())
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    document.body.querySelector<HTMLElement>('[data-action=menu-copy-id]')!.click()
    await flush()
    expect(writeText).toHaveBeenCalledWith('a')
    expect(document.body.querySelector('[data-action=menu-copy-id]')?.textContent).toContain('ID copiado')
  })

  it('⏰ Cancelar despertadores só aparece com vigia e apaga só os despertadores ativos', async () => {
    const plain = await mount(ConversationRow, rowProps())
    plain.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    expect(document.body.querySelector('[data-action=menu-cancel-timers]')).toBeNull()
    app?.unmount()
    app = undefined
    document.body.innerHTML = ''

    vi.mocked(api).mockImplementation(async (path: string) =>
      path === '/sessions/a/watches'
        ? ({
            watches: [
              { id: 'w1', kind: 'timer', status: 'active' },
              { id: 'w2', kind: 'command', status: 'active' },
              { id: 'w3', kind: 'timer', status: 'met' },
            ],
          } as never)
        : (undefined as never),
    )
    const host = await mount(ConversationRow, rowProps({ activity: { watches: 2 } }))
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    document.body.querySelector<HTMLElement>('[data-action=menu-cancel-timers]')!.click()
    await flush()
    expect(api).toHaveBeenCalledWith('/sessions/a/watches/w1', { method: 'DELETE' })
    expect(api).not.toHaveBeenCalledWith('/sessions/a/watches/w2', { method: 'DELETE' })
    expect(api).not.toHaveBeenCalledWith('/sessions/a/watches/w3', { method: 'DELETE' })
  })

  it('✏️ Renomear abre o campo na linha; Enter grava (PATCH) e a lista mostra o novo título; Esc desiste', async () => {
    vi.mocked(api).mockResolvedValue(undefined as never)
    const host = await mount(ConversationRow, rowProps())
    useConversationsStore().items = [conversation('a')]
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    document.body.querySelector<HTMLElement>('[data-action=menu-rename]')!.click()
    await flush()
    const input = host.querySelector<HTMLInputElement>('[data-test=row-title-input]')!
    expect(input.value).toBe('Conversa a')
    input.value = 'Novo nome'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await flush()
    expect(api).toHaveBeenCalledWith('/conversations/a', { method: 'PATCH', body: { title: 'Novo nome' } })
    expect(useConversationsStore().items[0]!.title).toBe('Novo nome')
    expect(host.querySelector('[data-test=row-title-input]')).toBeNull()
  })

  it('nas arquivadas, o botão é Desarquivar e volta para a caixa de entrada', async () => {
    const archived = conversation('z', { archivedAt: '2026-11-02T10:00:00Z' })
    const host = await mount(ConversationRow, rowProps({ conversation: archived, archived: true }))
    const store = useConversationsStore()
    store.archivedItems = [archived]
    store.archivedCount = 1

    expect(host.querySelector('[data-action=archive]')!.textContent).toContain('Desarquivar')
    host.querySelector<HTMLElement>('[data-action=archive]')!.click()
    await flush()

    expect(api).toHaveBeenCalledWith('/conversations/z/archive', { method: 'PUT', body: { archived: false } })
    expect(store.archivedItems).toEqual([])
    expect(store.archivedCount).toBe(0)
    expect(store.items.map((item) => item.id)).toEqual(['z'])
  })
})

describe('ConversationList: Arquivadas', () => {
  it('o botão só aparece com arquivadas, mostra a contagem e troca a lista na mesma tela', async () => {
    vi.mocked(api).mockImplementation(async (path: string, options?: { query?: Record<string, unknown> }) => {
      if (path === '/conversations' && options?.query?.archived) return { sessions: [conversation('z', { archivedAt: '2026-11-02T10:00:00Z', title: 'Velha' })] }
      return { sessions: [conversation('a')], archivedCount: 3 }
    })
    const host = await mount(ConversationList)
    const store = useConversationsStore()

    expect(host.querySelector('[data-testid=list-menu]')).toBeNull()
    await store.load(false)
    await flush()
    // As arquivadas moram no menu de três pontos.
    host.querySelector<HTMLElement>('[data-testid=list-menu]')!.click()
    await flush()
    expect(host.querySelector('[data-testid=archived-count]')!.textContent?.trim()).toBe('3')

    host.querySelector<HTMLElement>('[data-testid=archived-toggle]')!.click()
    await flush()
    expect(host.textContent).toContain('Velha')
    expect(host.textContent).not.toContain('Conversa a')
    expect(host.querySelector('input[type=search]')).not.toBeNull()
    expect(host.querySelector('[data-action=archive]')!.textContent).toContain('Desarquivar')

    host.querySelector<HTMLElement>('[data-testid=list-menu]')!.click()
    await flush()
    host.querySelector<HTMLElement>('[data-testid=archived-toggle]')!.click()
    await flush()
    expect(host.textContent).toContain('Conversa a')
  })

  it('sem arquivadas (e sem ser admin), o menu não aparece', async () => {
    vi.mocked(api).mockResolvedValue({ sessions: [conversation('a')], archivedCount: 0 })
    const host = await mount(ConversationList)
    await useConversationsStore().load(false)
    await flush()

    expect(host.querySelector('[data-testid=list-menu]')).toBeNull()
  })
})

describe('ConversationRow: o que roda em segundo plano', () => {
  it('⚖️ agentes trabalhando, processos e vigias viram selos com o que querem dizer; sem nada, nenhum', async () => {
    const host = await mount(ConversationRow, rowProps({ activity: { agents: 2, processes: 1, watches: 1 } }))
    const badges = [...host.querySelectorAll<HTMLElement>('[data-activity]')]
    expect(badges.map((badge) => [badge.dataset.activity, badge.textContent?.trim()])).toEqual([
      ['agents', '2'],
      ['processes', ''],
      ['watches', ''],
    ])
    expect(badges[0].title).toBe('2 agentes trabalhando num pedido desta conversa')
    expect(badges[2].title).toBe('1 vigia armada: o gateway confere e acorda a conversa')
    app?.unmount()
    const quiet = await mount(ConversationRow, rowProps())
    expect(quiet.querySelector('[data-test="row-activity"]')).toBeNull()
  })

  it('📋 planos esperando (1/3, em âmbar) e os itens do quadro em andamento', async () => {
    const host = await mount(ConversationRow, rowProps({ activity: { agents: 0, processes: 0, watches: 0, plans: { waiting: 1, total: 3 }, doing: 4 } }))
    const badges = [...host.querySelectorAll<HTMLElement>('[data-activity]')]
    expect(badges.map((badge) => [badge.dataset.activity, badge.textContent?.trim()])).toEqual([
      ['plans', '1/3'],
      ['doing', '4'],
    ])
    expect(badges[0].className).toContain('text-amber-300')
    expect(badges[1].title).toBe('Quadro: 4 itens em andamento')
  })
})

describe('ConversationRow: selos com texto acessível', () => {
  it('♿ o selo "esperando/total" tem aria-label com o que significa', async () => {
    const host = await mount(ConversationRow, rowProps({ activity: { plans: { waiting: 2, total: 3 } } }))
    const badge = host.querySelector<HTMLElement>('[data-activity="plans"]')!
    expect(badge.getAttribute('role')).toBe('img')
    expect(badge.getAttribute('aria-label')).toBe('2 planos esperando a sua aprovação, de 3')
  })
})
