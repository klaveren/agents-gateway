import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { gatewayEdition, LITE_HIDDEN_MCP_TOOLS, TEdition } from '@domain/Edition.Policy'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { Request, Response } from 'express'
import { z } from 'zod'
import { IDENTITY_HEADERS } from '@domain/Agent.Identity'
import { CATALOG_KINDS, TCatalogKind } from '@domain/Catalog.Document'
import { MODEL_GROUP_BOUNDS, MODEL_GROUP_ID, NO_MODEL_GROUP, SWITCHABLE_FAILURES } from '@domain/Fallback.Policy'
import type { TProviderFailure } from '@domain/Provider.Failure'
import { PERMISSION_CATEGORIES, TPermissionCategory } from '@domain/Permission.Policy'
import type { IAgent } from '@domain/models/Agent.Model'
import { isEmptyLayer, mergeLocalLayer, TAgentLocalLayerInput } from '@domain/models/AgentLocalLayer.Model'
import { toCapabilities } from '@domain/Capability.Catalog'
import { PEOPLE_ONLY_GATEWAY_TOOLS } from '@domain/models/Delegation.Model'
import {
  AGENT_DELTA_LIMIT,
  AgentDeltaTooLargeError,
  applyListDelta,
  assertWithinLimit,
  changeCount,
  IListChange,
  IListDelta,
  isListDelta,
  LIST_REFUSED,
} from '@domain/AgentPatchDelta.Policy'
import { ALL_RESOURCES } from '@domain/models/Resource.Model'
import { SELF_MCP_SERVER_ID } from '@application/McpServers.Service'
import { ISelfReply, selfApi, selfBase, TSelfApi } from './Self.Api'
import { agentScopeOf, scopedWrites } from './SelfMcp.Guard'

/** O que a própria API devolveu: o envelope `{ ok, result, message, code, details }` mais o status. */
/**
 * ⛔ Só o header da credencial (`X-Tool-Authorization`, a conta) de quem chamou o MCP segue adiante. Nada do
 * corpo do MCP vira identidade. ⚖️ Os cabeçalhos de identidade do agente (agente, conversa) vão junto como RÓTULO: a
 * API os usa para dizer quem fez o pedido de permissão. A única leitura que eles abrem (as próprias regras) a API
 * confere contra a sessão viva da conta que chama.
 */
function callerApi(req: Request): TSelfApi {
  const credentials: Record<string, string> = {}
  for (const name of ['x-tool-authorization', IDENTITY_HEADERS.agent, IDENTITY_HEADERS.conversation]) {
    const value = req.headers[name]
    if (typeof value === 'string') credentials[name] = value
  }
  return selfApi(selfBase(req), credentials)
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

/** As listas do agente de projeto conectado no `get_agent`: vêm juntas quando se pede `allowedTools` (ou uma delas). */
const LOCAL_LAYER_FIELDS: readonly string[] = ['localLayer', 'originAllowedTools', 'effectiveAllowedTools']

/** O erro da API vira resultado de ferramenta com `isError` — o cliente vê a mensagem; nada lança. */
function reply(answer: ISelfReply, pick: (result: unknown) => unknown = (result) => result) {
  if (answer.ok) return text(pick(answer.result))
  return { ...text({ status: answer.status, code: answer.code, message: answer.message, details: answer.details }), isError: true }
}

/** Só os itens com `enabled: true` (e o que mais `keep` exigir). */
function enabledOnly(result: unknown, keep: (item: Record<string, unknown>) => boolean = () => true): unknown {
  return Array.isArray(result) ? (result as Array<Record<string, unknown>>).filter((item) => item.enabled === true && keep(item)) : result
}

/** Acima disto, um texto da resposta de gravação vira só o tamanho. */
const ECHO_TEXT_MAX = 300

/**
 * ⚖️ A RESPOSTA DE UMA GRAVAÇÃO: o item salvo sem os textos longos (corpo, prompt, soul, corpo de trigger), que viram
 * `"[N caracteres]"`. Quem gravou já tem o texto; ecoá-lo inteiro estourava a resposta (o agente inteiro, ~160 mil
 * caracteres, a cada `resolve_import_issue`). O resto (ids, listas, problemas) volta como está. Ler: as de leitura.
 */
export function savedEcho(value: unknown): unknown {
  if (typeof value === 'string') return value.length > ECHO_TEXT_MAX ? `[${value.length} caracteres]` : value
  if (Array.isArray(value)) return value.map(savedEcho)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, savedEcho(item)]))
  return value
}

/** Texto único do campo `tags` das ferramentas de gravação. */
const TAGS_HELP = 'Free words to group/filter lists (lowercase-hyphen); absent on update = keep, [] removes all'

/** A fonte no repositório de um item gravado por fora do importador (ver `withImported`). */
const importedFrom = z
  .object({
    path: z.string().describe('Source path in the repository, as the importer lists it (file or folder)'),
    repository: z.string().optional().describe('Repository id, when the path exists in more than one'),
    projectId: z.string().optional().describe("Project of the import; absent = the saved item's project"),
  })
  .optional()
  .describe('You migrated this item from the repository yourself: the importer marks the source as imported (by you) and it leaves the queue.')

/**
 * Gravou e veio de uma fonte do repositório (`importedFrom`): avisa o importador, que marca o item como importado pelo
 * agente. A gravação vale sozinha: se o aviso falhar, a resposta diz por quê, e o item do catálogo fica como gravado.
 */
async function withImported(
  api: TSelfApi,
  saved: ISelfReply,
  source: z.infer<typeof importedFrom>,
  target: (result: Record<string, unknown>) => { kind: string; id: string; projectId?: string },
): Promise<ReturnType<typeof reply>> {
  if (!saved.ok || !source) return reply(saved, savedEcho)
  const item = target((saved.result ?? {}) as Record<string, unknown>)
  const projectId = source.projectId ?? item.projectId
  const marked = projectId
    ? await api('POST', `/projects/${encodeURIComponent(projectId)}/import/imported`, {
        body: { path: source.path, ...(source.repository ? { repository: source.repository } : {}), kind: item.kind, id: item.id },
      })
    : { ok: false, status: 422, message: 'importedFrom.projectId: the saved item is global; send the project of the import' }
  const importer = marked.ok
    ? { marked: true, key: (marked.result as { key?: string } | undefined)?.key, repository: (marked.result as { repository?: string } | undefined)?.repository }
    : { marked: false, message: detailOf(marked) }
  return text({ ...(savedEcho(saved.result) as Record<string, unknown>), importer })
}

/** O motivo de uma recusa da API: o problema do campo, quando há (a mensagem sozinha é só "Request body is invalid"). */
function detailOf(answer: ISelfReply): string | undefined {
  const issues = Array.isArray(answer.details) ? (answer.details as Array<{ field?: string; message?: string }>) : []
  return issues.length ? issues.map((issue) => (issue.field ? `${issue.field}: ${issue.message}` : String(issue.message))).join('; ') : answer.message
}

/** O índice dos recursos: o que diz QUAL é e QUANDO usar, sem o corpo (lido um a um, com o id). */
function resourceIndex(result: unknown): unknown {
  if (!Array.isArray(result)) return result
  return (result as Array<Record<string, unknown>>).map((resource) => ({
    id: resource.id,
    kind: resource.kind,
    ...(resource.projectId ? { projectId: resource.projectId } : {}),
    description: resource.description,
    ...(Array.isArray(resource.docIds) && resource.docIds.length ? { docIds: resource.docIds } : {}),
    ...(Array.isArray(resource.files) && resource.files.length ? { files: resource.files.length } : {}),
    ...(Array.isArray(resource.importIssues) && resource.importIssues.length ? { importIssues: resource.importIssues.length } : {}),
    ...(Array.isArray(resource.triggers) && resource.triggers.length ? { triggers: resource.triggers.length } : {}),
    ...(Array.isArray(resource.tags) && resource.tags.length ? { tags: resource.tags } : {}),
    bodyChars: typeof resource.body === 'string' ? resource.body.length : 0,
  }))
}

/**
 * ⚖️ QUANTO O MCP ESPERA UM TURNO antes de devolver `running`, conforme o que o cliente aguenta:
 * - resposta JSON (sem fluxo): 50 s, abaixo dos 60 s em que o SDK desiste da chamada;
 * - em fluxo (SSE), com `progressToken`: ⛔ ATÉ O TURNO ACABAR, SEM TETO — quem conversa com um agente espera a
 *   resposta, por mais que ela demore. O aviso de progresso a cada 15 s mantém viva a chamada (o Claude Code aborta
 *   depois de 5 min sem resposta nem progresso); o cliente que desliga encerra a espera (`signal`);
 * - em fluxo sem `progressToken`: 4 min, abaixo desses 5 min.
 * Turno mais longo segue no servidor; quem chamou acompanha com o `talk` (`conversation` + `turn`).
 */
const TURN_WAIT = {
  json: { default: 45, max: 50 },
  stream: { default: 240, max: 240 },
  progress: { default: Infinity, max: Infinity },
} as const
const TURN_POLL_MS = 1000
const TURN_PROGRESS_MS = 15_000
/** As ferramentas que seguram a chamada até o fim do turno: só elas respondem em fluxo (ver `serve`). */
const TURN_TOOLS = new Set(['talk'])

/** O que a chamada da ferramenta traz do cliente para a espera: o progresso, o cancelamento e o modo da resposta. */
export interface ITurnWait {
  streaming: boolean
  progressToken?: string | number
  signal?: AbortSignal
  notify?: (progress: number, message: string) => Promise<void>
  /** Os intervalos de consulta e de progresso (o teste encurta). */
  pollMs?: number
  progressMs?: number
}

/** A espera de uma chamada, a partir do que o SDK entrega ao handler. */
function turnWait(streaming: boolean, extra: { _meta?: { progressToken?: string | number }; signal?: AbortSignal; sendNotification?: (n: never) => Promise<void> }): ITurnWait {
  const progressToken = streaming ? extra._meta?.progressToken : undefined
  const send = extra.sendNotification
  return {
    streaming,
    ...(progressToken !== undefined ? { progressToken } : {}),
    ...(extra.signal ? { signal: extra.signal } : {}),
    ...(progressToken !== undefined && send
      ? { notify: (progress: number, message: string) => send({ method: 'notifications/progress', params: { progressToken, progress, message } } as never) }
      : {}),
  }
}

/** O teto da espera para esta chamada, segundo o modo (ver `TURN_WAIT`). */
function waitLimits(wait: ITurnWait): { default: number; max: number } {
  return !wait.streaming ? TURN_WAIT.json : wait.progressToken !== undefined ? TURN_WAIT.progress : TURN_WAIT.stream
}

const waitSecondsShape = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    `Seconds to wait for the turn. Default: until it ends (SSE with progressToken; progress every ${TURN_PROGRESS_MS / 1000} s); ${TURN_WAIT.stream.max} s (SSE without); ${TURN_WAIT.json.max} s (plain JSON). Past that: \`status: running\`; follow with talk (\`conversation\` + \`turn\`).`,
  )

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * O turno `turn` até acabar ou até `waitSeconds` passar — o que vier primeiro. Em fluxo, avisa o progresso a cada 15 s
 * (as ferramentas usadas até ali). ⛔ O cliente que desliga (`signal`) encerra a espera: o turno segue no servidor.
 */
export async function awaitTurn(api: TSelfApi, sessionId: string, turn: number, waitSeconds: number | undefined, wait: ITurnWait): Promise<ISelfReply> {
  const limits = waitLimits(wait)
  const pollMs = wait.pollMs ?? TURN_POLL_MS
  const progressMs = wait.progressMs ?? TURN_PROGRESS_MS
  const startedAt = Date.now()
  const deadline = startedAt + Math.min(Math.max(waitSeconds ?? limits.default, 0), limits.max) * 1000
  let nextProgress = startedAt + progressMs
  for (;;) {
    const answer = await api('GET', `/sessions/${encodeURIComponent(sessionId)}/turns/${turn}`)
    const running = answer.ok && (answer.result as { status?: string }).status === 'running'
    if (!running || wait.signal?.aborted || Date.now() + pollMs > deadline) return answer
    if (wait.notify && Date.now() >= nextProgress) {
      nextProgress = Date.now() + progressMs
      const tools = ((answer.result as { tools?: unknown }).tools as string[] | undefined) ?? []
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      await wait.notify(seconds, `running for ${seconds} s${tools.length ? ` · ${tools.length} tool calls, last: ${tools.at(-1)}` : ''}`).catch(() => undefined)
    }
    await sleep(pollMs)
  }
}

/** Começa o turno (`POST …/turns`, assíncrono) e espera o quanto der. */
async function startTurn(api: TSelfApi, sessionId: string, message: string, waitSeconds: number | undefined, wait: ITurnWait): Promise<ISelfReply> {
  const started = await api('POST', `/sessions/${encodeURIComponent(sessionId)}/turns`, { body: { message } })
  if (!started.ok) return started
  return awaitTurn(api, sessionId, (started.result as { turn: number }).turn, waitSeconds, wait)
}

