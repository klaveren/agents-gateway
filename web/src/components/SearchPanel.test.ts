import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { api } from '@/lib/api'
import SearchPanel from './SearchPanel.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('SearchPanel', () => {
  it('🔎 pesquisa no servidor, destaca a frase e leva ao turno no clique; Esc fecha', async () => {
    vi.useFakeTimers()
    vi.mocked(api).mockResolvedValue({ hits: [{ index: 4, at: '2026-12-04T10:00:00Z', role: 'agent', before: 'a ', match: 'porta', after: ' é 9092' }] } as never)
    const go = vi.fn()
    const close = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    app = createApp({ render: () => h(SearchPanel, { sessionId: 'gw_1', onGo: go, onClose: close }) })
    app.mount(host)
    const input = host.querySelector<HTMLInputElement>('[data-test="search-input"]')!
    input.value = 'porta'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await nextTick()
    expect(vi.mocked(api)).toHaveBeenCalledWith('/conversations/gw_1/search', { query: { q: 'porta' } })
    expect(host.querySelector('mark')?.textContent).toBe('porta')
    expect(host.querySelector('[data-test="search-count"]')?.textContent).toContain('1 resultado')
    host.querySelector<HTMLButtonElement>('[data-test="search-hit"]')!.click()
    expect(go).toHaveBeenCalledWith(4)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(close).toHaveBeenCalled()
  })
})
