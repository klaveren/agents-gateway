import { homedir } from 'node:os'
import { constants as fsc, existsSync, lstatSync, realpathSync } from 'node:fs'
import { FileHandle, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createContext, Script } from 'node:vm'
import {
  DELIVER_FILE_TOOL,
  DELIVERED_FILE_MAX_BYTES,
  DELIVERED_FILES_PER_CONVERSATION,
  deliveredNote,
  fileName,
  IConversationFile,
  mimeOf,
} from '@domain/models/ConversationFile.Model'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { isSecretPath, pathMatches, SECRET_TEMPLATES } from '@domain/Permission.Policy'
import { pagedText, readBudgetChars } from '@domain/Reading.Policy'
import { dataDir } from '@infra/adapters/support/Subscription.Workspace'
import { ILocalTool, IToolResult } from './Tool.Types'
import { globWalk, IGlobWalk } from './Glob.Walk'
import { gatewayInstallPaths } from '@infra/workspace/Gateway.Install'
import { agentFolderOwner, globalResourcesDir, isResourceFilePath } from '@infra/workspace/Resource.Files'

export interface IFileToolDeps {
  /** A pasta-raiz onde as tools podem mexer, por chamada (a pasta do projeto da conversa). */
  rootFor: (context?: IExecutionContext) => string
  /**
   * As permissões (ver `Permission.Policy`): o motivo da negação para ler ou escrever o caminho (relativo à raiz), ou
   * nada se pode. `log`: registra a decisão (no arquivo pedido, sim; em cada item de uma listagem, não). Ausente = sem
   * permissões (só a raiz e a lista protegida valem).
   */
  access?: (context: IExecutionContext | undefined, kind: 'read' | 'write', path: string, log: boolean) => string | undefined
  /** ⚡ Roda um trecho síncrono com as regras lidas uma vez (ver `PermissionsService.steady`). Ausente = lidas a cada item. */
  steady?: <T>(fn: () => T) => T
  /**
   * ⛔ A PASTA PRIVADA do agente da conversa e o que ele faz nela (ver `agentFolderAccess`): alcançada pelo caminho
   * absoluto (ou de dentro da raiz), pela capacidade e sem regra. A de outro agente é recusada sempre.
   */
  ownFolder?: (context?: IExecutionContext) => IOwnFolder | undefined
  /** O `$TMPDIR` do agente quando a raiz é uma worktree (ver `ownScratch`): vale como a pasta privada, só pelo caminho absoluto. */
  scratch?: (context?: IExecutionContext) => IOwnFolder | undefined
  /**
   * ⛔ As pastas de arquivos das skills e commands que outro projeto COMPARTILHOU com o da conversa: SÓ LEITURA (read_file,
   * list_files, search_files, pelo caminho absoluto), sem regra; a escrita nunca as alcança. Ausente = nenhuma.
   */
  sharedFolders?: (context?: IExecutionContext) => readonly string[]
  /**
   * 📸 A pasta onde o navegador do agente grava capturas e downloads (a `.tmp` do projeto da conversa): o ARQUIVO direto nela
   * se lê e se entrega sem regra, como no terminal. As subpastas (o `$TMPDIR` de cada agente, as conversas) ficam de fora.
   */
  captureDir?: (context?: IExecutionContext) => string | undefined
  /**
   * 🖥️ O agente da conversa é de máquina (ver `IProject.machineAgents`): o caminho ABSOLUTO fora da raiz vale (a raiz da
   * chamada vira `/`), com os dados e a configuração do gateway ainda protegidos (`deniedPath`). Ausente = não.
   */
  machine?: (context?: IExecutionContext) => boolean
  /** O tempo total da regex numa busca (ver `SEARCH_TOTAL_MS`). */
  searchBudgetMs?: number
}

export interface IOwnFolder {
  dir: string
  /** É o `$TMPDIR` do agente (ver `ownScratch`), não a pasta privada dele. */
  scratch?: true
  read: boolean
  write: boolean
}

const READ_SLICE_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_LINE_LIMIT = 2000
const WRITE_MAX_BYTES = 1024 * 1024
const SEARCH_FILE_MAX_BYTES = 1024 * 1024
const LIST_MAX = 500
const SEARCH_MAX = 200
const SEARCH_PATTERN_MAX_CHARS = 1000
/**
 * O tempo da regex: `WINDOW` é o teto de UMA chamada (o servidor fica parado durante ela: é o freio da regex de retrocesso);
 * `TOTAL`, o da busca inteira, com o servidor atendendo os outros entre uma janela e outra.
 * ⚖️ Até 27/12 havia só 1,5 s para a busca inteira: num projeto grande, `streamshop|liveshop` acabava em "expressão lenta demais", e
 * o que já tinha sido achado era jogado fora (14 de 570 buscas numa semana, na .4). Agora o total é maior, o parcial é entregue, e a
 * expressão só leva a culpa quando estoura a chamada. Sinal de falha: `too slow` numa expressão simples.
 */
const SEARCH_WINDOW_MS = 1500
const SEARCH_TOTAL_MS = 6000
/** Quantos arquivos o `search_files` lê juntos (e casa numa chamada só da regex). */
const SEARCH_WINDOW = 64

const MATCH_BOX = createContext({ regex: undefined, lines: undefined, max: 0 })
const MATCH_LINES = new Script('(() => { const hits = []; for (let i = 0; i < lines.length && hits.length < max; i++) if (regex.test(lines[i])) hits.push(i); return hits })()')

