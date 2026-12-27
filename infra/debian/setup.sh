#!/bin/bash
# Instala (ou atualiza) o gateway direto num Debian/Ubuntu, como serviço do systemd — sem contêiner.
# Idempotente: rodar de novo converge (dependências, build, unit, restart). Roda como root, a partir do código-fonte
# (um clone, ou o `git archive` que o `deploy.sh` manda).
#
#   sudo infra/debian/setup.sh
#
# Variáveis (com o padrão):
#   GATEWAY_USER=gateway                     quem roda o serviço (criado sem login se não existir; pode ser um usuário
#                                            de verdade, ex. `infoccus`, quando os projetos são dele)
#   GATEWAY_HOME=/opt/agents-gateway         onde o código fica e é compilado
#   GATEWAY_DATA=/var/lib/agents-gateway     os dados: banco, logins, `projects/<id>/` (pasta do CONVERSATIONS_DB)
#   GATEWAY_HOST=127.0.0.1  GATEWAY_PORT=3000
#   GATEWAY_ENV=/etc/agents-gateway/gateway.env   AUTH_SECRET e SECRETS_KEY (0600). Criado com valores novos se não
#                                            existir — numa migração, ponha nele os valores da instalação antiga ANTES
#   NODE_BIN=                                o node (≥ 22.13; 24 recomendado). Vazio: o do PATH, ou instala o 24 oficial
#   SKIP_APT=1                               não mexe nos pacotes do sistema
#   GATEWAY_REVISION=                        o commit deste código, para o "Sobre" (o `deploy.sh` manda; num clone, o git diz)
set -euo pipefail

GATEWAY_USER="${GATEWAY_USER:-gateway}"
GATEWAY_HOME="${GATEWAY_HOME:-/opt/agents-gateway}"
GATEWAY_DATA="${GATEWAY_DATA:-/var/lib/agents-gateway}"
GATEWAY_HOST="${GATEWAY_HOST:-127.0.0.1}"
GATEWAY_PORT="${GATEWAY_PORT:-3000}"
GATEWAY_ENV="${GATEWAY_ENV:-/etc/agents-gateway/gateway.env}"
NODE_BIN="${NODE_BIN:-}"
SERVICE=agents-gateway

# As mesmas versões e checksums do Dockerfile: mudou lá, muda aqui.
NODE_VERSION=24.12.0
AGY_VERSION=1.6.4
AGY_SHA_AMD64=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0
AGY_SHA_ARM64=eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564
MICROMAMBA_VERSION=2.9.0-0
MAMBA_SHA_AMD64=366cd9cd8be14df1ab8ed50352a82111082a36686b2d389fdb79a92c3fafb3e3
MAMBA_SHA_ARM64=9f93b974adcb4d166996af969b6cd371287d1a3e52733704727884d9b74cb7a7

SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
log() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m⚠️  %s\033[0m\n' "$*"; }
die() {
  printf '\033[1;31m❌ %s\033[0m\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die "Rode como root (sudo)."
[[ -f "$SOURCE/package.json" && -d "$SOURCE/src" ]] || die "Não achei o código do gateway em $SOURCE."
# ⛔ O `rsync --delete` abaixo apaga o que não é do código em GATEWAY_HOME: os dados nunca podem morar lá dentro.
case "$GATEWAY_HOME" in / | /usr | /usr/* | /etc | /etc/* | /var | /home | /root) die "GATEWAY_HOME perigoso: $GATEWAY_HOME" ;; esac
case "$GATEWAY_DATA/" in "$GATEWAY_HOME"/* | "$GATEWAY_HOME".*/*) die "GATEWAY_DATA ($GATEWAY_DATA) não pode ficar dentro de GATEWAY_HOME ($GATEWAY_HOME) nem das pastas irmãs dele." ;; esac

case "$(dpkg --print-architecture)" in
  amd64) NODE_ARCH=x64 AGY_ARCH=x64 AGY_SHA=$AGY_SHA_AMD64 MAMBA_ARCH=64 MAMBA_SHA=$MAMBA_SHA_AMD64 ;;
  arm64) NODE_ARCH=arm64 AGY_ARCH=arm64 AGY_SHA=$AGY_SHA_ARM64 MAMBA_ARCH=aarch64 MAMBA_SHA=$MAMBA_SHA_ARM64 ;;
  *) die "Arquitetura não suportada: $(dpkg --print-architecture)" ;;
esac

# --- 1. Pacotes do sistema: o cerco (bubblewrap, socat, proxychains4 — o TCP dos clientes de banco e do ssh pelo
#        portão), o navegador do agente, git e ssh das contas ---
if [[ "${SKIP_APT:-}" != 1 ]]; then
  log "Pacotes do sistema"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    ca-certificates curl rsync git openssh-client bubblewrap socat proxychains4 ripgrep chromium fonts-liberation >/dev/null
