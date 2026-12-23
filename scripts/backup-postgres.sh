#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

days=${RETENTION_DAYS:-14}
if ! [[ $days =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo 'level=error event=invalid_retention_days expected=1-99999' >&2
  exit 1
fi

mkdir -p backups
archive="backups/pulseguard-$(date -u +%Y%m%dT%H%M%SZ)-$$.sql.gz"
tmp=$(mktemp backups/.dump-XXXXXXXX)
cleanup() {
  if [[ $? != 0 ]]; then echo 'level=error event=backup_failed' >&2; fi
  rm -f "$tmp"
}
trap cleanup EXIT

docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U pulseguard -d pulseguard --no-owner --no-privileges | gzip -c > "$tmp"

# A gzip header alone is nonempty. Read the full stream to check its CRC and payload.
test -s "$tmp"
gzip -dc "$tmp" | awk 'END { exit (NR == 0) }'
mv "$tmp" "$archive"
printf 'level=info event=backup_created file=%s bytes=%d\n' "$archive" "$(wc -c < "$archive")"
find backups -maxdepth 1 -type f -name 'pulseguard-*.sql.gz' \
  -mmin "+$((days * 1440 - 1))" -delete
printf 'level=info event=retention_complete days=%d\n' "$days"
