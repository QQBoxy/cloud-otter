import { and, eq, exists, gt, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono, type Context } from 'hono'
import { fan } from '../shared/fan.ts'
import { isBrightness, nightLight } from '../shared/night-light.ts'
import { isVacuumButton, vacuum, type VacuumButton } from '../shared/vacuum.ts'
import { readDeviceState } from './device-state.ts'
import { fanBroker } from './fan-broker.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { nightLightBroker, type NightLightCommandResult } from './night-light-broker.ts'
import { googleAccessTable, vacuumButtonTable } from './schema.ts'
import { publishVacuumRequest } from './vacuum-broker.ts'

export const devices = new Hono<WorkerEnv>()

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
  return c.json(await readDeviceState(c.env, fanBroker(c.env).read().catch(() => null)))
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

devices.post(vacuum.commandsPath, async (c) => {
  const { button } = await jsonObject(c)
  if (!isVacuumButton(button)) return c.json({ error: '請指定啟停或回充。' }, 400)

  const requestId = 'web:' + crypto.randomUUID()
  await drizzle(c.env.DB).insert(vacuumButtonTable).values({ requestId, button })
  c.executionCtx.waitUntil(
    fanBroker(c.env).deviceStateChanged().catch(() => console.warn('Unable to notify device streams')),
  )
  const result = await publishVacuumRequest(c.env, requestId, button === 'start' ? 'toggle' : 'dock')
  if (result === 'published') return c.body(null, 202)
  return c.json({ error: '無法確認掃地機指令是否送出。' }, 503)
})

async function nightLightResponse(c: Context<WorkerEnv>, command: Promise<NightLightCommandResult>) {
  const result = await command.catch(() => 'offline')
  if (result === 'confirmed') return c.body(null, 204)
  if (result === 'timeout') return c.json({ error: '等待小夜燈確認逾時。' }, 504)
  return c.json({ error: '小夜燈目前離線，請稍後再試。' }, 503)
}

devices.put(nightLight.powerPath, async (c) => {
  const { on } = await jsonObject(c)
  if (typeof on !== 'boolean') return c.json({ error: '請指定要開啟或關閉小夜燈。' }, 400)
  return nightLightResponse(c, nightLightBroker(c.env).setPower(on))
})

devices.put(nightLight.brightnessPath, async (c) => {
  const { brightness } = await jsonObject(c)
  if (!isBrightness(brightness)) return c.json({ error: '亮度須為 0 到 255 的整數。' }, 400)
  return nightLightResponse(c, nightLightBroker(c.env).setBrightness(brightness))
})
