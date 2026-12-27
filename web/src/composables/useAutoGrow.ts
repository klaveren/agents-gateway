import { type Ref, watch } from 'vue'

/** Até onde a caixa de mensagem cresce antes de rolar por dentro (o `max-h-[200px]` dela). */
const MAX_HEIGHT_PX = 200

/**
 * A caixa de mensagem CRESCE com o texto (digitado, colado, rascunho, texto devolvido) e encolhe quando ele sai.
 * ⚖️ Segue o valor, não o evento de digitar: quem muda o texto por código não precisa lembrar de chamar nada. Vale para
 * toda caixa de escrever mensagem; a de Mensagens nasceu sem isto e escondia as linhas de cima numa rolagem.
 */
export function useAutoGrow(area: Ref<HTMLTextAreaElement | undefined>, text: Ref<string>): void {
  watch(
    [area, text],
    ([element]) => {
      if (!element) return
      element.style.height = 'auto'
      element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT_PX)}px`
    },
    { flush: 'post', immediate: true },
  )
}
