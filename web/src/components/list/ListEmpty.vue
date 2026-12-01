<script setup lang="ts">
  /** 📭 A lista vazia: "Nenhum(a) X ainda." (ou "… com essa busca."). O texto vem pronto de quem sabe o substantivo. */
  defineProps<{ text: string }>()
</script>

<template>
  <p class="m-6 text-center text-sm text-zinc-500" data-testid="list-empty">{{ text }}</p>
</template>
