<script setup lang="ts">
  import ListEmpty from '../list/ListEmpty.vue'
  import ListLoading from '../list/ListLoading.vue'

  /**
   * 📋 A tabela embutida numa tela: caixa com bordas, linhas separadas e UM respiro (`px-3 py-2`) — as filhas do slot
   * recebem o respiro sozinhas. Vazio e carregando saem daqui (`ListEmpty`/`ListLoading`); a tela só diz o texto.
   * Ver "Componentes base" em web/UI-GUIDE.md.
   */
  defineOptions({ inheritAttrs: false })
  defineProps<{ loading?: boolean; empty?: string }>()
</script>

<template>
  <ListLoading v-if="loading" />
  <ListEmpty v-else-if="empty" :text="empty" />
  <ul v-else v-bind="$attrs" class="divide-y divide-zinc-800 overflow-hidden rounded-xl border border-zinc-800 text-sm [&>li]:px-3 [&>li]:py-2">
    <slot />
  </ul>
</template>
