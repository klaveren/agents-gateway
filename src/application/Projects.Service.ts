import { ignoreIssues, normalizeIgnore } from '@domain/Import.Ignore'
import { IAgenticScope, normalizeScope, scopeIssues } from '@domain/Import.Scope'
import { InvalidProjectError, ProjectInUseError, ProjectNotFoundError } from '@domain/errors/Domain.Error'
import { IAgent } from '@domain/models/Agent.Model'
import { IInboundTalk } from '@domain/models/Delegation.Model'
import { reaches } from '@domain/Share.Policy'
import {
  DEFAULT_PROJECT_ID,
  IProject,
  IProjectDocumentTemplate,
  IProjectMcpVar,
  IProjectMember,
  documentTemplateIssues,
  IProjectModels,
  PROJECT_ENV_LIMITS,
  PROJECT_ID_PATTERN,
  PROJECT_ROLES,
  TProjectColor,
  TProjectRole,
} from '@domain/models/Project.Model'
import { AGENT_ENV_NAME, AGENT_ID_PATTERN, fixedEnvIssues } from '@domain/Agent.Policy'
import { memberModelsIssues, modelListIssues } from '@domain/ModelAccess.Policy'
import { IFallbackStep, IModelGroup, modelGroupIssues, NO_MODEL_GROUP } from '@domain/Fallback.Policy'
import { MCP_SERVER_ID_PATTERN } from '@domain/models/McpServer.Model'
import { IConversationRepository } from '@domain/ports/ConversationRepository.Port'
import { IProjectRepository } from '@domain/ports/ProjectRepository.Port'
import { TRevisionSource } from '@domain/ports/CatalogHistoryRepository.Port'
import { CatalogHistoryHook } from './CatalogHistory.Service'

/** Quem pergunta: a conta (id) e se é administrador provado. */
export interface IProjectCaller {
  userId?: string
  admin: boolean
}

/** Um membro como chega na gravação: a conta e, se dito, o papel (sem papel, fica o que tinha, ou `member`). */
export type TMemberInput = string | { userId: string; role?: TProjectRole }

/** Teto das entradas de entrada da ponte por projeto. */
const INBOUND_TALK_MAX = 200
const NAME_MAX = 80
const DESCRIPTION_MAX = 2_000

/**
 * O cadastro dos projetos e de quem é membro de cada um.
 *
 * ⛔ UMA REGRA SÓ PARA O ACESSO (`canUse`): só os projetos de que a conta é MEMBRO — também o administrador do
 * gateway (ele cuida do sistema; para entrar num projeto, põe-se nos membros). A lista de agentes, a de conversas,
 * abrir conversa e o hook passam todos por aqui.
 */
export class ProjectsService {
  /** O histórico do catálogo: o projeto, as permissões dele e, ao apagar, tudo o que ia junto (ver `CatalogHistory.Service`). */
  readonly history = new CatalogHistoryHook()

