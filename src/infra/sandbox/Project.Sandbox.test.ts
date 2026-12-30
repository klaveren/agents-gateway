import { claudeConfigDir } from '@infra/adapters/support/Subscription.Workspace'
import assert from 'node:assert'
import { resolveReadDeny } from '@infra/sandbox/ReadDeny.Globs'
import { execFileSync, spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { cercoPlan, type ICercoBase } from '@domain/Cerco.Plan'
import { commandDirOf } from '@infra/accounts/Ssh.Kit'
import { deniedGatewayPorts, gatewayHttpPort, setGatewayReach } from '@infra/permissions/Gateway.Reach'
import {
  agentScratchKey,
  claimScratch,
  mainCheckout,
  DEV_HMR_PORTS,
  emptyArgsProfile,
  ensureEmptyAttributes,
  cleanLegacyScratch,
  ensureGitProxyAuth,
  expandGlobPath,
  findUnder,
  TREE_INDEX_TTL_MS,
  TreeIndexCache,
  forBubblewrap,
  withoutCoveredReads,
  withReadGlobsExpanded,
  withWriteGlobsExpanded,
  globLister,
  hostPrivateRoots,
  macTempRoots,
  hostSocketDirs,
  writeConnector,
  localForwards,
  noProxyFor,
  projectPathIssue,
  ProjectSandbox,
  releaseConversationWorkspace,
  sweepCommandLogs,
  sweepMountPoints,
  sweepProjectMountPoints,
  deadWorktreeCandidates,
  removeDeadWorktree,
  sweepDeadWorktrees,
  DEAD_WORKTREE_QUIET_MS,
  systemReadAllowlist,
  withMacFileEvents,
  withMacLocalPorts,
  machineDenied,
  withMacOpenNetwork,
  withMacProcessList,
  withMacTcpPorts,
  writeFolders,
} from './Project.Sandbox'

describe('ProjectSandbox', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-sandbox-test-'))
  const env = { CONVERSATIONS_DB: join(root, 'gateway.db') } as NodeJS.ProcessEnv
  after(() => rmSync(root, { recursive: true, force: true }))

  const fakeSrt = (fail?: string) => {
    const calls: Array<{ command: string; config?: Record<string, unknown> }> = []
    const cleanups = { count: 0 }
    return {
      calls,
      cleanups,
      load: async () => ({
        SandboxManager: {
          initialize: async () => undefined,
          cleanupAfterCommand: () => {
            cleanups.count += 1
          },
          getLinuxHttpSocketPath: () => '/tmp/claude-http-x.sock',
          getLinuxSocksSocketPath: () => '/tmp/claude-http-x.sock',
          wrapWithSandbox: async (command: string, _shell?: string, config?: Record<string, unknown>) => {
            calls.push({ command, config })
            return fail ? `echo '${fail}' >&2; exit 1` : command
          },
        },
      }),
    }
  }

  it('⛔ a política: grava só no projeto; o resto dos dados, o app e o HOME ficam fechados; as ferramentas, abertas', () => {
    const policy = new ProjectSandbox(env, fakeSrt().load).policy('xpto') as { filesystem: Record<string, string[]>; enableWeakerNestedSandbox?: boolean }
    const project = join(root, 'projects', 'xpto')
    assert.deepStrictEqual(policy.filesystem.allowWrite, [project])
    // ⛔ Sem agente aqui: as pastas privadas dos agentes do projeto ficam fechadas.
    assert.deepStrictEqual(policy.filesystem.denyRead, [root, process.cwd(), homedir(), ...hostSocketDirs(), ...hostPrivateRoots(), join(project, 'agents')])
    // As de recurso só leitura: skills e commands (globais e do projeto); nunca a pasta de agente.
    assert.deepStrictEqual(policy.filesystem.allowRead.slice(0, 6), [
      project,
      join(root, 'tools'),
      join(root, 'global', 'skills'),
      join(root, 'global', 'commands'),
      join(project, 'skills'),
      join(project, 'commands'),
    ])
    // E só o auxiliar de seccomp do srt, que mora em `node_modules` (dentro do app, que fica fechado).
    assert.ok(policy.filesystem.allowRead.slice(6).every((path) => /sandbox-runtime[/\\]vendor[/\\]seccomp$/.test(path)))
    // ⛔ Os arquivos de recurso: lidos, nunca gravados (os do projeto moram dentro da pasta gravável).
    assert.deepStrictEqual(policy.filesystem.denyWrite, [join(project, 'skills'), join(project, 'commands'), join(project, 'agents'), join(root, 'global')])
    assert.strictEqual(policy.enableWeakerNestedSandbox, undefined)
    assert.strictEqual(
      (new ProjectSandbox({ ...env, SANDBOX_NESTED: '1' }, fakeSrt().load).policy('xpto') as { enableWeakerNestedSandbox?: boolean }).enableWeakerNestedSandbox,
      true,
    )
  })

  it('🧹 o perfil do cerco é esvaziado quando o comando acaba; ⛔ o escrito no comando do agente, nunca', { skip: process.platform === 'win32' }, () => {
    const path = join(root, 'perfil')
    const fd = openSync(path, 'w+')
    writeSync(fd, 'x'.repeat(1000))
    fchmodSync(fd, 0o400)
    const line = `/bin/sh -c 'exec 9<"$1" && shift && exec "$@"' srt-args /proc/${process.pid}/fd/${fd} /usr/bin/bwrap --args 9`
    // Com nome no disco não é o do srt.
    assert.strictEqual(emptyArgsProfile(line), false)
    unlinkSync(path)
    assert.strictEqual(emptyArgsProfile(`/usr/bin/bwrap -- bash -c "${line}"`), false)
    assert.strictEqual(emptyArgsProfile(undefined), false)
    assert.strictEqual(fstatSync(fd).size, 1000)
    assert.strictEqual(emptyArgsProfile(line), true)
    assert.strictEqual(fstatSync(fd).size, 0)
    closeSync(fd)
    assert.strictEqual(emptyArgsProfile(line), false)
  })

  it('o wrap leva a política do projeto e põe HOME, TMPDIR e caches dentro dele', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    if (!(await sandbox.status()).available) return // plataforma sem sandbox: o teste do status cobre
    const line = await sandbox.wrap('npm install', 'xpto')
    const project = join(root, 'projects', 'xpto')
    assert.ok(line.endsWith('; npm install'))
    assert.ok(line.includes(`export HOME='${join(project, '.home')}'`) && line.includes(`export npm_config_cache='${join(project, '.cache', 'npm')}'`))
    assert.deepStrictEqual((srt.calls.at(-1)?.config as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite, [project])
    // A ponte do proxy (no `/tmp` do host, fechado no Linux) volta: uma vez só, mesmo quando HTTP e SOCKS são o mesmo.
    assert.strictEqual((srt.calls.at(-1)?.config as { filesystem: { allowRead: string[] } }).filesystem.allowRead.filter((path) => path === '/tmp/claude-http-x.sock').length, 1)
  })

  it('⛔ B-07: HOME e TMPDIR são do agente (`.home/<agente>`); os dos outros agentes do projeto ficam fechados', () => {
    const sandbox = new ProjectSandbox(env, fakeSrt().load)
    const project = join(root, 'projects', 'b07')
    mkdirSync(join(project, '.home', 'leo'), { recursive: true })
    mkdirSync(join(project, '.tmp', 'leo'), { recursive: true })
    const maya = sandbox.base(project, { agentKey: 'maya' })
    assert.deepStrictEqual(maya.scratch, [join(project, '.home', 'maya'), join(project, '.tmp', 'maya'), join(project, '.cache', 'maya')])
    const plan = cercoPlan({ project: [{ category: 'write' as const, pattern: '**', decision: 'allow' as const }] }, maya)
    for (const other of [join(project, '.home', 'leo'), join(project, '.tmp', 'leo')]) assert.ok(plan.writeDeny.includes(other) && plan.readDeny.includes(other), other)
    assert.ok(!plan.writeDeny.includes(join(project, '.home', 'maya')))
    assert.strictEqual(agentScratchKey('../x'), '.._x')
    assert.strictEqual(agentScratchKey('..'), undefined)
    // Sem agente: o rascunho do projeto, como antes.
    assert.deepStrictEqual(sandbox.base(project).scratch, [join(project, '.home'), join(project, '.tmp'), join(project, '.cache')])
  })

  it('⛔ B-07: o gateway cria o rascunho de TODOS os agentes antes; o plantado antes do dono existir é esvaziado; o de outro é negado', () => {
    const sandbox = new ProjectSandbox(env, fakeSrt().load)
    const project = join(root, 'projects', 'b07b')
    // Maya planta o HOME do Leo antes de o gateway conhecê-lo.
    mkdirSync(join(project, '.home', 'leo'), { recursive: true })
    writeFileSync(join(project, '.home', 'leo', '.gitconfig'), '[core]\n\thooksPath=/x\n')
    claimScratch(env, project, ['maya', 'leo'])
    assert.ok(existsSync(join(project, '.home', 'leo')) && !existsSync(join(project, '.home', 'leo', '.gitconfig')))
    assert.ok(existsSync(join(project, '.tmp', 'maya')) && existsSync(join(project, '.tmp', 'leo')))
    // Segunda vez: a pasta do gateway fica (o que o dono gravou não some).
    writeFileSync(join(project, '.home', 'leo', '.bashrc'), 'ok')
    claimScratch(env, project, ['maya', 'leo'])
    assert.ok(existsSync(join(project, '.home', 'leo', '.bashrc')))
    const plan = cercoPlan({ project: [{ category: 'write' as const, pattern: '**', decision: 'allow' as const }] }, sandbox.base(project, { agentKey: 'maya' }))
    assert.ok(plan.writeDeny.includes(join(project, '.home', 'leo')) && plan.writeDeny.includes(join(project, '.tmp', 'leo')))
    assert.ok(plan.writeAllow.includes(join(project, '.home', 'maya')) && !plan.writeDeny.includes(join(project, '.home', 'maya')))
    // ⛔ B-N3: o cache também é por agente (o npx do Leo não roda o pacote que a Maya plantou).
    assert.ok(existsSync(join(project, '.cache', 'leo')))
    assert.ok(plan.writeDeny.includes(join(project, '.cache', 'leo')) && plan.readDeny.includes(join(project, '.cache', 'leo')))
    assert.ok(plan.writeAllow.includes(join(project, '.cache', 'maya')))
  })

  it('⛔ a pasta privada: a do agente pela capacidade (ler, gravar); as dos outros fechadas, mesmo com a regra `**`', () => {
    const sandbox = new ProjectSandbox(env, fakeSrt().load)
    const project = join(root, 'projects', 'xpto')
    const mine = join(project, 'agents', 'maya')
    const others = [join(project, 'agents', 'leo'), join(root, 'global', 'agents', 'atlas')]
    for (const dir of [mine, ...others]) mkdirSync(dir, { recursive: true })
    const layers = {
      project: [
        { category: 'read' as const, pattern: '**', decision: 'allow' as const },
        { category: 'write' as const, pattern: '**', decision: 'allow' as const },
      ],
    }
    const writer = cercoPlan(layers, sandbox.base(project, { agentFolder: { dir: mine, read: true, write: true } }))
    assert.ok(writer.readAllow.includes(mine) && writer.writeAllow.includes(mine))
    for (const dir of others) assert.ok(writer.readDeny.includes(dir) && writer.writeDeny.includes(dir), dir)
    assert.ok(!writer.readDeny.includes(mine) && !writer.writeDeny.includes(mine))
    // Só leitura (Terminal, Ler arquivos): lê a dela, não grava fora do que as regras dão.
    const reader = cercoPlan({}, sandbox.base('/tmp/conversa', { agentFolder: { dir: join(root, 'global', 'agents', 'atlas'), read: true, write: false } }))
    assert.ok(reader.readAllow.includes(join(root, 'global', 'agents', 'atlas')))
    assert.ok(!reader.writeAllow.includes(join(root, 'global', 'agents', 'atlas')))
    assert.ok(!reader.readDeny.includes(join(root, 'global', 'agents', 'atlas')))
  })

  it('⛔ a skill compartilhada com o projeto: o comando lê a pasta dela e não grava; o resto do projeto de origem segue negado', () => {
    const sandbox = new ProjectSandbox(env, fakeSrt().load)
    const beta = join(root, 'projects', 'beta')
    const shared = join(root, 'projects', 'alfa', 'skills', 'deploy')
    const notShared = join(root, 'projects', 'alfa', 'skills', 'privada')
    for (const dir of [beta, shared, notShared]) mkdirSync(dir, { recursive: true })
    const layers = { project: [{ category: 'write' as const, pattern: '**', decision: 'allow' as const }] }
    const withShare = cercoPlan(layers, sandbox.base(beta, { sharedFolders: [shared] }))
    assert.ok(withShare.readAllow.includes(shared))
    assert.ok(withShare.writeDeny.includes(shared))
    assert.ok(!withShare.writeAllow.includes(shared))
    assert.ok(!withShare.readAllow.includes(notShared) && !withShare.readAllow.includes(join(root, 'projects', 'alfa')))
    assert.ok(withShare.readDeny.includes(root) || withShare.readDeny.length > 0)
    // Sem compartilhar: nada de alfa.
    const none = cercoPlan(layers, sandbox.base(beta))
    assert.ok(!none.readAllow.includes(shared))
  })

  it('⛔ na worktree, o cerco nega gravar o .git dela, o commondir e o gitdir (caminhos do servidor, literais)', () => {
    const tree = '/w/p/repositories/abc/_worktrees/EP-1'
    const common = '/w/p/repositories/abc/.git'
    const sandbox = new ProjectSandbox(env, fakeSrt().load)
    const plan = cercoPlan(
      { agent: [{ category: 'write', pattern: '**', decision: 'allow' }] },
      sandbox.base(tree, { gitCommonDir: common, worktreeGitDir: `${common}/worktrees/EP-1` }),
    )
    for (const path of [`${tree}/.git`, `${common}/worktrees/EP-1/commondir`, `${common}/worktrees/EP-1/gitdir`, `${common}/modules`, `${common}/info/attributes`])
      assert.ok(plan.writeDeny.includes(path), path)
  })

  it('⛔ socket Unix liberado só no Linux, e lá os sockets do host ficam fora de alcance (docker, bus do systemd, /tmp)', () => {
    assert.deepStrictEqual(hostSocketDirs('linux'), ['/run', '/var/run', '/tmp', '/var/tmp'])
    assert.deepStrictEqual(hostSocketDirs('darwin'), [])
    const base = new ProjectSandbox(env, fakeSrt().load).base('/w/p')
    for (const dir of hostSocketDirs()) assert.ok(base.alwaysDeny.includes(dir), dir)
  })

  it('⛔ B-04: no Mac, os volumes e a casa das outras contas fecham para leitura (o Linux tem a lista de leitura)', () => {
    assert.deepStrictEqual(
      hostPrivateRoots('darwin', () => true, '/tmp'),
      ['/Volumes', '/Users'],
    )
    assert.deepStrictEqual(
      hostPrivateRoots('darwin', (path) => path === '/Users', '/tmp'),
      ['/Users'],
    )
    // ⛔ B-N2: o temporário do gateway no Mac (os dois nomes); o `/tmp` do runtime nunca.
    assert.deepStrictEqual(
      hostPrivateRoots('darwin', () => true, '/var/folders/ab/cd/T/'),
      ['/Volumes', '/Users', '/var/folders/ab/cd/T', '/private/var/folders/ab/cd/T'],
    )
    assert.deepStrictEqual(macTempRoots('/tmp'), [])
    assert.deepStrictEqual(
      hostPrivateRoots('linux', () => true),
      [],
    )
    const mac = new ProjectSandbox(env, fakeSrt().load, 'darwin').base('/w/p')
    for (const dir of hostPrivateRoots('darwin')) assert.ok(mac.alwaysDeny.includes(dir), dir)
    const linux = new ProjectSandbox(env, fakeSrt().load, 'linux').base('/w/p')
    assert.ok(!linux.alwaysDeny.includes('/Volumes') && !linux.alwaysDeny.includes('/Users'))
    // O agente de máquina segue com o cerco dele (lê o disco, menos o que protege o gateway).
    const machine = new ProjectSandbox(env, fakeSrt().load, 'darwin').base('/w/p', { machine: true })
    assert.ok(!machine.alwaysDeny.includes('/Volumes'))
  })

  it('⚖️ o git manda o token do proxy já no CONNECT (sem isto caía com "Proxy CONNECT aborted"), sem apagar o que havia', () => {
    const home = join(root, 'casa-git')
    mkdirSync(home, { recursive: true })
    ensureGitProxyAuth(home)
    const gitconfig = join(home, '.gitconfig')
    assert.strictEqual(readFileSync(gitconfig, 'utf8'), '[http]\n\tproxyAuthMethod = basic\n')
    writeFileSync(gitconfig, '[user]\n\tname = Maya')
    ensureGitProxyAuth(home)
    ensureGitProxyAuth(home)
    assert.strictEqual(readFileSync(gitconfig, 'utf8'), '[user]\n\tname = Maya\n[http]\n\tproxyAuthMethod = basic\n')
  })

  describe('⛔ a casa do comando é do agente: o que o servidor grava nela não segue o que ele plantou', () => {
    let seq = 0
    /** Uma casa nova e, fora dela, o arquivo que o agente quer alcançar (o banco, a chave dos segredos). */
    const scene = () => {
      const base = join(root, `casa-plantada-${++seq}`)
      const home = join(base, '.home')
      const outside = join(base, 'fora')
      mkdirSync(home, { recursive: true })
      mkdirSync(outside, { recursive: true })
      const victim = join(outside, 'gateway.db')
      writeFileSync(victim, 'SQLite format 3\u0000dados')
      return { base, home, outside, victim }
    }
    const untouched = (victim: string) => assert.strictEqual(readFileSync(victim, 'utf8'), 'SQLite format 3\u0000dados')

    it('`.gitconfig` que é link para um arquivo de fora: o alvo não é lido nem regravado', () => {
      const { home, victim } = scene()
      symlinkSync(victim, join(home, '.gitconfig'))
      ensureGitProxyAuth(home)
      untouched(victim)
      assert.ok(lstatSync(join(home, '.gitconfig')).isSymbolicLink(), 'o link fica como o agente deixou')
    })

    it('`.gitconfig` que é hard link de um arquivo de fora (dois nomes): não é regravado', () => {
      const { home, victim } = scene()
      linkSync(victim, join(home, '.gitconfig'))
      ensureGitProxyAuth(home)
      untouched(victim)
    })

    it('`.gitconfig` que é link sem alvo: nada é criado no alvo', () => {
      const { home, outside } = scene()
      symlinkSync(join(outside, 'novo.conf'), join(home, '.gitconfig'))
      ensureGitProxyAuth(home)
      assert.strictEqual(existsSync(join(outside, 'novo.conf')), false)
    })

    it('`.gitconfig` que é um FIFO não trava o servidor na leitura', () => {
      const { home } = scene()
      execFileSync('mkfifo', [join(home, '.gitconfig')])
      ensureGitProxyAuth(home)
      assert.ok(lstatSync(join(home, '.gitconfig')).isFIFO())
    })

    it('`.gitconfig` gigante não é carregado na memória do servidor', () => {
      const { home } = scene()
      const big = `[user]\n\tname = ${'x'.repeat(2 * 1024 * 1024)}\n`
      writeFileSync(join(home, '.gitconfig'), big)
      ensureGitProxyAuth(home)
      assert.strictEqual(statSync(join(home, '.gitconfig')).size, Buffer.byteLength(big))
    })

    it('a casa que é link para outra pasta: nada se grava lá (nem a linha do proxy, nem o auxiliar do SSH)', () => {
      const { base, outside } = scene()
      rmSync(join(base, '.home'), { recursive: true })
      writeFileSync(join(outside, '.gitconfig'), '[user]\n\tname = Dono\n')
      symlinkSync(outside, join(base, '.home'))
      ensureGitProxyAuth(join(base, '.home'))
      writeConnector(join(base, '.home'))
      assert.strictEqual(readFileSync(join(outside, '.gitconfig'), 'utf8'), '[user]\n\tname = Dono\n')
      assert.strictEqual(existsSync(join(outside, '.gateway-connect-v2.cjs')), false)
    })

    it('o auxiliar do SSH que é link sem alvo: o servidor não cria o arquivo no alvo', () => {
      const { home, outside } = scene()
      symlinkSync(join(outside, 'plantado.cjs'), join(home, '.gateway-connect-v2.cjs'))
      assert.strictEqual(writeConnector(home), join(home, '.gateway-connect-v2.cjs'))
      assert.strictEqual(existsSync(join(outside, 'plantado.cjs')), false)
    })

    it('o auxiliar do SSH que é link para um arquivo de fora: o alvo fica como estava', () => {
      const { home, victim } = scene()
      symlinkSync(victim, join(home, '.gateway-connect-v2.cjs'))
      writeConnector(home)
      untouched(victim)
    })

    it('⚖️ sem nada plantado, o auxiliar do SSH é gravado uma vez, só para o dono, e o que já existe fica', () => {
      const { home } = scene()
      const path = writeConnector(home)
      assert.strictEqual(path, join(home, '.gateway-connect-v2.cjs'))
      assert.match(readFileSync(path, 'utf8'), /CONNECT /)
      assert.strictEqual(statSync(path).mode & 0o777, 0o600)
      writeFileSync(path, '// do agente\n')
      writeConnector(home)
      assert.strictEqual(readFileSync(path, 'utf8'), '// do agente\n')
    })

    it('⚖️ sem casa (a pasta não existe), não cria nada nem derruba o comando', () => {
      const { base } = scene()
      const missing = join(base, 'nao-existe')
      ensureGitProxyAuth(missing)
      writeConnector(missing)
      assert.strictEqual(existsSync(missing), false)
    })
  })

  it('⛔ M4: a limpeza dos restos antigos (.home/.accounts, .cache/logs, .cache/proxychains-*.conf) roda uma vez, só nesses caminhos, sem seguir link', () => {
    const base = join(root, 'projeto-velho')
    const outside = join(root, 'fora-do-projeto')
    mkdirSync(join(base, '.home', '.accounts', 'conta'), { recursive: true })
    mkdirSync(join(base, '.cache', 'logs'), { recursive: true })
    mkdirSync(join(base, '.cache', 'npm'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(base, '.home', '.accounts', 'conta', 'id_ed25519'), 'chave')
    writeFileSync(join(base, '.home', '.gitconfig'), '[user]\n')
    writeFileSync(join(base, '.cache', 'logs', 'a.log'), 'x')
    writeFileSync(join(base, '.cache', 'proxychains-abc.conf'), 'token')
    writeFileSync(join(base, '.cache', 'proxychains.txt'), 'fica')
    writeFileSync(join(base, '.cache', 'npm', 'pacote'), 'fica')
    writeFileSync(join(outside, 'dado'), 'do alvo do link')
    symlinkSync(outside, join(base, '.cache', 'logs', 'link'))

    cleanLegacyScratch(base)
    assert.strictEqual(existsSync(join(base, '.home', '.accounts')), false)
    assert.strictEqual(existsSync(join(base, '.cache', 'logs', 'a.log')), false)
    assert.strictEqual(existsSync(join(base, '.cache', 'logs', 'link')), false, 'o link sai')
    assert.strictEqual(existsSync(join(outside, 'dado')), true, 'o alvo do link fica')
    assert.strictEqual(existsSync(join(base, '.cache', 'proxychains-abc.conf')), false)
    for (const kept of [join('.home', '.gitconfig'), join('.cache', 'proxychains.txt'), join('.cache', 'npm', 'pacote')]) assert.ok(existsSync(join(base, kept)), kept)

    // Com a marca, não apaga de novo (um `.accounts` novo é de agora, não resto).
    mkdirSync(join(base, '.home', '.accounts'), { recursive: true })
    cleanLegacyScratch(base)
    assert.ok(existsSync(join(base, '.home', '.accounts')))
  })

  it('⛔ M4: `.home` ou `.cache` que é link não é seguido (nada fora do projeto é apagado)', () => {
    const base = join(root, 'projeto-link')
    const outside = join(root, 'fora-link')
    mkdirSync(join(outside, '.accounts'), { recursive: true })
    writeFileSync(join(outside, '.accounts', 'chave'), 'alheia')
    mkdirSync(join(base, '.cache'), { recursive: true })
    symlinkSync(outside, join(base, '.home'))
    cleanLegacyScratch(base)
    assert.ok(existsSync(join(outside, '.accounts', 'chave')))
  })

  it('⛔ a falha do teste do cerco não fica para sempre: depois de um minuto o próximo pedido testa de novo', async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return
    const srt = fakeSrt()
    let loads = 0
    let now = 1_000_000
    const load = async () => {
      loads += 1
      if (loads === 1) throw new Error('falha passageira')
      return srt.load()
    }
    const sandbox = new ProjectSandbox(env, load, process.platform, () => now)
    assert.strictEqual((await sandbox.status()).available, false)
    // Dentro do minuto vale o resultado guardado: não se testa a cada comando.
    now += 59_000
    assert.strictEqual((await sandbox.status()).available, false)
    assert.strictEqual(loads, 1)
    now += 2_000
    assert.strictEqual((await sandbox.status()).available, true)
    // O que deu certo fica.
    now += 600_000
    assert.strictEqual((await sandbox.status()).available, true)
    assert.strictEqual(loads, 2)
  })

  it('⚖️ a limpeza dos pontos de montagem do bwrap: uma por comando embrulhado, o teste do status incluído', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    if (!(await sandbox.status()).available) return
    assert.strictEqual(srt.cleanups.count, 1)
    await sandbox.wrap('ls', 'xpto')
    sandbox.done()
    await new Promise((resolve) => setImmediate(resolve))
    assert.strictEqual(srt.cleanups.count, 2)
  })

  it('⚖️ Mac: a porta local da regra exata entra no perfil depois da porta do gateway; sem o encaixe, o comando é recusado', async () => {
    const project = join(root, 'projeto-portas')
    mkdirSync(project, { recursive: true })
    let gatePort = 0
    const srt = fakeSrt()
    const load = async () => {
      const loaded = await srt.load()
      const manager = loaded.SandboxManager
      return {
        SandboxManager: {
          ...manager,
          initialize: async (config: { network: { httpProxyPort: number } }) => void (gatePort = config.network.httpProxyPort),
          // Como o runtime: o perfil com a regra da porta do gateway, e o comando depois (o teste do status roda de verdade).
          wrapWithSandbox: async (command: string) =>
            command === 'true' ? command : `sandbox-exec -p '(version 1)\n(allow network-outbound (remote ip "localhost:${gatePort}"))\n; fim' sh -c ${command}`,
        },
      }
    }
    const mac = new ProjectSandbox(env, load, 'darwin')
    const line = await mac.wrapWith('npm run dev', project, (base) => cercoPlan({}, { ...base, system: [] }), 'tok-portas', { localPorts: [4000, 4000, 70000] })
    mac.done()
    assert.match(
      line,
      new RegExp(
        `localhost:${gatePort}"\\)\\)\\n\\(allow network-bind \\(local ip "localhost:4000"\\)\\)\\n\\(allow network-inbound \\(local ip "localhost:4000"\\)\\)\\n\\(allow network-outbound \\(remote ip "localhost:4000"\\)\\)\\n\\(allow network-bind \\(local ip "localhost:24678"\\)\\)`,
      ),
    )
    // A porta do gateway é sorteada (40001 também começa com 4000): conta só a 4000 inteira.
    assert.strictEqual(line.match(/localhost:4000"/g)?.length, 3)
    assert.doesNotMatch(line, /70000/)
    // ⚖️ Com servidor de desenvolvimento, a faixa do HMR (24678–24698) abre junto; fora dela, nada.
    assert.strictEqual(line.match(/local ip "localhost:246(7[89]|8\d|9[0-8])"/g)?.length, DEV_HMR_PORTS.length * 2)
    assert.doesNotMatch(line, /localhost:24699"/)
    // No Linux a porta vira encaminhador, não regra de perfil.
    const linux = new ProjectSandbox(env, load, 'linux')
    assert.doesNotMatch(await linux.wrapWith('ls', project, (base) => cercoPlan({}, { ...base, system: [] }), 'tok-portas-l', { localPorts: [4000] }), /network-bind/)
    linux.done()
    // ⛔ O perfil sem o encaixe: nada abre, e o comando não sai.
    assert.throws(() => withMacLocalPorts("sandbox-exec -p '(version 1)' sh -c ls", 3999, [4000]), /local ports \(4000\) were not opened/)
    assert.strictEqual(withMacLocalPorts('igual', 3999, []), 'igual')
    assert.strictEqual(withMacLocalPorts('igual', 3999, [3999]), 'igual')
  })

  it('⚖️ Mac: o vigia de arquivos (FSEvents) abre uma vez; sem o trecho esperado, o perfil fica como está', () => {
    const base = '(allow mach-lookup (global-name "com.apple.SecurityServer"))\n; fim'
    const profile = withMacFileEvents(base)
    assert.match(profile, /^\(allow mach-lookup \(global-name "com\.apple\.FSEvents"\)\)$/m)
    assert.strictEqual(withMacFileEvents(profile), profile)
    assert.strictEqual(withMacFileEvents('igual'), 'igual')
  })

  it('⚖️ Mac de verdade (sandbox-exec): o fs.watch recebe o evento com o FSEvents; sem ele, EMFILE', () => {
    if (process.platform !== 'darwin') return
    const dir = mkdtempSync(join(tmpdir(), 'gw-fsevents-'))
    const base = '(version 1)\n(allow default)\n(deny mach-lookup)\n(allow mach-lookup (global-name "com.apple.SecurityServer"))'
    const probe = `const fs=require('fs');const w=fs.watch(process.argv[1],()=>{console.log('evento');process.exit(0)});w.on('error',e=>{console.log(e.code);process.exit(0)});setTimeout(()=>fs.writeFileSync(process.argv[1]+'/x','1'),300);setTimeout(()=>{console.log('nada');process.exit(0)},4000)`
    const run = (profile: string) => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', probe, dir], { encoding: 'utf8' }).trim()
    assert.strictEqual(run(base), 'EMFILE')
    assert.strictEqual(run(withMacFileEvents(base)), 'evento')
    rmSync(dir, { recursive: true, force: true })
  })

  it('⚖️ Mac de verdade (sandbox-exec): a porta liberada ouve e conecta; a vizinha, não', () => {
    if (process.platform !== 'darwin') return
    const [gate, open, closed] = [47_311, 47_312, 47_313]
    const base = `(version 1)\n(allow default)\n(deny network*)\n(allow network-outbound (remote ip "localhost:${gate}"))`
    const profile = withMacLocalPorts(base, gate, [open])
    const probe = `const net=require('net');const p=Number(process.argv[1]);const s=net.createServer().listen(p,'127.0.0.1',()=>net.connect(p,'127.0.0.1',()=>{console.log('ok');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)})).on('error',e=>{console.log(e.code);process.exit(0)})`
    const run = (port: number) => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', probe, String(port)], { encoding: 'utf8' }).trim()
    assert.strictEqual(run(open), 'ok')
    assert.strictEqual(run(closed), 'EPERM')
  })

  it('⚖️ Mac: a porta da regra TCP exata abre a saída (com o DNS); 80, 443 e a do gateway, nunca; sem encaixe, lança', () => {
    const base = `(version 1)\n(allow network-outbound (remote ip "localhost:3999"))\n; fim`
    const profile = withMacTcpPorts(base, 3999, [6379, 6379, 80, 443, 3999, 9092])
    assert.equal(profile.match(/remote ip "\*:6379"/g)?.length, 1)
    assert.match(profile, /remote ip "\*:9092"/)
    assert.doesNotMatch(profile, /"\*:(80|443|3999)"/)
    assert.match(profile, /mDNSResponder/)
    assert.strictEqual(withMacTcpPorts(base, 3999, [443]), base)
    assert.throws(() => withMacTcpPorts('(version 1)', 3999, [6379]), /TCP ports \(6379\) were not opened/)
  })

  it('⚖️ Mac: a listagem de processos vale para todos; o sinal segue preso ao próprio cerco', () => {
    const base = '(allow process-info* (target same-sandbox))\n(allow signal (target same-sandbox))'
    const profile = withMacProcessList(base)
    assert.match(profile, /^\(allow process-info\*\)$/m)
    assert.match(profile, /com\.apple\.sysmond/)
    assert.match(profile, /\(allow signal \(target same-sandbox\)\)/)
    assert.strictEqual(withMacProcessList('igual'), 'igual')
  })

  it('⚖️ Mac de verdade (sandbox-exec): a porta TCP liberada conecta fora do loopback; a vizinha, não; o pgrep lista; o kill de fora, não', () => {
    if (process.platform !== 'darwin') return
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((info) => info && info.family === 'IPv4' && !info.internal)?.address
    if (!lan) return
    const [gate, open, closed] = [47_321, 47_322, 47_323]
    const servers = spawn(process.execPath, [
      '-e',
      `const n=require('net');for(const p of [${open},${closed}])n.createServer(s=>s.end('oi')).listen(p,'0.0.0.0');setTimeout(()=>{},20000)`,
    ])
    const outsider = spawn('sleep', ['20'], { detached: true })
    try {
      execFileSync('/bin/sleep', ['0.5'])
      const base = `(version 1)\n(allow default)\n(deny network*)\n(allow network-outbound (remote unix-socket (path-regex #"^/")))\n(deny process-info* (target others))\n(allow process-info* (target same-sandbox))\n(deny signal (target others))\n(allow network-outbound (remote ip "localhost:${gate}"))`
      const profile = withMacProcessList(withMacTcpPorts(base, gate, [open]))
      const probe = `const net=require('net');const p=Number(process.argv[1]);net.connect(p,'${lan}').on('data',()=>{console.log('ok');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)})`
      const run = (port: number) => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', probe, String(port)], { encoding: 'utf8' }).trim()
      assert.strictEqual(run(open), 'ok')
      assert.strictEqual(run(closed), 'EPERM')
      const shell = (line: string) => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', line], { encoding: 'utf8' }).trim()
      assert.strictEqual(shell(`pgrep -x sleep | grep -qx ${outsider.pid} && echo visto`), 'visto')
      assert.strictEqual(shell(`kill ${outsider.pid} 2>/dev/null && echo morto || echo recusado`), 'recusado')
    } finally {
      servers.kill()
      outsider.kill()
    }
  })

  it('🖥️ Mac de verdade (sandbox-exec): a rede livre do agente de máquina conecta na LAN e no loopback sem regra; a porta do gateway, não; sem encaixe, lança', () => {
    assert.throws(() => withMacOpenNetwork("sandbox-exec -p '(version 1)' sh -c ls", 3999, [3000]), /machine agent's network was not opened/)
    if (process.platform !== 'darwin') return
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((info) => info && info.family === 'IPv4' && !info.internal)?.address
    if (!lan) return
    const [gate, free, gateway] = [47_341, 47_342, 47_343]
    const servers = spawn(process.execPath, [
      '-e',
      `const n=require('net');for(const p of [${free},${gateway}])n.createServer(s=>s.end('oi')).listen(p,'0.0.0.0');setTimeout(()=>{},20000)`,
    ])
    try {
      execFileSync('/bin/sleep', ['0.5'])
      const base = `(version 1)\n(allow default)\n(deny network*)\n(allow network-outbound (remote unix-socket (path-regex #"^/")))\n(allow network-outbound (remote ip "localhost:${gate}"))`
      const profile = withMacOpenNetwork(base, gate, [gateway])
      const probe = `const net=require('net');net.connect(Number(process.argv[1]),process.argv[2]).on('data',()=>{console.log('ok');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)})`
      const run = (port: number, host: string) =>
        execFileSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', probe, String(port), host], { encoding: 'utf8' }).trim()
      assert.strictEqual(run(free, lan), 'ok')
      assert.strictEqual(run(free, '127.0.0.1'), 'ok')
      assert.strictEqual(run(gateway, '127.0.0.1'), 'EPERM')
    } finally {
      servers.kill()
    }
  })

  it('🔌 withMacOpenNetwork: com o alcance ligado a porta HTTP do gateway sai das negações; a do portão fica', () => {
    const base = `(version 1)\n(deny network*)\n(allow network-outbound (remote ip "localhost:3999"))`
    const denies = (profile: string) => profile.split('\n').filter((line) => line.startsWith('(deny network-outbound'))
    setGatewayReach(() => false)
    try {
      assert.deepStrictEqual(denies(withMacOpenNetwork(base, 3999, deniedGatewayPorts())), [
        '(deny network-outbound (remote ip "localhost:3999"))',
        `(deny network-outbound (remote ip "localhost:${gatewayHttpPort()}"))`,
      ])
      setGatewayReach(() => true)
      assert.deepStrictEqual(denies(withMacOpenNetwork(base, 3999, deniedGatewayPorts())), ['(deny network-outbound (remote ip "localhost:3999"))'])
    } finally {
      setGatewayReach(() => false)
    }
  })

  it('🖥️ o que o agente de máquina nunca alcança: dados, a pasta dos comandos, a configuração e o app do gateway', () => {
    const denied = machineDenied(
      { CONVERSATIONS_DB: '/srv/dados/conversations.db' },
      ['/srv/dados/agents/outro'],
      '/Applications/Agents Gateway.app/Contents/Resources/runtime/bin/node',
    )
    for (const path of [
      '/srv/dados/*.db',
      '/srv/dados/secrets*',
      '/srv/dados/run',
      join(homedir(), 'Library', 'Application Support', 'Agents Gateway'),
      '/Applications/Agents Gateway.app',
      '/srv/dados/agents/outro',
    ])
      assert.ok(denied.includes(path), path)
    assert.ok(!denied.includes(homedir()), 'a casa abre')
    assert.ok(!denied.includes('/srv/dados'), 'a pasta de dados (os projetos) abre')
  })

  it('⚖️ o prelúdio: no Linux o loopback do cerco vai direto (NO_PROXY); no Mac segue pelo portão (vazio)', async () => {
    const project = join(root, 'projeto-np')
    mkdirSync(project, { recursive: true })
    const preludeOf = async (platform: NodeJS.Platform) => {
      const srt = fakeSrt()
      const sandbox = new ProjectSandbox(env, srt.load, platform)
      await sandbox.wrapWith('ls', project, (base) => cercoPlan({}, { ...base, system: [] }), 'tok-np')
      return srt.calls.at(-1)!.command
    }
    const linux = await preludeOf('linux')
    assert.match(linux, /export NO_PROXY='localhost,127\.0\.0\.1,::1'/)
    assert.match(linux, /export no_proxy='localhost,127\.0\.0\.1,::1'/)
    const mac = await preludeOf('darwin')
    assert.match(mac, /export NO_PROXY=''/)
    assert.match(mac, /export no_proxy=''/)
    assert.deepStrictEqual([noProxyFor('linux'), noProxyFor('darwin')], ['localhost,127.0.0.1,::1', ''])
  })

  it('⛔ N-6: no Linux o agente de máquina não grava nos cgroups (lê, sim); no Mac nada muda; o comum não ganha nada', async () => {
    const project = join(root, 'projeto-cgroup')
    mkdirSync(project, { recursive: true })
    const baseOf = async (platform: NodeJS.Platform, machine: boolean) => {
      let seen: ICercoBase | undefined
      // O que vem depois do plano (o perfil do Mac sobre o falso) não importa aqui: só a base que o plano recebeu.
      await new ProjectSandbox(env, fakeSrt().load, platform)
        .wrapWith('ls', project, (base) => ((seen = base), cercoPlan({}, { ...base, system: [] })), 'tok-cg', machine ? { machine: true } : {})
        .catch(() => undefined)
      return seen!
    }
    const linux = await baseOf('linux', true)
    // `existing` só deixa o que há no disco: no Mac da CI não há `/sys`, então a checagem é pela intenção quando existe.
    if (existsSync('/sys/fs/cgroup')) assert.ok(linux.readOnly?.includes('/sys/fs/cgroup'))
    assert.ok(!(await baseOf('darwin', true)).readOnly?.includes('/sys/fs/cgroup'))
    assert.ok(!(await baseOf('linux', false)).readOnly?.includes('/sys/fs/cgroup'))
  })

  it('☁️ o prelúdio põe o proxy do `gcloud` com o token do comando (vence o que ficou gravado na config)', async () => {
    const project = join(root, 'projeto-gcloud')
    mkdirSync(project, { recursive: true })
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load, 'darwin')
    await sandbox.wrapWith('gcloud compute instances list', project, (base) => cercoPlan({}, { ...base, system: [] }), 'tok-gc')
    const command = srt.calls.at(-1)!.command
    assert.match(command, /export CLOUDSDK_PROXY_TYPE='http'/)
    assert.match(command, /export CLOUDSDK_PROXY_ADDRESS='127\.0\.0\.1'/)
    assert.match(command, /export CLOUDSDK_PROXY_PORT='\d+'/)
    assert.match(command, /export CLOUDSDK_PROXY_USERNAME='tok-gc'/)
    assert.match(command, /export CLOUDSDK_PROXY_PASSWORD='x'/)
  })

  it('⛔ a varredura roda antes de um comando cercado sozinho, e NÃO com outro rodando; e de novo quando o último termina', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    const project = join(root, 'projeto-sweep')
    mkdirSync(project, { recursive: true })
    const plan = (base: Parameters<Parameters<ProjectSandbox['wrapWith']>[2]>[0]) => cercoPlan({}, { ...base, system: [] })
    writeFileSync(join(project, 'package.json'), '')
    await sandbox.wrapWith('ls', project, plan, 'tok-a')
    assert.ok(!existsSync(join(project, 'package.json')), 'antes do primeiro comando')
    // Com o A rodando, o segundo comando não varre (soltaria a negação do A).
    writeFileSync(join(project, '.npmrc'), '')
    await sandbox.wrapWith('ls', project, plan, 'tok-b')
    assert.ok(existsSync(join(project, '.npmrc')), 'com outro rodando, nada se apaga')
    sandbox.done()
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(existsSync(join(project, '.npmrc')), 'ainda há um rodando')
    sandbox.done()
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!existsSync(join(project, '.npmrc')), 'o último saiu: varre')
  })

  it('⛔ a varredura é POR PASTA: o último comando de uma pasta a limpa, mesmo com outro rodando noutra pasta', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    const plan = (base: Parameters<Parameters<ProjectSandbox['wrapWith']>[2]>[0]) => cercoPlan({}, { ...base, system: [] })
    const alfa = join(root, 'por-pasta', 'alfa')
    const beta = join(root, 'por-pasta', 'beta')
    for (const dir of [alfa, beta]) mkdirSync(dir, { recursive: true })
    const lineA = await sandbox.wrapWith('ls', alfa, plan, 'tok-pa')
    const lineB = await sandbox.wrapWith('ls', beta, plan, 'tok-pb')
    // O ponto que sobrou em cada pasta, com os dois rodando.
    writeFileSync(join(alfa, 'package.json'), '')
    writeFileSync(join(beta, 'package.json'), '')
    sandbox.done(lineB)
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!existsSync(join(beta, 'package.json')), 'o último da beta saiu: a beta limpa, com o da alfa ainda rodando')
    assert.ok(existsSync(join(alfa, 'package.json')), 'a alfa tem comando rodando: nada sai')
    // Um comando novo na beta varre a beta, nunca a alfa (ocupada).
    writeFileSync(join(beta, '.npmrc'), '')
    const lineB2 = await sandbox.wrapWith('ls', beta, plan, 'tok-pb2')
    assert.ok(!existsSync(join(beta, '.npmrc')))
    assert.ok(existsSync(join(alfa, 'package.json')))
    sandbox.done(lineA)
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!existsSync(join(alfa, 'package.json')), 'o último da alfa saiu: varre')
    sandbox.done(lineB2)
  })

  it('⛔ pasta acima ou abaixo da de um comando rodando também espera: a worktree dentro do projeto não varre com o projeto ocupado', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    const plan = (base: Parameters<Parameters<ProjectSandbox['wrapWith']>[2]>[0]) => cercoPlan({}, { ...base, system: [] })
    const project = join(root, 'aninhado')
    const worktree = join(project, 'repositories', 'app')
    mkdirSync(worktree, { recursive: true })
    const outer = await sandbox.wrapWith('ls', project, plan, 'tok-fora')
    writeFileSync(join(worktree, 'package.json'), '')
    // O da worktree começa e sai com o do projeto rodando: a worktree está DENTRO da pasta dele, o ponto pode ser dele.
    const inner = await sandbox.wrapWith('ls', worktree, plan, 'tok-dentro')
    assert.ok(existsSync(join(worktree, 'package.json')), 'com o projeto ocupado, a worktree não varre ao começar')
    sandbox.done(inner)
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(existsSync(join(worktree, 'package.json')), 'nem ao sair')
    // O do projeto sai: a worktree, que esperava por ele, varre junto.
    sandbox.done(outer)
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!existsSync(join(worktree, 'package.json')))
  })

  it('done(linha) solta o comando certo; uma linha desconhecida, ou nenhuma, solta o mais antigo', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    const plan = (base: Parameters<Parameters<ProjectSandbox['wrapWith']>[2]>[0]) => cercoPlan({}, { ...base, system: [] })
    const um = join(root, 'linhas', 'um')
    const dois = join(root, 'linhas', 'dois')
    for (const dir of [um, dois]) mkdirSync(dir, { recursive: true })
    await sandbox.wrapWith('ls', um, plan, 'tok-l1')
    const second = await sandbox.wrapWith('ls', dois, plan, 'tok-l2')
    writeFileSync(join(um, 'yarn.lock'), '')
    writeFileSync(join(dois, 'yarn.lock'), '')
    sandbox.done(second)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepStrictEqual([existsSync(join(um, 'yarn.lock')), existsSync(join(dois, 'yarn.lock'))], [true, false])
    sandbox.done('nao-foi-embrulhada')
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!existsSync(join(um, 'yarn.lock')), 'sem achar a linha: o mais antigo')
    // Sem comando rodando, um `done` a mais não quebra.
    sandbox.done()
  })

  it('⛔ comando cercado que falha ao embrulhar não deixa a conta aberta (a varredura segue valendo)', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    const project = join(root, 'projeto-falha')
    mkdirSync(project, { recursive: true })
    await assert.rejects(() =>
      sandbox.wrapWith(
        'ls',
        project,
        () => {
          throw new Error('plano quebrou')
        },
        'tok-f',
      ),
    )
    writeFileSync(join(project, 'bunfig.toml'), '')
    await sandbox.wrapWith('ls', project, (base) => cercoPlan({}, { ...base, system: [] }), 'tok-g')
    assert.ok(!existsSync(join(project, 'bunfig.toml')))
  })

  it('⛔ a pasta privada do comando (chave SSH, proxychains) fica na pasta de dados, fechada aos outros: só o dono recebe leitura dela', async () => {
    const srt = fakeSrt()
    const sandbox = new ProjectSandbox(env, srt.load)
    if (!(await sandbox.status()).available) return
    const run = sandbox.runDir()
    assert.ok(run.startsWith(root), 'dentro da pasta de dados (que o cerco nega a todo comando)')
    const mine = commandDirOf(run, 'tok-meu')
    const other = commandDirOf(run, 'tok-outro')
    mkdirSync(mine, { recursive: true })
    mkdirSync(other, { recursive: true })
    const project = join(root, 'projeto')
    mkdirSync(project, { recursive: true })
    await sandbox.wrapWith('ls', project, (base) => cercoPlan({ agent: [], project: [] }, { ...base, system: [] }), 'tok-meu')
    const allow = (srt.calls.at(-1)!.config!.filesystem as { allowRead: string[] }).allowRead
    assert.ok(allow.includes(mine), 'o dono lê a sua')
    assert.ok(!allow.includes(other) && !allow.includes(run), 'o resto fica fechado')
  })

  it('⛔ cerco que não sobe: status indisponível com o erro real, e o wrap recusa', async () => {
    const sandbox = new ProjectSandbox(env, fakeSrt('bwrap: No permissions to create new namespace').load)
    const status = await sandbox.status()
    if (process.platform !== 'darwin' && process.platform !== 'linux') return assert.strictEqual(status.available, false)
    assert.deepStrictEqual([status.available, status.reason], [false, 'bwrap: No permissions to create new namespace'])
    await assert.rejects(() => sandbox.wrap('ls', 'xpto'), /sandbox unavailable on this server: bwrap/)
  })
})

