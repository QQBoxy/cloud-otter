import { and, eq, exists, gt, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { vacuum, type VacuumButton } from '../shared/vacuum.ts'
import { readTestLight } from './device-state.ts'
import { recordVacuumRequest, writeTestLight } from './devices.ts'
import { fanBroker } from './fan-broker.ts'
import { googleBearerHash, googleConfig } from './google-oauth.ts'
import { jsonObject, type WorkerEnv } from './http.ts'
import { googleAccessTable, googleLinkTable } from './schema.ts'
import { logVacuumPublish, publishVacuumRequest } from './vacuum-broker.ts'

export const googleHome = new Hono<WorkerEnv>()

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function targets(value: unknown): value is { id: string }[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every((device: unknown) => object(device) && typeof device.id === 'string' && device.id.length > 0)
}

const deviceError = (errorCode: string) => ({ status: 'ERROR', errorCode })
const success = (on: boolean) => ({ on, online: true })
const vacuumIdleState = { online: true, isRunning: false, isDocked: false }

function vacuumButton(steps: Record<string, unknown>[]): VacuumButton | null {
  const [step] = steps
  if (steps.length !== 1 || !step) return null
  const { command, params } = step
  if (command === 'action.devices.commands.Dock' &&
    (params === undefined || (object(params) && Object.keys(params).length === 0))) return 'dock'
  // Both directions use the same physical toggle button.
  if (command === 'action.devices.commands.StartStop' && object(params) &&
    typeof params.start === 'boolean' && Object.keys(params).length === 1) return 'start'
  return null
}

googleHome.post('/fulfillment', async (c) => {
  const config = googleConfig(c.env)
  const hash = googleBearerHash(c.req.header('Authorization'))
  const unauthorized = () => {
    c.header('WWW-Authenticate', 'Bearer realm="google-home"')
    return c.json({ error: 'invalid_token' }, 401)
  }
  if (!config || !hash) return unauthorized()
  const db = drizzle(c.env.DB)
  const activeToken = () => and(eq(googleAccessTable.tokenHash, hash), gt(googleAccessTable.expiresAt, Date.now()))
  const activeLink = db.select({ id: googleLinkTable.id, username: googleLinkTable.username }).from(googleLinkTable)
    .innerJoin(googleAccessTable, eq(googleAccessTable.linkId, googleLinkTable.id))
    .where(and(activeToken(), eq(googleLinkTable.clientId, config.clientId), inArray(googleLinkTable.username, config.usernames)))
  const link = await activeLink.get()
  if (!link) return unauthorized()

  const { requestId, inputs } = await jsonObject(c)
  const badRequest = () => c.json({ error: 'invalid_request' }, 400)
  if (typeof requestId !== 'string' || !requestId || !Array.isArray(inputs) || inputs.length !== 1) return badRequest()
  const input: unknown = inputs[0]
  if (!object(input)) return badRequest()
  const respond = (payload: object) => c.json({ requestId, payload })
  const publishDeviceState = () => c.executionCtx.waitUntil(
    fanBroker(c.env).deviceStateChanged().catch(() => console.warn('Unable to notify device streams')),
  )

  switch (input.intent) {
    case 'action.devices.SYNC':
      return respond({
        agentUserId: link.username === c.env.ADMIN_1_USERNAME ? 'cloud-otter-admin-1' : 'cloud-otter-admin-2',
        devices: [
          {
            id: testLight.id, type: 'action.devices.types.LIGHT', traits: ['action.devices.traits.OnOff'],
            name: { name: testLight.name }, willReportState: false,
          },
          {
            id: vacuum.id, type: 'action.devices.types.VACUUM',
            traits: ['action.devices.traits.StartStop', 'action.devices.traits.Dock'],
            name: { name: vacuum.name }, attributes: { pausable: false }, willReportState: false,
          },
          {
            id: fan.id, type: 'action.devices.types.SWITCH', traits: ['action.devices.traits.OnOff'],
            name: { name: fan.name }, willReportState: false,
          },
        ],
      })
    case 'action.devices.DISCONNECT':
      await db.delete(googleLinkTable).where(eq(googleLinkTable.id, link.id)).run()
      return c.json({})
    case 'action.devices.QUERY': {
      if (!object(input.payload) || !targets(input.payload.devices)) return badRequest()
      const ids = new Set(input.payload.devices.map(({ id }) => id))
      const [light, fanState] = await Promise.all([
        ids.has(testLight.id) ? readTestLight(c.env.DB).catch(() => null) : null,
        ids.has(fan.id) ? fanBroker(c.env).read().catch(() => null) : null,
      ])
      const readings = new Map<string, object>([
        [testLight.id, light ? { status: 'SUCCESS', ...success(light.on) } : deviceError('hardError')],
        [vacuum.id, { status: 'SUCCESS', ...vacuumIdleState }],
        [fan.id, fanState?.online && fanState.on !== null
          ? { status: 'SUCCESS', ...success(fanState.on) } : { status: 'OFFLINE' }],
      ])
      return respond({
        devices: Object.fromEntries([...ids].map((id) => [
          id, { online: false, ...(readings.get(id) ?? deviceError('deviceNotFound')) },
        ])),
      })
    }
    case 'action.devices.EXECUTE': {
      if (!object(input.payload) || !Array.isArray(input.payload.commands) || !input.payload.commands.length) return badRequest()
      const executions = new Map<string, Record<string, unknown>[]>()
      for (const command of input.payload.commands as unknown[]) {
        if (!object(command) || !targets(command.devices) || !Array.isArray(command.execution) ||
          !command.execution.length || !command.execution.every(object)) return badRequest()
        for (const id of new Set(command.devices.map((device) => device.id))) {
          executions.set(id, [...(executions.get(id) ?? []), ...command.execution])
        }
      }

      const commands = []
      for (const [id, steps] of executions) {
        const ids = [id]
        if (id === vacuum.id) {
          const button = vacuumButton(steps)
          if (!button) {
            commands.push({ ids, ...deviceError('functionNotSupported') })
            continue
          }
          const result = await recordVacuumRequest(c.env.DB, requestId, button, hash).catch(() => 'rejected')
          const action = button === 'dock' ? 'dock' : 'toggle'
          logVacuumPublish(requestId, action, 'google_execute', result)
          if (result === 'accepted') {
            publishDeviceState()
            c.executionCtx.waitUntil(publishVacuumRequest(c.env, requestId, action))
          }
          commands.push(result === 'rejected' ? { ids, ...deviceError('hardError') } : { ids, status: 'SUCCESS', states: vacuumIdleState })
          continue
        }
        if (id !== testLight.id && id !== fan.id) {
          commands.push({ ids, ...deviceError('deviceNotFound') })
          continue
        }
        let on: boolean | undefined
        for (const step of steps) {
          if (step.command !== 'action.devices.commands.OnOff' || !object(step.params) || typeof step.params.on !== 'boolean') {
            on = undefined
            break
          }
          on = step.params.on
        }
        if (on === undefined) {
          commands.push({ ids, ...deviceError('functionNotSupported') })
          continue
        }
        if (id === fan.id) {
          const result = await fanBroker(c.env).setPower(on).catch(() => 'unavailable')
          if (result === 'confirmed') commands.push({ ids, status: 'SUCCESS', states: success(on) })
          else commands.push({ ids, status: result === 'published' ? 'PENDING' : 'OFFLINE' })
          continue
        }
        // All supported commands set an absolute state. Persist the final state in one update.
        const authorized = exists(db.select({ linkId: googleAccessTable.linkId }).from(googleAccessTable)
          .where(and(activeToken(), eq(googleAccessTable.linkId, link.id))))
        const updated = await writeTestLight(c.env.DB, on, authorized).catch(() => null)
        if (updated) publishDeviceState()
        commands.push(updated ? { ids, status: 'SUCCESS', states: success(updated.on) } : { ids, ...deviceError('hardError') })
      }
      return respond({ commands })
    }
    default:
      return badRequest()
  }
})
