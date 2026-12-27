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
| **Revogar**     | Invalida um token ou acesso emitido.              | Sempre confirma; vermelho. Ocupado: "Revogando…".                                                          |
| **Desinstalar** | Tira um pacote instalado.                         | Sempre confirma; vermelho. Ocupado: "Desinstalando…".                                                      |
| **Desconectar** | Rompe o vínculo com uma origem externa.           | Confirma; o projeto ou item continua aqui. Ocupado: "Desconectando…".                                      |
| **Descartar**   | Joga fora o que não foi gravado ou o pendente.    | Confirma quando esquece algo que não volta. Ocupado: "Descartando…".                                       |
| **Encerrar**    | Termina uma sessão ou terminal em curso.          | `tone="neutral"`. Ocupado: "Encerrando…".                                                                  |
| **Redefinir**   | Troca um segredo por outro (senha).               | Confirma. Ocupado: "Redefinindo…".                                                                         |
| **Trocar**      | Substitui um valor por outro (token, chave).      | "Trocar token". Confirma quando o antigo deixa de valer. Ocupado: "Trocando…".                             |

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

| Estado           | Texto                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| Lista vazia      | `Nenhum(a) X ainda.`                                                                                     |
| Vazia por filtro | `Nenhum(a) X com essa busca.` / `… neste período.`                                                       |
| Carregando       | `Carregando…` (nunca "Lendo…", "Buscando…", "Aguarde…"; botão ocupado: o verbo no gerúndio, "Entrando…") |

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

## Componentes base

Peças que se repetiam copiadas em cada tela. **Nada de cópia à mão**: se o desenho não serve, muda-se o componente (e todas as telas ganham).

