<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { taipeiDate } from '../shared/ledger.ts'
import { familyMenuDay } from './family-menu.ts'
import ZhuyinText from './ZhuyinText.vue'
import child from './assets/family-menu/child.webp'
import dad from './assets/family-menu/dad.webp'
import mom from './assets/family-menu/mom.webp'
import food from './assets/family-menu/food.webp'

const family = [
  { name: '小獺獺', portrait: child },
  { name: '爸爸', portrait: dad },
  { name: '媽媽', portrait: mom },
] as const
const dateFormat = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'UTC', month: 'long', day: 'numeric', weekday: 'long',
})
const shortDateFormat = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'UTC', month: 'numeric', day: 'numeric',
})
const relativeDays = ['今天', '明天', '後天']
const today = ref(taipeiDate(new Date()))
const selected = ref(today.value)
const replay = ref(0)
const loading = ref(true)
const portrait = ref('')
let clock: number

const captain = computed(() => family[familyMenuDay(selected.value).member])
const schedule = computed(() => relativeDays.map((label, offset) => {
  const { time, member } = familyMenuDay(selected.value, offset)
  return { ...family[member], label: selected.value === today.value ? label : shortDateFormat.format(time) }
}))

function refreshToday() {
  const date = taipeiDate(new Date())
  if (selected.value === today.value) selected.value = date
  today.value = date
}

function returnToToday() {
  refreshToday()
  selected.value = today.value
  replay.value++
}

function selectDate(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  if (input.validity.valid && input.value) selected.value = input.value
  else input.value = selected.value
}

watch([selected, replay], async (_value, _previous, onCleanup) => {
  loading.value = true
  portrait.value = ''
  const image = new Image()
  image.src = captain.value.portrait
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  let active = true
  let delay: number
  onCleanup(() => {
    active = false
    window.clearTimeout(delay)
  })
  const [ready] = await Promise.all([
    image.decode().then(() => true, () => false),
    new Promise<void>((resolve) => { delay = window.setTimeout(resolve, reducedMotion ? 0 : 650) }),
  ])
  if (!active) return
  if (ready) portrait.value = image.src
  loading.value = false
}, { immediate: true })

onMounted(() => {
  clock = window.setInterval(refreshToday, 15_000)
  document.addEventListener('visibilitychange', refreshToday)
})
onUnmounted(() => {
  window.clearInterval(clock)
  document.removeEventListener('visibilitychange', refreshToday)
})
</script>

<template>
  <main class="page family-menu-page">
    <div class="family-menu">
      <header class="intro">
        <h1><ZhuyinText text="今天誰點菜？" /></h1>
        <img :src="food" alt="" width="72" height="72">
      </header>

      <section class="captain" aria-labelledby="captain-heading">
        <div class="captain-picture" aria-hidden="true">
          <img v-if="portrait" :src="portrait" alt="" width="160" height="160">
          <span v-else-if="loading" class="loading-star">✦</span>
        </div>
        <div class="captain-details">
          <time :datetime="selected">{{ dateFormat.format(familyMenuDay(selected).time) }}</time>
          <h2 id="captain-heading"><ZhuyinText :text="selected === today ? '今日點菜隊長' : '點菜隊長'" /></h2>
          <div class="result" aria-live="polite" aria-atomic="true">
            <p v-if="loading" class="loading-message">準備揭曉囉…</p>
            <p v-else class="captain-name"><ZhuyinText :text="captain.name + '選！'" /></p>
          </div>
        </div>
        <div v-if="!loading" class="celebration" aria-hidden="true">
          <span>✦</span><span>✧</span><span>✦</span>
        </div>
      </section>
      <button class="replay" type="button" :disabled="loading" @click="replay++">再揭曉一次</button>

      <section class="schedule" aria-labelledby="rotation-heading">
        <h2 id="rotation-heading"><ZhuyinText text="幸福輪流轉" /></h2>
        <ol class="days">
          <li v-for="day in schedule" :key="day.label">
            <span>{{ day.label }}</span>
            <img :src="day.portrait" alt="" width="72" height="72">
            <strong><ZhuyinText :text="day.name" /></strong>
          </li>
        </ol>
        <div class="lookup">
          <label for="family-menu-date">查詢日期</label>
          <div class="date-controls">
            <input id="family-menu-date" type="date" min="0001-01-01" max="9999-12-31" :value="selected" @change="selectDate">
            <button class="today" type="button" @click="returnToToday">回到今天</button>
          </div>
        </div>
      </section>
      <p class="timezone">依台灣時間，每天換一位點菜隊長。</p>
    </div>
  </main>
</template>

