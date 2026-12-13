import { IExecutionContext } from '@domain/models/ExecutionContext.Model'

/**
 * 🧱 Um processo de LONGA DURAÇÃO do gateway que roda NO CERCO DO AGENTE da conversa (as mesmas regras do terminal dele:
 * leitura, escrita, rede pelo portão com o token do comando). Hoje: o Playwright MCP com o Chromium dele (ver
 * `Mcp.Registry.launchInCerco`). ⛔ O comando é do GATEWAY, nunca do agente: a política do terminal (texto do comando, git)
 * não se aplica a ele; o cerco, sim.
 */
export interface ICercoLaunchRequest {
  /** O comando de shell que roda dentro do cerco. */
  command: string
  /** A conversa cujo agente empresta o cerco. */
  context: IExecutionContext
  /** Pastas que o processo lê (além do que o agente já lê): o pacote do MCP, o Chromium. */
  readable: string[]
  /** Pastas que o processo grava (além do que o agente já grava): o perfil do navegador, a pasta de saída. */
  writable: string[]
  /** Portas do loopback em que o processo OUVE (o CDP): publicadas no host (Linux) ou abertas no perfil (Mac). */
  listen: number[]
  /** Portas do loopback do HOST que o processo alcança (o portão do navegador), sem regra do agente: só este comando. */
  reach: number[]
}

export interface ICercoLaunch {
  /** A linha embrulhada, para `shell -c`. */
  line: string
  shell: string
  env: Record<string, string>
  cwd: string
  /** O processo saiu: o token de rede morre, a pasta do comando sai, a publicação fecha. */
  release: () => void
}

export type TCercoLauncher = (request: ICercoLaunchRequest) => Promise<ICercoLaunch | { refusal: string }>

let launcher: TCercoLauncher | undefined

/** O terminal (ver `makeLocalTools`) registra como montar o cerco de uma conversa. */
export function setCercoLauncher(value: TCercoLauncher | undefined): void {
  launcher = value
}

export function cercoLauncher(): TCercoLauncher | undefined {
  return launcher
}

/**
 * ⛔ As negações que CONTÊM uma pasta que o processo precisa gravar (o perfil guardado do navegador mora na pasta de dados,
 * que o cerco fecha inteira): no runtime a negação vence a liberação, então a negação larga é trocada pelas irmãs do caminho
 * até a pasta, nível a nível. O resto segue negado como antes. Vale para o caminho exato e para `<pasta>/**`. Nunca mexe
 * numa negação que contém a raiz da conversa (lá a raiz fechada é o desenho, e a liberação a reabre).
 */
export function carveDenied(denied: readonly string[], keep: readonly string[], root: string, list: (dir: string) => string[]): string[] {
  const out: string[] = []
  for (const entry of denied) {
    const base = entry.endsWith('/**') ? entry.slice(0, -3) : entry
    const holds = !base.includes('*') && keep.filter((path) => isUnder(path, base) && path !== base)
    if (!holds || !holds.length || isUnder(root, base)) {
      out.push(entry)
      continue
    }
    out.push(...siblingsAlong(base, holds, list))
  }
  return [...new Set(out)]
}

/** As entradas de `base`, descendo até cada pasta de `keep`, menos o próprio caminho. */
function siblingsAlong(base: string, keep: readonly string[], list: (dir: string) => string[]): string[] {
  const out: string[] = []
  const next = new Map<string, string[]>()
  for (const path of keep) {
    const child = path.slice(base.length + 1).split('/')[0]!
    const full = `${base}/${child}`
    next.set(full, [...(next.get(full) ?? []), path])
  }
  for (const name of list(base)) {
    const full = `${base}/${name}`
    if (!next.has(full)) out.push(full)
  }
  for (const [full, paths] of next) {
    const deeper = paths.filter((path) => path !== full)
    if (deeper.length) out.push(...siblingsAlong(full, deeper, list))
  }
  return out
}

function isUnder(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir.replace(/\/$/, '')}/`)
}
