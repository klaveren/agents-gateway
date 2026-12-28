import assert from 'node:assert'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathGlobMatches, sparedTemplate } from '@domain/Permission.Policy'
import {
  drainConcurrently,
  expandReadDenyGlobs,
  forgetReadDenyScans,
  READ_DENY_SCAN_MAX_TTL_MS,
  READ_DENY_SCAN_TTL_MS,
  READ_DENY_WALK_LIMIT,
  resolveReadDeny,
  scanLifetime,
} from './ReadDeny.Globs'

/** Uma worktree de mentira: segredos na raiz, num app, num pacote (`node_modules`) e atrás de um link. */
function tree(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'deny-globs-')))
  const file = (path: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), 'x')
  }
  file('.env')
  file('apps/a/.env')
  file('apps/a/.env.local')
  file('apps/a/src/main.ts')
  file('node_modules/pkg/.env')
  file('node_modules/.pnpm/dep@1/node_modules/dep/.env')
  file('.credentials/token')
  file('infra/ssl/server.pem')
  file('.git/config')
  symlinkSync(join(root, 'apps', 'a'), join(root, 'linked'))
  return root
}

describe('expandReadDenyGlobs (as negações de leitura com curinga, expandidas pelo gateway)', () => {
  it('⚡ o padrão vira os caminhos que existem e casam, onde moram; node_modules e .git não são atravessados', async () => {
    const root = tree()
    const out = await expandReadDenyGlobs([`${root}/**/.env`, `${root}/**/.env.*`, `${root}/**/*.pem`])
    assert.deepStrictEqual(out.sort(), [join(root, '.env'), join(root, 'apps/a/.env'), join(root, 'apps/a/.env.local'), join(root, 'infra/ssl/server.pem')].sort())
    assert.ok(!out.some((path) => path.includes('node_modules')))
    assert.ok(!out.some((path) => path.includes('*')))
  })

  it('⚖️ o modelo (`.env.example`, `.env.sample`…) fica fora da montagem: o terminal o lê e o `git pull` o grava', async () => {
    const root = tree()
    for (const name of ['.env.example', 'apps/a/.env.sample', 'apps/a/.env.production']) writeFileSync(join(root, name), 'x')
    const out = await expandReadDenyGlobs([`${root}/**/.env.*`])
    assert.ok(!out.includes(join(root, '.env.example')) && !out.includes(join(root, 'apps/a/.env.sample')))
    assert.ok(out.includes(join(root, 'apps/a/.env.production')) && out.includes(join(root, 'apps/a/.env.local')), 'o segredo segue fechado')
    // Um padrão sem exceção (o agente que nega `*.example`) não poupa nada.
    assert.ok((await expandReadDenyGlobs([`${root}/**/*.example`])).includes(join(root, '.env.example')))
  })

  it('o que casa atrás de um link sai pelo caminho REAL (a montagem esconde o arquivo dos dois caminhos)', async () => {
    const root = tree()
    const out = await expandReadDenyGlobs([`${root}/linked/.env`, `${root}/linked/*.local`])
    // O primeiro é literal (segue para o runtime); o segundo é expandido para onde o arquivo mora.
    assert.deepStrictEqual(out, [`${root}/linked/.env`, join(root, 'apps/a/.env.local')])
  })

  it('`x/**` vale também para a pasta x; `<pasta>/**` sem outro curinga é a própria pasta', async () => {
    const root = tree()
    assert.deepStrictEqual(await expandReadDenyGlobs([`${root}/**/.credentials/**`]), [join(root, '.credentials')])
    assert.deepStrictEqual(await expandReadDenyGlobs([`${root}/apps/**`]), [join(root, 'apps')])
  })

  it('⛔ nenhum curinga segue para o runtime: o padrão que a expansão não resolve recusa o comando, com o motivo', async () => {
    const root = tree()
    const refused = { name: 'ReadDenyUnresolved' }
    for (const pattern of [`${root}/node_modules/**/.env`, `${root}/**/{a,b}.env`, '/**/.env']) await assert.rejects(expandReadDenyGlobs([pattern]), refused, pattern)
    await assert.rejects(expandReadDenyGlobs([`${root}/**/.env`], undefined, { walk: 3 }), refused)
    await assert.rejects(expandReadDenyGlobs([`${root}/**/.env`], undefined, { matches: 1 }), refused)
    // Em todo resultado que sai, nada tem curinga.
    const out = await expandReadDenyGlobs([`${root}/**/.env`, `${root}/**/.env.*`, `${root}/**/.credentials/**`, `${root}/literal`])
    assert.ok(
      out.every((path) => !/[*?]/.test(path)),
      out.join(', '),
    )
  })

  it('⛔ a pasta que não se lista no meio da árvore é negada inteira, sem devolver o padrão ao runtime (que varria tudo)', async () => {
    const root = tree()
    const fs = {
      read: async (dir: string) => {
        if (dir.endsWith('/apps')) throw new Error('EACCES')
        const { readdir } = await import('node:fs/promises')
        return readdir(dir, { withFileTypes: true })
      },
      stat: async (path: string) => (await import('node:fs/promises')).stat(path),
      realpath: async (path: string) => (await import('node:fs/promises')).realpath(path),
    }
    const out = await expandReadDenyGlobs([`${root}/**/.env`], fs)
    assert.ok(out.includes(join(root, 'apps')), 'a pasta que não se lista fica negada')
    assert.ok(!out.some((path) => path.includes('*')), 'nenhum padrão sobra para o runtime varrer')
  })

  it('a pasta que some no meio da varredura não esconde nada nem devolve o padrão ao runtime', async () => {
    const root = tree()
    const { readdir, stat, realpath } = await import('node:fs/promises')
    const fs = {
      read: async (dir: string) => {
        if (dir.endsWith('/apps')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return readdir(dir, { withFileTypes: true })
      },
      stat: (path: string) => stat(path),
      realpath: (path: string) => realpath(path),
    }
    const out = await expandReadDenyGlobs([`${root}/**/.env`], fs)
    assert.ok(!out.includes(join(root, 'apps')))
    assert.ok(!out.some((path) => path.includes('*')))
  })

  it('os literais seguem como vieram; uma varredura por base serve a todos os padrões dela', async () => {
    const root = tree()
    let listed = 0
    const { readdir, stat, realpath } = await import('node:fs/promises')
    const fs = { read: (dir: string) => ((listed += 1), readdir(dir, { withFileTypes: true })), stat: (p: string) => stat(p), realpath: (p: string) => realpath(p) }
    const out = await expandReadDenyGlobs(['/', `${root}/**/.env`, `${root}/**/*.pem`, `${root}/**/.env.*`], fs)
    assert.strictEqual(out[0], '/')
    assert.ok(out.includes(join(root, 'infra/ssl/server.pem')))
    assert.ok(out.includes(join(root, 'apps/a/.env.local')))
    // A árvore (sem node_modules e .git) tem 8 pastas: os três padrões da mesma base dividem uma varredura só.
    assert.ok(listed <= 8, `listou ${listed} pastas`)
  })

  it('⚡ lê em paralelo, até o teto: a varredura não espera uma volta do loop por pasta', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'deny-wide-')))
    for (let i = 0; i < 40; i += 1) mkdirSync(join(root, `p${i}`, 'src'), { recursive: true })
    writeFileSync(join(root, 'p7', 'src', '.env'), 'x')
    let inFlight = 0
    let peak = 0
    const { readdir, stat, realpath } = await import('node:fs/promises')
    const fs = {
      read: async (dir: string) => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return readdir(dir, { withFileTypes: true })
      },
      stat: (p: string) => stat(p),
      realpath: (p: string) => realpath(p),
    }
    assert.deepStrictEqual(await expandReadDenyGlobs([`${root}/**/.env`], fs, { concurrency: 8 }), [join(root, 'p7/src/.env')])
    assert.strictEqual(peak, 8, `no máximo 8 leituras juntas (foram ${peak})`)
  })

  it('o teto da varredura é alto (a árvore não fica na memória): a pasta de um projeto com rascunho grande não volta ao runtime', async () => {
    assert.ok(READ_DENY_WALK_LIMIT >= 1_000_000)
    const root = tree()
    // Passou do teto numa base: o comando é recusado, e o motivo nomeia a base que passou.
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'deny-other-')))
    writeFileSync(join(other, '.env'), 'x')
    await assert.rejects(
      expandReadDenyGlobs([`${other}/**/.env`, `${root}/**/.env`], undefined, { walk: 3 }),
      (error: Error) => error.name === 'ReadDenyUnresolved' && error.message.includes(root),
    )
  })
})

