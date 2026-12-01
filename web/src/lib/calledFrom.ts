/** 🌉 De onde veio a conversa aberta por um agente de OUTRO projeto (`metadata.calledFrom`, só o servidor escreve). */
export interface ICalledFrom {
  projectId: string
  agentId: string
  conversationId: string
}

export function calledFromOf(metadata: Record<string, unknown> | undefined): ICalledFrom | undefined {
  const value = metadata?.calledFrom as Partial<ICalledFrom> | undefined
  return typeof value?.projectId === 'string' && typeof value.agentId === 'string' && typeof value.conversationId === 'string'
    ? { projectId: value.projectId, agentId: value.agentId, conversationId: value.conversationId }
    : undefined
}

/** A etiqueta: "chamada por <agente> (projeto <nome>)". */
export function calledFromLabel(called: ICalledFrom, agentName: string | undefined, projectName: string | undefined): string {
  return `chamada por ${agentName ?? called.agentId} (projeto ${projectName ?? called.projectId})`
}
