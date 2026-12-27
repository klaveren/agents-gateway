import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { IConversation, ITodoItem, IWatchItem } from '@/lib/types'
import { useConversationsStore } from '@/stores/conversations'
import ConversationBar from './ConversationBar.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn().mockResolvedValue([]) }))

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

const child = (id: string) => ({ id, agentId: 'zeus', title: `tarefa ${id}`, usage: { totalTokens: 10 } }) as unknown as IConversation
const wake: IWatchItem = { id: 'w', kind: 'timer', label: 'apagar a chave', status: 'active', createdAt: '2026-01-01T10:00:00Z', deadlineAt: '2099-01-01T10:00:00Z', checks: 0 }

async function mount(initial: { children?: IConversation[]; watches?: IWatchItem[]; todos?: ITodoItem[] }, running: string[] = []) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useConversationsStore().running = new Set(running)
  const props = reactive({ children: [], watches: [], todos: [], ...initial })
  const host = document.body.appendChild(document.createElement('div'))
  app = createApp({ render: () => h(ConversationBar, { ...props, showCost: false, stopWatch: async () => true }) })
  app.use(pinia).use(createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)', component: { render: () => null } }] }))
  app.mount(host)
  await nextTick()
  const text = (selector: string) => host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim()
  const click = async (id: string) => {
    host.querySelector<HTMLButtonElement>(`[data-test="${id}-toggle"]`)!.click()
    await nextTick()
  }
  return { host, props, text, click }
}

describe('ConversationBar', () => {
  it('nada a mostrar: a barra não existe; só aparece o que tem conteúdo', async () => {
    const empty = await mount({})
    expect(empty.host.querySelector('[data-test="conversation-bar"]')).toBeNull()
    app?.unmount()
    const { host } = await mount({ watches: [wake] })
    expect([...host.querySelectorAll('button')].map((button) => button.dataset.test)).toEqual(['watches-toggle'])
  })

  it('começa fechada (até com tarefa por fazer), abre uma por vez e o segundo clique fecha', async () => {
    const { host, text, click } = await mount({ children: [child('a'), child('b')], watches: [wake], todos: [{ title: 'Migrar', status: 'in_progress' }] }, ['b'])
    expect(['delegations', 'watches', 'todos'].map((id) => text(`[data-test="${id}-toggle"]`)?.replace(/ /g, ''))).toEqual(['Delegações1/2', 'Vigias1', 'Tarefas0/1'])
    // No celular o nome some (fica o ícone com o badge) e volta na seção aberta.
    const label = () => host.querySelector('[data-test="delegations-toggle"] > span')!.className
    expect(label()).toContain('@max-3xl:hidden')
    expect(host.querySelector('[data-test="delegations-toggle"]')?.getAttribute('aria-label')).toBe('Delegações: 1 de 2')
    expect(host.querySelectorAll('[data-test="section-active"]')).toHaveLength(2)
    expect(text('[data-test="conversation-now"]')).toBe('Migrar')
    expect(host.querySelector('ol, ul')).toBeNull()

    await click('delegations')
    expect(host.querySelectorAll('[data-child]')).toHaveLength(2)
    expect(label()).not.toContain('@max-3xl:hidden')
    await click('todos')
    expect(host.querySelector('[data-child]')).toBeNull()
    expect(text('[data-test="todos"]')).toContain('Migrar')
    expect(host.querySelector('[data-test="todos-toggle"]')?.getAttribute('aria-expanded')).toBe('true')
    await click('todos')
    expect(host.querySelector('[data-test="todos"]')).toBeNull()
  })

  it('o modelo entra na mesma barra: fechado fica escondido, sem perder o que mostra', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const host = document.body.appendChild(document.createElement('div'))
    app = createApp({
      render: () =>
        h(ConversationBar, { children: [], watches: [], todos: [], showCost: false, tunable: true, stopWatch: async () => true }, { model: () => h('i', 'modelo daqui') }),
    })
    app.use(pinia).mount(host)
    const detail = () => host.querySelector('i')!.parentElement as HTMLElement
    expect(detail().style.display).toBe('none')
    host.querySelector<HTMLButtonElement>('[data-test="model-toggle"]')!.click()
    await nextTick()
    expect(detail().style.display).toBe('')
  })

  it('os painéis e o menu ficam à direita: o clique avisa qual; na barra estreita só o que tem novidade', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const picked = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const tools = [
      { id: 'board', label: 'Board', icon: 'panel', count: 3, alert: '1 plano(s) esperando a sua aprovação' },
      { id: 'browser', label: 'Navegador', icon: 'globe', keys: '⌘⇧B', live: true },
      { id: 'files', label: 'Repositório', icon: 'folder' },
      { id: 'terminal', label: 'Terminal', icon: 'slash' },
    ] as const
    app = createApp({
      render: () =>
        h(
          ConversationBar,
          { children: [], watches: [], todos: [], showCost: false, stopWatch: async () => true, tools, tool: 'terminal', onTool: picked },
          { menu: () => h('b', 'menu') },
        ),
    })
    app.use(pinia).mount(host)
    const tool = (id: string) => host.querySelector<HTMLButtonElement>(`[data-test="tool-${id}"]`)!
    expect(tool('board').title).toBe('Board — 1 plano(s) esperando a sua aprovação')
    expect(tool('browser').title).toBe('Navegador (⌘⇧B)')
    expect(['board', 'browser', 'files', 'terminal'].map((id) => tool(id).className.includes('@max-3xl:hidden'))).toEqual([false, false, true, false])
    expect(tool('terminal').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('b')?.textContent).toBe('menu')
    tool('browser').click()
    expect(picked).toHaveBeenCalledWith('browser')
  })

  it('a seção aberta que esvazia fecha sozinha', async () => {
    const { host, props, click } = await mount({ watches: [wake], todos: [{ title: 'Migrar', status: 'done' }] })
    await click('watches')
    expect(host.querySelector('[data-test="watches"]')).not.toBeNull()
    props.watches = []
    await nextTick()
    expect(host.querySelector('[aria-expanded="true"]')).toBeNull()
  })
})
