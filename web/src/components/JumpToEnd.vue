<script setup lang="ts">
  import { ref, watch } from 'vue'

  /**
   * O atalho de volta ao fim da conversa, quando a pessoa subiu para ler. Fica na margem direita, para não cobrir o texto, e
   * sai da frente arrastando para qualquer lado.
   * ⚖️ Tirado, só volta quando chega mensagem nova ou depois de a pessoa passar pelo fim (o componente é montado de novo).
   */
  const props = defineProps<{ unseen: boolean }>()
  const emit = defineEmits<{ jump: [] }>()

  /** Quanto arrastar para tirar; menos que isso volta ao lugar. */
  const DISMISS_PX = 48
  /** Tremor do dedo ou do mouse num clique comum: ainda é clique. */
  const CLICK_PX = 6

  const dismissed = ref(false)
  const offset = ref(0)
  const dragging = ref(false)
  let startX = 0
  let moved = false

  watch(
    () => props.unseen,
    (unseen) => {
      if (unseen) dismissed.value = false
    },
  )

  function down(event: PointerEvent) {
    if (event.button) return
    startX = event.clientX
    moved = false
    dragging.value = true
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  }
  function move(event: PointerEvent) {
    if (!dragging.value) return
    offset.value = event.clientX - startX
    if (Math.abs(offset.value) > CLICK_PX) moved = true
  }
  function up() {
    if (!dragging.value) return
    if (Math.abs(offset.value) >= DISMISS_PX) dismissed.value = true
    cancel()
  }
  function cancel() {
    dragging.value = false
    offset.value = 0
  }
  /** O navegador ainda manda um clique ao soltar o arrasto: esse não desce a conversa. */
  function click() {
    if (!moved) emit('jump')
    moved = false
  }
</script>

<template>
  <div v-if="!dismissed" class="pointer-events-none sticky bottom-2 flex justify-end">
    <button
      type="button"
      class="btn btn-secondary btn-sm pointer-events-auto touch-pan-y shadow-lg shadow-black/40 select-none"
      :class="{ 'transition-transform': !dragging }"
      :style="offset ? { transform: `translateX(${offset}px)`, opacity: Math.max(0.3, 1 - Math.abs(offset) / 120) } : undefined"
      title="Ir para o fim (arraste para o lado para tirar)"
      data-test="thread-to-bottom"
      @pointerdown="down"
      @pointermove="move"
      @pointerup="up"
      @pointercancel="cancel"
      @click="click"
    >
      ↓ {{ unseen ? 'Novas mensagens' : 'Ir para o fim' }}
    </button>
  </div>
</template>
