// D1, B8, S14: reader lifecycle guards, boundary parsing and scroll-stack slide coordination.

import { DEFAULT_WPM } from './pace'

export interface MountScope {
  readonly signal: AbortSignal
  isDisposed(): boolean
  addCleanup(fn: () => void): void
  dispose(): void
}

/**
 * D1: scoped cleanup manager for async component mounts.
 * `dispose()` is idempotent, aborts `signal`, and runs cleanups in LIFO order.
 * Any cleanup registered after `dispose()` executes immediately so late awaits never leak.
 */
export function createMountScope(): MountScope {
  const controller = new AbortController()
  const cleanups: (() => void)[] = []
  let disposed = false

  const runCleanup = (fn: () => void) => {
    try {
      fn()
    } catch (err) {
      console.warn('reader mount cleanup failed', err)
    }
  }

  return {
    get signal() {
      return controller.signal
    },
    isDisposed() {
      return disposed
    },
    addCleanup(fn: () => void) {
      if (disposed) {
        runCleanup(fn)
        return
      }
      cleanups.push(fn)
    },
    dispose() {
      if (disposed) return
      disposed = true
      controller.abort()
      while (cleanups.length > 0) {
        runCleanup(cleanups.pop()!)
      }
    },
  }
}

export interface SavedReadingPace {
  wpm: number
  readMs: number
}

export const DEFAULT_READING_PACE: SavedReadingPace = {
  wpm: DEFAULT_WPM,
  readMs: 0,
}

const MAX_WPM = 10_000

/**
 * Boundary parser for the persisted `readingPace` setting.
 * Returns a fresh copy of `fallback` on malformed JSON or invalid/out-of-bounds fields.
 */
export function parseReadingPace(
  raw: string | null | undefined,
  fallback: SavedReadingPace = DEFAULT_READING_PACE,
): SavedReadingPace {
  if (!raw) return { ...fallback }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...fallback }
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !('wpm' in parsed) ||
    !('readMs' in parsed)
  ) {
    return { ...fallback }
  }
  const { wpm, readMs } = parsed
  if (
    typeof wpm !== 'number' ||
    !Number.isFinite(wpm) ||
    wpm <= 0 ||
    wpm > MAX_WPM ||
    typeof readMs !== 'number' ||
    !Number.isFinite(readMs) ||
    readMs < 0
  ) {
    return { ...fallback }
  }
  return { wpm, readMs }
}

export interface ScrollSlideState<TSlot> {
  closed: boolean
  mode: string
  seq: number
  slots: TSlot[]
}

/**
 * B8: coordinate an async Scroll-mode stack slide with a sequence/identity staleness guard.
 * Captures `seq` and `slots` before `loadUnit`; if the stack was superseded, switched out
 * of scroll mode, or closed while loading, the stale result is discarded without mutating
 * the new stack or clearing its busy flag.
 */
export async function runScrollSlide<TSlot, TView, TUnit>(opts: {
  index: number
  readState: () => ScrollSlideState<TSlot>
  adjacentUnit: (dir: 1 | -1, edge: TSlot) => TUnit | null
  pickView: (slots: TSlot[], forward: boolean) => { view: TView; recycled: boolean }
  loadUnit: (view: TView, unit: TUnit) => Promise<TSlot>
  placeSlots: (anchor: number) => void
  setBusy: (busy: boolean) => void
}): Promise<'applied' | 'noop' | 'stale'> {
  const start = opts.readState()
  const seq = start.seq
  const slots = start.slots
  const stale = () => {
    const now = opts.readState()
    return now.closed || now.mode !== 'scroll' || now.seq !== seq || now.slots !== slots
  }
  if (stale()) return 'noop'
  const forward = opts.index === slots.length - 1
  const backward = opts.index === 0
  if (!forward && !backward) return 'noop'
  const edge = slots[opts.index]
  if (!edge) return 'noop'
  const unit = opts.adjacentUnit(forward ? 1 : -1, edge)
  if (!unit) return 'noop'
  opts.setBusy(true)
  try {
    const { view, recycled } = opts.pickView(slots, forward)
    let removed: TSlot | undefined
    if (recycled) {
      removed = forward ? slots.shift() : slots.pop()
    }
    let slot: TSlot
    try {
      slot = await opts.loadUnit(view, unit)
    } catch (err) {
      if (removed !== undefined && !stale()) {
        if (forward) slots.unshift(removed)
        else slots.push(removed)
      }
      throw err
    }
    if (stale()) return 'stale'
    if (forward) slots.push(slot)
    else slots.unshift(slot)
    const anchor = slots.indexOf(edge)
    if (anchor < 0) return 'stale'
    opts.placeSlots(anchor)
    return 'applied'
  } finally {
    if (!stale()) opts.setBusy(false)
  }
}
