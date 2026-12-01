/** Os idiomas em que o agente pode responder (os mesmos do servidor, `ReplyLanguage.Policy`): código e nome para a tela. */
export const REPLY_LANGUAGES: Array<{ code: string; label: string }> = [
  { code: 'pt-BR', label: 'Português (Brasil)' },
  { code: 'pt-PT', label: 'Português (Portugal)' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'it', label: 'Italiano' },
]

export const DEFAULT_REPLY_LANGUAGE = 'pt-BR'