<style scoped>
.family-menu-page { margin-block: 1rem; }
.family-menu {
  margin-inline: auto;
  max-width: 37rem;
  padding: clamp(.75rem, 3vw, 1.5rem);
  border: 1px solid var(--panel-border);
  border-radius: 1.25rem;
  background: var(--el-color-primary-light-9);
}
.intro {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .25rem;
  margin-bottom: .75rem;
}
.intro h1 { margin: 0; font-size: clamp(1.2rem, 5.6vw, 2rem); color: var(--el-color-primary-dark-2); }
.intro img { flex: none; width: clamp(2.25rem, 12vw, 4.5rem); height: auto; }
.captain {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-height: 10rem;
  padding: .75rem;
  gap: .5rem;
  border: 1px solid var(--panel-border);
  border-radius: 1rem;
  background: white;
  box-shadow: 0 .25rem 0 var(--el-color-primary-light-8);
}
.captain-picture {
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  max-width: 10rem;
  aspect-ratio: 1;
  margin-inline: auto;
  border-radius: 50%;
  background: var(--el-color-primary-light-9);
}
.captain-picture img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  animation: reveal .45s ease-out both;
}
.loading-star { font-size: 2rem; color: var(--el-color-primary); animation: twinkle .65s ease-in-out infinite alternate; }
.captain-details { text-align: center; }
.captain-details time { font-size: .875rem; font-weight: 600; }
.captain-details h2 { margin: .55rem 0 .25rem; font-size: .875rem; }
.result { min-height: 2.5rem; display: grid; align-items: center; }
.captain-name, .loading-message { margin: 0; }
.captain-name { font-size: clamp(1.2rem, 4.9vw, 2rem); font-weight: 800; color: var(--el-color-primary); }
.loading-message { font-size: .875rem; }
.celebration { position: absolute; inset: 0; overflow: hidden; border-radius: inherit; pointer-events: none; }
.celebration span { position: absolute; bottom: 10%; left: 12%; color: var(--el-color-primary); animation: rise .8s ease-out both; }
.celebration span:nth-child(2) { left: 37%; color: var(--el-color-primary-light-3); animation-delay: .09s; }
.celebration span:nth-child(3) { left: 56%; color: var(--el-color-primary-light-5); animation-delay: .18s; }
@keyframes rise { from { opacity: 1; transform: scale(.6); } to { opacity: 0; transform: translateY(-7rem) scale(1.3); } }
@keyframes reveal { from { opacity: 0; transform: scale(.82) rotate(-9deg); } }
@keyframes twinkle { to { opacity: .5; transform: scale(.7); } }
button, input { font: inherit; min-height: 44px; }
button { cursor: pointer; font-weight: 700; }
.replay {
  width: 100%;
  margin-top: 1rem;
  padding: .5rem;
  border: 0;
  border-radius: .75rem;
  color: white;
  background: var(--el-color-primary);
}
.replay:enabled:hover { background: var(--el-color-primary-dark-2); }
.replay:disabled { cursor: default; background: var(--el-color-primary-light-8); color: var(--el-color-primary-dark-2); }
.schedule { margin-top: 1.25rem; }
.schedule h2 { margin: 0 0 .5rem; font-size: 1.125rem; }
.days {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: .35rem;
  margin: 0;
  padding: 0;
  list-style: none;
}
.days li {
  display: grid;
  justify-items: center;
  gap: .125rem;
  padding: .5rem .125rem;
  text-align: center;
  border: 1px solid var(--panel-border);
  border-radius: .75rem;
  background: white;
  font-size: .875rem;
}
.days li:first-child { border-color: var(--el-color-primary-light-3); background: var(--el-color-primary-light-8); }
.days img { width: 100%; max-width: 4.5rem; height: 4.5rem; object-fit: contain; }
.days strong { font-size: 1rem; }
.lookup { display: grid; gap: .375rem; margin-top: 1rem; }
.lookup label { font-size: .875rem; font-weight: 700; }
.date-controls { display: flex; flex-wrap: wrap; gap: .5rem; }
.lookup input {
  flex: 1;
  min-width: 0;
  padding: .375rem .5rem;
  border: 1px solid var(--el-color-primary-light-3);
  border-radius: .5rem;
  background: white;
  color: inherit;
}
.today {
  padding: .375rem .625rem;
  border: 0;
  border-radius: .5rem;
  background: var(--el-color-primary-light-8);
  color: var(--el-color-primary-dark-2);
}
.today:hover { background: var(--el-color-primary-light-7); }
.timezone { margin: .75rem 0 0; font-size: .875rem; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
@media (min-width: 38rem) {
  .captain { grid-template-columns: 1fr 1fr; }
  .days { gap: .75rem; }
}
@media (prefers-reduced-motion: reduce) {
  .celebration { display: none; }
  .captain-picture img, .loading-star { animation: none; }
}
</style>
