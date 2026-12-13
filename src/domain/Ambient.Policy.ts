import { gatewayNotice } from './Gateway.Notice'
import { deprecationLine, IDeprecatedTool } from './Tool.Deprecations'
/**
 * ⚖️ O MÍNIMO QUE O AGENTE SABE SEM GASTAR FERRAMENTA: quem ele é (o id), em que projeto está e onde opera (o diretório).
 * Vai no system prompt, uma vez (ver `composeSystemPrompt`): é estável na sessão. O id da conversa não está aqui — nasce
 * depois da composição e a sessão pode adotar outro — e vai na entrada do modelo (ver `conversationNote`).
 */
export interface IAmbient {
  agentId: string
  /** O projeto da conversa. `own`: o agente é dele, e trabalha na pasta dele. */
  project?: { id: string; name?: string; own: boolean }
  /** Aberta num repositório do projeto (e numa worktree dele). `main`: o repositório principal, na conversa em worktree. */
  repository?: { name: string; worktree?: string; branch?: string; main?: string }
  /**
   * O diretório de operação: o do repositório ou da worktree, senão o do projeto do agente. É o `cwd` das lanes de código
   * (Claude Agent SDK, Codex) e a raiz das ferramentas do gateway (`run_bash`, arquivos). Ausente: a pasta vazia da conversa.
   */
  directory?: string
  /** A pasta PRIVADA do agente e se ele grava nela (ver `agentFolderAccess`). Ausente: ele não a alcança. */
  files?: { dir: string; write: boolean }
  /** As variáveis secretas que o agente pode usar (só os nomes; ver `ResourceSecret.Model`). */
  secrets?: IAmbientSecrets
  /** A conversa tem o board e os planos (ver `ConversationPanel.Model`). */
  panel?: boolean
  /** O agente tem o terminal: a linha da pasta temporária (o `/tmp` dele some a cada comando). */
  terminal?: boolean
  /** O agente fala com outros (`agent:<id>`): a linha do `talk`. */
  talk?: boolean
  /** As ferramentas obsoletas que o prompt dele ainda cita (ver `Tool.Deprecations`): uma linha por uma, com o nome novo. */
  deprecated?: IDeprecatedTool[]
  /** O agente arma vigia nesta conversa (ver `Watch.Model`): a regra de espera cita as ferramentas. Ausente: só a proibição. */
  watch?: boolean
  /** O navegador guarda login por perfil (`browser.keepLogin`): o perfil que esta conversa usa (a pessoa escolhe; o agente não troca). */
  browserProfile?: string
  /** 🖥️ Agente de máquina nesta conversa (ver `IProject.machineAgents`): a pasta de trabalho é só o ponto de partida. */
  machine?: boolean
  /** 🔌 "Agentes alcançam a API deste gateway" está ligado nesta instalação (ver `gatewayReachOn`). Ausente = desligado. */
  gatewayReach?: boolean
}

/** Os NOMES das variáveis secretas: as do agente e as de cada skill ou command que ele pode carregar. */
export interface IAmbientSecrets {
  agent: string[]
  /** As secretas do projeto da conversa (valem para todo agente dele, por baixo das suas). */
  project?: string[]
  resources: Array<{ kind: 'skill' | 'command'; id: string; names: string[] }>
  /** 🔌 Projeto conectado: nomes que a origem declara e esta máquina ainda não cadastrou (`owner` = "agent" ou "skill x"). */
  missing?: Array<{ owner: string; name: string }>
}

/**
 * ⚖️ COMO FALAR COM OUTRO AGENTE: uma ferramenta só, o `talk`. Os agentes procuravam `send_message` (que é de pessoa) e não
 * sabiam que dava para continuar a conversa que a pessoa já tem com o outro agente.
 */
export function talkLine(): string {
  return '- Other agents: use `talk`. With no arguments it lists who you can talk to and your open conversations. `conversation` continues a conversation (including one the person already has with that agent, by the id they give you). `wait: 0` does not wait; the reply arrives later in this conversation. You have no `send_message` or `start_conversation`.'
}

/** ⛔ A porta do próprio gateway é negada aos comandos; sem esta linha o agente só via um `EPERM` e não sabia por quê. */
export const GATEWAY_PORT_LINE =
  '- Network: the gateway\'s own ports (its API and its network gate) are always denied to your commands and the processes they start, even with a network rule. The API port opens only if the admin enables "Agentes alcançam a API deste gateway" (Sistema → Configurações), and then only with the exact rule `localhost:<port>`. A server you start yourself (e.g. in the background) on a port with that exact rule is reachable from your browser and from your other commands once it listens: start the server first, then the command or page that uses it.'

