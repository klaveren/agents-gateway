import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { localFileWriter } from './File.Tools'

describe('localFileWriter — o arquivo que um MCP entrega fica na pasta do agente, com as travas de escrita dele', () => {
  let base: string
  let project: string
  let folder: string
  const context = { sessionId: 'gw_1', agentId: 'agent-a' } as IExecutionContext

  const writer = (write = true) => localFileWriter({ rootFor: () => project, ownFolder: () => ({ dir: folder, read: true, write }) })

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'local-writer-'))
    project = join(base, 'project')
    folder = join(project, 'agents', 'agent-a')
    mkdirSync(folder, { recursive: true })
    mkdirSync(join(base, 'outside'))
    symlinkSync(join(base, 'outside'), join(folder, 'escape'))
  })

  after(() => rmSync(base, { recursive: true, force: true }))

  it('grava os bytes em <pasta do agente>/<caminho>, criando as pastas, e devolve o caminho absoluto', async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2])
    const outcome = await writer()(context, 'attachments/TKT-1/f1-a.png', data)
    assert.ok('path' in outcome, JSON.stringify(outcome))
    assert.match(outcome.path, /agents\/agent-a\/attachments\/TKT-1\/f1-a\.png$/)
    assert.deepEqual([...readFileSync(outcome.path)], [...data])
  })

  it('⛔ fora da pasta (relativo que sobe, absoluto, link que escapa) é recusado', async () => {
    for (const path of ['../agent-b/x.png', '/tmp/x.png', 'escape/x.png']) {
      const outcome = await writer()(context, path, Buffer.from('x'))
      assert.ok('error' in outcome, `${path}: ${JSON.stringify(outcome)}`)
    }
  })

  it('🔁 colisão: o mesmo conteúdo reaproveita o arquivo; conteúdo diferente ganha -1, -2, sem sobrescrever', async () => {
    const first = await writer()(context, 'dup/a.png', Buffer.from('um'))
    const same = await writer()(context, 'dup/a.png', Buffer.from('um'))
    const other = await writer()(context, 'dup/a.png', Buffer.from('dois'))
    const third = await writer()(context, 'dup/a.png', Buffer.from('tres'))
    assert.ok('path' in first && 'path' in same && 'path' in other && 'path' in third)
    assert.strictEqual(same.path, first.path)
    assert.match(other.path, /dup\/a-1\.png$/)
    assert.match(third.path, /dup\/a-2\.png$/)
    assert.strictEqual(readFileSync(first.path, 'utf8'), 'um')
  })

  it('⛔ nome protegido (.git, .env) é recusado', async () => {
    for (const path of ['.git/config', 'sub/.env']) assert.ok('error' in (await writer()(context, path, Buffer.from('x'))), path)
  })

  it('⛔ sem a capacidade de escrita na própria pasta, nada é gravado', async () => {
    const outcome = await writer(false)(context, 'attachments/TKT-1/b.png', Buffer.from('x'))
    assert.ok('error' in outcome)
    assert.match(outcome.error, /Write files capability/)
  })
})
