import { gatewayNotice } from '@domain/Gateway.Notice'

/**
 * A VIGIA: o que o agente arma numa conversa para o gateway conferir (ou esperar) por ele e ACORDAR a conversa quando
 * acontecer. Existe porque o agente não volta sozinho: "quando o servidor voltar eu te aviso" sem nada conferindo era
 * promessa vazia, e a pessoa tinha de perguntar de novo.
 *
 * ⚖️ Três formas: `command` (o gateway roda o comando de tempos em tempos; saiu com 0 = aconteceu), `browser` (o gateway
 * lê o título das abas do navegador DA CONVERSA e dispara quando ele passa a casar com uma regex; nenhum código roda na
 * página) e `timer` (o `wake_me`: só o horário — para o que apenas uma ferramenta enxerga; o agente acorda, confere e
 * rearma). Enquanto espera, nenhuma gasta token.
 *
 * ⚖️ A quarta, `review`, é do GATEWAY: acorda a conversa quando a espera de um item bloqueado do board termina (ver
 * `Turn.Closing`). Uma por conversa; não conta nos tetos do agente nem segura o navegador aberto.
 */
export const WATCH_START_TOOL = 'watch_start'
export const WAKE_ME_TOOL = 'wake_me'
export const WATCH_LIST_TOOL = 'watch_list'
export const WATCH_STOP_TOOL = 'watch_stop'
export const WATCH_TOOLS: readonly string[] = [WATCH_START_TOOL, WAKE_ME_TOOL, WATCH_LIST_TOOL, WATCH_STOP_TOOL]

export type TWatchKind = 'command' | 'browser' | 'timer' | 'review'
/** `met` = aconteceu (ou o horário do `wake_me` chegou); `expired` = o prazo passou; `failed` = a conferência não roda. */
export type TWatchStatus = 'active' | 'met' | 'expired' | 'failed' | 'cancelled'

export interface IWatch {
  id: string
  sessionId: string
  agentId: string
  /** A conta dona da conversa: é em nome dela que a conversa retoma. */
  runAs: string
  kind: TWatchKind
  label: string
  command?: string
  /** `browser`: a regex que o título da aba tem de passar a casar. */
  titleMatches?: string
  /** `browser`: só as abas cujo endereço contém isto. */
  urlContains?: string
  everySeconds?: number
  /** O que o agente anotou para fazer quando acontecer: volta a ele no aviso. */
  then: string
  status: TWatchStatus
  createdAt: Date
  /** A próxima conferência (ativa) ou a próxima tentativa de entrega (encerrada e ainda não entregue). */
  nextCheckAt?: Date
  /** O prazo da vigia por comando; no `wake_me`, o horário de acordar. */
  deadlineAt: Date
  checks: number
  /** Conferências seguidas que não rodaram (recusa, tempo esgotado). */
  failures: number
  /** A saída da última conferência, já mascarada e cortada. No `browser`: o último título visto (a base da transição). */
  lastOutput?: string
  endedAt?: Date
  endReason?: string
  /** O aviso já entrou na conversa (ou não há mais a quem entregar). */
  delivered: boolean
  /** Quantas vezes a entrega foi tentada sem entrar. */
  deliveryAttempts: number
}

export const WATCH_LIMITS = {
  minEverySeconds: 15,
  defaultEverySeconds: 60,
  defaultDeadlineMinutes: 60,
  /** O teto do prazo e do `wake_me`: 7 dias. */
  maxMinutes: 7 * 24 * 60,
  minWakeMinutes: 5,
  perSession: 5,
  /** Conferências seguidas sem rodar que encerram a vigia como falha. */
  maxFailures: 5,
  checkTimeoutSeconds: 30,
  outputChars: 2000,
  labelChars: 80,
  thenChars: 1000,
  commandChars: 2000,
  titleMatchesChars: 200,
  urlContainsChars: 200,
  /** O título lido da aba é cortado nisto antes de casar: a página escolhe o título, e a regex não pode ficar presa nele. */
  titleChars: 300,
  /** O padrão de uma vigia `browser` confere por padrão a cada 45 s (o piso é o de todas). */
  defaultBrowserEverySeconds: 45,
  /** Tentativas de entrega antes de desistir (a espera entre elas cresce até 10 min). */
  maxDeliveryAttempts: 30,
} as const

/** O disparo que sai mais atrasado que isto diz que atrasou (o gateway estava fora do ar ou reiniciando). */
export const WATCH_LATE_AFTER_MS = 2 * 60_000

/** O teto de vigias ativas no gateway inteiro (`WATCH_MAX_ACTIVE`). */
export function watchMaxActive(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const value = Number(env.WATCH_MAX_ACTIVE)
  return Number.isInteger(value) && value > 0 ? value : 50
}

/** O mínimo do `wake_me`, em minutos. ⚠️ `WATCH_MIN_WAKE_MINUTES` existe para o teste de ponta a ponta: aceita fração. */
export function watchMinWakeMinutes(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const value = Number(env.WATCH_MIN_WAKE_MINUTES)
  return Number.isFinite(value) && value > 0 ? value : WATCH_LIMITS.minWakeMinutes
}

