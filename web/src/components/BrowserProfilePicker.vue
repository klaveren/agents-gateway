<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { api, ApiError } from '@/lib/api'

  /**
   * 🌐 O perfil de login do navegador desta conversa: a PESSOA escolhe (o agente não troca). Cada perfil guarda os próprios
   * logins e uma conversa por vez o usa. Só aparece quando o agente guarda login (`browser.keepLogin`). Trocar com o
   * navegador aberto o gateway recusa: feche-o antes (o seletor já fica desligado).
   */
  const props = defineProps<{ sessionId: string; live?: boolean; interactive?: boolean }>()

  interface IProfileInfo {
    name: string
    holder?: string
    holderTitle?: string
  }
  interface IProfilesView {
    keepLogin: boolean
    current: string
    profiles: IProfileInfo[]
  }

  const NEW = '__new__'
  const view = ref<IProfilesView>()
  const creating = ref(false)
  const draft = ref('')
  const note = ref<string>()
  const busy = ref(false)

  const base = () => `/sessions/${encodeURIComponent(props.sessionId)}`

  async function load() {
    try {
      const result = await api<IProfilesView>(`${base()}/browser/profiles`)
      view.value = result && result.keepLogin ? result : undefined
    } catch {
      view.value = undefined
    }
  }
  watch(() => props.sessionId, load, { immediate: true })
  // O navegador fechou ou abriu: quem segura cada perfil mudou.
  watch(() => props.live, load)

  const label = (info: IProfileInfo) => (info.holder && info.holder !== props.sessionId ? `${info.name} — em uso na conversa ${info.holderTitle || info.holder}` : info.name)
  const locked = computed(() => !props.interactive || !!props.live || busy.value)

  async function choose(profile: string) {
    busy.value = true
    note.value = undefined
    try {
      await api(`${base()}/browser-profile`, { method: 'PUT', body: { profile } })
      creating.value = false
      draft.value = ''
    } catch (error: unknown) {
      note.value =
        error instanceof ApiError && error.code === 'browser_in_use'
          ? 'Feche o navegador desta conversa para trocar o perfil.'
          : error instanceof Error
            ? error.message
            : String(error)
    } finally {
      busy.value = false
      await load()
    }
  }

  function onSelect(event: Event) {
    const value = (event.target as HTMLSelectElement).value
    if (value === NEW) {
      creating.value = true
      ;(event.target as HTMLSelectElement).value = view.value?.current ?? 'principal'
      return
    }
    void choose(value)
  }
</script>

<template>
  <div v-if="view" class="flex flex-wrap items-center gap-2 px-2 pb-1.5 text-xs text-zinc-400" data-test="browser-profile">
    <label class="flex min-w-0 items-center gap-1.5">
      <span class="shrink-0">Perfil:</span>
      <select
        class="h-8 min-w-0 max-w-full rounded-md bg-zinc-900 px-2 text-zinc-200 outline-none focus:bg-zinc-800 disabled:opacity-50"
        :value="view.current"
        :disabled="locked"
        :title="live ? 'Feche o navegador para trocar o perfil' : 'Cada perfil guarda os próprios logins'"
        data-test="browser-profile-select"
        @change="onSelect"
      >
        <option v-for="info in view.profiles" :key="info.name" :value="info.name" :disabled="!!info.holder && info.holder !== sessionId">{{ label(info) }}</option>
        <option :value="NEW">Novo perfil…</option>
      </select>
    </label>
    <form v-if="creating" class="flex items-center gap-1.5" data-test="browser-profile-new" @submit.prevent="draft.trim() && choose(draft.trim())">
      <input
        v-model="draft"
        type="text"
        maxlength="40"
        aria-label="Nome do perfil"
        placeholder="Nome (ex.: Reservas)"
        class="h-8 w-40 rounded-md bg-zinc-900 px-2 text-zinc-200 outline-none focus:bg-zinc-800"
        data-test="browser-profile-name"
      />
      <button type="submit" class="btn btn-secondary btn-sm" :disabled="!draft.trim() || locked" data-test="browser-profile-create">Criar</button>
      <button type="button" class="btn btn-ghost btn-sm" @click="creating = false">Cancelar</button>
    </form>
    <span v-if="live" class="text-zinc-400" data-test="browser-profile-locked">Feche o navegador para trocar.</span>
    <span v-if="note" class="text-amber-300" data-test="browser-profile-note">{{ note }}</span>
  </div>
</template>
