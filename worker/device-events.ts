import type { readDeviceState } from './device-state.ts'

const encoder = new TextEncoder()
const heartbeatMs = 20_000

export class DeviceEvents {
  private readonly listeners = new Set<() => void>()

  changed() {
    for (const notify of this.listeners) notify()
  }

  open(read: () => Promise<Awaited<ReturnType<typeof readDeviceState>> | null>, expiresAt: number) {
    let dirty = true
    let closed = false
    let previous: string | undefined
    let wake: (() => void) | undefined
    let expiry: ReturnType<typeof setTimeout>
    const notify = () => {
      dirty = true
      wake?.()
    }
    const cleanup = () => {
      closed = true
      clearTimeout(expiry)
      this.listeners.delete(notify)
      wake?.()
    }

    const stream = new ReadableStream({
      type: 'bytes',
      start: (controller) => {
        this.listeners.add(notify)
        expiry = setTimeout(() => {
          cleanup()
          controller.close()
        }, Math.max(0, expiresAt - Date.now()))
      },
      pull: async (controller) => {
        try {
          while (!closed) {
            if (!dirty) {
              await new Promise<void>((resolve) => {
                const heartbeat = setTimeout(() => {
                  wake = undefined
                  controller.enqueue(encoder.encode(': keep-alive\n\n'))
                  resolve()
                }, heartbeatMs)
                wake = () => {
                  clearTimeout(heartbeat)
                  wake = undefined
                  resolve()
                }
              })
              if (!dirty) return
              continue
            }

            dirty = false
            const state = await read()
            if (closed) return
            if (!state) {
              cleanup()
              controller.close()
              return
            }
            // A device changed while we were reading. Send the newer snapshot.
            if (dirty) continue
            const data = JSON.stringify(state)
            if (data === previous) continue
            previous = data
            controller.enqueue(encoder.encode('data: ' + data + '\n\n'))
            return
          }
        } catch (error) {
          if (!closed) {
            cleanup()
            controller.error(error)
          }
        }
      },
      cancel: cleanup,
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
  }
}
