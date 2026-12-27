import { CONTEXT_ORIGIN_METADATA_KEY, PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY, WORKTREE_METADATA_KEY } from '@domain/Session.Metadata'
import { currentBranch, listRepositories, resolveWorkFolder, WorkFolderError } from '@infra/workspace/Work.Folder'
import type { ILocalTool, IToolResult } from './Tool.Types'

export const SWITCH_CONTEXT_TOOL = 'switch_context'
/** O checkout principal do repositório (sai da worktree). */
export const MAIN_CHECKOUT = '@main'
/** A raiz do projeto: só para a conversa que começou nela. */
export const PROJECT_ROOT = '@project'

/** O que a ferramenta usa: a metadata viva da conversa, gravar o lugar novo e a pasta do projeto. */
export interface IContextDesk {
  metadataOf(sessionId: string): Record<string, unknown> | undefined
  /**
   * Grava o lugar da conversa (vai ao banco no fim do turno): sem repositório = a raiz do projeto; sem worktree = o checkout
   * principal. Na primeira troca de quem começou na raiz, marca a origem (`CONTEXT_ORIGIN_METADATA_KEY`).
   */
  place(sessionId: string, repository: string | undefined, worktree: string | undefined): void
  projectDir(projectId: string): string
  /** ⛔ A regra `repository` do agente (negar vence): a troca não entra onde a conversa não poderia nascer. Ausente = sem regra. */
  repositoryAllowed?(sessionId: string, projectId: string, repository: string): boolean
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/** A metadata depois da troca (a origem marcada na primeira saída da raiz). Pura: o balcão da composição a usa. */
export function placedMetadata(metadata: Record<string, unknown> | undefined, repository: string | undefined, worktree: string | undefined): Record<string, unknown> {
  const { [REPOSITORY_METADATA_KEY]: previous, [WORKTREE_METADATA_KEY]: _tree, ...rest } = metadata ?? {}
  const origin = rest[CONTEXT_ORIGIN_METADATA_KEY] ?? (typeof previous === 'string' && previous ? undefined : 'project')
  return {
    ...rest,
    ...(origin ? { [CONTEXT_ORIGIN_METADATA_KEY]: origin } : {}),
    ...(repository ? { [REPOSITORY_METADATA_KEY]: repository } : {}),
    ...(repository && worktree ? { [WORKTREE_METADATA_KEY]: worktree } : {}),
  }
}

/**
 * 🧭 `switch_context`: o agente que entrega código troca o CONTEXTO da própria conversa — outro repositório do projeto, uma
 * worktree que já existe (pelo nome ou pelo branch dela), o checkout principal (`@main`) ou, para quem começou nela, a raiz do
 * projeto (`@project`). Criar a worktree continua sendo do script do projeto; trocar o branch do checkout principal, nunca
 * (outras conversas trabalham nele).
 *
 * ⛔ A conversa fica PRESA ao contexto em que está: nenhuma regra abre outro repositório (ver `Cerco.Plan`); ler ou gravar lá é
 * trocar para lá. Só o que `resolveWorkFolder` aceita: repositório de `<projeto>/repositories/`, worktree listada pelo git dele,
 * dentro do projeto e com o `.git` conferido — nunca um caminho livre. Opcional por agente (tela Ferramentas).
 *
 * ⚖️ Vale na hora para as ferramentas do gateway (o contexto do turno é o mesmo objeto) e para o portão das nativas do Claude, por
 * caminho absoluto; o `cwd` do CLI e as nativas das outras lanes, no próximo turno. O processo em segundo plano já aberto fica na pasta em que nasceu.
 */
export function switchContextTool(desk: IContextDesk): ILocalTool {
  return {
    origin: 'local',
    name: SWITCH_CONTEXT_TOOL,
    description:
      "Switches this conversation's working context inside the project: another repository, an existing git worktree (by folder or branch), " +
      `the main checkout ("${MAIN_CHECKOUT}") or, if the conversation started there, the project root ("${PROJECT_ROOT}"). ` +
      'No arguments: lists repositories, worktrees and branches. Does not create worktrees nor change the branch of a main checkout. ' +
      'Other repositories are closed until you switch to them. From then on run_bash, the file tools and git work there; background processes already running keep their folder.',
    inputSchema: {
      type: 'object',
      properties: {
        repository: { type: 'string', description: 'Repository folder in repositories/ (default: the current one, or the only one)' },
        worktree: { type: 'string', description: `Worktree folder name or branch; "${MAIN_CHECKOUT}" = main checkout; "${PROJECT_ROOT}" = project root` },
        branch: { type: 'string', description: 'Branch: goes to the worktree (or main checkout) that has it checked out' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      const metadata = sessionId ? desk.metadataOf(sessionId) : undefined
      const projectId = text(metadata?.[PROJECT_METADATA_KEY])
      if (!sessionId || !metadata || !projectId) return { status: 'error', result: `${SWITCH_CONTEXT_TOOL} only works in a conversation inside a project.` }
      const projectDir = desk.projectDir(projectId)
      const currentRepository = text(metadata[REPOSITORY_METADATA_KEY])
      const currentWorktree = currentRepository ? text(metadata[WORKTREE_METADATA_KEY]) : undefined
      const startedAtRoot = !currentRepository || metadata[CONTEXT_ORIGIN_METADATA_KEY] === 'project'
      const worktree = text(args.worktree)
      const branch = text(args.branch)
      // ⚖️ Na raiz de um projeto com UM repositório não há o que escolher: a recusa só custava uma segunda chamada. Com vários,
      // o agente segue dizendo qual.
      const all = currentRepository ? [] : listRepositories(projectDir)
      const repository = text(args.repository) ?? currentRepository ?? (all.length === 1 ? all[0].name : undefined)

      try {
        if (!worktree && !branch && !text(args.repository)) return { status: 'success', result: listing(projectDir, currentRepository, currentWorktree, startedAtRoot) }

        if (worktree === PROJECT_ROOT) {
          if (!startedAtRoot) return { status: 'error', result: `Cannot switch: ${PROJECT_ROOT} is only for conversations that started at the project root.` }
          desk.place(sessionId, undefined, undefined)
          // Como a conversa que nasce na raiz: sem pasta de trabalho no contexto (a do projeto vale).
          if (context) delete context.workFolder
          return { status: 'success', result: `Now working at the project root (${projectDir}). ${AFTER}` }
        }
        if (!repository) return { status: 'error', result: 'This conversation is at the project root: pass repository (a folder in repositories/).' }
        if (desk.repositoryAllowed && !desk.repositoryAllowed(sessionId, projectId, repository))
          return { status: 'error', result: `Cannot switch: this agent is not allowed in repository ${repository} (repository rule). Ask the project admin.` }

        let wanted = worktree === MAIN_CHECKOUT ? undefined : worktree
        if (!wanted && branch) {
          const entry = listRepositories(projectDir).find((candidate) => candidate.name === repository)
          if (!entry) throw new WorkFolderError(`repository: ${repository} não existe em repositories/`)
          const tree = entry.worktrees.find((candidate) => candidate.branch === branch)
          if (tree) wanted = tree.name
          else if (entry.branch !== branch)
            return { status: 'error', result: `Cannot switch: no worktree of ${repository} is on branch ${branch}. Create one with the project's script, then switch to it.` }
        }
        const folder = resolveWorkFolder(projectDir, repository, wanted)
        desk.place(sessionId, repository, folder.worktree)
        if (context) context.workFolder = { ...folder, projectDir }
        const current = currentBranch(folder)
        const where = folder.worktree ? `worktree ${folder.worktree} of ${repository}` : `the main checkout of ${repository}`
        return { status: 'success', result: `Now working in ${where} (${folder.dir}${current ? `, branch ${current}` : ''}). ${AFTER}` }
      } catch (error: unknown) {
        if (error instanceof WorkFolderError) return { status: 'error', result: `Cannot switch: ${error.message}` }
        throw error
      }
    },
  }
}

const AFTER =
  'run_bash, the file tools and git use it from now on; other repositories stay closed. ' +
  'Built-in file tools of your runtime (Read, Edit, Write): use absolute paths there until your next turn; if they refuse, use the gateway tools. Background processes already running keep their folder.'

/** Os repositórios do projeto, as worktrees e os branches, com a marca do contexto atual. */
function listing(projectDir: string, repository: string | undefined, worktree: string | undefined, startedAtRoot: boolean): string {
  const here = ' ← this conversation'
  const lines = startedAtRoot ? [`- ${PROJECT_ROOT}${repository ? '' : here}`] : []
  for (const entry of listRepositories(projectDir)) {
    const mine = entry.name === repository
    lines.push(`- ${entry.name} (${MAIN_CHECKOUT}${entry.branch ? ` [${entry.branch}]` : ''})${mine && !worktree ? here : ''}`)
    for (const tree of entry.worktrees) lines.push(`  - ${tree.name}${tree.branch ? ` [${tree.branch}]` : ''}${mine && tree.name === worktree ? here : ''}`)
  }
  return lines.length ? `Contexts of this project:\n${lines.join('\n')}` : 'This project has no repositories.'
}
