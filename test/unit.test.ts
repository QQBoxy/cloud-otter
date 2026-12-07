import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import test from 'node:test'
import { taipeiDate } from '../shared/ledger.ts'
import { familyMenuPage, features, navigation } from '../shared/pages.ts'
import { nextReminderAt } from '../shared/reminders.ts'
import { familyMenuDay } from '../src/family-menu.ts'
import { announcementText, orderInput } from '../worker/announcement-input.ts'
import { hashPassword, verifyPassword } from '../worker/password.ts'
import { deliverPush } from '../worker/push.ts'

test('family menu stays in the feature list and keeps the original Taipei rotation', () => {
  assert.ok(features.some(({ path }) => path === familyMenuPage.path))
  assert.ok(navigation.every(({ path }) => String(path) !== familyMenuPage.path))
  const beforeMidnight = taipeiDate(new Date('2026-10-26T15:59:59Z'))
  const afterMidnight = taipeiDate(new Date('2026-10-26T16:00:00Z'))
  assert.deepEqual([0, 1, 2, 3].map((offset) => familyMenuDay(beforeMidnight, offset).member), [0, 1, 2, 0])
  assert.equal(familyMenuDay(afterMidnight).member, 1)
  assert.equal(familyMenuDay('2026-10-25').member, 2)
  assert.equal(familyMenuDay('2026-12-31', 1).time, Date.UTC(2027, 0, 1))
})

test('announcements preserve internal line breaks and reject invalid input', () => {
  assert.equal(announcementText('  第一行\n第二行  '), '第一行\n第二行')
  for (const invalid of [null, ' \n ', 'a'.repeat(501), 'a\0b']) {
    assert.equal(announcementText(invalid), null)
  }
})

test('reordering requires the same unique IDs before and after', () => {
  assert.deepEqual(orderInput([2, 1], [1, 2]), { ids: [2, 1], previousIds: [1, 2] })
  assert.equal(orderInput([1, 1], [1, 2]), null)
  assert.equal(orderInput([1, 3], [1, 2]), null)
  assert.equal(orderInput(['1'], [1]), null)
})

test('scrypt uses distinct salts and verifies the password', async () => {
  const password = 'test-only password'
  const record = await hashPassword(password)
  assert.notEqual(record, await hashPassword(password))
  assert.equal(await verifyPassword(password, record), true)
  assert.equal(await verifyPassword('wrong password', record), false)
  assert.equal(await verifyPassword(password, 'invalid record'), false)
})

test('reminder schedules follow the Taiwan calendar across midnight, New Year and week boundaries', () => {
  const schedule = { message: '提醒', frequency: 'once' as const, date: '2027-01-01', time: '00:00', days: [] }
  const taipeiNewYear = Date.parse('2026-12-31T16:00:00Z')
  assert.equal(nextReminderAt(schedule, taipeiNewYear - 60_000), taipeiNewYear)
  assert.equal(nextReminderAt(schedule, taipeiNewYear), null)
  assert.equal(nextReminderAt({ ...schedule, date: '2027-02-30' }, taipeiNewYear), null)
  assert.equal(nextReminderAt({ ...schedule, frequency: 'daily' }, taipeiNewYear), taipeiNewYear + 86_400_000)
  const weekly = { ...schedule, frequency: 'weekly' as const, days: [0, 5] }
  assert.equal(nextReminderAt(weekly, taipeiNewYear - 1), taipeiNewYear)
  assert.equal(nextReminderAt(weekly, taipeiNewYear), Date.parse('2027-01-02T16:00:00Z'))
  assert.equal(nextReminderAt({ ...weekly, days: [5] }, taipeiNewYear), taipeiNewYear + 7 * 86_400_000)
})

test('web push submits encrypted content and reports push service acceptance', async (t) => {
  const vapid = createECDH('prime256v1')
  const receiver = createECDH('prime256v1')
  vapid.generateKeys()
  receiver.generateKeys()
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-device'
  const subscription = {
    id: 'test-device', username: 'test-one', endpoint,
    p256dh: receiver.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
  let status = 201
  const request = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, endpoint)
    assert.equal(options.method?.toUpperCase(), 'POST')
    assert.equal(options.redirect, 'manual')
    const headers = new Headers(options.headers)
    assert.match(headers.get('authorization') ?? '', /^vapid t=/)
    assert.equal(headers.get('content-encoding'), 'aes128gcm')
    assert.equal(headers.get('ttl'), '60')
    assert.ok(options.body instanceof Uint8Array)
    assert.equal(Buffer.from(options.body).includes('測試通知'), false)
    return new Response(null, { status })
  })
  const keys = {
    publicKey: vapid.getPublicKey().toString('base64url'),
    privateKey: vapid.getPrivateKey().toString('base64url'),
    subject: 'https://otter.example',
  }
  assert.deepEqual(await deliverPush(subscription, keys, '測試通知', 'test', 60), { accepted: true, status: 201 })
  status = 503
  assert.deepEqual(await deliverPush(subscription, keys, '測試通知', 'test', 60), { accepted: false, status: 503 })
  status = 302
  assert.deepEqual(await deliverPush(subscription, keys, '測試通知', 'test', 60), { accepted: false, status: 302 })
  assert.equal(request.mock.callCount(), 3)
})
