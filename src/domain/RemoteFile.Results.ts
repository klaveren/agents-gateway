import { LOCAL_FILE_MAX_BYTES, LOCAL_FILES_TOTAL_MAX_BYTES } from './LocalFile.Arguments'

/**
 * ⚖️ O ARQUIVO QUE O MCP DEVOLVE CHEGA COMO ARQUIVO, NA MÁQUINA DA CONVERSA — O SENTIDO INVERSO DO `LocalFile.Arguments`.
 *
 * Um MCP em outro servidor que grava "a cópia para o agente" grava no disco DELE: o agente num gateway em outra máquina recebe
 * um caminho que não existe ali. Por isso o MCP devolve, no `_meta` da RESPOSTA (fora do texto que o modelo lê), um LINK
 * TEMPORÁRIO por arquivo e o lugar onde ele deve ficar:
 *
 *   _meta: { 'agents-gateway/remote-files': [{ url, path, size, md5?, placeholder }] }
 *
 * - `url`: https, de uso imediato (ex.: GET pré-assinado do S3, poucos minutos). ⛔ Credencial: nunca vai ao modelo, à
 *   conversa nem ao log — o gateway a consome e TIRA a chave da resposta, baixando ou não.
 * - `path`: relativo à pasta do agente (`attachments/TKT-1/a.png`); sem `..`, sem absoluto, sem parte oculta.
 * - `size` (bytes) e `md5` (hex, opcional): o que chegou é conferido antes de gravar.
 * - `placeholder`: o marcador que o MCP pôs no texto (`{{agents-gateway:remote-file:N}}`), trocado pelo caminho gravado — ou
 *   pelo motivo de não ter gravado.
 *
 * O gateway só anuncia que baixa (cabeçalho `x-agents-gateway-files: download`) ao MCP que o admin marcou para trocar
 * arquivos (`IMcpServerConfig.localFiles`); MCP sem o anúncio segue como antes. Funções puras: quem baixa e grava é injetado.
 */

/** A chave do `_meta` da resposta onde o servidor entrega os arquivos a baixar. */
export const REMOTE_FILES_META = 'agents-gateway/remote-files'
/** O cabeçalho com que o gateway anuncia, em cada chamada ao MCP marcado, que baixa os arquivos da resposta. */
export const GATEWAY_FILES_HEADER = 'x-agents-gateway-files'
export const GATEWAY_FILES_DOWNLOAD = 'download'
/** Quantos arquivos uma resposta pode pedir. */
export const REMOTE_FILES_MAX = 20

const PLACEHOLDER = /^\{\{agents-gateway:remote-file:\d{1,3}\}\}$/
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/

/** Um arquivo a baixar, como o servidor o declarou (já conferido). */
export interface IRemoteFile {
  url: string
  /** Relativo à pasta do agente, partes conferidas. */
  path: string
  size: number
  md5?: string
  placeholder: string
}

/** Baixa UM arquivo (até `maxBytes`): os bytes, ou o motivo — ⛔ o motivo nunca cita a URL. */
export type TRemoteFileFetch = (url: string, maxBytes: number) => Promise<{ data: Buffer } | { error: string }>
/** Grava os bytes em `path` (relativo à pasta do agente): o caminho gravado, ou o motivo da recusa. */
export type TRemoteFileWrite = (path: string, data: Buffer) => Promise<{ path: string } | { error: string }>

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** O caminho relativo que serve: 1 a 6 partes, cada uma sem `..`, sem barra invertida e sem começar por ponto (nada oculto). */
export function safeRelativePath(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.includes('\\') || path.includes('\0')) return undefined
  const parts = path.split('/')
  if (parts.length < 1 || parts.length > 6 || !parts.every((part) => SEGMENT.test(part) && !part.includes('..'))) return undefined
  return parts.join('/')
}

/**
 * Os arquivos que o `_meta` da resposta declara. ⛔ O que não serve (URL sem https, caminho fora da regra, tamanho acima do
 * teto, marcador fora do padrão) fica de fora, mas o marcador dele, se válido, ainda é trocado pelo motivo.
 */
