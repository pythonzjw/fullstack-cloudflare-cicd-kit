import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CircleAlert, LoaderCircle, Plus, Trash2, X } from 'lucide-react'
import type { Monitor, MonitorInput } from './model'

const presets = [
  { name: 'Healthy Sim Endpoint', path: '/api/sim/healthy', status: 'up' },
  { name: 'Degraded Sim Endpoint', path: '/api/sim/degraded', status: 'degraded' },
  { name: 'Down Sim Endpoint', path: '/api/sim/down', status: 'down' },
]

interface Props {
  monitor: Monitor | null
  busy: boolean
  error: string
  onClose: () => void
  onAdd: (input: MonitorInput) => void
  onDelete: (id: string) => void
}

export function MonitorDialog({ monitor, busy, error, onClose, onAdd, onDelete }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector('input')?.focus()
    return () => element.close()
  }, [])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (monitor) {
      onDelete(monitor.id)
      return
    }
    const form = new FormData(event.currentTarget)
    onAdd({
      name: name.trim(),
      url: url.trim(),
      expectedStatus: Number(form.get('expectedStatus')),
      timeoutMs: Number(form.get('timeoutMs')),
    })
  }

  return (
    <dialog ref={dialog} aria-labelledby="dialog-heading" className="modal"
      onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
      onClick={event => { if (!busy && event.target === event.currentTarget) onClose() }}>
      <form onSubmit={submit}>
        <header className="flex items-center justify-between border-b border-line bg-elevated px-5 py-4">
          <h2 id="dialog-heading" className="text-base font-semibold">
            {monitor ? 'Delete Monitor' : 'Add Monitor'}
          </h2>
          <button type="button" onClick={onClose} disabled={busy} className="icon-btn" aria-label="Close"><X /></button>
        </header>
        {monitor ? (
          <p className="p-5 wrap-anywhere text-sm text-secondary">
            Delete <strong className="text-ink">{monitor.name}</strong> and stop checking it?
            This action cannot be undone.
          </p>
        ) : (
          <fieldset disabled={busy} className="grid min-w-0 gap-4 p-5">
            <div>
              <p className="mb-2 text-[11px] font-medium tracking-wider text-muted uppercase">Quick Presets</p>
              <div className="flex flex-wrap gap-2">
                {presets.map(preset => (
                  <button key={preset.path} className="preset" type="button" data-status={preset.status}
                    aria-pressed={url === preset.path}
                    onClick={() => {
                      setUrl(preset.path)
                      if (!name.trim() || presets.some(item => item.name === name)) setName(preset.name)
                    }}>
                    {preset.name}
                  </button>
                ))}
              </div>
            </div>
            <label>Service Name
              <input type="text" name="name" value={name} autoComplete="off" onChange={e => setName(e.target.value)}
                placeholder="Production API" required maxLength={80} />
            </label>
            <label>Target URL
              <input className="font-mono" name="url" value={url} onChange={e => setUrl(e.target.value)}
                placeholder="https://example.com/health" inputMode="url" autoCapitalize="none"
                spellCheck="false" required maxLength={2048} />
            </label>
            <div className="grid grid-cols-2 gap-4">
              <label>Expected HTTP Status
                <input type="number" className="font-mono" name="expectedStatus" min={100} max={599}
                  defaultValue={200} required />
              </label>
              <label>Timeout (ms)
                <input type="number" className="font-mono" name="timeoutMs" min={100} max={10000}
                  defaultValue={5000} required />
              </label>
            </div>
          </fieldset>
        )}
        {error && <p role="alert" className="notice mx-5 mb-5"><CircleAlert />{error}</p>}
        <footer className="flex justify-end gap-3 border-t border-line px-5 py-4">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={monitor ? 'btn danger' : 'btn primary'} disabled={busy}>
            {busy ? <LoaderCircle className="animate-spin" /> : monitor ? <Trash2 /> : <Plus />}
            {monitor ? 'Delete Monitor' : 'Add Monitor'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
