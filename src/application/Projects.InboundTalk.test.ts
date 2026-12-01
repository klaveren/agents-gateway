import assert from 'node:assert'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { InvalidProjectError } from '@domain/errors/Domain.Error'
import { IAgent } from '@domain/models/Agent.Model'
import { SqliteProjectRepository } from '@infra/persistence/Sqlite.ProjectRepository'
import { CLAUDE_TEST_AGENT } from '../testing/Agents.Fixture'
import { ProjectsService } from './Projects.Service'

describe('ProjectsService — quem pode chamar agentes do projeto (ponte)', () => {
  const agent = (id: string, projectId?: string): IAgent => ({ ...CLAUDE_TEST_AGENT, id, ...(projectId ? { projectId } : {}) })
  const build = () => {
    const root = mkdtempSync(join(tmpdir(), 'gw-inbound-'))
    const agents = [agent('assistente', 'pessoal'), agent('maya', 'logiccus'), agent('zeus', 'logiccus'), agent('global')]
    const service = new ProjectsService(
      new SqliteProjectRepository(':memory:'),
      () => agents,
      () => true,
      { create: (id) => (mkdirSync(join(root, id), { recursive: true }), join(root, id)), remove: () => undefined },
    )
    service.create({ id: 'pessoal', name: 'Pessoal' }, 'root')
    service.create({ id: 'logiccus', name: 'Logiccus' }, 'root')
    return service
  }
  const entry = { fromProject: 'pessoal', fromAgent: 'assistente', toAgent: 'maya' }

  it('grava a lista inteira, sem repetição, e esvaziar volta a ninguém', () => {
    const service = build()
    const saved = service.setInboundTalk('logiccus', [entry, { ...entry }, { ...entry, toAgent: 'zeus' }], 'root')
    assert.deepStrictEqual(saved.inboundTalk, [entry, { ...entry, toAgent: 'zeus' }])
    assert.deepStrictEqual(service.get('logiccus').inboundTalk, saved.inboundTalk)
    assert.strictEqual(service.setInboundTalk('logiccus', [], 'root').inboundTalk, undefined)
  })

  it('⛔ curinga, lista, ids inexistentes, origem igual ao destino e agente de outro projeto são recusados (nada grava)', () => {
    const service = build()
    const refused = (entries: Array<{ fromProject: string; fromAgent: string; toAgent: string }>) =>
      assert.throws(() => service.setInboundTalk('logiccus', entries, 'root'), InvalidProjectError)
    refused([{ ...entry, fromAgent: '*' }])
    refused([{ ...entry, toAgent: 'maya,zeus' }])
    refused([{ ...entry, fromProject: '*' }])
    refused([{ ...entry, fromProject: 'fantasma' }])
    refused([{ ...entry, fromAgent: 'fantasma' }])
    refused([{ ...entry, toAgent: 'fantasma' }])
    refused([{ ...entry, fromProject: 'logiccus', fromAgent: 'maya' }])
    refused([{ ...entry, fromAgent: 'maya' }]) // a Maya é do logiccus, não do pessoal
    refused([{ ...entry, toAgent: 'assistente' }]) // a assistente é do pessoal
    assert.strictEqual(service.get('logiccus').inboundTalk, undefined)
    // Agente global vale nos dois lados.
    assert.strictEqual(service.setInboundTalk('logiccus', [{ ...entry, toAgent: 'global' }], 'root').inboundTalk?.length, 1)
  })
})
