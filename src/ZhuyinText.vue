<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ text: string }>()

const readings: Record<string, string> = {
  今: 'ㄐㄧㄣ', 天: 'ㄊㄧㄢ', 誰: 'ㄕㄟˊ', 點: 'ㄉㄧㄢˇ', 菜: 'ㄘㄞˋ',
  日: 'ㄖˋ', 隊: 'ㄉㄨㄟˋ', 長: 'ㄓㄤˇ', 小: 'ㄒㄧㄠˇ', 獺: 'ㄊㄚˋ',
  爸: 'ㄅㄚˋ', 媽: 'ㄇㄚ', 選: 'ㄒㄩㄢˇ',
  幸: 'ㄒㄧㄥˋ', 福: 'ㄈㄨˊ', 輪: 'ㄌㄨㄣˊ', 流: 'ㄌㄧㄡˊ', 轉: 'ㄓㄨㄢˇ',
}

const characters = computed(() => Array.from(props.text, (character, index) => {
  let reading = readings[character] ?? ''
  if ((character === '爸' || character === '媽') && props.text[index - 1] === character) {
    reading = reading.replace(/ˋ$/, '') + '˙'
  }
  const tone = reading.match(/[ˊˇˋ˙]$/)?.[0]
  return { character, sounds: tone ? reading.slice(0, -1) : reading, tone }
}))
</script>

<template>
  <span class="zhuyin-text">
    <template v-for="({ character, sounds, tone }, index) in characters" :key="index">
      <ruby v-if="sounds">{{ character }}<rt aria-hidden="true">
        <span class="sounds">{{ sounds }}</span>
        <span v-if="tone" class="tone" :class="{ neutral: tone === '˙' }">{{ tone }}</span>
      </rt></ruby>
      <template v-else>{{ character }}</template>
    </template>
  </span>
</template>

<style scoped>
.zhuyin-text { white-space: nowrap; }
ruby { display: inline-flex; align-items: center; vertical-align: middle; }
rt {
  display: inline-block;
  position: relative;
  margin-inline: .1em .65em;
  font-size: .36em;
  line-height: 1;
  font-weight: 500;
}
.sounds { display: block; writing-mode: vertical-rl; text-orientation: upright; }
.tone { position: absolute; left: 100%; top: 50%; transform: translateY(-50%); }
.neutral { left: 50%; top: -.55em; transform: translateX(-50%); }
</style>
