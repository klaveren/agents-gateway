import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IExecutionContext } from '@domain/models/ExecutionContext.Model'
import { makeLocalTools } from './Local.Tools'
import type { TAgentFileReader } from './File.Tools'

describe('makeLocalTools — o arquivo que vai a um MCP sai sem máscara, então passa por mais duas travas', () => {
  let root: string
  let read: TAgentFileReader
  const context = { sessionId: 'gw_1', agentId: 'agent-a' } as IExecutionContext
  const mask = {
    text: (text: string) => text.replaceAll('s3cr3t-value', '[MASKED]'),
    register: () => undefined,
    literalIn: () => undefined,
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'local-file-guard-'))
    writeFileSync(join(root, 'shot.png'), 'png')
    writeFileSync(join(root, 'notes.txt'), 'token=s3cr3t-value')
    writeFileSync(join(root, '.env'), 'A=b')
    makeLocalTools({ policy: { timeoutMs: 2000, maxOutputChars: 300, cwd: root }, mask, onFileReader: (reader) => (read = reader) })
  })

  after(() => rmSync(root, { recursive: true, force: true }))

  it('arquivo comum vai', async () => {
    const outcome = await read(context, 'shot.png', 1024)
    assert.ok('data' in outcome, JSON.stringify(outcome))
    assert.equal(outcome.data.toString(), 'png')
  })

  it('⛔ fora de uma conversa de agente: recusa', async () => {
    assert.ok('error' in (await read(undefined, 'shot.png', 1024)))
    assert.ok('error' in (await read({ sessionId: 'gw_1' } as IExecutionContext, 'shot.png', 1024)))
  })

  it('⛔ .env nunca vai', async () => {
    assert.match(String(((await read(context, '.env', 1024)) as { error: string }).error), /\.env/)
  })

  it('⛔ arquivo com um segredo da conversa não vai', async () => {
    assert.match(String(((await read(context, 'notes.txt', 1024)) as { error: string }).error), /secret/)
  })
})
