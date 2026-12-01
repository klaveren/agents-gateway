<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { useRouter } from 'vue-router'
  import { conversationIdOf } from '@/lib/listFilter'
  import { calledFromOf } from '@/lib/calledFrom'
  import { CLASSIFICATION_COLOR, CLASSIFICATION_LABEL } from '@/lib/format'
  import { useAgentsStore } from '@/stores/agents'
  import { useAuthStore } from '@/stores/auth'
  import { matchesFilters, useConversationsStore } from '@/stores/conversations'
  import { useProjectsStore } from '@/stores/projects'
  import ConversationRow from './ConversationRow.vue'
  import Icon from './Icon.vue'
  import ListEmpty from './list/ListEmpty.vue'
  import ListLoading from './list/ListLoading.vue'
  import ListMenu from './list/ListMenu.vue'
  import ListPane from './list/ListPane.vue'

  const auth = useAuthStore()
  const router = useRouter()
  const projects = useProjectsStore()
  const agents = useAgentsStore()
  const conversations = useConversationsStore()

  const search = ref(conversations.filters.q)
  const sentinel = ref<HTMLElement>()
  let debounce: ReturnType<typeof setTimeout> | undefined
  let observer: IntersectionObserver | undefined

  /** Enter com o id completo de uma conversa abre a conversa direto (a tela dela diz se não existe ou não é sua). */
  function openById() {
    const id = conversationIdOf(search.value)
    if (id) void router.push(`/c/${encodeURIComponent(id)}`)
  }

  watch(search, (value) => {
    clearTimeout(debounce)
    debounce = setTimeout(() => void conversations.setFilters({ q: value }, projects.seesAll), 250)
  })

  /** As abas de agente: os que têm conversa (pela contagem), na ordem da lista de agentes. */
  const agentTabs = computed(() => {
    const counts = conversations.facets?.agent ?? {}
    const known = agents.list.filter((agent) => counts[agent.id]).map((agent) => ({ id: agent.id, name: agent.name, count: counts[agent.id] }))
    const orphans = Object.keys(counts)
      .filter((id) => !agents.byId.has(id))
      .map((id) => ({ id, name: id, count: counts[id] }))
    return [...known, ...orphans]
  })

  const classificationTabs = computed(() =>
    Object.entries(conversations.facets?.classification ?? {})
      .filter(([, count]) => count)
      .map(([value, count]) => ({ value, count })),
  )

  function toggleAgent(id: string) {
    void conversations.setFilters({ agentId: conversations.filters.agentId === id ? '' : id }, projects.seesAll)
  }

  function toggleClassification(value: string) {
    void conversations.setFilters({ classification: conversations.filters.classification === value ? '' : value }, projects.seesAll)
  }

  onMounted(() => {
    observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void conversations.loadMore()
    })
    if (sentinel.value) observer.observe(sentinel.value)
  })

  // ⚠️ A busca pendente não pode disparar depois da tela sair (logout): recarregaria a lista do usuário anterior.
  onBeforeUnmount(() => {
    observer?.disconnect()
    clearTimeout(debounce)
  })

  /** As conversas delegadas por outro agente (filhas) aparecem dentro da conversa que as originou, não na lista. */
  const topLevel = computed(() => conversations.items.filter((conversation) => !conversation.metadata?.delegatedBy || !!calledFromOf(conversation.metadata)))
  /** As arquivadas, com a mesma busca da caixa de entrada (feita aqui: a lista delas vem inteira). */
  const archivedTop = computed(() =>
    conversations.archivedItems.filter((conversation) => matchesFilters(conversation, { q: conversations.filters.q, agentId: '', classification: '' })),
  )
  const inArchived = computed(() => conversations.view === 'archived')

  const showArchived = computed(() => conversations.archivedCount > 0 || inArchived.value)
  const showEveryone = computed(() => projects.seesAll && !inArchived.value)
  const searchPlaceholder = computed(() =>
    projects.seesAll && conversations.everyone && !inArchived.value ? 'Buscar por título, e-mail, conta ou ID…' : 'Buscar por título ou ID…',
  )
</script>

