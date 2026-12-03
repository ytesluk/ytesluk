#!/usr/bin/env bash
# WCO — cria a conta do administrador (PLATFORM_ADMIN_EMAILS) ou troca a senha dela.
#   sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/criar-admin.sh [email]
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "$(id -u)" -eq 0 ] || { echo "Rode com sudo."; exit 1; }
email="${1:-$(grep -E '^PLATFORM_ADMIN_EMAILS=' .env.producao | cut -d= -f2- | tr -d "'" | cut -d, -f1)}"
docker compose -p wco --env-file .env.producao -f docker-compose.yml -f infra/servidor/compose.producao.yml \
  run --rm -e ADMIN_EMAIL="$email" migrate pnpm -s criar-admin
