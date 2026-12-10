import { networkInterfaces } from 'node:os'
import assert from 'node:assert'
import { connect, createServer, Socket } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { setGatewayReach } from './Gateway.Reach'
import { addressKind, browserEgressProxy, NetworkGate, preferredAddress, releaseBrowserEgress, setBrowserExactRule } from './Network.Gate'

/** Um CONNECT cru na porta, com ou sem token; devolve a linha de status da resposta. */
function connectThrough(port: number, target: string, token?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      const auth = token ? `Proxy-Authorization: Basic ${Buffer.from(`${token}:x`).toString('base64')}\r\n` : ''
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`)
    })
    socket.once('data', (chunk) => (resolve(chunk.toString('utf8').split('\r\n')[0]), socket.destroy()))
    socket.once('error', reject)
  })
}

/** Um cliente SOCKS5 cru: oferece os métodos, entra com o token (se o portão pedir) e pede o destino. Devolve o que veio. */
function socksThrough(port: number, host: string, target: number, token: string | undefined, methods = [0x02]): Promise<{ steps: number[][]; socket?: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    const steps: number[][] = []
    let buffer = Buffer.alloc(0)
    const need = [2, 2, 10]
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (need.length && buffer.length >= need[0]!) {
        const answer = [...buffer.subarray(0, need[0])]
        buffer = buffer.subarray(need.shift())
        steps.push(answer)
        if (steps.length === 1) {
          if (answer[1] !== 0x02) return resolve({ steps })
          const user = Buffer.from(token ?? '')
          socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([1]), Buffer.from('x')]))
        } else if (steps.length === 2) {
          if (answer[1] !== 0) return resolve({ steps })
          const name = Buffer.from(host)
          socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([target >> 8, target & 0xff])]))
        } else return resolve({ steps, socket })
      }
    })
    socket.on('error', reject)
    socket.on('close', () => resolve({ steps }))
    socket.write(Buffer.from([5, methods.length, ...methods]))
  })
}

describe('Network.Gate', () => {
  const gate = new NetworkGate()
  let port = 0
  before(async () => (port = await gate.start()))
  after(() => gate.stop())

  it('sem token (ou com um que já morreu), nenhuma conexão passa: 407', async () => {
    assert.match(await connectThrough(port, 'example.com:443'), /^HTTP\/1\.1 407/)
    const token = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: '*' }))
    gate.release(token)
    assert.match(await connectThrough(port, 'example.com:443', token), /^HTTP\/1\.1 403/)
    assert.strictEqual((await gate.decide(token, 'example.com', 443)).allowed, false)
  })

  it('o destino que a regra do comando nega: 403, com o motivo', async () => {
    const token = gate.register((host) => ({ allowed: host === 'api.github.com', reason: `regra para ${host}`, pattern: 'api.github.com' }))
    assert.match(await connectThrough(port, 'evil.example:443', token), /^HTTP\/1\.1 403/)
    gate.release(token)
  })

  it('⛔ o próprio servidor, link-local e metadados da nuvem: negados mesmo com regra "*"', async () => {
    const token = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: '*' }))
    for (const host of [
      'localhost',
      'api.localhost',
      '127.0.0.1',
      '169.254.169.254',
      'metadata.google.internal',
      '::1',
      '0.0.0.0',
      '2852039166',
      '0xa9fea9fe',
      '0251.0376.0251.0376',
      '::ffff:a9fe:a9fe',
      'fd00:ec2::254',
      '100.100.100.200',
      'metadata.goog',
      'metadata.google.internal.',
    ]) {
      assert.strictEqual((await gate.decide(token, host, 80)).allowed, false, host)
    }
    gate.release(token)
  })

  it('⛔ IPv6 mapeado em hexa e ::1 expandido: o mesmo loopback e o mesmo metadado, negados com "*" (inclusive a porta do gateway)', async () => {
    const token = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: '*' }))
    const gatewayPort = Number(process.env.PORT) || 3000
    for (const host of [
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '0:0:0:0:0:0:0:1',
      '0:0:0:0:0:ffff:7f00:1',
      '::ffff:127.0.0.1',
      '::127.0.0.1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::1',
      'fe80::1',
    ]) {
      assert.strictEqual((await gate.decide(token, host, gatewayPort)).allowed, false, `${host}:${gatewayPort}`)
      assert.strictEqual((await gate.decide(token, host, 80)).allowed, false, `${host}:80`)
    }
    for (const host of ['::ffff:c0a8:101', '::ffff:a00:1']) assert.match((await gate.decide(token, host, 80)).reason, /local network/, host)
    assert.match(await connectThrough(port, `[::ffff:7f00:1]:${gatewayPort}`, token), /^HTTP\/1\.1 403/)
    // loopback por IP literal em outra grafia só com a regra exata, como o `localhost`
    const exact = gate.register(() => ({ allowed: true, reason: 'o mongo', pattern: 'localhost:27017' }))
    assert.strictEqual((await gate.decide(exact, '::ffff:7f00:1', 27017)).address, '127.0.0.1')
    gate.release(token)
    gate.release(exact)
  })

  it('🖥️ agente de máquina (open): loopback e rede local sem regra exata; o gateway, o link-local e os metadados seguem negados', async () => {
    const gatewayPort = Number(process.env.PORT) || 3000
    const token = gate.register(() => ({ allowed: true, reason: 'agente de máquina', open: true }))
    assert.strictEqual((await gate.decide(token, 'localhost', 5432)).address, '127.0.0.1')
    assert.strictEqual((await gate.decide(token, '10.10.0.3', 6379)).allowed, true)
    assert.strictEqual((await gate.decide(token, 'localhost', gatewayPort)).allowed, false)
    assert.strictEqual((await gate.decide(token, '10.10.0.3', gatewayPort)).allowed, false)
    for (const host of ['169.254.169.254', 'metadata.google.internal', 'api.localhost']) assert.strictEqual((await gate.decide(token, host, 80)).allowed, false, host)
    gate.release(token)
  })

  it('⛔ a porta do gateway vale também para o IP privado resolvido (a LAN da própria máquina)', async () => {
    const gatewayPort = Number(process.env.PORT) || 3000
    const token = gate.register(() => ({ allowed: true, reason: 'x', pattern: `10.0.0.5:${gatewayPort}` }))
    assert.match((await gate.decide(token, '10.0.0.5', gatewayPort)).reason, /the gateway itself/)
    gate.release(token)
  })

  it('⛔ serviço local só com a regra EXATA localhost:<porta>; as portas do gateway, nunca', async () => {
    const exact = gate.register((host, port) => ({ allowed: host === 'localhost' && port === 27017, reason: 'o mongo', pattern: 'localhost:27017' }))
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      const verdict = await gate.decide(exact, host, 27017)
      assert.deepStrictEqual([verdict.allowed, verdict.address], [true, '127.0.0.1'], host)
    }
    assert.strictEqual((await gate.decide(exact, 'localhost', 6379)).allowed, false, 'outra porta')
    const wildcard = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: 'localhost:*' }))
    assert.strictEqual((await gate.decide(wildcard, 'localhost', 27017)).allowed, false, 'curinga não abre o loopback')
    const gatewayPort = Number(process.env.PORT) || 3000
    const own = gate.register(() => ({ allowed: true, reason: 'x', pattern: `localhost:${gatewayPort}` }))
    assert.match((await gate.decide(own, 'localhost', gatewayPort)).reason, /the gateway itself/)
    for (const token of [exact, wildcard, own]) gate.release(token)
  })

  it('🔌 alcance à API do gateway: desligado nega até com a regra exata; ligado, só com a regra exata; a porta do portão nunca', async () => {
    const gatewayPort = Number(process.env.PORT) || 3000
    const exact = gate.register((host, target) => ({ allowed: host === 'localhost' && target === gatewayPort, reason: 'a API', pattern: `localhost:${gatewayPort}` }))
    const wildcard = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: '*' }))
    const none = gate.register(() => ({ allowed: false, reason: 'sem regra' }))
    const own = gate.register(() => ({ allowed: true, reason: 'x', pattern: `localhost:${port}` }))
    try {
      setGatewayReach(() => false)
      const off = await gate.decide(exact, 'localhost', gatewayPort)
      assert.strictEqual(off.allowed, false, 'desligado: nem a regra exata abre')
      assert.match(off.reason, /Agentes alcançam a API deste gateway/)
      setGatewayReach(() => true)
      for (const host of ['localhost', '127.0.0.1', '::1']) {
        const verdict = await gate.decide(exact, host, gatewayPort)
        assert.deepStrictEqual([verdict.allowed, verdict.address], [true, '127.0.0.1'], host)
      }
      assert.strictEqual((await gate.decide(wildcard, 'localhost', gatewayPort)).allowed, false, 'curinga não abre')
      assert.strictEqual((await gate.decide(none, 'localhost', gatewayPort)).allowed, false, 'sem regra, não')
      assert.match((await gate.decide(own, 'localhost', port)).reason, /always denied/, 'a porta do portão segue negada ligado')
      assert.strictEqual((await gate.decide(own, '169.254.169.254', 80)).allowed, false, 'metadados seguem negados')
      // ao vivo: desliga e vale no próximo pedido
      setGatewayReach(() => false)
      assert.strictEqual((await gate.decide(exact, 'localhost', gatewayPort)).allowed, false)
    } finally {
      setGatewayReach(() => false)
      for (const token of [exact, wildcard, none, own]) gate.release(token)
    }
  })

  it('rede local só com regra exata, nunca por curinga', async () => {
    const wildcard = gate.register(() => ({ allowed: true, reason: 'tudo', pattern: '*' }))
    const exact = gate.register(() => ({ allowed: true, reason: 'o servidor', pattern: '10.0.0.5:22' }))
    assert.strictEqual((await gate.decide(wildcard, '10.0.0.5', 22)).allowed, false)
    assert.strictEqual((await gate.decide(exact, '10.0.0.5', 22)).allowed, true)
    gate.release(wildcard)
    gate.release(exact)
  })

  it('⛔ um cliente que cai no meio (RST) não derruba o gateway', async () => {
    const token = gate.register(() => ({ allowed: false, reason: 'não' }))
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(`CONNECT evil.example:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${token}:x`).toString('base64')}\r\n\r\n`)
          socket.resetAndDestroy()
          setTimeout(resolve, 30)
        })
        socket.on('error', () => undefined)
      })
    }
    assert.match(await connectThrough(port, 'evil.example:443', token), /^HTTP\/1\.1 403/)
    gate.release(token)
  })

  it('⚖️ SOCKS5 na mesma porta: o token entra como usuário; o destino passa pela mesma regra; o túnel liga; o HTTP segue igual', async () => {
    const echo = createServer((client) => client.pipe(client))
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const echoPort = (echo.address() as { port: number }).port
    const token = gate.register((host, target) => ({ allowed: host === 'localhost' && target === echoPort, reason: 'o eco', pattern: `localhost:${echoPort}` }))
    try {
      const ok = await socksThrough(port, 'localhost', echoPort, token)
      assert.deepStrictEqual(ok.steps.slice(0, 2), [
        [5, 2],
        [1, 0],
      ])
      assert.strictEqual(ok.steps[2]![1], 0x00, 'conectou')
      const echoed = await new Promise<string>((resolve) => {
        ok.socket!.once('data', (chunk) => resolve(chunk.toString('utf8')))
        ok.socket!.write('oi')
      })
      ok.socket!.destroy()
      assert.strictEqual(echoed, 'oi')

      // ⛔ O destino que a regra nega: "não permitido" (0x02); o token desconhecido não passa da senha; sem usuário e senha, nada.
      assert.strictEqual((await socksThrough(port, 'localhost', echoPort + 1, token)).steps[2]?.[1], 0x02)
      assert.deepStrictEqual((await socksThrough(port, 'localhost', echoPort, 'token-que-nao-existe')).steps[1], [1, 1])
      assert.deepStrictEqual((await socksThrough(port, 'localhost', echoPort, token, [0x00])).steps[0], [5, 0xff])
      // O HTTP continua na mesma porta.
      assert.match(await connectThrough(port, `localhost:${echoPort}`, token), /^HTTP\/1\.1 200/)
    } finally {
      gate.release(token)
      echo.close()
    }
  })

  it('classifica o endereço resolvido', () => {
    assert.deepStrictEqual(['127.0.0.1', '::ffff:127.0.0.1', 'fe80::1', '192.168.1.10', '100.64.0.1', '8.8.8.8'].map(addressKind), [
      'blocked',
      'blocked',
      'blocked',
      'private',
      'private',
      'public',
    ])
  })

  it('⚖️ o túnel liga no IPv4 antes do IPv6 (o host sem rota IPv6 perdia a conexão); só IPv6, o IPv6', () => {
    assert.strictEqual(
      preferredAddress([
        { address: '2606:4700:3037::6815:5150', family: 6 },
        { address: '104.21.81.80', family: 4 },
      ]),
      '104.21.81.80',
    )
    assert.strictEqual(preferredAddress([{ address: '2606:4700::1', family: 6 }]), '2606:4700::1')
    assert.throws(() => preferredAddress([]))
  })
})