fi

# --- 2. Binários fora do apt, verificados por checksum ---
# ⛔ Numa pasta só do root, de nome sorteado: em `/tmp/<nome fixo>` outro usuário da máquina poderia pôr a pasta antes e
# trocar o binário entre o checksum e a instalação.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fetch() { # url sha destino
  local tmp
  tmp="$(mktemp -p "$WORK")"
  curl -fsSL "$1" -o "$tmp"
  echo "$2  $tmp" | sha256sum -c --quiet - || die "checksum não confere: $1"
  mv "$tmp" "$3"
}
if [[ "$(/usr/local/bin/agy --version 2>/dev/null || true)" != *"$AGY_VERSION"* ]]; then
  log "agy $AGY_VERSION"
  fetch "https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY_VERSION}/agy_cli_linux_${AGY_ARCH}.tar.gz" "$AGY_SHA" "$WORK/agy.tar.gz"
  mkdir "$WORK/agy" && tar -xzf "$WORK/agy.tar.gz" -C "$WORK/agy" && install -m 0755 "$WORK/agy/antigravity" /usr/local/bin/agy
fi
if [[ "$(/usr/local/bin/micromamba --version 2>/dev/null || true)" != "${MICROMAMBA_VERSION%-*}" ]]; then
  log "micromamba $MICROMAMBA_VERSION"
  fetch "https://github.com/mamba-org/micromamba-releases/releases/download/${MICROMAMBA_VERSION}/micromamba-linux-${MAMBA_ARCH}" "$MAMBA_SHA" "$WORK/micromamba"
  install -m 0755 "$WORK/micromamba" /usr/local/bin/micromamba
fi

# --- 3. O usuário e as pastas ---
if ! id "$GATEWAY_USER" >/dev/null 2>&1; then
  log "Usuário $GATEWAY_USER"
  useradd --system --create-home --home-dir "/home/$GATEWAY_USER" --shell /usr/sbin/nologin "$GATEWAY_USER"
fi
USER_HOME="$(getent passwd "$GATEWAY_USER" | cut -d: -f6)"
mkdir -p "$GATEWAY_HOME" "$GATEWAY_DATA"
# A pasta dos dados é só do dono: banco, logins dos CLIs e as pastas dos projetos.
chown "$GATEWAY_USER:$GATEWAY_USER" "$GATEWAY_DATA" && chmod 700 "$GATEWAY_DATA"

