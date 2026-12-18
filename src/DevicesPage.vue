<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, virtualVacuum, type VacuumButton } from '../shared/virtual-vacuum.ts'

const on = ref<boolean>()
const lastButton = ref<VacuumButton | null>()
const error = ref('')
const status = computed(() => error.value || (
  on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈'
))
const vacuumStatus = computed(() => {
  if (error.value) return error.value
  switch (lastButton.value) {
    case 'start': return '已按下「開始掃地」'
    case 'dock': return '已按下「開始回充」'
    case null: return '等待指令'
    default: return '讀取中…'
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
    } | null
    const button = data?.vacuum?.lastButton
    if (data?.light?.id !== testLight.id || typeof data.light.on !== 'boolean' ||
      data.vacuum?.id !== virtualVacuum.id || (button !== null && !isVacuumButton(button))) {
      throw new Error('Invalid device state')
    }
    if (!controller.signal.aborted) {
      on.value = data.light.on
      lastButton.value = button
      error.value = ''
    }
  } catch {
    if (!controller.signal.aborted) {
      on.value = undefined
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
      <span v-if="on !== undefined" class="bulb" :class="{ lit: on }" aria-hidden="true"></span>
      <div>
        <h2 id="test-light-heading">{{ testLight.name }}</h2>
        <p role="status">{{ status }}</p>
      </div>
    </section>
    <section class="device" aria-labelledby="vacuum-heading">
      <span class="vacuum" aria-hidden="true"></span>
      <div>
        <h2 id="vacuum-heading">虛擬{{ virtualVacuum.name }}</h2>
        <p role="status">{{ vacuumStatus }}</p>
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
  flex: 0 0 auto;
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
