// Testes da política da ponte. Rodar: installers/macos/test-bridge.sh  (swiftc BridgePolicy.swift BridgePolicyTests.swift)
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) {
  if !ok { failures += 1; print("FALHOU: \(what)") }
}

let home = URL(string: "http://localhost:3210/")!
let saved = [URL(string: "https://gw.exemplo.com/")!, URL(string: "http://192.168.0.5:3210/")!]
let own = BridgePolicy.ownOrigins(home: home, saved: saved)
let allow = { (method: String, path: String) in BridgePolicy.routeAllowed(method: method, path: path) }

// Abas: o grupo e o caminho da aba nova
check(BridgePolicy.tabGroup(path: "/") == "conversations", "a caixa é Conversas")
check(BridgePolicy.tabGroup(path: "/c/gw_1") == "conversations", "a conversa é Conversas")
check(BridgePolicy.tabGroup(path: "/messages/gw_1") == "conversations", "as mensagens são Conversas")
check(BridgePolicy.tabGroup(path: "/agents/zeus") == "agents", "agente é Agentes")
check(BridgePolicy.tabGroup(path: "/settings") == "settings", "configurações")
check(BridgePolicy.tabGroup(path: "/models/x") == "settings", "o resto é Configurações")
check(BridgePolicy.tabPath(path: "/c/gw_1") == "/", "a aba nova de uma conversa abre a caixa")
check(BridgePolicy.tabPath(path: "/messages/gw_1") == "/messages", "a de mensagens abre a lista")
check(BridgePolicy.tabPath(path: "/agents/zeus") == "/agents", "a de um agente abre a lista de agentes")
check(BridgePolicy.tabPath(path: "/models/x") == "/models", "a de configurações abre a raiz da tela")

// Origem
check(!BridgePolicy.opensInside(URL(string: "http://localhost:9999/x"), own: own), "localhost:9999 não é nosso")
check(!BridgePolicy.opensInside(URL(string: "http://127.0.0.1:3210/"), own: own), "127.0.0.1 não é o host de home")
check(BridgePolicy.opensInside(URL(string: "http://localhost:3210/agents"), own: own), "home é nosso")
check(BridgePolicy.opensInside(URL(string: "https://gw.exemplo.com/a"), own: own), "servidor salvo é nosso")
check(BridgePolicy.opensInside(URL(string: "https://gw.exemplo.com:443/a"), own: own), "porta padrão explícita")
check(!BridgePolicy.opensInside(URL(string: "http://gw.exemplo.com/a"), own: own), "https salvo não vale em http")
check(!BridgePolicy.opensInside(URL(string: "https://gw.exemplo.com:8443/a"), own: own), "outra porta do mesmo host")
check(!BridgePolicy.opensInside(URL(string: "https://evil.com/"), own: own), "host estranho")
check(!BridgePolicy.opensInside(URL(string: "file:///etc/hosts"), own: own), "file: fora")
check(BridgePolicy.opensInside(URL(string: "about:blank"), own: own), "about: segue")
check(BridgePolicy.opensInside(URL(string: "blob:http://localhost:3210/abc"), own: own), "blob: segue")
check(BridgePolicy.opensInside(URL(string: "data:text/html,x"), own: own), "data: segue")
let upgrade = BridgePolicy.ownOrigins(home: nil, saved: [URL(string: "http://servidor.local/")!])
check(upgrade.contains("https://servidor.local:443"), "http sem porta sobe para https")

// Quem chama a ponte
let page = BridgePolicy.origin(of: URL(string: "http://localhost:3210/x"))
check(BridgePolicy.callerIsOurs(page, own: own), "página home é aceita")
check(BridgePolicy.callerIsOurs(BridgePolicy.origin(scheme: "https", host: "gw.exemplo.com", port: 0), own: own), "página salva é aceita")
check(!BridgePolicy.callerIsOurs(BridgePolicy.origin(scheme: "http", host: "localhost", port: 9999), own: own), "localhost:9999 recusado")
check(!BridgePolicy.callerIsOurs(BridgePolicy.origin(scheme: "https", host: "evil.com", port: 0), own: own), "origem desconhecida recusada")
check(!BridgePolicy.callerIsOurs(nil, own: own), "sem origem recusada")

