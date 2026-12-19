import { and, desc, eq, gt, lte, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, virtualVacuum, type VacuumButton } from '../shared/virtual-vacuum.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { confirmationTimeout, pressRoborock, validBrokerToken } from './roborock.ts'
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
    .where(and(eq(vacuumButtonTable.deviceId, virtualVacuum.id), eq(vacuumButtonTable.controllerPressed, true)))
    .orderBy(desc(vacuumButtonTable.id)).limit(1).get()
  return { id: virtualVacuum.id, lastButton: latest?.button ?? null }
}

export async function pressVacuumButton(
  env: WorkerEnv['Bindings'], button: VacuumButton, google?: { requestId: string; tokenHash: string },
) {
  const token = env.BROKER_TOKEN
  if (!validBrokerToken(token)) return 'unconfigured'
  const db = drizzle(env.DB)
  const requestId = google ? `${virtualVacuum.id}:google:${google.requestId}` : `${virtualVacuum.id}:web:${crypto.randomUUID()}`
  const deviceId = virtualVacuum.id
  const now = Date.now()
  // Unconfirmed commands may still be in the broker's 30-second delivery window.
  const lockUntil = now + confirmationTimeout + 30_000
  await db.update(vacuumButtonTable).set({ lockUntil: null })
    .where(and(eq(vacuumButtonTable.deviceId, deviceId), lte(vacuumButtonTable.lockUntil, now))).run()
  const press = google ? db.insert(vacuumButtonTable).select(db.select({
    id: sql.param(null).getSQL().as('id'),
    requestId: sql.param(requestId).getSQL().as('request_id'),
    button: sql.param(button).getSQL().as('button'),
    deviceId: sql.param(deviceId).getSQL().as('device_id'),
    controllerPressed: sql.param(0).getSQL().as('controller_pressed'),
    lockUntil: sql.param(lockUntil).getSQL().as('lock_until'),
  }).from(googleAccessTable).where(and(eq(googleAccessTable.tokenHash, google.tokenHash),
    gt(googleAccessTable.expiresAt, now)))) : db.insert(vacuumButtonTable).values({ requestId, deviceId, button, lockUntil })
  const claimed = await press.onConflictDoNothing()
    .returning({ id: vacuumButtonTable.id }).get()
  if (!claimed) {
    const existing = await db.select({ pressed: vacuumButtonTable.controllerPressed }).from(vacuumButtonTable)
      .where(and(eq(vacuumButtonTable.requestId, requestId), eq(vacuumButtonTable.button, button))).get()
    return existing ? (existing.pressed ? 'pressed' : 'unconfirmed') : 'busy'
  }
  const result = await pressRoborock(token, button)
  if (result !== 'unconfirmed') {
    await db.update(vacuumButtonTable).set({ lockUntil: null, controllerPressed: result === 'pressed' })
      .where(eq(vacuumButtonTable.id, claimed.id)).run()
  }
  return result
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
  const result = await pressVacuumButton(c.env, button)
  if (result === 'unconfigured') return c.json({ error: '石頭掃地機尚未設定連線。' }, 503)
  if (result === 'busy') return c.json({ error: '正在等候上一筆指令，請稍後再試。' }, 409)
  if (result === 'not-sent') return c.json({ error: '無法將指令送到 Broker。' }, 502)
  if (result === 'unconfirmed') return c.json({ error: '未收到控制器的按鍵回報，請先確認掃地機。' }, 504)
  return c.json({ button }, 201)
})
