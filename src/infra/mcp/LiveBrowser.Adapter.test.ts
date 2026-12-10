import assert from 'node:assert'
import { describe, it } from 'node:test'
import {
  normalUserAgent,
  userAgentFlags,
  argsForEndpoint,
  argsForOutputDir,
  INPUT_TIMEOUT_MS,
  isPlaywrightMcp,
  LiveBrowser,
  LiveBrowsers,
  liveBrowserEnabled,
  takesExternalBrowser,
  TLiveBrowserListener,
  visibleClip,
} from './LiveBrowser.Adapter'

describe('LiveBrowser — o navegador da conversa que a tela vê', () => {
  it('reconhece o Playwright MCP, com ou sem versão', () => {
    assert.equal(isPlaywrightMcp('@playwright/mcp'), true)
    assert.equal(isPlaywrightMcp('@playwright/mcp@latest'), true)
    assert.equal(isPlaywrightMcp('@playwright/mcp@0.0.85'), true)
    assert.equal(isPlaywrightMcp('@playwright/mcp-extra'), false)
    assert.equal(isPlaywrightMcp('n8n-mcp'), false)
    assert.equal(isPlaywrightMcp(undefined), false)
  })

  it('aponta o MCP para o CDP do gateway e tira as opções de abrir navegador', () => {
    assert.deepEqual(argsForEndpoint(['--headless', '--isolated', '--no-sandbox', '--caps', 'vision', '--browser', 'chrome', '--user-data-dir=/x'], 'http://127.0.0.1:9'), [
      '--caps',
      'vision',
      '--cdp-endpoint',
      'http://127.0.0.1:9',
    ])
  })

  it('deixa como está quem já aponta para outro navegador', () => {
    assert.equal(takesExternalBrowser(['--cdp-endpoint', 'http://x']), true)
    assert.equal(takesExternalBrowser(['--cdp-endpoint=http://x']), true)
    assert.equal(takesExternalBrowser(['--extension']), true)
    assert.equal(takesExternalBrowser(['--headless']), false)
  })

  it('desliga com GATEWAY_LIVE_BROWSER=0', () => {
    assert.equal(liveBrowserEnabled({}), true)
    assert.equal(liveBrowserEnabled({ GATEWAY_LIVE_BROWSER: '0' }), false)
  })

  it('quem assiste antes de o navegador abrir ouve que ele está fechado, e para de ouvir ao sair', () => {
    const browsers = new LiveBrowsers()
    const heard: unknown[] = []
    const listener: TLiveBrowserListener = (event) => heard.push(event)
    const stop = browsers.watch('s1', listener)
    assert.deepEqual(heard, [{ type: 'state', live: false }])
    assert.equal(browsers.has('s1'), false)
    assert.equal(browsers.get('s1'), undefined)
    stop()
  })
})

describe('argsForOutputDir — capturas na pasta de rascunho do projeto', () => {
  it('acrescenta --output-dir; quem já definiu fica como está', () => {
    assert.deepEqual(argsForOutputDir(['--caps', 'vision'], '/p/.tmp'), ['--caps', 'vision', '--output-dir', '/p/.tmp'])
    assert.deepEqual(argsForOutputDir(['--output-dir=/x'], '/p/.tmp'), ['--output-dir=/x'])
    assert.deepEqual(argsForOutputDir(['--output-dir', '/x'], '/p/.tmp'), ['--output-dir', '/x'])
  })
})

