<script setup lang="ts">
  import { computed, useAttrs } from 'vue'

  /**
   * 🔘 O botão que só tem ícone (ver "Componentes base" em web/UI-GUIDE.md). `label` é obrigatório: vira `aria-label` E
   * `title` (um ícone sozinho sem nome é mudo para leitor de tela). Alvo de toque: `md` (padrão) = 32 px, `sm` = 28 px
   * (o mínimo), `lg` = 40 px (compositor), `touch` = 44 px (Voltar). Cor, fundo e arredondamento vêm de `class`; sem
   * `rounded-*` na chamada, ele é redondo. Tudo o mais (`type`, `disabled`, `data-test`, `@click`) vai para o `<button>`.
   */
  const props = withDefaults(defineProps<{ label: string; size?: 'sm' | 'md' | 'lg' | 'touch' }>(), { size: 'md' })
  const attrs = useAttrs()
  const SIZE = { sm: 'h-7 w-7', md: 'h-8 w-8', lg: 'h-10 w-10', touch: 'h-11 w-11' }
  const rounded = computed(() => (/\brounded/.test(String(attrs.class ?? '')) ? '' : 'rounded-full'))
</script>

<template>
  <button
    type="button"
    :aria-label="props.label"
    :title="props.label"
    class="grid shrink-0 place-items-center disabled:cursor-not-allowed disabled:opacity-40"
    :class="[SIZE[props.size], rounded]"
  >
    <slot />
  </button>
</template>
