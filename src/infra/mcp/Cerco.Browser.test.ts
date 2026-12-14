import assert from 'node:assert'
import { describe, it } from 'node:test'
import { cercoBrowserFailure, cercoBrowserScript, freeLoopbackPort } from './Cerco.Browser'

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
      /^unset LD_PRELOAD PROXYCHAINS_CONF_FILE PROXYCHAINS_QUIET_MODE; export TMPDIR='\/tmp\/x'; DBUS_SESSION_BUS_ADDRESS=disabled: '\/opt\/chrome' '--remote-debugging-port=9333' '--user-agent=it'\\''s' <\/dev\/null >'\/p\/cerco-browser.log' 2>&1 &/,
    )
    assert.match(script, /grep -q 'DevTools listening' '\/p\/cerco-browser.log'/)
    assert.match(script, /'\/usr\/bin\/node' '\/mcp\/cli.js' '--cdp-endpoint' 'http:\/\/127.0.0.1:9333'$/)
  })

  it('o MCP que não é JavaScript roda direto', () => {
    const direct = cercoBrowserScript({ executable: '/c', flags: [], profileDir: '/p', tmpDir: '/t', node: '/n', command: '/bin/mcp', args: [] })
    assert.match(direct, / '\/bin\/mcp'$/)
  })

  it('o motivo da queda sai do log: as linhas FATAL, ou as de erro sem o ruído do dbus', () => {
    const log = "[1:1:ERROR:dbus/bus.cc:405] x\n[1:1:ERROR:gpu_process_host.cc:1028] GPU process launch failed\n[1:1:FATAL:gpu.cc:387] GPU process isn't usable. Goodbye.\n"
    assert.match(
      cercoBrowserFailure('/p', () => log),
      /GPU process isn't usable/,
    )
    assert.doesNotMatch(
      cercoBrowserFailure('/p', () => log),
      /dbus/,
    )
    assert.match(
      cercoBrowserFailure('/p', () => '[1:1:ERROR:dbus/bus.cc] x\n[1:1:ERROR:a.cc:1] quebrou\n'),
      /^\[1:1:ERROR:a.cc:1\] quebrou$/,
    )
    assert.equal(
      cercoBrowserFailure('/p', () => {
        throw new Error('ENOENT')
      }),
      'sem log do navegador',
    )
  })

  it('freeLoopbackPort devolve uma porta livre', async () => {
    const port = await freeLoopbackPort()
    assert.ok(port > 0 && port < 65536)
  })
})