describe('porta de rede do navegador', () => {
  const gate = new NetworkGate({ implicit: () => ({ allowed: true, reason: 'public destination' }) })
  const token = gate['implicitToken']

  it('passa o host público', async () => {
    assert.strictEqual((await gate.decide(token, '8.8.8.8', 443)).allowed, true)
  })

  it('nega loopback, metadado, rede privada e as grafias numéricas', async () => {
    for (const host of [
      '127.0.0.1',
      'localhost',
      'app.localhost',
      '[::1]',
      '10.0.0.5',
      '192.168.1.10',
      '172.16.0.1',
      '169.254.169.254',
      'metadata.google.internal',
      '2130706433',
      '0x7f000001',
      '::ffff:7f00:1',
    ])
      assert.strictEqual((await gate.decide(token, host, 8080)).allowed, false, host)
  })

  it('sem credencial de proxy cai no token implícito; o portão comum segue pedindo token (407)', async () => {
    const port = await gate.start()
    assert.match(await connectThrough(port, '127.0.0.1:80'), /403/)
    const plain = new NetworkGate()
    const plainPort = await plain.start()
    assert.match(await connectThrough(plainPort, '127.0.0.1:80'), /407/)
    gate.stop()
    plain.stop()
  })
})

describe('navegador: loopback só com a regra exata', () => {
  it('a porta com regra passa, a outra não, o curinga não existe e a do portão nunca', async () => {
    const open = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => open.listen(0, '127.0.0.1', resolve))
    const allowed = (open.address() as { port: number }).port
    const gatePort = Number(new URL(await browserEgressProxy('s-loop')).port)
    // A regra diz sim para tudo nesta conversa: só a decisão do portão separa o resto.
    setBrowserExactRule((id, _host, port) => id === 's-loop' && (port === allowed || port === gatePort))
    try {
      const proxy = Number(new URL(await browserEgressProxy('s-loop')).port)
      assert.match(await connectThrough(proxy, `127.0.0.1:${allowed}`), /200/)
      assert.match(await connectThrough(proxy, `localhost:${allowed}`), /200/)
      assert.match(await connectThrough(proxy, `127.0.0.1:${allowed + 1}`), /403/)
      assert.match(await connectThrough(proxy, `127.0.0.1:${gatePort}`), /403/)
      assert.match(await connectThrough(proxy, '169.254.169.254:80'), /403/)
      // Outra conversa, sem a regra.
      const other = Number(new URL(await browserEgressProxy('s-other')).port)
      assert.match(await connectThrough(other, `127.0.0.1:${allowed}`), /403/)
    } finally {
      setBrowserExactRule(() => false)
      releaseBrowserEgress('s-loop')
      releaseBrowserEgress('s-other')
      open.close()
    }
  })
})

describe('navegador: rede local só com a regra exata (como o terminal)', () => {
  it('o IP da LAN com regra `host:porta` passa; sem ela, ou em outra porta, 403', async (t) => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((one) => one && one.family === 'IPv4' && !one.internal && addressKind(one.address) === 'private')?.address
    if (!lan) return t.skip('sem IPv4 de rede local nesta máquina')
    const open = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => open.listen(0, lan, resolve))
    const port = (open.address() as { port: number }).port
    setBrowserExactRule((id, host, asked) => id === 's-lan' && host === lan && asked === port)
    try {
      const proxy = Number(new URL(await browserEgressProxy('s-lan')).port)
      assert.match(await connectThrough(proxy, `${lan}:${port}`), /200/)
      assert.match(await connectThrough(proxy, `${lan}:${port + 1}`), /403/)
      const other = Number(new URL(await browserEgressProxy('s-lan-other')).port)
      assert.match(await connectThrough(other, `${lan}:${port}`), /403/)
    } finally {
      setBrowserExactRule(() => false)
      releaseBrowserEgress('s-lan')
      releaseBrowserEgress('s-lan-other')
      open.close()
    }
  })
})