  constructor(
    private readonly projects: IProjectRepository,
    /** Os agentes como gravados (para recusar apagar projeto que ainda tem agente). */
    private readonly agents: () => readonly IAgent[],
    /** A conta existe? (os membros são contas do gateway). */
    private readonly userExists: (userId: string) => boolean,
    /** Cria (e devolve) a pasta do projeto. */
    private readonly workspace: { create: (projectId: string) => string; remove: (projectId: string) => void },
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * ⛔ Os projetos de que a pessoa é MEMBRO — também o administrador do gateway: ele cuida do que não é de projeto, e
   * só vê os projetos em que entrou. (`all` é a lista inteira, para o trabalho do próprio gateway.)
   */
  list(caller: IProjectCaller): IProject[] {
    if (!caller.userId) return []
    const mine = new Set(this.projects.projectsOf(caller.userId))
    return this.projects.list().filter((project) => mine.has(project.id))
  }

  /** Todos os projetos, para o trabalho do próprio gateway (o boot, as migrações) — nunca para uma tela. */
  all(): IProject[] {
    return this.projects.list()
  }

  /** O papel da conta no projeto, ou nada se ela não é membro. */
  roleOf(projectId: string, userId: string | undefined): TProjectRole | undefined {
    return userId ? this.projects.members(projectId).find((member) => member.userId === userId)?.role : undefined
  }

  get(id: string): IProject {
    const project = this.projects.get(id)
    if (!project) throw new ProjectNotFoundError(id)
    return project
  }

  exists(id: string): boolean {
    return !!this.projects.get(id)
  }

  /** Os projetos de que a conta é membro (qualquer papel). */
  projectsOf(userId: string): string[] {
    return this.projects.projectsOf(userId)
  }

  canUse(caller: IProjectCaller, projectId: string): boolean {
    if (!this.projects.get(projectId)) return false
    return !!caller.userId && this.projects.projectsOf(caller.userId).includes(projectId)
  }

  folderOf(projectId: string): string {
    return this.workspace.create(projectId)
  }

  /** `creatorId`: a conta que criou vira o primeiro administrador do projeto (sem ela, o projeto nasce sem membros). */
  create(input: { id: string; name: string; description?: string }, by: string, source: TRevisionSource = 'api', creatorId?: string): IProject {
    const project: IProject = {
      id: input.id.trim(),
      name: input.name.trim(),
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      createdAt: this.now(),
      updatedAt: this.now(),
      updatedBy: by,
    }
    const issues = projectIssues(project)
    if (!PROJECT_ID_PATTERN.test(project.id)) issues.unshift({ field: 'id', message: 'use 2–32 lowercase letters, digits or hyphens' })
    else if (this.projects.get(project.id)) issues.unshift({ field: 'id', message: `already exists: ${project.id}` })
    if (issues.length) throw new InvalidProjectError(issues)
    this.projects.insert(project)
    this.workspace.create(project.id)
    if (creatorId && this.userExists(creatorId)) this.projects.setMembers(project.id, [{ userId: creatorId, role: 'admin' }], by)
    this.history.record(
      [
        { kind: 'project', id: project.id },
        { kind: 'project-permissions', id: project.id },
      ],
      { by, source },
    )
    return project
  }

  /** `env`/`mcpEnv` presentes TROCAM a lista inteira (a tela manda o que ficou); ausentes, ficam como estão. */
  update(id: string, change: { name?: string; description?: string; env?: Record<string, string>; mcpEnv?: readonly IProjectMcpVar[] }, by: string): IProject {
    const current = this.get(id)
    const mcpEnv = change.mcpEnv?.map((item) => ({ server: item.server.trim(), name: item.name.trim(), value: item.value }))
    const next: IProject = {
      ...current,
      ...(change.name !== undefined ? { name: change.name.trim() } : {}),
      ...(change.description !== undefined ? { description: change.description.trim() } : {}),
      ...(change.env !== undefined ? { env: change.env } : {}),
      ...(mcpEnv !== undefined ? { mcpEnv } : {}),
    }
    const issues = [...projectIssues(next), ...(change.env !== undefined ? projectEnvIssues(change.env) : []), ...(mcpEnv ? projectMcpEnvIssues(mcpEnv) : [])]
    if (issues.length) throw new InvalidProjectError(issues)
    const saved = this.projects.update(id, {
      name: next.name,
      ...(change.description !== undefined ? { description: next.description || undefined } : {}),
      ...(change.env !== undefined ? { env: change.env } : {}),
      ...(mcpEnv !== undefined ? { mcpEnv: [...mcpEnv].sort((a, b) => a.server.localeCompare(b.server) || a.name.localeCompare(b.name)) } : {}),
      updatedAt: this.now(),
      updatedBy: by,
    })!
    this.history.record([{ kind: 'project', id }], { by })
    return saved
  }

  /** ⚠️ A lista INTEIRA dos agentes do projeto que leem os `.env` (ver `IProject.envFileAgents`); vazia = nenhum. Desta máquina. */
  setEnvFileAgents(id: string, agents: string[], by: string): IProject {
    this.get(id)
    const unique = [...new Set(agents.map((agent) => agent.trim()).filter(Boolean))].sort()
    return this.projects.update(id, { envFileAgents: unique, updatedAt: this.now(), updatedBy: by })!
  }

  /** 🖥️ A lista INTEIRA dos agentes de máquina do projeto (ver `IProject.machineAgents`); vazia = nenhum. Desta máquina. */
  setMachineAgents(id: string, agents: string[], by: string): IProject {
    this.get(id)
    const unique = [...new Set(agents.map((agent) => agent.trim()).filter(Boolean))].sort()
    return this.projects.update(id, { machineAgents: unique, updatedAt: this.now(), updatedBy: by })!
  }

  /**
   * 🌉 A lista INTEIRA de quem pode chamar agentes deste projeto (ver `IProject.inboundTalk`); vazia = ninguém. Cada entrada é
   * exata: o projeto de origem existe, o agente de origem e o de destino existem e valem em cada projeto. Sem curinga.
   */
  setInboundTalk(id: string, entries: IInboundTalk[], by: string): IProject {
    this.get(id)
    const issues: Array<{ field: string; message: string }> = []
    const seen = new Set<string>()
    const list: IInboundTalk[] = []
    const agents = this.agents()
    if (entries.length > INBOUND_TALK_MAX) issues.push({ field: 'entries', message: `at most ${INBOUND_TALK_MAX} entries` })
    entries.forEach((raw, index) => {
      const entry = { fromProject: raw.fromProject.trim(), fromAgent: raw.fromAgent.trim(), toAgent: raw.toAgent.trim() }
      const at = `entries.${index}`
      const exact = (field: keyof IInboundTalk, pattern: RegExp): boolean => {
        if (pattern.test(entry[field])) return true
        issues.push({ field: `${at}.${field}`, message: 'an exact id (no wildcard, no list)' })
        return false
      }
      const valid = [exact('fromProject', PROJECT_ID_PATTERN), exact('fromAgent', AGENT_ID_PATTERN), exact('toAgent', AGENT_ID_PATTERN)]
      if (valid.includes(false)) return
      if (entry.fromProject === id)
        return void issues.push({ field: `${at}.fromProject`, message: 'the source is this project: agents of the same project already talk with agent:<id>' })
      if (!this.projects.get(entry.fromProject)) return void issues.push({ field: `${at}.fromProject`, message: `no such project: ${entry.fromProject}` })
      const from = agents.find((agent) => agent.id === entry.fromAgent)
      if (!from || !reaches(from, entry.fromProject)) issues.push({ field: `${at}.fromAgent`, message: `no agent ${entry.fromAgent} in project ${entry.fromProject}` })
      const to = agents.find((agent) => agent.id === entry.toAgent)
      if (!to || !reaches(to, id)) issues.push({ field: `${at}.toAgent`, message: `no agent ${entry.toAgent} in project ${id}` })
      const key = `${entry.fromProject}/${entry.fromAgent}>${entry.toAgent}`
      if (seen.has(key)) return
      seen.add(key)
      list.push(entry)
    })
    if (issues.length) throw new InvalidProjectError(issues)
    list.sort((a, b) => a.fromProject.localeCompare(b.fromProject) || a.fromAgent.localeCompare(b.fromAgent) || a.toAgent.localeCompare(b.toAgent))
    return this.projects.update(id, { inboundTalk: list, updatedAt: this.now(), updatedBy: by })!
  }

  /** A pessoa é ADMINISTRADORA do projeto? */
  isAdmin(projectId: string, userId: string): boolean {
    return this.projects.members(projectId).some((member) => member.userId === userId && member.role === 'admin')
  }

  /** A pessoa é membro do projeto (qualquer papel)? A ponte só abre conversa para quem já é do projeto de destino. */
  isMember(projectId: string, userId: string): boolean {
    return this.projects.members(projectId).some((member) => member.userId === userId)
  }

  /**
   * 🔐 Os modelos que o admin do GATEWAY libera ao projeto (`provider/modelo`); `undefined` = tudo o que o gateway liga.
   * ⚖️ Encolher não apaga as listas dos papéis e pessoas: o que saiu deixa de valer na leitura (`memberAllows`).
   */
  setAllowedModels(id: string, allowed: string[] | undefined, by: string): IProject {
    const project = this.get(id)
    const list = allowed ? [...new Set(allowed.map((key) => key.trim()).filter(Boolean))].sort() : undefined
    const issues = list ? modelListIssues('allowed', list) : []
    if (issues.length) throw new InvalidProjectError(issues)
    const { allowed: _old, ...rest } = project.models ?? {}
    return this.projects.update(id, { models: { ...rest, ...(list ? { allowed: list } : {}) }, updatedAt: this.now(), updatedBy: by })!
  }

  /** 🔐 O que o admin do PROJETO libera a cada papel e pessoa, sempre dentro do que o projeto recebeu. As listas INTEIRAS. */
  setMemberModels(id: string, members: Pick<IProjectModels, 'byRole' | 'byUser'>, by: string): IProject {
    const project = this.get(id)
    const tidy = (list: readonly string[]) => [...new Set(list.map((key) => key.trim()).filter(Boolean))].sort()
    const byRole = Object.fromEntries(Object.entries(members.byRole ?? {}).flatMap(([role, list]) => (list ? [[role, tidy(list)]] : [])))
    const byUser = Object.fromEntries(Object.entries(members.byUser ?? {}).map(([userId, list]) => [userId, tidy(list)]))
    const roles = Object.keys(byRole).filter((role) => !(PROJECT_ROLES as readonly string[]).includes(role))
    // O modelo de um provider DO PROJETO (`<projeto>--<tipo>`) não passa pela lista do gateway: o provider é do projeto.
    const own = (key: string) => key.startsWith(`${id}--`)
    const allowed = project.models?.allowed && [...project.models.allowed]
    const issues = [...roles.map((role) => ({ field: `byRole.${role}`, message: 'unknown role' })), ...memberModelsIssues(allowed, { byRole, byUser }, own)]
    if (issues.length) throw new InvalidProjectError(issues)
    const { byRole: _role, byUser: _user, ...rest } = project.models ?? {}
    const models: IProjectModels = {
      ...rest,
      ...(Object.keys(byRole).length ? { byRole } : {}),
      ...(Object.keys(byUser).length ? { byUser } : {}),
    }
    return this.projects.update(id, { models, updatedAt: this.now(), updatedBy: by })!
  }

  /**
   * 🔁 Os grupos de fallback do projeto e o padrão dele (as listas inteiras). ⛔ Cada passo tem de ser um modelo que o projeto
   * recebeu; `unusable` diz por que um passo não serve (provider desligado, modelo desativado), como nos grupos do gateway.
   * ⛔ O grupo que SAI e que um agente do projeto usa (`usedBy`) não sai — a não ser que o gateway tenha um de mesmo id.
   */
  setModelGroups(
    id: string,
    change: { modelGroups: IModelGroup[]; defaultModelGroup?: string; defaultModel?: IFallbackStep | null },
    by: string,
    rules: {
      known?: (provider: string) => boolean
      unusable?: (step: IFallbackStep) => string | undefined
      gatewayGroups?: readonly string[]
      usedBy?: (group: string) => string | undefined
    } = {},
  ): IProject {
    const project = this.get(id)
    const allowed = project.models?.allowed
    const issues = modelGroupIssues(change.modelGroups, rules.known, (step) =>
      allowed && !allowed.includes(`${step.provider}/${step.model}`) && !step.provider.startsWith(`${id}--`) ? 'not released to this project' : rules.unusable?.(step),
    )
    const ids = new Set([...change.modelGroups.map((group) => group.id), ...(rules.gatewayGroups ?? [])])
    if (change.defaultModelGroup && change.defaultModelGroup !== NO_MODEL_GROUP && !ids.has(change.defaultModelGroup))
      issues.push({ field: 'defaultModelGroup', message: `unknown group: ${change.defaultModelGroup}` })
    for (const old of project.models?.modelGroups ?? []) {
      if (ids.has(old.id)) continue
      const agent = rules.usedBy?.(old.id)
      if (agent) issues.push({ field: 'groups', message: `${old.id} is used by agent ${agent}` })
    }
    // 🎯 O modelo padrão do projeto: um modelo que roda aqui e que o projeto recebeu. `undefined` = fica o que estava; `null` = tira.
    const defaultModel = change.defaultModel === undefined ? project.models?.defaultModel : (change.defaultModel ?? undefined)
    if (defaultModel && change.defaultModel !== undefined) {
      const at = `${defaultModel.provider}/${defaultModel.model}`
      if (rules.known && !rules.known(defaultModel.provider)) issues.push({ field: 'defaultModel', message: `unknown provider: ${defaultModel.provider}` })
      else if (allowed && !allowed.includes(at) && !defaultModel.provider.startsWith(`${id}--`))
        issues.push({ field: 'defaultModel', message: `${at}: not released to this project` })
      else {
        const reason = rules.unusable?.(defaultModel)
        if (reason) issues.push({ field: 'defaultModel', message: `${at}: ${reason}` })
      }
    }
    if (issues.length) throw new InvalidProjectError(issues)
    const { modelGroups: _groups, defaultModelGroup: _default, defaultModel: _model, ...rest } = project.models ?? {}
    const models: IProjectModels = {
      ...rest,
      ...(change.modelGroups.length ? { modelGroups: change.modelGroups } : {}),
      ...(change.defaultModelGroup ? { defaultModelGroup: change.defaultModelGroup } : {}),
      ...(defaultModel ? { defaultModel: { provider: defaultModel.provider, model: defaultModel.model } } : {}),
    }
    return this.projects.update(id, { models, updatedAt: this.now(), updatedBy: by })!
  }

  /**
   * 🔌 A MANUTENÇÃO DO PROJETO CONECTADO (ver `ConnectedModels.Migration`): tira os grupos de modelos e o grupo padrão que
   * estavam no projeto antes de eles passarem a ser desta máquina. O resto dos modelos (o liberado, o de cada papel, o teto)
   * é decisão daqui e fica. Devolve o que saiu (nada = não gravou).
   */
  forgetModelGroups(id: string, by: string): string[] {
    const project = this.get(id)
    const { modelGroups, defaultModelGroup, ...rest } = project.models ?? {}
    const removed = [...(modelGroups ?? []).map((group) => `grupo ${group.id}`), ...(defaultModelGroup ? [`grupo padrão ${defaultModelGroup}`] : [])]
    if (!removed.length) return []
    this.projects.update(id, { models: Object.keys(rest).length ? rest : undefined, updatedAt: this.now(), updatedBy: by })
    return removed
  }

  /** 💰 O teto do mês do projeto (`undefined` em um campo = sem esse teto). Quem administra o projeto. */
  setCaps(id: string, caps: { monthlyCostUsd?: number; monthlyTokens?: number }, by: string): IProject {
    const project = this.get(id)
    const issues = Object.entries(caps)
      .filter(([, value]) => value !== undefined && !(Number.isFinite(value) && value > 0))
      .map(([field]) => ({ field, message: 'a positive number, or empty for no cap' }))
    if (issues.length) throw new InvalidProjectError(issues)
    const { caps: _old, ...rest } = project.models ?? {}
    const kept = {
      ...(caps.monthlyCostUsd !== undefined ? { monthlyCostUsd: caps.monthlyCostUsd } : {}),
      ...(caps.monthlyTokens !== undefined ? { monthlyTokens: caps.monthlyTokens } : {}),
    }
    return this.projects.update(id, { models: { ...rest, ...(Object.keys(kept).length ? { caps: kept } : {}) }, updatedAt: this.now(), updatedBy: by })!
  }

  /** 📄 O modelo dos documentos que os agentes do projeto geram (campo vazio = o padrão). Quem administra o projeto. */
  setDocumentTemplate(id: string, template: IProjectDocumentTemplate, by: string): IProject {
    this.get(id)
    const tidy = {
      ...(template.organization?.trim() ? { organization: template.organization.trim() } : {}),
      ...(template.footer?.trim() ? { footer: template.footer.trim() } : {}),
      ...(template.color?.trim() ? { color: template.color.trim() } : {}),
    }
    const issues = documentTemplateIssues(tidy)
    if (issues.length) throw new InvalidProjectError(issues)
    return this.projects.update(id, { documentTemplate: Object.keys(tidy).length ? tidy : undefined, updatedAt: this.now(), updatedBy: by })!
  }

  /** 🎨 A paleta do destaque da tela no projeto (`undefined` = o verde do tema). Desta máquina: sem revisão no catálogo. */
  setColor(id: string, color: TProjectColor | undefined, by: string): IProject {
    this.get(id)
    return this.projects.update(id, { color, updatedAt: this.now(), updatedBy: by })!
  }

  /**
   * ⛔ Com agente dentro, recusa e diz quais (409). Vazio, some com membros e pasta — e com as rules, os docs, os
   * recursos, os complementos, as permissões e os MCPs dele: cada um ganha a revisão de `delete`, com o mesmo autor.
   */
  remove(id: string, by: string): void {
    this.get(id)
    const using = this.agents().filter((agent) => agent.projectId === id)
    if (using.length)
      throw new ProjectInUseError(
        id,
        using.map((agent) => agent.name),
      )
    const touched = this.history.keysOf({ kind: 'project', projectId: id })
    this.projects.delete(id)
    // ⛔ Quem citava o projeto apagado como origem da ponte perde a liberação: um projeto novo com o mesmo id não herda.
    this.dropInboundTalk({ project: id }, by)
    this.workspace.remove(id)
    this.history.record(touched, { by })
  }

  /**
   * ⛔ Tira das listas de `inboundTalk` (ponte entre projetos) as entradas que citam um projeto de origem ou um agente
   * (origem ou destino) que deixou de existir: a liberação é por id, e quem recriar o mesmo id não pode herdá-la.
   */
  dropInboundTalk(gone: { project?: string; agent?: string }, by: string): void {
    for (const project of this.projects.list()) {
      const kept = (project.inboundTalk ?? []).filter(
        (entry) => !(gone.project && entry.fromProject === gone.project) && !(gone.agent && (entry.fromAgent === gone.agent || entry.toAgent === gone.agent)),
      )
      if (kept.length !== (project.inboundTalk ?? []).length) this.projects.update(project.id, { inboundTalk: kept, updatedAt: this.now(), updatedBy: by })
    }
  }

  /** Os padrões que a varredura do importador ignora neste projeto. */
  importIgnore(id: string): string[] {
    return this.get(id).importIgnore ?? []
  }

  /** ⛔ Troca a lista inteira (vazia apaga). Padrão absoluto ou com `..` é recusado: o ignorar é dentro do repositório. */
  setImportIgnore(id: string, patterns: readonly string[], by: string): string[] {
    this.get(id)
    const issues = ignoreIssues(patterns)
    if (issues.length) throw new InvalidProjectError(issues)
    const clean = normalizeIgnore(patterns)
    return this.projects.update(id, { importIgnore: clean, updatedAt: this.now(), updatedBy: by })?.importIgnore ?? []
  }

  /** O ambiente agêntico que a varredura do importador olha neste projeto (os lugares padrão desligados e os a mais). */
  importScope(id: string): IAgenticScope {
    return normalizeScope(this.get(id).importScope)
  }

  /** ⛔ Troca o ambiente inteiro. Lugar desconhecido, caminho absoluto ou com `..` é recusado: o ambiente é dentro do repositório. */
  setImportScope(id: string, scope: { disabled: readonly string[]; extra: readonly string[] }, by: string): IAgenticScope {
    this.get(id)
    const issues = scopeIssues(scope)
    if (issues.length) throw new InvalidProjectError(issues)
    return normalizeScope(this.projects.update(id, { importScope: normalizeScope(scope), updatedAt: this.now(), updatedBy: by })?.importScope)
  }

  members(id: string): IProjectMember[] {
    this.get(id)
    return this.projects.members(id)
  }

  /**
   * A lista INTEIRA de membros, com o papel. ⛔ Todo projeto fica com ao menos um administrador: a lista sem nenhum é
   * recusada (tirar ou rebaixar o último também). Sem papel dito, o membro fica com o que tinha (ou `member`).
   */
  setMembers(id: string, input: readonly TMemberInput[], by: string): IProjectMember[] {
    this.get(id)
    const before = new Map(this.projects.members(id).map((member) => [member.userId, member.role]))
    const wanted = new Map<string, TProjectRole>()
    for (const item of input) {
      const userId = (typeof item === 'string' ? item : item.userId).trim()
      if (!userId) continue
      const role = typeof item === 'string' ? undefined : item.role
      if (role !== undefined && !PROJECT_ROLES.includes(role)) throw new InvalidProjectError([{ field: 'members', message: `unknown role: ${String(role)}` }])
      wanted.set(userId, role ?? before.get(userId) ?? wanted.get(userId) ?? 'member')
    }
    const unknown = [...wanted.keys()].filter((userId) => !this.userExists(userId))
    if (unknown.length) throw new InvalidProjectError([{ field: 'members', message: `no such account: ${unknown.join(', ')}` }])
    if (![...wanted.values()].includes('admin')) throw new InvalidProjectError([{ field: 'members', message: 'a project needs at least one admin member' }])
    this.projects.setMembers(
      id,
      [...wanted].map(([userId, role]) => ({ userId, role })),
      by,
    )
    return this.projects.members(id)
  }
}

/** Os problemas dos campos do projeto (nome e descrição), SEM gravar: as regras de `create`/`update`. */
/**
 * As variáveis FIXAS do projeto: as mesmas regras das do agente (`envIssues` — nome, reservados, cara de segredo, valor),
 * com o teto do projeto.
 */
export function projectEnvIssues(env: Readonly<Record<string, string>>): Array<{ field: string; message: string }> {
  return fixedEnvIssues(env, PROJECT_ENV_LIMITS)
}

/** Os valores visíveis dos MCPs: o id do MCP, o nome da variável, o valor (texto, sem NUL) e um por par. */
export function projectMcpEnvIssues(list: readonly IProjectMcpVar[]): Array<{ field: string; message: string }> {
  const issues: Array<{ field: string; message: string }> = []
  const issue = (message: string) => issues.push({ field: 'mcpEnv', message })
  if (list.length > PROJECT_ENV_LIMITS.mcp) issue(`at most ${PROJECT_ENV_LIMITS.mcp} values`)
  const seen = new Set<string>()
  for (const item of list) {
    if (!MCP_SERVER_ID_PATTERN.test(item.server)) issue(`${item.server}: not an MCP server id`)
    if (!AGENT_ENV_NAME.test(item.name)) issue(`${item.server}/${item.name}: uppercase letters, digits and _`)
    if (typeof item.value !== 'string' || item.value.includes('\0')) issue(`${item.server}/${item.name}: the value must be text without NUL`)
    else if (item.value.length > PROJECT_ENV_LIMITS.value) issue(`${item.server}/${item.name}: at most ${PROJECT_ENV_LIMITS.value} characters`)
    const key = `${item.server}/${item.name}`
    if (seen.has(key)) issue(`${key}: repeated`)
    seen.add(key)
  }
  return issues
}

export function projectIssues(project: Pick<IProject, 'name' | 'description'>): Array<{ field: string; message: string }> {
  const issues: Array<{ field: string; message: string }> = []
  if (!project.name) issues.push({ field: 'name', message: 'required' })
  else if (project.name.length > NAME_MAX) issues.push({ field: 'name', message: `at most ${NAME_MAX} characters` })
  if ((project.description?.length ?? 0) > DESCRIPTION_MAX) issues.push({ field: 'description', message: `at most ${DESCRIPTION_MAX} characters` })
  return issues
}

const MIGRATION = 'migrated:default-project'

/**
 * ⚖️ A PASSAGEM PARA PROJETOS, UMA VEZ: o que existia antes (agentes criados e as conversas deles) vai para
 * o projeto `geral`, com todas as contas atuais como membros — ninguém perde acesso no deploy. A semente
 * (o Atlas) fica global. Banco sem agente criado não ganha projeto nenhum.
 */
export async function migrateLegacyToProjects(deps: {
  service: ProjectsService
  repository: Pick<IProjectRepository, 'done' | 'markDone'>
  agents: { rawEntries(): Array<{ agent: IAgent }>; moveToProject(id: string, projectId: string, by: string): void }
  conversations: Pick<IConversationRepository, 'assignProject'>
  userIds: () => string[]
  /** As contas que administram o gateway: viram administradoras do projeto `geral` (todo projeto tem uma). */
  adminIds?: () => string[]
  seedIds: readonly string[]
}): Promise<{ agents: number; conversations: number } | undefined> {
  if (deps.repository.done(MIGRATION)) return undefined
  const seeded = new Set(deps.seedIds)
  const legacy = deps.agents
    .rawEntries()
    .map((entry) => entry.agent)
    .filter((agent) => !seeded.has(agent.id) && !agent.projectId)
  let moved = 0
  if (legacy.length) {
    if (!deps.service.exists(DEFAULT_PROJECT_ID))
      deps.service.create({ id: DEFAULT_PROJECT_ID, name: 'Geral', description: 'O que existia antes dos projetos.' }, 'migração', 'migration')
    const admins = new Set(deps.adminIds?.() ?? [])
    const everyone = deps.userIds()
    deps.service.setMembers(
      DEFAULT_PROJECT_ID,
      everyone.map((userId, index) => ({ userId, role: admins.has(userId) || (!admins.size && index === 0) ? 'admin' : 'member' })),
      'migração',
    )
    for (const agent of legacy) deps.agents.moveToProject(agent.id, DEFAULT_PROJECT_ID, 'migração')
    moved = await deps.conversations.assignProject(
      legacy.map((agent) => agent.id),
      DEFAULT_PROJECT_ID,
    )
    console.log(`[projetos] ${legacy.length} agente(s) e ${moved} conversa(s) foram para o projeto "${DEFAULT_PROJECT_ID}"`)
  }
  deps.repository.markDone(MIGRATION)
  return { agents: legacy.length, conversations: moved }
}

const ROLES_MIGRATION = 'migrated:project-roles'

/**
 * ⚖️ OS PAPÉIS NO PROJETO, UMA VEZ: o membro que administra o gateway vira administrador do projeto; o projeto que
 * ainda ficar sem administrador ganha as contas administradoras do gateway como administradoras. Ninguém perde acesso.
 */
export function migrateProjectRoles(deps: {
  repository: Pick<IProjectRepository, 'list' | 'members' | 'setMembers' | 'done' | 'markDone'>
  /** As contas que administram o gateway (ativas). */
  adminIds: () => string[]
}): number {
  if (deps.repository.done(ROLES_MIGRATION)) return 0
  const admins = deps.adminIds()
  let changed = 0
  for (const project of deps.repository.list()) {
    const members = deps.repository.members(project.id)
    let next = members.map((member) => ({ userId: member.userId, role: admins.includes(member.userId) ? ('admin' as const) : member.role }))
    if (!next.some((member) => member.role === 'admin'))
      next = [...next.filter((member) => !admins.includes(member.userId)), ...admins.map((userId) => ({ userId, role: 'admin' as const }))]
    if (JSON.stringify(next) === JSON.stringify(members.map((member) => ({ userId: member.userId, role: member.role })))) continue
    deps.repository.setMembers(project.id, next, 'migração')
    changed += 1
  }
  deps.repository.markDone(ROLES_MIGRATION)
  if (changed) console.log(`[projetos] papéis: ${changed} projeto(s) com administradores definidos`)
  return changed
}
