import { vacuumButtons } from '../shared/virtual-vacuum.ts'
import type { WorkerEnv } from './http.ts'

type BrokerMessage = { topic: string; payload: unknown }

function brokerMessage(value: unknown): value is BrokerMessage {
  return !!value && typeof value === 'object' && 'topic' in value && typeof value.topic === 'string' &&
    value.topic.length <= 128 && /^[\w.-]+(?:\/[\w.-]+)*$/.test(value.topic) && Object.hasOwn(value, 'payload')
}

export function roborockConfig(env: WorkerEnv['Bindings']) {
  const token = env.BROKER_TOKEN
  if (!token || !/^[A-Za-z0-9._~+/=-]{24,256}$/.test(token) || !env.ROBOROCK_BROKER_COMMANDS) return null
  try {
    const commands = JSON.parse(env.ROBOROCK_BROKER_COMMANDS) as Record<string, unknown> | null
    if (!commands || !vacuumButtons.every((button) => brokerMessage(commands[button]))) return null
    return { token, commands: commands as Record<typeof vacuumButtons[number], BrokerMessage> }
  } catch {
    return null
  }
}
