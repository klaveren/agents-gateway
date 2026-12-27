<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { tokens, usd } from '@/lib/format'
  import type { IConversation } from '@/lib/types'
  import { useAgentsStore } from '@/stores/agents'
  import { useConversationsStore } from '@/stores/conversations'

  /**
   * As conversas que esta abriu por delegação, uma por agente, com o link para a conversa filha. É o detalhe da guia
   * "Delegações" da `ConversationBar`; fechado (`open` falso) segue montado, para saber quem foi contactado por último.
   *
   * ⚖️ A ordem é a da ÚLTIMA INTERAÇÃO, como na caixa de entrada: a filha contactada sobe na hora em que o turno dela
   * começa, sem esperar acabar (o `updatedAt` dela só chega quando a lista é relida).
   */
  const props = defineProps<{ items: IConversation[]; showCost: boolean; open: boolean }>()
  const agents = useAgentsStore()
  const conversations = useConversationsStore()

  const isRunning = (child: IConversation) => conversations.running.has(child.id)
  const contacted = ref(new Map<string, string>())
  watch(
    () => props.items.filter(isRunning).map((child) => child.id),
    (ids, before = []) => {
      const started = ids.filter((id) => !before.includes(id))
      if (!started.length) return
      const at = new Date().toISOString()
      contacted.value = new Map([...contacted.value, ...started.map((id) => [id, at] as const)])
    },
    { immediate: true },
  )
  const lastContact = (child: IConversation) => {
    const at = contacted.value.get(child.id)
    return at && at > (child.updatedAt ?? '') ? at : (child.updatedAt ?? '')
  }
  const ordered = computed(() => [...props.items].sort((a, b) => lastContact(b).localeCompare(lastContact(a))))
  const working = computed(() => ordered.value.filter(isRunning))
  const done = computed(() => props.items.length - working.value.length)
  const total = computed(() => props.items.reduce((sum, child) => sum + (child.usage.totalTokens ?? 0), 0))
  const cost = computed(() => (props.items.some((child) => child.costUsd !== undefined) ? props.items.reduce((sum, child) => sum + (child.costUsd ?? 0), 0) : undefined))
  const nameOf = (child: IConversation) => agents.byId.get(child.agentId)?.name ?? child.agentId
</script>

<template>
  <div v-if="open" data-test="delegations">
    <p class="mb-1.5 text-xs text-zinc-500" data-test="delegations-summary">
      {{ done }} de {{ items.length }}{{ working.length ? '' : ' · concluídas' }} · {{ tokens(total) }} tokens
      <template v-if="showCost && cost !== undefined">· {{ usd(cost) }}</template>
    </p>
    <ol class="flex max-h-60 flex-col gap-1 overflow-y-auto">
      <li v-for="child in ordered" :key="child.id">
        <RouterLink :to="`/c/${child.id}`" class="flex items-center gap-2 rounded-md py-0.5 hover:bg-zinc-800/60" :data-child="child.id">
          <span
            class="grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border text-[9px] leading-none"
            :class="isRunning(child) ? 'animate-pulse border-sky-400 bg-sky-400/20' : 'border-success-500 bg-success-500 text-zinc-950'"
            aria-hidden="true"
          >
            {{ isRunning(child) ? '' : '✓' }}
          </span>
          <span class="shrink-0 text-[13px] font-medium" :class="isRunning(child) ? 'text-sky-200' : 'text-zinc-200'">{{ nameOf(child) }}</span>
          <span class="min-w-0 flex-1 truncate text-xs text-zinc-500">{{ child.title }}</span>
          <span class="shrink-0 text-xs text-zinc-500">{{ tokens(child.usage.totalTokens ?? 0) }}</span>
        </RouterLink>
      </li>
    </ol>
  </div>
</template>
