import { nextTick, ref } from 'vue'
import { describe, expect, it } from 'vitest'
import { useAutoGrow } from './useAutoGrow'

describe('useAutoGrow', () => {
  it('cresce com as linhas, para no teto e encolhe quando o texto sai', async () => {
    const element = document.createElement('textarea')
    const text = ref('')
    Object.defineProperty(element, 'scrollHeight', { get: () => 20 + 20 * text.value.split('\n').length })
    const area = ref<HTMLTextAreaElement>()
    useAutoGrow(area, text)
    area.value = element
    await nextTick()
    expect(element.style.height).toBe('40px')
    text.value = 'a\nb\nc'
    await nextTick()
    expect(element.style.height).toBe('80px')
    text.value = 'a\n'.repeat(50)
    await nextTick()
    expect(element.style.height).toBe('200px')
    text.value = ''
    await nextTick()
    expect(element.style.height).toBe('40px')
  })
})
