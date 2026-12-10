import { makeGuidance } from './Guidance.Factory'
import { makeResourceSecrets } from './ResourceSecrets.Factory'
import { PermissionRequestsService } from '@application/PermissionRequests.Service'
import { DEFAULT_DB_PATH } from '@infra/persistence/Sqlite.ConversationRepository'
import { SqlitePermissionRequestRepository } from '@infra/persistence/Sqlite.PermissionRequestRepository'
import { makeAgentLocalLayers } from './AgentLocalLayers.Factory'
import { makeAgents } from './Agents.Factory'
import { catalogHistoryParts } from './CatalogHistory.Factory'
import { makeCatalogEvents } from './CatalogEvents.Factory'
import { makePermissions } from './Permissions.Factory'
import { makeProjects } from './Projects.Factory'

let service: PermissionRequestsService | undefined

/** Os pedidos de permissão dos agentes: UM serviço, no mesmo arquivo das conversas (`off`: em memória). */
export function makePermissionRequests(): PermissionRequestsService {
  if (service) return service
  const configured = process.env.CONVERSATIONS_DB?.trim()
  service = new PermissionRequestsService({
    repository: new SqlitePermissionRequestRepository(configured === 'off' ? ':memory:' : configured || DEFAULT_DB_PATH),
    agents: makeAgents(),
    localRules: (agent) => makeAgentLocalLayers().localRules(agent),
    localLayer: (agent, tools) => makeAgentLocalLayers().enabling(agent, tools),
    projects: {
      exists: (projectId) => makeProjects().exists(projectId),
      name: (projectId) => (makeProjects().exists(projectId) ? makeProjects().get(projectId).name : undefined),
      rules: (projectId) => makePermissions().projectRules(projectId).rules,
      save: (projectId, rules, by, change) => makePermissions().saveProjectRules(projectId, rules, by, change),
    },
    // Pedido NA HORA: o histórico depende de todas as fábricas (ver `makeCatalogHistory`).
    history: { revisions: (kind, itemId) => catalogHistoryParts().repository.revisions(kind, itemId) },
    events: makeCatalogEvents(),
    secrets: {
      save: (scope, scopeId, input, by, project) => makeResourceSecrets().save(scope, scopeId, input, by, project),
      exists: (scope, scopeId) => (scope === 'agent' ? !!makeAgents().get(scopeId) : makeGuidance().resourceKindOf(scopeId) === scope),
    },
    plainEnv: {
      resource: (id, name, value, by) => {
        const guidance = makeGuidance()
        guidance.updateResource(id, { env: { ...(guidance.resource(id).env ?? {}), [name]: value } }, by)
      },
    },
  })
  return service
}
