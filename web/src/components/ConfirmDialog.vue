<script setup lang="ts">
  import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'

  /**
   * Confirmação dentro da tela, no lugar do `confirm()` do navegador.
   *
   * ⚠️ O `confirm()` nativo é bloqueado em navegador embutido (webview, iframe com sandbox): ele
   * devolve `false` na hora, sem mostrar nada, e o botão parece não funcionar.
   */
  /**
   * `tone: 'neutral'` para confirmar o que não destrói (salvar): o vermelho fica para apagar. O conteúdo (slot) é o que a
   * pessoa confere antes de confirmar — a lista do que será aprovado; `wide` dá a largura que uma lista pede.
   */
  const props = defineProps<{ open: boolean; title: string; message?: string; action?: string; busy?: boolean; busyLabel?: string; tone?: 'danger' | 'neutral'; wide?: boolean }>()

  /** ⚠️ O rótulo de "ocupado" segue a ação ("Revogar" → "Revogando…"): fixo em "Apagando…" mentia em quem não apaga. */
  const BUSY: Record<string, string> = {
    Apagar: 'Apagando…',
    Remover: 'Removendo…',
    Revogar: 'Revogando…',
    Encerrar: 'Encerrando…',
    Salvar: 'Salvando…',
    Criar: 'Criando…',
    Aprovar: 'Aprovando…',
    Recusar: 'Recusando…',
    Descartar: 'Descartando…',
    Desinstalar: 'Desinstalando…',
    Desconectar: 'Desconectando…',
    Redefinir: 'Redefinindo…',
    Trocar: 'Trocando…',
  }
  const label = computed(() => {
    const action = props.action ?? 'Apagar'
    return props.busy ? (props.busyLabel ?? BUSY[action] ?? `${action}…`) : action
  })
  const titleId = useId()
  const emit = defineEmits<{ confirm: []; cancel: [] }>()

  /**
   * ♿ Foco: ao abrir, vai para "Cancelar" quando a ação destrói (Enter sem querer não apaga) e para a ação quando é neutra;
   * Tab fica preso no diálogo; ao fechar, volta para quem o abriu.
   */
  const dialog = ref<HTMLElement>()
  const cancelButton = ref<HTMLButtonElement>()
  const confirmButton = ref<HTMLButtonElement>()
  let opener: HTMLElement | null = null
  watch(
    () => props.open,
    async (open, was) => {
      if (open) {
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
        await nextTick()
        ;(props.tone === 'neutral' ? confirmButton.value : cancelButton.value)?.focus()
      } else if (was) {
        opener?.focus?.()
        opener = null
      }
    },
    { immediate: true },
  )
  onBeforeUnmount(() => {
    if (props.open) opener?.focus?.()
  })
  function trap(event: KeyboardEvent) {
    if (event.key !== 'Tab' || !dialog.value) return
    const items = [
      ...dialog.value.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ]
    if (!items.length) return
    const first = items[0]!
    const last = items[items.length - 1]!
    if (!dialog.value.contains(document.activeElement)) {
      event.preventDefault()
      first.focus()
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" @click.self="emit('cancel')" @keydown.esc="emit('cancel')" @keydown="trap">
      <div
        ref="dialog"
        role="alertdialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        class="w-full rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
        :class="wide ? 'max-w-lg' : 'max-w-sm'"
      >
        <h2 :id="titleId" class="font-semibold">{{ title }}</h2>
        <p v-if="message" class="mt-1.5 text-sm text-zinc-400">{{ message }}</p>
        <slot />
        <div class="mt-5 flex justify-end gap-2">
          <button ref="cancelButton" type="button" class="btn btn-ghost" @click="emit('cancel')">Cancelar</button>
          <button ref="confirmButton" type="button" :disabled="busy" :class="tone === 'neutral' ? 'btn-primary' : 'btn-danger'" class="btn" @click="emit('confirm')">
            {{ label }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
