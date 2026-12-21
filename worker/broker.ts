import type { NightLightState } from '../shared/night-light.ts'
import type { WorkerEnv } from './http.ts'

type Bindings = WorkerEnv['Bindings']
type CommandResult = 'confirmed' | 'published' | 'unavailable' | 'timeout'
export type BrokerState = {
  light: NightLightState & { id: 'night-light' }
  fan: { id: 'fan'; on: boolean | null }
}

const offline: BrokerState = {
  light: { id: 'night-light', online: false, on: null, brightness: null, powerPending: false, brightnessPending: false },
  fan: { id: 'fan', on: null },
}

function broker(env: Bindings) {
  return env.OTTER_BROKER.getByName('topic-broker:v1')
}

export async function readBroker(env: Bindings): Promise<BrokerState> {
  try {
    const response = await broker(env).fetch('https://broker.internal/internal/devices')
    if (response.ok) return await response.json<BrokerState>()
  } catch {
    // Keep the rest of the devices page available when the Broker is offline.
  }
  return offline
}

export async function commandDevice(env: Bindings, channel: 'fan' | 'power' | 'brightness', value: number) {
  try {
    const response = await broker(env).fetch('https://broker.internal/internal/device-commands', {
      method: 'POST',
      body: JSON.stringify({ channel, value }),
    })
    if (response.ok) return (await response.json<{ result: CommandResult }>()).result
  } catch {
    return 'unavailable'
  }
  return 'unavailable'
}

export async function watchDevices(env: Bindings, tokenHash: string, expiresAt: number) {
  try {
    return await broker(env).fetch('https://broker.internal/internal/devices/events', {
      headers: { Upgrade: 'websocket', 'X-Session-Hash': tokenHash, 'X-Session-Expires': String(expiresAt) },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}

export async function revokeDeviceEvents(env: Bindings, tokenHash: string) {
  try {
    const response = await broker(env).fetch('https://broker.internal/internal/session', {
      method: 'DELETE',
      headers: { 'X-Session-Hash': tokenHash },
    })
    if (!response.ok) console.warn('Device event revocation was rejected', response.status)
  } catch {
    console.warn('Unable to close device events for revoked session')
  }
}

export async function publishVacuum(env: Bindings, action: 'toggle' | 'dock') {
  return await broker(env).fetch('https://broker.internal/internal/vacuum-commands', {
    method: 'POST',
    body: JSON.stringify({ action }),
  })
}
