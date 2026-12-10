import { InvalidSettingsError } from '@domain/errors/Domain.Error'
import { normalizeReplyLanguage } from '../ReplyLanguage.Policy'
import { ILimits, normalizeLimits } from './Limits.Model'
import type { IFallbackStep, IModelGroup } from '@domain/Fallback.Policy'
import type { TProviderFailure } from '@domain/Provider.Failure'

/**
 * As decisões que mudam sem deploy.
 *
 * ⚖️ POR QUE ISTO EXISTE, se já há `.env` e código. Qual agente atende e com que modelo eram
 * escolhas do código e de variáveis de ambiente — decisões de DEPLOY. Recolher o
 * agente porque está respondendo mal, ou trocar de modelo para comparar custo, são decisões de
 * OPERAÇÃO: se dependem de publicar, não são tomadas na hora em que importam.
 *
 * ⚠️ GLOBAIS. Valem para todas as sessões de uma vez. Configuração por chamador exigiria decidir
 * quem escolhe o modelo de quem, e essa pergunta não tem resposta útil enquanto não houver mais de
 * uma pessoa configurando.
 */

/**
 * Para quem o agente existe.
 *
 * ⚖️ SÃO TRÊS ESTADOS, não um liga-desliga, porque o meio é o que se usa de verdade: liberar para
 * um grupo pequeno e observar antes de expor a todos. Com dois estados, "testar em produção" e
 * "publicar para todos" viram a mesma alavanca.
 *
 *  · `off`        — ninguém abre conversa nova.
 *  · `restricted` — só quem tem um papel de `AUDIENCE_ROLES`, com a identidade PROVADA.
 *  · `all`        — qualquer chamador que o gateway já deixou passar.
 *
 * `DENIED_ROLES` recusa em QUALQUER uma delas, `all` incluído (ver `allowsCaller`).
 */
export type TAudience = 'off' | 'restricted' | 'all'

export const AUDIENCES: readonly TAudience[] = ['off', 'restricted', 'all']

export function isAudience(value: unknown): value is TAudience {
  return typeof value === 'string' && (AUDIENCES as readonly string[]).includes(value)
}

/** O formato de um papel de audiência: minúsculas, dígitos e `_ . : -`. Espelha o que os tokens costumam trazer. */
export const AUDIENCE_ROLE_PATTERN = /^[a-z0-9_.:-]+$/
export const AUDIENCE_ROLE_MAX_LENGTH = 64
export const AUDIENCE_ROLES_MAX = 20

export function isAudienceRole(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= AUDIENCE_ROLE_MAX_LENGTH && AUDIENCE_ROLE_PATTERN.test(value)
}

/** Os papéis que a leitura aceita: só os bem formados, sem repetição, até o teto. Nenhum = ausente. */
function normalizeAudienceRoles(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const roles = [...new Set(raw.filter(isAudienceRole))].slice(0, AUDIENCE_ROLES_MAX)

  return roles.length ? roles : undefined
}

/** Os papéis que o servidor admite sob `restricted` e de onde vem cada um: a tela (`screen`) ou o ambiente (`env`). */
export function audienceRolesInEffect(settings: Pick<IAgentSettings, 'audienceRoles'>, envRoles: readonly string[]): Array<{ role: string; source: 'screen' | 'env' }> {
  const screen = settings.audienceRoles?.length ? settings.audienceRoles : undefined

  return (screen ?? envRoles).map((role) => ({ role, source: screen ? ('screen' as const) : ('env' as const) }))
}

export interface IAgentSettings {
  /**
   * ⛔ Fechar a audiência impede SESSÃO NOVA; quem já estava conversando termina o turno em curso.
   * Matar turno no meio deixaria a pessoa com meia resposta e o registro de um erro que não foi
   * erro.
   */
  audience: TAudience

  /** Qual agente do registry atende. Vazio = o que o chamador pedir, ou o padrão do registry. */
  agentId?: string

  /**
   * 🔐 Os papéis admitidos sob `restricted`. Definido e não vazio SUBSTITUI `AUDIENCE_ROLES` (do ambiente); ausente ou vazio =
   * vale o ambiente. `DENIED_ROLES` segue só no ambiente e vence esta lista (ver `allowsCaller`).
   */
  audienceRoles?: string[]

