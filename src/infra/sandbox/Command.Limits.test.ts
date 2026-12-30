import assert from 'node:assert'
import { describe, it } from 'node:test'
import { CommandLimits, commandLimitValues, GATEWAY_CPU_WEIGHT, ICgroupFs, joinPrelude, limitFiles, ownCgroup } from './Command.Limits'

/** Um cgroup de mentira: arquivos num mapa; `denied` recusa a escrita (sem delegação). */
function fakeFs(files: Record<string, string>, denied: string[] = []) {
  const written: Array<[string, string]> = []
  const fs: ICgroupFs = {
    read: (path) => {
      if (!(path in files)) throw new Error(`ENOENT ${path}`)
      return files[path]!
    },
    write: (path, value) => {
      if (denied.some((prefix) => path.startsWith(prefix))) throw new Error(`EACCES ${path}`)
      written.push([path, value])
      files[path] = value
    },
    mkdir: (path) => void (files[`${path}/`] = ''),
    rmdir: (path) => void delete files[`${path}/`],
    exists: (path) => `${path}/` in files,
  }
  return { fs, written, files }
}

const service = '/sys/fs/cgroup/system.slice/agents-gateway.service'
const delegated = () => ({
  '/proc/self/cgroup': '0::/system.slice/agents-gateway.service\n',
  [`${service}/cgroup.controllers`]: 'cpuset cpu io memory pids',
  [`${service}/cgroup.procs`]: '100\n101\n',
})
const values = () => ({ cpus: 2, memoryMb: 3072, pids: 4096 })

describe('teto por comando (cgroup v2)', () => {
  it('os números do ambiente; inválido fica no padrão; 0 desliga', () => {
    assert.deepStrictEqual(commandLimitValues({ GATEWAY_COMMAND_CPUS: '1.5', GATEWAY_COMMAND_MEMORY_MB: 'x', GATEWAY_COMMAND_PIDS: '0' }), { cpus: 1.5, memoryMb: 3072, pids: 0 })
    assert.deepStrictEqual(limitFiles({ cpus: 1.5, memoryMb: 1024, pids: 0 }), {
      'cpu.max': '150000 100000',
      'memory.max': String(1024 * 1024 * 1024),
      'memory.swap.max': String(1024 * 1024 * 1024),
      'pids.max': 'max',
    })
    assert.strictEqual(ownCgroup('12:pids:/x\n0::/system.slice/a.service\n'), '/system.slice/a.service')
    assert.strictEqual(joinPrelude("/c/cmd-a'b"), `echo $$ > '/c/cmd-a'\\''b/cgroup.procs' 2>/dev/null; `)
  })

  it('com delegação: o serviço vai para a folha, liga os controladores, e cada comando ganha a pasta com o teto', () => {
    const { fs, written, files } = fakeFs(delegated())
    const limits = new CommandLimits(fs, values, 'linux', '/sys/fs/cgroup', () => undefined)
    const opened = limits.open()!
    assert.ok(opened)
    assert.deepStrictEqual(
      written.filter(([path]) => path.endsWith('gateway/cgroup.procs')).map(([, pid]) => pid),
      ['100', '101'],
    )
    assert.strictEqual(files[`${service}/cgroup.subtree_control`], '+cpu +memory +pids')
    // ⛔ O nome é aleatório (o `/sys/fs/cgroup` é legível no cerco: nada de token ali), e cada comando tem o seu.
    assert.match(opened.dir, new RegExp(`^${service}/cmd-[0-9a-f]{24}$`))
    assert.notStrictEqual(limits.open()!.dir, opened.dir)
    assert.strictEqual(files[`${opened.dir}/cpu.max`], '200000 100000')
    assert.strictEqual(files[`${opened.dir}/pids.max`], '4096')
    assert.strictEqual(opened.prelude, `echo $$ > '${opened.dir}/cgroup.procs' 2>/dev/null; `)
    // O fim mata o que sobrou e apaga a pasta.
    opened.close()
    assert.strictEqual(files[`${opened.dir}/cgroup.kill`], '1')
    assert.ok(!(`${opened.dir}/` in files))
  })

  it('o gateway pesa mais que os comandos na CPU, depois de ligar o controlador; os comandos ficam no padrão', () => {
    const { fs, written, files } = fakeFs(delegated())
    const opened = new CommandLimits(fs, values, 'linux', '/sys/fs/cgroup', () => undefined).open()!
    assert.ok(GATEWAY_CPU_WEIGHT > 100)
    assert.strictEqual(files[`${service}/gateway/cpu.weight`], String(GATEWAY_CPU_WEIGHT))
    const order = written.map(([path]) => path)
    assert.ok(order.indexOf(`${service}/gateway/cpu.weight`) > order.indexOf(`${service}/cgroup.subtree_control`))
    assert.ok(!(`${opened.dir}/cpu.weight` in files))
  })

  it('a prioridade recusada não desliga o teto dos comandos', () => {
    const logs: string[] = []
    const { fs, files } = fakeFs(delegated(), [`${service}/gateway/cpu.weight`])
    const opened = new CommandLimits(fs, values, 'linux', '/sys/fs/cgroup', (message) => logs.push(message)).open()!
    assert.strictEqual(files[`${opened.dir}/cpu.max`], '200000 100000')
    assert.match(logs[0]!, /prioridade do gateway não aplicada/)
  })

  it('sem delegação (o cgroup é do root) ou no Mac: sem teto, o comando roda como sempre', () => {
    const logs: string[] = []
    const { fs } = fakeFs(delegated(), [service])
    assert.strictEqual(new CommandLimits(fs, values, 'linux', '/sys/fs/cgroup', (message) => logs.push(message)).open(), undefined)
    assert.match(logs[0]!, /desligado/)
    assert.strictEqual(new CommandLimits(fakeFs(delegated()).fs, values, 'darwin').open(), undefined)
  })
})
