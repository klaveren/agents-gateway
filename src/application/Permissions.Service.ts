import { cleanRules, decide, IPermissionLayers, IPermissionRule, IPermissionSubject, IPermissionVerdict, permissionIssues } from '@domain/Permission.Policy'
import { InvalidPermissionsError } from '@domain/errors/Domain.Error'
import { IPermissionDecision, IPermissionDecisionFilter, IPermissionRepository } from '@domain/ports/PermissionRepository.Port'
import { CatalogHistoryHook, ICatalogChange } from './CatalogHistory.Service'

/** Quem pede: o agente que está respondendo, na conversa de que projeto. */
export interface IPermissionAsker {
  agentId?: string
  /** O projeto da CONVERSA (o Atlas, global, numa conversa do XPTO segue as regras do XPTO). */
  projectId?: string
  sessionId?: string
}

/** Quem confere as permissões no ponto que executa (ferramentas, hook do Claude, catálogo de MCP). */
export interface IPermissionChecker {
  /** ⚡ Um trecho síncrono com as regras lidas uma vez (ver `PermissionsService.steady`). */
  steady?<T>(fn: () => T): T
  /** `log`: registra a decisão (na execução, sim; ao montar a lista de ferramentas, não). */
  check(asker: IPermissionAsker, subject: IPermissionSubject, options?: { log?: boolean }): IPermissionVerdict
  /** As regras que valem para quem pede (o cerco do terminal é montado delas). Ausente = nenhuma: o cerco mais fechado. */
  layers?(asker: IPermissionAsker): IPermissionLayers & { system: readonly IPermissionRule[] }
}

/**
 * As permissões pedidas na hora (quem as monta ainda não existe quando o catálogo de ferramentas nasce).
 * ⚠️ Antes o invólucro era escrito à mão na composição e não repassava o `steady`, que é opcional: a busca voltava a reler
 * as regras do banco a cada arquivo, e nenhum teste via (28/12: 96% da CPU de um minuto a 99% na .4, já com o `steady` pronto).
 * ⚖️ Decisão: o tipo é `Required`. Um membro novo que não for repassado não compila.
 */
export function lazyPermissionChecker(permissions: () => Required<IPermissionChecker>): Required<IPermissionChecker> {
  return {
    check: (asker, subject, options) => permissions().check(asker, subject, options),
    layers: (asker) => permissions().layers(asker),
    steady: (fn) => permissions().steady(fn),
  }
}

/**
 * As permissões dos agentes: as regras de cada projeto, as de cada agente (no cadastro dele), a decisão e o registro.
 * A política (camadas, quem vence) mora em `Permission.Policy`; aqui, de onde vêm as regras e para onde vai a decisão.
 */
export class PermissionsService implements IPermissionChecker {
  /** O histórico do catálogo: salvar as regras do projeto grava a revisão delas (ver `CatalogHistory.Service`). */
  readonly history = new CatalogHistoryHook()

  constructor(
    private readonly repository: IPermissionRepository,
    /** As regras do agente no projeto do pedido (o global soma as da camada daquele projeto). */
    private readonly agentRules: (agentId: string, projectId?: string) => readonly IPermissionRule[] | undefined,
    /** Regras de sistema da instalação (a pasta de dados do gateway, em caminho absoluto). */
    private readonly system: () => readonly IPermissionRule[] = () => [],
    private readonly now: () => Date = () => new Date(),
    /** ⛔ A máscara de segredos: o comando de terminal vai ao registro (e à tela) já mascarado. */
    private readonly mask: (text: string, sessionId?: string) => string = (text) => text,
  ) {}

  projectRules(projectId: string) {
    return this.repository.projectRules(projectId)
  }

  /** `change`: por onde veio, a nota e as ampliações aceitas (o pedido de permissão) — vão na revisão. */
  saveProjectRules(projectId: string, rules: unknown, by: string, change: Omit<ICatalogChange, 'by'> = {}): IPermissionRule[] {
    const issues = permissionIssues(rules)
    if (issues.length) throw new InvalidPermissionsError(issues)
    const clean = cleanRules(rules as IPermissionRule[])
    this.repository.saveProjectRules(projectId, clean, by)
    this.history.record([{ kind: 'project-permissions', id: projectId }], { ...change, by })
    return clean
  }

