import { createApp, defineComponent, h, nextTick, ref, vModelText, withDirectives } from 'vue'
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
    await nextTick()
    expect(element.style.height).toBe('40px')
    text.value = 'a\nb\nc'
    await nextTick()
    await nextTick()
    expect(element.style.height).toBe('80px')
    text.value = 'a\n'.repeat(50)
    await nextTick()
    await nextTick()
    expect(element.style.height).toBe('200px')
    text.value = ''
    await nextTick()
    await nextTick()
    expect(element.style.height).toBe('40px')
  })

  it('o rascunho que já estava lá na montagem abre no tamanho dele', async () => {
    const area = ref<HTMLTextAreaElement>()
    const text = ref('a\nb\nc')
    const Box = defineComponent({
      setup() {
        useAutoGrow(area, text)
        const setArea = (element: unknown) => {
          const box = element as HTMLTextAreaElement | null
          if (box) Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 20 + 20 * box.value.split('\n').length })
          area.value = box ?? undefined
        }
        return () => withDirectives(h('textarea', { ref: setArea, 'onUpdate:modelValue': (value: string) => (text.value = value) }), [[vModelText, text.value]])
      },
    })
    const app = createApp(Box)
    app.mount(document.createElement('div'))
    await nextTick()
    await nextTick()
    expect(area.value!.style.height).toBe('80px')
    app.unmount()
  })
})
