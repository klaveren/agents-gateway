import { join } from 'node:path'
import dotenv from 'dotenv'
dotenv.config({ override: true })
// ⛔ Antes de qualquer biblioteca: algumas (a de imagens, a de documentos) chamam `process.report.getReport()` para saber o
// tipo de Linux, e o relatório consulta o DNS para CADA conexão aberta, no fio principal. Com o DNS mudo, o gateway inteiro
// travava por minutos (visto na .4). Sem a parte de rede, o relatório não toca no DNS.
// (`excludeNetwork` existe no Node 24; os tipos instalados ainda não o têm.)
if (process.report) (process.report as NodeJS.ProcessReport & { excludeNetwork?: boolean }).excludeNetwork = true

import { setTracingDisabled } from '@openai/agents'
import { makeAuth } from '@composition/factories/Auth.Factory'
import {
  makeAuthController,
  makeController,
  makeMcpProxyController,
  makePackagesController,
  makeHooksController,
  makeProjectsController,
  makeGuidanceController,
  makeSchedulesController,
  makePermissionsController,
  makePermissionRequestsController,
  makeLedgerController,
  makeAuditController,
  makeConnectController,
  makeProjectConnections,
  makeProjectConnectionsController,
  makeProjectAccountsController,
  makeSecretMaskController,
  makeImportController,
  makeCatalogController,
  makeMcpServersController,
  makeProvidersController,
  makeUsageController,
  makeModelGroupRetirement,
} from '@composition/factories/Controller.Factory'
import { cleanupOrphans } from '@infra/sandbox/Docker.Sandbox'
import { persistInstalls } from '@infra/packages/Persistent.Installs'
import { makeProjects, migrateToProjects } from '@composition/factories/Projects.Factory'
import { ConnectedModelsMigration } from '@application/ConnectedModels.Migration'
import { makeProjectVariablesController, migrateMcpEnvToProjects } from '@composition/factories/ProjectVariables.Factory'
import { makeSpeechController } from '@composition/factories/Speech.Factory'
import { makeAgentProjectLayerController } from '@composition/factories/AgentProjectLayers.Factory'
import { reconcileCatalogHistory } from '@composition/factories/CatalogHistory.Factory'
import { syncResourceFiles } from '@composition/factories/ResourceFiles.Factory'
import { DEAD_WORKTREE_SWEEP_MS, projectSandbox, sweepCommandLogs, sweepDeadWorktrees, sweepProjectMountPoints } from '@infra/sandbox/Project.Sandbox'
import { startEventLoopWatchdog } from '@infra/system/EventLoop.Watchdog'
import { startMemoryWatch } from '@infra/system/Memory.Watch'
import { bootIssues, bootWarnings } from '@infra/http/Boot.Checks'
import { clearSessionWorkspaces } from '@infra/adapters/support/Subscription.Workspace'
import { makeTools } from '@composition/factories/Tools.Factory'
import { agentsReachGatewayApiOn } from '@composition/factories/Installation.Settings'
import { makeScheduleRunner } from '@composition/factories/Schedules.Factory'
import { makeLateReplies } from '@composition/factories/LateReplies.Factory'
import { makeOpenBrowsers } from '@composition/factories/OpenBrowsers.Factory'
import { makeWatchRunner } from '@composition/factories/Watches.Factory'
import { warnIfProofDisabled } from '@infra/http/Caller.Proof'
import { HttpServer } from '@infra/http/Http.Server'

/**
 * Precisa acontecer antes de qualquer agente ser construído: só de importar o
 * `@openai/agents` o exportador de tracing da OpenAI é registrado, e ele envia prompts,
 * entradas e saídas de tool para api.openai.com autenticando com a OPENAI_API_KEY.
 */
setTracingDisabled(true)

/**
 * O `@google/adk` lê `GOOGLE_GENAI_API_KEY` ou `GEMINI_API_KEY` — nunca `GOOGLE_API_KEY`,
 * que é o nome usado pelo SDK legado da lane chat. Sem esta ponte, a lane agent do Gemini
 * falha na primeira chamada com "API key must be provided".
 */
function bridgeGoogleApiKey(): void {
  if (process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY) return
  if (!process.env.GOOGLE_API_KEY) return

  process.env.GOOGLE_GENAI_API_KEY = process.env.GOOGLE_API_KEY
  console.log('[config] GOOGLE_GENAI_API_KEY ausente; usando GOOGLE_API_KEY para o @google/adk.')
}

/** A porta já abriu: daqui em diante uma falha do boot é só log — o servidor está no ar e atendendo. */
let listening = false

