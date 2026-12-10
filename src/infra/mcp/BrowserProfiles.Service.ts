import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '@infra/adapters/support/Subscription.Workspace'

/** De quem é o navegador de uma conversa: o agente, o projeto dela e se o agente guarda o login. */
export interface IBrowserProfileOwner {
  agentId: string
  projectId?: string
  keepLogin: boolean
  /** O perfil que a pessoa escolheu para esta conversa (ausente = `principal`). Se ausente, vale a escolha gravada. */
  profile?: string
}

/** O perfil de sempre: o caminho antigo (`<agente>/<projeto>`), sem mover nenhum arquivo. */
export const PRINCIPAL_PROFILE = 'principal'

/** Um perfil guardado do agente no projeto, e a conversa que o segura agora (se alguma). */
export interface IBrowserProfileInfo {
  name: string
  holder?: string
}

/** O nome do perfil: minúsculas, números e `-` (até 40). `undefined`: nada aproveitável. */
export function profileSlug(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const slug = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return slug || undefined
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
    // ⛔ R7: o id da conversa que segura o perfil NUNCA entra na mensagem (o agente a leria): fica só no campo, para o servidor.
    readonly holder: string,
    readonly profile: string = PRINCIPAL_PROFILE,
    why: string = 'a running turn',
  ) {
    super(
      `Browser profile "${profile}" of ${agentId} (saved login) is in use by ${why} in another conversation. Pick or create another profile with \`browser_profile\` (name), or wait.`,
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
  /** Cada perfil guardado aberto (pela pasta): quem o segura (a conversa), quantos usos ela tem, e de quem é. */
  private readonly busy = new Map<string, { sessionId: string; count: number; agentId: string; project: string; profile: string }>()
  private owner: (sessionId: string) => IBrowserProfileOwner | undefined = () => undefined
  private running: (sessionId: string) => boolean = () => true
  private reclaim?: (holder: string) => Promise<string | undefined>

  constructor(private readonly options: IBrowserProfilesOptions = {}) {}

  /** De quem é cada conversa (agente, projeto, `keepLogin`). Ligado na composição; ausente, todo perfil é temporário. */
  useOwner(owner: (sessionId: string) => IBrowserProfileOwner | undefined): void {
    this.owner = owner
  }

  /** Se a conversa está rodando um turno agora (o navegador dela nunca fecha nem é tomado). Sem ligação, vale "rodando". */
  useRunning(running: (sessionId: string) => boolean): void {
    this.running = running
  }

  /** Fecha o navegador de uma conversa PARADA que segura um perfil. `undefined`: largou; texto: por que não (tela aberta, vigia ativa). Ligado na composição. */
  useReclaim(reclaim: (holder: string) => Promise<string | undefined>): void {
    this.reclaim = reclaim
  }

  isRunning(sessionId: string): boolean {
    try {
      return this.running(sessionId)
    } catch {
      return true
    }
  }

  /** As conversas que seguram algum perfil guardado agora. */
  heldSessions(): string[] {
    return [...new Set([...this.busy.values()].map((held) => held.sessionId))]
  }

  /**
   * Como `acquire`, mas com o perfil preso a uma conversa que NÃO roda turno: larga o navegador dela na hora e tenta de novo.
   * Recusa (`BrowserProfileBusyError`) com o turno do dono rodando, a tela dele aberta no navegador ou uma vigia ativa.
   * ⛔ O `principal` nunca é tomado: é o do dia a dia (o WhatsApp da Clara fica nele). Só os perfis com nome saem sob demanda.
   */
  async acquireReclaiming(sessionId: string, temp: string, known?: IBrowserProfileOwner): Promise<IBrowserProfile> {
    try {
      return this.acquire(sessionId, temp, known)
    } catch (error: unknown) {
      if (!(error instanceof BrowserProfileBusyError) || !this.reclaim || this.isRunning(error.holder)) throw error
      if (error.profile === PRINCIPAL_PROFILE)
        throw new BrowserProfileBusyError(error.agentId, error.holder, error.profile, 'another conversation (the principal profile is never taken from one)')
      const refusal = await this.reclaim(error.holder)
      if (refusal) throw new BrowserProfileBusyError(error.agentId, error.holder, error.profile, refusal)
      return this.acquire(sessionId, temp, known)
    }
  }

  private root(): string {
    return this.options.root?.() ?? join(dataDir(), 'browser-profiles')
  }

  private projectKey(projectId?: string): string {
    return projectId ? safe(projectId) : '_'
  }

  /**
   * A pasta de um perfil do agente no projeto (`undefined` = conversa sem projeto). ⚖️ O `principal` é o caminho que sempre
   * existiu (`<agente>/<projeto>`: nenhum arquivo muda de lugar, o login em uso segue valendo); os nomeados ficam ao lado,
   * em `<agente>/<projeto>~<nome>` (o `~` nunca sai de `safe`, então não colide com projeto nenhum).
   */
  dirOf(agentId: string, projectId?: string, profile: string = PRINCIPAL_PROFILE): string {
    const base = join(this.root(), safe(agentId))
    const key = this.projectKey(projectId)
    if (profile === PRINCIPAL_PROFILE) return join(base, key)
    const slug = profileSlug(profile)
    if (!slug || slug === PRINCIPAL_PROFILE) throw new Error('invalid browser profile name')
    return join(base, `${key}~${slug}`)
  }

  // 🙋 A ESCOLHA DA PESSOA por conversa: um arquivo do servidor ao lado dos perfis (a pasta de dados é fechada ao agente).
  // Nunca vem do corpo da criação: só `choose`, chamado pela rota da tela ou pela ferramenta `browser_profile` (só a própria conversa).
  private choicesFile(): string {
    return join(this.root(), '.choices.json')
  }

  private choices(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.choicesFile(), 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
    } catch {
      return {}
    }
  }

  /** O perfil escolhido para a conversa (`principal` se a pessoa nunca escolheu). */
  chosen(sessionId: string): string {
    return profileSlug(this.choices()[sessionId]) ?? PRINCIPAL_PROFILE
  }

  /** Quem quer saber de uma troca feita pelo AGENTE (a conversa não deve avisá-lo de algo que ele mesmo fez). */
  onAgentChoice(listener: (sessionId: string, profile: string) => void): void {
    this.agentChoiceListener = listener
  }

  private agentChoiceListener?: (sessionId: string, profile: string) => void

  /** De quem é a conversa (agente, projeto, `keepLogin`), como a composição ligou. */
  ownerOf(sessionId: string): IBrowserProfileOwner | undefined {
    try {
      return this.owner(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Grava a escolha (cria o perfil se for novo). ⛔ Recusa (`false`) com a conversa segurando um perfil agora.
   * `by: 'agent'`: a troca é do próprio agente (ferramenta `browser_profile`); o ouvinte sabe, e ele não recebe o aviso de "a pessoa trocou".
   */
  choose(sessionId: string, owner: Pick<IBrowserProfileOwner, 'agentId' | 'projectId'>, profile: string, by: 'person' | 'agent' = 'person'): boolean {
    const slug = profile === PRINCIPAL_PROFILE ? PRINCIPAL_PROFILE : profileSlug(profile)
    if (!slug) throw new Error('invalid browser profile name')
    if (this.heldBy(sessionId)) return false
    this.prepareRoot()
    const next = this.choices()
    if (slug === PRINCIPAL_PROFILE) delete next[sessionId]
    else {
      next[sessionId] = slug
      this.prepare(this.dirOf(owner.agentId, owner.projectId, slug))
    }
    const tmp = `${this.choicesFile()}.tmp`
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
    renameSync(tmp, this.choicesFile())
    if (by === 'agent') this.agentChoiceListener?.(sessionId, slug)
    return true
  }

  /** Os perfis do agente no projeto (o `principal` sempre) e quem segura cada um agora. */
  list(agentId: string, projectId?: string): IBrowserProfileInfo[] {
    const key = this.projectKey(projectId)
    const names = new Set<string>([PRINCIPAL_PROFILE])
    try {
      for (const entry of readdirSync(join(this.root(), safe(agentId)), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(`${key}~`)) names.add(entry.name.slice(key.length + 1))
      }
    } catch {
      // Sem pasta do agente ainda: só o principal.
    }
    const infos = [...names].map((name): IBrowserProfileInfo => {
      const held = this.busy.get(this.dirOf(agentId, projectId, name))
      return { name, ...(held ? { holder: held.sessionId } : {}) }
    })
    return infos.sort((a, b) => (a.name === PRINCIPAL_PROFILE ? -1 : b.name === PRINCIPAL_PROFILE ? 1 : a.name.localeCompare(b.name)))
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
    // ⛔ O perfil vem SÓ da escolha gravada pela pessoa (o `owner.profile` do chamador nunca vence a gravada).
    const profile = this.chosen(sessionId)
    const fixed = this.dirOf(owner.agentId, owner.projectId, profile)
    const held = this.busy.get(fixed)
    if (held && held.sessionId !== sessionId) throw new BrowserProfileBusyError(owner.agentId, held.sessionId, profile)
    if (held) held.count++
    else {
      this.prepare(fixed)
      this.busy.set(fixed, { sessionId, count: 1, agentId: owner.agentId, project: this.projectKey(owner.projectId), profile })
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

  private prepareRoot(): void {
    const root = this.root()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
  }

  /** A pasta existe com 0700 (e a raiz também) e sem as travas do Chromium que fechou (este processo é o único que abre). */
  private prepare(dir: string): void {
    this.prepareRoot()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    for (const name of STALE) rmSync(join(dir, name), { force: true })
  }

  /** A conversa segura algum perfil guardado agora. */
  heldBy(sessionId: string): boolean {
    return [...this.busy.values()].some((held) => held.sessionId === sessionId)
  }

  /** Algum perfil guardado do agente (no projeto, ou em qualquer um) está aberto agora. `profile`: só aquele. */
  inUse(agentId: string, projectId?: string | null, profile?: string): boolean {
    return [...this.busy.values()].some(
      (held) => held.agentId === agentId && (projectId === null || held.project === this.projectKey(projectId)) && (!profile || projectId === null || held.profile === profile),
    )
  }

  /**
   * Apaga as sessões guardadas do agente: as do projeto (`undefined` = conversas sem projeto; todos os perfis dele) ou,
   * com `null`, as de todos. Devolve `false` com algum perfil aberto (o chamador recusa); `true` apagou (ou não havia nada).
   */
  clear(agentId: string, projectId?: string | null): boolean {
    if (this.inUse(agentId, projectId)) return false
    const agentDir = join(this.root(), safe(agentId))
    if (projectId === null) {
      if (existsSync(agentDir)) rmSync(agentDir, { recursive: true, force: true })
      return true
    }
    for (const info of this.list(agentId, projectId)) rmSync(this.dirOf(agentId, projectId, info.name), { recursive: true, force: true })
    return true
  }

  /** Apaga os logins de UM perfil. `false` com ele aberto. O `principal` apaga a pasta antiga e segue existindo (vazio, no próximo uso). */
  remove(agentId: string, projectId: string | undefined, profile: string): boolean {
    if (this.inUse(agentId, projectId, profile)) return false
    rmSync(this.dirOf(agentId, projectId, profile), { recursive: true, force: true })
    if (profile !== PRINCIPAL_PROFILE) {
      // As conversas que escolheram o perfil apagado voltam ao principal.
      const next = this.choices()
      let changed = false
      for (const [id, name] of Object.entries(next)) {
        if (name !== profile || !this.sameScope(id, agentId, projectId)) continue
        delete next[id]
        changed = true
      }
      if (changed) writeFileSync(this.choicesFile(), JSON.stringify(next), { mode: 0o600 })
    }
    return true
  }

  private sameScope(sessionId: string, agentId: string, projectId?: string): boolean {
    try {
      const owner = this.owner(sessionId)
      return !!owner && owner.agentId === agentId && (owner.projectId ?? '') === (projectId ?? '')
    } catch {
      return false
    }
  }
}

let shared: BrowserProfiles | undefined

/** Os perfis do processo: o MCP do agente e o navegador da pessoa dividem a mesma trava. */
export function browserProfiles(): BrowserProfiles {
  return (shared ??= new BrowserProfiles())
}
