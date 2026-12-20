import { and, eq, exists, gt, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import type { VacuumButton } from '../shared/vacuum.ts'
import { readDeviceState, readTestLight } from './device-state.ts'
import { fanBroker } from './fan-broker.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { googleAccessTable, testLightTable, vacuumButtonTable } from './schema.ts'

export const devices = new Hono<WorkerEnv>()

export function writeTestLight(database: D1Database, on: boolean, authorized: SQL) {
  return drizzle(database).update(testLightTable).set({ on })
    .where(and(eq(testLightTable.id, testLight.id), authorized))
    .returning({ on: testLightTable.on }).get()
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
  return c.json(await readDeviceState(c.env.DB, fanBroker(c.env).read().catch(() => null)))
})

devices.get('/api/devices/events', (c) =>
  fanBroker(c.env).openDeviceEvents(c.get('tokenHash'), c.get('session').expires_at))

devices.put(fan.powerPath, async (c) => {
  const { on } = await jsonObject(c)
  if (typeof on !== 'boolean') return c.json({ error: '請指定要開啟或關閉電風扇。' }, 400)

  const result = await fanBroker(c.env).setPower(on).catch(() => 'unavailable')
  if (result === 'confirmed') return c.body(null, 204)
  if (result === 'published') return c.body(null, 202)
  return c.json({ error: '目前無法送出電風扇指令，請稍後再試。' }, 503)
})

devices.get(testLight.path, async (c) => c.json(await readTestLight(c.env.DB)))
