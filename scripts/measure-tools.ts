/**
 * 📏 Mede a definição de CADA ferramenta como o provider a recebe (nome + descrição + esquema, `toolTokens`): as locais dos
 * agentes e as do MCP do gateway, e o total de três agentes (típico, Atlas Admin, construtor de skill).
 * Uso: `CONVERSATIONS_DB=:memory: npx tsx scripts/measure-tools.ts [saida.json]` — com o arquivo, grava o JSON (para comparar).
 */
import { writeFileSync } from 'node:fs'
import { z } from 'zod'
import { AGENT_SEED } from '@domain/Agent.Seed'
import { builderAgent } from '@domain/Builder.Agents'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { LEDGER_TOOLS } from '@domain/models/Ledger.Model'
import { toolTokens } from '@domain/Token.Estimate'
import { makeTools } from '@composition/factories/Tools.Factory'
import { registerTools } from '@infra/http/SelfMcp.Controller'

type TShape = { name: string; description?: string; inputSchema?: unknown }
const local = new Map<string, TShape>()
const gateway = new Map<string, TShape>()

const catalog = makeTools().catalog
const names = [...catalog.localNames(), ...LEDGER_TOOLS, 'propose_draft', 'list_repository_files', 'read_repository_file']
for (const tool of catalog.localFor([...names, 'agent:atlas-admin'])) local.set(tool.name, tool)

const fake = {
  registerTool(name: string, config: { description?: string; inputSchema?: Record<string, z.ZodType> }) {
    gateway.set(name, { name, description: config.description, inputSchema: config.inputSchema ? z.toJSONSchema(z.object(config.inputSchema), { unrepresentable: 'any' }) : {} })
    return {} as never
  },
}
registerTools(fake as never, (async () => ({ status: 200, result: {} })) as never, { admin: true, gateway: true, write: true })

const size = (tool: TShape) => toolTokens(tool)
const sum = (tools: Iterable<TShape>) => [...tools].reduce((total, tool) => total + size(tool), 0)

const atlas = AGENT_SEED[0]!
const builder = builderAgent('skill', { provider: EProvider.CLAUDE, models: ['m'] })
const pick = (source: Map<string, TShape>, list: string[]) => list.flatMap((name) => (source.has(name) ? [source.get(name)!] : []))
const gatewayOf = (agent: { allowedTools: string[] }) => agent.allowedTools.filter((tool) => tool.startsWith('mcp:gateway/')).map((tool) => tool.slice('mcp:gateway/'.length))
const localOf = (agent: { allowedTools: string[] }) => agent.allowedTools.filter((tool) => local.has(tool))

const typical = ['run_bash', 'bash_start', 'bash_logs', 'bash_stop', 'bash_list', 'read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'board', 'plan', 'update_todos', 'deliver_file', 'notify', 'watch_start', 'wake_me', 'watch_list', 'watch_stop', ...LEDGER_TOOLS]
const talk = local.has('talk') ? [local.get('talk')!] : []
const totals = {
  typical: sum([...pick(local, typical), ...talk]),
  atlasAdmin: sum([...pick(local, ['search_web', 'update_todos', 'watch_start', 'wake_me', 'watch_list', 'watch_stop', 'run_bash', 'read_file', 'list_files', 'search_files', 'write_file', 'edit_file', ...LEDGER_TOOLS]), ...gateway.values(), ...talk]),
  builder: sum([...pick(local, [...localOf(builder), ...LEDGER_TOOLS]), ...pick(gateway, gatewayOf(builder))]),
}
const out = {
  local: Object.fromEntries([...local].map(([name, tool]) => [name, size(tool)])),
  gateway: Object.fromEntries([...gateway].map(([name, tool]) => [name, size(tool)])),
  totals: { ...totals, allLocal: sum(local.values()), allGateway: sum(gateway.values()) },
}
void atlas
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(out, null, 1))
const top = (rec: Record<string, number>, n: number) => Object.entries(rec).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, tokens]) => `${name}=${tokens}`).join(' ')
console.log('totals', JSON.stringify(out.totals))
console.log('top local:', top(out.local, 16))
console.log('top gateway:', top(out.gateway, 16))
