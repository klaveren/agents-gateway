/**
 * O FIM COMUM dos protocolos: migrar de outro ambiente POR FORA do Importador (o agente lê o repositório e grava com
 * `save_*`). Uma seção só, igual em todos — o que muda de um tipo para outro já está no protocolo dele.
 */
export const MIGRATION_SECTION = `## Migration (outside the Importer)
When the artifact comes from the repository and you save it directly (not through Importer review): read the whole source, adapt it to this protocol (rewriting is allowed here), check in the code every name the text cites before saving, and save with \`importedFrom: { path }\` (the source's main file: this removes the item from the Importer queue) and the group's \`tags\`. A response with \`importer.marked: false\` gives the reason: fix and save again.`
