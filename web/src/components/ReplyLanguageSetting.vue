<script setup lang="ts">
  import { computed, ref } from 'vue'
  import { DEFAULT_REPLY_LANGUAGE, REPLY_LANGUAGES } from '@/lib/replyLanguages'
  import { useSettingsStore } from '@/stores/settings'

  /** 🌐 O idioma de resposta PADRÃO do sistema: vale para quem não escolheu o dele no Perfil. Salva na hora. */
  const settings = useSettingsStore()
  const value = computed(() => settings.current?.replyLanguage ?? DEFAULT_REPLY_LANGUAGE)
  const busy = ref(false)
  const error = ref<string>()
  const saved = ref(false)

  async function set(code: string): Promise<void> {
    if (busy.value) return
    busy.value = true
    error.value = undefined
    saved.value = false
    try {
      await settings.save({ replyLanguage: code })
      saved.value = true
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      busy.value = false
    }
  }
</script>

<template>
  <section class="card gap-3" data-test="reply-language-setting">
    <h2 class="card-title">Idioma de resposta</h2>
    <p class="text-xs text-zinc-400">
      Em que idioma os agentes respondem às pessoas. Cada conta pode escolher o seu no Perfil; quem não escolheu usa este. Salva ao escolher, sem depender do botão Salvar
      configurações.
    </p>
    <select
      aria-label="Idioma de resposta padrão"
      class="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 text-sm sm:w-64"
      data-test="reply-language-default"
      :value="value"
      :aria-busy="busy"
      @change="set(($event.target as HTMLSelectElement).value)"
    >
      <option v-for="option in REPLY_LANGUAGES" :key="option.code" :value="option.code">{{ option.label }}</option>
    </select>
    <p v-if="saved" class="text-xs text-success-300" role="status" data-test="reply-language-saved">Salvo.</p>
    <p v-if="error" class="text-xs text-rose-300" role="alert">{{ error }}</p>
  </section>
</template>
