<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { useRoute } from 'vue-router'
  import AccountMenu from './AccountMenu.vue'
  import Icon from './Icon.vue'
  import type { IRailMenuItem } from './RailMenu.vue'
  import ProjectSwitcher from './ProjectSwitcher.vue'

  export interface IMoreSection {
    title: string
    items: readonly IRailMenuItem[]
  }

  /**
   * 📱 O item "Mais" da barra do celular: abre uma folha por baixo com o que não cabe na barra (Projeto, Recursos, Docs,
   * Sistema…), com o seletor de projeto e a conta no topo. Acende quando a tela aberta mora aqui dentro: quem está em
   * Configuração nunca fica sem destino aceso na barra. Só aparece abaixo de `md` (acima dele, os menus do trilho).
   */
  const props = defineProps<{ sections: readonly IMoreSection[]; active?: string; signedIn: boolean }>()
  const open = ref(false)
  const route = useRoute()
  watch(
    () => route.fullPath,
    () => (open.value = false),
  )

  /** Os filhos de um agrupador (Modelos, Logs) saem na mesma lista, sem acordeão: na folha há rolagem de sobra. */
  const flat = (items: readonly IRailMenuItem[]): IRailMenuItem[] => items.flatMap((item) => (item.children ? [...item.children] : [item]))
  const lit = computed(() => props.sections.some((section) => flat(section.items).some((item) => item.key === props.active)))
</script>

<template>
  <div class="flex min-w-0 flex-1 md:hidden">
    <button
      type="button"
      class="flex min-h-12 w-full flex-col items-center gap-1 py-2.5 text-[11px] font-medium transition-colors"
      :class="lit || open ? 'bg-zinc-800 text-emerald-300' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'"
      :aria-expanded="open"
      aria-haspopup="dialog"
      aria-label="Mais"
      title="Mais"
      data-test="more-button"
      @click="open = !open"
    >
      <Icon name="list" class="h-[22px] w-[22px]" />
      <span>Mais</span>
    </button>

    <!-- ⚠️ No `body`: a barra do celular tem `backdrop-blur`, que vira o bloco de referência dos `fixed` de dentro dela. A folha
         (e os menus de projeto e conta, que abrem `fixed` daqui) eram medidos pela barra e saíam da tela. -->
    <Teleport to="body">
      <div v-if="open" class="fixed inset-0 z-40" data-test="more-sheet">
        <div class="absolute inset-0 bg-black/60" @click="open = false" />
        <div
          role="dialog"
          aria-label="Mais"
          class="absolute inset-x-0 bottom-0 flex max-h-[85dvh] flex-col rounded-t-2xl border-t border-zinc-800 bg-zinc-900 pb-[max(var(--safe-bottom),0.5rem)] shadow-xl shadow-black/50"
          @keydown.esc="open = false"
        >
          <div class="flex shrink-0 items-center justify-between border-b border-zinc-800 px-2">
            <div class="flex min-w-0 flex-1 items-stretch">
              <div v-if="signedIn" class="flex w-24 shrink-0"><ProjectSwitcher placement="up" /></div>
              <div v-if="signedIn" class="flex w-20 shrink-0"><AccountMenu placement="up" /></div>
            </div>
            <button
              type="button"
              class="grid h-11 w-11 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              aria-label="Fechar"
              title="Fechar"
              data-test="more-close"
              @click="open = false"
            >
              ✕
            </button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <section v-for="section in sections" :key="section.title" :data-test="`more-section-${section.title}`">
              <h2 class="px-4 pt-3 pb-1 text-xs font-medium text-zinc-500">{{ section.title }}</h2>
              <RouterLink
                v-for="item in flat(section.items)"
                :key="item.key"
                :to="item.to ?? '/'"
                class="flex min-h-12 items-center gap-3 px-4 py-2.5 hover:bg-zinc-800"
                :class="item.key === active ? 'text-emerald-300' : 'text-zinc-200'"
                :aria-current="item.key === active ? 'page' : undefined"
                :data-test="`more-item-${item.key}`"
              >
                <Icon :name="item.icon" class="h-4 w-4 shrink-0 text-zinc-400" />
                <span class="min-w-0">
                  <span class="block text-sm">{{ item.label }}</span>
                  <span class="block truncate text-xs text-zinc-500">{{ item.hint }}</span>
                </span>
              </RouterLink>
            </section>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
