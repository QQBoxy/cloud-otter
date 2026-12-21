import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createECDH, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'
import { unstable_startWorker } from 'wrangler'
import { fan as fanDevice } from '../shared/fan.ts'
import type { TransactionPage, YearSummary } from '../shared/ledger.ts'
import { nightLight } from '../shared/night-light.ts'
import { familyMenuPage } from '../shared/pages.ts'
import { pushSubscriptionId, type Reminder } from '../shared/reminders.ts'
import '../scripts/dev-env.ts'
import { MAX_ANNOUNCEMENTS } from '../worker/announcement-input.ts'
import { nightLightTopics } from '../worker/night-light-topics.ts'
import { hashPassword } from '../worker/password.ts'

const run = promisify(execFile)
const wrangler = 'node_modules/wrangler/bin/wrangler.js'
const environment = {
  ...process.env,
  WRANGLER_SEND_METRICS: 'false',
  CI: 'true',
}
const testPassword = 'test-only announcement password'
const sessionKey = 'ab'.repeat(32)
const googleSecret = randomBytes(32).toString('hex')
const brokerToken = randomBytes(32).toString('hex')
const lightTopics = [
  { ...nightLightTopics.power, query: 'getPower', report: 'powerState' },
  { ...nightLightTopics.brightness, query: 'getBrightness', report: 'brightnessState' },
] as const
const testPushEndpoint = 'https://fcm.googleapis.com/fcm/send/test-device'

test('The transaction migration preserves old rows, price precision and issued IDs', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(await readFile('migrations/0003_transactions.sql', 'utf8'))
    db.exec(`
      INSERT INTO transactions (id, item, amount_cents, occurred_at, taipei_month, legacy_id, deleted) VALUES
        (2, ' 超市 ', 6000, '2026-10-01T01:15:30.000Z', '2026-10', 'lineboxy:42', 0),
        (3, '零食', 1250, '2026-11-01T02:30:00.000Z', '2026-11', NULL, 0),
        (4, '已刪除', 1, '', '', 'lineboxy:43', 1),
        (8, '已移除', 5000, '2026-11-02T02:30:00.000Z', '2026-11', NULL, 0);
      DELETE FROM transactions WHERE id = 8;
    `)
    db.exec(await readFile('migrations/0004_transaction_name_and_price.sql', 'utf8'))
    db.prepare('INSERT INTO transactions (name, price, occurred_at, taipei_month) VALUES (?, ?, ?, ?)')
      .run('新交易', 60, '2026-11-03T02:30:00.000Z', '2026-11')
    assert.deepEqual(db.prepare('SELECT * FROM transactions ORDER BY id').all().map((row) => ({ ...row })), [
      { id: 2, name: ' 超市 ', price: 60, occurred_at: '2026-10-01T01:15:30.000Z', taipei_month: '2026-10', deleted: 0 },
      { id: 3, name: '零食', price: 12.5, occurred_at: '2026-11-01T02:30:00.000Z', taipei_month: '2026-11', deleted: 0 },
      { id: 4, name: '已刪除', price: 0.01, occurred_at: '', taipei_month: '', deleted: 1 },
      { id: 9, name: '新交易', price: 60, occurred_at: '2026-11-03T02:30:00.000Z', taipei_month: '2026-11', deleted: 0 },
    ])
  } finally {
    db.close()
  }
})

