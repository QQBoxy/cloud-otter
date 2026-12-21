import { DurableObject } from 'cloudflare:workers'
import { brokerUrl, openBrokerSocket } from './broker.ts'
import type { WorkerEnv } from './http.ts'

type VacuumAction = 'toggle' | 'dock'
type VacuumPublishResult = 'published' | 'unconfirmed'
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
    return await env.VACUUM_PUBLISHER.getByName(clientId).publish(requestId, action, Date.now() + queueTimeoutMs)
  } catch {
    logVacuumPublish(requestId, action, 'unconfirmed', 'publisher_unavailable')
    return 'unconfirmed'
  }
}

export class VacuumPublisher extends DurableObject<Bindings> {
  private pending: Promise<unknown> = Promise.resolve()

  publish(requestId: string, action: VacuumAction, deadline: number): Promise<VacuumPublishResult> {
    // The broker replaces its current connection when the same Client ID connects.
    const published = this.pending.then(() => this.send(requestId, action, deadline)).catch((): VacuumPublishResult => {
      logVacuumPublish(requestId, action, 'unconfirmed', 'publisher_unavailable')
      return 'unconfirmed'
    })
    this.pending = published
    return published
  }

  private async send(requestId: string, action: VacuumAction, deadline: number): Promise<VacuumPublishResult> {
    const token = this.env.BROKER_TOKEN
    const log = (result: string, reason?: string) => logVacuumPublish(requestId, action, result, reason)
    const unconfirmed = (reason: string): VacuumPublishResult => {
      log('unconfirmed', reason)
      return 'unconfirmed'
    }
    if (!token) return unconfirmed('missing_token')
    const url = brokerUrl(this.env.BROKER_URL)
    if (!url) return unconfirmed('invalid_broker_url')
    const remaining = deadline - Date.now()
    if (remaining <= 0) return unconfirmed('queue_timeout')
    const controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(), Math.min(remaining, publishTimeoutMs))
    let socket: WebSocket | null = null
    try {
      socket = await openBrokerSocket(url, token, clientId, signal)
      if (!socket) return unconfirmed('handshake_rejected')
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
      if (failure) return unconfirmed(failure)
      log('published')
      return 'published'
    } catch {
      return unconfirmed(signal.aborted ? 'timeout' : 'connect_failed')
    } finally {
      clearTimeout(timeout)
      if (socket?.readyState === WebSocket.OPEN) socket.close(1000)
    }
  }
}
