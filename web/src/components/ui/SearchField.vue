<script setup lang="ts">
  import { ref } from 'vue'
  import Icon from '../Icon.vue'

  /**
   * 🔎 O campo de busca e de filtro: cápsula de 36px com lupa, o desenho da busca das listas (`ListPane`). Nenhuma tela
   * monta o seu (ver "Componentes base" em web/UI-GUIDE.md). `label` vira o `aria-label` (padrão: o placeholder).
   * `class` vai para a cápsula; todo o resto (`data-test`, `data-testid`, `autocomplete`, `onKeydown`…) vai para o `<input>`.
   * `focus()` fica exposto.
   */
  defineOptions({ inheritAttrs: false })
  const props = withDefaults(defineProps<{ placeholder?: string; label?: string }>(), { placeholder: 'Buscar…' })
  const model = defineModel<string>({ default: '' })
  defineEmits<{ enter: [] }>()

  const input = ref<HTMLInputElement>()
  defineExpose({ focus: () => input.value?.focus() })
</script>

<template>
  <label class="flex h-9 min-w-0 items-center gap-2 rounded-full bg-zinc-800/80 px-3 text-sm focus-within:ring-1 focus-within:ring-emerald-500/60" :class="$attrs.class">
    <Icon name="search" class="h-4 w-4 shrink-0 text-zinc-500" />
    <input
      ref="input"
      v-model="model"
      v-bind="{ ...$attrs, class: undefined }"
      type="search"
      :placeholder="placeholder"
      :aria-label="label ?? props.placeholder"
      class="w-full min-w-0 bg-transparent outline-none placeholder:text-zinc-500"
      @keydown.enter.prevent="$emit('enter')"
    />
    <slot />
  </label>
</template>
