<script setup lang="ts">
  import RailMenu from './RailMenu.vue'
  import { DOC_ITEMS } from './navItems'

  /**
   * O menu DOCS (só admin): o que os agentes consultam — as specs, as ADRs e o conhecimento (no índice, lidos com
   * `read_doc`). ⚖️ As rules moram no menu Projeto, junto do Ambiente.
   */
  defineProps<{ placement: 'side' | 'up'; active?: string }>()
</script>

<template>
  <RailMenu title="Docs" icon="doc" :items="DOC_ITEMS" :placement="placement" :active="active" />
</template>
