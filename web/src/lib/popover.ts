import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { useRoute } from 'vue-router'

/**
 * Um menu que abre por cima (o da conta, o do sistema): fecha ao clicar fora, no Esc e ao navegar.
 * `root` é o elemento que contém o botão e o menu — clicar dentro dele não fecha.
 */
export function usePopover(): { open: Ref<boolean>; root: Ref<HTMLElement | undefined> } {
  const route = useRoute()
  const open = ref(false)
  const root = ref<HTMLElement>()

  const onDocument = (event: MouseEvent) => {
    if (open.value && root.value && !root.value.contains(event.target as Node)) open.value = false
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') open.value = false
  }
  onMounted(() => {
    document.addEventListener('mousedown', onDocument)
    document.addEventListener('keydown', onKey)
  })
  onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onDocument)
    document.removeEventListener('keydown', onKey)
  })
  watch(
    () => route.fullPath,
    () => (open.value = false),
  )
  return { open, root }
}

/**
 * ⚖️ O menu que abre da barra do celular (projeto e conta) ocupa a largura da tela (`fixed inset-x-2`). Gatilho na metade de
 * cima: abre para baixo. Na metade de baixo (a barra inferior): abre para cima, até a área segura do topo.
 * Histórico: o menu que abre da faixa de abas da folha "Mais" (celular) ocupa a largura da tela (`fixed inset-x-2`) e abre PARA
 * BAIXO, logo abaixo do botão: preso ao fundo, a lista de projetos crescia para cima e saía da tela pelo topo, sob a barra
 * de status. Devolve o estilo de posição (topo e altura máxima, com rolagem), medido ao abrir.
 */
export function useBelowTrigger(open: Ref<boolean>, root: Ref<HTMLElement | undefined>): Ref<{ top?: string; bottom?: string; maxHeight: string } | undefined> {
  const style = ref<{ top?: string; bottom?: string; maxHeight: string }>()
  watch(open, (isOpen) => {
    const rect = root.value?.getBoundingClientRect()
    if (!isOpen || !rect) return
    // 📱 O gatilho na metade de baixo da tela (a barra inferior do celular): abre PARA CIMA, até o topo.
    if (rect.top > window.innerHeight / 2) {
      // A altura para no relógio do iPhone (a área segura do topo), sem passar por baixo dele.
      style.value = { bottom: `${window.innerHeight - rect.top + 4}px`, maxHeight: `calc(${Math.max(160, rect.top - 12)}px - env(safe-area-inset-top, 0px))` }
      return
    }
    const top = rect.bottom + 4
    // O que cabe até o fim da tela, deixando a folga do indicador de início.
    style.value = { top: `${top}px`, maxHeight: `${Math.max(160, window.innerHeight - top - 12)}px` }
  })
  return style
}
