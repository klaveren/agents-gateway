// O app do Agents Gateway no Mac: uma janela própria (WebKit) com a tela do gateway, e o servidor em segundo plano.
//
// ⚖️ A janela é só a tela: quem sobe e mantém o servidor é o LaunchAgent (ver `service.sh`). Fechar a janela não para o
// servidor; abrir o app de novo só reabre a tela. Quem para, inicia e reinicia o servidor é o menu Servidor.
// ⚖️ A mesma janela abre a tela de OUTROS gateways (menu Servidor): cada um com o próprio login, sem passar pelo daqui.
//
// Compilado pelo `build-app.sh` (este arquivo como main.swift + BridgePolicy.swift): swiftc -O -target arm64-apple-macos12.0 main.swift BridgePolicy.swift -o "Agents Gateway"
import Cocoa
import WebKit
import AVFoundation
import UserNotifications

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation, NSMenuDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply, AVAudioPlayerDelegate, UNUserNotificationCenterDelegate, NSWindowDelegate {
  /// 🗂️ UMA ABA = uma janela do Mac com a tela dela, o servidor que está nela e o título. O Mac junta numa janela só as abas
  /// do mesmo grupo (`tabbingIdentifier`, ver `BridgePolicy.tabGroup`). O login é um só: todas usam o mesmo armazenamento.
  private final class Tab {
    let window: NSWindow
    let web: WKWebView
    var server = AppDelegate.localId
    var titleWatch: NSKeyValueObservation?
    init(window: NSWindow, web: WKWebView) {
      self.window = window
      self.web = web
    }
  }
  private var tabs: [Tab] = []
  /// A aba da frente (a última que ficou ativa): é nela que o menu, o Início e a troca de servidor agem.
  private var front: Tab?
  private var window: NSWindow! { (front ?? tabs.first)?.window }
  private var web: WKWebView! { (front ?? tabs.first)?.web }
  private var home: URL?
  /// O servidor deste Mac está parado: a janela não tenta abrir a tela dele.
  private var stopped = false
  /// O que está em andamento com o servidor deste Mac ("iniciando", "parando"…); `nil`: nada.
  private var activity: String? { didSet { refreshStatusLine() } }
  /// A porta do servidor deste Mac, dita pelo `service.sh`.
  private var port: Int?
  /// O acesso pela rede está ligado (o servidor ouve em todas as interfaces), e o endereço deste Mac na rede.
  private var network = false
  private var lanAddress: String?
  /// O item "Acesso pela rede" do menu Servidor (a marca diz se está ligado).
  private let networkItem = NSMenuItem(title: "Acesso pela rede", action: nil, keyEquivalent: "")
  /// A linha de estado do menu Servidor ("Este Mac: rodando na porta 3210").
  private let statusLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
  private let resources = Bundle.main.resourceURL!
  private let config = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Agents Gateway/config.env")

  func applicationDidFinishLaunching(_ notification: Notification) {
    loadServers()
    buildMenu()
    setupVoice()
    let first = makeTab(group: BridgePolicy.tabGroup(path: "/"))
    front = first
    first.window.center()
    first.window.setFrameAutosaveName("AgentsGatewayMain")
    first.web.loadHTMLString(Self.waiting, baseURL: nil)
    first.window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)

    // ⌥ Option segurado ao abrir, ou sem pasta ainda: pergunta a pasta de trabalho.
    let wantsFolder = NSEvent.modifierFlags.contains(.option) || !hasFolder()
    if wantsFolder {
      guard let folder = chooseFolder() else {
        if !hasFolder() { NSApp.terminate(nil) }
        startService(folder: nil)
        return
      }
      startService(folder: folder)
    } else {
      startService(folder: nil)
    }
  }

  // ⚖️ Fechar a janela não encerra o app: o ícone da barra de menus segue ouvindo e lendo as mensagens. Sair é ⌘Q ou o menu do ícone.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag { showWindow() }
    return true
  }

  // MARK: o servidor

  private func hasFolder() -> Bool {
    guard let text = try? String(contentsOf: config, encoding: .utf8) else { return false }
    return text.split(separator: "\n").contains { $0.hasPrefix("GATEWAY_DATA=") && $0.count > "GATEWAY_DATA=".count }
  }

  private func chooseFolder() -> String? {
    let panel = NSOpenPanel()
    panel.title = "Pasta de trabalho do Agents Gateway"
    panel.message = "Escolha a pasta de trabalho: os projetos, o banco e o cofre ficam nela."
    panel.prompt = "Usar esta pasta"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = false
    return panel.runModal() == .OK ? panel.url?.path : nil
  }

  /// O `service.sh` no modo pedido (`nil`: garantir o servidor no ar): o que ele imprimiu e, quando falha, o motivo.
  private func service(_ mode: String?, folder: String? = nil, extra: [String] = []) -> (ok: Bool, printed: String, reason: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/zsh")
    process.arguments = [resources.appendingPathComponent("service.sh").path] + (mode.map { [$0] } ?? []) + extra
    var env = ProcessInfo.processInfo.environment
    if let folder { env["AG_DATA"] = folder }
    process.environment = env
    let out = Pipe(), err = Pipe()
    process.standardOutput = out
    process.standardError = err
    do { try process.run() } catch { return (false, "", "Não consegui rodar o serviço: \(error.localizedDescription)") }
    process.waitUntilExit()
    let printed = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let reason = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return (process.terminationStatus == 0, printed, reason)
  }

  /// Garante o servidor no ar (grava a configuração, garante o LaunchAgent, espera responder) e abre o endereço dele.
  /// `restart`: reinicia mesmo sem nada ter mudado. `reveal: false`: a janela fica onde está (na tela de outro servidor).
  /// `fromMenu`: a falha só avisa (na abertura do app, ela oferece tentar de novo ou fechar).
  private func startService(folder: String?, restart: Bool = false, reveal: Bool = true, fromMenu: Bool = false) {
    activity = restart ? "reiniciando" : "iniciando"
    // Reiniciar devolve a pessoa à página em que ela estava.
    let back = restart && reveal ? web.url.flatMap { isHome($0) ? $0 : nil } : nil
    if reveal { web.loadHTMLString(Self.waiting, baseURL: nil) }
    DispatchQueue.global(qos: .userInitiated).async {
      let result = self.service(restart ? "restart" : nil, folder: folder)
      DispatchQueue.main.async {
        self.activity = nil
        self.refreshStatus()
        guard result.ok, let url = URL(string: result.printed) else {
          let reason = result.reason.isEmpty ? "O servidor não subiu." : result.reason
          // Na abertura do app não há o que mostrar sem o servidor; pelo menu, a janela segue onde está.
          if fromMenu, reveal { self.show(Self.localId) }
          return fromMenu ? self.warn("Não consegui \(restart ? "reiniciar" : "iniciar") o servidor deste Mac", reason) : self.fail(reason)
        }
        self.stopped = false
        self.home = URL(string: "\(url.scheme ?? "http")://\(url.host ?? "localhost"):\(url.port ?? 3210)/")
        self.rebuildListeners()
        if reveal { self.web.load(URLRequest(url: back ?? url)) }
      }
    }
  }

  /// Para o servidor deste Mac. ⚖️ É o que libera o app para ser trocado por uma versão nova: com o servidor rodando de
  /// dentro dele, o Finder não consegue substituir o app.
  private func stopService() {
    activity = "parando"
    DispatchQueue.global(qos: .userInitiated).async {
      let result = self.service("stop")
      DispatchQueue.main.async {
        self.activity = nil
        self.refreshStatus()
        guard result.ok else { return self.warn("Não consegui parar o servidor deste Mac", result.reason) }
        self.stopped = true
        self.rebuildListeners()
        if self.current == Self.localId { self.show(Self.localId) }
      }
    }
  }

  private func warn(_ title: String, _ text: String) {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    alert.addButton(withTitle: "OK")
    _ = alert.runModal()
  }

  /// Pergunta ao `service.sh` se o servidor deste Mac está no ar e em que porta, e põe isso no menu. ⚖️ Quem responde é o
  /// launchd, não a memória do app: o servidor pode ter sido parado ou iniciado por fora (o Terminal, o login).
  private func refreshStatus() {
    DispatchQueue.global(qos: .userInitiated).async {
      let parts = self.service("status").printed.split(separator: " ")
      DispatchQueue.main.async {
        guard parts.count >= 2, let port = Int(parts[1]) else { return }
        self.port = port
        self.network = parts.count >= 3 && parts[2] == "1"
        self.lanAddress = parts.count >= 4 ? String(parts[3]) : nil
        if self.activity == nil { self.stopped = parts[0] == "stopped" }
        self.rebuildListeners()
        self.refreshStatusLine()
      }
    }
  }

  private func refreshStatusLine() {
    let at = port.map { " na porta \($0)" } ?? ""
    // Com o acesso pela rede, o endereço que os outros aparelhos usam.
    let lan = network && !stopped ? lanAddress.map { " · na rede: http://\($0):\(port ?? 3210)" } ?? " · na rede" : ""
    statusLine.title = "\(Self.localName): " + (activity.map { "\($0)…" } ?? (stopped ? "parado" : "rodando\(at)\(lan)"))
    networkItem.state = network ? .on : .off
    serverMenu.update()
  }

  /// O menu Servidor confere o estado de verdade a cada vez que abre.
  func menuWillOpen(_ menu: NSMenu) { refreshStatus() }

  /// Quantas conversas rodam agora no servidor deste Mac (`nil`: ele não respondeu). Só a própria máquina recebe o número.
  private func runningTurns(_ done: @escaping (Int?) -> Void) {
    guard let port = port ?? home.map(Self.port), let url = URL(string: "http://127.0.0.1:\(port)/v1/health?turns=1") else { return done(nil) }
    var request = URLRequest(url: url)
    request.timeoutInterval = 3
    URLSession.shared.dataTask(with: request) { data, _, _ in
      let reply = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
      let running = (reply?["result"] as? [String: Any])?["running"] as? Int
      DispatchQueue.main.async { done(running) }
    }.resume()
  }

  /// ⛔ Parar e reiniciar cortam o que estiver rodando: a pessoa confirma sabendo quantas conversas são.
  private func confirmCut(_ title: String, button: String, note: String = "", then act: @escaping () -> Void) {
    activity = "conferindo"
    runningTurns { running in
      self.activity = nil
      let cut: String
      switch running {
      case .some(0): cut = "Nenhuma conversa está rodando agora."
      case .some(1): cut = "⚠️ Há 1 conversa rodando agora neste Mac: ela é interrompida."
      case .some(let count): cut = "⚠️ Há \(count) conversas rodando agora neste Mac: elas são interrompidas."
      case .none: cut = "As conversas que estiverem rodando neste Mac são interrompidas."
      }
      let alert = NSAlert()
      alert.messageText = title
      alert.informativeText = [cut, note].filter { !$0.isEmpty }.joined(separator: "\n\n")
      alert.addButton(withTitle: button)
      alert.addButton(withTitle: "Cancelar")
      if alert.runModal() == .alertFirstButtonReturn { act() }
    }
  }

  @objc private func startLocal(_ sender: Any?) { startService(folder: nil, reveal: current == Self.localId, fromMenu: true) }

  @objc private func stopLocal(_ sender: Any?) {
    let note = "Os agendamentos e os gatilhos não rodam enquanto ele estiver parado. Ele volta em Servidor → Iniciar o servidor deste Mac, ao abrir o app de novo ou no próximo login."
    confirmCut("Parar o servidor deste Mac?", button: "Parar", note: note) { self.stopService() }
  }

  /**
   * ⚖️ O ACESSO PELA REDE: ligado, o servidor deste Mac ouve em todas as interfaces e os outros aparelhos da rede abrem a tela
   * dele pelo endereço do Mac. ⛔ A pessoa confirma sabendo do risco (a senha passa sem HTTPS) e de que o servidor reinicia.
   */
  @objc private func toggleNetwork(_ sender: Any?) {
    let turningOn = !network
    let note = turningOn
      ? "Outros aparelhos desta rede passam a abrir o gateway pelo endereço do Mac. A senha continua exigida, mas sem HTTPS ela trafega sem criptografia: use só em rede confiável. O macOS pode pedir para permitir conexões de entrada."
      : "O servidor volta a atender só este Mac."
    confirmCut(turningOn ? "Liberar o acesso pela rede?" : "Fechar o acesso pela rede?", button: turningOn ? "Liberar e reiniciar" : "Fechar e reiniciar", note: note) {
      self.activity = "reiniciando"
      DispatchQueue.global(qos: .userInitiated).async {
        let result = self.service("network", extra: [turningOn ? "on" : "off"])
        DispatchQueue.main.async {
          self.activity = nil
          self.refreshStatus()
          if !result.ok { self.warn("Não consegui \(turningOn ? "liberar" : "fechar") o acesso pela rede", result.reason.isEmpty ? "O servidor não subiu." : result.reason) }
        }
      }
    }
  }

  @objc private func restartLocal(_ sender: Any?) {
    confirmCut("Reiniciar o servidor deste Mac?", button: "Reiniciar") { self.startService(folder: nil, restart: true, reveal: self.current == Self.localId, fromMenu: true) }
  }

  /// Iniciar só com o servidor parado; parar e reiniciar só com ele no ar; nenhum dos três no meio de uma dessas operações.
  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    switch item.action {
    case #selector(startLocal(_:)): return activity == nil && stopped
    case #selector(stopLocal(_:)), #selector(restartLocal(_:)): return activity == nil && !stopped
    case #selector(toggleNetwork(_:)): return activity == nil
    case #selector(stopVoice(_:)): return voicePlayer != nil || !voiceQueue.isEmpty
    case #selector(repeatVoice(_:)): return voiceLast != nil
    default: return true
    }
  }

  private func fail(_ message: String) {
    let alert = NSAlert()
    alert.messageText = "Agents Gateway"
    alert.informativeText = message
    alert.addButton(withTitle: "Tentar de novo")
    alert.addButton(withTitle: "Fechar")
    if alert.runModal() == .alertFirstButtonReturn { startService(folder: nil) } else { NSApp.terminate(nil) }
  }

  @objc private func changeFolder(_ sender: Any?) {
    guard let folder = chooseFolder() else { return }
    startService(folder: folder)
  }

  /// O início do servidor que está na janela.
  @objc private func goHome(_ sender: Any?) { show(current) }

  @objc private func reload(_ sender: Any?) { web.reload() }

  // MARK: servidores: outros gateways na mesma janela

  /// ⚖️ TROCAR DE SERVIDOR é carregar, na mesma janela, a tela do outro gateway, com o login dele: nada é sincronizado e
  /// nada passa pelo gateway daqui. ⛔ O app guarda só o nome e o endereço (nas preferências), nunca senha nem token.
  private struct Server {
    let id: String
    let name: String
    let url: URL
  }

  private static let localId = "local"
  private static let localName = "Este Mac"
  private var servers: [Server] = []
  /// "Não perguntar de novo por 1 hora": o par (tela de origem → servidor) e até quando. Só na memória: fechar o app esquece.
  private var trustedUntil: [String: Date] = [:]
  /// O servidor da aba da frente (cada aba tem o seu).
  private var current: String {
    get { (front ?? tabs.first)?.server ?? Self.localId }
    set { (front ?? tabs.first)?.server = newValue }
  }
  private let serverMenu = NSMenu(title: "Servidor")

  private func loadServers() {
    let stored = UserDefaults.standard.array(forKey: "servers") as? [[String: String]] ?? []
    servers = stored.compactMap { entry in
      guard let id = entry["id"], let name = entry["name"], let url = entry["url"].flatMap({ URL(string: $0) }), url.host != nil else { return nil }
      return Server(id: id, name: name, url: url)
    }
  }

  private func storeServers() {
    UserDefaults.standard.set(servers.map { ["id": $0.id, "name": $0.name, "url": $0.url.absoluteString] }, forKey: "servers")
    rebuildServerMenu()
    rebuildListeners()
  }

  private static func port(_ url: URL) -> Int { url.port ?? (url.scheme == "https" ? 443 : 80) }

  /// O servidor cadastrado dono do endereço: mesmo esquema, host e porta. O cadastrado em `http` que sobe para `https` conta.
  /// ⛔ O contrário não: o cadastrado em `https` nunca vale em `http` (seria a tela dele, em texto puro, com o nome dele).
  private func server(of url: URL?) -> Server? {
    guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https", let host = url.host?.lowercased() else { return nil }
    return servers.first { server in
      guard server.url.host?.lowercased() == host else { return false }
      if server.url.scheme == scheme { return Self.port(server.url) == Self.port(url) }
      return server.url.scheme == "http" && server.url.port == nil && url.port == nil
    }
  }

  /// A tela DESTE Mac (o gateway que o app sobe): só ela cadastra, remove e vê o endereço dos servidores.
  private func isHome(_ url: URL) -> Bool {
    guard let home, url.host != nil, server(of: url) == nil else { return false }
    return BridgePolicy.origin(of: url) == BridgePolicy.origin(of: home)
  }

  /// As origens exatas (esquema + host + porta) que o app trata como nossas: a deste Mac e as dos servidores salvos.
  private var ownOrigins: Set<String> { BridgePolicy.ownOrigins(home: home, saved: servers.map(\.url)) }

  /// A rede local (IP privado, nome sem ponto, `.local`): é onde o app abre `http` (`NSAllowsLocalNetworking`, no `Info.plist`).
  /// ⛔ IP público não conta: o macOS deixaria (IP não passa pela trava de `http`), e o login iria em texto puro pela internet.
  private static func isLocalNetwork(_ typed: String) -> Bool {
    let host = typed.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    guard !host.isEmpty, host.allSatisfy(\.isASCII) else { return false }
    if host.contains(":") {
      // IPv6: o próprio Mac, link-local (fe80::/10) e rede privada (fc00::/7).
      let first = host.prefix { $0 != ":" }
      return host == "::1" || (first.count == 4 && ["fe8", "fe9", "fea", "feb", "fc", "fd"].contains { first.hasPrefix($0) })
    }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    // ⛔ Rótulo final numérico é IP para o WebKit, que lê `010.0.0.1` em octal e `134744072` como 8.8.8.8: só vale o IPv4
    // escrito por extenso, em decimal.
    guard let last = labels.last, isNumber(last) else { return host == "localhost" || host.hasSuffix(".local") || !host.contains(".") }
    let parts = labels.compactMap { label in UInt8(label).flatMap { String($0) == label ? $0 : nil } }
    guard labels.count == 4, parts.count == 4 else { return false }
    let a = parts[0], b = parts[1]
    // 10/8, 172.16/12, 192.168/16, o próprio Mac (127/8), link-local (169.254/16) e a faixa das VPNs (100.64/10).
    return a == 10 || a == 127 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168) || (a == 169 && b == 254) || (a == 100 && (64...127).contains(b))
  }

  /// Número como o WebKit lê num endereço: só dígitos, ou hexadecimal (`0x7f`).
  private static func isNumber(_ label: Substring) -> Bool {
    if label.hasPrefix("0x") { return label.dropFirst(2).allSatisfy(\.isHexDigit) }
    return !label.isEmpty && label.allSatisfy { ("0"..."9").contains($0) }
  }

  /// Um nome de host de verdade: com alguma coisa, e sem espaço nem caractere de controle (o `%00` que o endereço esconde).
  private static func isHostName(_ host: String) -> Bool {
    !host.isEmpty && !host.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) || CharacterSet.whitespacesAndNewlines.contains($0) }
  }

  /// O endereço digitado vira só a origem (`https://host[:porta]`): sem caminho e sem usuário e senha.
  private static func origin(of typed: String) -> (url: URL?, problem: String?) {
    let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    let invalid: (URL?, String?) = (nil, "Endereço inválido. Exemplo: https://servidor.exemplo.com")
    guard !text.isEmpty, !text.contains(" ") else { return invalid }
    // Sem esquema: `http` na rede local, `https` no resto.
    let full = text.contains("://") ? text : (isLocalNetwork(URLComponents(string: "x://\(text)")?.host?.lowercased() ?? "") ? "http://" : "https://") + text
    guard var parts = URLComponents(string: full), let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = parts.host?.lowercased(), isHostName(host), (1...65535).contains(parts.port ?? 80) else { return invalid }
    guard parts.user == nil, parts.password == nil else { return (nil, "O endereço não leva usuário nem senha: o login é na tela do servidor.") }
    guard scheme == "https" || isLocalNetwork(host) else { return (nil, "Fora da rede local o app só abre https. Use https://\(host)\(parts.port.map { ":\($0)" } ?? "")") }
    parts.scheme = scheme
    if parts.host != host { parts.host = host }
    parts.path = ""
    parts.query = nil
    parts.fragment = nil
    guard let url = parts.url, url.host != nil else { return invalid }
    return (url, nil)
  }

  /// Devolve o motivo quando não cadastra.
  private func addServer(name typed: String, address: String) -> String? {
    let name = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.count <= 40 else { return "Dê um nome de até 40 caracteres." }
    guard servers.count < 20 else { return "O app guarda até 20 servidores." }
    let taken = ([Self.localName] + servers.map(\.name)).contains { $0.caseInsensitiveCompare(name) == .orderedSame }
    guard !taken else { return "Já existe um servidor com esse nome." }
    let parsed = Self.origin(of: address)
    guard let url = parsed.url else { return parsed.problem }
    guard server(of: url) == nil else { return "Esse endereço já está cadastrado." }
    if let home, BridgePolicy.origin(of: url) == BridgePolicy.origin(of: home) { return "Esse endereço é o deste Mac." }
    servers.append(Server(id: UUID().uuidString.lowercased(), name: name, url: url))
    storeServers()
    return nil
  }

  /// Carrega o início do servidor na janela. `false`: não existe (ou o daqui ainda não subiu).
  @discardableResult
  private func show(_ id: String, project: String? = nil, path: String? = nil, turn: Int? = nil) -> Bool {
    if id == Self.localId, stopped {
      web.loadHTMLString(Self.stoppedPage, baseURL: nil)
      // A página parada não tem endereço: o `didCommit` não a reconhece, quem marca a janela como "Este Mac" é aqui.
      current = Self.localId
      window.title = "Agents Gateway"
      rebuildServerMenu()
      return true
    }
    guard let url = address(id, project: project, path: path, turn: turn) else { return false }
    web.load(URLRequest(url: url))
    return true
  }

  /// O endereço da tela de um servidor (`id`), já no projeto e no caminho pedidos. `nil`: servidor que não existe.
  private func address(_ id: String, project: String? = nil, path: String? = nil, turn: Int? = nil) -> URL? {
    guard let base = id == Self.localId ? home : servers.first(where: { $0.id == id })?.url else { return nil }
    // Com projeto: a tela de lá abre já nele (`?project=`, que ela lê e tira do endereço).
    var url = base
    // Com caminho (já codificado): abre direto nele, como a mensagem que o ícone da voz leu.
    if let path, var parts = URLComponents(url: base, resolvingAgainstBaseURL: false) {
      parts.percentEncodedPath = "/" + path
      url = parts.url ?? base
    }
    var query: [URLQueryItem] = []
    if let project, Self.isProjectId(project) { query.append(URLQueryItem(name: "project", value: project)) }
    // Com turno: a conversa abre no ponto em que o agente escreveu.
    if let turn { query.append(URLQueryItem(name: "turn", value: String(turn))) }
    if !query.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
      parts.queryItems = query
      url = parts.url ?? url
    }
    return url
  }

  /// ⛔ A ponte nunca segue redirecionamento: o cookie e o `X-CSRF` só vão ao endereço pedido, não a outro que o servidor aponte.
  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
      completionHandler(nil)
    }
  }
  private static let bridgeSession = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)

  /// O id de projeto que a tela pode pedir para abrir: o formato dos ids do gateway, nada mais.
  private static func isProjectId(_ value: String) -> Bool {
    !value.isEmpty && value.count <= 64 && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
  }

  /**
   * 🗂️ OS PROJETOS DE TODOS OS SERVIDORES, para o menu mostrar numa lista só: o app pergunta `/v1/projects` a cada um
   * com o COOKIE DE LOGIN que a janela já guarda daquele endereço. ⛔ Nada novo é guardado (nem senha, nem token); quem
   * não tem login lá volta como `login` (a tela oferece "Entrar"), quem não responde, `offline`. Só lê.
   */
  private func otherProjects(excluding currentId: String, done: @escaping ([[String: Any]]) -> Void) {
    var targets: [(id: String, name: String, url: URL)] = []
    if let home, currentId != Self.localId, !stopped { targets.append((Self.localId, Self.localName, home)) }
    targets += servers.filter { $0.id != currentId }.map { ($0.id, $0.name, $0.url) }
    guard !targets.isEmpty else { return done([]) }
    WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
      let group = DispatchGroup()
      var rows = [[String: Any]](repeating: [:], count: targets.count)
      for (index, target) in targets.enumerated() {
        group.enter()
        let host = target.url.host?.lowercased() ?? ""
        let mine = cookies.filter { cookie in
          let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
          return domain == host
        }
        var request = URLRequest(url: target.url.appendingPathComponent("v1/projects"), timeoutInterval: 5)
        request.httpShouldHandleCookies = false
        for (name, value) in HTTPCookie.requestHeaderFields(with: mine) { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue("web", forHTTPHeaderField: "X-Gateway-Client")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        Self.bridgeSession.dataTask(with: request) { data, response, error in
          var row: [String: Any] = ["id": target.id, "name": target.name]
          let status = (response as? HTTPURLResponse)?.statusCode ?? 0
          if error != nil || status == 0 {
            row["state"] = "offline"
          } else if status == 401 || status == 403 {
            row["state"] = "login"
          } else if let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let list = json["result"] as? [[String: Any]] {
            row["state"] = "ok"
            row["projects"] = list.compactMap { project -> [String: Any]? in
              guard let id = project["id"] as? String, let name = project["name"] as? String else { return nil }
              var item: [String: Any] = ["id": id, "name": name]
              if let color = project["color"] as? String { item["color"] = color }
              return item
            }
          } else {
            row["state"] = "offline"
          }
          DispatchQueue.main.async {
            rows[index] = row
            group.leave()
          }
        }.resume()
      }
      group.notify(queue: .main) { done(rows) }
    }
  }

  /**
   * 🔁 PEDIDO A UM SERVIDOR (a tela de outro servidor responde por um pedido de permissão ou mensagem): o app faz a chamada
   * com o COOKIE DE LOGIN que a janela guarda daquele endereço. ⛔ Só `/v1/…`, só os métodos GET/POST/PUT/DELETE e só os
   * servidores da lista (ou este Mac): endereço livre nunca. Responde `{ status, body }`; sem login, 401; fora do ar, 0.
   */
  private func serverRequest(_ body: [String: Any], from page: URL, replyHandler: @escaping (Any?, String?) -> Void) {
    // ⚖️ A tela deste Mac e a de um servidor SALVO (quem chama já passou por `callerIsOurs`) falam com os outros servidores,
    // cada um com o login que a janela guarda dele: é a mesma pessoa vendo o que o próprio token dela vê em cada servidor.
    // ⛔ Seguem valendo a lista fechada de rotas e de campos (`BridgePolicy`) e os servidores da lista; endereço livre nunca.
    // ⛔ Escrita em OUTRO servidor vinda da página de um servidor salvo: só com a confirmação do app (`needsConfirmation`).
    let method = (body["method"] as? String ?? "").uppercased()
    let path = body["path"] as? String ?? ""
    let id = body["serverId"] as? String ?? ""
    // ⛔ Lista fechada de rotas e métodos (ver `BridgePolicy`): o que a agregação de Notificações, Mensagens e relatórios usa.
    guard BridgePolicy.routeAllowed(method: method, path: path) else { return replyHandler(nil, "recusado: rota fora da lista da ponte") }
    guard let base = id == Self.localId ? (stopped ? nil : home) : servers.first(where: { $0.id == id })?.url else { return replyHandler(nil, "Servidor não encontrado.") }
    var root = base.absoluteString
    while root.hasSuffix("/") { root.removeLast() }
    guard let url = URL(string: root + path), url.host?.lowercased() == base.host?.lowercased(), Self.port(url) == Self.port(base) else { return replyHandler(nil, "pedido inválido") }
    // ⛔ Escrita: só os campos da rota seguem (aprovar/recusar `{note}`, responder `{message, replyTo}`…); `confirm`, `value` e o resto caem.
    let filtered = BridgePolicy.filteredBody(method: method, path: path, body: body["body"])
    guard filtered.ok else { return replyHandler(nil, "recusado: corpo fora do que a ponte leva") }
    let source = server(of: page)
    if BridgePolicy.needsConfirmation(method: method, path: path, pageIsHome: isHome(page), pageServerId: source?.id, targetId: id) {
      let key = BridgePolicy.trustKey(pageServerId: source?.id, targetId: id)
      let widening = (filtered.body?["confirm"] as? [String]) ?? []
      // ⚖️ Liberado por 1 hora (só na memória do app): não pergunta de novo — exceto ampliação de acesso, que pergunta sempre.
      let trusted = (trustedUntil[key].map { $0 > Date() } ?? false) && !BridgePolicy.alwaysConfirm(path: path, body: filtered.body)
      if !trusted {
        let target = id == Self.localId ? Self.localName : (servers.first { $0.id == id }?.name ?? id)
        let alert = NSAlert()
        alert.messageText = "\(BridgePolicy.writeLabel(path: path)) em “\(target)”?"
        var text = "O pedido vem da tela de “\(source?.name ?? "outro servidor")” e vai ser feito com o seu login de “\(target)”. Confirme só se foi você quem clicou."
        if !widening.isEmpty {
          let shown = widening.prefix(12).map { "• \($0)" }.joined(separator: "\n")
          text += "\n\nAmplia o acesso em:\n\(shown)\(widening.count > 12 ? "\n• e mais \(widening.count - 12)" : "")"
        }
        alert.informativeText = text
        alert.addButton(withTitle: "Confirmar")
        alert.addButton(withTitle: "Cancelar")
        if widening.isEmpty {
          alert.showsSuppressionButton = true
          alert.suppressionButton?.title = "Não perguntar de novo por 1 hora"
        }
        guard alert.runModal() == .alertFirstButtonReturn else { return replyHandler(["status": 403, "body": ["error": "cancelado no app"]], nil) }
        if alert.suppressionButton?.state == .on { trustedUntil[key] = Date().addingTimeInterval(3600) }
      }
    }
    var payload: Data?
    if let content = filtered.body {
      guard let encoded = try? JSONSerialization.data(withJSONObject: content) else { return replyHandler(nil, "pedido inválido") }
      payload = encoded
    }
    let host = base.host?.lowercased() ?? ""
    WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
      let mine = cookies.filter { $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")) == host }
      guard !mine.isEmpty else { return DispatchQueue.main.async { replyHandler(["status": 401, "body": ["error": "login"]], nil) } }
      var request = URLRequest(url: url, timeoutInterval: 15)
      request.httpMethod = method
      request.httpShouldHandleCookies = false
      for (name, value) in HTTPCookie.requestHeaderFields(with: mine) { request.setValue(value, forHTTPHeaderField: name) }
      request.setValue("web", forHTTPHeaderField: "X-Gateway-Client")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      // ⛔ ESCRITA (só as rotas da lista passam até aqui): o gateway só aceita mudança vinda do cookie com a prova de navegador (ver `Session.Cookie`): a origem é a
      // do próprio servidor e o `X-CSRF` devolve o cookie de CSRF dele (o `gw_csrf_<porta>`, que só quem tem a sessão
      // tem). É o que a tela daquele servidor faria; o app só aceita este pedido de uma página de servidor da lista.
      if method != "GET" {
        let port = Self.port(base)
        let origin = "\(base.scheme ?? "http")://\(base.host ?? "")\(base.port.map { ":\($0)" } ?? "")"
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("\(origin)/", forHTTPHeaderField: "Referer")
        request.setValue("same-origin", forHTTPHeaderField: "Sec-Fetch-Site")
        request.setValue("cors", forHTTPHeaderField: "Sec-Fetch-Mode")
        // O nome leva a porta em que o gateway escuta: atrás de um proxy ela difere da do endereço, então vale o único que houver.
        let csrfCookies = mine.filter { $0.name.hasPrefix("gw_csrf_") }
        if let csrf = (csrfCookies.first(where: { $0.name == "gw_csrf_\(port)" }) ?? (csrfCookies.count == 1 ? csrfCookies.first : nil))?.value {
          request.setValue(csrf, forHTTPHeaderField: "X-CSRF")
        }
      }
      if let payload, method != "GET" {
        request.httpBody = payload
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      Self.bridgeSession.dataTask(with: request) { data, response, error in
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        var reply: [String: Any]
        if error != nil || status == 0 {
          reply = ["status": 0, "body": ["error": "offline"]]
        } else {
          let parsed = data.flatMap { $0.isEmpty ? nil : (try? JSONSerialization.jsonObject(with: $0, options: [.fragmentsAllowed])) }
          reply = ["status": status, "body": parsed ?? (data.flatMap { String(data: $0, encoding: .utf8) } ?? NSNull())]
        }
        DispatchQueue.main.async { replyHandler(reply, nil) }
      }.resume()
    }
  }

  @objc private func chooseServer(_ sender: NSMenuItem) {
    if let id = sender.representedObject as? String { show(id) }
  }

  /// O cadastro mora na tela deste Mac (menu da conta → Servidores).
  @objc private func manageServers(_ sender: Any?) {
    if stopped { show(Self.localId) } else if let home { web.load(URLRequest(url: home.appendingPathComponent("servers"))) }
  }

  private func rebuildServerMenu() {
    serverMenu.removeAllItems()
    let rows = [(Self.localId, Self.localName)] + servers.map { ($0.id, $0.name) }
    for (index, row) in rows.enumerated() {
      let entry = NSMenuItem(title: row.1, action: #selector(chooseServer(_:)), keyEquivalent: index < 9 ? "\(index + 1)" : "")
      entry.target = self
      entry.representedObject = row.0
      entry.state = row.0 == current ? .on : .off
      serverMenu.addItem(entry)
    }
    serverMenu.addItem(.separator())
    let manage = NSMenuItem(title: "Gerenciar servidores…", action: #selector(manageServers(_:)), keyEquivalent: "")
    manage.target = self
    serverMenu.addItem(manage)
    serverMenu.addItem(.separator())
    serverMenu.addItem(statusLine)
    for (title, action) in [("Iniciar o servidor deste Mac", #selector(startLocal(_:))), ("Parar o servidor deste Mac…", #selector(stopLocal(_:))), ("Reiniciar o servidor deste Mac…", #selector(restartLocal(_:)))] {
      let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
      entry.target = self
      serverMenu.addItem(entry)
    }
    serverMenu.addItem(.separator())
    networkItem.action = #selector(toggleNetwork(_:))
    networkItem.target = self
    serverMenu.addItem(networkItem)
    refreshStatusLine()
  }

  /// O servidor da janela é o do endereço carregado: o título e a marca do menu seguem ele, venha a troca de onde vier.
  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    // ⛔ Só endereço da web troca o servidor da janela: o `blob:` e o `about:` são da tela que os abriu, e sem isto a tela de
    // outro servidor passaria por "Este Mac" no título.
    guard let scheme = webView.url?.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return }
    guard let tab = tab(of: webView) else { return }
    tab.server = server(of: webView.url)?.id ?? Self.localId
    retitle(tab)
    rebuildServerMenu()
  }

  /// ⚖️ O login pode ter mudado (ou o cookie renovado): os ouvintes de voz conferem os cookies de novo.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { rebuildListeners() }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let failure = error as NSError
    // -999: outra navegação tomou o lugar; 102 do WebKit: virou download, ou foi para o navegador.
    guard failure.code != NSURLErrorCancelled, !(failure.domain == "WebKitErrorDomain" && failure.code == 102) else { return }
    guard let url = failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL, let server = server(of: url) else { return }
    let alert = NSAlert()
    alert.messageText = "Não consegui abrir “\(server.name)”"
    alert.informativeText = "\(server.url.absoluteString)\n\(failure.localizedDescription)"
    alert.addButton(withTitle: "Tentar de novo")
    alert.addButton(withTitle: "Cancelar")
    if alert.runModal() == .alertFirstButtonReturn { webView.load(URLRequest(url: url)) }
  }

  /// A ponte da tela (`window.webkit.messageHandlers.gatewayServers`): listar, trocar, cadastrar, remover.
  /// ⛔ Só o quadro principal de uma tela nossa fala com ela; a de outro servidor lista os nomes, troca pelo id e junta
  /// projetos e mensagens dos outros (cada um pelo próprio login) — cadastrar, remover e ver endereço é da tela deste Mac.
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
    let origin = message.frameInfo.securityOrigin
    let host = origin.host.contains(":") && !origin.host.hasPrefix("[") ? "[\(origin.host)]" : origin.host
    guard message.frameInfo.isMainFrame, !host.isEmpty,
          let page = URL(string: "\(origin.protocol)://\(host)\(origin.port == 0 ? "" : ":\(origin.port)")"),
          BridgePolicy.callerIsOurs(BridgePolicy.origin(of: page), own: ownOrigins) else { return replyHandler(nil, "recusado") }
    let manages = isHome(page)
    let body = message.body as? [String: Any] ?? [:]
    switch body["op"] as? String {
    case "list":
      break
    case "switch":
      let path = BridgePolicy.switchPath(body["path"] as? String)
      guard let id = body["id"] as? String, show(id, project: body["project"] as? String, path: path, turn: BridgePolicy.switchTurn(path: path, turn: body["turn"])) else { return replyHandler(nil, "Servidor não encontrado.") }
    case "openTab":
      // 🗂️ Cmd+clique num projeto: aba nova no servidor e no projeto pedidos, na tela em que a pessoa está.
      guard let id = body["id"] as? String else { return replyHandler(nil, "Servidor não encontrado.") }
      let source = message.webView.flatMap { tab(of: $0) }
      if id == Self.localId, stopped {
        openTab(html: Self.stoppedPage, group: BridgePolicy.tabGroup(path: "/"), from: source)
        return replyHandler(["opened": true], nil)
      }
      let path = BridgePolicy.tabPath(path: message.webView?.url?.path ?? "/")
      guard let url = address(id, project: body["project"] as? String, path: String(path.dropFirst())) else { return replyHandler(nil, "Servidor não encontrado.") }
      openTab(url: url, group: BridgePolicy.tabGroup(path: path), from: source)
      return replyHandler(["opened": true], nil)
    case "projects":
      // Os projetos dos OUTROS servidores (o da janela, a própria tela já tem): pelo login que a janela guarda de cada um.
      // Vale também na tela de um servidor salvo: a lista de projetos e de mensagens não some ao trocar de servidor.
      return otherProjects(excluding: server(of: page)?.id ?? Self.localId) { replyHandler(["servers": $0], nil) }
    case "request":
      return serverRequest(body, from: page, replyHandler: replyHandler)
    case "add":
      guard manages else { return replyHandler(nil, "O cadastro é feito na tela deste Mac.") }
      if let problem = addServer(name: body["name"] as? String ?? "", address: body["url"] as? String ?? "") { return replyHandler(nil, problem) }
    case "remove":
      guard manages else { return replyHandler(nil, "O cadastro é feito na tela deste Mac.") }
      servers.removeAll { $0.id == body["id"] as? String }
      storeServers()
    default:
      return replyHandler(nil, "operação desconhecida")
    }
    var rows: [[String: Any]] = [["id": Self.localId, "name": Self.localName, "local": true]]
    rows += servers.map { manages ? ["id": $0.id, "name": $0.name, "url": $0.url.absoluteString] : ["id": $0.id, "name": $0.name] }
    // `aggregate`: a tela pode juntar projetos e mensagens dos outros servidores (a deste Mac e a de um servidor salvo).
    replyHandler(["current": server(of: page)?.id ?? Self.localId, "manage": manages, "aggregate": true, "servers": rows], nil)
  }

  // MARK: abas: uma janela do Mac por aba, agrupadas pela tela

  @discardableResult
  private func makeTab(group: String) -> Tab {
    let settings = WKWebViewConfiguration()
    settings.websiteDataStore = .default()
    // 🔊 A voz das mensagens toca sem clique (o áudio chega pelo stream): a janela é do próprio gateway, não um site qualquer.
    settings.mediaTypesRequiringUserActionForPlayback = []
    settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "gatewayServers")
    let web = WKWebView(frame: .zero, configuration: settings)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Agents Gateway"
    window.minSize = NSSize(width: 720, height: 520)
    window.contentView = web
    window.isReleasedWhenClosed = false
    window.tabbingMode = .preferred
    window.tabbingIdentifier = group
    window.delegate = self
    let tab = Tab(window: window, web: web)
    // O título da aba é o da página ("Conversas · Logiccus"), que muda sem navegação nova (troca de projeto).
    tab.titleWatch = web.observe(\.title, options: [.new]) { [weak self, weak tab] _, _ in
      DispatchQueue.main.async { if let self, let tab { self.retitle(tab) } }
    }
    tabs.append(tab)
    return tab
  }

  private func tab(of web: WKWebView) -> Tab? { tabs.first { $0.web === web } }

  /// "<título da página>", e o nome do servidor quando não é este Mac.
  private func retitle(_ tab: Tab) {
    let page = tab.web.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Agents Gateway"
    let name = tab.server == Self.localId ? nil : servers.first { $0.id == tab.server }?.name
    tab.window.title = name.map { "\(page) — \($0)" } ?? page
  }

  /// Abre uma aba nova no grupo: junto das abas dele, se já houver uma janela do grupo; senão, numa janela nova.
  private func openTab(url: URL? = nil, html: String? = nil, group: String, from source: Tab?) {
    let tab = makeTab(group: group)
    if let sibling = tabs.last(where: { $0 !== tab && $0.window.tabbingIdentifier == group && $0.window.isVisible }) {
      sibling.window.addTabbedWindow(tab.window, ordered: .above)
    } else if let source, source.window.isVisible {
      tab.window.setFrame(source.window.frame.offsetBy(dx: 28, dy: -28), display: false)
    } else {
      tab.window.center()
    }
    if let url { tab.web.load(URLRequest(url: url)) } else if let html { tab.web.loadHTMLString(html, baseURL: nil) }
    tab.window.makeKeyAndOrderFront(nil)
  }

  /// O projeto da aba (o que a tela guarda para ELA), para a aba nova abrir no mesmo. Só o formato de id passa.
  private func projectOf(_ web: WKWebView, done: @escaping (String?) -> Void) {
    web.evaluateJavaScript("sessionStorage.getItem('gw.project') || localStorage.getItem('gw.project')") { value, _ in
      done((value as? String).flatMap { Self.isProjectId($0) ? $0 : nil })
    }
  }

  /// O link do gateway aberto com Cmd (ou por `window.open`): aba nova no grupo da tela de destino. No mesmo servidor, ela
  /// herda o projeto da aba de origem (a menos que o link já diga qual).
  private func openLink(_ url: URL, from web: WKWebView) {
    let source = tab(of: web)
    let sameServer = BridgePolicy.origin(of: url) == BridgePolicy.origin(of: web.url)
    projectOf(web) { project in
      var target = url
      if sameServer, let project, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.queryItems?.contains(where: { $0.name == "project" }) != true {
        parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "project", value: project)]
        target = parts.url ?? url
      }
      self.openTab(url: target, group: BridgePolicy.tabGroup(path: url.path), from: source)
    }
  }

  /// ⌘T (e o "+" da barra de abas): aba nova na mesma janela, na mesma tela e no mesmo projeto.
  @objc private func newTab(_ sender: Any?) {
    guard let source = front ?? tabs.first else { return }
    let group = source.window.tabbingIdentifier
    guard let url = source.web.url, url.host != nil, isOurs(url), var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      if !(stopped && current == Self.localId), let url = address(current) { openTab(url: url, group: group, from: source) } else { openTab(html: stopped ? Self.stoppedPage : Self.waiting, group: group, from: source) }
      return
    }
    projectOf(source.web) { project in
      parts.percentEncodedPath = BridgePolicy.tabPath(path: url.path)
      parts.queryItems = project.map { [URLQueryItem(name: "project", value: $0)] }
      parts.fragment = nil
      self.openTab(url: parts.url ?? url, group: group, from: source)
    }
  }

  @objc func newWindowForTab(_ sender: Any?) { newTab(sender) }

  /// O submenu "Dividir com…": refeito a cada abertura, com as outras janelas (a aba que está à mostra em cada uma).
  private let splitMenu = NSMenu(title: "Dividir com")

  private func fillSplitMenu() {
    splitMenu.removeAllItems()
    let mine = (front ?? tabs.first)?.window
    // As abas da MESMA janela também entram: na divisão, a escolhida sai do grupo e vira janela própria.
    let siblings = mine?.tabbedWindows ?? []
    let others = tabs.filter { $0.window !== mine && ($0.window.isVisible || siblings.contains($0.window)) }
    guard !others.isEmpty else {
      splitMenu.addItem(NSMenuItem(title: "Nenhuma outra janela aberta", action: nil, keyEquivalent: ""))
      return
    }
    for tab in others {
      let entry = NSMenuItem(title: tab.window.title, action: #selector(splitWith(_:)), keyEquivalent: "")
      entry.target = self
      entry.representedObject = tab.window
      splitMenu.addItem(entry)
    }
  }

  /// ◧ A janela da frente na metade esquerda da tela e a escolhida na direita. É a divisão simples: depois disso cada uma
  /// muda de tamanho sozinha (a divisória que move as duas juntas é a da tela cheia do próprio Mac, no botão verde).
  @objc private func splitWith(_ sender: NSMenuItem) {
    guard let left = window, let right = sender.representedObject as? NSWindow, let screen = left.screen ?? NSScreen.main else { return }
    let area = screen.visibleFrame
    let half = (area.width / 2).rounded(.down)
    // Aba da mesma janela: sai do grupo antes (senão as duas dividem o mesmo quadro).
    if left.tabbedWindows?.contains(right) ?? false { left.tabGroup?.removeWindow(right) }
    right.setFrame(NSRect(x: area.minX + half, y: area.minY, width: area.width - half, height: area.height), display: true, animate: true)
    left.setFrame(NSRect(x: area.minX, y: area.minY, width: half, height: area.height), display: true, animate: true)
    right.orderFront(nil)
    left.makeKeyAndOrderFront(nil)
  }

  func windowDidBecomeKey(_ notification: Notification) {
    guard let window = notification.object as? NSWindow, let tab = tabs.first(where: { $0.window === window }) else { return }
    front = tab
    rebuildServerMenu()
  }

  /// ⚖️ A ÚLTIMA aba não fecha de verdade: some, como a janela de antes (o ícone segue lendo e o Dock a traz de volta).
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard tabs.count > 1 else {
      sender.orderOut(nil)
      return false
    }
    return true
  }

  func windowWillClose(_ notification: Notification) {
    guard let window = notification.object as? NSWindow, tabs.count > 1, let index = tabs.firstIndex(where: { $0.window === window }) else { return }
    let tab = tabs.remove(at: index)
    tab.titleWatch?.invalidate()
    tab.web.configuration.userContentController.removeScriptMessageHandler(forName: "gatewayServers", contentWorld: .page)
    tab.web.stopLoading()
    if front === tab { front = tabs.last }
  }

  // MARK: navegação: os gateways (o daqui e os cadastrados) aqui; o resto no navegador

  /// ⛔ Só a origem EXATA (esquema, host e porta) do servidor deste Mac ou de um salvo abre na janela: outra porta em
  /// localhost/127.0.0.1 (um link de agente) vai ao navegador, sem o cookie de sessão nem a ponte.
  private func isOurs(_ url: URL?) -> Bool { BridgePolicy.opensInside(url, own: ownOrigins) }

  /// ⛔ Para o navegador só vai endereço da web (e o `mailto:`). Sem isto, a página — a de outro servidor, ou o link que um
  /// agente escreveu — abriria um arquivo deste Mac (`file:`) ou o esquema de qualquer app, sem ninguém confirmar.
  private func openOutside(_ url: URL) {
    if Self.opensOutside(url) { NSWorkspace.shared.open(url) }
  }

  private static func opensOutside(_ url: URL) -> Bool { ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if action.shouldPerformDownload { return decisionHandler(.download) }
    // 🗂️ Cmd+clique num link do gateway: aba nova (a tela trata o clique normal; com Cmd, o link segue para cá).
    if action.navigationType == .linkActivated, action.modifierFlags.contains(.command), let url = action.request.url, isOurs(url), url.host != nil {
      openLink(url, from: webView)
      return decisionHandler(.cancel)
    }
    if let url = action.request.url, !isOurs(url), action.targetFrame?.isMainFrame != false {
      openOutside(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
    decisionHandler(disposition.lowercased().hasPrefix("attachment") || !response.canShowMIMEType ? .download : .allow)
  }

  /// `window.open` e `target=_blank`: o do gateway numa aba nova; o de fora, no navegador.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url {
      if isOurs(url), url.host != nil { openLink(url, from: webView) } else if isOurs(url) { webView.load(action.request) } else { openOutside(url) }
    }
    return nil
  }

  // MARK: downloads (o arquivo que o agente entrega, o export do catálogo)

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
    let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
    var target = folder.appendingPathComponent(Self.fileName(suggestedFilename))
    let base = target.deletingPathExtension().lastPathComponent, ext = target.pathExtension
    var index = 1
    while FileManager.default.fileExists(atPath: target.path) {
      target = folder.appendingPathComponent(ext.isEmpty ? "\(base) (\(index))" : "\(base) (\(index)).\(ext)")
      index += 1
    }
    completionHandler(target)
    downloads[ObjectIdentifier(download)] = target
  }

  private var downloads: [ObjectIdentifier: URL] = [:]

  /// O nome vem da resposta do servidor: só o último pedaço do caminho, e nunca um arquivo oculto.
  private static func fileName(_ suggested: String) -> String {
    var name = (suggested as NSString).lastPathComponent
    while name.hasPrefix(".") { name.removeFirst() }
    return name.isEmpty || name == "/" ? "arquivo" : name
  }

  /// Como no navegador: o que foi baixado leva a marca de quarentena, e o macOS confere antes de abrir um programa.
  private static func quarantine(_ file: URL) {
    var file = file
    var values = URLResourceValues()
    values.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeWebDownload as String, kLSQuarantineAgentNameKey as String: "Agents Gateway"]
    try? file.setResourceValues(values)
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard let target = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
    Self.quarantine(target)
    NSWorkspace.shared.activateFileViewerSelecting([target])
  }

  // MARK: anexos e diálogos da página

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.canChooseFiles = true
    completionHandler(panel.runModal() == .OK ? panel.urls : nil)
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.runModal()
    completionHandler()
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancelar")
    completionHandler(alert.runModal() == .alertFirstButtonReturn)
  }

  // MARK: menus (sem o menu Editar, ⌘C/⌘V não funcionam na página)

  private func buildMenu() {
    let main = NSMenu()
    func submenu(_ title: String, _ items: [NSMenuItem]) {
      let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
      let menu = NSMenu(title: title)
      items.forEach(menu.addItem)
      holder.submenu = menu
      main.addItem(holder)
    }
    func item(_ title: String, _ action: Selector?, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let entry = NSMenuItem(title: title, action: action, keyEquivalent: key)
      entry.keyEquivalentModifierMask = modifiers
      entry.target = target
      return entry
    }
    submenu("Agents Gateway", [
      item("Sobre o Agents Gateway", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
      .separator(),
      item("Trocar a pasta de trabalho…", #selector(changeFolder(_:)), "", target: self),
      .separator(),
      item("Ocultar o Agents Gateway", #selector(NSApplication.hide(_:)), "h"),
      item("Ocultar os outros", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
      .separator(),
      item("Sair do Agents Gateway", #selector(NSApplication.terminate(_:)), "q"),
    ])
    submenu("Editar", [
      item("Desfazer", Selector(("undo:")), "z"),
      item("Refazer", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      item("Recortar", #selector(NSText.cut(_:)), "x"),
      item("Copiar", #selector(NSText.copy(_:)), "c"),
      item("Colar", #selector(NSText.paste(_:)), "v"),
      item("Selecionar tudo", #selector(NSText.selectAll(_:)), "a"),
    ])
    // ⌘1 é "Este Mac", ⌘2… os cadastrados (menu Servidor): o Início ficou com ⇧⌘H.
    submenu("Visualizar", [
      item("Início", #selector(goHome(_:)), "h", [.command, .shift], target: self),
      item("Recarregar", #selector(reload(_:)), "r", target: self),
      .separator(),
      item("Voltar", #selector(WKWebView.goBack(_:)), "["),
      item("Avançar", #selector(WKWebView.goForward(_:)), "]"),
    ])
    let holder = NSMenuItem(title: serverMenu.title, action: nil, keyEquivalent: "")
    holder.submenu = serverMenu
    serverMenu.delegate = self
    main.addItem(holder)
    rebuildServerMenu()
    submenu("Janela", [
      item("Nova aba", #selector(newTab(_:)), "t", target: self),
      {
        let holder = NSMenuItem(title: "Dividir com", action: nil, keyEquivalent: "")
        holder.submenu = self.splitMenu
        self.splitMenu.delegate = self
        return holder
      }(),
      .separator(),
      item("Minimizar", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Fechar", #selector(NSWindow.performClose(_:)), "w"),
    ])
    NSApp.mainMenu = main
    // O menu Janela é o do Mac: ele põe ali as abas, "Mostrar barra de abas" e a lista de janelas.
    NSApp.windowsMenu = main.items.last?.submenu
  }

  // MARK: voz (estado)

  fileprivate let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  fileprivate let voiceMenu = NSMenu(title: "Voz")
  fileprivate var listeners: [String: VoiceListener] = [:]
  fileprivate var voiceQueue: [VoiceItem] = []
  fileprivate var voicePlayer: AVAudioPlayer?
  fileprivate var voiceLast: VoiceItem?
  fileprivate var voiceRecent: [VoiceItem] = []

  private static let stoppedPage = """
  <html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#09090b;color:#a1a1aa;font:15px/1.6 -apple-system">
  <div style="text-align:center;max-width:460px;padding:24px"><div style="font-size:28px;color:#71717a;margin-bottom:8px">◎</div>
  <div style="color:#e4e4e7;font-size:17px;margin-bottom:10px">O servidor deste Mac está parado</div>
  Para voltar: menu <b>Servidor → Iniciar o servidor deste Mac</b>.<br><br>
  Para atualizar o app: saia dele (⌘Q), arraste a versão nova para a pasta Aplicativos e abra.</div>
  </body></html>
  """

  private static let waiting = """
  <html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#09090b;color:#a1a1aa;font:15px -apple-system">
  <div style="text-align:center"><div style="font-size:28px;color:#6ee7b7;margin-bottom:8px">◉</div>Iniciando o Agents Gateway…</div>
  </body></html>
  """
}

// MARK: voz

/// Uma mensagem de agente: a que chegou (`audio == nil`) ou a que está pronta para tocar.
struct VoiceItem {
  let serverId: String
  let serverName: String
  let conversationId: String
  let messageId: String
  let label: String
  var agent = ""
  var audio: Data?
  var rate = 1.0
}

struct VoiceHooks {
  let changed: () -> Void
  let speak: (VoiceItem) -> Void
  let record: (VoiceItem) -> Void
  let enabled: () -> Bool
  /// 📡 Evento do servidor que a tela pode querer (`message.created`, `catalog.changed`): serverId, nome, tipo, dados.
  let event: (String, String, String, Any) -> Void
}

/**
 * 🔊 UM OUVINTE POR SERVIDOR: mantém aberto o SSE `/v1/conversations/events` com o COOKIE DE LOGIN que a janela já guarda
 * (⛔ nada novo é guardado: nem senha, nem token) e, a cada `message.created`, pede o áudio que o gateway gera.
 * ⚖️ Só se fala o que chegou DEPOIS da conexão: nada antigo é lido ao abrir. Tudo roda na thread principal.
 */
final class VoiceListener: NSObject, URLSessionDataDelegate {
  enum State { case connecting, listening, login, offline }
  struct Prefs { var enabled: Bool; var engine: Bool; var rate: Double; var minLevel: Int }

  let id: String, name: String, base: URL, cookie: String
  private(set) var state = State.connecting
  private(set) var prefs: Prefs?
  private(set) var unread = 0
  private(set) var started = false
  private let hooks: VoiceHooks
  private var session: URLSession?, task: URLSessionDataTask?, retry: DispatchWorkItem?
  private var buffer = Data(), backoff = 5.0, prefsAt = Date.distantPast
  private var connectedAt = Date(), anchored = false, seen = Set<String>(), stopped = false
  private static let httpDate: DateFormatter = {
    let format = DateFormatter()
    format.locale = Locale(identifier: "en_US_POSIX")
    format.timeZone = TimeZone(identifier: "GMT")
    format.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
    return format
  }()

  init(id: String, name: String, base: URL, cookie: String, hooks: VoiceHooks) {
    (self.id, self.name, self.base, self.cookie, self.hooks) = (id, name, base, cookie, hooks)
  }

  static func level(_ text: String?) -> Int { text == "urgent" ? 2 : text == "attention" ? 1 : 0 }

  /// Um pedaço de caminho seguro (o id vem do servidor).
  static func seg(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? ""
  }

  func start() { started = true; connect() }

  func stop() {
    stopped = true
    retry?.cancel()
    session?.invalidateAndCancel()
    session = nil
    task = nil
  }

  private func request(_ path: String, accept: String, timeout: TimeInterval) -> URLRequest {
    var root = base.absoluteString
    while root.hasSuffix("/") { root.removeLast() }
    var request = URLRequest(url: URL(string: root + "/v1/" + path) ?? base, timeoutInterval: timeout)
    request.httpShouldHandleCookies = false
    if !cookie.isEmpty { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
    request.setValue("web", forHTTPHeaderField: "X-Gateway-Client")
    request.setValue(accept, forHTTPHeaderField: "Accept")
    return request
  }

  private func fetch(_ path: String, accept: String = "application/json", timeout: TimeInterval = 15, _ done: @escaping (Int, Data?) -> Void) {
    URLSession.shared.dataTask(with: request(path, accept: accept, timeout: timeout)) { data, response, _ in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      DispatchQueue.main.async { if !self.stopped { done(status, data) } }
    }.resume()
  }

  private func result(_ data: Data?) -> [String: Any]? {
    (data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])?["result"] as? [String: Any]
  }

  private func connect() {
    guard !stopped else { return }
    buffer = Data()
    let config = URLSessionConfiguration.default
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    let session = URLSession(configuration: config, delegate: self, delegateQueue: OperationQueue.main)
    self.session = session
    // O servidor manda `: ping` a cada 15 s: 60 s sem um byte é conexão morta.
    task = session.dataTask(with: request("conversations/events", accept: "text/event-stream", timeout: 60))
    task?.resume()
  }

  private func retryLater(_ delay: TimeInterval) {
    session?.invalidateAndCancel()
    session = nil
    task = nil
    let work = DispatchWorkItem { [weak self] in self?.connect() }
    retry = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func fail(_ next: State) {
    state = next
    // Sem login: confere a cada 60 s (a pessoa pode entrar pela janela). Fora do ar: 5 s → 60 s.
    let delay = next == .login ? 60 : backoff
    if next != .login { backoff = min(backoff * 2, 60) }
    retryLater(delay)
    hooks.changed()
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard dataTask === task, !stopped else { return completionHandler(.cancel) }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200 else {
      completionHandler(.cancel)
      return fail(status == 401 || status == 403 ? .login : .offline)
    }
    completionHandler(.allow)
    state = .listening
    backoff = 5
    // ⚖️ O marco é o RELÓGIO DO SERVIDOR (cabeçalho `Date`), não o do Mac: relógio torto não lê mensagem velha nem perde
    // a nova. E só na primeira conexão: o que chegou durante uma queda é lido na volta.
    if !anchored {
      let server = ((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Date")).flatMap { Self.httpDate.date(from: $0) }
      connectedAt = (server ?? Date()).addingTimeInterval(-1)
      anchored = true
    }
    refreshPrefs()
    fetch("messages") { status, data in
      if status == 200, let count = self.result(data)?["unread"] as? Int { self.unread = count; self.hooks.changed() }
    }
    hooks.changed()
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard dataTask === task else { return }
    buffer.append(data)
    let separator = Data("\n\n".utf8)
    while let end = buffer.range(of: separator) {
      let frame = Data(buffer[buffer.startIndex..<end.lowerBound])
      buffer.removeSubrange(buffer.startIndex..<end.upperBound)
      parse(frame)
    }
  }

  func urlSession(_ session: URLSession, task finished: URLSessionTask, didCompleteWithError error: Error?) {
    guard finished === task, !stopped else { return }
    fail(.offline)
  }

  private func parse(_ frame: Data) {
    var event = "", payload = ""
    for line in String(decoding: frame, as: UTF8.self).split(separator: "\n") where !line.hasPrefix(":") {
      if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in: .whitespacesAndNewlines) }
      if line.hasPrefix("data:") { payload += line.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    // 📡 A tela recebe também os eventos de aviso e de pedido de permissão, de qualquer servidor (a voz segue só em `message.created`).
    if event == "message.created" || event == "catalog.changed" {
      let data = (try? JSONSerialization.jsonObject(with: Data(payload.utf8), options: [.fragmentsAllowed])) ?? [String: Any]()
      hooks.event(id, name, event, data)
    }
    guard event == "message.created", let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
          let conversation = json["conversationId"] as? String else { return }
    if let count = json["unread"] as? Int { unread = count; hooks.changed() }
    let go = { self.read(conversation) }
    if Date().timeIntervalSince(prefsAt) > 60 { refreshPrefs(go) } else { go() }
  }

  private func refreshPrefs(_ then: (() -> Void)? = nil) {
    fetch("me/voice") { status, data in
      if status == 200, let reply = self.result(data) {
        let engine = reply["engine"] as? [String: Any]
        self.prefs = Prefs(enabled: reply["enabled"] as? Bool ?? false, engine: engine?["available"] as? Bool ?? false,
                           rate: reply["rate"] as? Double ?? 1, minLevel: Self.level(reply["minLevel"] as? String))
        self.prefsAt = Date()
        self.hooks.changed()
      }
      then?()
    }
  }

  /// Lê a conversa, separa as mensagens de agente novas (depois da conexão, ainda não vistas) e fala as que valem.
  private func read(_ conversation: String) {
    fetch("messages/" + Self.seg(conversation)) { status, data in
      guard status == 200, let list = self.result(data)?["messages"] as? [[String: Any]] else { return }
      let fractional = ISO8601DateFormatter()
      fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      let plain = ISO8601DateFormatter()
      let fresh = list.compactMap { message -> (id: String, label: String, agent: String, level: Int, at: Date)? in
        guard message["from"] as? String == "agent", let id = message["id"] as? String, !self.seen.contains(id),
              let stamp = message["createdAt"] as? String, let at = fractional.date(from: stamp) ?? plain.date(from: stamp),
              at > self.connectedAt else { return nil }
        let title = (message["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? String((message["body"] as? String ?? "").prefix(40))
        return (id, title, message["agentId"] as? String ?? "", Self.level(message["level"] as? String), at)
      }.sorted { $0.at < $1.at }
      guard !fresh.isEmpty else { return }
      for message in fresh {
        self.seen.insert(message.id)
        self.hooks.record(VoiceItem(serverId: self.id, serverName: self.name, conversationId: conversation, messageId: message.id, label: message.label, agent: message.agent))
      }
      guard let prefs = self.prefs, prefs.enabled, prefs.engine, self.hooks.enabled() else { return }
      // Um áudio de cada vez, do mais antigo ao mais novo: a ordem da fila é a da conversa.
      func next(_ rest: ArraySlice<(id: String, label: String, agent: String, level: Int, at: Date)>) {
        guard let message = rest.first else { return }
        guard message.level >= prefs.minLevel else { return next(rest.dropFirst()) }
        self.fetch("messages/\(Self.seg(conversation))/\(Self.seg(message.id))/speech", accept: "audio/mpeg", timeout: 60) { status, audio in
          if status == 200, let audio, !audio.isEmpty {
            self.hooks.speak(VoiceItem(serverId: self.id, serverName: self.name, conversationId: conversation, messageId: message.id,
                                       label: message.label, agent: message.agent, audio: audio, rate: prefs.rate))
          } else if status == 409 {
            self.prefs?.engine = false
            self.hooks.changed()
          }
          next(rest.dropFirst())
        }
      }
      next(fresh[...])
    }
  }
}

extension AppDelegate {
  fileprivate var voiceOn: Bool { UserDefaults.standard.object(forKey: "voiceOn") as? Bool ?? true }

  fileprivate func setupVoice() {
    statusItem.button?.toolTip = "Agents Gateway — voz"
    voiceMenu.delegate = self
    statusItem.menu = voiceMenu
    updateVoiceIcon()
    // 🔔 O aviso do macOS no começo de cada leitura: o sistema pergunta uma vez se pode; recusou, só não aparece.
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    center.requestAuthorization(options: [.alert]) { _, _ in }
  }

  /// O que está sendo lido, numa linha: "Zeus · Preciso do acesso" (o agente some quando não veio).
  fileprivate static func readingLine(_ item: VoiceItem) -> String {
    item.agent.isEmpty ? item.label : "\(item.agent.prefix(1).uppercased() + item.agent.dropFirst()) · \(item.label)"
  }

  private func announce(_ item: VoiceItem) {
    let content = UNMutableNotificationContent()
    content.title = "🔊 \(Self.readingLine(item))"
    content.subtitle = item.serverName
    content.userInfo = ["serverId": item.serverId, "conversationId": item.conversationId]
    content.threadIdentifier = "voice"
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "voice-\(item.serverId)-\(item.messageId)", content: content, trigger: nil))
  }

  // Com o app na frente, o aviso aparece também (o padrão do macOS seria escondê-lo).
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    done([.banner, .list])
  }

  /// Clicou no aviso: abre a mensagem no servidor dela.
  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    let info = response.notification.request.content.userInfo
    if let server = info["serverId"] as? String, let conversation = info["conversationId"] as? String {
      DispatchQueue.main.async {
        self.show(server, path: "messages/" + VoiceListener.seg(conversation))
        self.showWindow()
      }
    }
    done()
  }

  /// ⚖️ O conjunto de ouvintes segue `servers`, o servidor deste Mac e o login da janela. Quem não mudou (mesmo endereço e
  /// mesmo cookie) segue como está, sem perder o instante de conexão.
  fileprivate func rebuildListeners() {
    guard !tabs.isEmpty else { return }
    var targets: [(id: String, name: String, url: URL)] = []
    if let home, !stopped { targets.append((Self.localId, Self.localName, home)) }
    targets += servers.map { ($0.id, $0.name, $0.url) }
    let hooks = VoiceHooks(
      changed: { [weak self] in self?.updateVoiceIcon() },
      speak: { [weak self] in self?.speak($0) },
      record: { [weak self] item in
        guard let self else { return }
        self.voiceRecent.removeAll { $0.serverId == item.serverId && $0.messageId == item.messageId }
        self.voiceRecent = Array(([item] + self.voiceRecent).prefix(8))
      },
      enabled: { [weak self] in self?.voiceOn ?? false },
      event: { [weak self] serverId, serverName, type, data in self?.forwardEvent(serverId: serverId, serverName: serverName, type: type, data: data) })
    WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
      DispatchQueue.main.async {
        var next: [String: VoiceListener] = [:]
        for target in targets {
          let host = target.url.host?.lowercased() ?? ""
          let mine = cookies.filter { $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")) == host }
          let header = HTTPCookie.requestHeaderFields(with: mine)["Cookie"] ?? ""
          if let old = self.listeners[target.id], old.base == target.url, old.name == target.name, old.cookie == header {
            next[target.id] = old
          } else {
            self.listeners[target.id]?.stop()
            next[target.id] = VoiceListener(id: target.id, name: target.name, base: target.url, cookie: header, hooks: hooks)
          }
        }
        for (id, listener) in self.listeners where next[id] == nil { listener.stop() }
        self.listeners = next
        for listener in next.values where !listener.started { listener.start() }
        self.updateVoiceIcon()
      }
    }
  }

  /// 📡 Repassa o evento à tela: `window.__gatewayServerEvent?.({ serverId, serverName, type, data, current })`.
  /// `current` diz se é o servidor da janela (a tela já tem o fluxo próprio dele).
  fileprivate func forwardEvent(serverId: String, serverName: String, type: String, data: Any) {
    // ⛔ Só a tela deste Mac ou a do servidor salvo da janela recebe; e só o que a web usa (sem o conteúdo do evento).
    // 🗂️ Cada aba confere a própria página: a deste Mac, ou a do servidor salvo que está NELA.
    for tab in tabs {
      guard let pageUrl = tab.web.url else { continue }
      let page = BridgePolicy.origin(of: pageUrl)
      let shown = server(of: pageUrl) != nil ? page : nil
      guard BridgePolicy.mayReceiveEvents(page: page, home: home.flatMap { BridgePolicy.origin(of: $0) }, current: shown) else { continue }
      let payload: [String: Any] = ["serverId": serverId, "serverName": serverName, "type": type, "current": serverId == tab.server]
      guard let json = try? JSONSerialization.data(withJSONObject: payload), let text = String(data: json, encoding: .utf8) else { continue }
      tab.web.evaluateJavaScript("window.__gatewayServerEvent?.(\(text))", completionHandler: nil)
    }
  }

  fileprivate func updateVoiceIcon() {
    let unread = listeners.values.reduce(0) { $0 + $1.unread }
    let symbol = voicePlayer != nil ? "speaker.wave.2.fill" : unread > 0 ? "waveform.badge.exclamationmark" : "waveform"
    // `waveform.badge.exclamationmark` é do macOS 13: no 12 cai no `waveform`, e o número ao lado mostra as não lidas.
    let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Agents Gateway — voz") ?? NSImage(systemSymbolName: "waveform", accessibilityDescription: "Agents Gateway — voz")
    image?.isTemplate = true
    statusItem.button?.image = image
    statusItem.button?.imagePosition = .imageLeft
    // 🔊 Lendo: o agente e o título ao lado do ícone (curto; o menu tem o completo).
    if voicePlayer != nil, let item = voiceLast {
      let line = Self.readingLine(item)
      statusItem.button?.title = " " + (line.count > 32 ? line.prefix(31) + "…" : line)
    } else {
      statusItem.button?.title = unread > 0 ? " \(unread)" : ""
    }
  }

  // ⚖️ Uma fila só para todos os servidores: toca em sequência, nunca sobreposto.
  fileprivate func speak(_ item: VoiceItem) {
    voiceQueue.append(item)
    if voicePlayer == nil { playNext() }
  }

  private func playNext() {
    while !voiceQueue.isEmpty {
      let item = voiceQueue.removeFirst()
      guard let data = item.audio, let player = try? AVAudioPlayer(data: data) else { continue }
      player.delegate = self
      player.enableRate = true
      player.prepareToPlay()
      player.rate = Float(min(max(item.rate, 0.5), 2))
      voiceLast = item
      voicePlayer = player
      if player.play() {
        announce(item)
        return updateVoiceIcon()
      }
    }
    voicePlayer = nil
    updateVoiceIcon()
  }

  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    if player === voicePlayer { playNext() }
  }

  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    if player === voicePlayer { playNext() }
  }

  @objc fileprivate func stopVoice(_ sender: Any?) {
    voiceQueue.removeAll()
    voicePlayer?.stop()
    voicePlayer = nil
    updateVoiceIcon()
  }

  @objc fileprivate func repeatVoice(_ sender: Any?) {
    guard let last = voiceLast else { return }
    stopVoice(nil)
    speak(last)
  }

  @objc fileprivate func toggleVoice(_ sender: Any?) {
    UserDefaults.standard.set(!voiceOn, forKey: "voiceOn")
  }

  fileprivate func showWindow() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  @objc fileprivate func openVoiceServer(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    show(id)
    showWindow()
  }

  @objc fileprivate func openVoiceItem(_ sender: NSMenuItem) {
    guard let item = sender.representedObject as? VoiceItem else { return }
    show(item.serverId, path: "messages/" + VoiceListener.seg(item.conversationId))
    showWindow()
  }

  /// O menu do ícone é refeito a cada abertura.
  func menuNeedsUpdate(_ menu: NSMenu) {
    if menu === splitMenu { return fillSplitMenu() }
    guard menu === voiceMenu else { return }
    menu.removeAllItems()
    @discardableResult
    func add(_ title: String, _ action: Selector?, object: Any? = nil, on: Bool = false) -> NSMenuItem {
      let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
      entry.target = self
      entry.representedObject = object
      entry.state = on ? .on : .off
      menu.addItem(entry)
      return entry
    }
    if voicePlayer != nil, let item = voiceLast {
      add("Lendo agora", nil)
      add("   🔊 \(item.serverName) · \(Self.readingLine(item))", #selector(openVoiceItem(_:)), object: item)
      if !voiceQueue.isEmpty { add("   Na fila: \(voiceQueue.count)", nil) }
      menu.addItem(.separator())
    }
    add("Ler mensagens em voz alta", #selector(toggleVoice(_:)), on: voiceOn)
    add("Parar", #selector(stopVoice(_:)))
    add("Repetir a última", #selector(repeatVoice(_:)))
    menu.addItem(.separator())
    add("Últimas mensagens", nil)
    if voiceRecent.isEmpty { add("   nada ainda", nil) }
    for item in voiceRecent { add("   \(item.serverName) · \(item.label)", #selector(openVoiceItem(_:)), object: item) }
    menu.addItem(.separator())
    for (id, name) in [(Self.localId, Self.localName)] + servers.map({ ($0.id, $0.name) }) {
      var text = "conectando"
      var action: Selector?
      if id == Self.localId && (stopped || home == nil) {
        text = stopped ? "parado" : "iniciando"
      } else if let listener = listeners[id] {
        switch listener.state {
        case .listening: text = listener.prefs?.enabled == false ? "voz desligada no Perfil" : listener.prefs?.engine == false ? "sem voz configurada" : "ouvindo"
        case .login: (text, action) = ("entrar", #selector(openVoiceServer(_:)))
        case .offline: text = "sem resposta"
        case .connecting: break
        }
      }
      add("\(name) — \(text)", action, object: id)
    }
    menu.addItem(.separator())
    add("Abrir o Agents Gateway", #selector(showWindowAction(_:)))
    add("Sair do Agents Gateway", #selector(NSApplication.terminate(_:))).target = NSApp
  }

  @objc fileprivate func showWindowAction(_ sender: Any?) { showWindow() }
}

// `--server`: o LaunchAgent roda o PRÓPRIO executável do app (não o `zsh`), para os Itens de Início do macOS mostrarem o
// nome e o ícone do app; daqui, vira o `run-server.sh` (o processo é substituído, sem janela).
if CommandLine.arguments.contains("--server") {
  let script = Bundle.main.resourceURL!.appendingPathComponent("run-server.sh").path
  let parts: [String] = ["/bin/zsh", script]
  var args: [UnsafeMutablePointer<CChar>?] = parts.map { strdup($0) }
  args.append(nil)
  execv("/bin/zsh", args)
  perror("execv")
  exit(1)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