/** O estado do turno para quem chamou: o texto até aqui, as ferramentas, o fim. */
function turnStatusView(result: unknown) {
  const turn = (result ?? {}) as Record<string, unknown>
  return {
    conversation: turn.conversationId,
    turn: turn.turn,
    status: turn.status,
    text: turn.text,
    tools: turn.tools,
    ...(turn.error ? { error: turn.error } : {}),
    ...(turn.usage ? { usage: turn.usage } : {}),
    ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
  }
}

/**
 * ⚖️ O `talk`: UMA ferramenta para conversar, só para quem está de fora (pessoa, integração) — ver
 * `PEOPLE_ONLY_GATEWAY_TOOLS`. Tomou o lugar de `start_conversation`, `send_message` e `get_turn`; o caso sai dos campos.
 * ⚖️ A ESPERA SEGUE O CLIENTE (ver `TURN_WAIT`): em fluxo com progresso, a chamada fica aberta até o turno acabar, e
 * quem conversa não precisa perguntar de novo; em JSON, 50 s e `running`, como antes.
 */
export function registerConversationTools(server: Pick<McpServer, 'registerTool'>, api: TSelfApi, streaming: boolean) {
  server.registerTool(
    'talk',
    {
      description:
        'Talk to an agent. No arguments: lists agents you can talk to and your recent conversations. `to` + `message`: open a conversation and send the first message. `to` alone: open it (returns the conversation id). `conversation` + `message`: send in one of yours. `conversation` + `turn`: follow a running turn. Opening-only fields: `provider`, `model`, `reasoning`, `mode`, `projectId`, `metadata` (stored with the conversation, e.g. { accountId, userId }; for billing and filtering).',
      inputSchema: {
        to: z.string().optional().describe('Agent id (opens a conversation).'),
        message: z.string().optional(),
        conversation: z.string().optional().describe('One of your conversations: continue it, or follow `turn`.'),
        turn: z.number().int().min(0).optional().describe('The turn that came back `running`.'),
        wait: waitSecondsShape,
        mode: z.enum(['chat', 'agent']).optional().describe('Opening. chat = plain SDK; agent = provider Agents SDK.'),
        provider: z.string().optional().describe('Opening: an agent provider; default: the first that offers `model`.'),
        model: z.string().optional(),
        reasoning: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
        projectId: z.string().optional().describe('Opening a global agent: the conversation project. A project agent opens in its own.'),
      },
    },
    async ({ to, message, conversation, turn, wait, ...open }, extra) => {
      const waiting = turnWait(streaming, extra)
      if (conversation && turn !== undefined) return reply(await awaitTurn(api, conversation, turn, wait, waiting), turnStatusView)
      if (conversation && message) return reply(await startTurn(api, conversation, message, wait, waiting), turnStatusView)
      if (conversation) return { ...text({ status: 422, code: 'validation_error', message: 'with `conversation`, send `message` (or `turn` to follow one)' }), isError: true }
      if (to) {
        const created = await api('POST', '/sessions', { body: { agentId: to, ...open } })
        if (!created.ok || !message) return reply(created, (result) => ({ conversation: (result as { id: string }).id, to }))
        return reply(await startTurn(api, (created.result as { id: string }).id, message, wait, waiting), turnStatusView)
      }
      if (message)
        return { ...text({ status: 422, code: 'validation_error', message: 'say who to talk to (`to`), or the conversation to continue (`conversation`)' }), isError: true }
      // Nada: com quem falar e as conversas recentes — nenhum id precisa ser adivinhado.
      const [agents, recent] = await Promise.all([api('GET', '/agents'), api('GET', '/conversations', { query: { limit: 15 } })])
      const listed = agents.ok ? ((agents.result as Array<{ id: string; name?: string; unavailable?: unknown }>) ?? []) : []
      const sessions = recent.ok ? ((recent.result as { sessions?: Array<Record<string, unknown>> }).sessions ?? []) : []
      return text({
        agents: listed.filter((agent) => !agent.unavailable).map((agent) => ({ id: agent.id, ...(agent.name ? { name: agent.name } : {}) })),
        conversations: sessions.map((session) => ({ conversation: session.id, to: session.agentId, ...(session.title ? { title: session.title } : {}) })),
      })
    },
  )
}

const agentShape = {
  id: z.string().describe('2–48 lowercase letters, digits or hyphens.'),
  name: z.string(),
  tags: z.array(z.string()).optional().describe(TAGS_HELP),
  soul: z.string().optional().describe('Who the agent is: identity, tone, values, speech. The system prompt says what it does.'),
  providers: z
    .array(
      z.object({
        provider: z.string().describe('Configured provider id (claude, openai, google, a subscription or compatible one).'),
        models: z.array(z.string()).describe('Models ENABLED in that provider; the first is the default.'),
        sandbox: z
          .enum(['read-only', 'workspace-write', 'full'])
          .optional()
          .describe('Codex/Antigravity sandbox (protocol sandboxLevels say which apply). Absent = read-only. `full` = no sandbox, runs as the gateway process.'),
        network: z.boolean().optional().describe('Codex: network inside the sandbox. Absent = none.'),
      }),
    )
    .describe('Where it runs: providers with their models. The first is the default; a conversation can switch.'),
  systemPrompt: z.string(),
  reasoningEfforts: z.array(z.string()).optional(),
  modes: z.array(z.enum(['chat', 'agent'])),
  allowedTools: z.array(z.string()).default([]).describe('Local names, `sdk:…` natives, `mcp:<server>/<tool>`; see list_tools.'),
  role: z.enum(['subagent']).nullable().optional().describe('`subagent`: only called by another agent via delegation (`agent:<id>`), never directly. `null` = regular agent.'),
  adminOnly: z.boolean().optional().describe('Only administrators can talk to it. Absent/false = every account.'),
  projectId: z.string().nullable().optional().describe('Its project (list_projects): works only in that folder, only members see it. Absent/null = global.'),
}

/** O alvo das regras de permissão: um agente ou um projeto (a camada de baixo). */
const permissionTarget = { scope: z.enum(['agent', 'project']), id: z.string().describe('Agent id or project id.') }
const targetPath = (scope: 'agent' | 'project', id: string) => `/${scope === 'agent' ? 'agents' : 'projects'}/${encodeURIComponent(id)}`

/** ⛔ O aviso vem PRIMEIRO e em texto: é o que o agente repassa à pessoa (pendente ≠ liberado). */
function pendingReply(answer: ISelfReply) {
  if (!answer.ok) return reply(answer)
  const { notice, ...result } = answer.result as { notice: string }
  return {
    content: [
      { type: 'text' as const, text: notice },
      { type: 'text' as const, text: JSON.stringify(result) },
    ],
  }
}

/** O erro de uma ferramenta, no envelope da API (`status`, `code`, `message`, `details`). */
const refusal = (status: number, code: string, message: string, details?: unknown) => ({ ...text({ status, code, message, ...(details ? { details } : {}) }), isError: true })

/**
 * 🔌 `patch_agent` com `localLayer`: a camada local de um agente de projeto conectado. Vai sozinho no patch: o resto do
 * agente é da origem e não muda aqui. ⛔ Só por delta, como todo campo-lista que agente grava (`AgentPatchDelta.Policy`):
 * `allowedTools: { add, remove }` e `disabledTools: { add, remove }`, contra a lista que roda NESTA máquina, com teto.
 * ⚖️ O que DESLIGA (tirar de `allowedTools`, pôr em `disabledTools`) e trocar os modelos daqui vale já; o que LIGA
 * (pôr em `allowedTools`, tirar de `disabledTools`) vira pedido, que a pessoa aprova na tela.
 */
async function adjustLocalLayer(api: TSelfApi, agentId: string, patch: Record<string, unknown>, reason: string, dryRun: boolean) {
  const refused = (message: string) => refusal(422, 'validation_error', message)
  if (Object.keys(patch).length > 1) return refused('`localLayer` goes alone in the patch: the other fields of a connected-project agent are changed at the origin')
  const change = patch.localLayer
  if (!change || typeof change !== 'object' || Array.isArray(change))
    return refused('`localLayer` must be an object: { "allowedTools"?: { "add"?, "remove"? }, "disabledTools"?: { "add"?, "remove"? }, "providers"?: [...] | null }')
  const { allowedTools, disabledTools, ...adjust } = change as Record<string, unknown>
  const found = await api('GET', `/agents/${encodeURIComponent(agentId)}`)
  if (!found.ok) return reply(found)
  const agent = found.result as Record<string, unknown>
  if (typeof agent.projectId !== 'string' || !Array.isArray(agent.originAllowedTools))
    return refused('This agent is not in a connected project: change its fields directly (allowedTools: { add, remove }, providers…)')
  const local = await api('GET', `/connections/${encodeURIComponent(agent.projectId)}/agents/${encodeURIComponent(agentId)}/local`)
  const empty: TAgentLocalLayerInput = { allowedTools: [], permissions: [] }
  const layer = (local.ok ? (local.result as { layer?: TAgentLocalLayerInput }).layer : undefined) ?? empty
  const effective = Array.isArray(agent.effectiveAllowedTools) ? (agent.effectiveAllowedTools as string[]) : mergeLocalLayer(agent as unknown as IAgent, layer).allowedTools
  // ⛔ Lista inteira: recusa com o que vale AQUI (a efetiva e a camada), para o agente mandar só a diferença.
  for (const [field, value] of [
    ['allowedTools', allowedTools],
    ['disabledTools', disabledTools],
  ] as const)
    if (value !== undefined && !isListDelta(value))
      return refusal(400, 'delta_required', `localLayer.${field}: ${LIST_REFUSED}`, {
        field: `localLayer.${field}`,
        current: { effectiveAllowedTools: effective, localLayer: layer },
      })
  const on = allowedTools as IListDelta | undefined
  const off = disabledTools as IListDelta | undefined
  const turnOn = [...(on?.add ?? []), ...(off?.remove ?? [])]
  const turnOff = [...(on?.remove ?? []), ...(off?.add ?? [])]
  let diff: ReturnType<typeof applyListDelta>
  try {
    diff = applyListDelta('localLayer.allowedTools', effective, { add: turnOn, remove: turnOff }, toCapabilities)
    assertWithinLimit([diff.change])
  } catch (error) {
    if (error instanceof AgentDeltaTooLargeError) return refusal(409, 'too_many_changes', error.message, { limit: error.limit, count: error.count, changes: error.changes })
    return refused((error as Error).message)
  }
  const { added, removed, ignored } = diff.change
  if (dryRun)
    return text({ agentId, dryRun: true, added, removed, pending: added, ...(ignored ? { ignored } : {}), ...(Object.keys(adjust).length ? { applied: Object.keys(adjust) } : {}) })
  // O pedido primeiro: se ele for recusado (motivo em branco, MCP que não existe aqui), nada foi aplicado.
  let pending: { notice: string; pending?: unknown[] } | undefined
  if (added.length) {
    const requested = await api('POST', `/agents/${encodeURIComponent(agentId)}/local-tool-requests`, { body: { allowedTools: added, reason } })
    if (!requested.ok) return reply(requested)
    pending = requested.result as { notice: string; pending?: unknown[] }
  }
  const body = { ...adjust, ...(removed.length ? { disabledTools: removed } : {}) }
  // ⛔ O aviso do que ficou pendente vem PRIMEIRO e em texto, como no `pendingReply`: é o que o agente repassa à pessoa.
  const first = pending ? [{ type: 'text' as const, text: pending.notice }] : []
  const extra = { ...(pending?.pending ? { pending: pending.pending } : {}), ...(ignored ? { ignored, ignoredNote: 'Not on here: nothing to turn off' } : {}) }
  if (!Object.keys(body).length) return { content: [...first, ...text({ agentId, applied: [], ...extra }).content] }
  const saved = await api('PATCH', `/connections/${encodeURIComponent(agent.projectId)}/agents/${encodeURIComponent(agentId)}/local`, { body })
  if (!saved.ok) return { ...reply(saved), content: [...first, ...reply(saved).content] }
  const { layer: next } = saved.result as { layer: TAgentLocalLayerInput }
  const done = text({
    agentId,
    localLayer: next,
    effectiveAllowedTools: mergeLocalLayer(agent as unknown as IAgent, next).allowedTools,
    ...(removed.length ? { removed } : {}),
    ...extra,
    notice: `${[...(removed.length ? ['turning off'] : []), ...Object.keys(adjust)].join(' and ')} applied now, on this machine only; the origin did not change. A conversation already open may keep the tools and model it started with.`,
  })
  return { content: [...first, ...done.content] }
}

/** Um campo-lista que agente grava: só a diferença. A lista inteira passa pelo esquema para voltar 400 com a de agora. */
const listDeltaShape = z
  .union([z.object({ add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() }), z.array(z.string())])
  .describe('{ "add"?: [...], "remove"?: [...] } — never whole')

