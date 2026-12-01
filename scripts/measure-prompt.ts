/**
 * 📏 Mede o que o GATEWAY escreve no system prompt (sem o soul/prompt de quem criou o agente), em caracteres e tokens estimados
 * (≈ 4 caracteres por token, ver `Token.Estimate`), para três agentes: um típico, o Atlas Admin e um construtor.
 * Uso: `npx tsx scripts/measure-prompt.ts` (sai uma tabela em Markdown).
 */
import { ambientSection, type IAmbient } from '@domain/Ambient.Policy'
import { AGENT_SEED } from '@domain/Agent.Seed'
import { builderAgent, builderAgentId } from '@domain/Builder.Agents'
import { EProvider } from '@domain/enums/EProvider.Enum'
import { estimateTokens } from '@domain/Token.Estimate'
import { composeSystemPrompt } from '@infra/adapters/support/Prompt.Helper'
import { GuidanceService } from '@application/Guidance.Service'
import { SqliteGuidanceRepository } from '@infra/persistence/Sqlite.GuidanceRepository'

const ATLAS_ADMIN = AGENT_SEED[0]!
const guidance = new GuidanceService(new SqliteGuidanceRepository(':memory:'), (id) => id === 'xpto')
guidance.createRule({ title: 'Commits', body: 'Mensagem curta, no imperativo.' }, 'root')
guidance.createRule({ title: 'Segredos', body: 'Nunca grave segredo no repositório.', projectId: 'xpto' }, 'root')
guidance.createDoc({ id: 'api-spec', kind: 'spec', title: 'API', summary: 'Contrato da API', body: '# API\ntexto' }, 'root')
guidance.createResource({ id: 'deploy', kind: 'skill', description: 'Como publicar', body: 'passos' }, 'root')
guidance.createResource({ id: 'relatorio', kind: 'command', description: 'Gera o relatório', body: 'faça' }, 'root')

const typical: IAmbient = {
  agentId: 'maya',
  project: { id: 'xpto', name: 'XPTO', own: true },
  repository: { name: 'api', worktree: 'feat-x', branch: 'feat/x', main: '/repos/api' },
  directory: '/work/xpto/api-feat-x',
  files: { dir: '/agents/maya', write: true },
  terminal: true,
  talk: true,
  watch: true,
  panel: true,
  secrets: { agent: ['API_KEY'], project: ['DB_URL'], resources: [{ kind: 'skill', id: 'deploy', names: ['TOKEN'] }] },
}

type TCase = { name: string; soul: string; prompt: string; ambient: IAmbient; agentId: string }
const target = { provider: EProvider.CLAUDE, models: ['m'] }
const builder = builderAgent('skill', target)
const cases: TCase[] = [
  { name: '(a) typical agent (terminal, files, board, talk, watch)', soul: 'S', prompt: 'P', ambient: typical, agentId: 'maya' },
  { name: '(b) Atlas Admin', soul: ATLAS_ADMIN.soul ?? '', prompt: ATLAS_ADMIN.systemPrompt, ambient: { agentId: ATLAS_ADMIN.id, project: { id: 'xpto', name: 'XPTO', own: false }, directory: '/work/xpto', terminal: false, talk: true, panel: true }, agentId: ATLAS_ADMIN.id },
  { name: '(c) builder (skill-builder)', soul: builder.soul ?? '', prompt: builder.systemPrompt, ambient: { agentId: builderAgentId('skill'), project: { id: 'xpto', name: 'XPTO', own: false }, directory: '/work/xpto' }, agentId: builderAgentId('skill') },
]

const rows: string[] = ['| Agent | chars | tokens |', '|---|---:|---:|']
for (const item of cases) {
  const environment = guidance.environmentFor('xpto', item.agentId)
  const text = composeSystemPrompt(
    { ...ATLAS_ADMIN, soul: item.soul, systemPrompt: item.prompt },
    { agentId: item.agentId, ambient: item.ambient, ...(environment ? { environment } : {}), language: 'pt-BR' } as never,
  )
  void ambientSection
  rows.push(`| ${item.name} | ${text.length} | ${estimateTokens(text)} |`)
}
console.log(rows.join('\n'))
