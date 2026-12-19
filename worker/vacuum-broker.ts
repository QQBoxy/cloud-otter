import { DurableObject } from 'cloudflare:workers'
import type { WorkerEnv } from './http.ts'

type VacuumAction = 'toggle' | 'dock'
type Bindings = WorkerEnv['Bindings']

const clientId = 'cloud-otter'
const topic = 'vacuum/control/inTopic'
const publishTimeoutMs = 5_000
const queueTimeoutMs = 20_000

export function logVacuumPublish(requestId: string, action: VacuumAction, result: string, reason?: string) {
  console.info({ event: 'vacuum_control', requestId, action, topic, result, reason })
}

export async function publishVacuumRequest(env: Bindings, requestId: string, action: VacuumAction) {
  try {
    await env.VACUUM_PUBLISHER.getByName(clientId).publish(requestId, action, Date.now() + queueTimeoutMs)
  } catch {
    logVacuumPublish(requestId, action, 'unconfirmed', 'publisher_unavailable')
  }
}

export class VacuumPublisher extends DurableObject<Bindings> {
  private pending = Promise.resolve()

  publish(requestId: string, action: VacuumAction, deadline: number): Promise<void> {
    // The broker replaces its current connection when the same Client ID connects.
    this.pending = this.pending.then(() => this.send(requestId, action, deadline)).catch(() => {
      logVacuumPublish(requestId, action, 'unconfirmed', 'publisher_unavailable')
    })
    return this.pending
  }

  private async send(requestId: string, action: VacuumAction, deadline: number) {
    const token = this.env.BROKER_TOKEN
    const log = (result: string, reason?: string) => logVacuumPublish(requestId, action, result, reason)
    if (!token) {
      log('unconfirmed', 'missing_token')
      return
    }
    const url = URL.parse(this.env.BROKER_URL ?? '')
    if (!url || (url.protocol !== 'wss:' && url.protocol !== 'https:') || url.username || url.password) {
      log('unconfirmed', 'invalid_broker_url')
      return
    }
    url.protocol = 'https:'
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      log('unconfirmed', 'queue_timeout')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(), Math.min(remaining, publishTimeoutMs))
    let socket: WebSocket | null = null
    try {
      const upgrade = await fetch(url.href, {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + token, 'X-Client-ID': clientId },
        redirect: 'error',
        signal,
      })
      socket = upgrade.webSocket
      if (!socket) {
        await upgrade.body?.cancel()
        log('unconfirmed', 'handshake_rejected')
        return
      }
      const connection = socket
      const failure = await new Promise<string | null>((resolve) => {
        let sent = false
        signal.addEventListener('abort', () => resolve('timeout'), { once: true })
        connection.addEventListener('close', () => resolve('socket_closed'), { once: true })
        connection.addEventListener('error', () => resolve('socket_error'), { once: true })
        connection.addEventListener('message', ({ data }) => {
          if (typeof data !== 'string' || signal.aborted) return
          let frame: { type?: unknown; topic?: unknown } | null
          try {
            frame = JSON.parse(data)
          } catch {
            return
          }
          if (frame?.type === 'ready' && !sent) {
            sent = true
            log('attempted')
            try {
              connection.send(JSON.stringify({ topic, payload: { action } }))
            } catch {
              resolve('send_failed')
            }
          } else if (frame?.type === 'error') {
            resolve('broker_rejected')
          } else if (sent && frame?.type === 'published' && frame.topic === topic) {
            resolve(null)
          }
        })
        if (signal.aborted) resolve('timeout')
        connection.accept()
      })
      if (failure) log('unconfirmed', failure)
      else log('published')
    } catch {
      log('unconfirmed', signal.aborted ? 'timeout' : 'connect_failed')
    } finally {
      clearTimeout(timeout)
      if (socket?.readyState === WebSocket.OPEN) socket.close(1000)
    }
  }
}