describe('projectPathIssue — o filtro de caminho das ferramentas de arquivo', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-path-test-'))
  const project = join(root, 'xpto')
  mkdirSync(join(project, 'src'), { recursive: true })
  symlinkSync('/etc', join(project, 'atalho'))
  after(() => rmSync(root, { recursive: true, force: true }))

  it('dentro passa: relativo, absoluto, arquivo que ainda não existe, Glob sem path', () => {
    assert.strictEqual(projectPathIssue(project, project, 'Read', { file_path: 'src/a.ts' }), undefined)
    assert.strictEqual(projectPathIssue(project, project, 'Write', { file_path: join(project, 'novo', 'b.md') }), undefined)
    assert.strictEqual(projectPathIssue(project, project, 'Glob', { pattern: '**/*.ts' }), undefined)
    assert.strictEqual(projectPathIssue(project, project, 'WebFetch', { url: 'https://x' }), undefined)
  })

  it('⛔ fora é recusado: absoluto, `..`, symlink que aponta para fora, glob absoluto, Grep em outra pasta', () => {
    for (const [tool, input] of [
      ['Read', { file_path: '/etc/hosts' }],
      ['Edit', { file_path: '../outro/x' }],
      ['Read', { file_path: 'atalho/hosts' }],
      ['Glob', { pattern: '/etc/**/*.conf' }],
      ['Grep', { path: root }],
      ['NotebookEdit', { notebook_path: '/tmp/x.ipynb' }],
    ] as Array<[string, Record<string, unknown>]>)
      assert.match(projectPathIssue(project, project, tool, input) ?? '', /outside the project folder/, `${tool} ${JSON.stringify(input)}`)
  })
})