  /** O provider do agente em que a conversa nasce. Vazio = o primeiro que oferece o `model` (ou o padrão do agente). */
  provider?: string

  /** Modelo do agente. Vazio = o primeiro que o agente declara. */
  model?: string

  /**
   * O classificador de turno lê os dois A CADA TURNO (ver `ConfiguredTurnClassifier`): ligar, desligar
   * e trocar o modelo valem na hora, sem reiniciar. `classifyTurns` ausente é DESLIGADO, e sem
   * provider E modelo escolhidos não há classificação.
   */
  classifierModel?: string
  /**
   * O provider do modelo do classificador — ligado, com chave de API, e o modelo ATIVADO no catálogo
   * dele. Ausente = sem classificação: o provider nunca é deduzido do id do modelo.
   */
  classifierProvider?: string
  classifyTurns?: boolean

  /**
   * O modelo da SUGESTÃO DE PRÓXIMO PASSO (ver `ConfiguredNextStepSuggester`): ao fim do turno que a pessoa mandou pela tela,
   * uma frase com a mensagem que ela provavelmente mandaria em seguida. Lidos A CADA TURNO; os dois juntos, provider com chave
   * de API e modelo ativado. Ausentes = sem sugestão.
   */
  suggestProvider?: string
  suggestModel?: string

  /**
   * 🖼️ O MODELO DE IMAGEM (ver `generate_image`): o que gera as imagens que os agentes pedem, qualquer que seja o modelo da
   * conversa. Os dois juntos, provider OpenAI ou Google com chave de API e modelo ativado. Ausentes = sem geração de imagem.
   */
  imageProvider?: string
  imageModel?: string

  /**
   * 🔊 A VOZ (ver `Speech.Service`): o modelo de texto-para-fala que lê as mensagens dos agentes em voz alta, e a voz padrão
   * dele. Provider (protocolo OpenAI, com chave de API) e modelo juntos; o modelo é texto livre (os de voz quase nunca
   * estão no catálogo). Ausentes = sem voz.
   */
  speechProvider?: string
  speechModel?: string
  speechVoice?: string

  /**
   * O provider e o modelo do CONSTRUTOR (o agente do core que redige skills e commands, ver `Builder.Agents`).
   * Ausentes = os do Atlas. ⚖️ É o único botão sobre ele: o resto é do core.
   */
  builderProvider?: string
  builderModel?: string

  /** Os tetos ajustáveis (ver `Limits.Model`). Ausente, ou um limite ausente = o `.env` ou o padrão. */
  limits?: ILimits

  /** Os grupos de modelos (ver `Fallback.Policy`): a ordem de troca quando um modelo falha. */
  modelGroups?: IModelGroup[]
  /** O grupo dos agentes que não apontam para um. Ausente = nenhum: sem grupo, o modelo que falha encerra o turno. */
  defaultModelGroup?: string
  /**
   * 🎯 O MODELO PADRÃO do gateway: o último recurso quando o agente fica sem modelo que rode (nem dele, nem de grupo, nem o
   * padrão do projeto). Ausente = nenhum (ver `defaultModelOf`).
   */
  defaultModel?: IFallbackStep

  /**
   * 🌿 ESTA INSTALAÇÃO no git (ver `Git.Guard`): o nome (o gateway da .4, o de um dev), o prefixo das branches que ela
   * cria (`henrique/`, para dois gateways no mesmo remoto não colidirem), a base das worktrees e as branches que só
   * recebem por PR. Ausentes = sem prefixo, a base de sempre e nenhuma protegida.
   */
  installationName?: string
  branchPrefix?: string
  baseBranch?: string
  protectedBranches?: string[]
  /** Trocar de branch na pasta principal de um repositório. Ausente = travado; `false` libera. */
  lockMainCheckout?: boolean
  /**
   * 🖥️ "Permitir agentes de máquina": os agentes que o admin do projeto marcar (`IProject.machineAgents`) rodam no cerco
   * aberto. Ausente/`false` = ninguém, e desligar devolve todos ao cerco na hora (a marcação fica guardada). A variável
   * `MACHINE_AGENTS=off` do deploy esconde a opção (ver `machineAgentsOn`).
   */
  machineAgents?: boolean
  /**
   * 🔌 "Agentes alcançam a API deste gateway": a porta HTTP do gateway deixa de ser negada sempre aos comandos dos agentes e
   * passa a valer como serviço local (só com a regra de rede exata `localhost:<porta>`). Ausente/`false` = negada (o padrão).
   * Vale na hora, sem reiniciar (ver `agentsReachGatewayApiOn`). A porta do portão de rede segue negada, ligado ou não.
   */
  agentsReachGatewayApi?: boolean
  /** 🌐 O idioma de resposta PADRÃO do sistema (ver `ReplyLanguage.Policy`): vale quando a conta não escolheu o dela. Ausente = `pt-BR`. */
  replyLanguage?: string

