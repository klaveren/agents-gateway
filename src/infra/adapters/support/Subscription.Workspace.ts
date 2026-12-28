import { accessSync, constants, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DEFAULT_DB_PATH } from '@infra/persistence/Sqlite.ConversationRepository'

/**
 * Onde os clientes de ASSINATURA (Codex, Antigravity, Claude Code) rodam.
 *
 * ⛔ CADA CONVERSA NUM DIRETÓRIO VAZIO: esses clientes são agentes de código e tomam o `cwd` como o
 * projeto. Vazio, não há o que ler nem onde escrever; e duas conversas nunca dividem o mesmo.
 */
export function sessionWorkspace(sessionId: string, root = workspacesRoot()): string {
  const dir = join(root, sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'))
  // ⛔ 0700: o `/tmp` é de todos os usuários da máquina; a pasta de uma conversa é só do gateway.
  mkdirSync(root, { recursive: true, mode: 0o700 })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // ⛔ O `mkdir` aceita calado o que JÁ existia: uma pasta (ou um link) que outro usuário da máquina plantou no
  // `/tmp` antes de nós viraria o `cwd` do CLI. Só serve a pasta de verdade, nossa, onde mais ninguém escreve.
  for (const path of [root, dir]) {
    const stat = lstatSync(path)
    const uid = process.getuid?.()
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o022) !== 0)
      throw new Error(`A pasta de trabalho ${path} não é só do gateway (é um link, é de outro usuário ou outros escrevem nela): remova-a e tente de novo.`)
  }
  return dir
}

