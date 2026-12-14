import assert from 'node:assert'
import { describe, it } from 'node:test'
import { cercoBrowserScript, freeLoopbackPort } from './Cerco.Browser'

describe('cercoBrowserScript', () => {
  const script = cercoBrowserScript({
    executable: '/opt/chrome',
    flags: ['--remote-debugging-port=9333', "--user-agent=it's"],
    profileDir: '/p',
    tmpDir: '/tmp/x',
    node: '/usr/bin/node',
    command: '/mcp/cli.js',
    args: ['--cdp-endpoint', 'http://127.0.0.1:9333'],
  })

  it('o Chromium em segundo plano, sem stdio (a saída no log do perfil), e o MCP na frente', () => {
    assert.match(
      script,
      /^export TMPDIR='\/tmp\/x'; DBUS_SESSION_BUS_ADDRESS=disabled: '\/opt\/chrome' '--remote-debugging-port=9333' '--user-agent=it'\\''s' <\/dev\/null >'\/p\/cerco-browser.log' 2>&1 &/,
    )
    assert.match(script, /grep -q 'DevTools listening' '\/p\/cerco-browser.log'/)
    assert.match(script, /'\/usr\/bin\/node' '\/mcp\/cli.js' '--cdp-endpoint' 'http:\/\/127.0.0.1:9333'$/)
  })

  it('o MCP que não é JavaScript roda direto', () => {
    const direct = cercoBrowserScript({ executable: '/c', flags: [], profileDir: '/p', tmpDir: '/t', node: '/n', command: '/bin/mcp', args: [] })
    assert.match(direct, / '\/bin\/mcp'$/)
  })

  it('freeLoopbackPort devolve uma porta livre', async () => {
    const port = await freeLoopbackPort()
    assert.ok(port > 0 && port < 65536)
  })
})
