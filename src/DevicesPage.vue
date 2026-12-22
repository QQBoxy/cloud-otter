<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fan } from '../shared/fan.ts'
import { isBrightness, nightLight, type NightLightState } from '../shared/night-light.ts'
import { isVacuumButton, vacuum, type VacuumButton } from '../shared/vacuum.ts'
import fanOffIcon from './assets/mdi/fan-off.svg'
import fanOnIcon from './assets/mdi/fan.svg'
import { ApiError, request } from './request'

const fanReportGraceMs = 2_000
const light = ref<NightLightState>()
const lightPowerSending = ref(false)
const lightBrightnessSending = ref(false)
const lightPowerFeedback = ref('')
const lightBrightnessFeedback = ref('')
const brightnessDraft = ref<number>()
let brightnessPointer: number | undefined
const fanOn = ref<boolean>()
const fanAvailable = ref<boolean>()
const fanTarget = ref<boolean>()
const fanFeedback = ref('')
const lastButton = ref<VacuumButton | null>()
const vacuumPending = ref(false)
const vacuumFeedback = ref('')
let vacuumLastSent: VacuumButton | undefined
const error = ref('')
const lightPowerDisabled = computed(() => !light.value?.online || light.value.on === null ||
  light.value.powerPending || lightPowerSending.value || !!error.value)
const lightBrightnessDisabled = computed(() => !light.value?.online || light.value.brightness === null ||
  light.value.brightnessPending || lightBrightnessSending.value || !!error.value)
const displayedBrightness = computed(() => brightnessDraft.value ?? light.value?.brightness ?? undefined)
const brightnessPercent = computed(() => displayedBrightness.value === undefined
  ? undefined
  : Math.round(displayedBrightness.value * 100 / nightLight.maxBrightness))
const lightStatus = computed(() => {
  if (light.value?.powerPending) return '等待小夜燈確認開關…'
  if (lightPowerSending.value) return '正在送出開關指令…'
  if (lightPowerFeedback.value) return lightPowerFeedback.value
  if (!light.value) return error.value ? '無法取得狀態' : '讀取中…'
  if (!light.value.online) return '小夜燈離線'
  if (light.value.on === null) return '等待小夜燈回報…'
  return light.value.on ? '已開燈' : '已關燈'
})
const lightBrightnessStatus = computed(() => {
  if (light.value?.brightnessPending) return '等待小夜燈確認亮度…'
  if (lightBrightnessSending.value) return '正在送出亮度指令…'
  return lightBrightnessFeedback.value
})
const fanStatus = computed(() => {
  if (fanOn.value !== undefined) return fanOn.value ? '開啟' : '關閉'
  if (error.value) return '無法取得狀態'
  return fanAvailable.value === undefined ? '讀取中…' : '尚無狀態回報'
})
const fanControlDisabled = computed(() => !fanAvailable.value || !!error.value || fanTarget.value !== undefined)
const fanNotice = computed(() => {
  if (fanTarget.value !== undefined && fanTarget.value !== fanOn.value) {
    return fanTarget.value ? '開啟中…' : '關閉中…'
  }
  const unavailable = fanOn.value !== undefined && (!fanAvailable.value || error.value)
  return unavailable ? [fanFeedback.value, '暫時無法控制'].filter(Boolean).join(' · ') : fanFeedback.value
})
const vacuumRequest = computed(() => {
  if (vacuumPending.value) return '送出中…'
  if (vacuumFeedback.value) return vacuumFeedback.value
  switch (lastButton.value) {
    case 'start': return '已請求啟停'
    case 'dock': return '已請求回充'
    default: return '尚無狀態回報'
  }
})
let events: WebSocket | undefined
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
let leaseTimer: ReturnType<typeof setTimeout> | undefined
let reconnectDelayMs = 1_000
let vacuumRequestNumber = 0
let fanReportTimer: ReturnType<typeof setTimeout> | undefined

async function toggleLightPower() {
  if (lightPowerDisabled.value) return
  lightPowerSending.value = true
  lightPowerFeedback.value = ''
  try {
    await request(nightLight.powerPath, 'PUT', { on: !light.value?.on })
  } catch (cause) {
    lightPowerFeedback.value = cause instanceof ApiError ? cause.message : '無法確認小夜燈開關。'
  } finally {
    lightPowerSending.value = false
  }
}

