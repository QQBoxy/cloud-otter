export const nightLight = {
  id: 'night-light',
  name: '小夜燈',
  powerPath: '/api/devices/night-light/power',
  brightnessPath: '/api/devices/night-light/brightness',
  maxBrightness: 255,
} as const

export function isBrightness(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= nightLight.maxBrightness
}

export type NightLightState = {
  online: boolean
  on: boolean | null
  brightness: number | null
  powerPending: boolean
  brightnessPending: boolean
}
