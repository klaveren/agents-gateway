<script setup lang="ts">
  import { computed, onBeforeUnmount, ref } from 'vue'
  import { ago, span } from '@/lib/format'
  import type { IWatchItem } from '@/lib/types'
  import ConfirmDialog from './ConfirmDialog.vue'
  import Icon from './Icon.vue'

  /**
   * As vigias armadas na conversa (`watch_start`, `wake_me`), o detalhe da guia "Vigias" da `ConversationBar`: o que o
   * gateway está esperando por ela. É a prova de que o "eu te aviso" do agente tem algo conferindo de verdade.
   * ⚖️ Cancelar pede confirmação: a vigia cancelada não avisa ninguém, nem o agente.
   */
  const props = defineProps<{ items: IWatchItem[]; stop: (watchId: string) => Promise<boolean>; open: boolean }>()

  /** O relógio da faixa: "há 2 min" e "prazo em 58 min" andam sem reler o servidor. */
  const now = ref(new Date())
  const clock = setInterval(() => (now.value = new Date()), 30_000)
  onBeforeUnmount(() => clearInterval(clock))

  const wakes = (watch: IWatchItem) => watch.kind === 'timer' || watch.kind === 'review'
  function detail(watch: IWatchItem): string {
    const left = new Date(watch.deadlineAt).getTime() - now.value.getTime()
    const parts = [ago(watch.createdAt, now.value)]
    if (wakes(watch)) parts.push(left > 0 ? `acorda em ${span(left)}` : 'acordando')
    else {
      if (watch.everySeconds) parts.push(`confere a cada ${span(watch.everySeconds * 1000)}`)
      parts.push(left > 0 ? `prazo em ${span(left)}` : 'prazo vencido')
    }
    return parts.join(' · ')
  }

  const next = computed(() => [...props.items].sort((a, b) => new Date(a.deadlineAt).getTime() - new Date(b.deadlineAt).getTime())[0])
  /** "1 despertador · acorda em 29 min": quantos e quando acorda o próximo. */
  const summary = computed(() => {
    if (!next.value) return ''
    const timers = props.items.filter(wakes).length
    const watching = props.items.length - timers
    const count = [timers ? `${timers} ${timers > 1 ? 'despertadores' : 'despertador'}` : '', watching ? `${watching} ${watching > 1 ? 'vigias' : 'vigia'}` : '']
      .filter(Boolean)
      .join(' · ')
    return `${count} · ${detail(next.value).split(' · ').slice(-1)[0]}`
  })
  const iconOf = (watch: IWatchItem) => (wakes(watch) ? 'clock' : watch.kind === 'browser' ? 'globe' : 'refresh')
  const kindOf = (watch: IWatchItem) => (wakes(watch) ? 'Despertador' : watch.kind === 'browser' ? 'Vigiando o título da aba' : 'Vigiando')

  const asking = ref<IWatchItem>()
  const busy = ref(false)

  async function confirm() {
    if (!asking.value || busy.value) return
    busy.value = true
    try {
      await props.stop(asking.value.id)
    } finally {
      busy.value = false
      asking.value = undefined
    }
  }
</script>

<template>
  <div v-if="open" data-test="watches">
    <p class="mb-1.5 text-xs text-zinc-500" data-test="watches-summary">{{ summary }}</p>
    <ul class="flex max-h-60 flex-col gap-1 overflow-y-auto">
      <li v-for="watch in items" :key="watch.id" class="flex items-center gap-2 py-0.5">
        <Icon :name="iconOf(watch)" class="h-3.5 w-3.5 shrink-0 text-zinc-500" :aria-label="kindOf(watch)" />
        <span
          class="max-w-[50%] shrink-0 truncate text-[13px] font-medium text-zinc-200"
          :title="watch.command ?? (watch.titleMatches ? `Título da aba: ${watch.titleMatches}` : undefined)"
        >
          {{ watch.label }}
        </span>
        <span class="min-w-0 flex-1 truncate text-xs text-zinc-500">{{ detail(watch) }}</span>
        <button type="button" class="btn btn-ghost btn-sm shrink-0" @click="asking = watch">Desligar</button>
      </li>
    </ul>
    <ConfirmDialog
      :open="!!asking"
      :title="asking && wakes(asking) ? 'Desligar o despertador?' : 'Parar de vigiar?'"
      :message="`“${asking?.label ?? ''}”: o gateway para de esperar, e o agente não é avisado.`"
      :action="asking && wakes(asking) ? 'Desligar' : 'Parar de vigiar'"
      tone="neutral"
      :busy="busy"
      busy-label="Parando…"
      @confirm="confirm"
      @cancel="asking = undefined"
    />
  </div>
</template>
