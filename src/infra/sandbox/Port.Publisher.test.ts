import assert from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { PortPublisher, publishPrelude, splitLocalPorts } from './Port.Publisher'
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
  })

  it('o auxiliar entra no prelúdio junto dos encaminhadores e morre com o comando (o mesmo trap)', () => {
    const publish = publishPrelude([7099, 7099, 0], '/usr/bin/node', '/h/.home/.gateway-publish-v2.cjs', '/run/c/ports')
    assert.strictEqual(publish, `'/usr/bin/node' '/h/.home/.gateway-publish-v2.cjs' '/run/c/ports' 7099 >/dev/null 2>&1 &`)
    const line = localForwards([], '/usr/bin/node', '/h/c.cjs', publish)
    assert.ok(line.startsWith(publish))
    assert.match(line, /trap 'kill \$\(jobs -p\) 2>\/dev\/null' EXIT/)
    assert.strictEqual(publishPrelude([], '/n', '/s', '/d'), '')
  })

  it('o socket é do host; conexão do auxiliar esperando abre a porta no 127.0.0.1; sem ela, fecha; porta já ocupada não é tomada', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const port = await freePort()
    const logs: string[] = []
    const publisher = new PortPublisher(join(dir, 'ports'), [port], (message) => logs.push(message)).start()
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
    await wait(30)
    assert.deepStrictEqual(publisher.published(), [port])
    assert.strictEqual(await ask(port), 'eco:oi')

    // Sem conexão esperando (o servidor de dentro parou): a porta do host fecha.
    await helper().then((conn) => conn.destroy())
    await wait(30)
    assert.deepStrictEqual(publisher.published(), [])
    first.destroy()

    // Porta já ocupada no host: não publica, avisa uma vez.
    const other = createServer()
    await listen(other, port, '127.0.0.1')
    const a = await helper()
    const b = await helper()
    await wait(30)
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
})
