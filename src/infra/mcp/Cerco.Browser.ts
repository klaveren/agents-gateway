import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'

/** Uma porta livre no loopback do host, agora (o CDP do Chromium do cerco publica nela). */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * 🧱 O comando do cerco: o Chromium em segundo plano (a saída dele num log do perfil: no stdio estragaria o MCP), a espera
 * pela porta de depuração e o MCP na frente, com o stdio do gateway. Quando o MCP sai, o `trap` do cerco derruba o Chromium.
 * ⚠️ Com porta fixa o Chromium não grava o `DevToolsActivePort`: a espera lê o "DevTools listening" do log.
 * ⚠️ O `TMPDIR` do comando é uma pasta CURTA: o Chromium e o Playwright MCP criam sockets ali, e o caminho passa do limite
 * (108 caracteres) no `.tmp` do agente (`Socket path too long`: o navegador morria ao subir, e o MCP recusava cada chamada).
 * ⚠️ Sem o `LD_PRELOAD` do terminal: com regra de TCP, o cerco do agente carrega o proxychains (`proxy_dns` abre uma thread
 * em cada processo), e o Chromium aborta ao subir os filhos ("Did not receive ping from zygote child", "GPU process isn't
 * usable"). O navegador não precisa dele: a rede dele já vai ao portão pelo `--proxy-server`.
 * ⚖️ O MCP em JavaScript roda com o Node do gateway (o `#!/usr/bin/env node` dependia do PATH do cerco).
 */
export function cercoBrowserScript(options: { executable: string; flags: string[]; profileDir: string; tmpDir: string; node: string; command: string; args: string[] }): string {
  const browser = [options.executable, ...options.flags].map(quote).join(' ')
  const log = quote(cercoBrowserLog(options.profileDir))
  const mcp = [...(/\.(c|m)?js$/.test(options.command) ? [options.node] : []), options.command, ...options.args].map(quote).join(' ')
  return [
    `unset LD_PRELOAD PROXYCHAINS_CONF_FILE PROXYCHAINS_QUIET_MODE; export TMPDIR=${quote(options.tmpDir)}; DBUS_SESSION_BUS_ADDRESS=disabled: ${browser} </dev/null >${log} 2>&1 &`,
    `i=0; while ! grep -q 'DevTools listening' ${log} 2>/dev/null && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done;`,
    `${mcp}`,
  ].join(' ')
}

/** O log do Chromium do cerco, no perfil. */
export const cercoBrowserLog = (profileDir: string): string => `${profileDir}/cerco-browser.log`

/**
 * 🔎 O motivo da queda do Chromium do cerco, para o log do gateway: as linhas `FATAL` (ou, sem elas, as últimas de erro).
 * A pasta temporária some quando o navegador cai para fora do cerco, e sem isto a causa se perdia com ela.
 */
export function cercoBrowserFailure(profileDir: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string {
  let text: string
  try {
    text = read(cercoBrowserLog(profileDir))
  } catch {
    return 'sem log do navegador'
  }
  const lines = text.split('\n').filter((line) => line.trim())
  const fatal = lines.filter((line) => /:FATAL:|Socket path too long|zygote/.test(line))
  const picked = fatal.length ? fatal : lines.filter((line) => /:ERROR:/.test(line) && !/dbus|alsa/i.test(line))
  return (
    picked
      .slice(-3)
      .map((line) => line.slice(0, 300))
      .join(' | ') || 'log do navegador sem erro'
  )
}
