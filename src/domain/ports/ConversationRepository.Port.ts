import type { IConversationFile } from '@domain/models/ConversationFile.Model'
import type { IConversationPanel, IPanelGlance } from '@domain/models/ConversationPanel.Model'
import type { IErrorLog, IErrorLogQuery, ITurnRefusal } from '@domain/models/ErrorLog.Model'
import { ITodoItem } from '@domain/models/ConversationTodo.Model'
import { TClassification } from '@domain/models/Classification.Model'
import { IUsageQuery, IUsageRow } from '@domain/models/Usage.Model'
import type { IToolUsage } from '@domain/models/ToolUsage.Model'
import {
  IConversationPage,
  IConversationPageQuery,
  IConversationScope,
  IConversationSession,
  IConversationStats,
  IConversationTurn,
  IOwnerFilter,
  INativeSnapshot,
} from '@domain/models/Conversation.Model'

/**
 * Onde a conversa fica guardada. O domínio não sabe qual é o banco — nem se existe um.
 *
 * ⚠️ NENHUM MÉTODO AQUI PODE DERRUBAR UM TURNO. A implementação registra; se o banco cair, a
 * conversa continua acontecendo — o mesmo princípio que o `McpServerClient` já segue com o MCP fora
 * do ar. Perder o registro de um turno é ruim; perder o turno de quem estava trabalhando é pior, e
 * é o que aconteceria se um `await` de escrita lançasse no meio do stream. A única exceção é `setShared`,
 * que nunca roda dentro de um turno (ver abaixo).
 */
/** A janela de turnos (ver `listTurnsPage`): `limit` sem `after` = os mais recentes (antes de `before`, se vier). */
export interface ITurnWindow {
  limit?: number
  before?: number
  after?: number
}

/** A janela sobre a lista inteira (o que o repositório sem `listTurnsPage` faz, e a regra que o do banco segue). */
export function turnWindow<T extends { index: number }>(all: readonly T[], window: ITurnWindow): { turns: T[]; hasMore: boolean } {
  if (window.after !== undefined) {
    const turns = all.filter((turn) => turn.index > window.after!)
    return { turns, hasMore: all.some((turn) => turn.index <= window.after!) }
  }
  const older = window.before === undefined ? [...all] : all.filter((turn) => turn.index < window.before!)
  const turns = window.limit === undefined ? older : older.slice(Math.max(0, older.length - window.limit))
  return { turns, hasMore: older.length > turns.length }
}

export interface IConversationRepository {
  /** Cria ou atualiza o cabeçalho da conversa. */
  saveSession(session: IConversationSession): Promise<void>

  /**
   * Acrescenta um turno e atualiza os contadores do cabeçalho.
   *
   * Devolve o índice EM QUE O TURNO FICOU — pode não ser o pedido, se ele já estava ocupado — ou
   * `undefined` se não gravou. Quem rotula o turno depois usa este, não o que pediu.
   */
  appendTurn(turn: IConversationTurn): Promise<number | undefined>

  /**
   * ⛔ A MENSAGEM VAI AO BANCO NO ENVIO, não no fim do turno: grava o turno EM ANDAMENTO (pedido, sem resposta) e devolve o
   * índice em que ficou. Antes o pedido só existia na memória até o turno acabar — o processo que caía no meio levava a
   * mensagem junto, e a pessoa via a conversa como se nunca tivesse escrito.
   * Fora das leituras do histórico enquanto roda (a tela mostra o turno ao vivo); `finishTurn` ou `closeInterruptedTurns`
   * o fecham.
   */
  startTurn?(turn: IConversationTurn): Promise<number | undefined>

  /** O andamento do turno que roda (texto, ferramentas até agora), gravado de tempos em tempos: a queda não leva tudo. */
  checkpointTurn?(turn: IConversationTurn): Promise<void>

  /** Fecha o turno aberto por `startTurn` com o que ele deu, no mesmo índice. */
  finishTurn?(turn: IConversationTurn): Promise<void>

