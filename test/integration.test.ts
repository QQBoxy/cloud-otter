import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { createECDH, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { unstable_startWorker } from 'wrangler'
import { fan as fanDevice } from '../shared/fan.ts'
import type { TransactionPage, YearSummary } from '../shared/ledger.ts'
import { nightLight } from '../shared/night-light.ts'
import { familyMenuPage } from '../shared/pages.ts'
import { pushSubscriptionId, type Reminder } from '../shared/reminders.ts'
import '../scripts/dev-env.ts'
import { MAX_ANNOUNCEMENTS } from '../worker/announcement-input.ts'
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
  { input: 'nightlight/switch/inTopic', output: 'nightlight/switch/outTopic', query: 'getPower', report: 'powerState' },
  { input: 'nightlight/brightness/inTopic', output: 'nightlight/brightness/outTopic', query: 'getBrightness', report: 'brightnessState' },
]
const fanTopics = [{ input: 'duckfan/power/inTopic', output: 'duckfan/power/outTopic', query: 'getPower', report: 'powerState' }]
const testPushEndpoint = 'https://fcm.googleapis.com/fcm/send/test-device'

type Frame = {
  type: string; topic?: string; deliveryId?: number
  payload?: { type?: string; value?: number; action?: string }
  light?: unknown; fan?: unknown
}

async function openSocket(url: URL, headers: Record<string, string>) {
  url.protocol = 'ws:'
  const NodeWebSocket = WebSocket as unknown as new (url: URL, options: { headers: Record<string, string> }) => WebSocket
  const socket = new NodeWebSocket(url, { headers })
  const frames: Frame[] = []
  socket.addEventListener('message', (event) => frames.push(JSON.parse(event.data) as Frame))
  await once(socket, 'open', { signal: AbortSignal.timeout(5_000) })
  return {
    socket,
    frames,
    send: (frame: object) => socket.send(JSON.stringify(frame)),
    async next(matches: (frame: Frame) => boolean) {
      const deadline = Date.now() + 6_000
      while (Date.now() < deadline) {
        const index = frames.findIndex(matches)
        if (index >= 0) return frames.splice(index, 1)[0]!
        await delay(15)
      }
      assert.fail('Expected WebSocket frame. Received: ' + JSON.stringify(frames))
    },
  }
}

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

