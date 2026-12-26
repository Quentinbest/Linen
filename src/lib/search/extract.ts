// Plain-text extraction of a chapter for search (F8), with a map back to the DOM
// so a match can be turned into a Range for marks in the page (F5).

/** Elements whose text is not reading text: ruby annotations, scripts, styles. */
const SKIP = new Set(['rt', 'rp', 'script', 'style', 'noscript', 'template', 'head'])

/** Elements that break the text flow; a newline separates them from neighbours. */
const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'br',
  'caption',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'td',
  'th',
  'tr',
  'ul',
])

interface Segment {
  /** Offset of this text node's first character in the extracted text. */
  start: number
  node: Text
}

export interface ExtractedText {
  text: string
  /** Text nodes in document order with their starting offsets. */
  segments: Segment[]
}

/** `skip` leaves out elements and their text (LK5: footnote markers and notes). */
export function extractText(root: Node, skip?: (el: Element) => boolean): ExtractedText {
  let text = ''
  const segments: Segment[] = []
  const breakLine = () => {
    if (text && !text.endsWith('\n')) text += '\n'
  }
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = node as Text
      if (t.data) {
        segments.push({ start: text.length, node: t })
        text += t.data
      }
      return
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return
    const name = node.nodeType === 1 ? (node as Element).localName.toLowerCase() : ''
    if (SKIP.has(name)) return
    if (skip && node.nodeType === 1 && skip(node as Element)) return
    const block = BLOCK.has(name)
    if (block) breakLine()
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child)
    if (block) breakLine()
  }
  walk(root)
  return { text, segments }
}

/**
 * The DOM position of an offset in the extracted text, or null if it falls on a
 * separator. At a boundary between two text nodes, `bias` picks the node after
 * it ('start', for the start of a range) or before it ('end').
 */
export function positionAt(
  extracted: ExtractedText,
  offset: number,
  bias: 'start' | 'end' = 'start',
): { node: Text; offset: number } | null {
  const { segments } = extracted
  let found = -1
  let lo = 0
  let hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const seg = segments[mid]
    if (offset < seg.start) hi = mid - 1
    else if (offset > seg.start + seg.node.data.length) lo = mid + 1
    else {
      found = mid
      break
    }
  }
  if (found < 0) return null
  const seg = segments[found]
  const next = segments[found + 1]
  const prev = segments[found - 1]
  if (bias === 'start' && offset === seg.start + seg.node.data.length && next?.start === offset)
    return { node: next.node, offset: 0 }
  if (
    bias === 'end' &&
    offset === seg.start &&
    prev &&
    prev.start + prev.node.data.length === offset
  )
    return { node: prev.node, offset: prev.node.data.length }
  return { node: seg.node, offset: offset - seg.start }
}

/** A DOM Range for [start, end) in the extracted text. */
export function rangeFor(extracted: ExtractedText, start: number, end: number): Range | null {
  const a = positionAt(extracted, start, 'start')
  const b = positionAt(extracted, end, 'end')
  if (!a || !b) return null
  const range = a.node.ownerDocument!.createRange()
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  return range
}

const RUBY_SKIP = 'rt, rp'
const RUBY_SELECTOR = 'ruby, rt, rp'

function enclosingElement(node: Node): Element | null {
  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

/**
 * Find the enclosing `<ruby>` base-text span [start, end] for an `<rt>` or `<rp>`
 * element, or null when no base text precedes it inside the `<ruby>`.
 */
function rubyBaseBounds(
  extracted: ExtractedText,
  skipped: Element,
): { start: number; end: number } | null {
  const ruby = skipped.closest('ruby')
  if (!ruby) return null
  const { segments } = extracted
  let lastIdx = -1
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!ruby.contains(seg.node)) continue
    if (skipped.compareDocumentPosition(seg.node) & Node.DOCUMENT_POSITION_PRECEDING) {
      lastIdx = i
    }
  }
  if (lastIdx < 0) return null
  const lastSeg = segments[lastIdx]
  let prevSkip: Element | null = null
  for (const el of ruby.querySelectorAll(RUBY_SKIP)) {
    if (el === skipped) break
    if (lastSeg.node.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) {
      prevSkip = el
    }
  }
  let firstIdx = lastIdx
  while (firstIdx > 0) {
    const candidate = segments[firstIdx - 1]
    if (!ruby.contains(candidate.node)) break
    if (
      prevSkip &&
      prevSkip.compareDocumentPosition(candidate.node) & Node.DOCUMENT_POSITION_PRECEDING
    ) {
      break
    }
    firstIdx--
  }
  return {
    start: segments[firstIdx].start,
    end: lastSeg.start + lastSeg.node.data.length,
  }
}

