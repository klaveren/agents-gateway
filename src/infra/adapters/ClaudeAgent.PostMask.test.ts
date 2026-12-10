import assert from 'node:assert'
import { describe, it } from 'node:test'
import type { HookInput } from '@anthropic-ai/claude-agent-sdk'
import { maskDeep } from '@domain/Secret.Mask'
import { postMask } from './ClaudeAgent.Adapter'

const mask = { deep: <T>(value: T) => maskDeep(value, [{ value: 'SEGREDO-DO-GATEWAY-9876', label: 'SECRET.X' }]) as T }
const input = (tool_name: string, tool_response: unknown) =>
  ({ hook_event_name: 'PostToolUse', tool_name, tool_input: {}, tool_response, tool_use_id: 't1' }) as unknown as HookInput
const run = (tool: string, response: unknown) => postMask(mask, 's1')(input(tool, response), 't1', { signal: new AbortController().signal })

describe('postMask (B-12)', () => {
  it('⛔ Read e Grep nativos: o segredo no resultado é trocado antes de chegar ao modelo', async () => {
    const read = (await run('Read', { type: 'text', file: { filePath: '/x/app.conf', content: 'db=SEGREDO-DO-GATEWAY-9876\nok' } })) as {
      hookSpecificOutput: { updatedToolOutput: { file: { content: string } } }
    }
    assert.ok(!read.hookSpecificOutput.updatedToolOutput.file.content.includes('SEGREDO-DO'))
    assert.match(read.hookSpecificOutput.updatedToolOutput.file.content, /\[MASKED: SECRET\.X\]/)
    const grep = (await run('Grep', { mode: 'content', content: 'a.conf:1:db=SEGREDO-DO-GATEWAY-9876', numLines: 1 })) as {
      hookSpecificOutput: { updatedToolOutput: { content: string } }
    }
    assert.match(grep.hookSpecificOutput.updatedToolOutput.content, /MASKED/)
  })

  it('sem segredo, não troca nada; as do gateway (mcp__) ficam com quem as roda', async () => {
    assert.deepEqual(await run('Read', { type: 'text', file: { content: 'nada aqui' } }), {})
    assert.deepEqual(await run('mcp__gateway__read_file', { content: 'SEGREDO-DO-GATEWAY-9876' }), {})
  })
})