# --- 4. Node: o pedido, o do PATH, ou o 24 oficial (verificado pelo SHASUMS256 do nodejs.org) ---
node_ok() { [[ -x "$1" ]] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'; }
if [[ -z "$NODE_BIN" ]]; then NODE_BIN="$(command -v node || true)"; fi
if ! node_ok "${NODE_BIN:-/nonexistent}"; then
  NODE_DIR_OFFICIAL="/opt/node-v$NODE_VERSION-linux-$NODE_ARCH"
  if ! node_ok "$NODE_DIR_OFFICIAL/bin/node"; then
    log "Node $NODE_VERSION (oficial)"
    base="https://nodejs.org/dist/v$NODE_VERSION"
    file="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
    sha="$(curl -fsSL "$base/SHASUMS256.txt" | awk -v f="$file" '$2==f{print $1}')"
    [[ -n "$sha" ]] || die "Sem checksum do Node para $file"
    fetch "$base/$file" "$sha" "$WORK/$file"
    tar -xJf "$WORK/$file" -C /opt
  fi
  NODE_BIN="$NODE_DIR_OFFICIAL/bin/node"
fi
NODE_DIR="$(dirname "$NODE_BIN")"
log "Node: $NODE_BIN ($("$NODE_BIN" --version))"

# --- 5. O código e o build (como o dono do serviço: o build não roda como root) ---
# ⛔ O BUILD NUNCA MEXE NO QUE ESTÁ NO AR. Antes, o rsync e o build iam direto em $GATEWAY_HOME e o reinício esperava os
# turnos acabarem: nesse meio-tempo (uma hora, às vezes) o processo antigo servia a TELA NOVA com a API antiga, e telas
# ficavam em branco. Agora tudo é preparado em $STAGE (a pasta da próxima versão, que guarda o node_modules entre um
# deploy e outro) e só troca de lugar com $GATEWAY_HOME na hora do reinício (`swap_code`).
STAGE="$GATEWAY_HOME.next"
# O que é da instalação e não do código: fica sempre em $GATEWAY_HOME (não vai e volta com a troca).
LOCAL_PATHS=(data .env)
if [[ ! -d "$STAGE" && -d "$GATEWAY_HOME" ]]; then
  log "Pasta da próxima versão: $STAGE (copiada da atual, para aproveitar o node_modules)"
  rsync -a --exclude /data --exclude /.env "$GATEWAY_HOME/" "$STAGE/"
fi
mkdir -p "$STAGE"
log "Código em $STAGE"
rsync -a --delete \
  --exclude node_modules --exclude dist --exclude web/node_modules --exclude web/dist \
  --exclude /data --exclude .git --exclude /.env --exclude 'docs/integration' \
  "$SOURCE/" "$STAGE/"
chown -R "$GATEWAY_USER:$GATEWAY_USER" "$STAGE"
as_user() { sudo -u "$GATEWAY_USER" -H env PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 "$@"; }
log "Build (backend e tela)"
as_user bash -c "cd '$STAGE' && corepack pnpm install --frozen-lockfile --reporter=silent && corepack pnpm run build >/dev/null"
as_user bash -c "cd '$STAGE/web' && corepack pnpm install --frozen-lockfile --reporter=silent && corepack pnpm build >/dev/null"

# A troca: a versão nova vai para $GATEWAY_HOME, a antiga vira a próxima $STAGE (o node_modules dela serve de base). O que
# é da instalação (LOCAL_PATHS) volta para $GATEWAY_HOME. Só na hora do reinício.
swap_code() {
  local previous="$GATEWAY_HOME.prev" item
  rm -rf "$previous"
  [[ -d "$GATEWAY_HOME" ]] && mv "$GATEWAY_HOME" "$previous"
  mv "$STAGE" "$GATEWAY_HOME"
  if [[ -d "$previous" ]]; then
    for item in "${LOCAL_PATHS[@]}"; do
      if [[ -e "$previous/$item" ]]; then
        rm -rf "${GATEWAY_HOME:?}/$item"
        mv "$previous/$item" "$GATEWAY_HOME/$item"
      fi
    done
    mv "$previous" "$STAGE"
  fi
}

# O build que o "Sobre" mostra (`<versão>+<commit>`, como o app do Mac). Só letras, números, ponto e hífen chegam à unit.
REVISION="${GATEWAY_REVISION:-$(git -C "$SOURCE" rev-parse --short HEAD 2>/dev/null || true)}"
[[ "$REVISION" =~ ^[0-9a-f]{4,40}$ ]] || REVISION=""
VERSION="$("$NODE_BIN" -p "require('$STAGE/package.json').version" 2>/dev/null || true)"
[[ "$VERSION" =~ ^[0-9A-Za-z.-]+$ ]] || VERSION=""
BUILD="${VERSION:-desconhecida}${REVISION:++$REVISION}"

# --- 6. As chaves do serviço: criadas uma vez, nunca sobrescritas ---
if [[ ! -f "$GATEWAY_ENV" ]]; then
  log "Chaves novas em $GATEWAY_ENV"
  mkdir -p "$(dirname "$GATEWAY_ENV")"
  umask 077
  printf 'AUTH_SECRET=%s\nSECRETS_KEY=%s\n' "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" >"$GATEWAY_ENV"
  warn "Migração? Troque AUTH_SECRET e SECRETS_KEY em $GATEWAY_ENV pelos da instalação antiga antes de subir com o banco dela."
fi
chmod 600 "$GATEWAY_ENV"

# --- 7. O cerco precisa de user namespaces: confere como o usuário do serviço ---
if ! sudo -u "$GATEWAY_USER" bwrap --ro-bind / / --dev /dev --unshare-user --unshare-pid true 2>/dev/null; then
  warn "O bubblewrap não abriu um user namespace: sem cerco, o terminal dos agentes de projeto fica recusado."
  if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == 1 ]]; then
    warn "Ubuntu com AppArmor restringindo user namespaces: libere o bwrap (perfil bwrap-userns-restrict) ou kernel.apparmor_restrict_unprivileged_userns=0."
  fi
fi

