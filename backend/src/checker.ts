import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent, fetch } from 'undici'
import type { Check, CheckOutcome, Monitor, Store } from './model.js'
import { deliver, makeLog } from './webhook.js'

export const POLL_SECONDS = 15
const DEGRADED_MS = 500
const simPath = /^\/api\/sim\/(healthy|degraded|down)$/
const isPublic = (address: string) => ipaddr.process(address).range() === 'unicast'

export function normalizeTarget(value: string, origin: string): string | null {
  const raw = value.trim()
  if (simPath.test(raw)) return origin + raw
  if (!URL.canParse(raw)) return null
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (url.origin === origin && simPath.test(url.pathname) && !url.search) return url.href
  if (hostname === 'localhost' || (isIP(hostname) && !isPublic(hostname))) return null
  return url.href
}

// Filter the actual socket lookup, not just the address seen when a monitor is created.
function publicAgent() {
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err, '')
          const allowed = addresses.filter(entry => isPublic(entry.address))
          const first = allowed[0]
          if (!first) return callback(new Error('Non-public address'), '')
          if (options.all) return callback(null, allowed)
          callback(null, first.address, first.family)
        })
      },
    },
  })
}

async function probe(monitor: Monitor, origin: string, outage: boolean, agent: Agent): Promise<Check> {
  const target = outage ? origin + '/api/sim/down' : normalizeTarget(monitor.url, origin)
  const id = randomUUID()
  const checkedAt = new Date().toISOString()
  const start = performance.now()
  const signal = AbortSignal.timeout(monitor.timeoutMs)
  try {
    if (!target) throw new Error('Invalid probe target')
    const response = await fetch(target, {
      redirect: 'manual', signal,
      dispatcher: target.startsWith(origin + '/') ? undefined : agent,
    })
    const latencyMs = Math.round(performance.now() - start)
    await response.body?.cancel()
    const httpStatus = response.status
    const matched = httpStatus === monitor.expectedStatus
    const slow = latencyMs >= DEGRADED_MS
    return {
      id, checkedAt, httpStatus, latencyMs,
      status: !matched ? 'down' : slow ? 'degraded' : 'up',
      error: !matched ? `Expected HTTP ${monitor.expectedStatus}, received ${httpStatus}`
        : slow ? `Response took ${latencyMs} ms (threshold: ${DEGRADED_MS} ms)` : null,
    }
  } catch {
    return {
      id, checkedAt, httpStatus: null, latencyMs: Math.round(performance.now() - start),
      status: 'down', error: signal.aborted ? `Timed out after ${monitor.timeoutMs} ms` : 'Connection failed',
    }
  }
}

export class Checker {
  private readonly active = new Map<string, Promise<CheckOutcome | null>>()
  private readonly agent = publicAgent()
  private timer?: NodeJS.Timeout
  private batch?: Promise<void>

  constructor(
    private readonly store: Store,
    private readonly origin: () => string,
    private readonly webhookUrl?: string,
  ) {}

  async check(id: string, simulate?: boolean): Promise<CheckOutcome | null> {
    // Reuse overlapping manual/scheduled checks, but never discard a demo state change.
    const previous = this.active.get(id)
    if (previous && simulate === undefined) return previous
    const current = previous
      ? previous.then(() => this.run(id, simulate))
      : this.run(id, simulate)
    this.active.set(id, current)
    try {
      return await current
    } finally {
      if (this.active.get(id) === current) this.active.delete(id)
    }
  }

  private async run(id: string, simulate?: boolean) {
    const monitor = await this.store.get(id)
    if (!monitor) return null
    const result = await probe(monitor, this.origin(), simulate ?? monitor.simulatedOutage, this.agent)
    const outcome = await this.store.recordCheck(id, result, simulate,
      incident => makeLog(incident, this.webhookUrl), monitor.simulatedOutage)
    if (outcome?.webhook && this.webhookUrl) {
      outcome.webhook = await deliver(outcome.webhook, this.webhookUrl)
      await this.store.updateLog(outcome.webhook)
    }
    return outcome
  }

  start(onError: (error: unknown) => void) {
    this.timer = setInterval(() => {
      if (this.batch) return
      this.batch = this.store.snapshot().then(({ monitors }) => {
        // A slow delivery for one service must not delay the next round for the others.
        for (const { id } of monitors) void this.check(id).catch(onError)
      }).catch(onError).finally(() => { this.batch = undefined })
    }, POLL_SECONDS * 1000)
    this.timer.unref()
  }

  async stop() {
    clearInterval(this.timer)
    await this.batch
    await Promise.allSettled(this.active.values())
    await this.agent.close()
  }
}
