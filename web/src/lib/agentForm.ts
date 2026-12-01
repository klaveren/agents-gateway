import type { IProtocolInfo, IProviderStatus, TMode } from './types'

/** Só o que a poda precisa de uma ferramenta nativa. */
export interface INativeRef {
  id: string
  protocol: string
}

/** O catálogo de um provider chegou: ficam os modelos que ele oferece; sem nenhum, o primeiro ativado vira o padrão. */
export function pruneModels(current: readonly string[], offered: readonly string[]): string[] {
  const kept = current.filter((model) => offered.includes(model))
  return kept.length ? kept : offered.slice(0, 1)
}

/**
 * ⚠️ As nativas `sdk:` são da família do protocolo (claude-sub usa as do claude). Saiu um provider: as de
 * uma família que nenhum provider restante tem saem, senão o servidor recusa o salvamento. Sem as famílias
 * (protocolos não carregados), nada muda.
 */
export function pruneNatives(allowed: readonly string[], natives: readonly INativeRef[], families: readonly string[] | undefined): string[] {
  if (!families) return [...allowed]
  return allowed.filter((entry) => !entry.startsWith('sdk:') || natives.some((tool) => tool.id === entry && families.includes(tool.protocol)))
}

/** As lanes que ALGUM dos protocolos roda (assinatura só a agent). Sem protocolo conhecido, as duas. */
export function unionLanes(infos: ReadonlyArray<Pick<IProtocolInfo, 'lanes'> | undefined>): TMode[] {
  const known = infos.filter((info): info is Pick<IProtocolInfo, 'lanes'> => !!info)
  if (!known.length) return ['chat', 'agent']
  return (['chat', 'agent'] as TMode[]).filter((mode) => known.some((info) => info.lanes.includes(mode)))
}

/** Os níveis de raciocínio de todos os protocolos, sem repetir, na ordem em que aparecem. */
export function unionLevels(infos: ReadonlyArray<Pick<IProtocolInfo, 'reasoningLevels'> | undefined>): string[] {
  return [...new Set(infos.flatMap((info) => info?.reasoningLevels ?? []))]
}

/** As lanes de partida de um protocolo: as que ele aceita; assinatura, só `agent`. */
export function defaultLanes(info: Pick<IProtocolInfo, 'lanes' | 'subscription'> | undefined): TMode[] {
  if (!info) return ['chat', 'agent']
  if (info.subscription) return ['agent']
  return info.lanes.length ? [...info.lanes] : ['agent']
}

/** Quem pode ser o provider de um agente novo: ligado e com chave (ou assinatura). */
export function isUsableProvider(provider: Pick<IProviderStatus, 'enabled' | 'subscription' | 'credential'>, protocol?: Pick<IProtocolInfo, 'subscription'>): boolean {
  return provider.enabled && (provider.credential.configured || !!provider.subscription || !!protocol?.subscription)
}

/** O que a tela oferece hoje; `undefined` = ainda não carregou (então nada é órfão). */
export interface IOffered {
  /** Ids `sdk:…` das nativas do protocolo atual. */
  natives?: ReadonlySet<string>
  /** Ids dos outros agentes (`agent:<id>`, sem o prefixo). */
  agents?: ReadonlySet<string>
  /** Decide se uma entrada `mcp:…` está disponível. */
  mcp?: (entry: string) => boolean
}

/**
 * As entradas `sdk:`, `agent:` e `mcp:` de `allowedTools` que nenhuma lista oferecida cobre. Elas não têm
 * checkbox na tela, mas o servidor recusa o salvamento por causa delas: a tela as mostra para tirar.
 */
