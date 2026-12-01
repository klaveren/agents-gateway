<script setup lang="ts">
  import { usePopover } from '@/lib/popover'
  import Icon from '../Icon.vue'

  /**
   * ⋯ O menu de três pontos da lista, ao lado da busca (o `actions` do ListPane): o botão e o painel, no mesmo desenho em
   * toda lista. Os itens vêm no `default`, que recebe `pick(ação)` (fecha o menu e roda).
   */
  defineProps<{
    /** O cabeçalho do painel ("Conversas", "Mensagens"…). */
    heading: string
    /** Um modo diferente do padrão está ligado (arquivadas, de todos): o botão fica em destaque. */
    active?: boolean
    testid?: string
  }>()

  const { open, root } = usePopover()
  function pick(action: () => unknown): void {
    open.value = false
    void action()
  }
</script>

<template>
  <div ref="root" class="relative shrink-0">
    <button
      type="button"
      class="relative grid h-9 w-9 place-items-center rounded-full hover:bg-zinc-800"
      :class="open || active ? 'bg-zinc-800 text-emerald-400' : 'text-zinc-400'"
      title="Mais opções"
      aria-label="Mais opções"
      aria-haspopup="menu"
      :aria-expanded="open"
      :data-testid="testid ?? 'list-menu'"
      @click="open = !open"
    >
      <Icon name="more" class="h-5 w-5" />
    </button>
    <div v-if="open" role="menu" class="absolute top-full right-0 z-50 mt-1 w-64 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900 text-sm shadow-xl shadow-black/40">
      <div class="border-b border-zinc-800 px-3 py-2 text-xs font-medium text-zinc-500">{{ heading }}</div>
      <slot :pick="pick" />
    </div>
  </div>
</template>
