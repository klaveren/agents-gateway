<script setup lang="ts">
  /**
   * 🔌 O selo do estado de uma opção que liga e desliga (Arquivos .env, Agente de máquina, alcance da API…): âmbar quando
   * LIGADA (é o que abre o cerco, então chama a atenção), cinza quando desligada. O texto vem no slot; `data-test` vai para o `<span>`.
   * Ver "Componentes base" em web/UI-GUIDE.md.
   */
  defineProps<{ on: boolean }>()
</script>

<template>
  <span class="badge" :class="on ? 'badge-warn' : 'badge-neutral'"><slot /></span>
</template>