export function findOrphans(allowed: readonly string[], offered: IOffered): string[] {
  return allowed.filter((entry) => {
    if (entry.startsWith('sdk:')) return !!offered.natives && !offered.natives.has(entry)
    // 🌉 `agent:<projeto>/<agente>` é de outro projeto: o servidor confere (a lista daqui não o conhece).
    if (entry.startsWith('agent:')) return !entry.includes('/') && !!offered.agents && !offered.agents.has(entry.slice(6))
    if (entry.startsWith('mcp:')) return !!offered.mcp && !offered.mcp(entry)
    return false
  })
}

/** O resumo de um 422 perto do Salvar: todos os campos, também os que não têm input na tela. */
export function summarizeIssues(issues: Record<string, string[]>, labels: Record<string, string>): string {
  return Object.entries(issues)
    .map(([field, messages]) => {
      const text = messages.join('; ')
      return field && field !== '_' ? `${labels[field] ?? field} (${text})` : text
    })
    .join(' · ')
}

/** Uma variável de ambiente do agente na tela: a linha do par nome/valor. */
export interface IEnvRow {
  name: string
  value: string
}

/** As variáveis gravadas viram linhas, na ordem em que vieram. */
export function envRows(env: Readonly<Record<string, string>> | undefined): IEnvRow[] {
  return Object.entries(env ?? {}).map(([name, value]) => ({ name, value }))
}

/**
 * As linhas viram o que vai ao servidor: sem as de nome vazio, com o nome aparado. Nenhuma = `null` (apaga todas).
 * ⚠️ Nome repetido não vai: o segundo apagaria o primeiro em silêncio — a tela o mostra (`envDuplicates`).
 */
export function envRecord(rows: readonly IEnvRow[]): Record<string, string> | null {
  const entries = rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value] as const)
  return entries.length ? Object.fromEntries(entries) : null
}

/** Os nomes que aparecem mais de uma vez. */
export function envDuplicates(rows: readonly IEnvRow[]): string[] {
  const names = rows.map((row) => row.name.trim()).filter(Boolean)
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
}

/**
 * ⛔ Os MCPs que um agente deste projeto pode escolher (`null`/ausente = agente global): os globais e os do projeto dele —
 * nunca os de outro projeto, e o agente global só os globais. A mesma regra do servidor (`mcpServesProject`).
 */
export function mcpServersFor<T extends { projectId?: string }>(servers: readonly T[], projectId: string | null | undefined): T[] {
  return servers.filter((server) => !server.projectId || server.projectId === projectId)
}

/**
 * ⛔ As ferramentas de conversa do MCP do próprio gateway são de pessoa, nunca de agente: o servidor não as entrega a agente
 * nenhum (`PEOPLE_ONLY_GATEWAY_TOOLS`), e oferecê-las aqui fazia o admin achar que ligava. Agente fala com agente pelo
 * `talk` local, que a guia Delegação libera.
 */
export const PEOPLE_ONLY_GATEWAY_TOOLS: readonly string[] = ['talk', 'start_conversation', 'send_message', 'get_turn']
export const SELF_MCP_SERVER_ID = 'gateway'

/** O que a tela do agente oferece de um servidor MCP: do gateway, sem as de conversa. */
export function agentFacingTools<T extends { name: string }>(serverId: string, tools: readonly T[]): T[] {
  return serverId === SELF_MCP_SERVER_ID ? tools.filter((tool) => !PEOPLE_ONLY_GATEWAY_TOOLS.includes(tool.name)) : [...tools]
}

/**
 * O agente aberto pelo endereço (um link, o histórico) pode ser de OUTRO projeto: devolve o projeto dele quando a tela
 * deve trocar para lá. O global e o compartilhado com o projeto atual (já está na lista dele) ficam onde estão; projeto
 * que quem abriu não vê, também.
 */
export function homeProjectOf(
  agent: { id: string; projectId?: string | null },
  here: { current?: string; projects: readonly string[]; listed: readonly string[] },
): string | undefined {
  const home = agent.projectId
  if (!home || home === here.current || here.listed.includes(agent.id)) return undefined
  return here.projects.includes(home) ? home : undefined
}
