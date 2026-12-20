import { DurableObject } from 'cloudflare:workers'
import { isBrightness, nightLight, type NightLightState } from '../shared/night-light.ts'
import { brokerUrl, openBrokerSocket } from './broker.ts'
import { fanBroker } from './fan-broker.ts'
import type { WorkerEnv } from './http.ts'

type Bindings = WorkerEnv['Bindings']
export type NightLightCommandResult = 'confirmed' | 'timeout' | 'offline'

type Command = {
  value: number
  published: boolean
  reported: boolean
  finish(result: NightLightCommandResult): void
}

type Channel = {
  value: number | null
  phase: 'unsubscribed' | 'querying' | 'subscribed'
  queue: Promise<unknown>
  command?: Command
}

const clientId = 'cloud-otter-night-light'
const reconnectIntervalMs = 10_000
const connectionTimeoutMs = 2_000
const commandTimeoutMs = 4_000

function channel(): Channel {
  return { value: null, phase: 'unsubscribed', queue: Promise.resolve() }
}

export function nightLightBroker(env: Bindings) {
  return env.NIGHT_LIGHT_BROKER.getByName(nightLight.id)
}

export class NightLightBroker extends DurableObject<Bindings> {
  private readonly power = channel()
  private readonly brightness = channel()
  private socket?: WebSocket
  private connecting?: Promise<WebSocket | null>

  read(): NightLightState {
    return {
      online: this.socket?.readyState === WebSocket.OPEN &&
        this.power.phase === 'subscribed' && this.brightness.phase === 'subscribed',
      on: this.power.value === null ? null : this.power.value === 1,
      brightness: this.brightness.value,
      powerPending: this.power.command?.published ?? false,
      brightnessPending: this.brightness.command?.published ?? false,
    }
  }

