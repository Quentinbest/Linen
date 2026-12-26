/// <reference types="node" />
// Vitest runs in Node; only this test reads the machine's load.
import { availableParallelism, loadavg } from 'node:os'
import { describe, expect, it } from 'vitest'
import { authorKey, matches, searchAndSort, sortBooks, titleKey, type Sortable } from './order'

const book = (
  id: string,
  title: string,
  authors: string[],
  added: number,
  opened: number | null = null,
): Sortable => ({
  id,
  title,
  authors,
  added_at: added,
  opened_at: opened,
})

const shelf = [
  book('1', 'The Odyssey', ['Homer'], 10),
  book('2', 'Moby-Dick; or, The Whale', ['Herman Melville'], 20, 500),
  book('3', 'Middlemarch', ['George Eliot'], 30, 400),
  book('4', 'Anna Karenina', ['Leo Tolstoy'], 40),
  book('5', 'Frankenstein', ['Mary Shelley'], 50, 600),
  book('6', 'Les Misérables', ['Victor Hugo'], 60),
  book('7', 'untitled', [], 70),
  book('8', 'A Tale of Two Cities', ['Charles Dickens'], 80),
]

describe('E6 library order', () => {
  it('Recent: last opened first, then the newest added', () => {
    expect(sortBooks(shelf, 'recent').map((b) => b.id)).toEqual([
      '5',
      '2',
      '3',
      '8',
      '7',
      '6',
      '4',
      '1',
    ])
  })
  it('Title: ignores leading articles, case and accents', () => {
    expect(sortBooks(shelf, 'title').map((b) => b.title)).toEqual([
      'Anna Karenina',
      'Frankenstein',
      'Les Misérables',
      'Middlemarch',
      'Moby-Dick; or, The Whale',
      'The Odyssey',
      'A Tale of Two Cities',
      'untitled',
    ])
  })
  it('Author: by surname; no author last', () => {
    expect(sortBooks(shelf, 'author').map((b) => b.id)).toEqual([
      '8',
      '3',
      '1',
      '6',
      '2',
      '5',
      '4',
      '7',
    ])
    expect(authorKey(['Herman Melville'])).toBe('melville herman')
    expect(titleKey('The Odyssey')).toBe('odyssey')
  })
  it('Author: preserves "Last, First" and CJK family-name-first order', () => {
    expect(authorKey(['Melville, Herman'])).toBe(authorKey(['Herman Melville']))
    expect(authorKey(['García Márquez, Gabriel'])).toBe('garcia marquez gabriel')
    expect(authorKey(['村上 春樹'])).toBe('村上 春樹')
    expect(authorKey(['村上　春樹'])).toBe('村上 春樹')
    expect(authorKey(['夏目 漱石'])).toBe('夏目 漱石')
    expect(authorKey(['夏目漱石'])).toBe('夏目漱石')
    expect(authorKey(['鲁迅'])).toBe('鲁迅')

    const mixed = [
      book('a', 'Norwegian Wood', ['村上 春樹'], 1),
      book('b', 'Moby-Dick', ['Melville, Herman'], 2),
      book('c', 'Billy Budd', ['Herman Melville'], 3),
      book('d', 'One Hundred Years of Solitude', ['García Márquez, Gabriel'], 4),
      book('e', 'Kokoro', ['夏目 漱石'], 5),
      book('f', 'Call to Arms', ['鲁迅'], 6),
    ]
    const sorted = sortBooks(mixed, 'author').map((b) => b.id)
    // García Márquez comes before Melville; Billy Budd ("Herman Melville") and Moby-Dick
    // ("Melville, Herman") sort together by title under Melville.
    expect(sorted.indexOf('d')).toBeLessThan(sorted.indexOf('c'))
    expect(sorted.indexOf('c') + 1).toBe(sorted.indexOf('b'))
  })
  it('Search: every word starts a word of the title or an author, accents folded', () => {
    expect(matches(shelf[5], 'miserables')).toBe(true)
    expect(matches(shelf[1], 'mel moby')).toBe(true)
    expect(matches(shelf[1], 'elville')).toBe(false)
    expect(searchAndSort(shelf, 'the', 'title').map((b) => b.id)).toEqual(['2', '1'])
  })

  it('holds on a 500-book fixture: stable, complete and in order, fast', () => {
    const names = ['Austen', 'Brontë', 'Dickens', 'Eliot', 'Hardy', 'Melville', 'Tolstoy', 'Woolf']
    const books = Array.from({ length: 500 }, (_, i) =>
      book(
        `b${String(i).padStart(3, '0')}`,
        `${i % 3 === 0 ? 'The ' : ''}Volume ${(i * 37) % 500}`,
        [`Author ${names[i % names.length]}`],
        i,
        i % 5 ? null : 10_000 + ((i * 13) % 500),
      ),
    )
    // E6, plan §6.4 (cold start to the library < 1 s with this 500-book fixture):
    // the three sorts take about 9 ms warm. One wall-clock run fails whenever the
    // machine is busy (#110), so warm up once and take the fastest of 20 runs,
    // which stays at 8–12 ms locally (20 ms still fails a 3× slowdown).
    // On shared CI runners (#233), host CPU contention can push a run just over 20 ms
    // without raising guest loadavg above availableParallelism, so CI uses a 40 ms cap.
    // On a saturated machine (load at or above core count) the time is reported only;
    // the order checks below still run.
    const sortAll = () =>
      [sortBooks(books, 'title'), sortBooks(books, 'author'), sortBooks(books, 'recent')] as const
    sortAll()
    let fastest = Infinity
    for (let run = 0; run < 20; run++) {
      const t0 = performance.now()
      sortAll()
      fastest = Math.min(fastest, performance.now() - t0)
    }
    const [load] = loadavg()
    const limitMs = process.env.CI ? 40 : 20
    if (load >= availableParallelism())
      console.warn(
        `E6 timing not asserted: load ${load.toFixed(1)}, fastest ${fastest.toFixed(1)} ms`,
      )
    else expect(fastest).toBeLessThan(limitMs)
    const [byTitle, byAuthor, recent] = sortAll()
    for (const list of [byTitle, byAuthor, recent])
      expect(new Set(list.map((b) => b.id)).size).toBe(500)
    const numbers = byTitle.map((b) => Number(b.title.replace(/\D/g, '')))
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b)) // numeric collation: 2 before 10
    expect(byAuthor[0].authors[0]).toBe('Author Austen')
    expect(recent.slice(0, 100).every((b) => b.opened_at !== null)).toBe(true)
    expect(searchAndSort(books, 'melville', 'title')).toHaveLength(62) // i % 8 === 5
  })
})
