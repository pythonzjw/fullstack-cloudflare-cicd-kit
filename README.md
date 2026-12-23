# PulseGuard

**Production uptime monitoring and an SRE deployment kit.** Probe HTTP services every 15 seconds, follow an incident from the first failed check to recovery, and inspect the alert that was sent. One Node.js service hosts the React console and API.

![PulseGuard showing four services and one resolved latency incident](docs/dashboard.png)

## Run the demo

Use Node.js 24 LTS, npm and Bash. From the repository root:

```bash
./scripts/demo.sh
```

Open [127.0.0.1:3000](http://127.0.0.1:3000). The first run downloads dependencies and builds both packages. After that, a prebuilt demo starts with `node backend/dist/server.js` in a clean shell. No Docker, database server, Cloudflare account or external font service is needed.

The demo script forces local storage, loopback binding and simulated delivery even if your shell has production settings. It seeds an empty `./data/pulseguard-state.json` once. All four targets use this server's `/api/sim/healthy` endpoint. Their initial histories contain 119 successful checks and one slow response, so uptime starts at **99.17%** even though all four are currently healthy.

1. Select **Simulate Outage**. The first healthy demo target starts probing the local 503 endpoint. The override persists across scheduled checks and restarts.
2. Expand **Incident opened** to inspect the JSON. Select **Resolve** while the probe is failing: the event stays open and no recovery notice is sent.
3. Select **Recover Outage**. The next successful check closes that incident and records one recovery notification. The red bars remain until they leave the 30-check window.
4. Try **Add Monitor** with the degraded preset, then **Check Now**. Hover a bar or focus it and use the arrow keys to inspect individual results.

![An open incident with the simulated 503 response and alert history](docs/incident.png)

## Architecture

```mermaid
flowchart LR
  Operator --> Access["Cloudflare Access"]
  Access --> Tunnel["Cloudflare Tunnel"]
  subgraph Host["Deployment host · no public origin port"]
    Connector["cloudflared"] --> Proxy["Nginx · loopback :3000"]
    Proxy -->|active slot| Blue["Blue · API + UI"]
    Proxy -.->|standby| Green["Green · API + UI"]
    Blue --> PG[("PostgreSQL 16")]
    Green --> PG
    Scheduler["Single scheduler · 15 s"] --> PG
    PG --> Dump["Compressed backup"]
    Dump --> Drill["Disposable restore drill"]
  end
  Connector -->|outbound connection| Tunnel
  Scheduler --> Targets["HTTP targets"]
  Scheduler --> Alerts["Slack / Discord / webhook"]
  GitHub["Push / pull request"] --> CI["Tests + build + image smoke test"]
  CI -->|approved tag or manual release| Release["Protected deployment runner"]
  Release -->|prepare inactive slot| Green
  Release -->|verify and switch| Proxy
```

In a single-container deployment the app serves the UI, handles the API and schedules probes itself. In blue-green mode both HTTP slots set `ENABLE_SCHEDULER=false`; only the internal scheduler sets it to `true`. The console polls the API; closing a tab never stops monitoring.

### What the numbers mean

| Probe result | Rule | Incident behavior |
| --- | --- | --- |
| UP | Expected HTTP status and latency below 500 ms | Resolve any open incident |
| DEGRADED | Expected status, latency at least 500 ms | Open an incident if none exists |
| DOWN | Unexpected status, timeout or network failure | Open an incident if none exists |

Uptime is the number of UP results divided by all recorded checks in the window. The global calculation pools the latest 30 checks per active monitor; unused slots do not count. Latency includes time spent waiting for failed probes. An unchecked service is pending. The local store keeps 30 checks per monitor; PostgreSQL keeps 30 days. Incident and delivery history are independent of this pruning.

## Run with PostgreSQL

Use Docker with Compose 2.24.4 or newer. Choose **one** topology on a fresh host. Both bind the origin only to `127.0.0.1:3000` and keep PostgreSQL on an internal network.

```bash
# First install only. Do not overwrite an existing deployment's .env.
test -e .env || (umask 077 && cp .env.example .env)
openssl rand -hex 32
```

Set `POSTGRES_PASSWORD` in `.env` to the generated value. Compose builds the PostgreSQL URL. Do not commit the file. Leave the tunnel and webhook settings blank until configured.

```bash
# Option A: single instance. Updates can interrupt requests.
docker compose -f docker-compose.prod.yml up -d --build --wait app

# Option B: instead of option A, start a blue-green installation.
# ./scripts/deploy-blue-green.sh

curl -fsS http://127.0.0.1:3000/readyz
```

Production starts with no monitors unless you opt into seeding before first boot. See the [runbook](RUNBOOK.md) for releases, rollback, Access policies, backups, recovery and incident response. The **Cloudflare Tunnel Ready** badge indicates integration support, not an active or authenticated connection.

### Runtime configuration

The standalone server reads its process environment. Compose reads `.env` for interpolation. The demo script pins its own settings.

| Variable | Behavior |
| --- | --- |
| `HOST`, `PORT` | Standalone defaults: `127.0.0.1`, `3000`. Containers listen on all container interfaces. |
| `STORAGE_MODE` | `local` or `postgres`. If omitted, a nonempty `DATABASE_URL` selects PostgreSQL. |
| `DATABASE_URL` | Required in PostgreSQL mode; startup creates missing tables and indexes. |
| `SEED_DEMO_DATA` | Defaults to true locally and false on PostgreSQL. Only fills an empty store. |
| `ENABLE_SCHEDULER` | Defaults to true. Use exactly one scheduler per database; manual checks still work when false. |
| `ALERT_WEBHOOK_URL` | Empty: record `simulated_delivery`. Otherwise POST Slack, Discord or generic JSON according to the destination host. Use HTTPS in production. |
| `CLOUDFLARE_TUNNEL_TOKEN` | Used by the optional Compose `tunnel` profile, not by the application. |

## HTTP API

The console and API share an origin. Use only the loopback address for local access. For public ingress, protect **every path** with Cloudflare Access, as described in the [runbook](RUNBOOK.md#cloudflare-access-and-tunnel). The app has no separate login.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/healthz` | Process liveness |
| GET | `/readyz` | Storage readiness; 503 if unavailable |
| GET | `/api/overview` | Pooled metrics, current state, monitors, checks, incidents, delivery logs and runtime metadata |
| GET | `/api/monitors` | Active monitors, check windows and metrics |
| POST | `/api/monitors` | Create a pending monitor; returns 201 |
| DELETE | `/api/monitors/:id` | Remove target and checks; archive any incident without claiming recovery; returns 204 |
| POST | `/api/monitors/:id/check` | Run a probe; returns `monitor`, `check`, and any `incident` and `webhook` from the transition |
| POST | `/api/demo/simulate-outage` | Switch a healthy simulator target to 503 and check it immediately |
| POST | `/api/demo/recover` | Clear the override and check the original URL |
| POST | `/api/incidents/:id/resolve` | Recheck; returns 409 if still unhealthy or already closed |
| GET | `/api/sim/healthy`, `/api/sim/degraded`, `/api/sim/down` | 200 after about 35 ms, 200 after about 650 ms, or 503 |

```bash
curl -fsS http://127.0.0.1:3000/api/monitors \
  -H 'Content-Type: application/json' \
  -d '{"name":"Checkout probe","url":"/api/sim/healthy","expectedStatus":200,"timeoutMs":5000}'
```

Supply a name (1–80 characters) and a public HTTP(S) URL or one of the simulator paths. The optional status defaults to 200 and the timeout to 5,000 ms (100–10,000 ms). Targets are visible to console users; never put secrets in them. Probes use GET without following redirects. The server excludes non-public addresses at connection time except for the built-in simulators.

## Development and verification

```bash
(cd backend && npm ci && npm run build && npm test)
(cd frontend && npm ci && npx tsc --noEmit && npm run build)
for script in scripts/*.sh; do bash -n "$script"; done
docker build -t pulseguard:local .
```

For live editing, run `npm run dev` in each package in separate terminals. Vite proxies `/api` to port 3000. Local state is relative to the server's working directory. Keep that directory and port consistent when returning to a saved demo.

The backend tests use real loopback HTTP listeners and isolated state files. Set `TEST_DATABASE_URL` to a disposable PostgreSQL 16 database with schema creation rights to exercise both implementations. Tests never use the production `DATABASE_URL`. The [workflow](.github/workflows/ci-cd.yml) supplies the test service on hosted runners. Deployment is disabled by default.

| Command | Purpose |
| --- | --- |
| `./scripts/backup-postgres.sh` | Write a checked, compressed SQL dump and apply backup retention |
| `./scripts/restore-drill.sh backups/<archive>.sql.gz` | Restore into a disposable cluster, verify row counts and remove the drill database |
| `./scripts/deploy-blue-green.sh` | Prepare and verify the inactive version, then switch Nginx |
| `./scripts/deploy-blue-green.sh rollback` | Route requests back to the previous available slot |
