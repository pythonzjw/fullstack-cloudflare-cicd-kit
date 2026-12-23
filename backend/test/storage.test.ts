import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Pool } from 'pg'
import type { Check, Snapshot, Store } from '../src/model.js'
import { LocalJsonStore, PostgresStore } from '../src/storage.js'
import { makeLog } from '../src/webhook.js'

const input = {
  name: 'Orders', url: 'http://127.0.0.1:3000/api/sim/healthy', expectedStatus: 200, timeoutMs: 5000,
}

function check(status: Check['status'], time: number): Check {
  return {
    id: randomUUID(), checkedAt: new Date(time).toISOString(), status,
    httpStatus: status === 'down' ? 503 : 200,
    latencyMs: status === 'degraded' ? 650 : 35,
    error: status === 'up' ? null : 'Unexpected probe result',
  }
}

async function stateFile(t: TestContext) {
  const dir = await mkdtemp(join(import.meta.dirname, '.storage-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'pulseguard-state.json')
}

async function localStore(t: TestContext) {
  const file = await stateFile(t)
  return {
    open: (seed: boolean) => new LocalJsonStore(file, seed, 3000),
    count: async () => {
      const saved: Snapshot = JSON.parse(await readFile(file, 'utf8'))
      return saved.monitors[0]!.checks.length
    },
  }
}

// Each integration test owns a fresh schema. Never read DATABASE_URL or use the default schema.
const testDatabase = process.env.TEST_DATABASE_URL
async function postgresStore(t: TestContext) {
  const schema = 'test_' + randomUUID().replaceAll('-', '')
  const url = new URL(testDatabase!)
  url.searchParams.set('options', `-csearch_path=${schema}`)
  const pool = new Pool({ connectionString: url.href })
  t.after(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    } finally {
      await pool.end()
    }
  })
  await pool.query(`CREATE SCHEMA ${schema}`)
  return {
    open: (seed: boolean) => new PostgresStore(url.href, seed, 3000),
    count: async () => (await pool.query('SELECT count(*)::int AS total FROM check_results')).rows[0].total,
  }
}

async function start(t: TestContext, store: Store) {
  t.after(() => store.close())
  await store.init()
  await store.ready()
  return store
}

