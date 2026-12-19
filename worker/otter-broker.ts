const brokerUrl = 'https://broker.qqboxy.com/v1/ws'
const publishTimeout = 3000

export async function publishBroker(token: string, topic: string, payload: unknown): Promise<boolean> {
  const signal = AbortSignal.timeout(publishTimeout)
  const response = await fetch(brokerUrl, {
    headers: {
      Upgrade: 'websocket',
      Authorization: `Bearer ${token}`,
      'X-Client-ID': `cloud-otter-publisher-${crypto.randomUUID()}`,
    },
    redirect: 'error',
    signal,
  })
  const socket = response.webSocket
  if (!socket) return false

  return new Promise((resolve) => {
    let sent = false
    let finished = false
    const finish = (accepted: boolean) => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', abort)
      if (socket.readyState === WebSocket.OPEN) socket.close(1000)
      resolve(accepted)
    }
    const abort = () => finish(false)
    socket.addEventListener('error', abort)
    socket.addEventListener('close', abort)
    socket.addEventListener('message', ({ data }) => {
      if (finished) return
      try {
        if (typeof data !== 'string') return finish(false)
        const frame = JSON.parse(data) as { type?: unknown; topic?: unknown } | null
        if (!sent && frame?.type === 'ready') {
          sent = true
          socket.send(JSON.stringify({ topic, payload }))
        } else {
          finish(sent && frame?.type === 'published' && frame.topic === topic)
        }
      } catch {
        finish(false)
      }
    })
    signal.addEventListener('abort', abort, { once: true })
    socket.accept()
    if (signal.aborted) abort()
  })
}