| Peça                                           | Use quando                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components/ui/TabBar.vue`                     | Toda barra de guias. `v-model` + `items` (`id`, `label`, `count?`, `alert?`, `unsaved?`). Faz `tablist`/`tab`/`aria-selected`, setas e Home/End, e no celular rola de lado com a borda esmaecida. `variant="segmented"` para trocar entre 2–4 opções                                                     |
| `components/ui/SearchField.vue`                | Todo campo de busca ou filtro (a cápsula da `ListPane`). `label` vira o `aria-label`; `data-test` vai para o `<input>`. Exceção: o campo de dentro de um editor de código (`RepositoryFiles`) e o do menu `/` do `Composer` têm desenho próprio                                                          |
| `components/ui/InlineRows.vue`                 | A tabela embutida numa tela (linhas separadas, um respiro só). `empty="Nenhum(a) X ainda."` e `loading` trazem `ListEmpty`/`ListLoading`. Cada filha é um `<li>`                                                                                                                                         |
| `components/ui/IconButton.vue`                 | Todo botão que só tem ícone (ou glifo ↑ ↓ × −). `label` é obrigatório e vira `aria-label` + `title`. `size`: `md` 32 px (padrão), `sm` 28 px (o mínimo), `lg` 40 px (compositor), `touch` 44 px. Cor e fundo vão em `class`; sem `rounded-*`, é redondo. Nada de `<button title="…">` com só um `<Icon>` |
| `components/ui/StateBadge.vue`                 | O selo de uma opção que liga e desliga (Arquivos .env, Agente de máquina, alcance da API): `:on` âmbar, desligado cinza; o texto vai no slot                                                                                                                                                             |
| `.badge` + `badge-neutral/ok/warn/danger/info` | O estado ou a etiqueta de um item (mínimo 11px). `.badge-count` é o número ao lado de um rótulo (guia, menu). Contador de não lidas (trilho, barra): `badge-count bg-emerald-500 text-zinc-950`, nunca 9–10 px                                                                                           |
| `.page-title`                                  | O título do assunto aberto (detalhe, "Novo X"): `<h2 class="page-title">`. O título da página inteira é o `<h1>` da tela                                                                                                                                                                                 |
| `.section-title` / `.section-sub`              | O título de um bloco da tela (`<h2>`/`<h3>`) e a linha de explicação sob ele                                                                                                                                                                                                                             |
| `.card` / `.card-title`                        | A caixa de um assunto (`rounded-xl`, `p-4`, filhos em coluna com `gap-3`) e o título dela                                                                                                                                                                                                                |

- Guia nova = item novo no `items` do `TabBar`; `testPrefix` define o `data-test` (`<prefixo><id>`). Guia que troca de rota (Construir/Protocolo, Segurança) = item com `to`: vira link (`<nav>`, `aria-current="page"`), no mesmo desenho.
- **Exceção — abas de editor**: as abas de arquivo do `RepositoryFiles`, as do `LocalTerminal` e as do `LiveBrowser` (com o botão × de fechar dentro) e o menu `/` do `Composer` têm desenho próprio (tema do editor, `mk-tab`), porque são abas fechadas pela pessoa, não navegação da tela. Barra de guias fixa de tela é sempre `TabBar`.
- **Exceção — `ConversationBar`** (delegações, vigias, tarefas e modelo da conversa): são botões que abrem e fecham o detalhe embaixo (`aria-expanded`), e nenhum aberto é o normal. Informação nova da conversa entra ali como mais um botão, nunca como outra faixa. À direita ficam só os painéis EM USO da coluna ao lado (o aberto, o navegador que o agente usa, os arquivos entregues, o Board com item) e o menu "⋯", com todos; no cabeçalho da conversa, só o título e o contexto.
- Selo novo = `class="badge badge-<tom>"`. Nunca `text-[10px]` nem `rounded-full px-1.5` à mão.
- Busca nova = `<SearchField v-model="…" placeholder="Buscar X…" />`.

## Celular

Abaixo de `md` (768 px) a tela é de dedo. Regras:

- **Barra inferior**: no máximo 4 destinos fixos (Conversas, Mensagens, Uso, Agentes) + **Mais**. Nada de rolagem de lado. O resto (Projeto, Recursos, Docs, Sistema, o seletor de projeto e a conta) mora na folha "Mais" (`MoreSheet`), que lê as mesmas listas do trilho (`components/navItems.ts`). Se a tela aberta mora lá dentro, o item **Mais** fica aceso: sempre há um destino aceso.
- **Alvos de toque**: todo ícone ou controle clicável tem ao menos 28 px de área (32 de preferência: `h-8 w-8`). O "Voltar" da conversa tem 44×44. Botões de texto de barra (status da conversa, "Executou N ferramentas") têm `min-h-8`. Paginação e botão de remover: 32 px.
- **Ícone sozinho leva `aria-label`** igual ao `title`.
- **Campos**: `input`, `textarea` e `select` têm 16 px abaixo de 768 px (regra global em `style.css`); fonte menor faz o iOS dar zoom ao focar. Não use `text-xs`/`text-sm` esperando que valha no celular.
- **Ação escondida no hover não existe no toque**: o menu ⋯ da linha fica sempre à vista (discreto) em tela estreita ou sem hover; o gesto de deslizar é um atalho, nunca o único caminho.

## Regras de padrão e acessibilidade

1. **Linha clicável** leva um `<button>` ou `<RouterLink>` dentro; `@click` sozinho em `li`, `div` ou `tr` é proibido. O item ativo leva `aria-current`.
2. **Alternador** de 2 a 4 opções usa `TabBar variant="segmented"`. Nada de grupo de botões montado à mão.
3. **Opção que depende de configuração do servidor** diz onde ela muda e qual o padrão. Grupo de rádios vai em `<fieldset><legend>`.
4. **Tela que se atualiza sozinha** leva "Pausar" / "Retomar" (`btn btn-ghost btn-sm`, `aria-pressed`); pausada, não relê (WCAG 2.2.2).
5. **Botão só de ícone** é sempre `IconButton`, sem exceção (× de anexo, fechar, atualizar).
6. **Texto de apoio em 12 px** usa `text-zinc-400`; `text-zinc-500` fica abaixo do contraste mínimo sobre o fundo escuro.
7. **Ampliação de acesso** passa sempre pelo `WideningConfirm`, com uma caixa por item.
