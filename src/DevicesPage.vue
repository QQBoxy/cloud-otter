<script setup lang="ts">
import { ElSwitch } from 'element-plus'
import 'element-plus/es/components/switch/style/css'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, vacuum, type VacuumButton } from '../shared/vacuum.ts'
import { ApiError, request } from './request'

const on = ref<boolean>()
const fanOn = ref<boolean | null>()
const fanBusy = ref(false)
const fanFeedback = ref('')
const lastButton = ref<VacuumButton | null>()
const error = ref('')
const status = computed(() => on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈')
const fanStatus = computed(() =>
  fanOn.value === undefined ? '讀取中…' : fanOn.value === null ? '尚無狀態回報' : fanOn.value ? '開啟' : '關閉',
)
const fanControlDisabled = computed(() => typeof fanOn.value !== 'boolean' || !!error.value)
const vacuumRequest = computed(() => {
  switch (lastButton.value) {
    case 'start': return '已請求啟停'
    case 'dock': return '已請求回充'
    default: return ''
  }
})
let events: EventSource | undefined

async function toggleFanPower() {
  if (fanControlDisabled.value || fanBusy.value) return
  const on = !fanOn.value
  fanBusy.value = true
  fanFeedback.value = ''
  try {
    const response = await request(fan.powerPath, 'PUT', { on })
    if (response.status === 202) {
      fanFeedback.value = '指令已送出，尚未收到電風扇確認。'
    }
  } catch (error) {
    fanFeedback.value = error instanceof ApiError ? error.message : '無法送出電風扇指令，請稍後再試。'
  } finally {
    fanBusy.value = false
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
      if (fanOn.value !== state.fan.on) fanFeedback.value = ''
      fanOn.value = state.fan.on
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
})
</script>

<template>
  <main class="page">
    <h1>裝置</h1>
    <section class="device" aria-labelledby="test-light-heading">
      <span class="device-icon" aria-hidden="true"><span class="bulb" :class="{ lit: on === true }"></span></span>
      <div>
        <h2 id="test-light-heading">{{ testLight.name }}</h2>
        <p role="status">{{ status }}</p>
      </div>
    </section>
    <section class="device" aria-labelledby="vacuum-heading">
      <span class="device-icon" aria-hidden="true"><span class="vacuum"></span></span>
      <div>
        <h2 id="vacuum-heading">{{ vacuum.name }}</h2>
        <p role="status">停止</p>
        <p class="vacuum-request">{{ vacuumRequest }}</p>
      </div>
    </section>
    <section class="device fan-device" aria-labelledby="fan-heading">
      <span class="device-icon" aria-hidden="true">
        <span class="fan"><span></span><span></span><span></span></span>
      </span>
      <div class="fan-details">
        <div class="fan-header">
          <h2 id="fan-heading">{{ fan.name }}</h2>
          <ElSwitch
            class="fan-switch"
            aria-label="電風扇電源"
            size="large"
            :width="52"
            :model-value="fanOn === true"
            :loading="fanBusy"
            :disabled="fanControlDisabled || fanBusy"
            @change="toggleFanPower"
          />
        </div>
        <p role="status">{{ fanStatus }}</p>
        <p v-if="fanFeedback" role="status">{{ fanFeedback }}</p>
      </div>
    </section>
    <p v-if="error" role="status">{{ error }}</p>
  </main>
</template>

<style scoped>
.device {
  display: flex;
  align-items: center;
  gap: 1.25rem;
  padding: 1rem;
  border: 1px solid currentColor;
  border-radius: 0.75rem;
}

.device h2,
.device p {
  margin: 0;
}

.device + .device {
  margin-top: 1rem;
}

.device p {
  line-height: 1.5;
  margin-top: 0.35rem;
}

.vacuum-request {
  min-block-size: 1lh;
}

.fan-device {
  align-items: flex-start;
}

.fan-details {
  flex: 1;
  min-width: 0;
}

.fan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

@media (min-width: 52rem) {
  .fan-header {
    justify-content: flex-start;
  }
}

.device-icon {
  display: grid;
  place-items: center;
  flex: 0 0 2.25rem;
  height: 2.5rem;
}

.fan-switch {
  flex-shrink: 0;
  min-height: 44px;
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

.fan {
  position: relative;
  width: 2.25rem;
  height: 2.25rem;
  border: 2px solid currentColor;
  border-radius: 50%;
}

.fan > span {
  position: absolute;
  left: calc(50% - 0.28rem);
  bottom: 50%;
  width: 0.56rem;
  height: 0.76rem;
  border-radius: 75% 45% 65% 15%;
  background: currentColor;
  transform-origin: center bottom;
}

.fan > span:nth-child(2) { rotate: 120deg; }
.fan > span:nth-child(3) { rotate: 240deg; }

.fan::after {
  position: absolute;
  inset: calc(50% - 0.18rem);
  border-radius: 50%;
  background: currentColor;
  content: '';
}
</style>
