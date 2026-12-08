<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import ServerSelect from '@/components/ServerSelect.vue'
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
  const now = ref(Date.now())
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
      error.value = ''
    } catch (e) {
      if (mine === seq) error.value = e instanceof Error ? e.message : 'Não foi possível ler os processos.'
    } finally {
      if (mine === seq) loading.value = false
    }
  }

  // Aba escondida não relê: o servidor não mede à toa.
  function tick() {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load()
  }
  watch(serverId, () => {
    snapshot.value = undefined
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
  const GROUPS: Array<{ value: TGroup; label: string }> = [
    { value: 'project', label: 'Projeto' },
    { value: 'user', label: 'Pessoa' },
    { value: 'agent', label: 'Agente' },
  ]
</script>

<template>
  <div class="h-full overflow-y-auto px-4 py-6">
    <div class="mx-auto flex max-w-6xl flex-col gap-5">
      <header class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 class="text-xl font-semibold">Processos</h1>
        <ServerSelect :model-value="serverId" @update:model-value="choose" />
        <span class="text-xs text-zinc-500">Atualiza a cada 5 s</span>
      </header>

      <p v-if="error" class="text-sm text-rose-300" role="alert">{{ error }}</p>
      <p v-if="loading && !snapshot" class="text-sm text-zinc-500">Medindo…</p>

      <template v-if="snapshot && machine">
        <section class="grid grid-cols-2 gap-3 sm:grid-cols-4" data-test="machine">
          <div class="rounded-xl bg-zinc-900 p-3 ring-1 ring-zinc-800">
            <p class="text-xs text-zinc-500">Carga (1 min)</p>
            <p class="text-lg font-semibold tabular-nums" :class="loadHigh ? 'text-amber-300' : ''">{{ (machine.load[0] ?? 0).toFixed(1) }}</p>
            <p class="text-xs text-zinc-500">{{ machine.cpus }} núcleos</p>
          </div>
          <div class="rounded-xl bg-zinc-900 p-3 ring-1 ring-zinc-800">
            <p class="text-xs text-zinc-500">Memória em uso</p>
            <p class="text-lg font-semibold tabular-nums">{{ formatBytes(memoryUsed) }}</p>
            <p class="text-xs text-zinc-500">de {{ formatBytes(machine.memoryTotal) }}</p>
          </div>
          <div class="rounded-xl bg-zinc-900 p-3 ring-1 ring-zinc-800">
            <p class="text-xs text-zinc-500">Swap em uso</p>
            <p class="text-lg font-semibold tabular-nums" :class="swapUsed > 0 ? 'text-amber-300' : ''">{{ machine.swapTotal ? formatBytes(swapUsed) : '—' }}</p>
            <p class="text-xs text-zinc-500">{{ machine.swapTotal ? `de ${formatBytes(machine.swapTotal)}` : 'não medido' }}</p>
          </div>
          <div class="rounded-xl bg-zinc-900 p-3 ring-1 ring-zinc-800">
            <p class="text-xs text-zinc-500">Comandos de agentes</p>
            <p class="text-lg font-semibold tabular-nums">{{ snapshot.commands.length }}</p>
            <p class="text-xs text-zinc-500">{{ formatBytes(commandsTotal) }} · gateway {{ formatBytes(snapshot.gateway.memoryBytes) }}, {{ cpu(snapshot.gateway.cpuPercent) }}</p>
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="text-sm font-semibold text-zinc-300">Por</h2>
            <button
              v-for="item in GROUPS"
              :key="item.value"
              class="rounded-full px-3 py-1 text-xs ring-1"
              :class="group === item.value ? 'bg-zinc-200 text-zinc-900 ring-zinc-200' : 'text-zinc-300 ring-zinc-700'"
              :aria-pressed="group === item.value"
              @click="group = item.value"
            >
              {{ item.label }}
            </button>
          </div>
          <p v-if="totals.length === 0" class="text-sm text-zinc-500">Nenhum comando de agente rodando agora.</p>
          <table v-else class="w-full text-sm" data-test="totals">
            <thead class="text-left text-xs text-zinc-500">
              <tr>
                <th class="py-1 font-normal">{{ GROUPS.find((item) => item.value === group)?.label }}</th>
                <th class="py-1 text-right font-normal">Comandos</th>
                <th class="py-1 text-right font-normal">CPU</th>
                <th class="py-1 text-right font-normal">Memória</th>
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
          <h2 class="text-sm font-semibold text-zinc-300">Comandos</h2>
          <div class="overflow-x-auto">
            <table class="w-full min-w-[720px] text-sm" data-test="commands">
              <thead class="text-left text-xs text-zinc-500">
                <tr>
                  <th class="py-1 font-normal">Comando</th>
                  <th class="py-1 font-normal">Pessoa</th>
                  <th class="py-1 font-normal">Projeto</th>
                  <th class="py-1 font-normal">Agente</th>
                  <th class="py-1 text-right font-normal">CPU</th>
                  <th class="py-1 text-right font-normal">Memória</th>
                  <th class="py-1 text-right font-normal">Há</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in snapshot.commands" :key="item.id" class="border-t border-zinc-800 align-top">
                  <td class="max-w-[340px] py-1.5 pr-2">
                    <code class="block truncate text-xs text-zinc-200" :title="item.command">{{ item.command }}</code>
                    <span class="text-xs text-zinc-500">
                      {{ item.kind === 'background' ? 'segundo plano' : 'run_bash' }} · {{ item.processes }} {{ item.processes === 1 ? 'processo' : 'processos' }}
                      <template v-if="item.source === 'tree'">· aproximado</template>
                    </span>
                  </td>
                  <td class="py-1.5 pr-2 text-zinc-300">{{ item.user ?? '—' }}</td>
                  <td class="py-1.5 pr-2 text-zinc-300">{{ item.projectName ?? item.projectId ?? '—' }}</td>
                  <td class="py-1.5 pr-2 text-zinc-300">{{ item.agentName ?? item.agentId ?? '—' }}</td>
                  <td class="py-1.5 text-right tabular-nums">{{ cpu(item.cpuPercent) }}</td>
                  <td class="py-1.5 text-right tabular-nums">{{ formatBytes(item.memoryBytes) }}</td>
                  <td class="py-1.5 text-right tabular-nums text-zinc-400">{{ since(item.startedAt) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <h2 class="text-sm font-semibold text-zinc-300">Fora dos comandos</h2>
          <p class="text-xs text-zinc-500">Os maiores da máquina que não são de comando de agente em curso. "Gateway" é filho do próprio servidor (MCP, navegador ao vivo).</p>
          <table class="w-full text-sm" data-test="others">
            <thead class="text-left text-xs text-zinc-500">
              <tr>
                <th class="py-1 font-normal">Processo</th>
                <th class="py-1 text-right font-normal">PID</th>
                <th class="py-1 text-right font-normal">CPU</th>
                <th class="py-1 text-right font-normal">Memória</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in snapshot.others" :key="item.pid" class="border-t border-zinc-800">
                <td class="py-1.5">
                  {{ item.name }}
                  <span v-if="item.gateway" class="ml-1 rounded-full border border-sky-500/40 bg-sky-500/10 px-2 text-xs text-sky-300">gateway</span>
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