test('Worker protects assets and two administrators share announcements and expenses', { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-otter-test-'))
  const envFile = join(directory, 'test.env')
  const state = join(directory, 'state')
  const registry = join(directory, 'registry')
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
    export { ReminderSchedule, FanBroker, NightLightBroker, VacuumPublisher } from ${JSON.stringify(resolve('worker/index.ts'))}
    import worker from ${JSON.stringify(resolve('worker/index.ts'))}
    const pushCounts = { first: 0, second: 0 }
    const fetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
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
        if (new URL(request.url).pathname === '/__test/push-counts') return Response.json(pushCounts)
        return worker.fetch(request, env, ctx)
      },
    }
  `)
  const brokerEnv = join(directory, 'broker.env')
  await writeFile(brokerEnv, 'BROKER_TOKEN=' + brokerToken, { mode: 0o600 })
  const topicBroker = await unstable_startWorker({
    config: resolve(process.env.OTTER_BROKER_DIR ?? '../otter-broker', 'wrangler.jsonc'),
    envFiles: [brokerEnv],
    dev: {
      remote: false, server: { hostname: '127.0.0.1', port: 0 }, inspector: { port: 0 },
      persist: false, logLevel: 'warn', registry,
    },
  })
  t.after(() => topicBroker.dispose())
  const brokerOrigin = await topicBroker.url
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
      registry,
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
    type Socket = Awaited<ReturnType<typeof openSocket>>
    const sockets: WebSocket[] = []
    t.after(() => sockets.forEach(socket => socket.close()))
    const joinBroker = async (id: string) => {
      const connection = await openSocket(new URL('/v1/ws', brokerOrigin), {
        Authorization: 'Bearer ' + brokerToken, 'X-Client-ID': id,
      })
      sockets.push(connection.socket)
      await connection.next(frame => frame.type === 'ready')
      return connection
    }
    const emulate = async (id: string, topics: typeof lightTopics, values: number[]) => {
      const connection = await joinBroker(id)
      const device = {
        ...connection,
        silentPower: false,
        report(index: number, value: number, snapshot = false) {
          values[index] = value
          const { output, report } = topics[index]!
          connection.send({ topic: output, payload: { value, ...(snapshot && { type: report }) } })
        },
      }
      connection.socket.addEventListener('message', (event) => {
        const frame = JSON.parse(event.data) as Frame
        if (frame.type !== 'message') return
        const index = topics.findIndex(topic => topic.input === frame.topic)
        if (index < 0) return
        if (frame.payload?.type === topics[index]!.query) device.report(index, values[index]!, true)
        if (typeof frame.payload?.value === 'number' && (index !== 0 || !device.silentPower)) {
          device.report(index, frame.payload.value)
        }
        connection.send({ type: 'ack', topic: frame.topic, deliveryId: frame.deliveryId })
      })
      for (const topic of topics) connection.send({ type: 'subscribe', topic: topic.input })
      for (const topic of topics) {
        await connection.next(frame => frame.type === 'message' && frame.topic === topic.input && frame.payload?.type === topic.query)
      }
      return device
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
    const lightValues = [0, 255]
    let lampDevice = await emulate('firmware-light', lightTopics, lightValues)
    await eventually(() => lamp(false))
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
    const vacuumDevice = await joinBroker('firmware-vacuum')
    const vacuumTopic = 'vacuum/control/inTopic'
    vacuumDevice.send({ type: 'subscribe', topic: vacuumTopic })
    await vacuumDevice.next(frame => frame.type === 'subscribed' && frame.topic === vacuumTopic)
    const nextVacuum = async (action: string) => {
      const frame = await vacuumDevice.next(frame => frame.type === 'message' && frame.topic === vacuumTopic)
      assert.deepEqual(frame.payload, { action })
      vacuumDevice.send({ type: 'ack', topic: vacuumTopic, deliveryId: frame.deliveryId })
    }
    await vacuumState(null)
    const concurrentReplays = await Promise.all([
      executeVacuum('start-vacuum', startCleaning), executeVacuum('start-vacuum', startCleaning),
    ])
    for (const response of concurrentReplays) await vacuumResult('start-vacuum', response)
    await nextVacuum('toggle')
    await vacuumState('start')
    await vacuumResult('conflicting-buttons', await executeVacuum('conflicting-buttons', returnToDock, startCleaning), false)
    await vacuumResult('dock-vacuum', await executeVacuum('dock-vacuum', returnToDock))
    await nextVacuum('dock')
    await vacuumResult('start-vacuum', await executeVacuum('start-vacuum', startCleaning))
    await vacuumState('dock')

    assert.ok(first && second)
    const eventsPath = '/api/devices/events'
    await status(eventsPath, 401)
    await status(eventsPath, 426, second)
    const wrongOrigin = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(origin + eventsPath, {
        headers: { Cookie: second, Origin: 'https://other.invalid', Connection: 'Upgrade', Upgrade: 'websocket' },
      }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      req.once('error', reject)
      req.end()
    })
    assert.equal(wrongOrigin, 403)
    const openDeviceEvents = async (cookie: string) => {
      const connection = await openSocket(new URL(eventsPath, origin), { Cookie: cookie, Origin: origin })
      sockets.push(connection.socket)
      return connection
    }
    const expectState = async (connection: Socket, predicate: (frame: Frame) => boolean) =>
      await connection.next(frame => frame.type === 'devices' && predicate(frame))
    const expectLight = async (connection: Socket, on: boolean | null, brightness = 255, powerPending = false) => {
      const state = lampState(on, on === null ? null : brightness, powerPending)
      const expected = (frame: Frame) => JSON.stringify(frame.light) === JSON.stringify({
        id: state.id, online: state.online, on: state.on, brightness: state.brightness,
        powerPending: state.powerPending, brightnessPending: state.brightnessPending,
      })
      await expectState(connection, expected)
    }
    const events = await openDeviceEvents(second)
    const otherEvents = await openDeviceEvents(first)
    await expectLight(events, false)
    await expectLight(otherEvents, false)
    const setLight = (on: boolean) => request(nightLight.powerPath, 'PUT', second, { on })
    const setBrightness = (brightness: unknown) => request(nightLight.brightnessPath, 'PUT', second, { brightness })
    const brightnessAbsolute = (brightness: unknown) => ({ command: 'action.devices.commands.BrightnessAbsolute', params: { brightness } })
    const executeLight = async (...execution: object[]) => {
      const response = await fulfill('EXECUTE', { commands: [{ devices: [light], execution }] })
      assert.equal(response.status, 200)
      return (await response.json() as { payload: { commands: object[] } }).payload.commands[0]
    }
    assert.equal((await request(nightLight.powerPath, 'PUT', undefined, { on: true })).status, 401)
    assert.equal((await request(nightLight.brightnessPath, 'PUT', second, { brightness: 0 }, 'https://other.invalid')).status, 403)
    assert.equal((await request(nightLight.powerPath, 'PUT', second, { on: 1 })).status, 400)
    for (const value of [-1, 256, 1.5, '128']) assert.equal((await setBrightness(value)).status, 400)

    assert.equal((await setBrightness(0)).status, 204)
    await expectLight(events, false, 0)
    await expectLight(otherEvents, false, 0)
    assert.deepEqual(await executeLight(onOff(true), brightnessAbsolute(50)), {
      ids: [light.id], status: 'SUCCESS', states: { online: true, on: true, brightness: 50 },
    })
    await expectLight(events, true, 128)
    await query(true, 50)
    assert.deepEqual(await executeLight(onOff(true), brightnessAbsolute(101)), {
      ids: [light.id], status: 'ERROR', errorCode: 'valueOutOfRange',
    })
    lampDevice.silentPower = true
    const pendingLight = setLight(false)
    await expectLight(events, true, 128, true)
    assert.equal((await setBrightness(255)).status, 204)
    await expectLight(events, true, 255, true)
    lampDevice.report(0, 0, true)
    await expectLight(events, false, 255, true)
    assert.equal((await pendingLight).status, 504)
    await expectLight(events, false)
    lampDevice.socket.close()
    await expectLight(events, null)
    assert.equal((await setLight(true)).status, 503)
    lampDevice = await emulate('firmware-light', lightTopics, lightValues)
    await expectLight(events, false)

    const fanValues = [0]
    let fanFirmware = await emulate('firmware-fan', fanTopics, fanValues)
    const expectFan = (connection: Socket, on: boolean | null) =>
      expectState(connection, frame => (frame.fan as { on: boolean | null })?.on === on)
    await expectFan(events, false)
    const powerPath = fanDevice.powerPath
    assert.equal((await request(powerPath, 'PUT', undefined, { on: true })).status, 401)
    assert.equal((await request(powerPath, 'PUT', second, { on: true }, 'https://other.invalid')).status, 403)
    assert.equal((await request(powerPath, 'PUT', second, { on: 'true' })).status, 400)
    assert.equal((await request(powerPath, 'PUT', second, { on: true })).status, 204)
    await expectFan(events, true)
    await expectFan(otherEvents, true)
    const googleFan = await fulfill('EXECUTE', { commands: [{ devices: [fan], execution: [onOff(false)] }] })
    assert.deepEqual((await googleFan.json() as { payload: object }).payload, {
      commands: [{ ids: [fan.id], status: 'SUCCESS', states: { on: false, online: true } }],
    })
    await expectFan(events, false)
    fanFirmware.silentPower = true
    assert.equal((await request(powerPath, 'PUT', second, { on: true })).status, 202)
    fanFirmware.report(0, 1)
    await expectFan(events, true)
    fanFirmware.socket.close()
    await expectFan(events, null)
    assert.equal((await request(powerPath, 'PUT', second, { on: false })).status, 503)
    fanFirmware = await emulate('firmware-fan', fanTopics, fanValues)
    await expectFan(events, true)

    await vacuumResult('stream-vacuum', await executeVacuum('stream-vacuum', startCleaning))
    await nextVacuum('toggle')
    await events.next(frame => frame.type === 'vacuum')
    await otherEvents.next(frame => frame.type === 'vacuum')
    assert.deepEqual(await (await status('/api/devices/vacuum', 200, second)).json(), { ...vacuum, lastButton: 'start' })
    await vacuumResult('stream-dock', await executeVacuum('stream-dock', returnToDock))
    await nextVacuum('dock')
    await events.next(frame => frame.type === 'vacuum')

    const reconnect = await openDeviceEvents(second)
    await expectFan(reconnect, true)
    // Browsers cannot publish messages to the public device topics.
    const readOnlyClose = once(reconnect.socket, 'close', { signal: AbortSignal.timeout(5_000) })
    reconnect.send({ topic: vacuumTopic, payload: { action: 'toggle' } })
    assert.equal((await readOnlyClose)[0].code, 1008)
    assert.deepEqual(vacuumDevice.frames.filter(frame => frame.type === 'message'), [])
    events.socket.close()
    otherEvents.socket.close()
    fanFirmware.socket.close()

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
    assert.equal((await request(vacuumCommands, 'POST', undefined, { button: 'start' })).status, 401)
    assert.equal((await request(vacuumCommands, 'POST', second, { button: 'start' }, 'https://example.org')).status, 403)
    assert.equal((await request(vacuumCommands, 'POST', second, { button: 'stop' })).status, 400)
    assert.deepEqual(vacuumDevice.frames.filter(frame => frame.type === 'message'), [])

    const vacuumEvents = await openDeviceEvents(second)
    try {
      await vacuumEvents.next(frame => frame.type === 'devices')
      for (const [button, action] of [['start', 'toggle'], ['dock', 'dock']]) {
        assert.equal((await request(vacuumCommands, 'POST', second, { button })).status, 202)
        await nextVacuum(action!)
        await vacuumEvents.next(frame => frame.type === 'vacuum')
        assert.deepEqual(await (await status('/api/devices/vacuum', 200, second)).json(),
          { ...vacuum, lastButton: button })
      }
    } finally {
      vacuumEvents.socket.close()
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

  assert.ok(first)
  const viewer = await openSocket(new URL('/api/devices/events', origin), { Cookie: first, Origin: origin })
  t.after(() => viewer.socket.close())
  await viewer.next(frame => frame.type === 'devices')
  assert.equal((await request('/api/sessions/current', 'DELETE', first)).status, 204)
  await viewer.next(frame => frame.type === 'session-ended')
  await status('/api/devices/events', 401, first)
  await status(collection, 401, first)
  await status(collection, 200, second)
})
