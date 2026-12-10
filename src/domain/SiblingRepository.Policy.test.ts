import assert from 'node:assert'
import { describe, it } from 'node:test'
import { siblingDir } from './SiblingRepository.Policy'

const project = '/w/p'
const root = '/w/p/repositories/A'

describe('SiblingRepository.Policy', () => {
  it('nomeia o irmão só por nome literal, relativo ao projeto ou absoluto dentro dele', () => {
    assert.strictEqual(siblingDir('repositories/B/**', project, root), '/w/p/repositories/B')
    assert.strictEqual(siblingDir('./repositories/B/src/x.ts', project, root), '/w/p/repositories/B')
    assert.strictEqual(siblingDir('/w/p/repositories/B/**', project, root), '/w/p/repositories/B')
    for (const pattern of [
      'repositories/*/**',
      'repositories/**',
      'repositories/B',
      'repositories/B*/**',
      'repositories/{B,C}/**',
      'repositories/_worktrees/**',
      'repositories/A/**',
      'repositories/A/_worktrees/x/**',
      'repositories/B/../A/**',
      'repositories/../B/x',
      '/w/q/repositories/B/**',
      '/w/p/other/B/**',
      '**/B/**',
      'B/**',
    ])
      assert.strictEqual(siblingDir(pattern, project, root), undefined, pattern)
    // Raiz = projeto: nada é irmão (a conversa já vê `repositories/*`).
    assert.strictEqual(siblingDir('repositories/B/**', project, project), undefined)
  })
})
