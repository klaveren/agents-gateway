import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, sep } from 'node:path'
import { dataDir } from '@infra/adapters/support/Subscription.Workspace'

/** De quem é o navegador de uma conversa: o agente, o projeto dela e se o agente guarda o login. */
export interface IBrowserProfileOwner {
  agentId: string
  projectId?: string
  keepLogin: boolean
}

/**
 * A pasta do perfil que um navegador usa. `temp`: a de sempre (quem pediu a apaga); `fixed`: o perfil guardado do agente
 * no projeto.
 */
export interface IBrowserProfile {
  userDataDir: string
  kind: 'temp' | 'fixed'
  /** Larga o perfil guardado. Pode ser chamado mais de uma vez. */
  release(): void
}

export interface IBrowserProfilesOptions {
  /** Onde moram os perfis guardados. Padrão: `<dados>/browser-profiles`. */
  root?: () => string
}

/** O perfil guardado já está aberto em OUTRA conversa: só uma por vez usa o login guardado (nunca uma cópia). */
export class BrowserProfileBusyError extends Error {
  constructor(
    readonly agentId: string,
    readonly holder: string,
  ) {
    super(
      `O navegador de ${agentId} (login guardado) está aberto na conversa ${holder}; só uma conversa por vez usa esse perfil. Use aquela conversa, ou espere ela fechar o navegador.`,
    )
    this.name = 'BrowserProfileBusyError'
  }
}

/** O nome da pasta: só letras, números, `-` e `_` (o id nunca sai da pasta dos perfis). */
const safe = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || '_'

/** As travas e a porta de depuração de um Chromium que já fechou: sem apagar, o próximo não abre (ou lê a porta velha). */
const STALE = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']

/**
 * 🌐 OS PERFIS GUARDADOS DO NAVEGADOR: um por agente e por projeto (`<dados>/browser-profiles/<agente>/<projeto|_>`, 0700),
 * para o login feito numa conversa valer nas próximas. Só para o agente que liga `browser.keepLogin`; os demais seguem
 * com o perfil temporário de cada conversa.
 *
 * ⛔ A pasta fica nos dados do gateway: o cerco do agente não lê `dataDir` e a regra de instalação nega ler e escrever
 * nela (ver `installationRules`). ⚠️ Os cookies guardados valem como login (no Linux, sem chaveiro, quase em claro).
 *
 * ⚖️ O Chromium não abre o mesmo perfil duas vezes, e uma CÓPIA do login em uso duplicaria a identidade do aparelho (o
 * WhatsApp Web, por exemplo, dessincroniza): com o perfil aberto em outra conversa, `acquire` recusa (`BrowserProfileBusyError`).
 * A mesma conversa pode pedir de novo (a tela e o MCP dela dividem o navegador).
 */
export class BrowserProfiles {
  /** Cada perfil guardado aberto: quem o segura (a conversa) e quantos usos ela tem. */
  private readonly busy = new Map<string, { sessionId: string; count: number }>()
  private owner: (sessionId: string) => IBrowserProfileOwner | undefined = () => undefined

  constructor(private readonly options: IBrowserProfilesOptions = {}) {}

  /** De quem é cada conversa (agente, projeto, `keepLogin`). Ligado na composição; ausente, todo perfil é temporário. */
  useOwner(owner: (sessionId: string) => IBrowserProfileOwner | undefined): void {
    this.owner = owner
  }

  private root(): string {
    return this.options.root?.() ?? join(dataDir(), 'browser-profiles')
  }

  /** A pasta do perfil guardado do agente no projeto (`undefined` = conversa sem projeto). */
  dirOf(agentId: string, projectId?: string): string {
    return join(this.root(), safe(agentId), projectId ? safe(projectId) : '_')
  }

  /**
   * O perfil para o navegador desta conversa. `temp`: a pasta temporária que o chamador usaria sem perfil guardado.
   * `known`: o dono já lido pelo chamador (a rota da tela lê do gravado; a conversa pode não estar viva na memória).
   */
  acquire(sessionId: string, temp: string, known?: IBrowserProfileOwner): IBrowserProfile {
    let owner = known
    try {
      owner ??= this.owner(sessionId)
    } catch {
      owner = undefined
    }
    if (!owner?.keepLogin) return { userDataDir: temp, kind: 'temp', release: () => undefined }
    const fixed = this.dirOf(owner.agentId, owner.projectId)
    const held = this.busy.get(fixed)
    if (held && held.sessionId !== sessionId) throw new BrowserProfileBusyError(owner.agentId, held.sessionId)
    if (held) held.count++
    else {
      this.prepare(fixed)
      this.busy.set(fixed, { sessionId, count: 1 })
    }
    let open = true
    return {
      userDataDir: fixed,
      kind: 'fixed',
      release: () => {
        if (!open) return
        open = false
        const current = this.busy.get(fixed)
        if (current && --current.count <= 0) this.busy.delete(fixed)
      },
    }
  }

  /** A pasta existe com 0700 (e a raiz também) e sem as travas do Chromium que fechou (este processo é o único que abre). */
  private prepare(dir: string): void {
    const root = this.root()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    for (const name of STALE) rmSync(join(dir, name), { force: true })
  }

  /** A conversa segura algum perfil guardado agora. */
  heldBy(sessionId: string): boolean {
    return [...this.busy.values()].some((held) => held.sessionId === sessionId)
  }

  /** Algum perfil guardado do agente (no projeto, ou em qualquer um) está aberto agora. */
  inUse(agentId: string, projectId?: string | null): boolean {
    const target = projectId === null ? join(this.root(), safe(agentId)) : this.dirOf(agentId, projectId)
    return [...this.busy.keys()].some((dir) => dir === target || dir.startsWith(target + sep))
  }

  /**
   * Apaga as sessões guardadas do agente: as do projeto (`undefined` = conversas sem projeto) ou, com `null`, as de todos.
   * Devolve `false` com o perfil aberto (o chamador recusa); `true` apagou (ou não havia nada).
   */
  clear(agentId: string, projectId?: string | null): boolean {
    if (this.inUse(agentId, projectId)) return false
    const target = projectId === null ? join(this.root(), safe(agentId)) : this.dirOf(agentId, projectId)
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    return true
  }
}

let shared: BrowserProfiles | undefined

/** Os perfis do processo: o MCP do agente e o navegador da pessoa dividem a mesma trava. */
export function browserProfiles(): BrowserProfiles {
  return (shared ??= new BrowserProfiles())
}