describe('expandReadDenyGlobs (a varredura só desce onde o padrão pode casar)', () => {
  /** Conta as pastas lidas, para provar onde a varredura NÃO entrou. */
  const counting = () => {
    const listed: string[] = []
    const fs = {
      read: async (dir: string) => {
        listed.push(dir)
        return readdirSync(dir, { withFileTypes: true })
      },
      stat: async (path: string) => statSync(path),
      realpath: async (path: string) => realpathSync(path),
    }
    return { fs, listed }
  }

  it('⛔ o padrão de um nível (`<dados>/*.db`) lê só a própria pasta, sem atravessar os projetos', async () => {
    const root = tree()
    for (const name of ['gateway.db', 'gateway.db-wal', 'secrets.key']) writeFileSync(join(root, name), 'x')
    const { fs, listed } = counting()
    const out = await expandReadDenyGlobs([`${root}/*.db`, `${root}/*.db-*`, `${root}/secrets*`], fs)
    assert.deepStrictEqual(out.sort(), [join(root, 'gateway.db'), join(root, 'gateway.db-wal'), join(root, 'secrets.key')].sort())
    assert.deepStrictEqual(listed, [root], 'só a base foi lida')
  })

  it('⛔ `<dados>/*-home/**` é a pasta casada: a varredura não entra nela nem conta o que tem dentro para o teto', async () => {
    const root = tree()
    for (let i = 0; i < 30; i += 1) {
      mkdirSync(join(root, 'claude-home', `d${i}`), { recursive: true })
      writeFileSync(join(root, 'claude-home', `d${i}`, 'f'), 'x')
    }
    const { fs, listed } = counting()
    const out = await expandReadDenyGlobs([`${root}/*-home/**`], fs, { matches: 5 })
    assert.deepStrictEqual(out, [join(root, 'claude-home')])
    assert.deepStrictEqual(listed, [root])
  })

  it('o padrão com trecho fixo no meio (`apps/*/.env`) desce só pelo caminho dele', async () => {
    const root = tree()
    const { fs, listed } = counting()
    const out = await expandReadDenyGlobs([`${root}/apps/*/.env`], fs)
    assert.deepStrictEqual(out, [join(root, 'apps/a/.env')])
    assert.deepStrictEqual(listed.sort(), [join(root, 'apps'), join(root, 'apps/a')].sort(), 'não entrou em apps/a/src nem em infra')
  })

  it('⚖️ os modelos não contam para o teto de caminhos: mil `.env.example` não devolvem o padrão ao runtime', async () => {
    const root = tree()
    for (let i = 0; i < 20; i += 1) {
      mkdirSync(join(root, 'wt', `w${i}`), { recursive: true })
      writeFileSync(join(root, 'wt', `w${i}`, '.env.example'), 'x')
    }
    const out = await expandReadDenyGlobs([`${root}/**/.env.*`], undefined, { matches: 5 })
    assert.deepStrictEqual(out, [join(root, 'apps/a/.env.local')])
  })
})

