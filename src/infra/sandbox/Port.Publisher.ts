import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

/**
 * 🔌 A PORTA LOCAL PUBLICADA (Linux). No Linux cada comando cercado tem a própria rede (`--unshare-net`): o servidor que o
 * agente sobe na porta 7099 escuta só ali, e o navegador do agente (no host) e os outros comandos batiam numa 7099 vazia.
 *
 * Com a regra EXATA `localhost:<porta>` e a porta LIVRE no host quando o comando começa, a porta é do comando (ele é o
 * servidor), e a ponte vai no sentido contrário do encaminhador de cliente (`localForwards`):
 * 1. O HOST (`PortPublisher`) abre antes do comando o Unix socket `<pasta do comando>/ports/<porta>.sock`. A pasta do
 *    comando entra no cerco SÓ LEITURA (é reaberta dentro de `run/commands`, que fica fechada; no bubblewrap a escrita ali
 *    morre), então o socket é do host e o comando só CONECTA nele (conectar num socket de montagem só leitura vale, é o
 *    mesmo caminho do portão).
 * 2. Dentro do cerco, o auxiliar (`PUBLISHER_SOURCE`) vê na tabela da própria rede (`/proc/net/tcp*`) quando alguém passa a
 *    ouvir na porta e deixa algumas conexões ESPERANDO no socket do host.
 * 3. O host, com conexão esperando, abre `127.0.0.1:<porta>`; cada cliente que chega pega uma delas, o host manda um byte
 *    de sinal e o auxiliar liga a conexão à porta de dentro (e repõe a espera). Sem ninguém ouvindo dentro, o auxiliar
 *    fecha as que esperam e o host fecha a porta.
 * Daí o navegador do agente chega direto, e os outros comandos chegam pela regra (para eles a porta já está ocupada no host:
 * entram como cliente, pelo portão).
 * ⛔ Só `127.0.0.1` (nunca `0.0.0.0`), só a porta da regra exata (o filtro das portas do gateway vem antes), porta já
 * ocupada no host não é tomada, e o socket é criado pelo host numa pasta que nenhum comando grava (nada de link plantado).
 */

/** O nome muda com a versão do auxiliar (o arquivo é gravado uma vez só, com `O_EXCL`, como o `writeConnector`). */
export const PUBLISHER_NAME = '.gateway-publish-v3.cjs'
/** Quanto o auxiliar espera entre uma olhada e outra. */
export const PUBLISH_POLL_MS = 500
/** Quantas conexões o auxiliar deixa esperando por porta (repostas a cada uso). */
export const PUBLISH_POOL = 4
/** Quanto um cliente espera por uma conexão do auxiliar quando todas estão em uso. */
export const PUBLISH_WAIT_MS = 5000
/** Teto de conexões simultâneas (ligadas) por porta publicada: o excedente é fechado. */
export const PUBLISH_MAX_CONNECTIONS = 64
/** Quanto uma conexão publicada pode ficar sem tráfego antes de ser fechada (10 min). */
export const PUBLISH_IDLE_MS = 10 * 60 * 1000
/** O byte que o host manda ao auxiliar: "chegou cliente, liga à porta". */
const SIGNAL = 0x01

