// A política da ponte do app (`gatewayServers`): funções PURAS, sem WebKit nem estado, para o `App.swift` decidir e o
// `BridgePolicyTests.swift` provar. Compilado junto com o `App.swift` (ver `build-app.sh`).
//
// MODELO DE CONFIANÇA
// • "Nossa" é só a ORIGEM EXATA (esquema + host + porta) do servidor deste Mac (`home`) ou de um servidor salvo. Outra porta
//   em localhost/127.0.0.1 NÃO é nossa: abre no navegador, sem cookie de sessão nem ponte.
// • A página deste Mac e a de um servidor salvo (#714) leem/agem nos OUTROS só pelas rotas da lista abaixo (o que a agregação
//   de Notificações, Mensagens e do seletor de relatórios usa). Todo o resto (sessões, agentes, segredos, regras…) é recusado
//   pela ponte, mesmo com login: um servidor comprometido não vira controle remoto dos demais.
// • ⛔ ESCRITA em outro servidor pedida pela página de um servidor SALVO passa pela confirmação do próprio app
//   (`needsConfirmation`): a página comprometida de A não age em B com o login de B sem o clique de quem está no Mac.
//   E a escrita leva só o corpo mínimo de cada rota (`filteredBody`): ampliação e valor secreto nunca passam pela ponte —
//   se aprovam na tela do servidor de origem.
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

  /// Id: letras, dígitos, `_` e `-`, com `.` só ENTRE segmentos (nunca `..`, nunca no começo/fim). Nada de `%` (nem `%2e`, `%2f`, `%5c`, `%25`).
  private static let id = #"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*"#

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
    // ⛔ N2: `/v1/system/processes` (comandos dos agentes e e-mails de quem os abriu) fica FORA da ponte: só a tela do próprio servidor.
    (["GET"], "/v1/audit"),
  ]

  /// O pedido a OUTRO servidor está na lista? `path` com a consulta (`?…`) só em GET.
  /// ⛔ A escrita num servidor pedida pela página de OUTRO servidor salvo pede a confirmação do app (red team 08/12). Ler e
  /// marcar como lida não pedem (não mudam nada que importe); a tela deste Mac e a do próprio servidor também não.
  static func needsConfirmation(method: String, path: String, pageIsHome: Bool, pageServerId: String?, targetId: String) -> Bool {
    let method = method.uppercased()
    if method == "GET" || pageIsHome || pageServerId == targetId { return false }
    let bare = String(path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0])
    return !(method == "POST" && bare.hasPrefix("/v1/messages/") && bare.hasSuffix("/read"))
  }

  /// ⛔ Ampliação de acesso (`confirm` com chaves) pede a confirmação SEMPRE, mesmo com o par de servidores liberado por 1 hora.
  static func alwaysConfirm(path: String, body: [String: Any]?) -> Bool {
    let bare = String(path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0])
    return bare.hasSuffix("/approve") && !((body?["confirm"] as? [String]) ?? []).isEmpty
  }

  /// O par (tela de origem → servidor de destino) que "Não perguntar de novo por 1 hora" libera.
  static func trustKey(pageServerId: String?, targetId: String) -> String { "\(pageServerId ?? "?")→\(targetId)" }

  /// Os caminhos que a troca de servidor pode abrir direto: as telas da lista e UMA conversa (`c/<id>`, o "Abrir na conversa"
  /// de uma mensagem de outro servidor). Só navega, com o login de lá: a página daqui não lê nada da conversa.
  static func switchPath(_ path: String?) -> String? {
    guard let path else { return nil }
    if path == "notifications" || path == "messages" { return path }
    // `\z`, e não `$`: o `$` aceitaria uma quebra de linha no fim.
    return path.range(of: "\\Ac/\(id)\\z", options: .regularExpression) != nil ? path : nil
  }

  /// O turno em que a conversa abre (`?turn=`): inteiro, e só junto com uma conversa.
  static func switchTurn(path: String?, turn: Any?) -> Int? {
    guard path?.hasPrefix("c/") == true, let number = turn as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let value = number.doubleValue
    return value >= 0 && value <= 1_000_000_000 && value == value.rounded() ? Int(value) : nil
  }

  /// O que a confirmação diz que vai acontecer.
  static func writeLabel(path: String) -> String {
    let bare = String(path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0])
    if bare.hasSuffix("/approve") { return "Aprovar o pedido" }
    if bare.hasSuffix("/reject") { return "Recusar o pedido" }
    if bare.hasSuffix("/reply") { return "Responder a mensagem" }
    if bare.hasSuffix("/archive") { return "Arquivar a conversa" }
    if bare.hasSuffix("/status") { return "Mudar o estado da mensagem" }
    return "Gravar"
  }

  static func routeAllowed(method: String, path: String) -> Bool {
    let method = method.uppercased()
    let bareLower = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0].lowercased()
    guard path.hasPrefix("/v1/"), !path.hasPrefix("//"), !path.contains(".."), !path.contains("\\"), !bareLower.contains("%"),
          path.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f }) else { return false }
    let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
    let bare = String(parts[0])
    if parts.count > 1 && method != "GET" { return false }
    if bare.hasSuffix("/") { return false }
    return routes.contains { $0.methods.contains(method) && bare.range(of: "^\($0.pattern)$", options: .regularExpression) != nil }
  }

  /// Os campos que cada rota de ESCRITA aceita (o resto é descartado). `nil` = a rota não leva corpo.
  private static let bodyFields: [(pattern: String, fields: [String: String])] = [
    // `confirm`: as chaves das ampliações que a pessoa marcou (o app as mostra na própria confirmação, sempre).
    ("/v1/permission-requests/\(id)/approve", ["note": "string", "confirm": "strings"]),
    ("/v1/permission-requests/\(id)/reject", ["note": "string"]),
    ("/v1/messages/\(id)/read", [:]),
    ("/v1/messages/\(id)/reply", ["message": "string", "replyTo": "string", "resolve": "bool"]),
    ("/v1/messages/\(id)/archive", ["archived": "bool"]),
    ("/v1/messages/\(id)/\(id)/status", ["status": "string"]),
  ]

  /// O corpo que segue ao outro servidor: só os campos da rota, com o tipo certo. `nil` = corpo inválido (recusa). GET: sem corpo.
  static func filteredBody(method: String, path: String, body: Any?) -> (ok: Bool, body: [String: Any]?) {
    if method.uppercased() == "GET" { return (true, nil) }
    guard let route = bodyFields.first(where: { path.range(of: "^\($0.pattern)$", options: .regularExpression) != nil }) else { return (false, nil) }
    if body == nil || body is NSNull { return (true, route.fields.isEmpty ? nil : [:]) }
    guard let input = body as? [String: Any] else { return (false, nil) }
    var output: [String: Any] = [:]
    for (key, kind) in route.fields {
      guard let value = input[key], !(value is NSNull) else { continue }
      switch kind {
      case "string": guard let text = value as? String, text.utf8.count <= 20_000 else { return (false, nil) }; output[key] = text
      case "bool": guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { return (false, nil) }; output[key] = flag.boolValue
      case "strings":
        guard let list = value as? [Any], list.count <= 500 else { return (false, nil) }
        var texts: [String] = []
        for item in list {
          guard let text = item as? String, !text.isEmpty, text.utf8.count <= 1000 else { return (false, nil) }
          texts.append(text)
        }
        output[key] = texts
      default: return (false, nil)
      }
    }
    return (true, output)
  }

  // MARK: abas

  /// 🗂️ O GRUPO da aba, pelo primeiro trecho do caminho: o Mac junta numa janela só as abas do mesmo grupo
  /// (`tabbingIdentifier`). Conversas (a caixa, a conversa, as mensagens), Agentes, e o resto é Configurações.
  static func tabGroup(path: String) -> String {
    let first = path.split(separator: "/", omittingEmptySubsequences: true).first.map(String.init) ?? ""
    switch first {
    case "", "c", "new", "messages": return "conversations"
    case "agents": return "agents"
    default: return "settings"
    }
  }

  /// O caminho com que a aba NOVA abre, a partir do da aba de origem: a tela dela, sem a conversa ou o item abertos
  /// (outro projeto não tem aquela conversa). Conversas abre a caixa (`/`); as outras, a raiz da tela (`/agents`).
  static func tabPath(path: String) -> String {
    let first = path.split(separator: "/", omittingEmptySubsequences: true).first.map(String.init) ?? ""
    if tabGroup(path: path) == "conversations" { return first == "messages" ? "/messages" : "/" }
    return "/" + first
  }
}