  /** Tira o turno aberto que não chegou a rodar (a conversa já respondia: o pedido foi recusado, não perdido). */
  dropTurn?(sessionId: string, index: number): Promise<void>

  /**
   * Na subida do gateway: todo turno que ficou em andamento é de um processo que morreu. Vira interrompido, com o pedido e
   * o que tinha andado, e `note` como erro. Devolve quantos. ⚠️ Só na subida: chamado com o gateway rodando, fecharia
   * turnos vivos.
   */
  closeInterruptedTurns?(note: string): Promise<number>

  /** O retrato agregado de TODAS as conversas — somado no banco, não sobre a página listada. */
  stats(scope?: IConversationScope): Promise<IConversationStats>

  /**
   * O uso de um período, linha por dia de conversa (`IUsageRow`) — quem monta totais e gráficos é
   * `Usage.Service`. ⛔ O recorte por dono (`query.owner`) é o mesmo da listagem: é ele que impede o
   * "meu uso" de uma pessoa de somar as conversas de outra.
   */
  usage(query: IUsageQuery): Promise<IUsageRow[]>
  /** O peso de cada ferramenta no recorte (estimativa, ver `ToolUsage.Model`). Opcional: sem ele, a tela não mostra o bloco. */
  toolUsage?(query: IUsageQuery): Promise<IToolUsage[]>
  /** O registro de erros: ferramentas que falharam, turnos com erro e interrompidos (ver `ErrorLog.Model`). */
  errors?(query: IErrorLogQuery): Promise<IErrorLog>
  /** Guarda o início de turno recusado (409/422/429), apagando o de mais de 30 dias. Nunca lança. */
  recordRefusal?(refusal: ITurnRefusal): Promise<void>

  /**
   * Rotula um turno já gravado e recalcula o rótulo da conversa: o PIOR entre os turnos (`worstOf`).
   *
   * ⚖️ Passo separado do `appendTurn` de propósito: classificar custa uma chamada a um modelo, e o
   * turno não pode esperar por ela para ser registrado. Grava-se primeiro o que aconteceu; o rótulo
   * chega depois. Só ARMAZENA — quem classifica é outra peça.
   */
  classifyTurn(sessionId: string, index: number, classification: TClassification): Promise<void>

  /** Grava a sugestão de próximo passo no turno JÁ GRAVADO (ver `INextStepSuggester`). Ausente: a sugestão não fica. */
  suggestTurn?(sessionId: string, index: number, suggestion: string): Promise<void>

  /**
   * Conversas mais recentes primeiro. `filter` casa contra `metadata`.
   *
   * `owner` recorta pelo DONO (`metadata.owner`): `{ id, account? }` devolve só as dele, `null` só as
   * SEM dono, ausente não recorta. É o que impede a lista de uma pessoa de ser a de todo mundo.
   */
  listSessions(options?: {
    limit?: number
    filter?: Record<string, unknown>
    owner?: IOwnerFilter | null
    archived?: boolean
    scope?: IConversationScope
  }): Promise<IConversationSession[]>
  /** Arquiva (ou desarquiva) a conversa: sai da caixa de entrada, não é retomada sozinha, nada some. */
  setArchived?(sessionId: string, archived: boolean, by?: string): Promise<void>
  /** Renomeia a conversa. `false`: não está no banco (ainda sem turno, ou apagada). */
  setTitle?(sessionId: string, title: string): Promise<boolean>
  /** Quantas arquivadas a pessoa tem. */
  countArchived?(owner?: IOwnerFilter | null): Promise<number>

  /** Põe as conversas destes agentes no projeto (a migração para projetos). Devolve quantas mudaram. */
  assignProject(agentIds: readonly string[], projectId: string): Promise<number>

  /**
   * Uma página de TODAS as conversas, para o monitor: busca, filtro e paginação no banco.
   *
   * ⚖️ Existe ao lado de `listSessions` porque recorta outra coisa: aquele filtra pelo DONO, este
   * atravessa todos e só deve ser chamado por quem administra.
   */
  pageSessions(query: IConversationPageQuery): Promise<IConversationPage>

