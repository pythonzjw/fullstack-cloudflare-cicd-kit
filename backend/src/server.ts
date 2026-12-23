import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyReply } from 'fastify'
import { Checker, normalizeTarget } from './checker.js'
import type { CheckOutcome, MonitorInput, Store } from './model.js'
import { monitorView, overview } from './overview.js'
import { LocalJsonStore, PostgresStore } from './storage.js'

interface AppOptions {
  store: Store
  scheduler: boolean
  webhookUrl?: string
  logger?: boolean
}

const monitorSchema = {
  type: 'object',
  required: ['name', 'url'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[^\\x00-\\x1f]+$' },
    url: { type: 'string', maxLength: 2048 },
    expectedStatus: { type: 'integer', minimum: 100, maximum: 599, default: 200 },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 10000, default: 5000 },
  },
}

function sendCheck(reply: FastifyReply, result: CheckOutcome | null) {
  if (!result) return reply.code(404).send({ message: 'Monitor not found or check superseded.' })
  return reply.send({ ...result, monitor: monitorView(result.monitor) })
}

export function createApp({ store, scheduler, webhookUrl, logger = false }: AppOptions) {
  const app = Fastify({
    logger, logController: new Fastify.LogController({ disableRequestLogging: true }), bodyLimit: 16_384,
  })
  function origin() {
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('No HTTP listener')
    return `http://127.0.0.1:${address.port}`
  }

  const checker = new Checker(store, origin, webhookUrl)
  app.addHook('onReady', async () => { await store.init() })
  app.addHook('onListen', async () => {
    if (scheduler) checker.start(() => app.log.error('Scheduled probe failed to persist'))
  })
  app.addHook('onClose', async () => {
    await checker.stop()
    await store.close()
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: error.message })
    }
    app.log.error('Request failed while processing monitor state')
    return reply.code(500).send({ message: 'Request failed. Check service and storage health.' })
  })
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('X-Frame-Options', 'DENY')
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store')
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ message: 'Cross-site writes are not allowed.' })
    }
  })
  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async (_request, reply) => {
    try {
      await store.ready()
      return { status: 'ready', storageMode: store.mode }
    } catch {
      return reply.code(503).send({ status: 'unavailable' })
    }
  })
  app.get('/api/sim/healthy', async () => { await delay(35); return { status: 'healthy' } })
  app.get('/api/sim/degraded', async () => { await delay(650); return { status: 'degraded' } })
  app.get('/api/sim/down', async (_request, reply) => reply.code(503).send({ status: 'down' }))

  app.get('/api/overview', async () => overview(await store.snapshot(), store.mode, scheduler))
  app.get('/api/monitors', async () => (await store.snapshot()).monitors.map(monitorView))
  app.post<{ Body: MonitorInput }>('/api/monitors', { schema: { body: monitorSchema } }, async (request, reply) => {
    const name = request.body.name.trim()
    const url = normalizeTarget(request.body.url, origin())
    if (!name || !url) {
      return reply.code(400).send({ message: 'Enter a service name and a public HTTP(S) URL or select a simulation preset.' })
    }
    const monitor = await store.create({ ...request.body, name, url })
    return reply.code(201).send(monitorView(monitor))
  })
  app.delete<{ Params: { id: string } }>('/api/monitors/:id', async (request, reply) => {
    if (!await store.delete(request.params.id)) return reply.code(404).send({ message: 'Monitor not found.' })
    return reply.code(204).send()
  })
  app.post<{ Params: { id: string } }>('/api/monitors/:id/check', async (request, reply) =>
    sendCheck(reply, await checker.check(request.params.id)))

  app.post('/api/demo/simulate-outage', async (_request, reply) => {
    const { monitors } = await store.snapshot()
    if (monitors.some(m => m.simulatedOutage)) {
      return reply.code(409).send({ message: 'A simulated outage is already active.' })
    }
    const target = monitors.find(m => m.url === origin() + '/api/sim/healthy' && m.expectedStatus === 200)
    if (!target) return reply.code(409).send({ message: 'Add a Healthy Sim Endpoint with HTTP 200 first.' })
    return sendCheck(reply, await checker.check(target.id, true))
  })
  app.post('/api/demo/recover', async (_request, reply) => {
    const target = (await store.snapshot()).monitors.find(m => m.simulatedOutage)
    if (!target) return reply.code(409).send({ message: 'No simulated outage to recover.' })
    return sendCheck(reply, await checker.check(target.id, false))
  })
  app.post<{ Params: { id: string } }>('/api/incidents/:id/resolve', async (request, reply) => {
    const incident = (await store.snapshot()).incidents.find(item => item.id === request.params.id)
    if (!incident) return reply.code(404).send({ message: 'Incident not found.' })
    if (incident.resolvedAt) return reply.code(409).send({ message: 'Incident already resolved.' })
    const result = await checker.check(incident.monitorId)
    if (result && result.check.status !== 'up') {
      const hint = result.monitor.simulatedOutage ? ' Use Recover Outage to end the simulation.' : ''
      return reply.code(409).send({ message: `Still unhealthy: ${result.check.error}.${hint}`, check: result.check })
    }
    return sendCheck(reply, result)
  })

  const root = resolve(import.meta.dirname, '../../frontend/dist')
  const serveUI = existsSync(resolve(root, 'index.html'))
  if (serveUI) app.register(fastifyStatic, { root, wildcard: false })
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0]!
    if (serveUI && request.method === 'GET' && !/^\/(api|assets)(\/|$)/.test(path)
      && request.headers.accept?.includes('text/html')) {
      return reply.sendFile('index.html')
    }
    return reply.code(404).send({ message: 'Not found.' })
  })
  return app
}

function flag(name: string, fallback: boolean) {
  const value = process.env[name]
  if (value === undefined) return fallback
  if (value !== 'false' && value !== 'true') throw new Error(`Invalid ${name}: use true or false`)
  return value === 'true'
}

export function optionsFromEnv(port: number): AppOptions {
  const database = process.env.DATABASE_URL
  const mode = process.env.STORAGE_MODE ?? (database ? 'postgres' : 'local')
  if (mode !== 'postgres' && mode !== 'local') throw new Error('Use STORAGE_MODE=local or postgres')
  if (mode === 'postgres' && !database) throw new Error('PostgreSQL requires DATABASE_URL')
  const seed = flag('SEED_DEMO_DATA', mode === 'local')
  const webhookUrl = process.env.ALERT_WEBHOOK_URL || undefined
  if (webhookUrl && (!URL.canParse(webhookUrl) || !['http:', 'https:'].includes(new URL(webhookUrl).protocol))) {
    throw new Error('ALERT_WEBHOOK_URL must be an HTTP(S) URL')
  }
  const store = mode === 'postgres'
    ? new PostgresStore(database!, seed, port)
    : new LocalJsonStore('./data/pulseguard-state.json', seed, port)
  return { store, scheduler: flag('ENABLE_SCHEDULER', true), webhookUrl, logger: true }
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
  const app = createApp(optionsFromEnv(port))
  try {
    await app.listen({ host: process.env.HOST ?? '127.0.0.1', port })
    const shutdown = async () => { await app.close() }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : 'STARTUP_FAILED'
    app.log.error({ code }, 'Could not start PulseGuard. Check the listener and storage configuration.')
    await app.close()
    process.exitCode = 1
  }
}
