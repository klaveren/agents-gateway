import { api } from '@/lib/api'
import type { IWatchItem } from '@/lib/types'

/**
 * 🧭 AS AÇÕES DA CONVERSA, num lugar só: o menu ⋯ da lista e o ⋯ do topo da conversa usam os MESMOS nomes, ícones e ordem.
 * ⚖️ Padrão da tela: "Apagar" destrói o dado; "Remover" só tira de uma lista ou vínculo. O destrutivo vem por último, em vermelho.
 */
export const CONVERSATION_ACTIONS = {
  search: { label: 'Pesquisar', icon: 'search' },
  rename: { label: 'Renomear', icon: 'pencil' },
  copyId: { label: 'Copiar ID', done: 'ID copiado', icon: 'copy' },
  cancelTimers: { label: 'Cancelar despertadores', icon: 'clock' },
  share: { label: 'Compartilhar', undo: 'Descompartilhar' },
  compact: { label: 'Compactar', scheduled: 'Agendada' },
  archive: { label: 'Arquivar', undo: 'Desarquivar', icon: 'archive' },
  remove: {
    label: 'Apagar',
    icon: 'trash',
    confirmTitle: 'Apagar esta conversa?',
    confirmMessage: 'Some da lista para todo mundo e não dá para desfazer.',
    busy: 'Apagando…',
  },
} as const

/** ⏰ Cancela os despertadores (`wake_me`) ATIVOS da conversa; as vigias de comando ficam. Devolve quantos cancelou. */
export async function cancelTimers(sessionId: string): Promise<number> {
  const id = encodeURIComponent(sessionId)
  const { watches } = await api<{ watches: IWatchItem[] }>(`/sessions/${id}/watches`)
  const timers = watches.filter((watch) => (watch.kind === 'timer' || watch.kind === 'review') && watch.status === 'active')
  await Promise.all(timers.map((watch) => api(`/sessions/${id}/watches/${encodeURIComponent(watch.id)}`, { method: 'DELETE' })))
  return timers.length
}
