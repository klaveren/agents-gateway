import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 🧱 O TETO DE CADA COMANDO (Linux, cgroup v2). Um servidor de desenvolvimento do agente (3 `tsx` a 450% de CPU e 443
 * `esbuild` na .4, 08/12) afogava a máquina: o gateway e o navegador ao vivo ficavam sem CPU, e digitar levava 1 minuto.
 *
 * Com `Delegate=yes` no serviço (o `setup.sh` põe), o systemd entrega ao gateway a sub-árvore do cgroup dele:
 * 1. Na subida, o gateway vai para a folha `gateway/` (a regra do cgroup v2: quem reparte não pode ter processo no meio) e
 *    liga `cpu`, `memory` e `pids` para os filhos.
 * 2. Cada comando ganha `cmd-<token>/`, com `cpu.max`, `memory.max` e `pids.max`, e a linha começa entrando nele
 *    (`echo $$ > …/cgroup.procs`): tudo o que o comando abrir nasce dentro, inclusive o que se desgarra.
 * 3. No fim do comando, o que sobrou lá dentro (processo órfão, servidor esquecido) morre (`cgroup.kill`) e a pasta sai.
 * Sem a delegação (o Mac, um serviço antigo, um contêiner), nada muda: o comando roda como sempre.
 *
 * Os números do cgroup (`cpu.stat`, `memory.current`) também são a base do explorador de processos.
 */

export interface ICommandLimitValues {
  /** Núcleos de CPU (1,5 = 150%). */
  cpus: number
  /** Teto de memória, em MB (passou, o kernel mata o maior processo do comando). */
  memoryMb: number
  /** Teto de processos e threads (a bomba de fork). */
  pids: number
}

/**
 * ⚖️ A PRIORIDADE DO GATEWAY sobre os comandos dos agentes (`cpu.weight`; cada comando fica com o padrão, 100).
 * Antes (30/12): todos pesavam 100. Com 15 comandos abertos e a máquina cheia, o gateway disputava CPU como mais um.
 * Decisão: peso, não teto. Só vale quando falta CPU; com o servidor folgado, os comandos usam tudo o que sobrar. O
 * gateway usa menos de 1 núcleo, então o peso alto não tira a máquina dos comandos.
 * `nice` não resolve: ele só ordena processos do mesmo cgroup, e cada comando tem o seu.
 * Sinal de falha: `gateway/cpu.weight` em 100 na .4, ou a tela lenta com a carga alta.
 */
export const GATEWAY_CPU_WEIGHT = 1000

export const DEFAULT_COMMAND_LIMITS: ICommandLimitValues = { cpus: 2, memoryMb: 3072, pids: 4096 }

/** Os tetos do ambiente: `GATEWAY_COMMAND_CPUS`, `GATEWAY_COMMAND_MEMORY_MB`, `GATEWAY_COMMAND_PIDS` (0 desliga o teto). */
export function commandLimitValues(env: NodeJS.ProcessEnv = process.env): ICommandLimitValues {
  const read = (name: string, fallback: number) => {
    const raw = env[name]?.trim()
    const value = raw ? Number(raw) : NaN
    return Number.isFinite(value) && value >= 0 ? value : fallback
  }
  return {
    cpus: read('GATEWAY_COMMAND_CPUS', DEFAULT_COMMAND_LIMITS.cpus),
    memoryMb: read('GATEWAY_COMMAND_MEMORY_MB', DEFAULT_COMMAND_LIMITS.memoryMb),
    pids: read('GATEWAY_COMMAND_PIDS', DEFAULT_COMMAND_LIMITS.pids),
  }
}

/** O cgroup do processo, de `/proc/self/cgroup` (`0::/system.slice/x.service`). */
export function ownCgroup(procSelfCgroup: string): string | undefined {
  const line = procSelfCgroup.split('\n').find((entry) => entry.startsWith('0::'))
  return line ? line.slice(3).trim() : undefined
}

/** Os arquivos do teto (o que se grava em cada um). `0` = sem teto. */
export function limitFiles(values: ICommandLimitValues): Record<string, string> {
  const period = 100_000
  return {
    'cpu.max': values.cpus > 0 ? `${Math.max(1000, Math.round(values.cpus * period))} ${period}` : `max ${period}`,
    'memory.max': values.memoryMb > 0 ? String(Math.round(values.memoryMb * 1024 * 1024)) : 'max',
    // ⚖️ A troca (swap) tem o mesmo teto da memória: sem ele, o comando que passa do teto vai para o disco e a máquina toda
    // fica lenta (era a .4 com 4,6 GB em swap), em vez de o comando acabar.
    'memory.swap.max': values.memoryMb > 0 ? String(Math.round(values.memoryMb * 1024 * 1024)) : 'max',
    'pids.max': values.pids > 0 ? String(Math.round(values.pids)) : 'max',
  }
}

