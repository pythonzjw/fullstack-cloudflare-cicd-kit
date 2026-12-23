export const percent = (value: number | null) => value === null ? '—' : value.toFixed(2) + '%'

export const latency = (ms: number | null) => ms === null ? '—' : Math.round(ms) + ' ms'

export function timestamp(iso: string) {
  return iso.slice(0, 19).replace('T', ' ') + ' UTC'
}

export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return seconds + 's'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's'
  return Math.floor(seconds / 3600) + 'h ' + (Math.floor(seconds / 60) % 60) + 'm'
}
