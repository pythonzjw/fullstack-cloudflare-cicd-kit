export type Status = 'up' | 'degraded' | 'down'
export type StorageMode = 'local' | 'postgres'

export interface Check {
  id: string
  checkedAt: string
  status: Status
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
  createdAt: string
  simulatedOutage: boolean
  checks: Check[] // Up to 30, oldest first
}

export interface Incident {
  id: string
  monitorId: string
  monitorName: string
  openedAt: string
  resolvedAt: string | null
  detail: string
  rootCause: string | null
}

export interface WebhookLog {
  id: string
  incidentId: string
  monitorName: string
  event: 'incident.opened' | 'incident.resolved'
  channel: 'Slack' | 'Discord' | 'Webhook'
  createdAt: string
  status: 'pending' | 'simulated_delivery' | 'delivered' | 'failed'
  httpStatus: number | null
  payload: Record<string, unknown>
}

export interface Snapshot {
  monitors: Monitor[]
  incidents: Incident[] // All open and recent resolved, newest first
  webhookLogs: WebhookLog[] // Newest first
}

export interface CheckOutcome {
  monitor: Monitor
  check: Check
  incident: Incident | null // Only on transition
  webhook: WebhookLog | null
}

export interface Store {
  readonly mode: StorageMode
  init(): Promise<void>
  ready(): Promise<void>
  snapshot(): Promise<Snapshot>
  get(id: string): Promise<Monitor | null>
  create(input: MonitorInput): Promise<Monitor>
  delete(id: string): Promise<boolean>
  recordCheck(id: string, check: Check, simulatedOutage: boolean | undefined,
    makeLog: (incident: Incident) => WebhookLog, expectedSimulation?: boolean): Promise<CheckOutcome | null>
  updateLog(log: WebhookLog): Promise<void>
  close(): Promise<void>
}

export interface MonitorView extends Monitor {
  status: Status | 'pending'
  uptime: number | null
  avgLatencyMs: number | null
}

export interface Overview extends Omit<Snapshot, 'monitors'> {
  storageMode: StorageMode
  status: Status | 'pending'
  uptime: number | null // Percent, 0–100
  avgLatencyMs: number | null
  lastCheckAt: string | null
  openIncidents: number
  monitors: MonitorView[]
  ops: { pollSeconds: number; schedulerEnabled: boolean; tunnelReady: boolean }
}
