import { OpenBrowserService } from '@application/OpenBrowser.Service'
import { liveBrowsers } from '@infra/mcp/LiveBrowser.Adapter'
import { DEFAULT_DB_PATH } from '@infra/persistence/Sqlite.ConversationRepository'
import { SqliteOpenBrowserRepository } from '@infra/persistence/Sqlite.OpenBrowserRepository'
import { makeLateReplies } from './LateReplies.Factory'
import { makeWatches } from './Watches.Factory'

let service: OpenBrowserService | undefined

/** O registro dos navegadores abertos (ver `OpenBrowserService`), ligado ao balcão deles. */
export function makeOpenBrowsers(): OpenBrowserService {
  if (service) return service
  const configured = process.env.CONVERSATIONS_DB?.trim()
  service = new OpenBrowserService({
    repository: new SqliteOpenBrowserRepository(configured === 'off' ? ':memory:' : configured || DEFAULT_DB_PATH),
    watching: (sessionId) => makeWatches().hasActive(sessionId),
    notify: (sessionId, text) => makeLateReplies().keep(sessionId, text),
  })
  liveBrowsers().useLedger(service)
  return service
}
