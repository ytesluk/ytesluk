#!/usr/bin/env bash
# WCO — instala e põe no ar num servidor novo (Ubuntu 22.04 ou 24.04, Intel/AMD ou ARM, inclusive
# Oracle Cloud Always Free), com HTTPS no seu domínio.
# Passo a passo completo: docs/SERVIDOR.md
#
#   curl -fsSL https://raw.githubusercontent.com/ytesluk/ytesluk/claude/whatsapp-cost-optimizer-pyd4uw/whatsapp-cost-optimizer/infra/servidor/instalar.sh -o instalar.sh
#   sudo bash instalar.sh
#
# O que ele faz:
#   1. instala Docker, Git e o firewall (libera só SSH, 80 e 443) e cria memória de troca se precisar;
#   2. baixa o WCO em /opt/wco;
#   3. pergunta o domínio, o seu e-mail de administrador, os dados do app da Meta e da Cakto e gera
#      sozinho todas as senhas internas, em /opt/wco/whatsapp-cost-optimizer/.env.producao (só o root lê);
#   4. monta e sobe tudo (site, API, worker, banco, Redis, HTTPS e backup diário);
#   5. confere se o site, o webhook da Meta e o da Cakto respondem e cria a sua conta de administrador.
# Pode rodar de novo quando quiser: ele reaproveita a configuração e só atualiza o que mudou.
set -euo pipefail

REPO_URL="${WCO_REPO_URL:-https://github.com/ytesluk/ytesluk.git}"
BRANCH="${WCO_BRANCH:-claude/whatsapp-cost-optimizer-pyd4uw}"
BASE_DIR="${WCO_DIR:-/opt/wco}"
APP_DIR="$BASE_DIR/whatsapp-cost-optimizer"
ENV_FILE="$APP_DIR/.env.producao"

ok() { printf '\033[32m[ok]\033[0m %s\n' "$*"; }
aviso() { printf '\033[33m[!]\033[0m %s\n' "$*"; }
erro() { printf '\033[31m[erro]\033[0m %s\n' "$*" >&2; exit 1; }
titulo() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

pergunta() { # pergunta "texto" [padrão]  → resposta em $RESPOSTA
  local txt="$1" padrao="${2:-}"
  if [ -n "$padrao" ]; then read -r -p "$txt [$padrao]: " RESPOSTA </dev/tty; RESPOSTA="${RESPOSTA:-$padrao}"
  else read -r -p "$txt: " RESPOSTA </dev/tty; fi
  RESPOSTA="$(printf '%s' "$RESPOSTA" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
}
segredo() { # segredo "texto" → resposta em $RESPOSTA (não aparece na tela)
  read -r -s -p "$1: " RESPOSTA </dev/tty; echo
  RESPOSTA="$(printf '%s' "$RESPOSTA" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
}
sim() { # sim "pergunta" → 0 para sim (Enter = sim)
  local r; read -r -p "$1 [S/n]: " r </dev/tty; [[ ! "$r" =~ ^[nN] ]]
}
valor() { # valor CHAVE → lê do .env.producao
  [ -f "$ENV_FILE" ] || return 0
  { grep -E "^$1=" "$ENV_FILE" || true; } | tail -1 | cut -d= -f2- | sed "s/^'//;s/'\$//"
}
aleatorio() { openssl rand -hex "$1"; }

[ "$(id -u)" -eq 0 ] || erro "Rode como administrador: sudo bash instalar.sh"
[ -r /etc/os-release ] && . /etc/os-release
[ "${ID:-}" = "ubuntu" ] || aviso "Este script foi feito para Ubuntu 22.04/24.04 (encontrei: ${PRETTY_NAME:-desconhecido}). Seguindo mesmo assim."

titulo "1/5 Preparando o servidor"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl openssl ca-certificates dnsutils >/dev/null
grep -qi oracle /sys/class/dmi/id/chassis_asset_tag 2>/dev/null || apt-get install -y -qq ufw >/dev/null
if ! command -v docker >/dev/null 2>&1; then
  # Script oficial da Docker (docs.docker.com/engine/install/ubuntu, "convenience script").
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
docker compose version >/dev/null 2>&1 || erro "O Docker Compose não foi instalado. Veja docs/SERVIDOR.md."
systemctl enable --now docker >/dev/null 2>&1 || true
ok "Docker $(docker --version | sed 's/Docker version //;s/,.*//') e Compose prontos"

# Montar o site usa bastante memória: com menos de 6 GB e sem troca, cria 4 GB de troca.
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$mem_mb" -lt 6000 ] && [ "$(swapon --show | wc -l)" -eq 0 ]; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "Memória de troca de 4 GB criada (o servidor tem ${mem_mb} MB de RAM)"
fi

