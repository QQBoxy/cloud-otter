import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { legacyLedgerPath, pages, transactionPage } from '../shared/pages.ts'
import { requireSession } from './access.ts'
import { announcements } from './announcements.ts'
import { devices } from './devices.ts'
import { fanBroker } from './fan-broker.ts'
import { googleHome } from './google-home.ts'
import { googleOAuth } from './google-oauth.ts'
import type { WorkerEnv } from './http.ts'
import { nightLightBroker } from './night-light-broker.ts'
import { pushSubscriptions } from './push.ts'
import { reminders, sendDueReminders } from './reminders.ts'
import { sessions } from './sessions.ts'
import { transactions } from './transactions.ts'

const app = new Hono<WorkerEnv>()

function asset(c: Context<WorkerEnv>, path: string) {
  return c.env.ASSETS.fetch(new Request(new URL(path, c.req.url), c.req.raw))
}

app.use('*', async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
})

app.use('*', requireSession)

app.use('/api/*', bodyLimit({
  maxSize: 8192,
  onError: (c) => c.json({ error: '請求內容過大。' }, 413),
}))

app.use('/oauth/token', bodyLimit({ maxSize: 8192 }))
app.use('/fulfillment', bodyLimit({ maxSize: 32768 }))
app.route('/', devices)
app.route('/', googleOAuth)
app.route('/', googleHome)

app.get('/login', (c) => {
  c.header('Referrer-Policy', 'no-referrer')
  return asset(c, '/login.html')
})
app.get('/login-assets/:file', (c) => c.env.ASSETS.fetch(c.req.raw))
app.get('/api/health', (c) => c.json({ ok: true }))

app.route('/api/sessions', sessions)
app.route('/api/announcements', announcements)
app.route('/api/transactions', transactions)
app.route('/api/reminders', reminders)
app.route('/api/push-subscriptions', pushSubscriptions)

app.get(legacyLedgerPath, (c) => c.redirect(transactionPage.path + new URL(c.req.url).search, 308))
for (const { path } of pages) {
  app.get(path, (c) => asset(c, '/index.html'))
}
app.get('*', (c) => c.req.path.startsWith('/api/')
  ? c.json({ error: '找不到這個 API。' }, 404)
  : c.env.ASSETS.fetch(c.req.raw))

app.onError((_error, c) => c.json({ error: '服務暫時無法使用，請稍後再試。' }, 500))

export { ReminderSchedule } from './reminders.ts'
export { VacuumPublisher } from './vacuum-broker.ts'
export { FanBroker } from './fan-broker.ts'
export { NightLightBroker } from './night-light-broker.ts'

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(fanBroker(env).start())
    ctx.waitUntil(nightLightBroker(env).start())
    await sendDueReminders(env, controller.scheduledTime)
  },
} satisfies ExportedHandler<WorkerEnv['Bindings']>
