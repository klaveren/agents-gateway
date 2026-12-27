<script setup lang="ts">
  import { computed, ref } from 'vue'
  import type { IConversation, ITodoItem, IWatchItem } from '@/lib/types'
  import { useAgentsStore } from '@/stores/agents'
  import { useConversationsStore } from '@/stores/conversations'
  import DelegationsPanel from './DelegationsPanel.vue'
  import Icon from './Icon.vue'
  import TodoPanel from './TodoPanel.vue'
  import WatchesPanel from './WatchesPanel.vue'

  /**
   * 🧰 A BARRA DA CONVERSA: delegações, vigias, tarefas e o modelo (com repositório e branch) numa linha só, no alto. Clicar numa abre o detalhe embaixo dela;
   * clicar de novo fecha; só uma fica aberta.
   * ⚖️ Antes eram quatro faixas (duas em cima, tarefas e modelo embaixo; as tarefas abertas enquanto houvesse alguma por fazer): no
   * celular comiam boa parte da conversa. Por isso tudo começa FECHADO, e o ponto aceso diz onde há algo andando.
   * São botões que abrem e fecham (`aria-expanded`), não guias: nenhuma aberta é o normal, e o `TabBar` sempre tem uma.
   */
  const props = defineProps<{
    children: IConversation[]
    watches: IWatchItem[]
    todos: ITodoItem[]
    stopWatch: (watchId: string) => Promise<boolean>
    showCost: boolean
    tunable?: boolean
  }>()
  const agents = useAgentsStore()
  const conversations = useConversationsStore()

  type TSection = 'delegations' | 'watches' | 'todos' | 'model'
  const chosen = ref<TSection>()
  const working = computed(() => props.children.filter((child) => conversations.running.has(child.id)))
  const current = computed(() => props.todos.find((item) => item.status === 'in_progress'))
  const next = computed(() => [...props.watches].sort((a, b) => new Date(a.deadlineAt).getTime() - new Date(b.deadlineAt).getTime())[0])

  const sections = computed(() =>
    [
      {
        id: 'delegations' as const,
        label: 'Delegações',
        icon: 'agents' as const,
        shown: props.children.length > 0,
        count: `${props.children.length - working.value.length}/${props.children.length}`,
        active: working.value.length > 0,
      },
      { id: 'watches' as const, label: 'Vigias', icon: 'clock' as const, shown: props.watches.length > 0, count: String(props.watches.length), active: false },
      {
        id: 'todos' as const,
        label: 'Tarefas',
        icon: 'list' as const,
        shown: props.todos.length > 0,
        count: `${props.todos.filter((item) => item.status === 'done' || item.status === 'cancelled').length}/${props.todos.length}`,
        active: !!current.value,
      },
      { id: 'model' as const, label: 'Modelo', icon: 'bolt' as const, shown: !!props.tunable, count: '', active: false },
    ].filter((section) => section.shown),
  )
  // A seção aberta que esvaziou (a última vigia acabou) fecha sozinha.
  const open = computed(() => (sections.value.some((section) => section.id === chosen.value) ? chosen.value : undefined))
  /** O que está acontecendo agora, no espaço que sobra (só na tela larga): a tarefa, quem trabalha ou a próxima a acordar. */
  const now = computed(() => {
    if (current.value) return current.value.title
    if (working.value.length) return `${working.value.map((child) => agents.byId.get(child.agentId)?.name ?? child.agentId).join(', ')} trabalhando`
    return next.value?.label
  })
</script>

<template>
  <div v-if="sections.length" class="border-b border-zinc-800/80 bg-zinc-900/40 text-sm" data-test="conversation-bar">
    <div class="flex items-center gap-1 px-2 py-1">
      <div class="no-scrollbar flex min-w-0 shrink-0 overflow-x-auto max-lg:shrink lg:gap-1">
        <button
          v-for="section in sections"
          :key="section.id"
          type="button"
          class="flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs lg:gap-1.5 lg:px-2 whitespace-nowrap"
          :class="open === section.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'"
          :aria-expanded="open === section.id"
          :data-test="`${section.id}-toggle`"
          @click="chosen = open === section.id ? undefined : section.id"
        >
          <!-- No celular só o título (com os ícones, a quarta não cabe em 360 px); o ponto vai sobre o ícone ou, sem ele, ao lado. -->
          <span class="relative shrink-0" :class="{ 'max-sm:hidden': !section.active }">
            <Icon :name="section.icon" class="h-4 w-4 max-sm:hidden" />
            <span
              v-if="section.active"
              class="absolute -top-0.5 -right-0.5 max-sm:static max-sm:block h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400"
              title="Em andamento"
              data-test="section-active"
            />
          </span>
          {{ section.label }}
          <span v-if="section.count" class="text-zinc-500">{{ section.count }}</span>
        </button>
      </div>
      <span v-if="!open && now" class="ml-2 min-w-0 flex-1 truncate text-right text-xs text-zinc-500 max-lg:hidden" data-test="conversation-now">{{ now }}</span>
    </div>
    <div :class="{ 'border-t border-zinc-800/60 px-4 py-2': open }">
      <DelegationsPanel v-if="children.length" :items="children" :show-cost="showCost" :open="open === 'delegations'" />
      <WatchesPanel v-if="watches.length" :items="watches" :stop="stopWatch" :open="open === 'watches'" />
      <TodoPanel :items="todos" :open="open === 'todos'" />
      <!-- `v-show`: o aviso da troca ("agora em X") não se perde ao fechar. -->
      <div v-if="tunable" v-show="open === 'model'"><slot name="model" /></div>
    </div>
  </div>
</template>
