import { ref } from 'vue'
import { api, ApiError } from '@/lib/api'
import { remoteRead, type TRemoteState } from '@/lib/remoteServers'

/**
 * 📊 A LEITURA DOS RELATÓRIOS (Uso, Erros, Logs da API): uma porta só. Sem `serverId` vai à API de sempre (o servidor da
 * janela); com ele, ao outro servidor pela ponte do app, com a mesma consulta (período, filtros, página).
 * ⚖️ Um servidor por vez: nada é somado. `reportState` diz como foi a última leitura, para o seletor mostrar "entrar"/"fora do ar".
 */
export const reportState = ref<TRemoteState>('ok')

type TQuery = Record<string, string | number | undefined>

const queryString = (query: TQuery): string => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
  const text = params.toString()
  return text ? `?${text}` : ''
}

export async function reportRead<T>(serverId: string | undefined, path: string, query: TQuery = {}): Promise<T> {
  if (!serverId) {
    reportState.value = 'ok'
    return api<T>(path, { query })
  }
  const read = await remoteRead<T>(serverId, `${path}${queryString(query)}`)
  reportState.value = read.state
  if (read.state === 'login') throw new ApiError(401, 'login', 'Entre neste servidor para ver o relatório.')
  if (read.state === 'offline') throw new ApiError(0, 'offline', 'O servidor não respondeu.')
  return read.result as T
}
