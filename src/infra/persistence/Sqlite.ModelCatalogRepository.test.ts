import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { ICatalogModel } from '@domain/models/ModelCatalog.Model'
import { SqliteModelCatalogRepository } from './Sqlite.ModelCatalogRepository'

const model = (providerId: string, modelId: string, more: Partial<ICatalogModel> = {}): ICatalogModel => ({
  providerId,
  modelId,
  enabled: true,
  available: true,
  updatedAt: new Date('2026-12-28T00:00:00Z'),
  ...more,
})
const ids = (models: readonly ICatalogModel[]) => models.map((item) => `${item.providerId}/${item.modelId}`)

describe('SqliteModelCatalogRepository — o catálogo guardado entre leituras', () => {
  it('⚡ a mesma leitura não converte a tabela de novo; toda gravação aparece na leitura seguinte', () => {
    const repository = new SqliteModelCatalogRepository()
    repository.insert(model('b', 'm2'))
    repository.insert(model('b', 'm1', { enabled: false }))
    repository.insert(model('a', 'm3'))
    assert.deepStrictEqual(ids(repository.list()), ['a/m3', 'b/m2', 'b/m1'])
    assert.deepStrictEqual(ids(repository.list('b')), ['b/m2', 'b/m1'])
    assert.strictEqual(repository.get('b', 'm2'), repository.get('b', 'm2'))

    assert.strictEqual(repository.update('b', 'm1', { enabled: true, contextLength: 1000 })?.contextLength, 1000)
    assert.deepStrictEqual(ids(repository.list('b')), ['b/m1', 'b/m2'])
    repository.clear('b')
    assert.deepStrictEqual(repository.list('b'), [])
    assert.strictEqual(repository.get('b', 'm1'), undefined)
    assert.deepStrictEqual(ids(repository.list()), ['a/m3'])
  })

  it('a lista devolvida é de quem pediu: ordenar ou cortar não muda a dos outros', () => {
    const repository = new SqliteModelCatalogRepository()
    repository.insert(model('a', 'm1'))
    repository.insert(model('a', 'm2'))
    repository.list().pop()
    repository.list('a').reverse()
    assert.deepStrictEqual(ids(repository.list()), ['a/m1', 'a/m2'])
    assert.deepStrictEqual(ids(repository.list('a')), ['a/m1', 'a/m2'])
  })

  it('⛔ o que OUTRA conexão gravou no arquivo também aparece', () => {
    const dir = mkdtempSync(join(tmpdir(), 'catalogo-'))
    try {
      const one = new SqliteModelCatalogRepository(join(dir, 'c.db'))
      const other = new SqliteModelCatalogRepository(join(dir, 'c.db'))
      one.insert(model('a', 'm1'))
      assert.strictEqual(one.list().length, 1)
      other.update('a', 'm1', { label: 'Novo' })
      assert.strictEqual(one.get('a', 'm1')?.label, 'Novo')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('⚡ a gravação de outra tabela no mesmo arquivo não faz reler o catálogo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'catalogo-'))
    try {
      const repository = new SqliteModelCatalogRepository(join(dir, 'c.db'))
      repository.insert(model('a', 'm1'))
      const before = repository.get('a', 'm1')
      const other = new DatabaseSync(join(dir, 'c.db'))
      other.exec('CREATE TABLE conversa (texto TEXT)')
      other.prepare('INSERT INTO conversa VALUES (?)').run('oi')
      assert.strictEqual(repository.get('a', 'm1'), before)
      other.prepare("DELETE FROM provider_models WHERE model_id = 'm1'").run()
      assert.strictEqual(repository.get('a', 'm1'), undefined)
      other.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
