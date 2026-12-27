<script setup lang="ts">
  import type { ITodoItem } from '@/lib/types'

  /** A lista de tarefas que o agente mantém na conversa (`update_todos`): o detalhe da guia "Tarefas" da `ConversationBar`. */
  defineProps<{ items: ITodoItem[]; open: boolean }>()
</script>

<template>
  <div v-if="open" data-test="todos">
    <ol class="flex max-h-60 flex-col gap-1 overflow-y-auto">
      <li v-for="(item, index) in items" :key="index" class="flex items-start gap-2">
        <span
          class="mt-[3px] grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border text-[9px] leading-none"
          :class="{
            'border-zinc-600': item.status === 'pending',
            'border-emerald-400 bg-emerald-400/20': item.status === 'in_progress',
            'border-success-500 bg-success-500 text-zinc-950': item.status === 'done',
            'border-zinc-700 text-zinc-600': item.status === 'cancelled',
          }"
          aria-hidden="true"
        >
          {{ item.status === 'done' ? '✓' : item.status === 'cancelled' ? '–' : '' }}
        </span>
        <span
          class="min-w-0 flex-1 text-[13px] leading-snug"
          :class="{
            'text-zinc-300': item.status === 'pending',
            'font-medium text-emerald-200': item.status === 'in_progress',
            'text-zinc-500 line-through': item.status === 'done' || item.status === 'cancelled',
          }"
        >
          {{ item.title }}
        </span>
      </li>
    </ol>
  </div>
</template>
