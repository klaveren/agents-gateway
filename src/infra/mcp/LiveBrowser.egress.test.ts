import assert from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { argsForEgress, chromiumExecutable, egressFlags, LiveBrowser } from './LiveBrowser.Adapter'

describe('argsForEgress', () => {
  it('põe o proxy no MCP que abre o próprio navegador; respeita o que já existe e o navegador externo', () => {
    assert.deepStrictEqual(argsForEgress(['@playwright/mcp'], 'http://127.0.0.1:1'), ['@playwright/mcp', '--proxy-server', 'http://127.0.0.1:1'])
    assert.deepStrictEqual(argsForEgress(['--proxy-server=x'], 'http://127.0.0.1:1'), ['--proxy-server=x'])
    assert.deepStrictEqual(argsForEgress(['--cdp-endpoint', 'http://a'], 'http://127.0.0.1:1'), ['--cdp-endpoint', 'http://a'])
  })
  it('o Chromium proxia o loopback', () => {
    assert.ok(egressFlags('http://127.0.0.1:1').includes('--proxy-bypass-list=<-loopback>'))
  })
})

const executable = chromiumExecutable(join(tmpdir(), 'none'), {})
const available = !!executable && existsSync(executable) && !process.env.CI

/** Abre o navegador na URL e conta quantas vezes ela chegou ao servidor local. */
async function hitsFor(proxyServer: string | undefined): Promise<number> {
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    res.end('<title>alcançado</title>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'gw-egress-'))
  let browser: LiveBrowser | undefined
  try {
    browser = await LiveBrowser.launch({
      executable: executable!,
      userDataDir: dir,
      noSandbox: process.getuid?.() === 0,
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
      ...(proxyServer ? { proxyServer } : {}),
    })
    await new Promise((resolve) => setTimeout(resolve, 2500))
  } finally {
    await browser?.close()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return hits
}

describe('LiveBrowser: saída pelo portão (Chromium local)', { skip: !available && 'sem Chromium' }, () => {
  it('controle: sem o portão, o navegador alcança o loopback', async () => {
    assert.ok((await hitsFor('direct://')) > 0)
  })
  it('com o portão (o padrão), o loopback não é alcançado', async () => {
    assert.strictEqual(await hitsFor(undefined), 0)
  })
})