describe('expandReadDenyGlobs (a varredura dividida entre os comandos)', () => {
  it('⛔ os comandos que chegam juntos dividem UMA varredura, e o resultado vale pelo prazo; depois, varre de novo', async () => {
    forgetReadDenyScans()
    const root = tree()
    const patterns = [`${root}/**/.env`]
    const [a, b] = await Promise.all([expandReadDenyGlobs(patterns, undefined, { ttlMs: 60_000 }), expandReadDenyGlobs(patterns, undefined, { ttlMs: 60_000 })])
    assert.deepStrictEqual(a, b)
    writeFileSync(join(root, 'infra/.env'), 'x')
    assert.ok(!(await expandReadDenyGlobs(patterns, undefined, { ttlMs: 60_000 })).includes(join(root, 'infra/.env')), 'dentro do prazo, a mesma varredura')
    forgetReadDenyScans()
    assert.ok((await expandReadDenyGlobs(patterns, undefined, { ttlMs: 60_000 })).includes(join(root, 'infra/.env')), 'vencido o prazo, o arquivo novo aparece')
  })

  it('⚡ uma varredura por base: o agente com outro conjunto de padrões entra na mesma, que procura a união', async () => {
    forgetReadDenyScans()
    const root = tree()
    const ttl = { ttlMs: 60_000 }
    await expandReadDenyGlobs([`${root}/**/.env`], undefined, ttl)
    writeFileSync(join(root, 'infra/secrets.yml'), 'x')
    // Um padrão que a varredura guardada não procurou: varre de novo, com a união.
    assert.ok((await expandReadDenyGlobs([`${root}/**/.env`, `${root}/**/secrets.yml`], undefined, ttl)).includes(join(root, 'infra/secrets.yml')))
    writeFileSync(join(root, 'infra/.env'), 'x')
    mkdirSync(join(root, 'apps/b'), { recursive: true })
    writeFileSync(join(root, 'apps/b/secrets.yml'), 'x')
    // Os subconjuntos usam a que existe: o que nasceu depois dela não aparece.
    assert.ok(!(await expandReadDenyGlobs([`${root}/**/.env`], undefined, ttl)).includes(join(root, 'infra/.env')))
    assert.deepStrictEqual(await expandReadDenyGlobs([`${root}/**/secrets.yml`], undefined, ttl), [join(root, 'infra/secrets.yml')])
  })

  it('⚡ numa worktree, o repositório do meio não é varrido de novo: o projeto responde por ele, e a pasta da conversa segue com a dela', async () => {
    const project = tree()
    const repo = join(project, 'repositories/r')
    const work = join(repo, '_worktrees/w1')
    const other = join(repo, '_worktrees/w2')
    for (const dir of [join(repo, 'apps'), work, other]) mkdirSync(dir, { recursive: true })
    for (const dir of [repo, join(repo, 'apps'), work, other]) writeFileSync(join(dir, '.env'), 'x')
    writeFileSync(join(repo, 'apps/.env.example'), 'x')
    symlinkSync(join(project, 'infra'), join(repo, 'certs'))
    const reads = new Map<string, number>()
    const fs = {
      read: async (dir: string) => {
        reads.set(dir, (reads.get(dir) ?? 0) + 1)
        return readdirSync(dir, { withFileTypes: true })
      },
      stat: async (path: string) => statSync(path),
      realpath: async (path: string) => realpathSync(path),
    }
    const rels = ['**/.env', '**/.env.*', '**/*.pem']
    const all = [work, repo, project].flatMap((base) => rels.map((rel) => `${base}/${rel}`))
    const together = await resolveReadDeny([...all, `${repo}/apps/*.key`], fs)
    assert.strictEqual(reads.get(other), 1, 'só o projeto')
    assert.strictEqual(reads.get(work), 2, 'a pasta da conversa tem a varredura dela')
    // ⛔ O comando esconde exatamente o que esconderia com cada base varrida sozinha.
    const alone = await Promise.all(all.map((pattern) => resolveReadDeny([pattern], fs)))
    assert.deepStrictEqual([...together.paths].sort(), [...new Set(alone.flatMap((item) => item.paths))].sort())
    // O que o padrão do repositório casou (a escrita reusa) é só o que mora nele.
    assert.deepStrictEqual([...together.matches.get(`${repo}/**/.env`)!].sort(), [...alone[3]!.matches.get(`${repo}/**/.env`)!].sort())
  })

  it('⚖️ a validade cresce com o custo: a pasta pequena fica no prazo mínimo, a enorme ocupa no máximo 1/10 do tempo, até o teto', () => {
    assert.strictEqual(scanLifetime(100, READ_DENY_SCAN_TTL_MS), READ_DENY_SCAN_TTL_MS)
    assert.strictEqual(scanLifetime(6_000, READ_DENY_SCAN_TTL_MS), 60_000)
    assert.strictEqual(scanLifetime(90_000, READ_DENY_SCAN_TTL_MS), READ_DENY_SCAN_MAX_TTL_MS)
  })

  it('sem prazo (`ttlMs: 0`), cada chamada varre', async () => {
    forgetReadDenyScans()
    const root = tree()
    await expandReadDenyGlobs([`${root}/**/.env`], undefined, { ttlMs: 0 })
    writeFileSync(join(root, 'infra/.env'), 'x')
    assert.ok((await expandReadDenyGlobs([`${root}/**/.env`], undefined, { ttlMs: 0 })).includes(join(root, 'infra/.env')))
  })
})

