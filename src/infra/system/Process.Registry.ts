import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { join } from 'node:path'

/**
 * 🔭 O explorador de processos: o que cada comando dos agentes está gastando agora (CPU e memória), com quem o abriu
 * (conversa, agente, projeto), e o que roda na máquina fora deles. Só leitura: nada aqui mata processo.
 *
 * Linux com o teto por comando (`Command.Limits`): o cgroup do comando mede tudo dele, filhos e órfãos incluídos.
 * Sem cgroup (Mac, ou sem delegação): a árvore do pid na tabela de processos, aproximada.
 */

/** Um processo da máquina, como a tabela o lê. */
export interface IProcInfo {
  pid: number
  ppid: number
  name: string
  /** CPU acumulada desde que nasceu, em ms. */
  cpuMs: number
  rssBytes: number
}

/** Um comando de agente em curso. */
export interface ICommandEntry {
  token: string
  kind: 'run' | 'background'
  command: string
  startedAt: Date
  sessionId?: string
  agentId?: string
  projectId?: string
  pid?: number
  cgroup?: string
}

export interface ICommandUsage extends Omit<ICommandEntry, 'startedAt' | 'cgroup' | 'token'> {
  id: string
  startedAt: string
  /** `null` na primeira leitura (sem par para comparar). */
  cpuPercent: number | null
  memoryBytes: number
  processes: number
  source: 'cgroup' | 'tree'
}

export interface IOtherUsage {
  pid: number
  name: string
  cpuPercent: number | null
  memoryBytes: number
  /** Filho do próprio gateway (servidor MCP, o navegador ao vivo…), fora de comando de agente. */
  gateway: boolean
}

export interface IMachineUsage {
  cpus: number
  load: [number, number, number]
  memoryTotal: number
  memoryAvailable: number
  swapTotal?: number
  swapFree?: number
}

export interface IProcessSnapshot {
  at: string
  platform: NodeJS.Platform
  machine: IMachineUsage
  commands: ICommandUsage[]
  others: IOtherUsage[]
  gateway: { pid: number; cpuPercent: number | null; memoryBytes: number }
}

/** Linux: o `USER_HZ` do `/proc/<pid>/stat` (100 em toda distribuição comum). */
const TICK_MS = 10
const PAGE_BYTES = 4096
/** Quantos processos de fora entram na lista (os maiores em memória). */
export const OTHERS_LIMIT = 15
/** Por quanto tempo a leitura do `fresh` vale para o próximo pedido. */
export const FRESH_MS = 2000

/** `pid (nome) estado ppid … utime(14) stime(15) … rss(24)`: o nome pode ter espaço e parêntese. */
export function parseProcStat(pid: number, stat: string): IProcInfo | undefined {
  const open = stat.indexOf('(')
  const close = stat.lastIndexOf(')')
  if (open < 0 || close < open) return undefined
  const rest = stat.slice(close + 2).split(' ')
  // `rest[0]` é o campo 3 (estado): o campo N está em `rest[N - 3]`.
  const field = (n: number) => Number.parseInt(rest[n - 3] ?? '', 10)
  const ppid = field(4)
  const ticks = field(14) + field(15)
  const rss = field(24)
  if (![ppid, ticks, rss].every(Number.isFinite)) return undefined
  return { pid, ppid, name: stat.slice(open + 1, close), cpuMs: ticks * TICK_MS, rssBytes: Math.max(rss, 0) * PAGE_BYTES }
}

/** O `TIME` do `ps` no Mac: `[[dd-]hh:]mm:ss.cc`. */
export function parsePsTime(text: string): number {
  const [days, clock] = text.includes('-') ? text.split('-') : ['0', text]
  const parts = (clock ?? '').split(':').map(Number)
  let seconds = 0
  for (const part of parts) seconds = seconds * 60 + (Number.isFinite(part) ? part : 0)
  return (Number(days) * 86_400 + seconds) * 1000
}

/** A linha do `ps -A -o pid=,ppid=,rss=,time=,comm=`. */
export function parsePsLine(line: string): IProcInfo | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
  if (!match) return undefined
  const name = (match[5] ?? '').trim()
  return { pid: Number(match[1]), ppid: Number(match[2]), rssBytes: Number(match[3]) * 1024, cpuMs: parsePsTime(match[4] ?? ''), name: name.slice(name.lastIndexOf('/') + 1) }
}

