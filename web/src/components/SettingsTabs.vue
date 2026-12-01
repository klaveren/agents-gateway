<script setup lang="ts">
  import TabBar from './ui/TabBar.vue'

  /** As guias da Configuração do sistema. Mesmo desenho das guias do agente. */
  export type TSettingsTab = 'general' | 'models' | 'limits' | 'machine' | 'notices' | 'deployment'

  defineProps<{ items: ReadonlyArray<{ id: TSettingsTab; label: string }> }>()
  const tab = defineModel<TSettingsTab>({ required: true })
</script>

<template>
  <TabBar v-model="tab" :items="items" test-prefix="settings-tab-" />
</template>
