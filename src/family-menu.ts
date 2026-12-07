const dayMs = 86_400_000
// The original Site starts the rotation with 小獺獺 on 2026-10-26.
const rotationStart = Date.UTC(2026, 9, 26)

export function familyMenuDay(date: string, offset = 0) {
  const time = Date.parse(date + 'T00:00:00Z') + offset * dayMs
  const turn = (time - rotationStart) / dayMs
  return { time, member: ((turn % 3) + 3) % 3 as 0 | 1 | 2 }
}
