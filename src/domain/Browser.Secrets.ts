/**
 * 🔑 O SECRET NO NAVEGADOR DO AGENTE: em `browser_type` e `browser_fill_form`, o valor que é SÓ `$NOME` (ou `${NOME}`) vira o
 * valor do secret que o agente já tem no terminal, no projeto da conversa — trocado pelo gateway, antes do Playwright. O modelo
 * nunca vê o valor: a máscara da conversa (que aprende os valores ao montá-los) cobre o resultado, inclusive o código que o
 * Playwright ecoa. Só o valor inteiro: texto que só CONTÉM `$X` segue literal. Nome que o agente não tem: a chamada é recusada
 * (antes o campo recebia o nome literal, e o agente achava que tinha digitado a senha).
 */
const REFERENCE = /^\$(?:\{([A-Z][A-Z0-9_]*)\}|([A-Z][A-Z0-9_]*))$/

export const BROWSER_SECRET_TOOLS: ReadonlySet<string> = new Set(['browser_type', 'browser_fill_form'])

export function secretReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = REFERENCE.exec(value.trim())
  return match ? (match[1] ?? match[2]) : undefined
}

type TArgs = Record<string, unknown>

/** Os argumentos com os `$NOME` trocados, ou o erro (com os nomes que faltam; nunca valores). Sem referência: os mesmos. */
export function fillBrowserSecrets(tool: string, args: TArgs, values: () => Readonly<Record<string, string>> | undefined): { args: TArgs } | { error: string } {
  const bare = tool.replace(/^.*__/, '')
  if (!BROWSER_SECRET_TOOLS.has(bare)) return { args }
  const fields = Array.isArray(args.fields) ? (args.fields as unknown[]) : []
  const wanted = bare === 'browser_type' ? [secretReference(args.text)] : fields.map((field) => secretReference((field as TArgs | undefined)?.value))
  if (!wanted.some(Boolean)) return { args }
  const known = values() ?? {}
  const missing = [...new Set(wanted.filter((name): name is string => !!name && known[name] === undefined))]
  if (missing.length)
    return {
      error: `Secret not available to you in this project: ${missing.map((name) => `$${name}`).join(', ')}. Use the exact name of one of your secret variables (see "Secret variables"), or ask for it with request_secret. Nothing was typed.`,
    }
  const fill = (value: unknown) => {
    const name = secretReference(value)
    return name ? known[name] : value
  }
  if (bare === 'browser_type') return { args: { ...args, text: fill(args.text) } }
  return { args: { ...args, fields: fields.map((field) => (field && typeof field === 'object' ? { ...(field as TArgs), value: fill((field as TArgs).value) } : field)) } }
}
