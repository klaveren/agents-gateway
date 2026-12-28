import { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathGlobMatches, sparedTemplate } from '@domain/Permission.Policy'

/**
 * ⚡ AS NEGAÇÕES DE LEITURA COM CURINGA, EXPANDIDAS PELO GATEWAY (só no Linux, onde o runtime as varre).
 *
 * O runtime do cerco (`@anthropic-ai/sandbox-runtime`) transforma cada `<raiz>/**\/.env` em montagens VARRENDO o disco a
 * cada comando, no thread do servidor, seguindo cada link de pasta e resolvendo cada link com `realpathSync`, padrão por
 * padrão. Numa worktree pnpm isso atravessa o `node_modules/.pnpm` inteiro (~9 mil links): ~1 s por padrão na worktree,
 * ~3,5 s no repositório principal (que contém as worktrees). Com os padrões de segredo, as âncoras do projeto e o checkout
 * principal, um `pwd` custava minutos de CPU, e dois agentes juntos deixavam o servidor a 100% (26/11: o `run_bash` do
 * Antigravity passava dos 3 min do `agy`, e o turno acabava no teto de 10 min).
 *
 * Aqui: UMA varredura assíncrona e paralela por pasta-base (cada entrada casada com todos os padrões da base enquanto
 * ela anda), sem descer em `node_modules` nem em `.git`, e o padrão vira os caminhos que existem e casam — onde moram de
 * verdade. O runtime recebe só caminhos literais.
 *
 * ⛔ NENHUM padrão com curinga segue para o runtime. O que a expansão não resolve (o padrão que nomeia
 * `node_modules`/`.git`, o que usa `[` `]` `{` `}`, o que começa na raiz do disco, a varredura que passa do teto, o padrão
 * com casamentos demais) RECUSA o comando, com o motivo (`ReadDenyUnresolved`). Antes o padrão voltava ao runtime como
 * "falha fechada", e a varredura dele (síncrona, com `node_modules`, guardando as listagens) derrubou o gateway da .4
 * por memória em 13/12, 22/12 e 42 vezes em 23/12, cada vez por um caminho diferente até esse retorno. Um comando
 * recusado custa um projeto parado com o motivo na tela; o retorno custava o servidor inteiro.
 * ⚠️ O que mora DENTRO de `node_modules` não é mais escondido por esses padrões (o `.env` de um pacote). O segredo de
 * fora dele, alcançado por um link lá dentro, segue escondido: a montagem fica no caminho real.
 */

/** As pastas que a expansão não atravessa: dependências e o git por dentro. */
const SKIPPED = new Set(['node_modules', '.git'])
/**
 * Teto de entradas por varredura: passou, o comando é recusado. ⚖️ Alto de propósito: a varredura não guarda a
 * árvore (casa enquanto anda), então o teto custa tempo de disco, não memória. Com 200 mil, a pasta de um projeto (o
 * rascunho dos agentes: o store do pnpm em `.home`, o cache do `tsx` em `.tmp`) passou do teto em 27/11, e cada `**`
 * dela voltou para a varredura SÍNCRONA do runtime: ~40 s de thread travado por comando de um agente na raiz do projeto.
 */
export const READ_DENY_WALK_LIMIT = 20_000_000
/**
 * Por quanto tempo a varredura de uma base vale para os comandos seguintes. ⛔ Em 23/12 a pasta do projeto easy2b passou
 * de 2 milhões de entradas (1,5 milhão só nas worktrees do Brandshub): cada comando varria tudo, passava do teto e devolvia
 * todos os padrões ao runtime, que guarda as listagens na memória. O gateway da .4 caiu a cada 9 minutos. Agora os comandos
 * que chegam juntos dividem UMA varredura, e o resultado serve aos próximos por este tempo.
 * ⚖️ O arquivo de segredo criado nesse intervalo só fica escondido no comando seguinte ao fim dele.
 */
