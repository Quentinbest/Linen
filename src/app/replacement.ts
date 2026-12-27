// Coordinates reversible B3 replacement actions (item 130(a)) with the mounted
// Reader and WriteQueue so unmount/blur saves never clobber the restored position.

export interface ReplacementReaderHandle {
  flushPendingSave(): Promise<void>
  setSaveSuppressed(suppressed: boolean): void
}

export interface ReplacementWriteQueue {
  idle(): Promise<void>
  discardKey(key: string): void
}

export async function runReplacementAction(opts: {
  mode: 'undo' | 'keepBoth'
  bookId: string
  reader: ReplacementReaderHandle | null
  writes: ReplacementWriteQueue
  invokeAction: () => Promise<unknown>
  refresh: () => Promise<void>
}): Promise<void> {
  const { mode, bookId, reader, writes, invokeAction, refresh } = opts
  // Keep both flushes the new edition's position first so it lands on `new_book_id`.
  if (mode === 'keepBoth' && reader) await reader.flushPendingSave()
  // Suppress unmount, blur, active-toggle, and debounce saves before mutating the store.
  reader?.setSaveSuppressed(true)
  await writes.idle()
  try {
    await invokeAction()
  } catch (e) {
    reader?.setSaveSuppressed(false)
    throw e
  }
  writes.discardKey(`position:${bookId}`)
  await refresh()
}