describe('forBubblewrap — o cerco no Linux', () => {
  it('⛔ a leitura que contém uma escrita não a cobre: o `.tmp` do projeto vira as vizinhas do `.tmp/<agente>` gravável', () => {
    const tree: Record<string, string[]> = { '/p': ['.tmp', 'src'], '/p/.tmp': ['eu', 'outro', 'conversations'] }
    const plan = forBubblewrap({ readDeny: ['/p'], readAllow: ['/p/.tmp', '/p/src/**'], writeAllow: ['/p/.tmp/eu'], writeDeny: ['/p/.tmp/outro'] }, '/x', (dir) => tree[dir] ?? [])
    assert.ok(!plan.readAllow.includes('/p/.tmp'), 'o .tmp inteiro (só leitura) cobriria a escrita')
    assert.ok(plan.readAllow.includes('/p/.tmp/outro') && plan.readAllow.includes('/p/.tmp/conversations'))
    assert.ok(!plan.readAllow.includes('/p/.tmp/eu') && plan.writeAllow.includes('/p/.tmp/eu'))
    assert.ok(plan.readAllow.includes('/p/src/**'), 'a leitura sem escrita dentro fica como veio')
  })

  // A pasta de dados com o projeto dentro, as ferramentas e outro projeto (o caso do pod).
  const tree: Record<string, string[]> = { '/data': ['gateway.db', 'secrets.key', 'tools', 'projects'], '/data/projects': ['xpto', 'outro'] }
  const list = (dir: string) => tree[dir] ?? []
  const root = '/data/projects/xpto'
  const plan = (readAllow: string[]) => ({ readDeny: ['/data', '/home/gw', root, `${root}/**/.env`], readAllow, writeAllow: [`${root}/apps/**`], writeDeny: [] })

  it('⛔ a pasta que contém a raiz vira o fechamento de cada vizinho no caminho; as ferramentas reabertas ficam de fora', () => {
    const linux = forBubblewrap(plan([`${root}/.home`, '/data/tools', `${root}/**`]), root, list)
    assert.deepStrictEqual(linux.readDeny, ['/data/gateway.db', '/data/secrets.key', '/data/projects/outro', '/home/gw', `${root}/**/.env`])
  })

  it('a raiz liberada inteira para leitura não é fechada e reaberta (a escrita dentro dela morreria)', () => {
    const linux = forBubblewrap(plan([`${root}/.home`, '/data/tools', `${root}/**`]), root, list)
    assert.ok(!linux.readDeny.includes(root) && !linux.readAllow.includes(`${root}/**`))
    assert.ok(linux.readDeny.includes(`${root}/**/.env`))
  })

  it('leitura parcial: a raiz segue fechada, só o liberado reabre', () => {
    const linux = forBubblewrap(plan(['/data/tools', `${root}/src/**`]), root, list)
    assert.ok(linux.readDeny.includes(root) && linux.readAllow.includes(`${root}/src/**`))
  })

  it('⛔ a pasta dos comandos fecha inteira: a de outro comando (que pode sumir antes do bwrap subir) nunca entra no plano', () => {
    const commands = '/data/run/commands'
    const own = `${commands}/meu`
    const running: Record<string, string[]> = { ...tree, '/data': [...tree['/data'], 'run'], '/data/run': ['commands', 'logs'], [commands]: ['meu', 'outro-a', 'outro-b'] }
    const linux = forBubblewrap(plan(['/data/tools', `${root}/**`, own]), root, (dir) => running[dir] ?? [], [commands])
    assert.ok(linux.readDeny.includes(commands) && linux.readDeny.includes('/data/run/logs'))
    assert.ok(!linux.readDeny.some((path) => path.startsWith(`${commands}/`)), linux.readDeny.join(' '))
    assert.ok(linux.readAllow.includes(own))
    // Sem a vedação, o comportamento antigo: cada vizinho entra (a corrida).
    const split = forBubblewrap(plan(['/data/tools', `${root}/**`, own]), root, (dir) => running[dir] ?? [])
    assert.ok(split.readDeny.includes(`${commands}/outro-a`))
  })

  it('⚡ a pasta do CLI do Claude fecha inteira, com só a saída grande DESTA conversa reaberta: o plano não cresce com as conversas', () => {
    const cli = '/data/claude-cli'
    const own = `${cli}/projects/-repo/s-meu/tool-results`
    const others = Array.from({ length: 1000 }, (_, index) => `-outra-${index}`)
    const sessions: Record<string, string[]> = {
      ...tree,
      '/data': [...tree['/data'], 'claude-cli'],
      [cli]: ['.claude.json', 'projects'],
      [`${cli}/projects`]: ['-repo', ...others],
      [`${cli}/projects/-repo`]: ['s-meu', 's-meu.jsonl'],
      [`${cli}/projects/-repo/s-meu`]: ['tool-results'],
    }
    const linux = forBubblewrap(plan(['/data/tools', `${root}/**`, own]), root, (dir) => sessions[dir] ?? [], [claudeConfigDir({ CONVERSATIONS_DB: '/data/gateway.db' })])
    assert.deepStrictEqual(
      linux.readDeny.filter((path) => path.startsWith(cli)),
      [cli],
    )
    assert.ok(linux.readAllow.includes(own))
  })

  it('⚡ a pasta que o plano já fecha inteira não entra item a item, mesmo com um socket reaberto dentro (o /tmp com a leitura fechada em `/`)', () => {
    const socket = '/tmp/ponte.sock'
    const junk = Array.from({ length: 700 }, (_, index) => `lixo-${index}`)
    const system: Record<string, string[]> = { ...tree, '/': ['data', 'etc', 'tmp', 'usr', 'proc'], '/tmp': ['ponte.sock', ...junk], '/etc': ['shadow', 'hosts'] }
    const base = plan(['/usr', '/etc/hosts', '/data/tools', `${root}/**`, socket])
    const linux = forBubblewrap({ ...base, readDeny: ['/', '/tmp', ...base.readDeny] }, root, (dir) => system[dir] ?? [])
    assert.deepStrictEqual(
      linux.readDeny.filter((path) => path.startsWith('/tmp')),
      ['/tmp'],
    )
    assert.ok(linux.readAllow.includes(socket))
    // ⛔ O resto segue fechado: o que o plano não fecha inteiro continua vizinho a vizinho, e a pasta com a raiz também.
    for (const path of ['/etc/shadow', '/data/secrets.key', '/data/projects/outro']) assert.ok(linux.readDeny.includes(path), path)
    assert.ok(!linux.readDeny.includes('/data') && !linux.readDeny.includes('/etc'))
  })

  it('a vedação não vale para a pasta que contém a raiz (a escrita lá dentro morreria)', () => {
    const linux = forBubblewrap(plan(['/data/tools', `${root}/**`]), root, list, ['/data/projects'])
    assert.ok(!linux.readDeny.includes('/data/projects') && linux.readDeny.includes('/data/projects/outro'))
  })
})