describe('expandReadDenyGlobs (o padrão que só olha o nome)', () => {
  it('⛔ acha o mesmo que comparar cada caminho com cada padrão, em árvores e padrões sorteados', async () => {
    // Sorteio com semente: a falha se repete.
    let seed = 20261227
    const pick = <T>(list: readonly T[]): T => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length]!
    const names = ['.env', '.env.local', '.env.example', 'a.pem', 'secrets', 'secrets.yml', '.credentials', 'src', 'index.ts', 'x']
    const forms = ['.env', '.env*', '.env.*', '*.pem', '*secret*', '?', '.credentials/**', 'secrets/**', '*/x/**', 'src/*.pem', 'src/**/.env', '*', 'x**']
    for (let round = 0; round < 40; round += 1) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'gw-readdeny-same-')))
      const entries: string[] = []
      for (let index = 0; index < 25; index += 1) {
        const rel = Array.from({ length: 1 + (index % 4) }, () => pick(names)).join('/')
        try {
          mkdirSync(join(root, rel, '..'), { recursive: true })
          if (index % 3) writeFileSync(join(root, rel), '')
          else mkdirSync(join(root, rel), { recursive: true })
        } catch {
          // O nome já existe como arquivo no meio do caminho: a árvore segue sem ele.
        }
      }
      for (const entry of readdirSync(root, { recursive: true })) entries.push(String(entry))
      const patterns = [...new Set([0, 1, 2].map(() => `${root}/${pick(['**/', '**/', ''])}${pick(forms)}`))].filter(
        (pattern) => /[*?]/.test(pattern.slice(root.length)) && !pattern.endsWith('src/**'),
      )
      const direct = new Set<string>()
      for (const pattern of patterns) {
        const rel = pattern.slice(root.length + 1)
        for (const entry of entries)
          if ((pathGlobMatches(rel, entry) || (rel.endsWith('/**') && pathGlobMatches(rel.slice(0, -3), entry))) && !sparedTemplate(pattern, join(root, entry)))
            direct.add(join(root, entry))
      }
      const top = (paths: Iterable<string>) => {
        const all = [...new Set(paths)].sort()
        return all.filter((path) => !all.some((dir) => path.startsWith(`${dir}/`)))
      }
      assert.deepStrictEqual(top(await expandReadDenyGlobs(patterns)), top(direct), patterns.join(' '))
    }
  })
})

describe('drainConcurrently', () => {
  it('a fila cresce enquanto anda, respeita o teto de tarefas e para quando pedido', async () => {
    const queue = [0]
    const done: number[] = []
    let active = 0
    let peak = 0
    await drainConcurrently(queue, 3, async (n) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (n < 20) queue.push(n * 2 + 1, n * 2 + 2)
      done.push(n)
      active -= 1
    })
    assert.strictEqual(done.length, queue.length)
    assert.ok(peak <= 3)
    const stopped: number[] = []
    await drainConcurrently(
      [1, 2, 3, 4, 5, 6],
      2,
      async (n) => void stopped.push(n),
      () => stopped.length >= 2,
    )
    assert.deepStrictEqual(stopped, [1, 2])
  })

  it('a tarefa que falha rejeita', async () => {
    await assert.rejects(
      drainConcurrently([1, 2], 2, async (n) => {
        if (n === 2) throw new Error('falhou')
      }),
      /falhou/,
    )
  })
})
