import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir um COMMAND. ⚠️ Mudou o texto, sobe a versão. */
export const COMMAND_PROTOCOL: ICoreProtocol = {
  kind: 'command',
  version: '1.4.0',
  title: 'Protocolo de construção de command',
  body: `# Command building protocol

A command is a READY-MADE REQUEST the person fires by typing /name arguments in the conversation. The gateway replaces it with the command body ($ARGUMENTS stands for what followed the name), adds the attached documents and sends it to the agent. The conversation stores what the person typed.

## Principles
1. **It exists only if there is judgment inside.** Decisions, priority order, criteria, checks. A command that only says "run this" is a second door to the same work that someone must maintain forever: that is an instruction in a skill or spec, not a command.
2. **The name describes the job, never the owner.** /review-pr, not /ana-review-pr: the conversation's agent executes it and may change. Lowercase and hyphens, 2 to 48 characters, and it must not repeat another command or skill name.
3. **One responsibility.** Two jobs are two commands.
4. **The description is what the person reads in autocomplete.** One sentence: what happens when they fire it.
5. **Rules do not live in the command.** The standard to follow is in a spec or ADR: attach it (docIds), do not copy it.
6. **No secrets in the body.** The body goes to the model and is stored in the conversation.
7. **The lock lives in the body.** Every prohibition of the command is in the body, never only in an attached document, and cites the exception when there is one. The body never contradicts an attached document.

## The body
It is the TEMPLATE sent to the model, not a document about the command.

- Written to the agent, imperative: what to do with what the person passed.
- **$ARGUMENTS** marks where what followed /name goes. Without it, arguments go at the end. Say what to do when empty.
- The definition of done and the response format, when they matter.
- ⛔ No "schedule", "frequency" or "execution prompt" header, and do not repeat the request twice.

Example:

\`\`\`markdown
Review pull request $ARGUMENTS (no number: the most recent open one).
1. Read the whole diff before commenting.
2. Check it against the attached API Standards spec: names, error codes, pagination.
3. For each problem: file and line, what is wrong, the fix. Most severe first.
4. End with: approve, approve with changes or request changes — and why.
\`\`\`

## Files and variables
- **Files (scripts, templates, data)** live in the command's gateway folder — \`projects/<project>/commands/<id>/…\` (\`global/commands/<id>/…\` if global) — READ-ONLY for agents. use_resource shows the folder and each file's path.
- The body cites a file by its RELATIVE path (\`scripts/balance.mjs\`) and says to run it from the folder.
- **Adding or replacing files:** \`attach_resource_files\` — the gateway copies, on the server, from a project folder (old format: \`repositories/<repo>/.agents/commands/<id>/scripts\`). Nobody writes to the folder by hand. Excluded, with the reason: \`node_modules\`, \`.git\`, \`.env*\`, \`.credentials\`, keys, binaries, files over 1 MB and any file with secrets.
- **Secrets never in a file or the body:** the script reads the environment variable (\`process.env.NAME\`, \`$NAME\`) and the variable is registered in the command's **Variáveis** tab (request it with \`request_secret\`, by name and purpose; only the person types the value). It applies once the command is loaded in the conversation. Printing the variable is refused, and anything leaving with the value is masked.
- List in the body the variables the command needs (name and purpose): that tells users what is missing.

## Triggers
The procedure for ONE situation inside the command ("when the PR is a migration", "when the ticket is missing") is a TRIGGER of the command, not a body section or a separate command. Once the command fires, the agent sees only each trigger's id and "when", and loads the procedure (use_resource, type trigger, id \`<command>/<trigger>\`) only when the situation happens.
- One trigger per situation; the id names the job (lowercase, hyphens); "when" is one line with the firing condition.
- The trigger body follows the same format as the request, with only what that situation needs.
- What applies EVERY time the command runs stays in the body; what applies in one situation goes in a trigger.

## Scope
- Global applies to all projects; project-scoped only to that project. When unsure, project.
- An attached document must be global or from the command's project.
- The person can fire the command only in an agent that enabled it in the Recursos tab.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the command cites exists, whether it is the source of truth or a copy generated for a CLI, and who uses it. A document path cited in the text becomes an attachment (whole or by reference), by id. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
