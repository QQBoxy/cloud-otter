export const virtualVacuum = {
  id: 'roborock-vacuum',
  name: '石頭掃地機',
  pressesPath: '/api/devices/roborock-vacuum/button-presses',
} as const

export const vacuumButtons = ['start', 'dock'] as const
export type VacuumButton = typeof vacuumButtons[number]

export function isVacuumButton(value: unknown): value is VacuumButton {
  return value === 'start' || value === 'dock'
}
