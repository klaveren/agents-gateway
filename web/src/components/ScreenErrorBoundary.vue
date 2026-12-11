<script setup lang="ts">
  import { onErrorCaptured, ref, watch } from 'vue'
  import { useRoute } from 'vue-router'
  import { copyText } from '@/lib/clipboard'

  /**
   * 🧯 O ERRO DE UMA TELA aparece, em vez da tela preta: uma exceção ao montar ou desenhar a tela deixava só a barra de
   * baixo, sem pista (no iPhone não há console). A faixa mostra a mensagem e copia o detalhe (tela, mensagem, pilha) para
   * mandar a quem corrige. Não esconde nada: o conteúdo segue no slot, e a faixa some ao trocar de tela ou ao fechar.
   */
  const route = useRoute()
  const failure = ref<{ message: string; detail: string }>()
  const copied = ref(false)

  onErrorCaptured((error, _instance, info) => {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error && error.stack ? error.stack.split('\n').slice(0, 8).join('\n') : ''
    failure.value = { message, detail: [`Tela: ${route.fullPath}`, `Onde: ${info}`, `Navegador: ${navigator.userAgent}`, `Erro: ${message}`, stack].filter(Boolean).join('\n') }
    copied.value = false
    console.error(error)
    return false
  })

  watch(
    () => route.fullPath,
    () => (failure.value = undefined),
  )

  async function copy() {
    if (!failure.value) return
    await copyText(failure.value.detail).then(
      () => (copied.value = true),
      () => undefined,
    )
  }
</script>

<template>
  <div
    v-if="failure"
    role="alert"
    class="relative z-40 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-rose-500/30 bg-rose-950 px-4 py-2 text-sm text-rose-200"
    data-test="screen-error"
  >
    <span class="min-w-0 flex-1 wrap-anywhere">Esta tela falhou: {{ failure.message }}</span>
    <button type="button" class="shrink-0 rounded-full bg-rose-500/20 px-3 py-1 text-xs font-medium hover:bg-rose-500/30" @click="copy">
      {{ copied ? 'Copiado' : 'Copiar detalhes' }}
    </button>
    <button type="button" class="shrink-0 rounded-full px-3 py-1 text-xs text-rose-300 hover:bg-rose-500/20" @click="failure = undefined">Fechar</button>
  </div>
  <slot />
</template>
