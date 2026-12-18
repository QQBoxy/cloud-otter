import { and, eq, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { testLight } from '../shared/test-light.ts'
import type { WorkerEnv } from './http.ts'
import { testLightTable } from './schema.ts'

export const devices = new Hono<WorkerEnv>()

export async function readTestLight(database: D1Database) {
  const light = await drizzle(database).select().from(testLightTable)
    .where(eq(testLightTable.id, testLight.id)).get()
  if (!light) throw new Error('Test light is missing')
  return light
}

export function writeTestLight(database: D1Database, on: boolean, authorized: SQL) {
  return drizzle(database).update(testLightTable).set({ on })
    .where(and(eq(testLightTable.id, testLight.id), authorized))
    .returning({ on: testLightTable.on }).get()
}

devices.get(testLight.path, async (c) => c.json(await readTestLight(c.env.DB)))
