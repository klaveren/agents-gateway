import { Request, Response } from 'express'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { IDENTITY_HEADERS } from '@domain/Agent.Identity'
import { gatewayEdition } from '@domain/Edition.Policy'
import { DEFAULT_PROJECT_ID } from '@domain/models/Project.Model'
import { TURN_GRANT_LOCAL } from './Security.Middleware'
import { PROJECT_METADATA_KEY } from '@domain/Session.Metadata'
import { ISelfReply, TSelfApi } from './Self.Api'
import { AGENT_PATCH_FIELDS } from '@domain/AgentPatch.Policy'

/**
 * Onde um AGENTE pode escrever pelo MCP do gateway: o projeto da conversa dele (`projectId`), e nada mais. `unrestricted` =
 * administrador do gateway numa conversa SEM projeto (o Atlas): escreve onde a conta dele escreve.
 * ⚖️ NA LITE, o projeto padrão (`geral`) vale como "sem projeto" para o administrador do gateway: lá tudo nasce e vive
 * nele, e não há conversa fora de projeto — a trava só barrava o administrador (preços, modelos) sem proteger nada.
 * O membro comum continua preso ao projeto, e a PRO não muda.
 * `agentId` = o agente que conversa: o que ele PEDE para si (regras, variáveis) vale em qualquer projeto — o Atlas, global,
 * numa conversa do projeto P continua pedindo o que é dele.
 */
export interface IAgentWriteScope {
  projectId?: string
  agentId?: string
  unrestricted: boolean
}

/**
 * ⛔ QUEM CHAMA É UM AGENTE? Pela concessão do turno (`Grant.Credential`: o contexto vem do servidor, o agente não o altera) ou,
 * sem ela, pelos cabeçalhos de identidade que o gateway põe nas conexões de dentro do processo (agente/conversa/projeto).
 * `undefined` = uma pessoa ou integração de fora (Claude Code, Desktop): escreve com a conta inteira, como sempre.
 */