function brightnessAtPointer(event: PointerEvent) {
  const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const position = Math.min(1, Math.max(0, (event.clientX - left) / width))
  return Math.round(position * nightLight.maxBrightness)
}

function startBrightnessDrag(event: PointerEvent) {
  if (lightBrightnessDisabled.value || brightnessPointer !== undefined || event.button !== 0) return
  const control = event.currentTarget as HTMLElement
  control.setPointerCapture(event.pointerId)
  brightnessPointer = event.pointerId
  brightnessDraft.value = brightnessAtPointer(event)
}

function previewBrightness(event: PointerEvent) {
  if (event.pointerId === brightnessPointer && !lightBrightnessDisabled.value) {
    brightnessDraft.value = brightnessAtPointer(event)
  }
}

function finishBrightnessDrag(event: PointerEvent) {
  if (event.pointerId !== brightnessPointer) return
  brightnessPointer = undefined
  void commitBrightness(brightnessAtPointer(event))
}

function cancelBrightnessDrag(event: PointerEvent) {
  if (event.pointerId !== brightnessPointer) return
  brightnessPointer = undefined
  brightnessDraft.value = undefined
}

function adjustBrightnessWithKey(event: KeyboardEvent) {
  const current = displayedBrightness.value
  if (brightnessPointer !== undefined || current === undefined) return
  const step = Math.round(nightLight.maxBrightness / 100)
  let brightness: number
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowUp':
      brightness = current + step
      break
    case 'ArrowLeft':
    case 'ArrowDown':
      brightness = current - step
      break
    case 'Home':
      brightness = 0
      break
    case 'End':
      brightness = nightLight.maxBrightness
      break
    default:
      return
  }
  event.preventDefault()
  if (lightBrightnessDisabled.value) return
  void commitBrightness(Math.min(nightLight.maxBrightness, Math.max(0, brightness)))
}

async function commitBrightness(brightness: number) {
  if (lightBrightnessDisabled.value || !isBrightness(brightness) || brightness === light.value?.brightness) {
    brightnessDraft.value = undefined
    return
  }
  brightnessDraft.value = brightness
  lightBrightnessSending.value = true
  lightBrightnessFeedback.value = ''
  try {
    await request(nightLight.brightnessPath, 'PUT', { brightness })
  } catch (cause) {
    lightBrightnessFeedback.value = cause instanceof ApiError ? cause.message : '無法確認小夜燈亮度。'
  } finally {
    brightnessDraft.value = undefined
    lightBrightnessSending.value = false
  }
}

async function sendVacuumCommand(button: VacuumButton) {
  if (vacuumPending.value) return
  vacuumPending.value = true
  vacuumLastSent = button
  try {
    await request(vacuum.commandsPath, 'POST', { button })
    vacuumFeedback.value = button === 'start' ? '已送出啟停指令' : '已送出回充指令'
  } catch (cause) {
    vacuumFeedback.value = cause instanceof ApiError && cause.status !== 503 ? '無法送出指令' : '未確認是否送出'
  } finally {
    vacuumPending.value = false
  }
}

function finishFanCommand(feedback = '') {
  clearTimeout(fanReportTimer)
  fanReportTimer = undefined
  fanTarget.value = undefined
  fanFeedback.value = feedback
}

async function toggleFanPower() {
  if (fanControlDisabled.value) return
  const target = !fanOn.value
  fanTarget.value = target
  fanFeedback.value = ''
  try {
    const response = await request(fan.powerPath, 'PUT', { on: target })
    if (fanTarget.value === undefined) return
    if (fanOn.value === target) finishFanCommand()
    else if (response.status === 204) {
      // The device report may reach the page after the HTTP response.
      fanReportTimer = setTimeout(() => finishFanCommand('未確認'), fanReportGraceMs)
    } else finishFanCommand('未確認')
  } catch (error) {
    if (fanTarget.value !== undefined) {
      finishFanCommand(error instanceof ApiError ? '無法送出指令' : '未確認')
    }
  }
}

