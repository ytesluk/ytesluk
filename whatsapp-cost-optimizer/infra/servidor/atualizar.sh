#!/usr/bin/env bash
# WCO — atualiza o servidor para a versão mais nova do Git e reinicia (dados e configuração ficam).
#   sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/atualizar.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "$(id -u)" -eq 0 ] || { echo "Rode com sudo."; exit 1; }
[ -f .env.producao ] || { echo "Sem .env.producao: rode primeiro infra/servidor/instalar.sh"; exit 1; }
branch="$(git rev-parse --abbrev-ref HEAD)"
git fetch -q origin "$branch"
git merge -q --ff-only FETCH_HEAD
echo "Versão: $(git log --oneline -1)"
compose() { docker compose -p wco --env-file .env.producao -f docker-compose.yml -f infra/servidor/compose.producao.yml "$@"; }
compose up -d --build --remove-orphans
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --filter until=72h >/dev/null 2>&1 || true
compose ps --format 'table {{.Service}}\t{{.Status}}'
echo "[ok] Atualizado."
