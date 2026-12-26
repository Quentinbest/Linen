import { describe, expect, it } from 'vitest'
import { MAX_CHAPTER_MATCHES } from './search'
import { MAX_BOOK_MATCHES, SearchSession, type SearchEvent } from './session'

const chapter = (index: number, text: string) => ({ index, text })
const found = (events: SearchEvent[]) =>
  events.filter((e) => e.type === 'chapter').map((e) => (e.type === 'chapter' ? e.index : -1))

describe('F3 streaming search over chapters that are still arriving', () => {
  it('scans in the given order, holding back later chapters until earlier ones arrive', () => {
    const s = new SearchSession()
    s.add([chapter(3, 'water here'), chapter(5, 'more water')])
    // Current chapter 3 first, then 4, 5, wrapping to 1, 2.
    const first = s.search(1, 'water', [3, 4, 5, 1, 2])
    expect(found(first)).toEqual([3])
    expect(first.at(-1)).toEqual({ type: 'progress', id: 1, searched: 1, total: 5 })
    // Chapter 4 arrives: it and the already-indexed 5 are scanned, in order.
    const second = s.add([chapter(4, 'no match')])
    expect(found(second)).toEqual([5])
    expect(second.at(-1)).toEqual({ type: 'progress', id: 1, searched: 3, total: 5 })
    const last = s.add([chapter(1, 'water'), chapter(2, 'Water again, WATER')])
    expect(found(last)).toEqual([1, 2])
    expect(last.at(-1)).toEqual({ type: 'done', id: 1, searched: 5, total: 5 })
  })

  it('finds everything at once when the book is already indexed', () => {
    const s = new SearchSession()
    s.add([chapter(0, 'Il était'), chapter(1, 'etait'), chapter(2, 'x')])
    const events = s.search(7, 'etait', [0, 1, 2])
    expect(found(events)).toEqual([0, 1])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('replaces a running search, and ends at once below the minimum length', () => {
    const s = new SearchSession()
    s.search(1, 'water', [0, 1])
    expect(s.search(2, 'w', [0, 1])).toEqual([{ type: 'done', id: 2, searched: 0, total: 0 }])
    expect(s.add([chapter(0, 'water')])).toEqual([])
  })

  it('enforces MAX_BOOK_MATCHES (2,000), stops scanning further chapters, and reports truncated', () => {
    expect(MAX_BOOK_MATCHES).toBe(2_000)
    const s = new SearchSession()
    // 6 chapters with 600 hits each: per-chapter cap is 500, so 4 chapters reach 2,000;
    // chapters 4 and 5 must not be scanned.
    const dense = Array.from({ length: 600 }, () => 'whale').join(' ')
    s.add([0, 1, 2, 3, 4, 5].map((i) => chapter(i, dense)))
    const events = s.search(1, 'whale', [0, 1, 2, 3, 4, 5])
    const chapterEvents = events.filter((e) => e.type === 'chapter')
    const totalMatches = chapterEvents.reduce((sum, e) => sum + e.matches.length, 0)
    expect(totalMatches).toBe(MAX_BOOK_MATCHES)
    expect(chapterEvents.every((e) => e.matches.length <= MAX_CHAPTER_MATCHES)).toBe(true)
    expect(chapterEvents.map((e) => e.index)).toEqual([0, 1, 2, 3])
    expect(events.at(-1)).toEqual({
      type: 'done',
      id: 1,
      searched: 4,
      total: 6,
      truncated: true,
    })
  })

  it('caps a partial final chapter when approaching MAX_BOOK_MATCHES and ignores late chapters', () => {
    const s = new SearchSession()
    const hits450 = Array.from({ length: 450 }, () => 'whale').join(' ')
    // 4 * 450 = 1,800; chapter 4 has 450 but only 200 remain before 2,000.
    s.add([0, 1, 2, 3, 4].map((i) => chapter(i, hits450)))
    const events = s.search(1, 'whale', [0, 1, 2, 3, 4, 5])
    const chapterEvents = events.filter((e) => e.type === 'chapter')
    expect(chapterEvents.map((e) => e.matches.length)).toEqual([450, 450, 450, 450, 200])
    expect(events.at(-1)).toEqual({
      type: 'done',
      id: 1,
      searched: 5,
      total: 6,
      truncated: true,
    })
    // Search already finished at the book cap; arriving chapter 5 must produce no events.
    expect(s.add([chapter(5, hits450)])).toEqual([])
  })

  it('reports truncated on done when a single chapter hits MAX_CHAPTER_MATCHES', () => {
    const s = new SearchSession()
    const dense = Array.from({ length: 550 }, () => 'whale').join(' ')
    s.add([chapter(0, dense)])
    const events = s.search(1, 'whale', [0])
    expect(events.at(-1)).toEqual({
      type: 'done',
      id: 1,
      searched: 1,
      total: 1,
      truncated: true,
    })
  })
})
