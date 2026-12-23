import { randomUUID } from 'node:crypto'
import { access, constants, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import type {
  Check, CheckOutcome, Incident, Monitor, MonitorInput, Snapshot, Store, WebhookLog,
} from './model.js'
import { schema } from './schema.js'
import { demoData } from './seed.js'

const windowSize = 30
const historySize = 30
const removedCause = 'Monitoring was stopped before recovery could be verified.'
type MakeLog = (incident: Incident) => WebhookLog

function newMonitor(input: MonitorInput): Monitor {
  return { ...input, id: randomUUID(), createdAt: new Date().toISOString(), simulatedOutage: false, checks: [] }
}

// Both stores call this inside their write boundary, before persisting the alert.
function transition(
  monitor: Monitor, open: Incident | undefined, check: Check,
  simulatedOutage: boolean | undefined, makeLog: MakeLog, expectedSimulation?: boolean,
): CheckOutcome | null {
  const last = monitor.checks.at(-1)
  if (last && check.checkedAt < last.checkedAt) return null
  if (expectedSimulation !== undefined && monitor.simulatedOutage !== expectedSimulation) return null

  monitor.simulatedOutage = simulatedOutage ?? monitor.simulatedOutage
  monitor.checks = [...monitor.checks, check].slice(-windowSize)
  let incident: Incident | null = null
  if (open && check.status === 'up') {
    incident = { ...open, resolvedAt: check.checkedAt }
  } else if (!open && check.status !== 'up') {
    incident = {
      id: randomUUID(), monitorId: monitor.id, monitorName: monitor.name,
      openedAt: check.checkedAt, resolvedAt: null, rootCause: null,
      detail: check.error ?? `Probe reported ${check.status} after ${check.latencyMs} ms.`,
    }
  }
  return { monitor, check, incident, webhook: incident ? makeLog(incident) : null }
}

export class LocalJsonStore implements Store {
  readonly mode = 'local'
  private state: Snapshot = { monitors: [], incidents: [], webhookLogs: [] }
  private tail = Promise.resolve()

  constructor(
    private readonly file = './data/pulseguard-state.json',
    private readonly seed = false,
    private readonly port = 3000,
  ) {}

  async init(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    try {
      const data: Snapshot = JSON.parse(await readFile(this.file, 'utf8'))
      if (![data.monitors, data.incidents, data.webhookLogs].every(Array.isArray)) {
        throw new Error('Invalid PulseGuard state file')
      }
      this.state = data
      if (!this.seed || data.monitors.length || data.incidents.length || data.webhookLogs.length) return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await this.persist(this.seed ? demoData(this.port) : this.state)
  }

  async ready(): Promise<void> {
    await access(this.file, constants.R_OK)
    await access(dirname(this.file), constants.W_OK)
  }

  private async persist(next: Snapshot): Promise<void> {
    const temp = `${this.file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      await rename(temp, this.file)
      this.state = next
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  }

  // Failed writes reject their caller without poisoning later writes or changing the live state.
  private mutate<T>(change: (draft: Snapshot) => T): Promise<T> {
    const operation = this.tail.then(async () => {
      const draft = structuredClone(this.state)
      const result = change(draft)
      await this.persist(draft)
      return structuredClone(result)
    })
    this.tail = operation.then(() => {}, () => {})
    return operation
  }

  async snapshot(): Promise<Snapshot> {
    await this.tail
    const { monitors, incidents, webhookLogs } = this.state
    let resolved = 0
    return structuredClone({
      monitors,
      incidents: incidents.filter(incident => !incident.resolvedAt || ++resolved <= historySize),
      webhookLogs: webhookLogs.slice(0, historySize),
    })
  }

  async get(id: string): Promise<Monitor | null> {
    await this.tail
    return structuredClone(this.state.monitors.find(m => m.id === id) ?? null)
  }

  create(input: MonitorInput): Promise<Monitor> {
    return this.mutate(({ monitors }) => {
      const monitor = newMonitor(input)
      monitors.push(monitor)
      return monitor
    })
  }

  delete(id: string): Promise<boolean> {
    return this.mutate(({ monitors, incidents }) => {
      const index = monitors.findIndex(m => m.id === id)
      if (index < 0) return false
      monitors.splice(index, 1)
      const open = incidents.find(i => i.monitorId === id && !i.resolvedAt)
      if (open) {
        open.resolvedAt = new Date().toISOString()
        open.rootCause = removedCause
      }
      return true
    })
  }

  recordCheck(id: string, check: Check, simulatedOutage: boolean | undefined, makeLog: MakeLog, expectedSimulation?: boolean) {
    return this.mutate(({ monitors, incidents, webhookLogs }) => {
      const monitor = monitors.find(m => m.id === id)
      if (!monitor) return null
      const open = incidents.find(i => i.monitorId === id && !i.resolvedAt)
      const outcome = transition(monitor, open, structuredClone(check), simulatedOutage, makeLog, expectedSimulation)
      if (outcome?.incident) {
        if (open) Object.assign(open, outcome.incident)
        else {
          // Probes for different targets may finish in a different order than they started.
          incidents.unshift(outcome.incident)
          incidents.sort((a, b) => b.openedAt.localeCompare(a.openedAt))
        }
      }
      if (outcome?.webhook) {
        webhookLogs.unshift(outcome.webhook)
        webhookLogs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      }
      return outcome
    })
  }

  updateLog(log: WebhookLog): Promise<void> {
    return this.mutate(({ webhookLogs }) => {
      const current = webhookLogs.find(entry => entry.id === log.id)
      if (!current) throw new Error('Unknown webhook delivery')
      current.status = log.status
      current.httpStatus = log.httpStatus
    })
  }

  close(): Promise<void> {
    return this.tail
  }
}

// Normalize both top-level and nested PostgreSQL timestamps to the API's UTC representation.
const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
const monitorQuery = `
  SELECT m.id, m.name, m.url, m.expected_status AS "expectedStatus", m.timeout_ms AS "timeoutMs",
         ${iso('m.created_at')} AS "createdAt", m.simulated_outage AS "simulatedOutage",
         (SELECT coalesce(jsonb_agg(to_jsonb(recent) - 'position' ORDER BY recent.position), '[]')
          FROM (
            SELECT id, ${iso('checked_at')} AS "checkedAt", status, http_status AS "httpStatus",
                   latency_ms AS "latencyMs", error, position
            FROM check_results WHERE monitor_id = m.id
            ORDER BY checked_at DESC, position DESC LIMIT ${windowSize}
          ) recent) AS checks
  FROM monitors m`

const incidentColumns = `id, monitor_id AS "monitorId", monitor_name AS "monitorName",
  ${iso('opened_at')} AS "openedAt", ${iso('resolved_at')} AS "resolvedAt", detail, root_cause AS "rootCause"`

async function insertMonitor(db: PoolClient, m: Monitor): Promise<void> {
  await db.query(
    'INSERT INTO monitors (id, name, url, expected_status, timeout_ms, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [m.id, m.name, m.url, m.expectedStatus, m.timeoutMs, m.createdAt],
  )
}

async function insertCheck(db: PoolClient, id: string, c: Check): Promise<void> {
  await db.query(
    `INSERT INTO check_results (id, monitor_id, checked_at, status, http_status, latency_ms, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [c.id, id, c.checkedAt, c.status, c.httpStatus, c.latencyMs, c.error],
  )
}

async function saveIncident(db: PoolClient, i: Incident): Promise<void> {
  await db.query(
    `INSERT INTO incidents (id, monitor_id, monitor_name, opened_at, resolved_at, detail, root_cause)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET resolved_at = EXCLUDED.resolved_at`,
    [i.id, i.monitorId, i.monitorName, i.openedAt, i.resolvedAt, i.detail, i.rootCause],
  )
}

async function insertLog(db: PoolClient, log: WebhookLog): Promise<void> {
  await db.query(
    `INSERT INTO webhook_logs (id, incident_id, monitor_name, event, channel, created_at, status, http_status, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [log.id, log.incidentId, log.monitorName, log.event, log.channel, log.createdAt, log.status, log.httpStatus, log.payload],
  )
}

export class PostgresStore implements Store {
  readonly mode = 'postgres'
  private readonly pool: Pool

  constructor(databaseUrl: string, private readonly seed: boolean, private readonly port: number) {
    this.pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 })
    this.pool.on('error', () => console.error('An idle PostgreSQL connection was lost.'))
  }

  private async transaction<T>(action: (db: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const db = await this.pool.connect()
    try {
      await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
      const result = await action(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  }

  async init(): Promise<void> {
    await this.transaction(async db => {
      // Serialize schema creation and seeding even if two releases start together.
      await db.query("SELECT pg_advisory_xact_lock(hashtext('pulseguard:bootstrap'))")
      await db.query(schema)
      await db.query("DELETE FROM check_results WHERE checked_at < now() - interval '30 days'")
      if (!this.seed) return
      const { rowCount } = await db.query('SELECT 1 FROM monitors UNION ALL SELECT 1 FROM incidents LIMIT 1')
      if (rowCount) return
      const data = demoData(this.port)
      for (const m of data.monitors) {
        await insertMonitor(db, m)
        for (const check of m.checks) await insertCheck(db, m.id, check)
      }
      for (const incident of data.incidents) await saveIncident(db, incident)
      for (const log of data.webhookLogs) await insertLog(db, log)
    })
  }

  async ready(): Promise<void> {
    await this.pool.query('SELECT 1')
  }

  snapshot(): Promise<Snapshot> {
    return this.transaction(async db => {
      const monitors = await db.query<Monitor>(`${monitorQuery} ORDER BY m.position`)
      const incidents = await db.query<Incident>(`
        SELECT ${incidentColumns} FROM (
          SELECT * FROM incidents WHERE resolved_at IS NULL
          UNION ALL
          (SELECT * FROM incidents WHERE resolved_at IS NOT NULL
           ORDER BY opened_at DESC, position DESC LIMIT ${historySize})
        ) recent ORDER BY opened_at DESC, position DESC`)
      const logs = await db.query<WebhookLog>(`
        SELECT id, incident_id AS "incidentId", monitor_name AS "monitorName", event, channel,
               ${iso('created_at')} AS "createdAt", status, http_status AS "httpStatus", payload
        FROM webhook_logs ORDER BY created_at DESC, position DESC LIMIT ${historySize}`)
      return { monitors: monitors.rows, incidents: incidents.rows, webhookLogs: logs.rows }
    }, true)
  }

  async get(id: string): Promise<Monitor | null> {
    const result = await this.pool.query<Monitor>(`${monitorQuery} WHERE m.id = $1`, [id])
    return result.rows[0] ?? null
  }

  async create(input: MonitorInput): Promise<Monitor> {
    const monitor = newMonitor(input)
    await this.transaction(db => insertMonitor(db, monitor))
    return monitor
  }

  delete(id: string): Promise<boolean> {
    return this.transaction(async db => {
      const { rowCount } = await db.query('DELETE FROM monitors WHERE id = $1', [id])
      if (!rowCount) return false
      await db.query(
        'UPDATE incidents SET resolved_at = now(), root_cause = $2 WHERE monitor_id = $1 AND resolved_at IS NULL',
        [id, removedCause],
      )
      return true
    })
  }

  recordCheck(id: string, check: Check, simulatedOutage: boolean | undefined, makeLog: MakeLog, expectedSimulation?: boolean) {
    return this.transaction(async db => {
      // Read the latest checks only after the previous writer has committed.
      const lock = await db.query('SELECT id FROM monitors WHERE id = $1 FOR UPDATE', [id])
      if (!lock.rowCount) return null
      const { rows: [monitor] } = await db.query<Monitor>(`${monitorQuery} WHERE m.id = $1`, [id])
      if (!monitor) return null
      const { rows: [open] } = await db.query<Incident>(
        `SELECT ${incidentColumns} FROM incidents WHERE monitor_id = $1 AND resolved_at IS NULL`, [id],
      )
      const outcome = transition(monitor, open, check, simulatedOutage, makeLog, expectedSimulation)
      if (!outcome) return null
      if (simulatedOutage !== undefined) {
        await db.query('UPDATE monitors SET simulated_outage = $2 WHERE id = $1', [id, simulatedOutage])
      }
      await insertCheck(db, id, check)
      await db.query("DELETE FROM check_results WHERE monitor_id = $1 AND checked_at < now() - interval '30 days'", [id])
      if (outcome.incident) await saveIncident(db, outcome.incident)
      if (outcome.webhook) await insertLog(db, outcome.webhook)
      return outcome
    })
  }

  async updateLog(log: WebhookLog): Promise<void> {
    const { rowCount } = await this.pool.query(
      'UPDATE webhook_logs SET status = $2, http_status = $3 WHERE id = $1',
      [log.id, log.status, log.httpStatus],
    )
    if (!rowCount) throw new Error('Unknown webhook delivery')
  }

  close(): Promise<void> {
    return this.pool.end()
  }
}
