import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CheckOutcome, MonitorView, Overview } from '../src/model.js'
import { LocalJsonStore } from '../src/storage.js'
import { createApp } from '../src/server.js'
import { makeLog } from '../src/webhook.js'
import { demoData } from '../src/seed.js'
import { overview } from '../src/overview.js'

async function fixture(t: TestContext, webhookUrl?: string) {
  const dir = await mkdtemp(join(import.meta.dirname, '.api-'))
  const store = new LocalJsonStore(join(dir, 'state.json'))
  const app = createApp({ store, scheduler: false, webhookUrl })
  t.after(async () => {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  async function request<T>(path: string, method = 'GET', body?: unknown, status = 200): Promise<T> {
    const response = await fetch(base + path, {
      method, headers: body ? { 'content-type': 'application/json' } : {},
      body: JSON.stringify(body),
    })
    const text = await response.text()
    assert.equal(response.status, status, method + ' ' + path + ' ' + text)
    return text ? JSON.parse(text) : null
  }
  const add = (kind: string, options = {}) => request<MonitorView>('/api/monitors', 'POST', {
    name: 'Orders', url: '/api/sim/' + kind, ...options,
  }, 201)
  const check = (id: string) => request<CheckOutcome>('/api/monitors/' + id + '/check', 'POST')
  const read = () => request<Overview>('/api/overview')
  return { base, request, add, check, read, store }
}

test('seeded overview counts only up, using the last 30 actual results for each monitor', () => {
  const data = overview(demoData(4321), 'local', true)
  assert.equal(data.status, 'up')
  assert.equal(data.uptime, 99.17)
  assert.equal(data.monitors.length, 4)
  assert.ok(data.monitors.every(m => m.url === 'http://127.0.0.1:4321/api/sim/healthy' && m.checks.length === 30))
  assert.equal(data.monitors.find(m => m.name === 'LLM Inference Worker')?.uptime, 96.67)
  assert.equal(data.openIncidents, 0)
  assert.ok(data.incidents[0]?.rootCause)
  assert.equal(data.webhookLogs.length, 2)
})

test('health, readiness, monitor lifecycle, defaults and missing targets', async t => {
  const { request, add, read, check, base } = await fixture(t)
  assert.deepEqual(await request('/healthz'), { status: 'ok' })
  assert.deepEqual(await request('/readyz'), { status: 'ready', storageMode: 'local' })
  assert.equal((await read()).uptime, null)
  const m = await add('healthy')
  assert.equal(m.expectedStatus, 200)
  assert.equal(m.timeoutMs, 5000)
  assert.equal(m.url, base + '/api/sim/healthy')
  assert.equal(m.status, 'pending')
  const result = await check(m.id)
  assert.equal(result.check.status, 'up')
  assert.equal(result.check.httpStatus, 200)
  assert.equal(result.webhook, null)
  assert.equal((await request<MonitorView[]>('/api/monitors'))[0]?.uptime, 100)
  await request('/api/monitors/' + m.id, 'DELETE', undefined, 204)
  assert.equal((await read()).monitors.length, 0)
  await request('/api/monitors/' + m.id + '/check', 'POST', undefined, 404)
  await request('/api/demo/simulate-outage', 'POST', undefined, 409)
  await request('/api/not-found', 'GET', undefined, 404)
})

test('non-public destinations, invalid parameters and cross-site mutations are refused', async t => {
  const { request, base } = await fixture(t)
  for (const url of ['file:///etc', '/api/overview', 'http://[::1]/', base + '/healthz', 'http://10.0.0.1/']) {
    await request('/api/monitors', 'POST', { name: 'Invalid', url }, 400)
  }
  await request('/api/monitors', 'POST', { name: 'Orders', url: '/api/sim/down', timeoutMs: 0 }, 400)
  await request('/api/monitors', 'POST', { name: ' ', url: '/api/sim/down' }, 400)
  const response = await fetch(base + '/api/demo/recover', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(response.status, 403)
})

test('slow matches degrade, timeouts fail, and a custom expected status can succeed', async t => {
  const { add, check, read } = await fixture(t)
  const m = await add('degraded')
  const [a, b] = await Promise.all([check(m.id), check(m.id)])
  assert.equal(a.check.id, b.check.id)
  assert.equal(a.check.status, 'degraded')
  assert.equal(a.check.httpStatus, 200)
  assert.ok(a.check.latencyMs >= 500)
  assert.equal((await read()).uptime, 0)
  const timeout = await check((await add('degraded', { timeoutMs: 100 })).id)
  assert.equal(timeout.check.status, 'down')
  assert.equal(timeout.check.httpStatus, null)
  assert.match(timeout.check.error!, /Timed out/)
  const custom = await check((await add('down', { expectedStatus: 503 })).id)
  assert.equal(custom.check.status, 'up')
})

test('outage persists through repeated checks, failed Resolve, and a single recovery', async t => {
  const { add, check, request, read } = await fixture(t)
  const m = await add('healthy')
  await check(m.id)
  const down = await request<CheckOutcome>('/api/demo/simulate-outage', 'POST')
  assert.equal(down.check.httpStatus, 503)
  assert.equal(down.check.status, 'down')
  assert.equal(down.monitor.simulatedOutage, true)
  assert.equal(down.webhook?.status, 'simulated_delivery')
  assert.equal(down.webhook?.payload.event, 'incident.opened')
  assert.ok(down.incident)
  await request('/api/incidents/' + down.incident.id + '/resolve', 'POST', undefined, 409)
  assert.equal((await check(m.id)).webhook, null)
  const active = await read()
  assert.equal(active.openIncidents, 1)
  assert.equal(active.incidents[0]?.id, down.incident.id)
  assert.equal(active.webhookLogs.length, 1)
  const restored = await request<CheckOutcome>('/api/demo/recover', 'POST')
  assert.equal(restored.incident?.id, down.incident.id)
  assert.ok(restored.incident?.resolvedAt)
  assert.equal(restored.webhook?.event, 'incident.resolved')
  assert.equal((await check(m.id)).check.status, 'up')
  const final = await read()
  assert.equal(final.status, 'up')
  assert.equal(final.openIncidents, 0)
  assert.equal(final.webhookLogs.length, 2)
  assert.ok(final.uptime! < 100)
})

test('generic webhook retries a transient response and logs the final HTTP status', async t => {
  const deliveries: { id: string | undefined; payload: unknown }[] = []
  const receiver = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    deliveries.push({ id: req.headers['x-pulseguard-delivery']?.toString(), payload: JSON.parse(text) })
    res.writeHead(deliveries.length === 1 ? 503 : 200).end()
  })
  receiver.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  t.after(() => { receiver.close() })
  const address = receiver.address()
  assert.ok(address && typeof address === 'object')
  const { add, check, read } = await fixture(t, 'http://127.0.0.1:' + address.port)
  const result = await check((await add('down')).id)
  assert.equal(deliveries.length, 2)
  assert.deepEqual(deliveries[0], deliveries[1])
  assert.equal(deliveries[0]?.id, result.webhook?.id)
  assert.equal(result.webhook?.status, 'delivered')
  assert.equal((await read()).webhookLogs[0]?.httpStatus, 200)
})

test('Resolve runs a fresh HTTP check and closes a recovered service once', async t => {
  const { store, request, add, read } = await fixture(t)
  const monitor = await add('healthy')
  const failure = await store.recordCheck(monitor.id, {
    id: crypto.randomUUID(), status: 'down', checkedAt: new Date().toISOString(),
    httpStatus: 503, latencyMs: 8, error: 'Service unavailable',
  }, undefined, makeLog)
  const path = '/api/incidents/' + failure!.incident!.id + '/resolve'
  const result = await request<CheckOutcome>(path, 'POST')
  assert.equal(result.check.httpStatus, 200)
  assert.equal(result.webhook?.event, 'incident.resolved')
  await request(path, 'POST', undefined, 409)
  assert.equal((await read()).webhookLogs.length, 2)
})

test('chat notifications use provider-specific envelopes', () => {
  const incident = demoData(3000).incidents[0]!
  const slack = makeLog(incident, 'https://hooks.slack.com')
  const discord = makeLog(incident, 'https://discord.com')
  assert.equal(slack.event, 'incident.resolved')
  assert.match(String(slack.payload.text), /Incident resolved/)
  assert.match(String(discord.payload.content), /Incident resolved/)
  assert.deepEqual(discord.payload.allowed_mentions, { parse: [] })
})
