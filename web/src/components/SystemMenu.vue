<script setup lang="ts">
  import RailMenu from './RailMenu.vue'
  import { SYSTEM_ITEMS } from './navItems'

  /**
   * O menu do SISTEMA (só admin): Projetos, Usuários, Modelos (Provedores, Fallback), MCPs, Pacotes, Configuração e, por último, os Logs (API, Erros, Catálogo) num botão só, como o da conta.
   * ⚖️ O trilho fica com o que se usa todo dia (conversas, uso, agentes); o que se configura de vez em
   * quando mora aqui. Specs, ADRs e conhecimento moram no menu Docs; as rules e o ambiente, no menu Projeto.
   */
  defineProps<{ placement: 'side' | 'up'; active?: string }>()
</script>

<template>
  <RailMenu title="Sistema" icon="settings" :items="SYSTEM_ITEMS" :placement="placement" :active="active" />
</template>
