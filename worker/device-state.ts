import { desc } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { fan } from '../shared/fan.ts'
import { nightLight, type NightLightState } from '../shared/night-light.ts'
import { vacuum } from '../shared/vacuum.ts'
import { nightLightBroker } from './night-light-broker.ts'
import type { WorkerEnv } from './http.ts'
import { vacuumButtonTable } from './schema.ts'

export async function readNightLight(env: WorkerEnv['Bindings']) {
  const offline: NightLightState = {
    online: false, on: null, brightness: null, powerPending: false, brightnessPending: false,
  }
  const state = await nightLightBroker(env).read().catch(() => offline)
  return { id: nightLight.id, ...state }
}

export async function readDeviceState(env: WorkerEnv['Bindings'], fanState: Promise<{ on: boolean | null; online: boolean } | null>) {
  const [light, latestVacuum, power] = await Promise.all([
    readNightLight(env),
    drizzle(env.DB).select({ button: vacuumButtonTable.button }).from(vacuumButtonTable)
      .orderBy(desc(vacuumButtonTable.id)).limit(1).get(),
    fanState,
  ])
  return {
    light,
    vacuum: { id: vacuum.id, lastButton: latestVacuum?.button ?? null },
    fan: { id: fan.id, on: power?.online ? power.on : null },
  }
}
