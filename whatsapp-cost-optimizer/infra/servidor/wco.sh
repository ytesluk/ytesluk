#!/usr/bin/env bash
# Atalho para o docker compose do WCO em produção (com o .env.producao e todos os serviços).
#   sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/wco.sh ps
#   sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/wco.sh logs -f --tail 100 api worker
set -euo pipefail
cd "$(dirname "$0")/../.."
exec docker compose -p wco --env-file .env.producao -f docker-compose.yml -f infra/servidor/compose.producao.yml "$@"
