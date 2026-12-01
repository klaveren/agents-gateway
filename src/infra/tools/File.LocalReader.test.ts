import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { localFileReader } from './File.Tools'

describe('localFileReader — o arquivo que vai a um MCP, lido com as travas de leitura do agente', () => {
  let base: string
  let project: string
  let conversation: string
  const context = { sessionId: 'gw_1', agentId: 'agent-a' } as IExecutionContext

  /** O leitor com a raiz de trabalho e a resposta da regra de leitura (`denied`: o motivo; nada = liberado). */
  const reader = (denied?: string) => localFileReader({ rootFor: () => project, access: () => denied }, () => conversation)

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'local-reader-'))
    project = join(base, 'project')
    conversation = join(base, 'conversation')
    mkdirSync(join(project, '.tmp'), { recursive: true })
    mkdirSync(conversation)
    writeFileSync(join(project, '.tmp', 'screenshot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
    writeFileSync(join(conversation, 'shot.png'), 'conv')
    writeFileSync(join(base, 'outside.txt'), 'nope')
    symlinkSync(join(base, 'outside.txt'), join(project, '.tmp', 'escape.txt'))
  })

  after(() => rmSync(base, { recursive: true, force: true }))

  it('lê o arquivo do projeto, pelo relativo e pelo absoluto: os bytes inteiros e o nome', async () => {
    const relative = await reader()(context, '.tmp/screenshot.png', 1024)
    assert.ok('data' in relative, JSON.stringify(relative))
    assert.deepEqual([...relative.data], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2])
    assert.equal(relative.name, 'screenshot.png')
    const absolute = await reader()(context, join(project, '.tmp', 'screenshot.png'), 1024)
    assert.ok('data' in absolute)
  })

  it('a pasta da própria conversa entra sem regra', async () => {
    const outcome = await reader('no rule')(context, join(conversation, 'shot.png'), 1024)
    assert.ok('data' in outcome, JSON.stringify(outcome))
  })

  it('⛔ a regra de leitura, a raiz e o link que escapa valem como no read_file', async () => {
    assert.match(String(((await reader('no read rule')(context, '.tmp/screenshot.png', 1024)) as { error: string }).error), /Not permitted/)
    assert.match(String(((await reader()(context, '../outside.txt', 1024)) as { error: string }).error), /outside/)
    assert.ok('error' in (await reader()(context, '.tmp/escape.txt', 1024)))
  })

  it('⛔ acima do teto, recusa sem ler', async () => {
    const outcome = await reader()(context, '.tmp/screenshot.png', 3)
    assert.ok('error' in outcome)
    assert.match(outcome.error, /larger than .* \(7 bytes\)/)
  })
})
