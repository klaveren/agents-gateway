import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir uma SKILL. ⚠️ Mudou o texto, sobe a versão. */
export const SKILL_PROTOCOL: ICoreProtocol = {
  kind: 'skill',
  version: '1.4.0',
  title: 'Protocolo de construção de skill',
  body: `# Skill building protocol

A skill is a WAY OF DOING something. The agent sees only its id and description in the prompt and loads the whole skill (with use_resource) when the subject comes up. It only works if the agent knows WHEN to load it and, once loaded, exactly WHAT TO DO.

## Principles
1. **A skill is the how, never the why.** Rules, standards, concepts and decisions live in specs and ADRs. The skill does not rewrite them: it ATTACHES the documents it depends on (docIds), which travel with it. A rule copied into a skill is a second truth that diverges at the first edit.
2. **The description is the trigger.** It is the only thing the agent reads before deciding to load. One concrete sentence: what the skill does and when to use it ("Reviews a pull request against the project's API standards"). Never "a skill useful for many things".
3. **The id names the job.** Lowercase and hyphens, 2 to 48 characters. Never the name of who uses it: the executing agent may change.
4. **One responsibility.** Two jobs used at different moments are two skills.
5. **No secrets in the body.** Keys, passwords, tokens and URLs with credentials stay out: every agent that uses the skill reads the body and it is stored in conversations. State the NAME of the variable or credential the environment provides, never the value.
6. **Data is sacred.** If the skill changes or deletes persistent data (database, file, queue, storage), the body orders a backup or copy BEFORE the destructive step and says how to verify it exists.
7. **Contract skills.** When the skill applies a standard (API, data, architecture), step one requires the attached documents: if any is inaccessible, the agent REFUSES and names the missing one — it never invents the standard. The model solves the problem inside the contract, not the contract.

## The body
Operational markdown, no overview or theory (that is the attached spec), in this order:

\`\`\`markdown
# <Friendly name>

**Goal:** <one sentence>.

## 1. Input and validation
- What to check before starting (is the request complete? does the target exist?).
- What to ask the person when something is missing.

## 2. Execution
- Imperative steps, in order. Each says what to do, with which tool, and the expected result.
- Where there is a decision, its criterion.

## 3. Output and verification
- [ ] What must be true to call it done.
- [ ] What to report to the person (including what failed).
\`\`\`

- Imperative and short. One step per line.
- Cite attached documents by title when a step depends on them ("follow the API Standards spec").
- Examples only when the output format matters.
- **Several actions** (create, change, use, validate): the body opens with a map (action → section) and each action has its own section. An action that is large alone becomes another skill; the procedure for one situation becomes a trigger (below).
- **Scripts:** a step that runs a repository script carries its card — command, arguments, prerequisites, expected output and what to do on failure.

## Files and variables
- **Files (scripts, templates, data)** live in the skill's gateway folder — \`projects/<project>/skills/<id>/…\` (\`global/skills/<id>/…\` if global) — READ-ONLY for agents. use_resource shows the folder and each file's path.
- The body cites a file by its RELATIVE path (\`scripts/balance.mjs\`) and says to run it from the folder.
- **Adding or replacing files:** \`attach_resource_files\` — the gateway copies, on the server, from a project folder (old format: \`repositories/<repo>/.agents/skills/<id>/scripts\`). Nobody writes to the folder by hand. Excluded, with the reason: \`node_modules\`, \`.git\`, \`.env*\`, \`.credentials\`, keys, binaries, files over 1 MB and any file with secrets.
- **Secrets never in a file or the body:** the script reads the environment variable (\`process.env.NAME\`, \`$NAME\`) and the variable is registered in the skill's **Variáveis** tab (request it with \`request_secret\`, by name and purpose; only the person types the value). It applies once the skill is loaded in the conversation. Printing the variable is refused, and anything leaving with the value is masked.
- List in the body the variables the skill needs (name and purpose): that tells users what is missing.

## Triggers
The procedure for ONE situation inside the skill ("when the deploy fails", "when it is the first time in the project") is a TRIGGER of the skill, not a body section or a separate skill. Once the skill is loaded, the agent sees only each trigger's id and "when", and loads the procedure (use_resource, type trigger, id \`<skill>/<trigger>\`) only when the situation happens.
- One trigger per situation; the id names the job (lowercase, hyphens); "when" is one line with the firing condition.
- The trigger body follows the skill body's operational format, with only what that situation needs.
- What applies EVERY time the skill is used stays in the body; what applies in one situation goes in a trigger. A body that grows with special cases is a misplaced trigger.

## Scope
- Global applies to all projects; project-scoped only to that project. When unsure, project.
- An attached document must be global or from the skill's project.
- A large document goes by reference (docRefs): the loaded skill lists id, title and size, and the agent reads it with read_doc only when a step asks.
- The agent only uses the skill after someone enables it in the agent's Recursos tab.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the skill cites exists, whether it is the source of truth or a copy generated for a CLI, and which agents use it. A document path cited in the text becomes an attachment (whole or by reference), by id. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