describe('LiveBrowser.input — nenhum evento trava a entrada da tela', () => {
  /** Um navegador ligado a um CDP falso que anota os comandos e só responde a quem `answer` deixar. */
  function fakeBrowser(answer: (method: string, params: Record<string, unknown>) => boolean) {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    const browser = new (LiveBrowser as unknown as new (child: unknown, endpoint: string) => LiveBrowser)({ exitCode: 0 }, 'http://127.0.0.1:0')
    const inner = browser as unknown as { ws: unknown; attached: unknown; calls: Map<number, unknown>; onMessage(raw: string): void }
    inner.ws = {
      readyState: WebSocket.OPEN,
      send(raw: string) {
        const message = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> }
        sent.push(message)
        if (answer(message.method, message.params)) queueMicrotask(() => inner.onMessage(JSON.stringify({ id: message.id, result: {} })))
      },
    }
    inner.attached = { targetId: 't1', sessionId: 's1' }
    return { browser, sent, calls: inner.calls }
  }

  it('⚡ o lote manda todas as teclas antes de qualquer confirmação, na ordem, e devolve o tempo', async () => {
    // A aba só confirma depois que TODAS as metades chegaram: com espera por tecla, o lote nunca terminaria.
    const pending: Array<() => void> = []
    const { browser, sent } = fakeBrowser(() => false)
    const inner = browser as unknown as { ws: { send(raw: string): void }; onMessage(raw: string): void }
    const original = inner.ws.send
    inner.ws.send = (raw: string) => {
      original(raw)
      const { id } = JSON.parse(raw) as { id: number }
      pending.push(() => inner.onMessage(JSON.stringify({ id, result: {} })))
    }
    const batch = browser.inputBatch(['s', 'e', 'n', 'h', 'a'].map((key) => ({ type: 'key' as const, key, text: key })))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepStrictEqual(
      sent.map((one) => `${String(one.params.type)}:${String(one.params.key)}`),
      ['s', 'e', 'n', 'h', 'a'].flatMap((key) => [`keyDown:${key}`, `keyUp:${key}`]),
    )
    for (const answer of pending) answer()
    const result = await batch
    assert.strictEqual(result.results.length, 5)
    assert.strictEqual(typeof result.ms, 'number')
  })

  it('⏱️ N6: o lote tem orçamento total: passou dele, o resto dos eventos cai e o lote termina', async () => {
    const { browser } = fakeBrowser(() => true)
    const ran: number[] = []
    ;(browser as unknown as { input(event: { x: number }): Promise<undefined> }).input = async (event) => {
      ran.push(event.x)
      await new Promise((resolve) => setTimeout(resolve, 30))
      return undefined
    }
    const events = Array.from({ length: 50 }, (_, index) => ({ type: 'click' as const, x: index, y: 0 }))
    const started = Date.now()
    const result = await browser.inputBatch(events as never, 100)
    assert.ok(Date.now() - started < 1000, 'terminou perto do orçamento, não nos 50 × 30 ms')
    assert.ok(ran.length >= 2 && ran.length < 10, `rodou ${ran.length}`)
    assert.strictEqual(result.results.length, 50)
  })

  it('a rolagem responde na hora, mesmo que a aba nunca confirme', async () => {
    const { browser, sent } = fakeBrowser((_method, params) => params.type !== 'mouseWheel')
    const started = Date.now()
    await browser.input({ type: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: 300 })
    assert.ok(Date.now() - started < 100)
    assert.deepStrictEqual(
      sent.map((one) => one.params.type),
      ['mouseWheel'],
    )
    // A entrada seguinte não espera a rolagem.
    await browser.input({ type: 'move', x: 1, y: 2 })
    assert.deepStrictEqual(
      sent.map((one) => one.params.type),
      ['mouseWheel', 'mouseMoved'],
    )
  })

  it('🪟 o clique que a aba em segundo plano não confirma põe a aba na frente e tenta de novo', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let front = false
    const { browser, sent } = fakeBrowser((method) => {
      if (method === 'Page.bringToFront') front = true
      return method !== 'Input.dispatchMouseEvent' || front
    })
    const pending = browser.input({ type: 'click', x: 5, y: 6 })
    await new Promise((resolve) => setImmediate(resolve))
    context.mock.timers.tick(INPUT_TIMEOUT_MS)
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
    await pending
    const methods = sent.map((one) => (one.method === 'Input.dispatchMouseEvent' ? `${one.method}:${one.params.type}` : one.method))
    assert.deepStrictEqual(methods.slice(0, 5), [
      'Input.dispatchMouseEvent:mouseMoved',
      'Target.activateTarget',
      'Page.bringToFront',
      'Emulation.setFocusEmulationEnabled',
      'Input.dispatchMouseEvent:mouseMoved',
    ])
    assert.ok(methods.includes('Input.dispatchMouseEvent:mousePressed'))
  })

  it('🔍 página reduzida no painel (zoom < 1): o clique vai ao ponto da página, não ao da imagem', async () => {
    const { browser, sent } = fakeBrowser(() => true)
    ;(browser as unknown as { pageScale: number }).pageScale = 0.5
    await browser.input({ type: 'click', x: 100, y: 200 })
    const pressed = sent.find((one) => one.params.type === 'mousePressed')!
    assert.deepStrictEqual([pressed.params.x, pressed.params.y], [200, 400])
  })

  it('comando de entrada sem resposta rejeita no tempo limite e libera o id', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const { browser, calls } = fakeBrowser(() => false)
    const pending = browser.input({ type: 'text', text: 'oi' })
    const outcome = pending.then(
      () => 'resolved',
      (error: Error) => error.message,
    )
    assert.strictEqual(calls.size, 1)
    context.mock.timers.tick(INPUT_TIMEOUT_MS)
    assert.match(await outcome, /Input.insertText did not answer/)
    assert.strictEqual(calls.size, 0)
  })

  it('a rolagem sem resposta também não deixa promessa pendente', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const { browser, calls } = fakeBrowser(() => false)
    await browser.input({ type: 'wheel', x: 0, y: 0, deltaX: 0, deltaY: 100 })
    assert.strictEqual(calls.size, 1)
    context.mock.timers.tick(INPUT_TIMEOUT_MS)
    await new Promise((resolve) => setImmediate(resolve))
    assert.strictEqual(calls.size, 0)
  })
})

