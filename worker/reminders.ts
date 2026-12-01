import { DurableObject } from 'cloudflare:workers'
import { asc, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { frequencies, nextReminderAt, type Reminder, type ReminderInput } from '../shared/reminders.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { deliverPush, vapidKeys } from './push.ts'
import { pushSubscriptionTable, reminderTable } from './schema.ts'

type ScheduledReminder = typeof reminderTable.$inferSelect
const cacheKey = 'reminderRules:v2'
const minuteMs = 60_000
const deliveryWindow = 3_600_000
const invalidSchedule = '請輸入提醒文字，並選擇有效的未來時間或重複日期。'
const missingReminder = '找不到這則提醒。'
const invalidRecipient = '請選擇有效的提醒對象。'

export const reminders = new Hono<WorkerEnv>()

function readSchedule(body: Record<string, unknown> | null, now: number, existing?: ScheduledReminder) {
  const message = typeof body?.message === 'string' ? body.message.trim() : ''
  const frequency = frequencies.find((value) => value === body?.frequency)
  const time = body?.time
  const { audience = 'self' } = body ?? {}
  if (!message || message.length > 200 || !frequency ||
    (audience !== 'self' && audience !== 'family') ||
    typeof time !== 'string' || time.length !== 5 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null

  const date = frequency === 'once' && typeof body?.date === 'string' && body.date.length === 10 &&
    /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null
  let days: number[] = []
  if (frequency === 'weekly') {
    const input: unknown = body?.days
    if (!Array.isArray(input) || !input.length ||
      input.some((day: unknown) => typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6)) return null
    days = [...new Set<number>(input)].sort((a, b) => a - b)
  }
  const schedule: ReminderInput = { message, audience, frequency, date, time, days }
  if (existing && existing.frequency === frequency && existing.date === date &&
    existing.time === time && existing.days.join(',') === days.join(',')) {
    return { ...schedule, startsAt: existing.startsAt }
  }
  const startsAt = nextReminderAt(schedule, now)
  return startsAt === null ? null : { ...schedule, startsAt }
}

function toReminder(record: ScheduledReminder, username: string, now: number): Reminder {
  const { id, message, audience, frequency, date, time, days, startsAt } = record
  const rule = { message, audience, frequency, date, time, days }
  const nextAt = startsAt === null || startsAt > now ? startsAt : nextReminderAt(rule, now)
  return { id, ...rule, nextAt, isMine: record.username === username, recipient: audience === 'self' ? record.username : null }
}

function recipientAccounts(env: WorkerEnv['Bindings']) {
  return [...new Set([env.ADMIN_1_USERNAME, env.ADMIN_2_USERNAME].filter(Boolean))]
}

function readRecipient(env: WorkerEnv['Bindings'], value: unknown, fallback: string) {
  if (value === undefined) return fallback
  return typeof value === 'string' && recipientAccounts(env).includes(value) ? value : null
}

function scheduleCache(env: WorkerEnv['Bindings']) {
  return env.REMINDER_SCHEDULE.getByName('reminders')
}

export class ReminderSchedule extends DurableObject<WorkerEnv['Bindings']> {
  #lastTick: number | undefined
  #fallback: ScheduledReminder[] | undefined

  async #write<T>(write: () => Promise<T>) {
    // Invalidate first so an interrupted edit cannot leave an outdated snapshot.
    this.#fallback = undefined
    await this.ctx.storage.delete(cacheKey)
    const result = await write()
    // ponytail: one snapshot fits this small app. Use per-row storage if it approaches the 8 MB value limit.
    const records = await drizzle(this.env.DB).select().from(reminderTable)
    await this.ctx.storage.put(cacheKey, records)
    return result
  }

  create(username: string, schedule: ReminderInput & { startsAt: number | null }) {
    return this.ctx.blockConcurrencyWhile(() => this.#write(async () => {
      const [created] = await drizzle(this.env.DB).insert(reminderTable).values({
        ...schedule,
        id: crypto.randomUUID(),
        revision: crypto.randomUUID(),
        username,
      }).returning()
      if (!created) throw new Error('Reminder insert returned no row')
      return created
    }))
  }

  update(username: string, id: string, input: Record<string, unknown> | null) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const db = drizzle(this.env.DB)
      const identity = eq(reminderTable.id, id)
      const [existing] = await db.select().from(reminderTable).where(identity)
      if (!existing) return { status: 404 } as const
      const schedule = input && readSchedule({ ...existing, ...input }, Date.now(), existing)
      if (!schedule) return { status: 400 } as const
      const recipient = readRecipient(this.env, input?.recipient, input?.audience === 'self' ? username : existing.username)
      if (recipient === null) return { status: 400, error: invalidRecipient } as const
      return this.#write(async () => {
        const [updated] = await db.update(reminderTable).set({ ...schedule, username: recipient }).where(identity).returning()
        return updated ? { status: 200, updated } as const : { status: 404 } as const
      })
    })
  }

  remove(id: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const db = drizzle(this.env.DB)
      const identity = eq(reminderTable.id, id)
      const [existing] = await db.select({ id: reminderTable.id }).from(reminderTable).where(identity)
      if (!existing) return false
      await this.#write(() => db.delete(reminderTable).where(identity))
      return true
    })
  }

  due(minute: number) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.#lastTick !== undefined && minute <= this.#lastTick) return []
      const cached = await this.ctx.storage.get<ScheduledReminder[]>(cacheKey)
      // Existing D1 data can still run before the first edit creates a snapshot.
      const records = cached ?? (this.#fallback ??= await drizzle(this.env.DB).select().from(reminderTable))
      const due = records.filter((rule) => rule.startsAt !== null && rule.startsAt <= minute &&
        nextReminderAt(rule, minute - 1) === minute)
      this.#lastTick = minute
      return due
    })
  }
}