/**
 * ⛔ A regex do `search_files` é do agente e roda no processo do gateway, que é um só para todas as conversas: uma
 * regex de retrocesso exponencial (`(a+)+$`) o pararia inteiro. Por isso ela roda com prazo: o `timeout` do `vm`
 * interrompe a regex no meio. Devolve os índices das linhas que casam (no máximo `max`); `undefined` se o prazo acabou.
 */
export function matchingLines(regex: RegExp, lines: readonly string[], max: number, timeoutMs: number): number[] | undefined {
  if (timeoutMs < 1) return undefined
  Object.assign(MATCH_BOX, { regex, lines, max })
  try {
    return Array.from(MATCH_LINES.runInContext(MATCH_BOX, { timeout: Math.ceil(timeoutMs) }) as number[])
  } catch (error: unknown) {
    if ((error as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return undefined
    throw error
  } finally {
    Object.assign(MATCH_BOX, { regex: undefined, lines: undefined })
  }
}
const LINE_MAX_CHARS = 200
const BINARY_SNIFF_BYTES = 8 * 1024
const SKIPPED_DIRS = new Set(['node_modules', '.git'])

/** O caminho real do alvo; se ele não existe, o do ancestral mais próximo que existe + o resto. */
/** O caminho canônico (links resolvidos; o que ainda não existe, pelo ancestral que existe). */
export function realOf(target: string): string {
  const hit = realMemo?.get(target)
  if (hit !== undefined) return hit
  const real = realOfDisk(target)
  // O real do real é ele mesmo: a conferência seguinte (`deniedPath` sobre o que o `resolveInside` devolveu) não vai ao disco.
  realMemo?.set(target, real).set(real, real)
  return real
}

/**
 * ⚡ O `realOf` lembrado durante um trecho SÍNCRONO (`withRealMemo`): numa listagem, cada caminho conferia de novo a raiz,
 * a pasta de dados e a de recursos globais (~45 µs por arquivo, 4,5 s em 100 mil, com o servidor parado). Síncrono de
 * propósito: nada do disco muda de lugar no meio, e o que está lembrado morre no fim do trecho.
 */
let realMemo: Map<string, string> | undefined

function withRealMemo<T>(fn: () => T): T {
  const outer = realMemo
  realMemo = outer ?? new Map()
  try {
    return fn()
  } finally {
    realMemo = outer
  }
}

/** Quantos caminhos uma listagem confere por volta do loop do servidor (entre um bloco e outro, o loop atende os outros). */
const CHECK_CHUNK = 500
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Os caminhos que passam em `check`, conferidos em blocos com o `realOf` lembrado e uma volta do loop entre blocos. */
async function checkedInChunks<T>(names: readonly string[], check: (name: string) => T | undefined, steady: <R>(fn: () => R) => R = (fn) => fn()): Promise<T[]> {
  const out: T[] = []
  for (let at = 0; at < names.length; at += CHECK_CHUNK) {
    if (at) await yieldLoop()
    steady(() =>
      withRealMemo(() => {
        for (const name of names.slice(at, at + CHECK_CHUNK)) {
          const item = check(name)
          if (item !== undefined) out.push(item)
        }
      }),
    )
  }
  return out
}

function realOfDisk(target: string): string {
  const rest: string[] = []
  let current = target
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    rest.unshift(basename(current))
    current = parent
  }
  let real = current
  try {
    real = realpathSync(current)
  } catch {
    // sem permissão ou corrida: fica o caminho como está, e a conferência de pasta decide
  }
  return join(real, ...rest)
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** ⛔ O caminho (relativo à raiz ou absoluto) só vale se, resolvidos os symlinks, continua dentro da raiz. */
export function resolveInside(root: string, path: string): string | undefined {
  if (typeof path !== 'string' || path.includes('\0')) return undefined
  const realRoot = realOf(resolve(root))
  const target = realOf(resolve(realRoot, path))
  return isInside(realRoot, target) ? target : undefined
}

/** ⛔ Os arquivos sempre protegidos: segredos e o dado interno do gateway (fora da raiz das tools). */
export function deniedPath(absPath: string, root: string, machine = false): string | undefined {
  // ⛔ Sem distinção de caixa: no disco do Mac (APFS) `.ENV` é o `.env` e `.GIT/config` é o `.git/config`.
  const name = basename(absPath).toLowerCase()
  // Modelo (`.env.example`, `.sample`, `.template`, `.dist`) não é segredo: é versionado e o engenheiro o edita.
  if ((name === '.env' || name.startsWith('.env.')) && !SECRET_TEMPLATES.some((template) => pathMatches(template, name))) return 'environment file'
  if (name.endsWith('.key') || name.endsWith('.pem')) return 'key file'
  if (name.startsWith('id_rsa')) return 'SSH key'
  if (name.startsWith('secrets.')) return 'secrets file'
  // As credenciais de um comando (Projeto → Contas): o comando as usa; a ferramenta de arquivo não as lê.
  if (/(^|[\\/])\.home[\\/]\.accounts([\\/]|$)/i.test(absPath)) return 'account credentials'
  // O `.git` por dentro (config, hooks, objetos) é do git: editar à mão quebraria o repositório ou plantaria um hook.
  if (/(^|[\\/])\.git([\\/]|$)/i.test(absPath)) return 'git internals'
  const real = realOf(resolve(absPath))
  // Os arquivos de recurso globais se LEEM (a gravação é recusada à parte: `isResourceFilePath`).
  if (isInside(realOf(dataDir()), real) && !isInside(realOf(resolve(root)), real) && !isInside(realOf(globalResourcesDir()), real)) return 'gateway data'
  // 🖥️ No agente de máquina a raiz é `/`: a pasta de dados vale pelo que é dela (só os projetos se alcançam), e a configuração
  // do gateway (no Mac, `config.env` e a chave) nunca.
  if (machine && isInside(realOf(dataDir()), real) && !isInside(realOf(join(dataDir(), 'projects')), real) && !isInside(realOf(globalResourcesDir()), real)) return 'gateway data'
  // ⛔ A instalação do gateway (configuração, LaunchAgent, a pasta de onde roda com o `dist/`, o app): a MESMA lista do cerco
  // de máquina (`gatewayInstallPaths`). Gravar ali roda fora do cerco no próximo início; ler dá a configuração. Nunca a que
  // contém a raiz da chamada (num servidor de desenvolvimento, a casa de quem roda).
  if (machine && gatewayInstallPaths().some((path) => isInside(realOf(path), real) && !isInside(realOf(path), realOf(resolve(root))))) return 'gateway installation'
  return undefined
}

const fail = (result: string): IToolResult => ({ status: 'error', result })
const toMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * ONDE o caminho mora: na pasta privada do agente (pelo caminho absoluto dela) ou na raiz de trabalho. Na pasta dele, o
 * que se mostra é o caminho absoluto (o relativo seria lido como da raiz).
 */
function placeOf(
  deps: IFileToolDeps,
  context: IExecutionContext | undefined,
  path: unknown,
  reading = false,
): { root: string; own?: IOwnFolder; shared?: true; machine?: true; protect?: true; show: (abs: string) => string } {
  const own = deps.ownFolder?.(context)
  const root = deps.rootFor(context)
  // 🖥️ O agente de máquina: o caminho absoluto fora da raiz tem a raiz `/` (os dados do gateway seguem protegidos).
  if (typeof path === 'string' && isAbsolute(path) && deps.machine?.(context) && !isInside(realOf(resolve(root)), realOf(resolve(path))))
    return { root: '/', ...(own ? { own } : {}), machine: true, show: (abs) => abs }
  if (own && typeof path === 'string' && isAbsolute(path) && isInside(realOf(resolve(own.dir)), realOf(resolve(path))))
    return { root: realOf(resolve(own.dir)), own, show: (abs) => abs }
  if (typeof path === 'string' && isAbsolute(path)) {
    const scratch = deps.scratch?.(context)
    if (scratch && isInside(scratch.dir, realOf(resolve(path)))) return { root: scratch.dir, own: scratch, show: (abs) => abs }
  }
  // ⛔ Só LEITURA: a pasta de um item compartilhado com o projeto vira a raiz da chamada (nada fora dela). Escrever nunca entra aqui.
  if (reading && typeof path === 'string' && isAbsolute(path)) {
    const target = realOf(resolve(path))
    const folder = deps
      .sharedFolders?.(context)
      ?.map((dir) => realOf(resolve(dir)))
      .find((dir) => isInside(dir, target))
    if (folder) return { root: folder, shared: true, show: (abs) => abs }
  }
  // 📸 A captura do navegador: só o arquivo direto na pasta dele vira a raiz da leitura (nunca uma subpasta).
  if (reading && typeof path === 'string') {
    const target = realOf(resolve(isAbsolute(path) ? path : resolve(root, path)))
    if (isCapture(deps.captureDir?.(context), target))
      return isAbsolute(path) ? { root: dirname(target), shared: true, show: (abs) => abs } : { root, shared: true, show: (abs) => relOf(root, abs) }
  }
  // 🖥️ O agente de máquina DENTRO da raiz (a casa, num Mac com os dados do gateway nela): a proteção dele vale também (`protect`);
  // as regras seguem recebendo o caminho relativo.
  return { root, ...(own ? { own } : {}), ...(deps.machine?.(context) ? { protect: true as const } : {}), show: (abs) => relOf(root, abs) }
}

/** 📸 O caminho (real) é uma captura do navegador: um arquivo comum direto na pasta dele. A mesma conferência nas nativas do Claude. */
export function isCapture(dir: string | undefined, real: string): boolean {
  return !!dir && dirname(real) === realOf(resolve(dir)) && isPlainFile(real)
}

/** 📸 Arquivo comum (não pasta, não link) e que não é segredo: o que a captura do navegador pode ser. */
function isPlainFile(abs: string): boolean {
  try {
    return lstatSync(abs).isFile() && !isSecretPath(basename(abs))
  } catch {
    return false
  }
}

/** ⛔ A pasta de agente onde o caminho mora: a do próprio (`mine`), a de outro (`other`) ou nenhuma. */
function folderOf(abs: string, own: IOwnFolder | undefined): 'mine' | 'other' | undefined {
  // ⚡ Fora da pasta de dados (pelo nome e pelo real) não há pasta de agente: sem resolver de novo a pasta de dados por arquivo.
  const data = dataDir()
  if (!abs.startsWith(data + sep) && !abs.startsWith(realOf(data) + sep)) return undefined
  if (own?.scratch && isInside(own.dir, abs)) return 'mine'
  const owner = agentFolderOwner(abs)
  if (!owner) return undefined
  return own && realOf(resolve(owner.dir)) === realOf(resolve(own.dir)) ? 'mine' : 'other'
}

/** O caminho já conferido (dentro da raiz e não protegido) ou o erro pronto. `write`: também fora das pastas só leitura. */
function guard(
  root: string,
  path: unknown,
  permit?: (rel: string) => string | undefined,
  write = false,
  own?: IOwnFolder,
  shared = false,
  machine = false,
  protect = machine,
): { abs: string } | { error: IToolResult } {
  if (typeof path !== 'string' || !path.trim()) return { error: fail('path is required.') }
  const abs = resolveInside(root, path)
  if (!abs) return { error: fail('path is outside the allowed folder') }
  const reason = deniedPath(abs, root, machine || protect)
  if (reason) return { error: fail(`${reason}: this file is protected`) }
  // ⛔ A pasta privada: a de outro agente nunca; a própria pela capacidade, sem regra.
  const folder = folderOf(abs, own)
  if (folder === 'other') return { error: fail('private folder of another agent: only that agent reaches it') }
  if (folder === 'mine') {
    if (write && !own!.write) return { error: fail('your folder is read-only for you: writing in it needs the Write files capability') }
    if (!own!.read) return { error: fail('your folder needs the Read files capability') }
    return { abs }
  }
  if (write && isResourceFilePath(abs)) return { error: fail('resource files are read-only: they are edited in the gateway (the skill, command or agent page)') }
  // A pasta compartilhada é lida sem regra (como a global): o gateway a mantém, e a raiz da chamada já é ela.
  if (shared && !write) return { abs }
  // 🖥️ Fora da raiz (agente de máquina), a regra recebe o caminho absoluto: as do sistema e as absolutas casam por ele.
  const denied = permit?.(machine ? abs : relOf(root, abs))
  if (denied) return { error: fail(`Not permitted: ${denied}`) }
  return { abs }
}

/** Um item de uma listagem que se pode mostrar: não protegido, fora da pasta de outro agente e liberado pela regra (ou da própria pasta). */
function listable(abs: string | undefined, root: string, own: IOwnFolder | undefined, permitted: (abs: string) => boolean, machine = false): abs is string {
  // ⛔ A mesma proteção da leitura (`deniedPath`, com a do agente de máquina): listar e buscar não mostram o que ler recusa.
  if (!abs || deniedPath(abs, root, machine)) return false
  const folder = folderOf(abs, own)
  if (folder === 'other') return false
  return folder === 'mine' ? !!own?.read : permitted(abs)
}

const relOf = (root: string, abs: string) => relative(realOf(resolve(root)), abs) || '.'

/**
 * ⛔ Abre o arquivo JÁ CONFERIDO (`abs`, real) sem confiar no nome: `O_NOFOLLOW` (o último componente não pode ser link) e,
 * com o fd na mão, confere que o nome ainda é este mesmo arquivo (`lstat` com dev/ino do `fstat`) e que a pasta-mãe continua
 * sendo a conferida (um componente do meio virou link, o `realpath` muda). Tudo é lido/gravado pelo fd, nunca pelo nome.
 */
async function openChecked(abs: string, flags: number, mode?: number): Promise<{ handle: FileHandle; size: number }> {
  const handle = await open(abs, flags | fsc.O_NOFOLLOW, mode)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('not a file')
    const [named, parent] = await Promise.all([lstat(abs), realpath(dirname(abs))])
    if (parent !== dirname(abs) || !named.isFile() || named.dev !== info.dev || named.ino !== info.ino) throw new Error('path changed while opening: refused')
    return { handle, size: info.size }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** Binário = byte NUL nos primeiros 8 KB (lidos do fd já aberto). */
async function isBinary(handle: FileHandle): Promise<boolean> {
  const buffer = Buffer.alloc(BINARY_SNIFF_BYTES)
  const { bytesRead } = await handle.read(buffer, 0, BINARY_SNIFF_BYTES, 0)
  return buffer.subarray(0, bytesRead).includes(0)
}

/**
 * ⛔ Grava num temporário (`O_EXCL|O_NOFOLLOW`) ao lado e renomeia sobre o destino: o `rename` troca o nome (se virou
 * link, o link é que é trocado, nada é seguido). Se a pasta-mãe mudou, o temporário não está lá e o rename falha.
 */
async function writeChecked(abs: string, content: string | Buffer): Promise<void> {
  let mode = 0o644
  try {
    const existing = await lstat(abs)
    if (existing.isFile()) mode = existing.mode & 0o777
  } catch {
    // novo
  }
  const temp = join(dirname(abs), `.${basename(abs)}.${randomBytes(6).toString('hex')}.tmp`)
  const handle = await open(temp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, mode)
  try {
    await (typeof content === 'string' ? handle.writeFile(content, 'utf8') : handle.writeFile(content))
    await handle.chmod(mode)
    if ((await realpath(dirname(abs))) !== dirname(abs)) throw new Error('path changed while writing: refused')
  } catch (error) {
    await handle.close()
    await unlink(temp).catch(() => undefined)
    throw error
  }
  await handle.close()
  try {
    await rename(temp, abs)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

// ⛔ Teto da varredura: o padrão vem do agente, e "tudo" numa pasta com milhões de arquivos enchia a memória do gateway.
const WALK_MAX = 100_000
const WALK_CAPPED = `scan stopped at ${WALK_MAX} entries: narrow \`path\` or the pattern`

/**
 * Percorre o glob sem entrar em node_modules/.git e devolve só caminhos relativos ao cwd (em paralelo: `Glob.Walk`).
 * ⛔ O padrão é relativo à pasta pedida: absoluto ou com `..` fazia o gateway varrer o disco do servidor fora do projeto
 * (o resultado era descartado depois, mas a varredura já tinha acontecido).
 */
async function walk(cwd: string, pattern: string): Promise<IGlobWalk> {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw new Error('the pattern must be relative, without `..` (use `path` to choose the folder)')
  return globWalk(cwd, pattern, { skip: SKIPPED_DIRS, max: WALK_MAX })
}

function numbered(lines: string[], first: number): string {
  return lines.map((line, index) => `${String(first + index).padStart(5)}\t${line}`).join('\n')
}

function readFileTool(deps: IFileToolDeps): ILocalTool {
  return {
    origin: 'local',
    name: 'read_file',
    description:
      'Reads a text file of the project folder, lines numbered. Without limit: the whole file (from offset) in parts, up to a reading ceiling; past it, the answer gives the offset to continue. Refuses binaries.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project folder' },
        offset: { type: 'number', description: 'First line (1-based, default 1)' },
        limit: { type: 'number', description: 'Lines to read (default all, up to the ceiling)' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const { root, own, shared, machine, protect, show } = placeOf(deps, context, args.path, true)
      const checked = guard(root, args.path, (rel) => deps.access?.(context, 'read', rel, true), false, own, !!shared, !!machine, !!(machine || protect))
      if ('error' in checked) return checked.error
      try {
        const { handle, size } = await openChecked(checked.abs, fsc.O_RDONLY)
        let text: string
        try {
          if (size > READ_SLICE_MAX_BYTES) return fail('file is larger than 5 MB')
          if (await isBinary(handle)) return fail('binary file: cannot be read as text')
          text = await handle.readFile('utf8')
        } finally {
          await handle.close()
        }
        const lines = text.split('\n')
        const offset = Math.max(1, Math.floor(Number(args.offset)) || 1)
        if (offset > lines.length) return fail(`offset ${offset} is past the end of the file (${lines.length} lines)`)
        // 📖 Sem `limit`: o arquivo inteiro a partir do `offset`, em partes, até o teto da leitura (ver `Reading.Policy`).
        if (args.limit === undefined) {
          const paged = pagedText(
            numbered(lines.slice(offset - 1), offset),
            context?.readBudgetChars ?? readBudgetChars(),
            (line) => `Continue com read_file (path: ${String(args.path)}, offset: ${offset + line - 1}).`,
          )
          return { status: 'success', result: paged.text }
        }
        const limit = Math.max(1, Math.floor(Number(args.limit)) || DEFAULT_LINE_LIMIT)
        const slice = lines.slice(offset - 1, offset - 1 + limit)
        const more = offset - 1 + limit < lines.length ? `\n… ${lines.length - (offset - 1 + limit)} more lines` : ''
        return { status: 'success', result: numbered(slice, offset) + more }
      } catch (error: unknown) {
        return fail(`Could not read ${show(checked.abs)}: ${toMessage(error)}`)
      }
    },
  }
}

function listFilesTool(deps: IFileToolDeps): ILocalTool {
  return {
    origin: 'local',
    name: 'list_files',
    description: `Lists project files matching a glob, sorted, relative paths, max ${LIST_MAX}. Skips node_modules and .git.`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob, e.g. "**/*.ts"' },
        path: { type: 'string', description: 'Folder relative to the project folder (default: it)' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const { root, own, shared, machine, protect, show } = placeOf(deps, context, args.path, true)
      const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : ''
      if (!pattern) return fail('pattern is required.')
      const checked = guard(root, args.path ?? '.', undefined, false, own, !!shared, !!machine, !!(machine || protect))
      if ('error' in checked) return checked.error
      try {
        const walked = await walk(checked.abs, pattern)
        const names = await checkedInChunks(
          walked.names,
          (name) => {
            const abs = resolveInside(root, join(checked.abs, name))
            return listable(abs, root, own, (item) => !!shared || !deps.access?.(context, 'read', relOf(root, item), false), !!(machine || protect)) ? show(abs) : undefined
          },
          deps.steady,
        )
        const note = walked.capped ? `\n(${WALK_CAPPED})` : ''
        if (!names.length) return { status: 'success', result: `No files match.${note}` }
        const shown = names.slice(0, LIST_MAX).join('\n')
        return { status: 'success', result: (names.length > LIST_MAX ? `${shown}\n… ${names.length - LIST_MAX} more` : shown) + note }
      } catch (error: unknown) {
        return fail(`Could not list files: ${toMessage(error)}`)
      }
    },
  }
}

function searchFilesTool(deps: IFileToolDeps): ILocalTool {
  return {
    origin: 'local',
    name: 'search_files',
    description: `Searches project file contents with a JavaScript regex. Returns "path:line: text" (max ${SEARCH_MAX} matches). Skips binary, large, protected files, node_modules and .git.`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression' },
        path: { type: 'string', description: 'Folder relative to the project folder (default: it)' },
        glob: { type: 'string', description: 'Only files matching this glob (default "**/*")' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const { root, own, shared, machine, protect, show } = placeOf(deps, context, args.path, true)
      const source = typeof args.pattern === 'string' ? args.pattern : ''
      if (!source) return fail('pattern is required.')
      if (source.length > SEARCH_PATTERN_MAX_CHARS) return fail(`pattern is too long (limit ${SEARCH_PATTERN_MAX_CHARS} characters).`)
      let regex: RegExp
      try {
        regex = new RegExp(source)
      } catch (error: unknown) {
        return fail(`invalid regular expression: ${toMessage(error)}`)
      }
      const checked = guard(root, args.path ?? '.', undefined, false, own, !!shared, !!machine, !!(machine || protect))
      if ('error' in checked) return checked.error
      const fileGlob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '**/*'
      try {
        const matches: string[] = []
        let truncated = false
        let budget = deps.searchBudgetMs ?? SEARCH_TOTAL_MS
        let stopped = ''
        const walked = await walk(checked.abs, fileGlob)
        const permitted = (item: string) => !!shared || !deps.access?.(context, 'read', relOf(root, item), false)
        // ⚡ Em janelas: os arquivos da janela são lidos juntos e casados numa chamada só da regex. Um por vez, cada
        // arquivo esperava ~6 voltas do loop do servidor, e o prazo do `vm` (~40 µs por chamada) esgotava o orçamento
        // da regex em ~40 mil arquivos sem casar nada. O resultado segue a ordem dos caminhos.
        const allowed = await checkedInChunks(
          walked.names,
          (name) => {
            const abs = resolveInside(root, join(checked.abs, name))
            return listable(abs, root, own, permitted, !!(machine || protect)) ? abs : undefined
          },
          deps.steady,
        )
        for (let at = 0; at < allowed.length && !truncated; at += SEARCH_WINDOW) {
          const read = (
            await Promise.all(
              allowed.slice(at, at + SEARCH_WINDOW).map(async (abs) => {
                try {
                  const { handle, size } = await openChecked(abs, fsc.O_RDONLY)
                  try {
                    if (size > SEARCH_FILE_MAX_BYTES || (await isBinary(handle))) return undefined
                    return { abs, lines: (await handle.readFile('utf8')).split('\n') }
                  } finally {
                    await handle.close()
                  }
                } catch {
                  return undefined // não é arquivo, é link, mudou no caminho: fora da busca
                }
              }),
            )
          ).filter((file) => file !== undefined)
          if (!read.length) continue
          const started = performance.now()
          const limit = Math.min(budget, SEARCH_WINDOW_MS)
          const hits = matchingLines(
            regex,
            read.flatMap((file) => file.lines),
            SEARCH_MAX - matches.length + 1,
            limit,
          )
          budget -= performance.now() - started
          if (!hits) {
            stopped =
              limit === SEARCH_WINDOW_MS
                ? 'the regular expression is too slow (catastrophic backtracking?). Use a simpler pattern, or narrow `path`/`glob`'
                : 'time limit reached: too many files. Narrow `path`/`glob` to cover the rest'
            stopped = `Search stopped after ${at} of ${allowed.length} files: ${stopped}.`
            break
          }
          let file = 0
          let offset = 0
          for (const index of hits) {
            while (index >= offset + read[file].lines.length) offset += read[file++].lines.length
            if (matches.length >= SEARCH_MAX) {
              truncated = true
              break
            }
            matches.push(`${show(read[file].abs)}:${index - offset + 1}: ${read[file].lines[index - offset].trim().slice(0, LINE_MAX_CHARS)}`)
          }
        }
        const note = (stopped ? `\n⚠️ ${stopped} The matches above are partial.` : '') + (walked.capped ? `\n(${WALK_CAPPED})` : '')
        // ⛔ Parada antes do fim e sem nada achado NÃO é "não existe".
        if (!matches.length && stopped) return fail(`${stopped} Nothing found so far; this does NOT mean there are no matches.`)
        if (!matches.length) return { status: 'success', result: `No matches.${note}` }
        return { status: 'success', result: (truncated ? `${matches.join('\n')}\n… more matches not shown (limit ${SEARCH_MAX})` : matches.join('\n')) + note }
      } catch (error: unknown) {
        return fail(`Search failed: ${toMessage(error)}`)
      }
    },
  }
}

function writeFileTool(deps: IFileToolDeps): ILocalTool {
  return {
    origin: 'local',
    name: 'write_file',
    description: 'Writes a project file (creates it and its folders, or replaces it entirely). Max 1 MB. Prefer edit_file for small changes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project folder' },
        content: { type: 'string', description: 'Full content' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const { root, own, machine, protect, show } = placeOf(deps, context, args.path)
      const checked = guard(root, args.path, (rel) => deps.access?.(context, 'write', rel, true), true, own, false, !!machine, !!(machine || protect))
      if ('error' in checked) return checked.error
      if (typeof args.content !== 'string') return fail('content is required.')
      const bytes = Buffer.byteLength(args.content)
      if (bytes > WRITE_MAX_BYTES) return fail(`content is larger than 1 MB (${bytes} bytes)`)
      try {
        await mkdir(dirname(checked.abs), { recursive: true })
        // Revalida depois do mkdir: o pai agora existe e pode ser um symlink que escapa.
        const again = guard(root, args.path, (rel) => deps.access?.(context, 'write', rel, false), true, own, false, !!machine, !!(machine || protect))
        if ('error' in again) return again.error
        await writeChecked(again.abs, args.content)
        return { status: 'success', result: `Wrote ${bytes} bytes to ${show(again.abs)}` }
      } catch (error: unknown) {
        return fail(`Could not write ${show(checked.abs)}: ${toMessage(error)}`)
      }
    },
  }
}

function editFileTool(deps: IFileToolDeps): ILocalTool {
  return {
    origin: 'local',
    name: 'edit_file',
    description: 'Replaces an exact string in a project file. Fails if old_string is absent, or appears more than once without replace_all (add context to make it unique).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project folder' },
        old_string: { type: 'string', description: 'Exact text to replace' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const { root, own, machine, protect, show } = placeOf(deps, context, args.path)
      const checked = guard(root, args.path, (rel) => deps.access?.(context, 'write', rel, true), true, own, false, !!machine, !!(machine || protect))
      if ('error' in checked) return checked.error
      const { old_string: from, new_string: to } = args
      if (typeof from !== 'string' || typeof to !== 'string' || !from) return fail('old_string and new_string are required (old_string cannot be empty).')
      if (from === to) return fail('old_string and new_string are identical: nothing to change')
      try {
        const { handle, size } = await openChecked(checked.abs, fsc.O_RDONLY)
        let text: string
        try {
          if (size > READ_SLICE_MAX_BYTES) return fail('file is larger than 5 MB')
          if (await isBinary(handle)) return fail('binary file: cannot be edited as text')
          text = await handle.readFile('utf8')
        } finally {
          await handle.close()
        }
        const count = text.split(from).length - 1
        if (count === 0) return fail('old_string not found in the file')
        if (count > 1 && args.replace_all !== true) return fail(`old_string appears ${count} times: add more context to make it unique, or pass replace_all: true`)
        // ⛔ O teto vale também para o RESULTADO: `replace_all` de um trecho curto por um longo multiplica o arquivo.
        if (Buffer.byteLength(text) + count * (Buffer.byteLength(to) - Buffer.byteLength(from)) > READ_SLICE_MAX_BYTES) return fail('the edited file would be larger than 5 MB')
        // split/join: sem os `$` especiais do replace.
        await writeChecked(checked.abs, text.split(from).join(to))
        return { status: 'success', result: `Edited ${show(checked.abs)} (${count} replacement${count === 1 ? '' : 's'})` }
      } catch (error: unknown) {
        return fail(`Could not edit ${show(checked.abs)}: ${toMessage(error)}`)
      }
    },
  }
}

/**
 * As tools de arquivo do gateway, presas a uma pasta-raiz — para os providers que não têm as nativas.
 * ⛔ Todo caminho passa por `resolveInside` (symlinks incluídos) e por `deniedPath` antes de qualquer E/S.
 */
export function makeFileTools(deps: IFileToolDeps): ILocalTool[] {
  return [readFileTool(deps), listFilesTool(deps), searchFilesTool(deps), writeFileTool(deps), editFileTool(deps)]
}

/**
 * ⛔ Um arquivo do agente, conferido pelas mesmas travas do `read_file` (raiz, lista protegida, pasta de outro agente, regra
 * de leitura). A pasta da PRÓPRIA conversa (`conversationDir`, onde o agente sem projeto trabalha) entra sem regra: só ela
 * grava ali. Quem usa: o `deliver_file` e o arquivo que vai a um MCP (`localFileReader`).
 */
function checkAgentFile(
  deps: IFileToolDeps,
  context: IExecutionContext | undefined,
  path: unknown,
  conversationDir?: (sessionId: string) => string,
): { abs: string; show: (abs: string) => string } | { error: IToolResult } {
  if (typeof path !== 'string' || !path.trim()) return { error: fail('path is required.') }
  const own = context?.sessionId && conversationDir ? realOf(resolve(conversationDir(context.sessionId))) : undefined
  const place = placeOf(deps, context, path, true)
  // A pasta da conversa: pelo caminho absoluto, ou porque é ela a raiz de trabalho.
  const inConversation = !!own && (isAbsolute(path) ? isInside(own, realOf(resolve(path))) : realOf(resolve(place.root)) === own)
  const checked = inConversation
    ? guard(own!, path, undefined, false, place.own)
    : guard(place.root, path, (rel) => deps.access?.(context, 'read', rel, true), false, place.own, !!place.shared, !!place.machine, !!(place.machine || place.protect))
  return 'error' in checked ? checked : { abs: checked.abs, show: place.show }
}

/** Os bytes do arquivo JÁ CONFERIDO, pelo fd (`openChecked`); acima de `maxBytes`, o tamanho dele (e nada é lido). */
async function readChecked(abs: string, maxBytes: number): Promise<Buffer | number> {
  const { handle, size } = await openChecked(abs, fsc.O_RDONLY)
  try {
    return size > maxBytes ? size : await handle.readFile()
  } finally {
    await handle.close()
  }
}

/** A leitura de um arquivo do agente para outro destino que não o modelo: os bytes e o nome, ou o motivo da recusa. */
export type TAgentFileReader = (context: IExecutionContext | undefined, path: string, maxBytes: number) => Promise<{ data: Buffer; name: string } | { error: string }>

/**
 * ⚖️ O ARQUIVO QUE O AGENTE MANDA A UM MCP (ver `LocalFile.Arguments`): lido AQUI, na máquina da conversa, com as travas de
 * leitura do agente — o MCP em outra máquina recebe o conteúdo, nunca o caminho. Mesma conferência do `deliver_file`.
 */
export function localFileReader(deps: IFileToolDeps, conversationDir?: (sessionId: string) => string): TAgentFileReader {
  return async (context, path, maxBytes) => {
    const checked = checkAgentFile(deps, context, path, conversationDir)
    if ('error' in checked) return { error: checked.error.result }
    try {
      const data = await readChecked(checked.abs, maxBytes)
      if (typeof data === 'number') return { error: `${checked.show(checked.abs)} is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB (${data} bytes)` }
      return { data, name: basename(checked.abs) }
    } catch (error: unknown) {
      return { error: `could not read ${checked.show(checked.abs)}: ${toMessage(error)}` }
    }
  }
}

/** A gravação de um arquivo que chegou de fora (a resposta de um MCP) na pasta do agente: o caminho gravado, ou o motivo. */
export type TAgentFileWriter = (context: IExecutionContext | undefined, path: string, data: Buffer) => Promise<{ path: string } | { error: string }>

/**
 * ⚖️ O ARQUIVO QUE UM MCP ENTREGA POR LINK (ver `RemoteFile.Results`): gravado AQUI, na máquina da conversa, DENTRO da pasta
 * do agente (`path` relativo a ela) — nunca fora dela, nunca na pasta de outro agente, nunca num nome protegido. Exige a
 * capacidade de escrita na própria pasta (a mesma do `write_file`). Agente sem pasta própria: a pasta da conversa.
 */
export function localFileWriter(deps: IFileToolDeps, conversationDir?: (sessionId: string) => string): TAgentFileWriter {
  return async (context, path, data) => {
    const own = deps.ownFolder?.(context)
    const base = own?.dir ?? (context?.sessionId && conversationDir ? conversationDir(context.sessionId) : undefined)
    if (!base) return { error: 'there is no folder of yours to save the file in' }
    if (own && !own.write) return { error: 'your folder is read-only for you: saving the file needs the Write files capability' }
    if (isAbsolute(path)) return { error: 'path is outside your folder' }
    const root = realOf(resolve(base))
    const target = resolve(root, path)
    if (target === root || !isInside(root, target)) return { error: 'path is outside your folder' }
    const first = guard(root, target, undefined, true, own)
    if ('error' in first) return { error: first.error.result }
    try {
      await mkdir(dirname(first.abs), { recursive: true })
      // Revalida depois do mkdir: o pai agora existe e pode ser um symlink que escapa.
      const again = guard(root, target, undefined, true, own)
      if ('error' in again) return { error: again.error.result }
      // 🔁 Colisão: o mesmo conteúdo já ali = o mesmo arquivo (nada a gravar); conteúdo diferente = nome novo (`-1`, `-2`…), nunca por cima.
      const free = await freeName(again.abs, data)
      if (free.same) return { path: free.abs }
      const final = free.abs === again.abs ? again : guard(root, free.abs, undefined, true, own)
      if ('error' in final) return { error: final.error.result }
      await writeChecked(final.abs, data)
      return { path: final.abs }
    } catch (error: unknown) {
      return { error: `could not save the file: ${toMessage(error)}` }
    }
  }
}

/** O nome livre para `data` ao lado de `abs`: o próprio, se vago; o existente, se tem o mesmo conteúdo; senão `nome-1.ext`… */
async function freeName(abs: string, data: Buffer): Promise<{ abs: string; same: boolean }> {
  const dot = basename(abs).lastIndexOf('.')
  const stem = dot > 0 ? abs.slice(0, abs.length - (basename(abs).length - dot)) : abs
  const ext = dot > 0 ? basename(abs).slice(dot) : ''
  for (let n = 0; n < 100; n += 1) {
    const candidate = n === 0 ? abs : `${stem}-${n}${ext}`
    try {
      const info = await lstat(candidate)
      if (info.isFile() && info.size === data.length && (await readFile(candidate)).equals(data)) return { abs: candidate, same: true }
    } catch {
      return { abs: candidate, same: false }
    }
  }
  throw new Error('too many files with this name')
}

/** Onde ficam os arquivos entregues (o repositório de conversas) e o turno em curso de cada conversa. */
export interface IFileDeliveries {
  files(sessionId: string): Promise<IConversationFile[]>
  saveFile(file: IConversationFile, data: Buffer): Promise<void>
  turnOf?(sessionId: string): number | undefined
}

/**
 * ⛔ O arquivo de texto (UTF-8 válido, sem NUL) passa pela máscara antes de virar download; o binário segue como está (não
 * há o que mascarar sem corromper). Sem máscara, igual.
 */
export function maskedDelivery(data: Buffer, mask: { text(text: string, sessionId?: string): string } | undefined, sessionId: string): Buffer {
  if (!mask || data.includes(0)) return data
  const text = new TextDecoder('utf-8', { fatal: true })
  let content: string
  try {
    content = text.decode(data)
  } catch {
    return data
  }
  const masked = mask.text(content, sessionId)
  return masked === content ? data : Buffer.from(masked, 'utf8')
}

/**
 * `deliver_file`: o agente passa à pessoa um arquivo que criou (ver `ConversationFile.Model`); a tela mostra o botão de
 * baixar. ⛔ Lê pelas mesmas travas do `read_file` (raiz, lista protegida, pasta de outro agente, regra de leitura). A
 * pasta da PRÓPRIA conversa (`conversationDir`, onde o agente sem projeto trabalha) entra sem regra: só ela grava ali.
 */
export function deliverFileTool(
  deps: IFileToolDeps,
  deliveries: IFileDeliveries,
  conversationDir: (sessionId: string) => string,
  /** ⛔ A máscara de segredos (ver `Secret.Mask`): o arquivo de TEXTO entregue sai como as outras saídas, mascarado. */
  mask?: { text(text: string, sessionId?: string): string },
): ILocalTool {
  return {
    origin: 'local',
    name: DELIVER_FILE_TOOL,
    description: 'Hands a file to the person as a download button in the chat, kept while the conversation exists. At most 20 MB.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative to your working folder, or absolute' },
        name: { type: 'string', description: 'Download name (default: the file name)' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      if (!sessionId) return fail(`${DELIVER_FILE_TOOL} only works inside a conversation.`)
      const checked = checkAgentFile(deps, context, args.path, conversationDir)
      if ('error' in checked) return checked.error
      try {
        if ((await deliveries.files(sessionId)).length >= DELIVERED_FILES_PER_CONVERSATION)
          return fail(`this conversation already has ${DELIVERED_FILES_PER_CONVERSATION} delivered files: put the rest in one archive (zip)`)
        const raw = await readChecked(checked.abs, DELIVERED_FILE_MAX_BYTES)
        if (typeof raw === 'number') return fail(`file is larger than 20 MB (${raw} bytes): compress it or split it`)
        const data = maskedDelivery(raw, mask, sessionId)
        const name = fileName(typeof args.name === 'string' && args.name.trim() ? args.name : basename(checked.abs))
        const turn = deliveries.turnOf?.(sessionId)
        const file: IConversationFile = {
          id: `f_${randomBytes(9).toString('hex')}`,
          conversationId: sessionId,
          name,
          mime: mimeOf(name),
          size: data.length,
          ...(turn !== undefined ? { turn } : {}),
          ...(context?.agentId ? { agentId: context.agentId } : {}),
          createdAt: new Date(),
        }
        await deliveries.saveFile(file, data)
        return { status: 'success', result: deliveredNote(file) }
      } catch (error: unknown) {
        return fail(`Could not deliver ${checked.show(checked.abs)}: ${toMessage(error)}`)
      }
    },
  }
}
