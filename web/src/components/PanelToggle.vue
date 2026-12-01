<script setup lang="ts">
  import Icon from './Icon.vue'
  import IconButton from './ui/IconButton.vue'

  /** O ícone do Board da conversa no cabeçalho, com o selo dos itens em aberto (some quando não há). */
  defineProps<{ count?: number; active?: boolean }>()
</script>

<template>
  <IconButton class="relative rounded-full hover:bg-zinc-800" :class="active ? 'text-emerald-400' : 'text-zinc-400'" label="Board da conversa" data-test="panel-toggle">
    <Icon name="panel" class="h-5 w-5" />
    <span v-if="count && count > 0" data-test="panel-badge" class="badge-count absolute -top-0.5 -right-0.5 bg-emerald-500/20 text-emerald-300">
      {{ count }}
    </span>
  </IconButton>
</template>