/**
 * ⛔ `set_agent_resources` por delta: lê as listas DESTA máquina, aplica `{ add, remove }`, confere o teto e grava as
 * duas (a rota troca as duas inteiras; a que não veio ficaria "nenhum").
 */
async function changeAgentResources(api: TSelfApi, agentId: string, asked: { skills?: unknown; commands?: unknown }, dryRun: boolean) {
  const path = `/agents/${encodeURIComponent(agentId)}/resources`
  const found = await api('GET', path)
  if (!found.ok) return reply(found)
  const current = found.result as { skills: string[]; commands: string[] }
  const next = { skills: current.skills, commands: current.commands }
  const changes: IListChange[] = []
  for (const field of ['skills', 'commands'] as const) {
    const value = asked[field]
    if (value === undefined) continue
    if (!isListDelta(value)) return refusal(400, 'delta_required', `${field}: ${LIST_REFUSED}`, { field, current })
    const all = current[field].includes(ALL_RESOURCES)
    const add = (value.add ?? []).map((entry) => entry.trim()).filter(Boolean)
    const remove = (value.remove ?? []).map((entry) => entry.trim()).filter(Boolean)
    if (all && remove.length)
      return refusal(422, 'validation_error', `${field}: the agent has every one ("*"); removing one is done by a person on the screen (the agent → Recursos)`, { field, current })
    if (all) {
      changes.push({ field, added: [], removed: [] })
      continue
    }
    try {
      const applied = add.includes(ALL_RESOURCES)
        ? { next: [ALL_RESOURCES], change: { field, added: [ALL_RESOURCES], removed: [] } as IListChange }
        : applyListDelta(field, current[field], { add, remove })
      next[field] = applied.next
      changes.push(applied.change)
    } catch (error) {
      return refusal(422, 'validation_error', (error as Error).message)
    }
  }
  try {
    assertWithinLimit(changes)
  } catch (error) {
    if (error instanceof AgentDeltaTooLargeError) return refusal(409, 'too_many_changes', error.message, { limit: error.limit, count: error.count, changes: error.changes })
    throw error
  }
  const by = (key: 'added' | 'removed') => Object.fromEntries(changes.filter((change) => change[key].length).map((change) => [change.field, change[key]]))
  if (dryRun) return text({ agentId, dryRun: true, added: by('added'), removed: by('removed') })
  if (!changeCount(changes)) return text({ agentId, ...current, applied: [] })
  const saved = await api('PUT', path, { body: next })
  if (!saved.ok) return reply(saved)
  return text({ agentId, ...(saved.result as object), added: by('added'), removed: by('removed') })
}

const permissionRuleShape = z.object({
  category: z.enum(PERMISSION_CATEGORIES as [TPermissionCategory, ...TPermissionCategory[]]),
  pattern: z.string().describe('terminal: words, `*` = any arguments (`git push *`); read/write: path glob (`src/**`); network: host (`*.github.com`); others: a name with `*`.'),
  decision: z.enum(['allow', 'deny']),
  note: z.string().optional(),
})

/** O servidor que ignora o registro das ferramentas fora da lite. */
function withoutLiteHidden(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (name: string, ...rest: unknown[]) => unknown
  return new Proxy(server, {
    get: (target, prop, receiver) =>
      prop === 'registerTool' ? (name: string, ...rest: unknown[]) => (LITE_HIDDEN_MCP_TOOLS.has(name) ? undefined : register(name, ...rest)) : Reflect.get(target, prop, receiver),
  })
}

/** 🔁 Os grupos de fallback de um projeto e o padrão dele (a rota da tela: quem administra o projeto). */
async function projectGroups(
  api: TSelfApi,
  projectId: string,
): Promise<{ ok: true; groups: Array<{ id: string }>; defaultModelGroup?: string; view: Record<string, unknown> } | { ok: false; reply: ISelfReply }> {
  const current = await api('GET', `/projects/${encodeURIComponent(projectId)}/model-groups`)
  if (!current.ok) return { ok: false, reply: current }
  const result = current.result as { groups?: Array<{ id: string }>; defaultModelGroup?: string } & Record<string, unknown>
  return { ok: true, groups: result.groups ?? [], ...(result.defaultModelGroup ? { defaultModelGroup: result.defaultModelGroup } : {}), view: result }
}

/** Grava as listas inteiras do projeto pela rota da tela (as mesmas travas e validações). */
function putProjectGroups(api: TSelfApi, projectId: string, groups: unknown[], defaultModelGroup: string | undefined) {
  return api('PUT', `/projects/${encodeURIComponent(projectId)}/model-groups`, { body: { groups, defaultModelGroup: defaultModelGroup ?? null } })
}

/** Grupo do GATEWAY pedido por quem só administra projeto: diz o que fazer em vez de um 404 mudo. */
function gatewayOnly() {
  return {
    ...text({
      status: 403,
      code: 'forbidden',
      message: 'Only a gateway administrator changes the gateway model groups: pass `projectId` for the groups of a project you administer',
    }),
    isError: true,
  }
}

/** Onde as ferramentas de sistema caem para quem não administra o gateway. */
const NO_TOOLS = { registerTool: () => undefined } as unknown as McpServer

/**
 * As ferramentas, segundo quem chama.
 *
 * ⛔ Ferramenta de admin NEM É REGISTRADA para quem não administra, e as de escrita só existem com
 * `SELF_MCP_WRITE=0` desligando — o cliente não vê o que não pode usar. A API, por baixo, recusaria de qualquer jeito.
 * ⛔ Chave de API e senha não passam por aqui: não há ferramenta para elas.
 */
