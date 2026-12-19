<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fan } from '../shared/fan.ts'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, vacuum, type VacuumButton } from '../shared/vacuum.ts'

const on = ref<boolean>()
const fanOn = ref<boolean | null>()
const lastButton = ref<VacuumButton | null>()
const error = ref('')
const status = computed(() => error.value || (
  on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈'
))
const fanStatus = computed(() => error.value || (
  fanOn.value === undefined ? '讀取中…' : fanOn.value === null ? '尚無狀態回報' : fanOn.value ? '開啟' : '關閉'
))
const vacuumRequest = computed(() => {
  switch (lastButton.value) {
    case 'start': return '已請求啟停'
    case 'dock': return '已請求回充'
    default: return ''
  }
})
let timer: number | undefined
let pending: AbortController | undefined
let mounted = false

async function refresh() {
  if (!mounted || document.hidden || pending) return
  const controller = new AbortController()
  pending = controller
  try {
    const response = await fetch('/api/devices', { cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw new Error('Unable to read devices')
    const data = await response.json() as {
      light?: { id?: unknown; on?: unknown }; vacuum?: { id?: unknown; lastButton?: unknown }
      fan?: { id?: unknown; on?: unknown }
    } | null
    const button = data?.vacuum?.lastButton
    if (data?.light?.id !== testLight.id || typeof data.light.on !== 'boolean' ||
      data.vacuum?.id !== vacuum.id || (button !== null && !isVacuumButton(button)) ||
      data.fan?.id !== fan.id || (data.fan.on !== null && typeof data.fan.on !== 'boolean')) {
      throw new Error('Invalid device state')
    }
    if (!controller.signal.aborted) {
      on.value = data.light.on
      fanOn.value = data.fan.on
      lastButton.value = button
      error.value = ''
    }
  } catch {
    if (!controller.signal.aborted) {
      on.value = undefined
      fanOn.value = undefined
      lastButton.value = undefined
      error.value = '無法讀取裝置狀態。'
    }
  } finally {
    pending = undefined
    if (mounted && !document.hidden) {
      if (controller.signal.aborted) void refresh()
      else timer = window.setTimeout(refresh, 2000)
    }
  }
}

function stop() {
  window.clearTimeout(timer)
  pending?.abort()
}

function visibilityChanged() {
  if (document.hidden) stop()
  else void refresh()
}

onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', visibilityChanged)
  void refresh()
})

onUnmounted(() => {
  mounted = false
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
        <p v-if="vacuumRequest">{{ vacuumRequest }}</p>
      </div>
    </section>
    <section class="device" aria-labelledby="fan-heading">
      <span class="device-icon" aria-hidden="true">
        <span class="fan"><span></span><span></span><span></span></span>
      </span>
      <div>
        <h2 id="fan-heading">{{ fan.name }}</h2>
        <p role="status">{{ fanStatus }}</p>
      </div>
    </section>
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
  margin-top: 0.35rem;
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