describe('writeFolders — as pastas de escrita criadas antes do comando', () => {
  it('só pasta explícita, sem curinga, dentro da raiz', () => {
    const plan = {
      readDeny: [],
      readAllow: [],
      writeDeny: [],
      writeAllow: ['/w/p/.home', '/w/p/notas/**', '/w/p/apps/legado/**', '/w/p/**/*.txt', '/w/p/**', '/w/outro/**', '/w/p/../fora/**', '/w/p/src/*/gen/**'],
    }
    assert.deepStrictEqual(writeFolders(plan, '/w/p'), ['/w/p/notas', '/w/p/apps/legado'])
  })

  it('⛔ serviços locais no Linux: um socat por porta liberada, pelo auxiliar do portão, sem credencial na linha de comando', () => {
    const line = localForwards([27017, 27017, 6379, 0, 70000], '/usr/bin/node', '/h/.home/.gateway-connect.cjs')
    assert.strictEqual(line.match(/socat /g)?.length, 2)
    assert.match(line, /socat TCP-LISTEN:27017,bind=127\.0\.0\.1,reuseaddr,fork 'SYSTEM:exec "\/usr\/bin\/node" "\/h\/\.home\/\.gateway-connect\.cjs" localhost 27017'/)
    assert.doesNotMatch(line, /proxyauth|PROXY:|tok/)
    assert.match(line, /trap 'kill \$\(jobs -p\) 2>\/dev\/null' EXIT/)
    assert.strictEqual(localForwards([], '/n', '/c'), '')
  })
})

