import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import SearchField from './SearchField.vue'

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
})

function mount(props: Record<string, unknown> = {}) {
  const model = ref('')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const enters: number[] = []
  app = createApp({ render: () => h(SearchField, { modelValue: model.value, 'onUpdate:modelValue': (v: string) => (model.value = v), onEnter: () => enters.push(1), ...props }) })
  app.mount(host)
  return { host, model, enters, input: host.querySelector('input')! }
}

describe('SearchField', () => {
  it('é a cápsula de busca, com lupa e aria-label (padrão: o placeholder)', () => {
    const { host, input } = mount({ placeholder: 'Buscar agente…' })
    expect(host.querySelector('label')!.className).toContain('rounded-full')
    expect(host.querySelector('svg')).not.toBeNull()
    expect(input.getAttribute('aria-label')).toBe('Buscar agente…')
  })

  it('label sobrescreve o aria-label e o resto dos atributos vai para o input', () => {
    const { input } = mount({ label: 'Filtrar modelos', 'data-testid': 'x' })
    expect(input.getAttribute('aria-label')).toBe('Filtrar modelos')
    expect(input.getAttribute('data-testid')).toBe('x')
  })

  it('digitar atualiza o v-model; Enter avisa', async () => {
    const { input, model, enters } = mount()
    input.value = 'abc'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(model.value).toBe('abc')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(enters).toHaveLength(1)
  })
})
