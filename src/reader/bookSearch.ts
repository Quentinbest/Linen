// A book's search index (F3, F8). Chapter text is extracted on the main thread
// (DOMParser is not available in workers), current chapter first, yielding
// between chapters; the worker normalises it and scans it. Extracted text is
// saved per book, so the next search of the same file starts at once.

import type { Book } from 'foliate-js/view.js'
import { ipc } from '../app/ipc'
import { extractText } from '../lib/search/extract'
import { searchOrder, type SearchOptions } from '../lib/search/search'
import type { SearchRequest } from '../lib/search/search.worker'
import type { SearchEvent } from '../lib/search/session'

/** Chapters saved to the core per write. */
const SAVE_BATCH = 20

/** Kill and respawn a wedged search worker (e.g. catastrophic regex backtracking, item 39). */
export const SEARCH_WATCHDOG_MS = 1_500

export interface SearchWorker {
  onmessage: ((e: MessageEvent<SearchEvent[]>) => void) | null
  postMessage(msg: SearchRequest): void
  terminate(): void
}

export interface BookSearchOptions {
  /** Override the watchdog timeout (ms); defaults to SEARCH_WATCHDOG_MS. */
  watchdogMs?: number
  /** Override worker creation for deterministic testing. */
  createWorker?: () => SearchWorker
}

function defaultCreateWorker(): SearchWorker {
  return new Worker(new URL('../lib/search/search.worker.ts', import.meta.url), {
    type: 'module',
  })
}

interface ActiveQuery {
  id: number
  regex: boolean
  order: number[]
  searched: number
  onEvents: (events: SearchEvent[]) => void
}

export class BookSearch {
  #worker!: SearchWorker
  #sections: number[]
  #cache = new Map<number, string>()
  /** Chapter indices the current worker has finished normalizing and indexing. */
  #indexed = new Set<number>()
  #building: Promise<void> | null = null
  #handler: ((events: SearchEvent[]) => void) | null = null
  #nextId = 1
  #active: ActiveQuery | null = null
  #watchdog: ReturnType<typeof setTimeout> | null = null
  #watchdogMs: number
  #createWorker: () => SearchWorker
  #closed = false
  /** For the budget check: ms from a search's start to reading the saved index, first results, done. */
  timings = { saved: 0, first: 0, done: 0, painted: 0 }
  #started = 0

  constructor(
    private bookId: string,
    private book: Book,
    options: BookSearchOptions = {},
  ) {
    this.#watchdogMs = options.watchdogMs ?? SEARCH_WATCHDOG_MS
    this.#createWorker = options.createWorker ?? defaultCreateWorker
    this.#spawnWorker()
    this.#sections = book.sections.flatMap((s, i) => (s.linear === 'no' ? [] : [i]))
  }

  /** Chapters a search covers. */
  get total(): number {
    return this.#sections.length
  }

