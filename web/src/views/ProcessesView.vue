<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import ListEmpty from '@/components/list/ListEmpty.vue'
  import ServerSelect from '@/components/ServerSelect.vue'
  import TabBar, { type ITabItem } from '@/components/ui/TabBar.vue'
  import { useReportServer } from '@/composables/useReportServer'
  import { reportRead } from '@/lib/reportRead'

  /**
   * 🔭 O explorador de processos (só admin): o que cada comando dos agentes gasta agora, quem o abriu, e o que roda na máquina
   * fora deles (`GET /system/processes`). Só leitura, relida a cada 5 s enquanto a tela está aberta.
   */
  interface ICommand {
    id: string
    kind: 'run' | 'background'
    command: string
    startedAt: string
    agentId?: string
    agentName?: string
    projectId?: string
    projectName?: string
    user?: string
    pid?: number
    cpuPercent: number | null
    memoryBytes: number
    processes: number
    source: 'cgroup' | 'tree'
  }
  interface IOther {
    pid: number
    name: string
    cpuPercent: number | null
    memoryBytes: number
    gateway: boolean
  }
  interface IProcessSnapshot {
    at: string
    platform: string
    machine: { cpus: number; load: number[]; memoryTotal: number; memoryAvailable: number; swapTotal?: number; swapFree?: number }
    commands: ICommand[]
    others: IOther[]
    gateway: { pid: number; cpuPercent: number | null; memoryBytes: number }
  }
  type TGroup = 'user' | 'project' | 'agent'

  const REFRESH_MS = 5000
  const { serverId, choose } = useReportServer()
  const snapshot = ref<IProcessSnapshot>()
  const error = ref('')
  const loading = ref(false)
  const group = ref<TGroup>('project')
  const paused = ref(false)
  /** O comando aberto por inteiro (no toque, o `title` não aparece). */
  const expanded = ref(new Set<string>())
  const toggleExpanded = (id: string) => {
    const next = new Set(expanded.value)
    if (!next.delete(id)) next.add(id)
    expanded.value = next
  }
  type TSort = 'memory' | 'cpu' | 'age'
  const sortBy = ref<TSort>('memory')
  const sortedCommands = computed(() =>
    [...(snapshot.value?.commands ?? [])].sort((a, b) =>
      sortBy.value === 'cpu' ? (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1) : sortBy.value === 'age' ? a.startedAt.localeCompare(b.startedAt) : b.memoryBytes - a.memoryBytes,
    ),
  )
  const ariaSort = (key: TSort) => (sortBy.value === key ? 'descending' : 'none')
  const now = ref(Date.now())
  /** Quando a última leitura deu certo: com a falha depois dela, a tela diz de quando é o que mostra. */
  const readAt = ref<number>()
  let timer: ReturnType<typeof setInterval> | undefined
  let seq = 0

  async function load() {
    const mine = ++seq
    loading.value = true
    try {
      const result = await reportRead<IProcessSnapshot>(serverId.value, '/system/processes')
      if (mine !== seq) return
      snapshot.value = result
      now.value = Date.now()
      readAt.value = now.value
      error.value = ''
    } catch (e) {
      if (mine === seq) error.value = e instanceof Error ? e.message : 'Não foi possível ler os processos.'
    } finally {
      if (mine === seq) loading.value = false
    }
  }

  // Aba escondida não relê: o servidor não mede à toa.
  function tick() {
    if (paused.value) return
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load()
  }
  /** ⏸️ Pausar (WCAG 2.2.2): a tela que se atualiza sozinha deixa a pessoa parar. Retomar relê na hora. */
  function togglePause() {
    paused.value = !paused.value
    if (!paused.value) void load()
  }
  watch(serverId, () => {
    snapshot.value = undefined
    readAt.value = undefined
    void load()
  })
  onMounted(() => {
    void load()
    timer = setInterval(tick, REFRESH_MS)
  })
  onBeforeUnmount(() => clearInterval(timer))

  function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
    return `${Math.round(bytes / 1024)} KB`
  }
  const cpu = (value: number | null) => (value === null ? '—' : `${value.toFixed(value >= 10 ? 0 : 1)}%`)
  function since(iso: string): string {
    const seconds = Math.max(0, Math.round((now.value - new Date(iso).getTime()) / 1000))
    if (seconds < 60) return `${seconds} s`
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`
  }

  const machine = computed(() => snapshot.value?.machine)
  const memoryUsed = computed(() => (machine.value ? machine.value.memoryTotal - machine.value.memoryAvailable : 0))
  const swapUsed = computed(() => (machine.value?.swapTotal ? machine.value.swapTotal - (machine.value.swapFree ?? 0) : 0))
  /** A carga de 1 min em núcleos: acima de 1 por núcleo, há fila. */
  const loadHigh = computed(() => !!machine.value && (machine.value.load[0] ?? 0) > machine.value.cpus)

  const labelOf = (item: ICommand, by: TGroup) =>
    by === 'user' ? (item.user ?? 'sem dono') : by === 'project' ? (item.projectName ?? item.projectId ?? 'sem projeto') : (item.agentName ?? item.agentId ?? 'sem agente')

  /** Os totais do agrupamento escolhido, do que mais gasta memória. */
  const totals = computed(() => {
    const map = new Map<string, { label: string; cpu: number; memory: number; commands: number }>()
    for (const item of snapshot.value?.commands ?? []) {
      const label = labelOf(item, group.value)
      const row = map.get(label) ?? { label, cpu: 0, memory: 0, commands: 0 }
      row.cpu += item.cpuPercent ?? 0
      row.memory += item.memoryBytes
      row.commands += 1
      map.set(label, row)
    }
    return [...map.values()].sort((a, b) => b.memory - a.memory)
  })
  const commandsTotal = computed(() => (snapshot.value?.commands ?? []).reduce((sum, item) => sum + item.memoryBytes, 0))
  const GROUPS: ITabItem<TGroup>[] = [
    { id: 'project', label: 'Projeto' },
    { id: 'user', label: 'Pessoa' },
    { id: 'agent', label: 'Agente' },
  ]
  const groupLabel = computed(() => GROUPS.find((item) => item.id === group.value)?.label ?? '')
  /** A hora da última leitura boa, quando a seguinte falhou: o que está na tela é dela. */
  const staleAt = computed(() => (error.value && snapshot.value && readAt.value ? new Date(readAt.value).toLocaleTimeString('pt-BR') : ''))
  const ownerLine = (item: ICommand) => [item.user, item.projectName ?? item.projectId, item.agentName ?? item.agentId].filter(Boolean).join(' · ')
</script>

<template>
  <div class="h-full overflow-y-auto px-4 py-6">
    <div class="mx-auto flex max-w-6xl flex-col gap-5">
      <header class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 class="text-xl font-semibold">Processos</h1>
        <ServerSelect :model-value="serverId" @update:model-value="choose" />
        <span class="text-xs text-zinc-400" data-test="refresh-note">{{ paused ? 'Atualização pausada' : 'Atualiza a cada 5 s' }}</span>
        <button type="button" class="btn btn-ghost btn-sm" :aria-pressed="paused" data-test="pause" @click="togglePause">{{ paused ? 'Retomar' : 'Pausar' }}</button>
      </header>

      <div v-if="error" class="flex flex-wrap items-center gap-3 text-sm text-rose-300" role="alert">
        <span>
          {{ error }}
          <template v-if="staleAt">Os números abaixo são de {{ staleAt }}.</template>
        </span>
        <button type="button" class="btn btn-secondary btn-sm" :disabled="loading" data-test="retry" @click="load">{{ loading ? 'Tentando…' : 'Tentar de novo' }}</button>
      </div>
      <p v-if="loading && !snapshot" class="text-sm text-zinc-400">Carregando…</p>

      <template v-if="snapshot && machine">
        <section class="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Máquina" data-test="machine">
          <div class="card gap-1">
            <p class="card-title">Carga (1 min)</p>
            <p class="flex items-center gap-2 text-lg font-semibold tabular-nums">
              {{ (machine.load[0] ?? 0).toFixed(1) }}
              <span v-if="loadHigh" class="badge badge-warn" data-test="load-high">com fila</span>
            </p>
            <p class="text-xs text-zinc-400">{{ machine.cpus }} núcleos</p>
          </div>
          <div class="card gap-1">
            <p class="card-title">Memória em uso</p>
            <p class="text-lg font-semibold tabular-nums">{{ formatBytes(memoryUsed) }}</p>
            <p class="text-xs text-zinc-400">de {{ formatBytes(machine.memoryTotal) }}</p>
          </div>
          <div class="card gap-1">
            <p class="card-title">Swap em uso</p>
            <p class="flex items-center gap-2 text-lg font-semibold tabular-nums">
              {{ machine.swapTotal ? formatBytes(swapUsed) : '—' }}
              <span v-if="swapUsed > 0" class="badge badge-warn" data-test="swap-used">em uso</span>
            </p>
            <p class="text-xs text-zinc-400">{{ machine.swapTotal ? `de ${formatBytes(machine.swapTotal)}` : 'não medido' }}</p>
          </div>
          <div class="card gap-1">
            <p class="card-title">Comandos de agentes</p>
            <p class="text-lg font-semibold tabular-nums">{{ snapshot.commands.length }}</p>
            <p class="text-xs text-zinc-400">{{ formatBytes(commandsTotal) }} · gateway {{ formatBytes(snapshot.gateway.memoryBytes) }}, {{ cpu(snapshot.gateway.cpuPercent) }}</p>
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center gap-3">
            <h2 class="section-title">Agrupar por</h2>
            <TabBar v-model="group" :items="GROUPS" variant="segmented" test-prefix="group-" aria-label="Agrupar por" />
          </div>
          <ListEmpty v-if="totals.length === 0" text="Nenhum comando de agente rodando." />
          <table v-else class="w-full text-sm" :aria-label="`Consumo por ${groupLabel.toLowerCase()}`" data-test="totals">
            <thead class="text-left text-xs text-zinc-400">
              <tr>
                <th scope="col" class="py-1 font-normal">{{ groupLabel }}</th>
                <th scope="col" class="py-1 text-right font-normal">Comandos</th>
                <th scope="col" class="py-1 text-right font-normal">CPU</th>
                <th scope="col" class="py-1 text-right font-normal">Memória</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in totals" :key="row.label" class="border-t border-zinc-800">
                <td class="py-1.5">{{ row.label }}</td>
                <td class="py-1.5 text-right tabular-nums">{{ row.commands }}</td>
                <td class="py-1.5 text-right tabular-nums">{{ cpu(row.cpu) }}</td>
                <td class="py-1.5 text-right tabular-nums">{{ formatBytes(row.memory) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section v-if="snapshot.commands.length" class="flex flex-col gap-2">
          <h2 class="section-title">Comandos</h2>
          <!-- 📱 No celular, Pessoa/Projeto/Agente vão para a linha pequena do comando: CPU e memória ficam à vista. -->
          <div class="overflow-x-auto" tabindex="0" role="region" aria-label="Comandos dos agentes">
            <table class="w-full text-sm" aria-label="Comandos dos agentes" data-test="commands">
              <thead class="text-left text-xs text-zinc-400">
                <tr>
                  <th scope="col" class="py-1 font-normal">Comando</th>
                  <th scope="col" class="hidden py-1 font-normal md:table-cell">Pessoa</th>
                  <th scope="col" class="hidden py-1 font-normal md:table-cell">Projeto</th>
                  <th scope="col" class="hidden py-1 font-normal md:table-cell">Agente</th>
                  <th scope="col" class="py-1 text-right font-normal" :aria-sort="ariaSort('cpu')">
                    <button type="button" class="hover:text-zinc-200" :class="{ 'text-zinc-100': sortBy === 'cpu' }" data-test="sort-cpu" @click="sortBy = 'cpu'">CPU</button>
                  </th>
                  <th scope="col" class="py-1 text-right font-normal" :aria-sort="ariaSort('memory')">
                    <button type="button" class="hover:text-zinc-200" :class="{ 'text-zinc-100': sortBy === 'memory' }" data-test="sort-memory" @click="sortBy = 'memory'">
                      Memória
                    </button>
                  </th>
                  <th scope="col" class="py-1 text-right font-normal" :aria-sort="ariaSort('age')">
                    <button type="button" class="hover:text-zinc-200" :class="{ 'text-zinc-100': sortBy === 'age' }" data-test="sort-age" @click="sortBy = 'age'">Tempo</button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in sortedCommands" :key="item.id" class="border-t border-zinc-800 align-top">
                  <td class="max-w-[340px] py-1.5 pr-2">
                    <button
                      type="button"
                      class="block w-full text-left"
                      :aria-expanded="expanded.has(item.id)"
                      :title="item.command"
                      data-test="command-toggle"
                      @click="toggleExpanded(item.id)"
                    >
                      <code class="block text-xs text-zinc-200" :class="expanded.has(item.id) ? 'break-all whitespace-pre-wrap' : 'truncate'">{{ item.command }}</code>
                    </button>
                    <span class="text-xs text-zinc-400">
                      {{ item.kind === 'background' ? 'segundo plano' : 'comando' }} · {{ item.processes }} {{ item.processes === 1 ? 'processo' : 'processos' }}
                      <template v-if="item.source === 'tree'">· aproximado</template>
                    </span>
                    <span v-if="ownerLine(item)" class="block text-xs text-zinc-400 md:hidden" data-test="owner-line">{{ ownerLine(item) }}</span>
                  </td>
                  <td class="hidden py-1.5 pr-2 text-zinc-300 md:table-cell">{{ item.user ?? '—' }}</td>
                  <td class="hidden py-1.5 pr-2 text-zinc-300 md:table-cell">{{ item.projectName ?? item.projectId ?? '—' }}</td>
                  <td class="hidden py-1.5 pr-2 text-zinc-300 md:table-cell">{{ item.agentName ?? item.agentId ?? '—' }}</td>
                  <td class="py-1.5 text-right tabular-nums">{{ cpu(item.cpuPercent) }}</td>
                  <td class="py-1.5 text-right tabular-nums">{{ formatBytes(item.memoryBytes) }}</td>
                  <td class="py-1.5 text-right tabular-nums text-zinc-400">{{ since(item.startedAt) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <h2 class="section-title">Fora dos comandos</h2>
          <p class="section-sub">Os maiores da máquina que não são de comando de agente em curso. "Gateway" é filho do próprio servidor (MCP, navegador ao vivo).</p>
          <table class="w-full text-sm" aria-label="Processos fora dos comandos" data-test="others">
            <thead class="text-left text-xs text-zinc-400">
              <tr>
                <th scope="col" class="py-1 font-normal">Processo</th>
                <th scope="col" class="py-1 text-right font-normal">PID</th>
                <th scope="col" class="py-1 text-right font-normal">CPU</th>
                <th scope="col" class="py-1 text-right font-normal">Memória</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in snapshot.others" :key="item.pid" class="border-t border-zinc-800">
                <td class="py-1.5">
                  {{ item.name }}
                  <span v-if="item.gateway" class="badge badge-info ml-1">gateway</span>
                </td>
                <td class="py-1.5 text-right tabular-nums text-zinc-400">{{ item.pid }}</td>
                <td class="py-1.5 text-right tabular-nums">{{ cpu(item.cpuPercent) }}</td>
                <td class="py-1.5 text-right tabular-nums">{{ formatBytes(item.memoryBytes) }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </template>
    </div>
  </div>
</template>
