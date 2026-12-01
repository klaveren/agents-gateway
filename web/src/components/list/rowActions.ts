import type Icon from '../Icon.vue'

export type TIconName = InstanceType<typeof Icon>['$props']['name']

/** 🧰 Uma ação de linha de lista: aparece no menu ⋯ e, se `swipe`, atrás da linha ao deslizar. */
export interface IRowAction {
  /** O que identifica a ação nos ganchos de teste (`data-action="menu-<id>"`, e `data-action="<id>"` no gesto). */
  id: string
  label: string
  icon: TIconName
  /** `danger` (vermelho) só para destruir. */
  tone?: 'neutral' | 'danger'
  handler: (context: IRowActionContext) => void | Promise<void>
  /** Some do menu e do gesto quando `false` (padrão: visível). */
  visible?: boolean
  /** Também fica atrás da linha, ao deslizar. A primeira com `swipe` é a do "deslizar até o fim". */
  swipe?: boolean
  /** O menu continua aberto depois do clique (o "Copiado" aparece nele); a ação fecha com `close()`. */
  keepOpen?: boolean
}

export interface IRowActionContext {
  /** Fecha o menu. */
  close: () => void
  /** Devolve a linha ao lugar (a ação deslizada falhou). */
  reset: () => void
}