async function refreshVacuum(socket: WebSocket) {
  const sequence = ++vacuumRequestNumber
  try {
    const response = await fetch('/api/devices/vacuum')
    if (!response.ok) return
    const state = await response.json() as { id?: unknown; lastButton?: unknown }
    if (events === socket && sequence === vacuumRequestNumber &&
      state.id === vacuum.id && (state.lastButton === null || isVacuumButton(state.lastButton))) {
      if (lastButton.value !== state.lastButton && vacuumLastSent !== state.lastButton) vacuumFeedback.value = ''
      lastButton.value = state.lastButton
    }
  } catch {
    // Keep the most recent button when this individual read is unavailable.
  }
}

function start() {
  if (events || document.hidden) return
  clearTimeout(reconnectTimer)
  if (light.value) error.value = '正在重新連線…'
  const url = new URL('/api/devices/events', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const stream = new WebSocket(url)
  events = stream
  stream.onopen = () => {
    if (events !== stream) return
    void refreshVacuum(stream)
    // Refresh authentication before the Broker's five-minute viewer lease expires.
    leaseTimer = setTimeout(() => stream.close(), 4 * 60_000)
  }
  stream.onmessage = ({ data }) => {
    if (events !== stream) return
    try {
      const state = JSON.parse(data) as {
        type?: unknown; light?: Partial<NightLightState> & { id?: unknown }; fan?: { id?: unknown; on?: unknown }
      } | null
      if (state?.type === 'session-ended') {
        stop()
        error.value = '登入已失效，請重新登入。'
        return
      }
      if (state?.type === 'vacuum') {
        void refreshVacuum(stream)
        return
      }
      const lamp = state?.light
      if (state?.type !== 'devices' || lamp?.id !== nightLight.id || (lamp.on !== null && typeof lamp.on !== 'boolean') ||
        (lamp.brightness !== null && !isBrightness(lamp.brightness)) || typeof lamp.online !== 'boolean' ||
        typeof lamp.powerPending !== 'boolean' || typeof lamp.brightnessPending !== 'boolean' ||
        state.fan?.id !== fan.id || (state.fan.on !== null && typeof state.fan.on !== 'boolean')) {
        throw new Error('Invalid device state')
      }
      if (lamp.on !== light.value?.on || lamp.online !== light.value?.online) lightPowerFeedback.value = ''
      if (lamp.brightness !== light.value?.brightness || lamp.online !== light.value?.online) lightBrightnessFeedback.value = ''
      light.value = {
        on: lamp.on, brightness: lamp.brightness, online: lamp.online,
        powerPending: lamp.powerPending, brightnessPending: lamp.brightnessPending,
      }
      fanAvailable.value = state.fan.on !== null
      if (state.fan.on !== null) {
        if (fanOn.value !== state.fan.on) fanFeedback.value = ''
        fanOn.value = state.fan.on
        if (fanReportTimer !== undefined && fanTarget.value === state.fan.on) finishFanCommand()
      }
      reconnectDelayMs = 1_000
      error.value = ''
    } catch {
      error.value = '無法讀取裝置狀態。'
    }
  }
  stream.onerror = () => {
    if (events === stream) error.value = '無法連線取得裝置狀態。'
  }
  stream.onclose = ({ code }) => {
    if (events !== stream) return
    clearTimeout(leaseTimer)
    events = undefined
    if (code === 4003) {
      error.value = '登入已失效，請重新登入。'
      return
    }
    error.value = '正在重新連線…'
    reconnectTimer = setTimeout(start, reconnectDelayMs)
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000)
  }
}

function stop() {
  clearTimeout(reconnectTimer)
  clearTimeout(leaseTimer)
  const stream = events
  events = undefined
  stream?.close()
}

function visibilityChanged() {
  if (document.hidden) stop()
  else start()
}

onMounted(() => {
  document.addEventListener('visibilitychange', visibilityChanged)
  start()
})

onUnmounted(() => {
  document.removeEventListener('visibilitychange', visibilityChanged)
  stop()
  finishFanCommand()
})
</script>

