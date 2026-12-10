<script setup lang="ts">
  import { computed } from 'vue'
  import TabBar from './ui/TabBar.vue'

  /** O período das páginas de Logs (API, Erros): os mesmos botões, no mesmo lugar, em todas. */
  const PERIODS = [
    { id: '1', label: '24 h' },
    { id: '7', label: '7 dias' },
    { id: '30', label: '30 dias' },
    { id: '90', label: '90 dias' },
  ]
  const days = defineModel<number>({ required: true })
  const selected = computed({ get: () => String(days.value), set: (id: string) => (days.value = Number(id)) })
</script>

<template>
  <TabBar v-model="selected" :items="PERIODS" variant="segmented" test-prefix="period-" aria-label="Período" class="ml-auto shrink-0" />
</template>
