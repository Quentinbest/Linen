// A search over a book whose chapters are still arriving (F3, F8). The worker
// wraps this: chapters are indexed as the reader extracts them, and a running
// search scans each one when it arrives, in F3 order (current chapter first,
// then onward, wrapping), so results stream in and progress can be shown.

import {
  INVALID_PATTERN,
  MAX_CHAPTER_MATCHES,
  indexChapter,
  parseQuery,
  searchChapter,
  type ChapterText,
  type IndexedChapter,
  type Match,
  type ParsedQuery,
  type SearchOptions,
} from './search'

/** Cap cumulative matches across a book so dense queries stop early (item 39). */
export const MAX_BOOK_MATCHES = 2_000

export type SearchEvent =
  | { type: 'indexed'; indices: number[] }
  | { type: 'chapter'; id: number; index: number; matches: Match[]; truncated?: boolean }
  | { type: 'progress'; id: number; searched: number; total: number }
  | {
      type: 'done'
      id: number
      searched: number
      total: number
      invalid?: boolean
      truncated?: boolean
      timedOut?: boolean
    }

interface Active {
  id: number
  query: ParsedQuery
  /** Chapters in F3 order, and which of them have been scanned. */
  order: number[]
  next: number
  scanned: Set<number>
  found: number
  truncated: boolean
}

export class SearchSession {
  #chapters = new Map<number, IndexedChapter>()
  #active: Active | null = null

  get indexed(): number {
    return this.#chapters.size
  }

  /** Normalise and store chapters without scanning yet; returns their section indices. */
  index(chapters: ChapterText[]): number[] {
    const indices: number[] = []
    for (const c of chapters) {
      this.#chapters.set(c.index, indexChapter(c))
      indices.push(c.index)
    }
    return indices
  }

  /** Advance any running search over newly indexed chapters. */
  flush(): SearchEvent[] {
    return this.#advance()
  }

  /** Index chapters; a running search scans the ones it is waiting for. */
  add(chapters: ChapterText[]): SearchEvent[] {
    this.index(chapters)
    return this.flush()
  }

  /**
   * Start a search (replacing any running one). `order` lists every searchable
   * chapter in F3 order; the ones not yet indexed are scanned when they arrive.
   */
  search(id: number, raw: string, order: number[], options: SearchOptions = {}): SearchEvent[] {
    const query = parseQuery(raw, options)
    if (!query || query === INVALID_PATTERN) {
      this.#active = null
      return [{ type: 'done', id, searched: 0, total: 0, ...(query ? { invalid: true } : {}) }]
    }
    this.#active = { id, query, order, next: 0, scanned: new Set(), found: 0, truncated: false }
    return this.#advance()
  }

  cancel() {
    this.#active = null
  }

  /** Scan every indexed chapter the search has not seen, keeping F3 order for results. */
  #advance(): SearchEvent[] {
    const a = this.#active
    if (!a) return []
    const events: SearchEvent[] = []
    // Results go out in order: stop at the first chapter that is not indexed yet.
    while (a.next < a.order.length) {
      const remaining = MAX_BOOK_MATCHES - a.found
      if (remaining <= 0) {
        a.truncated = true
        break
      }
      const chapter = this.#chapters.get(a.order[a.next])
      if (!chapter) break
      const results = searchChapter(chapter, a.query, Math.min(MAX_CHAPTER_MATCHES, remaining))
      a.scanned.add(chapter.index)
      a.found += results.matches.length
      if (results.truncated) a.truncated = true
      if (results.matches.length) {
        events.push({
          type: 'chapter',
          id: a.id,
          index: chapter.index,
          matches: results.matches,
          ...(results.truncated ? { truncated: true } : {}),
        })
      }
      a.next++
      if (a.found >= MAX_BOOK_MATCHES && a.next < a.order.length) {
        a.truncated = true
        break
      }
    }
    const total = a.order.length
    const searched = a.scanned.size
    if (a.next >= total || a.found >= MAX_BOOK_MATCHES) {
      events.push({
        type: 'done',
        id: a.id,
        searched,
        total,
        ...(a.truncated ? { truncated: true } : {}),
      })
      this.#active = null
    } else events.push({ type: 'progress', id: a.id, searched, total })
    return events
  }
}
