import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { currentServer, otherServers, remoteAvailable } from '@/lib/remoteServers'

/**
 * 📊 O servidor dos relatórios: `?server=<id>` na rota (a recarga guarda a escolha). Só vale um servidor salvo que NÃO é o da
 * janela; o resto (navegador, sem ponte, id velho) é o servidor de sempre (`undefined`).
 */
export function useReportServer() {
  const route = useRoute()
  const router = useRouter()
  const serverId = computed(() => {
    const wanted = route.query.server
    if (typeof wanted !== 'string' || !wanted || !remoteAvailable()) return undefined
    return otherServers().some((server) => server.id === wanted) ? wanted : undefined
  })
  const serverName = computed(() => (serverId.value ? otherServers().find((server) => server.id === serverId.value)?.name : currentServer()?.name))
  /** Escolher o servidor da janela tira o parâmetro. */
  function choose(id: string | undefined) {
    const { server: _server, ...rest } = route.query
    void router.replace({ query: id ? { ...rest, server: id } : rest })
  }
  return { serverId, serverName, choose }
}
