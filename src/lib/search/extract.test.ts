// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  extractText,
  offsetAt,
  rangeFor,
  rangeTouchesRuby,
  rubyCopyPayload,
  textFromRange,
} from './extract'
import { indexChapter, parseQuery, searchChapter } from './search'

const doc = (body: string) =>
  new DOMParser().parseFromString(`<html><body>${body}</body></html>`, 'text/html')

describe('extractText', () => {
  it('separates block elements and skips ruby annotations and scripts', () => {
    const d = doc(
      '<p>Il était revenu.</p><p>Eh bien<br>voilà</p><p><ruby>智<rt>ち</rt></ruby>に<ruby>働<rp>(</rp><rt>はたら</rt><rp>)</rp></ruby>けば</p><script>x()</script>',
    )
    expect(extractText(d.body).text).toBe('Il était revenu.\nEh bien\nvoilà\n智に働けば\n')
  })

  it('keeps inline elements in the flow', () => {
    expect(extractText(doc('<p>Call <em>me</em> Ish<span>mael</span>.</p>').body).text).toBe(
      'Call me Ishmael.\n',
    )
  })

  it('maps a search match back to a DOM range', () => {
    const d = doc('<p>Some years ago</p><p>Call <em>me Ish</em>mael.</p>')
    const extracted = extractText(d.body)
    const { matches } = searchChapter(
      indexChapter({ index: 0, text: extracted.text }),
      parseQuery('me ishmael')!,
    )
    expect(matches).toHaveLength(1)
    const range = rangeFor(extracted, matches[0].start, matches[0].end)!
    expect(range.toString()).toBe('me Ishmael')
    expect(range.startContainer.parentElement!.localName).toBe('em')
  })
})