/** O começo da linha do comando: o shell entra no cgroup antes de tudo (os filhos nascem lá dentro). */
export function joinPrelude(dir: string): string {
  return `echo $$ > '${join(dir, 'cgroup.procs').replace(/'/g, `'\\''`)}' 2>/dev/null; `
}

/** O sistema de arquivos do cgroup, para os testes trocarem. */
export interface ICgroupFs {
  read(path: string): string
  write(path: string, value: string): void
  mkdir(path: string): void
  rmdir(path: string): void
  exists(path: string): boolean
}

const realFs: ICgroupFs = {
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, value) => writeFileSync(path, value),
  mkdir: (path) => mkdirSync(path),
  rmdir: (path) => rmdirSync(path),
  exists: (path) => existsSync(path),
}

export class CommandLimits {
  private base?: string
  private tried = false

  constructor(
    private readonly fs: ICgroupFs = realFs,
    private readonly values: () => ICommandLimitValues = () => commandLimitValues(),
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly root = '/sys/fs/cgroup',
    private readonly log: (message: string) => void = (message) => console.warn(message),
  ) {}

  /** O cgroup do serviço, já repartido (ou `undefined`: sem delegação, sem teto). Tenta uma vez só. */
  private ready(): string | undefined {
    if (this.tried) return this.base
    this.tried = true
    if (this.platform !== 'linux') return undefined
    try {
      const own = ownCgroup(this.fs.read('/proc/self/cgroup'))
      if (!own) return undefined
      let base = join(this.root, own)
      // Já repartido (o gateway foi para a folha `gateway/` numa subida anterior deste processo): o serviço é o pai.
      if (own.endsWith('/gateway')) base = join(this.root, own.slice(0, -'/gateway'.length))
      const controllers = this.fs.read(join(base, 'cgroup.controllers')).split(/\s+/)
      if (!['cpu', 'memory', 'pids'].every((name) => controllers.includes(name))) return undefined
      const leaf = join(base, 'gateway')
      if (!this.fs.exists(leaf)) this.fs.mkdir(leaf)
      // Todos os processos do serviço vão para a folha (o gateway e o que ele já abriu): o meio fica vazio.
      for (const pid of this.fs.read(join(base, 'cgroup.procs')).split('\n').filter(Boolean)) {
        try {
          this.fs.write(join(leaf, 'cgroup.procs'), pid)
        } catch {
          // O processo acabou no meio: segue.
        }
      }
      this.fs.write(join(base, 'cgroup.subtree_control'), '+cpu +memory +pids')
      try {
        // Depois de ligar o `cpu`: antes disso a folha não tem o arquivo.
        this.fs.write(join(leaf, 'cpu.weight'), String(GATEWAY_CPU_WEIGHT))
      } catch (error: unknown) {
        // Sem a prioridade, o teto por comando continua valendo.
        this.log(`[cerco] prioridade do gateway não aplicada: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.base = base
      const values = this.values()
      console.log(`[cerco] teto por comando ligado: ${values.cpus} núcleo(s), ${values.memoryMb} MB, ${values.pids} processos`)
    } catch (error: unknown) {
      // Sem delegação (`Delegate=yes` fora do serviço) o cgroup é do root: segue sem teto, avisando uma vez.
      this.log(`[cerco] teto por comando desligado: ${error instanceof Error ? error.message : String(error)}`)
      this.base = undefined
    }
    return this.base
  }

  /** O cgroup de um comando, com o teto. Devolve o começo da linha e o fim (mata o que sobrou e apaga). */
  open(): { prelude: string; dir: string; close: () => void } | undefined {
    const base = this.ready()
    if (!base) return undefined
    // ⛔ Nome aleatório, sem relação com o token de rede: o `/sys/fs/cgroup` é legível no cerco, e o nome com o token
    // entregava a qualquer comando o token dos outros (e as regras de rede deles).
    const dir = join(base, `cmd-${randomBytes(12).toString('hex')}`)
    try {
      if (!this.fs.exists(dir)) this.fs.mkdir(dir)
      for (const [file, value] of Object.entries(limitFiles(this.values()))) {
        try {
          this.fs.write(join(dir, file), value)
        } catch {
          // Um controlador sem o arquivo (o swap desligado no kernel): os outros tetos valem.
        }
      }
    } catch (error: unknown) {
      this.log(`[cerco] teto do comando não aplicado: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    let closed = false
    return {
      prelude: joinPrelude(dir),
      dir,
      close: () => {
        if (closed) return
        closed = true
        try {
          // O que sobrou (o servidor que o comando deixou rodando, o processo que se desgarrou) acaba com ele.
          this.fs.write(join(dir, 'cgroup.kill'), '1')
        } catch {
          // Kernel sem `cgroup.kill` (< 5.14): a pasta só sai quando esvaziar.
        }
        this.removeWhenEmpty(dir, 20)
      },
    }
  }

  /** O cgroup só sai vazio; o `cgroup.kill` leva um instante. */
  private removeWhenEmpty(dir: string, attempts: number): void {
    try {
      this.fs.rmdir(dir)
    } catch {
      if (attempts > 0) setTimeout(() => this.removeWhenEmpty(dir, attempts - 1), 100).unref?.()
    }
  }
}

let shared: CommandLimits | undefined
/** O teto de todos os comandos do processo. */
export function commandLimits(): CommandLimits {
  shared ??= new CommandLimits()
  return shared
}
