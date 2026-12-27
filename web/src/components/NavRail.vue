<script setup lang="ts">
  import { useMessagesStore } from '@/stores/messages'
  import { computed } from 'vue'
  import { useRoute } from 'vue-router'
  import { useAuthStore } from '@/stores/auth'
  import { useConversationsStore } from '@/stores/conversations'
  import { useProjectsStore } from '@/stores/projects'
  import AccountMenu from './AccountMenu.vue'
  import Icon from './Icon.vue'
  import ProjectSwitcher from './ProjectSwitcher.vue'
  import DocsMenu from './DocsMenu.vue'
  import ProjectMenu from './ProjectMenu.vue'
  import ResourcesMenu from './ResourcesMenu.vue'
  import MoreSheet, { type IMoreSection } from './MoreSheet.vue'
  import { AGENTS_ITEM, DOC_ITEMS, PROJECT_ITEMS, PROJECT_MEMBER_ITEMS, RESOURCE_ITEMS, SYSTEM_ITEMS } from './navItems'
  import SystemMenu from './SystemMenu.vue'

  const route = useRoute()
  const auth = useAuthStore()
  const messages = useMessagesStore()
  const conversations = useConversationsStore()
  const projects = useProjectsStore()
  /**
   * O menu Projeto: quem está num projeto (o admin dele vê tudo; o membro, os MCPs do projeto, só leitura).
   * O admin do gateway sem papel no projeto não tem item aqui: os MCPs dele estão no menu Sistema.
   */
  const projectMenu = computed(() => !!auth.user && !!projects.current && (projects.manages || !auth.isAdmin))

  const section = computed(() => {
    const name = String(route.name ?? '')
    if (name === 'messages' || name === 'message') return 'messages'
    if (name.startsWith('agent')) return 'agents'
    if (name.startsWith('provider')) return 'providers'
    if (name.startsWith('model-group')) return 'model-groups'
    if (name.startsWith('mcp')) return 'mcp'
    if (name === 'user' || name.startsWith('user-')) return 'users'
    if (name === 'rules' || name.startsWith('rule-')) return 'rules'
    if (name === 'project-settings') return name
    if (name === 'environment' || name === 'schedules' || name === 'permissions' || name === 'accounts' || name === 'repositories' || name === 'import') return name
    if (name.startsWith('spec')) return 'specs'
    if (name.startsWith('skill')) return 'skills'
    if (name.startsWith('command')) return 'commands'
    if (name.startsWith('adr')) return 'adrs'
    if (name.startsWith('knowledge')) return 'knowledge'
    // Perfil não tem item no trilho (mora no menu da conta): nada fica aceso.
    if (name === 'packages' || name === 'profile' || name.startsWith('project')) return name.startsWith('project') ? 'projects' : name
    if (name.startsWith('security')) return 'security'
    if (name === 'catalog-history' || name === 'errors' || name === 'processes' || name === 'audit') return name
    return ['settings', 'users', 'usage'].includes(name) ? name : 'inbox'
  })

  /**
   * ⚖️ Abaixo de `md` o trilho vira uma BARRA INFERIOR: no celular, 68px de coluna fixa eram quase um
   * quinto da tela. Os mesmos links; Perfil e Sair ficam no menu da conta, e o que é do sistema (Usuários,
   * Modelos, MCPs, Pacotes, Configuração), no menu Sistema.
   */
  const links = computed<Array<{ to: string; key: string; label: string; short?: string; icon: 'inbox' | 'chart' | 'agents' | 'bell'; badge: number; desktopOnly?: boolean }>>(
    () => [
      { to: '/', key: 'inbox', label: 'Conversas', short: 'Conversas', icon: 'inbox' as const, badge: conversations.unread.size },
      ...(auth.signedIn ? [{ to: '/messages', key: 'messages', label: 'Mensagens', short: 'Mensagens', icon: 'bell' as const, badge: messages.totalPending }] : []),
      ...(auth.signedIn ? [{ to: '/usage', key: 'usage', label: 'Uso', icon: 'chart' as const, badge: 0 }] : []),
      // 📱 No celular, Agentes vai para o "Mais": a barra fica Projeto, Conversas, Mensagens, Uso, Mais e Conta.
      ...(projects.manages ? [{ to: '/agents', key: 'agents', label: 'Agentes', icon: 'agents' as const, badge: 0, desktopOnly: true }] : []),
    ],
  )

  /** 📱 O que a folha "Mais" da barra do celular lista: os mesmos itens dos menus do trilho, com a mesma regra de quem vê o quê. */
  const moreSections = computed<IMoreSection[]>(() => [
    ...(projects.manages ? [{ title: 'Agentes', items: [AGENTS_ITEM] }] : []),
    ...(projectMenu.value ? [{ title: 'Projeto', items: (projects.manages ? PROJECT_ITEMS : PROJECT_MEMBER_ITEMS).filter((item) => item.key !== 'mcp' || !auth.isAdmin) }] : []),
    ...(projects.manages
      ? [
          { title: 'Recursos', items: RESOURCE_ITEMS },
          { title: 'Docs', items: DOC_ITEMS },
        ]
      : []),
    ...(auth.isAdmin ? [{ title: 'Sistema', items: SYSTEM_ITEMS }] : []),
  ])
