#!/bin/sh
# Daily database backup. Run from the backend folder, e.g. with cron:
#   0 3 * * * cd /opt/salon/backend && ./scripts/backup.sh
set -eu
umask 077
mkdir -p backups
file="backups/salon-$(date +%Y%m%d-%H%M%S).dump"
docker compose exec -T db pg_dump -U salon -d salon -Fc > "$file.partial"
mv "$file.partial" "$file"
find backups -name 'salon-*.dump' -mtime +30 -delete
echo "Saved $file. Copy it somewhere off this server too."
