import assert from 'node:assert'
import { describe, it } from 'node:test'
import { cercoPlan, hiddenWriteNote, machinePlan, projectAnchored, repositoryFolders, toSandboxPath } from './Cerco.Plan'
import { IPermissionRule } from './Permission.Policy'

const rule = (category: IPermissionRule['category'], pattern: string, decision: IPermissionRule['decision'] = 'allow'): IPermissionRule => ({ category, pattern, decision })
const base = { root: '/w/p', scratch: ['/w/p/.home', '/w/p/.tmp'], alwaysRead: ['/tools'], alwaysDeny: ['/home/gw', '/srv/data', '/w'] }

describe('Cerco.Plan', () => {
  it('padrão relativo vira absoluto na raiz; sem barra vale em qualquer pasta; absoluto e ~ ficam', () => {
    assert.strictEqual(toSandboxPath('apps/**', '/w/p'), '/w/p/apps/**')
    assert.strictEqual(toSandboxPath('*.env', '/w/p'), '/w/p/**/*.env')
    // ⛔ "Tudo" é a pasta, nunca o curinga `<raiz>/**/*` (o runtime varria a árvore inteira a cada comando).
    assert.strictEqual(toSandboxPath('*', '/w/p'), '/w/p/**')
    assert.strictEqual(toSandboxPath('**/*', '/w/p'), '/w/p/**')
    assert.strictEqual(toSandboxPath('**', '/w/p'), '/w/p/**')
    assert.strictEqual(toSandboxPath('apps/**/*', '/w/p'), '/w/p/apps/**')
    assert.strictEqual(toSandboxPath('/abs/x/**/*', '/w/p'), '/abs/x/**')
    assert.strictEqual(toSandboxPath('/etc/hosts', '/w/p'), '/etc/hosts')
    assert.strictEqual(toSandboxPath('~/.ssh/key', '/w/p'), '~/.ssh/key')
  })

  it('⛔ worktree: a raiz é a worktree, o rascunho no projeto, o .git comum aberto, menos config e hooks', () => {
    const plan = cercoPlan(
      { agent: [rule('write', 'apps/**')] },
      { ...base, root: '/w/p/repositories/abc/_worktrees/EP-1', scratch: ['/w/p/.home', '/w/p/.tmp'], gitCommonDir: '/w/p/repositories/abc/.git' },
    )
    assert.ok(plan.readDeny.includes('/w/p/repositories/abc/_worktrees/EP-1'))
    assert.ok(plan.writeAllow.includes('/w/p/repositories/abc/_worktrees/EP-1/apps/**'))
    assert.ok(plan.readAllow.includes('/w/p/repositories/abc/.git') && plan.writeAllow.includes('/w/p/repositories/abc/.git'))
    for (const path of ['/w/p/repositories/abc/.git/config', '/w/p/repositories/abc/.git/hooks', '/w/p/repositories/abc/.git/worktrees/*/config.worktree'])
      assert.ok(plan.writeDeny.includes(path), path)
    assert.ok(!plan.readAllow.some((path) => path === '/w/p/repositories/abc'), 'o checkout principal fica fora')
  })

  it('⚖️ worktree: lê as entradas do repositório principal (o package.json da raiz), sem gravar; as negações de leitura valem nele', () => {
    const dir = '/w/p/repositories/abc'
    const tree = `${dir}/_worktrees/EP-1`
    const entries = [`${dir}/package.json`, `${dir}/node_modules`, `${dir}/packages`, `${dir}/.env`, `${dir}/.env.local`, `${dir}/segredos`]
    const plan = cercoPlan(
      { agent: [rule('read', '**'), rule('write', '**')], project: [rule('read', 'repositories/abc/segredos/**', 'deny')] },
      { ...base, root: tree, projectRoot: '/w/p', gitCommonDir: `${dir}/.git`, worktreeGitDir: `${dir}/.git/worktrees/EP-1`, checkout: { dir, entries } },
    )
    for (const path of [`${dir}/package.json`, `${dir}/node_modules`, `${dir}/packages`]) assert.ok(plan.readAllow.includes(path), path)
    // ⛔ O segredo da raiz não se reabre (no Linux o runtime só casa `**/.env` abaixo da pasta), nem o que a regra do projeto nega.
    for (const path of [`${dir}/.env`, `${dir}/.env.local`, `${dir}/segredos`]) assert.ok(!plan.readAllow.includes(path), path)
    assert.ok(plan.readDeny.includes(`${dir}/**/.env`) && plan.readDeny.includes(`${dir}/segredos/**`))
    // Só leitura: nada do repositório principal na escrita.
    assert.ok(!plan.writeAllow.some((path) => path === dir || entries.includes(path) || path.startsWith(`${dir}/packages`)))
    // Sem worktree, nada muda.
    const plain = cercoPlan({ agent: [rule('read', '**')] }, { ...base, root: dir })
    assert.ok(!plain.readAllow.includes(`${dir}/package.json`))
  })

  it('⛔ o que diz onde está o git (e o que roda no git de fora) nunca se grava: comum, modules, atributos e, na worktree, .git/commondir/gitdir', () => {
    const common = '/w/p/repositories/abc/.git'
    const tree = '/w/p/repositories/abc/_worktrees/EP-1'
    const gitDir = `${common}/worktrees/EP-1`
    const worktree = cercoPlan({ agent: [rule('write', '**')] }, { ...base, root: tree, gitCommonDir: common, worktreeGitDir: gitDir })
    for (const path of [
      `${common}/config`,
      `${common}/config.worktree`,
      `${common}/hooks`,
      `${common}/modules`,
      `${common}/info/attributes`,
      `${tree}/.git`,
      `${gitDir}/commondir`,
      `${gitDir}/gitdir`,
      `${gitDir}/config.worktree`,
    ])
      assert.ok(worktree.writeDeny.includes(path), path)
    // Só repositório: o `.git` fica dentro da raiz; sem os caminhos da worktree.
    const only = cercoPlan({}, { ...base, root: '/w/p/repositories/abc', gitCommonDir: common })
    assert.ok(only.writeDeny.includes(`${common}/modules`) && only.writeDeny.includes(`${common}/info/attributes`))
    assert.ok(!only.writeDeny.some((path) => path.endsWith('/commondir')))
  })

  it('⚖️ repositório ou worktree: a regra escrita da pasta do projeto também vale, levada para dentro da raiz', () => {
    const repo = '/w/p/repositories/abc'
    const tree = `${repo}/_worktrees/EP-1`
    assert.strictEqual(projectAnchored('repositories/abc/infra/**', repo, '/w/p'), `${repo}/infra/**`)
    assert.strictEqual(projectAnchored('repositories/abc/_worktrees/*/evidence/**', tree, '/w/p'), `${tree}/evidence/**`)
    assert.strictEqual(projectAnchored('repositories/**', tree, '/w/p'), `${tree}/**`)
    // Não chega à raiz, vale em qualquer pasta, é absoluto, ou a raiz é o projeto: nada.
    for (const [pattern, root] of [
      ['repositories/outro/infra/**', repo],
      ['tmp/agents/**', repo],
      ['repositories/abc/_worktrees/EP-2/**', tree],
      ['*.md', repo],
      ['**/logs/**', repo],
      ['/etc/x', repo],
      ['apps/**', '/w/p'],
    ] as const)
      assert.strictEqual(projectAnchored(pattern, root, '/w/p'), undefined, pattern)
    assert.strictEqual(projectAnchored('repositories/abc/infra/**', repo, undefined), undefined)

    const plan = cercoPlan(
      { agent: [rule('write', 'repositories/abc/infra/**')], project: [rule('write', 'repositories/abc/.git/hooks/**', 'deny')] },
      { ...base, root: repo, projectRoot: '/w/p', gitCommonDir: `${repo}/.git` },
    )
    assert.ok(plan.writeAllow.includes(`${repo}/infra/**`))
    assert.ok(!plan.writeAllow.includes(`${repo}/repositories/abc/infra/**`), 'a liberação não cria a pasta vazia na raiz')
    assert.ok(plan.writeDeny.includes(`${repo}/.git/hooks/**`), 'a negação também é levada')
    assert.ok(plan.writeDeny.includes(`${repo}/repositories/abc/.git/hooks/**`), 'e a negação segue ancorada na raiz (falha fechada)')
  })

  it('⛔ as pastas só leitura (arquivos de recurso): lidas sempre, gravadas nunca — nem com regra de escrita que as cubra', () => {
    const plan = cercoPlan({ agent: [rule('write', '**')] }, { ...base, readOnly: ['/w/p/skills', '/srv/data/global'] })
    for (const path of ['/w/p/skills', '/srv/data/global']) {
      assert.ok(plan.readAllow.includes(path), path)
      assert.ok(plan.writeDeny.includes(path), path)
    }
    assert.ok(plan.writeAllow.includes('/w/p/**'))
  })

  it('sem regra: a raiz fechada para leitura e escrita, só as pastas de trabalho abertas; segredos sempre negados', () => {
    const plan = cercoPlan({}, base)
    assert.ok(plan.readDeny.includes('/w/p') && plan.readDeny.includes('/home/gw'))
    assert.deepStrictEqual(plan.writeAllow, ['/w/p/.home', '/w/p/.tmp'])
    assert.ok(plan.writeDeny.includes('/w/p/**/.env') && plan.readDeny.includes('/w/p/**/*.pem'))
    // A que contém a raiz fica na leitura (a raiz reabre por dentro) e sai da escrita (negar venceria tudo).
    assert.ok(plan.readDeny.includes('/w') && !plan.writeDeny.includes('/w') && plan.writeDeny.includes('/srv/data'))
  })

  it('⚖️ o modelo de segredo que a regra deixa ler é reaberto um a um (o runtime não nega no padrão); o resto, não', () => {
    const files: Record<string, string[]> = { '**/.env.*': ['.env.local', '.env.example', 'apps/.env.local.example', 'infra/.env.sample'] }
    const find = (pattern: string) => files[pattern] ?? []
    const plan = cercoPlan({ agent: [rule('read', '**'), rule('read', 'infra/**', 'deny')] }, { ...base, find })
    assert.ok(plan.readDeny.includes('/w/p/**/.env.*'), 'o padrão segue negado')
    assert.ok(plan.readAllow.includes('/w/p/.env.example') && plan.readAllow.includes('/w/p/apps/.env.local.example'))
    assert.ok(!plan.readAllow.includes('/w/p/.env.local'), 'o segredo não')
    assert.ok(!plan.readAllow.includes('/w/p/infra/.env.sample'), 'a negação da camada vale')
    assert.ok(!plan.writeAllow.some((path) => path.includes('.env')), 'a escrita não abre')
    assert.ok(plan.readDeny.includes('/w/p/**/secrets.json') && !plan.readDeny.some((path) => path.endsWith('secrets.*')))
  })

  it('⚖️ o modelo dentro de repositório aninhado e de worktree é reaberto; o .env de verdade segue negado', () => {
    const files: Record<string, string[]> = {
      '**/.env.*': [
        'repositories/logiccus/apis/logiccus/.env.example',
        'repositories/logiccus/_worktrees/EP-1/apps/.env.local.sample',
        'repositories/logiccus/apis/logiccus/.env.local',
      ],
    }
    const plan = cercoPlan({ agent: [rule('read', '**')] }, { ...base, find: (pattern) => files[pattern] ?? [] })
    assert.ok(plan.readAllow.includes('/w/p/repositories/logiccus/apis/logiccus/.env.example'))
    assert.ok(plan.readAllow.includes('/w/p/repositories/logiccus/_worktrees/EP-1/apps/.env.local.sample'))
    assert.ok(!plan.readAllow.includes('/w/p/repositories/logiccus/apis/logiccus/.env.local'))
    assert.ok(plan.readDeny.includes('/w/p/**/.env') && plan.readDeny.includes('/w/p/**/.env.*'))
  })

  it('as liberações das camadas abrem; a negação do projeto que o agente reabriu por dentro sai; a outra fica', () => {
    const plan = cercoPlan(
      {
        project: [rule('write', 'apps/**'), rule('write', 'infra/**', 'deny'), rule('write', 'secrets/**', 'deny'), rule('read', '**')],
        agent: [rule('write', 'infra/k8s/**'), rule('read', '~/.ssh/logiccus'), rule('write', 'apps/legacy/**', 'deny')],
      },
      base,
    )
    assert.ok(plan.writeAllow.includes('/w/p/apps/**') && plan.writeAllow.includes('/w/p/infra/k8s/**'))
    assert.ok(!plan.writeDeny.includes('/w/p/infra/**'), 'reaberta pelo agente')
    assert.ok(plan.writeDeny.includes('/w/p/secrets/**') && plan.writeDeny.includes('/w/p/apps/legacy/**'))
    assert.ok(plan.readAllow.includes('/w/p/**') && plan.readAllow.includes('~/.ssh/logiccus'))
  })

  it('⛔ lista de leitura: ligada, `/` fecha e só a lista reabre; desligada, o plano é o de sempre', () => {
    const off = cercoPlan({}, base)
    assert.ok(!off.readDeny.includes('/') && !off.readAllow.includes('/usr'))
    const on = cercoPlan({}, { ...base, readAllowlist: ['/usr', '/etc/ssl'] })
    assert.ok(on.readDeny.includes('/'))
    for (const path of ['/usr', '/etc/ssl', '/w/p/.home', '/tools']) assert.ok(on.readAllow.includes(path), path)
    assert.ok(on.readDeny.includes('/w/p') && on.readDeny.includes('/home/gw'), 'as negações de antes seguem')
    assert.deepStrictEqual({ ...on, readDeny: on.readDeny.filter((p) => p !== '/'), readAllow: on.readAllow.filter((p) => p !== '/usr' && p !== '/etc/ssl') }, off)
  })
})

