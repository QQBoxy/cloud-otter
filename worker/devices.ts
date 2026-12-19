import { and, desc, eq, exists, gt, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { vacuum, type VacuumButton } from '../shared/vacuum.ts'
import { fanBroker } from './fan-broker.ts'
import type { WorkerEnv } from './http.ts'
import { googleAccessTable, testLightTable, vacuumButtonTable } from './schema.ts'

export const devices = new Hono<WorkerEnv>()

export async function readTestLight(database: D1Database) {
  const light = await drizzle(database).select().from(testLightTable)
    .where(eq(testLightTable.id, testLight.id)).get()
  if (!light) throw new Error('Test light is missing')
  return light
}

export function writeTestLight(database: D1Database, on: boolean, authorized: SQL) {
  return drizzle(database).update(testLightTable).set({ on })
    .where(and(eq(testLightTable.id, testLight.id), authorized))
    .returning({ on: testLightTable.on }).get()
}

export async function readVacuum(database: D1Database) {
  const latest = await drizzle(database).select({ button: vacuumButtonTable.button }).from(vacuumButtonTable)
    .orderBy(desc(vacuumButtonTable.id)).limit(1).get()
  return { id: vacuum.id, lastButton: latest?.button ?? null }
}

export async function recordVacuumRequest(database: D1Database, requestId: string, button: VacuumButton, tokenHash: string) {
  const db = drizzle(database)
  const activeToken = and(eq(googleAccessTable.tokenHash, tokenHash), gt(googleAccessTable.expiresAt, Date.now()))
  const token = db.select({ linkId: googleAccessTable.linkId }).from(googleAccessTable).where(activeToken)
  const insert = db.insert(vacuumButtonTable).select(db.select({
    id: sql.param(null).getSQL().as('id'),
    requestId: sql.param(requestId).getSQL().as('request_id'),
    button: sql.param(button).getSQL().as('button'),
  }).from(googleAccessTable).where(activeToken)).onConflictDoNothing({ target: vacuumButtonTable.requestId })
    .returning({ id: vacuumButtonTable.id })
  const recorded = db.select({ id: vacuumButtonTable.id }).from(vacuumButtonTable).where(and(
    eq(vacuumButtonTable.requestId, requestId), eq(vacuumButtonTable.button, button), exists(token),
  )).limit(1)
  const [inserted, existing] = await db.batch([insert, recorded])
  if (inserted.length > 0) return 'accepted'
  return existing.length > 0 ? 'duplicate' : 'rejected'
}

devices.get('/api/devices', async (c) => {
  const [light, vacuum, fanState] = await Promise.all([
    readTestLight(c.env.DB), readVacuum(c.env.DB), fanBroker(c.env).read().catch(() => null),
  ])
  return c.json({ light, vacuum, fan: { id: fan.id, on: fanState?.online ? fanState.on : null } })
})

devices.get(testLight.path, async (c) => c.json(await readTestLight(c.env.DB)))
