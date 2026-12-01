import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { generateRequestDetails, type RequestOptions } from 'web-push'
import { pushSubscriptionId } from '../shared/reminders.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { pushSubscriptionTable } from './schema.ts'

const subscriptions = pushSubscriptionTable
export const pushSubscriptions = new Hono<WorkerEnv>()
type Subscription = typeof subscriptions.$inferSelect
type VapidKeys = NonNullable<RequestOptions['vapidDetails']>

export function vapidKeys(env: WorkerEnv['Bindings']): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null
  return {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
    subject: env.VAPID_SUBJECT || 'https://otter.qqboxy.com',
  }
}

export function readPushSubscription(body: Record<string, unknown> | null) {
  if (typeof body?.endpoint !== 'string' || body.endpoint.length > 2048) return null
  const url = URL.canParse(body.endpoint) ? new URL(body.endpoint) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return null
  const host = url.hostname
  // The browser supplies the endpoint. Only send to supported browser push services.
  const supported = host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' ||
    host === 'web.push.apple.com' || host.endsWith('.web.push.apple.com') ||
    host.endsWith('.notify.windows.com')
  if (!supported || url.pathname === '/') return null
  const keys = body.keys
  if (!keys || typeof keys !== 'object' || !('p256dh' in keys) || !('auth' in keys) ||
    typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' ||
    !/^B[A-Za-z0-9_-]{86}$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(keys.auth)) return null
  return { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth }
}

export async function deliverPush(
  subscription: Subscription,
  vapid: VapidKeys,
  message: string,
  tag: string,
  ttl: number,
) {
  const { endpoint, p256dh, auth } = subscription
  try {
    const { method, headers, body } = generateRequestDetails(
      { endpoint, keys: { p256dh, auth } },
      JSON.stringify({ message, tag }),
      { TTL: ttl, vapidDetails: vapid, contentEncoding: 'aes128gcm' },
    )
    const response = await fetch(endpoint, {
      method,
      headers,
      body: new Uint8Array(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    })
    await response.body?.cancel().catch(() => {})
    return { accepted: response.ok, status: response.status }
  } catch (error) {
    console.warn('Web Push request failed', { provider: new URL(endpoint).hostname, error: error instanceof Error ? error.name : 'UnknownError' })
    return { accepted: false, status: null }
  }
}

pushSubscriptions.get('/', async (c) => {
  const devices = await drizzle(c.env.DB).select({ id: subscriptions.id }).from(subscriptions)
    .where(eq(subscriptions.username, c.get('session').username))
  return c.json({ publicKey: vapidKeys(c.env)?.publicKey ?? null, devices: devices.map(({ id }) => id) })
})

pushSubscriptions.put('/:id', async (c) => {
  if (!vapidKeys(c.env)) return c.json({ error: '伺服器尚未設定推播。' }, 503)
  const input = readPushSubscription(await jsonObject(c))
  if (!input || await pushSubscriptionId(input.endpoint) !== c.req.param('id')) {
    return c.json({ error: '這個瀏覽器的推播訂閱無效或不支援。' }, 400)
  }
  const data = { ...input, username: c.get('session').username }
  const db = drizzle(c.env.DB)
  const id = c.req.param('id')
  const [created] = await db.insert(subscriptions).values({ id, ...data }).onConflictDoNothing().returning({ id: subscriptions.id })
  if (created) return c.json(created, 201, { Location: '/api/push-subscriptions/' + id })
  await db.update(subscriptions).set(data).where(eq(subscriptions.id, id))
  return c.body(null, 204)
})

pushSubscriptions.delete('/:id', async (c) => {
  await drizzle(c.env.DB).delete(subscriptions)
    .where(and(eq(subscriptions.id, c.req.param('id')), eq(subscriptions.username, c.get('session').username)))
  return c.body(null, 204)
})

pushSubscriptions.post('/:id/test-notifications', async (c) => {
  const vapid = vapidKeys(c.env)
  if (!vapid) return c.json({ error: '伺服器尚未設定推播。' }, 503)
  const db = drizzle(c.env.DB)
  const [device] = await db.select().from(subscriptions)
    .where(and(eq(subscriptions.id, c.req.param('id')), eq(subscriptions.username, c.get('session').username)))
  if (!device) return c.json({ error: '請先在這台裝置啟用推播。' }, 404)
  const result = await deliverPush(device, vapid, '這是一則海獺盒子的測試推播。', crypto.randomUUID(), 60)
  if (result.accepted) return c.body(null, 202)
  if (result.status === 404 || result.status === 410) {
    await db.delete(subscriptions).where(and(eq(subscriptions.id, device.id), eq(subscriptions.username, device.username),
      eq(subscriptions.p256dh, device.p256dh), eq(subscriptions.auth, device.auth)))
  }
  const error = result.status === null ? 'Worker 無法送出推播請求。' : `推播服務拒收測試推播（HTTP ${result.status}）。`
  return c.json({ error }, 502)
})