function elementBoundaryOffset(extracted: ExtractedText, node: Node, offset: number): number {
  const doc = node.ownerDocument ?? (node as Document)
  const probe = doc.createRange()
  probe.setStart(node, offset)
  for (const seg of extracted.segments) {
    if (probe.comparePoint(seg.node, 0) >= 0) return seg.start
  }
  return extracted.text.length
}

/**
 * The offset in the extracted text of a DOM boundary point (the inverse of
 * positionAt), for turning a selection into a quote (A9). A point between
 * elements maps to the next text after it. Points inside `<rt>` or `<rp>`
 * snap to the enclosing `<ruby>` base-text boundary so ruby selections never
 * return null.
 */
export function offsetAt(
  extracted: ExtractedText,
  node: Node,
  offset: number,
  bias?: 'start' | 'end',
): number | null {
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement
  const rubySkip = el?.closest(RUBY_SKIP)
  if (rubySkip) {
    const bounds = rubyBaseBounds(extracted, rubySkip)
    if (bounds) return bias === 'start' ? bounds.start : bounds.end
    const parent = rubySkip.parentNode
    if (parent) {
      const idx = Array.prototype.indexOf.call(parent.childNodes, rubySkip)
      if (idx >= 0)
        return elementBoundaryOffset(extracted, parent, bias === 'start' ? idx : idx + 1)
    }
    return extracted.text.length
  }
  const { segments } = extracted
  if (node.nodeType === 3) {
    const seg = segments.find((s) => s.node === node)
    return seg ? seg.start + Math.min(offset, (node as Text).data.length) : null
  }
  // An element boundary: the first text node at or after that child.
  return elementBoundaryOffset(extracted, node, offset)
}

/** Plain reading text of a DOM Range, excluding ruby `<rt>`/`<rp>` and skipped elements. */
export function textFromRange(extracted: ExtractedText, range: Range): string {
  const start = offsetAt(extracted, range.startContainer, range.startOffset, 'start')
  const end = offsetAt(extracted, range.endContainer, range.endOffset, 'end')
  if (start === null || end === null || end <= start) return ''
  return extracted.text.slice(start, end)
}

/**
 * True when `range` lies inside or spans any `<ruby>`, `<rt>`, or `<rp>` element.
 * Uses `nodeType === 1` + `.closest()` rather than `instanceof Element` so it works
 * across book iframe realms.
 */
export function rangeTouchesRuby(range: Range): boolean {
  if (enclosingElement(range.commonAncestorContainer)?.closest(RUBY_SELECTOR)) return true
  if (enclosingElement(range.startContainer)?.closest(RUBY_SELECTOR)) return true
  if (enclosingElement(range.endContainer)?.closest(RUBY_SELECTOR)) return true
  return range.cloneContents().querySelector(RUBY_SELECTOR) !== null
}

/**
 * Clipboard payload for a range touching ruby markup, stripping `<rt>` and `<rp>` from
 * both `text/plain` and `text/html`. Returns `null` when the range does not touch ruby
 * so native browser copy stays completely untouched.
 */
export function rubyCopyPayload(
  extracted: ExtractedText,
  range: Range,
): { text: string; html: string } | null {
  if (!rangeTouchesRuby(range)) return null
  const start = offsetAt(extracted, range.startContainer, range.startOffset, 'start')
  const end = offsetAt(extracted, range.endContainer, range.endOffset, 'end')
  if (start === null || end === null || end <= start) return null
  const text = extracted.text.slice(start, end)
  if (!text) return null
  const endpointInRubySkip =
    !!enclosingElement(range.startContainer)?.closest(RUBY_SKIP) ||
    !!enclosingElement(range.endContainer)?.closest(RUBY_SKIP)
  const source = endpointInRubySkip ? (rangeFor(extracted, start, end) ?? range) : range
  const frag = source.cloneContents()
  for (const el of Array.from(frag.querySelectorAll(RUBY_SKIP))) el.remove()
  const doc = source.startContainer.ownerDocument
  let html = ''
  if (doc) {
    const wrap = doc.createElement('div')
    wrap.append(frag)
    html = wrap.innerHTML
  }
  return { text, html }
}
