import type { IPermissionRule } from './Permission.Policy'
import { citedFloors } from './Permission.Policy'

/** As travas do terminal como DADOS: quem as aplica é o `Bash.Guard`/`Lock.Guard`; quem mede o que uma regra abre é o `exactOpenings`. */

/** O motivo do `sudo` (ver `remoteSudoAllowed`: dentro do `ssh`, com regra que o cite, passa). */
export const PRIVILEGE_ESCALATION = 'privilege escalation'
/** O motivo de desligar ou reiniciar a máquina. Como o sudo, decidido pelos comandos que rodam (ver `realReasons`). */
export const HOST_POWER = 'host power control'

/**
 * Padrões que negamos sempre.
 *
 * Não é um sandbox e não pretende ser: é uma trava contra o comando catastrófico
 * digitado por engano — ou alucinado pelo modelo. Contenção de verdade é isolar o
 * processo (container, usuário sem privilégio), não filtrar string.
 */
export const DENIED: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  // ⚖️ Só as OPÇÕES do `rm` (`-rf`, `-r -f`, `--recursive --force`), nunca o texto do caminho: "-surf" em
  // `mcp-tool-surface.md` casava e recusava um `git rm` inocente.
  {
    pattern: /\brm\b(?=[^|;&\n]*\s(?:-[a-z]*r[a-z]*|--recursive)(?=\s|$))(?=[^|;&\n]*\s(?:-[a-z]*f[a-z]*|--force)(?=\s|$))/i,
    reason: 'recursive force delete',
  },
  { pattern: /\bmkfs(\.\w+)?\b/i, reason: 'filesystem format' },
  { pattern: /\bdd\b[^|;&\n]*\bof=\/dev\//i, reason: 'raw write to a block device' },
  { pattern: />\s*\/dev\/(sd|nvme|disk|hd)/i, reason: 'redirect into a block device' },
  { pattern: /:\s*\(\s*\)\s*\{.*\|.*&.*\}\s*;?\s*:/, reason: 'fork bomb' },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|k|fi)?sh\b/i, reason: 'pipe from network straight into a shell' },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: HOST_POWER },
  { pattern: /\bchmod\b[^|;&\n]*-[a-z]*R[a-z]*\s+777\s+\//i, reason: 'recursive world-writable on a root path' },
  { pattern: /\bsudo\b/i, reason: PRIVILEGE_ESCALATION },
]

export const POWER = new Set(['shutdown', 'reboot', 'halt', 'poweroff'])
export const ESCALATE = new Set(['sudo', 'doas', 'su', 'pkexec', 'run0'])
export const SYSTEMCTL_POWER = new Set(['shutdown', 'reboot', 'halt', 'poweroff', 'kexec', 'soft-reboot'])

/** Os outros programas privilegiados que uma regra pode citar (ver `privilegedOf`). */
const OTHER_PRIVILEGED = ['machinectl', 'init', 'telinit']

/**
 * ⛔ O QUE SÓ A REGRA EXATA ABRE. Para as travas, casar não basta: `ssh 10.10.0.1 *` casa `ssh 10.10.0.1 rm -rf /x` e NÃO o
 * libera; a regra que CITA o `rm -rf` libera. O mesmo na rede: `*` casa `localhost:7099` e não abre a rede local. Devolve as
 * travas que esta regra (de `allow`) abre; a regra larga só a COBRE se abrir todas elas também.
 *
 * ⚖️ Em 27/12, na .4, a comparação era só de padrões: a Maya pediu `ssh 10.10.0.1 rm -rf <pasta>` para o Argos, que tinha
 * `ssh 10.10.0.1 *`, e a regra entrou na hora, como "não abre acesso", sem o administrador. Ela mesma a retirou, sem uso.
 * Sinal de falha: `Applied now (restricts or does not open access)` numa regra que cita `rm -rf`, `sudo` ou rede local.
 *
 * ⚡ GUARDADO por regra (só depende da categoria e do texto): o detector de ampliação compara cada regra nova com cada antiga,
 * em cada revisão do catálogo, para dizer se um pedido é restauração. Refeito a cada par, abrir a lista de pedidos de um agente
 * de 221 regras parou o servidor INTEIRO por ~155 s, seis vezes seguidas (28/12, na .4). Sinal de falha: `exactOpenings` na
 * pilha de `[vigia] event loop TRAVADO`.
 */
export function exactOpenings(rule: Pick<IPermissionRule, 'category' | 'pattern'>): ReadonlySet<string> {
  const key = `${rule.category}\n${rule.pattern}`
  const known = openings.get(key)
  if (known) return known
  const found = readOpenings(rule)
  // Cheio, esvazia: refazer uma volta é barato, e o mapa não cresce com o que os agentes pedem.
  if (openings.size >= OPENINGS_LIMIT) openings.clear()
  openings.set(key, found)
  return found
}

const OPENINGS_LIMIT = 5_000
const openings = new Map<string, ReadonlySet<string>>()

function readOpenings(rule: Pick<IPermissionRule, 'category' | 'pattern'>): Set<string> {
  const pattern = rule.pattern.trim()
  const found = new Set<string>()
  if (rule.category === 'network') {
    // O nome pode resolver para a rede local, e isso só se sabe na conexão: toda regra sem curinga conta. Loopback: a exata é a porta.
    if (!pattern.includes('*')) found.add(/^(localhost|127\.0\.0\.1)(:|$)/i.test(pattern) ? `loopback:${pattern.toLowerCase()}` : 'exact-host')
    return found
  }
  if (rule.category !== 'terminal') return found
  for (const lock of DENIED) if (!COMMAND_LOCKS.has(lock.reason) && lock.pattern.test(pattern)) found.add(`lock:${lock.reason}`)
  for (const floor of citedFloors(pattern)) found.add(`floor:${floor}`)
  const words = pattern.split(/\s+/)
  const cited = new Set(words.flatMap((word) => word.replace(/\*/g, ' ').split(/\s+/)))
  for (const word of [...ESCALATE, ...POWER, ...SYSTEMCTL_POWER, ...OTHER_PRIVILEGED]) if (cited.has(word)) found.add(`cite:${word}`)
  // A linha remota que o gateway não lê (`ssh h bash -s`) só passa com a parte remota IGUAL: a que termina sem curinga pode ser ela.
  const remote = words.some((word) => word === 'ssh' || word.endsWith('/ssh')) || words[0]!.includes('*')
  if (remote && words.length > 2 && !/[*?]/.test(words.at(-1)!)) found.add(`remote:${words.join(' ')}`)
  return found
}

const COMMAND_LOCKS: ReadonlySet<string> = new Set([PRIVILEGE_ESCALATION, HOST_POWER])
