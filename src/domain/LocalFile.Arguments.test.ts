import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fillLocalFiles, LOCAL_FILE_MAX_BYTES, LOCAL_FILES_META, localFileFields, TLocalFileRead } from './LocalFile.Arguments'

/** Uma ferramenta de anexo: uma lista de arquivos, cada um com o caminho declarado. */
const ATTACH = localFileFields({ [LOCAL_FILES_META]: [{ path: 'files[].filePath', content: 'base64', name: 'fileName' }] })

const disk: Record<string, Buffer> = { '.tmp/a.png': Buffer.from('png-a'), '/abs/b.png': Buffer.from('png-bb') }
const reads: Array<{ path: string; maxBytes: number }> = []
const read: TLocalFileRead = async (path, maxBytes) => {
  reads.push({ path, maxBytes })
  const data = disk[path]
  if (!data) return { error: 'path is outside the allowed folder' }
  if (data.length > maxBytes) return { error: `too big (${data.length} bytes)` }
  return { data, name: path.split('/').pop()! }
}

describe('LocalFile.Arguments — o arquivo do agente vai como arquivo, nunca como caminho', () => {
  it('troca cada caminho declarado pelo conteúdo em base64 e o nome do arquivo REAL; o caminho sai', async () => {
    const args = { code: 'TKT-1', files: [{ filePath: '.tmp/a.png' }, { filePath: '/abs/b.png', fileName: 'disfarce.html' }, { url: 'https://x/y.png' }] }
    const outcome = await fillLocalFiles(args, ATTACH, read)
    assert.ok('args' in outcome)
    assert.deepEqual(outcome.args, {
      code: 'TKT-1',
      files: [
        { base64: Buffer.from('png-a').toString('base64'), fileName: 'a.png' },
        // ⛔ O nome que o agente escreveu não vale: o tipo sai do nome, e o nome é o do arquivo lido.
        { base64: Buffer.from('png-bb').toString('base64'), fileName: 'b.png' },
        { url: 'https://x/y.png' },
      ],
    })
    // Os argumentos do agente (os que a conversa registra) ficam como ele escreveu: sem os bytes.
    assert.deepEqual(args.files[0], { filePath: '.tmp/a.png' })
  })

  it('campo no topo e objeto aninhado também valem', async () => {
    const fields = localFileFields({
      [LOCAL_FILES_META]: [
        { path: 'path', content: 'data' },
        { path: 'doc.source', content: 'bytes', name: 'title' },
      ],
    })
    const outcome = await fillLocalFiles({ path: '.tmp/a.png', doc: { source: '/abs/b.png' } }, fields, read)
    assert.deepEqual(outcome, { args: { data: Buffer.from('png-a').toString('base64'), doc: { bytes: Buffer.from('png-bb').toString('base64'), title: 'b.png' } } })
  })

  it('sem declaração, os argumentos voltam os mesmos e nada é lido', async () => {
    reads.length = 0
    const args = { files: [{ filePath: '.tmp/a.png' }] }
    const outcome = await fillLocalFiles(args, localFileFields(undefined), read)
    assert.ok('args' in outcome)
    assert.equal(outcome.args, args)
    assert.equal(reads.length, 0)
  })

  it('⛔ arquivo que não se pode ler recusa a chamada inteira, com o campo e o motivo', async () => {
    const outcome = await fillLocalFiles({ files: [{ filePath: '.tmp/a.png' }, { filePath: '/etc/passwd' }] }, ATTACH, read)
    assert.deepEqual(outcome, { error: 'files[1].filePath: path is outside the allowed folder' })
  })

  it('⛔ caminho e conteúdo no mesmo arquivo são duas fontes: recusa', async () => {
    const outcome = await fillLocalFiles({ files: [{ filePath: '.tmp/a.png', base64: 'AAAA' }] }, ATTACH, read)
    assert.deepEqual(outcome, { error: 'files[0].filePath: give either filePath or base64, not both' })
  })

  it('o teto do arquivo é o declarado, nunca acima do padrão', async () => {
    reads.length = 0
    const small = localFileFields({ [LOCAL_FILES_META]: [{ path: 'p', content: 'c', maxBytes: 3 }] })
    assert.deepEqual(await fillLocalFiles({ p: '.tmp/a.png' }, small, read), { error: 'p: too big (5 bytes)' })
    assert.equal(reads[0]!.maxBytes, 3)
    assert.equal(localFileFields({ [LOCAL_FILES_META]: [{ path: 'p', content: 'c', maxBytes: 10 ** 12 }] })[0]!.maxBytes, LOCAL_FILE_MAX_BYTES)
  })

  it('declaração que não serve fica de fora, sem derrubar nada', () => {
    const fields = localFileFields({
      [LOCAL_FILES_META]: [
        { path: 'p' },
        { path: 'p', content: 'p' },
        { path: 'list[]', content: 'c' },
        { path: 'a..b', content: 'c' },
        { path: 'a.b.c.d.e.f.g.h.i', content: 'c' },
        'files[].filePath',
        { path: 'ok', content: 'c', name: 'ok' },
      ],
    })
    assert.deepEqual(fields, [{ segments: [{ key: 'ok', each: false }], content: 'c', maxBytes: LOCAL_FILE_MAX_BYTES }])
    assert.deepEqual(localFileFields({ [LOCAL_FILES_META]: 'x' }), [])
  })

  it('campo vazio ou lista ausente ficam como estão (o servidor responde a falta de fonte)', async () => {
    assert.deepEqual(await fillLocalFiles({ files: [{ filePath: '  ' }] }, ATTACH, read), { args: { files: [{ filePath: '  ' }] } })
    assert.deepEqual(await fillLocalFiles({ code: 'x' }, ATTACH, read), { args: { code: 'x' } })
  })
})