export const READ_DENY_SCAN_TTL_MS = 20_000
/** Teto de caminhos por padrão (cada um é uma montagem no bwrap, que para em ~3000): passou, o comando é recusado. */
export const READ_DENY_MATCH_LIMIT = 1000
/**
 * Quantas pastas (e links) a varredura lê ao mesmo tempo. ⚡ Uma de cada vez, cada leitura esperava uma volta inteira do
 * loop do servidor: ~11 mil leituras numa worktree custavam 1 s com o servidor parado e 1–3 min com ele ocupado (27/11: o
 * `run_bash` e o `bash_start` da Vera levavam 50–170 s para nascer, enquanto o `read_file` respondia na hora). Em
 * paralelo, as voltas caem para ~1/32.
 */
export const READ_DENY_WALK_CONCURRENCY = 32

export interface IReadDenyFs {
  read(dir: string): Promise<Dirent[]>
  stat(path: string): Promise<{ isDirectory(): boolean }>
  realpath(path: string): Promise<string>
}

const nodeFs: IReadDenyFs = {
  read: (dir) => readdir(dir, { withFileTypes: true }),
  stat: (path) => stat(path),
  realpath: (path) => realpath(path),
}

/**
 * Processa a fila com até `concurrency` tarefas em voo; a tarefa pode crescer a fila (largura: quem entrou antes sai
 * antes). Para cedo quando `stop()` diz que sim; espera as que já estão em voo. Uma tarefa que falha, rejeita.
 */
export function drainConcurrently<T>(queue: T[], concurrency: number, work: (item: T) => Promise<void>, stop: () => boolean = () => false): Promise<void> {
  return new Promise((resolve, reject) => {
    let next = 0
    let active = 0
    let failed = false
    const pump = () => {
      if (failed) return
      while (!stop() && active < concurrency && next < queue.length) {
        const item = queue[next]!
        next += 1
        active += 1
        work(item).then(
          () => {
            active -= 1
            pump()
          },
          (error: unknown) => {
            failed = true
            reject(error)
          },
        )
      }
      if (active === 0 && (stop() || next >= queue.length)) resolve()
    }
    pump()
  })
}

/** Quanto um trecho só de memória pode segurar o servidor antes de devolver a vez. */
const BREATH_MS = 12
let sliceStart = 0
let breath: Promise<void> | undefined
/**
 * ⛔ A varredura que acha tudo na memória (as listagens já lidas) nunca espera o disco: os `await` dela não devolvem a vez ao
 * servidor. Quem anda uma árvore assim chama isto a cada passo; passado o tempo, todos esperam a próxima volta do loop.
 */
export async function breathe(): Promise<void> {
  if (!breath && performance.now() - sliceStart < BREATH_MS) return
  await (breath ??= new Promise((resolve) =>
    setImmediate(() => {
      breath = undefined
      sliceStart = performance.now()
      resolve()
    }),
  ))
}

/** Nomes lembrados por varredura. */
const NAMES_LIMIT = 50_000

const hasWildcard = (segment: string) => /[*?]/.test(segment)

/** O padrão que a expansão sabe ler: absoluto, com `*`/`?`, sem classes nem chaves, sem nomear o que ela pula. */
function expandable(pattern: string): boolean {
  if (!isAbsolute(pattern) || !hasWildcard(pattern) || /[[\]{}]/.test(pattern)) return false
  return !pattern.split('/').some((segment) => SKIPPED.has(segment))
}

/** A pasta literal de onde o padrão parte (os trechos antes do primeiro curinga). */
export function baseOf(pattern: string): string {
  const segments = pattern.split('/').filter(Boolean)
  const first = segments.findIndex(hasWildcard)
  return `/${segments.slice(0, first).join('/')}`
}