// Eventos
check(BridgePolicy.mayReceiveEvents(page: page, home: page, current: nil), "evento para home")
check(BridgePolicy.mayReceiveEvents(page: "https://gw.exemplo.com:443", home: page, current: "https://gw.exemplo.com:443"), "evento para o salvo da janela")
check(!BridgePolicy.mayReceiveEvents(page: "http://192.168.0.5:3210", home: page, current: "https://gw.exemplo.com:443"), "evento não vai a outro salvo")
check(!BridgePolicy.mayReceiveEvents(page: "http://localhost:9999", home: page, current: nil), "evento não vai a porta estranha")

// Rotas
check(allow("POST", "/v1/permission-requests/x/approve"), "approve")
check(allow("POST", "/v1/permission-requests/x/reject"), "reject")
check(allow("GET", "/v1/permission-requests"), "lista de pedidos")
check(allow("GET", "/v1/messages?archived=1"), "mensagens com consulta")
check(allow("PUT", "/v1/messages/a/b/status"), "status")
check(allow("PUT", "/v1/messages/a/archive"), "archive")
check(allow("GET", "/v1/usage/by/model/gpt-4.1?days=7"), "uso por")
check(allow("GET", "/v1/errors?days=7&kind=tool"), "erros")
check(!allow("GET", "/v1/system/processes"), "N2: processos (comandos e e-mails) só pela tela, fora da ponte")
// ⛔ Escrita em outro servidor, da página de um servidor salvo: confirmação do app.
let confirm = BridgePolicy.needsConfirmation
check(confirm("POST", "/v1/messages/a/reply", false, "s4", "local"), "responder em outro servidor pede confirmação")
check(confirm("POST", "/v1/permission-requests/p/approve", false, "s4", "s5"), "aprovar em outro servidor pede confirmação")
check(confirm("PUT", "/v1/messages/a/archive", false, nil, "s5"), "página sem servidor conhecido pede confirmação")
check(!confirm("POST", "/v1/messages/a/reply", true, nil, "s4"), "a tela deste Mac não pede")
check(!confirm("POST", "/v1/messages/a/reply", false, "s4", "s4"), "o próprio servidor não pede")
check(!confirm("GET", "/v1/messages", false, "s4", "local"), "leitura não pede")
check(!confirm("POST", "/v1/messages/a/read", false, "s4", "local"), "marcar como lida não pede")
check(BridgePolicy.writeLabel(path: "/v1/messages/a/reply") == "Responder a mensagem", "rótulo da resposta")
check(!allow("POST", "/v1/sessions"), "POST /v1/sessions recusado")
check(!allow("PUT", "/v1/agents/x"), "PUT /v1/agents/x recusado")
check(!allow("DELETE", "/v1/messages/x"), "DELETE recusado")
check(!allow("POST", "/v1/permission-requests"), "método errado")
check(!allow("GET", "/v1/secrets"), "segredos recusados")
check(!allow("GET", "/v1/permission-requests/x/approve"), "GET no approve recusado")
check(!allow("POST", "/v1/permission-requests/x/approve?a=1"), "consulta em escrita recusada")
check(!allow("POST", "/v1/permission-requests/../sessions/approve"), "traversal")
check(!allow("GET", "/v1/projects/"), "barra final")
check(!allow("GET", "//evil/v1/projects"), "caminho duplo")

// R3: ids
check(allow("GET", "/v1/messages/a.b-c_d"), "id com ponto interno")
for bad in ["%2e%2e", "%2E%2E", "%2f", "%2F", "%5c", "%5C", "%25", "%252e"] {
  check(!allow("GET", "/v1/messages/\(bad)"), "id com \(bad) recusado")
  check(!allow("POST", "/v1/permission-requests/x\(bad)/approve"), "id com \(bad) no approve recusado")
}
check(!allow("GET", "/v1/messages/.hidden"), "id começando em ponto")
check(!allow("GET", "/v1/messages/a."), "id terminando em ponto")
check(!allow("GET", "/v1/messages/a b"), "id com espaço")

