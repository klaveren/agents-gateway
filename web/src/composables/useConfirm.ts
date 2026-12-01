import { ref } from 'vue'

export interface IConfirmAsk {
  title: string
  message?: string
  /** Rótulo do botão de confirmar ("Apagar" por padrão no `ConfirmDialog`). */
  action?: string
  /** `neutral` para o que não destrói; `danger` (vermelho) só para apagar. */
  tone?: 'danger' | 'neutral'
}

/**
 * Confirmação em promessa, no lugar do `window.confirm`: `if (!(await ask({ title, action }))) return`.
 * Na tela: `<ConfirmDialog v-bind="dialog" @confirm="answer(true)" @cancel="answer(false)" />`.
 * ⚠️ O `confirm()` nativo não abre em navegador embutido.
 */
export function useConfirm() {
  const dialog = ref<{ open: boolean } & IConfirmAsk>({ open: false, title: '' })
  let resolver: ((value: boolean) => void) | undefined

  function ask(options: IConfirmAsk): Promise<boolean> {
    resolver?.(false)
    dialog.value = { ...options, open: true }
    return new Promise<boolean>((resolve) => {
      resolver = resolve
    })
  }
  function answer(value: boolean) {
    dialog.value = { ...dialog.value, open: false }
    resolver?.(value)
    resolver = undefined
  }
  return { dialog, ask, answer }
}
