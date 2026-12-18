export const virtualVacuum = {
  id: 'virtual-vacuum',
  name: '掃地機',
} as const

export const vacuumButtons = ['start', 'dock'] as const
export type VacuumButton = typeof vacuumButtons[number]

export function isVacuumButton(value: unknown): value is VacuumButton {
  return value === 'start' || value === 'dock'
}