  updatedAt?: Date
  updatedBy?: string
}

/**
 * O que vale quando nada foi configurado.
 *
 * ⚖️ NASCE ABERTO (`all`). Configuração ausente não pode mudar o comportamento de quem já usava o
 * gateway antes de existir configuração; e um serviço que sobe desligado aparenta estar quebrado
 * no primeiro uso, com um sintoma — nenhuma resposta — que não aponta para configuração. O
 * perímetro de verdade é o portão de credencial e a prova de identidade, que não dependem disto.
 */
export const DEFAULT_SETTINGS: IAgentSettings = { audience: 'all' }

/**
 * Lê o que veio do armazenamento, aceitando o formato antigo.
 *
 * ⚖️ MIGRAÇÃO NA LEITURA, sem script. Antes de `audience` existia `enabled: boolean`:
 * `enabled: false` era "ninguém" e vira `off`; `true` ou ausente era "todos" e vira o padrão. Quem
 * gravou desligado continua desligado no primeiro boot depois da atualização — o erro caro seria
 * reabrir sozinho um agente que alguém tinha recolhido.
 *
 * Campo de tipo errado é descartado, não propagado: um documento editado à mão não derruba a
 * leitura (ver o contrato do repositório).
 */
export function normalizeSettings(raw: unknown): IAgentSettings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SETTINGS }
  const stored = raw as Record<string, unknown>

  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined)
  const date = (value: unknown): Date | undefined => {
    if (typeof value !== 'string' && !(value instanceof Date)) return undefined
    const parsed = new Date(value)

    return Number.isNaN(parsed.getTime()) ? undefined : parsed
  }

  const settings: IAgentSettings = {
    audience: isAudience(stored.audience) ? stored.audience : stored.enabled === false ? 'off' : DEFAULT_SETTINGS.audience,
    agentId: text(stored.agentId),
    audienceRoles: normalizeAudienceRoles(stored.audienceRoles),
    provider: text(stored.provider),
    model: text(stored.model),
    classifierModel: text(stored.classifierModel),
    classifierProvider: text(stored.classifierProvider),
    classifyTurns: typeof stored.classifyTurns === 'boolean' ? stored.classifyTurns : undefined,
    suggestProvider: text(stored.suggestProvider),
    suggestModel: text(stored.suggestModel),
    imageProvider: text(stored.imageProvider),
    imageModel: text(stored.imageModel),
    speechProvider: text(stored.speechProvider),
    speechModel: text(stored.speechModel),
    speechVoice: text(stored.speechVoice),
    builderProvider: text(stored.builderProvider),
    builderModel: text(stored.builderModel),
    limits: normalizeLimits(stored.limits),
    modelGroups: normalizeModelGroups(stored.modelGroups),
    defaultModelGroup: text(stored.defaultModelGroup),
    installationName: text(stored.installationName),
    branchPrefix: text(stored.branchPrefix),
    baseBranch: text(stored.baseBranch),
    protectedBranches:
      Array.isArray(stored.protectedBranches) && stored.protectedBranches.length
        ? stored.protectedBranches.filter((branch): branch is string => typeof branch === 'string' && !!branch.trim())
        : undefined,
    lockMainCheckout: typeof stored.lockMainCheckout === 'boolean' ? stored.lockMainCheckout : undefined,
    machineAgents: typeof stored.machineAgents === 'boolean' ? stored.machineAgents : undefined,
    agentsReachGatewayApi: typeof stored.agentsReachGatewayApi === 'boolean' ? stored.agentsReachGatewayApi : undefined,
    replyLanguage: normalizeReplyLanguage(stored.replyLanguage),
    updatedAt: date(stored.updatedAt),
    updatedBy: text(stored.updatedBy),
  }

  // Sem chaves `undefined`: quem serializa e quem compara só enxerga o que existe.
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as unknown as IAgentSettings
}