<template>
  <ListPane v-model="search" :title="inArchived ? 'Arquivadas' : 'Conversas'" :search-placeholder="searchPlaceholder" search-testid="conversation-search" @enter="openById">
    <template #title-extra>
      <span class="text-sm text-zinc-500">{{ inArchived ? archivedTop.length : conversations.total }}</span>
    </template>
    <template #create>
      <RouterLink to="/new" class="grid h-9 w-9 place-items-center rounded-full bg-emerald-500 text-zinc-950 hover:bg-emerald-400" title="Nova conversa">
        <Icon name="plus" class="h-5 w-5" />
      </RouterLink>
    </template>

    <!-- O menu de três pontos: as arquivadas (na mesma tela) e, para quem administra, as de todos. -->
    <template v-if="showArchived || showEveryone" #actions>
      <ListMenu heading="Conversas" :active="inArchived || conversations.everyone" testid="list-menu">
        <template #default="{ pick }">
          <button
            v-if="showArchived"
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-zinc-800"
            :class="inArchived ? 'text-emerald-300' : 'text-zinc-200'"
            data-testid="archived-toggle"
            @click="pick(() => conversations.showView(inArchived ? 'inbox' : 'archived'))"
          >
            <Icon name="archive" class="h-4 w-4 shrink-0 text-zinc-400" />
            <span class="min-w-0 flex-1">
              <span class="block">{{ inArchived ? 'Voltar às conversas' : 'Arquivadas' }}</span>
              <span class="block truncate text-xs text-zinc-500">{{ inArchived ? 'A caixa de entrada' : 'As conversas que você guardou' }}</span>
            </span>
            <span v-if="conversations.archivedCount > 0" class="rounded-full bg-zinc-800 px-1.5 text-[10px] text-zinc-400" data-testid="archived-count">
              {{ conversations.archivedCount }}
            </span>
          </button>
          <button
            v-if="showEveryone"
            type="button"
            role="menuitemcheckbox"
            :aria-checked="conversations.everyone"
            class="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-zinc-800"
            :class="conversations.everyone ? 'text-emerald-300' : 'text-zinc-200'"
            data-test="everyone-toggle"
            @click="pick(() => conversations.setEveryone(!conversations.everyone))"
          >
            <Icon name="users" class="h-4 w-4 shrink-0 text-zinc-400" />
            <span class="min-w-0 flex-1">
              <span class="block">Conversas de todo mundo</span>
              <span class="block truncate text-xs text-zinc-500">O monitor: as de todas as contas</span>
            </span>
            <Icon v-if="conversations.everyone" name="check" class="h-4 w-4 shrink-0" />
          </button>
        </template>
      </ListMenu>
    </template>

    <template v-if="!inArchived && (agentTabs.length > 1 || conversations.filters.agentId || classificationTabs.length)" #filters>
      <template v-if="agentTabs.length > 1 || conversations.filters.agentId">
        <button v-for="tab in agentTabs" :key="tab.id" class="chip shrink-0" :class="{ on: conversations.filters.agentId === tab.id }" @click="toggleAgent(tab.id)">
          {{ tab.name }}
          <span class="text-zinc-500">{{ tab.count }}</span>
        </button>
      </template>
      <button
        v-for="tab in classificationTabs"
        :key="tab.value"
        class="chip shrink-0"
        :class="{ on: conversations.filters.classification === tab.value }"
        :title="CLASSIFICATION_LABEL[tab.value]"
        @click="toggleClassification(tab.value)"
      >
        <span class="h-2 w-2 rounded-full" :class="CLASSIFICATION_COLOR[tab.value]" />
        {{ tab.count }}
      </button>
    </template>

    <p v-if="conversations.actionError" class="m-3 flex items-start gap-2 text-sm text-rose-300" role="alert">
      <span class="min-w-0 flex-1">{{ conversations.actionError }}</span>
      <button type="button" class="shrink-0 text-zinc-400 hover:text-white" title="Dispensar" @click="conversations.actionError = undefined">
        <Icon name="x" class="h-4 w-4" />
      </button>
    </p>
    <template v-if="inArchived">
      <ConversationRow
        v-for="conversation in archivedTop"
        :key="conversation.id"
        :conversation="conversation"
        :active="conversation.id === conversations.selectedId"
        :unread="false"
        :show-owner="projects.seesAll && conversations.everyone"
        archived
      />
      <ListLoading v-if="conversations.archivedLoading" />
      <ListEmpty v-else-if="!archivedTop.length" :text="`Nenhuma conversa arquivada${conversations.filters.q ? ' com essa busca' : ''}.`" />
    </template>
    <template v-else>
      <p v-if="auth.unauthorized" class="m-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">
        Sua sessão expirou.
        <RouterLink to="/login" class="underline">Entre de novo</RouterLink>
        .
      </p>
      <p v-else-if="conversations.error" class="m-3 text-sm text-rose-300">{{ conversations.error }}</p>
      <ListEmpty
        v-else-if="!conversations.loading && !conversations.items.length"
        :text="`Nenhuma conversa${conversations.filters.q || conversations.filters.agentId ? ' com esse filtro' : ' ainda'}.`"
      />

      <ConversationRow
        v-for="conversation in topLevel"
        :key="conversation.id"
        :conversation="conversation"
        :active="conversation.id === conversations.selectedId"
        :unread="conversations.unread.has(conversation.id)"
        :running="conversations.running.has(conversation.id)"
        :activity="conversations.activity[conversation.id]"
        :show-owner="projects.seesAll && conversations.everyone"
      />
      <div ref="sentinel" class="h-6" />
      <ListLoading v-if="conversations.loading" />
    </template>
  </ListPane>
</template>