describe('machinePlan — o cerco aberto do agente de máquina', () => {
  const open = {
    root: '/w/p',
    scratch: ['/w/p/.home'],
    alwaysRead: ['/tools'],
    alwaysDeny: ['/srv/data/run', '/home/gw/Library/Application Support/Agents Gateway'],
    anywhere: ['/'],
  }
  it('🖥️ grava em tudo (`/`), lê tudo; fecha o que alwaysDeny fecha, os segredos na máquina toda e o que uma regra nega', () => {
    const plan = machinePlan({ machine: true, project: [{ category: 'write', pattern: '/etc/**', decision: 'deny' }] }, { ...open, system: [] })
    assert.deepStrictEqual(plan.writeAllow, ['/'])
    for (const path of ['/srv/data/run', '/home/gw/Library/Application Support/Agents Gateway', '/**/.env', '/w/p/**/.env', '/**/*.key'])
      assert.ok(plan.readDeny.includes(path), path)
    assert.ok(plan.writeDeny.includes('/etc/**'))
    assert.ok(!plan.readDeny.includes('/w/p'), 'a raiz não fecha: o agente de máquina lê o projeto sem regra')
    assert.ok(!plan.readDeny.includes('/home/gw'), 'a casa abre')
  })
  it('o git do projeto segue sem config e hooks', () => {
    const plan = machinePlan({ machine: true }, { ...open, gitCommonDir: '/w/p/.git', system: [] })
    assert.ok(plan.writeDeny.includes('/w/p/.git/hooks'))
    assert.ok(plan.readAllow.includes('/w/p/.git'))
  })

  it('⛔ outro repositório do projeto: nenhuma regra o abre, nem a de leitura que o nomeia (trocar é `switch_context`)', () => {
    const repo = '/w/p/repositories/A'
    const common = { ...base, root: repo, projectRoot: '/w/p', gitCommonDir: `${repo}/.git`, repositories: [repo, '/w/p/repositories/B'] }
    const plan = cercoPlan(
      {
        agent: [rule('read', 'repositories/B/**'), rule('write', 'repositories/B/**'), rule('write', '/w/p/repositories/B/**')],
        project: [rule('read', '/w/p/repositories/C/**')],
      },
      common,
    )
    assert.ok(!plan.readAllow.some((path) => path.startsWith('/w/p/repositories/B') || path.startsWith('/w/p/repositories/C')))
    assert.ok(plan.readDeny.includes('/w/p/repositories/B'), 'o outro repositório fechado para leitura')
    assert.ok(!plan.writeAllow.some((path) => path.startsWith('/w/p/repositories/B')))
    assert.ok(plan.writeDeny.includes('/w/p/repositories/B'))
    assert.ok(!plan.writeDeny.includes(repo) && !plan.readDeny.includes('/w/p/repositories/A/.git'))
  })

  it('worktree fora do repositório: o repositório dela não se fecha para leitura (o `.git` e o checkout se leem)', () => {
    const repo = '/w/p/repositories/A'
    const tree = '/w/p/_worktrees/EP-1'
    const plan = cercoPlan(
      {},
      { ...base, root: tree, projectRoot: '/w/p', gitCommonDir: `${repo}/.git`, worktreeGitDir: `${repo}/.git/worktrees/EP-1`, repositories: [repo, '/w/p/repositories/B'] },
    )
    assert.ok(!plan.readDeny.includes(repo))
    assert.ok(plan.readDeny.includes('/w/p/repositories/B'))
  })

  it('⛔ curinga no nome, o próprio repositório e `_worktrees` não viram irmão no cerco', () => {
    const repo = '/w/p/repositories/A'
    const plan = cercoPlan(
      { agent: [rule('read', 'repositories/*/**'), rule('read', 'repositories/A/**'), rule('read', 'repositories/_worktrees/**'), rule('read', 'repositories/**')] },
      { ...base, root: repo, projectRoot: '/w/p' },
    )
    assert.ok(!plan.readAllow.some((path) => path.startsWith('/w/p/repositories') && !path.startsWith(`${repo}/`)), plan.readAllow.join(' '))
  })

  it('⛔ conversa sem repositório (raiz = projeto): o .git de cada repositório fica sem config, hooks, modules e atributos', () => {
    const plan = cercoPlan({ agent: [rule('write', '**')] }, { ...base, root: '/w/p', repositories: ['/w/p/repositories/A', '/w/p/repositories/B'] })
    for (const name of ['A', 'B'])
      for (const path of ['config', 'hooks', 'modules', 'info/attributes']) assert.ok(plan.writeDeny.includes(`/w/p/repositories/${name}/.git/${path}`), `${name}/${path}`)
    assert.ok(!plan.writeDeny.includes('/w/p/repositories/A'), 'o repositório em si segue gravável')
    assert.ok(!plan.readDeny.some((path) => path.startsWith('/w/p/repositories')))
  })
})