# --- 8. A unit do systemd ---
log "Serviço $SERVICE ($GATEWAY_HOST:$GATEWAY_PORT)"
cat >"/etc/systemd/system/$SERVICE.service" <<UNIT
# Gerada por infra/debian/setup.sh — não edite aqui: rode o setup de novo.
[Unit]
Description=Agents Gateway ($GATEWAY_HOST:$GATEWAY_PORT)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$GATEWAY_USER
Group=$GATEWAY_USER
WorkingDirectory=$GATEWAY_HOME
Environment=HOME=$USER_HOME
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
Environment=NODE_ENV=production
Environment=HOST=$GATEWAY_HOST
Environment=PORT=$GATEWAY_PORT
Environment=CONVERSATIONS_DB=$GATEWAY_DATA/gateway.db
# O cerco lê só o liberado (provado com scripts/cerco-check.ts); o arquivo de ambiente desliga com CERCO_READ_ALLOWLIST=0.
Environment=CERCO_READ_ALLOWLIST=1
Environment=GATEWAY_BUILD=${REVISION:+$BUILD}
EnvironmentFile=$GATEWAY_ENV
ExecStart=$NODE_BIN dist/main.js
# 🧱 O gateway reparte o próprio cgroup: cada comando de agente ganha teto de CPU, memória e processos (Command.Limits).
Delegate=cpu memory pids
# O relatório do Node (process.report) sem a parte de rede: com o DNS fora, ele travava o gateway por minutos.
Environment=NODE_OPTIONS=--report-exclude-network
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
# ⛔ O reinício nunca corta uma conversa. Com o serviço no ar, espera `running: 0`, pelo tempo que for; com
# `DEPLOY_DRAIN=1`, liga antes o DRENO (turno novo recebe 503 `draining` com `Retry-After`; os em andamento acabam) — com
# a esteira rodando sem parar, só assim chega a zero, mas quem chama precisa reenviar o 503. `DEPLOY_WAIT_MINUTES=<n>` é um teto OPCIONAL: acabando, o dreno é desligado e o setup PARA com erro,
# sem reiniciar (rode de novo). O processo novo nasce sem dreno.
if systemctl is-active --quiet "$SERVICE"; then
  # shellcheck source=drain.sh
  source "$SOURCE/infra/debian/drain.sh"
  quiet_wait ||
    die "Seguem $DRAIN_LEFT turno(s) rodando e o teto da hora calma (DEPLOY_QUIET_MINUTES=$DEPLOY_QUIET_MINUTES) acabou: NÃO reiniciei nem liguei o dreno."
  drain_and_wait "${DEPLOY_WAIT_MINUTES:-}" ||
    die "Ainda há $DRAIN_LEFT turno(s) rodando e o teto de espera (DEPLOY_WAIT_MINUTES=$DEPLOY_WAIT_MINUTES) acabou: NÃO reiniciei (dreno desligado). O código novo está pronto em $STAGE e o que está no ar segue intacto; rode de novo quando os turnos acabarem."
fi
swap_code
systemctl restart "$SERVICE"

# --- 8b. O backup diário (03:30): banco consistente, chave separada, projetos sem repositórios; 7 diários + 4 semanais.
#         Fica no servidor (`$GATEWAY_DATA/backups`); levar para fora é decisão do dono. Roda como o usuário do serviço.
#         Restauração: docs/BACKUP.md ---
log "Backup diário ($SERVICE-backup.timer)"
cat >"/etc/systemd/system/$SERVICE-backup.service" <<UNIT
# Gerada por infra/debian/setup.sh — não edite aqui: rode o setup de novo.
[Unit]
Description=Backup do dado do Agents Gateway

[Service]
Type=oneshot
User=$GATEWAY_USER
Group=$GATEWAY_USER
WorkingDirectory=$GATEWAY_HOME
Environment=HOME=$USER_HOME
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
Environment=NODE_BIN=$NODE_BIN
Environment=GATEWAY_DATA=$GATEWAY_DATA
Environment=CONVERSATIONS_DB=$GATEWAY_DATA/gateway.db
# O systemd lê o arquivo como root: a chave (SECRETS_KEY) chega ao script sem o usuário do serviço ler o arquivo.
EnvironmentFile=$GATEWAY_ENV
ExecStart=/bin/bash $GATEWAY_HOME/infra/debian/backup.sh
UNIT
cat >"/etc/systemd/system/$SERVICE-backup.timer" <<UNIT
# Gerada por infra/debian/setup.sh — não edite aqui: rode o setup de novo.
[Unit]
Description=Backup diário do Agents Gateway

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
chmod +x "$GATEWAY_HOME/infra/debian/backup.sh"
systemctl daemon-reload
systemctl enable --now "$SERVICE-backup.timer" >/dev/null 2>&1

# --- 9. Conferência ---
for _ in $(seq 1 30); do
  if curl -fsS "http://$GATEWAY_HOST:$GATEWAY_PORT/v1/health" >/dev/null 2>&1; then
    log "✅ No ar: http://$GATEWAY_HOST:$GATEWAY_PORT ($BUILD)"
    journalctl -u "$SERVICE" --since '-2min' --no-pager -o cat | grep '\[setup\]' || true
    exit 0
  fi
  sleep 1
done
journalctl -u "$SERVICE" -n 40 --no-pager -o cat
die "O serviço não respondeu em /v1/health."
