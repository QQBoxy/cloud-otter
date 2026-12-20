import type { Context } from 'hono'
import type { FanBroker } from './fan-broker.ts'
import type { NightLightBroker } from './night-light-broker.ts'
import type { ReminderSchedule } from './reminders.ts'
import type { VacuumPublisher } from './vacuum-broker.ts'

export type Session = { username: string; expires_at: number }

export type WorkerEnv = {
  Bindings: {
    ASSETS: Fetcher
    DB: D1Database
    REMINDER_SCHEDULE: DurableObjectNamespace<ReminderSchedule>
    VACUUM_PUBLISHER: DurableObjectNamespace<VacuumPublisher>
    FAN_BROKER: DurableObjectNamespace<FanBroker>
    NIGHT_LIGHT_BROKER: DurableObjectNamespace<NightLightBroker>
    LOGIN_IP_LIMIT: { limit(input: { key: string }): Promise<{ success: boolean }> }
    ADMIN_1_USERNAME: string
    ADMIN_1_PASSWORD_HASH: string
    ADMIN_2_USERNAME: string
    ADMIN_2_PASSWORD_HASH: string
    SESSION_KEY: string
    GOOGLE_HOME_PROJECT_ID?: string
    GOOGLE_HOME_CLIENT_ID?: string
    GOOGLE_HOME_CLIENT_SECRET?: string
    GOOGLE_HOME_TEST_USERNAME?: string
    BROKER_URL?: string
    BROKER_TOKEN?: string
    NIGHT_LIGHT_BROKER_URL?: string
    NIGHT_LIGHT_BROKER_TOKEN?: string
    NIGHT_LIGHT_SWITCH_IN_TOPIC?: string
    NIGHT_LIGHT_SWITCH_OUT_TOPIC?: string
    NIGHT_LIGHT_BRIGHTNESS_IN_TOPIC?: string
    NIGHT_LIGHT_BRIGHTNESS_OUT_TOPIC?: string
    VAPID_PUBLIC_KEY?: string
    VAPID_PRIVATE_KEY?: string
    VAPID_SUBJECT?: string
  }
  Variables: { session: Session; tokenHash: string }
}

export async function jsonObject(c: Context<WorkerEnv>): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null)
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}
