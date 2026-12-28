#!/bin/bash
# Leva o gateway da estação para um servidor Debian e roda o setup lá. O servidor não precisa de acesso ao GitHub:
# o código vai pelo SSH, como `git archive` de um commit (por padrão o `origin/main`, já mesclado).
#
#   GATEWAY_USER=infoccus GATEWAY_DATA=/data/agents-gateway GATEWAY_HOST=10.10.0.4 GATEWAY_PORT=3100 \
#     infra/debian/deploy.sh 10.10.0.4 [ref]
#
# As variáveis GATEWAY_*, NODE_BIN e SKIP_APT seguem para o `setup.sh` (ver o cabeçalho dele).
#
# ⚖️ O SETUP RODA SOLTO NO SERVIDOR (`setsid`), com log lá; daqui só se acompanha. Antes ele vivia dentro do SSH: a espera do
# dreno leva horas, e a estação que dormisse ou perdesse a rede (27/12) o matava no meio, com o dreno ligado. Caiu a conexão:
# o acompanhamento tenta de novo e o deploy segue. `DEPLOY_DETACH=1`: dispara e sai, dizendo onde está o log.
# Sinal de falha: `/v1/health?turns=1` com `draining: true` e nenhum `setup.sh` rodando no servidor.
set -euo pipefail

HOST="${1:?uso: infra/debian/deploy.sh <host ssh> [ref]}"
REF="${2:-origin/main}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

git fetch -q origin
REVISION="$(git rev-parse --short "$REF")"
echo "🚀 $REF ($REVISION) → $HOST"

# Só as variáveis do setup atravessam, entre aspas simples (o valor não é interpretado pelo shell remoto).
# O commit vai junto (`GATEWAY_REVISION`): o servidor recebe um `git archive`, sem git para perguntar.
export GATEWAY_REVISION="$REVISION"
# ⛔ Elas vão pelo AMBIENTE (`export` + `--preserve-env`), nunca na linha de comando: em 27/12 o `stop.sh` do logiccus, que encerra todo
# processo cuja linha cita a pasta do repositório, matou o deploy da 117 à espera, porque o caminho do `GATEWAY_ENV` mora lá.
# Sinal de falha: `.code` com 137 e o log parado em `drain.sh: No such file or directory`.
forward=""
names=""
for name in GATEWAY_REVISION GATEWAY_USER GATEWAY_HOME GATEWAY_DATA GATEWAY_HOST GATEWAY_PORT GATEWAY_ENV NODE_BIN SKIP_APT DEPLOY_WAIT_MINUTES DEPLOY_DRAIN DEPLOY_QUIET_BELOW DEPLOY_QUIET_MINUTES; do
  if [[ -n "${!name:-}" ]]; then forward+=" $name='${!name//\'/}'" names+=",$name"; fi
done

# Um deploy por vez (`flock`): dois dividiriam a mesma pasta de preparo e o mesmo dreno.
JOB="$(git archive --format=tar "$REF" | ssh -o BatchMode=yes "$HOST" "set -e
  umask 077
  src=\$(mktemp -d /tmp/agents-gateway.XXXXXX)
  tar -x -C \"\$src\"
  cat >\"\$src.run\" <<'RUN'
src=\"\${0%.run}\"
export$forward
flock -n -E 75 \"\$HOME/.agents-gateway-deploy.lock\" sudo --preserve-env=${names#,} bash \"\$src/infra/debian/setup.sh\"
code=\$?
[ \$code = 75 ] && echo '❌ Já há outro deploy rodando neste servidor.'
rm -rf \"\$src\" \"\$0\"
echo \$code >\"\$src.code\"
RUN
  setsid nohup bash \"\$src.run\" >\"\$src.log\" 2>&1 </dev/null &
  echo \"\$src\"")"
echo "📄 No servidor: $JOB.log (o fim fica em $JOB.code)"
[[ "${DEPLOY_DETACH:-}" == 1 ]] && exit 0

seen=0
while :; do
  # Primeiro o código de saída, depois o log: assim a última leitura já tem tudo.
  if out="$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$HOST" "cat '$JOB.code' 2>/dev/null || echo -; tail -n +$((seen + 1)) '$JOB.log'")"; then
    code="${out%%$'\n'*}"
    if [[ "$out" == *$'\n'* ]]; then
      lines="${out#*$'\n'}"
      printf '%s\n' "$lines"
      seen=$((seen + $(printf '%s\n' "$lines" | wc -l)))
    fi
    [[ "$code" != - ]] && exit "$code"
  else
    echo "⚠️  Sem conexão com $HOST; o deploy segue lá. Tento de novo…"
  fi
  sleep "${DEPLOY_FOLLOW_SECONDS:-15}"
done
