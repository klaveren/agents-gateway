<script setup lang="ts">
/** O selo da lista: quantos problemas da importação o artefato tem (o detalhe mostra quais). */
defineProps<{ count?: number }>()
</script>

<template>
  <span v-if="count" class="badge badge-warn" :title="`${count} problema(s) da importação`" data-test="import-issues-badge">{{ count }} problema{{ count > 1 ? 's' : '' }} da importação</span>
</template>
