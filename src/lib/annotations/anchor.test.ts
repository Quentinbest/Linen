import { describe, expect, it } from 'vitest'
import { locate, locateQuote, normalizeForMatch, placeAcrossChapters, quoteAt } from './anchor'

const chapter = [
  'Call me Ishmael. Some years ago—never mind how long precisely—having little or no money in my purse,',
  'and nothing particular to interest me on shore, I thought I would sail about a little and see the watery part of the world.',
  'It is a way I have of driving off the spleen and regulating the circulation.',
  'Whenever I find myself growing grim about the mouth; whenever it is a damp, drizzly November in my soul;',
  'then, I account it high time to get to sea as soon as I can.',
].join('\n')

const at = (text: string, part: string) => {
  const start = text.indexOf(part)
  return quoteAt(text, start, start + part.length)
}
const placed = (text: string, p: ReturnType<typeof locate>) =>
  p ? text.slice(p.start, p.end) : null

describe('A9 anchoring by text quote', () => {
  const q = at(chapter, 'damp, drizzly November in my soul')

  it('finds the quote in the unchanged text', () => {
    const p = locate(chapter, q)
    expect(p?.how).toBe('exact')
    expect(placed(chapter, p)).toBe('damp, drizzly November in my soul')
  })

  it('survives an inserted paragraph before it', () => {
    const edited = chapter.replace(
      'It is a way',
      'A new paragraph the publisher added.\nIt is a way',
    )
    expect(placed(edited, locate(edited, q))).toBe('damp, drizzly November in my soul')
  })

  it('survives changed punctuation inside the quote', () => {
    const edited = chapter.replace('damp, drizzly November', 'damp; drizzly November')
    const p = locate(edited, q)
    expect(p?.how).toBe('approximate')
    expect(placed(edited, p)).toBe('damp; drizzly November in my soul')
  })

  it('survives typographic changes (quotes, dashes, spacing, case)', () => {
    const long = at(chapter, 'Some years ago—never mind how long precisely—having')
    // Only what normalising covers: dash style, case and spacing.
    const edited = chapter.replace(
      'ago—never mind how long precisely—having',
      'ago–Never mind how  long precisely–having',
    )
    const p = locate(edited, long)
    expect(p?.how).toBe('normalized')
    expect(placed(edited, p)).toBe('Some years ago–Never mind how  long precisely–having')
  })

  it('reports a deleted passage as unplaced, never a guess', () => {
    const edited = chapter.replace(/Whenever I find myself.*soul;\n/, '')
    expect(locate(edited, q)).toBeNull()
  })

  it('uses the context to choose between repeated text, and does not guess without it', () => {
    const repeated = 'I would sail. The sea. I would sail. The land.'
    const at2 = repeated.indexOf('I would sail', 1) // the second one
    const second = quoteAt(repeated, at2, at2 + 12)
    expect(locate(repeated, second)?.start).toBe(at2)
    const bare = { exact: 'I would sail', prefix: '', suffix: '' }
    expect(locate(repeated, bare)).toBeNull()
    expect(locate(repeated, bare, 20)?.start).toBe(at2) // an old position breaks the tie
  })

  it('keeps context at the chapter edges', () => {
    const q0 = quoteAt(chapter, 0, 4)
    expect(q0.prefix).toBe('')
    expect(q0.suffix.length).toBe(32)
  })

  it('returns ambiguous on an equidistant hint tie instead of guessing the first match', () => {
    // 'I would sail' appears at index 0 and index 24; hint=12 is equidistant (distance 12 each).
    const repeated = 'I would sail. The sea.. I would sail. The land.'
    const bare = { exact: 'I would sail', prefix: '', suffix: '' }
    expect(locateQuote(repeated, bare, 12)).toEqual({ kind: 'ambiguous', candidates: 2 })
    expect(locate(repeated, bare, 12)).toBeNull()
    expect(locateQuote(repeated, bare, 13)).toEqual({
      kind: 'placed',
      start: 24,
      end: 36,
      how: 'exact',
    })
    expect(locateQuote(repeated, bare)).toEqual({ kind: 'ambiguous', candidates: 2 })
    expect(locateQuote('no match here', bare)).toEqual({ kind: 'missing' })
  })

  it('keeps UTF-16 offset map in sync across multi-code-unit lowercase expansions like Turkish İ', () => {
    // '\u0130' (İ) lowercases to 'i\u0307' (2 UTF-16 code units).
    const turkish = 'İstanbul—İzmir—holds the target passage here.'
    const norm = normalizeForMatch(turkish)
    expect(norm.map.length).toBe(norm.text.length + 1)

    // Case mismatch forces normalized matching (stage 2) after two İ characters.
    const afterI = locateQuote(turkish, { exact: 'The Target Passage', prefix: '', suffix: '' })
    expect(afterI.kind).toBe('placed')
    if (afterI.kind === 'placed') {
      expect(afterI.how).toBe('normalized')
      expect(turkish.slice(afterI.start, afterI.end)).toBe('the target passage')
    }

    // Quote containing İ itself slices back to the exact original span.
    const withI = locateQuote(turkish, { exact: 'İSTANBUL—İZMİR', prefix: '', suffix: '' })
    expect(withI.kind).toBe('placed')
    if (withI.kind === 'placed') {
      expect(turkish.slice(withI.start, withI.end)).toBe('İstanbul—İzmir')
    }
  })

  it('deduplicates approximate matches in normalized coordinates even under deep indentation', () => {
    const indent = ' '.repeat(80)
    const original = `${indent}Whenever I find myself growing grim about the mouth; whenever it is a damp, drizzly November in my soul;`
    const q = at(original, 'damp, drizzly November in my soul')
    // Deleting one letter shifts later seeds relative to earlier seeds, yielding multiple windows.
    const edited = original.replace('November', 'Novmber')
    const res = locateQuote(edited, q)
    expect(res.kind).toBe('placed')
    if (res.kind === 'placed') {
      expect(res.how).toBe('approximate')
      expect(edited.slice(res.start, res.end)).toBe('damp, drizzly Novmber in my soul')
    }
  })
})

