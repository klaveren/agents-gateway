<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { ApiError, api } from '@/lib/api'
  import type { IAgent, IInboundTalk } from '@/lib/types'
  import { useProjectsStore } from '@/stores/projects'

  /**
   * 🌉 QUEM PODE CHAMAR OS AGENTES DESTE PROJETO a partir de outro (ver `IProject.inboundTalk`). Cada linha libera UM agente de
   * UM projeto a chamar UM agente deste: nada de curinga nem lista. Só vale se o agente de origem também tem a saída
   * (`agent:<este projeto>/<agente>`, na guia Delegação dele). A conversa abre AQUI, com as regras e os segredos daqui; quem chamou
   * só recebe o texto da resposta. Salvar troca a lista inteira.
   */
  const props = defineProps<{ projectId: string }>()
  const projects = useProjectsStore()

  const saved = computed(() => projects.list.find((item) => item.id === props.projectId)?.inboundTalk ?? [])
  const entries = ref<IInboundTalk[]>([])
  watch(saved, (list) => (entries.value = list.map((entry) => ({ ...entry }))), { immediate: true })
  const dirty = computed(() => JSON.stringify(entries.value) !== JSON.stringify(saved.value))

  /** Os agentes de cada projeto, lidos uma vez (só os que a pessoa enxerga; o resto o administrador digita). */
  const agentsOf = ref<Record<string, IAgent[]>>({})
  async function ensureAgents(projectId: string): Promise<void> {
    if (!projectId || agentsOf.value[projectId]) return
    try {
      const found = await api<IAgent[]>('/agents', { query: { project: projectId } })
      agentsOf.value = { ...agentsOf.value, [projectId]: Array.isArray(found) ? found : [] }
    } catch {
      agentsOf.value = { ...agentsOf.value, [projectId]: [] }
    }
  }
  void ensureAgents(props.projectId)

  const otherProjects = computed(() => projects.list.filter((project) => project.id !== props.projectId))
  const ownAgents = computed(() => agentsOf.value[props.projectId] ?? [])
  const nameIn = (projectId: string, agentId: string) => agentsOf.value[projectId]?.find((agent) => agent.id === agentId)?.name
  const projectName = (id: string) => projects.list.find((project) => project.id === id)?.name ?? id

  const draft = ref<IInboundTalk>({ fromProject: '', fromAgent: '', toAgent: '' })
  watch(
    () => draft.value.fromProject,
    (id) => void ensureAgents(id.trim()),
  )
  const sourceAgents = computed(() => agentsOf.value[draft.value.fromProject.trim()] ?? [])
  const wildcard = computed(() => Object.values(draft.value).some((value) => /[*,\s]/.test(value)))
  const complete = computed(() => Object.values(draft.value).every((value) => value.trim()) && !wildcard.value)
  const duplicate = computed(() =>
    entries.value.some(
      (entry) => entry.fromProject === draft.value.fromProject.trim() && entry.fromAgent === draft.value.fromAgent.trim() && entry.toAgent === draft.value.toAgent.trim(),
    ),
  )

  function add(): void {
    if (!complete.value || duplicate.value) return
    entries.value = [...entries.value, { fromProject: draft.value.fromProject.trim(), fromAgent: draft.value.fromAgent.trim(), toAgent: draft.value.toAgent.trim() }]
    draft.value = { fromProject: draft.value.fromProject, fromAgent: '', toAgent: '' }
  }

  function remove(index: number): void {
    entries.value = entries.value.filter((_, at) => at !== index)
  }

  const busy = ref(false)
  const error = ref<string>()
  const note = ref<string>()

  async function save(): Promise<void> {
    busy.value = true
    error.value = undefined
    note.value = undefined
    try {
      await projects.setInboundTalk(props.projectId, entries.value)
      note.value = 'Liberações salvas.'
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 422 && Array.isArray(failure.details))
        error.value = (failure.details as Array<{ field?: string; message?: string }>).map((item) => item.message).join('; ')
      else error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      busy.value = false
    }
  }
</script>

<template>
  <div class="flex flex-col gap-3 rounded-xl border border-zinc-800 p-3 text-sm" data-test="inbound-talk">
    <div class="flex flex-col gap-1">
      <h3 class="font-medium">Quem pode chamar agentes deste projeto</h3>
      <p class="text-xs text-zinc-400">
        Cada linha libera um agente de outro projeto a chamar um agente deste. A conversa abre aqui, com as regras, os arquivos e os segredos deste projeto; quem chamou só recebe o
        texto da resposta. Também precisa da saída no agente de origem (guia Delegação dele) e do dono da conversa como membro deste projeto.
      </p>
    </div>

    <ul class="flex flex-col gap-1" data-test="inbound-talk-list">
      <li
        v-for="(entry, index) in entries"
        :key="`${entry.fromProject}/${entry.fromAgent}>${entry.toAgent}`"
        class="flex flex-wrap items-center gap-2 rounded-lg bg-zinc-900/60 px-2 py-1.5"
      >
        <span class="text-zinc-200">{{ nameIn(entry.fromProject, entry.fromAgent) ?? entry.fromAgent }}</span>
        <code class="text-xs text-zinc-500">{{ projectName(entry.fromProject) }}</code>
        <span class="text-zinc-500">→ chama</span>
        <span class="text-zinc-200">{{ nameIn(projectId, entry.toAgent) ?? entry.toAgent }}</span>
        <button type="button" class="btn btn-sm btn-secondary ml-auto" :data-remove="index" @click="remove(index)">Remover</button>
      </li>
      <li v-if="!entries.length" class="text-xs text-zinc-500">Ninguém de outro projeto chama os agentes deste.</li>
    </ul>

    <form class="flex flex-wrap items-end gap-2" data-test="inbound-talk-form" @submit.prevent="add">
      <label class="flex flex-col gap-1 text-xs text-zinc-400">
        Projeto de origem
        <input v-model="draft.fromProject" list="inbound-projects" class="input" placeholder="id do projeto" data-test="inbound-from-project" />
        <datalist id="inbound-projects">
          <option v-for="project in otherProjects" :key="project.id" :value="project.id">{{ project.name }}</option>
        </datalist>
      </label>
      <label class="flex flex-col gap-1 text-xs text-zinc-400">
        Agente de origem
        <input v-model="draft.fromAgent" list="inbound-from-agents" class="input" placeholder="id do agente" data-test="inbound-from-agent" />
        <datalist id="inbound-from-agents">
          <option v-for="agent in sourceAgents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
        </datalist>
      </label>
      <label class="flex flex-col gap-1 text-xs text-zinc-400">
        Agente chamado (deste projeto)
        <select v-model="draft.toAgent" class="input" data-test="inbound-to-agent">
          <option value="" disabled>Escolha</option>
          <option v-for="agent in ownAgents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
        </select>
      </label>
      <button type="submit" class="btn btn-sm btn-secondary" :disabled="!complete || duplicate" data-test="inbound-add">Adicionar</button>
    </form>
    <p v-if="wildcard" class="text-xs text-amber-200">Um agente exato de um projeto exato: sem curinga, vírgula nem espaço.</p>

    <p v-if="error" class="text-xs text-rose-300" role="alert">{{ error }}</p>
    <p v-if="note" class="text-xs text-success-300">{{ note }}</p>
    <div class="flex justify-end">
      <button type="button" class="btn btn-sm btn-primary" :disabled="!dirty || busy" data-test="inbound-save" @click="save">{{ busy ? 'Salvando…' : 'Salvar' }}</button>
    </div>
  </div>
</template>
