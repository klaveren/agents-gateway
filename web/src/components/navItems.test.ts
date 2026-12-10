import { describe, expect, it } from 'vitest'
import { SYSTEM_ITEMS } from './navItems'

describe('navItems', () => {
  it('Processos é estado ao vivo: item do Sistema, fora dos Logs', () => {
    expect(SYSTEM_ITEMS.find((item) => item.key === 'processes')?.to).toBe('/processes')
    const logs = SYSTEM_ITEMS.find((item) => item.key === 'logs')
    expect(logs?.children?.some((item) => item.key === 'processes')).toBe(false)
  })
})
