import type { WatchService } from '@application/Watch.Service'
import type { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import {
  IWatchCheck,
  WAKE_ME_TOOL,
  WATCH_LIMITS,
  WATCH_LIST_TOOL,
  WATCH_START_TOOL,
  WATCH_STOP_TOOL,
  wakeInput,
  watchLine,
  watchSpan,
  watchStartInput,
} from '@domain/models/Watch.Model'
import { ILocalTool, IToolResult } from './Tool.Types'

/** O terminal do agente, como o `run_bash` o roda (cerca, regras `terminal`, segredos, máscara), no limite da conferência. */
export type TWatchBash = (command: string, context: IExecutionContext) => Promise<IToolResult>

/**
 * O BALCÃO das vigias: liga, depois de montados, o serviço (que as ferramentas chamam) e o terminal (que a conferência
 * usa). ⚖️ Ligação tardia, como o `DelegationSlot`: as ferramentas nascem antes do serviço e o serviço confere pelo
 * terminal que nasce com elas.
 */
export class WatchDesk {
  private service?: WatchService
  private bash?: TWatchBash

  /** `resolve` monta o serviço na primeira chamada de uma ferramenta (a composição); o teste liga com `bind`. */
  constructor(private readonly resolve?: () => WatchService) {}

  bind(service: WatchService): void {
    this.service = service
  }

  get(): WatchService | undefined {
    this.service ??= this.resolve?.()
    return this.service
  }

  useBash(bash: TWatchBash): void {
    this.bash = bash
  }

  /** Uma conferência: o comando no terminal do agente, lido como aconteceu / ainda não / não rodou. */
  async check(command: string, context: IExecutionContext): Promise<IWatchCheck> {
    if (!this.bash) return { verdict: 'refused', output: 'This gateway cannot run check commands. Use wake_me.' }
    return watchVerdict(await this.bash(command, context))
  }
}

/**
 * O que a saída do terminal diz da conferência. ⚖️ Saiu com 0 = aconteceu; saiu com outro código = ainda não; 126 e 127
 * (não executável, comando inexistente) e qualquer recusa = a conferência não roda, e esperar não conserta.
 */
export function watchVerdict(outcome: IToolResult): IWatchCheck {
  if (outcome.status === 'success') return { verdict: 'met', output: outcome.result }
  const exit = /(?:^|\n)Exit code (\d+):/.exec(outcome.result)
  if (exit) return { verdict: exit[1] === '126' || exit[1] === '127' ? 'refused' : 'unmet', output: outcome.result }
  if (/Timed out|Tempo esgotado/.test(outcome.result)) return { verdict: 'timeout', output: outcome.result }
  return { verdict: 'refused', output: outcome.result }
}

const OUTSIDE = 'Watches only work inside a conversation.'
const OFF = 'Watches are not enabled on this gateway.'

const error = (result: string): IToolResult => ({ status: 'error', result })
const success = (result: string): IToolResult => ({ status: 'success', result })

/** As ferramentas de vigia (ver `Watch.Model`). */
export function makeWatchTools(desk: WatchDesk, now: () => Date = () => new Date()): ILocalTool[] {
  return [
    {
      origin: 'local',
      name: WATCH_START_TOOL,
      description:
        'Arms a watch: the gateway runs `command` every `everySeconds` (no tokens spent waiting); when it exits 0, this conversation wakes with a notice and you continue. The command runs once right away: if it already exits 0, nothing is armed, proceed now. It also fires when the deadline passes without the condition. The command must be quick (30 s limit) and only check, never change anything. It runs exactly like run_bash (same folder, same access rules): what run_bash cannot see or run reads as "not yet" until the deadline, so test it with run_bash first when unsure. Instead of `command`, pass `titleMatches` to watch the title of a tab of THIS conversation\'s browser (nothing runs in the page): it fires when the title starts matching, not while it keeps matching; the notice carries the title, then re-arm. Example for WhatsApp Web: titleMatches "^\\(\\d+\\)". The browser must already be open.',
      inputSchema: {
        type: 'object',
        properties: {
          label: { type: 'string', description: "What is awaited, in few words, in the person's language (shown on screen)" },
          command: { type: 'string', description: 'Bash check: exit 0 = happened, other = not yet (not with titleMatches)' },
          titleMatches: { type: 'string', description: 'Browser tab title regex, max 200 chars, e.g. "^\\(\\d+\\)" (instead of command)' },
          urlContains: { type: 'string', description: 'With titleMatches: only tabs whose address contains this, e.g. "web.whatsapp.com"' },
          everySeconds: {
            type: 'number',
            description: `Seconds between checks (min ${WATCH_LIMITS.minEverySeconds}, default ${WATCH_LIMITS.defaultEverySeconds}, 45 with titleMatches)`,
          },
          deadlineMinutes: { type: 'number', description: `Give up after N minutes (default ${WATCH_LIMITS.defaultDeadlineMinutes}, max 7 days)` },
          then: { type: 'string', description: 'Note to yourself: what to do when it happens (returned in the notice)' },
        },
        required: ['label', 'then'],
        additionalProperties: false,
      },
      async execute(args, context): Promise<IToolResult> {
        const service = desk.get()
        if (!service) return error(OFF)
        if (!context?.sessionId) return error(OUTSIDE)
        const input = watchStartInput(args)
        if ('issues' in input) return error(`Fix and call again:\n- ${input.issues.join('\n- ')}`)
        const armed = await service.startCommand(context.sessionId, input.value)
        if ('refused' in armed) return error(armed.refused)
        if ('already' in armed)
          return success(
            `Already happened: the check passed just now, no watch was armed. Proceed with what you were going to do.${armed.already ? `\nCheck output:\n${armed.already}` : ''}`,
          )
        const { watch } = armed
        return success(
          [
            watch.kind === 'browser'
              ? `Watch armed (${watch.id}): "${watch.label}". The tab title was read just now${watch.lastOutput ? ` ("${watch.lastOutput}")` : ''}; it fires when a title starts matching, so a title that already matches does not fire.`
              : `Watch armed (${watch.id}): "${watch.label}". The check ran just now and has not passed yet.`,
            `The gateway checks every ${watch.everySeconds} s, for up to ${watchSpan(watch.deadlineAt.getTime() - watch.createdAt.getTime())}.`,
            'When it happens (or the deadline passes), this conversation gets a notice and you continue. You may end the turn, telling the person what is being watched.',
          ].join('\n'),
        )
      },
    },
    {
      origin: 'local',
      name: WAKE_ME_TOOL,
      description:
        'Wakes this conversation after `afterMinutes`, with a notice, to check what no shell command can see (a ticket, a job behind another tool). No tokens spent waiting. Not happened yet when you wake? Call wake_me again. Prefer watch_start when a shell command can check.',
      inputSchema: {
        type: 'object',
        properties: {
          label: { type: 'string', description: "What is awaited, in few words, in the person's language (shown on screen)" },
          afterMinutes: { type: 'number', description: `Minutes from now (min ${WATCH_LIMITS.minWakeMinutes}, max 7 days)` },
          then: { type: 'string', description: 'Note to yourself: what to check and do on waking (returned in the notice)' },
        },
        required: ['label', 'afterMinutes', 'then'],
        additionalProperties: false,
      },
      async execute(args, context): Promise<IToolResult> {
        const service = desk.get()
        if (!service) return error(OFF)
        if (!context?.sessionId) return error(OUTSIDE)
        const input = wakeInput(args)
        if ('issues' in input) return error(`Fix and call again:\n- ${input.issues.join('\n- ')}`)
        const armed = await service.wake(context.sessionId, input.value)
        if ('refused' in armed) return error(armed.refused)
        const { watch } = armed
        return success(
          `Wake-up armed (${watch.id}): "${watch.label}", in ${watchSpan(watch.deadlineAt.getTime() - watch.createdAt.getTime())}. This conversation gets a notice then and you continue. You may end the turn, telling the person what is awaited.`,
        )
      },
    },
    {
      origin: 'local',
      name: WATCH_LIST_TOOL,
      description: "Lists this conversation's watches (armed, fired, expired, cancelled) with state.",
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      async execute(_args, context): Promise<IToolResult> {
        const service = desk.get()
        if (!service) return error(OFF)
        if (!context?.sessionId) return error(OUTSIDE)
        const watches = service.list(context.sessionId)
        if (!watches.length) return success('No watches in this conversation.')
        const at = now()
        return success(watches.map((watch) => watchLine(watch, at)).join('\n'))
      },
    },
    {
      origin: 'local',
      name: WATCH_STOP_TOOL,
      description: 'Cancels an armed watch by id (see watch_list); sends no notice.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Watch id (w-…)' } },
        required: ['id'],
        additionalProperties: false,
      },
      async execute(args, context): Promise<IToolResult> {
        const service = desk.get()
        if (!service) return error(OFF)
        if (!context?.sessionId) return error(OUTSIDE)
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        const stopped = service.stop(context.sessionId, id)
        return stopped ? success(`Watch cancelled: "${stopped.label}".`) : error(`No active watch with id "${id}" in this conversation. See existing ones with watch_list.`)
      },
    },
  ]
}
