export const nightLightTopics = {
  power: { input: 'nightlight/switch/inTopic', output: 'nightlight/switch/outTopic' },
  brightness: { input: 'nightlight/brightness/inTopic', output: 'nightlight/brightness/outTopic' },
} as const
