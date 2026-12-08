import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect, type Server } from 'node:net'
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
    const publish = publishPrelude([7099, 7099, 0], '/usr/bin/node', '/h/.home/.gateway-publish-v1.cjs', '/run/c/ports')
    assert.strictEqual(publish, `'/usr/bin/node' '/h/.home/.gateway-publish-v1.cjs' '/run/c/ports' 7099 >/dev/null 2>&1 &`)
    const line = localForwards([], '/usr/bin/node', '/h/c.cjs', publish)
    assert.ok(line.startsWith(publish))
    assert.match(line, /trap 'kill \$\(jobs -p\) 2>\/dev\/null' EXIT/)
    assert.strictEqual(publishPrelude([], '/n', '/s', '/d'), '')
  })

  it('o socket do comando vira porta no 127.0.0.1 do host; some o socket, fecha; porta já ocupada não é tomada', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const port = await freePort()
    const logs: string[] = []
    const publisher = new PortPublisher(join(dir, 'ports'), [port], (message) => logs.push(message), 20).start()
    // O "servidor do agente" do outro lado do socket.
    const inside = createServer((socket) => socket.on('data', (chunk) => socket.end(`eco:${chunk}`)))
    await listen(inside, join(dir, 'ports', `${port}.sock`))
    publisher.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepStrictEqual(publisher.published(), [port])
    assert.strictEqual(await ask(port), 'eco:oi')

    await new Promise((resolve) => inside.close(resolve))
    publisher.tick()
    assert.deepStrictEqual(publisher.published(), [])

    // Porta ocupada no host: não publica, avisa uma vez.
    const other = createServer()
    await listen(other, port, '127.0.0.1')
    const again = createServer()
    await listen(again, join(dir, 'ports', `${port}.sock`))
    publisher.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    publisher.tick()
    assert.deepStrictEqual(publisher.published(), [])
    assert.strictEqual(logs.length, 1)
    assert.match(logs[0]!, /already in use/)

    publisher.stop()
    await new Promise((resolve) => again.close(resolve))
    await new Promise((resolve) => other.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
})
