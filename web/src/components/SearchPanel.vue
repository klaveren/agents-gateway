<script setup lang="ts">
  import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
  import { api } from '@/lib/api'
  import { shortTime } from '@/lib/format'
  import Icon from './Icon.vue'
  import IconButton from './ui/IconButton.vue'

  /**
   * 🔎 PESQUISAR NA CONVERSA: a faixa no alto, no desenho das delegações e dos despertadores. A frase é buscada no servidor
   * em todos os turnos (os que a tela ainda não carregou também), sem acento e sem caixa. Clicar num achado leva ao turno.
   */
  const props = defineProps<{ sessionId: string }>()
  const emit = defineEmits<{ go: [index: number]; close: [] }>()

  interface IHit {
    index: number
    at: string
    role: 'person' | 'agent'
    before: string
    match: string
    after: string
  }

  const query = ref('')
  const hits = ref<IHit[]>()
  const truncated = ref(false)
  const busy = ref(false)
  const error = ref<string>()
  const input = ref<HTMLInputElement>()

  let timer: ReturnType<typeof setTimeout> | undefined
  let asked = 0
  async function run(): Promise<void> {
    const phrase = query.value.trim()
    const mine = ++asked
    if (!phrase) {
      hits.value = undefined
      busy.value = false
      return
    }
    busy.value = true
    error.value = undefined
    try {
      const result = await api<{ hits: IHit[]; truncated?: boolean }>(`/conversations/${encodeURIComponent(props.sessionId)}/search`, { query: { q: phrase } })
      if (mine !== asked) return
      hits.value = result.hits
      truncated.value = !!result.truncated
    } catch (failure) {
      if (mine === asked) error.value = failure instanceof Error ? failure.message : 'Não foi possível pesquisar.'
    } finally {
      if (mine === asked) busy.value = false
    }
  }
  watch(query, () => {
    clearTimeout(timer)
    timer = setTimeout(() => void run(), 250)
  })
  watch(
    () => props.sessionId,
    () => {
      query.value = ''
      hits.value = undefined
    },
  )
  onBeforeUnmount(() => clearTimeout(timer))

  /** Foca a caixa (o ⌘F de novo com a faixa aberta também cai aqui). */
  async function focus(): Promise<void> {
    await nextTick()
    input.value?.focus()
    input.value?.select()
  }
  defineExpose({ focus })
</script>

<template>
  <div class="border-b border-zinc-800/80 bg-zinc-900/40 px-4 py-2 text-sm" data-test="search-panel">
    <div class="flex min-h-8 items-center gap-2">
      <Icon name="search" class="h-4 w-4 shrink-0 text-zinc-400" />
      <input
        ref="input"
        v-model="query"
        type="search"
        class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-zinc-400"
        placeholder="Pesquisar nesta conversa"
        aria-label="Pesquisar nesta conversa"
        data-test="search-input"
        @keydown.esc.prevent="emit('close')"
      />
      <span v-if="busy" class="shrink-0 text-xs text-zinc-400" role="status">Pesquisando…</span>
      <span v-else-if="hits" class="shrink-0 text-xs text-zinc-400" role="status" data-test="search-count">
        {{ hits.length }}{{ truncated ? '+' : '' }} {{ hits.length === 1 ? 'resultado' : 'resultados' }}
      </span>
      <IconButton class="text-zinc-400 hover:text-white" label="Fechar a pesquisa" @click="emit('close')">
        <Icon name="x" class="h-4 w-4" />
      </IconButton>
    </div>
    <p v-if="error" class="mt-1 text-xs text-rose-300" role="alert">{{ error }}</p>
    <ul v-else-if="hits?.length" class="mt-1.5 flex max-h-56 flex-col gap-0.5 overflow-y-auto" data-test="search-hits">
      <li v-for="hit in hits" :key="`${hit.index}-${hit.role}`">
        <button type="button" class="flex w-full items-baseline gap-2 rounded px-1 py-1 text-left hover:bg-zinc-800/70" data-test="search-hit" @click="emit('go', hit.index)">
          <span class="shrink-0 text-xs text-zinc-400">#{{ hit.index + 1 }} · {{ hit.role === 'person' ? 'pedido' : 'resposta' }} · {{ shortTime(hit.at) }}</span>
          <span class="min-w-0 flex-1 truncate text-xs text-zinc-300">
            {{ hit.before }}<mark class="rounded bg-amber-400/30 px-0.5 text-amber-100">{{ hit.match }}</mark>{{ hit.after }}
          </span>
        </button>
      </li>
    </ul>
    <p v-else-if="hits && !busy" class="mt-1 text-xs text-zinc-400" role="status">Nada encontrado.</p>
  </div>
</template>
