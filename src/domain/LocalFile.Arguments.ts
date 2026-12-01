/**
 * ⚖️ O ARQUIVO DO AGENTE VAI COMO ARQUIVO, NUNCA COMO CAMINHO.
 *
 * O agente só escreve texto numa chamada de ferramenta: ele não tem como pôr os bytes de uma imagem nos argumentos. O que ele
 * tem é o caminho do arquivo, e esse caminho só existe na máquina DELE — a do gateway que roda a conversa. Um MCP em outra
 * máquina que recebe o caminho procura no disco errado ("arquivo não encontrado": o agente num gateway, o MCP
 * em outro servidor).
 *
 * Por isso o MCP DECLARA, no `_meta` da ferramenta (o lugar que o protocolo reserva para extensões — sobrevive a qualquer
 * conversão de esquema do SDK do servidor), quais campos são caminho de arquivo local e onde o conteúdo deve entrar:
 *
 *   _meta: { 'agents-gateway/local-files': [{ path: 'files[].filePath', content: 'base64', name: 'fileName' }] }
 *
 * `path`: os campos separados por ponto; `[]` depois de um campo = cada item da lista. O gateway, antes de repassar a chamada,
 * lê o arquivo (com as permissões de LEITURA do agente — o mesmo portão do `read_file`), põe o conteúdo em base64 no campo
 * `content` do MESMO objeto, o nome do arquivo REAL em `name` e TIRA o caminho. O MCP recebe o arquivo; o modelo
 * nunca vê os bytes; o caminho nunca sai da máquina. Servidor que não declara nada recebe os argumentos como vieram.
 *
 * Funções puras: quem lê o disco é o `read` injetado (`localFileReader`, em `File.Tools`).
 */

/** A chave do `_meta` da ferramenta onde o servidor declara os campos de arquivo local. */
export const LOCAL_FILES_META = 'agents-gateway/local-files'

/** O teto de UM arquivo quando a declaração não diz outro (o mesmo do `deliver_file`). */
export const LOCAL_FILE_MAX_BYTES = 20 * 1024 * 1024

/** O teto da SOMA dos arquivos de uma chamada: o corpo da chamada ao MCP carrega todos, em base64. */
export const LOCAL_FILES_TOTAL_MAX_BYTES = 100 * 1024 * 1024

/** Quantos níveis um `path` pode ter (objeto dentro de lista dentro de objeto…). */
const MAX_SEGMENTS = 8

/** Um campo de arquivo local, como o servidor o declarou (já conferido). */
export interface ILocalFileField {
  /** Os campos até o caminho; `each`: cada item da lista. O último é o campo do caminho. */
  segments: ReadonlyArray<{ key: string; each: boolean }>
  /** O campo, no MESMO objeto do caminho, que recebe o conteúdo em base64. */
  content: string
  /** O campo, no mesmo objeto, que recebe o nome do arquivo real (o que o agente escreveu ali é trocado). */
  name?: string
  /** O teto deste arquivo, em bytes (nunca acima de `LOCAL_FILE_MAX_BYTES`). */
  maxBytes: number
}

/** A leitura de UM arquivo do agente: os bytes e o nome, ou o motivo da recusa (caminho, permissão, tamanho). */
export type TLocalFileRead = (path: string, maxBytes: number) => Promise<{ data: Buffer; name: string } | { error: string }>

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const KEY = /^[A-Za-z_$][\w$-]*$/

/**
 * Os campos de arquivo que o `_meta` da ferramenta declara. A declaração que não serve (sem `path` válido, sem `content`,
 * `content` igual ao campo do caminho, lista no último campo) fica de fora — nunca derruba a chamada.
 */
