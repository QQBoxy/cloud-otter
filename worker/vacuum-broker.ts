import { publishVacuum } from './broker.ts'
import type { WorkerEnv } from './http.ts'

type VacuumAction = 'toggle' | 'dock'

export function logVacuumPublish(requestId: string, action: VacuumAction, result: string, reason?: string) {
  console.info({ event: 'vacuum_control', requestId, action, topic: 'vacuum/control/inTopic', result, reason })
}

export async function publishVacuumRequest(env: WorkerEnv['Bindings'], requestId: string, action: VacuumAction): Promise<'published' | 'unconfirmed'> {
  try {
    logVacuumPublish(requestId, action, 'attempted')
    const response = await publishVacuum(env, action)
    const result = response.ok ? 'published' : 'unconfirmed'
    logVacuumPublish(requestId, action, result, response.ok ? undefined : 'broker_rejected')
    return result
  } catch {
    logVacuumPublish(requestId, action, 'unconfirmed', 'publisher_unavailable')
    return 'unconfirmed'
  }
}
