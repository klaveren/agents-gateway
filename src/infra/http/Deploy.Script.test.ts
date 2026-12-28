import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

describe('deploy.sh — o que fica rodando no servidor', () => {
  it('⛔ as variáveis chegam ao setup pelo ambiente, e a linha de comando não as cita', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'gw-deploy-'))
    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    // O `ssh` roda o comando aqui; o `git archive` entrega um pacote vazio; o `flock` e o `sudo` anotam o que receberam.
    fake('ssh', 'exec bash -c "${@: -1}"')
    fake('git', 'if [ "$1" = archive ]; then tar -c -T /dev/null; else echo abc1234; fi')
    fake('setsid', 'exec "$@"')
    fake('flock', `echo "flock $*" >> "${bin}/argv"; shift 4; exec "$@"`)
    fake('sudo', `echo "sudo $*" >> "${bin}/argv"; echo "$GATEWAY_ENV|$DEPLOY_DRAIN" > "${bin}/env"`)
    let job = ''
    try {
      const run = spawnSync('bash', ['infra/debian/deploy.sh', 'servidor'], {
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, GATEWAY_ENV: '/repositorio/do/projeto/x.env', DEPLOY_DRAIN: '1', DEPLOY_DETACH: '1' },
      })
      assert.strictEqual(run.status, 0, run.stderr)
      job = /No servidor: (\S+)\.log/.exec(run.stdout)?.[1] ?? ''
      assert.ok(job, run.stdout)
      for (let tries = 0; tries < 100 && !existsSync(`${job}.code`); tries += 1) await wait(50)
      assert.strictEqual(readFileSync(join(bin, 'env'), 'utf8').trim(), '/repositorio/do/projeto/x.env|1')
      const argv = readFileSync(join(bin, 'argv'), 'utf8')
      assert.ok(!argv.includes('/repositorio'), argv)
      assert.match(argv, /--preserve-env=\S*GATEWAY_ENV/)
    } finally {
      rmSync(bin, { recursive: true, force: true })
      if (job) for (const end of ['.log', '.code']) rmSync(`${job}${end}`, { force: true })
    }
  })
})