# Oracle Cloud: a imagem Ubuntu da Oracle já vem com um firewall (iptables) que bloqueia tudo menos o
# SSH, e a Oracle pede para não usar o ufw nela. Lá só abrimos 80 e 443 nesse firewall; o resto
# continua bloqueado. Também é preciso liberar 80 e 443 na "Security List" do painel (docs/SERVIDOR.md).
if grep -qi oracle /sys/class/dmi/id/chassis_asset_tag 2>/dev/null || grep -q 'icmp-host-prohibited' /etc/iptables/rules.v4 2>/dev/null; then
  # Agora (antes da regra REJECT da Oracle)…
  for regra in "-p tcp -m state --state NEW -m tcp --dport 80 -j ACCEPT" \
               "-p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT" \
               "-p udp -m udp --dport 443 -j ACCEPT"; do
    # shellcheck disable=SC2086
    iptables -C INPUT $regra 2>/dev/null || iptables -I INPUT "$(iptables -L INPUT --line-numbers | awk '/REJECT/ {print $1; exit}')" $regra
    # …e depois de reiniciar: a mesma regra no arquivo que a Oracle carrega no boot, logo após a do SSH
    # (só essas linhas; as regras do Docker não vão para o arquivo).
    if [ -f /etc/iptables/rules.v4 ] && ! grep -qF -- "-A INPUT $regra" /etc/iptables/rules.v4; then
      sed -i "/--dport 22 -j ACCEPT/a -A INPUT $regra" /etc/iptables/rules.v4
    fi
  done
  ok "Firewall da Oracle: 80 e 443 liberados (o resto segue bloqueado, menos o SSH)"
else
  # Nunca trancar o SSH: libera a porta em que ele está de fato (22 ou outra).
  ufw allow OpenSSH >/dev/null
  for p in $(sshd -T 2>/dev/null | awk '/^port /{print $2}'); do ufw allow "$p/tcp" >/dev/null; done
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  ufw --force enable >/dev/null
  ok "Firewall ligado: só SSH, 80 e 443 abertos"
fi

titulo "2/5 Baixando o WCO"
if [ -d "$BASE_DIR/.git" ]; then
  git -C "$BASE_DIR" fetch -q origin "$BRANCH"
  git -C "$BASE_DIR" checkout -q "$BRANCH"
  git -C "$BASE_DIR" merge -q --ff-only FETCH_HEAD || erro "Há mudanças locais em $BASE_DIR que impedem a atualização."
else
  git clone -q --branch "$BRANCH" --single-branch "$REPO_URL" "$BASE_DIR"
fi
cd "$APP_DIR"
ok "Código em $APP_DIR ($(git rev-parse --short HEAD))"

titulo "3/5 Configuração"
novo=1
if [ -f "$ENV_FILE" ] && sim "Já existe uma configuração ($ENV_FILE). Usar a mesma?"; then novo=0; fi

