<script setup lang="ts">
  import { nextTick, ref, watch } from 'vue'
  import Icon from './Icon.vue'

  export interface IEditorFolder {
    /** `@main` (o checkout principal) ou o nome da worktree. */
    id: string
    name: string
    branch?: string
    main: boolean
    /** A pasta em que a conversa foi aberta. */
    current: boolean
    writable: boolean
  }

  /**
   * 🌳 O seletor de pasta do editor: o botão mostra o branch da pasta aberta; abre a lista do checkout principal e das
   * worktrees do repositório (cada uma com o branch e a marca da aberta). No computador é um menu acima da barra de
   * status; no celular, uma folha por baixo (alvos de 40 px, acima do indicador de início).
   */
  const props = defineProps<{ folders: readonly IEditorFolder[]; selected: string; label?: string; detached?: boolean; upstream?: string }>()
  const emit = defineEmits<{ select: [id: string] }>()
  const open = ref(false)
  const trigger = ref<HTMLButtonElement>()
  const sheet = ref<HTMLElement>()

  /** Foco: ao abrir vai para a pasta aberta (ou a primeira); ao fechar volta para o botão. */
  watch(open, async (isOpen, wasOpen) => {
    if (isOpen) {
      await nextTick()
      const options = Array.from(sheet.value?.querySelectorAll<HTMLElement>('[data-test="files-folder-option"]') ?? [])
      ;(options.find((option) => option.getAttribute('aria-current') === 'true') ?? options[0])?.focus()
    } else if (wasOpen) trigger.value?.focus()
  })

  function pick(id: string) {
    open.value = false
    if (id !== props.selected) emit('select', id)
  }
</script>

<template>
  <button
    ref="trigger"
    type="button"
    class="mk-hover flex min-h-8 items-center gap-1 rounded px-1 max-md:min-h-10"
    :title="upstream ? `${label} → ${upstream}` : 'Trocar a pasta do editor (checkout principal ou worktree)'"
    aria-haspopup="dialog"
    :aria-expanded="open"
    data-test="files-folder-button"
    @click="open = !open"
  >
    <Icon name="git" class="h-3.5 w-3.5" />
    <span v-if="label">{{ label }}</span>
    <span v-else-if="detached" class="mk-dim">HEAD solto</span>
    <span v-else class="mk-dim">pasta</span>
    <Icon name="chevron" class="h-3 w-3 -rotate-90 opacity-60" />
  </button>
  <!-- ⚠️ No `body`: a barra de status tem `overflow-hidden` e cortaria a lista. -->
  <Teleport to="body">
    <div v-if="open" ref="sheet" class="fixed inset-0 z-50" data-test="files-folder-sheet" @keydown.esc="open = false">
      <div class="absolute inset-0 bg-black/40 md:bg-transparent" @click="open = false" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Pastas do repositório"
        class="absolute inset-x-0 bottom-0 flex max-h-[70dvh] flex-col rounded-t-2xl border-t border-zinc-800 bg-zinc-900 pb-[max(var(--safe-bottom),0.5rem)] text-zinc-200 shadow-xl shadow-black/50 md:inset-x-auto md:bottom-8 md:left-3 md:w-80 md:rounded-lg md:border md:pb-1"
      >
        <p class="shrink-0 px-4 pt-3 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Pastas do repositório</p>
        <ul class="min-h-0 overflow-y-auto py-1">
          <li v-for="folder in folders" :key="folder.id">
            <button
              type="button"
              class="flex min-h-10 w-full items-center gap-2 px-4 py-1.5 text-left text-sm hover:bg-zinc-800 md:min-h-8 md:text-xs"
              :class="{ 'text-emerald-300': folder.id === selected }"
              :aria-current="folder.id === selected ? 'true' : undefined"
              data-test="files-folder-option"
              @click="pick(folder.id)"
            >
              <Icon name="check" class="h-3.5 w-3.5 shrink-0" :class="folder.id === selected ? '' : 'opacity-0'" />
              <span class="min-w-0 flex-1">
                <span class="block truncate">{{ folder.main ? `${folder.name} (principal)` : folder.name }}</span>
                <span class="block truncate text-xs text-zinc-500 md:text-[11px]">{{ folder.branch ?? 'HEAD solto' }}</span>
              </span>
              <span v-if="!folder.writable" class="shrink-0 rounded-full bg-zinc-800 px-2 text-[11px] leading-4 text-zinc-400">somente leitura</span>
              <span v-else-if="folder.current" class="shrink-0 text-[11px] text-zinc-500">da conversa</span>
            </button>
          </li>
        </ul>
      </div>
    </div>
  </Teleport>
</template>
