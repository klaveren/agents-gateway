import assert from 'node:assert'
import { describe, it } from 'node:test'
import { carveDenied } from './Cerco.Launcher'

const tree: Record<string, string[]> = {
  '/data': ['gateway.db', 'secrets.key', 'browser-profiles', 'projects', 'mcp'],
  '/data/browser-profiles': ['clara', 'zeus'],
  '/data/browser-profiles/clara': ['henrique', 'easy2b'],
}
const list = (dir: string) => tree[dir] ?? []

describe('carveDenied (a negação larga que contém o perfil a gravar)', () => {
  it('troca a pasta negada pelas irmãs do caminho, nível a nível', () => {
    assert.deepStrictEqual(carveDenied(['/data/browser-profiles/**', '/etc/ssh'], ['/data/browser-profiles/clara/henrique'], '/data/projects/henrique', list), [
      '/data/browser-profiles/zeus',
      '/data/browser-profiles/clara/easy2b',
      '/etc/ssh',
    ])
  })

  it('⛔ nunca mexe na negação que contém a raiz da conversa (a raiz fechada é o desenho)', () => {
    assert.deepStrictEqual(carveDenied(['/data'], ['/data/browser-profiles/clara/henrique'], '/data/projects/henrique', list), ['/data'])
  })

  it('a negação que não contém pasta a gravar fica como está, e a do caminho exato também', () => {
    assert.deepStrictEqual(carveDenied(['/data/*.db', '/data/browser-profiles/clara/henrique'], ['/data/browser-profiles/clara/henrique'], '/data/projects/x', list), [
      '/data/*.db',
      '/data/browser-profiles/clara/henrique',
    ])
  })
})
