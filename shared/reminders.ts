export const weekdays = ['日', '一', '二', '三', '四', '五', '六'] as const
export const frequencies = ['once', 'daily', 'weekly'] as const
export type Frequency = typeof frequencies[number]
export const reminderAudiences = ['self', 'family'] as const
export type ReminderAudience = typeof reminderAudiences[number]

export type ReminderInput = {
  message: string
  audience: ReminderAudience
  frequency: Frequency
  date: string | null
  time: string
  days: number[]
}

export type Reminder = ReminderInput & {
  id: string
  nextAt: number | null
  isMine: boolean
  recipient: string | null
}

const dayMs = 86_400_000
const taipeiOffsetMs = 8 * 3_600_000

export function nextReminderAt(schedule: Pick<ReminderInput, 'frequency' | 'date' | 'time' | 'days'>, after: number): number | null {
  if (schedule.frequency === 'once') {
    if (!schedule.date) return null
    const date = new Date(schedule.date + 'T00:00:00Z')
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== schedule.date) return null
    const at = Date.parse(schedule.date + 'T' + schedule.time + ':00+08:00')
    return at > after ? at : null
  }
  // Use Taiwan's UTC+08:00 calendar independent of the Worker or browser timezone.
  const local = new Date(after + taipeiOffsetMs)
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
  const time = Number(schedule.time.slice(0, 2)) * 60 + Number(schedule.time.slice(3))
  for (let offset = 0; offset <= 7; offset++) {
    const at = midnight + offset * dayMs + time * 60_000 - taipeiOffsetMs
    const weekday = (local.getUTCDay() + offset) % 7
    if (at > after && (schedule.frequency === 'daily' || schedule.days.includes(weekday))) return at
  }
  return null
}

export async function pushSubscriptionId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
