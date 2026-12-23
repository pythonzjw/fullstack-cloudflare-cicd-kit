import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Incident, WebhookLog } from './model.js'

export function makeLog(incident: Incident, webhookUrl?: string): WebhookLog {
  const host = webhookUrl ? new URL(webhookUrl).hostname : ''
  const channel = host === 'hooks.slack.com' ? 'Slack'
    : ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(host) ? 'Discord'
    : 'Webhook'
  const event = incident.resolvedAt ? 'incident.resolved' : 'incident.opened'
  const createdAt = incident.resolvedAt ?? incident.openedAt
  const title = incident.resolvedAt ? 'Incident resolved' : 'Incident opened'
  const text = `[PulseGuard] ${title}: ${incident.monitorName}\n${incident.detail}\n${createdAt}`
  const payload = channel === 'Slack' ? { text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'), mrkdwn: false }
    : channel === 'Discord' ? { content: text, allowed_mentions: { parse: [] } }
    : { event, service: incident.monitorName, incidentId: incident.id, detail: incident.detail,
        openedAt: incident.openedAt, resolvedAt: incident.resolvedAt, rootCause: incident.rootCause }
  return {
    id: randomUUID(), incidentId: incident.id, monitorName: incident.monitorName,
    createdAt, event, channel, payload, httpStatus: null,
    status: webhookUrl ? 'pending' : 'simulated_delivery',
  }
}

// Keep retries under the same delivery ID. Never persist the destination or its response body.
export async function deliver(log: WebhookLog, url: string): Promise<WebhookLog> {
  let httpStatus: number | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await delay(250 * 2 ** (attempt - 1))
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json', 'x-pulseguard-delivery': log.id },
        body: JSON.stringify(log.payload),
      })
      httpStatus = response.status
      await response.body?.cancel()
      if (response.ok) return { ...log, httpStatus, status: 'delivered' }
      if (httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) break
    } catch {
      httpStatus = null
    }
  }
  return { ...log, httpStatus, status: 'failed' }
}
