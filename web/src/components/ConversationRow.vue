<script setup lang="ts">
  import { computed, nextTick, ref } from 'vue'
  import { CLASSIFICATION_COLOR, CLASSIFICATION_LABEL, shortTime } from '@/lib/format'
  import { calledFromLabel, calledFromOf } from '@/lib/calledFrom'
  import { gatewayNotice } from '@/lib/notice'
  import { CONVERSATION_ACTIONS as ACTIONS, cancelTimers as cancelConversationTimers } from '@/lib/conversationActions'
  import type { IConversation } from '@/lib/types'
  import { useAgentsStore } from '@/stores/agents'
  import { useConversationsStore, type IConversationActivity } from '@/stores/conversations'
  import { useProjectsStore } from '@/stores/projects'
  import ConfirmDialog from './ConfirmDialog.vue'
  import Icon from './Icon.vue'
  import ListRow from './list/ListRow.vue'
  import type { IRowAction, IRowActionContext } from './list/rowActions'

  const props = defineProps<{
    conversation: IConversation
    active: boolean
    unread: boolean
    running?: boolean
    /** O que roda em segundo plano nela (vigias, processos, outros agentes): os selos que dizem que ela não está parada. */
    activity?: IConversationActivity
    showOwner: boolean
    archived?: boolean
  }>()

  /** Os selos do segundo plano, com o que cada um quer dizer (o `title`). */
  const badges = computed(() => {
    const found = props.activity
    if (!found) return []
    const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
    return [
      found.agents
        ? { key: 'agents', icon: 'agents' as const, count: found.agents, title: `${plural(found.agents, 'agente trabalhando', 'agentes trabalhando')} num pedido desta conversa` }
        : undefined,
      found.processes
        ? { key: 'processes', icon: 'bolt' as const, count: found.processes, title: `${plural(found.processes, 'processo rodando', 'processos rodando')} em segundo plano` }
        : undefined,
      found.plans
        ? {
            key: 'plans',
            icon: 'doc' as const,
            count: `${found.plans.waiting}/${found.plans.total}`,
            title: `${plural(found.plans.waiting, 'plano esperando', 'planos esperando')} a sua aprovação, de ${found.plans.total}`,
            tone: 'text-amber-300',
          }
        : undefined,
      found.board
        ? {
            key: 'board',
            icon: 'list' as const,
            count: `${found.board.done}/${found.board.total}`,
            title: `Quadro: ${found.board.done} de ${found.board.total} ${found.board.total === 1 ? 'item entregue' : 'itens entregues'}`,
          }
        : undefined,
      found.watches
        ? {
            key: 'watches',
            icon: 'clock' as const,
            count: found.watches,
            title: `${plural(found.watches, 'vigia armada', 'vigias armadas')}: o gateway confere e acorda a conversa`,
          }
        : undefined,
    ].filter((badge) => !!badge)
  })

  const agents = useAgentsStore()
  const projects = useProjectsStore()
  const conversations = useConversationsStore()
  const agentName = computed(() => agents.byId.get(props.conversation.agentId)?.name ?? props.conversation.agentId)
  /** 🌉 A conversa aberta por um agente de outro projeto: a etiqueta "chamada por … (projeto …)". */
  const calledBy = computed(() => {
    const called = calledFromOf(props.conversation.metadata)
    return called ? calledFromLabel(called, agents.byId.get(called.agentId)?.name, projects.list.find((project) => project.id === called.projectId)?.name) : undefined
  })
  const owner = computed(() => props.conversation.metadata?.owner?.email ?? props.conversation.metadata?.owner?.id)
  const archiveLabel = computed(() => (props.archived ? ACTIONS.archive.undo : ACTIONS.archive.label))

  /** As ações da linha: o gesto (arquivar, apagar) e o menu ⋯ (essas e mais). */
  const actions = computed<IRowAction[]>(() => [
    { id: 'archive', label: archiveLabel.value, icon: 'archive', swipe: true, handler: archive },
    { id: 'rename', label: ACTIONS.rename.label, icon: ACTIONS.rename.icon, handler: startRename },
    { id: 'copy-id', label: copied.value ? ACTIONS.copyId.done : ACTIONS.copyId.label, icon: 'copy', keepOpen: true, handler: copyId },
    { id: 'cancel-timers', label: ACTIONS.cancelTimers.label, icon: 'clock', visible: !!props.activity?.watches, keepOpen: true, handler: cancelTimers },
    { id: 'delete', label: ACTIONS.remove.label, icon: 'trash', tone: 'danger', swipe: true, handler: askDelete },
  ])

  /** A última fala: a do agente, se respondeu; senão, a pergunta que ficou sem resposta. */
  const preview = computed(() => {
    const last = props.conversation.preview
    if (!last) return 'Sem mensagens ainda'
    if (plain(last.text)) return plain(last.text)
    // O turno que o gateway abriu (uma vigia que disparou) e ainda não teve resposta: não foi "Você" quem falou.
    const notice = gatewayNotice(last.request)
    return notice ? `Gateway: ${notice.what}` : `Você: ${plain(last.request)}`
  })

  /** A prévia é uma linha de texto: a marcação do markdown (cercas, asteriscos) só atrapalha ali. */
  function plain(text: string): string {
    return text
      .replace(/```\w*/g, ' ')
      .replace(/[*_`#>]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  const row = ref<InstanceType<typeof ListRow>>()
  const confirming = ref(false)
  const deleting = ref(false)
  const deleteError = ref<string>()

  // ── Ações ────────────────────────────────────────────────────────────────────────────────────────

  /** Otimista: a linha some na hora; se o servidor recusar, a store devolve e a lista mostra o erro. */
  async function archive(): Promise<void> {
    try {
      await conversations.archive(props.conversation.id, !props.archived)
    } catch {
      // A store já desfez e guardou a mensagem.
      row.value?.reset()
    }
  }

  /** ✏️ RENOMEAR na própria linha: o título vira campo; Enter ou sair grava, Esc desiste. */
  const renaming = ref(false)
  const renameDraft = ref('')
  const renameError = ref<string>()
  const renameInput = ref<HTMLInputElement>()
  async function startRename(): Promise<void> {
    renameDraft.value = props.conversation.title ?? ''
    renameError.value = undefined
    renaming.value = true
    await nextTick()
    renameInput.value?.select()
  }
  async function saveTitle(): Promise<void> {
    if (!renaming.value) return
    renaming.value = false
    const title = renameDraft.value.trim()
    if (!title || title === props.conversation.title) return
    try {
      await conversations.rename(props.conversation.id, title)
    } catch (failure) {
      renameError.value = failure instanceof Error ? failure.message : 'Não foi possível renomear.'
    }
  }

  /** Copiado: o rótulo confirma por um instante, e o menu fecha. */
  const copied = ref(false)
  async function copyId({ close }: IRowActionContext): Promise<void> {
    try {
      await navigator.clipboard.writeText(props.conversation.id)
      copied.value = true
      setTimeout(() => {
        copied.value = false
        close()
      }, 900)
    } catch {
      close()
    }
  }

  /** ⏰ Os despertadores (`wake_me`) armados nesta conversa: cancelados de uma vez. As vigias de comando ficam. */
  const timerError = ref<string>()
  async function cancelTimers({ close }: IRowActionContext): Promise<void> {
    timerError.value = undefined
    try {
      await cancelConversationTimers(props.conversation.id)
      close()
      void conversations.refreshActivity()
    } catch (error) {
      timerError.value = error instanceof Error ? error.message : String(error)
    }
  }

  function askDelete(): void {
    confirming.value = true
  }

  function cancelDelete(): void {
    confirming.value = false
    deleteError.value = undefined
    row.value?.setOpen(false)
  }

  async function remove(): Promise<void> {
    deleting.value = true
    deleteError.value = undefined
    try {
      await conversations.remove(props.conversation.id)
      confirming.value = false
    } catch (error) {
      deleteError.value = error instanceof Error ? error.message : String(error)
    } finally {
      deleting.value = false
    }
  }
</script>

<template>
  <ListRow
    ref="row"
    :row-id="conversation.id"
    :to="`/c/${conversation.id}`"
    :title="conversation.title || 'Conversa sem título'"
    :time="shortTime(conversation.preview?.at ?? conversation.updatedAt)"
    :active="active"
    :unread="unread"
    :running="running"
    :avatar-name="agentName"
    :avatar-provider="conversation.provider"
    :classification-color="conversation.classification ? CLASSIFICATION_COLOR[conversation.classification] : undefined"
    :classification-label="conversation.classification ? CLASSIFICATION_LABEL[conversation.classification] : undefined"
    :actions="actions"
    :menu-error="timerError"
    data-testid="conversation-row"
  >
    <template v-if="renaming" #title>
      <input
        ref="renameInput"
        v-model="renameDraft"
        class="input h-6 min-w-0 flex-1 py-0 text-sm font-medium"
        maxlength="120"
        aria-label="Título da conversa"
        data-test="row-title-input"
        @click.prevent.stop
        @keydown.enter.prevent="saveTitle"
        @keydown.esc.prevent="renaming = false"
        @blur="saveTitle"
      />
    </template>
    <template #meta>
      <div v-if="renameError" class="truncate text-xs text-rose-300" data-test="row-title-error">{{ renameError }}</div>
      <span v-if="calledBy" class="badge badge-info mb-0.5 max-w-full truncate" data-test="row-called-from">
        {{ calledBy }}
      </span>
    </template>
    <template #preview>
      <span class="text-zinc-500">
        {{ agentName }}
        <template v-if="showOwner && owner">· {{ owner }}</template>
        :
      </span>
      {{ preview }}
    </template>
    <!-- O que está rodando (vigias, despertadores, processos): numa linha própria, para a prévia não ser cortada. -->
    <template v-if="badges.length" #badges>
      <span class="contents" data-test="row-activity">
        <span
          v-for="badge in badges"
          :key="badge.key"
          class="flex items-center gap-0.5 text-[11px]"
          :class="'tone' in badge && badge.tone ? badge.tone : 'text-sky-300'"
          :title="badge.title"
          :data-activity="badge.key"
        >
          <Icon :name="badge.icon" class="h-3.5 w-3.5" />
          <span v-if="typeof badge.count === 'string' || badge.count > 1">{{ badge.count }}</span>
        </span>
      </span>
    </template>
    <template #after>
      <ConfirmDialog
        :open="confirming"
        :title="ACTIONS.remove.confirmTitle"
        :message="deleteError ?? ACTIONS.remove.confirmMessage"
        :action="ACTIONS.remove.label"
        :busy-label="ACTIONS.remove.busy"
        :busy="deleting"
        @confirm="remove"
        @cancel="cancelDelete"
      />
    </template>
  </ListRow>
</template>
