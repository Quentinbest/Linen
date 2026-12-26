// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SEARCH_MARK_RECTS, ReaderEngine, drawSearchMarks } from './engine'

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

describe('F5 search mark SVG rect cap (MAX_SEARCH_MARK_RECTS)', () => {
  const colors = {
    tint: '#ffe082',
    outline: '#f9a825',
    activeTint: '#ffca28',
    activeOutline: '#e65100',
  }

  function makeFakeLayer() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const map = new Map<string, SVGElement>()
    const layer = {
      add(
        key: string,
        range: Range,
        draw: (
          rects: DOMRectList,
          o: { fill: string; stroke: string; width: number },
        ) => SVGElement,
        o: { fill: string; stroke: string; width: number },
      ) {
        if (map.has(key)) this.remove(key)
        const el = draw(range.getClientRects(), o)
        svg.append(el)
        map.set(key, el)
      },
      remove(key: string) {
        const el = map.get(key)
        if (!el) return
        el.remove()
        map.delete(key)
      },
    }
    return { svg, layer }
  }

  function fakeRange(rectCount: number): Range {
    const rects = Array.from(
      { length: rectCount },
      (_, i) => ({ left: i * 10, top: 0, width: 8, height: 12 }) as DOMRect,
    )
    const list = Object.assign(rects, {
      item: (i: number) => rects[i] ?? null,
    }) as unknown as DOMRectList
    return { getClientRects: () => list } as unknown as Range
  }

  it('caps drawn SVG <rect> elements at MAX_SEARCH_MARK_RECTS (200) on a 1,000-hit chapter', () => {
    expect(MAX_SEARCH_MARK_RECTS).toBe(200)
    const { svg, layer } = makeFakeLayer()
    const marks = Array.from({ length: 1_000 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }))
    const { keys, stats } = drawSearchMarks({
      layer,
      previousKeys: [],
      marks,
      active: marks[900],
      colors,
      rangeForMark: () => fakeRange(1),
    })
    const drawnRects = svg.querySelectorAll('rect')
    expect(drawnRects.length).toBeLessThanOrEqual(MAX_SEARCH_MARK_RECTS)
    expect(drawnRects.length).toBe(MAX_SEARCH_MARK_RECTS)
    // Active hit #900 is still drawn on top with accent style even when past the cap.
    expect(keys.at(-1)).toBe('linen-search:active')
    expect(stats.active).toEqual({
      fill: colors.activeTint,
      stroke: colors.activeOutline,
      width: 2,
    })
  })

  it('counts multi-line rects toward the 200-rect chapter budget', () => {
    const { svg, layer } = makeFakeLayer()
    const marks = Array.from({ length: 150 }, (_, i) => ({ start: i * 10, end: i * 10 + 8 }))
    drawSearchMarks({
      layer,
      previousKeys: [],
      marks,
      active: marks[140],
      colors,
      rangeForMark: () => fakeRange(3),
    })
    expect(svg.querySelectorAll('rect').length).toBeLessThanOrEqual(MAX_SEARCH_MARK_RECTS)
  })

  it('removes previous keys cleanly before redrawing so rects never accumulate', () => {
    const { svg, layer } = makeFakeLayer()
    const marks = Array.from({ length: 500 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }))
    const first = drawSearchMarks({
      layer,
      previousKeys: [],
      marks,
      active: marks[0],
      colors,
      rangeForMark: () => fakeRange(1),
    })
    expect(svg.querySelectorAll('rect').length).toBe(MAX_SEARCH_MARK_RECTS)
    drawSearchMarks({
      layer,
      previousKeys: first.keys,
      marks: marks.slice(0, 10),
      active: marks[0],
      colors,
      rangeForMark: () => fakeRange(1),
    })
    expect(svg.querySelectorAll('rect').length).toBe(10)
  })

  it('does not spend the rect budget on zero-rect hidden ranges (e.g. hidden chunks)', () => {
    const { svg, layer } = makeFakeLayer()
    const marks = Array.from({ length: 203 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }))
    const { keys, stats } = drawSearchMarks({
      layer,
      previousKeys: [],
      marks,
      active: null,
      colors,
      rangeForMark: (start) => fakeRange(start < 400 ? 0 : 1),
    })
    expect(stats.drawn).toBe(3)
    expect(keys).toEqual(['linen-search:200', 'linen-search:201', 'linen-search:202'])
    expect(svg.querySelectorAll('rect').length).toBe(3)
  })
})
