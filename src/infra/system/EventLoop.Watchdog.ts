import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'

/**
 * 🐕 O VIGIA DO EVENT LOOP: quando a thread principal fica presa (um laço síncrono, uma regex que não termina), ninguém
 * no próprio processo consegue registrar nada — o log, o health e a tela esperam a mesma thread. Em 12/12 o gateway da
 * .4 ficou ~35 min a 100% de CPU sem uma linha de log, e a causa ficou sem prova.
 *
 * Aqui uma thread à parte (worker) olha um batimento que a principal grava a cada segundo. Passou de `stallMs` sem
 * batimento, o worker se liga ao inspector da principal (`connectToMainThread`), PAUSA, lê a pilha JS de onde ela está,
 * retoma e escreve direto no stderr (fd 2; o `console` do worker passaria pela thread presa). Repete a cada `repeatMs`
 * enquanto a trava durar e avisa quando ela acaba, com a duração.
 *
 * ⚖️ O inspector só é ligado durante a trava (uns milissegundos) e desligado em seguida: sem custo no dia a dia.
 */
export interface IWatchdogOptions {
  /** Sem batimento por este tempo = trava (padrão 10 s). */
  stallMs?: number
  /** Enquanto durar, uma pilha nova a cada (padrão 60 s). */
  repeatMs?: number
  /** Quantos quadros da pilha (padrão 25). */
  frames?: number
  /**
   * 📈 CPU ALTA SEM TRAVA: a thread principal acima de `busyRatio` (0 a 1, padrão 0,7) por um minuto inteiro ganha uma amostra
   * de 5 s, e as funções que mais gastam vão ao log; uma a cada `profileMs` (padrão 30 min). Antes, o gasto que não chegava
   * a travar (27/12: 35% o dia inteiro, picos de 110%) só se media de fora, sem saber a função.
   */
  busyRatio?: number
  busyWindowMs?: number
  profileMs?: number
}