describe('A9, B3 cross-chapter quote placement', () => {
  it('stops on in-chapter ambiguity and never scans other chapters', async () => {
    const chapters = [
      'I would sail. The sea. I would sail. The land.',
      'Only once here: I would sail away.',
    ]
    const bare = { exact: 'I would sail', prefix: '', suffix: '' }
    const visited: number[] = []
    const result = await placeAcrossChapters(0, chapters.length, async (index) => {
      visited.push(index)
      const res = locateQuote(chapters[index], bare)
      return res.kind === 'placed'
        ? { kind: 'placed', value: { index, start: res.start, end: res.end } }
        : { kind: res.kind }
    })
    expect(result).toBeNull()
    expect(visited).toEqual([0])
  })

  it('scans other chapters when missing from the original chapter and places a unique match', async () => {
    const chapters = ['Nothing relevant here.', 'Moved chapter: damp, drizzly November in my soul.']
    const q = { exact: 'damp, drizzly November in my soul', prefix: '', suffix: '' }
    const result = await placeAcrossChapters(0, chapters.length, async (index) => {
      const res = locateQuote(chapters[index], q)
      return res.kind === 'placed'
        ? { kind: 'placed', value: { index, start: res.start, end: res.end } }
        : { kind: res.kind }
    })
    expect(result).toEqual({
      index: 1,
      start: chapters[1].indexOf(q.exact),
      end: chapters[1].indexOf(q.exact) + q.exact.length,
    })
  })

  it('stops cross-chapter scan if another chapter is ambiguous', async () => {
    const chapters = [
      'Missing here.',
      'I would sail. The sea. I would sail. The land.',
      'Unique here: I would sail.',
    ]
    const bare = { exact: 'I would sail', prefix: '', suffix: '' }
    const visited: number[] = []
    const result = await placeAcrossChapters(0, chapters.length, async (index) => {
      visited.push(index)
      const res = locateQuote(chapters[index], bare)
      return res.kind === 'placed'
        ? { kind: 'placed', value: { index, start: res.start, end: res.end } }
        : { kind: res.kind }
    })
    expect(result).toBeNull()
    expect(visited).toEqual([0, 1])
  })
})
