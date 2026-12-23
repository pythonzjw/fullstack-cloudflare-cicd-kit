# PulseGuard operations runbook

Run these commands from the deployment clone on the host. The application stores service URLs, incidents and alert payloads. Restrict access to the host, database, backups, logs and console to authorized operators. Do not include secrets in incident reports.

## First checks

```bash
curl -fsS -i http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
curl -fsS http://127.0.0.1:3000/api/overview
```

- Liveness fails: check the listener and application processes. In blue-green mode, inspect Nginx and the active slot first.
- Liveness passes but readiness fails: check PostgreSQL health, connectivity, disk space and migration errors. Do not switch traffic.
- The API is healthy but checks are stale: verify the scheduler container and compare the last two check timestamps. Browser polling is independent of probe scheduling.
- The local console works but remote access fails: follow [Tunnel recovery](#tunnel-recovery). Do not bind the origin to a public interface.

## Deployment topology

Prerequisites: Bash, Docker with Compose 2.24.4+, curl, gzip and awk. Prepare `.env` as described in the [README](README.md#run-with-postgresql). Use a persistent deployment clone with a private `.env` and enough disk space for two app builds, assets and backups.

**Single instance:** use `docker compose -f docker-compose.prod.yml`. The app owns the loopback port and runs the scheduler. Rebuilding it in place can interrupt service.

**Blue-green:** start with this topology on a fresh host. Keep the same project directory for every deployment. The overlay gives the loopback port to Nginx and defines two internal HTTP slots plus one scheduler. Do not run a generic `up` across the overlay: the deployment script initializes routing and the scheduler image first.

```bash
bg() {
  docker compose -f docker-compose.prod.yml -f deploy/compose.blue-green.yml "$@"
}
bg config --quiet
./scripts/deploy-blue-green.sh
bg ps
curl -fsSI http://127.0.0.1:3000/healthz
```

On first boot the active slot is blue. Inspect the `X-PulseGuard-Slot` header and `.deploy/active.conf`. Both web slots have `ENABLE_SCHEDULER=false`. The unexposed `scheduler` container alone has it enabled. Never scale this service above one replica. The overview reports the responding process's flag, not the status of another container.

Moving an existing single-instance installation onto this topology transfers port ownership. Schedule a maintenance window and validate a backup before that change. The zero-downtime target applies to subsequent compatible application releases, not host outages, database upgrades, breaking schema changes or replacement of the ingress itself.

## Application release checklist

1. Review the approved commit and CI result. Confirm the currently serving slot is healthy and record its image and commit. Keep the old and new API, schema and scheduler compatible. Defer destructive migrations until the rollback window closes.
2. Run a backup and a [restore drill](#postgresql-backup-and-restore-drill). Confirm there is enough space for the new build. Preserve `.deploy/`, including cached hashed assets for clients still using the previous page.
3. In a separate shell, exercise the entry point during the rollout. Stop the loop with Ctrl+C after validation. Any nonzero exit is a failed continuity check.

   ```bash
   while :; do
     for path in / /healthz /readyz /api/overview; do
       curl --max-time 4 -fsS "http://127.0.0.1:3000$path" -o /dev/null || exit 1
     done
     sleep 1
   done
   ```

4. Run `./scripts/deploy-blue-green.sh`. It rebuilds only the inactive slot, waits for readiness, copies hashed assets and verifies the candidate before changing the Nginx route. It reloads Nginx and checks the slot header and readiness through the loopback listener. Old workers drain existing connections. The previous slot remains available for rollback.
5. Verify both an already-open page and a fresh page. Check that their scripts and styles load, probes are about 15 seconds apart and the same event has not produced duplicate alerts. In staging, carry a simulated outage across the switch and confirm one open and one recovery log with the same incident ID. Never run this drill against a live paging channel.
6. When the scheduler code or its configuration changes, run `./scripts/deploy-blue-green.sh update-scheduler` after the web release is stable. It replaces the single scheduler using the active image. This separate action can delay a probe; verify new check timestamps. Standard web releases leave scheduling untouched.

### Rollback

A failed candidate leaves the active slot in place. A failed switch attempts to restore the previous route automatically. **Check the slot header first**, so a second switch does not undo a successful recovery.

```bash
cat .deploy/active.conf
curl -fsSI http://127.0.0.1:3000/healthz
bg ps
bg logs --tail=80 app blue green scheduler
# Only if a bad release is still serving and the previous slot is healthy:
./scripts/deploy-blue-green.sh rollback
curl -fsS http://127.0.0.1:3000/readyz
```

If the scheduler was also upgraded and must revert, run `update-scheduler` against the restored slot. Routing rollback never restores a database. If no rollback marker is present, rebuild a known-good compatible commit into the inactive slot. Check for a running deployment before investigating a stale `.deploy/lock`. Never remove the state directory to force a deployment.

### GitHub Actions

Hosted CI runs on pull requests, pushes to main, version tags and manual dispatch. It exercises both stores, the frontend, shell syntax, Compose configurations and a container smoke test. No production credentials are needed.

The optional deployment job requires deliberate setup:

- Protect `main`, release tags matching `v*` and the `production` environment. Require review for deployments. Never offer a privileged production runner to unreviewed workflows or pull requests.
- Use a restricted runner group named `pulseguard-production` limited to the approved deployment workflow and trusted refs. If your account cannot enforce that restriction, leave deployment disabled and release manually from the host.
- Set the environment variable **in GitHub Actions variables** named `PULSEGUARD_DEPLOY_DIR` to an absolute path outside the runner workspace. This must be a clean, full clone with the trusted repository as `origin`, a configured `.env`, and persistent deployment state. The runner must have access to Docker and the clone.
- Only then set the repository variable `PULSEGUARD_DEPLOY_ENABLED=true`. Dispatch on protected `main` or push an approved protected version tag. The job fetches main, verifies the requested commit is in its history, checks it out detached and runs the release script. Ordinary main pushes only run CI.

## PostgreSQL backup and restore drill

The Compose database uses a named volume. Do not remove it when replacing application containers. Backup retention defaults to 14 days and is unrelated to the 30-day check history.

```bash
RETENTION_DAYS=14 ./scripts/backup-postgres.sh
# Use the exact file printed by the successful backup:
./scripts/restore-drill.sh backups/pulseguard-YYYYMMDDTHHMMSSZ-PID.sql.gz
```

The backup streams `pg_dump` through gzip, verifies the compressed stream contains data and publishes a timestamped file only after checks pass. The script removes expired matching files in `backups/`. Schedule it through the host's job scheduler using the absolute script path and capture its structured logs. Keep a separately protected off-host copy and test it regularly.

The drill uses a disposable PostgreSQL 16 container with no network or production volume. It imports the SQL into a temporary database and compares row counts for monitors, checks, incidents and deliveries to the COPY data in that **same backup**, not the changing live database. It then drops the temporary database and removes the container and its anonymous volume. A mismatch or cleanup failure is a failed drill.

For data loss, stop writes and scheduling, preserve the current volume, select an approved recovery point and verify the archive first. Restore into a **new** cluster, validate ownership, row counts and readiness, then explicitly switch the application connection. Keep the prior cluster isolated until the recovery is accepted. Never replay an archive directly into the live service as a test.

## Cloudflare Access and Tunnel

The repository is public; the operations console is for authorized users only. Keep inbound firewall ports closed. Use one of the following management models.

1. Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) for the entire hostname. Require an explicit Allow policy for operators. Do not exempt API, asset, health or simulation paths.
2. For the remotely managed Compose tunnel, route the hostname to `http://app:3000` on the Compose network. Enable **Protect with Access** and require the correct team and application audience. Store the connector token only in the deployment's private `.env` as `CLOUDFLARE_TUNNEL_TOKEN`. A tunnel token authenticates the connector, not end users.
3. Start only the connector after confirming the Access policy. For blue-green, run `bg --profile tunnel up -d --no-deps cloudflared`. For a single instance, run `docker compose -f docker-compose.prod.yml --profile tunnel up -d --no-deps cloudflared`.
4. In a signed-out browser, both `/` and `/api/overview` must require authentication or deny access. Verify the console and API separately as an approved user. Keep health checks internal.

For a locally managed tunnel, use [the sample configuration](deploy/cloudflare/config.yml.example) instead of the token profile. Supply local credentials and the application audience outside version control. The [Access validation settings](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#access-settings) must match your application. The sample file does not configure a remotely managed tunnel.

### Tunnel recovery

- If the loopback health checks fail, restore the origin first. For HTTP 502 errors check the internal service name, port and Docker network. Inside the connector container, loopback points to the connector itself.
- If the origin is healthy, inspect connector status and logs with `bg --profile tunnel logs --tail=80 cloudflared` or the equivalent base Compose command. Verify outbound connectivity, DNS, the route and connector credentials. Redact logs before sharing.
- If authorization fails, check the identity policy, team and audience. Do not bypass Access. Stop the connector if an anonymous request reaches the console or API.
- After rotating an exposed or invalid token, update the private environment file and recreate only the connector with `bg --profile tunnel up -d --no-deps --force-recreate cloudflared`. Repeat both identity tests.

## Respond to an incident

1. Inspect the most recent bar and note the UTC timestamp, expected and actual HTTP status, latency and error. Check whether multiple services changed at once, which may indicate a shared network or scheduler problem.
2. Verify the target independently. Check recent deploys and dependencies. Use **Check Now** to collect a fresh result. A degraded response is not a successful check.
3. Expand the alert and inspect its channel, event ID and delivery status. With no webhook configured, simulation is intentional. With a URL configured, incident transitions including demo events are sent externally. A timeout or transient response can cause up to three attempts with the same `X-PulseGuard-Delivery` ID. Deduplicate on this ID when possible. A failed or interrupted delivery does not roll back the incident; notify responders separately if needed.
4. Apply the mitigation and select **Resolve**. A check that is still slow or failing returns 409 and leaves the incident open. A successful manual or automatic probe records recovery. For a deliberate demo outage, use **Recover Outage** to remove the override first.
5. Confirm subsequent probes stay green and inspect the recovery alert. The historical uptime percentage only returns to 100% when every failed or slow result has left the window. Record the cause and follow-up in the incident record used by your team.