/** Os grupos gravados, só com o que é bem formado (passo sem provedor ou modelo cai). Nenhum = ausente. */
function normalizeModelGroups(raw: unknown): IModelGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const groups = raw
    .filter((group): group is Record<string, unknown> => typeof group === 'object' && group !== null && typeof group.id === 'string' && !!group.id)
    .map((group): IModelGroup => {
      const steps = (Array.isArray(group.steps) ? group.steps : [])
        .filter((step): step is IFallbackStep => typeof step?.provider === 'string' && typeof step?.model === 'string' && !!step.provider && !!step.model)
        .map((step) => ({ provider: step.provider, model: step.model }))
      const cooldown = typeof group.cooldownMinutes === 'number' && Number.isFinite(group.cooldownMinutes) ? group.cooldownMinutes : undefined
      return {
        id: String(group.id),
        name: typeof group.name === 'string' && group.name.trim() ? group.name : String(group.id),
        ...(typeof group.description === 'string' && group.description.trim() ? { description: group.description } : {}),
        steps,
        ...(Array.isArray(group.switchOn) ? { switchOn: group.switchOn.filter((kind): kind is TProviderFailure => typeof kind === 'string') } : {}),
        ...(cooldown !== undefined ? { cooldownMinutes: cooldown } : {}),
      }
    })
  return groups.length ? groups : undefined
}

/**
 * Uma alteração parcial das configurações.
 *
 * ⚖️ `null` NÃO É "sem valor", é um PEDIDO: volte ao padrão do sistema. Sem ele, escolher um
 * modelo seria porta de mão única — dava para trocar por outro, nunca para desescolher.
 *
 * ⛔ Só campo OPCIONAL aceita `null`, e o tipo é quem garante: apagar `audience` deixaria o serviço
 * sem regra de quem alcança o agente — não existe padrão para o qual voltar.
 */
export type TSettingsChange = {
  [K in Exclude<keyof IAgentSettings, 'limits'>]?: undefined extends IAgentSettings[K] ? IAgentSettings[K] | null : IAgentSettings[K]
} & { limits?: { [K in keyof ILimits]?: number | null } | null }

/** Os campos que quem salva controla. `updatedAt`/`updatedBy` são carimbo, não escolha. */
const EDITABLE = [
  'audience',
  'audienceRoles',
  'agentId',
  'provider',
  'model',
  'classifierModel',
  'classifierProvider',
  'classifyTurns',
  'suggestProvider',
  'suggestModel',
  'imageProvider',
  'imageModel',
  'speechProvider',
  'speechModel',
  'speechVoice',
  'builderProvider',
  'builderModel',
  'limits',
  'modelGroups',
  'defaultModelGroup',
  'defaultModel',
  'installationName',
  'branchPrefix',
  'baseBranch',
  'protectedBranches',
  'lockMainCheckout',
  'machineAgents',
  'agentsReachGatewayApi',
  'replyLanguage',
] as const
const REQUIRED = ['audience'] as const

/**
 * O que fica gravado depois de uma alteração parcial.
 *
 * ⚖️ SÃO TRÊS ESTADOS, não dois. Campo AUSENTE não mexe no que está gravado — é o que permite à
 * tela mandar só o que mudou. Campo com VALOR troca. Campo NULO (ou texto vazio, que é o que um
 * `<select>` em branco manda) apaga, e volta ao padrão. Colapsar ausente e nulo no mesmo caso tira
 * da tela a única forma de desfazer uma escolha.
 *
 * ⛔ Nulo em campo OBRIGATÓRIO é recusado aqui, e não só no tipo: o tipo não vê JSON de fora.
 */
