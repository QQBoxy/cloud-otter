import { desc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { vacuum } from '../shared/vacuum.ts'
import { testLightTable, vacuumButtonTable } from './schema.ts'

export async function readTestLight(database: D1Database) {
  const light = await drizzle(database).select().from(testLightTable)
    .where(eq(testLightTable.id, testLight.id)).get()
  if (!light) throw new Error('Test light is missing')
  return light
}

export async function readDeviceState(database: D1Database, fanState: Promise<{ on: boolean | null; online: boolean } | null>) {
  const [light, latestVacuum, power] = await Promise.all([
    readTestLight(database),
    drizzle(database).select({ button: vacuumButtonTable.button }).from(vacuumButtonTable)
      .orderBy(desc(vacuumButtonTable.id)).limit(1).get(),
    fanState,
  ])
  return {
    light,
    vacuum: { id: vacuum.id, lastButton: latestVacuum?.button ?? null },
    fan: { id: fan.id, on: power?.online ? power.on : null },
  }
}