/** Um padrão sendo procurado numa varredura: o trecho relativo à base, o que casou e se passou do teto. */
interface ISought {
  pattern: string
  rel: string
  /** `x/**` vale também para a pasta `x` (a montagem sobre ela esconde o que tem dentro). */
  form?: string
  found: Set<string>
  /** Os links que casaram, pelo caminho DELES (`found` guarda o destino): a negação de escrita fecha também o link. */
  links: Set<string>
  overflow: boolean
  /** Os trechos do padrão, um por pasta: dizem até onde a varredura precisa descer por ele. */
  segments: string[]
  /** O padrão que só olha o NOME (ver `nameOnly`): o trecho que o nome tem de casar. */
  name?: string
}

/**
 * ⚡ `**` + `/.env*` (ou `**` + `/x/**`, pela pasta `x`) só depende do NOME: `*` e `?` não atravessam a barra. A varredura pergunta uma
 * vez por nome, e não por caminho: em 27/12, na .4, comparar cada caminho com cada padrão era 65% da CPU do gateway num minuto a 87%.
 * ⛔ O `x/**` não precisa casar o que há DENTRO de `x`: a varredura larga o padrão ao entrar na pasta que o casou (`soughtBelow`).
 * Sinal de falha: `ReadDeny.Globs` no topo de `[vigia] CPU`, ou um segredo que o teste contra `pathGlobMatches` deixe passar.
 */
function nameOnly(rel: string): string | undefined {
  const target = rel.endsWith('/**') ? rel.slice(0, -3) : rel
  const name = target.startsWith('**/') ? target.slice(3) : ''
  return name && !name.includes('/') && !name.includes('**') ? name : undefined
}

function soughtOf(pattern: string, base: string): ISought {
  const rel = pattern.slice(base === '/' ? 1 : base.length + 1)
  return {
    pattern,
    rel,
    ...(rel.endsWith('/**') ? { form: rel.slice(0, -3) } : {}),
    found: new Set(),
    links: new Set(),
    overflow: false,
    segments: rel.split('/'),
    name: nameOnly(rel),
  }
}

/**
 * Algo ABAIXO da pasta pode casar o padrão? `*` e `?` não atravessam a barra, então o padrão sem `**` tem fundo certo:
 * `<dados>/*.db` só olha a própria pasta de dados. ⛔ Sem este corte, a varredura andava a árvore INTEIRA da base por
 * qualquer padrão: em 22/12, cinco padrões de um nível na pasta de dados da .4 (`*.db`, `secrets*`…) percorriam todos os
 * projetos a cada comando, passavam do teto e voltavam ao runtime. O gateway chegou a 14 GB e o sistema o matou.
 */
function reaches(item: ISought, dir: readonly string[]): boolean {
  for (let i = 0; i < dir.length; i += 1) {
    const segment = item.segments[i]
    if (segment === undefined) return false
    if (segment.includes('**')) return true
    if (!pathGlobMatches(segment, dir[i]!)) return false
  }
  return item.segments.length > dir.length
}

/** A pasta já casou o `x/**` do padrão: a montagem sobre ela esconde o que tem dentro, e não há mais o que procurar ali. */
const covers = (item: ISought, rel: string, name: string) =>
  item.form !== undefined && (item.name !== undefined ? pathGlobMatches(item.name, name) : pathGlobMatches(item.form, rel))

/** Os padrões que ainda têm o que achar abaixo da pasta `rel`. Nenhum: a varredura não desce nela. */
function soughtBelow(live: readonly ISought[], rel: string): ISought[] {
  const dir = rel.split('/')
  const name = dir[dir.length - 1]!
  return live.filter((item) => !item.overflow && !covers(item, rel, name) && reaches(item, dir))
}

/**
 * A árvore da base, em largura e em paralelo, com os links de pasta seguidos uma vez cada; cada entrada é casada com os
 * padrões da base na hora (nada da árvore fica guardado), e a varredura só desce na pasta onde algum padrão ainda pode
 * casar (`soughtBelow`). `false` = a varredura não terminou (passou do teto, ou uma
 * pasta do meio não se lista): os comandos dela são recusados.
 */
