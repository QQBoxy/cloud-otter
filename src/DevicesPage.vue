<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import 'element-plus/es/components/button/style/css'
import { testLight } from '../shared/test-light.ts'
import { isVacuumButton, virtualVacuum, type VacuumButton } from '../shared/virtual-vacuum.ts'
import { ApiError, request } from './request'

const on = ref<boolean>()
const lastButton = ref<VacuumButton | null>()
const error = ref('')
const controlError = ref('')
const activeControl = ref<string>()
const status = computed(() => error.value || (
  on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈'
))
const vacuumStatus = computed(() => {
  if (error.value) return error.value
  switch (lastButton.value) {
    case 'start': return 'Broker 已接受「啟停」'
    case 'dock': return 'Broker 已接受「開始回充」'
    case null: return '等待指令'
    default: return '讀取中…'
  }
})
let timer: number | undefined
let pending: AbortController | undefined
let mounted = false

async function refresh() {
  if (!mounted || document.hidden || pending || activeControl.value) return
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

async function control(label: string, path: string, method: 'PATCH' | 'POST', body: object) {
  if (activeControl.value) return
  activeControl.value = label
  controlError.value = ''
  stop()
  try {
    await request(path, method, body)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) {
      window.location.replace('/login')
      return
    }
    controlError.value = cause instanceof Error ? cause.message : '目前無法控制裝置。'
  } finally {
    activeControl.value = undefined
    void refresh()
  }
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
    <p v-if="controlError" role="alert">{{ controlError }}</p>
    <section class="device" aria-labelledby="test-light-heading">
      <span v-if="on !== undefined" class="bulb" :class="{ lit: on }" aria-hidden="true"></span>
      <div>
        <h2 id="test-light-heading">{{ testLight.name }}</h2>
        <p role="status">{{ status }}</p>
        <div class="device-actions">
          <ElButton :disabled="!!activeControl" :loading="activeControl === '開燈'"
            @click="control('開燈', testLight.path, 'PATCH', { on: true })">開燈</ElButton>
          <ElButton :disabled="!!activeControl" :loading="activeControl === '關燈'"
            @click="control('關燈', testLight.path, 'PATCH', { on: false })">關燈</ElButton>
        </div>
      </div>
    </section>
    <section class="device" aria-labelledby="vacuum-heading">
      <span class="vacuum" aria-hidden="true"></span>
      <div>
        <h2 id="vacuum-heading">{{ virtualVacuum.name }}</h2>
        <p role="status">{{ vacuumStatus }}</p>
        <div class="device-actions">
          <ElButton :disabled="!!activeControl" :loading="activeControl === '啟停'"
            @click="control('啟停', virtualVacuum.pressesPath, 'POST', { button: 'start' })">啟停</ElButton>
          <ElButton :disabled="!!activeControl" :loading="activeControl === '開始回充'"
            @click="control('開始回充', virtualVacuum.pressesPath, 'POST', { button: 'dock' })">開始回充</ElButton>
        </div>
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

.device-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.device-actions :deep(.el-button) {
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