/** A tabela da máquina: `/proc` no Linux, `ps` no Mac. Falhou: vazia. */
export function readProcesses(): Map<number, IProcInfo> {
  const table = new Map<number, IProcInfo>()
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      try {
        const info = parseProcStat(Number(name), readFileSync(`/proc/${name}/stat`, 'utf8'))
        if (info) table.set(info.pid, info)
      } catch {
        /* saiu no meio da leitura */
      }
    }
    if (table.size > 0) return table
  } catch {
    /* sem `/proc`: macOS */
  }
  try {
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,comm='], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }).split('\n')) {
      const info = parsePsLine(line)
      if (info) table.set(info.pid, info)
    }
  } catch {
    /* sem `ps` */
  }
  return table
}

/** A árvore do pid (ele incluído). */
export function treeOf(root: number, table: Map<number, IProcInfo>): number[] {
  const children = new Map<number, number[]>()
  for (const info of table.values()) if (info.pid !== info.ppid) children.set(info.ppid, [...(children.get(info.ppid) ?? []), info.pid])
  const found = table.has(root) ? [root] : []
  const queue = [...found]
  const seen = new Set(found)
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

/** O cgroup do comando: CPU acumulada, memória e os pids. */
export interface ICgroupUsage {
  cpuMs: number
  memoryBytes: number
  pids: number[]
}

export function readCgroup(dir: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): ICgroupUsage | undefined {
  try {
    const usec = /usage_usec\s+(\d+)/.exec(read(join(dir, 'cpu.stat')))?.[1]
    const memory = Number.parseInt(read(join(dir, 'memory.current')).trim(), 10)
    const pids = read(join(dir, 'cgroup.procs'))
      .split('\n')
      .map((line) => Number.parseInt(line, 10))
      .filter(Number.isFinite)
    if (usec === undefined || !Number.isFinite(memory)) return undefined
    return { cpuMs: Number(usec) / 1000, memoryBytes: memory, pids }
  } catch {
    return undefined
  }
}

function meminfo(): { available?: number; swapTotal?: number; swapFree?: number } {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8')
    const kb = (key: string) => {
      const value = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1]
      return value === undefined ? undefined : Number(value) * 1024
    }
    return { available: kb('MemAvailable'), swapTotal: kb('SwapTotal'), swapFree: kb('SwapFree') }
  } catch {
    return {}
  }
}

/** macOS: o `freemem()` ignora o cache (inativo, purgável); o `vm_stat` diz o que o sistema devolve se precisar. */
export function parseVmStat(text: string): number | undefined {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1])
  if (!Number.isFinite(size)) return undefined
  const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0)
  return (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * size
}

function macAvailable(): number | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    return parseVmStat(execFileSync('vm_stat', { encoding: 'utf8', timeout: 2000 }))
  } catch {
    return undefined
  }
}

export function machineUsage(): IMachineUsage {
  const info = meminfo()
  const [one = 0, five = 0, fifteen = 0] = loadavg()
  return {
    cpus: cpus().length,
    load: [one, five, fifteen],
    memoryTotal: totalmem(),
    memoryAvailable: info.available ?? macAvailable() ?? freemem(),
    ...(info.swapTotal !== undefined ? { swapTotal: info.swapTotal } : {}),
    ...(info.swapFree !== undefined ? { swapFree: info.swapFree } : {}),
  }
}

export interface IRegistrySources {
  processes: () => Map<number, IProcInfo>
  cgroup: (dir: string) => ICgroupUsage | undefined
  machine: () => IMachineUsage
  now: () => number
  selfPid: number
  platform: NodeJS.Platform
}

const realSources: IRegistrySources = {
  processes: readProcesses,
  cgroup: (dir) => readCgroup(dir),
  machine: machineUsage,
  now: () => Date.now(),
  selfPid: process.pid,
  platform: process.platform,
}

/** O id público do comando: o token de rede é segredo da conversa, nunca sai na resposta. */
let counter = 0

export class ProcessRegistry {
  private readonly entries = new Map<string, ICommandEntry & { id: string }>()
  /** A última leitura de CPU por chave (comando ou pid), para a porcentagem. */
  private last = new Map<string, { at: number; cpuMs: number }>()
  /** A última leitura entregue pelo `fresh` (a tela pede de 5 em 5 s; mais de um pedido no intervalo reusa esta). */
  private cached?: { at: number; snapshot: IProcessSnapshot }

  constructor(private readonly sources: IRegistrySources = realSources) {}