async function walk(
  base: string,
  sought: ISought[],
  fs: IReadDenyFs,
  limits: { walk: number; matches: number; concurrency: number },
  unlisted: Set<string> = new Set(),
): Promise<boolean> {
  let real: string
  try {
    real = await fs.realpath(base)
  } catch {
    // A base não existe: nada a esconder.
    return true
  }
  const seen = new Set([real])
  const pending: Array<{ rel: string; real: string; live: ISought[] }> = [{ rel: '', real, live: sought }]
  let count = 0
  let incomplete = false
  // Os padrões que só olham o nome, respondidos uma vez por nome (`package.json`, `index.ts` repetem aos milhares).
  const named = sought.filter((item) => item.name !== undefined)
  const byPath = new WeakMap<readonly ISought[], ISought[]>()
  const byName = new Map<string, ISought[]>()
  const matching = (live: readonly ISought[], rel: string): ISought[] => {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    let hits = byName.get(name)
    if (!hits) {
      hits = named.filter((item) => pathGlobMatches(item.name!, name))
      if (byName.size >= NAMES_LIMIT) byName.clear()
      byName.set(name, hits)
    }
    let others = byPath.get(live)
    if (!others) byPath.set(live, (others = live.filter((item) => item.name === undefined)))
    const found = others.filter((item) => pathGlobMatches(item.rel, rel) || (item.form !== undefined && pathGlobMatches(item.form, rel)))
    return hits.length ? [...found, ...hits.filter((item) => live.includes(item))] : found
  }
  const visit = (live: readonly ISought[], rel: string, path: string, link?: string) => {
    for (const item of matching(live, rel)) {
      if (item.overflow) continue
      // ⚖️ O modelo poupado (`.env.example`) não vira montagem, então não conta para o teto. Contando, um repositório com
      // dezenas de worktrees passava de mil só com modelos (22/12: 1.022 de 1.041 no Brandshub), e o padrão voltava ao runtime.
      if (sparedTemplate(item.pattern, path)) continue
      item.found.add(path)
      if (link) item.links.add(link)
      if (item.found.size > limits.matches) item.overflow = true
    }
  }
  const enqueue = (live: readonly ISought[], rel: string, dir: string) => {
    if (seen.has(dir)) return
    const below = soughtBelow(live, rel)
    if (!below.length) return
    seen.add(dir)
    pending.push({ rel, real: dir, live: below })
  }
  await drainConcurrently(
    pending,
    limits.concurrency,
    async (frame) => {
      let children: Dirent[]
      try {
        children = await fs.read(frame.real)
      } catch (error) {
        // A pasta que SUMIU no meio da varredura (o build e os testes criam e apagam `.tmp`, `.nuxt`, `dist` o tempo todo):
        // nada a esconder nela.
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return
        // ⛔ A pasta que não se lista: o que ela tem não se sabe, então ela é NEGADA INTEIRA — o que o runtime faria, sem a
        // varredura dele. Antes, nos dois casos, o padrão todo voltava para o runtime, que varria o repositório inteiro (com
        // `node_modules`) a cada comando, segurando as listagens na memória: em 13/12 isso encheu o heap do gateway da .4
        // (4 GB) duas vezes. A base que não se lista: nada a esconder.
        if (frame.rel) unlisted.add(frame.real)
        return
      }
      const links: Array<{ rel: string; path: string }> = []
      for (const child of children) {
        if (SKIPPED.has(child.name)) continue
        count += 1
        if (count > limits.walk) {
          incomplete = true
          return
        }
        const rel = frame.rel ? `${frame.rel}/${child.name}` : child.name
        // `frame.real` já vem normalizado: o `join` por entrada era 13% da varredura.
        const path = frame.real === '/' ? `/${child.name}` : `${frame.real}/${child.name}`
        if (child.isSymbolicLink()) links.push({ rel, path })
        else {
          visit(frame.live, rel, path)
          if (child.isDirectory()) enqueue(frame.live, rel, path)
        }
      }
      await Promise.all(
        links.map(async ({ rel, path }) => {
          let target: string
          let dir: boolean
          try {
            target = await fs.realpath(path)
            dir = (await fs.stat(target)).isDirectory()
          } catch {
            // Link quebrado: nada a esconder hoje; o caminho dele entra, como no runtime.
            visit(frame.live, rel, path)
            return
          }
          visit(frame.live, rel, target, path)
          if (dir) enqueue(frame.live, rel, target)
        }),
      )
    },
    () => incomplete,
  )
  return !incomplete
}

