#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! -s $1 ]]; then
  echo "Usage: $0 <backup.sql.gz>" >&2
  exit 1
fi
archive=$1

# Count COPY rows in the dump itself. The live database can change during a drill.
expected=$(gzip -dc -- "$archive" | awk '
  /^COPY public\.(monitors|check_results|incidents|webhook_logs) \(/ {
    table = $2
    sub(/^public\./, "", table)
    seen[table]++
    next
  }
  $0 == "\\." { table = ""; next }
  table { rows[table]++ }
  END {
    split("monitors check_results incidents webhook_logs", names, " ")
    for (i = 1; i <= 4; i++) {
      if (seen[names[i]] != 1) {
        print "Expected one COPY block for " names[i] > "/dev/stderr"
        exit 1
      }
      printf "%s=%d\n", names[i], rows[names[i]]
    }
  }')

# This disposable cluster has no network, published ports or production mounts.
db=pulseguard_drill
container=$(docker run -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine)
cleanup() {
  local result=$?
  docker exec "$container" dropdb -U postgres --if-exists --force "$db" || result=1
  docker rm -fv "$container" >/dev/null || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

for attempt in {1..60}; do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 1
done
docker exec "$container" createdb -U postgres "$db"
psql=(docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$db")
gzip -dc -- "$archive" | "${psql[@]}" -q --single-transaction -f - >/dev/null

actual=$("${psql[@]}" -At <<'SQL'
SELECT 'monitors=' || count(*) FROM public.monitors;
SELECT 'check_results=' || count(*) FROM public.check_results;
SELECT 'incidents=' || count(*) FROM public.incidents;
SELECT 'webhook_logs=' || count(*) FROM public.webhook_logs;
SQL
)
if [[ $expected != "$actual" ]]; then
  printf 'Restore mismatch. Expected:\n%s\nRestored:\n%s\n' "$expected" "$actual" >&2
  exit 1
fi
printf 'Restored row counts match the backup:\n%s\n' "$actual"
