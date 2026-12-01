// A política da ponte do app (`gatewayServers`): funções PURAS, sem WebKit nem estado, para o `App.swift` decidir e o
// `BridgePolicyTests.swift` provar. Compilado junto com o `App.swift` (ver `build-app.sh`).
//
// MODELO DE CONFIANÇA
// • "Nossa" é só a ORIGEM EXATA (esquema + host + porta) do servidor deste Mac (`home`) ou de um servidor salvo. Outra porta
//   em localhost/127.0.0.1 NÃO é nossa: abre no navegador, sem cookie de sessão nem ponte.
// • A página de qualquer servidor nosso pode ler/agir nos OUTROS só pelas rotas da lista abaixo (o que a agregação de
//   Notificações, Mensagens e do seletor de relatórios usa). Todo o resto (sessões, agentes, segredos, regras…) é recusado
//   pela ponte, mesmo com login: um servidor comprometido não vira controle remoto dos demais.
// • Só as rotas da lista recebem Origin/Referer/X-CSRF forjados (o que faz o destino tratar o pedido como "na tela").
import Foundation

enum BridgePolicy {
  /// A origem normalizada `esquema://host:porta` (porta padrão explícita); `nil` para o que não é http(s) com host.
  static func origin(scheme: String?, host: String?, port: Int?) -> String? {
    guard let scheme = scheme?.lowercased(), scheme == "http" || scheme == "https", var host = host?.lowercased(), !host.isEmpty else { return nil }
    if host.contains(":") && !host.hasPrefix("[") { host = "[\(host)]" }
    return "\(scheme)://\(host):\(port.flatMap { $0 > 0 ? $0 : nil } ?? (scheme == "https" ? 443 : 80))"
  }

  static func origin(of url: URL?) -> String? { origin(scheme: url?.scheme, host: url?.host, port: url?.port) }

  /// As origens que o app trata como nossas: a deste Mac e as salvas. O servidor salvo em `http` sem porta que sobe para
  /// `https` (443) continua valendo; o contrário nunca.
  static func ownOrigins(home: URL?, saved: [URL]) -> Set<String> {
    var result = Set<String>()
    if let home, let value = origin(of: home) { result.insert(value) }
    for url in saved {
      guard let value = origin(of: url) else { continue }
      result.insert(value)
      if url.scheme?.lowercased() == "http", url.port == nil, let upgraded = origin(scheme: "https", host: url.host, port: nil) { result.insert(upgraded) }
    }
    return result
  }

  /// A navegação fica na janela? `about:`/`blob:`/`data:` (sem host) seguem como sempre; endereço web só se a origem for exata.
  static func opensInside(_ url: URL?, own: Set<String>) -> Bool {
    guard let url else { return false }
    guard url.host != nil else { return ["about", "blob", "data"].contains(url.scheme?.lowercased() ?? "") }
    guard let value = origin(of: url) else { return false }
    return own.contains(value)
  }

  /// A página que fala com a ponte (quadro principal) é de uma origem nossa?
  static func callerIsOurs(_ page: String?, own: Set<String>) -> Bool {
    guard let page else { return false }
    return own.contains(page)
  }

  /// A página só recebe os avisos se for a deste Mac ou a do servidor salvo que está na janela.
  static func mayReceiveEvents(page: String?, home: String?, current: String?) -> Bool {
    guard let page else { return false }
    return page == home || page == current
  }

  // MARK: rotas

  private static let id = #"[A-Za-z0-9._~%-]+"#

  /// (métodos, padrão do caminho sem consulta). Tudo sob `/v1/`.
  private static let routes: [(methods: Set<String>, pattern: String)] = [
    // Notificações (pedidos de permissão)
    (["GET"], "/v1/permission-requests"),
    (["POST"], "/v1/permission-requests/\(id)/approve"),
    (["POST"], "/v1/permission-requests/\(id)/reject"),
    // Mensagens
    (["GET"], "/v1/messages"),
    (["GET"], "/v1/messages/\(id)"),
    (["POST"], "/v1/messages/\(id)/read"),
    (["POST"], "/v1/messages/\(id)/reply"),
    (["PUT"], "/v1/messages/\(id)/archive"),
    (["PUT"], "/v1/messages/\(id)/\(id)/status"),
    // Nomes de projeto e de agente (etiquetas das linhas e filtros do relatório)
    (["GET"], "/v1/projects"),
    (["GET"], "/v1/agents"),
    // Relatórios (seletor de servidor): só leitura
    (["GET"], "/v1/usage/me"),
    (["GET"], "/v1/usage/all"),
    (["GET"], "/v1/usage/users"),
    (["GET"], "/v1/usage/users/\(id)"),
    (["GET"], "/v1/usage/by/\(id)"),
    (["GET"], "/v1/usage/by/\(id)/\(id)"),
    (["GET"], "/v1/errors"),
    (["GET"], "/v1/audit"),
  ]

  /// O pedido a OUTRO servidor está na lista? `path` com a consulta (`?…`) só em GET.
  static func routeAllowed(method: String, path: String) -> Bool {
    let method = method.uppercased()
    guard path.hasPrefix("/v1/"), !path.hasPrefix("//"), !path.contains(".."), !path.contains("\\"),
          path.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f }) else { return false }
    let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
    let bare = String(parts[0])
    if parts.count > 1 && method != "GET" { return false }
    if bare.hasSuffix("/") { return false }
    return routes.contains { $0.methods.contains(method) && bare.range(of: "^\($0.pattern)$", options: .regularExpression) != nil }
  }
}
