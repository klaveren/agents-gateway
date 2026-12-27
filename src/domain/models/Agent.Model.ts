import type { IPermissionRule } from '@domain/Permission.Policy'
import type { IImportProblem } from '@domain/models/ImportProblem.Model'
import type { IResourceFile } from '@domain/models/ResourceFile.Model'
import { EMode } from '../enums/EMode.Enum'
import type { TSandboxLevel } from '../Sandbox.Policy'

export interface IAgent {
  id: string
  name: string
  /**
   * Onde o agente roda: um ou mais providers, cada um com os seus modelos. O PRIMEIRO é o padrão.
   *
   * ⚖️ Vários, e não um: com API e assinatura configuradas, trocar de provider é trocar de modelo — a
   * conversa troca no meio (ver `AgentProvider.reconfigure`), sem editar o agente e voltar.
   */
  providers: IAgentTarget[]
  /**
   * QUEM o agente é: identidade, tom, valores, jeito de falar. ⚖️ Separado do `systemPrompt`, que diz O QUE
   * ele faz (função, regras): dá para ajustar a personalidade sem mexer nas regras, e vice-versa.
   */
  soul?: string
  systemPrompt: string
  /** Os níveis de raciocínio que o agente oferece. Cada provider usa os que o protocolo dele aceita. */
  reasoningEfforts?: string[]
  /** Lanes de execução suportadas por este agente. */
  modes: EMode[]
  allowedTools: string[]
  /**
   * `subagent`: só é chamado por OUTRO agente (`talk`, via `agent:<id>`) e nunca abre
   * conversa direta — nem pela tela, nem pela API, nem pelo MCP. Ausente = agente normal.
   */
  role?: TAgentRole
  /**
   * Só administrador provado conversa com o agente (e a delegação de uma conversa que não é de admin
   * não chega nele). ⚖️ Decisão de quem cria o agente, nunca inferida: assinatura e ferramenta que
   * alcança o servidor não fecham o agente sozinhas. Ausente = aberto a todos.
   */
  adminOnly?: boolean
  /**
   * O projeto do agente: ele só trabalha na pasta do projeto, e só os membros do projeto o veem. Ausente =
   * agente GLOBAL (o Atlas): aparece em todos os projetos.
   */
  projectId?: string
  /**
   * ⛔ Os projetos com que o dono COMPARTILHA o agente (ver `Share.Policy`): os membros deles CONVERSAM com ele, e só; a
   * manutenção (configuração, permissões, prompt, apagar) é do projeto de origem. A conversa aberta lá é do projeto que
   * recebe (pasta, regras, contas e MCPs dele). Só agente de projeto (o global já vale para todos). Ausente = nenhum.
   */
  sharedWith?: string[]
  /** As tags (ver `Tag.Policy`): para agrupar e filtrar nas listas. Ausente = nenhuma. */
  tags?: string[]
  /**
   * As regras de permissão DESTE agente (a camada do agente, ver `Permission.Policy`): o que ele pode além (ou aquém)
   * das regras do projeto. Ausente = nenhuma: valem as do projeto.
   */
  permissions?: IPermissionRule[]
  /**
   * O terminal DESTE agente: quanto tempo um comando pode levar e quanto da saída volta ao modelo. Ausente = o global
   * (Sistema → Limites). Para quem builda e roda teste (minutos, logs grandes).
   */
  terminal?: IAgentTerminal
  /**
   * O diagnóstico depois de editar (ver `Edit.Diagnostics`): o tsc, o eslint e o prettier do pacote rodam depois de cada
   * edição, e o resultado volta junto da ferramenta. Ausente = desligado.
   */
  diagnostics?: IAgentDiagnostics
  /**
   * 🌐 O navegador (Chromium) do agente. `keepLogin`: o perfil fica guardado na pasta de dados do gateway, um por agente
   * e por projeto, e o login feito numa conversa (pelo agente ou pela pessoa, na tela) vale nas próximas. ⚠️ Os cookies
   * guardados valem como login. Ausente = desligado: cada conversa abre um perfil temporário, apagado ao fechar.
   */
  browser?: IAgentBrowser
  /**
   * O fechamento do turno (ver `Turn.Closing`): o gateway cobra o que ficou aberto no board e no to-do. Só `false` se grava
   * (desligado); ausente = ligado.
   */
  closeOpenWork?: boolean
  /**
   * Os triggers do agente: AÇÕES ATIVADAS SOB DEMANDA, dele e de mais ninguém. O prompt lista o id e o "quando" de cada
   * um (o índice "## Triggers"), e o corpo só entra quando o agente o carrega (`use_resource`, tipo trigger).
   */
  triggers?: IAgentTrigger[]
  /**
   * O grupo de modelos do agente (ver `Fallback.Policy`): onde a conversa sem escolha começa e para onde vai quando o
   * modelo falha. Ausente = o grupo padrão das Configurações; `none` = não troca.
   */
  modelGroup?: string
  /**
   * As variáveis de ambiente FIXAS do agente, em todo terminal dele (o `run_bash`, o Bash do Claude, o shell do Codex e
   * do Antigravity): a autoria do git (`GIT_AUTHOR_NAME`…), um idioma, uma região. ⛔ Nunca segredo — a regra recusa
   * nome com cara de chave (ver `envIssues`); segredo mora em Segredos e nas contas do projeto. ⚖️ O agente só
   * ACRESCENTA: o que o gateway monta (HOME, PATH, a conexão do CLI, a identidade) vence (ver `terminalEnv`).
   * Ausente = nenhuma.
   */
  env?: Record<string, string>
  /** Os arquivos da pasta do agente (scripts, modelos): ver `ResourceFile.Model`. Ausente = nenhum. */
  files?: IResourceFile[]
  /** Os problemas da importação que ficaram no agente (ver `ImportProblem.Model`). Ausente = nenhum. */
  importIssues?: IImportProblem[]
}