describe('visibleClip — o recorte do print do elemento escolhido', () => {
  const view = { width: 800, height: 600, scrollX: 0, scrollY: 1000 }
  it('elemento inteiro na tela: o retângulo dele, na coordenada da página (soma a rolagem)', () => {
    assert.deepStrictEqual(visibleClip({ x: 10, y: 20, width: 100, height: 50 }, view), { x: 10, y: 1020, width: 100, height: 50 })
  })
  it('maior que a tela: só a parte visível, sem outro teto', () => {
    assert.deepStrictEqual(visibleClip({ x: -50, y: -200, width: 2000, height: 3000 }, view), { x: 0, y: 1000, width: 800, height: 600 })
  })
  it('fora da tela: nada', () => {
    assert.strictEqual(visibleClip({ x: 0, y: 700, width: 100, height: 50 }, view), undefined)
  })
})

describe('userAgentFlags — o navegador do gateway não se anuncia como HeadlessChrome', () => {
  it('user-agent de Chrome comum com a versão do executável; sem versão, nada muda', () => {
    const flags = userAgentFlags('/fake/chromium-ua-1', () => 'Chromium 131.0.6778.33 \n')
    assert.deepStrictEqual(flags, [`--user-agent=${normalUserAgent('131.0.6778.33')}`])
    assert.ok(!flags[0]!.includes('Headless'))
    assert.match(normalUserAgent('131.0.6778.33', 'linux'), /X11; Linux x86_64.*Chrome\/131\.0\.6778\.33 Safari/)
    assert.deepStrictEqual(
      userAgentFlags('/fake/chromium-ua-2', () => {
        throw new Error('não roda')
      }),
      [],
    )
    assert.deepStrictEqual(
      userAgentFlags('/fake/chromium-ua-3', () => 'sem versão'),
      [],
    )
  })
})
