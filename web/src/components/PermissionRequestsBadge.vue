<script setup lang="ts">
/** O selo da lista de agentes: quantos pedidos de permissão esperam confirmação (a guia Permissões mostra quais). */
defineProps<{ count?: number }>()
</script>

<template>
  <span v-if="count" class="badge badge-warn" :title="`${count} pedido(s) de permissão esperando confirmação (guia Permissões)`" data-test="permission-requests-badge">
    {{ count }} pedido{{ count > 1 ? 's' : '' }}
  </span>
</template>
