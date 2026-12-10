import { describe, expect, it, vi } from 'vitest'
import { onTabKey, tabIndexOf } from './useTabKeys'

function bar(count: number) {
  const list = document.createElement('div')
  const tabs = Array.from({ length: count }, () => {
    const tab = document.createElement('div')
    tab.setAttribute('role', 'tab')
    tab.tabIndex = -1
    list.appendChild(tab)
    return tab
  })
  document.body.appendChild(list)
  return tabs
}
function press(tabs: HTMLElement[], index: number, key: string, options: Parameters<typeof onTabKey>[2]) {
  const handler = (event: Event) => onTabKey(event as KeyboardEvent, index, options)
  tabs[index]!.addEventListener('keydown', handler, { once: true })
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  tabs[index]!.dispatchEvent(event)
  return event
}

describe('useTabKeys', () => {
  it('tabIndexOf: a acesa (ou a primeira, sem nenhuma) entra no Tab', () => {
    expect([0, 1, 2].map((i) => tabIndexOf(i, 1))).toEqual([-1, 0, -1])
    expect([0, 1, 2].map((i) => tabIndexOf(i, -1))).toEqual([0, -1, -1])
  })

  it('setas dão a volta, Home/End vão às pontas e o foco acompanha', async () => {
    const tabs = bar(3)
    const select = vi.fn()
    const options = { count: 3, select }
    press(tabs, 2, 'ArrowRight', options)
    await Promise.resolve()
    expect(document.activeElement).toBe(tabs[0])
    press(tabs, 0, 'ArrowLeft', options)
    await Promise.resolve()
    expect(document.activeElement).toBe(tabs[2])
    press(tabs, 1, 'Home', options)
    await Promise.resolve()
    expect(document.activeElement).toBe(tabs[0])
    press(tabs, 1, 'End', options)
    await Promise.resolve()
    expect(document.activeElement).toBe(tabs[2])
    expect(select).not.toHaveBeenCalled()
  })

  it('follow acende junto; Enter, Espaço e Delete agem na aba focada', () => {
    const tabs = bar(3)
    const select = vi.fn()
    const close = vi.fn()
    const options = { count: 3, select, close, follow: true }
    press(tabs, 0, 'ArrowRight', options)
    expect(select).toHaveBeenLastCalledWith(1)
    press(tabs, 2, 'Enter', options)
    expect(select).toHaveBeenLastCalledWith(2)
    press(tabs, 1, ' ', options)
    expect(select).toHaveBeenLastCalledWith(1)
    press(tabs, 1, 'Delete', options)
    expect(close).toHaveBeenCalledWith(1)
  })

  it('outras teclas passam sem efeito', () => {
    const tabs = bar(2)
    const select = vi.fn()
    expect(press(tabs, 0, 'a', { count: 2, select }).defaultPrevented).toBe(false)
    expect(select).not.toHaveBeenCalled()
  })
})
