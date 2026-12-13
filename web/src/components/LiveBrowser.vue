<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { onTabKey, tabIndexOf } from '@/composables/useTabKeys'
  import BrowserProfilePicker from './BrowserProfilePicker.vue'
  import Icon from './Icon.vue'
  import { api, ApiError } from '@/lib/api'
  import { watchLive } from '@/lib/liveChannel'
  import { useConversationsStore } from '@/stores/conversations'
  import { isControlKey, keyCodeOf } from '@/lib/keyCodes'
  import '@/styles/monokai.css'
  import IconButton from './ui/IconButton.vue'

  /**
   * 👁️ O navegador da conversa, ao vivo: os quadros que o gateway tira da aba que o agente está usando (`/sessions/:id/browser`).
   *
   * 📐 A aba renderiza no TAMANHO DA GAVETA (o gateway ajusta a tela dela enquanto alguém olha): o site fica no layout que
   * cabe aqui, e um pixel da imagem é um pixel da aba. 🖱️ Com `interactive`, o clique, a rolagem e o teclado vão para a aba.
   */
  const props = defineProps<{ sessionId: string; interactive?: boolean }>()
  const emit = defineEmits<{ pick: [element: IPickedElement] }>()

  /** O elemento sob a seta (ver `ILiveBrowserElement` no gateway). */
  interface IPickedElement {
    tag: string
    selector: string
    text?: string
    html: string
    url?: string
    rect: { x: number; y: number; width: number; height: number }
    /** 📸 O print do elemento (PNG em base64), quando escolhido. */
    image?: string
  }

  /** ⏱️ Quanto um lote de entrada pode demorar antes de o seguinte sair sem ele. */
  const INPUT_TIMEOUT_MS = 5000
  /** O maior lote de uma vez (o servidor aceita até 200). */
  const MAX_BATCH = 200

  const live = ref<boolean>()
  /** 🗂️ As abas do navegador do agente; clicar mostra outra (o agente segue na dele). */
  const tabs = ref<Array<{ id: string; title: string; url: string }>>([])
  const currentTab = ref<string>()
  const tabLabel = (tab: { title: string; url: string }) => tab.title || (tab.url === 'about:blank' ? 'Nova aba' : tab.url.replace(/^https?:\/\//, ''))
  const activeIndex = computed(() => tabs.value.findIndex((tab) => tab.id === currentTab.value))
  const tabKeys = () => ({
    count: tabs.value.length,
    select: (index: number) => {
      const tab = tabs.value[index]
      if (tab) send({ type: 'tab-select', targetId: tab.id })
    },
    close: (index: number) => {
      const tab = tabs.value[index]
      if (tab && props.interactive && tabs.value.length > 1) send({ type: 'tab-close', targetId: tab.id })
    },
  })
  const frame = ref<{ src: string; url?: string; title?: string; width?: number; height?: number; seq?: number }>()
  const error = ref<string>()
  const screen = ref<HTMLElement>()
  /** ⌨️ O campo invisível que recebe o foco da tela: é nele que o sistema compõe acento, ç, til e IME. */
  const typing = ref<HTMLTextAreaElement>()
  const focused = ref(false)
  let abort: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined

  const base = () => `/sessions/${encodeURIComponent(props.sessionId)}/browser`

  /** 🚦 O quadro apareceu (ou não decodificou): confirma, e o servidor manda o próximo. Sem isso, ele manda no ritmo da rede. */
  function frameShown() {
    const seq = frame.value?.seq
    if (seq) useConversationsStore().ackChannel(`browser:${props.sessionId}`, seq)
  }

  async function connect(sessionId: string) {
    abort?.abort()
    clearTimeout(retry)
    const controller = new AbortController()
    abort = controller
    error.value = undefined
    try {
      // Pelo stream da caixa de entrada (uma conexão a menos); sem ele, o endpoint do navegador, como antes.
      await watchLive(
        `browser:${sessionId}`,
        `/sessions/${encodeURIComponent(sessionId)}/browser`,
        (type, payload) => {
          const data = payload as {
            live?: boolean
            data?: string
            url?: string
            title?: string
            width?: number
            height?: number
            seq?: number
            tabs?: Array<{ id: string; title: string; url: string }>
            current?: string
          }
          if (type === 'browser.tabs') {
            tabs.value = data.tabs ?? []
            currentTab.value = data.current
          } else if (type === 'browser.state') {
            if (!data.live) tabs.value = []
            live.value = !!data.live
            // Navegador novo (ou o mesmo, numa conexão nova): ele ainda não sabe o tamanho da gaveta.
            if (data.live) sendViewport()
          } else if (type === 'browser.frame' && data.data) {
            live.value = true
            frame.value = { src: `data:image/jpeg;base64,${data.data}`, url: data.url, title: data.title, width: data.width, height: data.height, seq: data.seq }
          }
        },
        controller.signal,
        { ack: true },
      )
    } catch (failure) {
      if (controller.signal.aborted) return
      error.value = failure instanceof Error ? failure.message : 'A conexão caiu.'
    }
    // O stream fechou (o gateway reiniciou, a credencial foi conferida de novo): tenta de novo em instantes.
    if (!controller.signal.aborted) retry = setTimeout(() => void connect(sessionId), 3000)
  }

  // 📐 O tamanho da gaveta vai para a aba (com uma folga entre um arrasto e outro).
  let sizeTimer: ReturnType<typeof setTimeout> | undefined
  function sendViewport() {
    clearTimeout(sizeTimer)
    sizeTimer = setTimeout(() => {
      const box = screen.value?.getBoundingClientRect()
      if (!box || box.width < 50 || box.height < 50 || !live.value) return
      void api(`${base()}/viewport`, { method: 'POST', body: { width: Math.floor(box.width), height: Math.floor(box.height), scale: window.devicePixelRatio || 1 } }).catch(
        () => undefined,
      )
    }, 200)
  }
  let observer: ResizeObserver | undefined
  onMounted(() => {
    observer = new ResizeObserver(() => sendViewport())
    if (screen.value) observer.observe(screen.value)
  })

  /**
   * 🖱️ A entrada vai em LOTES, na ordem da pessoa: um pedido no ar por vez, e o que ela faz enquanto ele está no ar segue
   * junto no próximo. Antes era um pedido por tecla, cada um esperando o anterior voltar: com a aba lenta, 15 teclas viravam
   * 1 minuto. ⏱️ Cada lote tem tempo limite: um que não volta é cancelado e o seguinte sai — nada trava a interação.
   */
  let buffered: Array<{ event: Record<string, unknown>; then?: (result: { editable?: boolean } | undefined) => void }> = []
  let flying = false
  function send(event: Record<string, unknown>, then?: (result: { editable?: boolean } | undefined) => void) {
    if (!props.interactive || !live.value) return
    buffered.push({ event, then })
    void flush()
  }
  async function flush() {
    if (flying || !buffered.length) return
    const batch = buffered.splice(0, MAX_BATCH)
    // O movimento e a rolagem acumulados saem neste lote: os próximos começam outro.
    for (const item of batch) {
      if (item.event === pendingWheel) pendingWheel = undefined
      if (item.event === pendingMove) pendingMove = undefined
    }
    flying = true
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    // O tempo limite vence mesmo o pedido que ignora o cancelamento.
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('timeout'))
      }, INPUT_TIMEOUT_MS)
    })
    const started = performance.now()
    try {
      const reply = await Promise.race([
        api<{ results?: Array<{ editable?: boolean } | undefined>; ms?: number }>(`${base()}/input`, {
          method: 'POST',
          body: { events: batch.map((item) => item.event) },
          signal: controller.signal,
        }),
        expired,
      ])
      batch.forEach((item, index) => item.then?.(reply.results?.[index] ?? undefined))
      // 📏 A medição: o lote inteiro (ida, aba e volta) e a parte da aba. Acima de 1 s, vai para o console.
      const total = Math.round(performance.now() - started)
      if (total >= 1000) console.warn(`[navegador ao vivo] ${batch.length} evento(s): ${total} ms no total, ${reply.ms ?? '?'} ms no servidor`)
    } catch {
      // Lote perdido (tempo esgotado ou erro): os seguintes saem mesmo assim.
    } finally {
      clearTimeout(timer)
      flying = false
      void flush()
    }
  }

  /**
   * ⌨️ NO TOQUE (celular), o teclado só abre quando a pessoa pede: o iPhone abre o teclado a cada foco num campo, e o
   * foco ia para o campo invisível a cada clique — até num botão. O botão do teclado acende quando o clique caiu num campo
   * de texto da página; no computador, nada muda (o clique segue focando o campo).
   */
  const touchOnly = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  const wantsKeyboard = ref(false)
  function openKeyboard() {
    wantsKeyboard.value = false
    typing.value?.focus()
  }

  /** Do ponto na imagem para o pixel da aba (a imagem pode estar menor que a aba enquanto a gaveta muda de tamanho). */
  function point(event: MouseEvent): { x: number; y: number } | undefined {
    return pointAt(event.currentTarget as HTMLElement, event.clientX, event.clientY)
  }
  function pointAt(image: HTMLElement, clientX: number, clientY: number): { x: number; y: number } | undefined {
    const box = image.getBoundingClientRect()
    if (!box.width || !box.height) return undefined
    const width = frame.value?.width ?? box.width
    const height = frame.value?.height ?? box.height
    return { x: ((clientX - box.left) * width) / box.width, y: ((clientY - box.top) * height) / box.height }
  }

  const modifiers = (event: KeyboardEvent | MouseEvent) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)

  // 🧭 A barra: voltar, avançar, recarregar e o endereço (Enter navega).
  const address = ref('')
  const editing = ref(false)
  watch(
    () => frame.value?.url,
    (url) => {
      if (!editing.value) address.value = url ?? ''
    },
  )
  /** Sem esquema, https (o gateway confere de novo). */
  const normalize = (raw: string) => (/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)

  // 🙋 Sem navegador aberto, a PESSOA abre o dela (para entrar num site); o agente usa este mesmo depois.
  const opening = ref(false)
  const openError = ref<string>()
  async function openBrowser(url?: string) {
    if (!props.interactive || opening.value) return
    opening.value = true
    openError.value = undefined
    try {
      await api(`${base()}/open`, { method: 'POST', body: url ? { url } : {} })
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : undefined
      openError.value =
        code === 'browser_unavailable'
          ? 'Este servidor não tem um navegador instalado.'
          : code === 'browser_disabled'
            ? 'O navegador está desligado neste servidor.'
            : code === 'url_blocked'
              ? 'Este endereço não abre no navegador.'
              : failure instanceof Error
                ? failure.message
                : 'Não foi possível abrir o navegador.'
    } finally {
      opening.value = false
    }
  }

  function go() {
    const url = address.value.trim()
    editing.value = false
    if (!url) return
    if (live.value) send({ type: 'navigate', url })
    else void openBrowser(normalize(url))
  }

  // 🎯 A seta: passar o mouse destaca o elemento; o clique o manda para a conversa.
  const picking = ref(false)
  const hover = ref<{ left: number; top: number; width: number; height: number; label: string }>()
  let inspectAt = 0
  async function inspect(event: MouseEvent, shot = false): Promise<IPickedElement | undefined> {
    const at = point(event)
    if (!at) return undefined
    const result = await api<{ element: IPickedElement | null }>(`${base()}/inspect`, { method: 'POST', body: { ...at, ...(shot ? { shot: true } : {}) } }).catch(() => undefined)
    return result?.element ?? undefined
  }
  async function hoverPick(event: MouseEvent) {
    const now = Date.now()
    if (now - inspectAt < 120) return
    inspectAt = now
    const image = event.currentTarget as HTMLElement
    const element = await inspect(event)
    if (!element || !picking.value) return void (hover.value = undefined)
    const box = image.getBoundingClientRect()
    const ratio = box.width / (frame.value?.width ?? box.width)
    hover.value = {
      left: element.rect.x * ratio,
      top: element.rect.y * ratio,
      width: element.rect.width * ratio,
      height: element.rect.height * ratio,
      label: element.selector.split(' > ').pop() ?? element.tag,
    }
  }
  async function choose(event: MouseEvent) {
    const element = await inspect(event, true)
    picking.value = false
    hover.value = undefined
    if (element) emit('pick', element)
  }
  function togglePick() {
    picking.value = !picking.value
    hover.value = undefined
  }

  function onClick(event: MouseEvent) {
    if (dragged) {
      dragged = false
      return
    }
    if (picking.value) return void choose(event)
    if (touchOnly) typing.value?.blur()
    else typing.value?.focus()
    const at = point(event)
    if (at)
      send(
        {
          type: 'click',
          ...at,
          button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
          clickCount: Math.min(3, event.detail || 1),
          modifiers: modifiers(event),
          ...(touchOnly ? { probe: true } : {}),
        },
        (result) => {
          if (touchOnly) wantsKeyboard.value = !!result?.editable
        },
      )
  }

  /**
   * 🖱️ O movimento que ainda espera a vez na fila: o próximo só troca o ponto dele. Antes, cada movimento entrava na fila
   * (um pedido por vez) e o clique esperava atrás de todos, na rede lenta, segundos.
   */
  let pendingMove: { type: 'move'; x: number; y: number } | undefined
  let lastMove = 0
  function onMove(event: MouseEvent) {
    if (picking.value) return void hoverPick(event)
    const now = Date.now()
    if (now - lastMove < 80) return
    lastMove = now
    const at = point(event)
    if (!at) return
    if (pendingMove) Object.assign(pendingMove, at)
    else {
      pendingMove = { type: 'move', ...at }
      send(pendingMove)
    }
  }

  /** 🛞 A rolagem que ainda espera a vez na fila: a próxima soma nela em vez de entrar atrás. */
  let pendingWheel: { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number } | undefined
  let wheel = { x: 0, y: 0, dx: 0, dy: 0 }
  let wheelTimer: ReturnType<typeof setTimeout> | undefined
  function onWheel(event: WheelEvent) {
    if (!props.interactive || !live.value) return
    event.preventDefault()
    const at = point(event)
    if (!at) return
    scroll(at, event.deltaX, event.deltaY)
  }
  function scroll(at: { x: number; y: number }, deltaX: number, deltaY: number) {
    wheel = { x: at.x, y: at.y, dx: wheel.dx + deltaX, dy: wheel.dy + deltaY }
    if (wheelTimer) return
    wheelTimer = setTimeout(() => {
      wheelTimer = undefined
      if (pendingWheel) {
        pendingWheel.x = wheel.x
        pendingWheel.y = wheel.y
        pendingWheel.deltaX += wheel.dx
        pendingWheel.deltaY += wheel.dy
      } else if (props.interactive && live.value) {
        pendingWheel = { type: 'wheel', x: wheel.x, y: wheel.y, deltaX: wheel.dx, deltaY: wheel.dy }
        send(pendingWheel)
      }
      wheel = { x: 0, y: 0, dx: 0, dy: 0 }
    }, 50)
  }

  /**
   * 👆 ROLAR COM O DEDO (celular): a imagem não rola sozinha (`touch-none`); arrastar vira a roda do mouse na aba, no
   * sentido do dedo (subir o dedo desce a página). Um toque sem arrastar segue como clique; depois de arrastar, o clique
   * que o navegador gera no fim do toque é ignorado.
   */
  let touch: { x: number; y: number; moved: boolean } | undefined
  let dragged = false
  function onTouchStart(event: TouchEvent) {
    const finger = event.touches[0]
    touch = event.touches.length === 1 && finger ? { x: finger.clientX, y: finger.clientY, moved: false } : undefined
    dragged = false
  }
  function onTouchMove(event: TouchEvent) {
    const finger = event.touches[0]
    if (!touch || !finger || !props.interactive || !live.value) return
    const dx = touch.x - finger.clientX
    const dy = touch.y - finger.clientY
    if (!touch.moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return
    touch.moved = true
    event.preventDefault()
    const image = event.currentTarget as HTMLElement
    const at = pointAt(image, finger.clientX, finger.clientY)
    if (!at) return
    const box = image.getBoundingClientRect()
    const ratio = box.width ? (frame.value?.width ?? box.width) / box.width : 1
    scroll(at, dx * ratio, dy * ratio)
    touch = { x: finger.clientX, y: finger.clientY, moved: true }
  }
  function onTouchEnd() {
    dragged = !!touch?.moved
    touch = undefined
  }

  let composing = false
  /**
   * ⌨️ Só as teclas que não escrevem (Enter, apagar, setas...) e os atalhos com Ctrl/Cmd vão como tecla. O que escreve fica
   * para o campo invisível (`onInput`): tecla morta, Option no Mac e IME só viram texto lá — por tecla, o acento se perdia e o
   * ç ia com Alt, como atalho.
   */
  function onKey(event: KeyboardEvent) {
    if (!props.interactive || !live.value) return
    if (event.isComposing || composing) return
    if (picking.value && event.key === 'Escape') {
      event.preventDefault()
      return togglePick()
    }
    // Colar: o evento `paste` traz o texto.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') return
    if (!isControlKey(event.key) && !event.metaKey && !event.ctrlKey) return
    event.preventDefault()
    const keyCode = keyCodeOf(event)
    const text = event.metaKey || event.ctrlKey ? undefined : event.key === 'Enter' ? '\r' : undefined
    send({ type: 'key', key: event.key, code: event.code, keyCode, text, modifiers: modifiers(event) })
  }

  // ✍️ O texto do campo invisível vai inteiro para a aba (`Input.insertText`); durante a composição, espera o fim.
  function flushTyping() {
    const field = typing.value
    if (!field || !field.value) return
    const text = field.value
    field.value = ''
    if (props.interactive && live.value) send({ type: 'text', text })
  }
  function onInput(event: Event) {
    if (composing || (event as InputEvent).isComposing) return
    flushTyping()
  }
  function onCompositionEnd() {
    composing = false
    flushTyping()
  }
  function onPaste(event: ClipboardEvent) {
    if (!props.interactive || !live.value) return
    const text = event.clipboardData?.getData('text')
    if (!text) return
    event.preventDefault()
    send({ type: 'text', text })
  }

  watch(
    () => props.sessionId,
    (id) => {
      frame.value = undefined
      live.value = undefined
      if (!document.hidden) void connect(id)
    },
    { immediate: true },
  )
  /**
   * 🙈 Janela escondida (minimizada, outro app na frente, aba em segundo plano): o vídeo para, e volta quando ela aparece.
   * Só a tela deixa de receber; o navegador segue aberto para o agente.
   */
  function onVisibility() {
    if (document.hidden) {
      abort?.abort()
      clearTimeout(retry)
      abort = undefined
    } else if (!abort) void connect(props.sessionId)
  }
  document.addEventListener('visibilitychange', onVisibility)

  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibility)
    abort?.abort()
    clearTimeout(retry)
    clearTimeout(sizeTimer)
    observer?.disconnect()
  })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col" data-test="live-browser" data-no-pull>
    <div v-if="tabs.length" class="mk-tabs flex h-8 shrink-0" data-test="live-browser-tabs">
      <div class="flex min-w-0 flex-1 overflow-x-auto" role="tablist">
        <div
          v-for="(tab, tabIndex) in tabs"
          :key="tab.id"
          role="tab"
          :aria-selected="tab.id === currentTab"
          :aria-label="tabLabel(tab)"
          aria-keyshortcuts="Delete"
          :tabindex="tabIndexOf(tabIndex, activeIndex)"
          class="mk-editor-tab group flex max-w-52 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 pr-1 pl-3 text-xs"
          :class="{ 'mk-editor-tab-on': tab.id === currentTab }"
          :title="`${tab.url} · Delete fecha a aba`"
          data-test="live-browser-tab"
          @click="send({ type: 'tab-select', targetId: tab.id })"
          @keydown="onTabKey($event, tabIndex, tabKeys())"
          @auxclick.middle.prevent="tabs.length > 1 && send({ type: 'tab-close', targetId: tab.id })"
        >
          <span class="min-w-0 truncate">{{ tabLabel(tab) }}</span>
          <IconButton
            v-if="interactive && tabs.length > 1"
            class="mk-hover rounded"
            :label="`Fechar ${tabLabel(tab)}`"
            tabindex="-1"
            data-test="live-browser-tab-close"
            @click.stop="send({ type: 'tab-close', targetId: tab.id })"
          >
            <Icon name="x" class="h-3 w-3" />
          </IconButton>
        </div>
      </div>
      <IconButton v-if="interactive" class="mk-muted mk-hover" label="Nova aba" data-test="live-browser-tab-new" @click="send({ type: 'tab-new' })">
        <Icon name="plus" class="h-4 w-4" />
      </IconButton>
    </div>
    <div class="flex items-center gap-1 px-2 py-1.5" data-test="live-browser-bar">
      <span
        class="h-2 w-2 shrink-0 rounded-full"
        :class="live ? 'animate-pulse bg-emerald-400' : 'bg-zinc-600'"
        :title="live ? 'Ao vivo' : 'Navegador fechado'"
        aria-hidden="true"
        data-test="live-browser-state"
      />
      <span class="sr-only" role="status" data-test="live-browser-state-text">{{ live ? 'Ao vivo' : 'Navegador fechado' }}</span>
      <IconButton class="bar-btn" label="Voltar" :disabled="!interactive || !live" data-test="live-browser-back" @click="send({ type: 'back' })">
        <Icon name="back" class="h-4 w-4" />
      </IconButton>
      <IconButton class="bar-btn" label="Avançar" :disabled="!interactive || !live" data-test="live-browser-forward" @click="send({ type: 'forward' })">
        <Icon name="forward" class="h-4 w-4" />
      </IconButton>
      <IconButton class="bar-btn" label="Recarregar" :disabled="!interactive || !live" data-test="live-browser-reload" @click="send({ type: 'reload' })">
        <Icon name="refresh" class="h-4 w-4" />
      </IconButton>
      <input
        v-model="address"
        type="text"
        spellcheck="false"
        autocomplete="off"
        class="h-8 min-w-0 flex-1 rounded-full bg-zinc-900 px-3 text-center font-mono text-xs text-zinc-300 outline-none focus:bg-zinc-800 focus:text-left"
        :readonly="!interactive"
        :placeholder="interactive && !live ? 'Digite um endereço para abrir o navegador' : 'endereço'"
        data-test="live-browser-url"
        @focus="((editing = true), ($event.target as HTMLInputElement).select())"
        @blur="((editing = false), (address = frame?.url ?? ''))"
        @keydown.enter.prevent="go"
        @keydown.escape="($event.target as HTMLInputElement).blur()"
      />
      <IconButton
        class="bar-btn"
        :class="{ 'bg-emerald-500/20 text-emerald-300': picking }"
        label="Escolher um elemento da página para a conversa"
        :disabled="!interactive || !live"
        data-test="live-browser-pick"
        @click="togglePick"
      >
        <Icon name="pick" class="h-4 w-4" />
      </IconButton>
      <button
        v-if="touchOnly && interactive"
        type="button"
        class="bar-btn"
        :class="{ 'animate-pulse bg-emerald-500/20 text-emerald-300': wantsKeyboard }"
        title="Abrir o teclado para digitar na página"
        aria-label="Abrir o teclado"
        :disabled="!live"
        data-test="live-browser-keyboard"
        @click="openKeyboard"
      >
        <Icon name="keyboard" class="h-4 w-4" />
      </button>
    </div>
    <BrowserProfilePicker :session-id="sessionId" :live="live" :interactive="interactive" />
    <div
      ref="screen"
      class="relative min-h-0 flex-1 overflow-hidden border-t bg-zinc-900/50 outline-none"
      :class="focused && interactive && live ? 'border-emerald-500' : 'border-zinc-800'"
      data-test="live-browser-screen"
    >
      <textarea
        v-if="interactive"
        ref="typing"
        class="pointer-events-none absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent caret-transparent opacity-0 outline-none"
        aria-label="Digitar no navegador"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        spellcheck="false"
        tabindex="0"
        data-test="live-browser-typing"
        @focus="focused = true"
        @blur="focused = false"
        @keydown="onKey"
        @paste="onPaste"
        @input="onInput"
        @compositionstart="composing = true"
        @compositionend="onCompositionEnd"
      />
      <img
        v-if="frame"
        :src="frame.src"
        :alt="frame.title ?? 'Tela do navegador'"
        draggable="false"
        class="block w-full touch-none select-none"
        :class="[{ 'opacity-50': live === false }, picking ? 'cursor-crosshair' : interactive && live ? 'cursor-pointer' : '']"
        data-test="live-browser-frame"
        @load="frameShown"
        @error="frameShown"
        @click="onClick"
        @contextmenu.prevent="onClick"
        @mousemove="onMove"
        @wheel="onWheel"
        @touchstart="onTouchStart"
        @touchmove="onTouchMove"
        @touchend="onTouchEnd"
        @touchcancel="onTouchEnd"
        @mouseleave="hover = undefined"
      />
      <div
        v-if="picking && hover"
        class="pointer-events-none absolute border-2 border-emerald-400 bg-emerald-400/10"
        :style="{ left: `${hover.left}px`, top: `${hover.top}px`, width: `${hover.width}px`, height: `${hover.height}px` }"
        data-test="live-browser-highlight"
      >
        <span class="absolute -top-5 left-0 rounded bg-emerald-500 px-1 font-mono text-[10px] whitespace-nowrap text-zinc-950">{{ hover.label }}</span>
      </div>
      <span v-if="frame && live === false" class="absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-zinc-900/90 px-3 py-1 text-xs text-zinc-400">
        O navegador fechou: esta é a última tela.
      </span>
      <span
        v-if="openError && frame"
        class="absolute top-2 left-1/2 -translate-x-1/2 rounded-full bg-red-500/90 px-3 py-1 text-xs text-zinc-950"
        role="alert"
        data-test="live-browser-open-error"
      >
        {{ openError }}
      </span>
      <span v-if="picking" class="absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-emerald-500/90 px-3 py-1 text-xs text-zinc-950">
        Clique num elemento · Esc cancela
      </span>
      <div v-else-if="!frame && interactive && !live" class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-test="live-browser-empty">
        <button
          type="button"
          class="btn btn-primary"
          :disabled="opening"
          data-test="live-browser-open"
          @click="openBrowser()"
        >
          Abrir navegador
        </button>
        <p class="max-w-xs text-sm text-zinc-400">Você pode entrar nos sites aqui; o agente usa este mesmo navegador, já logado.</p>
        <p v-if="openError" class="max-w-xs text-xs text-red-400" role="alert" data-test="live-browser-open-error">{{ openError }}</p>
      </div>
      <p v-else-if="!frame" class="p-6 text-center text-sm text-zinc-500" :role="error ? 'alert' : undefined" data-test="live-browser-message">
        {{ error ?? (live ? 'Esperando a primeira imagem…' : 'O navegador aparece aqui quando o agente abrir uma página.') }}
      </p>
    </div>
  </div>
</template>

<style scoped>
  .bar-btn {
    display: grid;
    height: 2rem;
    width: 2rem;
    flex-shrink: 0;
    place-items: center;
    border-radius: 9999px;
    color: rgb(161 161 170);
  }
  .bar-btn:hover:not(:disabled) {
    background: rgb(39 39 42);
    color: rgb(244 244 245);
  }
  .bar-btn:disabled {
    opacity: 0.4;
  }
</style>
