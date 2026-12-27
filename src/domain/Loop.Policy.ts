import { liveLimit, TLimitName } from './models/Limits.Model'

/**
 * ⚖️ O DETECTOR DE LAÇO: o agente que repete a MESMA chamada (ferramenta + argumentos) no mesmo turno não vai ver um
 * resultado diferente. Antes, só o teto de `maxToolTurns` o parava — depois de gastar todos os passos.
 *
 * - a chamada idêntica de número `loopRefuseAt` (4) é RECUSADA, com o motivo, para o modelo mudar de rumo;
 * - a de número `loopStopAt` (6), ou `loopMaxErrors` (8) erros de ferramenta seguidos, PARAM o turno.
 *
 * Quem conta é o `LoopGuard`, por conversa e por turno (ver `Loop.Guard`).
 */

const DEFAULTS = { loopRefuseAt: 4, loopStopAt: 6, loopMaxErrors: 8 } as const satisfies Partial<Record<TLimitName, number>>
const ENV = { loopRefuseAt: 'LOOP_REFUSE_AT', loopStopAt: 'LOOP_STOP_AT', loopMaxErrors: 'LOOP_MAX_ERRORS' } as const

export interface ILoopLimits {
  refuseAt: number
  stopAt: number
  maxErrors: number
}

/** Os limites em vigor: os das configurações, senão os do `.env`, senão os padrões. */
export function loopLimits(env: NodeJS.ProcessEnv = process.env): ILoopLimits {
  const read = (name: keyof typeof DEFAULTS): number => {
    const configured = liveLimit(name)
    if (configured !== undefined) return configured
    const parsed = Number.parseInt(env[ENV[name]] ?? '', 10)
    return Number.isFinite(parsed) && parsed >= 2 ? parsed : DEFAULTS[name]
  }
  return { refuseAt: read('loopRefuseAt'), stopAt: read('loopStopAt'), maxErrors: read('loopMaxErrors') }
}

/**
 * ⚖️ A ESPERA COM TEMPO (`bash_logs` com `waitSeconds`) é igual a cada volta e mesmo assim avança: o relógio anda. Tem dez vezes
 * a folga das outras, e não isenção: com o processo já terminado ela volta na hora, e repeti-la é laço.
 */
const TIMED_WAIT_SLACK = 10
export function limitsForCall(limits: ILoopLimits, tool: string, args: unknown): ILoopLimits {
  const wait = /(^|__)bash_logs$/.test(tool) ? Number((args as { waitSeconds?: unknown } | null | undefined)?.waitSeconds) : 0
  return wait >= 30 ? { ...limits, refuseAt: limits.refuseAt * TIMED_WAIT_SLACK, stopAt: limits.stopAt * TIMED_WAIT_SLACK } : limits
}

/** A assinatura da chamada: a ferramenta e os argumentos em JSON com as chaves em ordem (a ordem não muda a chamada). */
export function callSignature(tool: string, args: unknown): string {
  return `${tool} ${stableJson(args)}`
}

/**
 * ⚖️ O ESTADO DA PÁGINA: no navegador, a mesma chamada depois de outra janela, outro endereço ou outro clique mede outra coisa. Em
 * 27/12 o easy2b-sre provava uma publicação em três tamanhos e dois sites, com o mesmo `browser_evaluate` em cada um, e o detector
 * cortou o turno duas vezes; na semana, foram 68 recusas assim, a maioria `browser_console_messages` e `browser_wait_for` repetidos
 * depois de cada ação. Por isso o último valor de cada estado entra na assinatura das chamadas do navegador, menos o que a própria
 * chamada muda. ⛔ Não é isenção: repetir no mesmo estado conta, e a sequência que se repete igual (clicar no mesmo botão e esperar)
 * também, porque o estado de cada volta é o mesmo. Sinal de falha: `Laço: …browser_…` num turno em que a página mudava.
 */
const PAGE_STATE: ReadonlyArray<readonly [string, RegExp]> = [
  ['window', /(?:^|__)browser_resize$/],
  ['address', /(?:^|__)browser_navigate$/],
  ['tab', /(?:^|__)browser_tabs$/],
  ['action', /(?:^|__)browser_(?:click|type|fill_form|press_key|select_option|drag|drop|hover|navigate_back|file_upload|handle_dialog)$/],
  ['script', /(?:^|__)browser_(?:evaluate|run_code(?:_unsafe)?)$/],
]
const BROWSER_CALL = /(?:^|__)browser_/
export type TPageState = Map<string, string>

/** A assinatura no estado atual da página; a chamada que muda um estado o atualiza (e não conta por ele). */
export function signatureInPage(state: TPageState, tool: string, args: unknown): string {
  const signature = callSignature(tool, args)
  if (!BROWSER_CALL.test(tool)) return signature
  const own = PAGE_STATE.find(([, pattern]) => pattern.test(tool))?.[0]
  const page = PAGE_STATE.flatMap(([name]) => (name !== own && state.has(name) ? [`${name}=${state.get(name)}`] : []))
  if (own) state.set(own, signature)
  return page.length ? `${signature} @ ${page.join(' ')}` : signature
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  return JSON.stringify(value ?? null)
}

/**
 * O texto da recusa: o que o modelo lê no lugar do resultado. `times` é o número DESTA chamada; `stopAt`, a que para o
 * turno. ⚖️ Com a contagem regressiva: o agente que insiste sabe, antes, que a próxima idêntica encerra o turno dele.
 */
export function loopRefusal(times: number, stopAt: number): string {
  const left = stopAt - times
  const countdown =
    left <= 1
      ? `⛔ The next identical call (#${stopAt}) stops your turn.`
      : `⚠️ ${left - 1} more refusal${left - 1 > 1 ? 's' : ''}, then identical call #${stopAt} stops your turn.`
  return [
    `Refused by the gateway loop detector: this is identical call #${times} in this turn (${times - 1} before), and the result does not change.`,
    countdown,
    'Change approach or answer with what you know. To wait for something (a process, a time), do not repeat the call: use bash_start and bash_logs with waitSeconds, or arm a watch (watch_start, wake_me) and end the turn. Without an armed watch, do not promise to notify: say the person must ask again.',
  ].join(' ')
}
