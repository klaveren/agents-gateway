<script setup lang="ts">
import { computed } from 'vue'
import { BUILD_KINDS, type TBuildKind } from '@/lib/builder'
import { lite } from '@/lib/edition'
import TabBar from './ui/TabBar.vue'

/** As guias de Rules, Specs, ADRs, Skills e Commands: a lista (o cadastro), o construtor e o protocolo (links, no desenho do `TabBar`). */
const props = defineProps<{ kind: TBuildKind; active: 'list' | 'build' | 'protocol' }>()

const TABS = [
  { id: 'list', label: 'Lista', path: '' },
  { id: 'build', label: 'Construir', path: '/build' },
  { id: 'protocol', label: 'Protocolo', path: '/protocol' },
] as const
const items = computed(() => TABS.map((tab) => ({ id: tab.id, label: tab.label, to: `${BUILD_KINDS[props.kind].base}${tab.path}` })))
</script>

<template>
  <!-- A lite não tem o construtor nem o protocolo: sobrava só "Lista", e a guia some. -->
  <TabBar v-if="!lite" :model-value="active" :items="items" test-prefix="build-tab-" aria-label="Guias" />
</template>