export function removeSessionWorkspace(sessionId: string, root = workspacesRoot()): void {
  rmSync(join(root, sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')), { recursive: true, force: true })
}

/** No boot: o que sobrou de uma execução anterior. */
export function clearSessionWorkspaces(root = workspacesRoot()): void {
  rmSync(root, { recursive: true, force: true })
}

function workspacesRoot(): string {
  return join(tmpdir(), 'gateway-sub')
}

/**
 * ⛔ O HOME PRÓPRIO DO GATEWAY para Codex e Antigravity, ao lado do banco (`<dados>/codex-home`,
 * `<dados>/antigravity-home`; no macOS o Antigravity é exceção, ver abaixo). O HOME da pessoa traz a configuração DELA — MCPs locais (um `node_repl`
 * que lê o disco), conectores, plugins, regras de permissão — e tudo isso entraria nas conversas dos
 * agentes. Aqui só existe o login, feito pela tela de Providers.
 */
export function subscriptionHome(kind: 'codex' | 'antigravity' | 'claude', env: NodeJS.ProcessEnv = process.env): string {
  const override = (kind === 'codex' ? env.CODEX_SUB_HOME : kind === 'antigravity' ? env.ANTIGRAVITY_HOME : env.CLAUDE_SUB_HOME)?.trim()
  if (override) {
    mkdirSync(resolve(override), { recursive: true })
    return resolve(override)
  }
  // ⛔ ANTIGRAVITY NO macOS: O HOME REAL. O `agy` guarda o login no Keychain, e o Keychain mora no HOME:
  // com um HOME falso o macOS não acha o `login.keychain` e oferece "redefinir" — apagaria o Keychain da
  // pessoa. Vale o login do `agy` dela; o isolamento fica no `--sandbox` e no diretório vazio da conversa.
  // O mesmo vale para o `claude setup-token` no Mac (o login do host mora no Keychain).
  if ((kind === 'antigravity' || kind === 'claude') && process.platform === 'darwin') return homedir()
  const dir = join(dataDir(env), `${kind}-home`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * A pasta de um PROJETO: `<dados>/projects/<id>/` (no pod, no PVC). ⚖️ Persistente e compartilhada pelas
 * conversas do projeto — é onde os agentes dele trabalham, e onde depois moram specs, rules e skills.
 */
export function projectWorkspace(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = projectWorkspacePath(projectId, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** O caminho da pasta do projeto, sem criá-la (para dizer ao agente onde ele opera). */
export function projectWorkspacePath(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), 'projects', projectId.replace(/[^a-z0-9-]/g, '_'))
}

/**
 * ⚖️ ONDE O AGENTE TRABALHA: o agente de projeto, na pasta do projeto (persistente, a mesma em todas as
 * conversas dele); o global, numa pasta vazia por conversa.
 */
export function workspaceFor(projectId: string | undefined, sessionId: string): string {
  return projectId ? projectWorkspace(projectId) : sessionWorkspace(sessionId)
}

/** Onde moram as pastas de conversa dentro do projeto (ver `conversationWorkspace`). */
export const CONVERSATIONS_DIR = join('.tmp', 'conversations')

/**
 * ⛔ A PASTA DE UMA CONVERSA DENTRO DO PROJETO: `<projeto>/.tmp/conversations/<sessão>`. É o `cwd` do CLI do Claude numa conversa
 * de projeto sem repositório. O sandbox do CLI cria no `cwd` arquivos vazios para negar (`package.json`, `.env*`, `.npmrc`…); na
 * raiz do projeto eles quebravam o build de quem morava abaixo (o `package.json` vazio, lido subindo a árvore). Aqui ficam só
 * desta conversa, e a pasta sai no fim do turno se ficou vazia (ver `releaseConversationWorkspace`).
 * ⚖️ Esse modo do CLI agora vai desligado (ver `CLI_PROCESS_ENV`); a pasta por conversa fica, e mantém a raiz limpa.
 */
export function conversationWorkspace(projectId: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(projectWorkspace(projectId, env), CONVERSATIONS_DIR, sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'sem-conversa')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** O HOME de um cliente que espalha dotfiles (o Codex) num projeto: `<projeto>/.home`, e não a raiz da pasta. */
export function projectHome(projectId: string): string {
  const dir = join(projectWorkspace(projectId), '.home')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Apaga a pasta do projeto (o projeto foi apagado). */
export function removeProjectWorkspace(projectId: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(join(dataDir(env), 'projects', projectId.replace(/[^a-z0-9-]/g, '_')), { recursive: true, force: true })
}

/** Dá para gravar na pasta? (No pod, o HOME não dá: `readOnlyRootFilesystem`.) */
export function isWritable(dir: string | undefined): boolean {
  if (!dir) return false
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * A pasta dos dados do gateway: a do banco (no pod, `/app/data`, o PVC).
 *
 * ⚖️ Banco em memória (`:memory:`, os testes) não tem pasta: os dados vão para uma do temporário do sistema, uma por
 * processo — antes iam para a pasta de onde rodou (a raiz do repositório ganhava `projects/`, `files/`, `global/`).
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  const db = env.CONVERSATIONS_DB?.trim()
  // O caminho REAL do temporário (no Mac, `/var` é link para `/private/var`): as travas de pasta comparam caminhos reais.
  if (db === ':memory:') return join(realpathSync(tmpdir()), `agents-gateway-memory-${process.pid}`)
  return dirname(resolve(db && db !== 'off' ? db : DEFAULT_DB_PATH))
}

/** Onde o CLI do Claude guarda configuração e conversas: `<dados>/claude-cli` (no pod, o PVC). O CLI cria a pasta. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), 'claude-cli')
}

const PASSTHROUGH = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME', 'TERM'] as const

/**
 * Onde cada gerenciador de pacotes instala — apontado para o PVC no boot (ver `Persistent.Installs`). Passa
 * para todo subprocesso: é o que faz `npm i -g` ou `cargo install` no Bash de um agente sobreviver ao reboot.
 * Só caminhos, nenhum segredo.
 */
export const INSTALL_PASSTHROUGH = [
  'NPM_CONFIG_PREFIX',
  'npm_config_cache',
  'PYTHONUSERBASE',
  'PIP_CACHE_DIR',
  'UV_TOOL_DIR',
  'UV_TOOL_BIN_DIR',
  'UV_PYTHON_INSTALL_DIR',
  'UV_CACHE_DIR',
  'PIPX_HOME',
  'PIPX_BIN_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOCACHE',
  'GEM_HOME',
] as const

/**
 * ⛔ O ambiente mínimo do subprocesso: nunca o `.env` do gateway (chaves de API, `AUTH_SECRET` — o
 * segredo do JWT —, `SECRETS_KEY`). Só o que um binário precisa para rodar, mais o que cada cliente pede.
 */
export function subscriptionEnv(extra: Record<string, string | undefined>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of [...PASSTHROUGH, ...INSTALL_PASSTHROUGH]) if (env[name]) out[name] = env[name] as string
  for (const [name, value] of Object.entries(extra)) if (value !== undefined) out[name] = value
  return out
}