test('Worker protects assets and two administrators share announcements and expenses', { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-otter-test-'))
  const envFile = join(directory, 'test.env')
  const state = join(directory, 'state')
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined = undefined
  t.after(async () => {
    try {
      await worker?.dispose()
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  const [firstHash, secondHash] = await Promise.all([hashPassword(testPassword), hashPassword(testPassword)])
  const vapid = createECDH('prime256v1')
  vapid.generateKeys()
  await writeFile(envFile, [
    'ADMIN_1_USERNAME=test-one',
    'ADMIN_1_PASSWORD_HASH=' + firstHash,
    'ADMIN_2_USERNAME=test-two',
    'ADMIN_2_PASSWORD_HASH=' + secondHash,
    'SESSION_KEY=' + sessionKey,
    'GOOGLE_HOME_PROJECT_ID=otter-test',
    'GOOGLE_HOME_CLIENT_ID=otter-client',
    'GOOGLE_HOME_CLIENT_SECRET=' + googleSecret,
    'BROKER_URL=wss://broker-test.invalid/v1/ws',
    'BROKER_TOKEN=' + brokerToken,
    'VAPID_PUBLIC_KEY=' + vapid.getPublicKey().toString('base64url'),
    'VAPID_PRIVATE_KEY=' + vapid.getPrivateKey().toString('base64url'),
  ].join('\n'), { mode: 0o600 })

  const wranglerOptions = { env: { ...environment, WRANGLER_LOG_PATH: join(directory, 'wrangler.log') } }
  await run(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state], wranglerOptions)
  const expiredToken = '00'.repeat(32)
  const expiredHash = createHmac('sha256', Buffer.from(sessionKey, 'hex')).update(expiredToken).digest('hex')
  const activeToken = '11'.repeat(32)
  const activeHash = createHmac('sha256', Buffer.from(sessionKey, 'hex')).update(activeToken).digest('hex')
  const initialExpiry = Date.now() + 60_000
  await run(process.execPath, [wrangler, 'd1', 'execute', 'DB', '--local', '--persist-to', state, '--command',
    `INSERT INTO sessions VALUES ('${expiredHash}', 'test-one', 1), ('${activeHash}', 'test-two', ${initialExpiry});
     INSERT INTO reminders (id, username, revision, message, frequency, date, time, days, next_at)
     VALUES ('past-reminder', 'test-one', 'seed', '過期提醒', 'once', '2020-01-01', '12:00', '[]', 1577851200000);`,
  ], wranglerOptions)

  const entrypoint = join(directory, 'worker.ts')
  await writeFile(entrypoint, `
    export { ReminderSchedule } from ${JSON.stringify(resolve('worker/index.ts'))}
    import worker, { FanBroker as Fan, NightLightBroker as NightLight, VacuumPublisher as Publisher } from ${JSON.stringify(resolve('worker/index.ts'))}
    const lightTopics = ${JSON.stringify(lightTopics)}
    const light = { power: [0, 255], frames: [], reports: true, reject: false, deliveryId: 0 }
    let lightSocket
    const sendLight = (frame) => lightSocket.send(JSON.stringify(frame))
    const reportLight = (index, snapshot) => {
      const { output, report } = lightTopics[index]
      sendLight({
        type: 'message', topic: output, deliveryId: ++light.deliveryId,
        payload: { value: light.power[index], ...(snapshot && { type: report }) },
      })
    }
    export class NightLightBroker extends NightLight {
      async fixtures(mode) {
        if (mode === 'start') await this.start()
        if (mode === 'silent') light.reports = false
        if (mode === 'reporting') light.reports = true
        if (mode === 'snapshot') reportLight(0, true)
        if (mode === 'reject') light.reject = true
        if (mode === 'accept') light.reject = false
        if (mode === 'close') lightSocket.close(1000)
        return light.frames
      }
    }
    const pushCounts = { first: 0, second: 0 }
    const broker = { mode: 'published', handshakes: [], frames: [], logs: [] }
    const fanBroker = { frames: [], reports: true, reject: false, logs: [] }
    let fanSocket
    let fanDeliveryId = 0
    const fanInTopic = 'duckfan/power/inTopic'
    const fanOutTopic = 'duckfan/power/outTopic'
    const fanPublished = (socket) => socket.send(JSON.stringify({ type: 'published', topic: fanInTopic }))
    const fanSubscribed = (socket, topic) => socket.send(JSON.stringify({ type: 'subscribed', topic }))
    const fanReport = (payload, topic = fanOutTopic, deliveryId = ++fanDeliveryId) => fanSocket.send(JSON.stringify({
      type: 'message', topic, payload, deliveryId,
    }))
    const info = console.info.bind(console)
    console.info = (entry, ...rest) => {
      if (entry?.event === 'vacuum_control') broker.logs.push(entry)
      if (entry?.event === 'fan_broker') fanBroker.logs.push(entry)
      info(entry, ...rest)
    }
    export class VacuumPublisher extends Publisher {
      fixtures(mode) {
        if (mode) broker.mode = mode
        return broker
      }
    }
    export class FanBroker extends Fan {
      async fixtures(mode) {
        if (mode === 'logs') return fanBroker.logs
        if (mode === 'start') await this.start()
        if (mode === 'silent') fanBroker.reports = false
        if (mode === 'reporting') fanBroker.reports = true
        if (mode === 'reject') fanBroker.reject = true
        if (mode === 'query-published') fanPublished(fanSocket)
        if (mode === 'duplicate-subscription') fanSubscribed(fanSocket, fanOutTopic)
        if (mode === 'invalid') fanReport({ type: 'powerState', value: '1' })
        if (mode === 'wrong-topic') fanReport({ type: 'powerState', value: 1 }, 'other/power/outTopic')
        if (mode === 'invalid-delivery') {
          for (const id of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
            fanReport({ type: 'powerState', value: 1 }, fanOutTopic, id)
          }
        }
        if (mode === 'state-on') fanReport({ type: 'powerState', value: 1 })
        if (mode === 'state-off') fanReport({ type: 'powerState', value: 0 })
        if (mode === 'manual-off') fanReport({ value: 0 })
        if (mode === 'close') fanSocket.close(1000)
        return fanBroker.frames
      }
    }
    const fetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      if (headers.get('upgrade') === 'websocket') {
        const authenticated = url === 'https://broker-test.invalid/v1/ws' &&
          headers.get('authorization') === 'Bearer ' + ${JSON.stringify(brokerToken)}
        const clientId = headers.get('x-client-id')
        if (authenticated && clientId === 'cloud-otter-night-light') {
          if (light.reject) return new Response(null, { status: 401 })
          const [client, server] = Object.values(new WebSocketPair())
          lightSocket = server
          server.accept()
          server.addEventListener('message', ({ data }) => {
            const frame = JSON.parse(data)
            light.frames.push(frame)
            if (frame.type === 'subscribe' && lightTopics.some(({ output }) => output === frame.topic)) {
              sendLight({ type: 'subscribed', topic: frame.topic })
            }
            const index = lightTopics.findIndex(({ input }) => input === frame.topic)
            if (index < 0) return
            sendLight({ type: 'published', topic: frame.topic })
            if (frame.payload.type === lightTopics[index].query) {
              reportLight(index, true)
            } else {
              light.power[index] = frame.payload.value
              if (light.reports || index === 1) reportLight(index, false)
            }
          })
          sendLight({ type: 'ready' })
          return new Response(null, { status: 101, webSocket: client })
        }
        if (authenticated && clientId === 'cloud-otter-fan') {
          if (fanBroker.reject) return new Response(null, { status: 503 })
          const [client, server] = Object.values(new WebSocketPair())
          fanSocket = server
          server.accept()
          server.addEventListener('message', ({ data }) => {
            const frame = JSON.parse(data)
            fanBroker.frames.push(frame)
            if (frame.type === 'subscribe') {
              fanSubscribed(server, frame.topic)
              fanSubscribed(server, frame.topic)
            }
            if (frame.topic === fanInTopic && frame.payload.type !== 'getPower') {
              fanPublished(server)
              if (fanBroker.reports) fanReport({ value: frame.payload.value })
            }
          })
          server.send(JSON.stringify({ type: 'ready' }))
          return new Response(null, { status: 101, webSocket: client })
        }
        const valid = authenticated && clientId === 'cloud-otter'
        const mode = broker.mode
        broker.handshakes.push({ valid, mode })
        if (!valid || mode === 'reject') return new Response(null, { status: 401 })
        const [client, server] = Object.values(new WebSocketPair())
        server.accept()
        server.addEventListener('message', ({ data }) => {
          const frame = JSON.parse(data)
          broker.frames.push(frame)
          if (mode === 'published') server.send(JSON.stringify({ type: 'published', topic: frame.topic }))
          if (mode === 'silent') server.send(JSON.stringify({ type: 'published', topic: 'other/topic' }))
        })
        server.send(JSON.stringify({ type: 'ready' }))
        return new Response(null, { status: 101, webSocket: client })
      }
      const recipient = url === ${JSON.stringify(testPushEndpoint)} ? 'first'
        : url === ${JSON.stringify(testPushEndpoint + '-second')} ? 'second' : null
      if (!recipient) return fetch(url, init)
      const valid = init.method === 'POST' && init.redirect === 'manual' && init.body.byteLength > 16 &&
        headers.get('content-encoding') === 'aes128gcm' && headers.get('authorization')?.startsWith('vapid t=')
      if (valid) pushCounts[recipient]++
      return new Response(null, { status: valid ? 201 : 400 })
    }
    export default {
      ...worker,
      async fetch(request, env, ctx) {
        const path = new URL(request.url).pathname
        const fixtures = {
          '/__test/google/expire-codes': 'UPDATE google_links SET code_expires_at = 0',
          '/__test/google/expire-access': 'UPDATE google_access_tokens SET expires_at = 0',
        }
        if (request.method === 'POST' && Object.hasOwn(fixtures, path)) {
          await env.DB.prepare(fixtures[path]).run()
          return new Response(null, { status: 204 })
        }
        if (path === '/__test/vacuum/broker') {
          const mode = new URL(request.url).searchParams.get('mode')
          return Response.json(await env.VACUUM_PUBLISHER.getByName('cloud-otter').fixtures(mode))
        }
        if (path === '/__test/night-light/broker') {
          const mode = new URL(request.url).searchParams.get('mode')
          return Response.json(await env.NIGHT_LIGHT_BROKER.getByName('night-light').fixtures(mode))
        }
        if (path === '/__test/fan/broker') {
          const mode = new URL(request.url).searchParams.get('mode')
          return Response.json(await env.FAN_BROKER.getByName('cloud-otter-fan').fixtures(mode))
        }
        if (new URL(request.url).pathname === '/__test/push-counts') return Response.json(pushCounts)
        return worker.fetch(request, env, ctx)
      },
    }
  `)
  worker = await unstable_startWorker({
    config: 'wrangler.jsonc',
    entrypoint,
    envFiles: [envFile],
    dev: {
      remote: false,
      server: { hostname: '127.0.0.1', port: 0 },
      inspector: { port: 0 },
      persist: state,
      logLevel: 'warn',
    },
  })
  const origin = (await worker.url).origin

  const request = (path: string, method = 'GET', cookie?: string, body?: object, source = origin) =>
    fetch(origin + path, {
      method,
      redirect: 'manual',
      headers: {
        Origin: source,
        ...(cookie && { Cookie: cookie }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    })

  const login = (username: string, password = testPassword) =>
    request('/api/sessions', 'POST', undefined, { username, password })
  const status = async (path: string, expected: number, cookie?: string) => {
    const response = await request(path, 'GET', cookie)
    assert.equal(response.status, expected, path)
    return response
  }

  const home = await status('/', 302)
  assert.equal(home.headers.get('location'), '/login')
  assert.equal((await status('/announcements', 302)).headers.get('location'), '/login')
  assert.equal((await status('/menu', 302)).headers.get('location'), '/login')
  assert.equal((await status(familyMenuPage.path, 302)).headers.get('location'), '/login')
  assert.equal((await status('/ledger', 302)).headers.get('location'), '/login')
  assert.equal((await status('/transaction', 302)).headers.get('location'), '/login')
  assert.equal((await status('/transaction/total', 302)).headers.get('location'), '/login')
  const page = await status('/login', 200)
  const loginHtml = await page.text()
  assert.match(loginHtml, /<title>管理員登入 · 海獺盒子<\/title>/)
  assert.match(loginHtml, /rel="manifest" href="\/manifest\.webmanifest"/)
  const favicon = /rel="icon"[^>]+href="\/icons\/otter-32\.png"/
  assert.match(loginHtml, favicon)
  assert.equal((await status('/icons/otter-32.png', 200)).headers.get('content-type'), 'image/png')
  const manifest = await status('/manifest.webmanifest', 200)
  const { name, short_name, start_url, scope, icons } = await manifest.json() as {
    name: string; short_name: string; start_url: string; scope: string; icons: { src: string; sizes: string }[]
  }
  assert.equal(name, '海獺盒子')
  assert.equal(short_name, '海獺盒子')
  assert.equal(start_url, '/')
  assert.equal(scope, '/')
  assert.deepEqual(icons.map(({ sizes }) => sizes), ['192x192', '512x512'])
  for (const icon of icons) {
    assert.equal((await status(icon.src, 200)).headers.get('content-type'), 'image/png')
  }
  const serviceWorker = await status('/service-worker.js', 200)
  assert.match(serviceWorker.headers.get('content-type') ?? '', /javascript/i)
  assert.equal(serviceWorker.headers.get('cache-control'), 'no-store')
  await status('/icons/private.js', 401)
  const publicAsset = loginHtml.match(/src="(\/login-assets\/[^"]+)"/)?.[1]
  assert.ok(publicAsset)
  await status(publicAsset, 200)
  await status('/api/health', 200)
  await status('/api/announcements', 401)
  await status('/api/announcements?view=recent', 401)
  await status('/api/transactions', 401)
  await status('/api/transactions/summary', 401)
  await status('/api/transactions/years', 401)
  const explorer = await request('/cdn-cgi/local/explorer/api/d1/database')
  assert.ok([401, 404].includes(explorer.status), 'local D1 explorer must be inaccessible')
  await status('/index.html', 401)
  await status('/api/sessions/current', 401, '__Host-session=' + expiredToken)
  const renewal = '/api/sessions/current/renewals'
  assert.equal((await request(renewal, 'POST', '__Host-session=' + expiredToken)).status, 401)
  const activeCookie = '__Host-session=' + activeToken
  const getExpiry = async () => (await (await status('/api/sessions/current', 200, activeCookie)).json() as { expires_at: number }).expires_at
  assert.equal(await getExpiry(), initialExpiry)
  await status('/api/announcements', 200, activeCookie)
  assert.equal(await getExpiry(), initialExpiry, 'reading a resource must leave the session unchanged')
  const renewStarted = Date.now()
  const renewed = await request(renewal, 'POST', activeCookie)
  assert.equal(renewed.status, 204)
  assert.match(renewed.headers.get('set-cookie') ?? '', /Max-Age=604800\b/)
  assert.ok(await getExpiry() >= renewStarted + 604_800_000)
  assert.equal((await request('/api/sessions/current', 'DELETE', activeCookie)).status, 204)
  assert.equal((await request(renewal, 'POST', activeCookie)).status, 401)

  const privateAsset = (await readFile('dist/index.html', 'utf8')).match(/src="(\/assets\/[^"]+)"/)?.[1]
  assert.ok(privateAsset)
  await status(privateAsset, 401)
  assert.equal((await request(privateAsset, 'HEAD')).status, 401)
  await status('/login-assets/%2e%2e' + privateAsset, 401)

  assert.equal((await login('test-one', 'wrong password')).status, 401)
  const firstLogin = await login('test-one')
  const secondLogin = await login('test-two')
  assert.equal(firstLogin.status, 201)
  assert.equal(secondLogin.status, 201)
  assert.equal(firstLogin.headers.get('location'), '/api/sessions/current')
  for (let attempt = 0; attempt < 7; attempt++) {
    assert.equal((await login('test-one', 'wrong password')).status, 401)
  }
  const throttled = await login('test-one', 'wrong password')
  assert.equal(throttled.status, 429)
  assert.equal(throttled.headers.get('retry-after'), '60')
  const setCookie = firstLogin.headers.get('set-cookie')
  assert.ok(setCookie)
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /Secure/i)
  assert.match(setCookie, /SameSite=Lax/i)
  assert.match(setCookie, /Max-Age=604800\b/)
  const first = setCookie.split(';')[0]
  const second = secondLogin.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await status(privateAsset, 200, first)).headers.get('cache-control'), 'no-store')
  assert.match(await (await status('/', 200, first)).text(), favicon)
  assert.match(await (await status('/announcements', 200, second)).text(), favicon)
  assert.match(await (await status('/menu', 200, second)).text(), favicon)
  assert.match(await (await status(familyMenuPage.path, 200, second)).text(), favicon)
  assert.equal((await status('/ledger?month=2026-11', 308, second)).headers.get('location'), '/transaction?month=2026-11')
  assert.match(await (await status('/transaction', 200, second)).text(), favicon)
  assert.match(await (await status('/transaction/total', 200, second)).text(), favicon)
  assert.equal((await status('/api/sessions/current', 200, second).then((r) => r.json()) as { username: string }).username, 'test-two')

  await t.test('Google Home links devices, controls the light and fan, and publishes vacuum requests', async () => {
    const callback = 'https://oauth-redirect.googleusercontent.com/r/otter-test'
    const state = ' google+state&"<🙂\r\n'
    const authorize = '/oauth/authorize'
    const fields = new URLSearchParams({
      client_id: 'otter-client', response_type: 'code', redirect_uri: callback, state,
    })
    const consent = authorize + '?' + fields
    const invalid = (name: string, value: string) =>
      authorize + '?' + new URLSearchParams({ ...Object.fromEntries(fields), [name]: value })

    assert.equal((await status('/devices', 302)).headers.get('location'), '/login')
    await status('/devices', 200, first)
    const light = { id: 'night-light' }
    const lampState = (on: boolean | null, brightness: number | null = on === null ? null : 255, powerPending = false) => ({
      ...light, on, brightness, online: on !== null, powerPending, brightnessPending: false,
    })
    const lamp = async (on: boolean | null, brightness?: number) => {
      const response = await status('/api/devices', 200, first)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual((await response.json() as { light: object }).light, lampState(on, brightness))
    }
    const lightFrames = async (mode = '') => {
      const response = await request('/__test/night-light/broker?mode=' + mode)
      assert.equal(response.status, 200)
      return await response.json() as { type?: string; topic: string; payload?: object }[]
    }
    const eventually = async (check: () => Promise<void>) => {
      for (let attempt = 0; attempt < 39; attempt++) {
        try { return await check() } catch { await delay(25) }
      }
      await check()
    }
    await lamp(null)

    const loginRedirect = (await status(consent, 302)).headers.get('location')
    assert.ok(loginRedirect)
    const resume = new URL(loginRedirect, origin)
    assert.equal(resume.pathname, '/login')
    assert.equal(resume.searchParams.get('google_home'), fields.toString())
    await status(invalid('client_id', 'other'), 400)
    await status(invalid('redirect_uri', callback + '/another'), 400)
    await status(invalid('redirect_uri', 'https://example.invalid/return'), 400)
    await status(invalid('state', ''), 400)
    await status(consent + '&state=duplicate', 400)
    await status(invalid('response_type', 'token'), 400)
    const confirmation = await status(consent, 200, first)
    assert.equal(confirmation.headers.get('referrer-policy'), 'strict-origin')
    assert.match(await confirmation.text(), /同意連結/)
    assert.equal((await request(consent, 'POST')).status, 401)
    assert.equal((await request(consent, 'POST', first, undefined, 'https://example.invalid')).status, 403)
    const code = async (cookie = first) => {
      const response = await request(consent, 'POST', cookie)
      assert.equal(response.status, 303)
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
      const redirect = new URL(response.headers.get('location') ?? '')
      assert.equal(redirect.origin + redirect.pathname, callback)
      assert.equal(redirect.searchParams.get('state'), state)
      const value = redirect.searchParams.get('code')
      assert.ok(value)
      return value
    }
    const exchange = (values: Record<string, string>) => fetch(origin + '/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: 'otter-client', client_secret: googleSecret, ...values }),
    })
    const redeem = (codeValue: string, overrides: Record<string, string> = {}) =>
      exchange({ grant_type: 'authorization_code', code: codeValue, redirect_uri: callback, ...overrides })
    const refresh = (refreshToken: string) => exchange({ grant_type: 'refresh_token', refresh_token: refreshToken })
    const fixture = async (operation: string) => {
      assert.equal((await request('/__test/google/' + operation, 'POST')).status, 204)
    }
    const oldCode = await code()
    await fixture('expire-codes')
    assert.equal((await redeem(oldCode)).status, 400)
    const liveCode = await code()
    assert.equal((await redeem(liveCode, { client_secret: 'wrong-secret' })).status, 400)
    assert.equal((await redeem(liveCode, { client_id: 'wrong-client' })).status, 400)
    assert.equal((await redeem(liveCode, {
      redirect_uri: 'https://oauth-redirect-sandbox.googleusercontent.com/r/otter-test',
    })).status, 400)
    const exchanges = await Promise.all([redeem(liveCode), redeem(liveCode)])
    assert.deepEqual(exchanges.map((r) => r.status).sort(), [200, 400])
    const credentials = await exchanges.find((r) => r.ok)!.json() as {
      token_type: string; access_token: string; refresh_token: string; expires_in: number
    }
    assert.equal(credentials.token_type, 'Bearer')
    assert.equal(credentials.expires_in, 3600)
    assert.ok(credentials.access_token && credentials.refresh_token)

    const vacuum = { id: 'vacuum' }
    const fan = { id: 'fan' }
    const unknown = { id: '__proto__' }
    const fulfill = (intent: string, payload?: object, token: string | null = credentials.access_token, requestId = 'google-request') =>
      fetch(origin + '/fulfillment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
        body: JSON.stringify({ requestId, inputs: [{ intent: 'action.devices.' + intent, payload }] }),
      })
    assert.equal((await fulfill('SYNC', undefined, null)).status, 401)
    assert.equal((await fulfill('SYNC', undefined, '00'.repeat(32))).status, 401)
    const sync = await fulfill('SYNC')
    assert.equal(sync.status, 200)
    assert.deepEqual(await sync.json(), {
      requestId: 'google-request', payload: { agentUserId: 'cloud-otter-admin-1', devices: [{
        id: light.id, name: { name: '小夜燈' }, type: 'action.devices.types.LIGHT',
        traits: ['action.devices.traits.OnOff', 'action.devices.traits.Brightness'], willReportState: false,
      }, {
        id: vacuum.id, name: { name: '掃地機' }, type: 'action.devices.types.VACUUM',
        traits: ['action.devices.traits.StartStop', 'action.devices.traits.Dock'],
        attributes: { pausable: false }, willReportState: false,
      }, {
        id: fan.id, name: { name: '電風扇' }, type: 'action.devices.types.SWITCH',
        traits: ['action.devices.traits.OnOff'], willReportState: false,
      }] },
    })

    const onOff = (on: unknown) => ({ command: 'action.devices.commands.OnOff', params: { on } })
    const execute = (on: unknown) => fulfill('EXECUTE', { commands: [
      { devices: [light, unknown], execution: [onOff(on)] },
      { devices: [{ id: 'another-device' }], execution: [onOff(on)] },
    ] })
    const query = async (on: boolean, brightness = 100) => {
      const response = await fulfill('QUERY', { devices: [light, unknown] })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { requestId: 'google-request', payload: { devices: {
        [light.id]: { on, brightness, online: true, status: 'SUCCESS' },
        ['__proto__']: { online: false, status: 'ERROR', errorCode: 'deviceNotFound' },
      } } })
    }
    const missing = { online: false, status: 'ERROR', errorCode: 'deviceNotFound' }
    assert.deepEqual(await (await fulfill('QUERY', { devices: [light, { id: 'test-light' }] })).json(), {
      requestId: 'google-request', payload: { devices: {
        [light.id]: { online: false, status: 'OFFLINE' }, 'test-light': missing,
      } },
    })
    await lightFrames('start')
    await eventually(() => lamp(false))
    for (const { input, output, query } of lightTopics) {
      const frames = await lightFrames()
      assert.ok(frames.some((frame) => isDeepStrictEqual(frame, { type: 'subscribe', topic: output })))
      assert.ok(frames.some((frame) => isDeepStrictEqual(frame, { topic: input, payload: { type: query } })))
      assert.ok(frames.some((frame) => frame.type === 'ack' && frame.topic === output))
    }
    for (const on of [true, true, false]) {
      const response = await execute(on)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { requestId: 'google-request', payload: { commands: [
        { ids: [light.id], status: 'SUCCESS', states: { on, brightness: 100, online: true } },
        { ids: [unknown.id], status: 'ERROR', errorCode: 'deviceNotFound' },
        { ids: ['another-device'], status: 'ERROR', errorCode: 'deviceNotFound' },
      ] } })
      await query(on)
      await lamp(on)
    }
    const expectError = async (response: Response, errorCode: string) => {
      assert.equal(response.status, 200)
      const data = await response.json() as { payload: { commands: object[] } }
      assert.deepEqual(data.payload.commands[0], { ids: [light.id], status: 'ERROR', errorCode })
    }

    await status('/api/devices', 401)
    const vacuumState = async (lastButton: 'start' | 'dock' | null) => {
      const app = await status('/api/devices', 200, second)
      assert.equal(app.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await app.json(), { light: lampState(false), vacuum: { ...vacuum, lastButton }, fan: { ...fan, on: null } })
      const response = await fulfill('QUERY', { devices: [vacuum] })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { requestId: 'google-request', payload: { devices: {
        [vacuum.id]: { online: true, status: 'SUCCESS', isRunning: false, isDocked: false },
      } } })
    }
    const startCleaning = { command: 'action.devices.commands.StartStop', params: { start: true } }
    const returnToDock = { command: 'action.devices.commands.Dock' }
    const executeVacuum = (requestId: string, ...steps: object[]) => fulfill('EXECUTE', {
      commands: [{ devices: [vacuum], execution: steps }],
    }, credentials.access_token, requestId)
    const vacuumResult = async (requestId: string, response: Response, supported = true) => {
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { requestId, payload: { commands: [supported
        ? { ids: [vacuum.id], status: 'SUCCESS', states: { online: true, isRunning: false, isDocked: false } }
        : { ids: [vacuum.id], status: 'ERROR', errorCode: 'functionNotSupported' },
      ] } })
    }
    type BrokerSnapshot = {
      handshakes: { valid: boolean; mode: string }[]
      frames: object[]
      logs: { requestId: string; result: string; reason?: string }[]
    }
    const brokerSnapshot = async (mode?: string): Promise<BrokerSnapshot> => {
      const response = await request('/__test/vacuum/broker' + (mode ? '?mode=' + mode : ''))
      assert.equal(response.status, 200)
      return response.json()
    }
    const waitForBroker = async (requestId: string, result: string, reason?: string) => {
      const deadline = Date.now() + 8_000
      do {
        const broker = await brokerSnapshot()
        if (broker.logs.some((log) =>
          log.requestId === requestId && log.result === result && log.reason === reason)) return broker
        await delay(25)
      } while (Date.now() < deadline)
      assert.fail('Missing broker log for ' + requestId + ': ' + result)
    }
    const frame = (action: string) => ({ topic: 'vacuum/control/inTopic', payload: { action } })
    await vacuumState(null)
    const concurrentReplays = await Promise.all([
      executeVacuum('start-vacuum', startCleaning), executeVacuum('start-vacuum', startCleaning),
    ])
    for (const response of concurrentReplays) await vacuumResult('start-vacuum', response)
    await waitForBroker('start-vacuum', 'published')
    await vacuumState('start')
    await vacuumResult('conflicting-buttons', await executeVacuum('conflicting-buttons', returnToDock, startCleaning), false)
    await vacuumState('start')
    await vacuumResult('dock-vacuum', await executeVacuum('dock-vacuum', returnToDock))
    await vacuumState('dock')
    await vacuumResult('start-vacuum', await executeVacuum('start-vacuum', startCleaning))
    await vacuumState('dock')
    const stopCleaning = { ...startCleaning, params: { start: false } }
    await vacuumResult('stop-vacuum', await executeVacuum('stop-vacuum', stopCleaning))
    await vacuumState('start')
    await vacuumResult('dock-again', await executeVacuum('dock-again', returnToDock))
    await vacuumResult('stop-vacuum', await executeVacuum('stop-vacuum', stopCleaning))
    await vacuumState('dock')
    const published = await waitForBroker('dock-again', 'published')
    assert.deepEqual(published.frames, [frame('toggle'), frame('dock'), frame('toggle'), frame('dock')])
    assert.deepEqual(published.handshakes, Array.from({ length: 4 }, () => ({ valid: true, mode: 'published' })))

    await brokerSnapshot('reject')
    await vacuumResult('rejected-by-broker', await executeVacuum('rejected-by-broker', returnToDock))
    await waitForBroker('rejected-by-broker', 'unconfirmed', 'handshake_rejected')
    await brokerSnapshot('silent')
    await vacuumResult('missing-receipt', await executeVacuum('missing-receipt', stopCleaning))
    const attempted = await waitForBroker('missing-receipt', 'attempted')
    assert.ok(!attempted.logs.some((log) => log.requestId === 'missing-receipt' && log.result === 'unconfirmed'))
    await brokerSnapshot('published')
    await vacuumResult('queued-dock', await executeVacuum('queued-dock', returnToDock))
    assert.deepEqual((await brokerSnapshot()).frames, [...published.frames, frame('toggle')])
    const timedOut = await waitForBroker('missing-receipt', 'unconfirmed', 'timeout')
    assert.ok(!timedOut.logs.some((log) => log.requestId === 'missing-receipt' && log.result === 'published'))
    const queued = await waitForBroker('queued-dock', 'published')
    await vacuumResult('missing-receipt', await executeVacuum('missing-receipt', stopCleaning))
    await vacuumState('dock')
    assert.deepEqual(queued.frames, [...published.frames, frame('toggle'), frame('dock')])
    assert.deepEqual((await brokerSnapshot()).handshakes, [
      ...published.handshakes, { valid: true, mode: 'reject' }, { valid: true, mode: 'silent' },
      { valid: true, mode: 'published' },
    ])

    const fanFrames = async (mode = '') => {
      const response = await request('/__test/fan/broker?mode=' + mode)
      assert.equal(response.status, 200)
      return await response.json() as object[]
    }
    const queryFan = async () => {
      const response = await fulfill('QUERY', { devices: [fan] })
      assert.equal(response.status, 200)
      return (await response.json() as { payload: { devices: Record<string, object> } }).payload.devices[fan.id]
    }
    const executeFan = async (on: unknown) => {
      const response = await fulfill('EXECUTE', { commands: [{ devices: [fan], execution: [onOff(on)] }] })
      assert.equal(response.status, 200, await response.clone().text())
      return (await response.json() as { payload: { commands: object[] } }).payload.commands[0]
    }
    const fanState = (on: boolean) => ({ on, online: true, status: 'SUCCESS' })
    const inTopic = 'duckfan/power/inTopic'
    const outTopic = 'duckfan/power/outTopic'
    const subscribe = { type: 'subscribe', topic: outTopic }
    const getPower = { topic: inTopic, payload: { type: 'getPower' } }
    const setPower = (value: 0 | 1) => ({ topic: inTopic, payload: { value } })
    const ack = (deliveryId: number) => ({ type: 'ack', topic: outTopic, deliveryId })
    const offline = { online: false, status: 'OFFLINE' }
    const waitForFan = async (expected: object) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const state = await queryFan()
        if (isDeepStrictEqual(state, expected)) return
        await delay(25)
      }
      assert.deepEqual(await queryFan(), expected)
    }
    const waitForFanFrames = async (expected: object[]) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const frames = await fanFrames()
        if (frames.length >= expected.length) return assert.deepEqual(frames, expected)
        await delay(25)
      }
      assert.deepEqual(await fanFrames(), expected)
    }
    const initialFanFrames = [subscribe, getPower]
    const started = fanFrames('start')
    await waitForFanFrames(initialFanFrames)
    assert.deepEqual(await queryFan(), offline)
    await fanFrames('state-off')
    await waitForFan(fanState(false))
    await waitForFanFrames([...initialFanFrames, ack(1)])
    await fanFrames('query-published')
    await started
    const fanLogsResponse = await request('/__test/fan/broker?mode=logs')
    assert.equal(fanLogsResponse.status, 200)
    const fanLogs = await fanLogsResponse.json() as { connectionId: string }[]
    const connectionId = fanLogs[0]?.connectionId
    assert.ok(connectionId)
    const log = { event: 'fan_broker', connectionId }
    assert.deepEqual(fanLogs, [
      { ...log, stage: 'handshake', result: 'upgraded' },
      { ...log, stage: 'subscribe_sent', topic: outTopic },
      { ...log, stage: 'subscribed', topic: outTopic },
      { ...log, stage: 'get_power_sent', topic: inTopic },
      { ...log, stage: 'power_state_received', topic: outTopic, deliveryId: 1, value: 0 },
      { ...log, stage: 'power_state_stored', topic: outTopic, deliveryId: 1, value: 0 },
      { ...log, stage: 'get_power_published', topic: inTopic },
    ])
    await fanFrames('duplicate-subscription')
    assert.deepEqual(await executeFan('true'), { ids: [fan.id], status: 'ERROR', errorCode: 'functionNotSupported' })
    for (const on of [true, false]) {
      assert.deepEqual(await executeFan(on), { ids: [fan.id], status: 'SUCCESS', states: { on, online: true } })
      assert.deepEqual(await queryFan(), fanState(on))
    }
    const confirmedFanFrames = [...initialFanFrames, ack(1), setPower(1), ack(2), setPower(0), ack(3)]
    await waitForFanFrames(confirmedFanFrames)
    await fanFrames('invalid')
    await fanFrames('wrong-topic')
    await fanFrames('invalid-delivery')
    assert.deepEqual(await queryFan(), fanState(false))
    await fanFrames('silent')
    const pending = executeFan(true)
    const pendingFanFrames = [...confirmedFanFrames, ack(4), setPower(1)]
    await waitForFanFrames(pendingFanFrames)
    await fanFrames('state-on')
    await waitForFan(fanState(true))
    await waitForFanFrames([...pendingFanFrames, ack(6)])
    assert.deepEqual(await pending, { ids: [fan.id], status: 'PENDING' })
    const appDevices = await (await status('/api/devices', 200, second)).json() as { fan: object }
    assert.deepEqual(appDevices.fan, { ...fan, on: true })
    const eventsPath = '/api/devices/events'
    await status(eventsPath, 401)
    const openDeviceEvents = async (cookie: string) => {
      const connection = new AbortController()
      const response = await fetch(origin + eventsPath, {
        headers: { Cookie: cookie, Accept: 'text/event-stream' },
        signal: AbortSignal.any([connection.signal, AbortSignal.timeout(10_000)]),
      })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      return {
        close: () => connection.abort(),
        async next() {
          while (!buffer.includes('\n\n')) {
            const { done, value } = await reader.read()
            assert.equal(done, false, 'SSE closed before sending a device snapshot')
            buffer += decoder.decode(value, { stream: true })
          }
          const end = buffer.indexOf('\n\n')
          const event = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          assert.match(event, /^data: /)
          return JSON.parse(event.slice(6))
        },
      }
    }
    const snapshot = (on: boolean, lastButton: 'start' | 'dock', fanOn: boolean | null) => ({
      light: lampState(on), vacuum: { ...vacuum, lastButton }, fan: { ...fan, on: fanOn },
    })
    const setLight = (on: boolean) => request(nightLight.powerPath, 'PUT', second, { on })
    const setBrightness = (brightness: unknown) => request(nightLight.brightnessPath, 'PUT', second, { brightness })
    const brightnessAbsolute = (brightness: unknown) => ({
      command: 'action.devices.commands.BrightnessAbsolute', params: { brightness },
    })
    const executeLight = async (...execution: object[]) => {
      const response = await fulfill('EXECUTE', { commands: [{ devices: [light], execution }] })
      assert.equal(response.status, 200)
      return (await response.json() as { payload: { commands: object[] } }).payload.commands[0]
    }
    const lightResult = (on: boolean, brightness: number) => ({
      ids: [light.id], status: 'SUCCESS', states: { online: true, on, brightness },
    })
    assert.equal((await request(nightLight.powerPath, 'PUT', undefined, { on: true })).status, 401)
    assert.equal((await request(nightLight.brightnessPath, 'PUT', second, { brightness: 0 }, 'https://other.invalid')).status, 403)
    assert.equal((await request(nightLight.powerPath, 'PUT', second, { on: 1 })).status, 400)
    const beforeInvalid = await lightFrames()
    for (const value of [-1, 256, 1.5, '128']) assert.equal((await setBrightness(value)).status, 400)
    assert.deepEqual(await executeLight(onOff(true), brightnessAbsolute(101)), {
      ids: [light.id], status: 'ERROR', errorCode: 'valueOutOfRange',
    })
    assert.deepEqual(await lightFrames(), beforeInvalid)
    assert.ok(first)
    assert.ok(second)
    const lightEvents = await openDeviceEvents(first)
    const secondLightEvents = await openDeviceEvents(second)
    try {
      const bothSeeLight = async (expected: object) => {
        for (const stream of [lightEvents, secondLightEvents]) {
          let event = await stream.next()
          while (!isDeepStrictEqual(event.light, expected)) event = await stream.next()
        }
      }
      await bothSeeLight(lampState(false))
      assert.equal((await setBrightness(0)).status, 204)
      await bothSeeLight(lampState(false, 0))
      await query(false, 0)
      assert.deepEqual(await executeLight(onOff(true), brightnessAbsolute(0)), lightResult(true, 0))
      await bothSeeLight(lampState(true, 0))
      assert.deepEqual(await executeLight(onOff(false), brightnessAbsolute(50)), lightResult(false, 50))
      await bothSeeLight(lampState(false, 128))
      assert.equal((await setBrightness(255)).status, 204)
      await bothSeeLight(lampState(false))

      await lightFrames('silent')
      const pendingLight = setLight(true)
      await bothSeeLight(lampState(false, 255, true))
      // The brightness command can finish independently while the power command is pending.
      assert.equal((await setBrightness(128)).status, 204)
      await bothSeeLight(lampState(false, 128, true))
      await lightFrames('snapshot')
      await bothSeeLight(lampState(true, 128, true))
      assert.equal((await pendingLight).status, 504)
      await bothSeeLight(lampState(true, 128))

      await lightFrames('reject')
      await lightFrames('close')
      await bothSeeLight(lampState(null))
      assert.equal((await setLight(false)).status, 503)
      const beforeReconnect = (await lightFrames()).length
      await lightFrames('accept')
      await lightFrames('reporting')
      await lightFrames('start')
      await bothSeeLight(lampState(true, 128))
      const reconnectedFrames = (await lightFrames()).slice(beforeReconnect)
      for (const { input, output, query } of lightTopics) {
        assert.ok(reconnectedFrames.some((frame) => isDeepStrictEqual(frame, { type: 'subscribe', topic: output })))
        assert.ok(reconnectedFrames.some((frame) => isDeepStrictEqual(frame, { topic: input, payload: { type: query } })))
      }
      assert.deepEqual(await executeLight(onOff(false), brightnessAbsolute(100)), lightResult(false, 100))
      await bothSeeLight(lampState(false))
    } finally {
      lightEvents.close()
      secondLightEvents.close()
    }

    const events = await openDeviceEvents(second)
    try {
      assert.deepEqual(await events.next(), snapshot(false, 'dock', true))
      assert.equal((await execute(true)).status, 200)
      assert.deepEqual(await events.next(), snapshot(true, 'dock', true))
      await vacuumResult('stream-vacuum', await executeVacuum('stream-vacuum', startCleaning))
      assert.deepEqual(await events.next(), snapshot(true, 'start', true))
      await fanFrames('close')
      assert.deepEqual(await events.next(), snapshot(true, 'start', null))
    } finally {
      events.close()
    }

    const reconnecting = fanFrames('start')
    const reconnectFanFrames = [...pendingFanFrames, ack(6), subscribe, getPower]
    await waitForFanFrames(reconnectFanFrames)
    const queuedFanCommand = executeFan(false)
    await delay(50)
    assert.deepEqual(await fanFrames(), reconnectFanFrames)
    await fanFrames('query-published')
    await reconnecting
    await waitForFanFrames([...reconnectFanFrames, setPower(0)])
    await fanFrames('manual-off')
    assert.deepEqual(await queuedFanCommand, { ids: [fan.id], status: 'SUCCESS', states: { on: false, online: true } })
    await waitForFanFrames([...reconnectFanFrames, setPower(0), ack(7)])

    // State can change while no browser is listening. A new stream starts with the latest snapshot.
    assert.equal((await execute(false)).status, 200)
    const reconnected = await openDeviceEvents(second)
    try {
      assert.deepEqual(await reconnected.next(), snapshot(false, 'start', false))
      await fanFrames('state-on')
      assert.deepEqual(await reconnected.next(), snapshot(false, 'start', true))
    } finally {
      reconnected.close()
    }

    const powerPath = fanDevice.powerPath
    const setWebFanPower = (on: boolean) => request(powerPath, 'PUT', second, { on })
    const webEvents = await openDeviceEvents(second)
    try {
      assert.deepEqual(await webEvents.next(), snapshot(false, 'start', true))
      const beforeWebControl = await fanFrames()
      assert.equal((await request(powerPath, 'PUT', undefined, { on: false })).status, 401)
      assert.equal((await request(powerPath, 'PUT', second, { on: false }, 'https://other.invalid')).status, 403)
      assert.equal((await request(powerPath, 'PUT', second, { on: 'false' })).status, 400)
      assert.deepEqual(await fanFrames(), beforeWebControl)

      await fanFrames('reporting')
      for (const on of [false, true]) {
        const response = await setWebFanPower(on)
        assert.equal(response.status, 204, await response.text())
        assert.deepEqual(await webEvents.next(), snapshot(false, 'start', on))
        assert.deepEqual(await queryFan(), fanState(on))
      }

      await fanFrames('silent')
      assert.equal((await setWebFanPower(false)).status, 202)
      assert.deepEqual(await queryFan(), fanState(true))
      await fanFrames('manual-off')
      assert.deepEqual(await webEvents.next(), snapshot(false, 'start', false))

      await fanFrames('reject')
      await fanFrames('close')
      assert.deepEqual(await webEvents.next(), snapshot(false, 'start', null))
      assert.equal((await setWebFanPower(true)).status, 503)
    } finally {
      webEvents.close()
    }

    assert.equal((await fulfill('QUERY', { devices: [light, { id: 42 }] })).status, 400)
    await expectError(await execute('true'), 'functionNotSupported')
    await expectError(await fulfill('EXECUTE', { commands: [
      { devices: [light], execution: [onOff(true), { command: 'unknown', params: {} }] },
    ] }), 'functionNotSupported')
    await fixture('expire-access')
    assert.equal((await fulfill('SYNC')).status, 401)
    const renewed = await refresh(credentials.refresh_token)
    assert.equal(renewed.status, 200)
    const { access_token: fresh } = await renewed.json() as { access_token: string }
    assert.notEqual(fresh, credentials.access_token)
    assert.equal((await fulfill('SYNC', undefined, fresh)).status, 200)

    // Unlink one Google connection while another remains valid.
    const independent = await redeem(await code(second))
    assert.equal(independent.status, 200)
    const { access_token: other } = await independent.json() as { access_token: string }
    const disconnect = await fulfill('DISCONNECT', undefined, fresh)
    assert.equal(disconnect.status, 200)
    assert.deepEqual(await disconnect.json(), {})
    assert.equal((await fulfill('SYNC', undefined, fresh)).status, 401)
    assert.equal((await refresh(credentials.refresh_token)).status, 400)
    const otherSync = await fulfill('SYNC', undefined, other)
    assert.equal(otherSync.status, 200)
    const otherData = await otherSync.json() as { payload: { agentUserId: string; devices: { id: string }[] } }
    assert.equal(otherData.payload.agentUserId, 'cloud-otter-admin-2')
    assert.deepEqual(otherData.payload.devices.map(({ id }) => id), [light.id, vacuum.id, fan.id])
    const otherExecute = await fulfill('EXECUTE', { commands: [{ devices: [light], execution: [onOff(false)] }] }, other)
    assert.equal(otherExecute.status, 200)
    await lamp(false)
    await status('/api/sessions/current', 200, first)

    const vacuumCommands = '/api/devices/vacuum/commands'
    const beforeWebCommands = await brokerSnapshot()
    assert.equal((await request(vacuumCommands, 'POST', undefined, { button: 'start' })).status, 401)
    assert.equal((await request(vacuumCommands, 'POST', second, { button: 'start' }, 'https://example.org')).status, 403)
    assert.equal((await request(vacuumCommands, 'POST', second, { button: 'stop' })).status, 400)
    assert.deepEqual((await brokerSnapshot()).frames, beforeWebCommands.frames)

    const vacuumEvents = await openDeviceEvents(second)
    try {
      await vacuumEvents.next()
      assert.equal((await request(vacuumCommands, 'POST', second, { button: 'dock' })).status, 202)
      const deviceUpdate = await vacuumEvents.next()
      assert.deepEqual(deviceUpdate.vacuum, { ...vacuum, lastButton: 'dock' })
      assert.equal((await request(vacuumCommands, 'POST', second, { button: 'start' })).status, 202)
      assert.deepEqual((await vacuumEvents.next()).vacuum, { ...vacuum, lastButton: 'start' })
      assert.deepEqual((await brokerSnapshot()).frames, [...beforeWebCommands.frames, frame('dock'), frame('toggle')])
      await brokerSnapshot('reject')
      assert.equal((await request(vacuumCommands, 'POST', second, { button: 'dock' })).status, 503)
      assert.deepEqual((await brokerSnapshot()).frames, [...beforeWebCommands.frames, frame('dock'), frame('toggle')])
    } finally {
      vacuumEvents.close()
    }
  })

  await t.test('family members share reminder rules and push only to the selected recipients', async () => {
    const path = '/api/reminders'
    await status(path, 401)
    await status(path + '/recipients', 401)
    assert.deepEqual(await (await status(path + '/recipients', 200, first)).json(), {
      accounts: ['test-one', 'test-two'], current: 'test-one',
    })
    await status('/reminders', 200, first)
    const past = path + '/past-reminder'
    const updatedPast = await request(past, 'PATCH', second, {
      message: '過期提醒', audience: 'self', recipient: 'test-two', frequency: 'once', date: '2020-01-01', time: '12:00', days: [],
    })
    assert.equal(updatedPast.status, 200)
    assert.deepEqual(await updatedPast.json(), {
      id: 'past-reminder', message: '過期提醒', audience: 'self', recipient: 'test-two',
      frequency: 'once', date: '2020-01-01', time: '12:00', days: [], nextAt: null, isMine: true,
    })
    assert.equal((await request(past, 'PATCH', second, { time: '12:01' })).status, 400)
    assert.equal((await request(past, 'DELETE', second)).status, 204)
    const startingAt = Math.ceil(Date.now() / 60_000) * 60_000 + 120_000
    const taipei = new Date(startingAt + 8 * 3_600_000).toISOString()
    const once = { message: ' 倒垃圾 ', frequency: 'once', date: taipei.slice(0, 10), time: taipei.slice(11, 16) }
    const trigger = async (at: number) => {
      const query = new URLSearchParams({ cron: '* * * * *', time: String(at), format: 'json' })
      const response = await request('/cdn-cgi/local/scheduled?' + query)
      const body = await response.text()
      assert.equal(response.status, 200, body)
      assert.equal(JSON.parse(body).outcome, 'ok', body)
    }
    await trigger(startingAt - 60_000)
    assert.equal((await request(path, 'POST', first, { ...once, date: '2027-02-30' })).status, 400)
    assert.equal((await request(path, 'POST', first, { ...once, frequency: 'weekly', days: [] })).status, 400)
    assert.equal((await request(path, 'POST', first, { ...once, audience: 'unknown' })).status, 400)
    assert.equal((await request(path, 'POST', first, { ...once, recipient: 'unknown' })).status, 400)
    const create = async (input: object, owner = first) => {
      const response = await request(path, 'POST', owner, input)
      assert.equal(response.status, 201)
      return await response.json() as Reminder
    }
    const one = await create(once)
    assert.equal(one.message, '倒垃圾')
    assert.equal(one.audience, 'self')
    assert.equal(one.recipient, 'test-one')
    assert.equal(one.nextAt, startingAt)
    const member = path + '/' + one.id
    assert.deepEqual(await (await status(path, 200, second)).json(), [{ ...one, isMine: false }])
    const edited = await request(member, 'PATCH', second, { message: '記得倒垃圾' })
    assert.equal(edited.status, 200)
    assert.equal((await edited.json() as Reminder).isMine, false)

    const endpoint = testPushEndpoint
    const devicePath = '/api/push-subscriptions/' + await pushSubscriptionId(endpoint)
    const device = { endpoint, keys: { p256dh: vapid.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }
    assert.equal((await request(devicePath, 'PUT', first, { ...device, endpoint: 'https://localhost/test' })).status, 400)
    assert.equal((await request(devicePath, 'PUT', first, device)).status, 201)
    assert.equal((await request(devicePath, 'PUT', first, device)).status, 204)
    assert.equal((await request(devicePath + '/test-notifications', 'POST', second)).status, 404)
    assert.equal((await request(devicePath + '/test-notifications', 'POST', first)).status, 202)
    assert.deepEqual(await (await status('/api/push-subscriptions', 200, second)).json(), {
      publicKey: vapid.getPublicKey().toString('base64url'), devices: [],
    })
    const otherEndpoint = endpoint + '-second'
    const otherDevicePath = '/api/push-subscriptions/' + await pushSubscriptionId(otherEndpoint)
    assert.equal((await request(otherDevicePath, 'PUT', second, { ...device, endpoint: otherEndpoint })).status, 201)
    const counts = async () => (await request('/__test/push-counts')).json()

    await create({ ...once, frequency: 'daily' })
    const weekday = new Date(taipei).getUTCDay()
    await create({ ...once, frequency: 'weekly', days: [weekday] })
    const cancelled = await create({ ...once, recipient: 'test-two' })
    assert.equal(cancelled.recipient, 'test-two')
    assert.equal((await request(path + '/' + cancelled.id, 'DELETE', second)).status, 204)

    const tomorrow = new Date(startingAt + 8 * 3_600_000 + 86_400_000).toISOString().slice(0, 10)
    const rescheduled = await create({ ...once, date: tomorrow })
    assert.equal((await request(path + '/' + rescheduled.id, 'PATCH', second, { date: once.date, audience: 'family' })).status, 200)
    const reassigned = await create({ ...once, date: tomorrow, audience: 'family' })
    const changeRecipient = await request(path + '/' + reassigned.id, 'PATCH', first, { audience: 'self', recipient: 'test-two' })
    assert.equal(changeRecipient.status, 200)
    assert.equal((await changeRecipient.json() as Reminder).recipient, 'test-two')

    const reminders = async () => (await status(path, 200, first)).json()
    const rulesBeforeDispatch = await reminders()
    const startingCounts = await counts()
    assert.deepEqual(startingCounts, { first: 1, second: 0 })
    await trigger(startingAt - 60_000)
    assert.deepEqual(await counts(), startingCounts)
    await Promise.all([trigger(startingAt), trigger(startingAt)])
    assert.deepEqual(await counts(), { first: 5, second: 1 })
    await trigger(startingAt + 60_000)
    assert.deepEqual(await counts(), { first: 5, second: 1 })
    await trigger(startingAt + 86_400_000)
    assert.deepEqual(await counts(), { first: 6, second: 2 })
    await trigger(startingAt + 7 * 86_400_000)
    assert.deepEqual(await counts(), { first: 8, second: 2 })
    assert.deepEqual(await reminders(), rulesBeforeDispatch)
  })

  const collection = '/api/announcements'
  const add = (text: string) => request(collection, 'POST', first, { text })
  const items = () => status(collection, 200, second).then((r) => r.json()) as Promise<{ id: number; text: string }[]>
  const recent = () => status(collection + '?view=recent', 200, second).then((r) => r.json()) as ReturnType<typeof items>
  assert.deepEqual(await recent(), [])
  assert.equal((await request(collection, 'POST', first, { text: '跨站寫入' }, 'https://example.com')).status, 403)
  assert.equal((await add(' \n ')).status, 400)
  const announcementWithSql = "第一行\n'); DROP TABLE announcements; --"
  const created = await add(announcementWithSql)
  assert.equal(created.status, 201)
  const firstItem = created.headers.get('location')!
  assert.equal((await add('另一則公告')).status, 201)
  const initialItems = await items()
  assert.deepEqual(initialItems.map(({ text }) => text), ['另一則公告', announcementWithSql])
  const original = initialItems.map(({ id }) => id)
  const reversed = [...original].reverse()
  assert.equal((await request(firstItem, 'PATCH', second, { text: '修改後\n保留換行' })).status, 200)
  assert.equal((await status(firstItem, 200, first).then((r) => r.json()) as { text: string }).text, '修改後\n保留換行')
  assert.deepEqual((await recent()).map(({ id }) => id), original)
  assert.equal((await request(collection + '/order', 'PUT', first, { ids: reversed, previousIds: original })).status, 204)
  assert.deepEqual((await items()).map(({ id }) => id), reversed)
  assert.equal((await request(collection + '/order', 'PUT', second, { ids: original, previousIds: original })).status, 409)
  assert.equal((await request(firstItem, 'DELETE', second)).status, 204)
  await status(firstItem, 404, first)
  assert.equal((await items()).length, 1)

  assert.equal((await add('並行排序測試一')).status, 201)
  assert.equal((await add('並行排序測試二')).status, 201)
  const [a, b, c] = (await items()).map(({ id }) => id)
  const previousIds = [a, b, c]
  const orders = [[b, a, c], [a, c, b]]
  const reordered = await Promise.all(orders.map((ids, index) =>
    request(collection + '/order', 'PUT', index === 0 ? first : second, { ids, previousIds })))
  assert.deepEqual(reordered.map(({ status }) => status).sort(), [204, 409])
  const savedOrder = orders[reordered.findIndex(({ status }) => status === 204)]
  assert.deepEqual((await items()).map(({ id }) => id), savedOrder)
  assert.equal((await add('新公告放在最上方')).status, 201)
  const latest = await items()
  assert.equal(latest[0]?.text, '新公告放在最上方')
  assert.deepEqual(latest.slice(1).map(({ id }) => id), savedOrder)

  assert.equal((await add('首頁排序測試一')).status, 201)
  assert.equal((await add('首頁排序測試二')).status, 201)
  const beforeMove = (await items()).map(({ id }) => id)
  assert.equal(beforeMove.length, 6)
  const [firstId, secondId, ...rest] = beforeMove
  const afterMove = [secondId, firstId, ...rest]
  assert.equal((await request(collection + '/order', 'PUT', second, { ids: afterMove, previousIds: beforeMove })).status, 204)
  assert.deepEqual((await recent()).map(({ id }) => id), afterMove.slice(0, 5))

  for (let count = afterMove.length; count < MAX_ANNOUNCEMENTS - 1; count++) {
    assert.equal((await add('容量測試')).status, 201)
  }
  const added = await Promise.all([
    add('最後一個位置'),
    request(collection, 'POST', second, { text: '同時新增' }),
  ])
  assert.deepEqual(added.map(({ status }) => status).sort(), [201, 409])
  const allAnnouncements = await items()
  assert.equal(allAnnouncements.length, MAX_ANNOUNCEMENTS)
  assert.deepEqual(await recent(), allAnnouncements.slice(0, 5))

  const expenses = '/api/transactions'
  const newExpense = { name: '早餐', price: 45.67, occurredAt: '2026-12-31T15:59:59.999Z' }
  assert.equal((await request(expenses, 'POST', first, newExpense, 'https://example.com')).status, 403)
  assert.equal((await request(expenses, 'POST', first, { ...newExpense, occurredAt: '2027-02-30T00:00:00Z' })).status, 400)
  assert.equal((await request(expenses, 'POST', first, { ...newExpense, price: 0.001 })).status, 400)
  await status(expenses + '?month=2026-13', 400, second)
  const entry = await request(expenses, 'POST', first, newExpense)
  assert.equal(entry.status, 201)
  const expensePath = entry.headers.get('location')!
  const expensePage = async (month: string, pagination = '') =>
    (await status(expenses + '?month=' + month + pagination, 200, second)).json() as Promise<TransactionPage>
  const records = async (month: string) => (await expensePage(month)).data
  const totals = async (year: string) =>
    (await status(expenses + '/summary?year=' + year, 200, second)).json() as Promise<YearSummary>
  assert.deepEqual(await (await status(expensePath, 200, second)).json(), (await records('2026-12'))[0])
  assert.deepEqual((await totals('2026')).months[11], { month: '2026-12', count: 1, price: 45.67 })

  const oldExpense = { name: ' 超市 ', price: 123.45, occurredAt: '2027-01-01T00:00:00+08:00' }
  assert.equal((await request(expenses, 'POST', first, { ...oldExpense, legacyId: 'lineboxy:42' })).status, 400)
  const imported = await request(expenses, 'POST', first, oldExpense)
  assert.equal(imported.status, 201)
  const importedPath = imported.headers.get('location')!
  assert.deepEqual(await records('2027-01'), [{
    ...oldExpense, id: Number(importedPath.split('/').at(-1)), occurredAt: '2026-12-31T16:00:00.000Z',
  }])
  assert.deepEqual(await (await status(expenses + '/years', 200, second)).json(), ['2027', '2026'])
  assert.equal((await request(expensePath, 'PATCH', second, { occurredAt: '2026-12-31T16:00:00Z' })).status, 200)
  assert.equal((await totals('2026')).price, 0)
  const annual = await totals('2027')
  assert.equal(annual.price, 169.12)
  assert.equal(annual.count, 2)
  assert.equal(annual.months.length, 12)
  assert.equal((await request(importedPath, 'PATCH', second, { price: 1 })).status, 200)
  assert.equal((await totals('2027')).price, 46.67)
  assert.equal((await request(importedPath, 'DELETE', second)).status, 204)
  await status(importedPath, 404, first)
  assert.equal((await request(expensePath, 'DELETE', second)).status, 204)
  await status(expensePath, 404, first)
  assert.equal((await totals('2027')).count, 0)

  const pageMonth = '2027-02'
  const ids = []
  for (let index = 1; index <= 11; index++) {
    const added = await request(expenses, 'POST', first, {
      name: '分頁測試 ' + index, price: index, occurredAt: '2027-02-01T00:00:00+08:00',
    })
    assert.equal(added.status, 201)
    ids.unshift(Number(added.headers.get('location')?.split('/').at(-1)))
  }
  const firstPage = await expensePage(pageMonth)
  const lastPage = await expensePage(pageMonth, '&offset=10&limit=10')
  assert.deepEqual(firstPage.data.map(({ id }) => id), ids.slice(0, 10))
  assert.deepEqual(lastPage.data.map(({ id }) => id), ids.slice(10))
  assert.equal(firstPage.total, 11)
  assert.equal(lastPage.total, 11)
  assert.equal(firstPage.price, 66)
  assert.equal(lastPage.price, 66)
  assert.deepEqual((await expensePage(pageMonth, '&offset=1&limit=2')).data.map(({ id }) => id), ids.slice(1, 3))
  assert.deepEqual(await expensePage(pageMonth, '&offset=20'), { data: [], total: 11, price: 66 })
  await status(expenses + '?month=' + pageMonth + '&offset=-1', 400, first)
  await status(expenses + '?month=' + pageMonth + '&limit=101', 400, first)
  assert.equal((await request(expenses + '/' + ids.at(-1), 'DELETE', second)).status, 204)
  assert.deepEqual(await expensePage(pageMonth, '&offset=10'), { data: [], total: 10, price: 65 })

  assert.equal((await request('/api/sessions/current', 'DELETE', first)).status, 204)
  await status(collection, 401, first)
  await status(collection, 200, second)
})