  /** O comando entrou. Devolve quem ata o pid e quem o tira (no `release`). */
  register(entry: ICommandEntry): { track: (pid: number) => void; close: () => void } {
    const id = `c${(++counter).toString(36)}`
    const stored = { ...entry, id }
    this.entries.set(entry.token, stored)
    return {
      track: (pid) => {
        stored.pid = pid
      },
      close: () => {
        this.entries.delete(entry.token)
      },
    }
  }

  get size(): number {
    return this.entries.size
  }

  /** A porcentagem desde a última leitura da mesma chave (100 = um núcleo inteiro). */
  private percent(key: string, cpuMs: number, at: number, seen: Map<string, { at: number; cpuMs: number }>): number | null {
    seen.set(key, { at, cpuMs })
    const previous = this.last.get(key)
    if (!previous || at <= previous.at || cpuMs < previous.cpuMs) return null
    return Math.round(((cpuMs - previous.cpuMs) / (at - previous.at)) * 1000) / 10
  }

  /** A leitura com a CPU já comparada: sem leitura anterior, tira uma e espera meio segundo. */
  async fresh(waitMs = 500): Promise<IProcessSnapshot> {
    // ⚖️ A leitura varre a tabela da máquina inteira, síncrona: várias telas abertas (ou a ponte do Mac) dividem a mesma.
    const cached = this.cached
    if (cached && this.sources.now() - cached.at < FRESH_MS) return cached.snapshot
    if (this.last.size === 0) {
      this.snapshot()
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
    const snapshot = this.snapshot()
    this.cached = { at: this.sources.now(), snapshot }
    return snapshot
  }

  snapshot(): IProcessSnapshot {
    const at = this.sources.now()
    const table = this.sources.processes()
    const seen = new Map<string, { at: number; cpuMs: number }>()
    const owned = new Set<number>()
    const commands: ICommandUsage[] = []
    for (const entry of this.entries.values()) {
      const group = entry.cgroup ? this.sources.cgroup(entry.cgroup) : undefined
      let cpuMs = 0
      let memoryBytes = 0
      let pids: number[]
      if (group) {
        ;({ cpuMs, memoryBytes, pids } = group)
      } else {
        pids = entry.pid ? treeOf(entry.pid, table) : []
        for (const pid of pids) {
          cpuMs += table.get(pid)?.cpuMs ?? 0
          memoryBytes += table.get(pid)?.rssBytes ?? 0
        }
      }
      for (const pid of pids) owned.add(pid)
      commands.push({
        id: entry.id,
        kind: entry.kind,
        command: entry.command,
        startedAt: entry.startedAt.toISOString(),
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        ...(entry.pid ? { pid: entry.pid } : {}),
        cpuPercent: this.percent(`cmd:${entry.id}`, cpuMs, at, seen),
        memoryBytes,
        processes: pids.length,
        source: group ? 'cgroup' : 'tree',
      })
    }
    // O próprio gateway: só o processo dele (os filhos aparecem um a um, marcados).
    const self = table.get(this.sources.selfPid)
    const gatewayTree = new Set(treeOf(this.sources.selfPid, table))
    const others: IOtherUsage[] = []
    for (const info of table.values()) {
      if (owned.has(info.pid) || info.pid === this.sources.selfPid) continue
      others.push({
        pid: info.pid,
        name: info.name,
        cpuPercent: this.percent(`pid:${info.pid}:${info.name}`, info.cpuMs, at, seen),
        memoryBytes: info.rssBytes,
        gateway: gatewayTree.has(info.pid),
      })
    }
    others.sort((a, b) => b.memoryBytes - a.memoryBytes || (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0))
    const busiest = others
      .filter((item) => (item.cpuPercent ?? 0) >= 5)
      .sort((a, b) => (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0))
      .slice(0, 5)
    const top = [...new Map([...others.slice(0, OTHERS_LIMIT), ...busiest].map((item) => [item.pid, item])).values()]
    const gateway = {
      pid: this.sources.selfPid,
      cpuPercent: self ? this.percent(`self`, self.cpuMs, at, seen) : null,
      memoryBytes: self?.rssBytes ?? 0,
    }
    // Só as chaves vivas ficam: a próxima leitura compara com esta.
    this.last = seen
    commands.sort((a, b) => b.memoryBytes - a.memoryBytes)
    return { at: new Date(at).toISOString(), platform: this.sources.platform, machine: this.sources.machine(), commands, others: top, gateway }
  }
}

let shared: ProcessRegistry | undefined
/** O registro do processo do gateway. */
export function processRegistry(): ProcessRegistry {
  shared ??= new ProcessRegistry()
  return shared
}