/**
 * ⛔ A WORKTREE É A PASTA DE TRABALHO: desde que o cerco lê o repositório principal (o `package.json` e o `node_modules` da
 * raiz, #640), a Vera passou a rodar testes e scripts nele e recebia `Read-only file system` e `vitest: not found` (26/11).
 */
export function worktreeLine(worktree: string, main: string): string {
  return `- Your working folder is \`${worktree}\`: run tests, builds and scripts there. The main repository \`${main}\` is read-only in this conversation.`
}

/** A seção "## Ambiente" do system prompt. */
export function ambientSection(ambient: IAmbient): string {
  const lines = ['## Environment', `- Agent: ${ambient.agentId}.`]
  const { project, repository, directory } = ambient
  if (project) {
    const label = project.name ? `${project.name} (projectId "${project.id}")` : `projectId "${project.id}"`
    lines.push(project.own || repository ? `- Project: ${label}.` : `- Current project: ${label}. Agents, hooks and conversations you create here belong to this project.`)
  }
  if (repository)
    lines.push(`- Repository: ${repository.name}${repository.worktree ? `, worktree ${repository.worktree}` : ''}${repository.branch ? ` (branch ${repository.branch})` : ''}.`)
  if (ambient.machine && directory)
    lines.push(
      `- Working directory: ${directory} (your starting point). You are a MACHINE AGENT: you can read and write anything the user of this machine can (their home, other repositories, \`/opt\`), use the network without rules and see their processes. Still closed: the gateway's data and configuration, and secrets (\`.env\`, keys). \`sudo\` and anything that deletes data or shuts the machine down stops and asks the person to approve in the conversation (\`sudo\` with their password). If approved it runs outside the sandbox; if refused, do not insist.`,
    )
  else if (!directory) lines.push('- Working directory: an empty folder, for this conversation only.')
  else if (repository?.main)
    lines.push(`- Working directory: ${directory}. You cannot write outside it; its git works (status, commit, push).`, worktreeLine(directory, repository.main))
  else if (repository) lines.push(`- Working directory: ${directory}. You cannot read or write outside it; its git works (status, commit, push).`)
  else lines.push(`- Working directory: ${directory}, persistent and shared by the project's conversations. You cannot read or write outside it.`)
  if (ambient.files) lines.push(agentFolderLine(ambient.files))
  if (ambient.terminal) lines.push(TEMP_LINE)
  if (ambient.terminal && !ambient.gatewayReach) lines.push(GATEWAY_PORT_LINE)
  if (ambient.talk) lines.push(talkLine())
  for (const tool of ambient.deprecated ?? []) lines.push(deprecationLine(tool))
  if (ambient.browserProfile) lines.push(browserProfileLine(ambient.browserProfile))
  lines.push(waitLine(ambient))
  if (ambient.panel)
    lines.push(
      '- Files for the person (CSV, report, image, PDF): use `deliver_file`; they download it with a button in the conversation. They cannot open your folder, so never send a path. A screenshot only for your own view stays in the folder; deliver it to show the person or keep it as proof.',
    )
  if (ambient.panel)
    lines.push(
      '',
      '## Conversation board',
      'The person sees the board (`board`, `plan`) beside the conversation. Its summary comes at the start of each turn: follow it. Keep it up to date without being asked.',
      '- **The board is the source of truth of this conversation.** Before acting, read it (the summary, or `board read`) and work on what it says is in progress or queued. Before ending a turn that worked, close what was delivered (`done` with `note`) and leave nothing `doing` that is not being worked on.',
      '- **One item per request.** Split the message into requests; `add` one item each, with a short title. Never a generic item that lumps them.',
      '- **Item cycle:** started -> `update` status `doing`; delivered -> `done`, with `note` (what) and `links` (PR, file, conversation); stuck -> `blocked`, with the reason. Handed to another agent -> `delegatedTo`. Direction changed -> `set_goal`; agreed -> `decide`; needs the person -> `ask`.',
      "- **An item's steps go in `update_todos`**, not on the board: one in progress at a time; mark each done right away. Keep steps short.",
      '- **Plan:** when the person asks for a plan, strategy or design to approve: `create` (Markdown body: context, approach, risks, out of scope; steps), then `submit`. They decide on the board; the decision arrives at the start of the next turn. Changes asked -> `update`, `submit` again. Approved in the chat instead -> `approve`, `note` quoting them. Approved -> each step is a board item (run it with `board`; the plan follows its items). More that belongs to it -> `add_steps` (new items at once). A new subject -> another plan. Finished or abandoned outside the items -> `close`. Never give a request that becomes a plan or plan step its own board item ("Write the plan", "Add X to the plan"): the step already is the item.',
    )
  if (ambient.secrets) lines.push('', secretsSection(ambient.secrets))
  return lines.join('\n')
}

