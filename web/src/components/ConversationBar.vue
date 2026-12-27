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
   * computador. Estreita, some o nome das seções. Quem usa a barra manda só os painéis em uso; todos ficam no menu "⋯".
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
  /**
   * O que está acontecendo agora: a tarefa em andamento ou quem trabalha. ⚖️ Uma linha própria, de ponta a ponta, embaixo da
   * barra; clicar abre a seção dela. Antes: solto entre os botões, o texto não se explicava; como etiqueta flutuante, se
   * misturava com o texto da conversa. No celular não aparece: a altura é da conversa, e o badge azul já diz que há algo em
   * andamento.
   */
  const now = computed<{ section: TSection; text: string } | undefined>(() => {
    if (current.value) return { section: 'todos', text: current.value.title }
    if (working.value.length)
      return { section: 'delegations', text: `${working.value.map((child) => agents.byId.get(child.agentId)?.name ?? child.agentId).join(', ')} trabalhando` }
    return undefined
  })

  const toolHint = (item: IBarTool<T>) => `${item.label}${item.alert ? ` — ${item.alert}` : item.count ? `: ${item.count}` : ''}${item.keys ? ` (${item.keys})` : ''}`
</script>

<template>
  <!--
    `z-20`: o menu "⋯" abre por cima da conversa (o `@container` isola a pilha), mas a barra fica ABAIXO da navegação (`z-30`).
    ⚠️ Com o mesmo `z-30`, a barra cobria a lista de projetos: no empate ganha quem vem depois na página.
  -->
  <div v-if="sections.length || tools?.length || $slots.menu" class="@container relative z-20 border-b border-zinc-800/80 bg-zinc-900/40 text-sm" data-test="conversation-bar">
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
        <div v-if="tools?.length" class="ml-auto flex shrink-0 items-center">
          <button
            v-for="item in tools"
            :key="item.id"
            type="button"
            class="flex min-h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 text-xs @3xl:gap-1.5 @3xl:px-2"
            :class="tool === item.id ? 'bg-zinc-800 text-emerald-300' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'"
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
    <button
      v-if="!open && now"
      type="button"
      class="flex w-full items-center gap-2.5 border-t border-zinc-800/60 px-4 py-2.5 text-left text-xs text-zinc-300 hover:bg-zinc-800/60 max-md:hidden"
      :title="now.text"
      data-test="conversation-now"
      @click="chosen = now.section"
    >
      <span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
      <span class="truncate">{{ now.text }}</span>
    </button>
  </div>
</template>
