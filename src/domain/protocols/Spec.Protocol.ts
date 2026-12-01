import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir uma SPEC. ⚠️ Mudou o texto, sobe a versão. */
export const SPEC_PROTOCOL: ICoreProtocol = {
  kind: 'spec',
  version: '1.2.0',
  title: 'Protocolo de construção de spec',
  body: `# Spec building protocol

A spec says HOW SOMETHING MUST BE: a standard, a contract, a concept. The conversation receives only the index (id, title, summary) and the agent reads the whole spec with read_doc when the subject comes up; one marked in the project's or agent's initial context goes whole into the prompt. Skills and commands attach it instead of repeating its rules.

## Principles
1. **Single source.** A rule lives in ONE spec. If another spec covers the subject, adjust it or cite it by id — never copy. Two versions of a rule diverge at the first edit.
2. **The summary is the trigger.** One concrete line of what the spec covers: the only thing the agent reads before deciding to open it.
3. **The id names the subject.** Lowercase and hyphens ("rest-api-standards"). It never changes afterwards: skills and commands point to it.
4. **Rule, not history.** What holds, in the present. Why it was decided is an ADR — cite it by id when helpful.
5. **Verifiable.** Each rule lets you say whether something conforms. A good and a bad example when the rule leaves doubt.
6. **No secrets.** The variable or credential name, never the value.
7. **Sized to the subject.** If it goes in the initial context, every word weighs on every project conversation: cut what does not change a decision.
8. **Say who loads it.** At the top: whether it goes in the initial context (of which project or agents) or only on demand, via the index. A spec that grows endlessly (history, logs) never goes in the initial context.
9. **A superseded rule leaves.** The spec describes only what holds. A replaced rule is deleted, with no "obsolete" or "replaced by" — otherwise an agent applies the dead rule. The reason for the change is an ADR.
10. **Few, by topic.** One spec per durable topic, never one per case. Does the subject already have a spec? Adjust it.

## The body
\`\`\`markdown
# <Title>

**Goal:** <one sentence — what this spec guarantees>.
**Loaded by:** <initial context of … | on demand, via the index>

## Rules
1. <verifiable rule>
2. …

## Examples
- ✅ <conforming>
- ⛔ <non-conforming, and why>

## Out of scope
- <what this spec does not cover, and where it is (id of another spec or ADR)>
\`\`\`

## Scope
- Global applies to all projects; project-scoped only to that project. When unsure, project.
- A relation to another document is an ATTACHMENT in the panel (docIds; large ones by reference in docRefs), never a file path cited in the text.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the spec cites exists and whether it is the source of truth or a generated copy. A long spec or one mixing subjects: propose splitting by heading (split), not summarizing. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