export function mergeSettings(current: IAgentSettings, changes: TSettingsChange, updatedBy?: string): IAgentSettings {
  const next: Record<string, unknown> = { ...current, updatedBy, updatedAt: new Date() }

  for (const field of EDITABLE) {
    const value = (changes as Record<string, unknown>)[field]
    if (value === undefined) continue

    // Lista vazia de papéis = "volta ao ambiente": apaga, como `null`.
    const clearing = value === null || value === '' || (field === 'audienceRoles' && Array.isArray(value) && value.length === 0)

    if (clearing && (REQUIRED as readonly string[]).includes(field)) throw new InvalidSettingsError(field)

    if (clearing) delete next[field]
    else if (field === 'audienceRoles') {
      if (!Array.isArray(value) || value.length > AUDIENCE_ROLES_MAX) throw new InvalidSettingsError(field, `at most ${AUDIENCE_ROLES_MAX} roles`)
      const invalid = value.find((role) => !isAudienceRole(role))
      if (invalid !== undefined) throw new InvalidSettingsError(field, `role must be lowercase [a-z0-9_.:-], up to ${AUDIENCE_ROLE_MAX_LENGTH} characters`)
      next.audienceRoles = [...new Set(value as string[])]
    } else if (field === 'limits') {
      // Limite a limite: `null` num deles volta ao `.env`; os que não vieram ficam como estão.
      const merged: Record<string, unknown> = { ...(current.limits ?? {}), ...(value as object) }
      for (const name of Object.keys(merged)) if (merged[name] === null || merged[name] === undefined) delete merged[name]
      if (Object.keys(merged).length) next.limits = merged
      else delete next.limits
    } else next[field] = value
  }

  // ⚠️ Chave sem valor precisa SUMIR, não ficar `undefined`: um driver que serializa `undefined`
  // como `null` faria a leitura devolver um campo que ninguém configurou.
  for (const field of Object.keys(next)) if (next[field] === undefined) delete next[field]

  return next as unknown as IAgentSettings
}

/** O que a decisão de audiência precisa saber de quem chama. */
export interface IAudienceCaller {
  /** Há uma credencial com identidade legível. `false` = chamada anônima (só com `ALLOW_ANONYMOUS`). */
  identified: boolean
  /** A identidade foi CONFIRMADA pela prova — não só afirmada pelo token. */
  proven: boolean
  /** O papel que o token traz. Só vale para liberar quando `proven`. */
  role?: string
}

export interface IAudienceRules {
  /** Papéis admitidos sob `restricted`. */
  audienceRoles: readonly string[]
  /** Papéis recusados sob QUALQUER audiência. */
  deniedRoles: readonly string[]
  /** Espelha `REQUIRE_PROVEN_OWNER`: se identidade só afirmada basta sob `all`. */
  requireProven: boolean
}

/**
 * O agente atende quem chama?
 *
 * ⛔ A ORDEM É A REGRA.
 *  1. PAPEL RECUSADO vem antes de tudo — `all` não o abre, e `off` nem precisa. É uma recusa
 *     NOMEADA: depender de um efeito colateral de outra API (a prova falhar para aquele papel)
 *     abriria o acesso no dia em que esse acaso mudasse, sem nada quebrar. Para quem ainda não foi
 *     provado o papel é só o que o token afirma; recusar por afirmação é o lado seguro, mas não é
 *     defesa — quem a quer inteira configura a prova.
 *  2. `off` recusa todos.
 *  3. `restricted` exige identidade PROVADA e papel da lista. Papel de token não provado é texto
 *     escolhido por quem forjou o token: liberar por ele é entregar a porta a quem a quer.
 *  4. `all` admite o que o gateway já deixou passar, com UMA condição que acompanha a regra de dono
 *     (`REQUIRE_PROVEN_OWNER`): identidade apenas afirmada só entra se esse requisito foi desligado
 *     de propósito — com ele ligado, quem chega aqui sem prova já foi recusado antes. A chamada
 *     ANÔNIMA (sem credencial nenhuma) entra: só existe com `ALLOW_ANONYMOUS=1`, que é o uso local
 *     de uma pessoa e não tem identidade a forjar.
 */
export function allowsCaller(audience: TAudience, caller: IAudienceCaller, rules: IAudienceRules): boolean {
  const role = caller.role?.trim().toLowerCase()

  if (role && rules.deniedRoles.includes(role)) return false
  if (audience === 'off') return false

  if (audience === 'restricted') return caller.proven && role !== undefined && rules.audienceRoles.includes(role)

  if (audience === 'all') {
    if (!caller.identified) return true

    return caller.proven || !rules.requireProven
  }

  // Valor desconhecido (documento adulterado que escapou da normalização): fechado.
  return false
}
