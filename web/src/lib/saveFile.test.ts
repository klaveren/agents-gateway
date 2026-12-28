import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiBlob } from './api'
import { useFileSaver } from './fileViewer'
import { saveBlob } from './saveFile'

vi.mock('./api', async (original) => ({ ...(await original<typeof import('./api')>()), apiBlob: vi.fn() }))

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15'
const made: Blob[] = []
const clicked: Array<{ href: string; download: string }> = []

function device(userAgent: string, standalone: boolean) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: standalone && query.includes('standalone') }))
}

beforeEach(() => {
  made.length = 0
  clicked.length = 0
  URL.createObjectURL = vi.fn((blob: Blob) => `blob:${made.push(blob)}`) as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push({ href: this.href, download: this.download })
  })
  vi.mocked(apiBlob).mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const event = () => new Event('click', { cancelable: true })
const FILE = { id: 'f_1', name: 'relatório.pdf' }

describe('baixar no app da tela de início do iPhone', () => {
  it('troca o link pelo blob, com o nome do arquivo', async () => {
    device(IPHONE, true)
    vi.mocked(apiBlob).mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }))
    const click = event()
    await useFileSaver().save(click, 'gw_1', FILE)
    expect(click.defaultPrevented).toBe(true)
    expect(vi.mocked(apiBlob).mock.calls[0]![0]).toBe('/conversations/gw_1/files/f_1/view')
    expect(clicked).toEqual([{ href: 'blob:1', download: 'relatório.pdf' }])
    expect(made[0]!.type).toBe('application/pdf')
  })

  it.each([
    ['Safari do iPhone, fora do app', IPHONE, false],
    ['computador', 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140', true],
  ])('%s: o link direto segue como estava', async (_name, userAgent, standalone) => {
    device(userAgent, standalone)
    const click = event()
    await useFileSaver().save(click, 'gw_1', FILE)
    expect(click.defaultPrevented).toBe(false)
    expect(apiBlob).not.toHaveBeenCalled()
  })

  it('a falha aparece com o nome do arquivo, e dá para tentar de novo', async () => {
    device(IPHONE, true)
    vi.mocked(apiBlob).mockRejectedValue(new Error('HTTP 404'))
    const saver = useFileSaver()
    await saver.save(event(), 'gw_1', FILE)
    expect(saver.failure.value).toContain('relatório.pdf')
    expect(saver.saving.value).toBeUndefined()
    expect(clicked).toEqual([])
  })

  it('dois toques seguidos baixam uma vez só', async () => {
    device(IPHONE, true)
    vi.mocked(apiBlob).mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }))
    const saver = useFileSaver()
    await Promise.all([saver.save(event(), 'gw_1', FILE), saver.save(event(), 'gw_1', FILE)])
    expect(clicked).toHaveLength(1)
  })
})

describe('saveBlob', () => {
  it.each(['text/html', 'image/svg+xml', 'text/html; charset=utf-8', ''])('⛔ %s vai como bytes: não abre na origem do gateway', (type) => {
    saveBlob(new Blob(['<script>1</script>'], { type }), 'a.html')
    expect(made[0]!.type).toBe('application/octet-stream')
  })

  it('não solta o arquivo logo: o compartilhar vem depois', () => {
    vi.useFakeTimers()
    saveBlob(new Blob(['x']), 'a.zip')
    vi.advanceTimersByTime(60_000)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10 * 60_000)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  })
})
