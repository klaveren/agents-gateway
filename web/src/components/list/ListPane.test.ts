import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ListPane from './ListPane.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

async function mount(props: Record<string, unknown>, slots: Record<string, () => unknown> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  await router.push('/')
  const query = ref('')
  const tag = ref('')
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({
    render: () =>
      h(
        ListPane as never,
        { ...props, modelValue: query.value, 'onUpdate:modelValue': (v: string) => (query.value = v), tag: tag.value, 'onUpdate:tag': (v: string) => (tag.value = v) },
        slots as never,
      ),
  })
  app.use(router).mount(host)
  await nextTick()
  return { host, query, tag }
}

describe('ListPane', () => {
  it('título, contagem, botão de criar e busca com o placeholder', async () => {
    const { host, query } = await mount({ title: 'Agentes', count: 3, createTo: '/agents/new', createTitle: 'Novo agente', searchPlaceholder: 'Buscar agente…' })
    expect(host.querySelector('h1')!.textContent).toBe('Agentes')
    expect(host.querySelector('[data-test=list-count]')!.textContent).toBe('3')
    expect(host.querySelector('[data-testid=list-create]')!.getAttribute('href')).toBe('/agents/new')
    const input = host.querySelector<HTMLInputElement>('input[type=search]')!
    expect(input.placeholder).toBe('Buscar agente…')
    input.value = 'x'
    input.dispatchEvent(new Event('input'))
    expect(query.value).toBe('x')
  })

  it('sem busca e sem criar, não desenha nenhum dos dois; as tags dos itens viram filtro', async () => {
    const plain = await mount({ title: 'Fallback', searchable: false })
    expect(plain.host.querySelector('input')).toBeNull()
    expect(plain.host.querySelector('[data-testid=list-create]')).toBeNull()
    app?.unmount()
    document.body.innerHTML = ''
    const { host, tag } = await mount({ title: 'MCPs', tagItems: [{ tags: ['a', 'b'] }, { tags: ['a'] }] })
    const chips = [...host.querySelectorAll<HTMLElement>('.chip')]
    expect(chips.map((chip) => chip.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['a 2', 'b 1'])
    chips[0].click()
    expect(tag.value).toBe('a')
  })
})
