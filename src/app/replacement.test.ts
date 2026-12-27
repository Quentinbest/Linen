import { describe, expect, it, vi } from 'vitest'
import { runReplacementAction } from './replacement'

describe('runReplacementAction (B3, item 130(a))', () => {
  it('suppresses Reader saves, waits for idle, invokes undo, discards stale position, and refreshes', async () => {
    const order: string[] = []
    const reader = {
      flushPendingSave: vi.fn(async () => {
        order.push('flush')
      }),
      setSaveSuppressed: vi.fn((suppressed: boolean) => {
        order.push(`suppress:${suppressed}`)
      }),
    }
    const writes = {
      idle: vi.fn(async () => {
        order.push('idle')
      }),
      discardKey: vi.fn((key: string) => {
        order.push(`discard:${key}`)
      }),
    }
    await runReplacementAction({
      mode: 'undo',
      bookId: 'b1',
      reader,
      writes,
      invokeAction: async () => {
        order.push('ipc')
      },
      refresh: async () => {
        order.push('refresh')
      },
    })
    expect(order).toEqual(['suppress:true', 'idle', 'ipc', 'discard:position:b1', 'refresh'])
  })

  it('flushes the new edition position before suppressing saves on keepBoth', async () => {
    const order: string[] = []
    await runReplacementAction({
      mode: 'keepBoth',
      bookId: 'b1',
      reader: {
        flushPendingSave: async () => {
          order.push('flush')
        },
        setSaveSuppressed: (suppressed) => {
          order.push(`suppress:${suppressed}`)
        },
      },
      writes: {
        idle: async () => {
          order.push('idle')
        },
        discardKey: (key) => {
          order.push(`discard:${key}`)
        },
      },
      invokeAction: async () => {
        order.push('ipc')
      },
      refresh: async () => {
        order.push('refresh')
      },
    })
    expect(order).toEqual([
      'flush',
      'suppress:true',
      'idle',
      'ipc',
      'discard:position:b1',
      'refresh',
    ])
  })

  it('re-enables Reader saves and preserves queued writes when the IPC call fails', async () => {
    const order: string[] = []
    const discardKey = vi.fn()
    const refresh = vi.fn(async () => {})
    await expect(
      runReplacementAction({
        mode: 'undo',
        bookId: 'b1',
        reader: {
          flushPendingSave: async () => {
            order.push('flush')
          },
          setSaveSuppressed: (suppressed) => {
            order.push(`suppress:${suppressed}`)
          },
        },
        writes: {
          idle: async () => {
            order.push('idle')
          },
          discardKey,
        },
        invokeAction: async () => {
          order.push('ipc')
          throw new Error('stale replacement')
        },
        refresh,
      }),
    ).rejects.toThrow('stale replacement')
    expect(order).toEqual(['suppress:true', 'idle', 'ipc', 'suppress:false'])
    expect(discardKey).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
