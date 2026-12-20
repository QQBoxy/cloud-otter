import { DurableObject } from 'cloudflare:workers'
import { brokerUrl, openBrokerSocket } from './broker.ts'
import { DeviceEvents } from './device-events.ts'
import { readDeviceState } from './device-state.ts'
import type { WorkerEnv } from './http.ts'
import { readActiveSession } from './sessions.ts'

type Bindings = WorkerEnv['Bindings']
type Power = 0 | 1
type PowerReport = { type?: unknown; value?: unknown }
type CommandResult = 'confirmed' | 'published' | 'unavailable'

const clientId = 'cloud-otter-fan'
const inTopic = 'duckfan/power/inTopic'
const outTopic = 'duckfan/power/outTopic'
const stateKey = 'power'
const reconnectIntervalMs = 10_000
const connectionTimeoutMs = 2_000
const commandTimeoutMs = 4_000

export function fanBroker(env: Bindings) {
  return env.FAN_BROKER.getByName(clientId)
}

export class FanBroker extends DurableObject<Bindings> {
  private readonly deviceEvents = new DeviceEvents()
  private socket?: WebSocket
  private connecting?: Promise<WebSocket | null>
  private queue = Promise.resolve<CommandResult>('unavailable')
  private command?: {
    published(): void
    reported(value: Power): void
    disconnected(): void
  }

  async read() {
    const power = await this.ctx.storage.get<Power>(stateKey)
    return {
      on: power === undefined ? null : power === 1,
      online: this.socket?.readyState === WebSocket.OPEN,
    }
  }

  openDeviceEvents(tokenHash: string, expiresAt: number) {
    return this.deviceEvents.open(async () => {
      if (!await readActiveSession(this.env.DB, tokenHash)) return null
      return readDeviceState(this.env.DB, this.read())
    }, expiresAt)
  }

  deviceStateChanged() {
    this.deviceEvents.changed()
  }

  async start() {
    if (!this.env.BROKER_TOKEN || !brokerUrl(this.env.BROKER_URL)) return
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + reconnectIntervalMs)
    }
    await this.ensureConnection()
  }

  alarm() {
    return this.start()
  }

  setPower(on: boolean): Promise<CommandResult> {
    const deadline = Date.now() + commandTimeoutMs
    this.queue = this.queue.then(() => this.send(on ? 1 : 0, deadline)).catch(() => 'unavailable')
    return this.queue
  }

  private ensureConnection(): Promise<WebSocket | null> {
    // The subscribed socket can receive reports while its query receipt is still pending.
    if (this.connecting) return this.connecting
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    this.connecting = this.subscribe().finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async subscribe(): Promise<WebSocket | null> {
    const token = this.env.BROKER_TOKEN
    const url = brokerUrl(this.env.BROKER_URL)
    if (!token || !url) return null
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), connectionTimeoutMs)
    let socket: WebSocket | null = null
    try {
      socket = await openBrokerSocket(url, token, clientId, controller.signal)
      if (!socket) return null
      const connection = socket
      return await new Promise<WebSocket | null>((resolve) => {
        let awaitingQueryReceipt = false
        const disconnect = () => {
          this.disconnect(connection)
          resolve(null)
        }
        controller.signal.addEventListener('abort', disconnect, { once: true })
        connection.addEventListener('close', disconnect, { once: true })
        connection.addEventListener('error', disconnect, { once: true })
        connection.addEventListener('message', ({ data }) => {
          if (typeof data !== 'string' || connection.readyState !== WebSocket.OPEN) return
          let frame: { type?: unknown; topic?: unknown; payload?: PowerReport; deliveryId?: unknown } | null
          try {
            frame = JSON.parse(data)
          } catch {
            return
          }
          if (!frame) return
          try {
            if (frame.type === 'ready' && this.socket !== connection) {
              connection.send(JSON.stringify({ type: 'subscribe', topic: outTopic }))
            } else if (frame.type === 'subscribed' && frame.topic === outTopic) {
              if (this.socket === connection) return
              this.socket = connection
              awaitingQueryReceipt = true
              connection.send(JSON.stringify({ topic: inTopic, payload: { type: 'getPower' } }))
              this.deviceStateChanged()
            } else if (frame.type === 'error') {
              disconnect()
            } else if (this.socket === connection) {
              if (frame.type === 'published' && frame.topic === inTopic) {
                if (awaitingQueryReceipt) {
                  awaitingQueryReceipt = false
                  resolve(connection)
                } else {
                  this.command?.published()
                }
              }
              if (frame.type === 'message' && frame.topic === outTopic &&
                typeof frame.deliveryId === 'number' && Number.isSafeInteger(frame.deliveryId) && frame.deliveryId > 0) {
                this.ctx.waitUntil(this.recordState(connection, frame.payload, frame.deliveryId).catch(disconnect))
              }
            }
          } catch {
            disconnect()
          }
        })
        connection.accept()
        if (controller.signal.aborted) disconnect()
      })
    } catch {
      if (socket) this.disconnect(socket)
      return null
    } finally {
      clearTimeout(timeout)
    }
  }

  private disconnect(socket: WebSocket) {
    if (this.socket === socket) {
      this.socket = undefined
      this.deviceStateChanged()
      this.command?.disconnected()
    }
    if (socket.readyState === WebSocket.OPEN) socket.close(1000)
  }

  private async recordState(socket: WebSocket, payload: PowerReport | undefined, deliveryId: number) {
    const value = payload?.value
    const command = this.command
    if (value === 0 || value === 1) {
      await this.ctx.storage.put(stateKey, value)
      this.deviceStateChanged()
      if (payload?.type !== 'powerState' && command === this.command) command?.reported(value)
    }
    // Acknowledge after persisting valid state. Discard invalid payloads so they are not replayed.
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ack', topic: outTopic, deliveryId }))
  }

  private async send(power: Power, deadline: number): Promise<CommandResult> {
    if (Date.now() >= deadline) return 'unavailable'
    const socket = await this.ensureConnection()
    const remaining = deadline - Date.now()
    if (!socket || socket.readyState !== WebSocket.OPEN || remaining <= 0) return 'unavailable'
    return new Promise<CommandResult>((resolve) => {
      let published = false
      const finish = (result: CommandResult) => {
        clearTimeout(timeout)
        this.command = undefined
        resolve(result)
      }
      const timeout = setTimeout(() => {
        finish(published ? 'published' : 'unavailable')
        // A late receipt must never be mistaken for the next command's receipt.
        if (!published) this.disconnect(socket)
      }, remaining)
      this.command = {
        published: () => { published = true },
        reported: (value) => {
          if (published && value === power) finish('confirmed')
        },
        disconnected: () => finish(published ? 'published' : 'unavailable'),
      }
      try {
        socket.send(JSON.stringify({ topic: inTopic, payload: { value: power } }))
      } catch {
        finish('unavailable')
        this.disconnect(socket)
      }
    })
  }
}
