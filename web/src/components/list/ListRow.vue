<script setup lang="ts">
  import { computed, onBeforeUnmount, ref, watch } from 'vue'
  import { openRowId } from '@/composables/useOpenRow'
  import { RouterLink } from 'vue-router'
  import { usePopover } from '@/lib/popover'
  import AgentAvatar from '../AgentAvatar.vue'
  import Icon from '../Icon.vue'
  import type { IRowAction } from './rowActions'

  /**
   * 📇 A linha de toda lista lateral: avatar, título + hora, prévia, selos, indicadores, e as ações — atrás da linha (deslizar)
   * e no menu ⋯ (mouse/teclado). Telas não montam linha à mão (ver "Listas" em web/UI-GUIDE.md).
   *
   * As ações vêm como dados (`actions`): a primeira com `swipe` é a do "deslizar até o fim" (arquivar).
   */
  const props = defineProps<{
    /** Identifica a linha para "só uma aberta por vez" (o `openRowId`). */
    rowId: string
    /** Sem `to`, a linha é um botão e emite `select`. */
    to?: string
    title: string
    /** A hora, já formatada (à direita do título). */
    time?: string
    active?: boolean
    unread?: boolean
    /** Com número, o indicador de não lida é um contador; sem, é uma bolinha. */
    unreadCount?: number
    /** O avatar fixo (um tamanho só). Sem `avatarName`, use o slot `avatar`. */
    avatarName?: string
    avatarProvider?: string
    /** A cor da bolinha de classificação e o texto dela. */
    classificationColor?: string
    classificationLabel?: string
    running?: boolean
    /** Destaque da linha (ex.: a voz está lendo esta). */
    highlight?: boolean
    actions?: IRowAction[]
    /** Um erro da ação, mostrado dentro do menu. */
    menuError?: string
  }>()
  const emit = defineEmits<{ select: [] }>()

  /** A largura de cada ação revelada. */
  const ACTION_WIDTH = 72
  /** Passou disso (em fração da linha), soltar já roda a primeira ação — o "deslizar até o fim" do WhatsApp. */
  const FULL_SWIPE = 0.7
  /** Quanto o dedo/mouse anda antes de virar arrasto: abaixo disso, ainda é um clique. */
  const THRESHOLD = 6
  /** Fim do gesto de rolagem horizontal (o trackpad não avisa quando soltou). */
  const WHEEL_SETTLE_MS = 140
  /** Se a linha ainda estiver aqui depois da ação do fim do gesto (o servidor recusou), ela volta. */
  const RETURN_MS = 600

  const visible = computed(() => (props.actions ?? []).filter((action) => action.visible !== false))
  const swipeActions = computed(() => visible.value.filter((action) => action.swipe))
  const actionsWidth = computed(() => ACTION_WIDTH * swipeActions.value.length)

  // ── Deslizar para revelar ────────────────────────────────────────────────────────────────────────

  const root = ref<HTMLElement>()
  /** Deslocamento da linha em px: 0 (fechada) até -largura (fora da tela). */
  const offset = ref(0)
  const dragging = ref(false)

  const isOpen = computed(() => actionsWidth.value > 0 && offset.value <= -actionsWidth.value / 2 && !dragging.value)
  const rowWidth = () => root.value?.offsetWidth || 320

  let startX = 0
  let startY = 0
  let startOffset = 0
  let pointerId: number | undefined
  let tracking = false
  /** O arrasto acabou de soltar: o `click` que o navegador dispara em seguida não pode abrir a linha. */
  let suppressClick = false
  let wheelTimer: ReturnType<typeof setTimeout> | undefined
  let returnTimer: ReturnType<typeof setTimeout> | undefined

  const clamp = (value: number) => Math.min(0, Math.max(-rowWidth(), value))

  function setOpen(open: boolean): void {
    offset.value = open ? -actionsWidth.value : 0
    if (open) openRowId.value = props.rowId
    else if (openRowId.value === props.rowId) openRowId.value = undefined
  }

  function reset(): void {
    clearTimeout(returnTimer)
    offset.value = 0
    if (openRowId.value === props.rowId) openRowId.value = undefined
  }

  const context = { close: () => (menuOpen.value = false), reset }

  function run(action: IRowAction): void {
    if (!action.keepOpen) menuOpen.value = false
    if (openRowId.value === props.rowId && action.swipe) openRowId.value = undefined
    void action.handler(context)
  }

  /** ⚖️ Solta: passou de 70% da linha roda a primeira ação; passou da metade das ações fica aberta; senão volta. */
  function settle(): void {
    if (!actionsWidth.value) {
      offset.value = 0
      return
    }
    const travelled = -offset.value
    if (travelled > rowWidth() * FULL_SWIPE) {
      // Sai da tela deslizando: a linha some quando a lista a tira (e volta, se o servidor recusar).
      offset.value = -rowWidth()
      run(swipeActions.value[0])
      clearTimeout(returnTimer)
      returnTimer = setTimeout(() => (offset.value = 0), RETURN_MS)
    } else setOpen(travelled > actionsWidth.value / 2)
  }

  function onPointerDown(event: PointerEvent): void {
    if (!actionsWidth.value) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    tracking = true
    dragging.value = false
    startX = event.clientX
    startY = event.clientY
    startOffset = offset.value
    pointerId = event.pointerId
  }

  function onPointerMove(event: PointerEvent): void {
    if (!tracking) return
    const dx = event.clientX - startX
    if (!dragging.value) {
      if (Math.abs(dx) < THRESHOLD && Math.abs(event.clientY - startY) < THRESHOLD) return
      // Mais vertical que horizontal: é rolagem da lista, não é com a linha.
      if (Math.abs(event.clientY - startY) > Math.abs(dx)) {
        tracking = false
        return
      }
      dragging.value = true
      openRowId.value = props.rowId
      if (pointerId !== undefined) (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(pointerId)
    }
    offset.value = clamp(startOffset + dx)
  }

  function onPointerUp(): void {
    if (!tracking) return
    tracking = false
    if (!dragging.value) return
    dragging.value = false
    suppressClick = true
    setTimeout(() => (suppressClick = false), 0)
    settle()
  }

  function onPointerCancel(): void {
    if (!dragging.value) {
      tracking = false
      return
    }
    tracking = false
    dragging.value = false
    settle()
  }

  /** Trackpad: rolar com dois dedos para o lado arrasta a linha; quando para de chegar `wheel`, assenta. */
  function onWheel(event: WheelEvent): void {
    if (!actionsWidth.value) return
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.deltaX === 0) return
    // ⚠️ Sem isso o navegador usa o gesto para voltar de página.
    event.preventDefault()
    dragging.value = true
    openRowId.value = props.rowId
    offset.value = clamp(offset.value - event.deltaX)
    clearTimeout(wheelTimer)
    wheelTimer = setTimeout(() => {
      dragging.value = false
      suppressClick = false
      settle()
    }, WHEEL_SETTLE_MS)
  }

  /** Clique na linha: aberta, só fecha; logo depois de arrastar, não faz nada; fechada, deixa o link navegar. */
  function onClickCapture(event: MouseEvent): void {
    if (suppressClick || dragging.value) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (offset.value !== 0) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
  }

  // Outra linha abriu (ou a lista pediu para fechar): esta volta.
  watch(openRowId, (id) => {
    if (id !== props.rowId && offset.value !== 0 && !dragging.value) offset.value = 0
  })

  // ── Menu de três pontos ──────────────────────────────────────────────────────────────────────────

  const { open: menuOpen, root: menuRoot } = usePopover()

  /**
   * ⚠️ O menu sai da linha (`Teleport` para o `body`, `fixed`): dentro dela, o `overflow-x-clip` (que esconde as ações do
   * gesto) virava `hidden` em alguns navegadores e cortava o menu na altura da linha — sobrava uma caixa vazia.
   * A posição é a do botão, medida ao abrir; rolar ou redimensionar fecha (o menu ficaria solto).
   */
  const menuPlace = ref<{ top: number; right: number }>()
  watch(menuOpen, (open) => {
    const rect = menuRoot.value?.getBoundingClientRect()
    menuPlace.value = open && rect ? { top: rect.bottom + 4, right: window.innerWidth - rect.right } : undefined
    if (open) {
      window.addEventListener('scroll', closeMenu, true)
      window.addEventListener('resize', closeMenu)
    } else {
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  })
  function closeMenu(): void {
    menuOpen.value = false
  }

  onBeforeUnmount(() => {
    closeMenu()
    clearTimeout(wheelTimer)
    clearTimeout(returnTimer)
    if (openRowId.value === props.rowId) openRowId.value = undefined
  })

  defineExpose({ reset, setOpen, closeMenu })
</script>

<template>
  <div ref="root" class="group relative overflow-x-clip rounded-xl" :class="{ 'z-30': menuOpen }" data-testid="list-row">
    <!-- Atrás da linha, à direita: só ficam ao alcance quando a linha desliza. Com a linha no lugar, somem de vez (depois
         da volta dela): cobertas, ainda vazavam um fio de cor na borda arredondada. -->
    <div
      v-if="swipeActions.length"
      class="absolute inset-y-0 right-0 flex"
      :class="{ 'invisible transition-[visibility] delay-200 duration-0 motion-reduce:delay-0': offset === 0 }"
      :style="{ width: `${actionsWidth}px` }"
      :aria-hidden="!isOpen"
      data-testid="list-row-actions"
    >
      <button
        v-for="action in swipeActions"
        :key="action.id"
        type="button"
        class="flex flex-1 flex-col items-center justify-center gap-1 text-xs font-medium text-white"
        :class="action.tone === 'danger' ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'"
        :tabindex="isOpen ? 0 : -1"
        :data-action="action.id"
        @click="run(action)"
      >
        <Icon :name="action.icon" class="h-5 w-5" />
        {{ action.label }}
      </button>
    </div>

    <div
      class="relative touch-pan-y select-none bg-zinc-950"
      :class="dragging ? '' : 'transition-transform duration-200 ease-out motion-reduce:transition-none'"
      :style="{ transform: `translateX(${offset}px)` }"
      data-testid="list-row-slide"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @wheel="onWheel"
      @click.capture="onClickCapture"
    >
      <component
        :is="to ? RouterLink : 'button'"
        v-bind="to ? { to } : { type: 'button' }"
        class="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors"
        :class="[
          active ? 'bg-emerald-500/15' : 'hover:bg-zinc-800/60',
          highlight ? 'ring-1 ring-emerald-500/60' : '',
          // 📱 No toque o ⋯ fica sempre à vista: a linha reserva a faixa dele, para ele não cobrir hora e selos.
          visible.length ? 'max-lg:pr-12 [@media(hover:none)]:pr-12' : '',
        ]"
        draggable="false"
        data-testid="list-row-link"
        @dragstart.prevent
        @click="!to && emit('select')"
      >
        <slot name="avatar"><AgentAvatar v-if="avatarName" :name="avatarName" :provider="avatarProvider ?? ''" size="sm" /></slot>
        <div class="min-w-0 flex-1">
          <div class="flex items-baseline gap-2">
            <slot name="title">
              <span class="truncate text-sm font-medium" :class="unread ? 'text-white' : 'text-zinc-100'" data-testid="list-row-title">{{ title }}</span>
            </slot>
            <slot name="title-extra" />
            <span v-if="time" class="ml-auto shrink-0 text-[11px]" :class="unread ? 'text-emerald-400' : 'text-zinc-500'">{{ time }}</span>
          </div>
          <slot name="meta" />
          <div class="flex items-center gap-2">
            <span class="min-w-0 flex-1 truncate text-xs" :class="unread ? 'text-zinc-200' : 'text-zinc-400'"><slot name="preview" /></span>
            <slot name="trailing" />
            <span
              v-if="classificationColor"
              class="h-2 w-2 shrink-0 rounded-full"
              :class="classificationColor"
              :title="classificationLabel"
              data-testid="list-row-classification"
            />
            <span v-if="running" class="h-2 w-2 shrink-0 animate-pulse rounded-full bg-sky-400" title="Rodando agora" data-testid="list-row-running" />
            <span v-if="unread && unreadCount" class="badge bg-emerald-500 font-semibold text-zinc-950" title="Nova atividade" data-testid="list-row-unread">
              {{ unreadCount }}
            </span>
            <span v-else-if="unread" class="h-2 w-2 shrink-0 rounded-full bg-emerald-400" title="Nova atividade" data-testid="list-row-unread" />
          </div>
          <!-- Os selos (vigias, processos…): numa linha própria, para a prévia não ser cortada. -->
          <div v-if="$slots.badges" class="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1"><slot name="badges" /></div>
        </div>
      </component>

      <!-- Teclado e mouse: o mesmo que o gesto, num menu que aparece com o foco ou o passar do mouse (no toque ele fica sempre à vista, discreto, ao lado do gesto de deslizar). -->
      <div
        v-if="visible.length"
        ref="menuRoot"
        class="absolute top-1.5 right-1.5 max-lg:top-1/2 max-lg:-translate-y-1/2 [@media(hover:none)]:top-1/2 [@media(hover:none)]:-translate-y-1/2"
      >
        <button
          type="button"
          class="grid h-8 w-8 place-items-center rounded-full bg-zinc-900/90 text-zinc-300 opacity-0 group-hover:opacity-100 hover:bg-zinc-800 focus:opacity-100 max-lg:opacity-70 [@media(hover:none)]:opacity-70"
          :class="{ '!opacity-100': menuOpen }"
          title="Mais ações"
          aria-label="Mais ações"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          data-action="menu"
          @pointerdown.stop
          @click.stop="menuOpen = !menuOpen"
        >
          <Icon name="more" class="h-4 w-4" />
        </button>
        <Teleport to="body">
          <div
            v-if="menuOpen && menuPlace"
            role="menu"
            class="fixed z-50 w-52 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900 py-1 text-sm shadow-xl"
            :style="{ top: `${menuPlace.top}px`, right: `${menuPlace.right}px` }"
            @pointerdown.stop
            @mousedown.stop
          >
            <button
              v-for="action in visible"
              :key="action.id"
              type="button"
              role="menuitem"
              class="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800"
              :class="action.tone === 'danger' ? 'text-rose-300' : ''"
              :data-action="`menu-${action.id}`"
              @click="run(action)"
            >
              <Icon :name="action.icon" class="h-4 w-4" :class="action.tone === 'danger' ? '' : 'text-zinc-400'" />
              {{ action.label }}
            </button>
            <p v-if="menuError" class="px-3 py-1 text-xs text-rose-300" data-testid="list-row-menu-error">{{ menuError }}</p>
          </div>
        </Teleport>
      </div>
    </div>

    <slot name="after" />
  </div>
</template>
