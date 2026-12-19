import type { VacuumButton } from '../shared/virtual-vacuum.ts'

const brokerUrl = 'https://broker.qqboxy.com/v1/ws'
const inputTopic = 'vacuum/control/inTopic'
const outputTopic = 'vacuum/control/outTopic'
const controllerRequestId = 'vacuum'
export const confirmationTimeout = 3500

export function validBrokerToken(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/=-]{24,256}$/.test(value)
}

type PressResult = 'pressed' | 'not-sent' | 'unconfirmed'

export async function pressRoborock(token: string, button: VacuumButton): Promise<PressResult> {
  const signal = AbortSignal.timeout(confirmationTimeout)
  const response = await fetch(brokerUrl, {
    headers: {
      Upgrade: 'websocket',
      Authorization: `Bearer ${token}`,
      'X-Client-ID': 'cloud-otter-vacuum',
    },
    redirect: 'error',
    signal,
  }).catch(() => null)
  const socket = response?.webSocket
  if (!socket) return 'not-sent'

  const action = button === 'start' ? 'toggle' : 'dock'
  return new Promise((resolve) => {
    let phase: 'ready' | 'reset' | 'subscribe' | 'publish' | 'result' = 'ready'
    let finished = false
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    const finish = (result: PressResult) => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', failed)
      resolve(result)
      if (socket.readyState === WebSocket.OPEN) socket.close(1000)
    }
    const failed = () => finish(phase === 'publish' || phase === 'result' ? 'unconfirmed' : 'not-sent')
    socket.addEventListener('error', failed)
    socket.addEventListener('close', failed)
    socket.addEventListener('message', ({ data }) => {
      if (finished) return
      try {
        if (typeof data !== 'string') return failed()
        const frame = JSON.parse(data) as {
          type?: unknown; topic?: unknown; deliveryId?: unknown
          payload?: { requestId?: unknown; action?: unknown; result?: unknown }
        } | null
        if (frame?.type === 'error') return failed()
        if (phase === 'ready' && frame?.type === 'ready') {
          // Clear the subscription cursor so a reconnect cannot replay an old controller reply.
          phase = 'reset'
          send({ type: 'unsubscribe', topic: outputTopic })
        } else if (phase === 'reset' && frame?.type === 'unsubscribed' && frame.topic === outputTopic) {
          phase = 'subscribe'
          send({ type: 'subscribe', topic: outputTopic })
        } else if (phase === 'subscribe' && frame?.type === 'subscribed' && frame.topic === outputTopic) {
          phase = 'publish'
          send({ topic: inputTopic, payload: { requestId: controllerRequestId, action } })
        } else if (phase === 'publish' && frame?.type === 'published' && frame.topic === inputTopic) {
          phase = 'result'
        } else if (frame?.type === 'message' && frame.topic === outputTopic &&
          typeof frame.deliveryId === 'number' && Number.isSafeInteger(frame.deliveryId) && frame.deliveryId > 0) {
          send({ type: 'ack', topic: outputTopic, deliveryId: frame.deliveryId })
          if (phase === 'result' && frame.payload?.requestId === controllerRequestId &&
            frame.payload.action === action && frame.payload.result === 'pressed') finish('pressed')
        }
      } catch {
        failed()
      }
    })
    signal.addEventListener('abort', failed, { once: true })
    try {
      socket.accept()
      if (signal.aborted) failed()
    } catch {
      failed()
    }
  })
}
