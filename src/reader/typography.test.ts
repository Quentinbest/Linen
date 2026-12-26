// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { THEMES } from '../lib/theme/tokens'
import { markBookStyles, transformContent } from './content'
import { computeLayout } from './layout'
import { readerStyles } from './styles'
import {
  PAGE_WIDTH_CH,
  effectivePublisherStyles,
  parseFont,
  parsePageWidth,
  parsePublisherStyles,
} from './typography'

const style = (o: Partial<Parameters<typeof readerStyles>[0]> = {}) =>
  readerStyles({
    fontPx: 19,
    lineHeight: 1.55,
    theme: THEMES.paper,
    hyphenate: false,
    pageHeight: 600,
    ...o,
  })

describe('1.1 settings parse to known values', () => {
  it('falls back to the MVP behaviour', () => {
    expect(parseFont(null)).toBe('book')
    expect(parseFont('comic')).toBe('book')
    expect(parseFont('dyslexic')).toBe('dyslexic')
    expect(parsePageWidth(undefined)).toBe('normal')
    expect(parsePublisherStyles('')).toBe('balanced')
    expect(parsePublisherStyles('off')).toBe('off')
  })

  it('C5: a simplified book is Off whatever the global setting', () => {
    expect(effectivePublisherStyles('full', true)).toBe('off')
    expect(effectivePublisherStyles('full', false)).toBe('full')
  })
})

describe('1.1 font family', () => {
  it('leaves the book its fonts by default', () => {
    expect(style()).not.toMatch(/font-family: [^;]*!important/)
    expect(style({ font: 'book' })).not.toMatch(/font-family: [^;]*!important/)
  })

  it('forces the chosen family over the text, not over code', () => {
    const css = style({ font: 'dyslexic' })
    expect(css).toMatch(/body, body \*:not\(pre\)[^{]*:not\(code \*\) \{ font-family: OpenDyslexic/)
    expect(style({ font: 'sans' })).toMatch(/font-family: -apple-system[^;]*!important/)
  })
})

describe('1.1 page width (L1)', () => {
  const at = (measureCh?: number) =>
    computeLayout({ width: 1600, height: 900, fontPx: 19, spacing: 'default', measureCh })

  it('narrow, normal and wide are L1’s clamp and default', () => {
    expect(Math.round(at(PAGE_WIDTH_CH.narrow).measureCh)).toBe(56)
    expect(Math.round(at(PAGE_WIDTH_CH.normal).measureCh)).toBe(66)
    expect(Math.round(at(PAGE_WIDTH_CH.wide).measureCh)).toBe(74)
    expect(at().columnWidth).toBe(at(66).columnWidth)
  })

  it('never leaves L1’s clamp', () => {
    expect(Math.round(at(200).measureCh)).toBe(74)
    expect(Math.round(at(10).measureCh)).toBe(56)
  })

  it('L5: a wide page gets the long-line bonus', () => {
    expect(at(PAGE_WIDTH_CH.wide).lineHeight).toBeGreaterThan(at(PAGE_WIDTH_CH.normal).lineHeight)
  })
})

describe('C5 publisher styles', () => {
  it('Balanced gives the reader line heights and alignment; Full keeps the publisher’s', () => {
    expect(style({ publisher: 'balanced' })).toMatch(/line-height: inherit !important/)
    expect(style({ publisher: 'balanced' })).toMatch(
      /p, li, dd, blockquote { text-align: start !important/,
    )
    const full = style({ publisher: 'full' })
    expect(full).not.toMatch(/line-height: inherit !important/)
    expect(full).not.toMatch(/p, li, dd, blockquote { text-align: start !important/)
    // Colours stay the reader's in every mode (L14 contrast).
    expect(full).toMatch(/color: inherit !important/)
  })

  it('marks the book’s own stylesheets so Off can turn them off', () => {
    const marked = markBookStyles(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="a.css"/><style>p{}</style></head><body><styles/><linked/></body></html>',
    )
    const parsed = new DOMParser().parseFromString(marked, 'application/xhtml+xml')
    expect(parsed.querySelector('link[rel="stylesheet"]')?.hasAttribute('data-linen-book')).toBe(
      true,
    )
    expect(parsed.querySelector('style')?.hasAttribute('data-linen-book')).toBe(true)
    expect(parsed.querySelector('styles')?.hasAttribute('data-linen-book')).toBe(false)
    expect(parsed.querySelector('linked')?.hasAttribute('data-linen-book')).toBe(false)
    const doc = transformContent(
      '<html><head><style>p{}</style></head></html>',
      'application/xhtml+xml',
    )
    expect(doc).toMatch(/<style data-linen-book="">/)
  })

  it('keeps fixed-layout book pixel sizes intact while scaling reflowable books (L13)', () => {
    const sheet = 'p { font-size: 24px; } h1 { font-size: 18pt; }'
    expect(transformContent(sheet, 'text/css')).toBe(
      'p { font-size: 1.5rem; } h1 { font-size: 1.5rem; }',
    )
    expect(transformContent(sheet, 'text/css', { fixedLayout: true })).toBe(sheet)
  })
})
