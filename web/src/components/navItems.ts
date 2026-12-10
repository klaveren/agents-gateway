/** Os itens dos menus de navegação: o trilho (RailMenu) e a folha "Mais" do celular leem a mesma lista. */
import type { IRailMenuItem } from './RailMenu.vue'

/** 📱 Agentes no "Mais" do celular (no computador é um item do trilho). */
export const AGENTS_ITEM: IRailMenuItem = { to: '/agents', key: 'agents', label: 'Agentes', hint: 'Os agentes do projeto', icon: 'agents' }

export const PROJECT_ITEMS: IRailMenuItem[] = [
  { to: '/project', key: 'project-settings', label: 'Configurações', hint: 'Nome, membros, serviços do ambiente e leitura dos .env', icon: 'settings' },
  { to: '/environment', key: 'environment', label: 'Ambiente', hint: 'O que toda conversa do projeto recebe', icon: 'folder' },
  { to: '/rules', key: 'rules', label: 'Regras', hint: 'Regras que todo agente respeita', icon: 'rule' },
  { to: '/permissions', key: 'permissions', label: 'Permissões', hint: 'O que os agentes podem fazer: comandos, arquivos, MCP', icon: 'shield' },
  { to: '/accounts', key: 'accounts', label: 'Contas', hint: 'As credenciais que o terminal do projeto recebe: GitHub, variáveis', icon: 'key' },
  { to: '/repositories', key: 'repositories', label: 'Repositórios', hint: 'Clonar, criar um git local, remover; as regras do git', icon: 'git' },
  { to: '/schedules', key: 'schedules', label: 'Agendamentos', hint: 'O que os agentes rodam sozinhos, e quando', icon: 'bell' },
  { to: '/import', key: 'import', label: 'Importador', hint: 'O que um repositório tem de agentes, skills e docs', icon: 'box' },
  { to: '/mcp', key: 'mcp', label: 'MCPs', hint: 'Os servidores de ferramentas do projeto', icon: 'plug' },
  { to: '/catalog/history', key: 'catalog-history', label: 'Histórico do catálogo', hint: 'O que mudou no projeto, quem mudou, restaurar e reverter lote', icon: 'clock' },
]

export const PROJECT_MEMBER_ITEMS: IRailMenuItem[] = [{ to: '/mcp', key: 'mcp', label: 'MCPs', hint: 'Os servidores de ferramentas do projeto (só leitura)', icon: 'plug' }]

export const RESOURCE_ITEMS: IRailMenuItem[] = [
  { to: '/skills', key: 'skills', label: 'Skills', hint: 'Modos de fazer que o agente carrega', icon: 'bolt' },
  { to: '/commands', key: 'commands', label: 'Commands', hint: 'Pedidos prontos com /nome', icon: 'slash' },
]

export const DOC_ITEMS: IRailMenuItem[] = [
  { to: '/specs', key: 'specs', label: 'Specs', hint: 'Como algo deve ser', icon: 'doc' },
  { to: '/adrs', key: 'adrs', label: 'ADRs', hint: 'Decisões tomadas e o porquê', icon: 'check' },
  { to: '/knowledge', key: 'knowledge', label: 'Conhecimento', hint: 'Estudos de um tema, com as fontes', icon: 'info' },
]

export const SYSTEM_ITEMS: IRailMenuItem[] = [
  { to: '/projects', key: 'projects', label: 'Projetos', hint: 'Pastas, membros e o que é de cada um', icon: 'folder' },
  { to: '/users', key: 'users', label: 'Usuários', hint: 'Contas, papéis e acessos', icon: 'users' },
  {
    key: 'models',
    label: 'Modelos',
    hint: 'Provedores e fallback',
    icon: 'tokens',
    children: [
      { to: '/models', key: 'providers', label: 'Provedores', hint: 'Chaves, assinaturas e modelos', icon: 'key' },
      { to: '/model-groups', key: 'model-groups', label: 'Fallback', hint: 'Quando um modelo falha, segue no próximo', icon: 'refresh' },
    ],
  },
  { to: '/mcp', key: 'mcp', label: 'MCPs', hint: 'Servidores de ferramentas', icon: 'plug' },
  { to: '/packages', key: 'packages', label: 'Pacotes', hint: 'Ferramentas do servidor', icon: 'box' },
  { to: '/security/secrets', key: 'security', label: 'Segurança', hint: 'Segredos: o que a máscara esconde da saída das ferramentas', icon: 'shield' },
  { to: '/settings', key: 'settings', label: 'Configuração', hint: 'Operação, limites e implantação', icon: 'settings' },
  // ⚖️ Estado ao vivo, não registro: fica no Sistema, fora dos Logs.
  { to: '/processes', key: 'processes', label: 'Processos', hint: 'CPU e memória de cada comando dos agentes, agora', icon: 'bolt' },
  {
    key: 'logs',
    label: 'Logs',
    hint: 'API, erros e catálogo',
    icon: 'list',
    children: [
      { to: '/audit', key: 'audit', label: 'API', hint: 'Quem fez o quê, quando e de onde', icon: 'globe' },
      { to: '/errors', key: 'errors', label: 'Erros', hint: 'Ferramentas e turnos que falharam', icon: 'warn' },
      { to: '/catalog/history', key: 'catalog-history', label: 'Catálogo', hint: 'O que mudou, quem mudou, restaurar', icon: 'clock' },
    ],
  },
]