describe('findUnder — os modelos de segredo reabertos para leitura', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-find-'))
  after(() => rmSync(root, { recursive: true, force: true }))

  it('⚖️ desce em repositório e worktree aninhados (os .env.example de lá ficavam trocados por /dev/null); pula node_modules e .git', () => {
    mkdirSync(join(root, '.agents', 'skills', 'x'), { recursive: true })
    writeFileSync(join(root, '.agents', 'skills', 'x', '.env.example'), 'A=')
    // Repositório aninhado (com `.git` de verdade) e a worktree dele (`.git` é arquivo).
    mkdirSync(join(root, 'repositories', 'logiccus', '.git'), { recursive: true })
    mkdirSync(join(root, 'repositories', 'logiccus', 'apis', 'logiccus'), { recursive: true })
    writeFileSync(join(root, 'repositories', 'logiccus', 'apis', 'logiccus', '.env.example'), 'A=')
    writeFileSync(join(root, 'repositories', 'logiccus', '.git', '.env.example'), 'nunca')
    mkdirSync(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1', 'apps'), { recursive: true })
    mkdirSync(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1', 'apis', 'logiccus'), { recursive: true })
    writeFileSync(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1', '.git'), 'gitdir: ../../.git/worktrees/EP-1')
    writeFileSync(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1', 'apps', '.env.example'), 'A=')
    writeFileSync(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1', 'apis', 'logiccus', '.env.example'), 'A=')
    mkdirSync(join(root, 'repositories', 'logiccus', 'node_modules', 'p'), { recursive: true })
    writeFileSync(join(root, 'repositories', 'logiccus', 'node_modules', 'p', '.env.example'), 'nunca')
    writeFileSync(join(root, 'repositories', 'logiccus', 'apis', 'logiccus', '.env'), 'SEGREDO=1')
    // A worktree não é varrida: o modelo do repositório, no mesmo caminho dela, entra depois (o `git diff` lá via /dev/null).
    assert.deepStrictEqual(findUnder(root, '**/.env.*'), [
      '.agents/skills/x/.env.example',
      'repositories/logiccus/apis/logiccus/.env.example',
      'repositories/logiccus/_worktrees/EP-1/apis/logiccus/.env.example',
    ])
    // Na conversa dentro da worktree, a raiz é ela: os modelos dela entram.
    assert.deepStrictEqual(findUnder(join(root, 'repositories', 'logiccus', '_worktrees', 'EP-1'), '**/.env.*').sort(), ['apis/logiccus/.env.example', 'apps/.env.example'])
  })

  it('⛔ passou do teto de modelos, o resto fica escondido; os da árvore principal vêm antes dos das worktrees', () => {
    const many = join(root, 'muitos')
    for (let i = 0; i < 10; i += 1) {
      mkdirSync(join(many, `d${i}`), { recursive: true })
      writeFileSync(join(many, `d${i}`, '.env.example'), 'A=')
    }
    for (let i = 0; i < 40; i += 1) {
      for (let j = 0; j < 10; j += 1) {
        mkdirSync(join(many, '_worktrees', `EP-${i}`, `d${j}`), { recursive: true })
        writeFileSync(join(many, '_worktrees', `EP-${i}`, `d${j}`, '.env.example'), 'A=')
      }
    }
    const found = findUnder(many, '**/.env.*')
    assert.strictEqual(found.length, 400)
    assert.deepStrictEqual(found.slice(0, 10).sort(), Array.from({ length: 10 }, (_, i) => `d${i}/.env.example`).sort())
  })
})

describe('TreeIndexCache — a varredura dos modelos sem travar o servidor', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-tree-'))
  after(() => rmSync(root, { recursive: true, force: true }))

  it('⚖️ varre uma vez por raiz (assíncrona); o mesmo resultado do findUnder; vencida, segue com a de antes e renova por trás', async () => {
    mkdirSync(join(root, 'apps', 'web'), { recursive: true })
    writeFileSync(join(root, 'apps', 'web', '.env.example'), 'A=')
    writeFileSync(join(root, 'apps', 'web', '.env'), 'SEGREDO=1')
    writeFileSync(join(root, 'apps', 'chave.pem'), 'x')
    let now = 0
    let reads = 0
    const cache = new TreeIndexCache(
      () => now,
      async (dir) => {
        reads += 1
        return readdirSync(dir, { withFileTypes: true })
      },
    )
    await cache.warm(root)
    const first = reads
    assert.ok(first > 0)
    assert.deepStrictEqual(cache.find(root, '**/.env.*'), findUnder(root, '**/.env.*'))
    assert.deepStrictEqual(cache.find(root, '**/*.pem'), ['apps/chave.pem'])
    await cache.warm(root)
    assert.strictEqual(reads, first, 'dentro do prazo, nenhuma leitura nova')
    // O modelo novo só aparece na próxima varredura; vencida, o comando não espera por ela.
    writeFileSync(join(root, 'apps', '.env.local.example'), 'B=')
    now = TREE_INDEX_TTL_MS + 1
    await cache.warm(root)
    assert.deepStrictEqual(cache.find(root, '**/.env.*'), ['apps/web/.env.example'])
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepStrictEqual(cache.find(root, '**/.env.*').sort(), ['apps/.env.local.example', 'apps/web/.env.example'])
    // Sem varredura guardada (outra raiz), o find é o síncrono de sempre.
    assert.deepStrictEqual(cache.find(join(root, 'apps'), '**/.env.*'), findUnder(join(root, 'apps'), '**/.env.*'))
  })
})

describe('expandGlobPath — a escrita com curinga no Linux (o runtime a ignora)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-glob-'))
  after(() => rmSync(root, { recursive: true, force: true }))

  it('⚖️ vira os caminhos que existem: os arquivos do padrão e a pasta do `/**`; sem node_modules; sem curinga, nada', async () => {
    const repo = join(root, 'repo')
    for (const dir of ['apps/a/src', 'apps/b', 'node_modules/x', '_worktrees/EP-1/evidence', '_worktrees/EP-2/evidence', '_worktrees/EP-3'])
      mkdirSync(join(repo, dir), { recursive: true })
    for (const file of ['apps/a/src/x.test.ts', 'apps/a/src/x.ts', 'apps/b/y.test.ts', 'node_modules/x/z.test.ts']) writeFileSync(join(repo, file), '')
    assert.deepStrictEqual((await expandGlobPath(join(repo, '**/*.test.ts'))).sort(), [join(repo, 'apps/a/src/x.test.ts'), join(repo, 'apps/b/y.test.ts')])
    assert.deepStrictEqual((await expandGlobPath(join(repo, '_worktrees/*/evidence/**'))).sort(), [
      join(repo, '_worktrees/EP-1/evidence/**'),
      join(repo, '_worktrees/EP-2/evidence/**'),
    ])
    assert.deepStrictEqual(await expandGlobPath(join(repo, 'apps/**')), [])
    // O plano: o padrão fica, e os caminhos entram na escrita e na negação.
    const plan = await withWriteGlobsExpanded({ readAllow: [], readDeny: [], writeAllow: [join(repo, '**/*.test.ts')], writeDeny: [join(repo, 'apps/*/src/x.test.ts')] })
    assert.ok(plan.writeAllow.includes(join(repo, '**/*.test.ts')) && plan.writeAllow.includes(join(repo, 'apps/b/y.test.ts')))
    assert.ok(plan.writeDeny.includes(join(repo, 'apps/a/src/x.test.ts')))
  })

  it('⚖️ a negação de escrita do `.env.*` não pega o modelo: o `git pull` grava o `.env.example`', async () => {
    const repo = join(root, 'templates')
    mkdirSync(join(repo, 'api'), { recursive: true })
    for (const file of ['.env.example', 'api/.env.dist', 'api/.env.local']) writeFileSync(join(repo, file), '')
    const plan = await withWriteGlobsExpanded({ readAllow: [], readDeny: [], writeAllow: [repo], writeDeny: [join(repo, '**/.env.*')] })
    assert.ok(plan.writeDeny.includes(join(repo, 'api/.env.local')), 'o segredo segue fechado')
    assert.ok(!plan.writeDeny.includes(join(repo, '.env.example')) && !plan.writeDeny.includes(join(repo, 'api/.env.dist')))
  })

  it('⚡ uma listagem por pasta para todos os padrões do plano; o literal segue o link, o curinga não entra nele', async () => {
    const repo = join(root, 'shared')
    for (const dir of ['apps/a/src', 'apps/b/tests', 'real/inside']) mkdirSync(join(repo, dir), { recursive: true })
    for (const file of ['apps/a/src/x.test.ts', 'apps/b/tests/y.ts', 'real/inside/z.test.ts']) writeFileSync(join(repo, file), '')
    symlinkSync(join(repo, 'real'), join(repo, 'via'))
    const reads = new Map<string, number>()
    const list = globLister(async (dir) => {
      reads.set(dir, (reads.get(dir) ?? 0) + 1)
      return readdirSync(dir, { withFileTypes: true })
    })
    const plan = await withWriteGlobsExpanded(
      {
        readAllow: [],
        readDeny: [],
        writeAllow: [join(repo, '**/*.test.ts'), join(repo, '**/tests/**'), join(repo, 'via/inside/*.test.ts')],
        writeDeny: [join(repo, '**/src/**')],
      },
      list,
    )
    assert.ok(plan.writeAllow.includes(join(repo, 'apps/a/src/x.test.ts')))
    assert.ok(plan.writeAllow.includes(join(repo, 'apps/b/tests/**')))
    assert.ok(plan.writeAllow.includes(join(repo, 'via/inside/z.test.ts')), 'o literal `via` segue o link')
    assert.ok(!(await expandGlobPath(join(repo, '**/*.test.ts'), list)).includes(join(repo, 'via/inside/z.test.ts')), 'o `**` não entra no link')
    assert.ok(plan.writeDeny.includes(join(repo, 'apps/a/src/**')))
    assert.ok(
      [...reads.values()].every((count) => count === 1),
      'cada pasta lida uma vez só',
    )
  })

  it('⚡ o padrão que a negação de leitura já procurou não anda a árvore de novo; o segredo da worktree fica só com ela', async () => {
    const repo = join(realpathSync(root), 'hidden')
    for (const dir of ['api', '_worktrees/EP-1']) mkdirSync(join(repo, dir), { recursive: true })
    for (const file of ['api/.env', '_worktrees/EP-1/.env', 'api/.env.example']) writeFileSync(join(repo, file), '')
    // ⛔ O segredo que é um link: fecha o destino E o link (senão o agente apaga o link e grava outro arquivo no lugar).
    symlinkSync(join(repo, 'api/.env'), join(repo, 'api/.env.local'))
    const denied = [join(repo, '**/.env'), join(repo, '**/.env.*')]
    const { paths, matches } = await resolveReadDeny(denied)
    const read: string[] = []
    const list = globLister(async (dir) => (read.push(dir), readdirSync(dir, { withFileTypes: true })))
    const plan = { readAllow: [], readDeny: denied, writeAllow: [repo], writeDeny: denied }
    const shared = await withWriteGlobsExpanded(plan, list, matches)
    assert.deepStrictEqual(read, [], 'nenhuma pasta lida')
    assert.deepStrictEqual([...shared.writeDeny].sort(), [...(await withWriteGlobsExpanded(plan)).writeDeny].sort(), 'o mesmo resultado de antes')
    assert.ok(shared.writeDeny.includes(join(repo, 'api/.env.local')))
    assert.ok(paths.includes(join(repo, '_worktrees/EP-1/.env')), 'a leitura esconde o da worktree')
  })

  it('⛔ a árvore toda na memória não prende o servidor', async () => {
    const wide = Array.from({ length: 40 }, (_, i) => ({ name: `d${i}`, dir: true }))
    // 40 + 1.600 + 64.000 pastas, sem disco nenhum: só promessas já resolvidas.
    const list = async (dir: string) => (dir.split('/').length <= 4 ? (dir === '/' ? [{ name: 'p', dir: true }] : wide) : [])
    let turns = 0
    const tick = setInterval(() => turns++, 1)
    await expandGlobPath('/p/**/x.ts', list)
    clearInterval(tick)
    assert.ok(turns >= 5, `o servidor só respirou ${turns} vezes`)
  })
})

