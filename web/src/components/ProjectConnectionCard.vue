<script setup lang="ts">
  import { computed, ref } from 'vue'
  import { changeLabel, originLabel, pendingWideningsText } from '@/lib/connection'
  import { fullTime } from '@/lib/format'
  import { useConnectionsStore } from '@/stores/connections'
  import ConfirmDialog from './ConfirmDialog.vue'
  import WideningConfirm from './WideningConfirm.vue'
  import ConnectionSecretsTable from './ConnectionSecretsTable.vue'

  /**
   * 🔌 O projeto conectado: de onde vem, a versão daqui e a da origem, o aviso de atualização (um só, sempre para a
   * última), o que não entrou e as variáveis que o projeto pede. O catálogo é só leitura: mudar é na origem.
   */
  const props = defineProps<{ projectId: string }>()
  const connections = useConnectionsStore()
  const connection = computed(() => connections.byProject.get(props.projectId))
  const busy = ref<'sync' | 'check' | 'token'>()
  const error = ref<string>()
  const note = ref<string>()
  const token = ref('')
  const askingToken = ref(false)
  const disconnecting = ref(false)
  /** O que a origem pede a mais: o `WideningConfirm` lê `key`/`description`. */
  const pending = computed(() => (connection.value?.pendingWidenings ?? []).map((item) => ({ key: item.ref, description: item.message })))

  const STATE = { ok: 'Conectado', offline: 'Origem fora do ar', unauthorized: 'Token não vale mais' } as const

  async function run(kind: 'sync' | 'check' | 'token', work: () => Promise<string | undefined>) {
    busy.value = kind
    error.value = undefined
    note.value = undefined
    try {
      note.value = await work()
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    } finally {
      busy.value = undefined
    }
  }

  const update = () =>
    run('sync', async () => {
      const result = await connections.sync(props.projectId)
      const removed = result.removed.length ? `, ${result.removed.length} removido(s)` : ''
      return `Atualizado para a v${result.version}: ${result.applied} item(ns) gravado(s)${removed}.`
    })
  const check = () =>
    run('check', async () => {
      await connections.check(props.projectId)
      return undefined
    })
  const saveToken = () =>
    run('token', async () => {
      await connections.replaceToken(props.projectId, token.value)
      token.value = ''
      askingToken.value = false
      return 'Token trocado.'
    })
  /** 🔄 Liga ou desliga a atualização automática; ligar com versão esperando já atualiza. */
  const toggleAuto = () =>
    run('check', async () => {
      await connections.setAutoUpdate(props.projectId, !connection.value?.autoUpdate)
      return undefined
    })
  const seen = () => void connections.markUpdateSeen(props.projectId).catch(() => undefined)

  async function disconnect() {
    disconnecting.value = false
    await run('check', async () => {
      await connections.disconnect(props.projectId)
      return 'Desconectado: o projeto agora é comum daqui.'
    })
  }
</script>

