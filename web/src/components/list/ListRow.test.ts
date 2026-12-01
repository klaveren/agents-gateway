import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { openRowId } from '@/composables/useOpenRow'
import ListRow from './ListRow.vue'
import type { IRowAction } from './rowActions'

let app: App | undefined

async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}

async function mount(props: Record<string, unknown> = {}, slots: Record<string, () => unknown> = {}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  await router.push('/')
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(ListRow, { rowId: 'r1', title: 'Título', ...props }, slots as never) })
  app.use(pinia).use(router).mount(host)
  await flush()
  Object.defineProperty(host.querySelector('[data-testid=list-row]')!, 'offsetWidth', { value: 400 })
  return host
}

function fire(el: Element, type: string, init: MouseEventInit = {}) {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
}

async function drag(slide: Element, from: number, to: number) {
  fire(slide, 'pointerdown', { clientX: from, clientY: 10 })
  fire(slide, 'pointermove', { clientX: (from + to) / 2, clientY: 10 })
  fire(slide, 'pointermove', { clientX: to, clientY: 10 })
  fire(slide, 'pointerup', { clientX: to, clientY: 10 })
  await flush()
}

const action = (id: string, over: Partial<IRowAction> = {}): IRowAction => ({ id, label: id.toUpperCase(), icon: 'archive', handler: vi.fn(), ...over })

beforeEach(() => {
  openRowId.value = undefined
})
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

describe('ListRow: menu', () => {
  it('lista só as ações visíveis, com o tom de cada uma, e roda o handler fechando o menu', async () => {
    const archive = action('archive')
    const host = await mount({ actions: [archive, action('hidden', { visible: false }), action('delete', { tone: 'danger' })] })
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    expect(document.body.querySelector('[data-action=menu-hidden]')).toBeNull()
    expect(document.body.querySelector('[data-action=menu-delete]')!.className).toContain('text-rose-300')
    expect(document.body.querySelector('[data-action=menu-archive]')!.className).not.toContain('text-rose-300')
    document.body.querySelector<HTMLElement>('[data-action=menu-archive]')!.click()
    await flush()
    expect(archive.handler).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[role=menu]')).toBeNull()
  })

  it('keepOpen mantém o menu até o handler chamar close()', async () => {
    const copy = action('copy', { keepOpen: true, handler: ({ close }) => close() })
    const host = await mount({ actions: [copy] })
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    document.body.querySelector<HTMLElement>('[data-action=menu-copy]')!.click()
    await flush()
    expect(document.body.querySelector('[role=menu]')).toBeNull()
  })

  it('sem ação visível, não há botão de menu; o erro da ação aparece no menu', async () => {
    const none = await mount({ actions: [action('x', { visible: false })] })
    expect(none.querySelector('[data-action=menu]')).toBeNull()
    app?.unmount()
    document.body.innerHTML = ''
    const host = await mount({ actions: [action('x')], menuError: 'falhou' })
    host.querySelector<HTMLElement>('[data-action=menu]')!.click()
    await flush()
    expect(document.body.querySelector('[data-testid=list-row-menu-error]')!.textContent).toBe('falhou')
  })
})

describe('ListRow: deslizar', () => {
  const swipeActions = () => [action('archive', { swipe: true }), action('delete', { swipe: true, tone: 'danger' }), action('rename')]

  it('só as ações com swipe ficam atrás da linha; passar da metade deixa aberta', async () => {
    const host = await mount({ actions: swipeActions() })
    const slide = host.querySelector<HTMLElement>('[data-testid=list-row-slide]')!
    const behind = host.querySelector('[data-testid=list-row-actions]')!
    expect(behind.querySelectorAll('button')).toHaveLength(2)
    expect(behind.classList.contains('invisible')).toBe(true)
    await drag(slide, 300, 200)
    expect(slide.style.transform).toBe('translateX(-144px)')
    expect(openRowId.value).toBe('r1')
    expect(behind.classList.contains('invisible')).toBe(false)
  })

  it('um arrasto curto volta; deslizar até o fim roda a primeira ação', async () => {
    const actions = swipeActions()
    const host = await mount({ actions })
    const slide = host.querySelector<HTMLElement>('[data-testid=list-row-slide]')!
    await drag(slide, 300, 260)
    expect(slide.style.transform).toBe('translateX(0px)')
    await drag(slide, 390, 50)
    expect(actions[0].handler).toHaveBeenCalledTimes(1)
    expect(actions[1].handler).not.toHaveBeenCalled()
  })

  it('o botão atrás da linha roda a ação; sem swipe, não há o que revelar', async () => {
    const actions = swipeActions()
    const host = await mount({ actions })
    host.querySelector<HTMLElement>('[data-action=delete]')!.click()
    expect(actions[1].handler).toHaveBeenCalledTimes(1)
    app?.unmount()
    document.body.innerHTML = ''
    const plain = await mount({ actions: [action('rename')] })
    expect(plain.querySelector('[data-testid=list-row-actions]')).toBeNull()
    await drag(plain.querySelector('[data-testid=list-row-slide]')!, 300, 100)
    expect(plain.querySelector<HTMLElement>('[data-testid=list-row-slide]')!.style.transform).toBe('translateX(0px)')
  })
})

describe('ListRow: indicadores', () => {
  it('bolinha de não lida, contador, execução e classificação', async () => {
    const dot = await mount({ unread: true, running: true, classificationColor: 'bg-rose-400', classificationLabel: 'Urgente' })
    expect(dot.querySelector('[data-testid=list-row-unread]')!.textContent?.trim()).toBe('')
    expect(dot.querySelector('[data-testid=list-row-running]')).not.toBeNull()
    expect(dot.querySelector('[data-testid=list-row-classification]')!.getAttribute('title')).toBe('Urgente')
    app?.unmount()
    document.body.innerHTML = ''
    const count = await mount({ unread: true, unreadCount: 3 })
    expect(count.querySelector('[data-testid=list-row-unread]')!.textContent?.trim()).toBe('3')
    app?.unmount()
    document.body.innerHTML = ''
    const quiet = await mount({ active: true })
    expect(quiet.querySelector('[data-testid=list-row-unread]')).toBeNull()
    expect(quiet.querySelector('[data-testid=list-row-running]')).toBeNull()
    expect(quiet.querySelector('[data-testid=list-row-link]')!.className).toContain('bg-emerald-500/15')
  })

  it('sem `to`, a linha é um botão que emite select', async () => {
    const onSelect = vi.fn()
    const host = await mount({ onSelect })
    const link = host.querySelector<HTMLElement>('[data-testid=list-row-link]')!
    expect(link.tagName).toBe('BUTTON')
    link.click()
    expect(onSelect).toHaveBeenCalled()
  })
})
