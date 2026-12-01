import {
  ATLAS_ADMIN_AGENT_LINE,
  ATLAS_ADMIN_BUILDERS_RULE,
  ATLAS_ADMIN_LITE_PROMPT,
  ATLAS_ADMIN_PERMISSIONS,
  ATLAS_ADMIN_PROMPT,
  ATLAS_AGENTS,
  ATLAS_ALL_GATEWAY_TOOLS,
  ATLAS_IMPORT_LINE,
  ATLAS_INSTALL_REFERENCE,
  ATLAS_PERMISSIONS,
  ATLAS_SCHEDULES_SECTION,
  ATLAS_AGENT_LINE,
  ATLAS_BUILDERS_SECTION,
  ATLAS_KNOWLEDGE_LINE,
  ATLAS_LITE_PROMPT,
  ATLAS_MIGRATION_SECTION,
  ATLAS_TRIGGERS,
  BUILDER_DELEGATIONS,
  ATLAS_PRICES_STEPS,
  ATLAS_PRICES_TRIGGER_STEPS,
  LEGACY_ATLAS_ADMIN_LITE_PROMPT,
  LEGACY_ATLAS_ADMIN_PROMPT,
  LEGACY_ATLAS_BUILDERS_RULE,
  LEGACY_ATLAS_TALK_LINE,
  LEGACY_ATLAS_TRIGGER_SECTIONS,
  RETIRED_ATLAS_AGENT_TOOL,
  RETIRED_ATLAS_TOOLS,
} from './Agent.Seed'
import { PT_ATLAS_ADMIN_LITE_PROMPT, PT_ATLAS_ADMIN_PROMPT, PT_ATLAS_LITE_PROMPT, PT_ATLAS_PROMPT, PT_ATLAS_SOUL, PT_ATLAS_TRIGGERS } from './Agent.Seed.Legacy.Pt'
import { IAgent, IAgentTrigger } from './models/Agent.Model'
import { UPDATE_TODOS_TOOL } from './models/ConversationTodo.Model'
import { hasWatch, RETIRED_ALLOWED_TOOLS, toCapabilities } from './Capability.Catalog'
import { EProvider } from './enums/EProvider.Enum'
import { gatewayEdition, TEdition } from './Edition.Policy'
import { IAgentRepository } from './ports/AgentRepository.Port'

/** A nativa que saiu do catálogo (a lista de tarefas agora é do gateway). */
export const RETIRED_TODO_NATIVE = 'sdk:TodoWrite'

/** Uma mudança que o gateway aplica UMA VEZ num agente que já está no banco (ver `migrateOnce`). */
export interface IAgentMigration {
  key: string
  /** Os agentes da semente que ela toca; `'*'` = todos os que existem no banco quando o gateway sobe. */
  agentIds: readonly string[] | '*'
  /**
   * `'gateway'` (com `agentIds: '*'`): UMA VEZ POR BANCO, não por agente (ver `migrateAllOnce`). É a de quem LIGA algo
   * em todos: o agente criado depois fica como quem o criou deixou, em vez de ganhar de volta no boot seguinte.
   */
  once?: 'gateway'
  change: (agent: IAgent) => IAgent | undefined
}

/** O que o boot faz com as migrações (ver `makeAgents`): cada uma, uma vez, nos agentes que ela toca. */
export function applyAgentMigrations(repository: IAgentRepository, by = 'seed', migrations: readonly IAgentMigration[] = AGENT_MIGRATIONS): void {
  for (const migration of migrations) {
    if (migration.once === 'gateway') repository.migrateAllOnce(migration.key, migration.change, by)
    else
      for (const id of migration.agentIds === '*' ? repository.list().map((agent) => agent.id) : migration.agentIds) repository.migrateOnce(migration.key, id, migration.change, by)
  }
}

/** O prompt sem a linha de conversar com outro agente (ver `LEGACY_ATLAS_TALK_LINE`), onde ela ainda está idêntica. */
export function withoutAtlasTalkLine(prompt: string): string {
  if (!prompt.includes(LEGACY_ATLAS_TALK_LINE)) return prompt
  return prompt.split(`\n${LEGACY_ATLAS_TALK_LINE}`).join('').split(LEGACY_ATLAS_TALK_LINE).join('').trim()
}

