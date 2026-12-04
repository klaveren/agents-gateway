import assert from 'node:assert'
import { describe, it } from 'node:test'
import type { IConversationTurn } from '@domain/models/Conversation.Model'
import { searchTurns } from './ConversationSearch.Policy'

const turn = (index: number, request: string, text: string): IConversationTurn => ({ sessionId: 's', index, at: new Date(2026, 11, index + 1), request, text, toolCalls: [] })

describe('searchTurns — a busca na conversa', () => {
  const turns = [turn(0, 'Qual a configuração do Kafka?', 'A porta é 9092.'), turn(1, 'E o banco?', 'O banco usa a Configuracao padrão.'), turn(2, 'bom\n\ndia', 'Oi')]

  it('ignora acento e caixa, do turno mais recente ao mais antigo, pedido e resposta', () => {
    assert.deepStrictEqual(
      searchTurns(turns, 'configuracao').map((hit) => [hit.index, hit.role, hit.match]),
      [
        [1, 'agent', 'Configuracao'],
        [0, 'person', 'configuração'],
      ],
    )
  })

  it('o trecho em volta da frase vem partido para a tela destacar', () => {
    const [hit] = searchTurns(turns, 'porta')
    assert.deepStrictEqual([hit.before, hit.match, hit.after], ['A ', 'porta', ' é 9092.'])
  })

  it('espaço da frase acha quebra de linha no texto', () => {
    assert.deepStrictEqual(
      searchTurns(turns, 'bom dia').map((hit) => [hit.index, hit.match]),
      [[2, 'bom dia']],
    )
  })

  it('frase vazia não acha nada; o limite corta', () => {
    assert.deepStrictEqual(searchTurns(turns, '   '), [])
    assert.strictEqual(searchTurns(turns, 'o', 2).length, 2)
  })
})
