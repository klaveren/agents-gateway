/**
 * 📣 O AVISO DO GATEWAY que entra na conversa como mensagem ou como bloco do turno: o modelo lê que NÃO é fala da pessoa.
 * ⚖️ Um prefixo só, para todos os avisos; a tela o reconhece (`web/src/lib/notice.ts`) e mostra como aviso, não como fala.
 */
export const GATEWAY_NOTICE_PREFIX = 'Gateway notice — not from the person: '

/** `[Gateway notice — not from the person: <text>]` */
export function gatewayNotice(text: string): string {
  return `[${GATEWAY_NOTICE_PREFIX}${text}]`
}
