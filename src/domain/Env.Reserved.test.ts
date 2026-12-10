import assert from 'node:assert'
import { describe, it } from 'node:test'
import { envIssues } from './Agent.Policy'
import { isCodeInjectingEnv } from './Env.Reserved'
import { RESERVED_ENV } from './models/ProjectAccount.Model'

const NAMES = [
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PERL5OPT',
  'RUBYOPT',
  'GIT_SSH_COMMAND',
  'PROMPT_COMMAND',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'NPM_CONFIG_SCRIPT_SHELL',
]

describe('Env.Reserved (B-16)', () => {
  it('⛔ as variáveis que injetam código são reservadas', () => {
    for (const name of NAMES) {
      assert.ok(isCodeInjectingEnv(name), name)
      assert.ok(RESERVED_ENV.test(name), name)
      assert.ok(
        envIssues({ [name]: 'x' }).some((issue) => /reserved/.test(issue.message)),
        name,
      )
    }
  })

  it('variável comum segue livre', () => {
    for (const name of ['APP_MODE', 'DATABASE_NAME', 'LOG_LEVEL']) {
      assert.ok(!isCodeInjectingEnv(name), name)
      assert.ok(!RESERVED_ENV.test(name), name)
    }
  })
})
