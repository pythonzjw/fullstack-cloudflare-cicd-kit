export type Status = 'up' | 'degraded' | 'down' | 'pending'

export interface Check {
  id: string
  checkedAt: string
  status: Exclude<Status, 'pending'>
  httpStatus: number | null
  latencyMs: number
  error: string | null
}

export interface MonitorInput {
  name: string
  url: string
  expectedStatus: number
  timeoutMs: number
}

export interface Monitor extends MonitorInput {
  id: string
  simulatedOutage: boolean
  checks: Check[]
  status: Status
  uptime: number | null
  avgLatencyMs: number | null
}

export interface Incident {
  id: string
  monitorName: string
  openedAt: string
  resolvedAt: string | null
  detail: string
  rootCause: string | null
}

export interface WebhookLog {
  id: string
  monitorName: string
  event: 'incident.opened' | 'incident.resolved'
  channel: 'Slack' | 'Discord' | 'Webhook'
  createdAt: string
  status: 'pending' | 'simulated_delivery' | 'delivered' | 'failed'
  httpStatus: number | null
  payload: Record<string, unknown>
}

export interface Overview {
  storageMode: 'local' | 'postgres'
  status: Status
  uptime: number | null
  avgLatencyMs: number | null
  lastCheckAt: string | null
  openIncidents: number
  monitors: Monitor[]
  incidents: Incident[]
  webhookLogs: WebhookLog[]
  ops: { pollSeconds: number; schedulerEnabled: boolean; tunnelReady: boolean }
}