/** O que mora dentro de uma pasta casada já fica escondido com ela: uma montagem por baixo da outra o bwrap nem cria. */
function outermost(found: Set<string>): string[] {
  const kept: string[] = []
  for (const path of [...found].sort()) if (!kept.some((dir) => path.startsWith(`${dir}/`))) kept.push(path)
  return kept
}

/**
 * As negações de leitura com os padrões trocados pelos caminhos que casam (ver o topo). Os caminhos sem curinga seguem
 * como vieram, na ordem; os expandidos entram no lugar do padrão.
 */
/** O comando recusado porque uma negação de leitura com curinga não pôde ser resolvida pelo gateway (ver o topo). */
export class ReadDenyUnresolved extends Error {
  constructor(
    readonly pattern: string,
    readonly why: string,
  ) {
    super(`O cerco não conseguiu esconder os segredos de "${pattern}" (${why}), e o comando não rodou. Peça ao administrador para reduzir essa pasta ou reescrever a regra.`)
    this.name = 'ReadDenyUnresolved'
  }
}

/** Os padrões já recusados, avisados no log uma vez cada. */
const warned = new Set<string>()
function unresolved(pattern: string, why: string): ReadDenyUnresolved {
  if (!warned.has(pattern)) {
    warned.add(pattern)
    console.warn(`[cerco] a negação de leitura "${pattern}" não foi resolvida (${why}): os comandos que dependem dela são recusados.`)
  }
  return new ReadDenyUnresolved(pattern, why)
}

interface IScan {
  complete: boolean
  sought: Map<string, ISought>
  unlisted: Set<string>
}
/**
 * As varreduras em curso e as recentes, UMA por base (só do disco de verdade). ⚡ Com a chave por base + padrões, cada
 * agente com uma regra a mais ou a menos fazia a sua própria varredura da mesma pasta: em 23/12, com 6 turnos no easy2b
 * (2 milhões de entradas), o gateway gastava um núcleo inteiro e ~2 GB só varrendo. Agora a base guarda TODOS os padrões
 * que já lhe pediram, e a varredura procura todos de uma vez: quem chega com um subconjunto usa a que existe.
 */
const scans = new Map<string, { done: Promise<IScan>; until: number; patterns: Set<string> }>()
/** Os padrões já pedidos por base (a união que a próxima varredura procura). */
const asked = new Map<string, Set<string>>()
/** Teto de padrões lembrados por base: passou, a lembrança recomeça dos padrões de quem chamou. */
const ASKED_LIMIT = 2000
/**
 * Teto da validade esticada. ⚡ A varredura que demora vale por um múltiplo do que demorou (no mínimo o prazo): com 20 s fixos,
 * uma varredura de 40 s recomeçava assim que acabava, e o servidor varria sem parar. ⚖️ O segredo criado nesse intervalo
 * (até este teto) só fica escondido depois dele.
 */
export const READ_DENY_SCAN_MAX_TTL_MS = 300_000
/**
 * Quantas vezes o próprio custo a varredura vale: com 10, varrer ocupa no máximo ~1/10 do tempo, por mais comandos que cheguem.
 * ⚖️ Antes era 2 (até 1/3 do tempo). Em 28/12, na .4, a pasta do easy2b (153 mil pastas, 1,9 milhão de entradas) custava 5,4 s de
 * CPU por varredura, que valia ~20 s: com agentes trabalhando sem parar, era a maior CPU do gateway. A base rápida não muda: a
 * worktree da conversa (~100 ms) segue no prazo mínimo. Sinal de falha: `ReadDeny.Globs` de novo no topo de `[vigia] CPU`.
 */
