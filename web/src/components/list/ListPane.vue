<script setup lang="ts">
  import { computed } from 'vue'
  import { tagCounts } from '@/lib/listFilter'
  import Icon from '../Icon.vue'

  /**
   * 🗂️ O cabeçalho e o corpo de toda lista lateral (conversas, mensagens, agentes…): título, busca, tags, filtros e ações com
   * UM desenho só. Telas não montam cabeçalho à mão (ver "Listas" em web/UI-GUIDE.md).
   *
   * De cima para baixo: título (+ contagem, + botão de criar) → `description` → `notices` (abas, avisos, erros) → busca + `actions`
   * → tags (as dos itens de `tagItems`) e `filters` → o corpo (o `default`, que rola).
   */
  const props = withDefaults(
    defineProps<{
      title: string
      /** A contagem ao lado do título (`data-test="list-count"`). */
      count?: string | number
      /** O botão redondo "+" ao lado do título. */
      createTo?: string
      createTitle?: string
      /** Uma linha de explicação sob o título. */
      description?: string
      searchPlaceholder?: string
      searchable?: boolean
      searchTestid?: string
      /** Os itens cujas `tags` viram filtro (pílulas). Sem isso, sem tags. */
      tagItems?: readonly object[]
    }>(),
    { searchable: true, searchPlaceholder: 'Buscar…' },
  )
  const search = defineModel<string>({ default: '' })
  const tag = defineModel<string>('tag', { default: '' })
  defineEmits<{ enter: [] }>()

  const tags = computed(() => tagCounts(props.tagItems ?? []))
</script>

<template>
  <section class="flex h-full flex-col">
    <header class="flex items-center gap-2 px-4 pt-4 pb-2">
      <h1 class="min-w-0 truncate text-xl font-semibold">{{ title }}</h1>
      <span v-if="count !== undefined" class="shrink-0 text-sm text-zinc-500" data-test="list-count">{{ count }}</span>
      <!-- O que fica junto do título: o selo de não lidas. -->
      <slot name="title-extra" />
      <RouterLink
        v-if="createTo"
        :to="createTo"
        class="ml-auto grid h-9 w-9 shrink-0 place-items-center rounded-full bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
        :title="createTitle"
        data-testid="list-create"
      >
        <Icon name="plus" class="h-5 w-5" />
      </RouterLink>
    </header>
    <p v-if="description" class="px-4 pb-2 text-xs text-zinc-500">{{ description }}</p>

    <slot name="notices" />

    <div v-if="searchable || $slots.actions" class="flex items-center gap-1.5 px-4 pb-2">
      <label v-if="searchable" class="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full bg-zinc-800/80 px-3 text-sm focus-within:ring-1 focus-within:ring-emerald-500/60">
        <Icon name="search" class="h-4 w-4 shrink-0 text-zinc-500" />
        <input
          v-model="search"
          type="search"
          :data-testid="searchTestid ?? 'list-search'"
          :placeholder="searchPlaceholder"
          :aria-label="searchPlaceholder"
          class="w-full bg-transparent outline-none placeholder:text-zinc-500"
          @keydown.enter.prevent="$emit('enter')"
        />
      </label>
      <slot name="actions" />
    </div>

    <!-- Os filtros: as "pílulas" (`.chip`), numa linha só. -->
    <div v-if="tags.length || tag || $slots.filters" class="flex gap-1.5 overflow-x-auto px-4 pb-2">
      <button v-for="item in tags" :key="item.tag" type="button" class="chip shrink-0" :class="{ on: tag === item.tag }" @click="tag = tag === item.tag ? '' : item.tag">
        {{ item.tag }}
        <span class="text-zinc-500">{{ item.count }}</span>
      </button>
      <slot name="filters" />
    </div>
    <slot name="after-filters" />

    <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-4"><slot /></div>
  </section>
</template>
