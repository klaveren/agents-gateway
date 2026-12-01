<script setup lang="ts">
  import { computed } from 'vue'
  import { CONVERSATION_ACTIONS as ACTIONS } from '@/lib/conversationActions'
  import { shortTime } from '@/lib/format'
  import { useProjectsStore } from '@/stores/projects'
  import type { IPersonThread } from '@/stores/messages'
  import ListRow from './list/ListRow.vue'
  import type { IRowAction } from './list/rowActions'

  /**
   * 💬 Uma linha da lista de Mensagens, sobre a mesma ListRow das conversas: deslizar revela Arquivar (ou Desarquivar nas
   * arquivadas); no mouse e no teclado, o menu ⋯ também traz "Marcar como resolvido"/"Reabrir" no pedido.
   */
  const props = defineProps<{
    thread: IPersonThread
    active: boolean
    archived?: boolean
    /** O nome do agente e o provedor do avatar, já resolvidos pela lista. */
    name: string
    provider: string
    /** 🔊 A voz está lendo uma mensagem deste item agora. */
    speaking?: boolean
  }>()
  const emit = defineEmits<{ archive: [key: string]; status: [key: string, status: 'resolved' | 'pending'] }>()

  const projects = useProjectsStore()
  /** 🌐 No app do Mac: "servidor · projeto" (o nome do projeto vem do servidor de origem; os deste, da lista daqui). */
  const serverTag = computed(() => {
    const server = props.thread.server
    if (!server) return undefined
    const project = server.projectName ?? (props.thread.projectId ? (projects.list.find((item) => item.id === props.thread.projectId)?.name ?? props.thread.projectId) : undefined)
    return project ? `${server.name} · ${project}` : server.name
  })

  const archiveLabel = computed(() => (props.archived ? ACTIONS.archive.undo : ACTIONS.archive.label))
  const id = computed(() => props.thread.id)
  const snippet = (text: string) => text.replace(/\s+/g, ' ').slice(0, 140)
  /** O pedido do item já foi dado por resolvido (nada em aberto); sem `open` (origem antiga), vale o `pending`. */
  const resolved = computed(() => (props.thread.open ?? props.thread.pending) === 0)

  // ⚠️ O servidor não tem rota para apagar um fio de mensagens (só arquivar): sem "Apagar" aqui.
  const actions = computed<IRowAction[]>(() => [
    { id: 'archive', label: archiveLabel.value, icon: 'archive', swipe: true, handler: () => emit('archive', id.value) },
    {
      id: 'status',
      label: resolved.value ? 'Reabrir' : 'Marcar como resolvido',
      icon: resolved.value ? 'refresh' : 'check',
      visible: !!props.thread.requestId,
      handler: () => emit('status', id.value, resolved.value ? 'pending' : 'resolved'),
    },
  ])
</script>

<template>
  <ListRow
    :row-id="thread.id"
    :to="`/messages/${thread.id}`"
    :title="thread.title || name"
    :time="shortTime(thread.last.createdAt)"
    :active="active"
    :unread="!!thread.unread"
    :unread-count="thread.unread"
    :avatar-name="name"
    :avatar-provider="provider"
    :highlight="speaking"
    :classification-color="thread.last.level !== 'info' && thread.last.from === 'agent' ? (thread.last.level === 'urgent' ? 'bg-rose-400' : 'bg-amber-400') : undefined"
    :actions="actions"
    data-testid="thread-row"
  >
    <template #title-extra>
      <span v-if="speaking" class="shrink-0 rounded bg-emerald-500/15 px-1.5 text-[10px] font-medium text-emerald-300" title="Lendo em voz alta agora" data-test="thread-speaking">
        🔊 lendo
      </span>
      <span v-if="thread.origin" class="shrink-0 rounded bg-sky-500/15 px-1.5 text-[10px] font-medium text-sky-300" :title="thread.origin.url" data-test="thread-origin">
        {{ thread.origin.projectId }} · servidor
      </span>
    </template>
    <template #meta>
      <span v-if="serverTag" class="block truncate text-[10px] text-indigo-300" data-test="thread-server">{{ serverTag }}</span>
    </template>
    <template #preview>
      <template v-if="thread.last.from === 'person'">Você:</template>
      <template v-else>{{ name }}:</template>
      {{ snippet(thread.last.body) }}
    </template>
    <template #trailing>
      <span v-if="thread.pending" class="shrink-0 rounded-full bg-amber-500/20 px-1.5 text-[10px] font-semibold text-amber-300" data-test="thread-pending">
        {{ thread.pending }} {{ thread.pending === 1 ? 'pendente' : 'pendentes' }}
      </span>
    </template>
  </ListRow>
</template>
