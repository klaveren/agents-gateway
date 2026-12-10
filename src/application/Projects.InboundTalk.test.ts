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
  const build = (agents: IAgent[] = [agent('assistente', 'pessoal'), agent('maya', 'logiccus'), agent('zeus', 'logiccus'), agent('global')]) => {
    const root = mkdtempSync(join(tmpdir(), 'gw-inbound-'))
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

  it('⛔ apagar o projeto de origem tira a liberação dele; apagar o agente (origem ou destino) também — recriar o mesmo id não herda', () => {
    const agents = [agent('assistente', 'pessoal'), agent('maya', 'logiccus'), agent('zeus', 'logiccus')]
    const service = build(agents)
    service.setInboundTalk('logiccus', [entry, { ...entry, toAgent: 'zeus' }], 'root')
    service.dropInboundTalk({ agent: 'zeus' }, 'root')
    assert.deepStrictEqual(service.get('logiccus').inboundTalk, [entry])
    service.dropInboundTalk({ agent: 'assistente' }, 'root')
    assert.strictEqual(service.get('logiccus').inboundTalk, undefined)
    service.setInboundTalk('logiccus', [entry], 'root')
    agents.shift() // o projeto `pessoal` esvazia e pode ser apagado
    service.remove('pessoal', 'root')
    assert.strictEqual(service.get('logiccus').inboundTalk, undefined)
  })
})
