<script setup lang="ts" generic="T extends string">
  import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { RouterLink } from 'vue-router'

  /**
   * 🗂️ A barra de guias: a única da interface (ver "Componentes base" em web/UI-GUIDE.md). Faz `role="tablist"`, setas
   * (←/→, Home/End) e, quando as guias não cabem (celular), rola de lado com a borda esmaecida: quem está escondido se
   * adivinha. A guia escolhida sempre fica à vista. `modelValue` fora dos itens = nenhuma acesa.
   * - `count`: o número ao lado do rótulo (`.badge-count`); `alert`: ponto vermelho (o texto vira o `title`); `unsaved`: ponto âmbar.
   * - `testPrefix`: o `data-test` de cada guia é `<prefixo><id>`.
   * - `variant="segmented"`: a troca curta de duas ou três opções (cápsula), no lugar do sublinhado.
   * - `to` num item: a guia é um LINK (`RouterLink`, `aria-current="page"`) em vez de botão, com o mesmo desenho — para guias que trocam de rota
   *   (Construir/Protocolo, Segurança). A barra vira `<nav>`; `v-model` não vale para elas (acende a que tem `modelValue` igual ao `id`).
   * O que vier em `aria-label`/`data-test` vai para a barra.
   */
  export interface ITabItem<T extends string = string> {
    id: T
    label: string
    count?: number
    alert?: string | boolean
    unsaved?: boolean
    to?: string
  }

  const props = withDefaults(defineProps<{ items: readonly ITabItem<T>[]; testPrefix?: string; variant?: 'underline' | 'segmented' }>(), {
    testPrefix: 'tab-',
    variant: 'underline',
  })
  const model = defineModel<T>({ required: true })

  const asLinks = computed(() => props.items.some((item) => item.to))
  const bar = ref<HTMLElement>()
  const more = ref({ left: false, right: false })
  const measure = () => {
    const el = bar.value
    more.value = { left: !!el && el.scrollLeft > 4, right: !!el && el.scrollLeft + el.clientWidth < el.scrollWidth - 4 }
  }
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
  onMounted(() => {
    if (bar.value) observer?.observe(bar.value)
    measure()
  })
  onBeforeUnmount(() => observer?.disconnect())
  watch(
    () => [model.value, props.items.length],
    () =>
      void nextTick(() => {
        const current = bar.value?.querySelector<HTMLElement>('[aria-selected="true"], [aria-current="page"]')
        if (typeof current?.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        measure()
      }),
    { immediate: true },
  )

  const hasSelected = () => props.items.some((item) => item.id === model.value)
  const tabbable = (item: ITabItem<T>, index: number) => (hasSelected() ? item.id === model.value : index === 0)

  function onKey(event: KeyboardEvent, index: number) {
    const last = props.items.length - 1
    const next = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = props.items[next]
    if (!target) return
    model.value = target.id
    void nextTick(() => bar.value?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus())
  }
</script>

<template>
  <component
    :is="asLinks ? 'nav' : 'div'"
    ref="bar"
    :role="asLinks ? undefined : 'tablist'"
    class="no-scrollbar flex overflow-x-auto overscroll-x-contain"
    :class="[
      variant === 'underline' ? 'gap-1 border-b border-zinc-800' : 'inline-flex self-start rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-sm',
      more.left && more.right ? 'fade-x' : more.right ? 'fade-right' : more.left ? 'fade-left' : '',
    ]"
    @scroll.passive="measure"
  >
    <component
      :is="item.to ? RouterLink : 'button'"
      v-for="(item, index) in items"
      :key="item.id"
      :to="item.to"
      :type="item.to ? undefined : 'button'"
      :role="item.to ? undefined : 'tab'"
      :aria-selected="item.to ? undefined : model === item.id"
      :aria-current="item.to && model === item.id ? 'page' : undefined"
      :tabindex="item.to ? undefined : tabbable(item, index) ? 0 : -1"
      :data-test="`${testPrefix}${item.id}`"
      class="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
      :class="
        variant === 'underline'
          ? ['border-b-2 px-3 py-2 text-sm', model === item.id ? 'border-emerald-500 text-zinc-100' : 'border-transparent text-zinc-400 hover:text-zinc-200']
          : ['rounded-md px-3 py-1 transition-colors', model === item.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300']
      "
      @click="item.to ? undefined : (model = item.id)"
      @keydown="item.to ? undefined : onKey($event, index)"
    >
      {{ item.label }}
      <span v-if="item.count" class="badge-count">{{ item.count }}</span>
      <span v-if="item.alert" class="h-1.5 w-1.5 rounded-full bg-rose-400" :title="typeof item.alert === 'string' ? item.alert : undefined" data-test="tab-alert" />
      <span v-else-if="item.unsaved" class="h-1.5 w-1.5 rounded-full bg-amber-400" title="Mudança não salva" data-test="tab-unsaved" />
    </component>
    <slot />
  </component>
</template>