// R1: corpo por rota
let approve = BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/approve", body: ["note": "ok", "confirm": ["a"], "value": "segredo", "x": 1])
check(approve.ok && approve.body?["note"] as? String == "ok" && approve.body?["confirm"] as? [String] == ["a"] && approve.body?["value"] == nil && approve.body?["x"] == nil, "approve leva note e confirm; value (segredo) nunca")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/approve", body: ["confirm": "a"]).ok, "confirm que não é lista recusado")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/approve", body: ["confirm": [1]]).ok, "confirm com item não-texto recusado")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/approve", body: ["confirm": [""]]).ok, "confirm com item vazio recusado")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/approve", body: ["confirm": Array(repeating: "a", count: 501)]).ok, "confirm com mais de 500 recusado")
// Liberar por 1 hora não vale para ampliação: ela pergunta sempre.
check(BridgePolicy.alwaysConfirm(path: "/v1/permission-requests/x/approve", body: ["confirm": ["a"]]), "ampliação pergunta sempre")
check(!BridgePolicy.alwaysConfirm(path: "/v1/permission-requests/x/approve", body: [:]), "aprovar sem ampliação segue a liberação")
check(!BridgePolicy.alwaysConfirm(path: "/v1/messages/m/reply", body: ["confirm": ["a"]]), "responder segue a liberação")
check(BridgePolicy.trustKey(pageServerId: "a", targetId: "b") != BridgePolicy.trustKey(pageServerId: "b", targetId: "a"), "a liberação é por par e por sentido")
check(BridgePolicy.switchPath("notifications") == "notifications" && BridgePolicy.switchPath("../x") == nil && BridgePolicy.switchPath(nil) == nil, "troca só abre caminho da lista")
check(BridgePolicy.switchPath("c/c_AbC-12") == "c/c_AbC-12", "troca abre uma conversa pelo id")
for bad in ["c/", "c", "c/a/b", "c/../x", "c/..", "c/a?x=1", "c/a#x", "c/%2e%2e", "c/a\n", "/c/a", "x/c/a", "agents/a", "c/a b"] {
  check(BridgePolicy.switchPath(bad) == nil, "troca recusa o caminho \(bad.debugDescription)")
}
check(BridgePolicy.switchTurn(path: "c/a", turn: 4) == 4 && BridgePolicy.switchTurn(path: "c/a", turn: 0) == 0, "o turno acompanha a conversa")
check(BridgePolicy.switchTurn(path: "messages", turn: 4) == nil && BridgePolicy.switchTurn(path: nil, turn: 4) == nil, "turno só com conversa")
check(BridgePolicy.switchTurn(path: "c/a", turn: "4") == nil && BridgePolicy.switchTurn(path: "c/a", turn: -1) == nil && BridgePolicy.switchTurn(path: "c/a", turn: 1.5) == nil && BridgePolicy.switchTurn(path: "c/a", turn: true) == nil, "turno só inteiro")
let reject = BridgePolicy.filteredBody(method: "POST", path: "/v1/permission-requests/x/reject", body: ["confirm": ["a"], "value": "s"])
check(reject.ok && reject.body?.isEmpty == true, "reject sem note vira {}")
let reply = BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/reply", body: ["message": "oi", "replyTo": "r", "files": [["name": "a"]], "agentId": "z"])
check(reply.ok && (reply.body as? [String: String]) == ["message": "oi", "replyTo": "r"], "reply só leva message e replyTo")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/reply", body: ["message": ["x"]]).ok, "reply com message não-texto recusado")
let replyResolve = BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/reply", body: ["message": "ok", "replyTo": "r", "resolve": true, "status": "resolved"])
check(replyResolve.ok && (replyResolve.body?["resolve"] as? Bool) == true && replyResolve.body?["status"] == nil, "reply leva resolve (booleano) e descarta o resto")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/reply", body: ["message": "ok", "resolve": "sim"]).ok, "reply com resolve não-booleano recusado")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/reply", body: "texto").ok, "corpo que não é objeto recusado")
let archive = BridgePolicy.filteredBody(method: "PUT", path: "/v1/messages/m/archive", body: ["archived": true, "x": 1])
check(archive.ok && archive.body?["archived"] as? Bool == true && archive.body?.count == 1, "archive só leva archived")
check(!BridgePolicy.filteredBody(method: "PUT", path: "/v1/messages/m/archive", body: ["archived": "sim"]).ok, "archived não-booleano recusado")
let status = BridgePolicy.filteredBody(method: "PUT", path: "/v1/messages/a/b/status", body: ["status": "resolved", "x": 1])
check(status.ok && (status.body as? [String: String]) == ["status": "resolved"], "status só leva status")
let read = BridgePolicy.filteredBody(method: "POST", path: "/v1/messages/m/read", body: ["x": 1])
check(read.ok && read.body?.isEmpty == true, "read não leva campos")
check(!BridgePolicy.filteredBody(method: "POST", path: "/v1/sessions", body: [:]).ok, "rota fora da lista sem corpo")
check(BridgePolicy.filteredBody(method: "GET", path: "/v1/messages", body: ["x": 1]).body == nil, "GET sem corpo")

if failures == 0 { print("ok") }
exit(failures == 0 ? 0 : 1)
