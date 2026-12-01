# Guia de texto e estilo da interface

Padrão do `web/src` (textos em português; identificadores em inglês). Vale para tela nova e para ajuste de tela velha.
Componentes de referência: `components/SaveFooter.vue` (um Salvar por tela), `components/ConfirmDialog.vue` (confirmação)
e o comentário de `.btn` em `style.css`. Ações repetidas em mais de uma tela (menu da conversa, por exemplo) ficam numa
definição só, como em [`src/lib/conversationActions.ts`](src/lib/conversationActions.ts): rótulo, confirmação e ícone num
lugar, e as telas importam. Copie esse modelo antes de repetir o texto em outro componente.

## Verbos

| Verbo           | Quando                                            | Observação                                                                                                 |
| --------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Apagar**      | Destrói o dado (não volta).                       | Sempre confirma; vermelho. Nunca "Excluir" nem "Remover" para isso.                                        |
| **Remover**     | Tira de uma lista ou vínculo sem destruir o item. | Nunca "Tirar". Ex.: "Remover administrador".                                                               |
| **Salvar**      | Grava o que a pessoa digitou.                     | "Salvar valor", "Salvar chave"; ocupado: "Salvando…". Exceção: "Gravar no catálogo" (termo do Importador). |
| **Novo X**      | Botão de lista que começa uma criação.            | "Novo agendamento". Sem "+".                                                                               |
| **Criar X**     | Envia o formulário de criação.                    | "Criar token".                                                                                             |
| **Adicionar**   | Põe um item dentro de uma lista.                  | "Adicionar variável". Sem "+" nem "Acrescentar".                                                           |
| **Recusar**     | Rejeita um pedido.                                | Ocupado: "Recusando…". Aprovar: "Aprovando…".                                                              |
| **Desarquivar** | Desfaz o Arquivar.                                | Em toda parte (não "Voltar à caixa").                                                                      |
| **Copiar**      | Copia para a área de transferência.               | Depois do clique: "Copiado" (maiúscula).                                                                   |

## Confirmações

- Toda ação destrutiva confirma por `ConfirmDialog`. Nunca `window.confirm` (não abre em navegador embutido); em código, `composables/useConfirm.ts` dá `await ask({ … })`.
- Vermelho (`tone` padrão) **só** para destruir. O resto usa `tone="neutral"`: Permitir, Deixar ler, Tornar de máquina, Gerar, Restaurar, Mover, Aprovar, Reverter, Encerrar.
- Título: `<Verbo> <o/a> <objeto> <nome>?`, com aspas retas — `Apagar o servidor "Servidor 4"?`. Dentro de atributo, `&quot;`.
- O botão repete o verbo do título (`action="Apagar"`).

## Botões

| Caso                          | Classes                                        |
| ----------------------------- | ---------------------------------------------- |
| Ordem das classes             | `btn btn-<variante> [btn-sm]` e depois o resto |
| Ação da tela ou formulário    | `btn btn-primary`                              |
| Ação dentro de lista ou barra | `btn btn-secondary btn-sm`                     |
| Apagar (item de lista)        | `btn btn-danger btn-sm`                        |
| Remover de lista              | `btn btn-ghost btn-sm` (sem vermelho)          |
| Cancelar, Fechar, Recusar     | `btn btn-ghost`                                |
| Copiar                        | `btn btn-secondary btn-sm`                     |

## Grafia

| Escreva  | Não escreva                        |
| -------- | ---------------------------------- |
| ID       | id, Id                             |
| provedor | provider                           |
| regra    | rule                               |
| gatilho  | trigger                            |
| E-mail   | Email, email (no começo de rótulo) |

Vale para o texto visível. Em código, `id`, `provider`, `rule` e `trigger` seguem em inglês.

## Vazio e carregando

| Estado           | Texto                                              |
| ---------------- | -------------------------------------------------- |
| Lista vazia      | `Nenhum(a) X ainda.`                               |
| Vazia por filtro | `Nenhum(a) X com essa busca.` / `… neste período.` |
| Carregando       | `Carregando…`                                      |

## Listas

Toda lista lateral (conversas, mensagens, agentes, projetos…) usa os componentes de `src/components/list/`. Nada de cabeçalho, busca ou linha montados à mão: a tela nunca pode ficar diferente de outra.

| Componente                  | Faz                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `ListPane`                  | Cabeçalho: título, busca (um estilo, uma altura), filtros (`.chip`), ações (`ListMenu`) e corpo com o mesmo respiro |
| `ListMenu`                  | O menu ⋯ ao lado da busca                                                                                           |
| `ListRow`                   | A linha: avatar (um tamanho), título + hora, prévia, selos, indicadores, deslizar e menu ⋯                          |
| `ListEmpty` / `ListLoading` | `Nenhum(a) X ainda.` / `Carregando…`                                                                                |

- As ações da linha vão como dados (`IRowAction`: `id`, `label`, `icon`, `tone`, `handler`, `visible`, `swipe`). A primeira com `swipe` é a do "deslizar até o fim".
- Só oferece ação que o servidor suporta (Mensagens não tem Apagar: só Arquivar).
- Rótulos de ações de conversa vêm de `lib/conversationActions.ts`.

## Celular

Abaixo de `md` (768 px) a tela é de dedo. Regras:

- **Barra inferior**: no máximo 4 destinos fixos (Conversas, Mensagens, Uso, Agentes) + **Mais**. Nada de rolagem de lado. O resto (Projeto, Recursos, Docs, Sistema, o seletor de projeto e a conta) mora na folha "Mais" (`MoreSheet`), que lê as mesmas listas do trilho (`components/navItems.ts`). Se a tela aberta mora lá dentro, o item **Mais** fica aceso: sempre há um destino aceso.
- **Alvos de toque**: todo ícone ou controle clicável tem ao menos 28 px de área (32 de preferência: `h-8 w-8`). O "Voltar" da conversa tem 44×44. Botões de texto de barra (status da conversa, "Executou N ferramentas") têm `min-h-8`. Paginação e botão de remover: 32 px.
- **Ícone sozinho leva `aria-label`** igual ao `title`.
- **Campos**: `input`, `textarea` e `select` têm 16 px abaixo de 768 px (regra global em `style.css`); fonte menor faz o iOS dar zoom ao focar. Não use `text-xs`/`text-sm` esperando que valha no celular.
- **Ação escondida no hover não existe no toque**: o menu ⋯ da linha fica sempre à vista (discreto) em tela estreita ou sem hover; o gesto de deslizar é um atalho, nunca o único caminho.
