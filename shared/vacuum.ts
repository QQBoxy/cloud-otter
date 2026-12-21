export const vacuum = {
  id: 'vacuum',
  name: '掃地機',
  commandsPath: '/api/devices/vacuum/commands',
} as const

export const vacuumButtons = ['start', 'dock'] as const
export type VacuumButton = typeof vacuumButtons[number]

export function isVacuumButton(value: unknown): value is VacuumButton {
  return value === 'start' || value === 'dock'
}