export interface IAgentTerminal {
  timeoutSeconds?: number
  maxOutputChars?: number
}

/** Um trigger: o id, quando usar (uma linha, vai no índice do prompt) e o procedimento (o corpo, carregado sob demanda). */
export interface IAgentTrigger {
  id: string
  when: string
  body: string
}

/** O id de um trigger: minúsculas, dígitos e hífen. */
export const TRIGGER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/

export interface IAgentDiagnostics {
  typecheck?: boolean
  lint?: boolean
  format?: boolean
  /** O tempo de cada ferramenta. Ausente = `DEFAULT_DIAGNOSTICS_SECONDS`. */
  timeoutSeconds?: number
}

export interface IAgentBrowser {
  keepLogin?: boolean
}

/** O agente guarda o login do navegador entre conversas. */
export function keepsBrowserLogin(settings: IAgentBrowser | undefined): boolean {
  return settings?.keepLogin === true
}

export const AGENT_DIAGNOSTICS_BOUNDS = { timeoutSeconds: { min: 5, max: 600 } } as const
export const DEFAULT_DIAGNOSTICS_SECONDS = 60

/** Algum diagnóstico ligado. */
export function diagnosticsOn(settings: IAgentDiagnostics | undefined): settings is IAgentDiagnostics {
  return !!(settings?.typecheck || settings?.lint || settings?.format)
}

export const AGENT_TERMINAL_BOUNDS = { timeoutSeconds: { min: 1, max: 7200 }, maxOutputChars: { min: 500, max: 200_000 } } as const

/** Um provider do agente e os modelos que ele usa ali. */
export interface IAgentTarget {
  /** O id do provider configurado. Os oficiais têm id igual ao protocolo (`claude`, `openai`, `google`). */
  provider: string
  models: string[]
  /** O sandbox do cliente agêntico, nos protocolos que o têm (`SANDBOX_LEVELS`). Ausente = o padrão. */
  sandbox?: TSandboxLevel
  /** Rede liberada dentro do sandbox (`SANDBOX_NETWORK`). Ausente = sem rede. */
  network?: boolean
}

export type TAgentRole = 'subagent'
export const AGENT_ROLES: readonly TAgentRole[] = ['subagent']
