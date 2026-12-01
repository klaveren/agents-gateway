<script setup lang="ts">
  import { computed } from 'vue'
  import TabBar, { type ITabItem } from './ui/TabBar.vue'
  import { PERMISSION_SECTIONS } from '@/lib/permissions'
  import type { IPermissionRule, TPermissionCategory } from '@/lib/types'

  /**
   * As guias das categorias de permissão (Terminal, Leitura, Escrita…), com o número de regras de cada uma: as mesmas no
   * projeto e no agente. `active: false`: outra guia da tela está aberta (o Histórico), e nenhuma categoria fica acesa.
   * `extra`: guias da tela que entram no fim da barra (Sistema, Histórico…); `extraActive` é a acesa entre elas; `pickExtra` avisa a escolha.
   */
  const props = withDefaults(
    defineProps<{
      rules: readonly IPermissionRule[]
      active?: boolean
      /** As categorias que moram noutra guia da tela (a Delegação do agente). */ exclude?: readonly TPermissionCategory[]
      extra?: readonly ITabItem[]
      extraActive?: string
    }>(),
    {
      active: true,
      extra: () => [],
      extraActive: '',
      exclude: () => [],
    },
  )
  const category = defineModel<TPermissionCategory>({ required: true })
  const emit = defineEmits<{ pick: [category: TPermissionCategory]; pickExtra: [id: string] }>()

  const items = computed<ITabItem[]>(() =>
    PERMISSION_SECTIONS.filter((section) => !props.exclude.includes(section.category)).map((section) => ({
      id: section.category,
      label: section.tab ?? section.label,
      count: props.rules.filter((rule) => rule.category === section.category).length,
    })),
  )
  const all = computed(() => [...items.value, ...props.extra])
  const selected = computed(() => props.extraActive || (props.active ? category.value : ''))

  function pick(next: string) {
    if (props.extra.some((item) => item.id === next)) return emit('pickExtra', next)
    category.value = next as TPermissionCategory
    emit('pick', category.value)
  }
</script>

<template>
  <TabBar :model-value="selected" :items="all" @update:model-value="pick" />
</template>
