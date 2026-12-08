import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

/**
 * 🔌 A PORTA LOCAL PUBLICADA (Linux). No Linux cada comando cercado tem a própria rede (`--unshare-net`): o servidor que o
 * agente sobe na porta 7099 escuta só ali, e o navegador do agente (no host) e os outros comandos batiam numa 7099 vazia.
 *
 * Com a regra EXATA `localhost:<porta>` e a porta LIVRE no host quando o comando começa, a porta é do comando (ele é o
 * servidor), e a ponte vai no sentido contrário do encaminhador de cliente (`localForwards`):
 * 1. Dentro do cerco, o auxiliar (`PUBLISHER_SOURCE`) vê na tabela da própria rede (`/proc/net/tcp*`) quando alguém passa a
 *    ouvir na porta e abre um Unix socket `<pasta do comando>/ports/<porta>.sock` que leva a ela. Socket de arquivo atravessa
 *    a separação de rede (é o mesmo caminho do portão).
 * 2. No host, o `PortPublisher` vê o socket e abre `127.0.0.1:<porta>` ligado a ele. Fecha quando o socket some ou o comando
 *    acaba.
 * Daí o navegador do agente chega direto, e os outros comandos chegam pela regra (para eles a porta já está ocupada no host:
 * entram como cliente, pelo portão).
 * ⛔ Só `127.0.0.1` (nunca `0.0.0.0`), só a porta da regra exata (o filtro das portas do gateway vem antes), e porta já
 * ocupada no host não é tomada.
 */

/** O nome muda com a versão do auxiliar (o arquivo é gravado uma vez só, com `O_EXCL`, como o `writeConnector`). */
export const PUBLISHER_NAME = '.gateway-publish-v1.cjs'
/** Quanto o auxiliar e o publicador esperam entre uma olhada e outra. */
export const PUBLISH_POLL_MS = 500

export const PUBLISHER_SOURCE = [
  "const net = require('net')",
  "const fs = require('fs')",
  "const path = require('path')",
  'const [dir, ...list] = process.argv.slice(2)',
  'const ports = list.map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536)',
  // Quem ouve na porta, na tabela DESTA rede: o host de onde ligar (`null`: ninguém).
  'const listener = (port) => {',
  "  const hex = ':' + port.toString(16).toUpperCase().padStart(4, '0')",
  "  for (const [file, host] of [['/proc/net/tcp', '127.0.0.1'], ['/proc/net/tcp6', '::1']]) {",
  "    let text = ''",
  "    try { text = fs.readFileSync(file, 'utf8') } catch { continue }",
  "    for (const line of text.split('\\n').slice(1)) {",
  '      const cols = line.trim().split(/\\s+/)',
  "      if (cols.length > 3 && cols[3] === '0A' && cols[1].endsWith(hex)) return host",
  '    }',
  '  }',
  '  return null',
  '}',
  'const open = new Map()',
  'const tick = () => {',
  '  for (const port of ports) {',
  '    const host = listener(port)',
  "    const sock = path.join(dir, port + '.sock')",
  '    if (host && !open.has(port)) {',
  '      try { fs.unlinkSync(sock) } catch {}',
  '      const server = net.createServer((client) => {',
  '        const upstream = net.connect(port, host)',
  "        client.on('error', () => upstream.destroy())",
  "        upstream.on('error', () => client.destroy())",
  '        client.pipe(upstream).pipe(client)',
  '      })',
  "      server.on('error', () => undefined)",
  '      server.listen(sock)',
  '      open.set(port, server)',
  '    } else if (!host && open.has(port)) {',
  '      open.get(port).close()',
  '      open.delete(port)',
  '      try { fs.unlinkSync(sock) } catch {}',
  '    }',
  '  }',
  '}',
  `setInterval(tick, ${PUBLISH_POLL_MS})`,
  'tick()',
  '',
].join('\n')

/** A pasta dos sockets publicados de um comando (dentro da pasta dele, a que só ele lê e grava). */
export function portsDir(commandDir: string): string {
  return join(commandDir, 'ports')
}

/** O trecho do prelúdio que liga o auxiliar dentro do cerco (morre com o comando, pelo `trap` dos encaminhadores). */
export function publishPrelude(ports: readonly number[], node: string, script: string, dir: string): string {
  const unique = [...new Set(ports)].filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
  if (!unique.length) return ''
  return `${quote(node)} ${quote(script)} ${quote(dir)} ${unique.join(' ')} >/dev/null 2>&1 &`
}

/** Alguém já ouve nesta porta do host? (`true`: a porta é de um serviço do host, ou já publicada: o comando é cliente.) */
export function hostPortBusy(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    const end = (busy: boolean) => {
      socket.destroy()
      resolve(busy)
    }
    socket.setTimeout(timeoutMs, () => end(false))
    socket.once('connect', () => end(true))
    socket.once('error', () => end(false))
  })
}

/** Separa as portas liberadas: as ocupadas no host são de cliente (encaminhador); as livres, o comando publica. */
export async function splitLocalPorts(ports: readonly number[], busy: (port: number) => Promise<boolean> = hostPortBusy): Promise<{ client: number[]; publish: number[] }> {
  const unique = [...new Set(ports)]
  // Porta fora da faixa não publica: segue para o encaminhador, que a descarta como sempre.
  const valid = (port: number) => Number.isInteger(port) && port > 0 && port < 65536
  const marks = await Promise.all(unique.map((port) => (valid(port) ? busy(port) : Promise.resolve(true))))
  return { client: unique.filter((_, index) => marks[index]), publish: unique.filter((_, index) => !marks[index]) }
}

/**
 * O lado do HOST: olha a pasta `ports/` do comando e, para cada `<porta>.sock` que aparece, abre `127.0.0.1:<porta>` ligado
 * a ele. `stop()` (o fim do comando) fecha tudo e apaga a pasta.
 */
export class PortPublisher {
  private timer?: NodeJS.Timeout
  private readonly servers = new Map<number, Server>()
  /** As portas que o host recusou (já ocupadas): não tenta de novo a cada olhada. */
  private readonly refused = new Set<number>()

  constructor(
    private readonly dir: string,
    private readonly ports: readonly number[],
    private readonly log: (message: string) => void = (message) => console.warn(message),
    private readonly pollMs = PUBLISH_POLL_MS,
  ) {}

  start(): this {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.timer = setInterval(() => this.tick(), this.pollMs)
    this.timer.unref?.()
    return this
  }

  /** As portas publicadas agora (para o teste e o log). */
  published(): number[] {
    return [...this.servers.keys()]
  }

  tick(): void {
    for (const port of this.ports) {
      const sock = join(this.dir, `${port}.sock`)
      const here = existsSync(sock)
      if (here && !this.servers.has(port) && !this.refused.has(port)) this.open(port, sock)
      else if (!here && this.servers.has(port)) this.close(port)
      if (!here) this.refused.delete(port)
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    for (const port of [...this.servers.keys()]) this.close(port)
    rmSync(this.dir, { recursive: true, force: true })
  }

  private open(port: number, sock: string): void {
    const server = createServer((client: Socket) => {
      const upstream = connect(sock)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      client.pipe(upstream).pipe(client)
    })
    this.servers.set(port, server)
    server.once('error', (error: NodeJS.ErrnoException) => {
      this.servers.delete(port)
      this.refused.add(port)
      this.log(`port ${port} not published: ${error.code === 'EADDRINUSE' ? 'already in use on the server' : error.message}`)
    })
    server.listen(port, '127.0.0.1')
  }

  private close(port: number): void {
    this.servers.get(port)?.close()
    this.servers.delete(port)
  }
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