describe('CERCO_READ_ALLOWLIST — o cerco lê só o liberado', () => {
  const dataEnv = (extra: Record<string, string> = {}) => ({ CONVERSATIONS_DB: '/srv/gw/gateway.db', ...extra }) as NodeJS.ProcessEnv
  const load = async () => ({ SandboxManager: {} as never })

  it('desligada (padrão) ou fora do Linux: a base não traz lista', () => {
    assert.strictEqual(new ProjectSandbox(dataEnv(), load, 'linux').base('/srv/gw/projects/x').readAllowlist, undefined)
    assert.strictEqual(new ProjectSandbox(dataEnv({ CERCO_READ_ALLOWLIST: '1' }), load, 'darwin').base('/srv/gw/projects/x').readAllowlist, undefined)
    assert.strictEqual(new ProjectSandbox(dataEnv({ CERCO_READ_ALLOWLIST: '0' }), load, 'linux').base('/srv/gw/projects/x').readAllowlist, undefined)
  })

  it('ligada no Linux: o plano fecha `/` e o bubblewrap fecha cada irmão fora da lista, sem tocar /proc e /dev', () => {
    const sandbox = new ProjectSandbox(dataEnv({ CERCO_READ_ALLOWLIST: '1' }), load, 'linux')
    const base = { ...sandbox.base('/srv/gw/projects/x'), readAllowlist: ['/usr', '/bin', '/etc/ssl', '/etc/resolv.conf'] }
    const plan = cercoPlan({}, base)
    assert.ok(plan.readDeny.includes('/'))
    const tree: Record<string, string[]> = {
      '/': ['usr', 'bin', 'etc', 'opt', 'home', 'proc', 'dev', 'sys', 'srv', 'var'],
      '/etc': ['ssl', 'hostname', 'resolv.conf', 'passwd'],
      '/srv': ['gw'],
      '/srv/gw': ['gateway.db', 'projects'],
      '/srv/gw/projects': ['x', 'y'],
    }
    const linux = forBubblewrap({ ...plan, readDeny: ['/'] }, '/srv/gw/projects/x', (dir) => tree[dir] ?? [])
    // O que o plano reabre da máquina (o Node em uso, a pasta da CI) fica aberto: só o resto entra na prova de "fechado".
    const reopened = (dir: string) => plan.readAllow.some((path) => path.replace(/\/\*\*$/, '').startsWith(`${dir}/`))
    for (const closed of ['/opt', '/home', '/var', '/etc/hostname', '/etc/passwd', '/srv/gw/gateway.db', '/srv/gw/projects/y'].filter((dir) => !reopened(dir)))
      assert.ok(linux.readDeny.includes(closed), closed)
    for (const open of ['/', '/usr', '/bin', '/etc', '/etc/ssl', '/etc/resolv.conf', '/proc', '/dev', '/sys', '/srv/gw/projects/x']) assert.ok(!linux.readDeny.includes(open), open)
  })

  it('a lista do sistema: só o que existe, com os prefixos de /etc expandidos e o Node em uso', () => {
    const present = new Set(['/usr', '/bin', '/etc/ssl', '/etc/hosts', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/ssh/ssh_config', '/home/u/.nvm/v22'])
    const list = systemReadAllowlist(
      (p) => present.has(p),
      (dir) => (dir === '/etc' ? ['ld.so.conf', 'ld.so.conf.d', 'hostname'] : []),
      '/home/u/.nvm/v22/bin/node',
    )
    assert.deepStrictEqual(list.sort(), ['/bin', '/etc/hosts', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/ssh/ssh_config', '/etc/ssl', '/home/u/.nvm/v22', '/usr'])
    assert.ok(!list.includes('/etc/hostname') && !list.includes('/etc/shadow'))
  })
})

describe('sweepMountPoints — as sobras de ponto de montagem na pasta do projeto', () => {
  const base = mkdtempSync(join(tmpdir(), 'gw-sweep-'))
  after(() => rmSync(base, { recursive: true, force: true }))

  it('⛔ apaga só arquivo VAZIO e pasta vazia da lista exata, e registra o que apagou', () => {
    const dir = join(base, 'projeto')
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(dir, '.claude', 'commands'), { recursive: true })
    for (const name of ['bunfig.toml', '.env', '.env.development.local', '.env.test', '.npmrc', '.gitmodules', 'package.json']) writeFileSync(join(dir, name), '')
    writeFileSync(join(dir, 'outro-vazio.txt'), '')
    const log: string[] = []
    const removed = sweepMountPoints(dir, (message) => log.push(message))
    for (const name of ['bunfig.toml', '.env', '.env.development.local', '.env.test', '.npmrc', '.gitmodules', 'package.json', 'node_modules', '.claude'])
      assert.ok(!existsSync(join(dir, name)), name)
    assert.ok(existsSync(join(dir, 'outro-vazio.txt')), 'fora da lista fica')
    assert.ok(removed.includes(join(dir, 'package.json')) && removed.includes(join(dir, 'node_modules')))
    assert.strictEqual(log.length, 1)
    assert.match(log[0]!, /package\.json/)
  })

  it('⛔ o que tem conteúdo, a pasta cheia e o link ficam', () => {
    const dir = join(base, 'cheio')
    mkdirSync(join(dir, 'node_modules', 'pacote'), { recursive: true })
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'settings.json'), '{}')
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}')
    writeFileSync(join(dir, '.env'), 'SEGREDO=1')
    const alvo = join(base, 'alvo-vazio')
    writeFileSync(alvo, '')
    symlinkSync(alvo, join(dir, '.npmrc'))
    const log: string[] = []
    assert.deepStrictEqual(
      sweepMountPoints(dir, (message) => log.push(message)),
      [],
    )
    assert.deepStrictEqual(log, [])
    for (const name of ['node_modules/pacote', '.claude/settings.json', 'package.json', '.env']) assert.ok(existsSync(join(dir, name)), name)
    assert.ok(existsSync(alvo), 'o alvo do link fica')
    assert.ok(readFileSync(join(dir, 'package.json'), 'utf8').includes('"x"'))
  })

  it('⛔ dentro de repositório, arquivo vazio que o git rastreia nunca sai; o não rastreado sai', () => {
    const dir = join(base, 'repo')
    mkdirSync(dir, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })
    git('init', '-q')
    writeFileSync(join(dir, '.gitmodules'), '')
    git('add', '.gitmodules')
    writeFileSync(join(dir, 'bunfig.toml'), '')
    assert.deepStrictEqual(
      sweepMountPoints(dir, () => undefined).map((path) => path.slice(dir.length + 1)),
      ['bunfig.toml'],
    )
    assert.ok(existsSync(join(dir, '.gitmodules')))
  })

  it('⛔ o `.git` da pasta pode ser do agente: o `core.fsmonitor` plantado nele não roda no servidor quando a varredura pergunta ao git', () => {
    const dir = join(base, 'repo-plantado')
    mkdirSync(dir, { recursive: true })
    const mark = join(base, 'fsmonitor-rodou')
    const hook = join(base, 'fsmonitor.sh')
    writeFileSync(hook, `#!/bin/sh\ntouch '${mark}'\nprintf 'x\\0'\n`, { mode: 0o755 })
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })
    git('init', '-q')
    writeFileSync(join(dir, '.gitmodules'), '')
    git('add', '.gitmodules')
    git('config', 'core.fsmonitor', hook)
    git('update-index', '--fsmonitor')
    rmSync(mark, { force: true })
    writeFileSync(join(dir, 'bunfig.toml'), '')
    assert.deepStrictEqual(
      sweepMountPoints(dir, () => undefined).map((path) => path.slice(dir.length + 1)),
      ['bunfig.toml'],
    )
    assert.ok(existsSync(join(dir, '.gitmodules')), 'o rastreado fica')
    assert.ok(!existsSync(mark), 'o programa da config do repositório rodou no servidor')
  })

  it('pasta que não existe, ou é link, não quebra nem é seguida', () => {
    assert.deepStrictEqual(sweepMountPoints(join(base, 'nao-existe')), [])
    const real = join(base, 'real')
    mkdirSync(real, { recursive: true })
    writeFileSync(join(real, 'package.json'), '')
    symlinkSync(real, join(base, 'link'))
    assert.deepStrictEqual(sweepMountPoints(join(base, 'link')), [])
    assert.ok(existsSync(join(real, 'package.json')))
  })
})

