import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { api } from '@/lib/api'
import { lite, LITE_PROJECT } from '@/lib/edition'
import { applyAccent } from '@/lib/projectColors'
import { keyedResource } from '@/lib/resource'
import { readLocal, readTab, writeLocal, writeTab } from '@/lib/storage'
import type { IInboundTalk, IProject, IProjectMcpVar, IProjectMember, TProjectRole } from '@/lib/types'
import { useAgentsStore } from './agents'
import { useAuthStore } from './auth'
import { useConversationsStore } from './conversations'
import { useThreadStore } from './thread'

const CURRENT_KEY = 'gw.project'

/**
 * Os projetos que a pessoa pode usar e o ATUAL (o seletor do trilho). ⚖️ O atual recorta Conversas, Agentes e
 * a conversa nova; fica no navegador (`localStorage`), e sem escolha vale o primeiro. Os membros de cada projeto
 * (só admin) por projeto (`memberLists`). A gravação põe a resposta do servidor na lista, sem reler.
 */
export const useProjectsStore = defineStore('projects', () => {
  const list = ref<IProject[]>([])
  // 🗂️ O projeto é DA ABA: duas abas (ou duas janelas do app) ficam cada uma no seu. O local só diz onde a aba NOVA começa.
  const current = ref<string | undefined>(readTab(CURRENT_KEY) ?? readLocal(CURRENT_KEY) ?? undefined)
  const loaded = ref(false)

  const currentProject = computed(() => list.value.find((project) => project.id === current.value))
  // 🎨 O destaque da tela é o do projeto atual: trocar de projeto (ou a cor dele) repinta na hora.
  watch(
    () => currentProject.value?.color,
    (color) => {
      if (typeof document !== 'undefined') applyAccent(color)
    },
    { immediate: true },
  )
  /** ⛔ Administra o projeto ATUAL: o catálogo, os agentes e as regras dele (o admin do gateway só se for admin dele). */
  const manages = computed(() => currentProject.value?.role === 'admin')
  /** Vê as conversas de todos: o admin do gateway, ou quem administra o projeto atual. */
  const seesAll = computed(() => useAuthStore().isAdmin || manages.value)
  /** Administra algum projeto (a guia Projetos, para cuidar dos membros). */
  const managesAny = computed(() => list.value.some((project) => project.role === 'admin'))
  /** O `?project=` das listas: vazio quando não há projeto (gateway sem projetos ainda). */
  const query = computed(() => {
    const out: Record<string, string> = {}
    if (current.value) out.project = current.value
    return out
  })

  /** A leitura em curso: quem pede enquanto ela não volta (a tela e o início do app, juntos) espera a mesma. */
  let loading: Promise<void> | undefined

  function load(): Promise<void> {
    loading ??= (async () => {
      put(await api<IProject[]>('/projects'))
      loaded.value = true
    })().finally(() => (loading = undefined))
    return loading
  }

  /** A lista já lida, ou lida uma vez. */
  function ensure(): Promise<void> {
    return loaded.value ? Promise.resolve() : load()
  }

  function put(projects: IProject[]): void {
    list.value = projects
    // 🗂️ Vindo de outro servidor pelo menu do app (`?project=`): abre já nele, e o parâmetro sai do endereço.
    const asked = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('project')
    if (asked) {
      const url = new URL(window.location.href)
      url.searchParams.delete('project')
      window.history.replaceState(window.history.state, '', url.toString())
      if (projects.some((project) => project.id === asked)) setCurrent(asked)
    }
    // A lite fica no projeto padrão, quando a pessoa está nele.
    if (lite.value && list.value.some((project) => project.id === LITE_PROJECT)) return setCurrent(LITE_PROJECT)
    // O guardado sumiu (apagado, ou a pessoa saiu dele): vale o primeiro que ela tem.
    if (!list.value.some((project) => project.id === current.value)) setCurrent(list.value[0]?.id)
  }

  const memberLists = keyedResource((id) => api<IProjectMember[]>(`/projects/${encodeURIComponent(id)}/members`))
  /** 🔐 O que quem está logado pode usar no projeto (`effective`; `null` = tudo do gateway). Ver `ProjectModels`. */
  const modelAccess = keyedResource((id) => api<{ allowed: string[] | null; effective: string[] | null }>(`/projects/${encodeURIComponent(id)}/models`))

  function setCurrent(id: string | undefined): void {
    current.value = id
    writeTab(CURRENT_KEY, id ?? null)
    writeLocal(CURRENT_KEY, id ?? null)
  }

  /**
   * 🗂️ O recorte com que a caixa de entrada foi lida por último (projeto e papel). ⚖️ Qualquer caminho que mude o projeto
   * atual — o seletor, o `?project=` do menu do app, o guardado que sumiu, a lista de projetos que chegou depois da de
   * conversas — relê a lista: antes só o seletor relia, e a lista de outro projeto ficava na tela (e escolher o projeto
   * "de novo" não fazia nada, porque ele já era o atual).
   */
  let scoped = `${current.value ?? ''}|${seesAll.value}`
  function rescope(): Promise<void> | undefined {
    const key = `${current.value ?? ''}|${seesAll.value}`
    if (key === scoped) return undefined
    scoped = key
    return useConversationsStore().rescope(seesAll.value)
  }
  watch([current, seesAll], () => void rescope()?.catch(() => undefined))

  /** Troca de projeto: agentes, conversas e o stream de eventos passam a ser os dele. */
  async function select(id: string): Promise<void> {
    if (id === current.value) return
    setCurrent(id)
    useThreadStore().reset()
    // ⚖️ Trocar de projeto relê os agentes dele (o `unavailable` muda por fora); a lista guardada aparece enquanto isso.
    await Promise.all([
      useAgentsStore()
        .load()
        .catch(() => undefined),
      rescope()?.catch(() => undefined),
    ])
  }

  function reset(): void {
    list.value = []
    loaded.value = false
    memberLists.clear()
  }

  /** Troca (ou acrescenta) o projeto na lista, como o servidor o devolveu. */
  function putOne(project: IProject): void {
    put(list.value.some((one) => one.id === project.id) ? list.value.map((one) => (one.id === project.id ? project : one)) : [...list.value, project])
  }

  async function create(input: { id: string; name: string; description?: string }): Promise<IProject> {
    const created = await api<IProject>('/projects', { method: 'POST', body: input })
    putOne(created)
    return created
  }

  async function update(id: string, change: { name?: string; description?: string; env?: Record<string, string>; mcpEnv?: IProjectMcpVar[] }): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}`, { method: 'PUT', body: change }))
  }

  /** ⚠️ A lista INTEIRA dos agentes do projeto que leem os `.env` (vazia = nenhum). Só pela tela. */
  async function setEnvFileAgents(id: string, agents: string[]): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}/env-files`, { method: 'PUT', body: { agents } }))
  }

  /** ⚠️ `.env` com valor fraco em nome de segredo (só nome e arquivo). Só o admin lê. */
  async function envWarnings(id: string): Promise<Array<{ file: string; name: string; message: string }>> {
    return await api<Array<{ file: string; name: string; message: string }>>(`/projects/${encodeURIComponent(id)}/env-warnings`)
  }

  /** 🖥️ A lista INTEIRA dos agentes de máquina do projeto (vazia = nenhum). Só pela tela. */
  async function setMachineAgents(id: string, agents: string[]): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}/machine-agents`, { method: 'PUT', body: { agents } }))
  }

  /** 🌉 A lista INTEIRA de quem pode chamar agentes deste projeto (vazia = ninguém). Um agente exato por entrada. */
  async function setInboundTalk(id: string, entries: IInboundTalk[]): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}/inbound-talk`, { method: 'PUT', body: { entries } }))
  }

  /** 🎨 A cor do destaque do projeto (`undefined` = o verde do tema). */
  async function setColor(id: string, color: string | undefined): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}/color`, { method: 'PUT', body: { color: color ?? null } }))
  }

  /** 📄 O modelo dos documentos do projeto (campo vazio = o padrão). */
  async function setDocumentTemplate(id: string, template: { organization?: string; footer?: string; color?: string }): Promise<void> {
    putOne(await api<IProject>(`/projects/${encodeURIComponent(id)}/document-template`, { method: 'PUT', body: template }))
  }

  async function remove(id: string): Promise<void> {
    await api(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
    put(list.value.filter((one) => one.id !== id))
    memberLists.drop(id)
  }

  /** Os membros do projeto: os guardados, ou lidos uma vez. */
  function members(id: string): Promise<IProjectMember[]> {
    return memberLists.ensure(id)
  }

  /** A lista INTEIRA de membros, com o papel de cada um (o servidor exige ao menos um administrador). */
  async function setMembers(id: string, members: Array<{ userId: string; role: TProjectRole }>): Promise<void> {
    const saved = await api<IProjectMember[]>(`/projects/${encodeURIComponent(id)}/members`, { method: 'PUT', body: { members } })
    memberLists.set(id, saved)
    // A contagem na lista é a mesma coisa: troca aqui, sem reler.
    list.value = list.value.map((one) => (one.id === id ? { ...one, members: saved.length } : one))
  }

  return {
    modelAccess,
    setDocumentTemplate,
    list,
    current,
    currentProject,
    manages,
    managesAny,
    seesAll,
    query,
    loaded,
    load,
    ensure,
    select,
    reset,
    create,
    update,
    setColor,
    setEnvFileAgents,
    envWarnings,
    setMachineAgents,
    setInboundTalk,
    remove,
    memberLists,
    members,
    setMembers,
  }
})
