import { StrictMode, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity, CircleAlert, Cloud, LoaderCircle, Plus, RotateCcw, Shield, TriangleAlert, X,
} from 'lucide-react'
import type { Monitor, MonitorInput, Overview, Status } from './model'
import { latency, percent } from './format'
import { Elapsed, Operations } from './Operations'
import { ServiceCard } from './ServiceCard'
import { MonitorDialog } from './MonitorDialog'
import './styles.css'

const headlines: Record<Status, string> = {
  up: 'All Systems Operational',
  degraded: 'Partial Performance Degradation',
  down: 'Active Production Incident',
  pending: 'Awaiting First Check',
}

function SystemStatus({ data }: { data: Overview }) {
  return (
    <section className="panel system-status flex items-center justify-between gap-4" data-status={data.status}>
      <div className="flex items-start gap-4">
        <span className="pulse" />
        <div>
          <h1 className="text-xl font-bold tracking-tight" aria-live="polite">
            {data.monitors.length ? headlines[data.status] : 'No Monitors Configured'}
          </h1>
          <p className="mt-1 text-xs text-secondary">
            {data.lastCheckAt ? <>Last check <Elapsed from={data.lastCheckAt} /> ago</> : 'No checks yet'}
            <span className="mx-2" aria-hidden="true">·</span>
            Auto-polling <span className="font-mono">{data.ops.pollSeconds}s</span>
          </p>
        </div>
      </div>
      <dl className="metrics grid grid-cols-4">
        <div><dt>30-Check Uptime</dt><dd>{percent(data.uptime)}</dd></div>
        <div><dt>Avg Latency</dt><dd>{latency(data.avgLatencyMs)}</dd></div>
        <div><dt>Monitors</dt><dd>{data.monitors.length} <span>active</span></dd></div>
        <div>
          <dt>Open Incidents</dt>
          <dd className={data.openIncidents ? 'text-down' : ''}>{data.openIncidents}</dd>
        </div>
      </dl>
    </section>
  )
}

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch('/api/' + path, {
    cache: 'no-store',
    // Let a stalled read fail before the next poll supersedes it.
    signal: AbortSignal.timeout(init.method ? 30_000 : 10_000),
    ...init,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.message ?? 'Request failed (HTTP ' + response.status + ').')
  }
  return response
}

function App() {
  const [data, setData] = useState<Overview>()
  const [readError, setReadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [pending, setPending] = useState('')
  const [dialog, setDialog] = useState<'add' | Monitor | null>(null)

  // A slow poll must not replace fresh data returned after a mutation.
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++sequence.current
    try {
      const response = await request('overview')
      const next: Overview = await response.json()
      if (id === sequence.current) {
        setData(next)
        setReadError('')
      }
    } catch (error) {
      if (id === sequence.current) {
        setReadError(error instanceof Error ? error.message : 'Could not load the overview.')
      }
    }
  }, [])

  const pollSeconds = data?.ops.pollSeconds ?? 15
  useEffect(() => {
    void refresh()
    const interval = window.setInterval(refresh, pollSeconds * 1000)
    return () => window.clearInterval(interval)
  }, [pollSeconds, refresh])

  async function mutate(path: string, body?: MonitorInput, method = 'POST') {
    setActionError('')
    setPending(path)
    try {
      await request(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body && JSON.stringify(body),
      })
      setDialog(null)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The operation failed.')
    } finally {
      // An unsuccessful Resolve can still record a new check.
      await refresh()
      setPending('')
    }
  }

  const busy = Boolean(pending)
  const outage = data?.monitors.some(monitor => monitor.simulatedOutage)
  const demoPath = outage ? 'demo/recover' : 'demo/simulate-outage'
  const issue = (dialog === null && actionError) || readError

  return (
    <>
      <header className="topbar sticky top-0 z-20 border-b border-line backdrop-blur">
        <div className="shell flex h-14 items-center justify-between gap-3">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 text-lg font-bold tracking-tight">
              <span className="brand relative text-primary" aria-hidden="true"><Shield /><Activity /></span>
              PulseGuard
            </div>
            <span className="tagline border-l border-hover pl-4 text-secondary">SRE Uptime &amp; Deployment Kit</span>
            {data && <span className="badge mode">{data.storageMode === 'local' ? 'LOCAL DEMO' : 'POSTGRESQL'}</span>}
          </div>
          <div className="actions flex items-center gap-3">
            {data?.ops.tunnelReady && (
              <span className="tunnel badge" title="Cloudflare integration available. Check your tunnel separately.">
                <Cloud /> Cloudflare Tunnel Ready
              </span>
            )}
            <button className={outage ? 'btn recover' : 'btn danger'} type="button"
              disabled={busy || !data} onClick={() => mutate(demoPath)}>
              {pending === demoPath ? <LoaderCircle className="animate-spin" /> : outage ? <RotateCcw /> : <TriangleAlert />}
              {outage ? 'Recover Outage' : 'Simulate Outage'}
            </button>
            <button type="button" className="btn primary" disabled={busy || !data}
              onClick={() => { setActionError(''); setDialog('add') }}>
              <Plus /> Add Monitor
            </button>
          </div>
        </div>
      </header>
      <main className="shell pb-5">
        {issue && (
          <div className="notice mt-4" role="alert">
            <CircleAlert />
            <span className="flex-1">{issue}{readError && data && ' Showing the last available data.'}</span>
            {readError && <button className="btn compact" onClick={refresh}>Retry</button>}
            {actionError && <button className="icon-btn" aria-label="Dismiss error" onClick={() => setActionError('')}><X /></button>}
          </div>
        )}
        {data ? (
          <>
            <SystemStatus data={data} />
            <section className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2" aria-label="Monitored services">
              {data.monitors.map(monitor => {
                const path = 'monitors/' + monitor.id + '/check'
                return <ServiceCard key={monitor.id} monitor={monitor} disabled={busy}
                  checking={pending === path} onCheck={() => mutate(path)}
                  onDelete={() => { setActionError(''); setDialog(monitor) }} />
              })}
            </section>
            <Operations data={data} pending={pending} onResolve={mutate} />
          </>
        ) : !issue && <p role="status" className="py-10 text-center text-secondary">Loading system status…</p>}
      </main>
      {dialog && (
        <MonitorDialog monitor={dialog === 'add' ? null : dialog} busy={busy} error={actionError}
          onClose={() => { setDialog(null); setActionError('') }}
          onAdd={body => mutate('monitors', body)}
          onDelete={id => mutate('monitors/' + id, undefined, 'DELETE')} />
      )}
    </>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
