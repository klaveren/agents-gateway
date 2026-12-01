import assert from 'node:assert'
import { describe, it } from 'node:test'
import { ambientSection, conversationNote, secretNamesOf, secretsChangedNote, waitLine } from './Ambient.Policy'

/** A linha de todo agente sem vigia: não promete avisar depois. */
const NO_WATCH = waitLine({})

describe('Ambient.Policy', () => {
  it('com o painel: um item por pedido, e as etapas do item no update_todos', () => {
    const section = ambientSection({ agentId: 'atlas', panel: true })
    assert.match(section, /\*\*One item per request\.\*\*/)
    assert.match(section, /Never a generic item/)
    assert.match(section, /An item's steps go in `update_todos`/)
    assert.match(section, /\*\*Item cycle:\*\*.*`doing`.*`done`.*`blocked`/)
    assert.match(section, /\*\*Plan:\*\*.*`submit`.*`approve`.*`add_steps`.*`close`/)
  })

  it('sem projeto nem diretório: o agente e a pasta vazia da conversa', () => {
    assert.strictEqual(ambientSection({ agentId: 'atlas' }), `## Environment\n- Agent: atlas.\n- Working directory: an empty folder, for this conversation only.\n${NO_WATCH}`)
  })

  it('o agente do projeto: o projeto e a pasta dele', () => {
    assert.strictEqual(
      ambientSection({ agentId: 'dev', project: { id: 'alfa', name: 'Alfa', own: true }, directory: '/dados/projects/alfa' }),
      [
        '## Environment',
        '- Agent: dev.',
        '- Project: Alfa (projectId "alfa").',
        "- Working directory: /dados/projects/alfa, persistent and shared by the project's conversations. You cannot read or write outside it.",
        NO_WATCH,
      ].join('\n'),
    )
  })

  it('o global numa conversa do projeto: o que ele criar pertence ao projeto; sem nome, só o id', () => {
    assert.strictEqual(
      ambientSection({ agentId: 'atlas', project: { id: 'alfa', own: false } }),
      [
        '## Environment',
        '- Agent: atlas.',
        '- Current project: projectId "alfa". Agents, hooks and conversations you create here belong to this project.',
        '- Working directory: an empty folder, for this conversation only.',
        NO_WATCH,
      ].join('\n'),
    )
  })

  it('aberta numa worktree: o repositório, a worktree, o branch e a pasta dela', () => {
    const text = ambientSection({
      agentId: 'dev',
      project: { id: 'alfa', name: 'Alfa', own: false },
      repository: { name: 'gateway', worktree: 'wt-x', branch: 'feat/x' },
      directory: '/dados/projects/alfa/repositories/gateway/_wt/wt-x',
    })
    assert.match(text, /\n- Project: Alfa \(projectId "alfa"\)\.\n- Repository: gateway, worktree wt-x \(branch feat\/x\)\.\n/)
    assert.match(text, /- Working directory: \/dados\/projects\/alfa\/repositories\/gateway\/_wt\/wt-x\. You cannot read or write outside it; its git works/)
  })

  it('⛔ worktree com o principal conhecido: a pasta de trabalho é a worktree, o principal é só leitura', () => {
    const text = ambientSection({
      agentId: 'vera',
      project: { id: 'alfa', own: false },
      repository: { name: 'logiccus', worktree: 'wt-x', main: '/dados/projects/alfa/repositories/logiccus' },
      directory: '/dados/projects/alfa/repositories/_wt/wt-x',
    })
    assert.match(text, /- Working directory: \/dados\/projects\/alfa\/repositories\/_wt\/wt-x\. You cannot write outside it;/)
    assert.match(
      text,
      /\n- Your working folder is `\/dados\/projects\/alfa\/repositories\/_wt\/wt-x`: run tests, builds and scripts there\. The main repository `\/dados\/projects\/alfa\/repositories\/logiccus` is read-only in this conversation\.\n/,
    )
  })

  it('o id da conversa, numa linha marcada como do sistema', () => {
    assert.strictEqual(conversationNote('gw_01ABC'), '[Gateway notice — not from the person: conversation id: gw_01ABC]')
  })

  it('o agente com arquivos sabe onde eles estão (só leitura)', () => {
    const reading = ambientSection({ agentId: 'maya', files: { dir: '/dados/global/agents/maya', write: false } })
    assert.match(reading, /- Your folder: \/dados\/global\/agents\/maya\. Private to you; no other agent sees it\./)
    assert.match(reading, /read-only for you: writing requires Escrever arquivos/)
    assert.match(ambientSection({ agentId: 'maya', files: { dir: '/dados/global/agents/maya', write: true } }), /Read and write your scripts, notes and working data there/)
    // O terminal: a linha da pasta temporária (o /tmp dele some a cada comando); sem terminal, nada.
    assert.match(
      ambientSection({ agentId: 'maya', terminal: true }),
      /use `\$TMPDIR` \(the project's tmp folder, persists across terminal commands\)\. The terminal's `\/tmp` is private and vanishes when the command ends/,
    )
    assert.doesNotMatch(ambientSection({ agentId: 'maya' }), /TMPDIR/)
  })

  it('🔌 a porta do próprio gateway: o agente com terminal sabe que é negada, salvo a Configuração do admin; ligada, a linha some', () => {
    assert.match(ambientSection({ agentId: 'maya', terminal: true }), /gateway's own ports.*always denied.*Agentes alcançam a API deste gateway/)
    assert.doesNotMatch(ambientSection({ agentId: 'maya', terminal: true, gatewayReach: true }), /gateway's own ports/)
    assert.doesNotMatch(ambientSection({ agentId: 'maya' }), /gateway's own ports/)
  })

  it('⛔ a promessa vazia: sem vigia, o agente não promete avisar; com vigia, espera no turno ou arma uma', () => {
    assert.match(NO_WATCH, /^- You never return to this conversation on your own: you only speak when you receive a message\. Never promise to notify later/)
    assert.match(NO_WATCH, /must ask again\.$/)
    assert.doesNotMatch(NO_WATCH, /watch_start|wake_me/)

    const full = ambientSection({ agentId: 'argos', terminal: true, watch: true })
    assert.match(full, /if short \(up to a few minutes\), wait INSIDE the turn and check before replying/)
    assert.match(full, /set a watch: `watch_start` \(a command checks periodically[^\n]+or `wake_me`/)
    assert.match(full, /Promise "I'll tell you when…" only with the watch set/)

    // Sem o terminal não há vigia por comando: só o despertador.
    const alarm = waitLine({ watch: true })
    assert.match(alarm, /set a watch: `wake_me` \(wakes this conversation at a set time/)
    assert.doesNotMatch(alarm, /watch_start/)
  })
})

describe('Ambient — agente de máquina', () => {
  it('🖥️ diz que a pasta é só o ponto de partida, o que segue fechado e que o sudo não roda', () => {
    const text = ambientSection({ agentId: 'zeus', project: { id: 'xpto', own: true }, directory: '/dados/projects/xpto', machine: true })
    assert.match(text, /your starting point/)
    assert.match(text, /MACHINE AGENT/)
    assert.match(text, /sudo/)
    assert.doesNotMatch(text, /You cannot read or write outside it/)
  })
})

describe('🔑 variáveis secretas que mudam no meio da conversa', () => {
  it('junta os nomes do agente, do projeto e das skills, sem repetir', () => {
    assert.deepStrictEqual(secretNamesOf({ agent: ['B'], project: ['A', 'B'], resources: [{ kind: 'skill', id: 's', names: ['C'] }] }), ['A', 'B', 'C'])
    assert.deepStrictEqual(secretNamesOf(undefined), [])
  })

  it('diz as novas e as removidas; sem mudança, nada', () => {
    const note = secretsChangedNote(['LOGICCUS_CD_CI'], ['E2E_PROVIDER_PASSWORD', 'LOGICCUS_CD_CI'])
    assert.match(note, /new, already in your commands' environment.*`E2E_PROVIDER_PASSWORD`/)
    assert.doesNotMatch(note, /removed/)
    assert.match(secretsChangedNote(['A', 'B'], ['A']), /removed: `B`/)
    assert.strictEqual(secretsChangedNote(['A'], ['A']), '')
  })

  it('conversa de antes do aviso: a lista inteira de agora, uma vez; sem nenhuma, nada', () => {
    assert.match(secretsChangedNote(undefined, ['A', 'B']), /now in your commands' environment.*`A`, `B`/)
    assert.strictEqual(secretsChangedNote(undefined, []), '')
  })
})
