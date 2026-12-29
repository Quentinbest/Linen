import { describe, expect, it } from 'vitest'
import {
  COPY_MORPH_MS,
  COPY_PILL_MS,
  clampCopyPillPosition,
  createTransientTimer,
} from './copyFeedback'

function makeManualClock() {
  let nextId = 1
  const pending = new Map<number, { fn: () => void; ms: number }>()
  const cleared: number[] = []
  return {
    scheduler: {
      setTimeout(fn: () => void, ms: number) {
        const id = nextId++
        pending.set(id, { fn, ms })
        return id
      },
      clearTimeout(id: number) {
        cleared.push(id)
        pending.delete(id)
      },
    },
    pending,
    cleared,
    fire(id: number) {
      const entry = pending.get(id)
      if (!entry) return false
      pending.delete(id)
      entry.fn()
      return true
    },
  }
}

describe('clampCopyPillPosition', () => {
  it('centers the pill on the anchor when inside the viewport', () => {
    expect(clampCopyPillPosition({ x: 400, y: 200 }, 1000, 80, 28)).toEqual({
      left: 360,
      top: 186,
    })
  })

  it('clamps to the left margin near the left edge', () => {
    expect(clampCopyPillPosition({ x: 10, y: 120 }, 1000, 80, 28)).toEqual({
      left: 12,
      top: 106,
    })
  })

  it('clamps to the right margin near the right edge', () => {
    expect(clampCopyPillPosition({ x: 990, y: 120 }, 1000, 80, 28)).toEqual({
      left: 908,
      top: 106,
    })
  })

  it('clamps to the top margin near the top edge', () => {
    expect(clampCopyPillPosition({ x: 300, y: 8 }, 1000, 80)).toEqual({
      left: 260,
      top: 12,
    })
  })

  it('pins to the left margin on a narrow viewport', () => {
    expect(clampCopyPillPosition({ x: 40, y: 100 }, 90, 100, 30)).toEqual({
      left: 12,
      top: 85,
    })
  })
})

describe('createTransientTimer', () => {
  it('fires after the scheduled duration', () => {
    const clock = makeManualClock()
    const timer = createTransientTimer(clock.scheduler)
    let fired = 0

    timer.schedule(COPY_PILL_MS, () => {
      fired += 1
    })

    expect(clock.pending.get(1)?.ms).toBe(COPY_PILL_MS)
    expect(fired).toBe(0)
    expect(clock.fire(1)).toBe(true)
    expect(fired).toBe(1)
    expect(clock.pending.size).toBe(0)
  })

  it('cancels the prior pending timer on rapid re-trigger', () => {
    const clock = makeManualClock()
    const timer = createTransientTimer(clock.scheduler)
    const calls: string[] = []

    timer.schedule(COPY_MORPH_MS, () => calls.push('first'))
    timer.schedule(COPY_MORPH_MS, () => calls.push('second'))

    expect(clock.cleared).toEqual([1])
    expect(clock.fire(1)).toBe(false)
    expect(clock.fire(2)).toBe(true)
    expect(calls).toEqual(['second'])
  })

  it('cancels cleanly before expiry and tolerates repeated cancel calls', () => {
    const clock = makeManualClock()
    const timer = createTransientTimer(clock.scheduler)
    let fired = 0

    timer.schedule(COPY_PILL_MS, () => {
      fired += 1
    })
    timer.cancel()
    timer.cancel()

    expect(clock.cleared).toEqual([1])
    expect(clock.pending.size).toBe(0)
    expect(clock.fire(1)).toBe(false)
    expect(fired).toBe(0)
  })
})
