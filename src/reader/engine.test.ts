// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReaderEngine } from './engine'

describe('S14 ReaderEngine.setActive idle timer pause', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('produces zero #heightTimer and #watchTimer ticks over 5 s while inactive and resumes cleanly', async () => {
    vi.useFakeTimers()

    const origSetInterval = window.setInterval.bind(window)
    const origSetTimeout = window.setTimeout.bind(window)
    const origClearTimeout = window.clearTimeout.bind(window)

    let intervalTicks = 0
    vi.spyOn(window, 'setInterval').mockImplementation(((cb: TimerHandler, ms?: number) => {
      return origSetInterval(() => {
        intervalTicks += 1
        if (typeof cb === 'function') cb()
      }, ms)
    }) as typeof window.setInterval)

    let rafTicks = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      return origSetTimeout(() => {
        rafTicks += 1
        cb(performance.now())
      }, 16)
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      origClearTimeout(id)
    })

    const host = document.createElement('div')
    document.body.append(host)
    const engine = new ReaderEngine(host)
    // Without an open EPUB archive, let #navigate short-circuit cleanly after #enterScroll arms #heightTimer.
    engine.view.resolveNavigation = () => undefined
    try {
      await engine.setMode('scroll')
      engine.watchExternalScroll(true)

      // Active baseline: both #heightTimer (250 ms) and #watchTimer (rAF) tick.
      vi.advanceTimersByTime(1000)
      expect(intervalTicks).toBeGreaterThanOrEqual(4)
      expect(rafTicks).toBeGreaterThan(0)

      // Pause warm reader behind Library.
      engine.setActive(false)
      intervalTicks = 0
      rafTicks = 0

      // 5,000 ms idle while inactive: strictly 0 ticks.
      vi.advanceTimersByTime(5000)
      expect(intervalTicks).toBe(0)
      expect(rafTicks).toBe(0)

      // Even calling watchExternalScroll(true) while inactive must not arm rAF.
      engine.watchExternalScroll(true)
      vi.advanceTimersByTime(1000)
      expect(intervalTicks).toBe(0)
      expect(rafTicks).toBe(0)

      // Resume warm reader: both timers resume cleanly.
      engine.setActive(true)
      vi.advanceTimersByTime(1000)
      expect(intervalTicks).toBeGreaterThanOrEqual(4)
      expect(rafTicks).toBeGreaterThan(0)
    } finally {
      engine.close()
      host.remove()
    }
  })

  it('does not arm timers when entering scroll mode while inactive or after close', async () => {
    vi.useFakeTimers()

    const origSetInterval = window.setInterval.bind(window)
    const origSetTimeout = window.setTimeout.bind(window)
    const origClearTimeout = window.clearTimeout.bind(window)

    let intervalTicks = 0
    vi.spyOn(window, 'setInterval').mockImplementation(((cb: TimerHandler, ms?: number) => {
      return origSetInterval(() => {
        intervalTicks += 1
        if (typeof cb === 'function') cb()
      }, ms)
    }) as typeof window.setInterval)

    let rafTicks = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      return origSetTimeout(() => {
        rafTicks += 1
        cb(performance.now())
      }, 16)
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      origClearTimeout(id)
    })

    const host = document.createElement('div')
    document.body.append(host)
    const engine = new ReaderEngine(host)
    engine.view.resolveNavigation = () => undefined
    try {
      engine.setActive(false)
      engine.setActive(false) // idempotent
      await engine.setMode('scroll')
      engine.watchExternalScroll(true)

      vi.advanceTimersByTime(5000)
      expect(intervalTicks).toBe(0)
      expect(rafTicks).toBe(0)

      // Activating arms both timers.
      engine.setActive(true)
      vi.advanceTimersByTime(1000)
      expect(intervalTicks).toBeGreaterThanOrEqual(4)
      expect(rafTicks).toBeGreaterThan(0)

      // Closing stops timers and ignores subsequent setActive(true).
      engine.close()
      intervalTicks = 0
      rafTicks = 0
      engine.setActive(true)
      vi.advanceTimersByTime(5000)
      expect(intervalTicks).toBe(0)
      expect(rafTicks).toBe(0)
    } finally {
      engine.close()
      host.remove()
    }
  })
})