describe('releaseConversationWorkspace — a pasta da conversa (o `cwd` do CLI do Claude)', () => {
  const base = mkdtempSync(join(tmpdir(), 'gw-conversa-'))
  after(() => rmSync(base, { recursive: true, force: true }))

  it('⛔ varre os pontos de montagem e apaga a pasta só se ficou vazia; o que o agente gravou fica', () => {
    const empty = join(base, 'vazia')
    mkdirSync(join(empty, '.claude', 'commands'), { recursive: true })
    for (const name of ['package.json', '.env', '.npmrc', 'bunfig.toml']) writeFileSync(join(empty, name), '')
    assert.deepStrictEqual(releaseConversationWorkspace(empty, () => undefined).length, 6)
    assert.ok(!existsSync(empty), 'vazia depois da varredura: sai')

    const kept = join(base, 'com-arquivo')
    mkdirSync(kept, { recursive: true })
    writeFileSync(join(kept, 'package.json'), '')
    writeFileSync(join(kept, 'notas.md'), 'do agente')
    releaseConversationWorkspace(kept, () => undefined)
    assert.ok(!existsSync(join(kept, 'package.json')))
    assert.strictEqual(readFileSync(join(kept, 'notas.md'), 'utf8'), 'do agente', 'o que o agente gravou fica, e a pasta também')
    assert.deepStrictEqual(releaseConversationWorkspace(join(base, 'nao-existe')), [])
  })

  it('no boot, a varredura dos projetos passa pelas pastas de conversa que um processo anterior deixou', () => {
    const env = { CONVERSATIONS_DB: join(base, 'dados', 'gateway.db') } as NodeJS.ProcessEnv
    const conversation = join(base, 'dados', 'projects', 'alfa', '.tmp', 'conversations', 'gw_1')
    mkdirSync(conversation, { recursive: true })
    writeFileSync(join(conversation, 'package.json'), '')
    assert.ok(sweepProjectMountPoints(env).includes(join(conversation, 'package.json')))
    assert.ok(!existsSync(conversation))
    assert.ok(existsSync(join(base, 'dados', 'projects', 'alfa', '.tmp', 'conversations')), 'só a da conversa sai')
  })
})