const READ_DENY_SCAN_COST_FACTOR = 10

/** Por quanto tempo vale a varredura que levou `tookMs`. */
export const scanLifetime = (tookMs: number, ttl: number): number => Math.max(ttl, Math.min(READ_DENY_SCAN_COST_FACTOR * tookMs, READ_DENY_SCAN_MAX_TTL_MS))

/** Esquece as varreduras guardadas (testes). */
export function forgetReadDenyScans(): void {
  scans.clear()
  asked.clear()
}

async function scan(base: string, patterns: readonly string[], fs: IReadDenyFs, bounds: { walk: number; matches: number; concurrency: number }): Promise<IScan> {
  const sought = new Map(patterns.map((pattern) => [pattern, soughtOf(pattern, base)]))
  const unlisted = new Set<string>()
  return { complete: await walk(base, [...sought.values()], fs, bounds, unlisted), sought, unlisted }
}

function sharedScan(base: string, patterns: readonly string[], fs: IReadDenyFs, bounds: { walk: number; matches: number; concurrency: number }, ttl: number): Promise<IScan> {
  if (fs !== nodeFs || ttl <= 0) return scan(base, patterns, fs, bounds)
  const now = Date.now()
  for (const [key, entry] of scans) if (entry.until < now) scans.delete(key)
  const key = [base, bounds.walk, bounds.matches].join('\0')
  const known = scans.get(key)
  if (known && patterns.every((pattern) => known.patterns.has(pattern))) return known.done
  let all = asked.get(key)
  if (!all || all.size + patterns.length > ASKED_LIMIT) asked.set(key, (all = new Set()))
  for (const pattern of patterns) all.add(pattern)
  const started = now
  const entry = { done: scan(base, [...all], fs, bounds), until: Number.POSITIVE_INFINITY, patterns: new Set(all) }
  scans.set(key, entry)
  // Vale a partir do FIM; a que falhou não fica guardada (nem tira do lugar uma mais nova).
  entry.done.then(
    () => (entry.until = Date.now() + scanLifetime(Date.now() - started, ttl)),
    () => {
      if (scans.get(key) === entry) scans.delete(key)
    },
  )
  return entry.done
}

/**
 * ⚡ O padrão `**` + `/x` de uma base que o MESMO comando já procura numa base de cima: a varredura de cima passa por ali e acha o
 * mesmo. Tira o padrão da base de baixo (em `byBase`) e devolve, por padrão tirado, quem responde por ele.
 *
 * ⚖️ Numa worktree, cada negação vai para a worktree, para o repositório principal e para o projeto. Em 28/12, na .4, o
 * repositório do easy2b tinha 127 mil das 148 mil pastas do projeto: as duas varreduras liam quase a mesma árvore, e era a maior
 * CPU do gateway. ⛔ A base MAIS DE DENTRO (a pasta da conversa) continua com a varredura dela: a grande vale por minutos
 * (`READ_DENY_SCAN_MAX_TTL_MS`), e o segredo que o agente acaba de criar na pasta dele tem de sumir no prazo curto.
 * Sinal de falha: um `.env` do repositório principal legível de uma worktree.
 */
function coveredBases(byBase: Map<string, Set<string>>): Map<string, { base: string; pattern: string }> {
  const covered = new Map<string, { base: string; pattern: string }>()
  const bases = [...byBase.keys()].sort((a, b) => a.length - b.length)
  const above = (outer: string, inner: string) => inner.startsWith(`${outer}/`)
  for (const base of bases) {
    if (!bases.some((other) => above(base, other))) continue
    // A de cima sempre chega aqui: base com `node_modules` ou `.git` no caminho nem é aceita (ver `expandable`).
    const outers = bases.filter(
      (other) =>
        above(other, base) &&
        !base
          .slice(other.length + 1)
          .split('/')
          .some((segment) => SKIPPED.has(segment)),
    )
    for (const pattern of byBase.get(base)!) {
      const rel = pattern.slice(base.length + 1)
      if (!rel.startsWith('**/')) continue
      const outer = outers.find((other) => byBase.get(other)?.has(`${other}/${rel}`))
      if (!outer) continue
      covered.set(pattern, { base: outer, pattern: `${outer}/${rel}` })
      byBase.get(base)!.delete(pattern)
    }
    if (!byBase.get(base)!.size) byBase.delete(base)
  }
  return covered
}