const hasTrigger = (agent: IAgent, id: string) => (agent.triggers ?? []).some((trigger) => trigger.id === id)

/**
 * 🕰️ Os prompts em PORTUGUÊS da semente de ANTES dos triggers, remontados a partir da fotografia (`Agent.Seed.Legacy.Pt`): quem
 * ainda os tem passa pela `atlas-triggers` e cai no prompt PT de hoje, que a `atlas-english` leva ao inglês.
 */
const PT_HOST_LEGACY = PT_ATLAS_ADMIN_LITE_PROMPT.slice(PT_ATLAS_ADMIN_LITE_PROMPT.indexOf('## Sistema operacional'))
const PT_INSTALL_BODY = PT_ATLAS_TRIGGERS.find((trigger) => trigger.id === 'install-missing-tool')!.body
const PT_LEGACY_ADMIN_PROMPT = `${PT_ATLAS_PROMPT}\n\n${PT_HOST_LEGACY}\n\n## Instalar o que falta\n${PT_INSTALL_BODY}`
const PT_LEGACY_ADMIN_LITE_PROMPT = `${PT_ATLAS_LITE_PROMPT}\n\n${PT_HOST_LEGACY}`
/** O corpo de preços da semente mais antiga, em português (a seção do prompt PT que virou trigger). */
const PT_PRICES_STEPS = PT_ATLAS_PROMPT.slice(
  PT_ATLAS_PROMPT.indexOf('## Atualizar os preços dos modelos\n') + '## Atualizar os preços dos modelos\n'.length,
  PT_ATLAS_PROMPT.indexOf('\n\n## Hooks'),
)

/**
 * O prompt do Atlas Admin depois que as seções viraram trigger. O da semente de antes, intacto, vira o de hoje. O que
 * quem administra mexeu perde só as seções que AINDA são idênticas às de antes (a editada fica, é dele) e ganha no fim
 * a linha do importador (menos na lite, que não o tem).
 */
export function atlasTriggersPrompt(prompt: string, edition: TEdition = gatewayEdition()): string {
  if (prompt === PT_LEGACY_ADMIN_PROMPT) return PT_ATLAS_ADMIN_PROMPT
  if (prompt === PT_LEGACY_ADMIN_LITE_PROMPT) return PT_ATLAS_ADMIN_LITE_PROMPT
  if (prompt === LEGACY_ATLAS_ADMIN_PROMPT) return ATLAS_ADMIN_PROMPT
  if (prompt === LEGACY_ATLAS_ADMIN_LITE_PROMPT) return ATLAS_ADMIN_LITE_PROMPT
  let next = prompt
  for (const section of LEGACY_ATLAS_TRIGGER_SECTIONS) next = next.split(section).join('')
  // Sem a seção de instalar, a frase que apontava para ela aponta para o trigger.
  if (edition !== 'lite' && !next.includes('## Install what is missing') && !next.includes('## Instalar o que falta'))
    next = next.replace(ATLAS_INSTALL_REFERENCE.legacy, ATLAS_INSTALL_REFERENCE.current)
  next = next.replace(ATLAS_AGENT_LINE, ATLAS_ADMIN_AGENT_LINE).replace(LEGACY_ATLAS_BUILDERS_RULE, ATLAS_ADMIN_BUILDERS_RULE)
  if (next !== prompt) next = next.replace(/\n{3,}/g, '\n\n').trimEnd()
  return edition === 'lite' || next.includes('migrate-environment') ? next : `${next.trimEnd()}\n\n${ATLAS_IMPORT_LINE}`
}

/**
 * 🌐 A semente do Atlas passou a ser escrita em inglês (`atlas-english`). Troca SÓ o que ainda é idêntico à fotografia em português
 * (`Agent.Seed.Legacy.Pt`): a alma, o prompt (da PRO e da lite) e cada trigger (o "quando" e o corpo juntos). O que quem administra
 * editou fica como está.
 */