const WORKER_SOURCE = `
// Sem \`require\`/\`import\`: o eval do worker herda o tipo de módulo de quem o criou; \`getBuiltinModule\` vale nos dois.
const { workerData, parentPort } = process.getBuiltinModule('node:worker_threads')
const { Session } = process.getBuiltinModule('node:inspector')
const { writeSync } = process.getBuiltinModule('node:fs')
const beat = new Float64Array(workerData.buffer)
const { stallMs, repeatMs, frames, busyRatio, busyWindowMs, profileMs } = workerData
const say = (line) => { try { writeSync(2, line + '\\n') } catch {} }
let stalledSince = 0
let lastReport = 0
let busy = false
function post(session, method, params) {
  return new Promise((resolve, reject) => session.post(method, params || {}, (error, result) => (error ? reject(error) : resolve(result))))
}
async function capture(late) {
  busy = true
  const session = new Session()
  try {
    session.connectToMainThread()
    const urls = new Map()
    session.on('Debugger.scriptParsed', (message) => urls.set(message.params.scriptId, message.params.url))
    const paused = new Promise((resolve) => session.once('Debugger.paused', (message) => resolve(message.params)))
    await post(session, 'Debugger.enable')
    await post(session, 'Debugger.pause')
    const params = await Promise.race([paused, new Promise((resolve) => setTimeout(() => resolve(undefined), 5000))])
    const stack = (params ? params.callFrames : []).slice(0, frames).map((frame) => {
      const where = (frame.url || urls.get(frame.location.scriptId) || frame.location.scriptId) + ':' + (frame.location.lineNumber + 1) + ':' + (frame.location.columnNumber + 1)
      return '    at ' + (frame.functionName || '<anônima>') + ' (' + where + ')'
    })
    await post(session, 'Debugger.resume').catch(() => {})
    await post(session, 'Debugger.disable').catch(() => {})
    say('[vigia] event loop TRAVADO há ' + Math.round(late / 1000) + ' s; a thread principal está em:\\n' + (stack.length ? stack.join('\\n') : '    (sem pilha JS: a trava é nativa)'))
  } catch (error) {
    say('[vigia] event loop TRAVADO há ' + Math.round(late / 1000) + ' s; a pilha não veio: ' + (error && error.message))
  } finally {
    try { session.disconnect() } catch {}
    busy = false
  }
}
let windowStart = Date.now()
let windowBusy = 0
let lastProfile = 0
// O que a função gastou sozinha (self) e com o que ela chama (total, contada uma vez por pilha).
function hottest(profile) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parent = new Map()
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id)
  const name = (node) => (node.callFrame.functionName || '<anônima>') + (node.callFrame.url ? ' (' + node.callFrame.url.split('/').slice(-2).join('/') + ':' + (node.callFrame.lineNumber + 1) + ')' : '')
  const self = new Map()
  const total = new Map()
  let samples = 0
  for (const id of profile.samples || []) {
    const leaf = nodes.get(id)
    if (!leaf || leaf.callFrame.functionName === '(idle)') continue
    samples++
    self.set(name(leaf), (self.get(name(leaf)) || 0) + 1)
    const seen = new Set()
    for (let at = id; at !== undefined; at = parent.get(at)) if (nodes.get(at).callFrame.functionName !== '(root)') seen.add(name(nodes.get(at)))
    for (const each of seen) total.set(each, (total.get(each) || 0) + 1)
  }
  const top = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([key, count]) => '    ' + Math.round((100 * count) / Math.max(1, samples)) + '% ' + key).join('\\n')
  return '  sozinha:\\n' + top(self) + '\\n  com o que chama:\\n' + top(total)
}
async function sample(ratio) {
  busy = true
  const session = new Session()
  try {
    session.connectToMainThread()
    await post(session, 'Profiler.enable')
    await post(session, 'Profiler.setSamplingInterval', { interval: 2000 })
    await post(session, 'Profiler.start')
    await new Promise((resolve) => setTimeout(resolve, 5000))
    const { profile } = await post(session, 'Profiler.stop')
    await post(session, 'Profiler.disable').catch(() => {})
    say('[vigia] CPU em ' + Math.round(ratio * 100) + '% no último minuto; 5 s de amostra:\\n' + hottest(profile))
  } catch (error) {
    say('[vigia] CPU em ' + Math.round(ratio * 100) + '%; a amostra não veio: ' + (error && error.message))
  } finally {
    try { session.disconnect() } catch {}
    busy = false
  }
}
function watchCpu(now) {
  if (now - windowStart < busyWindowMs) return
  const ratio = (beat[1] - windowBusy) / (now - windowStart)
  windowStart = now
  windowBusy = beat[1]
  if (busy || ratio < busyRatio || (lastProfile && now - lastProfile < profileMs)) return
  lastProfile = now
  void sample(ratio)
}
setInterval(() => {
  const now = Date.now()
  watchCpu(now)
  const late = now - beat[0]
  if (late < stallMs) {
    if (stalledSince) say('[vigia] event loop voltou depois de ' + Math.round((now - stalledSince) / 1000) + ' s travado')
    stalledSince = 0
    return
  }
  if (!stalledSince) stalledSince = beat[0]
  if (busy || now - lastReport < repeatMs) return
  lastReport = now
  void capture(late)
}, 1000)
parentPort.on('message', () => {})
`

let started: Worker | undefined

/** Liga o vigia (uma vez por processo). O batimento e o worker não seguram o processo de pé (`unref`). */
export function startEventLoopWatchdog(options: IWatchdogOptions = {}): Worker {
  if (started) return started
  // [0] o batimento; [1] os ms em que o event loop esteve ocupado desde o começo.
  const buffer = new SharedArrayBuffer(16)
  const beat = new Float64Array(buffer)
  beat[0] = Date.now()
  setInterval(() => {
    beat[0] = Date.now()
    beat[1] = performance.eventLoopUtilization().active
  }, 1000).unref()
  started = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      buffer,
      stallMs: options.stallMs ?? 10_000,
      repeatMs: options.repeatMs ?? 60_000,
      frames: options.frames ?? 25,
      busyRatio: options.busyRatio ?? 0.7,
      busyWindowMs: options.busyWindowMs ?? 60_000,
      profileMs: options.profileMs ?? 30 * 60_000,
    },
  })
  started.unref()
  started.on('error', (error) => console.error('[vigia] o vigia do event loop caiu:', error))
  return started
}
