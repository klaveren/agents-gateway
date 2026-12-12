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
}

const WORKER_SOURCE = `
// Sem \`require\`/\`import\`: o eval do worker herda o tipo de módulo de quem o criou; \`getBuiltinModule\` vale nos dois.
const { workerData, parentPort } = process.getBuiltinModule('node:worker_threads')
const { Session } = process.getBuiltinModule('node:inspector')
const { writeSync } = process.getBuiltinModule('node:fs')
const beat = new Float64Array(workerData.buffer)
const { stallMs, repeatMs, frames } = workerData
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
setInterval(() => {
  const now = Date.now()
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
  const buffer = new SharedArrayBuffer(8)
  const beat = new Float64Array(buffer)
  beat[0] = Date.now()
  setInterval(() => (beat[0] = Date.now()), 1000).unref()
  started = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { buffer, stallMs: options.stallMs ?? 10_000, repeatMs: options.repeatMs ?? 60_000, frames: options.frames ?? 25 },
  })
  started.unref()
  started.on('error', (error) => console.error('[vigia] o vigia do event loop caiu:', error))
  return started
}
