import { POLL_SECONDS } from './checker.js'
import type { Check, Monitor, MonitorView, Overview, Snapshot, StorageMode } from './model.js'

function metrics(checks: Check[]) {
  if (!checks.length) return { uptime: null, avgLatencyMs: null }
  const successful = checks.filter(check => check.status === 'up').length
  return {
    uptime: Math.round(10_000 * successful / checks.length) / 100,
    avgLatencyMs: Math.round(checks.reduce((sum, item) => sum + item.latencyMs, 0) / checks.length),
  }
}

export function monitorView(monitor: Monitor): MonitorView {
  return { ...monitor, ...metrics(monitor.checks), status: monitor.checks.at(-1)?.status ?? 'pending' }
}

export function overview(snapshot: Snapshot, storageMode: StorageMode, schedulerEnabled: boolean): Overview {
  const monitors = snapshot.monitors.map(monitorView)
  const checks = monitors.flatMap(item => item.checks)
  const states = new Set(monitors.map(item => item.status))
  const status = states.has('down') ? 'down' : states.has('degraded') ? 'degraded'
    : states.has('up') ? 'up' : 'pending'
  return {
    ...snapshot, ...metrics(checks), monitors, storageMode, status,
    lastCheckAt: checks.reduce<string | null>((latest, check) =>
      latest && latest > check.checkedAt ? latest : check.checkedAt, null),
    openIncidents: snapshot.incidents.filter(item => !item.resolvedAt).length,
    ops: { pollSeconds: POLL_SECONDS, schedulerEnabled, tunnelReady: true },
  }
}