export function atlasEnglish(agent: IAgent): IAgent | undefined {
  const [atlas, admin] = ATLAS_AGENTS
  const prompts: Record<string, Array<[string, string]>> = {
    [atlas.id]: [
      [PT_ATLAS_PROMPT, atlas.systemPrompt],
      [PT_ATLAS_LITE_PROMPT, ATLAS_LITE_PROMPT],
    ],
    [admin.id]: [
      [PT_ATLAS_ADMIN_PROMPT, admin.systemPrompt],
      [PT_ATLAS_ADMIN_LITE_PROMPT, ATLAS_ADMIN_LITE_PROMPT],
    ],
  }
  const systemPrompt = prompts[agent.id]?.find(([portuguese]) => portuguese === agent.systemPrompt)?.[1] ?? agent.systemPrompt
  const soul = agent.soul === PT_ATLAS_SOUL ? atlas.soul : agent.soul
  const triggers = agent.triggers?.map((trigger) => {
    const portuguese = PT_ATLAS_TRIGGERS.find((candidate) => candidate.id === trigger.id)
    const english = ATLAS_TRIGGERS.find((candidate) => candidate.id === trigger.id)
    if (!portuguese || !english) return trigger
    // Trigger editado (o "quando" ou o corpo diferem da fotografia) não se toca.
    return trigger.when === portuguese.when && trigger.body === portuguese.body ? { ...trigger, when: english.when, body: english.body } : trigger
  })
  const same = systemPrompt === agent.systemPrompt && soul === agent.soul && (triggers ?? []).every((trigger, index) => trigger === agent.triggers?.[index])
  return same ? undefined : { ...agent, systemPrompt, soul, ...(triggers ? { triggers } : {}) }
}

/**
 * ⚖️ A SEMENTE SÓ ACRESCENTA (`seedOnce`): tirar uma ferramenta ou mudar o modo de trabalhar de um agente que já existe
 * pede uma migração explícita, nomeada e única. O resto do agente (modelos, alma, o prompt que quem administra
 * escreveu) fica como está.
 */