  check(asker: IPermissionAsker, subject: IPermissionSubject, options: { log?: boolean } = {}): IPermissionVerdict {
    const verdict = this.evaluate(asker, subject)
    if (options.log) this.record(asker, subject, verdict)
    return verdict
  }

  /** O testador da tela: a mesma decisão, sem registrar. */
  test(asker: IPermissionAsker, subject: IPermissionSubject): IPermissionVerdict {
    return this.evaluate(asker, subject)
  }

  decisions(projectId: string, options?: IPermissionDecisionFilter): IPermissionDecision[] {
    return this.repository.decisions(projectId, options)
  }

  removeProject(projectId: string): void {
    this.repository.deleteProject(projectId)
  }

  /**
   * ⚡ As regras lidas UMA vez durante um trecho SÍNCRONO: a busca confere milhares de arquivos em seguida, e cada um relia do banco as
   * regras do agente e do projeto (em 28/12, na .4, 42% da CPU do gateway num minuto a 95%). ⛔ Só síncrono: nada grava uma regra
   * no meio, e o que está lembrado morre no fim. Sinal de falha: `layers (Permissions.Service)` no topo de `[vigia] CPU`.
   */
  steady<T>(fn: () => T): T {
    const outer = this.steadyLayers
    this.steadyLayers = outer ?? new Map()
    try {
      return fn()
    } finally {
      this.steadyLayers = outer
    }
  }

  private steadyLayers?: Map<string, IPermissionLayers & { system: readonly IPermissionRule[] }>

  layers(asker: IPermissionAsker): IPermissionLayers & { system: readonly IPermissionRule[] } {
    const key = JSON.stringify([asker.agentId ?? null, asker.projectId ?? null])
    const known = this.steadyLayers?.get(key)
    if (known) return known
    const read = this.readLayers(asker)
    this.steadyLayers?.set(key, read)
    return read
  }

  private readLayers(asker: IPermissionAsker): IPermissionLayers & { system: readonly IPermissionRule[] } {
    const agent = asker.agentId ? this.agentRules(asker.agentId, asker.projectId) : undefined
    const project = asker.projectId ? this.repository.projectRules(asker.projectId).rules : undefined
    const envFiles = !!asker.projectId && !!asker.agentId && this.envFilesOf?.(asker.projectId, asker.agentId) === true
    const machine = !!asker.projectId && !!asker.agentId && this.machineOf?.(asker.projectId, asker.agentId) === true
    return { ...(agent ? { agent } : {}), ...(project ? { project } : {}), ...(envFiles ? { envFiles } : {}), ...(machine ? { machine } : {}), system: this.system() }
  }

  /** O projeto liberou a leitura dos `.env` para ESTE agente (ver `ISystemRule.opensWith`)? Ligado na composição. */
  useEnvFiles(envFilesOf: (projectId: string, agentId: string) => boolean): void {
    this.envFilesOf = envFilesOf
  }

  private envFilesOf?: (projectId: string, agentId: string) => boolean

  /** 🖥️ O agente é de máquina NESTE projeto, com o sistema permitindo? Ligado na composição. */
  useMachine(machineOf: (projectId: string, agentId: string) => boolean): void {
    this.machineOf = machineOf
  }

  private machineOf?: (projectId: string, agentId: string) => boolean

  private evaluate(asker: IPermissionAsker, subject: IPermissionSubject): IPermissionVerdict {
    const { system, ...layers } = this.layers(asker)
    return decide(subject, layers, system)
  }

  private record(asker: IPermissionAsker, subject: IPermissionSubject, verdict: IPermissionVerdict): void {
    // ⚖️ Registrar nunca derruba a ferramenta: a decisão já foi tomada.
    try {
      this.repository.logDecision({
        at: this.now(),
        ...(asker.projectId ? { projectId: asker.projectId } : {}),
        ...(asker.agentId ? { agentId: asker.agentId } : {}),
        ...(asker.sessionId ? { sessionId: asker.sessionId } : {}),
        category: subject.category,
        subject: this.mask(subject.value, asker.sessionId),
        allowed: verdict.allowed,
        layer: verdict.layer,
        ...(verdict.rule ? { pattern: verdict.rule.pattern } : {}),
      })
    } catch (error) {
      console.warn('[permissões] não foi possível registrar a decisão:', error)
    }
  }
}