<template>
  <div v-if="connection" class="flex flex-col gap-3 rounded-xl border border-sky-500/30 bg-sky-500/5 p-3 text-sm" data-test="project-connection">
    <div class="flex flex-wrap items-center gap-2">
      <span class="badge badge-info">Conectado · só leitura</span>
      <span class="truncate text-xs text-zinc-400">
        origem
        <code class="text-zinc-200">{{ originLabel(connection.url) }}</code>
        · projeto
        <code class="text-zinc-200">{{ connection.remoteProjectId }}</code>
      </span>
      <span class="ml-auto text-xs" :class="connection.state === 'ok' ? 'text-success-300' : 'text-amber-300'">{{ STATE[connection.state] }}</span>
    </div>
    <p class="text-xs text-zinc-400">Agentes, skills, comandos, specs e regras vêm da origem. A mudança é feita lá e chega aqui pela atualização.</p>
    <p v-if="connection.state !== 'ok' && connection.lastError" class="text-xs text-amber-300">{{ connection.lastError }}</p>

    <label class="flex items-center gap-2 text-xs text-zinc-300">
      <button
        type="button"
        role="switch"
        :aria-checked="connection.autoUpdate"
        aria-label="Atualizar sozinho"
        class="switch shrink-0"
        :class="{ on: connection.autoUpdate }"
        :disabled="!!busy"
        data-test="connection-auto-update"
        @click="toggleAuto"
      >
        <span />
      </button>
      Atualizar sozinho: versão nova da origem entra assim que chega.
    </label>

    <div
      v-if="connection.lastUpdate && !connection.lastUpdate.seen"
      class="flex flex-col gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3"
      data-test="connection-updated"
    >
      <div class="flex flex-wrap items-center gap-2">
        <strong class="text-emerald-200">Atualizado: v{{ connection.lastUpdate.from }} → v{{ connection.lastUpdate.to }}</strong>
        <span class="text-xs text-zinc-400">{{ fullTime(connection.lastUpdate.at) }}</span>
        <button type="button" class="btn btn-ghost btn-sm ml-auto" @click="seen">Ok</button>
      </div>
      <ul class="flex flex-col gap-0.5 text-xs text-zinc-300">
        <li v-for="change in connection.lastUpdate.changes" :key="`${change.kind}/${change.id}`">{{ changeLabel(change) }}</li>
      </ul>
      <p v-if="connection.lastUpdate.changesTruncated" class="text-xs text-zinc-400">E mais mudanças.</p>
    </div>

    <p v-if="connection.updateAvailable && connection.autoUpdate && connection.lastError" class="text-xs text-amber-300" role="status">{{ connection.lastError }}</p>
    <!-- Um bloco só para o que espera: a atualização e/ou as ampliações. Ampliação só passa com uma caixa por item (o servidor confirma o conjunto inteiro). -->
    <div
      v-if="connection.updateAvailable || pending.length"
      class="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3"
      :data-test="connection.updateAvailable ? 'connection-update' : 'connection-widenings'"
    >
      <template v-if="connection.updateAvailable">
        <div class="flex flex-wrap items-center gap-2">
          <strong class="text-amber-200">Atualização disponível: v{{ connection.syncedVersion }} → v{{ connection.latestVersion }}</strong>
          <button v-if="!pending.length" type="button" class="btn btn-primary btn-sm ml-auto" :disabled="!!busy" @click="update">
            {{ busy === 'sync' ? 'Atualizando…' : 'Atualizar' }}
          </button>
        </div>
        <ul class="flex flex-col gap-0.5 text-xs text-zinc-300">
          <li v-for="change in connection.changes" :key="`${change.kind}/${change.id}`">{{ changeLabel(change) }}</li>
        </ul>
        <p v-if="connection.changesTruncated" class="text-xs text-zinc-400">E mais mudanças: a atualização traz todas.</p>
      </template>
      <WideningConfirm
        v-if="pending.length"
        flat
        no-cancel
        :widenings="pending"
        :title="pendingWideningsText(pending.length)"
        hint="A origem passou a pedir mais acesso para estes itens. Nada vale até você confirmar."
        :action="connection.updateAvailable ? 'Atualizar e confirmar' : 'Confirmar ampliações'"
        :busy="busy === 'sync'"
        @confirm="update"
      />
    </div>
    <p v-else class="text-xs text-zinc-400">
      Na última versão (v{{ connection.syncedVersion }}){{ connection.lastCheckedAt ? ` · conferido ${fullTime(connection.lastCheckedAt)}` : '' }}.
    </p>

    <details v-if="connection.skipped.length" class="text-xs">
      <summary class="cursor-pointer text-amber-300">{{ connection.skipped.length }} item(ns) da origem não entraram aqui</summary>
      <!-- Sem versão nova, a mesma versão de novo: o que mudou foi aqui (um modelo ligado, uma variável preenchida). -->
      <button v-if="!connection.updateAvailable" type="button" class="btn btn-secondary btn-sm mt-1" :disabled="!!busy" @click="update">
        {{ busy === 'sync' ? 'Tentando…' : 'Tentar de novo' }}
      </button>
      <ul class="mt-1 flex flex-col gap-0.5 text-zinc-400">
        <li v-for="item in connection.skipped" :key="item.ref">
          <code class="text-zinc-300">{{ item.ref }}</code>
          : {{ item.message }}
        </li>
      </ul>
    </details>
    <ConnectionSecretsTable :project-id="projectId" />

    <form v-if="askingToken" class="flex flex-wrap items-end gap-2" @submit.prevent="saveToken">
      <label class="flex min-w-0 flex-1 flex-col gap-1 text-xs text-zinc-300">
        Novo token de conexão
        <input v-model="token" required type="password" autocomplete="off" class="h-9 rounded-lg border border-zinc-800 bg-zinc-950 px-3 font-mono text-sm" placeholder="agc_…" />
      </label>
      <button type="submit" class="btn btn-primary btn-sm" :disabled="!!busy">Trocar</button>
      <button type="button" class="btn btn-ghost btn-sm" @click="askingToken = false">Cancelar</button>
    </form>

    <div class="flex flex-wrap gap-2">
      <button type="button" class="btn btn-secondary btn-sm" :disabled="!!busy" @click="check">{{ busy === 'check' ? 'Conferindo…' : 'Conferir agora' }}</button>
      <button v-if="!askingToken" type="button" class="btn btn-secondary btn-sm" @click="askingToken = true">Trocar token</button>
      <button type="button" class="btn btn-danger btn-sm ml-auto" @click="disconnecting = true">Desconectar</button>
    </div>
    <p v-if="note" class="text-xs text-success-300" role="status">{{ note }}</p>
    <p v-if="error" class="text-xs text-rose-300" role="alert">{{ error }}</p>

    <ConfirmDialog
      :open="disconnecting"
      :title="`Desconectar o projeto &quot;${projectId}&quot;?`"
      message="O projeto fica aqui, como um projeto comum e editável, e para de receber as atualizações da origem. Para conectar de novo, apague-o e conecte outra vez."
      action="Desconectar"
      @confirm="disconnect"
      @cancel="disconnecting = false"
    />
  </div>
</template>

<style scoped>
  @reference '../style.css';

  .switch {
    @apply relative h-5 w-9 rounded-full bg-zinc-700 transition-colors disabled:opacity-50;
  }
  .switch span {
    @apply absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform;
  }
  .switch.on {
    @apply bg-emerald-500;
  }
  .switch.on span {
    @apply translate-x-4;
  }
</style>
