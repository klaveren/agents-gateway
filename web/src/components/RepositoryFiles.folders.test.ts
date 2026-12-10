import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import RepositoryFiles from './RepositoryFiles.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('@/lib/fileIcons', () => ({ folderIcon: () => undefined, fileIcon: () => undefined }))

const MAIN = { id: '@main', name: 'app', branch: 'main', main: true, current: true, writable: true }
const WT = { id: 'x', name: 'x', branch: 'feat/x', main: false, current: false, writable: true }
let folders = [MAIN]
let app: App | undefined

const SCM = { branch: 'main', ahead: 0, behind: 0, staged: [], changes: [] }
beforeEach(() => {
  localStorage.clear()
  folders = [MAIN]
  api.mockReset()
  api.mockImplementation(async (path: string, request?: { query?: Record<string, string> }) => {
    if (path.endsWith('/folders')) return { folders }
    if (path.endsWith('/scm')) return { ...SCM, branch: request?.query?.folder === 'x' ? 'feat/x' : 'main' }
    if (path.endsWith('/files')) return { files: request?.query?.folder === 'x' ? ['so-na-worktree.ts'] : ['a.ts'], truncated: false }
    return {}
  })
})
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

async function mount(props: { running?: boolean } = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(RepositoryFiles, { sessionId: 's1', ...props }) })
  app.mount(host)
  await settle()
  return host
}
const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}
const q = (test: string) => document.querySelector(`[data-test="${test}"]`) as HTMLElement | null

describe('RepositoryFiles — pastas (worktrees)', () => {
  it('sem worktree, a barra mostra só o branch (sem seletor)', async () => {
    await mount()
    expect(q('files-folder-button')).toBeNull()
    expect(q('files-status-bar')?.textContent).toContain('main')
  })

  it('o seletor lista o principal e as worktrees; escolher troca árvore e git, e a escolha é lembrada', async () => {
    folders = [MAIN, WT]
    await mount()
    q('files-folder-button')!.click()
    await nextTick()
    const options = [...document.querySelectorAll('[data-test="files-folder-option"]')] as HTMLElement[]
    expect(options[0].textContent).toContain('app (principal)')
    expect(options[0].textContent).toContain('da conversa')
    expect(options[1].textContent).toContain('feat/x')
    expect(options[0].getAttribute('aria-current')).toBe('true')
    options[1].click()
    await settle()
    const asked = api.mock.calls.filter(([path, request]) => path.endsWith('/files') && request?.query?.folder === 'x')
    expect(asked.length).toBeGreaterThan(0)
    expect(q('files-folder-header')?.textContent).toContain('feat/x')
    expect(q('files-status-bar')?.textContent).toContain('feat/x')
    expect(localStorage.getItem('gw.files.folder.s1')).toBe('x')
  })

  it('a pasta escolhida volta ao reabrir a conversa', async () => {
    folders = [MAIN, WT]
    localStorage.setItem('gw.files.folder.s1', 'x')
    localStorage.setItem('gw.files.seenFolders.s1', '["@main","x"]')
    await mount()
    expect(api.mock.calls.some(([path, request]) => path.endsWith('/files') && request?.query?.folder === 'x')).toBe(true)
  })

  it('o aviso aparece quando o agente cria uma worktree, abre com um clique e nunca troca sozinho', async () => {
    vi.useFakeTimers()
    try {
      const host = await mount({ running: true })
      expect(q('files-worktree-banner')).toBeNull()
      folders = [MAIN, WT]
      await vi.advanceTimersByTimeAsync(5100)
      await settle()
      expect(q('files-worktree-banner')?.textContent).toContain('O agente criou a worktree')
      expect(q('files-worktree-banner')?.textContent).toContain('feat/x')
      // Nada trocou sozinho:
      expect(api.mock.calls.some(([, request]) => request?.query?.folder === 'x')).toBe(false)
      q('files-worktree-open')!.click()
      await settle()
      expect(q('files-worktree-banner')).toBeNull()
      expect(api.mock.calls.some(([path, request]) => path.endsWith('/files') && request?.query?.folder === 'x')).toBe(true)
      expect(host.querySelector('[data-test="files-folder-header"]')?.textContent).toContain('feat/x')
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispensar o aviso lembra que a worktree já foi vista', async () => {
    vi.useFakeTimers()
    try {
      await mount({ running: true })
      folders = [MAIN, WT]
      await vi.advanceTimersByTimeAsync(5100)
      await settle()
      q('files-worktree-dismiss')!.click()
      await settle()
      expect(q('files-worktree-banner')).toBeNull()
      expect(JSON.parse(localStorage.getItem('gw.files.seenFolders.s1')!)).toContain('x')
    } finally {
      vi.useRealTimers()
    }
  })

  it('pasta sem escrita deixa o editor só de leitura e diz isso', async () => {
    folders = [MAIN, { ...WT, writable: false }]
    localStorage.setItem('gw.files.folder.s1', 'x')
    localStorage.setItem('gw.files.seenFolders.s1', '["@main","x"]')
    await mount()
    expect(q('files-folder-readonly')?.textContent).toContain('somente leitura')
    expect(q('files-new')).toBeNull()
  })
})

describe('RepositoryFiles — abas laterais pelo teclado', () => {
  it('⌨️ setas, Home e End movem e acendem a aba; só a acesa entra no Tab', async () => {
    await mount()
    const tab = (id: string) => q(`files-tab-${id}`)!
    expect([...document.querySelectorAll('[role="tab"]')].map((el) => (el as HTMLElement).tabIndex)).toEqual([0, -1, -1, -1])
    const press = async (id: string, name: string) => {
      tab(id).dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
      await settle()
    }
    await press('files', 'ArrowRight')
    expect(tab('search').getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tab('search'))
    await press('search', 'End')
    expect(tab('settings').getAttribute('aria-selected')).toBe('true')
    await press('settings', 'ArrowRight')
    expect(tab('files').getAttribute('aria-selected')).toBe('true')
    await press('files', 'ArrowLeft')
    expect(document.activeElement).toBe(tab('settings'))
  })
})
