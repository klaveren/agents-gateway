import assert from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { PortPublisher, publishPrelude, PUBLISHER_SOURCE, splitLocalPorts } from './Port.Publisher'
import { localForwards } from './Project.Sandbox'

const listen = (server: Server, ...args: unknown[]) => new Promise<void>((resolve) => (server.listen as (...a: unknown[]) => void)(...args, resolve))
const freePort = async () => {
  const probe = createServer()
  await listen(probe, 0, '127.0.0.1')
  const port = (probe.address() as { port: number }).port
  await new Promise((resolve) => probe.close(resolve))
  return port
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Espera a condição (até 5 s), não um tempo fixo: com a máquina carregada, 30 ms não bastavam e o servidor aberto prendia o processo. */
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 500 && !ready(); i += 1) await wait(10)
}
const ask = (port: number) =>
  new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write('oi'))
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString()
      socket.end()
    })
    socket.on('end', () => resolve(text))
    socket.on('error', reject)
  })

describe('porta local publicada (Linux)', () => {
  it('porta ocupada no host é de cliente; a livre, o comando publica', async () => {
    const split = await splitLocalPorts([4000, 7099, 4000], async (port) => port === 4000)
    assert.deepStrictEqual(split, { client: [4000], publish: [7099] })
    // Fora da faixa nem pergunta ao host: vai ao encaminhador, que a descarta.
    assert.deepStrictEqual(await splitLocalPorts([70000, 0]), { client: [70000, 0], publish: [] })
    // ⛔ Porta que a decisão final de rede nega (fora de `publishable`) nunca publica, mesmo livre.
    assert.deepStrictEqual(await splitLocalPorts([7099, 7100], async () => false, [7099]), { client: [7100], publish: [7099] })
  })

  it('o auxiliar entra no prelúdio junto dos encaminhadores e morre com o comando (o mesmo trap)', () => {
    const publish = publishPrelude([7099, 7099, 0], '/usr/bin/node', '/h/.home/.gateway-publish-v3.cjs', '/run/c/ports')
    assert.strictEqual(publish, `'/usr/bin/node' '/h/.home/.gateway-publish-v3.cjs' '/run/c/ports' 7099 >/dev/null 2>&1 &`)
    const line = localForwards([], '/usr/bin/node', '/h/c.cjs', publish)
    assert.ok(line.startsWith(publish))
    assert.match(line, /trap 'kill \$\(jobs -p\) 2>\/dev\/null' EXIT/)
    assert.strictEqual(publishPrelude([], '/n', '/s', '/d'), '')
  })

  it('o socket é do host; conexão do auxiliar esperando abre a porta no 127.0.0.1; sem ela, fecha; porta já ocupada não é tomada', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const port = await freePort()
    const logs: string[] = []
    const publisher = new PortPublisher(join(dir, 'ports'), [port], (message) => logs.push(message)).start()
    t.after(() => publisher.stop())
    const sock = join(dir, 'ports', `${port}.sock`)
    assert.ok(existsSync(sock), 'o host cria o socket antes do comando')
    assert.deepStrictEqual(publisher.published(), [])

    // O "auxiliar" de dentro: espera o byte de sinal e responde como o servidor do agente.
    const helper = () =>
      new Promise<Socket>((resolve) => {
        const conn = connect(sock, () => resolve(conn))
        conn.once('data', (chunk: Buffer) => {
          assert.strictEqual(chunk[0], 1)
          const rest = chunk.subarray(1).toString()
          const reply = (text: string) => conn.end(`eco:${text}`)
          if (rest) reply(rest)
          else conn.once('data', (more) => reply(more.toString()))
        })
      })
    const first = await helper()
    await until(() => publisher.published().length === 1)
    assert.deepStrictEqual(publisher.published(), [port])
    assert.strictEqual(await ask(port), 'eco:oi')

    // Sem conexão esperando (o servidor de dentro parou): a porta do host fecha.
    await helper().then((conn) => conn.destroy())
    await until(() => publisher.published().length === 0)
    assert.deepStrictEqual(publisher.published(), [])
    first.destroy()

    // Porta já ocupada no host: não publica, avisa uma vez.
    const other = createServer()
    t.after(() => other.close())
    await listen(other, port, '127.0.0.1')
    const a = await helper()
    const b = await helper()
    await until(() => logs.length > 0)
    assert.deepStrictEqual(publisher.published(), [])
    assert.strictEqual(logs.length, 1)
    assert.match(logs[0]!, /already in use/)

    publisher.stop()
    assert.ok(!existsSync(join(dir, 'ports')))
    a.destroy()
    b.destroy()
    await new Promise((resolve) => other.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })

  it('⚡ o auxiliar lê a tabela de rede uma vez por volta (não por porta) e liga só às portas que alguém ouve', () => {
    const reads: string[] = []
    const row = (hex: string, state: string) => `   0: 00000000:${hex} 00000000:0000 ${state} 00000000:00000000`
    const tables: Record<string, string> = {
      // 7099 (1BBB) ouvindo; 7100 (1BBC) só com conexão aberta; 7101 (1BBD) ouvindo no IPv6; 8000 (1F40) fora da lista.
      '/proc/net/tcp': ['  sl  local_address', row('1BBB', '0A'), row('1BBC', '01'), row('1F40', '0A')].join('\n'),
      '/proc/net/tcp6': ['  sl  local_address', row('1BBD', '0A')].join('\n'),
    }
    const connected: string[] = []
    const conn = () => ({ on() {}, once() {}, destroy() {} })
    const modules: Record<string, unknown> = {
      fs: { readFileSync: (file: string) => (reads.push(file), tables[file]) },
      net: { connect: (path: string) => (connected.push(path), conn()) },
      path: { join },
    }
    let tick: () => void = () => {}
    const argv = ['node', 'x.cjs', '/p', ...Array.from({ length: 11 }, (_, i) => String(7099 + i))]
    runInNewContext(PUBLISHER_SOURCE, { require: (name: string) => modules[name], process: { argv }, setInterval: (fn: () => void) => (tick = fn) })
    assert.deepStrictEqual(reads, ['/proc/net/tcp', '/proc/net/tcp6'])
    assert.deepStrictEqual([...new Set(connected)], ['/p/7099.sock', '/p/7101.sock'])
    tick()
    assert.strictEqual(reads.length, 4)
  })

  it('teto de conexões simultâneas por porta: o excedente é fechado', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const port = await freePort()
    const publisher = new PortPublisher(join(dir, 'ports'), [port], () => {}, 5000, 2, 60_000).start()
    const sock = join(dir, 'ports', `${port}.sock`)
    const helpers: Socket[] = []
    for (let i = 0; i < 3; i += 1) helpers.push(connect(sock))
    await wait(60)
    const clients: Socket[] = []
    const closed: boolean[] = [false, false, false]
    for (let i = 0; i < 3; i += 1) {
      const client = connect(port, '127.0.0.1')
      client.on('error', () => {})
      client.on('close', () => (closed[i] = true))
      clients.push(client)
      await wait(40)
    }
    await wait(60)
    assert.deepStrictEqual(closed.map(Boolean), [false, false, true], 'o terceiro passou do teto de 2')
    for (const socket of [...clients, ...helpers]) socket.destroy()
    publisher.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('conexão ociosa além do tempo máximo é fechada', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const port = await freePort()
    const publisher = new PortPublisher(join(dir, 'ports'), [port], () => {}, 5000, 64, 150).start()
    const helper = connect(join(dir, 'ports', `${port}.sock`))
    helper.on('error', () => {})
    await wait(60)
    const client = connect(port, '127.0.0.1')
    client.on('error', () => {})
    let closed = false
    client.on('close', () => (closed = true))
    await wait(60)
    assert.ok(!closed, 'ainda dentro do tempo')
    await wait(300)
    assert.ok(closed, 'ocioso além do tempo: fechada')
    helper.destroy()
    publisher.stop()
    rmSync(dir, { recursive: true, force: true })
  })
})