</script>

<template>
  <nav
    class="fixed inset-x-0 bottom-0 z-30 flex shrink-0 items-stretch border-t border-zinc-800/80 bg-zinc-900/95 pb-[max(var(--safe-bottom),0.5rem)] md:static md:w-[52px] md:flex-col md:items-center md:gap-1 md:border-t-0 md:border-r md:bg-zinc-900/60 md:py-2.5 md:pb-2.5"
  >
    <!--
      📱 No celular: Projeto, Conversas, Mensagens, Uso, Mais e Conta (o projeto primeiro, a conta por último). Cabem na largura,
      sem rolagem de lado. No computador, `md:contents` some com esta camada.
    -->
    <div class="flex min-w-0 flex-1 items-stretch md:contents">
      <div v-if="auth.user" class="flex min-w-0 flex-1 md:hidden" data-test="bar-project"><ProjectSwitcher placement="up" /></div>
      <!-- O seletor de projeto no lugar do logo: o projeto atual recorta o resto da tela. -->
      <div v-if="auth.user" class="mb-2 hidden md:block"><ProjectSwitcher placement="side" /></div>
      <div
        v-else
        class="mb-2 hidden h-8 w-8 place-items-center rounded-lg md:grid bg-gradient-to-br from-emerald-400 to-accent-end text-sm font-bold text-zinc-950"
        title="Agents Gateway"
      >
        AG
      </div>
      <RouterLink
        v-for="link in links"
        :key="link.key"
        :to="link.to"
        :title="link.label"
        class="relative flex min-h-12 min-w-0 flex-1 flex-col items-center md:min-w-0 gap-1 py-2.5 text-[11px] font-medium transition-colors md:h-9 md:w-9 md:flex-none md:justify-center md:gap-0 md:rounded-lg md:py-0"
        :class="[
          section === link.key ? 'bg-zinc-800 text-emerald-300 md:text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
          link.desktopOnly ? 'max-md:hidden' : '',
        ]"
      >
        <Icon :name="link.icon" class="h-[22px] w-[22px] md:h-[18px] md:w-[18px]" />
        <span class="max-w-full truncate md:hidden">{{ link.short ?? link.label }}</span>
        <span v-if="link.badge" class="badge-count absolute top-0.5 right-[calc(50%-20px)] bg-emerald-500 font-semibold text-zinc-950 md:-top-1 md:-right-1.5">
          {{ link.badge > 99 ? '99+' : link.badge }}
        </span>
      </RouterLink>
      <MoreSheet v-if="moreSections.length" :sections="moreSections" :active="section" />
      <div v-if="auth.user" class="flex min-w-0 flex-1 md:hidden" data-test="bar-account"><AccountMenu placement="up" /></div>
      <!-- No computador, os menus abrem para o lado do trilho. -->
      <div v-if="projectMenu" class="hidden md:block"><ProjectMenu placement="side" :active="section" /></div>
      <div v-if="projects.manages" class="hidden md:block"><ResourcesMenu placement="side" :active="section" /></div>
      <div v-if="projects.manages" class="hidden md:block"><DocsMenu placement="side" :active="section" /></div>
      <div v-if="auth.isAdmin" class="hidden md:block"><SystemMenu placement="side" :active="section" /></div>
      <RouterLink
        v-if="!auth.user && auth.localAccounts"
        to="/login"
        class="flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center py-2.5 text-[11px] font-medium text-zinc-300 md:hidden"
      >
        Entrar
      </RouterLink>
      <div class="mt-auto hidden flex-col items-center gap-2 pb-1 text-[10px] text-zinc-500 md:flex">
        <span class="h-2 w-2 rounded-full" :class="conversations.live ? 'bg-success-400' : 'bg-zinc-600'" :title="conversations.live ? 'Ao vivo' : 'Sem conexão ao vivo'" />
        <AccountMenu v-if="auth.user" placement="side" />
        <RouterLink v-else-if="auth.localAccounts" to="/login" class="rounded-lg px-2 py-1 text-zinc-300 hover:bg-zinc-800">Entrar</RouterLink>
      </div>
    </div>
  </nav>
</template>