if [ "$novo" = 1 ]; then
  echo "Responda as perguntas abaixo. Senhas e segredos não aparecem na tela e não vão para o Git."
  echo
  pergunta "Domínio do WCO (sem https://, ex.: wco.com.br)" "$(valor WCO_DOMINIO)"
  dominio="$(printf '%s' "$RESPOSTA" | sed 's#^https\?://##;s#/.*$##' | tr 'A-Z' 'a-z')"
  [[ "$dominio" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || erro "Domínio inválido: '$dominio'."

  pergunta "Seu e-mail de administrador (login do menu interno do WCO)" "$(valor PLATFORM_ADMIN_EMAILS)"
  admin="$(printf '%s' "$RESPOSTA" | tr 'A-Z' 'a-z')"
  [[ "$admin" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || erro "E-mail inválido."

  echo
  echo "App da Meta (developers.facebook.com › seu app › Configurações do app › Básico)."
  echo "Ainda não tem? Aperte Enter: o site sobe e a Meta fica para depois (rode este instalador de novo)."
  pergunta "  ID do app" "$(valor META_APP_ID)"
  meta_app_id="$RESPOSTA"
  if [ -z "$meta_app_id" ]; then
    # Sem app ainda: a chave vira um valor aleatório que ninguém conhece, então o WCO recusa qualquer
    # aviso "da Meta" até a chave verdadeira ser informada. O resto do site funciona normalmente.
    meta_pendente='true'
    meta_secret="pendente$(aleatorio 24)"
    aviso "Meta para depois: as empresas ainda não conseguem conectar o WhatsApp de verdade."
  else
    meta_pendente='false'
    [[ "$meta_app_id" =~ ^[0-9]{5,}$ ]] || erro "O ID do app da Meta tem só números."
    atual="$(valor META_APP_SECRET)"
    [ "$(valor META_PENDENTE)" = "true" ] && atual=""
    segredo "  Chave secreta do app (App Secret${atual:+; Enter mantém a atual})"
    meta_secret="${RESPOSTA:-$atual}"
    [[ "$meta_secret" =~ ^[A-Za-z0-9]{16,}$ ]] || erro "Chave secreta do app vazia ou inválida."
  fi

  echo
  echo "Cakto (opcional agora; sem isso os botões mostram 'Pagamento em breve'). Enter para pular."
  echo "Os valores atuais estão no .env do Codespace: grep -E '^(CAKTO_|SALES_CONTACT_URL)' .env"
  pergunta "  Link de checkout — Empresa pequena" "$(valor CAKTO_CHECKOUT_PEQUENA)"; cakto_p="$RESPOSTA"
  pergunta "  Link de checkout — Empresa média" "$(valor CAKTO_CHECKOUT_MEDIA)"; cakto_m="$RESPOSTA"
  cakto_s="$(valor CAKTO_WEBHOOK_SECRET)"
  if [ -n "$cakto_p$cakto_m" ]; then
    segredo "  Secret do webhook da Cakto (Enter mantém o atual)"; cakto_s="${RESPOSTA:-$cakto_s}"
  fi
  for v in "$cakto_p" "$cakto_m"; do
    [ -z "$v" ] || [[ "$v" =~ ^https://pay\.cakto\.com\.br/[A-Za-z0-9_-]+ ]] || erro "Link de checkout inválido: $v"
  done
  pergunta "  Contato para 'Empresa grande' (link de WhatsApp, mailto: ou página)" "$(valor SALES_CONTACT_URL)"; vendas="$RESPOSTA"

  for v in "$dominio" "$admin" "$meta_app_id" "$meta_secret" "$cakto_p" "$cakto_m" "$cakto_s" "$vendas"; do
    case "$v" in *"'"*|*$'\n'*) erro "Valor com aspas simples ou quebra de linha não é aceito." ;; esac
  done

  # Senhas internas: geradas uma única vez e mantidas nas próximas rodadas (trocar a do banco ou a
  # ENCRYPTION_KEY depois quebraria os dados já gravados).
  manter() { local v; v="$(valor "$1")"; if [ -n "$v" ]; then printf '%s' "$v"; else printf '%s' "$2"; fi; }
  umask 077
  cat > "$ENV_FILE.novo" <<EOF
# WCO em produção — gerado por infra/servidor/instalar.sh em $(date -u +%Y-%m-%dT%H:%MZ).
# Contém senhas: não copie para o Git nem mande por chat. Só o root consegue ler.
WCO_DOMINIO='$dominio'
WCO_EMAIL_CERTIFICADO='$admin'
APP_MODE='production'
LOG_LEVEL='info'
SECRET_PROVIDER='production'
API_PUBLIC_URL='https://$dominio'
NEXT_PUBLIC_APP_URL='https://$dominio'
WEB_ALLOWED_ORIGINS='https://$dominio'
API_DOCS_PUBLIC='true'
PLATFORM_ADMIN_EMAILS='$admin'
SIGNUP_ENABLED='true'
TRIAL_DAYS='30'
POSTGRES_PASSWORD='$(manter POSTGRES_PASSWORD "$(aleatorio 24)")'
ENCRYPTION_KEY='$(manter ENCRYPTION_KEY "$(openssl rand -base64 32)")'
JWT_SECRET='$(manter JWT_SECRET "$(aleatorio 48)")'
HASH_PEPPER='$(manter HASH_PEPPER "$(aleatorio 32)")'
FINOPS_ENABLED='true'
FINOPS_GLOBAL_SALT='$(manter FINOPS_GLOBAL_SALT "$(aleatorio 32)")'
METRICS_TOKEN='$(manter METRICS_TOKEN "$(aleatorio 24)")'
MOCK_WHATSAPP='false'
META_GRAPH_API_VERSION='$(manter META_GRAPH_API_VERSION v26.0)'
META_PENDENTE='$meta_pendente'
META_APP_ID='$meta_app_id'
META_APP_SECRET='$meta_secret'
META_WEBHOOK_VERIFY_TOKEN='$(manter META_WEBHOOK_VERIFY_TOKEN "$(aleatorio 24)")'
CAKTO_CHECKOUT_PEQUENA='$cakto_p'
CAKTO_CHECKOUT_MEDIA='$cakto_m'
CAKTO_WEBHOOK_SECRET='$cakto_s'
SALES_CONTACT_URL='$vendas'
EOF
  chmod 600 "$ENV_FILE.novo"
  mv "$ENV_FILE.novo" "$ENV_FILE"
  ok "Configuração salva em $ENV_FILE (só o root lê)"
fi

dominio="$(valor WCO_DOMINIO)"
admin="$(valor PLATFORM_ADMIN_EMAILS)"
[ -n "$dominio" ] || erro "WCO_DOMINIO vazio em $ENV_FILE."

# O certificado HTTPS só sai se o domínio já apontar para este servidor.
ip_servidor="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
ip_dominio="$(dig +short A "$dominio" | tail -1)"
if [ -z "$ip_dominio" ]; then
  aviso "O domínio $dominio ainda não aponta para nenhum IP. Crie no DNS um registro A: $dominio → ${ip_servidor:-IP deste servidor}."
  aviso "O WCO sobe mesmo assim; o HTTPS liga sozinho quando o DNS propagar (de minutos a algumas horas)."
elif [ -n "$ip_servidor" ] && [ "$ip_dominio" != "$ip_servidor" ]; then
  aviso "O domínio $dominio aponta para $ip_dominio, mas este servidor é $ip_servidor. Corrija o registro A no DNS."
else
  ok "DNS certo: $dominio → $ip_dominio"
fi

titulo "4/5 Montando e subindo o WCO (a primeira vez leva de 10 a 20 minutos)"
compose() { docker compose -p wco --env-file "$ENV_FILE" -f docker-compose.yml -f infra/servidor/compose.producao.yml "$@"; }
mkdir -p backups
compose up -d --build --remove-orphans
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --filter until=72h >/dev/null 2>&1 || true
ok "Serviços no ar:"
compose ps --format 'table {{.Service}}\t{{.Status}}'

titulo "5/5 Conferindo"
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true; }
api_ok=0
for _ in $(seq 1 40); do
  if [ "$(status --resolve "$dominio:443:127.0.0.1" "https://$dominio/api/v1/health")" = 200 ]; then api_ok=1; break; fi
  sleep 6
done
if [ "$api_ok" = 1 ]; then ok "https://$dominio responde com HTTPS"
else aviso "O HTTPS ainda não respondeu. Se o DNS acabou de ser criado, espere e rode: sudo bash $APP_DIR/infra/servidor/atualizar.sh"; fi

token="$(valor META_WEBHOOK_VERIFY_TOKEN)"
if [ "$api_ok" = 1 ]; then
  desafio="wco$(aleatorio 4)"
  resp="$(curl -s --max-time 10 --resolve "$dominio:443:127.0.0.1" "https://$dominio/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=$token&hub.challenge=$desafio" || true)"
  [ "$resp" = "$desafio" ] && ok "Webhook da Meta pronto para a verificação" || aviso "O webhook da Meta não respondeu à verificação (resposta: ${resp:0:80})."
  c="$(status --resolve "$dominio:443:127.0.0.1" -X POST -H 'content-type: application/json' -H "X-Cakto-Timestamp: $(date +%s)" -H 'X-Cakto-Signature: v1=00' -d '{"event":"teste","data":{}}' "https://$dominio/api/v1/billing/cakto")"
  case "$c" in
    401) ok "Webhook da Cakto no ar (recusa entregas sem a assinatura certa)" ;;
    503) aviso "Webhook da Cakto no ar, mas sem o secret: os pagamentos ainda não ativam planos." ;;
    *) aviso "O webhook da Cakto respondeu $c." ;;
  esac
fi

if [ -n "$admin" ] && sim "Criar a sua conta de administrador ($admin) ou trocar a senha dela agora?"; then
  compose run --rm -e ADMIN_EMAIL="$admin" migrate pnpm -s criar-admin </dev/tty || aviso "Não deu para criar a conta agora. Rode de novo: sudo bash $APP_DIR/infra/servidor/criar-admin.sh"
fi

cat <<EOF

==================================================================
 WCO no ar: https://$dominio
==================================================================
 Login do administrador: $admin  (menu "Plataforma (interno)")
 Clientes se cadastram em: https://$dominio/signup

$( [ "$(valor META_PENDENTE)" = "true" ] && printf '%s\n' " ⚠ Meta ainda não configurada. Quando tiver o ID e a chave do app, rode de novo:" "     sudo bash $APP_DIR/infra/servidor/instalar.sh   (responda n em 'usar a mesma configuração')" "" || true)
 Falta configurar fora daqui (docs/SERVIDOR.md, passo 5):
  • Meta (developers.facebook.com › seu app › WhatsApp › Configuração › Webhook):
      URL de retorno:        https://$dominio/api/v1/webhooks/meta
      Token de verificação:  rode  sudo grep VERIFY_TOKEN $ENV_FILE
      Campos:                messages (e os demais que quiser acompanhar)
  • Cakto (Integrações › Webhooks › editar o webhook do WCO):
      URL: https://$dominio/api/v1/billing/cakto   e clique em "Testar webhook".

 Atualizar para a versão mais nova:  sudo bash $APP_DIR/infra/servidor/atualizar.sh
 Ver os registros:                   sudo bash $APP_DIR/infra/servidor/wco.sh logs -f --tail 100 api worker
 Backups do banco (diários):         $APP_DIR/backups
EOF
