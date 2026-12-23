import { randomUUID } from 'node:crypto'
import type { Check, Incident, Monitor, Snapshot } from './model.js'
import { makeLog } from './webhook.js'

const samples = [
  {
    name: 'Production API Gateway',
    latency: [41, 36, 39, 47, 43, 45, 38, 40, 44, 49, 45, 54, 58, 48, 46, 43, 46, 40, 44, 42, 51, 47, 49, 41, 39, 45, 42, 47, 43, 38],
  },
  {
    name: 'Auth & OAuth Service',
    latency: [58, 64, 57, 55, 60, 72, 69, 77, 62, 53, 55, 51, 49, 54, 60, 58, 63, 61, 66, 59, 52, 57, 51, 48, 58, 55, 67, 61, 56, 52],
  },
  {
    name: 'LLM Inference Worker',
    latency: [89, 111, 95, 82, 94, 123, 108, 92, 72, 86, 117, 94, 87, 105, 82, 75, 89, 123, 650, 118, 87, 84, 91, 105, 92, 80, 77, 92, 83, 78],
  },
  {
    name: 'Billing Webhook Processor',
    latency: [36, 41, 39, 46, 40, 38, 43, 48, 45, 55, 44, 40, 36, 39, 42, 34, 37, 47, 43, 42, 50, 57, 46, 53, 49, 43, 38, 40, 47, 42],
  },
]

export function demoData(port: number): Snapshot {
  const now = Date.now()
  const monitors = samples.map(({ name, latency }, index): Monitor => ({
    id: randomUUID(),
    name,
    url: `http://127.0.0.1:${port}/api/sim/healthy`,
    expectedStatus: 200,
    timeoutMs: 5000,
    createdAt: new Date(now - 86_400_000 + index).toISOString(),
    simulatedOutage: false,
    checks: latency.map((latencyMs, i): Check => ({
      id: randomUUID(),
      checkedAt: new Date(now - (latency.length - 1 - i) * 15_000).toISOString(),
      status: latencyMs >= 500 ? 'degraded' : 'up',
      httpStatus: 200,
      latencyMs,
      error: latencyMs >= 500 ? 'Response time exceeded the 500 ms threshold' : null,
    })),
  }))

  const worker = monitors[2]!
  const spike = worker.checks.findIndex(check => check.status === 'degraded')
  const incident: Incident = {
    id: randomUUID(),
    monitorId: worker.id,
    monitorName: worker.name,
    openedAt: worker.checks[spike]!.checkedAt,
    resolvedAt: worker.checks[spike + 1]!.checkedAt,
    detail: 'Inference latency reached 650 ms during a model rollout.',
    rootCause: 'A cold replica loaded model weights on its first request. Latency returned to normal after warm-up.',
  }
  const webhookLogs = [
    makeLog(incident),
    makeLog({ ...incident, resolvedAt: null, rootCause: null }),
  ]
  return { monitors, incidents: [incident], webhookLogs }
}