export interface IWatchStartInput {
  label: string
  /** Vigia por comando. Sem ele, `titleMatches` é obrigatório (vigia de navegador). */
  command?: string
  titleMatches?: string
  urlContains?: string
  everySeconds: number
  deadlineMinutes: number
  then: string
}

export interface IWakeInput {
  label: string
  afterMinutes: number
  then: string
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

function commonIssues(label: string, then: string): string[] {
  const issues: string[] = []
  if (!label) issues.push("label: say in a few words what is awaited (the person reads it on screen, in the person's language)")
  else if (label.length > WATCH_LIMITS.labelChars) issues.push(`label: at most ${WATCH_LIMITS.labelChars} characters`)
  if (!then) issues.push('then: note what you will do when it happens (it comes back to you in the notice)')
  else if (then.length > WATCH_LIMITS.thenChars) issues.push(`then: at most ${WATCH_LIMITS.thenChars} characters`)
  return issues
}

/** Grupo repetido com quantificador dentro de outro quantificador, como `(a+)+`: o formato clássico da regex catastrófica. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*{](?:[^()\\]|\\.)*\)\s*[+*{]/

/** A regex do `titleMatches`, compilada com segurança: tamanho no teto, sem repetição aninhada e sem lançar. */
export function compileTitleMatches(source: string): { regex: RegExp } | { issue: string } {
  if (!source) return { issue: 'titleMatches: the regex the tab title must match' }
  if (source.length > WATCH_LIMITS.titleMatchesChars) return { issue: `titleMatches: at most ${WATCH_LIMITS.titleMatchesChars} characters` }
  if (NESTED_QUANTIFIER.test(source)) return { issue: 'titleMatches: nested repetition like (a+)+ is not accepted (it can hang the check); write a simpler pattern' }
  try {
    return { regex: new RegExp(source) }
  } catch {
    return { issue: 'titleMatches: not a valid regular expression' }
  }
}

/** Os argumentos do `watch_start` conferidos: o valor pronto, ou o que corrigir. */
export function watchStartInput(args: Record<string, unknown>): { value: IWatchStartInput } | { issues: string[] } {
  const label = text(args.label)
  const then = text(args.then)
  const command = text(args.command)
  const titleMatches = text(args.titleMatches)
  const urlContains = text(args.urlContains)
  const browser = args.titleMatches !== undefined
  const issues = commonIssues(label, then)
  if (browser) {
    if (command) issues.push('command: not together with titleMatches (one watch checks either a command or a tab title)')
    const compiled = compileTitleMatches(titleMatches)
    if ('issue' in compiled) issues.push(compiled.issue)
    if (urlContains.length > WATCH_LIMITS.urlContainsChars) issues.push(`urlContains: at most ${WATCH_LIMITS.urlContainsChars} characters`)
  } else {
    if (urlContains) issues.push('urlContains: only with titleMatches')
    if (!command) issues.push('command: the checking command (exits 0 when the condition is met), or titleMatches to watch a browser tab title')
    else if (command.length > WATCH_LIMITS.commandChars) issues.push(`command: at most ${WATCH_LIMITS.commandChars} characters`)
  }
  const everySeconds = args.everySeconds === undefined ? (browser ? WATCH_LIMITS.defaultBrowserEverySeconds : WATCH_LIMITS.defaultEverySeconds) : Number(args.everySeconds)
  if (!Number.isFinite(everySeconds) || everySeconds < WATCH_LIMITS.minEverySeconds) issues.push(`everySeconds: at least ${WATCH_LIMITS.minEverySeconds}`)
  const deadlineMinutes = args.deadlineMinutes === undefined ? WATCH_LIMITS.defaultDeadlineMinutes : Number(args.deadlineMinutes)
  if (!Number.isFinite(deadlineMinutes) || deadlineMinutes < 1 || deadlineMinutes > WATCH_LIMITS.maxMinutes)
    issues.push(`deadlineMinutes: 1 to ${WATCH_LIMITS.maxMinutes} (7 days)`)
  else if (Number.isFinite(everySeconds) && everySeconds > deadlineMinutes * 60) issues.push('everySeconds: longer than the deadline, the watch would never check')
  if (issues.length) return { issues }
  const base = { label, everySeconds: Math.round(everySeconds), deadlineMinutes, then }
  return { value: browser ? { ...base, titleMatches, ...(urlContains ? { urlContains } : {}) } : { ...base, command } }
}

/** Os argumentos do `wake_me` conferidos. */
export function wakeInput(args: Record<string, unknown>, minMinutes: number = watchMinWakeMinutes()): { value: IWakeInput } | { issues: string[] } {
  const label = text(args.label)
  const then = text(args.then)
  const issues = commonIssues(label, then)
  const afterMinutes = Number(args.afterMinutes)
  if (!Number.isFinite(afterMinutes) || afterMinutes < minMinutes || afterMinutes > WATCH_LIMITS.maxMinutes)
    issues.push(`afterMinutes: ${minMinutes} to ${WATCH_LIMITS.maxMinutes} (7 days); to wait less, wait inside the turn`)
  if (issues.length) return { issues }
  return { value: { label, afterMinutes, then } }
}

/** O que uma conferência deu. `refused`/`timeout` não dizem se aconteceu: contam como conferência que não rodou. */
export type TWatchCheckVerdict = 'met' | 'unmet' | 'timeout' | 'refused'

export interface IWatchCheck {
  verdict: TWatchCheckVerdict
  output: string
}

/** A saída guardada de uma conferência: o fim dela (onde está o erro), no teto. */
export function clipWatchOutput(output: string): string {
  const clean = output.trim()
  return clean.length > WATCH_LIMITS.outputChars ? `…${clean.slice(-WATCH_LIMITS.outputChars)}` : clean
}

/** "2 h 5 min", "40 s": a duração para a mensagem e para a lista. */
export function watchSpan(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`
  return `${Math.round(hours / 24)} days`
}

/**
 * O AVISO que entra na conversa quando a vigia encerra. ⚖️ No formato dos outros avisos do gateway: diz logo que não é a
 * pessoa falando, o que aconteceu, a saída da última conferência e o que o próprio agente anotou para fazer.
 */
export function watchNotice(watch: IWatch, now: Date): string {
  const lateMs = now.getTime() - watch.deadlineAt.getTime()
  const late = lateMs > WATCH_LATE_AFTER_MS ? ` This notice is ${watchSpan(lateMs)} late: the gateway was down.` : ''
  const waited = watchSpan((watch.endedAt ?? now).getTime() - watch.createdAt.getTime())
  const what =
    watch.kind === 'review'
      ? `the wait of a blocked item on the conversation board is over (${waited} later).${late}`
      : watch.kind === 'timer'
        ? `the time has come for "${watch.label}", which you asked to be woken for (${waited} later).${late}`
        : watch.status === 'met'
          ? watch.kind === 'browser'
            ? `the watch "${watch.label}" you set in this conversation fired: a browser tab title started matching after ${waited} (${watch.checks} check${watch.checks === 1 ? '' : 's'}).`
            : `the watch "${watch.label}" you set in this conversation fired: the check passed after ${waited} (${watch.checks} check${watch.checks === 1 ? '' : 's'}).`
          : watch.status === 'expired'
            ? `the watch "${watch.label}" you set in this conversation hit its deadline (${waited}) WITHOUT the condition happening.${late}`
            : `the watch "${watch.label}" you set in this conversation stopped: ${watch.endReason ?? 'the check cannot run'}.`
  const lines = [gatewayNotice(what)]
  if (watch.command) lines.push(`Command checked: ${watch.command}`)
  if (watch.titleMatches) lines.push(`Tab title pattern: /${watch.titleMatches}/${watch.urlContains ? ` on tabs whose address contains "${watch.urlContains}"` : ''}`)
  if (watch.kind === 'browser') {
    if (watch.lastOutput) lines.push(`Tab title seen: ${watch.lastOutput}`)
  } else if (watch.lastOutput) lines.push('Output of the last check:', watch.lastOutput)
  if (watch.kind === 'review') return [...lines, watch.then].join('\n')
  lines.push(`What you noted to do now: ${watch.then}`)
  lines.push(
    watch.kind === 'timer'
      ? 'Check what you were waiting for and continue where you left off. If it has not happened yet, set wake_me again and tell the person in one line.'
      : watch.status === 'met'
        ? watch.kind === 'browser'
          ? 'Open the tab and read what changed, then continue where you left off. The watch is over: set watch_start again after reading, or the next change will not wake you.'
          : 'Check the result and continue where you left off.'
        : 'Tell the person what happened; if waiting still makes sense, set another watch.',
  )
  return lines.join('\n')
}

/** Uma linha da vigia para o agente (`watch_list`, a resposta de armar). */
export function watchLine(watch: IWatch, now: Date): string {
  const head = `${watch.id} · ${watch.label}`
  if (watch.status !== 'active') return `${head} · ${STATUS_LABEL[watch.status]}${watch.endReason ? ` (${watch.endReason})` : ''}`
  const left = watchSpan(watch.deadlineAt.getTime() - now.getTime())
  return watch.kind === 'timer' || watch.kind === 'review'
    ? `${head} · wakes in ${left}`
    : `${head} · ${watch.kind === 'browser' ? 'checks the tab title' : 'checks'} every ${watch.everySeconds} s · deadline in ${left} · ${watch.checks} check(s)`
}

const STATUS_LABEL: Record<Exclude<TWatchStatus, 'active'>, string> = {
  met: 'fired',
  expired: 'deadline passed',
  failed: 'stopped on failure',
  cancelled: 'cancelled',
}