  /**
   * Search, streaming batches of events to `onEvents` (chapter results in F3
   * order, progress, done). Returns a function that cancels the search.
   */
  search(
    query: string,
    current: number,
    onEvents: (events: SearchEvent[]) => void,
    options: SearchOptions = {},
  ): () => void {
    const id = this.#nextId++
    const prevWasRegex = this.#active?.regex ?? false
    this.#clearWatchdog()
    if (prevWasRegex) this.#respawn()
    this.#started = performance.now()
    this.timings = { saved: 0, first: 0, done: 0, painted: 0 }
    const order = searchOrder(
      this.#sections.map((index) => ({ index })),
      current,
    ).map((x) => x.index)
    const active: ActiveQuery = { id, regex: !!options.regex, order, searched: 0, onEvents }
    this.#active = active

    this.#handler = (events) => {
      const mine = events.filter((e) => e.type !== 'indexed' && e.id === id)
      if (!mine.length) return
      const t = Math.round(performance.now() - this.#started)
      this.timings.first ||= t
      const last = mine.findLast((e) => e.type === 'progress' || e.type === 'done')
      if (last && (last.type === 'progress' || last.type === 'done'))
        active.searched = last.searched
      if (mine.some((e) => e.type === 'done')) {
        this.#clearWatchdog()
        if (this.#active?.id === id) this.#active = null
        this.timings.done = t
        // The first frame after the results are shown.
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(
            () => (this.timings.painted = Math.round(performance.now() - this.#started)),
          )
        }
      } else {
        // The worker completed at least one chapter; re-evaluate watchdog for the next chapter.
        this.#clearWatchdog()
        this.#syncWatchdog()
      }
      onEvents(mine)
    }
    void this.#build(current)
    this.#post({ type: 'search', id, query, order, options })
    this.#syncWatchdog()
    return () => {
      if (this.#closed || this.#active?.id !== id) return
      const wasRegex = this.#active.regex
      this.#clearWatchdog()
      this.#active = null
      this.#handler = null
      if (wasRegex) {
        // A wedged regex blocks the worker thread synchronously so `cancel` cannot
        // interrupt it; terminate and respawn so the next search never stalls.
        this.#respawn()
      } else {
        this.#post({ type: 'cancel' })
      }
    }
  }

  close() {
    this.#closed = true
    this.#clearWatchdog()
    this.#active = null
    this.#handler = null
    this.#worker.terminate()
  }

  #spawnWorker() {
    const worker = this.#createWorker()
    worker.onmessage = (e: MessageEvent<SearchEvent[]>) => {
      if (worker !== this.#worker) return
      let indexedChanged = false
      const forward: SearchEvent[] = []
      for (const ev of e.data) {
        if (ev.type === 'indexed') {
          for (const idx of ev.indices) this.#indexed.add(idx)
          indexedChanged = true
        } else {
          forward.push(ev)
        }
      }
      if (indexedChanged) this.#syncWatchdog()
      if (forward.length) this.#handler?.(forward)
    }
    this.#worker = worker
  }

  /** Terminate a wedged worker, spawn a fresh one, and replay cached chapters into it. */
  #respawn() {
    this.#worker.terminate()
    this.#indexed.clear()
    if (this.#closed) return
    this.#spawnWorker()
    if (this.#cache.size) {
      const chapters = Array.from(this.#cache, ([index, text]) => ({ index, text }))
      this.#post({ type: 'add', chapters })
    }
  }

  /**
   * Arm the ReDoS watchdog only for regex queries AND only once the current worker
   * has confirmed it finished normalizing/indexing the next chapter (`#indexed`).
   * Main-thread extraction and heavy worker-side indexing (e.g. large CJK batches)
   * therefore never trigger false timeouts, while a worker wedged in regex execution
   * still dies within watchdogMs.
   */
  #syncWatchdog() {
    const active = this.#active
    if (this.#closed || !active || !active.regex) {
      this.#clearWatchdog()
      return
    }
    const nextChapter = active.order[active.searched]
    if (nextChapter === undefined || !this.#indexed.has(nextChapter)) {
      this.#clearWatchdog()
      return
    }
    if (this.#watchdog !== null) return
    const { id } = active
    this.#watchdog = setTimeout(() => {
      if (this.#closed || this.#active?.id !== id) return
      this.#clearWatchdog()
      this.#active = null
      this.#handler = null
      this.#respawn()
      this.timings.done = Math.round(performance.now() - this.#started)
      active.onEvents([
        {
          type: 'done',
          id,
          searched: active.searched,
          total: active.order.length,
          timedOut: true,
        },
      ])
    }, this.#watchdogMs)
  }

  #clearWatchdog() {
    if (this.#watchdog !== null) {
      clearTimeout(this.#watchdog)
      this.#watchdog = null
    }
  }

  #post(msg: SearchRequest) {
    if (!this.#closed) this.#worker.postMessage(msg)
  }

  /** F8: saved text first, then extract what is missing, current chapter onward. */
  #build(current: number): Promise<void> {
    this.#building ??= (async () => {
      const saved = await ipc.searchTextGet(this.bookId).catch(() => [] as [number, string][])
      if (this.#closed) return
      this.timings.saved = Math.round(performance.now() - this.#started)
      const known = saved.filter(([i]) => this.#sections.includes(i))
      if (known.length) {
        for (const [i, text] of known) this.#cache.set(i, text)
        this.#post({ type: 'add', chapters: known.map(([index, text]) => ({ index, text })) })
        this.#syncWatchdog()
      }
      const todo = searchOrder(
        this.#sections.filter((i) => !this.#cache.has(i)).map((index) => ({ index })),
        current,
      ).map((x) => x.index)
      let batch: [number, string][] = []
      for (const index of todo) {
        if (this.#closed) return
        let text: string
        try {
          const doc = await this.book.sections[index].createDocument?.()
          const root = doc?.body ?? doc?.documentElement
          text = root ? extractText(root).text : ''
        } catch {
          text = '' // a damaged chapter is searched as empty (E3)
        }
        this.#cache.set(index, text)
        this.#post({ type: 'add', chapters: [{ index, text }] })
        this.#syncWatchdog()
        batch.push([index, text])
        if (batch.length >= SAVE_BATCH) {
          void ipc.searchTextPut(this.bookId, batch).catch(() => {})
          batch = []
        }
        // Yield, so typing and page turns stay responsive while indexing (F3).
        await new Promise((r) => setTimeout(r, 0))
      }
      if (batch.length && !this.#closed) await ipc.searchTextPut(this.bookId, batch).catch(() => {})
    })()
    return this.#building
  }
}