reminders.get('/', async (c) => {
  const records = await drizzle(c.env.DB).select().from(reminderTable)
    .orderBy(asc(reminderTable.startsAt), asc(reminderTable.id))
  const now = Date.now()
  return c.json(records.map((record) => toReminder(record, c.get('session').username, now)))
})

reminders.get('/recipients', (c) => c.json({ accounts: recipientAccounts(c.env), current: c.get('session').username }))

reminders.get('/:id', async (c) => {
  const [record] = await drizzle(c.env.DB).select().from(reminderTable)
    .where(eq(reminderTable.id, c.req.param('id')))
  return record ? c.json(toReminder(record, c.get('session').username, Date.now())) : c.json({ error: missingReminder }, 404)
})

reminders.post('/', async (c) => {
  const input = await jsonObject(c)
  const schedule = readSchedule(input, Date.now())
  if (!schedule) return c.json({ error: invalidSchedule }, 400)
  const username = c.get('session').username
  const recipient = readRecipient(c.env, input?.recipient, username)
  if (recipient === null) return c.json({ error: invalidRecipient }, 400)
  const created = await scheduleCache(c.env).create(recipient, schedule)
  return c.json(toReminder(created, username, Date.now()), 201, { Location: '/api/reminders/' + created.id })
})

reminders.patch('/:id', async (c) => {
  const username = c.get('session').username
  const result = await scheduleCache(c.env).update(username, c.req.param('id'), await jsonObject(c))
  if (result.status === 200) return c.json(toReminder(result.updated, username, Date.now()))
  if (result.status === 400) return c.json({ error: result.error ?? invalidSchedule }, 400)
  return c.json({ error: missingReminder }, 404)
})

reminders.delete('/:id', async (c) => {
  const deleted = await scheduleCache(c.env).remove(c.req.param('id'))
  return deleted ? c.body(null, 204) : c.json({ error: missingReminder }, 404)
})

export async function sendDueReminders(env: WorkerEnv['Bindings'], scheduledTime: number) {
  const vapid = vapidKeys(env)
  if (!vapid) return
  const minute = Math.floor(scheduledTime / minuteMs) * minuteMs
  const ttl = Math.min(deliveryWindow, minute + deliveryWindow - Date.now()) / 1000
  if (ttl < 1) return
  const due = await scheduleCache(env).due(minute)
  const db = drizzle(env.DB)
  for (const reminder of due) {
    const recipients = reminder.audience === 'family'
      ? recipientAccounts(env)
      : [reminder.username]
    const subscriptions = await db.select().from(pushSubscriptionTable)
      .where(inArray(pushSubscriptionTable.username, recipients))
    await Promise.all(subscriptions.map((subscription) =>
      deliverPush(subscription, vapid, reminder.message, reminder.id + '-' + minute, Math.floor(ttl))))
  }
}