describe('repositório liberado dá a pasta de trabalho', () => {
  const repo = '/w/p/repositories/brandshub'
  const other = '/w/p/repositories/outro'
  const inRepo = { ...base, root: repo, projectRoot: '/w/p', gitCommonDir: `${repo}/.git`, repositories: [repo, other] }
  const inProject = { ...base, root: '/w/p', repositories: [repo, other] }

  it('sem nenhuma regra, a conversa NO repositório lê e grava a pasta; .git/config e hooks seguem fechados', () => {
    const plan = cercoPlan({}, inRepo)
    assert.ok(plan.readAllow.includes(repo) && plan.writeAllow.includes(repo))
    for (const path of [`${repo}/.git/config`, `${repo}/.git/hooks`]) assert.ok(plan.writeDeny.includes(path), path)
    assert.ok(plan.readDeny.includes('/w/p/repositories/brandshub/**/.env'), '.env segue fechado')
  })

  it('o .git/config e os hooks seguem fechados também sem gitCommonDir', () => {
    const plan = cercoPlan({}, { ...inRepo, gitCommonDir: undefined })
    assert.ok(plan.writeDeny.includes(`${repo}/.git/config`) && plan.writeDeny.includes(`${repo}/.git/hooks`))
  })

  it('o .env e os segredos do sistema seguem fechados para leitura e escrita', () => {
    const plan = cercoPlan({}, inRepo)
    assert.ok(plan.readDeny.some((path) => path.includes('.env')))
    assert.ok(plan.writeDeny.some((path) => path.includes('.env')))
  })

  it('a conversa na raiz do projeto abre cada repositório liberado, não a raiz', () => {
    const plan = cercoPlan({}, inProject)
    assert.ok(plan.readAllow.includes(repo) && plan.readAllow.includes(other))
    assert.ok(plan.writeAllow.includes(repo) && plan.writeAllow.includes(other))
    assert.ok(!plan.writeAllow.includes('/w/p') && !plan.readAllow.includes('/w/p'))
  })

  it('repositório NEGADO não ganha nada (conversa no projeto e irmão)', () => {
    const layers = { project: [rule('repository', 'outro', 'deny')] }
    const project = cercoPlan(layers, inProject)
    assert.ok(project.writeAllow.includes(repo) && !project.writeAllow.includes(other) && !project.readAllow.includes(other))
    const sibling = cercoPlan(layers, inRepo)
    assert.ok(!sibling.readAllow.includes(other))
    const denied = cercoPlan({ agent: [rule('repository', 'brandshub', 'deny')] }, inRepo)
    assert.ok(!denied.readAllow.includes(repo) && !denied.writeAllow.includes(repo))
  })

  it('⛔ irmão: nem lê nem grava', () => {
    const plan = cercoPlan({}, inRepo)
    assert.ok(!plan.readAllow.includes(other) && plan.readDeny.includes(other))
    assert.ok(!plan.writeAllow.includes(other) && plan.writeDeny.includes(other))
  })

  it('Negar explícito (leitura ou escrita) vence a liberação do repositório', () => {
    const plan = cercoPlan({ project: [rule('write', 'docs/**', 'deny'), rule('read', 'segredos/**', 'deny')] }, inRepo)
    assert.ok(plan.writeDeny.includes(`${repo}/docs/**`))
    assert.ok(plan.readDeny.includes(`${repo}/segredos/**`))
  })

  it('a regra exata libera: write .git/hooks/** allow continua tirando a negação de sistema como antes', () => {
    const before = cercoPlan({ agent: [rule('write', 'repositories/brandshub/.git/hooks/**')] }, inRepo)
    assert.ok(before.writeAllow.some((path) => path.includes('.git/hooks')))
  })

  it('worktree no repositório liberado: abre a worktree', () => {
    const tree = `${repo}/_worktrees/EP-1`
    const plan = cercoPlan({}, { ...base, root: tree, projectRoot: '/w/p', gitCommonDir: `${repo}/.git`, worktreeGitDir: `${repo}/.git/worktrees/EP-1`, repositories: [repo] })
    assert.ok(plan.readAllow.includes(tree) && plan.writeAllow.includes(tree))
  })

  it('agente de máquina e projeto sem repositório: nada muda', () => {
    assert.deepStrictEqual(repositoryFolders({ machine: true }, inRepo), { work: [] })
    const plan = cercoPlan({}, base)
    assert.ok(!plan.readAllow.includes('/w/p') && !plan.writeAllow.includes('/w/p'))
  })

  it('regras antigas (read ** e write repositories/x/**) ficam iguais e somam', () => {
    const plan = cercoPlan({ project: [rule('read', '**'), rule('write', 'repositories/brandshub/**')] }, inProject)
    assert.ok(plan.readAllow.includes('/w/p/**') && plan.writeAllow.includes('/w/p/repositories/brandshub/**'))
  })
})

describe('aviso de gravação sem permissão', () => {
  it('pasta escondida e sem escrita + comando que grava: avisa; liberada ou sem gravar: nada', () => {
    const hiddenPlan = cercoPlan({}, base)
    assert.match(hiddenWriteNote(hiddenPlan, '/w/p', 'git checkout -- README.md'), /vanishes when it ends/)
    assert.strictEqual(hiddenWriteNote(hiddenPlan, '/w/p', 'ls -la'), '')
    const open = cercoPlan({}, { ...base, repositories: ['/w/p'] })
    assert.strictEqual(hiddenWriteNote(open, '/w/p', 'touch a'), '')
  })
})
