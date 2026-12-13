import { mkdirSync, writeFileSync } from 'node:fs'
import { Session } from 'node:inspector'
import { join } from 'node:path'

/**
 * 🧠 A VIGIA DA MEMÓRIA: em 13/12 o gateway da .4 estourou o heap (4 GB) duas vezes numa madrugada e levou os turnos junto,
 * sem uma linha que dissesse o que crescia. Aqui o próprio processo mede e aponta.
 *
 * - Liga o perfil de alocação por AMOSTRAGEM do V8 (`HeapProfiler.startSampling`): barato, fica ligado o tempo todo, e diz
 *   de onde veio o que AINDA ESTÁ VIVO (o que o GC já soltou sai do perfil).
 * - A cada minuto lê `process.memoryUsage()`. A cada degrau novo de heap (`stepMb`), escreve no log a medida e as pilhas que
 *   mais seguram memória, e grava o perfil inteiro em `dir` (abre no Chrome DevTools → Memory).
 *
 * ⚖️ Nada de foto inteira do heap: com 3 GB ela trava o processo por minutos e dobra a memória — o contrário do que se quer.
 */
export interface IMemoryWatchOptions {
  /** Onde gravar os perfis (`.heapprofile`). */
  dir: string
  /** De quanto em quanto o heap gera relatório (padrão 512 MB), a partir de `fromMb` (padrão 1024 MB). */
  stepMb?: number
  fromMb?: number
  /** Intervalo da medida (padrão 60 s). */
  everyMs?: number
  /** Intervalo da amostragem em bytes (padrão 128 KB). */
  samplingBytes?: number
  /** Para o log (padrão: stderr). */
  log?: (line: string) => void
}

interface ISampleNode {
  callFrame: { functionName: string; url: string; lineNumber: number }
  selfSize: number
  children?: ISampleNode[]
}

const MB = 1024 * 1024

/** As pilhas que mais seguram memória viva, em linhas legíveis (a função mais funda primeiro). */
export function topStacks(head: ISampleNode, limit = 12, depth = 6): Array<{ bytes: number; stack: string }> {
  const totals = new Map<string, number>()
  const walk = (node: ISampleNode, path: string[]) => {
    const frame = node.callFrame
    const here = `${frame.functionName || '(anônima)'} ${frame.url.replace(/^.*\/(src|dist|node_modules)\//, '$1/')}:${frame.lineNumber + 1}`
    const next = frame.url ? [...path, here] : path
    if (node.selfSize) {
      const key = next.slice(-depth).reverse().join(' ← ')
      totals.set(key, (totals.get(key) ?? 0) + node.selfSize)
    }
    for (const child of node.children ?? []) walk(child, next)
  }
  walk(head, [])
  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([stack, bytes]) => ({ bytes, stack }))
}

export function startMemoryWatch(options: IMemoryWatchOptions): () => void {
  const step = (options.stepMb ?? 512) * MB
  const log = options.log ?? ((line: string) => process.stderr.write(line + '\n'))
  let next = (options.fromMb ?? 1024) * MB
  let busy = false
  const session = new Session()
  try {
    session.connect()
  } catch (error: unknown) {
    log(`[memória] sem perfil de alocação: ${error instanceof Error ? error.message : String(error)}`)
    return () => undefined
  }
  const post = <T>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result as T))))
  void post('HeapProfiler.startSampling', { samplingInterval: options.samplingBytes ?? 128 * 1024 }).catch((error: unknown) =>
    log(`[memória] a amostragem não ligou: ${error instanceof Error ? error.message : String(error)}`),
  )

  const report = async (heap: number, rss: number) => {
    busy = true
    try {
      const { profile } = await post<{ profile: { head: ISampleNode } }>('HeapProfiler.getSamplingProfile')
      const name = `heap-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.round(heap / MB)}MB.heapprofile`
      try {
        mkdirSync(options.dir, { recursive: true })
        writeFileSync(join(options.dir, name), JSON.stringify(profile))
      } catch {
        // Sem onde gravar, o log ainda leva o principal.
      }
      const lines = topStacks(profile.head).map((item) => `    ${(item.bytes / MB).toFixed(1)} MB  ${item.stack}`)
      log(`[memória] heap ${Math.round(heap / MB)} MB, rss ${Math.round(rss / MB)} MB — o que mais segura memória viva (perfil ${name}):\n${lines.join('\n')}`)
    } catch (error: unknown) {
      log(`[memória] heap ${Math.round(heap / MB)} MB; o perfil não veio: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => {
    const { heapUsed, rss } = process.memoryUsage()
    if (heapUsed < next || busy) return
    while (next <= heapUsed) next += step
    void report(heapUsed, rss)
  }, options.everyMs ?? 60_000)
  timer.unref()

  return () => {
    clearInterval(timer)
    try {
      session.disconnect()
    } catch {
      // já desligada
    }
  }
}