/** O perfil de login do navegador desta conversa: só a pessoa o troca. */
export function browserProfileLine(profile: string): string {
  return `- Browser logins: this conversation uses the saved browser profile "${profile}" (its own logins). Switch or create one with \`browser_profile\` (closes this conversation's browser). Busy means in use by another conversation ("principal" is never taken from one; a named profile only while that conversation runs a turn): pick or create another profile; never ask the person. Idle browsers close after 15 min and reopen in the same profile (logins stay).`
}

/** O aviso de que a pessoa trocou o perfil do navegador depois da abertura (entra uma vez na entrada do modelo). */
export function browserProfileChangedNote(profile: string): string {
  return gatewayNotice(`the person set this conversation's browser profile to "${profile}" (its own saved logins).`)
}

/**
 * ⛔ A PROMESSA VAZIA: o agente só fala quando recebe mensagem, e "quando terminar eu te aviso" sem nada conferindo deixava
 * a pessoa esperando um aviso que não vinha. Todo agente recebe a proibição; quem arma vigia recebe o caminho.
 */
export function waitLine(ambient: Pick<IAmbient, 'watch' | 'terminal'>): string {
  const head = '- You never return to this conversation on your own: you only speak when you receive a message.'
  if (!ambient.watch)
    return `${head} Never promise to notify later ("I'll tell you when…"): nothing brings you back. State what is still pending and that the person must ask again.`
  const tools = ambient.terminal
    ? '`watch_start` (a command checks periodically; the conversation resumes when it exits 0) or `wake_me` (wakes you at a set time, for what only a tool can see)'
    : '`wake_me` (wakes this conversation at a set time; you check and continue)'
  return `${head} To wait for something: if short (up to a few minutes), wait INSIDE the turn and check before replying; if long, set a watch: ${tools}. Promise "I'll tell you when…" only with the watch set; otherwise say the person must ask again.`
}

/**
 * ⛔ As variáveis secretas: o agente sabe o NOME e usa `$NOME` no terminal; o valor nunca passa por ele. Imprimir é recusado
 * e o que sair com o valor é mascarado.
 */
function secretsSection(secrets: IAmbientSecrets): string {
  const lines = [
    '## Secret variables',
    'They are in your commands\' environment: use `$NAME` (e.g. `curl -H "Authorization: Bearer $NAME"`). Never print them, copy them to a file or pass them to the model; the value is deliberately not shown here. Missing one? Ask with `request_secret`.',
    'In the browser (`browser_type`, `browser_fill_form`), a value that is exactly `$NAME` is replaced by the gateway with the secret before it is typed: that is how you log in. Never type a password you read or were told in chat.',
  ]
  if (secrets.agent.length) lines.push(`- Yours: ${secrets.agent.map((name) => `\`${name}\``).join(', ')}.`)
  if (secrets.project?.length) lines.push(`- Project: ${secrets.project.map((name) => `\`${name}\``).join(', ')}.`)
  for (const resource of secrets.resources)
    lines.push(`- ${resource.kind === 'skill' ? 'Skill' : 'Command'} ${resource.id} (valid once loaded): ${resource.names.map((name) => `\`${name}\``).join(', ')}.`)
  if (secrets.missing?.length)
    lines.push(
      `- Missing on this machine (declared by the origin project, no value registered here): ${secrets.missing.map((item) => `\`${item.name}\` (${item.owner})`).join(', ')} — ask with \`request_secret\`; do not run commands that need them before.`,
    )
  return lines.join('\n')
}

/**
 * O id da conversa, na ENTRADA do modelo: no primeiro turno e quando o histórico do modelo recomeça (repasse, compactação,
 * retomada). ⛔ Não é gravado, não aparece na tela, não entra na transcrição: é do sistema, não da pessoa.
 */
