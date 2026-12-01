import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir uma ADR. ⚠️ Mudou o texto, sobe a versão. */
export const ADR_PROTOCOL: ICoreProtocol = {
  kind: 'adr',
  version: '1.3.0',
  title: 'Protocolo de construção de ADR',
  body: `# ADR building protocol

An ADR records ONE DECISION and the WHY. The conversation receives only the index and the agent reads it with read_doc when it needs to understand why something is as it is — and not to propose again what was already discarded.

## Principles
1. **One decision per ADR.** Two decisions are two ADRs, each with its own why.
2. **Status is a field, not text.** \`status\`: \`proposed\`, \`accepted\`, \`superseded\` or \`archived\` (rejected or no longer valid). An ADR is never rewritten to change the decision: a NEW ADR lists the old one in \`supersedes\`, and the gateway marks the old one superseded. Superseded and archived leave the conversation index (search still finds them, marked) — the why stays, the dead decision does not compete with the live one.
3. **Dated.** The decision date in the body: today's context is not tomorrow's.
4. **Context is what forced the decision.** Facts and constraints, measured when possible — not the narrative of who did what.
5. **Alternatives matter as much as the choice.** What was considered and why it lost: it stops someone reopening the same discussion.
6. **Consequences include the cost.** What gets easier, what gets harder, what becomes mandatory.
7. **The rule that comes out of the decision lives in a spec.** The ADR explains; the spec commands. Cite the spec by id.
8. **The id names the decision.** Lowercase and hyphens ("adr-sqlite-as-database"). The summary, one line: what was decided.
9. **Does the decision deserve a spec?** Four questions: does it change how the work is done? Does it apply beyond this case? Would it stay hidden if it lived only in the ADR? Is it a rule that crosses the environment? 0 or 1 "yes": stays only in the ADR. 2: reinforce the spec that already covers the subject. 3 or 4: create or update the spec — and the ADR cites it by id.

## The body
\`\`\`markdown
# <Decision title>

**Date:** YYYY-MM-DD

## Context
<the problem and constraints that forced the decision>

## Decision
<what was decided, in one or two sentences>

## Alternatives considered
- <alternative> — <why not>

## Consequences
- <what improves>
- <what it costs or becomes mandatory>
\`\`\`

## Scope
- Global applies to all projects; project-scoped only to that project. When unsure, project.
- A relation to another document is an ATTACHMENT in the panel (docIds; large ones by reference in docRefs), never a file path cited in the text.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the ADR cites exists and whether it is the source of truth or a generated copy. An ADR carrying decision history: the history is content; only the old-system stamp leaves. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
