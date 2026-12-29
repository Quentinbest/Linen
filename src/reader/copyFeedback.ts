// Visual copy confirmation state, pill placement, and transient timer helpers.

export const COPY_PILL_MS = 1100
export const COPY_MORPH_MS = 1400

const PILL_MARGIN = 12
const DEFAULT_PILL_HEIGHT = 28

export interface CopyAnchor {
  readonly x: number
  readonly y: number
}

export type CopyPillState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'shown'
      readonly x: number
      readonly y: number
      readonly label: string
      readonly seq: number
    }

export function clampCopyPillPosition(
  anchor: CopyAnchor,
  viewportWidth: number,
  pillWidth: number,
  pillHeight = DEFAULT_PILL_HEIGHT,
): { left: number; top: number } {
  const maxLeft = Math.max(PILL_MARGIN, viewportWidth - pillWidth - PILL_MARGIN)
  const left = Math.min(maxLeft, Math.max(PILL_MARGIN, anchor.x - pillWidth / 2))
  const top = Math.max(PILL_MARGIN, anchor.y - pillHeight / 2)
  return { left, top }
}

export interface TimerScheduler<Handle = ReturnType<typeof globalThis.setTimeout>> {
  readonly setTimeout: (fn: () => void, ms: number) => Handle
  readonly clearTimeout: (handle: Handle) => void
}

const defaultScheduler: TimerScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
}

export interface TransientTimer {
  schedule(ms: number, onExpire: () => void): void
  cancel(): void
}

export function createTransientTimer<Handle = ReturnType<typeof globalThis.setTimeout>>(
  scheduler?: TimerScheduler<Handle>,
): TransientTimer {
  if (!scheduler) return createTransientTimer(defaultScheduler)

  let pending: { readonly handle: Handle } | null = null

  const cancel = () => {
    if (!pending) return
    const { handle } = pending
    pending = null
    scheduler.clearTimeout(handle)
  }

  return {
    schedule(ms, onExpire) {
      cancel()
      pending = {
        handle: scheduler.setTimeout(() => {
          pending = null
          onExpire()
        }, ms),
      }
    },
    cancel,
  }
}
