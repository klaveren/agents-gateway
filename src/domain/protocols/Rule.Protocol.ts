import { ICoreProtocol } from '@domain/models/Protocol.Model'
import { MIGRATION_SECTION } from './Migration.Section'

/** O protocolo do core para construir uma RULE. ⚠️ Mudou o texto, sobe a versão. */
export const RULE_PROTOCOL: ICoreProtocol = {
  kind: 'rule',
  version: '1.3.0',
  title: 'Protocolo de construção de rule',
  body: `# Rule building protocol

A rule is an ENVIRONMENT RULE: it enters the prompt of EVERY new conversation (global ones in all projects; project ones only in that project) and applies to every response and every tool. So each rule costs tokens in every conversation, forever: only the non-negotiable goes in.

## Principles
1. **One rule per record.** Two rules in one cannot be turned on or off separately.
2. **Short title, imperative body.** The title names the rule ("Customer data"); the body says what to do or not do, in one to three sentences ("Never change or delete customer data without a backup and the person's confirmation.").
3. **Positive law, present tense.** The rule states what holds — never the history of how it came about ("after the March incident…"). History costs tokens in every conversation and reinforces what you wanted to avoid.
4. **Only the non-negotiable.** Preference, style and step-by-step are not rules: they are specs (the standard) or skills (the way to do it). If it needs an example or more than two sentences, it is a spec.
5. **No duplication.** If a spec already says it, the rule does not repeat it: either the spec goes in the project's initial context, or the rule only points at what is inviolable.
6. **Verifiable.** A reader of the response can tell whether the rule was followed. "Be careful" is not verifiable; "Confirm with the person before deleting" is.
7. **No secrets.** The rule goes to every agent and is stored in conversations.
8. **Norm, boundary and the sentence that closes the loophole.** The rule says what it requires or forbids, the exact exception, and closes the obvious excuse ("also applies via script"). Too short becomes a slogan that gets bypassed: none of the three parts goes. The incident that motivated it goes in an ADR.
9. **Who executes?** Before writing: if EVERY agent complies, it is a rule. If only a group, it is a spec in that group's initial context (the project or the agents). If only one role, it is that agent's prompt. If nobody needs to know because a permission or script prevents it, it is the lock (permission rule), not text.
10. **Single truth.** The rule changed: rewrite it as it holds now. Never "replaces the previous one": the old rule is not cited, so nobody applies it by mistake.

## Scope
- Global: applies in all projects. Project: only in its conversations, after the global ones. When unsure, project.
- In conflict with a request, the rule wins — the agent says which rule prevents it.

## Import mode
When the artifact comes from another format (via the Importer), the source text is preserved: do not rewrite it, only adapt it to the environment standard by proposing operations (metadata, cited path → panel link, heading level, split by heading, removal of old-system content with the reason). Before classifying, check the repository only as needed (list_repository_files, read_repository_file; each read costs tokens): whether the rule is already in another file (the source of truth counts, not the generated copy) and whether the file is a CLI/IDE entry point.

⛔ BEFORE THE DRAFT, CLASSIFY each source passage — mandatory; put the classification at the end of your response (passage → what it is → what you did):
- **Non-negotiable rule** (short, imperative, applies to every agent): one rule per rule — split with split, each with its own title.
- **Description, explanation, golden path, step-by-step, example**: not a rule, a spec. **Decision with its why, history of laws**: an ADR. Say so; if the person asks in this conversation, reclassify the item (only without a draft); in a conversation running unattended, flag it at the end.
- **IDE or CLI context** (a tool's boot, "read X before starting", the tool's persona, where rules live, how the tool finds the environment): neither a rule nor environment content — the gateway fills that role (rules, initial context, agents). Build no draft; say the item stays unknown or is excluded.
- **Stamp, authorship history, old-system metadata**: always remove (remove, with the reason).
- **Mixed file** (laws and explanation together): the laws leave with split, one rule each; the leftover explanation is not a rule — say it goes to a spec and which passage.

⛔ A rule over 4 KB is refused on delivery: split into several or say the item is a spec. When ambiguous, ask the person (in an unattended conversation, take the most faithful to the source and flag it at the end).

${MIGRATION_SECTION}`,
}