export const PUBLISHER_SOURCE = [
  "const net = require('net')",
  "const fs = require('fs')",
  "const path = require('path')",
  'const [dir, ...list] = process.argv.slice(2)',
  'const ports = list.map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536)',
  // Quem ouve em cada porta pedida, na tabela DESTA rede: porta → o host de onde ligar (fora do mapa: ninguém).
  // ⚖️ Uma leitura das tabelas por VOLTA, não por porta: o kernel percorre a tabela inteira do servidor a cada leitura (~1,7 ms),
  // e com 11 portas liberadas cada comando parado gastava 7,6% de CPU (27/12, na .4: cinco deles, ~40% de um núcleo).
  // Sinal de falha: `.gateway-publish-*.cjs` com CPU acima de 1% parado.
  'const wanted = new Set(ports)',
  'const listeners = () => {',
  '  const found = new Map()',
  "  for (const [file, host] of [['/proc/net/tcp', '127.0.0.1'], ['/proc/net/tcp6', '::1']]) {",
  "    let text = ''",
  "    try { text = fs.readFileSync(file, 'utf8') } catch { continue }",
  "    for (const line of text.split('\\n').slice(1)) {",
  '      const cols = line.trim().split(/\\s+/)',
  "      if (cols.length < 4 || cols[3] !== '0A') continue",
  "      const port = parseInt(cols[1].slice(cols[1].lastIndexOf(':') + 1), 16)",
  '      if (wanted.has(port) && !found.has(port)) found.set(port, host)',
  '    }',
  '  }',
  '  return found',
  '}',
  // As conexões esperando no socket do host, por porta.
  'const idle = new Map(ports.map((port) => [port, new Set()]))',
  'const hosts = new Map()',
  'const wait = (port) => {',
  "  const conn = net.connect(path.join(dir, port + '.sock'))",
  '  const set = idle.get(port)',
  '  set.add(conn)',
  "  conn.on('error', () => set.delete(conn))",
  "  conn.on('close', () => set.delete(conn))",
  "  conn.once('data', (chunk) => {",
  '    set.delete(conn)',
  '    conn.pause()',
  '    const rest = chunk.subarray(1)',
  '    if (rest.length) conn.unshift(rest)',
  '    const upstream = net.connect(port, hosts.get(port) || "127.0.0.1")',
  "    upstream.on('error', () => conn.destroy())",
  "    conn.on('error', () => upstream.destroy())",
  "    conn.on('close', () => upstream.destroy())",
  "    upstream.on('close', () => conn.destroy())",
  '    conn.pipe(upstream).pipe(conn)',
  '    fill(port)',
  '  })',
  '}',
  `const fill = (port) => { while (hosts.get(port) && idle.get(port).size < ${PUBLISH_POOL}) wait(port) }`,
  'const tick = () => {',
  '  const found = listeners()',
  '  for (const port of ports) {',
  '    const host = found.get(port)',
  '    if (host) {',
  '      hosts.set(port, host)',
  '      fill(port)',
  '    } else if (hosts.get(port)) {',
  '      hosts.delete(port)',
  '      for (const conn of idle.get(port)) conn.destroy()',
  '      idle.get(port).clear()',
  '    }',
  '  }',
  '}',
  `setInterval(tick, ${PUBLISH_POLL_MS})`,
  'tick()',
  '',
].join('\n')

/** A pasta dos sockets publicados de um comando (dentro da pasta dele, que só ele lê e nenhum comando grava). */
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
export async function splitLocalPorts(
  ports: readonly number[],
  busy: (port: number) => Promise<boolean> = hostPortBusy,
  /** ⛔ As portas que a decisão final de rede libera (todas as camadas): fora dela, nunca publica (vai como cliente, e o portão nega). */
  publishable?: readonly number[],
): Promise<{ client: number[]; publish: number[] }> {
  const unique = [...new Set(ports)]
  // Porta fora da faixa não publica: segue para o encaminhador, que a descarta como sempre.
  const valid = (port: number) => Number.isInteger(port) && port > 0 && port < 65536
  const marks = await Promise.all(unique.map((port) => (valid(port) && (!publishable || publishable.includes(port)) ? busy(port) : Promise.resolve(true))))
  return { client: unique.filter((_, index) => marks[index]), publish: unique.filter((_, index) => !marks[index]) }
}

/** Uma porta publicada: o socket que o auxiliar procura, as conexões dele esperando e a porta aberta no host. */
interface IPublishedPort {
  bridge: Server
  idle: Socket[]
  waiting: { client: Socket; timer: NodeJS.Timeout }[]
  active: number
  tcp?: Server
  /** O host recusou a porta (já ocupada): não tenta de novo enquanto o auxiliar segue esperando. */
  refused?: boolean
}

/**
 * O lado do HOST: abre `<pasta>/<porta>.sock` para o auxiliar de dentro e, enquanto ele tiver conexão esperando (há quem
 * ouça na porta lá dentro), abre `127.0.0.1:<porta>` e liga cada cliente a uma delas. `stop()` (o fim do comando) fecha
 * tudo e apaga a pasta.
 */
export class PortPublisher {
  private readonly open = new Map<number, IPublishedPort>()

  constructor(
    private readonly dir: string,
    private readonly ports: readonly number[],
    private readonly log: (message: string) => void = (message) => console.warn(message),
    private readonly waitMs = PUBLISH_WAIT_MS,
    private readonly maxConnections = PUBLISH_MAX_CONNECTIONS,
    private readonly idleMs = PUBLISH_IDLE_MS,
  ) {}