  /** Os turnos de uma conversa, em ordem. É isto que reabre o histórico. */
  listTurns(sessionId: string): Promise<IConversationTurn[]>

  /**
   * Uma JANELA dos turnos, em ordem: os `limit` mais recentes antes de `before` (o índice), ou os depois de `after`. É o que a
   * tela carrega aos poucos (os recentes primeiro, os antigos ao rolar). `hasMore`: há turno antes do primeiro devolvido.
   * Ausente: quem lê usa `listTurns` e recorta.
   */
  listTurnsPage?(sessionId: string, window: ITurnWindow): Promise<{ turns: IConversationTurn[]; hasMore: boolean }>

  /**
   * O cabeçalho de UMA conversa. Existe para responder "de quem é isto?" antes de entregar o
   * conteúdo — filtrar a listagem não protege nada se o detalhe abre por id.
   */
  findSession(sessionId: string): Promise<IConversationSession | undefined>

  /** Guarda (ou, com `null`, limpa) o estado do SDK da conversa, para a retomada. Opcional: sem ele, só a transcrição. */
  saveNative?(sessionId: string, snapshot: INativeSnapshot | null): Promise<void>
  findNative?(sessionId: string): Promise<INativeSnapshot | undefined>

  /** A lista de tarefas da conversa (ver `ConversationTodo.Model`). Opcional: sem ela, não há `update_todos`. */
  todos?(sessionId: string): Promise<{ items: ITodoItem[]; updatedAt?: Date }>
  /** ⛔ Grava ou falha: a escrita É o que a ferramenta pediu. A conversa já tem de existir. */
  saveTodos?(sessionId: string, items: ITodoItem[]): Promise<void>
  /** O painel da conversa (ver `ConversationPanel.Model`). */
  panel?(sessionId: string): Promise<IConversationPanel>
  savePanel?(sessionId: string, panel: IConversationPanel): Promise<void>
  /** O resumo do painel para a lista de conversas (ver `panelGlance`), sem reler o painel que não mudou. */
  panelGlance?(sessionId: string): Promise<IPanelGlance>
  /** Os arquivos que o agente entregou (ver `ConversationFile.Model`): os dados, sem o conteúdo. */
  files?(sessionId: string): Promise<IConversationFile[]>
  /** Um arquivo entregue, com o conteúdo. */
  file?(sessionId: string, id: string): Promise<{ file: IConversationFile; data: Buffer } | undefined>
  /** ⛔ Grava ou falha: a entrega É o que a ferramenta pediu. */
  saveFile?(file: IConversationFile, data: Buffer): Promise<void>

  /**
   * Abre ou fecha a conversa por link. `shareId` só entra quando vem: fechar não o apaga, para
   * reabrir devolver o MESMO link.
   *
   * ⚠️ Fechar precisa REVOGAR de verdade — o link continua na mão de quem o recebeu, e é a leitura
   * por `findByShareId` que decide se ele ainda abre.
   *
   * ⛔ ÚNICA escrita que NÃO engole o erro: aqui a escrita É a ação pedida, e falhar em silêncio
   * diria "descompartilhado" com o link ainda aberto. Não roda dentro de um turno, então lançar não
   * derruba conversa nenhuma.
   */
  setShared(sessionId: string, shared: boolean, shareId?: string): Promise<void>

  /** A conversa cujo LINK público é este `shareId`. Distinta de `findSession`, que casa pelo id da sessão. */
  findByShareId(shareId: string): Promise<IConversationSession | undefined>

  /**
   * Apaga o registro de uma conversa — cabeçalho e turnos.
   *
   * ⚠️ NÃO ENCOSTA NA SESSÃO VIVA. Quem quer parar o que está rodando cancela a sessão; isto aqui
   * só remove o histórico. São coisas distintas, e apagar as duas de uma vez esconderia que a
   * conversa pode continuar viva na memória do provider depois de sumir da lista.
   */
  deleteSession(sessionId: string, by?: string): Promise<void>
}
