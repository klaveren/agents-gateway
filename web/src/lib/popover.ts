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
 * ⚖️ O menu que abre da faixa de abas da folha "Mais" (celular) ocupa a largura da tela (`fixed inset-x-2`) e abre PARA
 * BAIXO, logo abaixo do botão: preso ao fundo, a lista de projetos crescia para cima e saía da tela pelo topo, sob a barra
 * de status. Devolve o estilo de posição (topo e altura máxima, com rolagem), medido ao abrir.
 */
export function useBelowTrigger(open: Ref<boolean>, root: Ref<HTMLElement | undefined>): Ref<{ top: string; maxHeight: string } | undefined> {
  const style = ref<{ top: string; maxHeight: string }>()
  watch(open, (isOpen) => {
    const rect = root.value?.getBoundingClientRect()
    if (!isOpen || !rect) return
    const top = rect.bottom + 4
    // O que cabe até o fim da tela, deixando a folga do indicador de início.
    style.value = { top: `${top}px`, maxHeight: `${Math.max(160, window.innerHeight - top - 12)}px` }
  })
  return style
}