interface IReadDenyLimits {
  walk?: number
  matches?: number
  concurrency?: number
  ttlMs?: number
}

export async function expandReadDenyGlobs(paths: readonly string[], fs: IReadDenyFs = nodeFs, limits: IReadDenyLimits = {}): Promise<string[]> {
  return (await resolveReadDeny(paths, fs, limits)).paths
}

/** As negações expandidas e, em `matches`, o que cada padrão casou (a negação de ESCRITA do mesmo padrão reusa). */
export async function resolveReadDeny(
  paths: readonly string[],
  fs: IReadDenyFs = nodeFs,
  limits: IReadDenyLimits = {},
): Promise<{ paths: string[]; matches: ReadonlyMap<string, readonly string[]> }> {
  const bounds = { walk: limits.walk ?? READ_DENY_WALK_LIMIT, matches: limits.matches ?? READ_DENY_MATCH_LIMIT, concurrency: limits.concurrency ?? READ_DENY_WALK_CONCURRENCY }
  // Uma varredura por base, com todos os padrões dela; as bases andam juntas.
  const byBase = new Map<string, Set<string>>()
  const plan = paths.map((path): string | { pattern: string; base: string } => {
    if (!expandable(path)) {
      // O caminho sem curinga segue como veio.
      if (!hasWildcard(path)) return path
      throw unresolved(path, 'o padrão nomeia node_modules ou .git, usa [ ] { } ou não é absoluto')
    }
    const base = baseOf(path)
    // A raiz do disco: varrer o servidor inteiro não é expansão.
    if (base === '/') throw unresolved(path, 'o padrão começa na raiz do disco')
    // `<pasta>/**` sem outro curinga é a própria pasta.
    if (path.slice(base.length + 1) === '**') return base
    byBase.set(base, (byBase.get(base) ?? new Set()).add(path))
    return { pattern: path, base }
  })
  const inside = coveredBases(byBase)
  const done = new Map<string, IScan>()
  await Promise.all([...byBase].map(async ([base, patterns]) => done.set(base, await sharedScan(base, [...patterns], fs, bounds, limits.ttlMs ?? READ_DENY_SCAN_TTL_MS))))
  const out: string[] = []
  const matches = new Map<string, string[]>()
  for (const entry of plan) {
    if (typeof entry === 'string') {
      out.push(entry)
      continue
    }
    const outer = inside.get(entry.pattern)
    const result = done.get(outer?.base ?? entry.base)!
    const item = result.sought.get(outer?.pattern ?? entry.pattern)!
    if (item.overflow) throw unresolved(entry.pattern, `mais de ${bounds.matches} arquivos casam`)
    if (!result.complete) throw unresolved(entry.pattern, `a pasta ${entry.base} tem mais de ${bounds.walk} entradas`)
    let hits = outermost(new Set([...item.found, ...result.unlisted])).filter((path) => !sparedTemplate(entry.pattern, path))
    let links = [...item.links]
    if (outer) {
      // Só o que mora nesta base; o resto já entrou pela de cima, que está neste mesmo comando.
      const real = await fs.realpath(entry.base).catch(() => entry.base)
      const here = (path: string) => path.startsWith(`${real}/`) || path.startsWith(`${entry.base}/`)
      hits = hits.filter(here)
      links = links.filter(here)
    }
    matches.set(entry.pattern, [...hits, ...links.filter((path) => !sparedTemplate(entry.pattern, path))])
    out.push(...hits)
  }
  return { paths: [...new Set(out)], matches }
}
