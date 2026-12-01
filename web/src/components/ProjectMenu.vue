<script setup lang="ts">
  import { computed } from 'vue'
  import { useAuthStore } from '@/stores/auth'
  import { useProjectsStore } from '@/stores/projects'
  import RailMenu from './RailMenu.vue'
  import { PROJECT_ITEMS, PROJECT_MEMBER_ITEMS } from './navItems'

  /**
   * O menu PROJETO: o que vale para as conversas do projeto em uso — as Configurações (os dados dele, membros, os serviços
   * do ambiente e os `.env`), o Ambiente (o que toda conversa recebe:
   * rules e specs inteiras, com o peso), as Rules (o cadastro, globais e do projeto, com o construtor) e os Agendamentos
   * (o que os agentes rodam sozinhos no projeto, pela próxima execução), as Permissões, as Contas (as credenciais do
   * terminal do projeto) e os Repositórios (onde as conversas abrem). E o Importador: o que um repositório do projeto tem de recurso agêntico, só para ler.
   * Só quem administra o projeto atual vê os itens de cima (o admin do gateway sem papel no projeto não). O MEMBRO vê só o que a API lhe abre do projeto: os MCPs dele, só leitura.
   * ⚖️ Os MCPs são UMA tela só, com o seletor de projeto dentro: quem tem o menu Sistema (o admin do gateway) acha o item lá, e aqui ele não se repete.
   */
  defineProps<{ placement: 'side' | 'up'; active?: string }>()

  const auth = useAuthStore()
  const projects = useProjectsStore()
  const items = computed(() => (projects.manages ? PROJECT_ITEMS : PROJECT_MEMBER_ITEMS).filter((item) => item.key !== 'mcp' || !auth.isAdmin))
</script>

<template>
  <RailMenu title="Projeto" icon="folder" :items="items" :placement="placement" :active="active" />
</template>
