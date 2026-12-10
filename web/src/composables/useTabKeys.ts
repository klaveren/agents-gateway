import { nextTick } from 'vue'

/**
 * ⌨️ Teclado das abas com desenho próprio (editor, terminal, navegador ao vivo): foco móvel (só a aba acesa entra no Tab),
 * ←/→ (com volta), Home/End movem o foco, Enter/Espaço acendem a aba focada e Delete fecha. `follow` acende a aba junto com o foco
 * (abas locais e baratas); sem ele, só o foco anda (aba que custa uma chamada ao servidor). O `TabBar` segue com o dele.
 */
export interface ITabKeysOptions {
  /** Quantas abas há. */
  count: number
  /** Acende a aba de índice `index`. */
  select: (index: number) => void
  /** Fecha a aba de índice `index` (Delete). */
  close?: (index: number) => void
  /** Acender ao mover o foco com as setas. */
  follow?: boolean
}

/** `tabindex` móvel: a acesa (ou a primeira, sem nenhuma acesa) entra no Tab. */
export function tabIndexOf(index: number, active: number): 0 | -1 {
  return index === active || (active < 0 && index === 0) ? 0 : -1
}

export function onTabKey(event: KeyboardEvent, index: number, options: ITabKeysOptions): void {
  const tab = event.currentTarget as HTMLElement
  const last = options.count - 1
  if (event.target === tab && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
    return options.select(index)
  }
  if (event.target === tab && event.key === 'Delete' && options.close) {
    event.preventDefault()
    return options.close(index)
  }
  const next = { ArrowRight: index >= last ? 0 : index + 1, ArrowLeft: index <= 0 ? last : index - 1, Home: 0, End: last }[event.key]
  if (next === undefined || last < 0) return
  event.preventDefault()
  const tabs = Array.from(tab.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
  if (options.follow) options.select(next)
  void nextTick(() => tabs[next]?.focus())
}