<template>
  <main class="page">
    <h1>裝置</h1>
    <div class="device-list">
      <section class="panel device-split-card light-card" aria-labelledby="night-light-heading">
        <div class="device-content light-brightness" :class="{ lit: light?.on }"
          :style="{ '--brightness': `${(displayedBrightness ?? 0) / nightLight.maxBrightness * 100}%` }">
          <span class="device-icon" aria-hidden="true"><span class="bulb" :class="{ lit: light?.on }"></span></span>
          <div class="device-details">
            <h2 id="night-light-heading" class="device-name">{{ nightLight.name }}</h2>
            <span class="device-feedback">
              <span v-if="brightnessPercent !== undefined">亮度 {{ brightnessPercent }}% · </span>
              <span id="light-power-status" role="status">{{ lightStatus }}</span>
            </span>
            <span v-if="lightBrightnessStatus" class="device-feedback">{{ lightBrightnessStatus }}</span>
          </div>
          <div class="light-brightness-control" role="slider" aria-label="小夜燈亮度"
            aria-describedby="light-brightness-status" :tabindex="lightBrightnessDisabled ? -1 : 0"
            :aria-disabled="lightBrightnessDisabled" :aria-valuemin="0" :aria-valuemax="nightLight.maxBrightness"
            :aria-valuenow="displayedBrightness ?? 0"
            :aria-valuetext="brightnessPercent === undefined ? '亮度未知' : `${brightnessPercent}%`"
            @pointerdown="startBrightnessDrag" @pointermove="previewBrightness" @pointerup="finishBrightnessDrag"
            @pointercancel="cancelBrightnessDrag" @lostpointercapture="cancelBrightnessDrag" @keydown="adjustBrightnessWithKey">
          </div>
        </div>
        <button type="button" class="light-power device-split-end" aria-label="小夜燈開關"
          aria-describedby="light-power-status" :aria-pressed="light?.on ?? undefined"
          :disabled="lightPowerDisabled" @click="toggleLightPower">
          <svg class="device-power" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" aria-hidden="true">
            <path d="M12 3v8M7 6.75a8 8 0 1 0 10 0" />
          </svg>
        </button>
      </section>
      <section class="panel device-split-card vacuum-card" aria-label="掃地機">
        <button
          type="button"
          class="device-content vacuum-start"
          aria-label="掃地機啟停"
          aria-describedby="vacuum-feedback"
          :aria-disabled="vacuumPending"
          @click="sendVacuumCommand('start')"
        >
          <span class="device-icon" aria-hidden="true"><span class="vacuum"></span></span>
          <span class="device-details">
            <span class="device-name">{{ vacuum.name }}</span>
            <span id="vacuum-feedback" class="device-feedback">{{ vacuumRequest }}</span>
          </span>
          <svg class="device-power" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" aria-hidden="true">
            <path d="M12 3v8M7 6.75a8 8 0 1 0 10 0" />
          </svg>
        </button>
        <button
          type="button"
          class="vacuum-dock device-split-end"
          aria-label="掃地機回充"
          aria-describedby="vacuum-feedback"
          :aria-disabled="vacuumPending"
          @click="sendVacuumCommand('dock')"
        >回充</button>
      </section>
      <button
        type="button"
        class="panel device-split-card fan-card"
        aria-labelledby="fan-name"
        aria-describedby="fan-status fan-notice"
        :aria-pressed="fanOn"
        :aria-disabled="fanControlDisabled"
        @click="toggleFanPower"
      >
        <span class="device-content">
          <span class="device-icon fan-icon" aria-hidden="true">
            <img :src="fanOn === false ? fanOffIcon : fanOnIcon" alt="" width="32" height="32">
          </span>
          <span class="device-details">
            <span id="fan-name" class="device-name">{{ fan.name }}</span>
            <span id="fan-status" class="device-feedback">{{ fanStatus }}</span>
            <span id="fan-notice" class="device-feedback">{{ fanNotice }}</span>
          </span>
        </span>
        <svg class="device-power fan-power" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" aria-hidden="true">
          <path d="M12 3v8M7 6.75a8 8 0 1 0 10 0" />
        </svg>
      </button>
    </div>
    <span id="light-brightness-status" class="device-announcement" role="status">{{ lightBrightnessStatus }}</span>
    <span class="device-announcement" role="status">{{ vacuumRequest }}</span>
    <span class="device-announcement" role="status">{{ fanNotice || fanStatus }}</span>
    <p v-if="error" role="status">{{ error }}</p>
  </main>
</template>

<style scoped>
.device-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: 1fr;
  gap: 1rem;
}