  start(): this {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    for (const port of new Set(this.ports)) {
      const sock = join(this.dir, `${port}.sock`)
      if (existsSync(sock)) rmSync(sock, { force: true })
      const entry: IPublishedPort = { idle: [], waiting: [], active: 0, bridge: createServer((helper) => this.arrive(port, entry, helper)) }
      entry.bridge.on('error', (error: Error) => this.log(`port ${port} not published: ${error.message}`))
      entry.bridge.listen(sock)
      this.open.set(port, entry)
    }
    return this
  }

  /** As portas abertas no host agora (para o teste e o log). */
  published(): number[] {
    return [...this.open].filter(([, entry]) => entry.tcp?.listening).map(([port]) => port)
  }

  stop(): void {
    for (const entry of this.open.values()) {
      entry.bridge.close()
      entry.tcp?.close()
      for (const helper of entry.idle) helper.destroy()
      for (const { client, timer } of entry.waiting) {
        clearTimeout(timer)
        client.destroy()
      }
    }
    this.open.clear()
    rmSync(this.dir, { recursive: true, force: true })
  }

  /** Uma conexão do auxiliar chegou: atende quem espera ou fica na fila; a primeira abre a porta no host. */
  private arrive(port: number, entry: IPublishedPort, helper: Socket): void {
    helper.on('error', () => helper.destroy())
    helper.once('close', () => {
      const index = entry.idle.indexOf(helper)
      if (index >= 0) entry.idle.splice(index, 1)
      this.settle(port, entry)
    })
    const pending = entry.waiting.shift()
    if (pending) {
      clearTimeout(pending.timer)
      this.join(port, entry, pending.client, helper)
      return
    }
    entry.idle.push(helper)
    if (!entry.tcp && !entry.refused) this.listen(port, entry)
  }

  private listen(port: number, entry: IPublishedPort): void {
    const tcp = createServer((client) => this.serve(port, entry, client))
    entry.tcp = tcp
    tcp.once('error', (error: NodeJS.ErrnoException) => {
      if (entry.tcp === tcp) entry.tcp = undefined
      entry.refused = true
      this.log(`port ${port} not published: ${error.code === 'EADDRINUSE' ? 'already in use on the server' : error.message}`)
    })
    tcp.listen(port, '127.0.0.1')
  }

  /** Um cliente chegou na porta do host: pega uma conexão do auxiliar, ou espera a próxima (até `waitMs`). */
  private serve(port: number, entry: IPublishedPort, client: Socket): void {
    client.on('error', () => client.destroy())
    // ⛔ Teto por porta: cliente ligado ou esperando conta; passou do teto, fecha (nada de descritor sem fim).
    if (entry.active + entry.waiting.length >= this.maxConnections) return void client.destroy()
    const helper = entry.idle.shift()
    if (helper) return this.join(port, entry, client, helper)
    const timer = setTimeout(() => {
      entry.waiting = entry.waiting.filter((item) => item.client !== client)
      client.destroy()
    }, this.waitMs)
    entry.waiting.push({ client, timer })
  }

  private join(port: number, entry: IPublishedPort, client: Socket, helper: Socket): void {
    entry.active += 1
    helper.write(Buffer.from([SIGNAL]))
    client.pipe(helper).pipe(client)
    client.once('close', () => helper.destroy())
    helper.once('close', () => client.destroy())
    // ⛔ Ocioso demais (sem byte nenhum nos dois sentidos) fecha a conexão.
    client.setTimeout(this.idleMs, () => client.destroy())
    helper.setTimeout(this.idleMs, () => helper.destroy())
    client.on('data', () => helper.setTimeout(this.idleMs))
    helper.on('data', () => client.setTimeout(this.idleMs))
    let done = false
    const end = () => {
      if (done) return
      done = true
      entry.active -= 1
      this.settle(port, entry)
    }
    client.once('close', end)
    helper.once('close', end)
  }

  /** Sem conexão do auxiliar esperando nem cliente ligado: ninguém ouve lá dentro, a porta do host fecha. */
  private settle(port: number, entry: IPublishedPort): void {
    if (entry.idle.length || entry.active > 0 || !this.open.has(port)) return
    entry.tcp?.close()
    entry.tcp = undefined
    entry.refused = false
  }
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