export function agentScopeOf(req: Pick<Request, 'headers'>, res: Pick<Response, 'locals'>, gateway: boolean): IAgentWriteScope | undefined {
  const grant = res.locals[TURN_GRANT_LOCAL] as IExecutionContext | undefined
  if (grant) {
    const projectId = grant.conversationProjectId ?? grant.projectId
    return { ...(projectId ? { projectId } : {}), ...(grant.agentId ? { agentId: grant.agentId } : {}), unrestricted: gateway && openProject(projectId) }
  }
  const header = (name: string) => {
    const value = req.headers[name]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
  if (!header(IDENTITY_HEADERS.agent) && !header(IDENTITY_HEADERS.conversation) && !header(IDENTITY_HEADERS.project)) return undefined
  const projectId = header(IDENTITY_HEADERS.project)
  const agentId = header(IDENTITY_HEADERS.agent)
  return { ...(projectId ? { projectId } : {}), ...(agentId ? { agentId } : {}), unrestricted: gateway && openProject(projectId) }
}

/** Sem projeto; ou, na lite, o projeto padrão (ver acima). */
function openProject(projectId: string | undefined): boolean {
  return !projectId || (gatewayEdition() === 'lite' && projectId === DEFAULT_PROJECT_ID)
}

const segment = (path: string, index: number) => decodeURIComponent(path.split('?')[0].split('/')[index + 1] ?? '')

/** O `projectId` de um corpo: `undefined` = ausente; `null` = global; texto = o projeto. */
function bodyProject(body: unknown, key = 'projectId'): string | null | undefined {
  if (!body || typeof body !== 'object' || !(key in body)) return undefined
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' && value ? value : null
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** ⚖️ Quem grava `save_agent` por agente diz o porquê ao pedido (a pessoa que aprova lê). */
const SAVE_REASON = 'Gravado por um agente (save_agent): o que amplia acesso espera a confirmação de uma pessoa na tela.'

/**
 * ⛔ `save_agent` CHAMADO POR UM AGENTE NÃO AMPLIA ACESSO. `PUT/POST /agents` grava na hora; um agente injetado trocaria
 * ferramentas, `adminOnly`, permissões, delegação e sandbox de qualquer agente do projeto (o dele inclusive). Aqui a
 * escrita passa pelo `PATCH /agents/:id` (o `patch_agent`), que decide "amplia" pelo detector do catálogo: o que amplia
 * vira pedido pendente e o resto grava já.
 *  - Agente que existe: só os campos ENVIADOS vão no patch (o que o `PUT` apagaria por omissão, como `adminOnly`, ficaria
 *    aberto — aqui fica como está).
 *  - Agente novo: nasce no MÍNIMO (sem ferramentas, só admin, sandbox fechado, sem permissões, terminal, env nem grupo de
 *    modelos) e o corpo inteiro segue como patch: tudo o que passa do mínimo é pedido pendente, que a pessoa aprova na
 *    tela. Se o patch for recusado (corpo inválido), o recém-criado é apagado: não sobra agente pela metade.
 */
async function saveAgentWithoutWidening(api: TSelfApi, method: 'POST' | 'PUT', path: string, body: Record<string, unknown>): Promise<ISelfReply> {
  const patch = Object.fromEntries(AGENT_PATCH_FIELDS.filter((field) => field in body).map((field) => [field, body[field]]))
  // ⛔ Agente que existe: as listas (allowedTools, modes) só mudam pelo `patch_agent` com add/remove; a mesma lista de agora
  // passa (não muda nada). Agente novo (`creating`): nasceu sem nada, a lista só acrescenta — tudo vira pedido.
  const asked = (id: string, creating = false) =>
    api('PATCH', `/agents/${encodeURIComponent(id)}`, { body: { patch, reason: SAVE_REASON, ...(creating ? { creating: true } : {}) } })
  if (method === 'PUT') {
    const id = segment(path, 1)
    if (!Object.keys(patch).length) return api('GET', `/agents/${encodeURIComponent(id)}`)
    const patched = await asked(id)
    if (!patched.ok) return patched
    const now = await api('GET', `/agents/${encodeURIComponent(id)}`)
    return { ...now, result: { ...(isObject(now.result) ? now.result : {}), ...withPending(patched.result) } }
  }

  const id = typeof body.id === 'string' ? body.id : ''
  const providers = Array.isArray(body.providers)
    ? body.providers.map((target) => (isObject(target) ? Object.fromEntries(Object.entries(target).filter(([key]) => key !== 'sandbox' && key !== 'network')) : target))
    : body.providers
  const minimum: Record<string, unknown> = { ...body, providers, allowedTools: [], adminOnly: true }
  for (const field of ['permissions', 'terminal', 'env', 'modelGroup']) delete minimum[field]
  const created = await api('POST', '/agents', { body: minimum })
  if (!created.ok) return created
  const patched = await asked(id, true)
  if (!patched.ok) {
    await api('DELETE', `/agents/${encodeURIComponent(id)}`)
    return patched
  }
  return { ...created, result: { ...(isObject(created.result) ? created.result : {}), ...withPending(patched.result) } }
}

/** Do resultado do patch, só o que o chamador precisa ver: o que ficou pendente e o aviso (pendente ≠ liberado). */
function withPending(result: unknown): Record<string, unknown> {
  if (!isObject(result)) return {}
  return { ...(result.pending ? { pending: result.pending } : {}), ...(result.pending && typeof result.notice === 'string' ? { notice: result.notice } : {}) }
}

/**
 * ⛔ A API do MCP do gateway CHAMADA POR UM AGENTE: leituras passam como estão (cada rota confere a conta); toda ESCRITA confere
 * que o alvo é o projeto da conversa. Sem isto, uma injeção numa conversa do projeto P gravava agente, regra ou recurso em
 * Q, que a pessoa também administra — a conta é uma só e o MCP agia com ela inteira. O que não se sabe classificar é recusado.
 */
export function scopedWrites(api: TSelfApi, scope: IAgentWriteScope): TSelfApi {
  const refuse = (message: string): ISelfReply => ({ ok: false, status: 403, code: 'forbidden', message })
  const outside = (target: string | null | undefined) =>
    scope.unrestricted
      ? undefined
      : refuse(
          target
            ? `This conversation can only change its own project${scope.projectId ? ` (${scope.projectId})` : ''}, not "${target}"`
            : 'This conversation can only change its own project: global items are changed from a conversation outside any project',
        )
  const inScope = (target: string | null | undefined) =>
    scope.unrestricted || (target !== undefined && target !== null && target === scope.projectId) ? undefined : outside(target)

  /** O item existe no escopo da conversa? (a lista do projeto traz só os dele) */
  const existsIn = async (collection: 'rules' | 'docs' | 'resources', id: string) => {
    if (scope.unrestricted) return undefined
    if (!scope.projectId) return outside(null)
    const listed = await api('GET', `/${collection}`, { query: { project: scope.projectId } })
    const found = Array.isArray(listed.result) && (listed.result as Array<{ id?: string; projectId?: string }>).some((item) => item.id === id && item.projectId === scope.projectId)
    return found ? undefined : refuse(`"${id}" is not in this conversation project`)
  }

  const agentProject = async (agentId: string) => {
    const found = await api('GET', `/agents/${encodeURIComponent(agentId)}`)
    if (!found.ok) return { reply: found as ISelfReply }
    const detail = found.result as { projectId?: string; sharedWith?: string[] } | undefined
    return { projectId: detail?.projectId ?? null, sharedWith: detail?.sharedWith ?? [] }
  }

  /**
   * ⛔ O alvo de um PEDIDO de regras: o agente da própria conversa (em qualquer projeto) ou um agente do projeto dela. O que
   * restringe (`deny` novo, `allow` tirado) grava NA HORA: sem isto, a injeção em P mudava as regras de um agente de Q.
   */
  const ownOrInScope = async (agentId: string): Promise<ISelfReply | undefined> => {
    if (scope.unrestricted || (!!scope.agentId && agentId === scope.agentId)) return undefined
    const owner = await agentProject(agentId)
    if (owner.reply) return owner.reply
    return inScope(owner.projectId)
  }

  /** O projeto de casa do agente da conversa. O global não tem; o que não se consegue ler conta como não ter. */
  const homeProject = async () => (scope.agentId ? ((await agentProject(scope.agentId)).projectId ?? undefined) : undefined)

  /**
   * ⛔ O alvo de um PEDIDO de variável (`request_secret`): o pedido cai nas notificações de QUEM RECEBE o valor, com o motivo
   * que o agente escreveu — sem isto, a injeção em P enchia a fila de Q. Vale o que o agente da conversa usa:
   *  - ele mesmo, ou um agente do projeto da conversa;
   *  - skill/command global, do projeto da conversa ou do projeto de casa dele;
   *  - o compartilhado COM um desses projetos, com esse projeto recebendo o valor (cada projeto preenche o seu).
   */
  const secretTarget = async (body: unknown): Promise<ISelfReply | undefined> => {
    if (scope.unrestricted) return undefined
    const asked = isObject(body) ? body : {}
    const kind = asked.scope
    const scopeId = typeof asked.scopeId === 'string' ? asked.scopeId : ''
    if (!scopeId || (kind !== 'agent' && kind !== 'skill' && kind !== 'command')) return refuse('A secret request names an agent, a skill or a command')
    const receiver = typeof asked.project === 'string' && asked.project ? asked.project : undefined
    const home = await homeProject()
    const mine = (project: string | null | undefined): project is string => !!project && (project === scope.projectId || project === home)
    if (receiver && !mine(receiver)) return outside(receiver)

    if (kind === 'agent') {
      if (scopeId === scope.agentId) return undefined
      const owner = await agentProject(scopeId)
      if (owner.reply) return owner.reply
      // De outro projeto, só o compartilhado com o projeto que recebe.
      if (receiver && owner.sharedWith.includes(receiver)) return undefined
      return inScope(owner.projectId)
    }
    const found = await api('GET', `/resources/${encodeURIComponent(scopeId)}`)
    if (!found.ok) return found
    const resource = (found.result ?? {}) as { projectId?: string; sharedWith?: string[] }
    // Global: o pedido fica com quem administra o gateway (a rota confere).
    if (!resource.projectId || mine(resource.projectId)) return undefined
    // Sem dizer o projeto, quem recebe é o de casa do agente (`receiverOf`, na rota).
    const receiving = receiver ?? home
    return mine(receiving) && (resource.sharedWith ?? []).includes(receiving) ? undefined : outside(resource.projectId)
  }

  /**
   * ⛔ Quem é membro (e quem é admin) decide quem APROVA os pedidos do agente: numa conversa de projeto, o agente só tira
   * gente ou rebaixa. Pôr uma conta nova ou fazer um admin é ampliar — a pessoa faz na tela. Sem isto, a injeção punha a
   * conta do atacante como admin e ela aprovava o resto.
   */
  const widensMembers = async (projectId: string, body: unknown): Promise<ISelfReply | undefined> => {
    const current = await api('GET', `/projects/${encodeURIComponent(projectId)}/members`)
    if (!current.ok) return current
    const roles = new Map((Array.isArray(current.result) ? (current.result as Array<{ userId?: string; role?: string }>) : []).map((member) => [member.userId, member.role]))
    const asked = isObject(body) ? body : {}
    const wanted: Array<{ userId?: unknown; role?: unknown }> = Array.isArray(asked.members)
      ? asked.members.filter(isObject)
      : Array.isArray(asked.userIds)
        ? asked.userIds.map((userId: unknown) => ({ userId }))
        : []
    const widened = wanted.some((member) => typeof member.userId !== 'string' || !roles.has(member.userId) || (member.role === 'admin' && roles.get(member.userId) !== 'admin'))
    return widened
      ? refuse(
          'An agent conversation cannot add a member or make someone an administrator of the project (it can only remove or lower): the person does that on the Projects screen',
        )
      : undefined
  }

  const check = async (method: string, path: string, body: unknown): Promise<ISelfReply | undefined> => {
    const clean = path.split('?')[0]
    const [root] = clean.split('/').filter(Boolean)
    const id = segment(clean, 1)

    switch (root) {
      // Conversas: a dona é conferida pela rota; abrir uma, só no projeto desta.
      case 'sessions': {
        if (method !== 'POST' || clean !== '/sessions') return undefined
        const project = bodyProject(body)
        if (project !== undefined && project !== null && !scope.unrestricted && project !== scope.projectId) return outside(project)
        const agentId = (body as { agentId?: string } | undefined)?.agentId
        if (agentId && !scope.unrestricted) {
          const found = await agentProject(agentId)
          if (found.reply) return found.reply
          // Um agente de OUTRO projeto só abre conversa aqui se foi compartilhado com o projeto desta conversa.
          if (found.projectId && found.projectId !== scope.projectId && !(scope.projectId && found.sharedWith.includes(scope.projectId))) return outside(found.projectId)
        }
        return undefined
      }
      case 'secret-requests':
        return secretTarget(body)
      case 'projects': {
        if (clean === '/projects') return scope.unrestricted ? undefined : refuse('Only an administrator in a conversation outside any project creates projects')
        // 🔐 Liberar modelos amplia o que o projeto e as pessoas usam: é da pessoa, na tela (a rota também confere).
        if (method === 'PUT' && /^\/projects\/[^/]+\/(models|member-models)\/?$/.test(clean))
          return refuse('An agent conversation cannot release models: the person does that on the Models screen')
        const denied = inScope(id)
        // ⛔ Pôr alguém no projeto ou fazer admin é da pessoa, na tela — também fora de projeto (`unrestricted`): o agente
        // injetado do admin do gateway punha a própria conta como admin de um projeto (red team 08/12).
        if (denied || !/^\/projects\/[^/]+\/members\/?$/.test(clean)) return denied
        return widensMembers(id, body)
      }
      case 'agents': {
        // Pedidos de regra (o que amplia, a pessoa aprova na tela): do agente da conversa ou de um agente do projeto dela.
        if (/^\/agents\/[^/]+\/permission-rules\/?$/.test(clean)) return ownOrInScope(id)
        // ⛔ O `PATCH` (patch_agent, e o save_agent de agente) grava NA HORA o que não amplia: o agente alvo tem de ser do
        // projeto da conversa, como no PUT.
        if (clean === '/agents') return inScope(bodyProject(body))
        // ⛔ Compartilhar mexe em OUTRO projeto (o que recebe): o agente não compartilha agentes (nem o próprio).
        if (method === 'PUT' && /^\/agents\/[^/]+\/shares\/?$/.test(clean)) return refuse('An agent conversation cannot share agents with other projects')
        const owner = await agentProject(id)
        if (owner.reply) return owner.reply
        const denied = inScope(owner.projectId)
        if (denied) return denied
        const moved = bodyProject(body)
        return moved === undefined ? undefined : inScope(moved)
      }
      case 'rules':
      case 'docs':
      case 'resources': {
        // ⛔ Compartilhar mexe em OUTRO projeto (o que recebe): o agente não compartilha. A pessoa, direto pelo MCP, passa
        // pela regra da rota (admin da origem e de cada destino novo).
        if (method === 'PUT' && root !== 'rules' && /^\/[^/]+\/[^/]+\/shares\/?$/.test(clean)) return refuse('An agent conversation cannot share items with other projects')
        if (clean === `/${root}`) return inScope(bodyProject(body))
        const missing = await existsIn(root, id)
        if (missing) return missing
        const moved = bodyProject(body)
        return moved === undefined ? undefined : inScope(moved)
      }
      case 'catalog': {
        if (clean !== '/catalog/history/restore') return refuse('Not available to an agent conversation')
        return inScope(bodyProject(body, 'project'))
      }
      // 🔌 Projeto conectado: o agente só AJUSTA a camada local (desligar o que veio da origem, trocar os modelos daqui) de
      // um agente do projeto da conversa. Conectar, atualizar, token e a camada inteira (que amplia) são da pessoa.
      case 'connections': {
        if (scope.unrestricted) return undefined
        if (method === 'PATCH' && /^\/connections\/[^/]+\/agents\/[^/]+\/local\/?$/.test(clean)) return inScope(id)
        return refuse('Not available to an agent conversation in a project')
      }
      // 💲 O PREÇO de um modelo (set_model_price): a pessoa atualiza preço conversando, e a conversa dela vive num projeto.
      // Só o preço, e a rota ainda exige o administrador do gateway. Ativar modelo, chave e provider seguem fora daqui.
      case 'providers': {
        if (scope.unrestricted) return undefined
        const keys = body && typeof body === 'object' ? Object.keys(body) : []
        const onlyPrice = method === 'PUT' && /^\/providers\/[^/]+\/models\/?$/.test(clean) && keys.includes('price') && keys.every((key) => key === 'modelId' || key === 'price')
        return onlyPrice ? undefined : refuse('Only the model price is changed from an agent conversation in a project')
      }
      // ⛔ Configuração do sistema (sequências de modelos): nem o agente do Atlas (admin sem projeto) grava — é da pessoa.
      case 'settings':
        return refuse('An agent conversation cannot change the gateway settings')
      default:
        // Provedores, modelos, pacotes e o resto: do gateway, não de uma conversa de projeto.
        return scope.unrestricted ? undefined : refuse('Not available to an agent conversation in a project')
    }
  }

  /** O projeto de uma conversa: o gravado nela, senão o do agente; `null` = sem projeto. */
  const sessionProject = async (reply: ISelfReply): Promise<string | null> => {
    const session = (reply.result ?? {}) as { agentId?: string; metadata?: Record<string, unknown> }
    const stored = session.metadata?.[PROJECT_METADATA_KEY]
    if (typeof stored === 'string' && stored) return stored
    if (!session.agentId) return null
    return (await agentProject(session.agentId)).projectId ?? null
  }
  const sameProject = (project: string | null) => (project ?? undefined) === scope.projectId
  const known = new Set<string>()

  /**
   * ⛔ Conversa alvo (ler, mandar mensagem, reconfigurar) tem de ser do MESMO projeto da conversa de origem — ler também. A
   * rota só confere o dono, e a conta é uma só: sem isto, a injeção em P escrevia (e lia) em Q. Sem projeto só casa com sem
   * projeto, e o que não se consegue ler é recusado (falha fechada).
   */
  const sameProjectSession = async (id: string): Promise<ISelfReply | undefined> => {
    if (known.has(id)) return undefined
    // A viva (`/sessions`); a que já acabou só está no histórico (`/conversations/:id/turns`, que traz a conversa no corpo).
    let found = await api('GET', `/sessions/${encodeURIComponent(id)}`)
    if (!found.ok) {
      const stored = await api('GET', `/conversations/${encodeURIComponent(id)}/turns`)
      if (!stored.ok) return found
      found = { ...stored, result: (stored.result as { conversation?: unknown } | undefined)?.conversation }
    }
    if (!sameProject(await sessionProject(found))) return refuse('This conversation can only reach conversations of its own project')
    known.add(id)
    return undefined
  }

  /**
   * ⛔ AS LEITURAS TAMBÉM FICAM NO PROJETO DA CONVERSA (A6a/B-09): a conta é uma só e o MCP lia com ela inteira, então a
   * injeção em P lia agentes, documentos, recursos e regras de Q. Vale o projeto da conversa, o global e o que Q
   * compartilhou com P. A lista sai filtrada (e, onde a rota aceita, pedida já com `project`); o item de outro projeto é
   * recusado. `unrestricted` (admin sem projeto) e a pessoa pela tela não passam por aqui.
   */
  const readScoped = async (
    clean: string,
    root: string | undefined,
    id: string,
    options: Parameters<TSelfApi>[2],
  ): Promise<{ denied?: ISelfReply; options: Parameters<TSelfApi>[2]; filter?: (result: unknown) => Promise<unknown> | unknown }> => {
    if (scope.unrestricted) return { options }
    const mine = (project: string | null | undefined, shared?: readonly string[]) =>
      !project || project === scope.projectId || (!!scope.projectId && !!shared?.includes(scope.projectId))
    // Item de outro projeto responde como inexistente (404), como a rota para quem não é admin: não confirma que existe.
    const hide = (what: string): ISelfReply => ({ ok: false, status: 404, code: 'not_found', message: `${what} not found` })
    const keepOwn = (result: unknown) =>
      Array.isArray(result)
        ? result.filter(
            (item) =>
              !isObject(item) ||
              typeof item.sharedFrom === 'string' ||
              mine(typeof item.projectId === 'string' ? item.projectId : undefined, Array.isArray(item.sharedWith) ? (item.sharedWith as string[]) : undefined),
          )
        : result
    const asked = typeof options?.query?.project === 'string' && options.query.project ? options.query.project : undefined
    const pinned = (project: string | undefined): Parameters<TSelfApi>[2] => ({ ...options, query: { ...options?.query, ...(project ? { project } : {}) } })
    const parts = clean.split('/').filter(Boolean)

    switch (root) {
      case 'agents': {
        if (parts.length === 1) {
          if (asked && asked !== scope.projectId) return { denied: outside(asked), options }
          return { options: pinned(scope.projectId), filter: keepOwn }
        }
        // ⛔ O `?project=` do detalhe (prévia do prompt, contexto) também fica no projeto da conversa: o agente global lido
        // com o projeto de outro traria as regras e o ledger dele.
        if (asked && asked !== scope.projectId) return { denied: outside(asked), options }
        // O agente da própria conversa lê o que é dele, onde quer que viva.
        if (scope.agentId && id === scope.agentId) return { options }
        const owner = await agentProject(id)
        if (owner.reply) return { denied: owner.reply, options }
        return mine(owner.projectId, owner.sharedWith) ? { options } : { denied: hide(`Agent "${id}"`), options }
      }
      case 'docs':
      case 'resources': {
        if (parts.length === 1) {
          if (asked && asked !== 'global' && asked !== scope.projectId) return { denied: outside(asked), options }
          return { options, filter: keepOwn }
        }
        const found = await api('GET', `/${root}/${encodeURIComponent(id)}`)
        if (!found.ok) return { denied: found, options }
        const item = (found.result ?? {}) as { projectId?: string; sharedWith?: string[] }
        return mine(item.projectId, item.sharedWith) ? { options } : { denied: hide(`"${id}"`), options }
      }
      case 'rules': {
        if (asked && asked !== 'global' && asked !== scope.projectId) return { denied: outside(asked), options }
        return { options, filter: keepOwn }
      }
      case 'projects': {
        if (parts.length === 1) return { options, filter: (result) => (Array.isArray(result) ? result.filter((item) => isObject(item) && item.id === scope.projectId) : result) }
        return id === scope.projectId ? { options } : { denied: hide(`Project "${id}"`), options }
      }
      case 'connections':
        return id === scope.projectId ? { options } : { denied: hide(`Project "${id}"`), options }
      case 'protocols':
      case 'catalog':
        return asked && asked !== scope.projectId ? { denied: outside(asked), options } : { options }
      // 📊 O uso por chave: pedido já recortado no projeto da conversa (a rota confere que a conta o administra).
      case 'usage': {
        if (parts[1] !== 'by') return { options }
        if (!scope.projectId) return { denied: refuse('Usage by key is only read from a conversation inside a project'), options }
        return asked && asked !== scope.projectId ? { denied: outside(asked), options } : { options: pinned(scope.projectId) }
      }
      // ⛔ O log de erros traz mensagem de conversa: só o dos agentes que a conversa alcança (os totais saem refeitos).
      case 'errors': {
        const keepErrors = async (result: unknown) => {
          if (!isObject(result) || !Array.isArray(result.items)) return result
          const reach = new Map<string, boolean>()
          const items: Array<Record<string, unknown>> = []
          for (const item of result.items as Array<Record<string, unknown>>) {
            const agentId = typeof item.agentId === 'string' ? item.agentId : ''
            if (!reach.has(agentId)) {
              const owner = agentId ? await agentProject(agentId) : undefined
              reach.set(agentId, !!owner && !owner.reply && (owner.projectId === scope.projectId || owner.sharedWith.includes(scope.projectId ?? '')))
            }
            if (reach.get(agentId)) items.push(item)
          }
          const byKind: Record<string, number> = { tool: 0, turn: 0, aborted: 0, refused: 0 }
          const byTool = new Map<string, number>()
          for (const item of items) {
            const kind = String(item.kind)
            byKind[kind] = (byKind[kind] ?? 0) + 1
            if (typeof item.tool === 'string') byTool.set(item.tool, (byTool.get(item.tool) ?? 0) + 1)
          }
          return { ...result, items, byKind, byTool: [...byTool].map(([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count) }
        }
        return { options, filter: keepErrors }
      }
      // ⛔ Os MCPs e o catálogo de ferramentas: os globais e os do projeto da conversa (o DTO de admin traz URL, config de
      // processo e o fim do segredo). O servidor de outro projeto responde como inexistente.
      case 'mcp-servers': {
        if (asked && asked !== scope.projectId) return { denied: outside(asked), options }
        if (parts.length === 1) return { options: pinned(scope.projectId), filter: keepOwn }
        const listed = await api('GET', '/mcp-servers', pinned(scope.projectId))
        const servers = listed.ok && Array.isArray(listed.result) ? (listed.result as Array<Record<string, unknown>>) : []
        const server = servers.find((item) => item.key === id || item.id === id)
        return server && mine(typeof server.projectId === 'string' ? server.projectId : undefined)
          ? { options: pinned(scope.projectId) }
          : { denied: hide(`MCP server "${id}"`), options }
      }
      case 'tools':
        return asked && asked !== scope.projectId ? { denied: outside(asked), options } : { options: pinned(scope.projectId) }
      case 'schedules': {
        // Sem agente: só os dos agentes que a conversa alcança.
        const keepReachable = async (result: unknown) => {
          if (!Array.isArray(result)) return result
          const kept: unknown[] = []
          for (const item of result) {
            const agentId = isObject(item) && typeof item.agentId === 'string' ? item.agentId : ''
            const owner = agentId ? await agentProject(agentId) : undefined
            if (owner && !owner.reply && mine(owner.projectId, owner.sharedWith)) kept.push(item)
          }
          return kept
        }
        return { options, filter: keepReachable }
      }
      default:
        return { options }
    }
  }

  return async (method, path, options) => {
    const clean = path.split('?')[0]
    const [root] = clean.split('/').filter(Boolean)
    const id = root === 'sessions' || (root === 'conversations' && !['stats', 'events'].includes(segment(clean, 1))) ? segment(clean, 1) : ''
    if (id) {
      const denied = await sameProjectSession(id)
      if (denied) return denied
    }
    if (method === 'GET') {
      const read = await readScoped(clean, root, segment(clean, 1), options)
      if (read.denied) return read.denied
      options = read.options
      // ⛔ O monitor (`scope=all`) de um agente já sai recortado no projeto da origem, para a página não vir vazia do filtro abaixo.
      const pinned =
        root === 'conversations' && !id && scope.projectId && options?.query?.scope === 'all' ? { ...options, query: { ...options.query, project: scope.projectId } } : options
      const answer = await api(method, path, pinned)
      if (read.filter && answer.ok) return { ...answer, result: await read.filter(answer.result) }
      // A lista de conversas mostra só as do projeto da origem.
      const listed = (answer.result as { sessions?: unknown } | undefined)?.sessions
      if (root === 'conversations' && !id && answer.ok && Array.isArray(listed)) {
        const kept: unknown[] = []
        for (const item of listed as Array<{ metadata?: Record<string, unknown>; agentId?: string }>)
          if (sameProject(await sessionProject({ ok: true, status: 200, result: item }))) kept.push(item)
        return { ...answer, result: { ...(answer.result as object), sessions: kept } }
      }
      return answer
    }
    // O agente criado pelo agente nasce no projeto da conversa dele (o prompt diz que o que se cria pertence ao projeto).
    let body = options?.body
    if (method === 'POST' && clean === '/agents' && isObject(body) && !('projectId' in body) && scope.projectId) body = { ...body, projectId: scope.projectId }
    const denied = await check(method, path, body)
    if (denied) return denied
    const saving = clean === '/agents' ? method === 'POST' : method === 'PUT' && root === 'agents' && clean.split('/').filter(Boolean).length === 2
    if (saving && isObject(body)) return saveAgentWithoutWidening(api, method as 'POST' | 'PUT', clean, body)
    return api(method, path, { ...options, ...(body === options?.body ? {} : { body }) })
  }
}
