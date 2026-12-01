/**
 * 🌐 O IDIOMA DE RESPOSTA: o que a pessoa lê. É da CONTA (perfil); sem ele vale o padrão do SISTEMA (Configuração); sem
 * esse, `pt-BR`. As instruções que o gateway injeta são em inglês — o idioma da resposta vai numa linha só, no fim do prompt.
 */
export const DEFAULT_REPLY_LANGUAGE = 'pt-BR'

/** Os idiomas oferecidos nas telas: código → nome em inglês (é o que o modelo lê). */
export const REPLY_LANGUAGES: Readonly<Record<string, string>> = {
  'pt-BR': 'Brazilian Portuguese',
  'pt-PT': 'European Portuguese',
  en: 'English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
}

export function isReplyLanguage(value: unknown): value is string {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REPLY_LANGUAGES, value)
}

/** O código escolhido, ou nada: valor desconhecido não vira idioma. */
export function normalizeReplyLanguage(value: unknown): string | undefined {
  return isReplyLanguage(value) ? value : undefined
}

/** Conta → sistema → `pt-BR`. */
export function resolveReplyLanguage(...candidates: Array<string | undefined>): string {
  return candidates.find((code) => isReplyLanguage(code)) ?? DEFAULT_REPLY_LANGUAGE
}

/**
 * A linha final do prompt. Código conhecido: `Reply to the person in Brazilian Portuguese (pt-BR).`; texto livre (o
 * `language` que o chamador manda na criação da sessão): usado como veio.
 */
export function replyLanguageLine(language: string): string {
  const name = REPLY_LANGUAGES[language]
  return name ? `Reply to the person in ${name} (${language}).` : `Reply to the person in ${language}.`
}
