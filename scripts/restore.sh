#!/bin/sh
# Replace the current database with a backup: ./scripts/restore.sh backups/salon-....dump
set -eu
file="${1:?usage: restore.sh <backup file>}"
test -s "$file"
printf 'This replaces ALL current data with %s. Type RESTORE to continue: ' "$file"
read -r answer
[ "$answer" = "RESTORE" ]
docker compose stop api
docker compose exec -T db dropdb -U salon --force salon
docker compose exec -T db createdb -U salon salon
docker compose exec -T db pg_restore -U salon -d salon --no-owner --exit-on-error < "$file"
docker compose start api
echo "Restored."
