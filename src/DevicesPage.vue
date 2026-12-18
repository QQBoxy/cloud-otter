<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { testLight } from '../shared/test-light.ts'

const on = ref<boolean>()
const error = ref('')
const status = computed(() => error.value || (
  on.value === undefined ? '讀取中…' : on.value ? '已開燈' : '已關燈'
))
let timer: number | undefined
let pending: AbortController | undefined
let mounted = false

async function refresh() {
  if (!mounted || document.hidden || pending) return
  const controller = new AbortController()
  pending = controller
  try {
    const response = await fetch(testLight.path, { cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw new Error('Unable to read test light')
    const light: unknown = await response.json()
    if (!light || typeof light !== 'object' || !('id' in light) || light.id !== testLight.id ||
      !('on' in light) || typeof light.on !== 'boolean') throw new Error('Invalid test light state')
    if (!controller.signal.aborted) {
      on.value = light.on
      error.value = ''
    }
  } catch {
    if (!controller.signal.aborted) {
      on.value = undefined
      error.value = '無法讀取測試燈狀態。'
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
</style>
