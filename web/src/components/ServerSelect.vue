<script setup lang="ts">
  import { computed, onMounted } from 'vue'
  import { serverList } from '@/lib/servers'
  import { ensureServers, remoteAvailable } from '@/lib/remoteServers'
  import { reportState } from '@/lib/reportRead'

  /**
   * 📊 Escolhe de qual servidor o relatório vem (app do Mac com 2 ou mais servidores). Vazio = o servidor da janela.
   * No navegador, ou com um servidor só, nada aparece.
   */
  const model = defineModel<string | undefined>({ default: undefined })
  const list = computed(() => (remoteAvailable() ? serverList.value : undefined))
  const shown = computed(() => (list.value?.servers.length ?? 0) >= 2)
  const label = (server: { name: string; local?: boolean }) => (server.local ? 'Este Mac' : server.name)
  const value = computed(() => model.value ?? list.value?.current ?? '')
  const note = computed(() => (!model.value ? '' : reportState.value === 'login' ? 'entrar' : reportState.value === 'offline' ? 'fora do ar' : ''))

  onMounted(() => void ensureServers())
  function pick(event: Event) {
    const id = (event.target as HTMLSelectElement).value
    model.value = id === list.value?.current ? undefined : id
  }
</script>

<template>
  <span v-if="shown" class="flex items-center gap-2 text-sm">
    <select class="h-9 rounded-full bg-zinc-900 px-3 text-zinc-200 ring-1 ring-zinc-800" aria-label="Servidor" :value="value" @change="pick">
      <option v-for="server in list!.servers" :key="server.id" :value="server.id">{{ label(server) }}</option>
    </select>
    <span v-if="note" class="text-amber-300" role="status">{{ note }}</span>
  </span>
</template>
