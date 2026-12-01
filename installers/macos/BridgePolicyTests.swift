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
check(allow("GET", "/v1/usage/by/model/gpt%2D4?days=7"), "uso por")
check(allow("GET", "/v1/errors?days=7&kind=tool"), "erros")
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

if failures == 0 { print("ok") }
exit(failures == 0 ? 0 : 1)