export function registerTools(
  full: McpServer,
  api: TSelfApi,
  access: { admin: boolean; gateway?: boolean; write: boolean; agentId?: string; streaming?: boolean; edition?: TEdition },
) {
  // A lite não registra o que ela não tem (ver `LITE_HIDDEN_MCP_TOOLS`): o cliente nem vê.
  const server = access.edition === 'lite' ? withoutLiteHidden(full) : full
  // ⛔ As ferramentas de SISTEMA (providers, modelos, grupos de modelos, pacotes) são só do admin do gateway: `system` as
  // registra, e para o admin só de projeto vira um nada. Todas as demais ferramentas de admin valem para quem administra
  // QUALQUER coisa — e a rota que cada uma chama, com a credencial de quem chama, decide o escopo (404 fora dele).
  const system = access.gateway ? server : NO_TOOLS
  server.registerTool(
    'list_projects',
    {
      description:
        'The projects you can use (an administrator sees all, with the folder and member count). Agents and conversations belong to a project; models, MCP servers and packages are global.',
      annotations: { readOnlyHint: true },
    },
    async () => reply(await api('GET', '/projects')),
  )

  server.registerTool(
    'list_agents',
    {
      description:
        'List agents: providers with models (price) and reasoning levels, lanes, tools, `projectId` (absent = global). A CONNECTED project agent has no `allowedTools`: `originAllowedTools` (origin) and `effectiveAllowedTools` (runs HERE); never write either back whole. With `projectId`: that project agents, those shared into it (`sharedFrom`: talk only; the owner edits) and global ones. No system prompt. `role: subagent` agents are only called by other agents; no direct conversation.',
      inputSchema: { projectId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => reply(await api('GET', '/agents', { query: { project: projectId } })),
  )

  // ⛔ Agente não conversa por aqui: fala com outro só pelo `talk` LOCAL (`Talk.Tool`), com as travas da delegação.
  if (!access.agentId) registerConversationTools(server, api, access.streaming === true)

  server.registerTool(
    'switch_model',
    {
      description:
        'Switch provider, model and/or reasoning of a live conversation from the next message. A new provider gets a transcript of prior turns (internal state does not carry over). `reasoning: null` = provider default.',
      inputSchema: { sessionId: z.string(), provider: z.string().optional(), model: z.string().optional(), reasoning: z.string().nullable().optional() },
    },
    async ({ sessionId, ...change }) => reply(await api('PATCH', `/sessions/${encodeURIComponent(sessionId)}`, { body: change })),
  )

  server.registerTool(
    'list_conversations',
    {
      description:
        'List conversations; default yours. `all: true` = monitor (administrators): everyone\'s in the projects you administer (outside any project, if you administer the gateway), paginated. An agent sees only its own project. `metadata` filters by stored keys, e.g. { accountId: "xpto" }.',
      inputSchema: {
        q: z.string().optional().describe('Search title, id (with `all`, also owner e-mail)'),
        all: z.boolean().optional().describe("Monitor: everyone's conversations (administrators)"),
        page: z.number().int().min(1).optional().describe('With `all`: page, 1-based'),
        pageSize: z.number().int().min(1).max(100).optional().describe('With `all`: items per page'),
        projectId: z.string().optional().describe('Keep one project'),
        metadata: z.record(z.string(), z.string()).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ q, all, page, pageSize, projectId, metadata, limit }) => {
      const search = q?.trim()
      // ⛔ `q` nunca vira filtro de metadado (a rota trata chave desconhecida assim): no monitor é a busca do servidor; nas
      // próprias, o corte é aqui, sobre as que a rota devolveu.
      const query = all
        ? { ...metadata, scope: 'all', page: page ?? 1, pageSize: pageSize ?? limit, q: search || undefined, project: projectId }
        : { ...metadata, limit: search ? 100 : limit, project: projectId }
      const answer = await api('GET', '/conversations', { query })
      const wanted = search?.toLowerCase()
      const matches = (session: Record<string, unknown>) =>
        all || !wanted || [session.title, session.id].some((field) => typeof field === 'string' && field.toLowerCase().includes(wanted))
      return reply(answer, (result) => {
        const body = result as { sessions?: Array<Record<string, unknown>>; total?: number; page?: number; pageSize?: number }
        const sessions = (body.sessions ?? [])
          .filter(matches)
          .slice(0, all ? undefined : limit)
          .map((session) => ({
            id: session.id,
            title: session.title,
            agentId: session.agentId,
            model: session.model,
            turns: session.turns,
            updatedAt: session.updatedAt,
            usage: session.usage,
            ...(session.costUsd === undefined ? {} : { costUsd: session.costUsd }),
          }))
        return all ? { sessions, total: body.total, page: body.page, pageSize: body.pageSize } : sessions
      })
    },
  )

  server.registerTool(
    'get_conversation',
    { description: 'Read the turns of a conversation (yours, or any if you administer).', inputSchema: { sessionId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ sessionId }) =>
      reply(await api('GET', `/conversations/${encodeURIComponent(sessionId)}/turns`), (result) =>
        ((result as { turns?: Array<Record<string, unknown>> }).turns ?? []).map((turn) => ({
          index: turn.index,
          at: turn.at,
          request: turn.request,
          text: turn.text,
          model: turn.model,
          effort: turn.effort,
          usage: turn.usage,
          tools: Array.isArray(turn.toolCalls) ? (turn.toolCalls as Array<{ tool?: string }>).map((call) => call.tool) : undefined,
          ...(turn.costUsd === undefined ? {} : { costUsd: turn.costUsd }),
        })),
      ),
  )

  server.registerTool(
    'my_usage',
    {
      description: 'Your own token usage (per day, agent and model). Requires a signed-in account; never carries cost.',
      inputSchema: { days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ days }) => reply(await api('GET', '/usage/me', { query: { days } })),
  )

  server.registerTool(
    'list_permission_rules',
    {
      description:
        "Permission rules { category, pattern, decision: allow|deny } of a target, and its `pending` requests (decided by a person on screen, account menu → Notificações). Agent rules decide before the project's; deny wins within a layer; no rule = denied. Project rules are the layer under EVERY agent of the project: read them before asking for a rule. Connected-project agent: `origin` = rules from the origin (read-only), `rules` = this machine's. An agent reads its OWN rules (`scope: 'agent'` without `id`); other targets are for administrators.",
      inputSchema: { scope: permissionTarget.scope, id: permissionTarget.id.optional().describe("Absent with scope 'agent' = you.") },
      annotations: { readOnlyHint: true },
    },
    async ({ scope, id }) => {
      // ⛔ "Eu" é o agente do cabeçalho de identidade, que o gateway põe; a API confere contra a sessão viva.
      const target = id ?? (scope === 'agent' ? access.agentId : undefined)
      if (!target)
        return { ...text({ code: 'validation_error', message: scope === 'agent' ? 'no agent identity in this call: pass `id`' : '`id` is required for a project' }), isError: true }
      return reply(await api('GET', `${targetPath(scope, target)}/permission-rules`))
    },
  )

  if (!access.admin) return

  server.registerTool(
    'usage_by_key',
    {
      description: 'Usage and estimated cost grouped by a conversation metadata key (e.g. accountId): billing view. `filters` restricts by other metadata keys.',
      inputSchema: { key: z.string(), days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(), filters: z.record(z.string(), z.string()).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ key, days, filters }) => reply(await api('GET', `/usage/by/${encodeURIComponent(key)}`, { query: { ...filters, days } })),
  )

  system.registerTool(
    'list_providers',
    {
      description: 'Enabled providers: protocol, status, whether a key is set (never the key), catalog counts, agents using each. `includeDisabled: true` adds disabled ones.',
      inputSchema: { includeDisabled: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    // ⚖️ Só o que está ATIVO por padrão: o agente que lê isto monta agentes, e um provider desligado não serve.
    async ({ includeDisabled }) => reply(await api('GET', '/providers'), (result) => (includeDisabled ? result : enabledOnly(result))),
  )

  server.registerTool(
    'list_errors',
    {
      description:
        'Conversation ERROR LOG: failed tool calls (tool, message), turns ended in error, interrupted turns; newest first, with counts by kind and top failing tools. `days` default 7, max 90. Use it to find what keeps failing and open a ticket.',
      inputSchema: {
        days: z.number().int().min(1).max(90).optional(),
        agentId: z.string().optional(),
        tool: z.string().optional(),
        kind: z.enum(['tool', 'turn', 'aborted']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (query) => reply(await api('GET', '/errors', { query })),
  )

  server.registerTool(
    'list_secret_names',
    {
      description:
        "SECRET VARIABLES of an agent, skill or command: names, descriptions, change dates; never the value. In your commands' environment as `$NAME` (agent ones always; skill/command ones after you load it). Use in commands; never print. `configured: false` = the name is declared (e.g. by the origin of a connected project) but has no value on THIS machine: ask with request_secret.",
      inputSchema: { scope: z.enum(['agent', 'resource']).describe('resource = skill or command'), id: z.string().describe('The agent id or the skill/command id.') },
      annotations: { readOnlyHint: true },
    },
    async ({ scope, id }) => reply(await api('GET', `/${scope === 'agent' ? 'agents' : 'resources'}/${encodeURIComponent(id)}/secrets`)),
  )

  server.registerTool(
    'list_model_groups',
    {
      description:
        "Model groups (fallback): ordered steps (provider + model). An agent points to one (`modelGroup`; absent = default group, `none` = no switching): a conversation opened without a model starts at the first available step; when a model fails (quota, rate limit, unavailable) it moves to the next step and STAYS. No `projectId`: GATEWAY groups and default (gateway administrators). With `projectId`: that PROJECT's groups and default (its administrators) plus inherited gateway groups (`inherited`); ids resolve in the project first and its default wins. CONNECTED project (`connected: true`): groups are of THIS machine; the origin sends only each agent's group NAME; `missing` = names not configured here, `unavailable` = steps that do not run here (provider missing/disabled, model disabled). `defaultModel` = last resort. Edit with save_model_group / delete_model_group / set_default_model_group / set_default_model.",
      inputSchema: { projectId: z.string().trim().min(1).optional().describe('The project; absent = the gateway groups.') },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => {
      if (!projectId) {
        if (!access.gateway) return gatewayOnly()
        return reply(await api('GET', '/settings'), (result) => {
          const settings = result as { modelGroups?: unknown[]; defaultModelGroup?: string; defaultModel?: unknown }
          return { defaultModelGroup: settings.defaultModelGroup ?? null, defaultModel: settings.defaultModel ?? null, modelGroups: settings.modelGroups ?? [] }
        })
      }
      const own = await projectGroups(api, projectId)
      if (!own.ok) return reply(own.reply)
      const gateway = await api('GET', '/model-groups')
      if (!gateway.ok) return reply(gateway)
      const inherited = gateway.result as { groups?: Array<{ id: string }>; defaultModelGroup?: string }
      const shadowed = new Set(own.groups.map((group) => group.id))
      return text({
        projectId,
        defaultModelGroup: own.defaultModelGroup ?? null,
        gatewayDefaultModelGroup: inherited.defaultModelGroup ?? null,
        effectiveDefaultModelGroup: own.defaultModelGroup ?? inherited.defaultModelGroup ?? null,
        modelGroups: own.groups,
        inherited: (inherited.groups ?? []).filter((group) => !shadowed.has(group.id)).map((group) => ({ ...group, inherited: true })),
        // 🎯 O modelo padrão (o do projeto vence o do gateway) e, 🔌 no conectado, o que falta configurar nesta máquina.
        defaultModel: own.view.defaultModel ?? null,
        gatewayDefaultModel: (own.view.gateway as { defaultModel?: unknown } | undefined)?.defaultModel ?? null,
        connected: own.view.connected ?? false,
        missing: own.view.missing ?? [],
        unavailable: own.view.unavailable ?? {},
      })
    },
  )

  system.registerTool(
    'list_models',
    {
      description: "A provider's usable models (enabled, still offered): price, reasoning support. `includeDisabled: true` = whole catalog.",
      inputSchema: { providerId: z.string(), includeDisabled: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ providerId, includeDisabled }) =>
      reply(await api('GET', `/providers/${encodeURIComponent(providerId)}/models`), (result) =>
        includeDisabled ? result : enabledOnly(result, (model) => model.available !== false),
      ),
  )

  server.registerTool(
    'list_tools',
    {
      description:
        "Everything usable in allowedTools: capabilities (`cap:terminal`, `cap:files.read`, `cap:files.write`, `cap:web.search`, `cap:web.fetch`, `cap:todos`, `cap:watch`; the gateway decides per provider what runs, `runs` says how), other local tools (by name), provider-only SDK extras (`sdk:…`, with risk) and MCP servers with tools (`mcp:<server>/<tool>` or `mcp:<server>/*`; a server with `projectId` serves only that project's agents). Without `server`, MCP tools are names only; `server` returns just that server with tool descriptions. Prefer capabilities over old ids (run_bash, sdk:Read…), converted on save.",
      inputSchema: {
        server: z.string().optional().describe('MCP server id or `<project>.<id>`: only it, with tool descriptions'),
        q: z.string().optional().describe('With `server`: keep tools whose name or description has this text'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ server: only, q }) => {
      const servers = await api('GET', '/mcp-servers')
      const enabled = servers.ok
        ? ((servers.result as Array<{ key?: string; id: string; projectId?: string; name: string; enabled: boolean }>) ?? []).filter((entry) => entry.enabled)
        : []
      const listOf = async (entry: (typeof enabled)[number]) => {
        const listed = await api('GET', `/mcp-servers/${encodeURIComponent(entry.key ?? entry.id)}/tools`)
        const all = listed.ok ? ((listed.result as Array<{ name: string; description: string }>) ?? []) : []
        // ⛔ As de conversa do próprio gateway não vão para agente (ver `PEOPLE_ONLY_GATEWAY_TOOLS`): listar fazia o admin achar que ligava.
        const found = entry.id === SELF_MCP_SERVER_ID ? all.filter((tool) => !PEOPLE_ONLY_GATEWAY_TOOLS.includes(tool.name)) : all
        // `projectId`: o servidor só serve a agente daquele projeto (ausente = global).
        return { head: { server: entry.id, ...(entry.projectId ? { projectId: entry.projectId } : {}), name: entry.name, all: `mcp:${entry.id}/*` }, found }
      }
      // ⚖️ UM servidor: só ele, com as descrições. A lista inteira com descrição passa do que um cliente aceita numa resposta.
      if (only?.trim()) {
        if (!servers.ok) return reply(servers)
        const wanted = only.trim()
        const entry = enabled.find((item) => (item.key ?? item.id) === wanted) ?? enabled.find((item) => item.id === wanted)
        if (!entry)
          return {
            ...text({ status: 404, code: 'not_found', message: `unknown or disabled MCP server: ${wanted}`, servers: enabled.map((item) => item.key ?? item.id) }),
            isError: true,
          }
        const { head, found } = await listOf(entry)
        const needle = q?.trim().toLowerCase()
        const kept = needle ? found.filter((tool) => `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(needle)) : found
        return text({ ...head, total: found.length, tools: kept.map((tool) => ({ ref: `mcp:${entry.id}/${tool.name}`, description: tool.description })) })
      }
      const catalog = await api('GET', '/tools')
      if (!catalog.ok) return reply(catalog)
      const { tools, native, capabilities } = catalog.result as {
        tools?: Array<{ name: string; description: string }>
        capabilities?: Array<{ id: string; label: string; description: string; risk: string; runs: Record<string, string> }>
        native?: Array<{ id: string; protocol: string; label: string; risk: string; officialOnly: boolean }>
      }
      const mcp = await Promise.all(
        enabled.map(async (entry) => {
          const { head, found } = await listOf(entry)
          return { ...head, tools: found.map((tool) => tool.name) }
        }),
      )
      return text({ capabilities, local: (tools ?? []).map((tool) => ({ name: tool.name, description: tool.description })), native, mcp })
    },
  )

  server.registerTool(
    'get_agent',
    {
      description:
        'One agent in full, system prompt included, and its importIssues (recorded at import; fix, then resolve_import_issue). `fields` returns only those (e.g. ["allowedTools","permissions"]). CONNECTED project: no `allowedTools`; `originAllowedTools` = origin list, `effectiveAllowedTools` = what runs HERE (origin plus `localLayer`: what this machine adds or turns off). Never send either whole to another gateway: change by add/remove (patch_agent).',
      inputSchema: { agentId: z.string(), fields: z.array(z.string()).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId, fields }) => {
      const found = await api('GET', `/agents/${encodeURIComponent(agentId)}`)
      if (!found.ok) return reply(found)
      const agent = found.result as Record<string, unknown> & Pick<IAgent, 'allowedTools'>
      // 🔌 Projeto conectado: o cadastro é o da origem, e o agente RODA com a camada desta máquina por cima. ⛔ Sem um
      // `allowedTools` ambíguo: as duas listas com nome próprio (ver `connectedTools` na API).
      const connected = Array.isArray(agent.originAllowedTools)
      const local =
        connected && typeof agent.projectId === 'string'
          ? await api('GET', `/connections/${encodeURIComponent(agent.projectId)}/agents/${encodeURIComponent(agentId)}/local`)
          : undefined
      const layer = local?.ok ? (local.result as { layer?: TAgentLocalLayerInput }).layer : undefined
      const { allowedTools: _ambiguous, ...rest } = agent
      const full = connected ? { ...rest, ...(layer && !isEmptyLayer(layer) ? { localLayer: layer } : {}) } : agent
      const tools = (key: string) => LOCAL_LAYER_FIELDS.includes(key) && fields!.some((field) => field === 'allowedTools' || LOCAL_LAYER_FIELDS.includes(field))
      const asked = (key: string) => key === 'id' || fields!.includes(key) || tools(key)
      return text(fields?.length ? Object.fromEntries(Object.entries(full).filter(([key]) => asked(key))) : full)
    },
  )

  server.registerTool(
    'preview_system_prompt',
    {
      description:
        'The final system prompt of a new conversation (soul, instructions, environment, rules, initial context, indexes, ledger index). No `part`: SUMMARY (characters, ≈tokens per part; no text). `part` = a summary key: that part in full; `all` = whole prompt (can be very large). `projectId`: conversation project, for a global agent.',
      inputSchema: {
        agentId: z.string(),
        projectId: z.string().optional(),
        part: z.string().optional().describe('Summary key (soul, instructions, rules, skills, triggers…), or all'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId, projectId, part }) => {
      const path = `/agents/${encodeURIComponent(agentId)}/system-prompt`
      if (part === 'all') return reply(await api('GET', path, { query: { project: projectId } }))
      if (part) return reply(await api('GET', path, { query: { project: projectId, part } }))
      // ⚖️ O resumo: o prompt inteiro de um agente grande estourava a resposta.
      return reply(await api('GET', path, { query: { project: projectId } }), (result) => {
        const { prompt: _prompt, ...summary } = (result ?? {}) as Record<string, unknown>
        return summary
      })
    },
  )

  system.registerTool(
    'list_packages',
    {
      description:
        'Server tools installed from the Packages tab (conda-forge/micromamba in `packages`, npm in `npm.packages`) into a persistent folder on the PATH of every agent Bash, run_bash and local MCP. `explicit` = asked for; the rest are dependencies.',
      annotations: { readOnlyHint: true },
    },
    async () => reply(await api('GET', '/packages')),
  )

  system.registerTool(
    'search_packages',
    {
      description:
        'Search server tools by name: conda-forge by default (git, curl, jq, ffmpeg…), npm with `source: "npm"`. One hit per package, newest version, exact name first. First conda search on a fresh server ~15s.',
      inputSchema: { query: z.string().min(2).max(100), source: z.enum(['conda', 'npm']).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query, source }) => reply(await api('GET', '/packages/search', { query: { q: query, ...(source ? { source } : {}) } })),
  )

  server.registerTool(
    'list_hooks',
    {
      description:
        "An agent's hooks: POST /v1/hook/<agentId>/<name> runs the hook prompt with the received event, as the account that created it. Shows the path, verification, conversation mode, the key's last 4 characters and the last delivery — never the key.",
      inputSchema: { agentId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId }) => reply(await api('GET', `/agents/${encodeURIComponent(agentId)}/hooks`)),
  )

  server.registerTool(
    'hook_deliveries',
    {
      description: 'The last 20 calls of a hook: when, status (running, ok, error), the error and the conversation it opened.',
      inputSchema: { agentId: z.string(), name: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId, name }) => reply(await api('GET', `/agents/${encodeURIComponent(agentId)}/hooks/${encodeURIComponent(name)}/deliveries`)),
  )

  server.registerTool(
    'list_schedules',
    {
      description:
        "An agent's schedules (or every schedule, without agentId): at the times of a cron expression the agent runs a text, as the account that created it — the result is a conversation in that account's inbox. Shows cron, timezone, the text, the next run, failures and the last run.",
      inputSchema: { agentId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId }) => reply(await api('GET', agentId ? `/agents/${encodeURIComponent(agentId)}/schedules` : '/schedules')),
  )

  server.registerTool(
    'list_rules',
    {
      description:
        'The environment rules (Rule 1, Rule 2…) of one scope, in order: every agent gets the enabled ones in its system prompt when a conversation starts — the global ones first, then those of the conversation project. Absent projectId = the global rules.',
      inputSchema: { projectId: z.string().optional().describe('A project id (see list_projects); absent = global') },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => reply(await api('GET', '/rules', { query: { project: projectId ?? 'global' } })),
  )

  server.registerTool(
    'list_docs',
    {
      description:
        'The reference documents (specs, ADRs and knowledge studies) of one scope, without the body. Conversations get an index (id, title, summary) of the global ones plus those of their project, and agents read one in full with read_doc. Absent projectId = the global ones.',
      inputSchema: { projectId: z.string().optional(), kind: z.enum(['spec', 'adr', 'knowledge']).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, kind }) => reply(await api('GET', '/docs', { query: { project: projectId ?? 'global', kind } })),
  )

  server.registerTool(
    'get_doc',
    {
      description:
        'One spec or ADR in full, markdown body included, with its attachments (docIds, and docRefs: those by reference) and its importIssues (problems recorded when it was imported; fix them, then resolve_import_issue).',
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => reply(await api('GET', `/docs/${encodeURIComponent(id)}`)),
  )

  server.registerTool(
    'import_items',
    {
      description:
        'The IMPORTER queue of a project, without content: per repository, how many items are in each state and, per item, its key, kind, state, source path and who imported it outside the importer (importedBy). Filter by state (pending, applied, skipped…), kind or repository. Use it to plan a migration and to CHECK, after saving with importedFrom, that the item left the queue.',
      inputSchema: {
        projectId: z.string(),
        repository: z.string().optional(),
        state: z.string().optional().describe('pending, drafting, review, approved, rejected, skipped, applied, error or stale'),
        kind: z.string().optional().describe('skill, command, rule, spec, adr, knowledge, agent, trigger…'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, repository, state, kind }) => {
      const base = `/projects/${encodeURIComponent(projectId)}/import/jobs`
      const jobs = await api('GET', base)
      if (!jobs.ok) return reply(jobs)
      const summaries = ((jobs.result ?? []) as Array<{ id: string; repository: string; byState?: Record<string, number> }>).filter(
        (job) => !repository || job.repository === repository,
      )
      const out: Array<Record<string, unknown>> = []
      for (const summary of summaries) {
        const full = await api('GET', `${base}/${encodeURIComponent(summary.id)}`)
        if (!full.ok) return reply(full)
        const job = full.result as {
          scan?: { items?: Array<{ key: string; kind: string; sources?: Array<{ path: string }> }> }
          states?: Array<{ key: string; state: string; kind?: string; goneAt?: string; importedBy?: { kind: string; id: string; agentId?: string } }>
        }
        const states = new Map((job.states ?? []).map((entry) => [entry.key, entry]))
        const items = (job.scan?.items ?? [])
          .map((item) => {
            const status = states.get(item.key)
            const effective = status?.kind ?? item.kind
            return {
              key: item.key,
              kind: effective,
              state: status?.state ?? 'pending',
              path: item.sources?.[0]?.path,
              ...(status?.goneAt ? { gone: true } : {}),
              ...(status?.importedBy ? { importedBy: `${status.importedBy.agentId ?? 'api'} → ${status.importedBy.kind} ${status.importedBy.id}` } : {}),
            }
          })
          .filter((item) => (!state || item.state === state) && (!kind || item.kind === kind))
        out.push({
          repository: summary.repository,
          jobId: summary.id,
          byState: summary.byState,
          items: items.length,
          list: items.slice(0, 400),
          ...(items.length > 400 ? { truncated: 'narrow it with state or kind' } : {}),
        })
      }
      return text(out)
    },
  )

  server.registerTool(
    'catalog_history',
    {
      description:
        "Revision history of a catalog item (every save keeps a revision with its author). `list` = revisions, newest first, plus current; `show` = one in full; `diff` = line diff between two; `restore` = a NEW revision with an old one's content (nothing erased). Restore needs expectedRevision (refused if changed since) and the person's OK first; one that widens an agent's permissions is refused here: only the person accepts it on screen.",
      inputSchema: {
        action: z.enum(['list', 'show', 'diff', 'restore']),
        kind: z.enum(CATALOG_KINDS as unknown as [TCatalogKind, ...TCatalogKind[]]),
        id: z.string(),
        projectId: z.string().optional().describe('For a project mcp server'),
        revision: z.number().int().min(1).optional().describe('show, restore'),
        from: z.number().int().min(0).optional().describe('diff: older'),
        to: z.number().int().min(0).optional().describe('diff: newer; absent = current'),
        expectedRevision: z.number().int().min(0).optional().describe('restore: latest seen (from list)'),
        page: z.number().int().min(1).optional().describe('list: page'),
      },
    },
    async ({ action, kind, id, projectId, revision, from, to, expectedRevision, page }) => {
      const item = { kind, id, ...(projectId ? { project: projectId } : {}) }
      const refuse = (message: string) => ({ ...text({ status: 422, code: 'validation_error', message }), isError: true })
      if (action === 'list') return reply(await api('GET', '/catalog/history', { query: { ...item, ...(page ? { page: String(page) } : {}) } }))
      if (action === 'diff')
        return reply(
          await api('GET', '/catalog/history/diff', { query: { ...item, ...(from !== undefined ? { from: String(from) } : {}), to: to !== undefined ? String(to) : 'current' } }),
        )
      if (revision === undefined) return refuse(`revision is required for ${action}`)
      if (action === 'show') return reply(await api('GET', `/catalog/history/revisions/${revision}`, { query: item }))
      if (!access.write) return refuse('restore is disabled on this server (SELF_MCP_WRITE=0)')
      if (expectedRevision === undefined) return refuse('expectedRevision is required for restore: the latest revision from list')
      return reply(await api('POST', '/catalog/history/restore', { body: { ...item, revision, expectedRevision } }), savedEcho)
    },
  )

  server.registerTool(
    'get_initial_context',
    {
      description:
        "A project's initial context: the specs that go IN FULL into the system prompt of every conversation of it, next to the rules, in order (with estimated tokens). Unlisted specs stay in the index; agents read them with read_doc.",
      inputSchema: { projectId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => reply(await api('GET', `/projects/${encodeURIComponent(projectId)}/initial-context`)),
  )

  server.registerTool(
    'get_agent_initial_context',
    {
      description: "An agent's initial context: the specs it loads IN FULL on top of its project's, in order, with estimated tokens.",
      inputSchema: { agentId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId }) => reply(await api('GET', `/agents/${encodeURIComponent(agentId)}/initial-context`)),
  )

  server.registerTool(
    'list_resources',
    {
      description:
        "Skills and commands of one scope: without id, the INDEX (id, kind, description, attached docs, file and trigger counts, body size; never the body); with id, that one in full (body, files, triggers, importIssues). A skill is a way of doing something that an agent loads with use_resource when the subject comes up; a command is a ready request fired with /name args (body uses $ARGUMENTS). Both can carry specs/ADRs (docIds). Agents use all of their scope by default (global plus their project's) unless their Resources tab restricts. Absent projectId = the global ones.",
      inputSchema: {
        id: z.string().optional().describe('One in full; absent = the scope index'),
        projectId: z.string().optional(),
        kind: z.enum(['skill', 'command']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, projectId, kind }) => {
      if (id) return reply(await api('GET', `/resources/${encodeURIComponent(id)}`))
      // ⚖️ O índice, nunca os corpos: 55 skills inteiras passavam de 100 mil caracteres e estouravam a resposta.
      return reply(await api('GET', '/resources', { query: { project: projectId ?? 'global', kind } }), resourceIndex)
    },
  )

  server.registerTool(
    'get_protocol',
    {
      description:
        "How a skill, command, rule, spec, ADR or knowledge study must be built here: the core protocol (versioned, shipped with the gateway) plus the administrators addenda (global, then the project's). Follow both when creating or adjusting one.",
      inputSchema: { kind: z.enum(['skill', 'command', 'rule', 'spec', 'adr', 'knowledge']), projectId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ kind, projectId }) => reply(await api('GET', `/protocols/${kind}`, { query: { project: projectId } })),
  )

  server.registerTool(
    'get_agent_resources',
    {
      description: 'Skills and commands an agent may use: ids, or ["*"] = every global one plus its project\'s (default when unset), or [] = none.',
      inputSchema: { agentId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ agentId }) => reply(await api('GET', `/agents/${encodeURIComponent(agentId)}/resources`)),
  )

  if (!access.write) return

  server.registerTool(
    'save_project',
    {
      description:
        'Create a project, or change name/description of the one with the same id (the id cannot change). A project gets its own folder; its agents work there and only its members see them. Confirm with the person first.',
      inputSchema: { id: z.string().describe('2–32 lowercase letters, digits or hyphens'), name: z.string(), description: z.string().optional() },
    },
    async ({ id, ...fields }) => {
      const exists = ((await api('GET', '/projects')).result as Array<{ id: string }> | undefined)?.some((project) => project.id === id)
      return reply(exists ? await api('PUT', `/projects/${encodeURIComponent(id)}`, { body: fields }) : await api('POST', '/projects', { body: { id, ...fields } }))
    },
  )

  server.registerTool(
    'set_project_members',
    {
      description:
        'Replace the whole member list of a project (anyone not listed leaves). Roles: admin (manages the project) or member (talks to its agents). Always keeps at least one admin. Only projects you are a member of are visible, gateway administrators included. Confirm with the person first.',
      inputSchema: { projectId: z.string(), members: z.array(z.object({ userId: z.string(), role: z.enum(['admin', 'member']) })) },
    },
    async ({ projectId, members }) => reply(await api('PUT', `/projects/${encodeURIComponent(projectId)}/members`, { body: { members } })),
  )

  server.registerTool(
    'save_hook',
    {
      description:
        'Create a hook on an agent, or change the one with the same name (the name can\'t change). Runs as YOU, the person in this conversation. The key is NOT returned on purpose (it would be stored in the conversation). The person gets it on the screen: /agents/<agentId>, tab Hooks, "Trocar chave" generates a NEW key shown once (it replaces the one generated now; do not mention its last characters). verify: key (Authorization: Bearer / X-Hook-Key) or hmac (signature of the raw body, GitHub style). session: new (one conversation per call) or continuous (one conversation, calls queued).',
      inputSchema: {
        agentId: z.string(),
        name: z.string().describe('2–48 lowercase letters, digits or hyphens; end of the URL'),
        prompt: z.string().describe('What the agent does on the event; the event is appended'),
        enabled: z.boolean().optional(),
        verify: z.enum(['key', 'hmac']).optional(),
        signatureHeader: z.string().optional().describe('hmac: default X-Hub-Signature-256'),
        signaturePrefix: z.string().optional().describe('hmac: default sha256='),
        signatureEncoding: z.enum(['hex', 'base64']).optional(),
        requireTimestamp: z.boolean().optional().describe('hmac: reject without X-Timestamp (401); default false'),
        session: z.enum(['new', 'continuous']).optional(),
      },
    },
    async ({ agentId, name, ...fields }) => {
      const path = `/agents/${encodeURIComponent(agentId)}/hooks`
      const exists = ((await api('GET', path)).result as Array<{ name: string }> | undefined)?.some((hook) => hook.name === name)
      const saved = exists ? await api('PUT', `${path}/${encodeURIComponent(name)}`, { body: fields }) : await api('POST', path, { body: { name, ...fields } })
      // ⛔ A chave não entra na conversa (ficaria gravada nela): a pessoa a vê na tela, ao trocar.
      return reply(saved, (result) => {
        const { secret, ...hook } = result as { secret?: string } & Record<string, unknown>
        const { secretLast4: _last4, ...shown } = hook
        void _last4
        return { ...shown, ...(secret ? { key: `not shown here: open /agents/${agentId} → Hooks → "Trocar chave" to get a new key, shown once` } : {}) }
      })
    },
  )

  server.registerTool(
    'delete_hook',
    {
      description: 'Delete a hook and its key (the URL stops answering; conversations it opened stay). Confirm with the person first.',
      inputSchema: { agentId: z.string(), name: z.string() },
    },
    async ({ agentId, name }) => reply(await api('DELETE', `/agents/${encodeURIComponent(agentId)}/hooks/${encodeURIComponent(name)}`)),
  )

  server.registerTool(
    'save_schedule',
    {
      description:
        'Create a schedule on an agent, or change the one with the same name (the name can\'t change). Runs as YOU, the person in this conversation, and spends tokens unattended: confirm text, times and mode with the person first. cron: 5 fields (minute hour day month weekday, e.g. "0 8 * * 1-5" = weekdays 8:00); at least 5 minutes between runs. prompt: what the agent gets, as typed in the chat ("/command args" and "/skill request" work). session: new (one conversation per run) or continuous (same conversation; remembers previous runs). Pauses itself after 5 failures in a row.',
      inputSchema: {
        agentId: z.string(),
        name: z.string().describe('2–48 lowercase letters, digits or hyphens'),
        cron: z.string(),
        timezone: z.string().optional().describe('IANA; default America/Sao_Paulo'),
        prompt: z.string(),
        session: z.enum(['new', 'continuous']).optional(),
        projectId: z.string().nullable().optional().describe('Global agent only: the project its conversations run in'),
        enabled: z.boolean().optional(),
      },
    },
    async ({ agentId, name, ...fields }) => {
      const path = `/agents/${encodeURIComponent(agentId)}/schedules`
      const exists = ((await api('GET', path)).result as Array<{ name: string }> | undefined)?.some((schedule) => schedule.name === name)
      return reply(exists ? await api('PUT', `${path}/${encodeURIComponent(name)}`, { body: fields }) : await api('POST', path, { body: { name, ...fields } }))
    },
  )

  server.registerTool(
    'delete_schedule',
    {
      description: 'Delete a schedule and its run history (conversations it opened stay). Confirm with the person first.',
      inputSchema: { agentId: z.string(), name: z.string() },
    },
    async ({ agentId, name }) => reply(await api('DELETE', `/agents/${encodeURIComponent(agentId)}/schedules/${encodeURIComponent(name)}`)),
  )

  system.registerTool(
    'install_package',
    {
      description:
        'Install a package into the persistent server tools folder (survives restarts; no root): from conda-forge by default, or npm with `source: "npm"` (then `version` is required and EXACT, e.g. 2.14.1; install scripts do not run). Its commands work at once in every agent Bash, run_bash and local MCP (the folder is on the gateway PATH). One install at a time: a busy error = wait and retry. Confirm with the person before installing.',
      inputSchema: {
        name: z.string().describe('Exact name from search_packages (npm: may be @scope/name)'),
        version: z.string().optional().describe('conda: e.g. 2.45 or 2.*, absent = newest; npm: exact, required'),
        source: z.enum(['conda', 'npm']).optional(),
      },
    },
    async ({ name, version, source }) => reply(await api('POST', '/packages', { body: { name, ...(version ? { version } : {}), ...(source ? { source } : {}) } })),
  )

  system.registerTool(
    'remove_package',
    {
      description: 'Uninstall a package from the server tools folder; agents and local MCPs calling its commands stop finding them. Confirm with the person before removing.',
      inputSchema: { name: z.string(), source: z.enum(['conda', 'npm']).optional() },
    },
    async ({ name, source }) => reply(await api('DELETE', `/packages/${encodeURIComponent(name)}`, { query: { ...(source ? { source } : {}) } })),
  )

  system.registerTool(
    'set_model_enabled',
    {
      description: 'Enable or disable a model in a provider catalog (agents can only offer enabled models).',
      inputSchema: { providerId: z.string(), modelId: z.string(), enabled: z.boolean() },
    },
    async ({ providerId, modelId, enabled }) => reply(await api('PUT', `/providers/${encodeURIComponent(providerId)}/models`, { body: { modelId, enabled } })),
  )

  system.registerTool(
    'set_model_price',
    {
      description:
        "Set a model's price in a provider catalog, USD per 1M tokens (manual price: syncs never overwrite). One call per provider + exact modelId as list_models returns it: never merge providers or versions, never a marketing name. Source: only the official pricing page of the model MAKER (Anthropic, OpenAI, Google); a subscription/reseller provider (claude-sub, codex, antigravity, openrouter) takes the maker API price of the same model. News, blogs, aggregators do not count: without the official page, report the row as unverified and do not set it. Show the person the table (provider, modelId, current, new, official URL), then call this yourself after they confirm (works in a project conversation too); never hand the table to the person to type.",
      inputSchema: {
        providerId: z.string(),
        modelId: z.string(),
        input: z.number().min(0).max(10000).describe('USD per 1M input tokens'),
        output: z.number().min(0).max(10000).describe('USD per 1M output tokens'),
        cacheRead: z.number().min(0).max(10000).optional().describe('USD per 1M cache-read tokens; only if the official page lists it'),
        cacheWrite: z.number().min(0).max(10000).optional().describe('USD per 1M cache-write tokens; only if the official page lists it'),
      },
    },
    async ({ providerId, modelId, ...price }) => reply(await api('PUT', `/providers/${encodeURIComponent(providerId)}/models`, { body: { modelId, price } })),
  )

  server.registerTool(
    'save_model_group',
    {
      description:
        'Create or replace ONE model group by id (the others stay): ordered `steps` (provider + model, both enabled and the provider running; in a project, also released to it), `switchOn` (failures that move to the next step; absent = quota, rate_limit, model), `cooldownMinutes`. No `projectId`: a GATEWAY group (gateway administrators). With `projectId`: a group of that PROJECT (its administrators); the same id as a gateway group overrides it there. Send every field (omitted ones fall back to defaults). All problems come back at once.',
      inputSchema: {
        projectId: z.string().trim().min(1).optional().describe('Absent = gateway group.'),
        id: z.string().trim().regex(MODEL_GROUP_ID, '2–48 lowercase letters, digits or hyphens'),
        name: z.string().trim().min(1).max(MODEL_GROUP_BOUNDS.name),
        description: z.string().trim().max(MODEL_GROUP_BOUNDS.description).optional(),
        steps: z
          .array(z.object({ provider: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(200) }))
          .min(1)
          .max(MODEL_GROUP_BOUNDS.steps),
        switchOn: z.array(z.enum(SWITCHABLE_FAILURES as [TProviderFailure, ...TProviderFailure[]])).optional(),
        cooldownMinutes: z.number().int().min(MODEL_GROUP_BOUNDS.cooldownMinutes.min).max(MODEL_GROUP_BOUNDS.cooldownMinutes.max).optional(),
      },
    },
    async ({ projectId, ...group }) => {
      const replace = (groups: Array<{ id: string }>) => {
        const list = groups.slice()
        const at = list.findIndex((item) => item.id === group.id)
        if (at >= 0) list[at] = group
        else list.push(group)
        return list
      }
      if (projectId) {
        // ⚖️ Lê e regrava a lista inteira pela rota da tela (mesmas travas); o padrão do projeto vai junto, senão a rota o limparia.
        const own = await projectGroups(api, projectId)
        if (!own.ok) return reply(own.reply)
        return reply(await putProjectGroups(api, projectId, replace(own.groups), own.defaultModelGroup), (result) => ({
          projectId,
          saved: group.id,
          modelGroups: (result as { groups?: unknown[] }).groups ?? [],
        }))
      }
      if (!access.gateway) return gatewayOnly()
      // ⚖️ Lê, troca só esta e grava a lista pelo PUT /settings: a validação da tela vale (passo ativo, provider que roda).
      const current = await api('GET', '/settings')
      if (!current.ok) return reply(current)
      return reply(await api('PUT', '/settings', { body: { modelGroups: replace((current.result as { modelGroups?: Array<{ id: string }> }).modelGroups ?? []) } }), (result) => ({
        saved: group.id,
        modelGroups: (result as { modelGroups?: unknown[] }).modelGroups ?? [],
      }))
    },
  )

  server.registerTool(
    'delete_model_group',
    {
      description:
        'Delete one model group by id. No `projectId`: a GATEWAY group (gateway administrators); with it: a group of that PROJECT (its administrators). Refused while an agent uses it or it is the default group.',
      inputSchema: { projectId: z.string().trim().min(1).optional().describe('Absent = gateway group.'), id: z.string().trim().min(1) },
      annotations: { destructiveHint: true },
    },
    async ({ projectId, id }) => {
      const unknown = () => ({ ...text({ status: 404, code: 'not_found', message: `unknown model group: ${id}` }), isError: true })
      if (projectId) {
        const own = await projectGroups(api, projectId)
        if (!own.ok) return reply(own.reply)
        if (!own.groups.some((item) => item.id === id)) return unknown()
        if (own.defaultModelGroup === id)
          return {
            ...text({ status: 422, code: 'validation_error', message: `${id} is the default group of the project: change it first (set_default_model_group)` }),
            isError: true,
          }
        return reply(
          await putProjectGroups(
            api,
            projectId,
            own.groups.filter((item) => item.id !== id),
            own.defaultModelGroup,
          ),
          (result) => ({ projectId, deleted: id, modelGroups: (result as { groups?: unknown[] }).groups ?? [] }),
        )
      }
      if (!access.gateway) return gatewayOnly()
      const current = await api('GET', '/settings')
      if (!current.ok) return reply(current)
      const groups = (current.result as { modelGroups?: Array<{ id: string }> }).modelGroups ?? []
      if (!groups.some((item) => item.id === id)) return unknown()
      return reply(await api('PUT', '/settings', { body: { modelGroups: groups.filter((item) => item.id !== id) } }), (result) => ({
        deleted: id,
        modelGroups: (result as { modelGroups?: unknown[] }).modelGroups ?? [],
      }))
    },
  )

  server.registerTool(
    'set_default_model_group',
    {
      description:
        "Set the DEFAULT model group: the one of every agent that points to none. No `projectId`: the gateway default (gateway administrators); `groupId` = a gateway group, or `none`/empty/null = no default (a failing model ends the turn). With `projectId`: that PROJECT's default (its administrators), which wins over the gateway one; `groupId` = a project or gateway group, `none` = no switching in the project, empty/null = back to the gateway default.",
      inputSchema: {
        projectId: z.string().trim().min(1).optional().describe('Absent = gateway default.'),
        groupId: z.string().trim().max(48).nullable().describe('Group id, `none`, or empty/null.'),
      },
    },
    async ({ projectId, groupId }) => {
      const wanted = groupId || undefined
      if (projectId) {
        const own = await projectGroups(api, projectId)
        if (!own.ok) return reply(own.reply)
        return reply(await putProjectGroups(api, projectId, own.groups, wanted), (result) => ({
          projectId,
          defaultModelGroup: (result as { defaultModelGroup?: string }).defaultModelGroup ?? null,
        }))
      }
      if (!access.gateway) return gatewayOnly()
      return reply(await api('PUT', '/settings', { body: { defaultModelGroup: wanted === NO_MODEL_GROUP ? null : (wanted ?? null) } }), (result) => ({
        defaultModelGroup: (result as { defaultModelGroup?: string }).defaultModelGroup ?? null,
      }))
    },
  )

  server.registerTool(
    'set_default_model',
    {
      description:
        "Set the DEFAULT MODEL: last resort when an agent has no model that runs (none of its own, no group step). No `projectId`: the gateway default (gateway administrators). With it: that PROJECT's default (its administrators), which wins over the gateway one. In a CONNECTED project (read-only copy of another gateway) models and groups are of THIS machine: the agent uses its group configured here, else the default group, else this default model; with none, its conversations do not open. `provider` + `model` = an enabled model of an enabled provider; both null = no default.",
      inputSchema: {
        projectId: z.string().trim().min(1).optional().describe('Absent = gateway default.'),
        provider: z.string().trim().min(1).max(100).nullable().describe('Provider id; null clears.'),
        model: z.string().trim().min(1).max(200).nullable().describe('Model id; null clears.'),
      },
    },
    async ({ projectId, provider, model }) => {
      if (!!provider !== !!model) return { ...text({ status: 422, code: 'validation_error', message: 'send provider and model together (or both null)' }), isError: true }
      const defaultModel = provider && model ? { provider, model } : null
      if (projectId) {
        const own = await projectGroups(api, projectId)
        if (!own.ok) return reply(own.reply)
        return reply(
          await api('PUT', `/projects/${encodeURIComponent(projectId)}/model-groups`, {
            body: { groups: own.groups, defaultModelGroup: own.defaultModelGroup ?? null, defaultModel },
          }),
          (result) => ({ projectId, defaultModel: (result as { defaultModel?: unknown }).defaultModel ?? null }),
        )
      }
      if (!access.gateway) return gatewayOnly()
      return reply(await api('PUT', '/settings', { body: { defaultModel } }), (result) => ({ defaultModel: (result as { defaultModel?: unknown }).defaultModel ?? null }))
    },
  )

  server.registerTool(
    'save_agent',
    {
      description:
        "Create an agent, or replace the one with the same id: send every field (omitted adminOnly, sandbox, network fall back to defaults: open to everyone, read-only, no network). All problems come back at once, by field. Omitted projectId keeps an existing agent's project (only explicit null makes it global); from a project conversation a new agent is born in that project. ⛔ Called by an agent, it never widens access: tools, delegation, permissions, exposure (adminOnly/role), sandbox/network, env, model group beyond what the agent has stay PENDING until an administrator confirms on the screen (the result says what and where; never say granted before), the rest applies now. A new agent starts with no tools, admin-only, read-only sandbox.",
      inputSchema: { ...agentShape, importedFrom },
    },
    async ({ importedFrom: source, ...agent }) => {
      // ⚖️ Pessoa: o MCP grava o que a tela grava, e quem decide o alcance do agente é o admin. AGENTE: o que amplia acesso vira
      // pedido pendente (ver `SelfMcp.Guard`, `saveAgentWithoutWidening`) e o agente novo nasce no projeto da conversa.
      const found = await api('GET', `/agents/${encodeURIComponent(agent.id)}`)
      // ⛔ `projectId` OMITIDO mantém o projeto do agente que existe (o PUT o tornaria global); só `null` explícito o torna global.
      const kept = (found.result as { projectId?: string } | undefined)?.projectId
      const body = found.ok && agent.projectId === undefined && kept ? { ...agent, projectId: kept } : agent
      const saved = found.ok ? await api('PUT', `/agents/${encodeURIComponent(agent.id)}`, { body }) : await api('POST', '/agents', { body })
      const done = await withImported(api, saved, source, (result) => ({
        kind: 'agent',
        id: agent.id,
        ...(typeof result.projectId === 'string' ? { projectId: result.projectId } : {}),
      }))
      // ⛔ O aviso vem PRIMEIRO: pendente ≠ liberado.
      const notice = saved.ok ? (saved.result as { notice?: unknown } | undefined)?.notice : undefined
      return typeof notice === 'string' ? { ...done, content: [{ type: 'text' as const, text: notice }, ...done.content] } : done
    },
  )

  server.registerTool(
    'save_permission_rules',
    {
      description:
        "Add/remove permission rules of a target `{ scope: 'agent' | 'project', id }`. WHERE: a rule for SEVERAL agents of a project goes ONCE in the project (scope 'project': the layer below every agent), never per agent; a rule for ONE agent goes in that agent. Exception: a CONNECTED project's own rules come from its origin (409 project_read_only) — ask per agent; kept on this machine only, the origin never changes. Restrictions (add deny, remove allow) apply now. Widenings (add allow, remove deny) stay PENDING until an administrator confirms on the screen (account menu → Notificações); you cannot approve. Tell the person what is pending and where (the result says); never say access was granted before. On their decision a gateway notice arrives in the asking conversation: do not poll; if none came, list_permission_rules shows what is pending.",
      inputSchema: {
        ...permissionTarget,
        add: z.array(permissionRuleShape).optional(),
        remove: z.array(permissionRuleShape).optional().describe('Must match existing rules.'),
        reason: z.string().describe('Why; shown to whoever confirms.'),
      },
    },
    async ({ scope, id, ...change }) => pendingReply(await api('POST', `${targetPath(scope, id)}/permission-rules`, { body: change })),
  )

  server.registerTool(
    'request_secret',
    {
      description:
        'Ask a person for the VALUE of a variable, by NAME, for an agent, skill or command: an administrator types it on the screen (account menu → Notificações). SECRET (token, password, key — the default): you never send or see the value; it goes to the vault and is masked. NOT SECRET (chat or group id, URL, host, account or user name, region): pass `text: true` — typed in the open, it becomes a regular variable (`env`) of the agent/skill/command. Already know a non-secret value? Do not ask: set it with patch_agent `env` (or save_resource). Tell the person what you asked and where; until approved the variable does not exist.',
      inputSchema: {
        scope: z.enum(['agent', 'skill', 'command']),
        scopeId: z.string().describe('The agent id, or the skill/command id.'),
        project: z
          .string()
          .optional()
          .describe('Skill/command SHARED from another project: your own project id (each project fills its own values; secrets are never shared). Absent = the owner project.'),
        name: z.string().describe('UPPERCASE_WITH_UNDERSCORES, e.g. GITLAB_TOKEN.'),
        description: z.string().optional().describe('What it is (shown with it).'),
        reason: z.string().describe('Why; shown to whoever fills it.'),
        text: z.boolean().optional().describe('true = NOT a secret (chat id, URL, account name): typed in the open, saved as a regular variable. Absent = secret.'),
      },
    },
    async (body) => reply(await api('POST', '/secret-requests', { body })),
  )

  server.registerTool(
    'patch_agent',
    {
      description: `Change only some fields of an agent (fields and rules of save_agent; null removes). ⛔ LIST FIELDS ONLY AS A CHANGE: \`allowedTools\` and \`modes\` go as \`{ "add": [...], "remove": [...] }\`, never whole (400 delta_required, current list of THIS machine in details.current). The difference is computed against the agent stored on the gateway that writes. At most ${AGENT_DELTA_LIMIT} entries per call (add + remove): above, 409 too_many_changes with details.changes (what would leave/enter) — do it in parts, confirm with the person between them. \`dryRun: true\` returns { added, removed, applied, pending } and writes nothing: use before removing. Removing applies now; what widens access (tools, delegation, permissions, exposure, sandbox…) stays PENDING until an administrator confirms on the screen (account menu → Notificações). Tell the person what is pending and where (the result says); never say granted before. On their decision a gateway notice arrives in the asking conversation: do not poll; if none came, list_permission_rules shows what is pending. An agent of a CONNECTED project (get_agent shows \`originAllowedTools\`, \`effectiveAllowedTools\`; a plain patch answers 409 project_read_only) is read-only here: send only \`{ "localLayer": { "allowedTools"?: { "add"?, "remove"? }, "disabledTools"?: { "add"?, "remove"? }, "providers"?: [...] | null } }\`, compared with effectiveAllowedTools (what runs HERE). Adding to allowedTools (or removing from disabledTools) ASKS to turn on, on THIS machine only, a tool, MCP (\`mcp:<id>/*\`) or delegation (\`agent:<id>\`): each entry is a PENDING request. Removing from allowedTools (or adding to disabledTools) turns it off now. \`providers\` changes the models used here now (\`null\` = the origin's). Never changes the origin. Its permission rules: save_permission_rules with the agent as target. Sandbox, exposure and other fields change at the origin.`,
      inputSchema: {
        agentId: z.string(),
        patch: z
          .record(z.string(), z.unknown())
          .describe(
            'Field → value; list fields as a change: { "allowedTools": { "add": ["cap:web.fetch"], "remove": ["mcp:jira/*"] } }. Connected project: only { "localLayer": … }.',
          ),
        reason: z.string().describe('Why; shown to whoever confirms.'),
        dryRun: z.boolean().optional().describe('Simulate only; returns { added, removed, applied, pending }.'),
      },
    },
    async ({ agentId, patch, reason, dryRun }) => {
      if ('localLayer' in patch) return adjustLocalLayer(api, agentId, patch, reason, dryRun === true)
      const answer = await api('PATCH', `/agents/${encodeURIComponent(agentId)}`, { body: { patch, reason, ...(dryRun ? { dryRun: true } : {}) } })
      return dryRun ? reply(answer) : pendingReply(answer)
    },
  )

  server.registerTool(
    'save_rule',
    {
      description:
        'Create an environment rule (no id: goes to the end of its scope as the next Rule N), or change one (with id). Applies to conversations started from now on. Confirm the text with the person before saving.',
      inputSchema: {
        id: z.string().optional().describe('From list_rules; absent = new'),
        projectId: z.string().nullable().optional().describe('null = global (every project); new rule: absent = global'),
        title: z.string().optional(),
        body: z.string().optional().describe('The rule, imperative and short'),
        enabled: z.boolean().optional(),
        tags: z.array(z.string()).optional().describe(TAGS_HELP),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Fixed variables { NAME: value } (plain text, never a secret): go to the agent terminal once loaded in a conversation. Secrets: a person sets them on the screen. Absent on update = keep, {} removes all',
          ),
        importedFrom,
      },
    },
    async ({ id, importedFrom: source, ...rule }) =>
      withImported(api, id ? await api('PUT', `/rules/${encodeURIComponent(id)}`, { body: rule }) : await api('POST', '/rules', { body: rule }), source, (result) => ({
        kind: 'rule',
        id: String(result.id ?? id ?? ''),
        ...(typeof result.projectId === 'string' ? { projectId: result.projectId } : {}),
      })),
  )

  server.registerTool(
    'move_rule',
    {
      description:
        'Move an environment rule one position up or down within its scope (swaps with its neighbour; at the end it stays). Returns the scope in the new order. One step per call. Confirm the new order with the person first.',
      inputSchema: { id: z.string().describe('From list_rules'), direction: z.enum(['up', 'down']) },
    },
    async ({ id, direction }) => reply(await api('POST', `/rules/${encodeURIComponent(id)}/move`, { body: { direction } })),
  )

  server.registerTool(
    'delete_rule',
    { description: 'Delete an environment rule; the others of its scope are renumbered. Confirm with the person first.', inputSchema: { id: z.string() } },
    async ({ id }) => reply(await api('DELETE', `/rules/${encodeURIComponent(id)}`)),
  )

  server.registerTool(
    'save_doc',
    {
      description:
        "Create or replace a spec, ADR or knowledge study (markdown). id: slug (2–64 lowercase letters, digits or hyphens) that agents pass to read_doc; summary: the one line in the conversation index. An ADR's status goes in `status` (not in the text); a decision that replaces others lists them in `supersedes`. A relation to another document is an attachment, never a path in the text: docIds = attached documents (global or of the same project; a global document attaches only global ones), which go along in full when this one is read; docRefs = which of them go by reference (id, title, size; read_doc only if needed). Absent on update = keep. Confirm with the person before saving.",
      inputSchema: {
        id: z.string(),
        kind: z.enum(['spec', 'adr', 'knowledge']),
        projectId: z.string().nullable().optional().describe('null or absent on a new one = global'),
        title: z.string().optional().describe('Required on new; absent on update = keep'),
        summary: z.string().optional().describe('Required on new; absent on update = keep'),
        body: z.string().optional().describe('Markdown. Required on new; absent on update = keep'),
        docIds: z.array(z.string()).optional().describe('Attached documents, in order'),
        docRefs: z.array(z.string()).optional().describe('Which of docIds go by reference'),
        tags: z.array(z.string()).optional().describe(TAGS_HELP),
        status: z
          .enum(['proposed', 'accepted', 'superseded', 'archived'])
          .optional()
          .describe(
            'Absent on new = accepted; on update = keep. Superseded and archived leave the conversation index and initial context (search_docs and read_doc still find them, marked)',
          ),
        supersedes: z
          .array(z.string())
          .optional()
          .describe('Documents this one replaces (same kind and scope): each is marked superseded, and read_doc of them points here. Absent on update = keep; [] removes all'),
        importedFrom,
      },
    },
    async ({ id, importedFrom: source, ...doc }) => {
      const exists = (await api('GET', `/docs/${encodeURIComponent(id)}`)).ok
      const saved = exists ? await api('PUT', `/docs/${encodeURIComponent(id)}`, { body: doc }) : await api('POST', '/docs', { body: { id, ...doc } })
      return withImported(api, saved, source, (result) => ({
        kind: String(result.kind ?? doc.kind),
        id,
        ...(typeof result.projectId === 'string' ? { projectId: result.projectId } : {}),
      }))
    },
  )

  server.registerTool(
    'set_initial_context',
    {
      description:
        "Replace a project's initial context: the specs (only specs; global or of the project) loaded IN FULL into every new conversation, in this order. Send the whole list; empty = none. It weighs on every conversation: mention the total tokens. Confirm with the person first.",
      inputSchema: { projectId: z.string(), docIds: z.array(z.string()).describe('Spec ids from list_docs, in order') },
    },
    async ({ projectId, docIds }) => reply(await api('PUT', `/projects/${encodeURIComponent(projectId)}/initial-context`, { body: { docIds } })),
  )

  server.registerTool(
    'set_agent_initial_context',
    {
      description:
        "Replace an agent's initial context: the specs (only specs) loaded IN FULL in every new conversation, on top of its project's, in this order. A project agent may use global specs and its project's; a global agent only global ones. Send the whole list; empty = none. Mention the total tokens and confirm with the person first.",
      inputSchema: { agentId: z.string(), docIds: z.array(z.string()).describe('Spec ids from list_docs, in order') },
    },
    async ({ agentId, docIds }) => reply(await api('PUT', `/agents/${encodeURIComponent(agentId)}/initial-context`, { body: { docIds } })),
  )

  server.registerTool(
    'attach_resource_files',
    {
      description:
        'Bring files (scripts, templates, data) INTO a skill, command or agent: the GATEWAY copies them on the server from a folder of the project (e.g. `repositories/logiccus/.agents/skills/business-bank-efi/scripts`); you only point the path, never read or write the content. They land in the resource folder (`projects/<project>/skills/<id>/…`, `…/commands/<id>/…`, `…/agents/<id>/…`), READ-ONLY for agents: use_resource lists them with the absolute path; run them from there, cite them in the body by relative path (`scripts/balance.mjs`). Left out, with the reason: node_modules, .git, .env*, .credentials, private keys, binaries, files over 1 MB, any file where the secret mask finds a secret (secrets are secret variables: request_secret, never files). Adds to the current list (same path replaces); `remove` drops paths or folders. Recorded in the catalog history. Confirm with the person first.',
      inputSchema: {
        scope: z.enum(['resource', 'agent']).describe('resource = skill or command'),
        id: z.string().describe('The skill/command id, or the agent id.'),
        from: z.string().describe('File or folder, relative to the PROJECT folder.'),
        to: z.string().optional().describe('Destination inside the resource, e.g. scripts (default: root).'),
        remove: z.array(z.string()).optional().describe('Paths or folders to drop.'),
        projectId: z.string().optional().describe('GLOBAL resource only: the project whose folder holds `from`.'),
      },
    },
    async ({ scope, id, ...body }) => reply(await api('POST', `/${scope === 'agent' ? 'agents' : 'resources'}/${encodeURIComponent(id)}/files/import`, { body })),
  )

  server.registerTool(
    'save_resource',
    {
      description:
        'Create or replace a skill or a command. id: slug (2–48 lowercase letters, digits or hyphens) — the skill name in the index, the /name of the command. description: the one line the agent reads to know when to use it. A command body goes to the agent; $ARGUMENTS takes what the person typed after /name. docIds: specs/ADRs that go along in full (global or of the same project); docRefs: which go by reference (id, title, size; read_doc only if needed) — use for large docs. triggers: the procedure of ONE situation inside the skill or command (never a separate skill): the loaded resource lists only id and when; the agent loads the body with use_resource (kind trigger, id <resource>/<trigger>) when it happens. Absent on update = keep. By default every agent of its scope uses it (unless its Resources tab restricts). Confirm with the person first.',
      inputSchema: {
        id: z.string(),
        kind: z.enum(['skill', 'command']),
        projectId: z.string().nullable().optional().describe('null or absent on a new one = global'),
        description: z.string().optional().describe('Required on new; absent on update = keep'),
        body: z.string().optional().describe('Skill: markdown. Command: the request, with $ARGUMENTS. Required on new; absent on update = keep'),
        docIds: z.array(z.string()).optional(),
        docRefs: z.array(z.string()).optional().describe('Which of docIds go by reference'),
        triggers: z
          .array(z.object({ id: z.string().describe('Slug, unique in the resource'), when: z.string().describe('One line: the firing situation'), body: z.string() }))
          .optional()
          .describe('Absent on update = keep; [] removes all'),
        tags: z.array(z.string()).optional().describe(TAGS_HELP),
        importedFrom,
      },
    },
    async ({ id, kind, importedFrom: source, ...resource }) => {
      const exists = (await api('GET', `/resources/${encodeURIComponent(id)}`)).ok
      const saved = exists ? await api('PUT', `/resources/${encodeURIComponent(id)}`, { body: resource }) : await api('POST', '/resources', { body: { id, kind, ...resource } })
      return withImported(api, saved, source, (result) => ({
        kind: String(result.kind ?? kind),
        id,
        ...(typeof result.projectId === 'string' ? { projectId: result.projectId } : {}),
      }))
    },
  )

  server.registerTool(
    'delete_resource',
    { description: 'Delete a skill or a command; agents lose it at once. Confirm with the person first.', inputSchema: { id: z.string() } },
    async ({ id }) => reply(await api('DELETE', `/resources/${encodeURIComponent(id)}`)),
  )

  server.registerTool(
    'share_agent',
    {
      description:
        'Share an agent with other projects, whose members then TALK to it (the owner keeps editing; the conversation runs in the receiving project; secrets stay out, each project sets its own). Replaces the WHOLE list of projects; [] stops sharing. The person must administer the owner project and each project added. Not available to an agent conversation. Confirm with the person first.',
      inputSchema: { id: z.string().describe('From list_agents'), projects: z.array(z.string()).describe('Project ids; the full list, [] = none') },
    },
    async ({ id, projects }) => reply(await api('PUT', `/agents/${encodeURIComponent(id)}/shares`, { body: { projects } })),
  )

  server.registerTool(
    'share_resource',
    {
      description:
        'Share a skill or command with other projects, which use it read-only (the owner keeps editing; secrets stay out, each project sets its own). Replaces the WHOLE list of projects; [] stops sharing. The person must administer the owner project and each project added. Not available to an agent conversation. Confirm with the person first.',
      inputSchema: { id: z.string().describe('From list_resources'), projects: z.array(z.string()).describe('Project ids; the full list, [] = none') },
    },
    async ({ id, projects }) => reply(await api('PUT', `/resources/${encodeURIComponent(id)}/shares`, { body: { projects } })),
  )

  server.registerTool(
    'set_agent_resources',
    {
      description: `Change which skills and commands an agent may use, ONLY as a change: \`skills\` and \`commands\` go as \`{ "add": [...], "remove": [...] }\` (ids; "*" = every global one plus its project's). A whole list answers 400 delta_required with the current lists in details.current. The difference is computed against this gateway; at most ${AGENT_DELTA_LIMIT} entries per call (add + remove): above, 409 too_many_changes with the difference — do it in parts. While the agent has "*", removing one id is refused: a person picks the list on the screen. \`dryRun: true\` returns { added, removed } and writes nothing. Applies to conversations started from now on. Confirm with the person first.`,
      inputSchema: {
        agentId: z.string(),
        skills: listDeltaShape.optional(),
        commands: listDeltaShape.optional(),
        dryRun: z.boolean().optional().describe('Simulate only; returns { added, removed }.'),
      },
    },
    async ({ agentId, dryRun, ...asked }) => changeAgentResources(api, agentId, asked, dryRun === true),
  )

  server.registerTool(
    'resolve_import_issue',
    {
      description:
        'Mark an import issue as resolved: it leaves the importIssues of the doc (spec, ADR, knowledge), skill, command or agent. Fix the cause first (attach the right document, adjust the text, release the skill). A PENDING issue (link-pending, skill-missing, command-missing, delegate-missing, mcp-missing) would return by itself when a later import writes the target: resolving DISCARDS it, and what it held back (the link, the agent rule) is forgotten — confirm with the person first. `target` picks one issue; absent = every issue with that code. Recorded in the catalog history.',
      inputSchema: {
        kind: z.enum(['doc', 'resource', 'agent']).describe('doc = spec, ADR, knowledge; resource = skill, command'),
        id: z.string(),
        code: z.string().describe('Issue code, e.g. link-pending, skill-missing'),
        target: z.string().optional(),
      },
    },
    async ({ kind, id, code, target }) => {
      const base = kind === 'agent' ? '/agents' : kind === 'resource' ? '/resources' : '/docs'
      return reply(await api('POST', `${base}/${encodeURIComponent(id)}/import-issues/resolve`, { body: { code, ...(target ? { target } : {}) } }), savedEcho)
    },
  )

  server.registerTool(
    'share_doc',
    {
      description:
        'Share a spec or knowledge study with other projects, which read it (the owner keeps editing). ADRs are not shared. Replaces the WHOLE list of projects; [] stops sharing. The person must administer the owner project and each project added. Not available to an agent conversation. Confirm with the person first.',
      inputSchema: { id: z.string().describe('From list_docs'), projects: z.array(z.string()).describe('Project ids; the full list, [] = none') },
    },
    async ({ id, projects }) => reply(await api('PUT', `/docs/${encodeURIComponent(id)}/shares`, { body: { projects } })),
  )

  server.registerTool(
    'delete_doc',
    { description: 'Delete a spec or ADR: it leaves the index of new conversations. Confirm with the person first.', inputSchema: { id: z.string() } },
    async ({ id }) => reply(await api('DELETE', `/docs/${encodeURIComponent(id)}`)),
  )
}

/**
 * `POST /v1/mcp` — o gateway como servidor MCP (Streamable HTTP), para Claude Code, Claude Desktop ou outro agente.
 *
 * ⚖️ SEM ESTADO: cada requisição monta o servidor e o transporte e os descarta. As ferramentas dependem de
 * quem chama (admin ou não), e o estado das conversas já mora no gateway; sessão MCP só duplicaria.
 */
export async function handleSelfMcp(req: Request, res: Response): Promise<void> {
  try {
    await serve(req, res)
  } catch (error: unknown) {
    console.error('[self-mcp] Error:', error instanceof Error ? error.message : String(error))
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })
  }
}

/** O que a API responde a quem NÃO administra: só isto quer dizer "não". */
const NOT_ADMIN = new Set([401, 403, 404])
/** As esperas antes de perguntar de novo quando a API falhou. */
const ADMIN_RETRY_MS: readonly number[] = [250, 1_000]

/**
 * Quem chama administra o gateway, ou algum projeto?
 *
 * ⛔ FALHA NÃO É "NÃO". Antes, qualquer resposta que não fosse 200 contava como "não administra", e as ferramentas de admin
 * sumiam da lista sem erro nenhum; o CLI guarda a lista pelo turno inteiro. Em 27/12, na .4, com a API lenta, o administrador
 * do Logiccus ficou sem `get_agent` e `list_providers` ("connected but does not offer this tool") e parou. Agora a falha é
 * perguntada de novo e, se persistir, a conexão responde ERRO: o cliente sabe que falhou, em vez de achar que não tem acesso.
 */
export async function administers(caller: TSelfApi, waits: readonly number[] = ADMIN_RETRY_MS): Promise<{ gateway: boolean; admin: boolean }> {
  const ask = async (path: string): Promise<ISelfReply> => {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await caller('GET', path).catch((error: unknown): ISelfReply => ({ ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }))
      if (answer.ok || NOT_ADMIN.has(answer.status)) return answer
      const wait = waits[attempt]
      if (wait === undefined) throw new Error(`GET ${path} failed (${answer.status}); the tool list was not served`)
      await sleep(wait)
    }
  }
  if ((await ask('/settings')).ok) return { gateway: true, admin: true }
  const projects = ((await ask('/projects')).result as Array<{ role?: string }> | undefined) ?? []
  return { gateway: false, admin: projects.some((project) => project.role === 'admin') }
}

async function serve(req: Request, res: Response): Promise<void> {
  const caller = callerApi(req)
  // A mesma regra da tela: só quem administra o gateway lê `/settings`; quem administra só projetos tem `role: 'admin'` na
  // lista deles. ⚠️ É só a VISIBILIDADE das ferramentas: cada uma passa pela rota, com a credencial de quem chama.
  const { gateway, admin } = await administers(caller)
  // ⛔ Um AGENTE (concessão do turno ou cabeçalhos de identidade) escreve só no projeto da conversa dele (ver `SelfMcp.Guard`).
  const scope = agentScopeOf(req, res, gateway)
  const api = scope ? scopedWrites(caller, scope) : caller
  const server = new McpServer({ name: 'agents-gateway', version: '1.0.0' })
  // ⚖️ Escrita LIGADA para admin por padrão (o Atlas precisa dela); `SELF_MCP_WRITE=0` desliga. A API, por
  // baixo, continua só deixando admin escrever.
  const agentId = req.headers[IDENTITY_HEADERS.agent]
  // ⚖️ EM FLUXO SÓ A CHAMADA QUE ESPERA TURNO, e só para cliente que aceita SSE: o resto segue em JSON, como sempre.
  const streaming = streamsTurn(req)
  registerTools(server, api, {
    admin,
    gateway,
    write: process.env.SELF_MCP_WRITE !== '0',
    streaming,
    edition: gatewayEdition(),
    ...(typeof agentId === 'string' && agentId.trim() ? { agentId: agentId.trim() } : {}),
  })

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !streaming })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
}

/** A requisição é a chamada de uma ferramenta que espera turno, de um cliente que aceita SSE. */
export function streamsTurn(req: Pick<Request, 'headers' | 'body'>): boolean {
  if (!/\btext\/event-stream\b/.test(String(req.headers.accept ?? ''))) return false
  const body = req.body as { method?: unknown; params?: { name?: unknown } } | undefined
  return !Array.isArray(body) && body?.method === 'tools/call' && typeof body.params?.name === 'string' && TURN_TOOLS.has(body.params.name)
}

/** No modo sem estado não há stream nem sessão para abrir ou encerrar. */
export function rejectSelfMcp(_req: Request, res: Response): void {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP server is stateless; use POST.' }, id: null })
}