export function localFileFields(meta: unknown): ILocalFileField[] {
  const declared = isObject(meta) ? meta[LOCAL_FILES_META] : undefined
  if (!Array.isArray(declared)) return []
  const fields: ILocalFileField[] = []
  for (const item of declared) {
    if (!isObject(item) || typeof item.path !== 'string') continue
    const parts = item.path.split('.')
    if (parts.length > MAX_SEGMENTS) continue
    const segments = parts.map((part) => ({ key: part.endsWith('[]') ? part.slice(0, -2) : part, each: part.endsWith('[]') }))
    const last = segments[segments.length - 1]!
    if (segments.some((segment) => !KEY.test(segment.key)) || last.each) continue
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    if (!KEY.test(content) || content === last.key) continue
    const name = typeof item.name === 'string' && KEY.test(item.name.trim()) && item.name.trim() !== last.key ? item.name.trim() : undefined
    const maxBytes = typeof item.maxBytes === 'number' && item.maxBytes > 0 ? Math.min(item.maxBytes, LOCAL_FILE_MAX_BYTES) : LOCAL_FILE_MAX_BYTES
    fields.push({ segments, content, ...(name ? { name } : {}), maxBytes })
  }
  return fields
}

/**
 * Os argumentos com cada caminho declarado trocado pelo conteúdo do arquivo. Nada declarado (ou campo vazio): os
 * argumentos voltam iguais. Os originais nunca são alterados — o registro da conversa guarda o que o agente escreveu.
 *
 * ⛔ Recusa (e a chamada NÃO segue): o arquivo que não se pode ler, o que passa do teto, a soma acima do teto, e o campo de
 * conteúdo já preenchido junto do caminho (duas fontes para o mesmo arquivo).
 */
export async function fillLocalFiles(
  args: Record<string, unknown>,
  fields: readonly ILocalFileField[],
  read: TLocalFileRead,
): Promise<{ args: Record<string, unknown> } | { error: string }> {
  if (!fields.length) return { args }
  const budget = { left: LOCAL_FILES_TOTAL_MAX_BYTES }
  try {
    let out: unknown = args
    for (const field of fields) out = await fillAt(out, field, 0, '', read, budget)
    return { args: out as Record<string, unknown> }
  } catch (error: unknown) {
    if (error instanceof LocalFileRefusal) return { error: error.message }
    throw error
  }
}

class LocalFileRefusal extends Error {}

async function fillAt(value: unknown, field: ILocalFileField, index: number, where: string, read: TLocalFileRead, budget: { left: number }): Promise<unknown> {
  if (!isObject(value)) return value
  const segment = field.segments[index]!
  const at = where ? `${where}.${segment.key}` : segment.key
  if (index === field.segments.length - 1) return fillObject(value, field, at, read, budget)
  if (!(segment.key in value)) return value
  const child = value[segment.key]
  let next: unknown
  if (segment.each) {
    if (!Array.isArray(child)) return value
    next = []
    for (const [position, item] of child.entries()) (next as unknown[]).push(await fillAt(item, field, index + 1, `${at}[${position}]`, read, budget))
  } else {
    next = await fillAt(child, field, index + 1, at, read, budget)
  }
  return next === child ? value : { ...value, [segment.key]: next }
}

async function fillObject(value: Record<string, unknown>, field: ILocalFileField, at: string, read: TLocalFileRead, budget: { left: number }): Promise<Record<string, unknown>> {
  const key = field.segments[field.segments.length - 1]!.key
  const path = value[key]
  if (typeof path !== 'string' || !path.trim()) return value
  if (present(value[field.content])) throw new LocalFileRefusal(`${at}: give either ${key} or ${field.content}, not both`)
  const outcome = await read(path.trim(), Math.min(field.maxBytes, budget.left))
  if ('error' in outcome) throw new LocalFileRefusal(`${at}: ${outcome.error}`)
  budget.left -= outcome.data.length
  const copy: Record<string, unknown> = { ...value, [field.content]: outcome.data.toString('base64') }
  // ⛔ O nome é SEMPRE o do arquivo real: é dele que o servidor tira o tipo (um .html chamado de .png passaria como imagem).
  if (field.name) copy[field.name] = outcome.name
  delete copy[key]
  return copy
}

const present = (value: unknown) => (typeof value === 'string' ? value.trim().length > 0 : value !== undefined && value !== null)
