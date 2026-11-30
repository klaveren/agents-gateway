import assert from 'node:assert'
import { describe, it } from 'node:test'
import { dumpsClusterSecret, IMaskHit, knownForms, maskDeep, maskText } from './Secret.Mask'

const known = knownForms([
  { value: 'senha-do-mongo-123', label: 'MONGO_PASSWORD' },
  { value: 'mongodb://app:SuperSecreta99@db.interno:27017/x', label: 'MONGO_URL' },
  { value: 'curto', label: 'ignorado' },
])

describe('Secret.Mask (a máscara de segredos)', () => {
  it('⛔ valor conhecido: ele, o base64 dele e a senha de dentro de uma URI; curto demais não entra', () => {
    const hits: IMaskHit[] = []
    const out = maskText(`a senha é senha-do-mongo-123, em b64 ${Buffer.from('senha-do-mongo-123').toString('base64')}, e a url usa SuperSecreta99; curto fica`, known, {
      onHit: (hit) => hits.push(hit),
    })
    assert.ok(!out.includes('senha-do-mongo-123') && !out.includes('SuperSecreta99'))
    assert.match(out, /\[MASKED: MONGO_PASSWORD\].*\[MASKED: MONGO_PASSWORD\].*\[MASKED: MONGO_URL\]; curto fica/)
    assert.ok(
      hits.every((hit) => !JSON.stringify(hit).includes('senha')),
      'o acerto guarda só metadado',
    )
  })

  it('forma: nome que diz segredo com valor opaco, em JSON, YAML e .env; HOST, PORT, URL, ID ficam', () => {
    const text = [
      '{"apiKey":"Zx81kLmnQ2pRt5vWy7","clientId":"Zx81kLmnQ2pRt5vWy7","host":"Zx81kLmnQ2pRt5vWy7"}',
      'DB_PASSWORD=Zx81kLmnQ2pRt5vWy7a',
      'export STRIPE_TOKEN="Zx81kLmnQ2pRt5vWy7b"',
      '  auth_token: Zx81kLmnQ2pRt5vWy7c',
      'DB_HOST=Zx81kLmnQ2pRt5vWy7d',
      'SESSION_TIMEOUT=3600',
      'APP_NAME=logiccus-api-servidor-principal',
    ].join('\n')
    const out = maskText(text, [])
    assert.match(out, /"apiKey": "\[MASKED: FIELD.apiKey\]"/)
    assert.match(out, /"clientId":"Zx81kLmnQ2pRt5vWy7"/)
    assert.match(out, /"host":"Zx81kLmnQ2pRt5vWy7"/)
    assert.match(out, /DB_PASSWORD=\[MASKED: FIELD.DB_PASSWORD\]/)
    assert.match(out, /export STRIPE_TOKEN=\[MASKED: FIELD.STRIPE_TOKEN\]/)
    assert.match(out, /auth_token: \[MASKED: FIELD.auth_token\]/)
    assert.match(out, /DB_HOST=Zx81kLmnQ2pRt5vWy7d/)
    assert.match(out, /SESSION_TIMEOUT=3600/)
    assert.match(out, /APP_NAME=logiccus-api-servidor-principal/)
    assert.match(maskText('MEU_CAMPO=Zx81kLmnQ2pRt5vWy7e', [], { extraSecretNames: ['MEU_CAMPO'] }), /\[MASKED: FIELD.MEU_CAMPO\]/)
    assert.match(maskText('DB_PASSWORD_HINT=Zx81kLmnQ2pRt5vWy7f', [], { extraSafeNames: ['_HINT'] }), /Zx81kLmnQ2pRt5vWy7f/)
  })

  it('⛔ chave privada: milhares de BEGIN sem END não param o gateway; dois blocos, cada um com o seu fim', () => {
    const hostile = '-----BEGIN PRIVATE KEY-----\n'.repeat(40_000)
    const started = Date.now()
    assert.strictEqual(maskText(hostile, []), hostile)
    assert.ok(Date.now() - started < 1000, `levou ${Date.now() - started} ms`)
    const two =
      'a -----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY----- meio -----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY----- fim -----BEGIN PRIVATE KEY-----\nresto'
    const hits: number[] = []
    const out = maskText(two, [], { onHit: (hit) => hits.push(hit.length) })
    assert.strictEqual(out, 'a [MASKED: FORMAT.PRIVATE_KEY] meio [MASKED: FORMAT.PRIVATE_KEY] fim -----BEGIN PRIVATE KEY-----\nresto')
    assert.strictEqual(hits.length, 2)
  })

  it('o valor conhecido dentro de um JSON em texto (aspas e barras escapadas) também some', () => {
    const forms = knownForms([{ value: 'se"nha\\com\nquebra', label: 'DB_PASS' }])
    const out = maskText(JSON.stringify({ banco: { senha: 'se"nha\\com\nquebra' } }), forms)
    assert.ok(out.includes('[MASKED: DB_PASS]'), out)
    assert.ok(!out.includes('quebra'), out)
  })

  it('⛔ JWT: uma sequência longa de `eyJ…-` sem os três pedaços não para o gateway', () => {
    const hostile = 'eyJaaaaaaaaaaa-'.repeat(40_000)
    const started = Date.now()
    assert.strictEqual(maskText(hostile, []), hostile)
    assert.ok(Date.now() - started < 1000, `levou ${Date.now() - started} ms`)
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLWZha2U'
    for (const around of [`Bearer ${jwt}`, `token=${jwt};`, `"${jwt}"`, `x.${jwt}`]) assert.ok(!maskText(around, []).includes('eyJ'), around)
  })

  it('formato de token conhecido, venha de onde vier; e o JSON estruturado de um MCP', () => {
    const out = maskText(
      `ghp_${'a'.repeat(36)} sk-ant-${'b'.repeat(30)} AKIAABCDEFGHIJKLMNOP ya29.${'c'.repeat(30)} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLWZha2U\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----`,
      [],
    )
    for (const label of ['GITHUB_TOKEN', 'API_KEY', 'AWS_KEY', 'GOOGLE_TOKEN', 'JWT', 'PRIVATE_KEY']) assert.ok(out.includes(`[MASKED: FORMAT.${label}]`), label)
    assert.ok(!/AAAA|ghp_|AKIA/.test(out))
    assert.deepStrictEqual(maskDeep({ data: { password: 'Zx81kLmnQ2pRt5vWy7', host: 'Zx81kLmnQ2pRt5vWy7', note: 'senha-do-mongo-123' } }, known), {
      data: { password: '[MASKED: FIELD.password]', host: 'Zx81kLmnQ2pRt5vWy7', note: '[MASKED: MONGO_PASSWORD]' },
    })
  })

  it('⛔ o comando que despeja Secret do Kubernetes; o describe passa', () => {
    for (const command of [
      'kubectl get secret app -o json',
      'kubectl -n x get secrets -o yaml',
      "kubectl get secret app -o jsonpath='{.data.token}'",
      'ssh srv "kubectl get secret a --output=json"',
    ])
      assert.ok(dumpsClusterSecret(command), command)
    for (const command of ['kubectl describe secret app', 'kubectl get secrets', 'kubectl get pods -o json']) assert.ok(!dumpsClusterSecret(command), command)
  })
})
