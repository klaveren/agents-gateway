import { PROJECT_METADATA_KEY, REPOSITORY_METADATA_KEY, WORKTREE_METADATA_KEY } from '@domain/Session.Metadata'
import { currentBranch, listWorktrees, resolveWorkFolder, WorkFolderError } from '@infra/workspace/Work.Folder'
import type { ILocalTool, IToolResult } from './Tool.Types'

export const SWITCH_WORKTREE_TOOL = 'switch_worktree'
/** O checkout principal do repositório (sai da worktree). */
export const MAIN_CHECKOUT = '@main'

/** O que a ferramenta usa: a metadata viva da conversa, gravar o lugar novo e a pasta do projeto. */
export interface IWorktreeDesk {
  metadataOf(sessionId: string): Record<string, unknown> | undefined
  /** Grava o repositório e a worktree da conversa (`undefined` = checkout principal); vai ao banco no fim do turno. */
  place(sessionId: string, repository: string, worktree: string | undefined): void
  projectDir(projectId: string): string
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/**
 * 🌿 `switch_worktree`: o agente que entrega código troca a pasta de trabalho da PRÓPRIA conversa para outra worktree que já
 * existe (criar continua sendo do script do projeto). ⛔ Só o que `resolveWorkFolder` aceita: repositório de
 * `<projeto>/repositories/`, worktree listada pelo git dele, dentro do projeto e com o `.git` conferido — nunca um caminho
 * livre. Opcional por agente (tela Ferramentas): não vem com "todas as ferramentas" de ninguém.
 *
 * ⚖️ Vale na hora para as ferramentas do gateway (o contexto do turno é o mesmo objeto) e no próximo turno para o resto
 * (o `cwd` do CLI e as ferramentas próprias dele). O processo em segundo plano já aberto fica na pasta em que nasceu.
 */
export function switchWorktreeTool(desk: IWorktreeDesk): ILocalTool {
  return {
    origin: 'local',
    name: SWITCH_WORKTREE_TOOL,
    description:
      `Switches this conversation's working folder to an existing git worktree of the project (does not create one). ` +
      `No worktree: lists the worktrees of the repository. "${MAIN_CHECKOUT}" goes back to the main checkout. ` +
      'From then on run_bash, the file tools and git work there. Background processes already running keep their folder.',
    inputSchema: {
      type: 'object',
      properties: {
        worktree: { type: 'string', description: `Worktree folder name or branch; "${MAIN_CHECKOUT}" = main checkout; empty = list` },
        repository: { type: 'string', description: 'Repository folder in repositories/ (default: the one of this conversation)' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      const metadata = sessionId ? desk.metadataOf(sessionId) : undefined
      const projectId = text(metadata?.[PROJECT_METADATA_KEY])
      if (!sessionId || !metadata || !projectId) return { status: 'error', result: `${SWITCH_WORKTREE_TOOL} only works in a conversation inside a project.` }
      const repository = text(args.repository) ?? text(metadata[REPOSITORY_METADATA_KEY])
      if (!repository) return { status: 'error', result: 'This conversation is not in a repository: pass repository (a folder in repositories/).' }
      const current = text(metadata[REPOSITORY_METADATA_KEY]) === repository ? text(metadata[WORKTREE_METADATA_KEY]) : undefined
      const asked = text(args.worktree)
      const projectDir = desk.projectDir(projectId)

      try {
        if (!asked) {
          const main = resolveWorkFolder(projectDir, repository)
          const lines = listWorktrees(main.repositoryDir!).map((entry) => {
            const mark = entry.name === current ? ' (this conversation)' : ''
            return `- ${entry.name}${entry.branch ? ` [${entry.branch}]` : ''}${mark}`
          })
          const head = `${MAIN_CHECKOUT}${current ? '' : ' (this conversation)'}`
          return { status: 'success', result: `Worktrees of ${repository}:\n- ${head}\n${lines.join('\n') || '(none yet)'}` }
        }
        const folder = resolveWorkFolder(projectDir, repository, asked === MAIN_CHECKOUT ? undefined : asked)
        desk.place(sessionId, repository, folder.worktree)
        if (context) context.workFolder = { ...folder, projectDir }
        const branch = currentBranch(folder)
        const where = folder.worktree ? `worktree ${folder.worktree}` : `the main checkout of ${repository}`
        return {
          status: 'success',
          result:
            `Now working in ${where} (${folder.dir}${branch ? `, branch ${branch}` : ''}). run_bash, the file tools and git use it from now on. ` +
            'Built-in tools of your own runtime (if any) follow from the next turn; until then use the gateway tools. Background processes already running keep their folder.',
        }
      } catch (error: unknown) {
        if (error instanceof WorkFolderError) return { status: 'error', result: `Cannot switch: ${error.message}` }
        throw error
      }
    },
  }
}
