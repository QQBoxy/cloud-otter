import { and, desc, eq, exists, gt, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, virtualVacuum, type VacuumButton } from '../shared/virtual-vacuum.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { googleAccessTable, testLightTable, vacuumButtonTable } from './schema.ts'

export const devices = new Hono<WorkerEnv>()

export async function readTestLight(database: D1Database) {
  const light = await drizzle(database).select().from(testLightTable)
    .where(eq(testLightTable.id, testLight.id)).get()
  if (!light) throw new Error('Test light is missing')
  return light
}

export function writeTestLight(database: D1Database, on: boolean, authorized?: SQL) {
  return drizzle(database).update(testLightTable).set({ on })
    .where(and(eq(testLightTable.id, testLight.id), authorized))
    .returning({ on: testLightTable.on }).get()
}

export async function readVacuum(database: D1Database) {
  const latest = await drizzle(database).select({ button: vacuumButtonTable.button }).from(vacuumButtonTable)
    .where(eq(vacuumButtonTable.deviceId, virtualVacuum.id))
    .orderBy(desc(vacuumButtonTable.id)).limit(1).get()
  return { id: virtualVacuum.id, lastButton: latest?.button ?? null }
}

export async function pressVacuumButton(database: D1Database, requestId: string, button: VacuumButton, tokenHash: string) {
  const db = drizzle(database)
  const pressId = `${virtualVacuum.id}:google:${requestId}`
  const activeToken = and(eq(googleAccessTable.tokenHash, tokenHash), gt(googleAccessTable.expiresAt, Date.now()))
  const token = db.select({ linkId: googleAccessTable.linkId }).from(googleAccessTable).where(activeToken)
  const press = db.insert(vacuumButtonTable).select(db.select({
    id: sql.param(null).getSQL().as('id'),
    requestId: sql.param(pressId).getSQL().as('request_id'),
    button: sql.param(button).getSQL().as('button'),
    deviceId: sql.param(virtualVacuum.id).getSQL().as('device_id'),
  }).from(googleAccessTable).where(activeToken)).onConflictDoNothing({ target: vacuumButtonTable.requestId })
  const recorded = db.select({ id: vacuumButtonTable.id }).from(vacuumButtonTable).where(and(
    eq(vacuumButtonTable.requestId, pressId), eq(vacuumButtonTable.button, button), exists(token),
  )).limit(1)
  const [, rows] = await db.batch([press, recorded])
  return rows.length > 0
}

devices.get('/api/devices', async (c) => {
  const [light, vacuum] = await Promise.all([readTestLight(c.env.DB), readVacuum(c.env.DB)])
  return c.json({ light, vacuum })
})

devices.get(testLight.path, async (c) => c.json(await readTestLight(c.env.DB)))

devices.patch(testLight.path, async (c) => {
  const { on } = await jsonObject(c)
  if (typeof on !== 'boolean') return c.json({ error: '請選擇開燈或關燈。' }, 400)
  const light = await writeTestLight(c.env.DB, on)
  return light ? c.json({ id: testLight.id, ...light }) : c.json({ error: '找不到測試燈。' }, 404)
})

devices.post(virtualVacuum.pressesPath, async (c) => {
  const { button } = await jsonObject(c)
  if (!isVacuumButton(button)) return c.json({ error: '請選擇啟停或開始回充。' }, 400)
  const requestId = `${virtualVacuum.id}:web:${crypto.randomUUID()}`
  await drizzle(c.env.DB).insert(vacuumButtonTable).values({ requestId, button, deviceId: virtualVacuum.id })
  return c.json({ button }, 201)
})