async function bootstrap() {
  const issues = bootIssues()
  if (issues.length) {
    for (const issue of issues) console.error(`[security] ${issue}`)
    process.exit(1)
  }
  for (const warning of bootWarnings()) console.warn(`[security] ${warning}`)
  bridgeGoogleApiKey()
  // O que a guia Pacotes e os gerenciadores (npm -g, pip --user, uv, cargo, go, gem) instalam vai para o PVC
  // e entra no PATH de tudo que este processo lança.
  persistInstalls()

  // Conecta os servidores MCP cadastrados sem esperar: nenhum `connect()` lança, e servidor fora do ar
  // tenta de novo sozinho (com backoff) na primeira vez que uma ferramenta dele for pedida.
  void makeTools().mcp.connectAll()
  // E os mantém de pé: um `ping` a cada `MCP_MONITOR_SECONDS` (padrão 60 s) reconecta sozinho quem caiu (ver `McpRegistry.startMonitor`).
  makeTools().mcp.startMonitor()
  // Contêineres e redes de MCP que um processo anterior deixou (queda, reinício) saem antes de tudo.
  void cleanupOrphans()
  // Os diretórios vazios das conversas de assinatura de um processo anterior.
  clearSessionWorkspaces()

  // Com contas locais há prova (a do token deste gateway); o aviso fica para quem roda sem banco.
  warnIfProofDisabled(makeAuth().proof)
  // Sem nenhuma conta: o código que a tela de setup pede. Só quem lê o log do servidor o tem.
  const accounts = makeAuth().accounts
  if (accounts?.setupRequired()) console.log(`[setup] Nenhuma conta ainda. Código de instalação do primeiro admin: ${accounts.setupCode}`)

  // 🐕 A thread principal presa por mais de 10 s deixa a pilha no log (ver `EventLoop.Watchdog`).
  if (!process.env.NODE_TEST_CONTEXT) startEventLoopWatchdog()
  // 🧠 O heap que cresce deixa no log de onde vem a memória viva, a cada degrau (ver `Memory.Watch`).
  if (!process.env.NODE_TEST_CONTEXT) startMemoryWatch({ dir: process.env.GATEWAY_HEAP_DIR || join(process.cwd(), 'data', 'heap') })
  const controller = makeController()
  // ⛔ Antes de qualquer turno: o que ficou em andamento é do processo que caiu. A mensagem já está no banco (ver `startTurn`);
  // aqui o turno vira interrompido e volta ao histórico, com o que tinha andado.
  const interrupted = await controller.conversations.closeInterruptedTurns?.('O gateway caiu no meio deste turno: a mensagem ficou gravada; a resposta parou aqui.')
  if (interrupted) console.warn(`[conversas] ${interrupted} turno(s) interrompido(s) pela queda anterior voltaram ao histórico.`)
  // O cerco dos agentes de projeto: testado agora, para o log dizer cedo se o Bash deles vai ficar bloqueado.
  void projectSandbox().status()
  // Os pontos de montagem que um processo anterior deixou nas pastas dos projetos (ver `sweepMountPoints`).
  sweepProjectMountPoints()
  // 🧹 E de tempos em tempos as worktrees mortas: no projeto sempre ocupado, a varredura do fim do comando não chega a elas.
  if (!process.env.NODE_TEST_CONTEXT) setInterval(() => sweepDeadWorktrees(), DEAD_WORKTREE_SWEEP_MS).unref()
  // Os logs de comando de um processo anterior: ninguém mais os lê (ver `sweepCommandLogs`).
  sweepCommandLogs()
  // Uma vez: o que existia antes dos projetos vai para o projeto `geral` (ver `migrateToProjects`).
  await migrateToProjects(controller.conversations)
  // O segredo que um MCP guardava vai para os projetos (o MCP não guarda mais segredo; ver `migrateMcpEnvToProjects`).
  try {
    migrateMcpEnvToProjects()
  } catch (error: unknown) {
    console.error('[variáveis] a migração dos segredos dos MCPs falhou:', error)
  }
  // O histórico do catálogo: baseline do que não tem revisão e deriva do que mudou fora dele (semente, migrações, banco).
  reconcileCatalogHistory()
  // Só modelo habilitado fica nas sequências de modelos: limpa o que já estava gravado (idempotente).
  await makeModelGroupRetirement()
    .retire('boot')
    .catch((error: unknown) => console.error('[model-groups] limpeza do boot falhou:', error))
  // As pastas dos arquivos de recurso, a partir do catálogo (ver `ResourceFile.Model`).
  syncResourceFiles()
  const server = new HttpServer(
    controller,
    makeAuthController(),
    makeProvidersController(),
    makeUsageController(controller.conversations, controller.usageCap),
    makeMcpServersController(),
    makeMcpProxyController(),
    makePackagesController(),
    makeHooksController(),
    makeProjectsController(),
    makeGuidanceController(),
    makeSchedulesController(),
    makePermissionsController(),
    makeProjectAccountsController(),
    makeSecretMaskController(),
    makeImportController(),
    makeCatalogController(),
    makePermissionRequestsController(),
    makeLedgerController(),
    makeAuditController(),
    makeConnectController(controller),
    makeProjectConnectionsController(),
    makeProjectVariablesController(),
    makeAgentProjectLayerController(),
    makeSpeechController(),
  )
  server.start(Number.parseInt(process.env.PORT || '3000', 10))
  listening = true
  // O relógio dos agendamentos: depois de o servidor subir — ele executa pela API deste processo.
  // Aquece a cópia viva das Configurações (a do alcance à API do gateway vale já no primeiro comando).
  agentsReachGatewayApiOn()
  makeScheduleRunner().start()
  // 🌐 Quem perdeu o navegador no reinício, com vigia de pé: o aviso entra com as respostas guardadas, logo abaixo.
  makeOpenBrowsers().recover()
  makeWatchRunner().start()
  // 📬 As respostas de agentes que um deploy (ou uma conversa ocupada) não deixou entrar.
  makeLateReplies().start()
  // 🔌 A manutenção dos projetos conectados de antes (modelos e grupos passam a ser desta máquina), antes do vigia.
  new ConnectedModelsMigration({ connections: makeProjectConnections(), projects: makeProjects() }).run()
  // 🔌 O vigia dos projetos conectados: o aviso de atualização (a conexão sai daqui; a origem não nos alcança).
  makeProjectConnections().start()
}

bootstrap().catch((error: unknown) => {
  console.error('[boot] falhou:', error)
  // ⛔ Antes de a porta abrir não há servidor: sair com erro, para o systemd/launchd (e o deploy) verem a falha — nunca um
  // processo vivo que não atende.
  if (!listening) process.exit(1)
})