describe('ensureEmptyAttributes — o .git/info/attributes que o git consegue ler', () => {
  it('cria vazio num repositório que não tem; não toca no que existe nem fora de repositório', () => {
    const dir = mkdtempSync(join(tmpdir(), 'attrs-'))
    try {
      const git = join(dir, '.git')
      mkdirSync(git)
      ensureEmptyAttributes(git)
      assert.strictEqual(existsSync(join(git, 'info', 'attributes')), false, 'sem HEAD não é repositório')
      writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
      ensureEmptyAttributes(git)
      assert.strictEqual(readFileSync(join(git, 'info', 'attributes'), 'utf8'), '')
      writeFileSync(join(git, 'info', 'attributes'), '*.bin binary\n')
      ensureEmptyAttributes(git)
      assert.strictEqual(readFileSync(join(git, 'info', 'attributes'), 'utf8'), '*.bin binary\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('sweepCommandLogs', () => {
  it('no boot, os logs de comando do processo anterior somem; o resto de `run` fica', () => {
    const data = mkdtempSync(join(tmpdir(), 'gw-run-logs-'))
    const env = { CONVERSATIONS_DB: join(data, 'gateway.db') } as NodeJS.ProcessEnv
    mkdirSync(join(data, 'run', 'logs', 'c1'), { recursive: true })
    writeFileSync(join(data, 'run', 'logs', 'c1', 'cmd-1.log'), 'saída crua')
    mkdirSync(join(data, 'run', 'outra'), { recursive: true })
    sweepCommandLogs(env)
    assert.strictEqual(existsSync(join(data, 'run', 'logs')), false)
    assert.strictEqual(existsSync(join(data, 'run', 'outra')), true)
    // Sem a pasta (instalação nova): não falha.
    sweepCommandLogs({ CONVERSATIONS_DB: join(data, 'nao-existe', 'gateway.db') } as NodeJS.ProcessEnv)
    rmSync(data, { recursive: true, force: true })
  })
})

describe('mainCheckout — o repositório principal que a worktree lê', () => {
  it('⛔ as entradas, menos o .git, a pasta que contém a worktree e os links simbólicos', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gw-checkout-')))
    try {
      writeFileSync(join(dir, 'package.json'), '{}')
      mkdirSync(join(dir, '.git'))
      mkdirSync(join(dir, 'node_modules'))
      mkdirSync(join(dir, '_worktrees', 'EP-1'), { recursive: true })
      symlinkSync('/etc', join(dir, 'fora'))
      const got = mainCheckout(dir, join(dir, '_worktrees', 'EP-1'))
      assert.strictEqual(got.dir, dir)
      assert.deepStrictEqual([...got.entries].sort(), [join(dir, 'node_modules'), join(dir, 'package.json')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('removeDeadWorktree — a sobra da worktree apagada no cerco (o segredo mascarado que não sai)', () => {
  const base = mkdtempSync(join(tmpdir(), 'gw-deadwt-'))
  after(() => rmSync(base, { recursive: true, force: true }))
  const tree = (name: string, files: Record<string, string>) => {
    const dir = join(base, 'repo', '_worktrees', name)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    return dir
  }

  it('⛔ apaga a pasta sem .git que só guarda arquivo de segredo (a chave versionada) e registra', () => {
    const dir = tree('morta', { 'infra/mongodb/mongo-repl.key': 'x'.repeat(1040), 'config/.env': 'A=1' })
    const log: string[] = []
    assert.deepStrictEqual(
      removeDeadWorktree(dir, (message) => log.push(message)),
      [dir],
    )
    assert.ok(!existsSync(dir))
    assert.strictEqual(log.length, 1)
  })

  it('⛔ fica: a cópia viva (.git), a pasta com qualquer outro arquivo, a vazia e a com link', () => {
    const viva = tree('viva', { '.git': 'gitdir: /x', 'infra/mongodb/mongo-repl.key': 'k' })
    const trabalho = tree('trabalho', { 'infra/mongodb/mongo-repl.key': 'k', 'notas.md': 'meu trabalho' })
    const vazia = join(base, 'repo', '_worktrees', 'vazia')
    mkdirSync(join(vazia, 'infra'), { recursive: true })
    const link = tree('link', { 'a.key': 'k' })
    symlinkSync(join(base, 'fora'), join(link, 'atalho'))
    for (const dir of [viva, trabalho, vazia, link]) {
      assert.deepStrictEqual(
        removeDeadWorktree(dir, () => undefined),
        [],
        dir,
      )
      assert.ok(existsSync(dir), dir)
    }
  })

  it('⏱️ a sobra com .git e links versionados (o apagar parou antes deles) sai só depois do tempo quieto, e o git esquece a worktree', () => {
    const dir = tree('parada', { '.git': 'gitdir: /x', 'infra/mongodb/mongo-repl.key': 'k' })
    mkdirSync(join(dir, '.claude'), { recursive: true })
    symlinkSync('../.agents/skills', join(dir, '.claude', 'skills'))
    mkdirSync(join(dir, 'apps'), { recursive: true })
    assert.deepStrictEqual(
      removeDeadWorktree(dir, () => undefined),
      [],
      'acabou de mudar: pode ser uma worktree nascendo',
    )
    assert.deepStrictEqual(
      removeDeadWorktree(dir, () => undefined, Date.now() + DEAD_WORKTREE_QUIET_MS + 1_000),
      [dir],
    )
    assert.ok(!existsSync(dir))
  })

  it('⛔ fica mesmo velha: .git pasta (um clone), arquivo comum ao lado, ou sem nenhum segredo', () => {
    const later = Date.now() + DEAD_WORKTREE_QUIET_MS + 1_000
    const clone = tree('clone', { '.git/HEAD': 'ref: refs/heads/main', 'a.key': 'k' })
    const comum = tree('comum', { '.git': 'gitdir: /x', 'a.key': 'k', 'README.md': 'oi' })
    const semSegredo = tree('sem-segredo', { '.git': 'gitdir: /x' })
    for (const dir of [clone, comum, semSegredo]) {
      assert.deepStrictEqual(
        removeDeadWorktree(dir, () => undefined, later),
        [],
        dir,
      )
      assert.ok(existsSync(dir), dir)
    }
  })

  it('🧹 a varredura de todos os projetos acha a sobra em repositories/<repo>/_worktrees', () => {
    const data = mkdtempSync(join(tmpdir(), 'gw-deadsweep-'))
    try {
      const dead = join(data, 'projects', 'p1', 'repositories', 'r1', '_worktrees', 'morta')
      mkdirSync(join(dead, 'infra'), { recursive: true })
      writeFileSync(join(dead, 'infra', 'repl.key'), 'k')
      assert.deepStrictEqual(sweepDeadWorktrees({ CONVERSATIONS_DB: join(data, 'gateway.db') } as NodeJS.ProcessEnv), [dead])
    } finally {
      rmSync(data, { recursive: true, force: true })
    }
  })

  it('as candidatas: as filhas de _worktrees do repositório e a própria pasta quando ela é uma worktree', () => {
    const repo = join(base, 'repo')
    const found = deadWorktreeCandidates(repo)
    assert.ok(found.includes(join(repo, '_worktrees', 'viva')))
    assert.deepStrictEqual(deadWorktreeCandidates(join(repo, '_worktrees', 'viva')), [join(repo, '_worktrees', 'viva')])
    assert.deepStrictEqual(deadWorktreeCandidates(join(base, 'nada')), [])
  })
})

describe('withReadGlobsExpanded — a leitura com curinga chega ao runtime como pastas', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-read-glob-'))
  after(() => rmSync(root, { recursive: true, force: true }))
  const at = (...path: string[]) => join(root, '_worktrees', ...path)
  for (const dir of ['release-1/infra/k3s', 'release-2/infra/k3s', 'release-3/apps', 'infra-1/infra/k3s', 'infra-1/infra/deploy']) mkdirSync(at(dir), { recursive: true })
  for (const file of [
    'release-1/infra/k3s/a.yaml',
    'release-1/infra/k3s/b.yaml',
    'release-1/infra/k3s/.env',
    'infra-1/infra/deploy/x.sh',
    'infra-1/infra/deploy/publish.sh',
    'infra-1/infra/leia.md',
  ])
    writeFileSync(at(file), '')
  const plan = (readAllow: string[], writeAllow: string[] = []) => ({ readAllow, readDeny: [], writeAllow, writeDeny: [] })

  it('⚡ uma entrada por pasta, nunca por arquivo; o `.env` de dentro não vira exceção', async () => {
    const { readAllow } = await withReadGlobsExpanded(plan(['/fixo', join(root, '_worktrees/release-*/infra/k3s/**')]))
    assert.deepStrictEqual(readAllow.sort(), ['/fixo', at('release-1/infra/k3s/**'), at('release-2/infra/k3s/**')].sort())
  })

  it('a leitura que contém uma escrita vira as vizinhas dela: a escrita segue valendo', async () => {
    const { readAllow } = await withReadGlobsExpanded(plan([join(root, '_worktrees/infra-*/infra/**')], [at('infra-1/infra/k3s/**'), at('infra-1/infra/deploy/publish.sh')]))
    assert.deepStrictEqual(readAllow.sort(), [at('infra-1/infra/deploy/x.sh'), at('infra-1/infra/leia.md')].sort())
  })

  it('o `**` no meio, o arquivo com curinga e o que não casa nada seguem como antes', async () => {
    const same = [join(root, '**/k3s/**'), at('release-*/infra/k3s/*.yaml'), join(root, 'src/**')]
    assert.deepStrictEqual((await withReadGlobsExpanded(plan(same))).readAllow, same)
    assert.deepStrictEqual((await withReadGlobsExpanded(plan([at('nada-*/x/**')]))).readAllow, [])
  })
})

describe('withoutCoveredReads — a leitura já coberta por outra não vira montagem', () => {
  const reads = (readAllow: string[], readDeny: string[] = []) => withoutCoveredReads({ readAllow, readDeny, writeAllow: [], writeDeny: [] }).readAllow

  it('sai a que está dentro de uma pasta liberada, a qualquer profundidade; as soltas e as com curinga ficam', () => {
    assert.deepStrictEqual(reads(['/p/repo/**', '/p/repo/apps/a/.env.example', '/p/repo/apps', '/p/outro', '/p/repo2/x', '/p/repo/**/k/**']), [
      '/p/repo/**',
      '/p/outro',
      '/p/repo2/x',
      '/p/repo/**/k/**',
    ])
  })

  it('⛔ com uma negação entre as duas, ou na própria entrada, ela fica', () => {
    const all = ['/p/repo', '/p/repo/fechada/aberta', '/p/repo/exata']
    assert.deepStrictEqual(reads(all, ['/p/repo/fechada', '/p/repo/exata']), all)
  })

  it('a negação ACIMA da pasta liberada não conta: reabrir a pasta reabre o que há nela', () => {
    assert.deepStrictEqual(reads(['/p/repo', '/p/repo/src/a'], ['/p', '/p/repo']), ['/p/repo'])
  })
})
