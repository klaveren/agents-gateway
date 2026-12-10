import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '@/lib/api'
import ProcessesView from './ProcessesView.vue'

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), api: vi.fn() }))

const MB = 1024 * 1024
const command = (over: object) => ({
  id: 'c1',
  kind: 'run',
  command: 'npm test',
  startedAt: new Date(Date.now() - 90_000).toISOString(),
  cpuPercent: 50,
  memoryBytes: 100 * MB,
  processes: 3,
  source: 'cgroup',
  ...over,
})
const snapshot = () => ({
  at: new Date().toISOString(),
  platform: 'linux',
  machine: { cpus: 6, load: [7.5, 5, 4], memoryTotal: 16 * 1024 * MB, memoryAvailable: 4 * 1024 * MB, swapTotal: 2 * 1024 * MB, swapFree: 1024 * MB },
  commands: [
    command({ id: 'c1', user: 'ana@x', projectId: 'logiccus', projectName: 'Logiccus', agentName: 'Zeus' }),
    command({
      id: 'c2',
      kind: 'background',
      command: 'npm run dev',
      user: 'ana@x',
      projectId: 'logiccus',
      projectName: 'Logiccus',
      agentName: 'Zeus',
      memoryBytes: 300 * MB,
      cpuPercent: 10,
    }),
    command({ id: 'c3', user: 'bia@x', projectId: 'geral', projectName: 'Geral', agentName: 'Theo', memoryBytes: 50 * MB, cpuPercent: null, source: 'tree' }),
  ],
  others: [
    { pid: 40, name: 'esbuild', cpuPercent: 99, memoryBytes: 800 * MB, gateway: false },
    { pid: 41, name: 'chromium', cpuPercent: 1, memoryBytes: 200 * MB, gateway: true },
  ],
  gateway: { pid: 1, cpuPercent: 3, memoryBytes: 150 * MB },
})

let app: App | undefined
async function flush() {
  for (let i = 0; i < 6; i++) await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
  await nextTick()
}
async function mount() {
  setActivePinia(createPinia())
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { render: () => null } }] })
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(ProcessesView) })
  app.use(createPinia()).use(router).mount(host)
  await flush()
  return host
}

beforeEach(() => {
  vi.mocked(api).mockImplementation((async (path: string) => (path === '/system/processes' ? snapshot() : null)) as never)
})
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('ProcessesView', () => {
  it('mostra a máquina, os totais por projeto, os comandos e o que roda fora deles', async () => {
    const host = await mount()
    const machine = host.querySelector('[data-test="machine"]')!.textContent!
    expect(machine).toContain('7.5')
    expect(machine).toContain('12.0 GB')
    expect(machine).toContain('1.0 GB')
    const totals = [...host.querySelectorAll('[data-test="totals"] tbody tr')].map((row) => row.textContent!.replace(/\s+/g, ' ').trim())
    // Logiccus: dois comandos, 60% e 400 MB, primeiro (mais memória).
    expect(totals[0]).toContain('Logiccus')
    expect(totals[0]).toContain('60%')
    expect(totals[0]).toContain('400 MB')
    expect(totals[1]).toContain('Geral')
    const commands = host.querySelector('[data-test="commands"]')!.textContent!
    expect(commands).toContain('npm run dev')
    expect(commands).toContain('segundo plano')
    expect(commands).toContain('aproximado')
    expect(commands).toContain('—')
    const others = host.querySelector('[data-test="others"]')!.textContent!
    expect(others).toContain('esbuild')
    expect(others).toContain('gateway')
    // Carga e swap altos também por texto, não só pela cor; o nome interno da ferramenta não aparece.
    expect(host.querySelector('[data-test="load-high"]')?.textContent).toContain('com fila')
    expect(host.querySelector('[data-test="swap-used"]')).not.toBeNull()
    expect(commands).not.toContain('run_bash')
  })

  it('📱 no celular, quem abriu vai na linha pequena do comando; a região rolável tem foco e nome', async () => {
    const host = await mount()
    const lines = [...host.querySelectorAll('[data-test="owner-line"]')].map((line) => line.textContent)
    expect(lines[0]).toBe('ana@x · Logiccus · Zeus')
    const region = host.querySelector('[role="region"]')!
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(region.getAttribute('aria-label')).toBe('Comandos dos agentes')
    expect(host.querySelector('[data-test="commands"]')!.className).not.toContain('min-w-')
    expect([...host.querySelectorAll('th')].every((th) => th.getAttribute('scope') === 'col')).toBe(true)
  })

  it('agrupa por pessoa', async () => {
    const host = await mount()
    ;(host.querySelector('[data-test="group-user"]') as HTMLElement).click()
    await flush()
    const totals = [...host.querySelectorAll('[data-test="totals"] tbody tr')].map((row) => row.textContent!)
    expect(totals[0]).toContain('ana@x')
    expect(totals[1]).toContain('bia@x')
  })

  it('relê a cada 5 s', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] })
    await mount()
    const reads = () => vi.mocked(api).mock.calls.filter(([path]) => path === '/system/processes').length
    const before = reads()
    vi.advanceTimersByTime(5000)
    await flush()
    expect(reads()).toBe(before + 1)
  })

  it('Pausar para a releitura e Retomar relê na hora (aria-pressed)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] })
    const host = await mount()
    const reads = () => vi.mocked(api).mock.calls.filter(([path]) => path === '/system/processes').length
    const button = host.querySelector<HTMLButtonElement>('[data-test="pause"]')!
    expect(button.textContent).toContain('Pausar')
    expect(button.getAttribute('aria-pressed')).toBe('false')
    button.click()
    await flush()
    expect(button.textContent).toContain('Retomar')
    expect(button.getAttribute('aria-pressed')).toBe('true')
    const paused = reads()
    vi.advanceTimersByTime(15000)
    await flush()
    expect(reads()).toBe(paused)
    button.click()
    await flush()
    expect(reads()).toBe(paused + 1)
    vi.advanceTimersByTime(5000)
    await flush()
    expect(reads()).toBe(paused + 2)
  })

  it('o comando cortado abre por inteiro no clique', async () => {
    const host = await mount()
    const toggle = host.querySelector<HTMLButtonElement>('[data-test="command-toggle"]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    toggle.click()
    await flush()
    expect(host.querySelector<HTMLButtonElement>('[data-test="command-toggle"]')!.getAttribute('aria-expanded')).toBe('true')
  })

  it('mostra o erro da leitura, com Tentar de novo', async () => {
    vi.mocked(api).mockRejectedValue(new Error('Not found'))
    const host = await mount()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Not found')
    vi.mocked(api).mockImplementation((async (path: string) => (path === '/system/processes' ? snapshot() : null)) as never)
    ;(host.querySelector('[data-test="retry"]') as HTMLButtonElement).click()
    await flush()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.querySelector('[data-test="machine"]')).not.toBeNull()
  })

  it('falha depois de uma leitura boa: mantém os números e diz de quando são', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] })
    const host = await mount()
    vi.mocked(api).mockRejectedValue(new Error('caiu'))
    vi.advanceTimersByTime(5000)
    await flush()
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/caiu Os números abaixo são de \d{2}:\d{2}:\d{2}/)
    expect(host.querySelector('[data-test="machine"]')).not.toBeNull()
  })
})
