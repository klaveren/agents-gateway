import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * ⛔ Onde o PRÓPRIO gateway mora, fora da pasta de dados: a configuração (no Mac, `~/Library/Application Support/Agents
 * Gateway`, com o `config.env` e a chave), o LaunchAgent, a pasta de onde ele roda (o repositório com o `dist/` e o `.env`) e o
 * app. Uma fonte só para o cerco do agente de máquina (`machineDenied`) e para as ferramentas de arquivo (`deniedPath`): o que
 * o agente grava aqui roda FORA do cerco no próximo início do gateway.
 */
export function gatewayInstallPaths(execPath: string = process.execPath): string[] {
  const app = /^(.*?\.app)\//.exec(execPath)?.[1]
  return [
    join(homedir(), 'Library', 'Application Support', 'Agents Gateway'),
    join(homedir(), 'Library', 'LaunchAgents', 'com.agents-gateway.server.plist'),
    process.cwd(),
    ...(app ? [app] : []),
  ]
}
