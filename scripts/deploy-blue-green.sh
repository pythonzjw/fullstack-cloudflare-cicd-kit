#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

compose() {
  docker compose -f docker-compose.prod.yml -f deploy/compose.blue-green.yml "$@"
}

fail() {
  echo "$*" >&2
  exit 1
}

write_route() {
  printf 'set $slot %s;\n' "$1" > .deploy/active.tmp
  chmod 644 .deploy/active.tmp
  mv .deploy/active.tmp .deploy/active.conf
}

reload() {
  compose exec -T app nginx -t && compose exec -T app nginx -s reload
}

# A successful response alone may come from an old worker draining its connections.
check_route() {
  local attempt
  for attempt in {1..15}; do
    if curl -fsS --max-time 3 -D - -o /dev/null http://127.0.0.1:3000/healthz |
      tr -d '\r' | grep -qi "^X-PulseGuard-Slot: $1$" &&
      curl -fsS --max-time 3 -o /dev/null http://127.0.0.1:3000/readyz; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Both HTTP slots have scheduling disabled. Replace this singleton separately.
update_scheduler() {
  local image
  image=$(docker inspect -f '{{.Image}}' "$(compose ps -q "$1")")
  docker image tag "$image" pulseguard-scheduler:current
  compose up -d --no-deps --wait --wait-timeout 90 scheduler
}

active=
switching=false
cleanup() {
  if [[ $switching == true ]]; then
    if [[ -n $active ]]; then
      echo "Switch failed. Restoring $active." >&2
      if ! (write_route "$active" && reload && check_route "$active"); then
        echo "Rollback verification failed. Check Nginx and slot health immediately." >&2
      fi
    else
      rm -f .deploy/active.conf
    fi
  fi
  rm -rf .deploy/lock
}

mkdir -p .deploy/assets
chmod 755 .deploy .deploy/assets
mkdir .deploy/lock 2>/dev/null || fail "Deployment locked. Check .deploy/lock before retrying."
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

if [[ -f .deploy/active.conf ]]; then
  case "$(cat .deploy/active.conf)" in
    'set $slot blue;') active=blue ;;
    'set $slot green;') active=green ;;
    *) fail "Unknown active slot. Inspect .deploy/active.conf." ;;
  esac
fi
target=blue
if [[ $active == blue ]]; then target=green; fi

case "${1:-deploy}" in
  deploy)
    if [[ -z $active && -n $(compose ps -q app) ]]; then
      fail "An app is already running without blue-green state. Check the deployment mode before continuing."
    fi
    compose up -d --no-recreate --wait --wait-timeout 90 postgres
    # A rebuild replaces the inactive slot, invalidating its rollback marker.
    rm -f .deploy/rollback
    compose up -d --build --no-deps --wait --wait-timeout 90 "$target"
    compose cp "$target:/app/frontend/dist/assets" .deploy/lock/
    mv .deploy/lock/assets/* .deploy/assets/
    if [[ -z $active ]]; then update_scheduler "$target"; fi
    ;;
  rollback)
    [[ -f .deploy/rollback && $(cat .deploy/rollback) == "$target" ]] ||
      fail "No previous release is available."
    ;;
  update-scheduler)
    [[ -n $active ]] || fail "Deploy the application first."
    update_scheduler "$active"
    exit 0
    ;;
  *) fail "Usage: $0 [deploy|rollback|update-scheduler]" ;;
esac

compose exec -T "$target" node -e \
  "fetch('http://127.0.0.1:3000/readyz', {signal: AbortSignal.timeout(4000)}).then(r => process.exit(r.ok ? 0 : 1))"
switching=true
write_route "$target"
if [[ -z $active ]]; then
  compose up -d --no-deps --wait --wait-timeout 90 app
else
  reload
fi
check_route "$target" || fail "The $target slot failed its smoke check."
if [[ -n $active ]]; then printf '%s\n' "$active" > .deploy/rollback; fi
switching=false
echo "Serving $target. The scheduler runs independently of HTTP releases."
