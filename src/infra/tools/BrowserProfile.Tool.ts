import { BROWSER_PROFILE_TOOL } from '@domain/models/BrowserProfile.Model'
import { PRINCIPAL_PROFILE, profileSlug, type BrowserProfiles } from '@infra/mcp/BrowserProfiles.Service'
import type { ILocalTool, IToolResult } from './Tool.Types'

/** O que a ferramenta usa: os perfis guardados e fechar o navegador da conversa (larga o perfil em uso). */
export interface IBrowserProfileDesk {
  profiles: Pick<BrowserProfiles, 'ownerOf' | 'chosen' | 'list' | 'choose' | 'isRunning'>
  closeBrowser(sessionId: string): Promise<void>
  /** Larga o navegador de uma conversa parada: `undefined` largou; texto: o motivo de não largar (tela aberta, vigia ativa). */
  releaseIdle(sessionId: string): Promise<string | undefined>
}

/**
 * 🌐 `browser_profile`: o agente que guarda o login lista os perfis dele no projeto, cria um e troca o desta conversa (a tela
 * mostra a mesma escolha). ⛔ Só a conversa em curso, só o agente e o projeto dela; nunca apaga (isso é da tela). ⚖️ Um perfil por
 * conversa por vez: o que outra conversa segura com turno rodando é recusado (parada, é largado na hora); trocar fecha o navegador desta (o próximo uso abre no perfil novo).
 */
export function browserProfileTool(desk: IBrowserProfileDesk): ILocalTool {
  return {
    origin: 'local',
    name: BROWSER_PROFILE_TOOL,
    description:
      'Saved browser logins of this agent in this project. No name: lists profiles (which this conversation uses, which another conversation holds). ' +
      "With name: uses that profile in this conversation, creating it if new; closes this conversation's open browser (pages are lost; next browser use opens in it). " +
      'A profile in use by a running turn of another conversation cannot be used: pick or create another. One held by an idle conversation is taken over. Cannot delete profiles.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: `Profile to use or create (letters, numbers, "-"); "${PRINCIPAL_PROFILE}" is the default one` } },
      required: [],
      additionalProperties: false,
    },
    async execute(args, context): Promise<IToolResult> {
      const sessionId = context?.sessionId
      const owner = sessionId ? desk.profiles.ownerOf(sessionId) : undefined
      if (!sessionId || !owner) return { status: 'error', result: `${BROWSER_PROFILE_TOOL} only works inside a conversation.` }
      if (!owner.keepLogin) return { status: 'error', result: 'This agent does not keep browser logins (browser.keepLogin is off).' }
      const current = desk.profiles.chosen(sessionId)
      const raw = typeof args.name === 'string' ? args.name.trim() : ''
      if (!raw) {
        const lines = desk.profiles.list(owner.agentId, owner.projectId).map((info) => {
          const mark = info.name === current ? ' (this conversation)' : info.holder && info.holder !== sessionId ? ` (in use by conversation ${info.holder})` : ''
          return `- ${info.name}${mark}`
        })
        return { status: 'success', result: `Browser profiles:\n${lines.join('\n')}` }
      }
      const name = raw.toLowerCase() === PRINCIPAL_PROFILE ? PRINCIPAL_PROFILE : profileSlug(raw)
      if (!name) return { status: 'error', result: 'Invalid profile name: use letters and numbers.' }
      const taken = desk.profiles.list(owner.agentId, owner.projectId).find((info) => info.name === name)
      if (taken?.holder && taken.holder !== sessionId) {
        const refusal = desk.profiles.isRunning(taken.holder) ? 'a running turn' : await desk.releaseIdle(taken.holder)
        if (refusal)
          return {
            status: 'error',
            result: `Profile "${name}" is in use by ${refusal} in conversation ${taken.holder}; pick or create another profile with ${BROWSER_PROFILE_TOOL}.`,
          }
      }
      if (name === current) return { status: 'success', result: `This conversation already uses profile "${name}".` }
      try {
        await desk.closeBrowser(sessionId)
        if (!desk.profiles.choose(sessionId, owner, name, 'agent')) return { status: 'error', result: 'The browser of this conversation is still open; try again.' }
      } catch (error: unknown) {
        return { status: 'error', result: `Could not switch: ${error instanceof Error ? error.message : String(error)}` }
      }
      return { status: 'success', result: `This conversation now uses browser profile "${name}"; the browser opens in it on next use. Earlier pages are closed.` }
    },
  }
}
