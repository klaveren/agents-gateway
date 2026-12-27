import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { decide, IPermissionRule } from '@domain/Permission.Policy'
import { IPermissionChecker } from '@application/Permissions.Service'
import { IProjectSandbox } from '@infra/sandbox/Project.Sandbox'
import { BackgroundProcesses, clipOutput, descendantsOf, killGroup, PIPE_GRACE_MS, startCommand } from './Background.Processes'
import { SecretBox } from '@infra/secrets/Aes.SecretBox'
import { SecretMasker } from '@infra/secrets/Secret.Masker'
import { randomBytes } from 'node:crypto'
import { makeLocalTools } from './Local.Tools'

const root = mkdtempSync(join(tmpdir(), 'gw-bg-'))
after(() => rmSync(root, { recursive: true, force: true }))
const alive = (marker: string) => {
  try {
    return execFileSync('pgrep', ['-f', marker]).toString().trim().length > 0
  } catch {
    return false
  }
}
/** Espera a condição valer (até 10 s): um prazo fixo curto falhava com a suíte inteira rodando em paralelo. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('Background.Processes (o terminal longo)', () => {
  it('a saída longa mostra o começo e o FIM (onde está o erro), e diz onde ler o resto', () => {
    const output = `${'a'.repeat(1000)}MEIO${'b'.repeat(1000)}ERRO NO FIM`
    const clipped = clipOutput(output, 500, 'bash_logs id x')
    assert.ok(clipped.startsWith('a'.repeat(100)))
    assert.ok(clipped.endsWith('ERRO NO FIM'))
    assert.match(clipped, /caracteres omitidos; bash_logs id x/)
    assert.ok(!clipped.includes('MEIO'))
  })

  it('⛔ o neto que sai do grupo e segura a saída aberta não prende a resposta: saiu o comando, ela vem com o que chegou', async () => {
    // `setpgrp`: o neto vai para outro grupo (o tempo esgotado não o alcança) e herda o stdout — o `close` nunca vinha.
    const marker = `sleep 79${process.pid % 10}`
    const started = Date.now()
    const result = await startCommand(`perl -e 'setpgrp(0,0); exec "${marker}"' & echo pronto`, {
      cwd: root,
      env: { PATH: process.env.PATH! },
      shell: '/bin/bash',
      timeoutMs: 60_000,
    }).done
    try {
      assert.ok(Date.now() - started < PIPE_GRACE_MS + 3000, `levou ${Date.now() - started} ms`)
      assert.strictEqual(result.code, 0)
      assert.match(result.output, /pronto/)
    } finally {
      try {
        execFileSync('pkill', ['-f', marker], { stdio: 'ignore' })
      } catch {
        // já saiu
      }
    }
  })

  it('⛔ tempo estourado mata o GRUPO: o neto (um sleep) não sobra', async () => {
    const marker = `sleep 77${process.pid % 10}`
    const result = await startCommand(`(${marker}) & echo comecou; wait`, { cwd: root, env: { PATH: process.env.PATH! }, shell: '/bin/bash', timeoutMs: 400 }).done
    assert.strictEqual(result.timedOut, true)
    assert.match(result.output, /comecou/)
    await until(() => !alive(marker))
    assert.strictEqual(alive(marker), false)
  })

  it('⛔ parar mata também o neto que abriu GRUPO PRÓPRIO (detached/setsid), como o validate-all do pnpm validate', async () => {
    const marker = `sleep 78${process.pid % 10}`
    // O pai (node) segue vivo segurando o neto, que roda em sessão própria: fora do grupo do shell.
    const spawner = `require('child_process').spawn('/bin/sh', ['-c', '${marker}'], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)`
    const started = startCommand(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(spawner)}`, {
      cwd: root,
      env: { PATH: process.env.PATH! },
      shell: '/bin/bash',
      timeoutMs: 60_000,
    })
    // O `sleep` de verdade, não o `sh -c` que ainda vai criá-lo (`^`: o começo da linha de comando).
    await until(() => alive(`^${marker}`))
    assert.strictEqual(alive(`^${marker}`), true)
    killGroup(started.pid)
    await started.done
    await until(() => !alive(marker))
    assert.strictEqual(alive(marker), false)
  })

  it('a árvore: só descendentes do pid, sem ciclo e sem os de fora', () => {
    const table = new Map([
      [10, 1],
      [11, 10],
      [12, 11],
      [20, 1],
      [21, 20],
      [1, 1],
    ])
    assert.deepStrictEqual(descendantsOf([10], table).sort(), [11, 12])
    assert.deepStrictEqual(descendantsOf([99], table), [])
  })

  it('a saída inteira vai para o log, na ordem, stdout e stderr juntos', async () => {
    const logFile = join(root, 'logs', 'x.log')
    const result = await startCommand('echo um; echo dois >&2; echo tres', { cwd: root, env: { PATH: process.env.PATH! }, shell: '/bin/bash', timeoutMs: 5000, logFile }).done
    assert.deepStrictEqual([result.code, result.timedOut], [0, false])
    assert.strictEqual(readFileSync(logFile, 'utf8'), 'um\ndois\ntres\n')
  })
})

describe('Background.Processes — os limites e a limpeza (M12)', () => {
  it('⛔ o log tem teto de bytes: passou, o aviso fecha o arquivo; a saída em memória segue inteira', async () => {
    const before = process.env.BASH_LOG_MAX_BYTES
    process.env.BASH_LOG_MAX_BYTES = '1000'
    try {
      const logFile = join(root, 'cap', 'x.log')
      const result = await startCommand("head -c 5000 /dev/zero | tr '\\0' x", { cwd: root, env: { PATH: process.env.PATH! }, shell: '/bin/bash', timeoutMs: 5000, logFile }).done
      assert.strictEqual(result.output.length, 5000)
      const log = readFileSync(logFile, 'utf8')
      assert.ok(statSync(logFile).size < 1300, String(statSync(logFile).size))
      assert.match(log, /log cut at 1000 bytes/)
    } finally {
      if (before === undefined) delete process.env.BASH_LOG_MAX_BYTES
      else process.env.BASH_LOG_MAX_BYTES = before
    }
  })

  it('podar apaga o arquivo do log, e a conversa apagada leva os logs dela', () => {
    const processes = new BackgroundProcesses()
    mkdirSync(join(root, 'prune'), { recursive: true })
    const entry = (id: string, sessionId = 's') => {
      const logFile = join(root, 'prune', `${id}.log`)
      writeFileSync(logFile, 'x')
      processes.remember({ id, sessionId, name: id, command: id, startedAt: new Date(), code: 0, timedOut: false, logFile })
      return logFile
    }
    const first = entry('primeiro')
    for (let index = 0; index < 500; index++) entry(`n${index}`)
    assert.strictEqual(existsSync(first), false, 'o mais antigo saiu da memória e do disco')
    const mine = entry('meu', 'conversa-apagada')
    processes.stopSession('conversa-apagada')
    assert.strictEqual(existsSync(mine), false)
  })

  it('⛔ teto GLOBAL de processos em segundo plano, somadas as conversas', async () => {
    const before = process.env.BACKGROUND_MAX_PROCESSES
    process.env.BACKGROUND_MAX_PROCESSES = '2'
    const rules: IPermissionRule[] = [{ category: 'terminal', pattern: '*', decision: 'allow' }]
    const checker: IPermissionChecker = { check: (_asker, subject) => decide(subject, { agent: rules }), layers: () => ({ agent: rules, system: [] }) }
    const sandbox: IProjectSandbox = { status: async () => ({ available: true, mechanism: 'seatbelt' }), wrap: async (command) => command, wrapWith: async (command) => command }
    const processes = new BackgroundProcesses()
    try {
      const start = makeLocalTools({ policy: { timeoutMs: 2000, maxOutputChars: 300, cwd: root }, sandbox, permissions: checker, processes }).find(
        (tool) => tool.name === 'bash_start',
      )!
      assert.strictEqual((await start.execute({ command: 'sleep 30' }, { sessionId: 'a', agentId: 'dev' })).status, 'success')
      assert.strictEqual((await start.execute({ command: 'sleep 30' }, { sessionId: 'b', agentId: 'dev' })).status, 'success')
      assert.match((await start.execute({ command: 'sleep 30' }, { sessionId: 'c', agentId: 'dev' })).result, /already has 2 background processes/)
      // ⛔ Chamadas JUNTAS: a vaga é guardada antes da preparação, então o teto vale também para elas.
      for (const sessionId of ['a', 'b']) processes.stopSession(sessionId)
      const together = await Promise.all(['d', 'e', 'f', 'g'].map((sessionId) => start.execute({ command: 'sleep 30' }, { sessionId, agentId: 'dev' })))
      assert.strictEqual(together.filter((result) => result.status === 'success').length, 2)
      assert.strictEqual(processes.runningTotal(), 2)
      // A vaga de quem foi recusado na preparação volta.
      for (const sessionId of ['d', 'e', 'f', 'g']) processes.stopSession(sessionId)
      const slot = processes.reserve('h')
      assert.strictEqual(typeof slot, 'function')
      assert.strictEqual(typeof processes.reserve('i'), 'function')
      assert.strictEqual(processes.reserve('j'), 'total')
      ;(slot as () => void)()
      assert.strictEqual(typeof processes.reserve('j'), 'function')
    } finally {
      processes.stopAll()
      if (before === undefined) delete process.env.BACKGROUND_MAX_PROCESSES
      else process.env.BACKGROUND_MAX_PROCESSES = before
    }
  })
})

describe('o terminal com o executor novo (spawn)', () => {
  const rules: IPermissionRule[] = [{ category: 'terminal', pattern: '*', decision: 'allow' }]
  const checker: IPermissionChecker = { check: (_asker, subject) => decide(subject, { agent: rules }), layers: () => ({ agent: rules, system: [] }) }
  // Sem cerco de verdade: a linha sai como veio (o cerco tem os testes dele).
  const sandbox: IProjectSandbox = { status: async () => ({ available: true, mechanism: 'seatbelt' }), wrap: async (command) => command, wrapWith: async (command) => command }
  const processes = new BackgroundProcesses()
  after(() => processes.stopAll())
  const tools = (agentTerminal?: { timeoutSeconds?: number; maxOutputChars?: number }) =>
    makeLocalTools({ policy: { timeoutMs: 2000, maxOutputChars: 300, cwd: root }, sandbox, permissions: checker, processes, agentTerminal: () => agentTerminal })
  const find = (list: ReturnType<typeof makeLocalTools>, name: string) => list.find((tool) => tool.name === name)!
  const context = { sessionId: 's1', agentId: 'dev' }

  it('saída longa: o fim aparece e o log inteiro é lido com bash_logs', async () => {
    const list = tools()
    const outcome = await find(list, 'run_bash').execute({ command: 'for i in $(seq 1 400); do echo linha-$i; done; echo FALHOU-NO-FIM' }, context)
    assert.match(outcome.result, /FALHOU-NO-FIM\n?$/)
    const id = /bash_logs id (\w+)/.exec(outcome.result)?.[1]
    assert.ok(id)
    const logs = await find(list, 'bash_logs').execute({ id, grep: 'linha-7' }, context)
    assert.match(logs.result, /linha-7\n/)
    assert.match((await find(list, 'bash_logs').execute({ id }, { sessionId: 'outra' })).result, /No process with id/)
  })

  it('⛔ o log e a chave SSH do comando ficam na pasta do SERVIDOR (por conversa e por comando), nunca no .home/.cache que os agentes dividem; a chave sai no fim', async () => {
    const run = join(root, 'run')
    const own: IProjectSandbox = { ...sandbox, runDir: () => run }
    const list = makeLocalTools({
      policy: { timeoutMs: 5000, maxOutputChars: 1500, cwd: root },
      sandbox: own,
      permissions: checker,
      processes,
      accounts: { commandEnv: async () => ({ env: {}, ssh: [{ id: 'srv', privateKey: 'CHAVE-PRIVADA', hostPatterns: [], knownHosts: 'h ssh-ed25519 AAAA' }], problems: [] }) },
    })
    const ctx = { sessionId: 'conv/1', agentId: 'dev', conversationProjectId: 'p1' }
    const out = await find(list, 'run_bash').execute({ command: 'd=$(printenv PATH | cut -d: -f1); echo "$d"; ls "$d/.."; for i in $(seq 1 400); do echo linha-$i; done' }, ctx)
    const kit = String(/^(\S+)\/bin$/m.exec(out.result)?.[1])
    assert.ok(kit.startsWith(join(run, 'commands')), kit)
    assert.ok(!kit.includes('.home') && !kit.includes('.accounts'))
    assert.match(out.result, /ident-0/)
    assert.strictEqual(existsSync(kit), false, 'a pasta do comando sai no fim')
    const id = /bash_logs id (\w+)/.exec(out.result)?.[1]
    assert.ok(id)
    assert.ok(existsSync(join(run, 'logs', 'conv_1', `${id}.log`)), 'o log por conversa, fora do projeto')
    assert.strictEqual(existsSync(join(root, '.cache', 'logs')), false)
  })

  it('o tempo do agente vale, e o modelo pode pedir mais só até ele', async () => {
    assert.match((await find(tools(), 'run_bash').execute({ command: 'sleep 3; echo fim' }, context)).result, /Timed out \(2s\)/)
    assert.match((await find(tools({ timeoutSeconds: 5 }), 'run_bash').execute({ command: 'sleep 3; echo fim' }, context)).result, /fim/)
    assert.match((await find(tools({ timeoutSeconds: 5 }), 'run_bash').execute({ command: 'sleep 3; echo fim', timeoutSeconds: 1 }, context)).result, /Timed out \(1s\)/)
  })

  it('segundo plano: inicia, lê o log, para; teto por conversa; código de saída diferente de 0 é erro', async () => {
    const list = tools()
    const started = await find(list, 'bash_start').execute({ command: 'while true; do echo vivo; sleep 0.1; done', name: 'watch' }, context)
    const id = String(/id (\w+)/.exec(started.result)?.[1])
    const read = async () => (await find(list, 'bash_logs').execute({ id, tail: 2 }, context)).result
    let logs = await read()
    for (const deadline = Date.now() + 10_000; !/vivo/.test(logs) && Date.now() < deadline; logs = await read()) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.match(logs, /running[\s\S]*vivo/)
    assert.match((await find(list, 'bash_list').execute({}, context)).result, new RegExp(`${id} · background · running`))
    assert.match((await find(list, 'bash_stop').execute({ id }, context)).result, /stopped/)
    for (let index = 0; index < 5; index++) await find(list, 'bash_start').execute({ command: 'sleep 30' }, context)
    assert.match((await find(list, 'bash_start').execute({ command: 'sleep 30' }, context)).result, /already 5 background processes/)
    assert.strictEqual((await find(list, 'run_bash').execute({ command: 'exit 3' }, context)).status, 'error')
  })

  it('bash_logs com waitSeconds volta assim que o processo acaba, com a saída e o código; no prazo, volta ainda rodando', async () => {
    const list = tools()
    const waiting = { sessionId: 'espera', agentId: 'dev' }
    const start = async (command: string) => String(/id (\w+)/.exec((await find(list, 'bash_start').execute({ command }, waiting)).result)?.[1])
    const id = await start('sleep 0.5; echo PRONTO; exit 3')
    const began = Date.now()
    const ended = (await find(list, 'bash_logs').execute({ id, waitSeconds: 60 }, waiting)).result
    assert.match(ended, /exited \(code 3\)[\s\S]*PRONTO/)
    assert.ok(Date.now() - began < 20_000, 'não esperou o prazo inteiro')
    const slow = await start('sleep 30')
    assert.match((await find(list, 'bash_logs').execute({ id: slow, waitSeconds: 0.2 }, waiting)).result, /running/)
    processes.stopSession('espera')
  })

  it('⛔ máscara: a variável da conta sai mascarada, o kubectl que despeja Secret não roda, o literal gera aviso', async () => {
    const masker = new SecretMasker(new SecretBox(randomBytes(32)), ':memory:', () => [{ value: 'chave-do-provider-XYZ1', label: 'chave openai' }])
    const list = makeLocalTools({
      policy: { timeoutMs: 5000, maxOutputChars: 2000, cwd: root },
      sandbox,
      permissions: {
        check: (_asker, subject) => decide(subject, { agent: [...rules, { category: 'account', pattern: 'gitlab', decision: 'allow' }] }),
        layers: () => ({ agent: rules, system: [] }),
      },
      processes,
      mask: masker,
      accounts: { commandEnv: async () => ({ env: { GITLAB_TOKEN: 'glpat-valor-da-conta-1234' }, problems: [] }) },
    })
    const ctx = { sessionId: 'mask-1', agentId: 'dev', conversationProjectId: 'p1' }
    const out = await find(list, 'run_bash').execute({ command: 'printenv GITLAB_TOKEN; echo DB_PASSWORD=Zx81kLmnQ2pRt5vWy7' }, ctx)
    assert.match(out.result, /\[MASKED: ACCOUNT.GITLAB_TOKEN\]\nDB_PASSWORD=\[MASKED: FIELD.DB_PASSWORD\]/)
    assert.ok(!out.result.includes('glpat-valor'))
    assert.match((await find(list, 'run_bash').execute({ command: 'kubectl get secret app -o json' }, ctx)).result, /describe secret/)
    const literal = await find(list, 'run_bash').execute({ command: 'echo chave-do-provider-XYZ1' }, ctx)
    assert.match(literal.result, /secret written out literally \(chave openai\)[\s\S]*\[MASKED: chave openai\]/)
  })
})
