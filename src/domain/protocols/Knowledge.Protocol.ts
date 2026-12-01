import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir CONHECIMENTO (o estudo de um tema). ⚠️ Mudou o texto, sobe a versão. */
export const KNOWLEDGE_PROTOCOL: ICoreProtocol = {
  kind: 'knowledge',
  version: '1.1.0',
  title: 'Protocolo de construção de conhecimento',
  body: `# Knowledge building protocol

Knowledge is the SYNTHESIS of a topic from canonical, external sources — books, papers, official documentation, standards, primary authors. It is the solid, current base that comes BEFORE writing a spec, skill or ADR: whoever decides reads the study, not the internet again. The conversation receives only the index (id, title, summary) and the agent reads the whole study with read_doc when the subject comes up.

## 0. Classify before researching
It is knowledge when the subject is a topic of the world (a pattern, technique, technology, concept). It is NOT:
- a finding about our own system → a spec (how it must be) or part of the work;
- a decision taken → an ADR;
- a rule to follow → a rule or spec.
Real code enters only as VALIDATION of what the sources say, never as the subject of the study. If it is not knowledge, say what it is and stop.

## 1. Do not duplicate
Before researching, check what exists ("What already exists" and a document search, search_docs, by subject and synonyms). Does the topic already have a study? UPDATE the existing one (same id) instead of creating another. One study per topic — never a mammoth document with several.

## 2. Sources, in this order
1. Canonical books (O'Reilly, Addison-Wesley, Pragmatic, IEEE Press).
2. Papers (arXiv, ACM, IEEE, USENIX).
3. Official documentation and standards (the vendor's, RFC, ISO, W3C).
4. Articles by primary authors (the blog of whoever created the concept).
5. Real code, only to validate.
For each source: confirm it is primary (not a third-party summary, not SEO blog), extract concepts not opinions, and note the URL and access date. Read the source — do not cite what you only saw in a search snippet.

## 3. Synthesis
For the topic, establish: the formal definition (per the primary source), the problem it solves, the components, the relation to what already exists here (other studies, specs, ADRs), where it applies in this environment and what is still unknown (the gaps).

## 4. The body
Impersonal, technical, present tense — a reference library, never a diary ("I learned", "I changed my mind" do not belong). Deliver only when complete: a half study is not knowledge.

\`\`\`markdown
# <Topic>

<Direct paragraph defining the concept, per the primary source.>

## The problem it solves
- …

## Components / how it works
- …

## When to use and when not to
- ✅ …
- ⛔ …

## Where it applies here
<How the concept connects to this environment: which specs, ADRs, skills or agents it grounds or should ground.>

## Gaps
- <what the sources do not answer, or what still needs measuring here>

## Sources
- <Author, year. Title. URL — accessed YYYY-MM-DD>
\`\`\`

## Identification
- id as a slug naming the topic ("feature-flags", "hexagonal-architecture").
- One-line summary: what the study covers — it appears in the index of every conversation.
- Scope: global (applies to all projects) when the topic is general; project when specific to it. When unsure, global.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before deciding, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether what the study cites exists and whether it is the source of truth or a generated copy. The study's sources, URLs and access dates are content: they stay. When ambiguous, ask the person.

${MIGRATION_SECTION}`,
}
