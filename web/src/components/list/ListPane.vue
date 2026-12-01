<script setup lang="ts">
  import Icon from '../Icon.vue'

  /**
   * 🗂️ O cabeçalho e o corpo de toda lista lateral (conversas, mensagens, agentes…): título, busca, filtros e ações com
   * UM desenho só. Telas não montam cabeçalho à mão (ver "Listas" em web/UI-GUIDE.md).
   */
  withDefaults(defineProps<{ title: string; searchPlaceholder?: string; searchable?: boolean; searchTestid?: string }>(), { searchable: true, searchPlaceholder: 'Buscar…' })
  const search = defineModel<string>({ default: '' })
  defineEmits<{ enter: [] }>()
</script>

<template>
  <section class="flex h-full flex-col">
    <header class="flex items-center gap-2 px-4 pt-4 pb-2">
      <h1 class="text-xl font-semibold">{{ title }}</h1>
      <!-- O que fica junto do título: a contagem, o selo de não lidas. -->
      <slot name="title-extra" />
      <div v-if="$slots.create" class="ml-auto"><slot name="create" /></div>
    </header>

    <slot name="notices" />

    <div v-if="searchable || $slots.actions" class="flex items-center gap-1.5 px-4 pb-2">
      <label v-if="searchable" class="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full bg-zinc-800/80 px-3 text-sm focus-within:ring-1 focus-within:ring-emerald-500/60">
        <Icon name="search" class="h-4 w-4 shrink-0 text-zinc-500" />
        <input
          v-model="search"
          type="search"
          :data-testid="searchTestid ?? 'list-search'"
          :placeholder="searchPlaceholder"
          class="w-full bg-transparent outline-none placeholder:text-zinc-500"
          @keydown.enter.prevent="$emit('enter')"
        />
      </label>
      <slot name="actions" />
    </div>

    <!-- Os filtros: as "pílulas" (`.chip`), uma linha cada. -->
    <div v-if="$slots.filters" class="flex gap-1.5 overflow-x-auto px-4 pb-2"><slot name="filters" /></div>
    <slot name="after-filters" />

    <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-4"><slot /></div>
  </section>
</template>
