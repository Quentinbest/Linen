import { describe, expect, it, vi } from 'vitest'
import {
  createMountScope,
  DEFAULT_READING_PACE,
  parseReadingPace,
  runScrollSlide,
} from './lifecycle'

describe('D1 createMountScope', () => {
  it('aborts signal and runs cleanups once in LIFO order on dispose', () => {
    const scope = createMountScope()
    const order: string[] = []
    expect(scope.isDisposed()).toBe(false)
    expect(scope.signal.aborted).toBe(false)

    scope.addCleanup(() => order.push('first'))
    scope.addCleanup(() => order.push('second'))
    scope.addCleanup(() => order.push('third'))

    scope.dispose()
    expect(scope.isDisposed()).toBe(true)
    expect(scope.signal.aborted).toBe(true)
    expect(order).toEqual(['third', 'second', 'first'])

    // Idempotent: second dispose is a no-op.
    scope.dispose()
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('runs every remaining cleanup even if one throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const scope = createMountScope()
      const ran: string[] = []
      scope.addCleanup(() => ran.push('first'))
      scope.addCleanup(() => {
        ran.push('throws')
        throw new Error('boom')
      })
      scope.addCleanup(() => ran.push('third'))

      expect(() => scope.dispose()).not.toThrow()
      expect(ran).toEqual(['third', 'throws', 'first'])
    } finally {
      warn.mockRestore()
    }
  })

  it('executes cleanups added after dispose immediately instead of leaking them', () => {
    const scope = createMountScope()
    scope.dispose()

    const late = vi.fn()
    scope.addCleanup(late)
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('aborts in-flight async mount work cleanly when unmounted before resolution', async () => {
    const scope = createMountScope()
    let resolveListen!: (unlisten: () => void) => void
    const listenPromise = new Promise<() => void>((r) => {
      resolveListen = r
    })
    const unlisten = vi.fn()
    let attachedAfterAwait = false

    const mountTask = (async () => {
      const off = await listenPromise
      scope.addCleanup(off)
      if (scope.isDisposed()) return
      attachedAfterAwait = true
    })()

    // Unmount happens before the async listen() resolves.
    scope.dispose()
    resolveListen(unlisten)
    await mountTask

    expect(unlisten).toHaveBeenCalledTimes(1)
    expect(attachedAfterAwait).toBe(false)
  })
})

describe('parseReadingPace', () => {
  it('parses valid saved reading pace JSON including zero readMs', () => {
    expect(parseReadingPace(JSON.stringify({ wpm: 310, readMs: 420_000 }))).toEqual({
      wpm: 310,
      readMs: 420_000,
    })
    expect(parseReadingPace(JSON.stringify({ wpm: 250, readMs: 0 }))).toEqual({
      wpm: 250,
      readMs: 0,
    })
  })

  it('returns safe fallback for corrupt, missing, non-object, or out-of-bounds values', () => {
    const fallback = { wpm: 240, readMs: 0 }
    for (const bad of [
      null,
      undefined,
      '',
      '{bad',
      'null',
      '[]',
      '42',
      '{}',
      '{"wpm":300}',
      '{"readMs":100}',
      '{"wpm":0,"readMs":100}',
      '{"wpm":-50,"readMs":100}',
      '{"wpm":50000,"readMs":100}',
      '{"wpm":300,"readMs":-1}',
      '{"wpm":"300","readMs":100}',
      '{"wpm":300,"readMs":null}',
    ]) {
      expect(parseReadingPace(bad, fallback)).toEqual(fallback)
    }
    expect(parseReadingPace('{bad')).toEqual(DEFAULT_READING_PACE)
  })
})

describe('B8 runScrollSlide race guard', () => {
  interface FakeSlot {
    id: string
    view: string
  }

  it('commits a fresh forward slide and clears busy', async () => {
    const state = {
      closed: false,
      mode: 'scroll',
      seq: 1,
      slots: [
        { id: 'u0', view: 'v0' },
        { id: 'u1', view: 'v1' },
      ] as FakeSlot[],
    }
    const busyLog: boolean[] = []
    const placed: number[] = []

    const result = await runScrollSlide({
      index: 1,
      readState: () => state,
      adjacentUnit: () => 'u2',
      pickView: () => ({ view: 'v2', recycled: false }),
      loadUnit: async (view, unit) => ({ id: unit, view }),
      placeSlots: (anchor) => placed.push(anchor),
      setBusy: (b) => busyLog.push(b),
    })

    expect(result).toBe('applied')
    expect(state.slots.map((s) => s.id)).toEqual(['u0', 'u1', 'u2'])
    expect(placed).toEqual([1])
    expect(busyLog).toEqual([true, false])
  })

  it('discards stale completion when stackSeq advances during loadUnit', async () => {
    const initialSlots: FakeSlot[] = [
      { id: 'u0', view: 'v0' },
      { id: 'u1', view: 'v1' },
    ]
    const state = {
      closed: false,
      mode: 'scroll',
      seq: 1,
      slots: initialSlots,
    }
    const busyLog: boolean[] = []
    const placed: number[] = []
    let finishLoad!: (slot: FakeSlot) => void

    const slidePromise = runScrollSlide({
      index: 1,
      readState: () => state,
      adjacentUnit: () => 'u2',
      pickView: () => ({ view: 'v2', recycled: false }),
      loadUnit: () =>
        new Promise<FakeSlot>((r) => {
          finishLoad = r
        }),
      placeSlots: (anchor) => placed.push(anchor),
      setBusy: (b) => busyLog.push(b),
    })

    // Simulate a concurrent navigation superseding the stack while loadUnit is in flight.
    state.seq = 2
    state.slots = [{ id: 'u9', view: 'v0' }]
    finishLoad({ id: 'u2', view: 'v2' })

    const result = await slidePromise
    expect(result).toBe('stale')
    expect(state.slots.map((s) => s.id)).toEqual(['u9'])
    expect(initialSlots.map((s) => s.id)).toEqual(['u0', 'u1'])
    expect(placed).toEqual([])
    // Must NOT clear busy owned by the newer navigation.
    expect(busyLog).toEqual([true])
  })

  it('discards stale completion when slots array is replaced or engine closes during loadUnit', async () => {
    const state = {
      closed: false,
      mode: 'scroll',
      seq: 3,
      slots: [{ id: 'u0', view: 'v0' }] as FakeSlot[],
    }
    const placed: number[] = []
    let finishLoad!: (slot: FakeSlot) => void

    const slidePromise = runScrollSlide({
      index: 0,
      readState: () => state,
      adjacentUnit: () => 'u1',
      pickView: () => ({ view: 'v1', recycled: false }),
      loadUnit: () =>
        new Promise<FakeSlot>((r) => {
          finishLoad = r
        }),
      placeSlots: (anchor) => placed.push(anchor),
      setBusy: () => {},
    })

    state.closed = true
    finishLoad({ id: 'u1', view: 'v1' })

    expect(await slidePromise).toBe('stale')
    expect(state.slots.map((s) => s.id)).toEqual(['u0'])
    expect(placed).toEqual([])
  })

  it('commits a backward slide with view recycling and discards if mode leaves scroll mid-load', async () => {
    const state = {
      closed: false,
      mode: 'scroll',
      seq: 5,
      slots: [
        { id: 'u1', view: 'v1' },
        { id: 'u2', view: 'v2' },
        { id: 'u3', view: 'v3' },
      ] as FakeSlot[],
    }
    const placed: number[] = []
    const applied = await runScrollSlide({
      index: 0,
      readState: () => state,
      adjacentUnit: () => 'u0',
      pickView: (slots) => ({ view: slots[slots.length - 1].view, recycled: true }),
      loadUnit: async (view, unit) => ({ id: unit, view }),
      placeSlots: (anchor) => placed.push(anchor),
      setBusy: () => {},
    })
    expect(applied).toBe('applied')
    expect(state.slots.map((s) => s.id)).toEqual(['u0', 'u1', 'u2'])
    expect(placed).toEqual([1])

    // Now switch out of scroll mode mid-load and verify stale result is discarded.
    let finishLoad!: (slot: FakeSlot) => void
    const busyLog: boolean[] = []
    const modeRace = runScrollSlide({
      index: 2,
      readState: () => state,
      adjacentUnit: () => 'u3',
      pickView: () => ({ view: 'v0', recycled: false }),
      loadUnit: () =>
        new Promise<FakeSlot>((r) => {
          finishLoad = r
        }),
      placeSlots: (anchor) => placed.push(anchor),
      setBusy: (b) => busyLog.push(b),
    })
    state.mode = 'pages'
    finishLoad({ id: 'u3', view: 'v0' })

    expect(await modeRace).toBe('stale')
    expect(state.slots.map((s) => s.id)).toEqual(['u0', 'u1', 'u2'])
    expect(placed).toEqual([1])
    expect(busyLog).toEqual([true])
  })

  it('excludes recycled slot while loadUnit is in flight and restores it if loadUnit rejects', async () => {
    const state = {
      closed: false,
      mode: 'scroll',
      seq: 9,
      slots: [
        { id: 'A', view: 'vA' },
        { id: 'B', view: 'vB' },
        { id: 'C', view: 'vC' },
      ] as FakeSlot[],
    }
    const placed: number[] = []
    const busyLog: boolean[] = []
    let slotsDuringLoad: string[] = []

    await expect(
      runScrollSlide({
        index: 2,
        readState: () => state,
        adjacentUnit: () => 'D',
        pickView: (slots) => ({ view: slots[0].view, recycled: true }),
        loadUnit: async () => {
          slotsDuringLoad = state.slots.map((s) => s.id)
          throw new Error('damaged chapter')
        },
        placeSlots: (anchor) => placed.push(anchor),
        setBusy: (b) => busyLog.push(b),
      }),
    ).rejects.toThrow('damaged chapter')

    expect(slotsDuringLoad).toEqual(['B', 'C'])
    expect(state.slots.map((s) => s.id)).toEqual(['A', 'B', 'C'])
    expect(placed).toEqual([])
    expect(busyLog).toEqual([true, false])
  })
})
