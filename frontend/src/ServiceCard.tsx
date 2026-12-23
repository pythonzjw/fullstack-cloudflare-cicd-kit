import { useState, type KeyboardEvent } from 'react'
import { RefreshCw, Trash2 } from 'lucide-react'
import type { Check, Monitor } from './model'
import { latency, percent } from './format'

const slotCount = 30

function Heartbeat({ checks }: { checks: Check[] }) {
  const [active, setActive] = useState<number | null>(null)
  const [below, setBelow] = useState(false)
  const current = active === null ? undefined : checks[active]
  const empty = slotCount - checks.length

  function show(index: number, bar: HTMLElement) {
    setActive(index)
    setBelow(bar.getBoundingClientRect().top < 185)
  }

  function inspect(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key === 'Escape') setActive(null)
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const bar = event.currentTarget
      const next = event.key === 'ArrowLeft' ? bar.previousElementSibling : bar.nextElementSibling
      if (next instanceof HTMLElement && next.hasAttribute('tabindex')) next.focus()
    }
  }

  return (
    <div className="heartbeat relative mt-4 flex h-7" role="group" aria-label="Last 30 checks, oldest first"
      onPointerLeave={() => setActive(null)}>
      {Array.from({ length: empty }, (_, i) => <span key={i} className="tick" aria-hidden="true" />)}
      {checks.map((check, i) => (
        <span className="tick" key={check.id} data-status={check.status} role="img"
          aria-label={[check.checkedAt, check.status, check.httpStatus && 'HTTP ' + check.httpStatus,
            latency(check.latencyMs), check.error].filter(Boolean).join(', ')}
          tabIndex={i === checks.length - 1 ? 0 : -1}
          onPointerEnter={event => show(i, event.currentTarget)}
          onFocus={event => show(i, event.currentTarget)}
          onBlur={() => setActive(null)} onKeyDown={inspect} />
      ))}
      {current && active !== null && (
        <div className={'tooltip ' + (below ? 'below' : '')} role="tooltip" data-status={current.status}
          style={{ '--tick': ((empty + active + 0.5) / slotCount) * 100 + '%' } as React.CSSProperties}>
          <time className="text-secondary">{current.checkedAt}</time>
          <div className="mt-1 flex justify-between gap-2">
            <strong className="uppercase">{current.status}</strong>
            <span>{current.httpStatus === null ? 'No response' : 'HTTP ' + current.httpStatus}</span>
            <span>{latency(current.latencyMs)}</span>
          </div>
          {current.error && <p className="mt-1">{current.error}</p>}
        </div>
      )}
    </div>
  )
}

function Sparkline({ checks }: { checks: Check[] }) {
  if (checks.length < 2) return null
  const ms = checks.map(check => check.latencyMs)
  const min = Math.min(...ms)
  const range = Math.max(1, Math.max(...ms) - min)
  const points = ms.map((value, i) =>
    [1 + i * 118 / (ms.length - 1), 24 - (value - min) * 20 / range].join(',')
  ).join(' ')
  return (
    <svg width="120" height="28" viewBox="0 0 120 28" className="sparkline text-primary" aria-hidden="true">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

interface Props {
  monitor: Monitor
  disabled: boolean
  checking: boolean
  onCheck: () => void
  onDelete: () => void
}

export function ServiceCard({ monitor, disabled, checking, onCheck, onDelete }: Props) {
  const last = monitor.checks.at(-1)
  return (
    <article className="panel service min-w-0 p-[18px]">
      <div className="service-head flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold" title={monitor.name}>{monitor.name}</h2>
          <p className="mt-0.5 truncate font-mono text-xs text-secondary" title={monitor.url}>{monitor.url}</p>
        </div>
        <div className="service-actions flex shrink-0 items-center gap-2">
          <span className="pill mr-1" data-status={monitor.status}>{monitor.status}</span>
          <button className="btn compact" onClick={onCheck} disabled={disabled} aria-busy={checking}>
            <RefreshCw className={checking ? 'animate-spin' : ''} />Check Now
          </button>
          <button className="icon-btn trash" aria-label={'Delete ' + monitor.name} title="Delete monitor"
            onClick={onDelete} disabled={disabled}><Trash2 /></button>
        </div>
      </div>
      <Heartbeat checks={monitor.checks} />
      <div className="service-foot mt-3 flex items-center justify-between gap-3">
        <dl className="service-metrics flex items-center font-mono text-xs">
          <div><dt>Uptime</dt><dd>{percent(monitor.uptime)}</dd></div>
          <div><dt>Avg</dt><dd>{latency(monitor.avgLatencyMs)}</dd></div>
          <div><dt>Last HTTP</dt><dd>{last?.httpStatus ?? '—'}</dd></div>
        </dl>
        <Sparkline checks={monitor.checks} />
      </div>
    </article>
  )
}
