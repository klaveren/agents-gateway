import { describe, expect, it } from 'vitest'
import { pageTitle } from './pageTitle'

describe('pageTitle', () => {
  it('tela e projeto; a conversa é da tela Conversas; tela desconhecida fica só com o projeto', () => {
    expect(pageTitle('/', 'Logiccus')).toBe('Conversas · Logiccus')
    expect(pageTitle('/c/gw_1', 'Easy2B')).toBe('Conversas · Easy2B')
    expect(pageTitle('/agents/zeus', 'Easy2B')).toBe('Agentes · Easy2B')
    expect(pageTitle('/qualquer', 'Henrique')).toBe('Henrique')
    expect(pageTitle('/settings')).toBe('Configurações')
    expect(pageTitle('/qualquer')).toBe('Agents Gateway')
  })
})