@media (min-width: 64rem) {
  .device-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.device-content {
  display: grid;
  grid-template-columns: 2.25rem minmax(0, 1fr);
  align-items: center;
  gap: 1.25rem;
  padding: var(--panel-padding);
}

.light-brightness {
  position: relative;
  border-start-start-radius: inherit;
  border-end-start-radius: inherit;
  --brightness-fill: var(--el-color-primary-light-9);
  background-image: linear-gradient(to right, var(--brightness-fill) var(--brightness), transparent var(--brightness));
}

.light-brightness.lit {
  --brightness-fill: var(--el-color-primary-light-8);
}

.light-brightness-control {
  position: absolute;
  inset: 0;
  border-radius: inherit;
}

.light-brightness-control[aria-disabled="false"] {
  cursor: ew-resize;
  touch-action: pan-y pinch-zoom;
}

.light-power {
  display: grid;
  place-items: center;
}

.device-split-card .light-power[aria-pressed="true"] {
  color: var(--el-color-primary);
  background: var(--navigation-active-background);
}

.device-split-card .light-power[aria-pressed="false"],
.device-split-card .light-power:disabled,
.fan-card[aria-pressed="false"] .fan-power,
.fan-card[aria-disabled="true"] .fan-power {
  color: #68717d;
}

.device-split-card {
  display: grid;
  grid-template-columns: minmax(0, 3fr) minmax(4rem, 1fr);
  padding: 0;
}

.device-split-card button {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.device-split-card button[aria-disabled="true"] {
  cursor: wait;
}

.device-split-card button:disabled {
  cursor: default;
}

.device-split-card button:focus-visible,
.fan-card:focus-visible,
.light-brightness-control:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -3px;
}

@media (hover: hover) {
  .device-split-card button:not(:disabled, [aria-disabled="true"]):hover {
    background: var(--navigation-active-background);
  }
}

.device-split-card button:not(:disabled, [aria-disabled="true"]):active {
  background: var(--navigation-active-background);
}

.vacuum-start {
  grid-template-columns: 2.25rem minmax(0, 1fr) 1.5rem;
  text-align: start;
  border-start-start-radius: inherit;
  border-end-start-radius: inherit;
}

.device-split-card .device-split-end {
  border-inline-start: 1px solid var(--panel-border);
  border-start-end-radius: inherit;
  border-end-end-radius: inherit;
}

.device-split-card .vacuum-dock {
  font-weight: 600;
}

.fan-card {
  align-items: center;
  inline-size: 100%;
  font: inherit;
  color: inherit;
  text-align: start;
  cursor: pointer;
}

.fan-card[aria-pressed="true"] {
  background: var(--navigation-active-background);
}

.fan-card[aria-pressed="true"][aria-disabled="false"] .fan-power {
  color: var(--el-color-primary);
}

.fan-card[aria-disabled="true"] {
  cursor: default;
}

.fan-card:not([aria-pressed]) .fan-icon {
  opacity: 0.55;
}

.device-details {
  display: grid;
  line-height: 1.5;
}

.device-name {
  margin: 0;
  font-size: 1.5rem;
  font-weight: 700;
}

.device-feedback {
  font-size: 0.875rem;
}

.device-power {
  inline-size: 1.5rem;
}

.fan-power {
  justify-self: center;
}

.device-announcement {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.device-icon {
  display: grid;
  place-items: center;
  flex: 0 0 2.25rem;
  height: 2.5rem;
}

.bulb {
  box-sizing: border-box;
  position: relative;
  width: 2rem;
  height: 2rem;
  margin-bottom: 0.5rem;
  border: 2px solid #68717d;
  border-radius: 50% 50% 42% 42%;
}

.bulb::after {
  content: '';
  position: absolute;
  bottom: -0.45rem;
  left: 25%;
  width: 50%;
  height: 0.35rem;
  border-radius: 0 0 0.2rem 0.2rem;
  background: #68717d;
}

.bulb.lit {
  background: #ffd76b;
  border-color: #b77513;
  box-shadow: 0 0 0.7rem #ffd76b;
}

.vacuum {
  box-sizing: border-box;
  width: 2.25rem;
  height: 2.25rem;
  border: 2px solid currentColor;
  border-radius: 50%;
}

.vacuum::after {
  display: block;
  width: 0.5rem;
  height: 0.5rem;
  margin: 0.375rem auto;
  border: 1px solid currentColor;
  border-radius: 50%;
  content: '';
}
</style>
