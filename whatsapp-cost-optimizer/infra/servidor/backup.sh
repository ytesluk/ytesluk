#!/bin/sh
# Roda dentro do container "backup" (compose.producao.yml): um pg_dump por dia em /backups
# (pasta ./backups do servidor), guardando os últimos 14 dias.
while true; do
  arquivo="/backups/wco-$(date +%Y-%m-%d_%H%M).dump"
  if pg_dump -Fc -f "$arquivo.parcial"; then
    mv "$arquivo.parcial" "$arquivo"
    echo "backup ok: $arquivo"
  else
    echo "backup FALHOU (veja a mensagem acima)"
  fi
  find /backups -name 'wco-*.dump*' -mtime +14 -delete
  sleep 86400
done
