import { isAbsolute, join, relative } from 'node:path'

/**
 * O REPOSITÓRIO IRMÃO: numa conversa aberta no repositório A (ou numa worktree dele), o B do mesmo projeto
 * (`<projeto>/repositories/B`). ⛔ Nenhuma regra o abre, nem para ler: o cerco tira da liberação o caminho que o nomeia.
 * Trabalhar no B é trocar o contexto da conversa (`switch_context`). Função pura, sem disco.
 */

const GLOB_CHARS = /[*?[\]{}]/
const REPOSITORIES = 'repositories'

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * A pasta do irmão que o caminho (ou o padrão) nomeia: `<projeto>/repositories/<nome>`. O caminho é relativo ao projeto
 * (`repositories/B/**`) ou absoluto dentro dele. Nada se o nome tem curinga, é `_worktrees`, o caminho tem `..`, não
 * passa do nome, ou a pasta contém a raiz da conversa (o repositório dela) ou está dentro dela.
 */
export function siblingDir(path: string, projectRoot: string, root: string): string | undefined {
  const clean = path.trim().replace(/^\.\//, '')
  const prefix = `${projectRoot.replace(/\/+$/, '')}/${REPOSITORIES}/`
  const tail = isAbsolute(clean)
    ? clean.startsWith(prefix)
      ? clean.slice(prefix.length)
      : undefined
    : clean.startsWith(`${REPOSITORIES}/`)
      ? clean.slice(REPOSITORIES.length + 1)
      : undefined
  if (!tail) return undefined
  const parts = tail.split('/')
  const name = parts[0]!
  if (parts.length < 2 || !parts[1] || parts.includes('..') || parts.includes('.')) return undefined
  if (!name || GLOB_CHARS.test(name) || name === '_worktrees' || name.includes('\0')) return undefined
  const dir = join(projectRoot, REPOSITORIES, name)
  return inside(dir, root) || inside(root, dir) ? undefined : dir
}
