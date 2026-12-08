/**
 * 🗂️ O título da página: "<Tela> · <Projeto>". No app do Mac ele vira o título da aba, e com várias abas abertas (cada uma
 * num projeto) é por ele que a pessoa acha a certa. A tela sai do primeiro trecho do caminho; sem nome conhecido, só o projeto.
 */
const SCREENS: Record<string, string> = {
  '': 'Conversas',
  c: 'Conversas',
  new: 'Conversas',
  messages: 'Mensagens',
  agents: 'Agentes',
  usage: 'Uso',
  notifications: 'Notificações',
  profile: 'Perfil',
  settings: 'Configurações',
  project: 'Projeto',
  projects: 'Projetos',
  users: 'Usuários',
  security: 'Segurança',
  permissions: 'Permissões',
  rules: 'Regras',
  environment: 'Ambiente',
  schedules: 'Agendamentos',
  skills: 'Skills',
  commands: 'Comandos',
  specs: 'Specs',
  adrs: 'ADRs',
  knowledge: 'Conhecimento',
  mcp: 'MCP',
  packages: 'Pacotes',
  models: 'Modelos',
  'model-groups': 'Grupos de modelos',
  repositories: 'Repositórios',
  accounts: 'Contas',
  errors: 'Erros',
  audit: 'Auditoria',
  import: 'Importação',
  catalog: 'Histórico do catálogo',
  servers: 'Servidores',
}

export function pageTitle(path: string, project?: string): string {
  const screen = SCREENS[path.split('/')[1] ?? '']
  const parts = [screen, project].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Agents Gateway'
}