export function remoteFiles(meta: unknown): { files: IRemoteFile[]; refused: Array<{ placeholder: string; reason: string }> } {
  const declared = isObject(meta) ? meta[REMOTE_FILES_META] : undefined
  const files: IRemoteFile[] = []
  const refused: Array<{ placeholder: string; reason: string }> = []
  if (!Array.isArray(declared)) return { files, refused }
  for (const item of declared.slice(0, REMOTE_FILES_MAX)) {
    if (!isObject(item) || typeof item.placeholder !== 'string' || !PLACEHOLDER.test(item.placeholder)) continue
    const placeholder = item.placeholder
    let url: URL | undefined
    try {
      url = typeof item.url === 'string' ? new URL(item.url) : undefined
    } catch {
      url = undefined
    }
    const path = safeRelativePath(item.path)
    const size = typeof item.size === 'number' && Number.isInteger(item.size) && item.size >= 0 ? item.size : undefined
    const md5 = typeof item.md5 === 'string' && /^[0-9a-f]{32}$/i.test(item.md5) ? item.md5.toLowerCase() : undefined
    if (!url || url.protocol !== 'https:' || url.username || url.password) refused.push({ placeholder, reason: 'the server gave no https link' })
    else if (!path) refused.push({ placeholder, reason: 'the server gave a path outside your folder' })
    else if (size === undefined) refused.push({ placeholder, reason: 'the server gave no file size' })
    else if (size > LOCAL_FILE_MAX_BYTES) refused.push({ placeholder, reason: `file is larger than ${Math.floor(LOCAL_FILE_MAX_BYTES / (1024 * 1024))} MB (${size} bytes)` })
    else files.push({ url: url.toString(), path, size, ...(md5 ? { md5 } : {}), placeholder })
  }
  return { files, refused }
}

/**
 * ⚖️ A resposta do MCP com os arquivos JÁ na pasta do agente: cada arquivo baixado (`fetch`), conferido (tamanho e MD5) e
 * gravado (`write`); o marcador do texto vira o caminho gravado, ou `NOT DOWNLOADED: <motivo>`. A chave do `_meta` sai
 * SEMPRE — o link não segue adiante, baixado ou não. Sem a chave: a resposta volta igual. A original nunca é alterada.
 */
export async function receiveRemoteFiles<T extends Record<string, unknown>>(
  response: T,
  io: { fetch: TRemoteFileFetch; write: TRemoteFileWrite; md5: (data: Buffer) => string } | undefined,
  onSaved?: (file: IRemoteFile, path: string) => void,
): Promise<T> {
  const meta = response._meta
  if (!isObject(meta) || !(REMOTE_FILES_META in meta)) return response
  const { files, refused } = remoteFiles(meta)
  const outcome = new Map<string, string>()
  for (const { placeholder, reason } of refused) outcome.set(placeholder, `NOT DOWNLOADED: ${reason}`)
  let budget = LOCAL_FILES_TOTAL_MAX_BYTES
  for (const file of files) {
    if (!io) {
      outcome.set(file.placeholder, 'NOT DOWNLOADED: this MCP server is not allowed to exchange files with this gateway')
      continue
    }
    if (file.size > budget) {
      outcome.set(file.placeholder, 'NOT DOWNLOADED: the files of this answer pass the total limit')
      continue
    }
    const got = await io.fetch(file.url, file.size)
    if ('error' in got) {
      outcome.set(file.placeholder, `NOT DOWNLOADED: ${got.error}`)
      continue
    }
    if (got.data.length !== file.size) {
      outcome.set(file.placeholder, `NOT DOWNLOADED: got ${got.data.length} bytes, expected ${file.size}`)
      continue
    }
    if (file.md5 && io.md5(got.data) !== file.md5) {
      outcome.set(file.placeholder, 'NOT DOWNLOADED: the content does not match the checksum')
      continue
    }
    budget -= file.size
    const saved = await io.write(file.path, got.data)
    if ('error' in saved) {
      outcome.set(file.placeholder, `NOT DOWNLOADED: ${saved.error}`)
      continue
    }
    onSaved?.(file, saved.path)
    outcome.set(file.placeholder, saved.path)
  }
  const { [REMOTE_FILES_META]: _link, ...rest } = meta
  const next: Record<string, unknown> = { ...response }
  if (Object.keys(rest).length) next._meta = rest
  else delete next._meta
  if (Array.isArray(response.content)) next.content = response.content.map((block) => replaceIn(block, outcome))
  return next as T
}

/** O bloco de texto com cada marcador trocado (escapado como string JSON: o texto do MCP costuma ser JSON). */
function replaceIn(block: unknown, outcome: Map<string, string>): unknown {
  if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string' || !outcome.size) return block
  let text = block.text
  for (const [placeholder, value] of outcome) text = text.split(placeholder).join(JSON.stringify(value).slice(1, -1))
  return text === block.text ? block : { ...block, text }
}

/** ⛔ A resposta SEM o link: a chave do `_meta` sai, o resto fica. Defesa na saída do proxy MCP (o cliente já a tira). */
export function withoutRemoteFiles<T extends Record<string, unknown>>(response: T): T {
  const meta = response._meta
  if (!isObject(meta) || !(REMOTE_FILES_META in meta)) return response
  const { [REMOTE_FILES_META]: _link, ...rest } = meta
  const next: Record<string, unknown> = { ...response }
  if (Object.keys(rest).length) next._meta = rest
  else delete next._meta
  return next as T
}
