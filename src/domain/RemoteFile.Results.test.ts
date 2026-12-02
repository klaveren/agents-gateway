import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { receiveRemoteFiles, remoteFiles, REMOTE_FILES_META, safeRelativePath } from './RemoteFile.Results'

const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const LINK = 'https://storage.example/b/private/a.png?X-Amz-Signature=secret'
const DATA = Buffer.from('conteúdo do anexo')
const entry = (extra: Record<string, unknown> = {}) => ({
  url: LINK,
  path: 'attachments/TKT-1/f1-a.png',
  size: DATA.length,
  md5: md5(DATA),
  placeholder: '{{agents-gateway:remote-file:0}}',
  ...extra,
})
const answer = (files: unknown[], text = '{"items":[{"localPath":"{{agents-gateway:remote-file:0}}"}]}') => ({
  content: [{ type: 'text', text }],
  _meta: { [REMOTE_FILES_META]: files },
})

describe('RemoteFile.Results — o arquivo que o MCP entrega por link chega na pasta do agente, e o link não segue adiante', () => {
  it('baixa, confere tamanho e MD5, grava e troca o marcador pelo caminho; o _meta com o link sai da resposta', async () => {
    const fetched: Array<[string, number]> = []
    const written: Array<[string, Buffer]> = []
    const out = await receiveRemoteFiles(answer([entry()]), {
      fetch: async (url, max) => (fetched.push([url, max]), { data: DATA }),
      write: async (path, data) => (written.push([path, data]), { path: `/home/agent/${path}` }),
      md5,
    })
    assert.deepEqual(fetched, [[LINK, DATA.length]])
    assert.deepEqual(written, [['attachments/TKT-1/f1-a.png', DATA]])
    assert.equal('_meta' in out, false)
    assert.deepEqual(JSON.parse((out.content[0] as { text: string }).text), { items: [{ localPath: '/home/agent/attachments/TKT-1/f1-a.png' }] })
    assert.equal(JSON.stringify(out).includes('X-Amz-Signature'), false)
  })

  it('⛔ conteúdo que não confere (tamanho ou MD5) não é gravado; o marcador diz o motivo', async () => {
    let writes = 0
    const io = (data: Buffer) => ({ fetch: async () => ({ data }), write: async () => (writes++, { path: 'x' }), md5 })
    const short = await receiveRemoteFiles(answer([entry()], 'p={{agents-gateway:remote-file:0}}'), io(Buffer.from('curto')))
    assert.match((short.content[0] as { text: string }).text, /NOT DOWNLOADED: got 5 bytes, expected/)
    const same = Buffer.alloc(DATA.length, 1)
    const wrong = await receiveRemoteFiles(answer([entry()], 'p={{agents-gateway:remote-file:0}}'), io(same))
    assert.match((wrong.content[0] as { text: string }).text, /does not match the checksum/)
    assert.equal(writes, 0)
  })

  it('⛔ MCP sem permissão de trocar arquivo (sem io): nada é baixado, mas o link SAI da resposta', async () => {
    const out = await receiveRemoteFiles(answer([entry()], 'p={{agents-gateway:remote-file:0}}'), undefined)
    assert.equal('_meta' in out, false)
    assert.match((out.content[0] as { text: string }).text, /NOT DOWNLOADED: this MCP server is not allowed/)
  })

  it('⛔ declaração que não serve: link sem https, caminho para fora, tamanho acima do teto', () => {
    const { files, refused } = remoteFiles({
      [REMOTE_FILES_META]: [
        entry({ url: 'http://storage.example/a' }),
        entry({ path: '../../.ssh/id_rsa', placeholder: '{{agents-gateway:remote-file:1}}' }),
        entry({ size: 21 * 1024 * 1024, placeholder: '{{agents-gateway:remote-file:2}}' }),
        entry({ placeholder: 'qualquer texto' }),
        entry({ placeholder: '{{agents-gateway:remote-file:3}}' }),
      ],
    })
    assert.deepEqual(
      refused.map((item) => item.reason),
      ['the server gave no https link', 'the server gave a path outside your folder', 'file is larger than 20 MB (22020096 bytes)'],
    )
    assert.deepEqual(
      files.map((file) => file.placeholder),
      ['{{agents-gateway:remote-file:3}}'],
    )
  })

  it('o caminho relativo só passa sem `..`, absoluto, barra invertida ou parte oculta', () => {
    assert.equal(safeRelativePath('attachments/TKT-1/f1-a.png'), 'attachments/TKT-1/f1-a.png')
    for (const bad of ['/etc/passwd', '../x', 'a/../b', 'a\\b', '.env', 'a/.git/config', '', 'a//b', 'a/b/c/d/e/f/g']) assert.equal(safeRelativePath(bad), undefined, bad)
  })

  it('resposta sem a chave volta igual (o mesmo objeto)', async () => {
    const plain = { content: [{ type: 'text', text: 'ok' }], _meta: { other: 1 } }
    assert.equal(await receiveRemoteFiles(plain, undefined), plain)
  })
})
