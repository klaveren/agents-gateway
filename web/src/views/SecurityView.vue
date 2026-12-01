<script setup lang="ts">
  import TabBar from '@/components/ui/TabBar.vue'

  /**
   * SEGURANÇA (só admin): as guias do que protege o gateway. Cada guia é uma rota filha (`/security/<guia>`), então o link
   * de cada uma é colável. Por enquanto, Segredos (a máscara da saída das ferramentas).
   */
  const TABS = [{ id: 'security-secrets', to: '/security/secrets', label: 'Segredos' }] as const
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="px-4 pt-5">
      <div class="mx-auto flex max-w-3xl flex-col gap-2">
        <h1 class="text-xl font-semibold">Segurança</h1>
        <TabBar :model-value="String($route.name)" :items="TABS" aria-label="Guias" />
      </div>
    </header>
    <div class="min-h-0 flex-1">
      <RouterView />
    </div>
  </div>
</template>
