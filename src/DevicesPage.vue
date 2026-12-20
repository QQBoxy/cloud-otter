<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, vacuum, type VacuumButton } from '../shared/vacuum.ts'
import fanOffIcon from './assets/mdi/fan-off.svg'
import fanOnIcon from './assets/mdi/fan.svg'
import { ApiError, request } from './request'

const fanReportGraceMs = 2_000
const on = ref<boolean>()
const fanOn = ref<boolean>()
const fanAvailable = ref<boolean>()
const fanTarget = ref<boolean>()
const fanFeedback = ref('')
const lastButton = ref<VacuumButton | null>()
const error = ref('')
const status = computed(() => on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈')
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
  switch (lastButton.value) {
    case 'start': return '已請求啟停'
    case 'dock': return '已請求回充'
    default: return ''
  }
})
let events: EventSource | undefined
let fanReportTimer: ReturnType<typeof setTimeout> | undefined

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

function start() {
  if (events || document.hidden) return
  if (on.value !== undefined) error.value = '正在重新連線…'
  const stream = new EventSource('/api/devices/events')
  events = stream
  stream.onmessage = ({ data }) => {
    if (events !== stream) return
    try {
      const state = JSON.parse(data) as {
        light?: { id?: unknown; on?: unknown }; vacuum?: { id?: unknown; lastButton?: unknown }
        fan?: { id?: unknown; on?: unknown }
      } | null
      const button = state?.vacuum?.lastButton
      if (state?.light?.id !== testLight.id || typeof state.light.on !== 'boolean' ||
        state.vacuum?.id !== vacuum.id || (button !== null && !isVacuumButton(button)) ||
        state.fan?.id !== fan.id || (state.fan.on !== null && typeof state.fan.on !== 'boolean')) {
        throw new Error('Invalid device state')
      }
      on.value = state.light.on
      fanAvailable.value = state.fan.on !== null
      if (state.fan.on !== null) {
        if (fanOn.value !== state.fan.on) fanFeedback.value = ''
        fanOn.value = state.fan.on
        if (fanReportTimer !== undefined && fanTarget.value === state.fan.on) finishFanCommand()
      }
      lastButton.value = button
      error.value = ''
    } catch {
      error.value = '無法讀取裝置狀態。'
    }
  }
  stream.onerror = () => {
    if (events === stream) {
      error.value = stream.readyState === EventSource.CLOSED ? '無法連線取得裝置狀態。' : '正在重新連線…'
    }
  }
}

function stop() {
  events?.close()
  events = undefined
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
      <section class="panel device" aria-labelledby="test-light-heading">
        <span class="device-icon" aria-hidden="true"><span class="bulb" :class="{ lit: on === true }"></span></span>
        <div>
          <h2 id="test-light-heading">{{ testLight.name }}</h2>
          <p role="status">{{ status }}</p>
        </div>
      </section>
      <section class="panel device" aria-labelledby="vacuum-heading">
        <span class="device-icon" aria-hidden="true"><span class="vacuum"></span></span>
        <div>
          <h2 id="vacuum-heading">{{ vacuum.name }}</h2>
          <p role="status">停止</p>
          <p class="vacuum-request">{{ vacuumRequest }}</p>
        </div>
      </section>
      <button
        type="button"
        class="panel fan-card"
        aria-labelledby="fan-name"
        aria-describedby="fan-status fan-notice"
        :aria-pressed="fanOn"
        :aria-disabled="fanControlDisabled"
        @click="toggleFanPower"
      >
        <span class="fan-icon" aria-hidden="true">
          <img :src="fanOn === false ? fanOffIcon : fanOnIcon" alt="" width="32" height="32">
        </span>
        <span class="fan-details">
          <span id="fan-name">{{ fan.name }}</span>
          <span id="fan-status">{{ fanStatus }}</span>
          <span id="fan-notice" class="fan-notice">{{ fanNotice }}</span>
        </span>
        <svg class="fan-power" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" aria-hidden="true">
          <path d="M12 3v8M7 6.75a8 8 0 1 0 10 0" />
        </svg>
      </button>
    </div>
    <span class="fan-announcement" role="status">{{ fanNotice || fanStatus }}</span>
    <p v-if="error" role="status">{{ error }}</p>
  </main>
</template>

<style scoped>
.device-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1rem;
}

@media (min-width: 64rem) {
  .device-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .device > div {
    align-self: flex-start;
  }
}

.device {
  display: flex;
  align-items: center;
  gap: 1.25rem;
}

.device h2,
.device p {
  margin: 0;
}

.device p {
  line-height: 1.5;
  margin-top: 0.35rem;
}

.vacuum-request {
  min-block-size: 1lh;
}

.fan-card {
  display: grid;
  grid-template-columns: 2.25rem minmax(0, 1fr) 1.5rem;
  align-items: center;
  gap: 1.25rem;
  inline-size: 100%;
  font: inherit;
  color: inherit;
  text-align: start;
  cursor: pointer;
}

.fan-card[aria-pressed="true"] {
  background: var(--navigation-active-background);
}

.fan-card[aria-disabled="true"] {
  cursor: default;
}

.fan-card:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 3px;
}

.fan-icon {
  display: grid;
  place-items: center;
}

.fan-card:not([aria-pressed]) .fan-icon {
  opacity: 0.55;
}

.fan-details {
  display: grid;
  line-height: 1.5;
}

#fan-name {
  font-size: 1.5rem;
  font-weight: 700;
}

.fan-notice {
  min-block-size: 1lh;
  font-size: 0.875rem;
}

.fan-power {
  inline-size: 100%;
}

.fan-announcement {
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
