/**
 * 📱 SALVAR UM ARQUIVO, também no gateway instalado na tela de início do iPhone.
 *
 * ⚠️ Antes: "Baixar" era só um link para o endereço do arquivo. No app da tela de início, o iOS ignora o `download` e o
 * "anexo", e abre o PDF no lugar da tela, sem salvar, compartilhar nem voltar (visto no iOS 26.5, 28/12).
 * ⚖️ Decisão: ali o arquivo é baixado e entregue como BLOB. O iOS o abre numa folha com fechar e compartilhar (Salvar em
 * Arquivos, WhatsApp…), com o nome certo. O `navigator.share` não serve: só existe em HTTPS, e o gateway atende em HTTP na
 * rede interna. `x-safari-http://` também não: o iOS 26 o recusa. Nos outros navegadores, segue o link direto.
 * Sinal de falha: o arquivo volta a abrir em tela cheia, sem o X e sem o botão de compartilhar.
 */

/** O gateway aberto pelo ícone (sem a barra do navegador). */
export const standalone = (): boolean => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

export const isIos = (): boolean => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/** Onde o link direto prende a pessoa no arquivo. */
export const linkTrapsFile = (): boolean => isIos() && standalone()

/** A folha do iOS lê o blob enquanto está aberta (o compartilhar vem depois): só solta a memória bem mais tarde. */
const REVOKE_AFTER_MS = 10 * 60_000

/** ⛔ O que o iOS pode mostrar sem interpretar. O resto (HTML, SVG…) vai como bytes: um blob tem a origem do gateway. */
const SHOWN = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export function saveBlob(blob: Blob, name: string): void {
  const type = blob.type.split(';')[0]!.trim().toLowerCase()
  const link = document.createElement('a')
  link.href = URL.createObjectURL(SHOWN.has(type) ? blob : new Blob([blob], { type: 'application/octet-stream' }))
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), REVOKE_AFTER_MS)
}
