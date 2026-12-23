#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

build() {
  cd "$1"
  if [[ ! -d node_modules ]]; then
    npm ci --no-fund --no-audit
  fi
  npm run build
}

build backend &
backend_pid=$!
build frontend &
frontend_pid=$!
failed=0
wait "$backend_pid" || failed=1
wait "$frontend_pid" || failed=1
if ((failed)); then exit 1; fi

# Do not let an inherited production URL turn a demo into real writes or alerts.
export STORAGE_MODE=local SEED_DEMO_DATA=true ALERT_WEBHOOK_URL='' ENABLE_SCHEDULER=true
export HOST=127.0.0.1 PORT=3000
exec node backend/dist/server.js