export function conversationNote(conversationId: string): string {
  return gatewayNotice(`conversation id: ${conversationId}`)
}

/** Os nomes das variáveis secretas do ambiente, numa lista só (as do agente, as do projeto e as de cada skill/command). */
export function secretNamesOf(secrets: IAmbientSecrets | undefined): string[] {
  if (!secrets) return []
  return [...new Set([...secrets.agent, ...(secrets.project ?? []), ...secrets.resources.flatMap((resource) => resource.names)])].sort()
}

/**
 * 🔑 AS VARIÁVEIS SECRETAS MUDARAM DEPOIS QUE A CONVERSA ABRIU. O valor já entra no terminal a cada turno (ver
 * `ResourceSecrets.envFor`), mas a lista de NOMES do prompt é a da abertura: sem o aviso, o agente lia a lista velha e
 * dizia que a variável nova não existia (o Zeus, 18/11, com o `E2E_PROVIDER_PASSWORD`). Só na entrada do modelo.
 * `before` ausente (conversa de antes deste aviso) = diz a lista inteira de agora, uma vez.
 */
export function secretsChangedNote(before: readonly string[] | undefined, now: readonly string[]): string {
  const code = (names: readonly string[]) => names.map((name) => `\`${name}\``).join(', ')
  if (!before)
    return now.length
      ? gatewayNotice(`Secret variables now in your commands' environment (use \`$NAME\`; this list supersedes the one at the start of the conversation): ${code(now)}.`)
      : ''
  const added = now.filter((name) => !before.includes(name))
  const removed = before.filter((name) => !now.includes(name))
  if (!added.length && !removed.length) return ''
  const parts = [added.length ? `new, already in your commands' environment (use \`$NAME\`): ${code(added)}` : '', removed.length ? `removed: ${code(removed)}` : ''].filter(
    Boolean,
  )
  return gatewayNotice(`Secret variables changed since the conversation started: ${parts.join('; ')}. This supersedes the list at the start.`)
}

/**
 * ⚖️ O MCP QUE NÃO RESPONDEU NO COMEÇO DO TURNO: as ferramentas dele não vieram. Sem o aviso, o agente concluía "não tenho
 * acesso" e travava o pedido (a Maya, 16/11). Só na entrada do modelo, como o painel.
 */
export function mcpDownNote(servers: readonly string[]): string {
  const list = servers.map((id) => `\`${id}\``).join(', ')
  return gatewayNotice(
    `MCP server down right now: ${list}. Its tools did not load this turn. This is an outage, not missing access. If you need them, tell the person; the gateway retries next turn.`,
  )
}

/**
 * ⚖️ O MCP QUE VOLTOU: esta conversa o viu fora (uma ferramenta falhou, ou o aviso acima num turno anterior). Sem isto o
 * agente seguia acreditando no "indisponível" que registrou. Uma vez por volta.
 */
export function mcpBackNote(servers: readonly string[]): string {
  const list = servers.map((id) => `\`${id}\``).join(', ')
  return gatewayNotice(`MCP ${list} ${servers.length === 1 ? 'is' : 'are'} back; you can use ${servers.length === 1 ? 'its' : 'their'} tools again.`)
}

/**
 * ⛔ A pasta PRIVADA do agente, como ele a recebe: é dele, persistente e só dele (nenhum outro agente a alcança), e vale
 * em todas as conversas dele, de qualquer pessoa. Grava só com Escrever arquivos (`write`).
 */
export function agentFolderLine(files: { dir: string; write: boolean }): string {
  const use = files.write
    ? 'Read and write your scripts, notes and working data there (absolute path, via file tools or the terminal).'
    : 'Read and run your scripts and templates from it (read-only for you: writing requires Escrever arquivos).'
  return `- Your folder: ${files.dir}. Private to you; no other agent sees it. It persists across all your conversations, with any person: never store there what one person must not see from another. ${use} Whoever maintains the gateway may also place files in it.`
}

/**
 * ⚖️ O terminal roda isolado: o `/tmp` dele é novo a cada comando (o arquivo gravado num some no seguinte), e os agentes
 * gastavam tentativas nisso. O `$TMPDIR` persiste (fica na pasta do projeto, fora do git).
 */
export const TEMP_LINE =
  "- Temporary files: use `$TMPDIR` (the project's tmp folder, persists across terminal commands). The terminal's `/tmp` is private and vanishes when the command ends: anything written there is gone in the next command."