const fixtures = testDatabase ? { local: localStore, postgres: postgresStore } : { local: localStore }
for (const [mode, setup] of Object.entries(fixtures)) {
  test(`${mode}: seeding is idempotent and all demo targets run offline`, async t => {
    const { open } = await setup(t)
    const store = await start(t, open(true))
    const initial = await store.snapshot()
    assert.deepEqual(initial.monitors.map(m => m.name), [
      'Production API Gateway', 'Auth & OAuth Service', 'LLM Inference Worker', 'Billing Webhook Processor',
    ])
    for (const monitor of initial.monitors) {
      assert.equal(monitor.url, input.url)
      assert.equal(monitor.checks.length, 30)
      assert.equal(monitor.checks.at(-1)?.status, 'up')
    }
    const checks = initial.monitors.flatMap(m => m.checks)
    assert.equal(checks.filter(c => c.status === 'degraded').length, 1)
    assert.equal(checks.filter(c => c.status === 'up').length, 119)
    assert.equal(initial.incidents.length, 1)
    assert.ok(initial.incidents[0]?.resolvedAt && initial.incidents[0].rootCause)
    assert.deepEqual(initial.webhookLogs.map(log => log.event), ['incident.resolved', 'incident.opened'])
    assert.ok(initial.webhookLogs.every(log => log.status === 'simulated_delivery'))
    const reopened = await start(t, open(true))
    assert.deepEqual(await reopened.snapshot(), initial)
  })

  test(`${mode}: the dashboard window and physical retention are independent`, async t => {
    const { open, count } = await setup(t)
    const store = await start(t, open(false))
    const { id } = await store.create(input)
    const startTime = Date.now() - 31 * 15_000
    const checks = Array.from({ length: 31 }, (_, i) => check('up', startTime + i * 15_000))
    for (const item of checks) await store.recordCheck(id, item, undefined, makeLog)
    assert.deepEqual((await store.get(id))?.checks, checks.slice(1))
    assert.deepEqual((await store.snapshot()).monitors[0]?.checks, checks.slice(1))
    assert.equal(await count(), mode === 'local' ? 30 : 31)
  })

  test(`${mode}: concurrent results open one incident and recover it once, even across a restart`, async t => {
    const { open } = await setup(t)
    const store = await start(t, open(false))
    const { id } = await store.create(input)
    const at = Date.now() - 10_000
    const attempts = await Promise.all([1, 2, 3].map(() =>
      store.recordCheck(id, check('down', at), true, makeLog)))
    assert.equal(attempts.filter(result => result?.webhook).length, 1)
    const current = await store.snapshot()
    assert.equal(current.incidents.length, 1)
    assert.equal(current.monitors[0]?.checks.length, 3)
    assert.equal(current.webhookLogs.length, 1)
    assert.equal(current.monitors[0]?.simulatedOutage, true)
    const reopened = await start(t, open(false))
    assert.equal(await reopened.recordCheck(id, check('up', at - 1), undefined, makeLog), null)
    assert.equal(await reopened.recordCheck(id, check('up', at + 1), undefined, makeLog, false), null)
    assert.deepEqual(await reopened.snapshot(), current)
    const slow = await reopened.recordCheck(id, check('degraded', at + 1), undefined, makeLog)
    assert.equal(slow?.incident, null)
    assert.equal(slow?.webhook, null)
    const recovered = await reopened.recordCheck(id, check('up', at + 2), false, makeLog)
    assert.equal(recovered?.monitor.simulatedOutage, false)
    assert.equal(recovered?.incident?.id, current.incidents[0]?.id)
    assert.equal(recovered?.incident?.resolvedAt, new Date(at + 2).toISOString())
    assert.equal(recovered?.webhook?.event, 'incident.resolved')
    await reopened.recordCheck(id, check('up', at + 3), undefined, makeLog)
    assert.equal((await reopened.snapshot()).webhookLogs.length, 2)
  })

  test(`${mode}: a failed transition rolls back; removing a target archives without a recovery alert`, async t => {
    const { open } = await setup(t)
    const store = await start(t, open(false))
    const monitor = await store.create(input)
    const failure = check('down', Date.now())
    await assert.rejects(store.recordCheck(monitor.id, failure, true, () => {
      throw new Error('Cannot format alert')
    }), /Cannot format alert/)
    assert.deepEqual(await store.snapshot(), { monitors: [monitor], incidents: [], webhookLogs: [] })
    const outcome = await store.recordCheck(monitor.id, failure, true,
      incident => makeLog(incident, 'https://example.com/alerts'))
    assert.equal(outcome?.webhook?.status, 'pending')
    const delivered = { ...outcome!.webhook!, status: 'delivered' as const, httpStatus: 204 }
    await store.updateLog(delivered)
    assert.equal(await store.delete(monitor.id), true)
    assert.equal(await store.delete(monitor.id), false)
    assert.equal(await store.get(monitor.id), null)
    const archived = await store.snapshot()
    assert.equal(archived.monitors.length, 0)
    assert.ok(archived.incidents[0]?.resolvedAt)
    assert.match(archived.incidents[0]!.rootCause!, /stopped/)
    assert.deepEqual(archived.webhookLogs, [delivered])
  })

  test(`${mode}: history is newest first when probes finish out of order`, async t => {
    const { open } = await setup(t)
    const store = await start(t, open(false))
    const newer = await store.create(input)
    const older = await store.create({ ...input, name: 'Payments' })
    await store.recordCheck(newer.id, check('down', Date.now()), undefined, makeLog)
    await store.recordCheck(older.id, check('down', Date.now() - 5_000), undefined, makeLog)
    const { incidents, webhookLogs } = await store.snapshot()
    assert.deepEqual(incidents.map(i => i.monitorId), [newer.id, older.id])
    assert.deepEqual(webhookLogs.map(log => log.monitorName), [newer.name, older.name])
  })
}

test('local: invalid state is never replaced by demo data', async t => {
  const file = await stateFile(t)
  await writeFile(file, '{')
  await assert.rejects(new LocalJsonStore(file, true, 3000).init(), SyntaxError)
  assert.equal(await readFile(file, 'utf8'), '{')
})

if (testDatabase) {
  test('postgres: expired checks are purged without deleting incidents or deliveries', async t => {
    const { open, count } = await postgresStore(t)
    const store = await start(t, open(false))
    const { id } = await store.create(input)
    const day = 86_400_000
    await store.recordCheck(id, check('degraded', Date.now() - 31 * day), undefined, makeLog)
    const recovery = check('up', Date.now() - 29 * day)
    await store.recordCheck(id, recovery, undefined, makeLog)
    assert.equal(await count(), 1)
    const snapshot = await store.snapshot()
    assert.deepEqual(snapshot.monitors[0]?.checks, [recovery])
    assert.equal(snapshot.incidents.length, 1)
    assert.equal(snapshot.webhookLogs.length, 2)
  })
}
