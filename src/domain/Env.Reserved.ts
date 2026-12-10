/**
 * ⛔ Variáveis de ambiente que INJETAM CÓDIGO ou trocam o que o shell, o interpretador e o carregador do sistema
 * executam. Nenhum usuário, projeto, agente ou skill as define (variável fixa ou secreta): o valor vira código rodando
 * fora do que as regras viram. SEM referência a nada fora dela.
 */
const INJECTING = new Set([
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'GLOBIGNORE',
  'IFS',
  'PS4',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'RUBYOPT',
  'RUBYLIB',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_PROXY_COMMAND',
  'GIT_TEMPLATE_DIR',
  'SSH_ASKPASS',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'GIT_PAGER',
  'MANPAGER',
  // ⛔ O npm executa o que estas apontam (o shell dos scripts, as opções do node, outro .npmrc com `script-shell`).
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_NODE_OPTIONS',
  'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG',
])

export function isCodeInjectingEnv(name: string): boolean {
  const upper = name.toUpperCase()
  return (
    INJECTING.has(upper) ||
    upper.startsWith('LD_') ||
    upper.startsWith('DYLD_') ||
    upper.startsWith('BASH_FUNC_') ||
    // ⛔ B-N5: `GIT_CONFIG_COUNT/KEY_n/VALUE_n`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL/SYSTEM` põem config no git
    // (`core.fsmonitor`, `core.pager`, `alias.*` com `!`): com só `git status*` liberado, o git roda o comando que quiserem.
    upper.startsWith('GIT_CONFIG')
  )
}
