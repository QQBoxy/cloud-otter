import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { frequencies, reminderAudiences } from '../shared/reminders.ts'
import { vacuumButtons } from '../shared/virtual-vacuum.ts'

export const sessionTable = sqliteTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  username: text().notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [index('sessions_expiry').on(table.expiresAt)])

export const loginLimitTable = sqliteTable('login_limits', {
  account: integer().primaryKey(),
  window: integer().notNull(),
  attempts: integer().notNull(),
})

export const announcementTable = sqliteTable('announcements', {
  id: integer().primaryKey({ autoIncrement: true }),
  text: text().notNull(),
  position: integer().notNull(),
})

export const announcementRevisionTable = sqliteTable('announcement_revision', {
  id: integer().primaryKey(),
  revision: text().notNull(),
  orderedIds: text('ordered_ids', { mode: 'json' }).$type<number[]>().notNull(),
})

export const transactionTable = sqliteTable('transactions', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  price: real().notNull(),
  occurredAt: text('occurred_at').notNull(),
  taipeiMonth: text('taipei_month').notNull(),
  deleted: integer({ mode: 'boolean' }).notNull().default(false),
}, (table) => [index('transactions_month').on(table.deleted, table.taipeiMonth, table.occurredAt, table.id)])

export const reminderTable = sqliteTable('reminders', {
  id: text().primaryKey(),
  username: text().notNull(),
  revision: text().notNull(),
  message: text().notNull(),
  audience: text({ enum: reminderAudiences }).notNull().default('self'),
  frequency: text({ enum: frequencies }).notNull(),
  date: text(),
  time: text().notNull(),
  days: text({ mode: 'json' }).$type<number[]>().notNull(),
  startsAt: integer('next_at'),
}, (table) => [index('reminders_due').on(table.startsAt), index('reminders_owner').on(table.username)])

export const pushSubscriptionTable = sqliteTable('push_subscriptions', {
  id: text().primaryKey(),
  username: text().notNull(),
  endpoint: text().notNull(),
  p256dh: text().notNull(),
  auth: text().notNull(),
}, (table) => [index('push_subscriptions_owner').on(table.username)])

export const testLightTable = sqliteTable('test_light', {
  id: text().notNull().primaryKey(),
  on: integer('is_on', { mode: 'boolean' }).notNull(),
})

export const vacuumButtonTable = sqliteTable('vacuum_button_presses', {
  id: integer().primaryKey({ autoIncrement: true }),
  requestId: text('request_id').notNull().unique(),
  button: text({ enum: vacuumButtons }).notNull(),
  deviceId: text('device_id').notNull().default('virtual-vacuum'),
  controllerPressed: integer('controller_pressed', { mode: 'boolean' }).notNull().default(false),
  lockUntil: integer('lock_until'),
}, (table) => [index('vacuum_button_presses_device').on(table.deviceId, table.id)])

export const googleLinkTable = sqliteTable('google_links', {
  id: text().notNull().primaryKey(),
  username: text().notNull(),
  clientId: text('client_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  codeHash: text('code_hash').unique(),
  codeExpiresAt: integer('code_expires_at').notNull(),
  refreshHash: text('refresh_hash').unique(),
})

export const googleAccessTable = sqliteTable('google_access_tokens', {
  tokenHash: text('token_hash').notNull().primaryKey(),
  linkId: text('link_id').notNull().references(() => googleLinkTable.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull(),
})
