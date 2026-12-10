<script setup lang="ts">
  import { computed, nextTick, onMounted, ref, watch } from 'vue'
  import { useRoute } from 'vue-router'
  import { api } from '@/lib/api'
  import InlineRows from './ui/InlineRows.vue'
  import { useProjectsStore } from '@/stores/projects'

  /**
   * 📬 Os agentes que leem a MINHA caixa de Mensagens (o `list_notify` com `inbox`), cada um num projeto meu. Só a própria
   * pessoa libera ou remove: o servidor grava sempre para quem está logado.
   */
  interface IGrant {
    agentId: string
    agentName: string
    projectId: string
    createdAt: string
  }

  const projects = useProjectsStore()
  const grants = ref<IGrant[]>([])
  const error = ref<string>()
  const projectId = ref('')
  const agentId = ref('')
  const agents = ref<Array<{ id: string; name: string }>>([])
  const busy = ref(false)
  const loading = ref(true)

  /** Só os projetos de que sou membro (o admin do gateway pode ver outros na lista). */
  const myProjects = computed(() => projects.list.filter((project) => !!project.role))
  const projectName = (id: string) => projects.list.find((project) => project.id === id)?.name ?? id

  async function run(work: () => Promise<void>) {
    error.value = undefined
    busy.value = true
    try {
      await work()
    } catch (failure: unknown) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      busy.value = false
    }
  }

  async function load() {
    grants.value = (await api<{ grants?: IGrant[] } | undefined>('/inbox-grants'))?.grants ?? []
  }

  watch(projectId, async (id) => {
    agentId.value = ''
    agents.value = []
    if (!id) return
    await run(async () => {
      const list = await api<Array<{ id: string; name: string }>>('/agents', { query: { project: id } })
      agents.value = list.map(({ id: agent, name }) => ({ id: agent, name }))
    })
  })

  async function grant() {
    if (!projectId.value || !agentId.value) return
    await run(async () => {
      await api('/inbox-grants', { method: 'PUT', body: { agentId: agentId.value, projectId: projectId.value } })
      agentId.value = ''
      await load()
    })
  }

  async function revoke(item: IGrant) {
    await run(async () => {
      await api(`/inbox-grants/${encodeURIComponent(item.projectId)}/${encodeURIComponent(item.agentId)}`, { method: 'DELETE' })
      await load()
    })
  }

  // Vindo do menu da conta (`/profile#inbox-grants`): a seção aparece na tela.
  const root = ref<HTMLElement>()
  const route = useRoute()
  watch(
    () => route.hash,
    async (hash) => {
      if (hash !== '#inbox-grants') return
      await nextTick()
      root.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    },
    { immediate: true },
  )

  onMounted(() =>
    run(async () => {
      try {
        await projects.ensure()
        await load()
      } finally {
        loading.value = false
      }
    }),
  )
</script>

<template>
  <section id="inbox-grants" ref="root" class="card scroll-mt-4" data-test="inbox-grants">
    <h2 class="card-title">Agentes que leem minha caixa</h2>
    <p class="text-xs text-zinc-400">O agente liberado aqui pode ler a sua caixa de Mensagens, só os itens daquele projeto. Só você libera ou remove esse acesso.</p>
    <p v-if="error" class="text-sm text-rose-300" role="alert">{{ error }}</p>

    <InlineRows :loading="loading" :empty="!loading && !grants.length ? 'Nenhum agente lê a sua caixa ainda.' : undefined">
      <li v-for="item in grants" :key="`${item.projectId}/${item.agentId}`" class="flex flex-wrap items-center gap-x-3 gap-y-1" data-test="inbox-grant-row">
        <div class="min-w-0 flex-1 basis-48">
          <div class="truncate text-sm font-medium">{{ item.agentName }}</div>
          <div class="truncate text-xs text-zinc-400">{{ projectName(item.projectId) }}</div>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-test="inbox-grant-remove"
          :disabled="busy"
          :aria-label="`Remover ${item.agentName} do projeto ${projectName(item.projectId)}`"
          @click="revoke(item)"
        >
          Remover
        </button>
      </li>
    </InlineRows>

    <form class="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end" @submit.prevent="grant">
      <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
        Projeto
        <select v-model="projectId" class="h-9 rounded-lg border border-zinc-800 bg-zinc-900 px-2 text-sm" data-test="inbox-grant-project">
          <option value="">Escolha…</option>
          <option v-for="project in myProjects" :key="project.id" :value="project.id">{{ project.name }}</option>
        </select>
      </label>
      <label class="flex min-w-0 flex-col gap-1 text-sm text-zinc-300">
        Agente
        <select v-model="agentId" class="h-9 rounded-lg border border-zinc-800 bg-zinc-900 px-2 text-sm" data-test="inbox-grant-agent" :disabled="!agents.length">
          <option value="">Escolha…</option>
          <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}{{ projectId ? ` (${projectName(projectId)})` : '' }}</option>
        </select>
      </label>
      <button type="submit" class="btn btn-primary" data-test="inbox-grant-add" :disabled="busy || !projectId || !agentId">Liberar</button>
    </form>
  </section>
</template>