describe('offsetAt (A9: selection to quote)', () => {
  it('maps DOM boundary points back to extracted offsets, the inverse of rangeFor', async () => {
    const { extractText, offsetAt, rangeFor } = await import('./extract')
    const doc = new DOMParser().parseFromString(
      '<body><p>Call <em>me</em> Ishmael.</p><p>Some years ago.</p></body>',
      'text/html',
    )
    const x = extractText(doc.body)
    const start = x.text.indexOf('me Ish')
    const end = start + 'me Ish'.length
    const r = rangeFor(x, start, end)!
    expect(offsetAt(x, r.startContainer, r.startOffset)).toBe(start)
    expect(offsetAt(x, r.endContainer, r.endOffset)).toBe(end)
    // An element boundary: before the second paragraph.
    const p2 = doc.querySelectorAll('p')[1]
    expect(offsetAt(x, doc.body, Array.from(doc.body.childNodes).indexOf(p2))).toBe(
      x.text.indexOf('Some'),
    )
  })

  it('snaps selection endpoints inside <rt> and <rp> to the enclosing <ruby> base boundary', () => {
    const d = doc(
      '<p>前<ruby>漢字<rt>かんじ</rt></ruby>後</p><p><ruby>働<rp>(</rp><rt>はたら</rt><rp>)</rp></ruby>けば</p><p>着<ruby>東<rt>とう</rt>京<rt>きょう</rt></ruby>駅</p>',
    )
    const x = extractText(d.body)
    expect(x.text).toBe('前漢字後\n働けば\n着東京駅\n')

    const rtKanji = d.querySelectorAll('rt')[0].firstChild!
    const beforeKanji = d.querySelectorAll('p')[0].firstChild!
    const afterKanji = d.querySelectorAll('p')[0].lastChild!

    // End inside <rt> snaps to end of base text without returning null.
    const rEndInRt = d.createRange()
    rEndInRt.setStart(beforeKanji, 0)
    rEndInRt.setEnd(rtKanji, 2)
    expect(offsetAt(x, rEndInRt.startContainer, rEndInRt.startOffset, 'start')).toBe(0)
    expect(offsetAt(x, rEndInRt.endContainer, rEndInRt.endOffset, 'end')).toBe(3)
    expect(textFromRange(x, rEndInRt)).toBe('前漢字')
    // 3-arg call without bias also snaps without returning null.
    expect(offsetAt(x, rtKanji, 2)).toBe(3)

    // Start inside <rt> snaps to start of base text when biased to start.
    const rStartInRt = d.createRange()
    rStartInRt.setStart(rtKanji, 1)
    rStartInRt.setEnd(afterKanji, 1)
    expect(offsetAt(x, rStartInRt.startContainer, rStartInRt.startOffset, 'start')).toBe(1)
    expect(offsetAt(x, rStartInRt.endContainer, rStartInRt.endOffset, 'end')).toBe(4)
    expect(textFromRange(x, rStartInRt)).toBe('漢字後')

    // Drag entirely inside <rt> snaps to the full ruby base instead of collapsing.
    const rOnlyRt = d.createRange()
    rOnlyRt.setStart(rtKanji, 0)
    rOnlyRt.setEnd(rtKanji, 3)
    expect(textFromRange(x, rOnlyRt)).toBe('漢字')

    // Endpoints inside <rp> also snap cleanly to the base text.
    const rpOpen = d.querySelectorAll('rp')[0].firstChild!
    const rpClose = d.querySelectorAll('rp')[1].firstChild!
    const rRp = d.createRange()
    rRp.setStart(rpOpen, 0)
    rRp.setEnd(rpClose, 1)
    expect(textFromRange(x, rRp)).toBe('働')

    // Multi-base <ruby>: <rt>きょう</rt> snaps to 京, not 東.
    const rtKyo = d.querySelectorAll('rt')[3].firstChild!
    const station = d.querySelectorAll('p')[2].lastChild!
    const rMulti = d.createRange()
    rMulti.setStart(rtKyo, 0)
    rMulti.setEnd(station, 1)
    expect(textFromRange(x, rMulti)).toBe('京駅')

    // Element endpoint directly on <rt> snaps cleanly too.
    const rEl = d.createRange()
    rEl.setStart(beforeKanji, 0)
    rEl.setEnd(d.querySelectorAll('rt')[0], 1)
    expect(textFromRange(x, rEl)).toBe('前漢字')

    // Degenerate <ruby> with only <rt> and no base text does not return null or crash.
    const deg = doc('<p>前<ruby><rt>のみ</rt></ruby>後</p>')
    const dx = extractText(deg.body)
    const onlyRt = deg.querySelector('rt')!.firstChild!
    expect(offsetAt(dx, onlyRt, 0, 'start')).toBe(1)
    expect(offsetAt(dx, onlyRt, 2, 'end')).toBe(1)
  })

  it('excludes <rt> and <rp> text consistently when selecting across ruby', () => {
    const d = doc('<p>吾輩は<ruby>猫<rp>(</rp><rt>ねこ</rt><rp>)</rp></ruby>である。</p>')
    const x = extractText(d.body)
    const p = d.querySelector('p')!
    const range = d.createRange()
    range.setStart(p.firstChild!, 0)
    range.setEnd(p.lastChild!, p.lastChild!.textContent!.length)
    // Native range.toString() interleaves furigana; textFromRange excludes <rt>/<rp>.
    expect(range.toString()).toContain('ねこ')
    expect(textFromRange(x, range)).toBe('吾輩は猫である。')
  })

  it('rubyCopyPayload ignores non-ruby ranges and strips <rt>/<rp> from both text and html for ruby ranges', () => {
    const plain = doc('<p>Call <em>me</em> Ishmael.</p>')
    const plainX = extractText(plain.body)
    const plainRange = plain.createRange()
    plainRange.selectNodeContents(plain.querySelector('p')!)
    expect(rangeTouchesRuby(plainRange)).toBe(false)
    expect(rubyCopyPayload(plainX, plainRange)).toBeNull()

    const ruby = doc(
      '<p>吾輩は<em><ruby>猫<rp>(</rp><rt>ねこ</rt><rp>)</rp></ruby></em>である。</p>',
    )
    const rubyX = extractText(ruby.body)
    const p = ruby.querySelector('p')!
    const across = ruby.createRange()
    across.setStart(p.firstChild!, 0)
    across.setEnd(p.lastChild!, p.lastChild!.textContent!.length)
    expect(rangeTouchesRuby(across)).toBe(true)
    const acrossPayload = rubyCopyPayload(rubyX, across)!
    expect(acrossPayload.text).toBe('吾輩は猫である。')
    expect(acrossPayload.html).toContain('<em>')
    expect(acrossPayload.html).toContain('猫')
    expect(acrossPayload.html).not.toContain('ねこ')
    expect(acrossPayload.html).not.toContain('<rt')
    expect(acrossPayload.html).not.toContain('<rp')

    // Selection entirely inside <rt> produces base text in both text/plain and text/html.
    const rtText = ruby.querySelector('rt')!.firstChild!
    const inRt = ruby.createRange()
    inRt.setStart(rtText, 0)
    inRt.setEnd(rtText, 2)
    expect(rangeTouchesRuby(inRt)).toBe(true)
    const rtPayload = rubyCopyPayload(rubyX, inRt)!
    expect(rtPayload.text).toBe('猫')
    expect(rtPayload.html).toContain('猫')
    expect(rtPayload.html).not.toContain('ねこ')
  })
})
