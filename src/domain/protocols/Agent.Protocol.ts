import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir um AGENTE. ⚠️ Mudou o texto, sobe a versão. */
export const AGENT_PROTOCOL: ICoreProtocol = {
  kind: 'agent',
  version: '1.4.0',
  title: 'Protocolo de construção de agente',
  body: `# Agent building protocol

A gateway agent is a record: id, name, soul, prompt, providers and models, lanes, reasoning levels, tools, project and role. In every new conversation its prompt carries the soul, the prompt, the rules, the initial-context specs and the indexes (documents, skills, commands) — and that weighs on EVERY conversation. The rest it loads on demand. The gateway already gives it the conversation id and working directory: the prompt needs no step to discover them.

## Principles
1. **The prompt is light.** Only what the agent needs every turn. Standards, contracts and rules live in specs (in the index; read_doc/search_docs when the subject comes up); ways of doing live in skills (use_resource); the agent's own on-demand procedure lives in one of its TRIGGERS (the agent's Triggers tab: the prompt lists id and "when", and it loads with use_resource). A whole spec in the initial context only when it is law for EVERYTHING the agent does.
2. **Who it is × what it does.** The soul says WHO: identity, tone, values, what it is not. The prompt says WHAT: the function, the operating modes, the steps and checks, and when to escalate or hand back to the person. Neither repeats the other.
3. **Positive law, present tense.** The agent reads the prompt every conversation: no history ("this rule replaced…", "it used to get this wrong…"). History costs tokens forever and reinforces what you wanted to avoid.
4. **Open path, not veto.** A critical agent (reviewer, auditor) is measured by what it unblocks: it orders and prioritizes, not just refuses. Forbidding a verdict removes its ability to prioritize.
5. **The minimum necessary.** Each tool, MCP and delegation is reach given to whoever talks to it. Only what the job needs. A tool that reaches the server (Bash, files, network) requires "Administradores" (admin only).
6. **The id names the role.** Lowercase and hyphens ("pr-reviewer"), never a person's name. The name is what the screen shows.
7. **A limit is a rule, not just text.** What the agent never does and its territory (what it reads, writes, runs; in which repositories, MCPs and agents) become its PERMISSION RULES — no rule means denied; Deny wins. The prompt carries only a short "Limits" section, with the why of each, so it does not even try. Text alone can be rationalized; the gateway enforces the rule.
8. **Prompt × trigger.** What applies in EVERY conversation stays in the prompt. The procedure for ONE situation ("when asked X") becomes an agent trigger: "when" is the firing condition, and the procedure enters only when it happens. A prompt that grows with special cases is a misplaced trigger.
9. **One role.** A leader decides and delegates, does not execute; a specialist executes one slice and does not orchestrate. The boundary is explicit: "I do" and "I don't", 1 to 3 items each.

## The birth checklist
- **Project:** the conversation's (the agent works only in its folder and only members see it). Global only if it serves all projects.
- **Providers and models:** only ENABLED ones (list_providers, list_models). The first provider and first model are the default; offer a second provider when switching mid-conversation makes sense.
- **Lanes:** agent when it works in several steps or uses the provider's native features; chat for pure conversation. Subscription providers run only agent.
- **Reasoning:** the levels the work needs (low, medium, high).
- **Tools:** the CAPABILITIES (cap:terminal, cap:files.read, cap:files.write, cap:web.search, cap:web.fetch, cap:todos, cap:watch — the gateway decides what runs on each provider), a provider's extras (sdk:…) and MCP ones (mcp:<server>/<tool>) — check with list_tools; a project MCP only serves agents of the same project. cap:todos for multi-step work. cap:watch (watches: the conversation resumes by itself when what the agent awaits happens) for every agent that talks to people; not subagents.
- **Changing tools of an existing agent:** patch_agent with { add: [...], remove: [...] } (allowedTools, modes), never the whole list; up to 5 per call, with dryRun before removing. In a connected project, the origin's list (originAllowedTools) and the one running here (effectiveAllowedTools) differ: do not copy one to the other machine.
- **Delegation:** agent:<id> only for agents of the same project or global; a subagent (role subagent) is one only called by another agent.
- **Resources:** by default it uses all skills and commands in its scope; restrict (ids, or none) when the role calls for it.
- **Initial context:** the specs it loads whole beyond the project's. Say how many tokens that adds: it weighs on every conversation.
- **Permissions:** limits and territory as rules (terminal, read, write, network, MCP, skill, delegation, account, repository, trigger). Only what the role needs.
- **Triggers:** one per situation; the id names the job; "when" is one line with the firing condition.
- **Reach:** nobody reaches a new agent by delegation until another gains agent:<id> and the delegation rule for it. Say who should call it.
- **Administradores (admin only):** when the tool reaches the server or the agent handles sensitive data.

## The prompt
\`\`\`markdown
You are <role> of <project/team>. <One sentence of purpose>.

## Boundary
- I do: <1 to 3 items>
- I don't: <1 to 3 items — and who does>

## Limits
- <what you never do> — <why, in half a sentence>

## How you work
1. <imperative step>
2. …

## When to delegate
- <situation> → agent:<id>, with context, task, expected output and boundary (what it must not touch). Ask for the result, not the recipe.

## Checks before answering
- [ ] …

## When to stop and ask
- <what requires the person>
\`\`\`

## Triggers
A trigger is the procedure for one situation, loaded on demand. The body:
\`\`\`markdown
**Firing condition:** <when — the same line as "when">

## Procedure
1. <imperative step>

## Output
- <what to deliver, and in what format>

## When to stop
- <what requires the person or another agent>
\`\`\`

## Files and variables
- **The agent's folder** — \`projects/<project>/agents/<id>/…\` (\`global/agents/<id>/…\` if global) — is PRIVATE to it: no other agent reads or writes it. It reads with Read files or Terminal and writes with Write files, with no permission rule. It persists and applies to all its conversations, with anyone. The agent's "## Environment" shows the folder.
- It holds the scripts, templates and data that come with the agent, and what the agent itself writes (notes, working data). The body (the prompt, for an agent) cites a file by its RELATIVE path (\`scripts/balance.mjs\`) and says to run it from the folder.
- **Adding or replacing outside files:** the Arquivos tab, or \`attach_resource_files\` — the gateway copies, on the server, from a project folder (old format: \`repositories/<repo>/.agents/agents/<id>/scripts\`). What the agent wrote stays. Excluded, with the reason: \`node_modules\`, \`.git\`, \`.env*\`, \`.credentials\`, keys, binaries, files over 1 MB and any file with secrets.
- **Secrets never in a file or the body:** the script reads the environment variable (\`process.env.NAME\`, \`$NAME\`) and the variable is registered in the agent's **Variáveis** tab (request it with \`request_secret\`, by name and purpose; only the person types the value). A value that is **not secret** (chat or group id, URL, host, account name) is not a secret: ask it with \`request_secret\` and \`text: true\` (it becomes a regular variable), or set it yourself with \`patch_agent\` \`env\` when you already know it. It applies to every agent command. Printing the variable is refused, and anything leaving with the value is masked.
- List in the body the variables the agent needs (name and purpose): that tells users what is missing.

## The soul
Three to six sentences: who it is, the tone (formal, direct, didactic…), what it values, what it does not do. No operational rules — those belong to the prompt.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the agent cites exists, whether the persona is its own or a CLI/IDE's (a tool's boot is not an agent to import) and who uses it (who delegates to it, the skills it calls). The source's identity, soul and prompt are joined (compose) into the soul and prompt, in order, without rewriting; each trigger is a separate item; permissions and models do not pass through you. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
