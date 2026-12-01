<script setup lang="ts">
  import RailMenu from './RailMenu.vue'
  import { RESOURCE_ITEMS } from './navItems'

  /**
   * O menu RECURSOS (só admin): o que os agentes usam para trabalhar — as skills (carregadas com `use_resource`) e os
   * commands (`/nome` na caixa de mensagem).
   */
  defineProps<{ placement: 'side' | 'up'; active?: string }>()
</script>

<template>
  <RailMenu title="Recursos" icon="bolt" :items="RESOURCE_ITEMS" :placement="placement" :active="active" />
</template>
