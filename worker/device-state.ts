import { desc } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { vacuum } from '../shared/vacuum.ts'
import { readBroker } from './broker.ts'
import type { WorkerEnv } from './http.ts'
import { vacuumButtonTable } from './schema.ts'

export async function readVacuumState(env: WorkerEnv['Bindings']) {
  const latest = await drizzle(env.DB).select({ button: vacuumButtonTable.button }).from(vacuumButtonTable)
    .orderBy(desc(vacuumButtonTable.id)).limit(1).get()
  return { id: vacuum.id, lastButton: latest?.button ?? null }
}

export async function readDeviceState(env: WorkerEnv['Bindings']) {
  const [state, vacuum] = await Promise.all([readBroker(env), readVacuumState(env)])
  return { ...state, vacuum }
}
