import { useEffect, useState } from 'react'
import { Check, ChevronDown, CircleCheck, GitBranch, Layers, LoaderCircle, TriangleAlert, Webhook } from 'lucide-react'
import type { Incident, Overview, WebhookLog } from './model'
import { duration, timestamp } from './format'

export function Elapsed({ from }: { from: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <time className="font-mono" dateTime={from} title={timestamp(from)}>{duration(now - Date.parse(from))}</time>
}

interface ResolveProps {
  pending: string
  onResolve: (path: string) => void
}

function IncidentEntry({ incident, pending, onResolve }: ResolveProps & { incident: Incident }) {
  const path = 'incidents/' + incident.id + '/resolve'
  const { openedAt, resolvedAt } = incident
  return (
    <li className="incident relative wrap-anywhere" data-status={resolvedAt ? 'up' : 'down'}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="pill">{resolvedAt ? 'Resolved' : 'Open'}</span>
        <h3 className="text-sm font-semibold">{incident.monitorName}</h3>
        {!resolvedAt && (
          <button className="btn compact ml-auto" onClick={() => onResolve(path)} disabled={Boolean(pending)}>
            {pending === path ? <LoaderCircle className="animate-spin" /> : <Check />} Resolve
          </button>
        )}
      </div>
      <p className="mt-2 font-mono text-xs leading-5">{incident.detail}</p>
      {incident.rootCause && <p className="mt-1 text-secondary">{incident.rootCause}</p>}
      <dl className="mt-4 grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-1.5 text-xs">
        <dt>Opened</dt><dd><time dateTime={openedAt}>{timestamp(openedAt)}</time></dd>
        {resolvedAt && <><dt>Resolved</dt><dd><time dateTime={resolvedAt}>{timestamp(resolvedAt)}</time></dd></>}
        <dt>Duration</dt>
        <dd>
          <span className="badge">
            {resolvedAt ? duration(Date.parse(resolvedAt) - Date.parse(openedAt)) : <Elapsed from={openedAt} />}
          </span>
        </dd>
      </dl>
    </li>
  )
}

const deliveryLabels = {
  simulated_delivery: 'Simulated',
  pending: 'Pending',
  delivered: 'Delivered',
  failed: 'Failed',
}

function Delivery({ log }: { log: WebhookLog }) {
  const resolved = log.event === 'incident.resolved'
  return (
    <details className="delivery">
      <summary title={log.monitorName}>
        <span className="inline-flex items-center gap-2 font-semibold">
          {resolved ? <CircleCheck className="text-up" /> : <TriangleAlert className="text-down" />}
          {resolved ? 'Incident resolved' : 'Incident opened'}
        </span>
        <span className="badge">{log.channel}</span>
        <span className={log.status === 'failed' ? 'text-down' : 'text-secondary'}>
          {deliveryLabels[log.status]}
          {log.httpStatus !== null && <span className="font-mono"> {log.httpStatus}</span>}
        </span>
        <time className="font-mono text-[11px] text-secondary" dateTime={log.createdAt} title={timestamp(log.createdAt)}>
          <span className="date">{log.createdAt.slice(0, 10)} </span>{timestamp(log.createdAt).slice(11)}
        </time>
        <ChevronDown className="text-secondary" />
      </summary>
      <pre className="border-t border-line bg-canvas p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
        {JSON.stringify(log.payload, null, 2)}
      </pre>
    </details>
  )
}

export function Operations({ data, pending, onResolve }: ResolveProps & { data: Overview }) {
  return (
    <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
      <section className="panel min-w-0 lg:col-span-7">
        <h2 className="panel-title"><GitBranch />Incident Timeline</h2>
        {data.incidents.length ? (
          <ol className="timeline">
            {data.incidents.map(incident => (
              <IncidentEntry key={incident.id} incident={incident} pending={pending} onResolve={onResolve} />
            ))}
          </ol>
        ) : <p className="p-5 text-secondary">No incidents recorded.</p>}
      </section>
      <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
        <section className="panel delivery-log">
          <h2 className="panel-title"><Webhook />Webhook Alert Delivery Log</h2>
          {data.webhookLogs.length ? (
            <div className="deliveries">
              {data.webhookLogs.map(log => <Delivery key={log.id} log={log} />)}
            </div>
          ) : <p className="p-5 text-secondary">No alerts sent yet.</p>}
        </section>
        <section className="panel">
          <h2 className="panel-title"><Layers />Production Ops Stack</h2>
          <dl className="ops-list">
            <div>
              <dt><Check />Cloudflare Tunnel</dt>
              <dd>{data.ops.tunnelReady ? 'Ready for setup' : 'Not configured'}</dd>
            </div>
            <div><dt><Check />Automated Backup</dt><dd><code>backup-postgres.sh</code></dd></div>
            <div><dt><Check />GitHub Actions CI/CD</dt><dd>Build, test &amp; deploy</dd></div>
          </dl>
        </section>
      </div>
    </div>
  )
}