export const AGENT_MIGRATIONS: readonly IAgentMigration[] = [
  {
    // O Atlas deixou de gravar conteúdo: delega ao construtor do tipo, que segue o protocolo do core.
    key: 'atlas-builders',
    agentIds: ['atlas', 'atlas-admin'],
    change: (agent) => {
      const tools = agent.allowedTools.filter((tool) => !RETIRED_ATLAS_TOOLS.includes(tool))
      const allowedTools = [...tools, ...BUILDER_DELEGATIONS.filter((tool) => !tools.includes(tool))]
      // A seção vai no fim do prompt de quem já existe, para ele saber o que fazer com as ferramentas novas.
      const systemPrompt = agent.systemPrompt.includes('builder-skill') ? agent.systemPrompt : `${agent.systemPrompt.trimEnd()}\n\n${ATLAS_BUILDERS_SECTION}`
      const same = systemPrompt === agent.systemPrompt && allowedTools.length === agent.allowedTools.length && allowedTools.every((tool) => agent.allowedTools.includes(tool))
      return same ? undefined : { ...agent, allowedTools, systemPrompt }
    },
  },
  {
    // O construtor de conhecimento chegou depois: o Atlas que já tinha a seção dos construtores aprende a delegar a ele.
    // (A delegação `agent:builder-knowledge` chega pela semente.)
    key: 'atlas-knowledge',
    agentIds: ['atlas', 'atlas-admin'],
    change: (agent) => (agent.systemPrompt.includes('builder-knowledge') ? undefined : { ...agent, systemPrompt: `${agent.systemPrompt.trimEnd()}\n${ATLAS_KNOWLEDGE_LINE}` }),
  },
  {
    // O construtor de agentes: o Atlas deixa de gravar agente (perde o save_agent) e delega criar e ajustar a ele.
    key: 'atlas-agent-builder',
    agentIds: ['atlas', 'atlas-admin'],
    change: (agent) => {
      const allowedTools = agent.allowedTools.filter((tool) => tool !== RETIRED_ATLAS_AGENT_TOOL)
      const systemPrompt = agent.systemPrompt.includes('builder-agent') ? agent.systemPrompt : `${agent.systemPrompt.trimEnd()}\n\n## Agents\n${ATLAS_AGENT_LINE}`
      return allowedTools.length === agent.allowedTools.length && systemPrompt === agent.systemPrompt ? undefined : { ...agent, allowedTools, systemPrompt }
    },
  },
  {
    // Os agendamentos: o Atlas que já existe aprende a cuidar deles (as ferramentas chegam pela semente).
    key: 'atlas-schedules',
    agentIds: ['atlas', 'atlas-admin'],
    // Quem já tem o trigger `create-schedule` (o Atlas Admin de hoje) sabe por ele: a seção não volta ao prompt.
    change: (agent) =>
      agent.systemPrompt.includes('save_schedule') || hasTrigger(agent, 'create-schedule')
        ? undefined
        : { ...agent, systemPrompt: `${agent.systemPrompt.trimEnd()}\n\n## Agendamentos\n${ATLAS_SCHEDULES_SECTION}` },
  },
  {
    // Migrar um ambiente: o Atlas que já existe aprende o fluxo (as ferramentas, `import_items`, chegam pela semente).
    key: 'atlas-migration',
    agentIds: ['atlas', 'atlas-admin'],
    // Idem com o trigger `migrate-environment`.
    change: (agent) =>
      agent.systemPrompt.includes('## Migrating an environment to the gateway') ||
      agent.systemPrompt.includes('## Migrar um ambiente para o gateway') ||
      hasTrigger(agent, 'migrate-environment')
        ? undefined
        : { ...agent, systemPrompt: `${agent.systemPrompt.trimEnd()}\n\n${ATLAS_MIGRATION_SECTION}` },
  },
  {
    // ⚖️ O QUE O ATLAS ADMIN SABE FAZER saiu do prompt e virou TRIGGER (migrar, preços, hooks, agendamentos, instalar):
    // o que já existe ganha os cinco (id que ele já tem não é sobrescrito) e perde as seções que ainda são as da semente.
    // "Todas as ferramentas" do gateway chega pela semente; aqui só saem as listadas uma a uma, que ela já cobre.
    // O Atlas dos usuários (aposentado) fica como está.
    key: 'atlas-triggers',
    agentIds: ['atlas-admin'],
    change: (agent) => {
      const triggers = [...(agent.triggers ?? []), ...ATLAS_TRIGGERS.filter((trigger) => !hasTrigger(agent, trigger.id))]
      const systemPrompt = atlasTriggersPrompt(agent.systemPrompt)
      const allowedTools = agent.allowedTools.includes(ATLAS_ALL_GATEWAY_TOOLS)
        ? agent.allowedTools.filter((tool) => tool === ATLAS_ALL_GATEWAY_TOOLS || !tool.startsWith('mcp:gateway/'))
        : agent.allowedTools
      const same = triggers.length === (agent.triggers ?? []).length && systemPrompt === agent.systemPrompt && allowedTools.length === agent.allowedTools.length
      return same ? undefined : { ...agent, triggers, systemPrompt, allowedTools }
    },
  },
  {
    // A lista de tarefas passou a ser do gateway: quem tinha a nativa do Claude (`sdk:TodoWrite`) ganha a `update_todos`.
    key: 'todos-native',
    agentIds: '*',
    change: (agent) => {
      if (!agent.allowedTools.includes(RETIRED_TODO_NATIVE)) return undefined
      const tools = agent.allowedTools.filter((tool) => tool !== RETIRED_TODO_NATIVE)
      return { ...agent, allowedTools: tools.includes(UPDATE_TODOS_TOOL) ? tools : [...tools, UPDATE_TODOS_TOOL] }
    },
  },
  {
    // As PERMISSÕES chegaram com "sem regra = negar": o Atlas que já existe ganha as regras de que precisa para gerir o
    // gateway (as ferramentas dele e a delegação aos construtores). Quem já tem regras fica como está.
    key: 'permissions-atlas',
    agentIds: ['atlas', 'atlas-admin'],
    change: (agent) => (agent.permissions?.length ? undefined : { ...agent, permissions: agent.id === 'atlas-admin' ? ATLAS_ADMIN_PERMISSIONS : ATLAS_PERMISSIONS }),
  },
  {
    // Os CLIs por assinatura passaram a rodar com o sandbox fixo: o Codex sempre só leitura e sem terminal (o terminal e
    // os arquivos são os do gateway, por MCP); o Gemini sempre com `--sandbox`. O nível e a rede escolhidos saem.
    key: 'cli-fixed-sandbox',
    agentIds: '*',
    change: (agent) => {
      const fixed = (provider: string) => provider === EProvider.CODEX || provider === EProvider.ANTIGRAVITY
      if (!agent.providers.some((target) => fixed(target.provider) && (target.sandbox !== undefined || target.network !== undefined))) return undefined
      const providers = agent.providers.map((target) => {
        if (!fixed(target.provider)) return target
        const { sandbox: _sandbox, network: _network, ...rest } = target
        return rest
      })
      return { ...agent, providers }
    },
  },
  {
    // As CAPACIDADES: os ids de antes (`run_bash`, `sdk:Read`, `search_web`…) viram `cap:`. O Bash nativo do Claude vira o
    // Terminal do gateway (o `run_bash`, com a trava); o resto roda como antes, decidido no turno.
    key: 'capabilities',
    agentIds: '*',
    change: (agent) => {
      const allowedTools = toCapabilities(agent.allowedTools)
      return allowedTools.length === agent.allowedTools.length && allowedTools.every((tool, index) => tool === agent.allowedTools[index]) ? undefined : { ...agent, allowedTools }
    },
  },
  {
    // A linha "conversar com outro agente (start_conversation, send_message)" citava ferramentas que agente nenhum
    // recebe: sai do Atlas Admin que a ganhou (pela semente ou pela `atlas-triggers`), onde o texto ainda é idêntico.
    key: 'atlas-talk-line',
    agentIds: ['atlas-admin'],
    change: (agent) => {
      const systemPrompt = withoutAtlasTalkLine(agent.systemPrompt)
      return systemPrompt === agent.systemPrompt ? undefined : { ...agent, systemPrompt }
    },
  },
  {
    // 💲 O trigger de preços reescrito (uma linha por modelId, só página oficial, a conversa grava): troca onde o corpo
    // ainda é o da semente de antes; o editado por quem administra fica.
    key: 'prices-trigger-v2',
    agentIds: ['atlas-admin'],
    change: (agent) => {
      const isOld = (trigger: IAgentTrigger) => trigger.id === 'update-model-prices' && (trigger.body === ATLAS_PRICES_STEPS || trigger.body === PT_PRICES_STEPS)
      if (!(agent.triggers ?? []).some(isOld)) return undefined
      const triggers = (agent.triggers ?? []).map((trigger) => (isOld(trigger) ? { ...trigger, body: ATLAS_PRICES_TRIGGER_STEPS } : trigger))
      return { ...agent, triggers }
    },
  },
  {
    // As VIGIAS (`watch_start`, `wake_me`): todo agente que conversa com gente ganha a capacidade, uma vez. Subagente
    // não: a conversa de delegação recusa vigia. Depois, quem administra desliga onde quiser (por isso `once: 'gateway'`).
    key: 'watch-capability',
    agentIds: '*',
    once: 'gateway',
    change: (agent) => (agent.role === 'subagent' || hasWatch(agent.allowedTools) ? undefined : { ...agent, allowedTools: [...agent.allowedTools, 'cap:watch'] }),
  },
  {
    // A ferramenta `agent_trigger` (e a capacidade "Editar triggers") saiu: os triggers se editam pela tela e pelo MCP do gateway.
    key: 'retire-agent-trigger',
    agentIds: '*',
    change: (agent) => {
      const allowedTools = agent.allowedTools.filter((tool) => !RETIRED_ALLOWED_TOOLS.includes(tool))
      const permissions = agent.permissions?.filter((rule) => (rule.category as string) !== 'trigger')
      const same = allowedTools.length === agent.allowedTools.length && permissions?.length === agent.permissions?.length
      return same ? undefined : { ...agent, allowedTools, ...(permissions ? { permissions } : {}) }
    },
  },
  {
    // O alias `conversation_panel` saiu (o nome é `board`): troca onde o `board` ainda não está; onde está, só tira o antigo.
    key: 'board-alias',
    agentIds: '*',
    change: (agent) => {
      if (!agent.allowedTools.includes('conversation_panel')) return undefined
      const rest = agent.allowedTools.filter((tool) => tool !== 'conversation_panel')
      return { ...agent, allowedTools: rest.includes('board') ? rest : [...rest, 'board'] }
    },
  },
  {
    // 🌐 O texto que o gateway escreve para o modelo passou a ser inglês: a alma, o prompt e os triggers do Atlas e do Atlas
    // Admin trocam SÓ onde ainda são idênticos aos de antes, em português (ver `atlasEnglish`). O editado fica.
    key: 'atlas-english',
    agentIds: ['atlas', 'atlas-admin'],
    change: atlasEnglish,
  },
]
