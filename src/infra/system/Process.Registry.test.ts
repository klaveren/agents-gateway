import assert from 'node:assert'
import { describe, it } from 'node:test'
import { ICgroupUsage, IProcInfo, IRegistrySources, parseProcStat, parsePsLine, parsePsTime, parseVmStat, ProcessRegistry, readCgroup, treeOf } from './Process.Registry'

const proc = (pid: number, ppid: number, name: string, cpuMs: number, rssMb: number): IProcInfo => ({ pid, ppid, name, cpuMs, rssBytes: rssMb * 1024 * 1024 })

/** Fontes de mentira: a tabela e o relógio mudam entre leituras. */
function sources(state: { table: IProcInfo[]; now: number; cgroups?: Record<string, ICgroupUsage> }): IRegistrySources {
  return {
    processes: () => new Map(state.table.map((info) => [info.pid, info])),
    cgroup: (dir) => state.cgroups?.[dir],
    machine: () => ({ cpus: 4, load: [1, 1, 1], memoryTotal: 8e9, memoryAvailable: 4e9 }),
    now: () => state.now,
    selfPid: 1,
    platform: 'linux',
  }
}

describe('Process.Registry', () => {
  it('lê o /proc/<pid>/stat com nome que tem espaço e parêntese', () => {
    const fields = Array.from({ length: 50 }, () => '0')
    // Campos a partir do 3: estado(3) ppid(4) … utime(14) stime(15) … rss(24).
    fields[0] = 'S'
    fields[1] = '42'
    fields[11] = '150'
    fields[12] = '50'
    fields[21] = '256'
    const info = parseProcStat(7, `7 (node (x) y) ${fields.join(' ')}`)
    assert.deepStrictEqual(info, { pid: 7, ppid: 42, name: 'node (x) y', cpuMs: 2000, rssBytes: 256 * 4096 })
    assert.strictEqual(parseProcStat(7, 'lixo'), undefined)
  })

  it('lê o ps do Mac (tempo com dia, hora e minuto)', () => {
    assert.strictEqual(parsePsTime('1:02.50'), 62_500)
    assert.strictEqual(parsePsTime('1:00:00.00'), 3_600_000)
    assert.strictEqual(parsePsTime('2-00:00:01.00'), 2 * 86_400_000 + 1000)
    assert.deepStrictEqual(parsePsLine('  812   1  20480   0:03.10 /usr/local/bin/node'), { pid: 812, ppid: 1, rssBytes: 20480 * 1024, cpuMs: 3100, name: 'node' })
  })

  it('a memória disponível do Mac conta o cache que o sistema devolve', () => {
    const text =
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      10.\nPages active:    99.\nPages inactive:  20.\nPages speculative: 3.\nPages purgeable:  7.\n'
    assert.strictEqual(parseVmStat(text), 40 * 16384)
    assert.strictEqual(parseVmStat('nada'), undefined)
  })

  it('a árvore do pid pega netos e ignora quem não é dela', () => {
    const table = new Map([proc(10, 1, 'bash', 0, 1), proc(11, 10, 'node', 0, 1), proc(12, 11, 'esbuild', 0, 1), proc(20, 1, 'outro', 0, 1)].map((info) => [info.pid, info]))
    assert.deepStrictEqual(treeOf(10, table), [10, 11, 12])
    assert.deepStrictEqual(treeOf(99, table), [])
  })

  it('lê o cgroup do comando', () => {
    const files: Record<string, string> = { '/cg/cpu.stat': 'usage_usec 2500000\nuser_usec 1', '/cg/memory.current': '1048576\n', '/cg/cgroup.procs': '5\n6\n' }
    assert.deepStrictEqual(
      readCgroup('/cg', (path) => files[path]!),
      { cpuMs: 2500, memoryBytes: 1048576, pids: [5, 6] },
    )
    assert.strictEqual(
      readCgroup('/x', () => {
        throw new Error('ENOENT')
      }),
      undefined,
    )
  })

  it('soma a árvore do comando, calcula a CPU entre leituras e separa o resto da máquina', () => {
    const state = {
      now: 0,
      table: [proc(1, 0, 'gateway', 1000, 300), proc(10, 1, 'bash', 0, 2), proc(11, 10, 'node', 0, 98), proc(30, 1, 'chromium', 0, 400), proc(40, 0, 'esbuild', 0, 50)],
    }
    const registry = new ProcessRegistry(sources(state))
    const handle = registry.register({
      token: 'tok-secret',
      kind: 'background',
      command: 'npm run dev',
      startedAt: new Date(0),
      agentId: 'zeus',
      projectId: 'logiccus',
      sessionId: 's1',
    })
    handle.track(10)
    const first = registry.snapshot()
    assert.strictEqual(first.commands.length, 1)
    const command = first.commands[0]!
    assert.strictEqual(command.cpuPercent, null, 'sem leitura anterior não há porcentagem')
    assert.strictEqual(command.memoryBytes, 100 * 1024 * 1024)
    assert.strictEqual(command.processes, 2)
    assert.strictEqual(command.source, 'tree')
    assert.ok(!JSON.stringify(first).includes('tok-secret'), 'o token de rede nunca sai na resposta')
    // 1 s depois: o node gastou 500 ms de CPU (50% de um núcleo); o esbuild, 1 s (100%).
    state.now = 1000
    state.table = state.table.map((info) => (info.pid === 11 ? { ...info, cpuMs: 500 } : info.pid === 40 ? { ...info, cpuMs: 1000 } : info))
    const second = registry.snapshot()
    assert.strictEqual(second.commands[0]!.cpuPercent, 50)
    const others = new Map(second.others.map((item) => [item.name, item]))
    assert.ok(!others.has('bash') && !others.has('node') && !others.has('gateway'), 'o que é do comando e o próprio gateway não entram em "fora"')
    assert.strictEqual(others.get('chromium')?.gateway, true)
    assert.strictEqual(others.get('esbuild')?.gateway, false)
    assert.strictEqual(others.get('esbuild')?.cpuPercent, 100)
    handle.close()
    assert.strictEqual(registry.snapshot().commands.length, 0)
  })

  it('pedidos seguidos dentro de 2 s reusam a mesma leitura (a tabela da máquina não é varrida de novo)', async () => {
    const state = { now: 0, table: [proc(1, 0, 'gateway', 0, 100)] }
    let reads = 0
    const base = sources(state)
    const registry = new ProcessRegistry({ ...base, processes: () => (reads++, base.processes()) })
    const first = await registry.fresh(0)
    const counted = reads
    state.now = 1500
    assert.strictEqual(await registry.fresh(0), first)
    assert.strictEqual(reads, counted)
    state.now = 2500
    assert.notStrictEqual(await registry.fresh(0), first)
    assert.ok(reads > counted)
  })

  it('com cgroup, mede pelo cgroup (filhos e órfãos incluídos)', () => {
    const state = { now: 0, table: [proc(1, 0, 'gateway', 0, 100), proc(50, 0, 'orfao', 0, 10)], cgroups: { '/cg/cmd-a': { cpuMs: 0, memoryBytes: 2048, pids: [50] } } }
    const registry = new ProcessRegistry(sources(state))
    registry.register({ token: 'a', kind: 'run', command: 'make', startedAt: new Date(0), cgroup: '/cg/cmd-a' })
    registry.snapshot()
    state.now = 2000
    state.cgroups['/cg/cmd-a'] = { cpuMs: 4000, memoryBytes: 4096, pids: [50] }
    const snapshot = registry.snapshot()
    assert.deepStrictEqual([snapshot.commands[0]!.cpuPercent, snapshot.commands[0]!.memoryBytes, snapshot.commands[0]!.source], [200, 4096, 'cgroup'])
    assert.ok(!snapshot.others.some((item) => item.pid === 50), 'o pid do cgroup não aparece fora')
  })
})
