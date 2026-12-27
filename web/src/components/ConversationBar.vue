<script setup lang="ts" generic="T extends string">
  import { computed, ref } from 'vue'
  import type { IConversation, ITodoItem, IWatchItem } from '@/lib/types'
  import { useAgentsStore } from '@/stores/agents'
  import { useConversationsStore } from '@/stores/conversations'
  import DelegationsPanel from './DelegationsPanel.vue'
  import Icon from './Icon.vue'
  import TodoPanel from './TodoPanel.vue'
  import WatchesPanel from './WatchesPanel.vue'

  /** Um painel da coluna ao lado: `count` no badge, `live` (algo rodando) e `alert` (espera a pessoa) acendem o ponto. */
  export interface IBarTool<T extends string = string> {
    id: T
    label: string
    icon: InstanceType<typeof Icon>['$props']['name']
    keys?: string
    count?: number
    live?: boolean
    alert?: string
  }

  /**
   * 🧰 A BARRA DA CONVERSA: delegações, vigias, tarefas e o modelo (com repositório e branch) numa linha só, no alto. Clicar numa abre o detalhe embaixo dela;
   * clicar de novo fecha; só uma fica aberta.
   * ⚖️ Antes eram quatro faixas (duas em cima, tarefas e modelo embaixo; as tarefas abertas enquanto houvesse alguma por fazer): no
   * celular comiam boa parte da conversa. Por isso tudo começa FECHADO, e o badge azul diz onde há algo andando.
   * No celular, só ícone e badge (é o que faz as quatro caberem): o nome aparece na seção aberta e no `aria-label`.
   * À direita, os PAINÉIS da coluna ao lado (`tools`: Board, Arquivos, Navegador…) e o menu "⋯" (slot `menu`): no cabeçalho fica
   * só o título e o contexto. A medida é a da BARRA (`@container`), não a da janela: com a coluna aberta ela estreita também no
   * computador. Estreita, some o nome das seções e o painel sem novidade, que continua no menu "⋯".
   * São botões que abrem e fecham (`aria-expanded`), não guias: nenhuma aberta é o normal, e o `TabBar` sempre tem uma.
   */
  const props = defineProps<{
    children: IConversation[]
    watches: IWatchItem[]
    todos: ITodoItem[]
    stopWatch: (watchId: string) => Promise<boolean>
    showCost: boolean
    tunable?: boolean
    tools?: readonly IBarTool<T>[]
    tool?: T
  }>()
  const emit = defineEmits<{ tool: [T] }>()
  defineSlots<{ model?: () => unknown; menu?: () => unknown }>()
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
    ]
      .filter((section) => section.shown)
      .map((section) => ({ ...section, hint: section.count ? `${section.label}: ${section.count.replace('/', ' de ')}` : section.label })),
  )
  // A seção aberta que esvaziou (a última vigia acabou) fecha sozinha.
  const open = computed(() => (sections.value.some((section) => section.id === chosen.value) ? chosen.value : undefined))
  /** O que está acontecendo agora, no espaço que sobra (só na tela larga): a tarefa, quem trabalha ou a próxima a acordar. */
  const now = computed(() => {
    if (current.value) return current.value.title
    if (working.value.length) return `${working.value.map((child) => agents.byId.get(child.agentId)?.name ?? child.agentId).join(', ')} trabalhando`
    return next.value?.label
  })

  const toolHint = (item: IBarTool<T>) => `${item.label}${item.alert ? ` — ${item.alert}` : item.count ? `: ${item.count}` : ''}${item.keys ? ` (${item.keys})` : ''}`
</script>

<template>
  <!-- `z-30`: o menu "⋯" abre por cima da conversa (o `@container` isola a pilha). -->
  <div v-if="sections.length || tools?.length || $slots.menu" class="@container relative z-30 border-b border-zinc-800/80 bg-zinc-900/40 text-sm" data-test="conversation-bar">
    <div class="flex items-center gap-1 px-2 py-1">
      <div class="no-scrollbar flex min-w-0 flex-1 items-center overflow-x-auto @3xl:gap-1">
        <button
          v-for="section in sections"
          :key="section.id"
          type="button"
          class="flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs whitespace-nowrap @3xl:gap-1.5 @3xl:px-2"
          :class="open === section.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'"
          :aria-expanded="open === section.id"
          :aria-label="section.hint"
          :title="section.hint"
          :data-test="`${section.id}-toggle`"
          @click="chosen = open === section.id ? undefined : section.id"
        >
          <Icon :name="section.icon" class="h-4 w-4 shrink-0" />
          <span :class="{ '@max-3xl:hidden': open !== section.id }">{{ section.label }}</span>
          <span
            v-if="section.count"
            class="badge-count"
            :class="section.active ? 'bg-sky-500/20 text-sky-200' : open === section.id ? 'bg-zinc-700 text-zinc-300' : ''"
            :data-test="section.active ? 'section-active' : undefined"
          >
            {{ section.count }}
          </span>
        </button>
        <span v-if="!open && now" class="mx-2 min-w-0 flex-1 truncate text-right text-xs text-zinc-500 @max-3xl:hidden" data-test="conversation-now">{{ now }}</span>
        <div v-if="tools?.length" class="ml-auto flex shrink-0 items-center">
          <button
            v-for="item in tools"
            :key="item.id"
            type="button"
            class="flex min-h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 text-xs @3xl:gap-1.5 @3xl:px-2"
            :class="[
              tool === item.id ? 'bg-zinc-800 text-emerald-300' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
              { '@max-3xl:hidden': !item.count && !item.live && !item.alert && tool !== item.id },
            ]"
            :aria-pressed="tool === item.id"
            :aria-label="toolHint(item)"
            :title="toolHint(item)"
            :data-test="`tool-${item.id}`"
            @click="emit('tool', item.id)"
          >
            <Icon :name="item.icon" class="h-4 w-4 shrink-0" />
            <span v-if="item.count" class="badge-count bg-emerald-500/20 text-emerald-300">{{ item.count }}</span>
            <span v-if="item.alert" class="h-1.5 w-1.5 rounded-full bg-amber-400" data-test="tool-alert" />
            <span v-else-if="item.live" class="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" data-test="tool-live" />
          </button>
        </div>
      </div>
      <slot name="menu" />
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