  async start() {
    if (!this.config()) return
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + reconnectIntervalMs)
    }
    await this.ensureConnection()
  }

  alarm() {
    return this.start()
  }

  setPower(on: boolean) {
    return this.enqueue(this.power, this.env.NIGHT_LIGHT_SWITCH_IN_TOPIC, on ? 1 : 0)
  }

  setBrightness(value: number) {
    return this.enqueue(this.brightness, this.env.NIGHT_LIGHT_BRIGHTNESS_IN_TOPIC, value)
  }

  private changed() {
    this.ctx.waitUntil(fanBroker(this.env).deviceStateChanged().catch(() => {
      console.warn('Unable to notify device streams')
    }))
  }

  private config() {
    const url = brokerUrl(this.env.NIGHT_LIGHT_BROKER_URL)
    const token = this.env.NIGHT_LIGHT_BROKER_TOKEN
    const switchIn = this.env.NIGHT_LIGHT_SWITCH_IN_TOPIC
    const switchOut = this.env.NIGHT_LIGHT_SWITCH_OUT_TOPIC
    const brightnessIn = this.env.NIGHT_LIGHT_BRIGHTNESS_IN_TOPIC
    const brightnessOut = this.env.NIGHT_LIGHT_BRIGHTNESS_OUT_TOPIC
    if (!url || !token || !switchIn || !switchOut || !brightnessIn || !brightnessOut ||
      new Set([switchIn, switchOut, brightnessIn, brightnessOut]).size !== 4) return null
    return { url, token, switchIn, switchOut, brightnessIn, brightnessOut }
  }

  private ensureConnection(): Promise<WebSocket | null> {
    if (this.connecting) return this.connecting
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    if (this.socket) this.disconnect(this.socket)
    const config = this.config()
    if (!config) return Promise.resolve(null)
    this.connecting = this.subscribe(config).finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async subscribe(config: NonNullable<ReturnType<NightLightBroker['config']>>) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), connectionTimeoutMs)
    let socket: WebSocket | null = null
    const topics = [
      { channel: this.power, input: config.switchIn, output: config.switchOut, query: 'getPower', snapshot: 'powerState' },
      {
        channel: this.brightness, input: config.brightnessIn, output: config.brightnessOut,
        query: 'getBrightness', snapshot: 'brightnessState',
      },
    ]
    try {
      socket = await openBrokerSocket(config.url, config.token, clientId, controller.signal)
      if (!socket) return null
      const connection = socket
      this.socket = connection
      return await new Promise<WebSocket | null>((resolve) => {
        let subscribed = false
        const disconnect = () => {
          this.disconnect(connection)
          resolve(null)
        }
        controller.signal.addEventListener('abort', disconnect, { once: true })
        connection.addEventListener('close', disconnect, { once: true })
        connection.addEventListener('error', disconnect, { once: true })
        connection.addEventListener('message', ({ data }) => {
          if (this.socket !== connection || typeof data !== 'string' || connection.readyState !== WebSocket.OPEN) return
          let frame: { type?: unknown; topic?: unknown; payload?: { type?: unknown; value?: unknown }; deliveryId?: unknown } | null
          try {
            frame = JSON.parse(data)
          } catch {
            return
          }
          if (!frame) return
          try {
            if (frame.type === 'error') return disconnect()
            if (frame.type === 'ready' && !subscribed) {
              subscribed = true
              for (const { output } of topics) connection.send(JSON.stringify({ type: 'subscribe', topic: output }))
            }
            if (!subscribed) return
            for (const { channel, input, output, query, snapshot } of topics) {
              if (frame.type === 'subscribed' && frame.topic === output && channel.phase === 'unsubscribed') {
                channel.phase = 'querying'
                connection.send(JSON.stringify({ topic: input, payload: { type: query } }))
              }
              if (frame.type === 'published' && frame.topic === input) {
                if (channel.phase === 'querying') {
                  channel.phase = 'subscribed'
                  if (this.read().online) {
                    this.changed()
                    resolve(connection)
                  }
                } else if (channel.command) {
                  channel.command.published = true
                  if (channel.command.reported) channel.command.finish('confirmed')
                  else this.changed()
                }
              }
              if (frame.type === 'message' && frame.topic === output && channel.phase !== 'unsubscribed' &&
                typeof frame.deliveryId === 'number' && Number.isSafeInteger(frame.deliveryId) && frame.deliveryId > 0) {
                const value = frame.payload?.value
                const type = frame.payload?.type
                const valid = channel === this.power ? value === 0 || value === 1 : isBrightness(value)
                if (typeof value === 'number' && valid && (type === undefined || type === snapshot)) {
                  channel.value = value
                  const command = channel.command
                  if (type === undefined && command) {
                    command.reported = command.value === value
                    if (command.reported && command.published) command.finish('confirmed')
                  }
                  this.changed()
                }
                connection.send(JSON.stringify({ type: 'ack', topic: output, deliveryId: frame.deliveryId }))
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
    if (this.socket !== socket) return
    this.socket = undefined
    for (const channel of [this.power, this.brightness]) {
      channel.value = null
      channel.phase = 'unsubscribed'
      channel.command?.finish('offline')
    }
    this.changed()
    if (socket.readyState === WebSocket.OPEN) socket.close(1000)
  }

  private enqueue(channel: Channel, topic: string | undefined, value: number) {
    const deadline = Date.now() + commandTimeoutMs
    const result = channel.queue.then(() => this.send(channel, topic, value, deadline))
      .catch((): NightLightCommandResult => 'offline')
    channel.queue = result
    return result
  }

  private async send(channel: Channel, topic: string | undefined, value: number, deadline: number): Promise<NightLightCommandResult> {
    if (!topic || Date.now() >= deadline) return 'offline'
    const socket = await this.ensureConnection()
    const remaining = deadline - Date.now()
    if (!socket || socket.readyState !== WebSocket.OPEN || remaining <= 0) return 'offline'
    return new Promise((resolve) => {
      const command: Command = {
        value,
        published: false,
        reported: false,
        finish: (result) => {
          clearTimeout(timeout)
          channel.command = undefined
          if (command.published && result !== 'confirmed') this.changed()
          resolve(result)
        },
      }
      const timeout = setTimeout(() => {
        command.finish('timeout')
        // Reconnect if a late receipt could otherwise acknowledge the next command.
        if (!command.published) this.disconnect(socket)
      }, remaining)
      channel.command = command
      try {
        socket.send(JSON.stringify({ topic, payload: { value } }))
      } catch {
        this.disconnect(socket)
      }
    })
  }
}
