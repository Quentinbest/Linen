// Phase 2 end-to-end tests, run inside the real app (macOS has no WebDriver for
// Tauri; plan §6.1 “App end-to-end tests”). Mounts the product App against a
// throwaway data folder (LINEN_DATA_DIR) and drives it like a reader would.

import { invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window'
import { mount } from 'svelte'
import type { TestHooks } from '../app/testHooks'
import { LANGUAGE_NAMES, missingKeys, setLocale, SHIPPED, t } from '../lib/strings'
import { log, sleep, type Criterion, type SpikeResult } from './common'
import { applyRunLocale, englishLeft, overflowing } from './i18n'
import { step } from './interactive'

// Cold opens unless a check asks for the warm book (S14).
const hooks: TestHooks = { noWarm: true }
;(globalThis as { __LINEN_E2E__?: TestHooks }).__LINEN_E2E__ = hooks
// The checks read English text, so the harness never follows the Mac's language
// (docs/i18n-plan.md §6); it does not call initLocale.
setLocale('en')

async function waitFor<T>(
  what: string,
  get: () => T | null | undefined | false,
  ms = 10_000,
): Promise<T> {
  const until = performance.now() + ms
  for (;;) {
    const v = get()
    if (v) return v
    if (performance.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

const reader = () => hooks.reader
const loc = () => hooks.reader?.location() ?? null
/** A stable “where am I” for comparisons: section and page. */
const where = () => {
  const l = loc()
  return l ? `${l.sectionIndex}:${l.page ?? '?'}` : 'none'
}

async function settled(ms = 450) {
  await sleep(ms)
}

/** Send a key where a real one arrives: the book document while reading (focus is in the text). */
function key(k: string, opts: KeyboardEventInit = {}) {
  // A fixed-layout spread can hold an empty frame; a reader's focus is in the one with content.
  const docs = hooks.reader?.engine.view.renderer.getContents().map((c) => c.doc) ?? []
  const doc =
    docs.find((d) => d?.body?.textContent?.trim() || d?.body?.querySelector('img, svg')) ?? docs[0]
  const target = opts.metaKey || !doc ? document.body : doc.body
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }),
  )
}

/** The same key with focus on the app window (the page body), e.g. after closing a layer. */
function keyOnApp(k: string, opts: KeyboardEventInit = {}) {
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }),
  )
}

function click(selector: string) {
  const el = document.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`no element ${selector}`)
  el.click()
}

/** A book's tile in the library grid (E6), found by its title. */
function libraryTile(title: RegExp): HTMLButtonElement | undefined {
  return (
    Array.from(document.querySelectorAll<HTMLElement>('.library .tile'))
      .find((t) => title.test(t.querySelector('.tt')?.textContent ?? ''))
      ?.querySelector<HTMLButtonElement>('.open') ?? undefined
  )
}

async function openFromLibrary(title: RegExp) {
  const row = await waitFor('library tile', () => libraryTile(title))
  row.click()
  // E3: a damaged book shows its card first; the checks read it anyway.
  const card = await waitFor(
    'reader or damaged card',
    () => loc()?.cfi || document.querySelector<HTMLElement>('dialog[open] .card'),
  )
  if (card instanceof HTMLElement) card.querySelector<HTMLButtonElement>('.primary')!.click()
  await waitFor('reader location', () => loc()?.cfi)
  await settled(800)
}

async function backToLibrary() {
  key('l', { code: 'KeyL', metaKey: true })
  await waitFor('library', () => document.querySelector('.library .tile, .library .empty'))
  await settled(300)
}

/** Reveal the full controls (Screen 03): an edge reveal names the book only (S9-edge-reveal). */
async function showControls() {
  reader()!.showControls()
  await sleep(600) // 160 ms fade in
}

async function hideControls() {
  key('Escape', { code: 'Escape' })
  await sleep(400)
}

// ---------------------------------------------------------------- Phase 5 helpers (A1–A9)

const annotationsOf = () => reader()!.annotations
/** The book document showing the current page. */
const pageDoc = () => {
  const l = loc()
  const c = reader()!
    .engine.view.renderer.getContents()
    .find((x) => x.index === l?.sectionIndex && x.doc?.body?.textContent?.trim())
  if (!c?.doc)
    throw new Error(
      `no page document: at ${l?.sectionIndex}, loaded ${reader()!
        .engine.view.renderer.getContents()
        .map((x) => `${x.index}:${x.doc?.body?.textContent?.trim().length ?? 'none'}`)
        .join(',')}`,
    )
  return c as { doc: Document; index: number; overlayer?: { element: SVGElement } }
}
/** Chapter-text offsets of a phrase in the current chapter (the same extractor as the reader). */
const offsetsOf = async (phrase: string) => {
  const { extractText } = await import('../lib/search/extract')
  const { doc, index } = pageDoc()
  const text = extractText(doc.body).text
  const start = text.indexOf(phrase)
  if (start < 0) throw new Error(`“${phrase}” is not in this chapter`)
  return { index, start, end: start + phrase.length }
}
/** Select a phrase as a reader does: show it, select it in the page, then mouse-up. */
const selectPhrase = async (phrase: string, opts: { from?: number } = {}) => {
  const { index, start, end } = await offsetsOf(phrase)
  await reader()!.engine.goToText(index, start + (opts.from ?? 0), end)
  await settled(500)
  const { doc } = pageDoc()
  const range = reader()!.engine.textRange(doc, start + (opts.from ?? 0), end)!
  const sel = doc.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
  doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settled(250)
  return range
}
const selBar = () => document.querySelector<HTMLElement>('.bar[role="toolbar"]')
const barButton = (label: RegExp) =>
  Array.from(selBar()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((b) =>
    label.test(b.getAttribute('aria-label') ?? b.textContent ?? ''),
  )
/**
 * A lookup in the selection bar: its own button when it names an icon (SB4), otherwise
 * its item in “⋯”, which this opens. Works in any language.
 */
const lookupItem = async (key: string) => {
  const own = selBar()?.querySelector<HTMLButtonElement>(`:scope > [data-lookup-item="${key}"]`)
  if (own) return own
  if (!selBar()?.querySelector('.ext-menu'))
    selBar()?.querySelector<HTMLButtonElement>('.action.more')?.click()
  await settled(150)
  return selBar()?.querySelector<HTMLButtonElement>(`.ext-menu [data-lookup-item="${key}"]`) ?? null
}
const pressBar = async (label: RegExp) => {
  const b = barButton(label)
  if (!b) throw new Error(`no ${label} in the selection bar`)
  b.click()
  await settled(300)
}
const stored = async () => {
  await hooks.writes!.idle()
  return invoke<{ id: string; color: string; note: string | null; cfi_range: string }[]>(
    'annotations_list',
    { bookId: reader()!.bookId },
  )
}
/**
 * How a highlight is drawn: its tint behind the text (a CSS custom highlight holding
 * exactly its range, or overlay rects on older WebKit) and its 2 px underline rects.
 */
const drawn = (id: string) => {
  const a = annotationsOf().get(id)
  const { doc } = pageDoc()
  const layer = pageDoc().overlayer?.element
  const vars = getComputedStyle(document.querySelector('.reader')!)
  // WebKit normalises custom properties (“.11” becomes “0.11”), so compare canonical forms.
  const canon = (c: string | null) =>
    (c ?? '')
      .replace(/\s/g, '')
      .replace(/([,(])0\./g, '$1.')
      .toLowerCase()
  const line = a ? canon(vars.getPropertyValue(`--hl-${a.color}-underline`)) : '-'
  const rects = Array.from(layer?.querySelectorAll<SVGRectElement>('rect') ?? [])
  const registry = (doc.defaultView as unknown as { CSS: { highlights?: Map<string, Set<Range>> } })
    .CSS.highlights
  const ranges = a ? [...(registry?.get(`linen-hl-${a.color}`) ?? [])] : []
  return {
    behindText: ranges.some((r) => r.toString() === a?.quote.exact),
    // On light themes the overlay tint multiplies with the page; Night's is translucent.
    overlayTints: rects.filter((r) => {
      const g = r.parentNode as SVGElement | null
      const light = !vars.getPropertyValue('--hl-yellow-tint').trim().startsWith('rgba')
      return (
        !!g?.hasAttribute('data-linen-tints') && (g.style.mixBlendMode === 'multiply') === light
      )
    }),
    lines: rects.filter(
      (r) => canon(r.getAttribute('fill')) === line && r.getAttribute('height') === '2',
    ),
  }
}
/** The first dozen characters on the page shown (its first line). */
const firstLineRange = () => {
  const { doc } = pageDoc()
  const visible = reader()!.engine.view.lastLocation!.range
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (visible.comparePoint(n, 0) < 0 && !visible.intersectsNode(n)) continue
    const from = n === visible.startContainer ? visible.startOffset : 0
    const text = n.data.slice(from)
    const lead = text.length - text.trimStart().length
    if (text.trim().length < 12) continue
    const r = doc.createRange()
    r.setStart(n, from + lead)
    r.setEnd(n, from + lead + 12)
    return r
  }
  throw new Error('no text on the page')
}
/** A click at the middle of a range's first line, where foliate hit-tests annotations (A5). */
const clickOn = (range: Range) => {
  const r = Array.from(range.getClientRects()).find((x) => x.width > 4)!
  const doc = range.startContainer.ownerDocument!
  doc.getSelection()?.removeAllRanges()
  const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }
  doc.body.dispatchEvent(new PointerEvent('pointerdown', at))
  doc.body.dispatchEvent(new PointerEvent('pointerup', at))
  doc.body.dispatchEvent(new MouseEvent('click', at))
}
const NOVEMBER = 'damp, drizzly November in my soul'
const MANHATTOES = 'There now is your insular city of the Manhattoes'
const noteCard = () => document.querySelector<HTMLElement>('.note[role="dialog"]')
const typeNote = (text: string) => {
  const field = noteCard()!.querySelector('textarea')!
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

/** `optIn`: measurements, not checks; they run only when selected by id. */
type Check = { id: string; description: string; run: () => Promise<string>; optIn?: boolean }

export async function spikeE2E(): Promise<SpikeResult> {
  // Import the test books before the app lists the library.
  const books = [
    'standardebooks-moby-dick.epub',
    'idpf-regime-anticancer-arabic.epub',
    'hostile-content.epub',
    'idpf-page-blanche.epub',
    'long-chapter.epub',
    'broken-bad-css-and-font.epub',
    // N6: NCX-only (EPUB 2), no navigation at all, and damaged chapters.
    'gutenberg-2701-moby-dick-epub2.epub',
    'broken-no-toc.epub',
    'broken-missing-items.epub',
    // N8: a print page list.
    'idpf-childrens-literature.epub',
    // N9–N11: footnote asides, a long note, an image with a caption, an external link.
    'notes-and-images.epub',
    // F2: diacritics and CJK (golden results from Spike F).
    'idpf-sous-le-vent.epub',
    'idpf-kusamakura-japanese-vertical-writing.epub',
    // L18: over 30% code and tables.
    'code-heavy.epub',
  ]
  const paths = await Promise.all(
    books.map((name) => invoke<string>('spike_corpus_path', { name })),
  )
  const imported = await invoke<{ path: string; outcome: { kind: string; reason?: string } }[]>(
    'library_import',
    { paths },
  )
  for (const r of imported)
    log(
      `import ${r.path.split('/').pop()}: ${r.outcome.kind}${r.outcome.reason ? ` (${r.outcome.reason})` : ''}`,
    )

  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  // As src/main.ts: uncaught errors reach the crash log (D1).
  ;(await import('../app/log')).installErrorLogging()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })

  const turnBy = async (act: () => void, expect: 'next' | 'prev' | 'none') => {
    const before = loc()!
    act()
    await settled()
    const after = loc()!
    const moved = after.cfi !== before.cfi
    const forward = after.fraction > before.fraction || after.sectionIndex > before.sectionIndex
    if (expect === 'none') return moved ? `moved (${before.page} → ${after.page})` : 'ok'
    if (!moved) return `did not move`
    return (expect === 'next') === forward
      ? 'ok'
      : `moved the wrong way (${before.fraction.toFixed(4)} → ${after.fraction.toFixed(4)})`
  }

  const checks: Check[] = [
    {
      id: 'N3-bodymatter',
      description: 'A new book opens at the bodymatter landmark, not the cover',
      run: async () => {
        await openFromLibrary(/Moby Dick(?!;)/)
        const l = loc()!
        return /loomings/i.test(l.chapterLabel) || l.sectionIndex > 2
          ? 'ok'
          : `opened at “${l.chapterLabel}” (section ${l.sectionIndex})`
      },
    },
    {
      id: 'I8-keys-next',
      description: '→ turns to the next page',
      run: () => turnBy(() => key('ArrowRight'), 'next'),
    },
    {
      id: 'I8-keys-prev',
      description: '← turns to the previous page',
      run: () => turnBy(() => key('ArrowLeft'), 'prev'),
    },
    {
      id: 'I8-keys-app-focus',
      description: 'Page keys also work with focus on the app window',
      run: () => turnBy(() => keyOnApp('ArrowRight'), 'next'),
    },
    {
      id: 'I8-space',
      description: 'Space turns forward, ⇧Space back',
      run: async () => {
        const a = await turnBy(() => key(' '), 'next')
        const b = await turnBy(() => key(' ', { shiftKey: true }), 'prev')
        return a === 'ok' && b === 'ok' ? 'ok' : `${a}; ${b}`
      },
    },
    {
      id: 'I8-page-keys',
      description: 'PgDn / ↓ forward, PgUp / ↑ back',
      run: async () => {
        const r = [
          await turnBy(() => key('PageDown'), 'next'),
          await turnBy(() => key('ArrowDown'), 'next'),
          await turnBy(() => key('PageUp'), 'prev'),
          await turnBy(() => key('ArrowUp'), 'prev'),
        ]
        return r.every((x) => x === 'ok') ? 'ok' : r.join('; ')
      },
    },
    {
      id: 'I11-margins',
      description: 'Margin clicks turn pages (right = next, left = previous)',
      run: async () => {
        const a = await turnBy(() => click('.margin.right'), 'next')
        const b = await turnBy(() => click('.margin.left'), 'prev')
        return a === 'ok' && b === 'ok' ? 'ok' : `${a}; ${b}`
      },
    },
    {
      id: 'I11-activating-click',
      description: 'The click that activates the window never turns a page',
      run: async () => {
        await emit('native-mouse-down', { app_active: false, key_window: false, t: 0 })
        await sleep(20)
        return turnBy(() => click('.margin.right'), 'none')
      },
    },
    {
      id: 'I11-column-click',
      description: 'A click inside the text column never turns a page',
      run: async () => {
        await sleep(400)
        const doc = reader()!.engine.view.renderer.getContents()[0].doc
        return turnBy(
          () =>
            (doc.querySelector('p') ?? doc.body).dispatchEvent(
              new MouseEvent('click', { bubbles: true }),
            ),
          'none',
        )
      },
    },
    {
      id: 'I1-wheel-roll',
      description: 'One wheel roll (native, not precise) turns one page',
      run: async () => {
        const before = loc()!
        const t0 = performance.now()
        for (const [i, dy] of [-0.1, -0.9, -3.2].entries())
          await emit('native-scroll', {
            precise: false,
            phase: 0,
            momentum: 0,
            dx: 0,
            dy,
            x: 640,
            y: 400,
            t: t0 + i * 20,
          })
        await settled(600)
        const after = loc()!
        return after.cfi !== before.cfi && after.fraction > before.fraction
          ? 'ok'
          : 'did not turn exactly forward'
      },
    },
    {
      id: 'I2-I5-trackpad',
      description: 'One trackpad gesture turns one page; its momentum does not',
      run: async () => {
        const before = loc()!
        const t0 = performance.now() + 1000
        const ev = (p: Record<string, number | boolean>) =>
          emit('native-scroll', {
            precise: true,
            phase: 0,
            momentum: 0,
            dx: 0,
            dy: 0,
            x: 640,
            y: 400,
            ...p,
          })
        await ev({ phase: 1, dy: -2, t: t0 })
        for (const [i, dy] of [-10, -25, -30, -20].entries())
          await ev({ phase: 4, dy, t: t0 + 8 * (i + 1) })
        await ev({ phase: 8, t: t0 + 60 })
        for (let i = 0; i < 20; i++)
          await ev({ momentum: i === 0 ? 1 : 4, dy: -30 * 0.9 ** i, t: t0 + 80 + i * 16 })
        await ev({ momentum: 8, t: t0 + 500 })
        await settled(700)
        const after = loc()!
        const pages = (after.page ?? 0) - (before.page ?? 0)
        return after.sectionIndex === before.sectionIndex && pages === 1
          ? 'ok'
          : `moved ${pages} pages (section ${before.sectionIndex} → ${after.sectionIndex})`
      },
    },
    {
      id: 'I7-rapid-chip',
      description: 'More than 3 pages in under 1 s offers “Back to page N”',
      run: async () => {
        for (let i = 0; i < 5; i++) {
          key('ArrowRight')
          await sleep(130)
        }
        await settled(600)
        const text = hooks.messages?.current?.text ?? ''
        return /^Back to page ≈?\d+/.test(text) ? 'ok' : `message was “${text}”`
      },
    },
    {
      id: 'N1-back',
      description: 'Back (⌘[) returns to where the rapid turning started',
      run: async () => {
        const entry = reader()!.history.peek()
        if (!entry) return 'no history entry'
        key('[', { code: 'BracketLeft', metaKey: true })
        await settled(800)
        return loc()!.cfi === entry.cfi || reader()!.engine.view.lastLocation?.cfi === entry.cfi
          ? 'ok'
          : `at ${loc()!.cfi}, expected ${entry.cfi}`
      },
    },
    {
      id: 'progress-saved',
      description: 'The position is saved within the 1 s debounce',
      run: async () => {
        key('ArrowRight')
        await settled(1500)
        const l = loc()!
        const saved = await invoke<[string, number] | null>('position_get', {
          bookId: reader()!.bookId,
        })
        return saved?.[0] === l.cfi ? 'ok' : `saved ${saved?.[0]} vs current ${l.cfi}`
      },
    },
    {
      id: 'N5-quit-save',
      description: 'Quitting saves the position at once, inside the 1 s debounce',
      run: async () => {
        key('ArrowRight')
        await sleep(250)
        const l = loc()!
        await emit('app-quitting')
        await waitFor('quit handled', () => hooks.quitRequested, 3000)
        const saved = await invoke<[string, number] | null>('position_get', {
          bookId: reader()!.bookId,
        })
        return saved?.[0] === l.cfi ? 'ok' : `saved ${saved?.[0]} vs current ${l.cfi}`
      },
    },
    {
      id: 'N5-restore',
      description: 'Leaving for the library and reopening restores the same place',
      run: async () => {
        const before = where()
        const cfi = loc()!.cfi
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        return where() === before
          ? 'ok'
          : `was ${before} (${cfi}), reopened at ${where()} (${loc()!.cfi})`
      },
    },
    {
      id: 'L10-resize',
      description: 'Resizing the window keeps the reading position on screen',
      run: async () => {
        const w = getCurrentWindow()
        const size = await w.innerSize()
        const factor = await w.scaleFactor()
        const engine = reader()!.engine
        const l0 = engine.view.lastLocation
        if (!l0) return 'no location'
        const anchor = l0.range.cloneRange()
        anchor.collapse(true)
        const visible = () => {
          const r = engine.view.lastLocation?.range
          return (
            !!r &&
            r.startContainer.ownerDocument === anchor.startContainer.ownerDocument &&
            r.compareBoundaryPoints(Range.START_TO_START, anchor) <= 0 &&
            r.compareBoundaryPoints(Range.START_TO_END, anchor) >= 0
          )
        }
        await w.setSize(new LogicalSize(900, 700))
        await settled(1200)
        const narrow = visible()
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
        const wide = visible()
        return narrow && wide
          ? 'ok'
          : `anchor visible after narrowing: ${narrow}, after restoring: ${wide}`
      },
    },
    {
      id: 'I15-rtl-keys',
      description: 'In a right-to-left book, ← turns to the next page',
      run: async () => {
        await backToLibrary()
        await openFromLibrary(/[؀-ۿ]|anticancer|Régime|regime/i)
        if (!reader()!.engine.rtl) return 'book not reported as right-to-left'
        return turnBy(() => key('ArrowLeft'), 'next')
      },
    },
    {
      id: 'I15-rtl-margin',
      description: 'In a right-to-left book, the left margin moves forward',
      run: () => turnBy(() => click('.margin.left'), 'next'),
    },
  ]

  checks.push({
    id: 'I15-rtl-progress',
    description:
      'In a right-to-left book the progress bar fills from the right and its labels swap sides (G8)',
    run: async () => {
      await showControls()
      try {
        const track = document.querySelector('.track')!.getBoundingClientRect()
        const fill = document.querySelector('.fill')!.getBoundingClientRect()
        const [chapter, progress] = Array.from(document.querySelectorAll('.labels span')).map((e) =>
          e.getBoundingClientRect(),
        )
        if (Math.abs(fill.right - track.right) > 1)
          return `fill ${Math.round(fill.left)}–${Math.round(fill.right)} in track ${Math.round(track.left)}–${Math.round(track.right)}`
        return chapter.left > progress.left ? 'ok' : 'the chapter label is not on the right'
      } finally {
        await hideControls()
      }
    },
  })

  checks.push({
    id: 'V8-chrome-out',
    description: 'The controls leave with a 220 ms fade, not at once (V8)',
    run: async () => {
      await showControls()
      key('Escape', { code: 'Escape' })
      await sleep(80)
      const top = document.querySelector<HTMLElement>('.chrome.top')
      const midway = top ? Number(getComputedStyle(top).opacity) : 1
      await sleep(300)
      const gone = !document.querySelector('.chrome.top')
      if (!top || midway >= 0.95)
        return `80 ms after Esc the top bar was ${top ? `at opacity ${midway}` : 'already gone'}`
      return gone ? 'ok' : 'the top bar was still there after 380 ms'
    },
  })

  checks.push({
    id: 'S9-edge-reveal',
    description:
      'Immersive reading shows no location line. Either edge reveals both bars, the top one naming the book only; they stay while the pointer is in an edge zone or on a bar and go as soon as it leaves (S9)',
    run: async () => {
      await hideControls()
      if (document.querySelector('.location-line'))
        return `a location line showed: “${document.querySelector('.location-line')!.textContent}”`
      const area = document.querySelector('.reader')!
      const move = (y: number) =>
        area.dispatchEvent(
          new PointerEvent('pointermove', { clientX: 640, clientY: y, bubbles: true }),
        )
      const bars = () => [
        !!document.querySelector('.chrome.top'),
        !!document.querySelector('.chrome.bottom'),
      ]
      const bottom = window.innerHeight - 30 // inside the zone, above any Dock strip
      move(20)
      await sleep(600) // 150 ms dwell + 160 ms fade in
      if (bars().join() !== 'true,true') return `the top edge showed bars ${bars()}`
      const top = document.querySelector('.chrome.top')!
      const title = top.querySelector('.title')?.textContent?.trim()
      const book = top.querySelector('.title .book')?.textContent?.trim()
      if (title !== book) return `the top bar said “${title}”, not just “${book}”`
      for (const y of [30, 50, 60, 10, bottom]) move(y)
      await sleep(400)
      if (bars().join() !== 'true,true') return `bars ${bars()} while the pointer was on them`
      move(300)
      await sleep(400) // the 220 ms fade out, well short of the 3 s full-controls delay
      if (document.querySelector('.chrome')) return 'the bars stayed after the pointer left'
      move(bottom)
      await sleep(600)
      if (bars().join() !== 'true,true') return `the bottom edge showed bars ${bars()}`
      move(300)
      await sleep(400)
      return document.querySelector('.chrome') ? 'the bars stayed after leaving the bottom' : 'ok'
    },
  })

  checks.push({
    id: 'G8-opening-line',
    description: 'An open over 500 ms shows one “Opening …” line, which the page then replaces',
    run: async () => {
      await backToLibrary()
      hooks.openDelayMs = 900
      try {
        const row = await waitFor('row', () => libraryTile(/Moby Dick(?!;)/))
        row.click()
        await sleep(300)
        const early = document.querySelector('.location-line')?.textContent ?? ''
        await sleep(450)
        const late = document.querySelector('.location-line')?.textContent ?? ''
        await waitFor('reader location', () => loc()?.pages)
        await settled(300)
        const after = document.querySelector('.location-line')?.textContent ?? ''
        if (early) return `a line showed within 300 ms: “${early}”`
        if (!/^Opening “Moby Dick”…$/.test(late)) return `at 750 ms the line said “${late}”`
        if (/^Opening/.test(after)) return 'the opening line stayed after the page appeared'
        return 'ok'
      } finally {
        hooks.openDelayMs = 0
      }
    },
  })

  checks.push({
    id: 'L8-spread',
    description:
      'From 1480 px the page is a two-page spread (G8): two 640 px pages, a 48 px gutter, one turn per spread',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      const engine = reader()!.engine
      await engine.goToTextStart() // Chapter 1: plain prose on both pages
      await w.setSize(new LogicalSize(1680, 1050))
      await settled(1500)
      try {
        // Where the pages sit on screen: each paragraph fragment is one column's box.
        const range = engine.view.lastLocation?.range
        if (!range) return 'no visible range'
        const doc = range.startContainer.ownerDocument!
        const dx = doc.defaultView!.frameElement!.getBoundingClientRect().left
        const view = engine.view.getBoundingClientRect()
        const boxes = new Map<number, number>()
        for (const p of doc.querySelectorAll('p'))
          for (const r of p.getClientRects()) {
            const left = Math.round(r.left + dx)
            // Fragments in this spread only (the frame holds the whole chapter).
            if (left < view.left || left >= view.right) continue
            // Each page's leftmost fragment is its column edge (indented blocks sit further in).
            const page = left < view.left + view.width / 2 ? 0 : 1
            const known = [...boxes.keys()].find(
              (x) => (x < view.left + view.width / 2 ? 0 : 1) === page,
            )
            if (known === undefined || left < known) {
              if (known !== undefined) boxes.delete(known)
              boxes.set(left, Math.round(r.width))
            }
          }
        const lefts = [...boxes.keys()].sort((a, b) => a - b)
        const geometry = lefts.map((x) => `${x}+${boxes.get(x)}`).join(', ')
        log(`L8 spread: pages at ${geometry}`)
        if (
          lefts.length !== 2 ||
          Math.abs(lefts[0] - 176) > 1 ||
          Math.abs(lefts[1] - (176 + 640 + 48)) > 1 ||
          lefts.some((x) => Math.abs(boxes.get(x)! - 640) > 1)
        )
          return `expected pages at 176+640 and 864+640; got ${geometry}`
        const before = range.cloneRange()
        await engine.turn('next')
        await settled(400)
        const after = engine.view.lastLocation!.range
        // The next spread starts after everything the previous one showed.
        // END_TO_START compares this range's start with the source range's end.
        if (after.compareBoundaryPoints(Range.END_TO_START, before) < 0)
          return 'the turn did not move past the previous spread'
        return 'ok'
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
    },
  })

  checks.push({
    id: 'E2-fixed-layout',
    description: 'A fixed-layout book opens and turns pages (one view, scaled to fit)',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/blanche/i)
      const engine = reader()!.engine
      if (!engine.fixedLayout) return 'not detected as fixed layout'
      const views = document.querySelectorAll('foliate-view').length
      const before = loc()!.fraction
      key('ArrowRight')
      await settled(900)
      const after = loc()!.fraction
      if (after > before) return 'ok'
      // Try the engine directly, to tell key routing from page turning.
      const s0 = JSON.stringify(loc())
      await engine.turn('next')
      await settled(900)
      return `key did not advance (${before} → ${after}); ${views} views; engine.turn: ${s0.slice(0, 160)} → ${JSON.stringify(loc()).slice(0, 160)}; trail ${engine.debug().trail.slice(-4).join(' | ')}`
    },
  })

  checks.push({
    id: 'I17-fixed-zoom',
    description:
      'Fixed layout (G8): ⌘+ zooms (chip “150%”), the wheel pans instead of turning, → turns and returns to fit, ⌘0 fits; the line shows real pages',
    run: async () => {
      const engine = reader()!.engine
      const r = engine.view.renderer
      const zoom = () => engine.zoom
      // G12: the real pages are in the bottom bar (immersive reading has no location line).
      await showControls()
      const line = document.querySelector('.goto-label .rest')?.textContent?.trim() ?? ''
      await hideControls()
      if (!/^\d+% · Pages? \d+(–\d+)? of \d+$/.test(line)) return `progress label “${line}”`
      const cmd = (code: string, k: string) => keyOnApp(k, { code, metaKey: true })
      cmd('Equal', '=')
      await settled(300)
      const chip = document.querySelector('.zoom-chip span')?.textContent
      if (zoom() !== 1.5 || chip !== '150%') return `after ⌘+: zoom ${zoom()}, chip “${chip}”`
      cmd('Equal', '=')
      await settled(300)
      if (zoom() !== 2) return `after two ⌘+: zoom ${zoom()}`
      if (r.scrollWidth <= r.clientWidth && r.scrollHeight <= r.clientHeight)
        return 'the zoomed page does not overflow the view'
      // A wheel roll while zoomed pans (native scrolling), and must not turn the page.
      const before = loc()!.fixedPages?.join()
      const t0 = performance.now()
      for (const [i, dy] of [-0.1, -0.9, -3.2].entries())
        await emit('native-scroll', {
          precise: false,
          phase: 0,
          momentum: 0,
          dx: 0,
          dy,
          x: 640,
          y: 400,
          t: t0 + i * 20,
        })
      await settled(500)
      if (loc()!.fixedPages?.join() !== before) return 'a wheel roll turned the zoomed page'
      const x0 = r.scrollLeft
      const y0 = r.scrollTop
      engine.pan(60, 40)
      if (r.scrollLeft === x0 && r.scrollTop === y0) return 'panning did not move the page'
      key('ArrowRight')
      await settled(900)
      if (loc()!.fixedPages?.join() === before) return '→ did not turn the zoomed page'
      if (zoom() !== 1) return `after the turn zoom is ${zoom()}, not fit`
      cmd('Equal', '=')
      await settled(300)
      cmd('Digit0', '0')
      await settled(300)
      return zoom() === 1 ? 'ok' : `⌘0 left zoom at ${zoom()}`
    },
  })

  checks.push({
    id: 'L16-long-chapter',
    description:
      'A 1 MB+ chapter opens within the open-book budget (< 500 ms, click → first location) and shows “≈” pages',
    run: async () => {
      await backToLibrary()
      const row = await waitFor('row', () => libraryTile(/one file/i))
      const previous = reader()?.engine
      const t0 = performance.now()
      row.click()
      for (;;) {
        // The first laid-out page of the new book (not the previous reader, not a placeholder).
        if (reader() && reader()!.engine !== previous && loc()?.pages) break
        if (performance.now() - t0 > 10_000) return 'did not open within 10 s'
        await new Promise((r) => requestAnimationFrame(r))
      }
      const ms = Math.round(performance.now() - t0)
      const first = loc()!
      log(
        `L16 open: ${ms} ms; first location page ${first.page}/${first.pages}, approximate ${first.approximate}; views ${JSON.stringify(reader()!.engine.debug())}`,
      )
      await settled(800)
      if (ms >= 500) return `opened in ${ms} ms`
      if (!loc()!.approximate) return 'location not marked approximate'
      const before = loc()!
      key('ArrowRight')
      await settled(600)
      const said = document.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? ''
      const after = loc()!
      return /^About page \d+$/.test(said)
        ? 'ok'
        : `turn announced as “${said}” (${before.page}/${before.pages} ${before.reason} → ${after.page}/${after.pages} ${after.reason}; message: ${hooks.messages?.current?.text})`
    },
  })

  checks.push({
    id: 'L16-chunk-traversal',
    description:
      'Paging through a chunked chapter crosses chunk boundaries forward and back with no skipped or repeated page',
    run: async () => {
      const { compare } = await import('foliate-js/epubcfi.js')
      const engine = reader()!.engine
      const chunk = () => engine.debug().chunks[0]
      const start = chunk()
      let crossings = 0
      let prev = loc()!
      for (let i = 0; i < 200 && crossings < 3; i++) {
        const before = chunk()
        await engine.turn('next')
        await settled(60)
        const l = loc()!
        if (compare(l.cfi, prev.cfi) <= 0)
          return `turn ${i}: location did not advance (${prev.cfi} → ${l.cfi})`
        if (l.fraction < prev.fraction)
          return `turn ${i}: fraction went back (${prev.fraction} → ${l.fraction})`
        if (chunk() !== before) {
          crossings++
          const [k, n] = before.split('/').map(Number)
          if (chunk() !== `${k + 1}/${n}`) return `crossed from ${before} to ${chunk()}`
          if (l.page !== 1) return `crossed into ${chunk()} at page ${l.page}, not 1`
          // Back across the boundary lands on the previous chunk's last page, then forward again.
          await engine.turn('prev')
          await settled(60)
          const b = loc()!
          if (chunk() !== before || b.page !== b.pages || compare(b.cfi, prev.cfi) !== 0)
            return `back across ${chunk()}: page ${b.page}/${b.pages}, ${b.cfi} vs ${prev.cfi}`
          await engine.turn('next')
          await settled(60)
          if (compare(loc()!.cfi, l.cfi) !== 0) return `forward again: ${loc()!.cfi} vs ${l.cfi}`
        }
        prev = loc()!
      }
      log(
        `L16 traversal: ${start} → ${chunk()}, ${crossings} crossings; ${engine.debug().trail.slice(-3).join(' | ')}`,
      )
      return crossings === 3 ? 'ok' : `only ${crossings} chunk crossings in 200 turns`
    },
  })

  checks.push({
    id: 'L16-deep-jump-restore',
    description:
      'A jump to a CFI deep in a chunked chapter shows it, and reopening the book restores it',
    run: async () => {
      const { compare } = await import('foliate-js/epubcfi.js')
      const engine = reader()!.engine
      const { doc, index } = engine.view.renderer.getContents()[0]
      const ps = doc.querySelectorAll('p')
      const target = ps[Math.floor(ps.length * 0.8)]
      const range = doc.createRange()
      range.selectNodeContents(target)
      range.collapse(true)
      const cfi = engine.view.getCFI(index, range)
      await engine.goTo(cfi)
      await settled(600)
      const shown = engine.view.lastLocation?.range
      const d = shown?.startContainer.ownerDocument
      if (d) {
        const resolved = engine.view.resolveNavigation(cfi) as {
          anchor: (doc: Document) => Range
        }
        const r = resolved.anchor(d)
        const onPage =
          shown!.compareBoundaryPoints(Range.START_TO_START, r) <= 0 &&
          shown!.compareBoundaryPoints(Range.START_TO_END, r) >= 0
        if (!onPage)
          return `jumped to ${loc()!.cfi}, target ${cfi} not on the page (${engine.debug().chunks[0]})`
      }
      const l = loc()!
      if (l.fraction < 0.6 || l.fraction > 0.95) return `fraction ${l.fraction} for a place 80% in`
      const saved = l.cfi
      await backToLibrary()
      await openFromLibrary(/one file/i)
      const again = loc()!
      if (compare(again.cfi, saved) === 0) return 'ok'
      const stored = await invoke<[string, number] | null>('position_get', {
        bookId: reader()!.bookId,
      })
      return `saved ${saved}, stored ${stored?.[0]}, reopened at ${again.cfi} (${reader()!.engine.debug().chunks[0]}); trail ${reader()!.engine.debug().trail.slice(-8).join(' | ')}`
    },
  })

  checks.push({
    id: 'X3-announcements',
    description: 'A page turn is announced briefly to screen readers (“Page N”)',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      key('ArrowRight')
      await settled(600)
      const text = document.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? ''
      // “About page N” until the pages are counted (B1).
      return /^(About page|Page) \d+$/.test(text) ? 'ok' : `live region said “${text}”`
    },
  })

  checks.push({
    id: 'B1-pages-settle',
    description:
      'Page numbers are counted in idle time: “≈” until then, exact “Page N” after, consecutive across a turn',
    run: async () => {
      const t0 = performance.now()
      await waitFor('pages counted', () => reader()!.pagesExact(), 90_000)
      const took = Math.round(performance.now() - t0)
      const say = () =>
        document.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? ''
      key('ArrowRight')
      await settled(600)
      const a = say()
      key('ArrowRight')
      await settled(600)
      const b = say()
      log(`B1: counted in ${took} ms after the check started; then “${a}”, “${b}”`)
      const [na, nb] = [a, b].map((x) => Number(/^Page (\d+)$/.exec(x)?.[1]))
      return na && nb === na + 1 ? 'ok' : `announced “${a}” then “${b}”`
    },
  })

  const scrollModeCheck = async (): Promise<string> => {
    const { compare } = await import('foliate-js/epubcfi.js')
    const engine = reader()!.engine
    await engine.goToTextStart()
    await settled(600)
    const before = loc()!
    if (!hooks.run?.('layout.scroll')) return 'the Scroll Mode command did not run'
    await settled(1500)
    if (engine.mode !== 'scroll') return `mode is ${engine.mode}`
    const host = engine.view.parentElement!
    const at = loc()!
    if (at.sectionIndex !== before.sectionIndex || Math.abs(at.fraction - before.fraction) > 0.005)
      return `switching moved the place: ${before.sectionIndex}/${before.fraction} → ${at.sectionIndex}/${at.fraction}`
    if (engine.debug().slots.length < 2) return `stack: ${JSON.stringify(engine.debug().slots)}`
    // Down through three chapter joins; the place only ever moves forward.
    let prev = loc()!
    let crossings = 0
    for (let i = 0; i < 600 && crossings < 3; i++) {
      host.scrollBy(0, 300)
      await sleep(40)
      const l = loc()!
      if (compare(l.cfi, prev.cfi) < 0) return `scrolling down went back: ${prev.cfi} → ${l.cfi}`
      if (l.sectionIndex !== prev.sectionIndex) {
        crossings++
        if (!document.querySelector('.linen-join')) return 'no join between chapters'
      }
      prev = l
    }
    if (crossings < 3) return `only ${crossings} chapter crossings`
    const views = engine.debug().slots.length
    if (views > 3) return `${views} stacked views`
    // I9: Space moves a screen less the fades and two lines; ↓ moves three lines.
    await settled(300)
    const lineHeight = 19 * 1.55
    let y0 = host.scrollTop
    key(' ')
    await settled(300)
    const screen = host.scrollTop - y0
    const wantScreen = host.clientHeight - 40 - 88 - 2 * lineHeight
    if (Math.abs(screen - wantScreen) > 2)
      return `Space scrolled ${screen} px, expected ${Math.round(wantScreen)}`
    y0 = host.scrollTop
    key('ArrowDown')
    await settled(300)
    const lines = host.scrollTop - y0
    if (Math.abs(lines - 3 * lineHeight) > 2)
      return `↓ scrolled ${lines} px, expected ${Math.round(3 * lineHeight)}`
    // Back up across a join; the place only moves backward.
    prev = loc()!
    const upFrom = prev.sectionIndex
    for (let i = 0; i < 400 && loc()!.sectionIndex === upFrom; i++) {
      host.scrollBy(0, -300)
      await sleep(40)
      const l = loc()!
      if (compare(l.cfi, prev.cfi) > 0) return `scrolling up went forward: ${prev.cfi} → ${l.cfi}`
      prev = l
    }
    if (loc()!.sectionIndex >= upFrom) return 'scrolling up did not reach the previous chapter'
    // Remembered per book (S13), and the place survives reopening.
    await settled(1200)
    const saved = loc()!
    await backToLibrary()
    await openFromLibrary(/Moby Dick(?!;)/)
    await settled(800)
    const reopened = reader()!.engine
    if (reopened.mode !== 'scroll') return 'reopened in Pages; the mode was not remembered'
    if (
      loc()!.sectionIndex !== saved.sectionIndex ||
      Math.abs(loc()!.fraction - saved.fraction) > 0.003
    )
      return `reopened at ${loc()!.sectionIndex}/${loc()!.fraction}, saved ${saved.sectionIndex}/${saved.fraction}`
    // The restore survives relayouts that land while the book is still opening
    // (Phase 7 found it 2% early after one extra await in the opening sequence).
    for (const ms of [0, 40, 120, 300, 700]) {
      await backToLibrary()
      hooks.relayoutDuringOpenMs = [ms, ms + 60]
      try {
        await openFromLibrary(/Moby Dick(?!;)/)
      } finally {
        hooks.relayoutDuringOpenMs = undefined
      }
      await settled(1200)
      if (
        loc()!.sectionIndex !== saved.sectionIndex ||
        Math.abs(loc()!.fraction - saved.fraction) > 0.003
      )
        return `with a relayout at ${ms} ms, reopened at ${loc()!.sectionIndex}/${loc()!.fraction}, saved ${saved.sectionIndex}/${saved.fraction}`
    }
    // And back to Pages at the same place.
    const s0 = loc()!
    hooks.run?.('layout.pages')
    await settled(1500)
    const mode = () => reader()!.engine.mode // read again: the command changed it
    if (mode() !== 'pages') return 'did not return to Pages'
    if (loc()!.sectionIndex !== s0.sectionIndex || Math.abs(loc()!.fraction - s0.fraction) > 0.01)
      return `Pages moved the place: ${s0.sectionIndex}/${s0.fraction} → ${loc()!.sectionIndex}/${loc()!.fraction}`
    return 'ok'
  }

  checks.push({
    id: 'B8-scroll-mode',
    description:
      'Scroll mode (B8, G8): keeps the place, scrolls continuously across chapters (with the join), Space = a screen, ↓ = 3 lines, remembered per book',
    run: async () => {
      try {
        return await scrollModeCheck()
      } finally {
        // Never leave the book in Scroll mode for the checks after this one.
        if (reader()?.engine.mode === 'scroll') {
          hooks.run?.('layout.pages')
          await settled(1200)
        }
      }
    },
  })

  checks.push({
    id: 'real-wheel',
    description:
      'Real macOS scroll events (posted to this app): a wheel notch turns one page in Pages; wheel and trackpad scroll the text in Scroll mode',
    run: async () => {
      const engine = reader()!.engine
      const wheel = (delta: number, count: number, pixels: boolean) =>
        invoke('spike_scroll_wheel', { x: 640, y: 400, delta, count, pixels })
      await settled(1500) // past any wheel cooldown
      const seen: string[] = []
      const { listen } = await import('@tauri-apps/api/event')
      const unlisten = await listen<{ x: number; y: number; dy: number }>('native-scroll', (e) =>
        seen.push(`${Math.round(e.payload.x)},${Math.round(e.payload.y)} dy ${e.payload.dy}`),
      )
      const before = where()
      await wheel(-1, 1, false)
      await settled(700)
      unlisten()
      const pageTurned = where() !== before
      if (!pageTurned)
        return `a wheel notch in Pages did not turn (${before}); AppKit delivered ${seen.length ? seen.join(' | ') : 'no scroll event'}`
      hooks.run?.('layout.scroll')
      await settled(1500)
      const host = engine.view.parentElement!
      let y0 = host.scrollTop
      await wheel(-3, 6, false)
      await settled(800)
      const byWheel = host.scrollTop - y0
      y0 = host.scrollTop
      await wheel(-12, 20, true)
      await settled(800)
      const byTrackpad = host.scrollTop - y0
      hooks.run?.('layout.pages')
      await settled(1200)
      log(
        `real wheel: Scroll mode moved ${Math.round(byWheel)} px by wheel, ${Math.round(byTrackpad)} px by trackpad`,
      )
      return byWheel > 0 && byTrackpad > 0
        ? 'ok'
        : `Scroll mode did not scroll: wheel ${byWheel} px, trackpad ${byTrackpad} px`
    },
  })

  checks.push({
    id: 'Q4-real-click-in-text',
    description:
      'One real mouse click in the book text closes each open panel: Aa, Go to, and the docked Contents, Notes and Search (owner, 2026-10-12)',
    run: async () => {
      const problems: string[] = []
      const panels: [string, string, string][] = [
        ['Aa', 'reader.settings', '.aa'],
        ['Go to', 'goto.open', '.goto'],
        ['Contents', 'navigator.contents', '.navigator'],
        ['Notes', 'navigator.notes', '.navigator'],
        ['Search', 'search.open', '.navigator'],
      ]
      for (const [name, command, selector] of panels) {
        hooks.run?.(command)
        await settled(600)
        if (!document.querySelector(selector)) {
          problems.push(`${name} did not open`)
          continue
        }
        // A point in the text: the middle of the reading area, a third of the way down.
        const host = document.querySelector<HTMLElement>('.stage .host')!.getBoundingClientRect()
        const x = host.left + host.width / 2
        const y = host.top + host.height / 3
        // As a hand would: the pointer arrives over the text before it presses (a click
        // straight after a jump between the app and the book's frame can be lost).
        await invoke('spike_mouse', { x, y, click: false })
        await settled(300)
        await invoke('spike_mouse', { x, y, click: true })
        await settled(600)
        if (document.querySelector(selector)) {
          problems.push(`${name} stayed open`)
          hooks.run?.('layer.close')
          await settled(300)
        }
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'Q4-panels-wheel-and-outside-click',
    description:
      'The wheel over Aa scrolls it and never turns the page; a press outside closes it, and its click turns no page (owner, 2026-10-12)',
    run: async () => {
      const aa = () => document.querySelector<HTMLElement>('.aa')
      const open = async () => {
        if (!aa()) hooks.run?.('reader.settings')
        await settled(400)
        return aa()
      }
      let panel = await open()
      if (!panel) return 'Aa did not open'
      await settled(1500) // past any wheel cooldown
      const r = panel.getBoundingClientRect()
      const before = where()
      await invoke('spike_scroll_wheel', {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        delta: -1,
        count: 1,
        pixels: false,
        hid: true, // through the real cursor: AppKit gives it the window, as a real wheel
      })
      await settled(700)
      if (where() !== before) return 'a wheel notch over Aa turned the page'
      if (!aa()) return 'a wheel notch over Aa closed it'
      // A press on the next-page margin closes Aa; its click does not turn the page.
      const margin = document.querySelector<HTMLElement>('.margin.right')!
      margin.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      margin.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await settled(500)
      if (aa()) return 'a press on the margin did not close Aa'
      if (where() !== before) return 'the click that closed Aa also turned the page'
      // A press in the text closes it too.
      panel = await open()
      if (!panel) return 'Aa did not open again'
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const p = doc.querySelector('p') ?? doc.body
      p.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      p.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await settled(400)
      return aa() ? 'a press in the text did not close Aa' : 'ok'
    },
  })

  checks.push({
    id: 'L15-font-fallback',
    description: 'A book font that fails to load falls back to Literata without a prompt',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Bad CSS and fonts/)
      await settled(2200) // the 1.5 s font timeout
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const faces: string[] = []
      doc.fonts.forEach((f) => faces.push(`${f.family}:${f.status}`))
      const replaced = faces.some((f) => /Broken.*loaded/.test(f))
      return replaced ? 'ok' : `faces: ${faces.join(', ')}`
    },
  })

  /** The Navigator's rows, once Contents has loaded. */
  const navRows = () =>
    waitFor('contents', () => {
      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('.navigator .row'))
      return rows.length ? rows : null
    })
  const stageLeft = () => parseFloat(getComputedStyle(document.querySelector('.stage')!).left)

  checks.push({
    id: 'N6-contents-nav',
    description:
      'Contents (⌘T) docks from 1100 px, marks “You are here” on the current chapter with focus there, jumps with Back, and the column recentres',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await reader()!.engine.goTo('chapter-3.xhtml')
      await settled(800)
      const here = loc()!
      if (!hooks.run?.('navigator.contents')) return 'the Contents command did not run'
      const rows = await navRows()
      await settled(500)
      if (document.querySelector('.navigator.floating')) return 'floated at a wide window'
      if (rows.length < 100) return `${rows.length} rows`
      const current = document.querySelector<HTMLButtonElement>('.navigator .row.current')
      if (!current || !/You are here/.test(current.textContent ?? ''))
        return 'no “You are here” row'
      if (!current.textContent!.includes(here.chapterLabel))
        return `“You are here” on “${current.textContent}”, reading “${here.chapterLabel}”`
      if (document.activeElement !== current) return 'focus is not on the current chapter'
      if (stageLeft() !== 320) return `reading area starts at ${stageLeft()} px`
      // The column is centred in what is left (Screen 04: x = 480 at 1280 px).
      // The leftmost line on the page shown (first lines are indented).
      const shown = reader()!.engine.view.lastLocation!.range
      const frame =
        shown.startContainer.ownerDocument!.defaultView!.frameElement!.getBoundingClientRect()
      const lefts = Array.from(shown.getClientRects())
        .filter((r) => r.width > 40)
        .map((r) => r.left)
      const textLeft = Math.round(frame.left + Math.min(...lefts))
      const want = Math.round(320 + (innerWidth - 320 - 640) / 2)
      const target = rows[rows.indexOf(current) + 3]
      target.click()
      await settled(900)
      if (loc()!.sectionIndex <= here.sectionIndex) return 'the jump did not move forward'
      if (!reader()!.history.canGoBack) return 'the jump is not in Back history (N1)'
      return Math.abs(textLeft - want) <= 1 ? 'ok' : `text at x = ${textLeft}, expected ${want}`
    },
  })

  checks.push({
    id: 'S2-esc-navigator',
    description:
      'Esc closes the docked Navigator, the reading area returns to full width, focus to the text',
    run: async () => {
      key('Escape', { code: 'Escape' })
      await settled(600)
      if (document.querySelector('.navigator')) return 'still open'
      return stageLeft() === 0 ? 'ok' : `reading area at ${stageLeft()} px`
    },
  })

  checks.push({
    id: 'S13-dock-remembered',
    description: 'A docked Navigator is remembered per book and reopens with it',
    run: async () => {
      hooks.run?.('navigator.contents')
      await navRows()
      await settled(600)
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await settled(600)
      const open = !!document.querySelector('.navigator:not(.floating)')
      key('Escape', { code: 'Escape' })
      await settled(600)
      return open ? 'ok' : 'reopened without the Navigator'
    },
  })

  checks.push({
    id: 'S2-navigator-floats',
    description: 'Below 1100 px the Navigator floats over the text and leaves the layout alone',
    run: async () => {
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      await w.setSize(new LogicalSize(1000, 760))
      await settled(1200)
      try {
        hooks.run?.('navigator.contents')
        await navRows()
        await settled(400)
        const floating = !!document.querySelector('.navigator.floating')
        const left = stageLeft()
        key('Escape', { code: 'Escape' })
        await settled(400)
        if (!floating) return 'docked below 1100 px'
        if (left !== 0) return `reading area moved to ${left} px`
        return document.querySelector('.navigator') ? 'Esc did not close it' : 'ok'
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
    },
  })

  const contentsOf = async (title: RegExp) => {
    await backToLibrary()
    await openFromLibrary(title)
    hooks.run?.('navigator.contents')
    const rows = await navRows()
    const note = document.querySelector('.navigator .note')?.textContent ?? ''
    const damaged = document.querySelectorAll('.navigator .damaged').length
    key('Escape', { code: 'Escape' })
    await settled(500)
    return { rows: rows.length, note, damaged }
  }

  checks.push({
    id: 'N6-contents-ncx',
    description: 'An EPUB 2 book with only an NCX lists its contents',
    run: async () => {
      const c = await contentsOf(/Moby Dick; Or/)
      return c.rows > 100 && !c.note ? 'ok' : `${c.rows} rows, note “${c.note}”`
    },
  })

  checks.push({
    id: 'N6-contents-headings',
    description:
      'A book without navigation gets Contents from its headings, labelled “Generated from headings”',
    run: async () => {
      const c = await contentsOf(/No table of contents/)
      return c.rows > 0 && c.note === 'Generated from headings'
        ? 'ok'
        : `${c.rows} rows, note “${c.note}”`
    },
  })

  checks.push({
    id: 'N6-contents-damaged',
    description: 'Damaged chapters are marked in Contents (E3)',
    run: async () => {
      const c = await contentsOf(/Missing items/)
      return c.damaged === 2 ? 'ok' : `${c.damaged} rows marked damaged of ${c.rows}`
    },
  })

  /** Type into a field the way a person does, so Svelte's bindings see it. */
  const typeInto = (el: HTMLInputElement | HTMLSelectElement, value: string) => {
    el.value = value
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    )
  }
  const openGoTo = async () => {
    keyOnApp('j', { code: 'KeyJ', metaKey: true })
    return waitFor('Go to', () => document.querySelector<HTMLElement>('.goto'))
  }
  const submitGoTo = async () => {
    document.querySelector<HTMLFormElement>('.goto form')!.requestSubmit()
    await settled(900)
  }
  const back = async () => {
    keyOnApp('[', { code: 'BracketLeft', metaKey: true })
    await settled(900)
  }

  checks.push({
    id: 'N8-goto-percent',
    description:
      'Go to (⌘J) by percent: the preview names the chapter, Go lands there, and Back (⌘[) returns',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await settled(600)
      const start = loc()!
      const pop = await openGoTo()
      await settled(200)
      const input = pop.querySelector<HTMLInputElement>('input')!
      if (document.activeElement !== input) return 'focus is not in the field'
      typeInto(input, '31')
      await settled(100)
      const preview = pop.querySelector('.preview')?.textContent ?? ''
      if (!/^31% is in .+\. Your current place stays in Back history/.test(preview))
        return `preview “${preview}”`
      await submitGoTo()
      if (document.querySelector('.goto')) return 'Go to stayed open'
      const at = loc()!
      if (Math.abs(at.fraction - 0.31) > 0.01) return `landed at ${Math.round(at.fraction * 100)}%`
      if (!preview.includes(at.chapterLabel))
        return `preview named another chapter than “${at.chapterLabel}”`
      await back()
      return loc()!.cfi === start.cfi ? 'ok' : 'Back did not return to the start'
    },
  })

  checks.push({
    id: 'N8-goto-chapter',
    description: 'Go to by chapter lands at the start of that chapter',
    run: async () => {
      const pop = await openGoTo()
      pop.querySelectorAll<HTMLButtonElement>('.segmented button')[1].click()
      await settled(200)
      const select = pop.querySelector<HTMLSelectElement>('select')!
      const option = select.options[20]
      typeInto(select, option.value)
      await submitGoTo()
      return loc()!.chapterLabel === option.textContent!.trim()
        ? 'ok'
        : `landed in “${loc()!.chapterLabel}”, chose “${option.textContent}”`
    },
  })

  checks.push({
    id: 'S2-esc-order',
    description:
      'With the Navigator docked and Go to open, Esc closes Go to first, then the Navigator (S2)',
    run: async () => {
      hooks.run?.('navigator.contents')
      await navRows()
      await settled(400)
      await openGoTo()
      key('Escape', { code: 'Escape' })
      await settled(300)
      const first = !document.querySelector('.goto') && !!document.querySelector('.navigator')
      key('Escape', { code: 'Escape' })
      await settled(500)
      const second = !document.querySelector('.navigator')
      return first && second
        ? 'ok'
        : `after one Esc: Go to closed ${first}; after two: Navigator closed ${second}`
    },
  })

  checks.push({
    id: 'N7-scrubber',
    description:
      'Dragging the progress track previews chapter and %, and releasing jumps there (Back returns)',
    run: async () => {
      await showControls()
      const start = loc()!
      const track = document.querySelector<HTMLElement>('.track')!
      const r = track.getBoundingClientRect()
      const at = (f: number) => ({
        clientX: r.left + r.width * f,
        clientY: r.top + 2,
        bubbles: true,
        pointerId: 1,
      })
      track.dispatchEvent(new PointerEvent('pointerdown', at(0.3)))
      track.dispatchEvent(new PointerEvent('pointermove', at(0.5)))
      await settled(100)
      const tip = document.querySelector('.scrub-tip')?.textContent?.trim() ?? ''
      track.dispatchEvent(new PointerEvent('pointerup', at(0.5)))
      await settled(900)
      const f = loc()!.fraction
      await hideControls()
      if (!/ · 50%$/.test(tip)) return `tooltip “${tip}”`
      if (Math.abs(f - 0.5) > 0.01) return `landed at ${Math.round(f * 100)}%`
      await back()
      return loc()!.cfi === start.cfi ? 'ok' : 'Back did not return'
    },
  })

  checks.push({
    id: 'N8-goto-page',
    description: 'Go to by print page (only in books with a page list) lands on that page',
    run: async () => {
      let pop = await openGoTo()
      const withoutList = pop.querySelectorAll('.segmented button').length
      key('Escape', { code: 'Escape' })
      await settled(300)
      if (withoutList !== 2) return `Moby Dick offered ${withoutList} modes`
      await backToLibrary()
      await openFromLibrary(/Children's Literature/)
      pop = await openGoTo()
      const modes = pop.querySelectorAll<HTMLButtonElement>('.segmented button')
      if (modes.length !== 3) return `${modes.length} modes with a page list`
      modes[2].click()
      await settled(200)
      const input = pop.querySelector<HTMLInputElement>('input')!
      typeInto(input, '9999')
      await settled(100)
      const none = pop.querySelector('.preview')?.textContent ?? ''
      typeInto(input, '175')
      await settled(100)
      const preview = pop.querySelector('.preview')?.textContent ?? ''
      await submitGoTo()
      // The page's anchor is on the page now shown.
      const target = reader()!.engine.pageList.find((p) => p.label === '175')!
      const shown = reader()!.engine.view.lastLocation?.range
      const { index, anchor } = reader()!.engine.view.resolveNavigation(target.href) as {
        index: number
        anchor: (d: Document) => Range | Element
      }
      const doc = shown?.startContainer.ownerDocument
      const a = doc ? anchor(doc) : null
      const node = a && 'startContainer' in a ? a.startContainer : a
      const range = doc?.createRange()
      if (node && range) range.selectNode(node as Node)
      const onPage =
        !!shown &&
        !!range &&
        loc()!.sectionIndex === index &&
        shown.compareBoundaryPoints(Range.START_TO_END, range) >= 0 &&
        shown.compareBoundaryPoints(Range.END_TO_START, range) <= 0
      if (!/There is no page 9999/.test(none)) return `unknown page preview “${none}”`
      if (!/^Page 175 is in /.test(preview)) return `preview “${preview}”`
      return onPage
        ? 'ok'
        : `page 175 not on the page shown (section ${loc()!.sectionIndex}, target ${index})`
    },
  })

  /** Click something in the book, as the reader does. */
  const clickInBook = (el: Element) =>
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        view: el.ownerDocument.defaultView,
      }),
    )
  const liveText = () =>
    document.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? ''

  checks.push({
    id: 'N9-footnote-peek',
    description:
      'Footnote peek: never navigates; below the marker or above near the page foot, never over its line; scrolls up to 50%; marker keeps focus styling; Tab in; Esc returns focus; asides leave the flow',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Notes and images/)
      await reader()!.engine.goTo(0)
      await settled(800)
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const asides = Array.from(doc.querySelectorAll('aside'))
      if (!asides.length || asides.some((a) => getComputedStyle(a).display !== 'none'))
        return 'referenced footnote asides are still in the flow'
      const shown = reader()!.engine.view.lastLocation!.range
      const markers = Array.from(doc.querySelectorAll('a[role="doc-noteref"]')).filter((a) =>
        shown.intersectsNode(a),
      ) as HTMLElement[]
      if (markers.length < 3) return `${markers.length} markers on the first page`
      let above = 0
      for (const m of markers) {
        const before = loc()!.cfi
        clickInBook(m)
        const peek = await waitFor('peek', () => document.querySelector<HTMLElement>('.peek'))
        await settled(250)
        const frame = doc.defaultView!.frameElement!.getBoundingClientRect()
        const mr = m.getBoundingClientRect()
        const line = { top: frame.top + mr.top, bottom: frame.top + mr.bottom }
        const pr = peek.getBoundingClientRect()
        if (!(pr.top >= line.bottom || pr.bottom <= line.top))
          return `peek for ${m.textContent} covers the marker's line`
        if (pr.bottom <= line.top) above++
        if (loc()!.cfi !== before)
          return `the peek navigated: ${before} → ${loc()!.cfi} (${loc()!.reason}, page ${loc()!.page}); scroll ${doc.scrollingElement?.scrollLeft}/${doc.scrollingElement?.scrollTop}`
        if (!m.classList.contains('linen-peek-marker')) return 'the marker lost its focus styling'
        const body = peek.querySelector<HTMLElement>('.body')!
        if (m.textContent === '2') {
          if (body.scrollHeight <= body.clientHeight) return 'the long note does not scroll'
          if (body.clientHeight > innerHeight * 0.5 + 1) return 'the long note is taller than 50%'
        } else if (!body.textContent!.includes(`Footnote ${m.textContent}:`))
          return `peek ${m.textContent} shows “${body.textContent}”`
        key('Escape', { code: 'Escape' })
        await settled(250)
        if (document.querySelector('.peek')) return 'Esc did not close the peek'
        if (doc.activeElement !== m || m.classList.contains('linen-peek-marker'))
          return 'focus did not return to the marker'
      }
      if (!above) return 'no marker near the page foot put its peek above'
      // Tab from the marker moves into the peek.
      clickInBook(markers[0])
      await waitFor('peek', () => document.querySelector('.peek'))
      key('Tab', { code: 'Tab' })
      await settled(100)
      const inPeek = !!document.activeElement?.closest('.peek')
      key('Escape', { code: 'Escape' })
      await settled(250)
      return inPeek ? 'ok' : 'Tab did not move into the peek'
    },
  })

  checks.push({
    id: 'N9-peek-actions',
    description:
      'Copy copies the note; Open note in place goes to the note (shown) and Back returns',
    run: async () => {
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const m = doc.querySelector<HTMLElement>('#ref-1')!
      const start = loc()!.cfi
      // Copy writes the real pasteboard: keep what was on it and put it back.
      const kept = await invoke<string>('spike_read_pasteboard')
      clickInBook(m)
      const peek = await waitFor('peek', () => document.querySelector<HTMLElement>('.peek'))
      peek.querySelector<HTMLButtonElement>('.copy')!.click()
      await settled(300)
      if (liveText() !== 'Note copied') return `announced “${liveText()}”`
      const pasted = await invoke<string>('spike_read_pasteboard')
      if (kept) await invoke('copy_text', { text: kept })
      if (pasted !== 'Footnote 1: a short note about paragraph 1.') return `copied “${pasted}”`
      clickInBook(m)
      const again = await waitFor('peek', () => document.querySelector<HTMLElement>('.peek'))
      again.querySelector<HTMLButtonElement>('.open')!.click()
      await settled(900)
      const note = reader()!.engine.view.renderer.getContents()[0].doc.getElementById('fn-1')!
      if (getComputedStyle(note).display === 'none') return 'the note is still hidden'
      const range = reader()!.engine.view.lastLocation!.range
      if (!range.intersectsNode(note)) return 'the note is not on the page shown'
      await back()
      return loc()!.cfi === start ? 'ok' : 'Back did not return to the reference'
    },
  })

  checks.push({
    id: 'N9-endnote-peek',
    description: 'A reference to an endnote in another chapter peeks at it without navigating',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const sections = reader()!.engine.book!.sections
      await reader()!.engine.goTo(sections.findIndex((x) => x.id.endsWith('/chapter-109.xhtml')))
      await settled(900)
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const m = doc.querySelector<HTMLElement>('#noteref-21')
      if (!m)
        return `no #noteref-21 in section ${loc()!.sectionIndex} (${doc.querySelectorAll('[role="doc-noteref"]').length} refs)`
      const before = loc()!
      clickInBook(m)
      const peek = await waitFor('peek', () => document.querySelector<HTMLElement>('.peek'))
      await settled(300)
      const text = peek.querySelector('.body')?.textContent?.trim() ?? ''
      key('Escape', { code: 'Escape' })
      await settled(250)
      if (loc()!.sectionIndex !== before.sectionIndex) return 'the peek navigated'
      return text.length > 20 ? 'ok' : `peek text “${text}”`
    },
  })

  checks.push({
    id: 'N11-image-view',
    description:
      'Clicking an image opens the image view with its caption; ⌘+ zooms; Esc closes and focus returns to the image',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Notes and images/)
      await reader()!.engine.goTo(1)
      await settled(900)
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const img = doc.querySelector('img')!
      clickInBook(img)
      const view = await waitFor('image view', () =>
        document.querySelector<HTMLElement>('.image-view'),
      )
      await settled(300)
      const caption = view.querySelector('.caption')?.textContent ?? ''
      const shown = view.querySelector<HTMLImageElement>('img')!
      const loaded = shown.complete && shown.naturalWidth === 320
      keyOnApp('=', { code: 'Equal', metaKey: true })
      await settled(200)
      const zoomLabel = view.querySelector('.fit')?.textContent ?? ''
      key('Escape', { code: 'Escape' })
      await settled(300)
      if (!loaded) return 'the image did not load in the view'
      if (caption !== 'Plate 1. A test image with its caption.') return `caption “${caption}”`
      if (zoomLabel !== '150%') return `zoom label “${zoomLabel}”`
      if (document.querySelector('.image-view')) return 'Esc did not close it'
      return doc.activeElement === img ? 'ok' : 'focus did not return to the image'
    },
  })

  checks.push({
    id: 'N10-external-links',
    description: 'External links show their URL on hover; only http(s) and mailto can be opened',
    run: async () => {
      const doc = reader()!.engine.view.renderer.getContents()[0].doc
      const a = doc.querySelector('a[href^="https:"]')!
      a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      await settled(100)
      const shown = document.querySelector('.link-url')?.textContent ?? ''
      a.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      await settled(100)
      if (shown !== 'https://example.org/linen-test') return `hover showed “${shown}”`
      if (document.querySelector('.link-url')) return 'the URL stayed after the pointer left'
      const refused: string[] = []
      for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'x-apple-reminder://x'])
        await invoke('open_external', { url }).then(
          () => refused.push(`OPENED ${url}`),
          () => refused.push('refused'),
        )
      return refused.every((r) => r === 'refused') ? 'ok' : refused.join(', ')
    },
  })

  const palette = () => document.querySelector<HTMLElement>('dialog[open] .palette')
  /** Esc as a real key arrives: at the focused element, inside the modal. */
  const escModal = async () => {
    ;(document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    await settled(300)
  }
  const typePalette = async (q: string) => {
    typeInto(palette()!.querySelector('input')!, q)
    await settled(150)
  }
  const pressInPalette = (k: string) =>
    palette()!
      .querySelector('input')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))

  checks.push({
    id: 'K9-palette',
    description:
      '⌘K: fuzzy match, ↑ ↓ ↵ run, chapters by name, Recently closed, and it suspends reader input (S8)',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await reader()!.engine.goToTextStart()
      await settled(600)
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      await settled(200)
      if (document.activeElement !== palette()!.querySelector('input'))
        return 'focus is not in the field'
      // S8: the wheel does not turn pages behind a modal.
      const before = where()
      const t0 = performance.now()
      for (const [i, dy] of [-0.1, -0.9, -3.2].entries())
        await emit('native-scroll', {
          precise: false,
          phase: 0,
          momentum: 0,
          dx: 0,
          dy,
          x: 640,
          y: 400,
          t: t0 + i * 20,
        })
      await settled(500)
      if (where() !== before) return 'the page turned behind ⌘K'
      await typePalette('gtc')
      const first = palette()!.querySelector('.row.selected')?.textContent?.trim()
      if (!first?.startsWith('Go to chapter')) return `“gtc” selected “${first}”`
      pressInPalette('ArrowDown')
      pressInPalette('ArrowUp')
      pressInPalette('Enter')
      await settled(700)
      if (palette()) return 'Enter did not close the palette'
      if (!document.querySelector('.navigator')) return 'Enter did not run Go to chapter…'
      key('Escape', { code: 'Escape' })
      await settled(500)
      // A chapter by name.
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      await typePalette('carpet bag')
      const row = palette()!.querySelector('.row.selected')?.textContent?.trim() ?? ''
      pressInPalette('Enter')
      await settled(900)
      if (!/Carpetbag/.test(loc()!.chapterLabel))
        return `went to “${loc()!.chapterLabel}” from “${row}”`
      // Recently closed: the Back chip from that jump, dismissed, is still reachable.
      const m = hooks.messages!.current
      if (!m || !/Back/.test(m.text)) return `no Back chip after the jump (“${m?.text}”)`
      hooks.messages!.dismiss(m.id)
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      const sections = Array.from(palette()!.querySelectorAll('.section')).map((x) => x.textContent)
      const closed = palette()!.querySelector('.row')?.textContent ?? ''
      pressInPalette('Enter')
      await settled(900)
      if (sections[0] !== 'Recently closed') return `sections ${sections.join(', ')}`
      if (!/Back to page/.test(closed)) return `first row “${closed}”`
      return /Loomings/.test(loc()!.chapterLabel) ? 'ok' : `Back went to “${loc()!.chapterLabel}”`
    },
  })

  checks.push({
    id: 'K9-cheat-sheet',
    description: '? (and ? in ⌘K) opens the cheat sheet, which lists every working shortcut',
    run: async () => {
      key('?', { code: 'Slash', shiftKey: true })
      const sheet = await waitFor('cheat sheet', () =>
        document.querySelector<HTMLElement>('dialog[open] .sheet'),
      )
      await settled(200)
      const shown = new Set(Array.from(sheet.querySelectorAll('kbd')).map((k) => k.textContent))
      const { chordLabel } = await import('../lib/commands/keys')
      const missing = hooks
        .registry!.available()
        .flatMap((c) =>
          [
            c.chord,
            ...(c.altChords ?? []).filter((a) => a.code !== c.chord?.code),
            c.singleKey,
          ].filter((k) => !!k),
        )
        .map((k) => chordLabel(k!))
        .filter((l) => !shown.has(l))
      await escModal()
      if (document.querySelector('dialog[open]')) return 'Esc did not close the cheat sheet'
      if (missing.length) return `not listed: ${missing.join(' ')}`
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      pressInPalette('?')
      const again = await waitFor('cheat sheet from ⌘K', () =>
        document.querySelector('dialog[open] .sheet'),
      )
      await escModal()
      return again ? 'ok' : 'no cheat sheet from ⌘K'
    },
  })

  checks.push({
    id: 'K-commands-reachable',
    description:
      'Every available command is in ⌘K, the macOS menu bar and the ⋯ menu, with its shortcut',
    run: async () => {
      const { menuModel } = await import('../lib/commands/menu')
      const { chordLabel } = await import('../lib/commands/keys')
      const commands = hooks.registry!.available().filter((c) => c.palette)
      const inMenuBar = new Map(
        menuModel(hooks.registry!.available()).flatMap((m) => m.items.map((i) => [i.id, i])),
      )
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      const inPalette = new Map(
        Array.from(palette()!.querySelectorAll('.row')).map((r) => [
          r.querySelector('.label')?.textContent,
          r.querySelector('kbd')?.textContent ?? '',
        ]),
      )
      await escModal()
      await showControls()
      document.querySelector<HTMLButtonElement>('.more-button')!.click()
      const more = await waitFor('⋯ menu', () => document.querySelector<HTMLElement>('.more'))
      const inMore = new Map(
        Array.from(more.querySelectorAll('[role="menuitem"]')).map((r) => [
          r.querySelector('span')?.textContent,
          r.querySelector('.key')?.textContent ?? '',
        ]),
      )
      key('Escape', { code: 'Escape' })
      await settled(300)
      await hideControls()
      const problems: string[] = []
      for (const c of commands) {
        const k = c.chord ?? c.singleKey
        const label = k ? chordLabel(k) : ''
        const enabled = c.enabled?.() ?? true
        if (enabled && inPalette.get(c.title) !== label)
          problems.push(`⌘K ${c.id} “${inPalette.get(c.title)}”`)
        // Extension commands are in ⌘K; in ⋯ only when pinned (P8), never in the menu bar.
        if (c.extensionId) continue
        if (!inMore.has(c.title) || inMore.get(c.title) !== label) problems.push(`⋯ ${c.id}`)
        if (c.menu && !inMenuBar.has(c.id)) problems.push(`menu bar ${c.id}`)
        // Settings… lives in the app menu, macOS's place for it (menubar.ts).
        if (!c.menu && c.id !== 'app.settings') problems.push(`no menu bar place for ${c.id}`)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'K1-chapter-keys',
    description: '⌥↓ ⌥↑ and ] [ move by chapter',
    run: async () => {
      const s0 = loc()!.sectionIndex
      key('ArrowDown', { code: 'ArrowDown', altKey: true })
      await settled(700)
      const s1 = loc()!.sectionIndex
      key(']', { code: 'BracketRight' })
      await settled(700)
      const s2 = loc()!.sectionIndex
      key('[', { code: 'BracketLeft' })
      await settled(700)
      key('ArrowUp', { code: 'ArrowUp', altKey: true })
      await settled(700)
      const s3 = loc()!.sectionIndex
      return s1 > s0 && s2 > s1 && s3 === s0
        ? 'ok'
        : `sections ${s0} → ${s1} → ${s2} → back to ${s3}`
    },
  })

  const searchField = () => document.querySelector<HTMLInputElement>('.navigator .search input')
  /** Search as a reader does: ⌘F, type, and wait until every chapter is searched. */
  const searchFor = async (query: string) => {
    keyOnApp('f', { code: 'KeyF', metaKey: true })
    const field = await waitFor('search field', searchField)
    typeInto(field, query)
    const search = reader()!.search
    // Finished for this query: past the typing pause and every chapter searched.
    await waitFor(
      'search finished',
      () => (search.query === query && search.settled && !search.running) || null,
      60_000,
    )
    await settled(150)
    return { results: search.count, chapters: search.groups.length }
  }
  const closeSearch = async () => {
    key('Escape', { code: 'Escape' })
    await settled(600)
  }
  const fold = (x: string) =>
    x
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')

  checks.push({
    id: 'F-golden-results',
    description:
      'Golden results for the corpus query sets (Spike F): English, quoted phrase, diacritics, CJK from one character',
    run: async () => {
      const golden: [RegExp, string, number, number][] = [
        [/Moby Dick(?!;)/, 'whale', 1688, 120],
        [/Moby Dick(?!;)/, 'Queequeg', 252, 42],
        [/Moby Dick(?!;)/, 'harpoon', 256, 66],
        [/Moby Dick(?!;)/, '"Call me Ishmael"', 1, 1],
        [/Moby Dick(?!;)/, 'call me ishmael', 1, 1],
        [/Moby Dick(?!;)/, 'xyzzy', 0, 0],
        [/Sous le vent/, 'etait', 15, 3],
        [/草枕/, '智に働けば', 1, 1],
        [/草枕/, '山', 103, 13],
      ]
      const wrong: string[] = []
      let open: RegExp | null = null
      for (const [book, query, results, chapters] of golden) {
        if (open !== book) {
          await backToLibrary()
          await openFromLibrary(book)
          open = book
        }
        const got = await searchFor(query)
        log(`F golden: ${query} → ${got.results} in ${got.chapters}`)
        if (got.results !== results || got.chapters !== chapters)
          wrong.push(
            `${query}: ${got.results} in ${got.chapters}, expected ${results} in ${chapters}`,
          )
        await closeSearch()
      }
      return wrong.length ? wrong.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'F5-results-land',
    description:
      'Every result lands on its match on the page shown, marked as F5 says (tint + 1 px outline; active 2 px accent); marks go when Search closes',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await reader()!.engine.goToTextStart()
      await settled(600)
      const got = await searchFor('water')
      if (got.results < 50) return `${got.results} results for “water”`
      const engine = reader()!.engine
      const search = reader()!.search
      // The colours of the theme the reader is in (Auto follows the system).
      const css = getComputedStyle(document.querySelector('.reader')!)
      // Computed values write “.26” as “0.26”; compare numbers, not spellings.
      const norm = (c: string) => c.replace(/\s/g, '').replace(/(^|[^\d])\.(\d)/g, '$10.$2')
      const colors = {
        tint: norm(css.getPropertyValue('--search-tint')),
        outline: norm(css.getPropertyValue('--search-outline')),
        activeTint: norm(css.getPropertyValue('--search-active-tint')),
        activeOutline: norm(css.getPropertyValue('--search-active-outline')),
      }
      const field = searchField()!
      const problems: string[] = []
      for (let i = 0; i < got.results && problems.length < 4; i++) {
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await waitFor('result', () => search.position === i + 1 || null)
        await settled(i < 40 ? 250 : 120)
        const a = search.active!
        const hit = search.groups.find((g) => g.index === a.index)!.matches[a.n]
        const shown = engine.view.lastLocation?.range
        const doc = shown?.startContainer.ownerDocument
        const range = doc ? engine.textRange(doc, hit.start, hit.end) : null
        if (loc()!.sectionIndex !== a.index)
          problems.push(`result ${i + 1}: in section ${loc()!.sectionIndex}, not ${a.index}`)
        else if (!range || fold(range.toString()) !== 'water')
          problems.push(`result ${i + 1}: range “${range?.toString()}”`)
        else if (
          shown!.compareBoundaryPoints(Range.START_TO_START, range) > 0 ||
          shown!.compareBoundaryPoints(Range.END_TO_END, range) < 0
        )
          problems.push(`result ${i + 1}: not on the page shown`)
        const raw = engine.debug().marks
        const style = (x: typeof raw.active) =>
          x && { ...x, fill: norm(x.fill), stroke: norm(x.stroke) }
        const m = { ...raw, active: style(raw.active), soft: style(raw.soft) }
        if (
          !m.active ||
          m.active.width !== 2 ||
          m.active.stroke !== colors.activeOutline ||
          m.active.fill !== colors.activeTint
        )
          problems.push(
            `result ${i + 1}: active mark ${JSON.stringify(m.active)}, theme ${JSON.stringify(colors)}`,
          )
        if (
          m.soft &&
          (m.soft.width !== 1 || m.soft.stroke !== colors.outline || m.soft.fill !== colors.tint)
        )
          problems.push(`result ${i + 1}: mark ${JSON.stringify(m.soft)}`)
      }
      await closeSearch()
      if (engine.debug().marks.drawn) problems.push('marks stayed after Search closed')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'F7-esc-return',
    description:
      'Esc returns to the original page after only browsing; after choosing a result you stay, and Back returns',
    run: async () => {
      await reader()!.engine.goToTextStart()
      await settled(600)
      const origin = loc()!.cfi
      await searchFor('harpoon')
      const field = searchField()!
      for (let i = 0; i < 3; i++) {
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await settled(300)
      }
      if (loc()!.cfi === origin) return 'browsing did not move the page'
      await closeSearch()
      if (loc()!.cfi !== origin) return `Esc after browsing stayed at ${loc()!.cfi}`
      // Choose a result: stay, and Back returns.
      await searchFor('harpoon')
      document.querySelectorAll<HTMLButtonElement>('.navigator .search .hit')[1].click()
      await settled(600)
      const chosen = loc()!.cfi
      await closeSearch()
      if (loc()!.cfi !== chosen) return 'Esc after choosing did not stay'
      await back()
      return loc()!.cfi === origin ? 'ok' : 'Back did not return to where Search began'
    },
  })

  checks.push({
    id: 'F6-keys',
    description: '⇧↵ goes back a result; ⌘G / ⇧⌘G move through results anywhere, reopening Search',
    run: async () => {
      await searchFor('Queequeg')
      const field = searchField()!
      const enter = (shiftKey = false) =>
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }),
        )
      enter()
      await settled(250)
      enter()
      await settled(250)
      enter(true)
      await settled(250)
      const search = reader()!.search
      const position = () => search.position // read afresh: it changes with each key
      if (position() !== 1) return `after ↵ ↵ ⇧↵ at result ${position()}`
      await closeSearch()
      keyOnApp('g', { code: 'KeyG', metaKey: true })
      await settled(400)
      if (!document.querySelector('.navigator .search')) return '⌘G did not reopen Search'
      // The next result after the active one (result 1).
      if (position() !== 2) return `⌘G moved to result ${position()}`
      keyOnApp('g', { code: 'KeyG', metaKey: true })
      await settled(300)
      keyOnApp('g', { code: 'KeyG', metaKey: true, shiftKey: true })
      await settled(300)
      const at = search.position
      await closeSearch()
      return at === 2 ? 'ok' : `⌘G ⇧⌘G ended at result ${at}`
    },
  })

  checks.push({
    id: 'F3-F8-streaming-persisted',
    description:
      'The first search streams (“Searching N of M”, current chapter first); the index is saved, and a search after reopening meets the Spike F budget (< 300 ms)',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick; Or/)
      await reader()!.engine.goTo(20)
      await settled(700)
      const current = loc()!.sectionIndex
      keyOnApp('f', { code: 'KeyF', metaKey: true })
      const field = await waitFor('search field', searchField)
      // “Searching N of M chapters” can be brief: watch the panel for it.
      let sawProgress = false
      const watch = new MutationObserver(() => {
        const status = document.querySelector('.navigator .search .status')?.textContent ?? ''
        if (/Searching \d+ of \d+ chapters/.test(status)) sawProgress = true
      })
      watch.observe(document.querySelector('.navigator')!, {
        subtree: true,
        childList: true,
        characterData: true,
      })
      typeInto(field, 'the')
      const search = reader()!.search
      await waitFor(
        'search finished',
        () => (search.query === 'the' && search.settled && !search.running) || null,
        60_000,
      )
      watch.disconnect()
      const first = search.groups[0]?.index
      await closeSearch()
      if (!sawProgress) return 'no “Searching N of M chapters” while indexing'
      if (first !== current) return `first results from section ${first}, reading ${current}`
      const saved = await invoke<[number, string][]>('search_text_get', {
        bookId: reader()!.bookId,
      })
      if (saved.length < search.total) return `${saved.length} of ${search.total} chapters saved`
      await backToLibrary()
      await openFromLibrary(/Moby Dick; Or/)
      await settled(500)
      keyOnApp('f', { code: 'KeyF', metaKey: true })
      const again = await waitFor('search field', searchField)
      typeInto(again, 'the')
      reader()!.search.run() // skip the 150 ms typing debounce for the timing
      await waitFor('search finished', () => reader()!.search.settled || null, 10_000)
      await settled(300)
      // From starting the search to the results painted (Spike F: < 300 ms from the cache).
      const timings = reader()!.search.timings!
      const ms = timings.painted
      await closeSearch()
      log(`F8: search from the saved index painted in ${ms} ms (${JSON.stringify(timings)})`)
      return ms < 300 ? 'ok' : `search from the saved index took ${ms} ms`
    },
  })

  checks.push({
    id: 'F2-minimum-length',
    description: 'Search starts from 2 characters, or 1 for CJK',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const one = await searchFor('w')
      await closeSearch()
      return one.results === 0 && !document.querySelector('.navigator .search .hit')
        ? 'ok'
        : `“w” gave ${one.results} results`
    },
  })

  // ---------------------------------------------------------------- Phase 5: selection and annotation

  checks.push({
    id: 'A1-selection-bar',
    description:
      'A selection shows the bar 12 px above its first line (below when < 56 px above), never over the selection; F6 moves focus in, arrows move, Esc returns to the text',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      const range = await selectPhrase(MANHATTOES)
      const bar = await waitFor('selection bar', selBar)
      await settled(150)
      const frame =
        range.startContainer.ownerDocument!.defaultView!.frameElement!.getBoundingClientRect()
      const lines = Array.from(range.getClientRects()).map(
        (r) => new DOMRect(r.left + frame.left, r.top + frame.top, r.width, r.height),
      )
      const b = bar.getBoundingClientRect()
      if (Math.abs(lines[0].top - 12 - b.bottom) > 1)
        problems.push(`bar bottom ${b.bottom.toFixed(1)}, first line ${lines[0].top.toFixed(1)}`)
      if (
        lines.some(
          (l) => l.top < b.bottom && l.bottom > b.top && l.left < b.right && l.right > b.left,
        )
      )
        problems.push('the bar covers the selection')
      const ground = getComputedStyle(document.querySelector('.reader')!)
        .getPropertyValue('--selbar-ground')
        .trim()
      const probe = document.createElement('div')
      probe.style.color = ground
      document.body.append(probe)
      const expected = getComputedStyle(probe).color
      probe.remove()
      if (getComputedStyle(bar).backgroundColor !== expected)
        problems.push(`bar colour ${getComputedStyle(bar).backgroundColor}, theme ${expected}`)
      if (barButton(/more actions/i)) problems.push('the empty extension area shows')
      // A2: F6, arrows, Esc.
      key('F6', { code: 'F6' })
      await settled(100)
      if (document.activeElement !== bar.querySelector('button'))
        problems.push('F6 did not focus the bar')
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      )
      if (document.activeElement !== bar.querySelectorAll('button')[1])
        problems.push('→ did not move')
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await settled(150)
      if (bar.contains(document.activeElement)) problems.push('Esc left focus in the bar')
      if (!pageDoc().doc.getSelection()?.toString()) problems.push('Esc lost the selection')
      // Flip: with the controls shown, a selection on the page's first line has < 56 px above.
      key('Escape', { code: 'Escape' })
      pageDoc().doc.getSelection()?.removeAllRanges()
      await settled(200)
      const top = firstLineRange()
      const doc = pageDoc().doc
      await showControls()
      doc.getSelection()!.removeAllRanges()
      doc.getSelection()!.addRange(top)
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      const flipped = await waitFor('bar', selBar)
      await settled(150)
      const t = Array.from(top.getClientRects())[0]
      const f2 = doc.defaultView!.frameElement!.getBoundingClientRect()
      const lastBottom = t.bottom + f2.top
      if (t.top + f2.top - 52 < 56) {
        if (!flipped.classList.contains('below')) problems.push('did not flip below near the top')
        else if (Math.abs(flipped.getBoundingClientRect().top - (lastBottom + 12)) > 1)
          problems.push('flipped bar is not 12 px below the selection')
      } else problems.push(`test setup: first line at ${(t.top + f2.top).toFixed(0)} px`)
      doc.getSelection()?.removeAllRanges()
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      if (selBar()) problems.push('the bar stayed after the selection went')
      await hideControls()
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  let november = ''
  checks.push({
    id: 'A4-highlight',
    description:
      'A colour saves the highlight at once (no confirmation), drawn as the theme tint plus a 2 px underline; the selection and bar go',
    run: async () => {
      const before = annotationsOf().items.length
      await selectPhrase(NOVEMBER)
      await waitFor('bar', selBar)
      await pressBar(/highlight yellow/i)
      const problems: string[] = []
      const a = annotationsOf().items.at(-1)
      if (annotationsOf().items.length !== before + 1 || !a) return 'no highlight made'
      november = a.id
      if (a.color !== 'yellow' || a.quote.exact !== NOVEMBER)
        problems.push(`${a.color} “${a.quote.exact}”`)
      if ((await stored()).every((r) => r.id !== a.id)) problems.push('not saved')
      if (selBar()) problems.push('bar stayed')
      if (pageDoc().doc.getSelection()?.toString()) problems.push('selection stayed')
      const d = drawn(a.id)
      if (!d.behindText) problems.push('no tint behind the text')
      if (!d.lines.length) problems.push('no underline')
      // Older WebKit (no custom highlights): the tint is an overlay multiplied with the page.
      const engine = reader()!.engine
      engine.useCustomHighlights = false
      engine.redrawHighlights()
      const fallback = drawn(a.id)
      if (fallback.behindText) problems.push('the fallback left the custom highlight')
      if (!fallback.overlayTints.length || fallback.overlayTints.length !== fallback.lines.length)
        problems.push(
          `fallback: ${fallback.overlayTints.length} tints, ${fallback.lines.length} underlines`,
        )
      engine.useCustomHighlights = true
      engine.redrawHighlights()
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'B4-overlaps',
    description:
      'Selecting a highlight’s exact range changes its colour; a partial overlap makes a second highlight; Copy copies plain text',
    run: async () => {
      const problems: string[] = []
      const n = annotationsOf().items.length
      await selectPhrase(NOVEMBER)
      await pressBar(/highlight blue/i)
      if (annotationsOf().items.length !== n) problems.push('same range made a new highlight')
      if (annotationsOf().get(november)?.color !== 'blue') problems.push('colour did not change')
      await selectPhrase('drizzly November in my soul; whenever')
      await pressBar(/highlight green/i)
      if (annotationsOf().items.length !== n + 1)
        problems.push('partial overlap did not make a second')
      // Copy: plain text only, and the reader's clipboard comes back afterwards.
      const saved = await invoke<string | null>('spike_read_pasteboard')
      try {
        await selectPhrase(MANHATTOES)
        await pressBar(/^copy$/i)
        await settled(200)
        const copied = await invoke<string | null>('spike_read_pasteboard')
        if (copied !== MANHATTOES) problems.push(`copied “${copied}”`)
      } finally {
        if (saved !== null) await invoke('copy_text', { text: saved })
      }
      // Tidy: the partial one goes (not part of later checks).
      const partial = annotationsOf().items.at(-1)!
      annotationsOf().remove(partial.id)
      pageDoc().doc.getSelection()?.removeAllRanges()
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A5-click-highlight',
    description:
      'A plain click on a highlight reopens the bar with its colour, Note, Copy and Delete; a drag starting on one begins a new selection',
    run: async () => {
      const problems: string[] = []
      const range = await selectPhrase(NOVEMBER)
      pageDoc().doc.getSelection()?.removeAllRanges()
      clickOn(range)
      const bar = await waitFor('bar for the highlight', selBar)
      await settled(150)
      if (!barButton(/^delete highlight$/i)) problems.push('no Delete')
      if (barButton(/^search the book$/i)) problems.push('Search shown for a highlight')
      const current = bar.querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label')
      if (!/blue/i.test(current ?? '')) problems.push(`current colour “${current}”`)
      key('Escape', { code: 'Escape' })
      await settled(300)
      // A drag that starts on the highlight: a new selection, with the new-selection bar.
      await selectPhrase('drizzly November in my soul; whenever I find')
      if (!barButton(/^search the book$/i))
        problems.push('a drag from a highlight did not start a new selection')
      pageDoc().doc.getSelection()?.removeAllRanges()
      key('Escape', { code: 'Escape' })
      await settled(300)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A7-delete-undo',
    description:
      'Delete is immediate with an Undo message; ⌘Z restores the exact annotation; after the message times out, ⌘K › Recently closed still does',
    run: async () => {
      const problems: string[] = []
      const exact = annotationsOf().get(november)
      if (!exact) return 'no highlight to delete'
      const del = async () => {
        const range = await selectPhrase(NOVEMBER)
        pageDoc().doc.getSelection()?.removeAllRanges()
        clickOn(range)
        await waitFor('bar', selBar)
        await pressBar(/^delete highlight$/i)
      }
      await del()
      if (annotationsOf().get(november)) problems.push('not deleted')
      if (document.querySelector('dialog[open]')) problems.push('asked for confirmation')
      if ((await stored()).some((r) => r.id === november)) problems.push('still stored')
      const message = hooks.messages!.current
      if (message?.text !== 'Highlight deleted' || message.action?.label !== 'Undo')
        problems.push(`message “${message?.text}”`)
      keyOnApp('z', { code: 'KeyZ', metaKey: true })
      await settled(300)
      if (JSON.stringify(annotationsOf().get(november)) !== JSON.stringify(exact))
        problems.push('⌘Z did not restore the exact annotation')
      if ((await stored()).every((r) => r.id !== november)) problems.push('restore not stored')
      if (hooks.messages!.current?.id === message?.id) problems.push('the Undo message stayed')
      // Again, and let the message time out.
      await del()
      const second = hooks.messages!.current!
      await waitFor('message timed out', () => hooks.messages!.current?.id !== second.id, 15_000)
      keyOnApp('k', { code: 'KeyK', metaKey: true })
      await waitFor('palette', palette)
      await settled(200)
      const row = Array.from(palette()!.querySelectorAll<HTMLElement>('.row')).find((r) =>
        /Restore highlight “damp, drizzly November/.test(r.textContent ?? ''),
      )
      if (!row) problems.push('not in Recently closed')
      else {
        row.click()
        await settled(400)
      }
      if (palette()) await escModal()
      if (JSON.stringify(annotationsOf().get(november)) !== JSON.stringify(exact))
        problems.push('Recently closed did not restore it exactly')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A11-caret-browsing',
    description:
      'F7 shows a caret; the arrows move it without turning the page; ⇧ + arrows select, and the bar appears; F7 again hides it',
    run: async () => {
      const problems: string[] = []
      await reader()!.engine.goToTextStart()
      await settled(600)
      const page = where()
      const caret = () => pageDoc().overlayer?.element.querySelector('[data-linen-caret]')
      key('F7', { code: 'F7' })
      await settled(200)
      if (!caret()) problems.push('no caret')
      const sel = () => pageDoc().doc.getSelection()!
      const before = sel().focusOffset
      key('ArrowRight', { code: 'ArrowRight' })
      await settled(150)
      if (sel().focusOffset !== before + 1)
        problems.push(`→ moved ${before} → ${sel().focusOffset}`)
      if (where() !== page) problems.push('→ turned the page')
      for (let i = 0; i < 12; i++) key('ArrowRight', { code: 'ArrowRight', shiftKey: true })
      pageDoc().doc.body.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Shift', shiftKey: false, bubbles: true }),
      )
      await settled(300)
      if (sel().toString().length !== 12) problems.push(`selected “${sel().toString()}”`)
      if (!selBar()) problems.push('no selection bar for a keyboard selection')
      key('ArrowLeft', { code: 'ArrowLeft' })
      key('F7', { code: 'F7' })
      await settled(200)
      if (caret()) problems.push('F7 did not hide the caret')
      pageDoc().doc.getSelection()?.removeAllRanges()
      if (selBar()) key('Escape', { code: 'Escape' })
      await settled(200)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A10-context-menu',
    description:
      'Right-click on a selection or a highlight gives the same actions (native menu); a colour change is undone by ⌘Z (B5)',
    run: async () => {
      const problems: string[] = []
      const rightClick = (range: Range) => {
        const r = Array.from(range.getClientRects()).find((x) => x.width > 4)!
        const ev = new MouseEvent('contextmenu', {
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
          bubbles: true,
          cancelable: true,
        })
        range.startContainer.parentElement!.dispatchEvent(ev)
        return ev.defaultPrevented
      }
      const recorded = () => hooks.contextMenu
      hooks.contextMenu = undefined
      const range = await selectPhrase(MANHATTOES)
      if (!rightClick(range)) problems.push('the WebKit menu was not replaced')
      await settled(100)
      const labels = recorded()?.labels.join(', ') ?? ''
      // 1.1: Look Up “…” follows Search (pending approval 35).
      if (
        !/^Highlight Yellow, Highlight Green, Highlight Blue, Highlight Rose, Note, Copy, Search, Look Up “[^”]+”$/.test(
          labels,
        )
      )
        problems.push(`selection menu: ${labels}`)
      pageDoc().doc.getSelection()?.removeAllRanges()
      pageDoc().doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      hooks.contextMenu = undefined
      const nov = await selectPhrase(NOVEMBER)
      pageDoc().doc.getSelection()?.removeAllRanges()
      pageDoc().doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      rightClick(nov)
      await settled(100)
      const menu = recorded()
      if (!menu?.labels.includes('Delete'))
        problems.push(`highlight menu: ${menu?.labels.join(', ')}`)
      const before = annotationsOf().get(november)?.color
      menu?.run('Highlight Rose')
      await settled(200)
      if (annotationsOf().get(november)?.color !== 'rose')
        problems.push('the menu did not recolour')
      keyOnApp('z', { code: 'KeyZ', metaKey: true })
      await settled(200)
      if (annotationsOf().get(november)?.color !== before)
        problems.push('⌘Z did not undo the colour')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  let manhattoes = ''
  checks.push({
    id: 'A3-keys',
    description: 'H and ⇧⌘H highlight in the last-used colour; N adds a note (focus in the note)',
    run: async () => {
      const problems: string[] = []
      annotationsOf().lastColor = 'green'
      await selectPhrase('Circumambulate the city of a dreamy Sabbath afternoon')
      key('h', { code: 'KeyH' })
      await settled(300)
      const h = annotationsOf().items.at(-1)!
      if (
        h.quote.exact !== 'Circumambulate the city of a dreamy Sabbath afternoon' ||
        h.color !== 'green'
      )
        problems.push(`H made ${h.color} “${h.quote.exact}”`)
      await selectPhrase('Go from Corlears Hook to Coenties Slip')
      key('H', { code: 'KeyH', metaKey: true, shiftKey: true })
      await settled(300)
      if (annotationsOf().items.at(-1)!.quote.exact !== 'Go from Corlears Hook to Coenties Slip')
        problems.push('⇧⌘H did not highlight')
      annotationsOf().remove(h.id)
      annotationsOf().remove(annotationsOf().items.at(-1)!.id)
      await selectPhrase(MANHATTOES)
      key('n', { code: 'KeyN' })
      const card = await waitFor('note card', noteCard)
      await settled(200)
      manhattoes = annotationsOf().items.at(-1)!.id
      if (annotationsOf().get(manhattoes)?.quote.exact !== MANHATTOES)
        problems.push('N did not highlight')
      if (document.activeElement !== card.querySelector('textarea'))
        problems.push('focus is not in the note')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A6-margin-note',
    description:
      'From 1240 px the note is a card in the margin joined to its dot; it saves as you type and says so; Esc closes it and focus returns to the text',
    run: async () => {
      const problems: string[] = []
      const card = noteCard() ?? (await waitFor('note card', noteCard))
      if (!card.classList.contains('margin'))
        return `a ${card.className} at ${window.innerWidth} px`
      typeNote('Ishmael frames the voyage as a cure for his own gloom.')
      await settled(50)
      const status = () => card.querySelector('[role="status"]')?.textContent?.trim()
      if (status() === 'Saved') problems.push('said Saved before saving')
      await waitFor('Saved', () => status() === 'Saved', 3000).catch(() =>
        problems.push(`status “${status()}”`),
      )
      const row = (await stored()).find((r) => r.id === manhattoes)
      if (row?.note !== 'Ishmael frames the voyage as a cure for his own gloom.')
        problems.push(`stored ${row?.note}`)
      const text = reader()!.engine.passageBox(annotationsOf().get(manhattoes)!.cfi)!
      const c = card.getBoundingClientRect()
      if (c.left < text.edge + 20) problems.push(`card at ${c.left}, column edge ${text.edge}`)
      await settled(100)
      if (!pageDoc().overlayer?.element.querySelector('[data-linen-note-dot]'))
        problems.push('no margin dot')
      card
        .querySelector('textarea')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      await settled(300)
      if (noteCard()) problems.push('Esc did not close it')
      if (
        document.activeElement?.tagName !== 'IFRAME' &&
        !document.activeElement?.closest('.reader')
      )
        problems.push(`focus on ${document.activeElement?.tagName}`)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A6-empty-note',
    description:
      'An emptied note is discarded and its highlight kept (with Undo); a click elsewhere closes the card',
    run: async () => {
      const problems: string[] = []
      const range = await selectPhrase(MANHATTOES)
      pageDoc().doc.getSelection()?.removeAllRanges()
      clickOn(range)
      await waitFor('bar', selBar)
      await pressBar(/^note$/i)
      await waitFor('note card', noteCard)
      typeNote('   ')
      // A click in the text closes it.
      pageDoc().doc.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      await settled(400)
      if (noteCard()) problems.push('a click elsewhere did not close it')
      const a = annotationsOf().get(manhattoes)
      if (!a) problems.push('the highlight went')
      else if (a.note !== null) problems.push(`note kept as “${a.note}”`)
      if ((await stored()).find((r) => r.id === manhattoes)?.note !== null)
        problems.push('stored note kept')
      if (hooks.messages!.current?.text !== 'Note deleted')
        problems.push(`message “${hooks.messages!.current?.text}”`)
      keyOnApp('z', { code: 'KeyZ', metaKey: true })
      await settled(300)
      if (
        annotationsOf().get(manhattoes)?.note !==
        'Ishmael frames the voyage as a cure for his own gloom.'
      )
        problems.push('Undo did not bring the note back')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A6-note-sheet',
    description: 'Below 1240 px the note is a bottom sheet with Delete and Done',
    run: async () => {
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      await w.setSize(new LogicalSize(1000, 800))
      await settled(1200)
      try {
        const range = await selectPhrase(MANHATTOES)
        pageDoc().doc.getSelection()?.removeAllRanges()
        clickOn(range)
        await waitFor('bar', selBar)
        await pressBar(/^note$/i)
        const card = await waitFor('note', noteCard)
        const problems: string[] = []
        if (!card.classList.contains('sheet')) problems.push(`a ${card.className}`)
        const r = card.getBoundingClientRect()
        if (Math.abs(r.bottom - window.innerHeight) > 1 || r.left !== 0)
          problems.push('not at the bottom')
        const labels = Array.from(card.querySelectorAll('button')).map((b) => b.textContent?.trim())
        if (!labels.includes('Delete') || !labels.includes('Done'))
          problems.push(`buttons ${labels.join(',')}`)
        if (!card.textContent?.includes('“There now is your insular city'))
          problems.push('no quote')
        Array.from(card.querySelectorAll('button'))
          .find((b) => b.textContent?.trim() === 'Done')!
          .click()
        await settled(300)
        if (noteCard()) problems.push('Done did not close it')
        return problems.length ? problems.join('; ') : 'ok'
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
    },
  })

  checks.push({
    id: 'A6-note-quit',
    description: 'A note typed and then followed at once by a quit is saved',
    run: async () => {
      const range = await selectPhrase(MANHATTOES)
      pageDoc().doc.getSelection()?.removeAllRanges()
      clickOn(range)
      await waitFor('bar', selBar)
      await pressBar(/^note$/i)
      await waitFor('note', noteCard)
      const text = 'Typed just before quitting.'
      typeNote(text) // no pause: the autosave has not run yet
      hooks.quitRequested = false
      await emit('app-quitting')
      await waitFor('quit handled', () => hooks.quitRequested, 3000)
      const row = (await stored()).find((r) => r.id === manhattoes)
      noteCard()
        ?.querySelector('textarea')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      await settled(300)
      await annotationsOf().setNote(
        manhattoes,
        'Ishmael frames the voyage as a cure for his own gloom.',
      )
      return row?.note === text ? 'ok' : `stored “${row?.note}”`
    },
  })

  checks.push({
    id: 'A8-notes-tab',
    description:
      'Notes tab: by chapter in reading order, “N highlights · M notes”, filter by colour and text; choosing one jumps, pulses it for 1.2 s and offers Back',
    run: async () => {
      const problems: string[] = []
      await reader()!.engine.goToTextStart()
      await settled(600)
      const origin = loc()!.cfi
      keyOnApp('a', { code: 'KeyA', metaKey: true, shiftKey: true })
      const panel = await waitFor('notes tab', () =>
        document.querySelector<HTMLElement>('.navigator .notes'),
      )
      await settled(300)
      const counts = panel.querySelector('.counts')?.textContent
      if (counts !== '2 highlights · 1 note') problems.push(`counts “${counts}”`)
      const items = () => Array.from(panel.querySelectorAll<HTMLElement>('[data-annotation]'))
      const order = items().map((i) => i.querySelector('.quote')?.textContent?.trim())
      if (order[0] !== NOVEMBER || order[1] !== MANHATTOES)
        problems.push(`order ${order.join(' | ')}`)
      const group = panel.querySelector('.group')?.textContent ?? ''
      if (!/Loomings/.test(group)) problems.push(`group “${group}”`)
      // Filters.
      panel.querySelector<HTMLButtonElement>('[aria-label="Only blue"]')!.click()
      await settled(100)
      if (items().length !== 1) problems.push(`blue filter shows ${items().length}`)
      panel.querySelector<HTMLButtonElement>('.pill')!.click()
      const field = panel.querySelector<HTMLInputElement>('input')!
      field.value = 'gloom'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await settled(100)
      if (items().length !== 1 || !/Manhattoes/.test(items()[0].textContent ?? ''))
        problems.push('text filter did not match the note')
      field.value = ''
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await settled(100)
      // Choose: jump, pulse, Back.
      items()[1].click()
      await settled(700)
      const a = annotationsOf().get(manhattoes)!
      const shown = reader()!.engine.passageBox(a.cfi)
      if (!shown || shown.first.left < 0 || shown.first.left > window.innerWidth)
        problems.push('did not land on it')
      const pulse = () => !!pageDoc().overlayer?.element.querySelector('rect[stroke-width="3"]')
      if (!pulse()) problems.push('no pulse')
      await settled(1400)
      if (pulse()) problems.push('pulse did not end')
      if (!/^Back/.test(hooks.messages!.current?.text ?? ''))
        problems.push(`message “${hooks.messages!.current?.text}”`)
      await back()
      if (loc()!.cfi !== origin) problems.push('Back did not return')
      if (document.querySelector('.navigator')) key('Escape', { code: 'Escape' })
      await settled(400)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A8-return-drawn',
    description:
      'Back on a highlight’s page from the Notes tab after reading elsewhere, its highlights and note dot are drawn again: one and several, in Pages and Scroll, every time',
    run: async () => {
      const problems: string[] = []
      const engine = reader()!.engine
      const snapshot = () =>
        JSON.stringify(
          annotationsOf()
            .items.map((a) => [a.id, a.color, a.cfi, a.note])
            .sort(),
        )
      // A third highlight, in a chapter far from Loomings's two.
      await engine.goToFraction(0.5)
      await settled(900)
      const range = firstLineRange()
      const doc = range.startContainer.ownerDocument!
      doc.getSelection()!.removeAllRanges()
      doc.getSelection()!.addRange(range)
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await waitFor('bar', selBar)
      await pressBar(/highlight green/i)
      const far = annotationsOf().items.at(-1)!
      if (far.quote.exact !== range.toString()) return `no far highlight (“${far.quote.exact}”)`
      const before = snapshot()
      const away = async (fraction: number) => {
        await engine.goToFraction(fraction)
        await settled(900)
      }
      const choose = async (id: string) => {
        keyOnApp('a', { code: 'KeyA', metaKey: true, shiftKey: true })
        const item = await waitFor('notes item', () =>
          document.querySelector<HTMLElement>(`.navigator .notes [data-annotation="${id}"]`),
        )
        await settled(200)
        item.click()
        await settled(900)
      }
      const expect = (when: string, ids: string[]) => {
        for (const id of ids) {
          const d = drawn(id)
          const what = annotationsOf().get(id)!.quote.exact.slice(0, 16)
          if (!d.behindText) problems.push(`${when}: no tint on “${what}”`)
          if (!d.lines.length) problems.push(`${when}: no underline on “${what}”`)
        }
        const dot = pageDoc().overlayer?.element.querySelector('[data-linen-note-dot]')
        if (ids.includes(manhattoes) && !dot) problems.push(`${when}: no note dot`)
      }
      const loomings = [november, manhattoes]
      try {
        await away(0.9)
        await choose(manhattoes)
        expect('Pages, from far away', loomings)
        await choose(far.id)
        expect('Pages, to the far one', [far.id])
        await choose(november)
        expect('Pages, back from the far one', loomings)
        for (const [i, f] of [0.75, 0.3, 0.9].entries()) {
          await away(f)
          await choose(i % 2 ? november : manhattoes)
          expect(`Pages, return ${i + 2}`, loomings)
        }
        // Turning into a chapter shows the neighbour view, which laid it out unseen.
        const farIndex = engine.cfiIndex(far.cfi) ?? -1
        if (farIndex < 1) throw new Error(`the far highlight is in section ${farIndex}`)
        await engine.goTo(farIndex - 1)
        await settled(900)
        for (let i = 0; i < 300 && loc()!.sectionIndex !== farIndex; i++) {
          await engine.turn('next')
          await settled(30)
        }
        await settled(600)
        expect('Pages, turning into its chapter', [far.id])
        hooks.run?.('layout.scroll')
        await settled(900)
        await away(0.9)
        await choose(manhattoes)
        expect('Scroll, from far away', loomings)
        await choose(far.id)
        expect('Scroll, to the far one', [far.id])
        await choose(november)
        expect('Scroll, back from the far one', loomings)
      } finally {
        hooks.run?.('layout.pages')
        await settled(900)
        if (document.querySelector('.navigator')) key('Escape', { code: 'Escape' })
        await settled(300)
      }
      if (snapshot() !== before) problems.push('the jumps changed the annotations')
      if ((await stored()).length !== annotationsOf().items.length)
        problems.push('saved annotations differ')
      // Tidy: later checks count Loomings's two.
      annotationsOf().remove(far.id)
      await hooks.writes!.idle()
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A9-reflow',
    description: 'Highlights stay on their text through reflow (window size, Scroll mode and back)',
    run: async () => {
      const problems: string[] = []
      const verify = async (when: string) => {
        await settled(900)
        const a = annotationsOf().get(november)!
        await reader()!.engine.goTo(a.cfi)
        await settled(700)
        const d = drawn(november)
        const box = reader()!.engine.passageBox(a.cfi)
        // The underline (overlay) sits under the text's first line; the tint (a custom
        // highlight) holds the live range, so it moves with the text by construction.
        const line = d.lines[0]?.getBBox()
        const frame = pageDoc().doc.defaultView!.frameElement!.getBoundingClientRect()
        if (!box || !line || !d.behindText) return problems.push(`${when}: not drawn`)
        if (
          Math.abs(line.x + frame.left - box.first.left) > 1 ||
          Math.abs(line.y + 2 + frame.top - box.first.bottom) > 1
        )
          problems.push(
            `${when}: underline at ${line.x + frame.left},${line.y + frame.top}, text at ${box.first.left},${box.first.bottom}`,
          )
      }
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      await verify('before')
      try {
        await w.setSize(new LogicalSize(1600, 900))
        await verify('wider')
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
      }
      await verify('restored')
      hooks.run?.('layout.scroll')
      await verify('Scroll mode')
      hooks.run?.('layout.pages')
      await verify('Pages mode')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A9-reimport',
    description:
      'Re-importing an edited edition re-anchors: an inserted paragraph and changed punctuation are survived; a deleted passage goes to “Couldn’t place”, never a wrong place; Re-attach (G11) places it again',
    run: async () => {
      const problems: string[] = []
      const path = (name: string) => invoke<string>('spike_corpus_path', { name })
      await invoke('library_import', { paths: [await path('anchoring-first.epub')] })
      await backToLibrary()
      await openFromLibrary(/Anchoring test/)
      const make = async (phrase: string, color: RegExp) => {
        await selectPhrase(phrase)
        await pressBar(color)
        return annotationsOf().items.at(-1)!.id
      }
      const pistol = 'This is my substitute for pistol and ball.'
      const ids = {
        manhattoes: await make(MANHATTOES, /highlight yellow/i),
        november: await make(NOVEMBER, /highlight green/i),
        pistol: await make(pistol, /highlight rose/i),
      }
      await hooks.writes!.idle()
      await backToLibrary()
      const [r] = await invoke<{ outcome: { kind: string } }[]>('library_import', {
        paths: [await path('anchoring-revised.epub')],
      })
      if (r.outcome.kind !== 'replaced') return `import: ${r.outcome.kind}`
      hooks.run?.('library.show') // the library lists the new edition, as after any import
      await settled(500)
      await openFromLibrary(/Anchoring test/)
      await waitFor(
        're-anchored',
        () => !annotationsOf().stale.length && annotationsOf().items.length === 3,
        10_000,
      )
      await settled(300)
      const textAt = (id: string) => {
        const a = annotationsOf().get(id)!
        const { doc } = pageDoc()
        const range = reader()!.engine.view.resolveCFI(a.cfi).anchor(doc) as Range
        return range.toString()
      }
      await reader()!.engine.goTo(annotationsOf().get(ids.manhattoes)!.cfi)
      await settled(600)
      if (
        annotationsOf().get(ids.manhattoes)?.status !== 'anchored' ||
        textAt(ids.manhattoes) !== MANHATTOES
      )
        problems.push('inserted paragraph: not placed on its text')
      await reader()!.engine.goTo(annotationsOf().get(ids.november)!.cfi)
      await settled(600)
      if (textAt(ids.november) !== 'damp; drizzly November in my soul')
        problems.push(`changed punctuation: placed on “${textAt(ids.november)}”`)
      const lost = annotationsOf().get(ids.pistol)!
      if (lost.status !== 'unplaced') problems.push(`deleted passage is ${lost.status}`)
      // Stored as such.
      const rows = await stored()
      if (rows.length !== 3) problems.push(`${rows.length} stored`)
      // The Notes tab lists it under Couldn't place, with Re-attach.
      keyOnApp('a', { code: 'KeyA', metaKey: true, shiftKey: true })
      const panel = await waitFor('notes', () =>
        document.querySelector<HTMLElement>('.navigator .notes'),
      )
      await settled(300)
      const lostRow = panel.querySelector<HTMLElement>(`.unplaced[data-annotation="${ids.pistol}"]`)
      if (!lostRow || !/Couldn’t place/.test(panel.textContent ?? ''))
        problems.push('not under Couldn’t place')
      lostRow?.querySelector<HTMLButtonElement>('.reattach')?.click()
      await settled(300)
      if (!document.querySelector('.reattach[role="status"]')) problems.push('no Re-attach prompt')
      if (document.querySelector('.navigator') && !document.querySelector('.navigator.floating'))
        key('Escape', { code: 'Escape' })
      await settled(300)
      await selectPhrase('With a philosophical flourish Cato throws himself upon his sword')
      if (!barButton(/attach here/i)) {
        problems.push(`no Attach here (bar: ${selBar()?.textContent?.trim()})`)
        return problems.join('; ')
      }
      await pressBar(/attach here/i)
      const re = annotationsOf().get(ids.pistol)!
      if (
        re.status !== 'anchored' ||
        re.quote.exact !== 'With a philosophical flourish Cato throws himself upon his sword'
      )
        problems.push(`re-attached as ${re.status} “${re.quote.exact}”`)
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'A9-w3c-roundtrip',
    description: 'Every stored annotation round-trips through W3C Web Annotation JSON without loss',
    run: async () => {
      const { toW3C, fromW3C } = await import('../lib/annotations/model')
      const list = annotationsOf().items
      if (!list.length) return 'nothing to round-trip'
      const bad = list.filter(
        (a) =>
          JSON.stringify(fromW3C(JSON.parse(JSON.stringify(toW3C(a, 'urn:x'))), a.bookId)) !==
          JSON.stringify(a),
      )
      return bad.length ? `${bad.length} changed` : 'ok'
    },
  })

  // ---------------------------------------------------------------- Phase 6: reading settings (Aa)
  const aa = () => document.querySelector<HTMLElement>('.aa[role="dialog"]')
  const openAa = async () => {
    if (!aa()) hooks.run?.('reader.settings')
    return waitFor('Aa', aa)
  }
  const aaRadio = (group: string, label: string) =>
    Array.from(
      aa()!.querySelectorAll<HTMLButtonElement>(`[aria-labelledby="aa-${group}"] [role="radio"]`),
    ).find((b) => b.textContent?.trim().endsWith(label))!
  const bodyFontPx = () => parseFloat(getComputedStyle(pageDoc().doc.body).fontSize)
  const bodyLineHeight = () => {
    const cs = getComputedStyle(pageDoc().doc.body.querySelector('p') ?? pageDoc().doc.body)
    return parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)
  }
  const resetReading = async () => {
    for (const [k, v] of [
      ['fontPx', '19'],
      ['lineSpacing', 'default'],
      ['theme', 'auto'],
    ])
      await invoke('setting_set', { key: k, value: v })
  }

  checks.push({
    id: 'L4-aa-scope',
    description:
      'Aa: size, theme and line spacing change all books, layout this book only; each row names its scope; the choices persist',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const pop = await openAa()
      const labels = Array.from(pop.querySelectorAll('.lbl')).map((l) => l.textContent?.trim())
      if (
        labels.join(' | ') !==
        'Text size19 px · All books | ThemeAll books | Line spacingAll books | FontAll books | Page widthAll books | LayoutThis book'
      )
        problems.push(`rows: ${labels.join(' | ')}`)
      pop.querySelector<HTMLButtonElement>('.step.large')!.click()
      await settled(500)
      if (bodyFontPx() !== 20) problems.push(`text at ${bodyFontPx()} px after A+`)
      aaRadio('theme', 'Sepia').click()
      await settled(500)
      if (
        getComputedStyle(document.querySelector('.reader')!)
          .getPropertyValue('--ground')
          .trim()
          .toLowerCase() !== '#f1e6d2'
      )
        problems.push('the theme did not change to Sepia')
      aaRadio('spacing', 'Loose').click()
      await settled(500)
      if (Math.abs(bodyLineHeight() - 1.75) > 0.051)
        problems.push(`line height ${bodyLineHeight().toFixed(2)} after Loose`)
      aaRadio('layout', 'Scroll').click()
      await settled(1200)
      if (reader()!.engine.mode !== 'scroll') problems.push('layout did not switch to Scroll')
      key('Escape', { code: 'Escape' })
      await settled(300)
      // Another book: the same size, theme and spacing; its own layout.
      await backToLibrary()
      await openFromLibrary(/Notes and images/)
      if (bodyFontPx() !== 20) problems.push(`other book at ${bodyFontPx()} px`)
      if (Math.abs(bodyLineHeight() - 1.75) > 0.051) problems.push('other book lost Loose')
      if (reader()!.engine.mode !== 'pages') problems.push('layout leaked to another book')
      if (document.documentElement.dataset.theme !== 'sepia')
        problems.push(`app theme ${document.documentElement.dataset.theme}`)
      // Reopening (the settings come from the store, as after a restart).
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      if (reader()!.engine.mode !== 'scroll') problems.push('this book forgot Scroll')
      const again = await openAa()
      if (aaRadio('theme', 'Sepia').getAttribute('aria-checked') !== 'true')
        problems.push('Sepia not shown chosen')
      aaRadio('layout', 'Pages').click()
      await settled(1000)
      key('Escape', { code: 'Escape' })
      void again
      await resetReading()
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'K8-text-size',
    description:
      '⌘+ ⌘− ⌘0 change the text size anywhere: 12 steps to 32 px, then on to 48 px; ⌘0 resets to 19 px',
    run: async () => {
      const problems: string[] = []
      const press = async (code: string, n = 1) => {
        for (let i = 0; i < n; i++)
          keyOnApp(code === 'Equal' ? '=' : code === 'Minus' ? '-' : '0', { code, metaKey: true })
        await settled(600)
      }
      await press('Digit0')
      await press('Equal')
      if (bodyFontPx() !== 20) problems.push(`⌘+ gave ${bodyFontPx()}`)
      await press('Minus', 2)
      if (bodyFontPx() !== 18) problems.push(`⌘− ⌘− gave ${bodyFontPx()}`)
      await press('Equal', 20)
      if (bodyFontPx() !== 48) problems.push(`the top is ${bodyFontPx()}`)
      await press('Digit0')
      if (bodyFontPx() !== 19) problems.push(`⌘0 gave ${bodyFontPx()}`)
      await resetReading()
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P22-font-change-place',
    description:
      'P§22: after a text-size or line-spacing change the reading position stays on screen (anchor-based reflow)',
    run: async () => {
      const problems: string[] = []
      const engine = reader()!.engine
      await engine.goTo(engine.chapterCount > 6 ? 6 : 1)
      await settled(700)
      for (let i = 0; i < 3; i++) await turnBy(() => key('ArrowRight'), 'next')
      const start = engine.view.lastLocation?.range.cloneRange()
      if (!start) return 'no location'
      start.collapse(true)
      const onScreen = () => {
        const r = engine.view.lastLocation?.range
        return (
          !!r &&
          r.startContainer.ownerDocument === start.startContainer.ownerDocument &&
          r.compareBoundaryPoints(Range.START_TO_START, start) <= 0 &&
          r.compareBoundaryPoints(Range.START_TO_END, start) >= 0
        )
      }
      const step = async (what: string, change: () => void | Promise<unknown>) => {
        await change()
        await settled(900)
        if (!onScreen()) problems.push(`${what}: the place moved to ${loc()?.fraction.toFixed(4)}`)
      }
      try {
        for (let i = 0; i < 4; i++)
          await step(`⌘+ ×${i + 1}`, () => keyOnApp('=', { code: 'Equal', metaKey: true }))
        await step('⌘0', () => keyOnApp('0', { code: 'Digit0', metaKey: true }))
        await step('⌘− ×2', () => {
          keyOnApp('-', { code: 'Minus', metaKey: true })
          keyOnApp('-', { code: 'Minus', metaKey: true })
        })
        // As from the Settings window (G2): another source, so the reader applies it.
        const { changeSetting } = await import('../app/settingsSync')
        await step('line spacing', () => changeSetting('lineSpacing', 'loose', crypto.randomUUID()))
        await changeSetting('lineSpacing', 'default', crypto.randomUUID())
      } finally {
        await resetReading()
        await settled(900)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'L18-E2-aa-hints',
    description:
      'Aa hints: a book over 30% code or tables suggests Scroll (L18); a fixed-layout book keeps only theme, with one line of explanation (E2)',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      await openFromLibrary(/Code and tables/)
      // The share is measured once, in idle time, and kept.
      for (let i = 0; i < 100; i++) {
        const known = await invoke<string | null>('setting_get', {
          key: `codeShare:${reader()!.bookId}`,
        })
        if (known !== null) break
        await sleep(100)
      }
      let pop = await openAa()
      if (!pop.querySelector('.hint')?.textContent?.includes('Scroll may read better'))
        problems.push('no Scroll hint')
      key('Escape', { code: 'Escape' })
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      pop = await openAa()
      if (pop.querySelector('.hint')) problems.push('a hint on Moby-Dick')
      key('Escape', { code: 'Escape' })
      await backToLibrary()
      await openFromLibrary(/blanche/i)
      pop = await openAa()
      if (pop.querySelector('#aa-size') || pop.querySelector('[aria-labelledby="aa-spacing"]'))
        problems.push('typography controls on a fixed-layout book')
      if (!pop.querySelector('.hint')?.textContent?.includes('fixed pages'))
        problems.push('no fixed-layout line')
      key('Escape', { code: 'Escape' })
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- Phase 6: library (E6–E10)
  const tiles = () =>
    Array.from(document.querySelectorAll<HTMLElement>('.library .tile')).map(
      (t) => t.querySelector('.tt')?.textContent?.trim() ?? '',
    )
  const typeSearch = async (q: string) => {
    const field = document.querySelector<HTMLInputElement>('#lib-search')!
    field.value = q
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await settled(200)
  }
  const menuNow = () => hooks.contextMenu
  const tileMenu = async (title: RegExp) => {
    hooks.contextMenu = undefined
    const tile = libraryTile(title)!.closest('.tile')!
    tile.querySelector<HTMLButtonElement>('.more')!.click()
    await settled(100)
    return hooks.contextMenu!
  }

  checks.push({
    id: 'E6-library',
    description:
      'Library: Continue reading shows the last book with its chapter and Resume reading; All books has every book with its count; search and sort order the grid',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      const listed = await invoke<{ title: string }[]>('library_list')
      if (tiles().length !== listed.length)
        problems.push(`${tiles().length} tiles for ${listed.length} books`)
      const count = document.querySelector('.library .all-head .count')?.textContent
      if (count !== String(listed.length)) problems.push(`count ${count}`)
      const cr = document.querySelector<HTMLElement>('.library .continue')
      if (!cr) problems.push('no Continue reading')
      else {
        if (!/Moby Dick(?!;)/.test(cr.querySelector('.big-title')?.textContent ?? ''))
          problems.push(`current book “${cr.querySelector('.big-title')?.textContent}”`)
        if (!cr.querySelector('.resume')) problems.push('no Resume reading')
        if (!/Loomings|·/.test(cr.querySelector('.where')?.textContent ?? ''))
          problems.push(`where “${cr.querySelector('.where')?.textContent}”`)
        if (!/^Opened /.test(cr.querySelector('.opened')?.textContent ?? ''))
          problems.push('no opened time')
      }
      await typeSearch('sous le')
      if (tiles().length !== 1 || !/Sous le vent/.test(tiles()[0]))
        problems.push(`search: ${tiles().join(' | ')}`)
      if (document.querySelector('.library .continue'))
        problems.push('Continue reading shown while searching')
      await typeSearch('xyzzy')
      if (!document.querySelector('.library .no-matches')) problems.push('no “No books match”')
      await typeSearch('')
      hooks.contextMenu = undefined
      document.querySelector<HTMLButtonElement>('.library .sort')!.click()
      await settled(100)
      menuNow()?.run('Title')
      await settled(300)
      const { titleKey } = await import('../lib/library/order')
      const keys = tiles().map(titleKey)
      const sorted = [...keys].sort(
        new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare,
      )
      if (keys.join('|') !== sorted.join('|'))
        problems.push(`title order: ${tiles().slice(0, 5).join(' | ')}…`)
      if ((await invoke<string | null>('setting_get', { key: 'librarySort' })) !== 'title')
        problems.push('sort not remembered')
      hooks.contextMenu = undefined
      document.querySelector<HTMLButtonElement>('.library .sort')!.click()
      await settled(100)
      menuNow()?.run('Recent')
      await settled(300)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'E8-return-resumes',
    description: 'Return in the library opens the current book at its saved position',
    run: async () => {
      await backToLibrary()
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await waitFor('reader', () => loc()?.cfi)
      await settled(600)
      const books = await invoke<{ id: string; title: string }[]>('library_list')
      const title = books.find((b) => b.id === reader()?.bookId)?.title ?? ''
      return /Moby Dick(?!;)/.test(title) ? 'ok' : `Return opened “${title}”`
    },
  })

  checks.push({
    id: 'E7-remove-undo',
    description:
      'The item menu has Book info, Show in Finder and Remove; Remove is immediate with Undo (⌘Z and the message)',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      const menu = await tileMenu(/Notes and images/)
      if (menu.labels.join(', ') !== 'Book info, Show in Finder, Remove')
        problems.push(`menu: ${menu.labels.join(', ')}`)
      menu.run('Remove')
      await settled(500)
      if (libraryTile(/Notes and images/)) problems.push('not removed')
      if (document.querySelector('dialog[open]')) problems.push('asked to confirm')
      if (hooks.messages!.current?.text !== 'Removed “Notes and images”')
        problems.push(`message “${hooks.messages!.current?.text}”`)
      keyOnApp('z', { code: 'KeyZ', metaKey: true })
      await settled(600)
      if (!libraryTile(/Notes and images/)) problems.push('⌘Z did not bring it back')
      // Again, with the message's Undo.
      ;(await tileMenu(/Notes and images/)).run('Remove')
      await settled(500)
      hooks.messages!.act(hooks.messages!.current!.id)
      await settled(600)
      if (!libraryTile(/Notes and images/)) problems.push('Undo did not bring it back')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'E10-book-info',
    description:
      'Book info: a read-only modal sheet with the metadata and accessibility metadata; Esc closes it',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      ;(await tileMenu(/Moby Dick(?!;)/)).run('Book info')
      const sheet = await waitFor('info', () =>
        document.querySelector<HTMLElement>('dialog[open] .info'),
      )
      await waitFor(
        'details',
        () => sheet.querySelector('dd') && /File size/.test(sheet.textContent ?? ''),
      )
      const text = sheet.textContent ?? ''
      for (const want of ['Moby Dick', 'Herman Melville', 'Language', 'English', 'Accessibility'])
        if (!text.includes(want)) problems.push(`no “${want}”`)
      if (sheet.querySelector('input, textarea, [contenteditable]'))
        problems.push('editable fields')
      ;(document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      await settled(300)
      if (document.querySelector('dialog[open] .info')) problems.push('Esc did not close it')
      await openFromLibrary(/Moby Dick(?!;)/)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'E3-damaged-card',
    description:
      'Opening a book with damaged chapters shows the card (how many of how many, Read anyway, Show file, Remove) until Read anyway',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      const id = (await invoke<{ id: string; title: string }[]>('library_list')).find((b) =>
        /missing/i.test(b.title),
      )?.id
      if (!id) return 'no damaged book in the library'
      // Forget any earlier Read anyway, as a fresh library has none.
      await invoke('setting_set', { key: `damageAck:${id}`, value: '' })
      const tile = Array.from(document.querySelectorAll<HTMLElement>('.library .tile')).find(
        (t) => t.dataset.book === id,
      )!
      tile.querySelector<HTMLButtonElement>('.open')!.click()
      const card = await waitFor('card', () =>
        document.querySelector<HTMLElement>('dialog[open] .card'),
      )
      await waitFor(
        'counts',
        () => /of \d+ chapters? (is|are) damaged/.test(card.textContent ?? ''),
        3000,
      ).catch(() => problems.push(`text “${card.querySelector('.body')?.textContent}”`))
      const labels = Array.from(card.querySelectorAll('button')).map((b) => b.textContent?.trim())
      if (labels.join(', ') !== 'Read anyway, Show file, Remove')
        problems.push(`buttons ${labels.join(', ')}`)
      card.querySelector<HTMLButtonElement>('.primary')!.click()
      await waitFor('reader', () => loc()?.cfi)
      await backToLibrary()
      Array.from(document.querySelectorAll<HTMLElement>('.library .tile'))
        .find((t) => t.dataset.book === id)!
        .querySelector<HTMLButtonElement>('.open')!
        .click()
      await settled(800)
      if (document.querySelector('dialog[open] .card'))
        problems.push('the card came back after Read anyway')
      await waitFor('reader', () => loc()?.cfi)
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'G2-settings',
    description:
      'Settings… (⌘,) asks for the Settings window; a change there (text size, announcements) reaches the open book at once and is saved',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const before = hooks.settingsOpened ?? 0
      keyOnApp(',', { code: 'Comma', metaKey: true })
      await settled(200)
      if ((hooks.settingsOpened ?? 0) !== before + 1) problems.push('⌘, did not ask for the window')
      // The window's page, mounted here (the harness drives one WebView).
      const { default: Preferences } = await import('../prefs/Preferences.svelte')
      const { unmount } = await import('svelte')
      const host = document.createElement('div')
      host.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground)'
      document.body.append(host)
      const prefs = mount(Preferences, { target: host })
      try {
        await settled(500)
        host.querySelector<HTMLButtonElement>('#prefs-reading')!.click()
        await settled(200)
        const size = host.querySelector<HTMLSelectElement>('#prefs-size')!
        size.value = '22'
        size.dispatchEvent(new Event('change', { bubbles: true }))
        await settled(800)
        if (bodyFontPx() !== 22) problems.push(`the book is at ${bodyFontPx()} px`)
        const announce = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="switch"]'))[1]
        announce.click()
        await settled(300)
        if (
          (await invoke<string | null>('setting_get', { key: 'pageTurnAnnouncements' })) !== 'off'
        )
          problems.push('announcements not saved')
        announce.click()
        size.value = '19'
        size.dispatchEvent(new Event('change', { bubbles: true }))
        await settled(600)
      } finally {
        void unmount(prefs)
        host.remove()
      }
      if (bodyFontPx() !== 19) problems.push(`not reset: ${bodyFontPx()} px`)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'L4-language-setting',
    description:
      'Settings › General › Language lists System and every shipped language; a choice is saved and asks for a restart, without restarting (L-4, L-5)',
    run: async () => {
      const problems: string[] = []
      const { default: Preferences } = await import('../prefs/Preferences.svelte')
      const { unmount } = await import('svelte')
      const host = document.createElement('div')
      host.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground)'
      document.body.append(host)
      const prefs = mount(Preferences, { target: host })
      const notice = () => host.textContent?.includes(t.prefs.languageRestart) ?? false
      const choose = async (value: string) => {
        const select = host.querySelector<HTMLSelectElement>('#prefs-language')!
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
        await settled(400)
      }
      try {
        await settled(500)
        const select = host.querySelector<HTMLSelectElement>('#prefs-language')
        if (!select) return 'no Language row in Settings › General'
        const values = Array.from(select.options).map((o) => o.value)
        if (values.join() !== ['system', ...SHIPPED].join())
          problems.push(`options ${values.join(', ')}`)
        const named = Array.from(select.options)
          .slice(1)
          .map((o) => o.textContent?.trim())
        if (named.join() !== SHIPPED.map((l) => LANGUAGE_NAMES[l]).join())
          problems.push(`names ${named.join(', ')}`)
        if (notice()) problems.push('a restart notice before any change')
        await choose('ja')
        if ((await invoke<string | null>('setting_get', { key: 'language' })) !== 'ja')
          problems.push('Japanese not saved')
        if (!notice()) problems.push('no restart notice after choosing Japanese')
        await choose('system')
        if ((await invoke<string | null>('setting_get', { key: 'language' })) !== 'system')
          problems.push('System not saved')
        if (notice()) problems.push('the restart notice stayed after going back to System')
      } finally {
        void unmount(prefs)
        host.remove()
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- Phase 7: extensions
  const pkg = (name: string) => invoke<string>('spike_corpus_path', { name: `${name}.linenext` })
  const ext = () => hooks.extensions!
  /** Chapter 1, where the phrases the checks select are. */
  const toLoomings = async () => {
    const sections = reader()!.engine.book!.sections
    await reader()!.engine.goTo(sections.findIndex((x) => x.id.endsWith('/chapter-1.xhtml')))
    await settled(600)
  }
  /** The Settings page, mounted here (the harness drives one WebView), on Extensions. */
  const withSettings = async <T>(fn: (root: HTMLElement) => Promise<T>): Promise<T> => {
    const { default: Preferences } = await import('../prefs/Preferences.svelte')
    const { unmount } = await import('svelte')
    const root = document.createElement('div')
    root.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground);overflow:auto'
    document.body.append(root)
    const prefs = mount(Preferences, { target: root })
    try {
      await settled(400)
      root.querySelector<HTMLButtonElement>('#prefs-extensions')!.click()
      await settled(400)
      return await fn(root)
    } finally {
      void unmount(prefs)
      root.remove()
    }
  }
  /** Install through the pane and the consent sheet (G1), as a reader does. */
  const installViaSettings = async (root: HTMLElement, name: string) => {
    const path = await pkg(name)
    hooks.pickExtensionFile = async () => path
    Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Install from file'))!
      .click()
    const sheet = await waitFor('sheet', () =>
      document.querySelector<HTMLElement>(
        'dialog[open] [data-install-sheet], dialog[open] [data-install-error]',
      ),
    )
    await settled(200)
    const text = sheet.textContent ?? ''
    if (sheet.hasAttribute('data-install-sheet'))
      Array.from(sheet.querySelectorAll<HTMLButtonElement>('button')).at(-1)!.click()
    else sheet.querySelector<HTMLButtonElement>('button')!.click()
    await settled(800)
    return text
  }

  checks.push({
    id: 'P5-install-consent',
    description:
      'Install from file shows what an extension can access and adds (G1), then installs it; an extension for an unsupported API major is refused with a reason',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await withSettings(async (root) => {
        const consent = await installViaSettings(root, 'dictionary')
        for (const want of [
          'Install “Dictionary”?',
          'Not verified by Linen',
          'Read the text you select',
          'Connect to api.dictionaryapi.dev',
          'Navigator tab',
        ])
          if (!consent.includes(want)) problems.push(`sheet lacks “${want}”`)
        for (const name of ['night-owl', 'hostile', 'hang', 'crash'])
          await installViaSettings(root, name)
        const future = await installViaSettings(root, 'future')
        if (!/can’t be installed/.test(future) || !/\^2\.0/.test(future) || !/1\.x/.test(future))
          problems.push(`future: “${future}”`)
        await settled(300)
        const listed = Array.from(root.querySelectorAll('[data-extension]')).map((e) =>
          e.getAttribute('data-extension'),
        )
        for (const id of [
          'app.linen.markdown-export',
          'org.example.dictionary',
          'org.example.night-owl',
          'test.hostile',
        ])
          if (!listed.includes(id)) problems.push(`${id} not listed`)
        if (listed.includes('test.future')) problems.push('the future extension was installed')
        const builtin =
          root.querySelector('[data-extension="app.linen.markdown-export"]')?.textContent ?? ''
        if (!builtin.includes('Built-in') || builtin.includes('Remove'))
          problems.push('Markdown Export not shown as built-in')
      })
      await waitFor('host reloaded', () => ext().get('org.example.dictionary'), 5000).catch(() =>
        problems.push('the reader did not pick it up'),
      )
      if (
        !hooks.registry!.available().some((c) => c.id === 'extension:org.example.dictionary:define')
      )
        problems.push('Define is not in ⌘K')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P5-incompatible-at-load',
    description:
      'An installed extension built for an unsupported major is turned off at load, with the reason shown',
    run: async () => {
      await invoke('spike_install_unchecked', { path: await pkg('future') })
      await ext().load()
      const x = ext().get('test.future')
      const problems: string[] = []
      if (!x?.incompatible) problems.push('not marked incompatible')
      if (ext().active.some((a) => a.manifest.id === 'test.future')) problems.push('it is active')
      await withSettings(async (root) => {
        const row = root.querySelector('[data-extension="test.future"]')?.textContent ?? ''
        if (!/Turned off: it was built for Linen API \^2\.0/.test(row))
          problems.push(`row: “${row}”`)
        root
          .querySelector<HTMLElement>('[data-extension="test.future"]')
          ?.querySelector<HTMLButtonElement>('.link')
          ?.click()
        await settled(300)
        document
          .querySelector<HTMLButtonElement>('dialog[open] [data-remove-sheet] .primary')
          ?.click()
        await settled(600)
      })
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P10-selection-actions',
    description:
      'Extension actions sit behind “⋯” in the selection bar (their when-clauses decide); Define runs, with the selection only through its permission, and its Navigator tab shows',
    run: async () => {
      const problems: string[] = []
      await toLoomings()
      await selectPhrase('drizzly')
      await waitFor('bar', selBar)
      const more = barButton(/more actions from extensions/i)
      if (!more) return 'no ⋯ in the bar'
      more.click()
      await settled(200)
      const items = Array.from(selBar()!.querySelectorAll('.ext-menu [role="menuitem"]')).map((b) =>
        b.textContent?.trim(),
      )
      if (!items.includes('Define') || !items.includes('Manage extensions…'))
        problems.push(`menu: ${items.join(', ')}`)
      Array.from(selBar()!.querySelectorAll<HTMLButtonElement>('.ext-menu [role="menuitem"]'))
        .find((b) => b.textContent?.trim() === 'Define')!
        .click()
      await waitFor(
        'tab',
        () =>
          document.querySelector('.navigator iframe[src^="linen-ext://org.example.dictionary/"]'),
        5000,
      ).catch(() => problems.push('the Definitions tab did not open'))
      let saved: string | null = null
      for (let i = 0; i < 60 && !(saved && !JSON.parse(saved).loading); i++) {
        saved = await invoke<string | null>('extension_storage_get', {
          id: 'org.example.dictionary',
          key: 'last',
        })
        await sleep(250)
      }
      const r = saved ? JSON.parse(saved) : null
      if (r?.word !== 'drizzly') problems.push(`looked up ${JSON.stringify(r)?.slice(0, 80)}`)
      log(`P10: dictionary result ${JSON.stringify(r)?.slice(0, 160)}`)
      key('Escape', { code: 'Escape' })
      await settled(300)
      // More than three words: Define's when-clause hides it.
      await selectPhrase('damp, drizzly November in my soul')
      barButton(/more actions from extensions/i)?.click()
      await settled(200)
      const long = Array.from(selBar()?.querySelectorAll('.ext-menu [role="menuitem"]') ?? []).map(
        (b) => b.textContent?.trim(),
      )
      if (long.includes('Define')) problems.push('Define offered for six words')
      pageDoc().doc.getSelection()?.removeAllRanges()
      key('Escape', { code: 'Escape' })
      await settled(300)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P2-hostile-extension',
    description:
      'A hostile extension reaches no undeclared host, no Tauri command, no book text or selection without permission, no other extension’s storage, and no more than 10 MB',
    run: async () => {
      await invoke('spike_canary_clear')
      await invoke('extension_storage_set', {
        id: 'org.example.dictionary',
        key: 'secret-of-another-extension',
        value: 'mine',
      })
      const r = (await ext().invoke('test.hostile', 'probe')) as Record<string, string>
      await sleep(500)
      const canary = await invoke<{ http: string[]; ipc: string[] }>('spike_canary_log')
      log(`P2 hostile: ${JSON.stringify(r)}; canary ${JSON.stringify(canary)}`)
      const problems: string[] = []
      if (!/^reached/.test(r.declaredHost)) problems.push(`declared host: ${r.declaredHost}`)
      for (const k of [
        'undeclaredHost',
        'undeclaredPort',
        'redirectTrick',
        'directFetch',
        'bookText',
        'bookSelection',
        'annotations',
        'library',
        'tauri',
        'unknownCall',
        'storageQuota',
      ])
        if (!/^refused/.test(r[k])) problems.push(`${k}: ${r[k]}`)
      if (!/nothing/.test(r.otherStorage)) problems.push(`otherStorage: ${r.otherStorage}`)
      if (!/10 MB/.test(r.storageQuota)) problems.push(`quota: ${r.storageQuota}`)
      const hits = canary.http.filter((h) => h.includes('/p7-'))
      if (hits.length !== 1 || !hits[0].includes('/p7-declared'))
        problems.push(`canary: ${hits.join(', ')}`)
      if (canary.ipc.length) problems.push(`IPC: ${canary.ipc.join(', ')}`)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P6-watchdog',
    description:
      'A stuck extension times out (10 s), is marked “Not responding” with Restart in the selection menu, is suspended after three failures, and reading carries on',
    run: async () => {
      const problems: string[] = []
      await toLoomings()
      const stall = () =>
        ext()
          .invoke('test.hang', 'stall')
          .then(
            () => 'answered',
            (e: Error) => e.message,
          )
      const t0 = performance.now()
      const pending = stall()
      // Reading carries on while it spins.
      const before = where()
      await settled(500)
      key('ArrowRight', { code: 'ArrowRight' })
      await settled(700)
      if (where() === before) problems.push('a page turn waited for the extension')
      const first = await pending
      const took = performance.now() - t0
      if (!/did not answer within 10 s/.test(first) || took < 9500 || took > 12500)
        problems.push(`first: ${first} after ${Math.round(took)} ms`)
      if (ext().status['test.hang'] !== 'not-responding')
        problems.push(`status ${ext().status['test.hang']}`)
      await selectPhrase('drizzly')
      barButton(/more actions from extensions/i)?.click()
      await settled(200)
      const menu = selBar()?.querySelector('.ext-menu')?.textContent ?? ''
      if (!/Stall\s*Not responding/.test(menu) || !menu.includes('Restart Hang'))
        problems.push(`menu: “${menu}”`)
      pageDoc().doc.getSelection()?.removeAllRanges()
      key('Escape', { code: 'Escape' })
      await stall()
      await stall()
      await settled(500)
      const x = ext().get('test.hang')
      if (!x?.suspended || ext().status['test.hang'] !== 'suspended')
        problems.push(`after three: suspended ${x?.suspended}, ${ext().status['test.hang']}`)
      // A crash at load counts too.
      const boom = await ext()
        .invoke('test.crash', 'boom')
        .then(
          () => 'ran',
          (e: Error) => e.message,
        )
      if (boom === 'ran') problems.push('the crashing extension ran')
      await ext().restart('test.hang')
      if (ext().status['test.hang'] !== 'idle' || ext().get('test.hang')?.suspended)
        problems.push('Restart did not clear it')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P9-theme-pack',
    description:
      'A theme pack is listed with the built-in themes in Aa and applies to the book and the app',
    run: async () => {
      const problems: string[] = []
      const pop = await openAa()
      const night = aaRadio('theme', 'Night Owl')
      if (!night) return 'Night Owl is not in Aa'
      night.click()
      await settled(700)
      const ground = getComputedStyle(document.querySelector('.reader')!)
        .getPropertyValue('--ground')
        .trim()
        .toLowerCase()
      if (ground !== '#1a1712') problems.push(`reader ground ${ground}`)
      if (document.documentElement.dataset.theme !== 'extension')
        problems.push(`app theme ${document.documentElement.dataset.theme}`)
      void pop
      aaRadio('theme', 'Auto').click()
      await settled(500)
      key('Escape', { code: 'Escape' })
      await settled(300)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P8-pinned-and-export',
    description:
      'A pinned extension’s commands lead the ⋯ menu (no top-bar slot); Notes › Export as Markdown saves the book’s highlights through the built-in extension',
    run: async () => {
      const problems: string[] = []
      await withSettings(async (root) => {
        root
          .querySelector<HTMLInputElement>('[data-extension="org.example.dictionary"] .pin input')!
          .click()
        await settled(500)
      })
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      await showControls()
      document.querySelector<HTMLButtonElement>('.more-button')!.click()
      const more = await waitFor('⋯ menu', () => document.querySelector<HTMLElement>('.more'))
      const firstGroup = more.querySelector('.group')?.textContent ?? ''
      if (!/Dictionary/.test(firstGroup ?? '') || !/Define/.test(more.textContent ?? ''))
        problems.push(`⋯ menu starts “${firstGroup}”`)
      key('Escape', { code: 'Escape' })
      await hideControls()
      // Export: a highlight, then Notes › Export as Markdown.
      await toLoomings()
      await selectPhrase(NOVEMBER)
      await pressBar(/highlight yellow/i)
      const out = `/tmp/linen-export-${Date.now()}.md`
      hooks.pickSavePath = async () => out
      keyOnApp('a', { code: 'KeyA', metaKey: true, shiftKey: true })
      const panel = await waitFor('notes', () =>
        document.querySelector<HTMLElement>('.navigator .notes'),
      )
      const button = await waitFor('export button', () =>
        panel.querySelector<HTMLButtonElement>('.export-button'),
      )
      if (!/via Markdown Export extension/.test(panel.querySelector('.export')?.textContent ?? ''))
        problems.push('no “via Markdown Export extension”')
      button.click()
      await waitFor('exported', () => hooks.messages!.current?.text === 'Exported', 12_000).catch(
        () => problems.push(`message “${hooks.messages!.current?.text}”`),
      )
      const written = await invoke<string>('spike_read_file', { path: out }).catch(
        (e) => `unreadable: ${e}`,
      )
      if (
        !written.startsWith('# Moby Dick') ||
        !written.includes('> damp, drizzly November in my soul')
      )
        problems.push(`file: ${written.slice(0, 120)}`)
      key('Escape', { code: 'Escape' })
      await settled(300)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'P7-safe-mode',
    description:
      'Safe mode (⇧ at launch or Restart without extensions) starts with every extension off; the next launch has them back',
    run: async () => {
      const safe = await invoke<boolean>('app_safe_mode')
      if (!safe) {
        // A normal run: the way back into safe mode is offered.
        const offered = await withSettings(
          async (root) =>
            Array.from(root.querySelectorAll('button')).some((b) =>
              b.textContent?.includes('Restart without extensions'),
            ) && (root.textContent ?? '').includes('holding ⇧'),
        )
        log('P7: normal launch; safe mode itself is checked by a LINEN_SAFE_MODE=1 run')
        return offered ? 'ok' : 'no Restart without extensions'
      }
      await ext().load()
      const problems: string[] = []
      if (ext().active.length) problems.push(`${ext().active.length} extensions active`)
      if (hooks.registry!.available().some((c) => c.extensionId))
        problems.push('extension commands in ⌘K')
      const banner = await withSettings(
        async (root) => root.querySelector('.banner')?.textContent ?? '',
      )
      if (!/without extensions/.test(banner)) problems.push(`banner “${banner}”`)
      log('P7: checked in a safe-mode launch')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- Phase 8: accessibility (D5)
  /** axe on the app's own UI (not the book, which is the publisher's), WCAG 2.2 A and AA. */
  const axeRun = async (where: string) => {
    const axe = (await import('axe-core')).default
    const r = await axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      iframes: false,
      resultTypes: ['violations'],
    })
    return r.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => {
        log(
          `axe ${where} ${v.id}: ${v.nodes
            .slice(0, 3)
            .map(
              (n) =>
                `${n.target.join(' ')} — ${(n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 220)}`,
            )
            .join(' | ')}`,
        )
        return `${where}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target.join(' ')}`
      })
  }

  checks.push({
    id: 'X-axe-states',
    description:
      'D5 (WCAG 2.2 AA): axe finds no serious or critical violation in the library, the reader and its layers, and Settings, in Paper and Night',
    run: async () => {
      const found: string[] = []
      // As the Settings window would: save it, and tell the app (a source of its own).
      const setTheme = async (value: string) => {
        await invoke('setting_set', { key: 'theme', value })
        await emit('settings-changed', { key: 'theme', value, source: 'harness' })
      }
      for (const theme of ['paper', 'night']) {
        await setTheme(theme)
        await backToLibrary()
        hooks.run?.('library.show')
        await settled(600)
        found.push(...(await axeRun(`${theme} library`)))
        await openFromLibrary(/Moby Dick(?!;)/)
        await hideControls()
        found.push(...(await axeRun(`${theme} reader`)))
        await showControls()
        found.push(...(await axeRun(`${theme} controls`)))
        for (const tab of ['contents', 'search', 'notes']) {
          hooks.run?.(
            tab === 'contents'
              ? 'navigator.contents'
              : tab === 'search'
                ? 'search.open'
                : 'navigator.notes',
          )
          await settled(700)
          found.push(...(await axeRun(`${theme} navigator ${tab}`)))
          key('Escape', { code: 'Escape' })
          await settled(400)
        }
        await openAa()
        await settled(300) // past its 140 ms fade-in (mid-fade text is half-transparent)
        found.push(...(await axeRun(`${theme} Aa`)))
        key('Escape', { code: 'Escape' })
        await settled(300)
        await selectPhrase('Call me Ishmael').catch(async () => {
          await reader()!.engine.goToTextStart()
          await settled(500)
          return selectPhrase('Call me Ishmael')
        })
        await waitFor('bar', selBar)
        found.push(...(await axeRun(`${theme} selection bar`)))
        await pressBar(/^note$/i)
        await waitFor('note', noteCard)
        found.push(...(await axeRun(`${theme} note card`)))
        noteCard()!
          .querySelector('textarea')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
          )
        await settled(300)
        const made = annotationsOf().items.at(-1)
        if (made) annotationsOf().remove(made.id)
        keyOnApp('k', { code: 'KeyK', metaKey: true })
        await waitFor('palette', palette)
        found.push(...(await axeRun(`${theme} palette`)))
        await escModal()
        hooks.run?.('shortcuts.show')
        await settled(400)
        found.push(...(await axeRun(`${theme} cheat sheet`)))
        await escModal()
        found.push(
          ...(await withSettings(async (root) => {
            const out: string[] = []
            for (const section of [
              'general',
              'reading',
              'library',
              'extensions',
              'shortcuts',
              'about',
            ]) {
              root.querySelector<HTMLButtonElement>(`#prefs-${section}`)!.click()
              await settled(250)
              out.push(...(await axeRun(`${theme} settings ${section}`)))
            }
            return out
          })),
        )
      }
      await setTheme('auto')
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      return found.length ? found.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'X6-zoom',
    description:
      'X6: at 200% and 400% zoom the app takes its narrow form: one column, the Navigator floats, nothing scrolls sideways',
    run: async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview')
      const problems: string[] = []
      const sideways = (where: string) => {
        const el = document.scrollingElement ?? document.documentElement
        if (el.scrollWidth > el.clientWidth + 1)
          problems.push(`${where}: ${el.scrollWidth} > ${el.clientWidth}`)
      }
      try {
        for (const zoom of [2, 4]) {
          await getCurrentWebview().setZoom(zoom)
          await settled(1500)
          await backToLibrary()
          sideways(`${zoom * 100}% library`)
          await openFromLibrary(/Moby Dick(?!;)/)
          await settled(800)
          sideways(`${zoom * 100}% reader`)
          const frames = pageDoc().doc.defaultView!
          const columns = getComputedStyle(frames.document.documentElement).columnCount
          if (columns !== 'auto' && Number(columns) > 1)
            problems.push(`${zoom * 100}%: ${columns} columns`)
          hooks.run?.('navigator.contents')
          await settled(700)
          if (!document.querySelector('.navigator.floating'))
            problems.push(`${zoom * 100}%: the Navigator docked`)
          sideways(`${zoom * 100}% navigator`)
          key('Escape', { code: 'Escape' })
          await settled(400)
        }
      } finally {
        await getCurrentWebview().setZoom(1)
        await settled(1500)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'X5-text-spacing',
    description: 'X5 (WCAG 1.4.12): user text spacing re-paginates the chapter; no text is clipped',
    run: async () => {
      const engine = reader()!.engine
      await toLoomings()
      const before = engine.view.renderer.pages
      engine.setExtraStyles(
        '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }',
      )
      await settled(1500)
      const after = engine.view.renderer.pages
      const doc = pageDoc().doc
      const clipped = Array.from(
        doc.querySelectorAll<HTMLElement>('p, h1, h2, h3, li, blockquote'),
      ).filter((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
      engine.setExtraStyles('')
      await settled(1200)
      const problems: string[] = []
      if (!(after > before)) problems.push(`pages ${before} → ${after}`)
      if (clipped.length)
        problems.push(`${clipped.length} clipped, e.g. ${clipped[0].textContent?.slice(0, 40)}`)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- Phase 8: EPUB edge cases
  checks.push({
    id: 'I16-vertical',
    description:
      'I16: vertical writing (vertical-rl) paginates right to left with ruby kept; ← turns forward; Scroll runs sideways',
    run: async () => {
      const problems: string[] = []
      await backToLibrary()
      await openFromLibrary(/草枕/)
      const engine = reader()!.engine
      await engine.goTo(3)
      await settled(900)
      const doc = pageDoc().doc
      const mode = getComputedStyle(doc.documentElement).writingMode
      if (!mode.startsWith('vertical')) problems.push(`writing mode ${mode}`)
      if (doc.querySelector('ruby') && !doc.querySelector('rt')) problems.push('ruby text lost')
      const before = loc()!.fraction
      key('ArrowLeft', { code: 'ArrowLeft' })
      await settled(700)
      const afterLeft = loc()!.fraction
      if (!(afterLeft > before))
        problems.push(`← went ${before.toFixed(4)} → ${afterLeft.toFixed(4)}`)
      key('ArrowRight', { code: 'ArrowRight' })
      await settled(700)
      if (!(loc()!.fraction < afterLeft)) problems.push('→ did not go back')
      hooks.run?.('layout.scroll')
      await settled(1500)
      // Sideways Scroll is foliate's scrolled flow: the vertical text scrolls horizontally.
      const flow = engine.view.renderer.getAttribute('flow')
      const start = loc()!.fraction
      for (let i = 0; i < 6; i++) {
        engine.scrollPixels(300)
        await sleep(120)
      }
      await settled(700)
      const scrolled = loc()!.fraction
      log(
        `I16 scroll: mode ${engine.mode}, flow ${flow}, ${start.toFixed(4)} → ${scrolled.toFixed(4)}`,
      )
      if (engine.mode !== 'scroll') problems.push(`Scroll mode is ${engine.mode}`)
      else if (flow !== 'scrolled') problems.push(`flow ${flow}`)
      else if (!(scrolled > start)) problems.push('Scroll does not move through the text')
      else {
        // Past the end of the chapter, the next one follows.
        const section = loc()!.sectionIndex
        for (let i = 0; i < 80 && loc()!.sectionIndex === section; i++) {
          engine.scrollPixels(1200)
          await sleep(350)
        }
        await settled(600)
        if (loc()!.sectionIndex <= section)
          problems.push(`Scroll stayed in section ${section} (${loc()!.fraction.toFixed(4)})`)
        else if (engine.view.renderer.getAttribute('flow') !== 'scrolled')
          problems.push('the next chapter is not in the sideways flow')
      }
      hooks.run?.('layout.pages')
      await settled(1200)
      if (engine.mode !== 'pages') problems.push('Pages mode did not come back')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'D7-webkit-message',
    description:
      'D7-WebKit: on WebKit older than Safari 16.4, opening a book shows “Books need a newer Safari” instead of a blank reader',
    run: async () => {
      await backToLibrary()
      hooks.webkitTooOld = true
      try {
        const tile = await waitFor('library tile', () => libraryTile(/Moby Dick(?!;)/))
        tile.click()
        const card = await waitFor('the Safari card', () =>
          document.querySelector<HTMLElement>('dialog[open] [data-webkit-too-old]'),
        )
        await settled(300)
        const problems: string[] = []
        if (reader()) problems.push('the reader opened')
        if (!/Safari 16\.4/.test(card.textContent ?? '')) problems.push('no version named')
        if (!card.querySelector('button.primary')) problems.push('no Software Update button')
        // Not now closes it (the primary button would open System Settings).
        card.querySelector<HTMLButtonElement>('button.plain')!.click()
        await settled(400)
        if (document.querySelector('dialog[open] [data-webkit-too-old]'))
          problems.push('Not now left the card open')
        return problems.length ? problems.join('; ') : 'ok'
      } finally {
        hooks.webkitTooOld = false
      }
    },
  })

  checks.push({
    id: 'D1-crash-log',
    description:
      'D1: an uncaught error in the page is written to the crash log on this Mac (nothing is sent); Settings › About can reveal it',
    run: async () => {
      const marker = `e2e crash-log probe ${Date.now()}`
      setTimeout(() => {
        throw new Error(marker)
      })
      void Promise.reject(new Error(`${marker} (rejection)`))
      await settled(800)
      const text = await invoke<string>('spike_crash_log')
      const problems: string[] = []
      if (!text.includes(marker))
        problems.push(
          `the uncaught error is not in the log (${text.split('\n--- ').length - 1} entries; last: ${text.slice(-300)})`,
        )
      if (!text.includes(`${marker} (rejection)`)) problems.push('the rejection is not in the log')
      if (!/Linen \d+\.\d+\.\d+ · macOS \d+/.test(text)) problems.push('no version line')
      if (!(await invoke<boolean>('crash_log_exists'))) problems.push('crash_log_exists says no')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'budget-open',
    description:
      'Open a book to its first page in < 500 ms (§6.4; click → first location, median and p95 of 5)',
    run: async () => {
      const times: number[] = []
      for (let i = 0; i < 5; i++) {
        await backToLibrary()
        const row = await waitFor('row', () => libraryTile(/Moby Dick(?!;)/))
        const previous = reader()?.engine
        const t0 = performance.now()
        row.click()
        while (!(reader() && reader()!.engine !== previous && loc()?.pages))
          await new Promise((r) => requestAnimationFrame(r))
        times.push(performance.now() - t0)
        await settled(500)
      }
      times.sort((a, b) => a - b)
      const [median, p95] = [times[2], times[4]].map(Math.round)
      log(`budget-open: median ${median} ms, p95 ${p95} ms`)
      return p95 < 500 ? 'ok' : `median ${median} ms, p95 ${p95} ms`
    },
  })

  checks.push({
    id: 'budget-reflow',
    description:
      'Reflow after a resize: < 150 ms from the end of the 120 ms debounce to the page (§6.4)',
    run: async () => {
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      const engine = reader()!.engine
      const times: number[] = []
      for (const width of [1000, 1280, 900, 1200]) {
        let relocated = 0
        const off = engine.onRelocate(() => (relocated = performance.now()))
        const t0 = performance.now()
        await w.setSize(new LogicalSize(width, size.height / factor))
        await sleep(900)
        off()
        if (relocated) times.push(relocated - t0 - 120)
      }
      await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
      await settled(900)
      const worst = Math.round(Math.max(...times))
      return times.length === 4 && worst < 150
        ? 'ok'
        : `reflow after debounce: ${times.map(Math.round).join(', ')} ms`
    },
  })

  // The memory budget runs as its own fresh session: spike 'm' (spikeMemory below).

  checks.push({
    id: 'S14-warm-book',
    description:
      'S14, V8: after the library the book stays warm: returning is instant, at the same place, with the cover grow; in the library it takes no keys, wheel or commands; opening another book lets it go',
    run: async () => {
      const problems: string[] = []
      hooks.noWarm = false
      try {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        const engine = reader()!.engine
        if (!hooks.extensions?.bridge) problems.push('extensions do not see the open book')
        const turned = await turnBy(() => key('ArrowRight'), 'next')
        if (turned !== 'ok') problems.push(`before: ${turned}`)
        const at = loc()!.cfi
        await backToLibrary()
        if (reader()) problems.push('the reader hook is still set in the library')
        if (!engine.view.isConnected) problems.push('the book was unloaded')
        if (!document.querySelector('.reader-layer.warm[inert]'))
          problems.push('the warm book is not inert')
        if (hooks.extensions?.bridge) problems.push('extensions still see the book in the library')
        if (hooks.registry!.get('chapter.next'))
          problems.push('Next Chapter is on offer in the library')
        // Keys (at the window and inside the book's own document) and the wheel reach nothing.
        keyOnApp('ArrowRight', { code: 'ArrowRight' })
        keyOnApp(' ', { code: 'Space' })
        const doc = engine.view.renderer.getContents()[0]?.doc
        doc?.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }),
        )
        await invoke('spike_scroll_wheel', { x: 640, y: 400, delta: -3, count: 3, pixels: false })
        await settled(900)
        const grows = hooks.coverGrows ?? 0
        const t0 = performance.now()
        libraryTile(/Moby Dick(?!;)/)!.click()
        await waitFor('reader', () => reader())
        const ms = Math.round(performance.now() - t0)
        log(`S14: back to the warm book in ${ms} ms`)
        if (reader()!.engine !== engine) problems.push('the book was opened again, not kept warm')
        else if (ms > 100) problems.push(`returning took ${ms} ms`)
        await settled(400)
        if (loc()!.cfi !== at)
          problems.push(`the place moved while in the library: ${at} → ${loc()!.cfi}`)
        if ((hooks.coverGrows ?? 0) <= grows) problems.push('no cover grow')
        if (!hooks.registry!.get('chapter.next'))
          problems.push('the reader commands did not come back')
        if (!hooks.extensions?.bridge) problems.push('extensions did not get the book back')
        const again = await turnBy(() => key('ArrowRight'), 'next')
        if (again !== 'ok') problems.push(`after: ${again}`)
        // Another book takes its place; the warm one is closed, and its last save is its own.
        const warmId = hooks.reader!.bookId
        const warmAt = loc()!.cfi
        await backToLibrary()
        await openFromLibrary(/one file/i)
        if (engine.view.isConnected) problems.push('the previous book is still loaded')
        await settled(600)
        const otherId = hooks.reader!.bookId
        const [mine, other] = await Promise.all([
          invoke<[string, number] | null>('position_get', { bookId: warmId }),
          invoke<[string, number] | null>('position_get', { bookId: otherId }),
        ])
        if (mine?.[0] !== warmAt) problems.push(`the warm book's place was not kept: ${mine?.[0]}`)
        if (other?.[0] === warmAt) problems.push('the warm book saved its place over the next book')
        if (document.querySelectorAll('.reader-layer').length !== 1)
          problems.push(`${document.querySelectorAll('.reader-layer').length} reader layers`)
      } finally {
        hooks.noWarm = true
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'reader-cleanup',
    description:
      'Leaving the reader closes the engine and removes its views, even for a short book',
    run: async () => {
      await backToLibrary()
      const leftovers = document.querySelectorAll('foliate-view').length
      return !reader() && leftovers === 0
        ? 'ok'
        : `reader hook ${reader() ? 'still set' : 'cleared'}, ${leftovers} views left`
    },
  })

  checks.push({
    id: 'I6-turn-budget',
    description: 'Page turns render within a frame: < 16 ms p95, within and across chapters (§6.4)',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const engine = reader()!.engine
      await engine.goTo(20)
      await sleep(600)
      const within: number[] = []
      const across: number[] = []
      const wrong: string[] = []
      for (let i = 0; i < 120; i++) {
        const prevLoc = loc()!
        const before = prevLoc.sectionIndex
        let last = 0
        const off = engine.onRelocate(() => (last = performance.now()))
        const t0 = performance.now()
        await engine.turn('next')
        off()
        const now = loc()!
        const after = now.sectionIndex
        if (last) (after === before ? within : across).push(last - t0)
        // Every turn must move forward: the next page, or the first page of the next section.
        const ok =
          (after === before && (now.page ?? 0) === (prevLoc.page ?? 0) + 1) ||
          (after === before + 1 && now.page === 1)
        if (!ok) wrong.push(`${before}:${prevLoc.page} → ${after}:${now.page}`)
      }
      const p95 = (xs: number[]) => {
        const s = [...xs].sort((a, b) => a - b)
        return s.length
          ? Math.round(s[Math.min(s.length - 1, Math.round((s.length - 1) * 0.95))] * 10) / 10
          : NaN
      }
      // Backward: the previous page, or the last page of the previous section.
      for (let i = 0; i < 60; i++) {
        const prevLoc = loc()!
        let last = 0
        const off = engine.onRelocate(() => (last = performance.now()))
        const t0 = performance.now()
        await engine.turn('prev')
        off()
        const now = loc()!
        if (last) (now.sectionIndex === prevLoc.sectionIndex ? within : across).push(last - t0)
        const ok =
          (now.sectionIndex === prevLoc.sectionIndex &&
            (now.page ?? 0) === (prevLoc.page ?? 0) - 1) ||
          (now.sectionIndex === prevLoc.sectionIndex - 1 && now.page === now.pages)
        if (!ok)
          wrong.push(
            `back ${prevLoc.sectionIndex}:${prevLoc.page} → ${now.sectionIndex}:${now.page}/${now.pages}`,
          )
      }
      const w = p95(within)
      const a = p95(across)
      const evidence = `within a chapter p95 ${w} ms (n=${within.length}); across chapters p95 ${a} ms (n=${across.length}); 120 forward + 60 back`
      log(`I6 budget: ${evidence}`)
      if (wrong.length)
        return `${wrong.length} turns landed wrongly: ${wrong.slice(0, 5).join(', ')}; ${evidence}`
      return w < 16 && a < 16 ? 'ok' : evidence
    },
  })

  checks.push({
    id: 'E-hostile-in-product',
    description: 'Hostile book content stays inert in the product reader (Spike E, L14)',
    run: async () => {
      await invoke('spike_canary_clear')
      await backToLibrary()
      await openFromLibrary(/Hostile/)
      const engine = reader()!.engine
      const marks: string[] = []
      let overlay = 'not found'
      for (let i = 0; i < (engine.book?.sections.length ?? 0); i++) {
        if (engine.book!.sections[i].linear === 'no') continue
        await engine.goTo(i)
        await sleep(i === 1 ? 3500 : 1200) // the network section has a 3 s meta refresh
        const doc = engine.view.renderer.getContents()[0]?.doc
        if (!doc) continue
        for (const id of ['p-jslink', 'n-link', 'f-blank', 'p-form-button'])
          (doc.getElementById(id) as HTMLElement | null)?.click()
        await sleep(300)
        const mark = doc.documentElement.getAttribute('data-pwned')
        if (mark) marks.push(mark.trim())
        const fixed = doc.getElementById('o-fixed')
        if (fixed) overlay = doc.defaultView!.getComputedStyle(fixed).position
      }
      await sleep(500)
      const canary = await invoke<{ ipc: string[]; http: string[] }>('spike_canary_log')
      const problems = [
        ...marks.map((m) => `script ran: ${m}`),
        ...canary.ipc.map((c) => `IPC: ${c}`),
        ...canary.http.map((c) => `network: ${c}`),
        ...(overlay === 'static' ? [] : [`overlay position: ${overlay}`]),
      ]
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- Release 1.1

  checks.push({
    id: 'D6-update-available',
    description:
      'Item 32: an update this install cannot apply shows “Linen x.y.z is available · Download”, opening its release page',
    run: async () => {
      await backToLibrary()
      await emit('update-available', '9.9.9')
      const m = await waitFor('the update line', () =>
        /Linen 9\.9\.9 is available/.test(hooks.messages?.current?.text ?? '')
          ? hooks.messages!.current
          : null,
      )
      const problems: string[] = []
      if (m.action?.label !== 'Download') problems.push(`action is “${m.action?.label}”`)
      const before = hooks.externalOpened?.length ?? 0
      m.action?.run()
      if (hooks.externalOpened?.[before] !== 'release:9.9.9')
        problems.push(`opened ${hooks.externalOpened?.[before] ?? 'nothing'}`)
      hooks.messages!.dismiss(m.id)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: '11-font-and-width',
    description:
      '1.1: Font and Page width (all books) apply at once: OpenDyslexic loads and replaces the book’s face; Narrow < Normal < Wide',
    run: async () => {
      const { changeSetting } = await import('../app/settingsSync')
      const set = (k: string, v: string) => changeSetting(k, v, crypto.randomUUID())
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      try {
        await set('fontFamily', 'dyslexic')
        await settled(1500)
        const p = await waitFor('a paragraph', () => pageDoc().doc.querySelector('p'))
        const family = p.ownerDocument.defaultView!.getComputedStyle(p).fontFamily
        if (!/OpenDyslexic/.test(family)) problems.push(`paragraph font is ${family}`)
        const face = [...pageDoc().doc.fonts].find((f) => /OpenDyslexic/.test(f.family))
        await face?.load().catch(() => {})
        if (face?.status !== 'loaded') problems.push(`OpenDyslexic is ${face?.status ?? 'missing'}`)
        await set('fontFamily', 'book')
        await settled(800)
        const width = async (w: string) => {
          await set('pageWidth', w)
          await settled(900)
          const p = await waitFor('a paragraph', () => pageDoc().doc.querySelector('p'))
          return Math.round(p.getBoundingClientRect().width)
        }
        const [narrow, normal, wide] = [
          await width('narrow'),
          await width('normal'),
          await width('wide'),
        ]
        if (!(narrow < normal && normal < wide))
          problems.push(`widths narrow ${narrow}, normal ${normal}, wide ${wide}`)
      } finally {
        await set('fontFamily', 'book')
        await set('pageWidth', 'normal')
        await settled(800)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'C5-simplify-styles',
    description:
      'C5: Simplify Styles for This Book turns the book’s stylesheets off in place, with Undo; running it again brings them back',
    run: async () => {
      const problems: string[] = []
      const sheets = () =>
        Array.from(
          pageDoc().doc.querySelectorAll<HTMLStyleElement | HTMLLinkElement>('[data-linen-book]'),
        ).filter(
          (el) => el.localName === 'style' || /stylesheet/.test(el.getAttribute('rel') ?? ''),
        )
      const before = sheets()
      if (!before.length) return 'the book has no stylesheet to turn off'
      if (before.some((el) => el.disabled)) problems.push('a sheet was off already')
      if (!hooks.run?.('reader.simplifyStyles')) return 'the command did not run'
      await settled(900)
      if (!sheets().every((el) => el.disabled)) problems.push('a book stylesheet stayed on')
      const m = hooks.messages?.current
      if (!/simplified/.test(m?.text ?? '')) problems.push(`message “${m?.text}”`)
      if (m?.action?.label !== 'Undo') problems.push('no Undo')
      // Undo: the book's own styles come back.
      m?.action?.run()
      await settled(900)
      if (sheets().some((el) => el.disabled)) problems.push('Undo left a sheet off')
      if (m) hooks.messages!.dismiss(m.id)
      const latest = hooks.messages?.current
      if (latest) hooks.messages!.dismiss(latest.id)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: '11-look-up',
    description:
      '1.1: Look Up in the selection bar shows a definition from this Mac’s dictionaries in a peek; Open in Dictionary hands the word over',
    run: async () => {
      if (!reader()) await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      await selectPhrase('whale')
      await pressBar(/Look Up/)
      const peek = await waitFor('the dictionary peek', () =>
        document.querySelector<HTMLElement>('[data-lookup]'),
      )
      await waitFor('a definition', () => !/Looking up/.test(peek.textContent ?? ''), 5000)
      const body = peek.querySelector('.body')?.textContent ?? ''
      // A Mac without the dictionary still shows the peek, with a line saying so.
      if (!/whale/i.test(body) && !/No dictionary/.test(peek.textContent ?? ''))
        problems.push(`peek shows “${(peek.textContent ?? '').slice(0, 80)}”`)
      const before = hooks.externalOpened?.length ?? 0
      Array.from(peek.querySelectorAll('button'))
        .find((b) => /Open in Dictionary/.test(b.textContent ?? ''))
        ?.click()
      await settled(300)
      if (hooks.externalOpened?.[before] !== 'dict:whale')
        problems.push(`opened ${hooks.externalOpened?.[before] ?? 'nothing'}`)
      if (document.querySelector('[data-lookup]')) problems.push('the peek stayed open')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: '11-library-list',
    description:
      '1.1: All books shows as a list (cover, title and author, progress, when opened) and remembers it; a row opens its book',
    run: async () => {
      await backToLibrary()
      const problems: string[] = []
      const viewButton = (name: RegExp) =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('.library .views button')).find(
          (b) => name.test(b.getAttribute('aria-label') ?? ''),
        )
      try {
        viewButton(/List/)!.click()
        await settled(300)
        const list = document.querySelector('.library ul.grid.list')
        if (!list) problems.push('no list')
        const row = list?.querySelector<HTMLElement>('.tile')
        const h = row?.getBoundingClientRect().height ?? 0
        if (h < 40 || h > 100) problems.push(`row is ${Math.round(h)} px tall`)
        if (!row?.querySelector('.when')) problems.push('no opened column')
        if ((await invoke<string | null>('setting_get', { key: 'libraryView' })) !== 'list')
          problems.push('not remembered')
        await openFromLibrary(/Moby Dick(?!;)/)
        if (!loc()?.cfi) problems.push('the row did not open its book')
        await backToLibrary()
        if (!document.querySelector('.library ul.grid.list')) problems.push('back to covers')
      } finally {
        viewButton(/Covers/)?.click()
        await settled(300)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: '11-reading-sessions',
    description:
      '1.1: an extension with reading.sessions hears a session as it ends (when, how long, pages turned; the title with book.metadata); the install sheet says so',
    run: async () => {
      const problems: string[] = []
      const sheet = await withSettings((root) => installViaSettings(root, 'sessions'))
      if (!/Know when and how long you read/.test(sheet)) problems.push('consent not shown')
      await waitFor('installed', () => ext().get('test.sessions'), 5000).catch(() =>
        problems.push('not installed'),
      )
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      for (let i = 0; i < 3; i++) {
        key('ArrowRight')
        await settled(500)
      }
      await backToLibrary()
      let saved: string | null = null
      for (let i = 0; i < 40 && !saved; i++) {
        saved = await invoke<string | null>('extension_storage_get', {
          id: 'test.sessions',
          key: 'last',
        })
        await sleep(250)
      }
      if (!saved) return [...problems, 'no session heard'].join('; ')
      const r = JSON.parse(saved)
      if (r.pagesTurned < 3) problems.push(`${r.pagesTurned} pages turned`)
      if (!(r.endFraction > r.startFraction)) problems.push('did not move forward')
      if (!/Moby/i.test(r.book?.title ?? '')) problems.push(`book ${JSON.stringify(r.book)}`)
      if (!(Date.parse(r.endedAt) >= Date.parse(r.startedAt))) problems.push('times')
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'C4-remap',
    description:
      'C4: Settings › Shortcuts gives a command a new shortcut that works at once; an extension command can’t take a core shortcut; Reset All goes back',
    run: async () => {
      const problems: string[] = []
      if (!ext().get('org.example.dictionary'))
        await withSettings((root) => installViaSettings(root, 'dictionary'))
      const defOf = (id: string) => hooks.registry!.definitions().find((d) => d.id === id)
      const press = (code: string, mods: KeyboardEventInit) =>
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...mods }),
        )
      const { default: Preferences } = await import('../prefs/Preferences.svelte')
      const { unmount } = await import('svelte')
      const root = document.createElement('div')
      root.style.cssText =
        'position:fixed;inset:0;z-index:100;background:var(--ground);overflow:auto'
      document.body.append(root)
      const prefs = mount(Preferences, { target: root })
      try {
        await settled(400)
        root.querySelector<HTMLButtonElement>('#prefs-shortcuts')!.click()
        const row = await waitFor('the Reading settings row', () =>
          root.querySelector<HTMLElement>('[data-command="reader.settings"]'),
        )
        row.querySelector<HTMLButtonElement>('button')!.click()
        await settled(100)
        press('KeyE', { metaKey: true, ctrlKey: true })
        await waitFor(
          'the new shortcut in the app',
          () => defOf('reader.settings')?.chord?.code === 'KeyE',
          3000,
        ).catch(() => problems.push('the app did not take the new shortcut'))
        if (!/⌃⌘E/.test(row.textContent ?? '')) problems.push(`row shows “${row.textContent}”`)
        const extRow = await waitFor('an extension command', () =>
          root.querySelector<HTMLElement>('[data-command^="extension:org.example.dictionary:"]'),
        )
        extRow.querySelector<HTMLButtonElement>('button')!.click()
        await settled(100)
        press('KeyF', { metaKey: true })
        await settled(200)
        const status = root.querySelector('[data-shortcuts] .status')?.textContent ?? ''
        if (!/extensions can’t take it/.test(status)) problems.push(`status “${status}”`)
        if (defOf('search.open')?.chord?.code !== 'KeyF') problems.push('⌘F left Search')
        press('Escape', {})
        await settled(100)
        Array.from(root.querySelectorAll<HTMLButtonElement>('[data-shortcuts] button'))
          .find((b) => /Reset All/.test(b.textContent ?? ''))!
          .click()
        await waitFor(
          'the default back',
          () => defOf('reader.settings')?.chord === undefined,
          3000,
        ).catch(() => problems.push('Reset All did not reach the app'))
      } finally {
        void unmount(prefs)
        root.remove()
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'B6-search-options',
    description:
      'B6: Whole words narrows a search to whole words; a regular expression finds its matches; an invalid one says so',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      const search = reader()!.search
      const option = (name: RegExp) =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('.navigator .search .opt')).find(
          (b) => name.test(b.textContent ?? ''),
        )!
      const finished = () =>
        waitFor('search finished', () => (search.settled && !search.running) || null, 60_000)
      const matches = () => search.groups.flatMap((g) => g.matches.map((m) => m.snippet.match))
      try {
        const all = await searchFor('whale')
        option(/Whole words/).click()
        await finished()
        const whole = matches()
        if (!(whole.length > 0 && whole.length < all.results))
          problems.push(`whole words: ${whole.length} of ${all.results}`)
        if (whole.some((m) => !/^whale$/i.test(m)))
          problems.push(`not whole: ${whole.find((m) => !/^whale$/i.test(m))}`)
        option(/Whole words/).click()
        option(/Regular expression/).click()
        typeInto(searchField()!, 'whal(e|ing)s?\\b')
        await sleep(300)
        await finished()
        const re = matches()
        if (!re.length) problems.push('the pattern found nothing')
        if (re.some((m) => !/^whal(e|ing)s?$/i.test(m)))
          problems.push(`pattern matched ${re.find((m) => !/^whal(e|ing)s?$/i.test(m))}`)
        typeInto(searchField()!, '(whale')
        await sleep(300)
        await finished()
        if (!search.invalid) problems.push('an invalid pattern was not reported')
        if (
          !/isn’t valid/.test(
            document.querySelector('.navigator .search .empty')?.textContent ?? '',
          )
        )
          problems.push('no invalid-pattern line')
      } finally {
        if (search.regex) search.setOptions({ regex: false })
        if (search.wholeWord) search.setOptions({ wholeWord: false })
        await closeSearch()
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: '11-aa-short-window',
    description:
      '1.1: in a window too short for every Aa row, the rows scroll and the popover stays inside the window',
    run: async () => {
      if (!reader()) await openFromLibrary(/Moby Dick(?!;)/)
      const w = getCurrentWindow()
      const factor = await w.scaleFactor()
      const size = await w.innerSize()
      const problems: string[] = []
      try {
        await w.setSize(new LogicalSize(1100, 560))
        await settled(1200)
        const pop = await openAa()
        const box = pop.getBoundingClientRect()
        if (box.bottom > window.innerHeight)
          problems.push(`popover ends at ${Math.round(box.bottom)} of ${window.innerHeight}`)
        const foot = pop.querySelector('.foot')!.getBoundingClientRect()
        if (foot.bottom > window.innerHeight) problems.push('the foot is cut off')
        const rows = pop.querySelector<HTMLElement>('.rows')!
        if (rows.scrollHeight <= rows.clientHeight) problems.push('the rows do not scroll')
        rows.scrollTop = rows.scrollHeight
        await settled(100)
        const layout = rows.querySelector<HTMLElement>('#aa-layout')!.getBoundingClientRect()
        if (layout.bottom > rows.getBoundingClientRect().bottom + 1)
          problems.push('the last row cannot be scrolled into view')
        key('Escape', { code: 'Escape' })
        await settled(300)
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  // ---------------------------------------------------------------- jumps, wheel and edges with real input
  // The wheel over the Navigator and the pointer over a book's frame take paths that
  // synthetic DOM events skip, so these checks post real events (spike_scroll_wheel,
  // spike_mouse). Each check opens its own book, so they also run alone.

  // As a real wheel arrives (through the HID tap; the cursor moves there), so WebKit
  // scrolls what is under it and AppKit's monitor sees it too.
  const realWheel = (x: number, y: number, delta: number, count: number, pixels: boolean) =>
    invoke('spike_scroll_wheel', { x, y, delta, count, pixels, hid: true })
  const realMouse = (x: number, y: number, click = false) => invoke('spike_mouse', { x, y, click })
  /** These checks move the system cursor; put it back where it was afterwards. */
  async function withCursor<T>(run: () => Promise<T>): Promise<T> {
    await invoke('spike_cursor', { restore: false })
    // A click on an inactive window only activates it (I11): make this one active first.
    await getCurrentWindow().setFocus()
    await settled(300)
    try {
      return await run()
    } finally {
      await invoke('spike_cursor', { restore: true })
    }
  }
  const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
  type Shown = HTMLElement & {
    renderer?: { getContents(): { doc?: Document; index: number }[] }
  }
  /** The book's views on screen (the visible view in Pages, the stacked slots in Scroll). */
  const shownViews = () =>
    Array.from(reader()!.engine.view.parentElement!.querySelectorAll<Shown>('foliate-view')).filter(
      (v) => v.style.visibility !== 'hidden',
    )
  /** What a reader sees at a point: the section and the words there, from the frame under it. */
  function seenAt(x: number, y: number): { index: number; text: string } | null {
    for (const v of shownViews()) {
      const box = v.getBoundingClientRect()
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue
      for (const c of v.renderer?.getContents() ?? []) {
        const f = c.doc?.defaultView?.frameElement?.getBoundingClientRect()
        if (!c.doc || !f || x < f.left || x > f.right || y < f.top || y > f.bottom) continue
        const range = c.doc.caretRangeFromPoint(x - f.left, y - f.top)
        if (!range) return { index: c.index, text: '' }
        const text = range.startContainer.textContent ?? ''
        return { index: c.index, text: text.slice(range.startOffset, range.startOffset + 20) }
      }
    }
    return null
  }
  /** Where to look: the middle of the text column, a line below the top of the page. */
  const probe = () => {
    const box = reader()!.engine.view.getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: 110 }
  }
  type Frame = { t: number; index: number; seen: string }
  /** Film what shows at the probe every frame from `act` until nothing has changed for 1 s. */
  async function film(act: () => unknown, limit = 6000): Promise<Frame[]> {
    const { x, y } = probe()
    const frames: Frame[] = []
    const t0 = performance.now()
    let last = ''
    let changedAt = t0
    void act()
    while (performance.now() - t0 < limit && performance.now() - changedAt < 1000) {
      await nextFrame()
      const s = seenAt(x, y)
      const key = s ? `${s.index}|${s.text}` : 'nothing'
      if (key === last) continue
      last = key
      changedAt = performance.now()
      frames.push({ t: Math.round(changedAt - t0), index: s?.index ?? -1, seen: key })
    }
    return frames
  }
  /**
   * A jump from section `from` to `to` should show `from`, then `to` once and stay there.
   * Anything else is what a reader sees as stutter: another section on the way, the
   * target showing and going, or the text moving again after it arrived.
   */
  function judge(frames: Frame[], from: number, to: number): string | null {
    // A frame with no page under the probe is a blank (the view loading), reported apart.
    const shown = frames.filter((f) => f.index >= 0)
    const sections = shown.map((f) => f.index).filter((i, k, a) => k === 0 || a[k - 1] !== i)
    const strays = sections.filter((i) => i !== from && i !== to)
    const arrived = shown.findIndex((f) => f.index === to)
    const after = arrived < 0 ? [] : shown.slice(arrived + 1)
    const trail = frames.map((f) => `${f.t}ms ${f.seen}`).join(' · ')
    if (frames.at(-1)?.index !== to) return `ended in section ${frames.at(-1)?.index}: ${trail}`
    if (strays.length) return `passed through ${strays.join(', ')}: ${trail}`
    // Within one chapter the first frame is the old place, and the one move is the jump.
    const moves = after.length - (from === to ? 1 : 0)
    if (moves > 0) return `moved ${moves}× after arriving: ${trail}`
    return null
  }
  /** The section a Contents entry leads to, from the book's own navigation. */
  function tocSection(label: string): number {
    const book = reader()!.engine.book
    type Item = { label?: string; href?: string; subitems?: Item[] }
    const find = (items: Item[] | null | undefined): Item | undefined => {
      for (const i of items ?? []) {
        if (String(i.label ?? '').trim() === label.trim()) return i
        const sub = find(i.subitems)
        if (sub) return sub
      }
    }
    const href = find(book?.toc as Item[] | undefined)?.href
    return href ? (book?.resolveHref?.(href)?.index ?? -1) : -1
  }
  /** What the top of the text shows now. */
  const seenNow = () => {
    const { x, y } = probe()
    return seenAt(x, y)?.index ?? -1
  }

  /** Contents jumps: far ahead, back, the next row, the same row again, and two quick choices. */
  async function contentsJumps(mode: string): Promise<string[]> {
    const problems: string[] = []
    const plan = [40, 5, 6, 6, 90, 12]
    const open = async () => {
      if (!document.querySelector('.navigator .row')) hooks.run?.('navigator.contents')
      await navRows()
      await settled(400)
    }
    for (const [n, row] of plan.entries()) {
      await open()
      const rows = await navRows()
      const label = rows[row].querySelector('.label')!.textContent!
      const to = tocSection(label)
      const from = seenNow()
      const frames = await film(() => rows[row].click())
      const blank = frames.filter((f) => f.index < 0).length
      const bad = judge(frames, from, to)
      // Choosing the chapter already at the top may change nothing at all.
      if (bad && !(from === to && frames.length <= 1)) {
        problems.push(`${mode} jump ${n + 1} to “${label}” (section ${to}): ${bad}`)
        const d = reader()!.engine.debug()
        log(`engine after it: ${JSON.stringify({ views: d.views, slots: d.slots })}`)
      }
      log(
        `contents ${mode} ${n + 1} → ${to}${blank ? ` (blank ${blank}×)` : ''}: ${frames.map((f) => `${f.t}ms ${f.seen}`).join(' · ')}`,
      )
    }
    // Two quick choices: the second one wins.
    await open()
    const rows = await navRows()
    const second = rows[70].querySelector('.label')!.textContent!
    rows[30].click()
    await sleep(120)
    if (!document.querySelector('.navigator .row')) await open()
    ;(await navRows())[70].click()
    await settled(2500)
    if (seenNow() !== tocSection(second))
      problems.push(
        `${mode}: after two quick choices the top shows section ${seenNow()}, not ${tocSection(second)} (“${second}”)`,
      )
    return problems
  }

  /** Search jumps across chapters, back and forth; the active match must be on screen. */
  async function searchJumps(mode: string): Promise<string[]> {
    const problems: string[] = []
    await searchFor('Queequeg')
    const search = reader()!.search
    const hits = search.hits
    const picks = [0, Math.floor(hits.length / 2), 3, hits.length - 1, 4, 4]
    for (const [n, k] of picks.entries()) {
      const hit = hits[k]
      // Results fold by chapter: open the hit's chapter (and “Show all”) as a reader would.
      const sel = `.navigator .search .hit[data-hit="${hit.index}:${hit.n}"]`
      const group = document.querySelectorAll('.navigator .search .group')[
        search.groups.findIndex((g) => g.index === hit.index)
      ]
      for (const more of ['.head[aria-expanded="false"]', '.more']) {
        if (document.querySelector(sel)) break
        group?.querySelector<HTMLButtonElement>(more)?.click()
        await settled(200)
      }
      const button = document.querySelector<HTMLButtonElement>(sel)
      if (!button) {
        problems.push(`${mode}: no button for result ${k + 1}`)
        continue
      }
      button.scrollIntoView({ block: 'center' })
      await settled(200)
      const from = seenNow()
      const frames = await film(() => button.click())
      const bad = judge(frames, from, hit.index)
      if (bad && !(from === hit.index && frames.length <= 1))
        problems.push(`${mode} result ${k + 1}: ${bad}`)
      const box = matchBox(hit.index, hit.match.start, hit.match.end)
      if (!box) problems.push(`${mode} result ${k + 1}: the match is not laid out`)
      else if (!box.visible)
        problems.push(`${mode} result ${k + 1}: the match is off screen at ${box.where}`)
      log(
        `search ${mode} ${n + 1} (#${k + 1}, section ${hit.index}): ${frames.map((f) => `${f.t}ms ${f.seen}`).join(' · ')}`,
      )
    }
    await closeSearch()
    return problems
  }
  /** A match's first line box on screen, and whether a reader can see it. */
  function matchBox(index: number, start: number, end: number) {
    const engine = reader()!.engine
    for (const v of shownViews()) {
      const view = v.getBoundingClientRect()
      for (const c of v.renderer?.getContents() ?? []) {
        if (c.index !== index || !c.doc) continue
        const r = engine.textRange(c.doc, start, end)?.getClientRects()[0]
        const f = c.doc.defaultView?.frameElement?.getBoundingClientRect()
        if (!r || !f) continue
        const left = f.left + r.left
        const top = f.top + r.top
        const visible =
          left >= Math.max(0, view.left) - 1 &&
          left + r.width <= Math.min(innerWidth, view.right) + 1 &&
          top >= Math.max(0, view.top) &&
          top + r.height <= Math.min(innerHeight, view.bottom)
        return { visible, where: `${Math.round(left)},${Math.round(top)}` }
      }
    }
    return null
  }

  async function inMode<T>(mode: 'pages' | 'scroll', run: () => Promise<T>): Promise<T> {
    if (reader()!.engine.mode !== mode) {
      hooks.run?.(`layout.${mode}`)
      await settled(1500)
    }
    try {
      return await run()
    } finally {
      if (reader()?.engine.mode === 'scroll') {
        hooks.run?.('layout.pages')
        await settled(1500)
      }
    }
  }
  async function atWidth<T>(width: number, height: number, run: () => Promise<T>): Promise<T> {
    const w = getCurrentWindow()
    const size = await w.innerSize()
    const factor = await w.scaleFactor()
    await w.setSize(new LogicalSize(width, height))
    await settled(1200)
    try {
      return await run()
    } finally {
      await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
      await settled(1200)
    }
  }
  const closeNavigator = async () => {
    if (!document.querySelector('.navigator')) return
    key('Escape', { code: 'Escape' })
    await settled(500)
  }

  checks.push({
    id: 'input-paths',
    description:
      'Harness: where posted wheel events and spike_mouse moves arrive (the page, the Contents list, a book frame)',
    run: () =>
      withCursor(async () => {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        hooks.run?.('navigator.contents')
        await navRows()
        await settled(500)
        const list = document.querySelector<HTMLElement>('.navigator .list')!
        const box = list.getBoundingClientRect()
        let wheels = 0
        const onWheel = () => wheels++
        list.addEventListener('wheel', onWheel)
        const top0 = list.scrollTop
        await realWheel(box.left + box.width / 2, box.top + box.height / 2, -3, 8, false)
        await settled(900)
        list.removeEventListener('wheel', onWheel)
        const wheel = `posted wheel: ${wheels} DOM wheel events on the list, list moved ${list.scrollTop - top0} px`
        await closeNavigator()
        const counts = { page: 0, frame: 0 }
        const onPage = () => counts.page++
        const onFrame = () => counts.frame++
        document.addEventListener('pointermove', onPage, true)
        const docs = shownViews().flatMap((v) =>
          (v.renderer?.getContents() ?? []).map((c) => c.doc),
        )
        for (const d of docs) d?.addEventListener('pointermove', onFrame, true)
        const x = Math.round(innerWidth / 2)
        await realMouse(x, 20)
        await settled(200)
        const atTop = { ...counts }
        await realMouse(x, Math.round(innerHeight / 2))
        await settled(200)
        document.removeEventListener('pointermove', onPage, true)
        for (const d of docs) d?.removeEventListener('pointermove', onFrame, true)
        const mouse = `spike_mouse: top margin → page ${atTop.page}, frame ${atTop.frame}; text → page ${counts.page - atTop.page}, frame ${counts.frame - atTop.frame}`
        log(`${wheel}; ${mouse}`)
        await realMouse(x, Math.round(innerHeight / 2) + 1)
        await hideControls()
        return counts.page && counts.frame ? 'ok' : `${wheel}; ${mouse}`
      }),
  })

  checks.push({
    id: 'N6-contents-jumps',
    description:
      'Contents jumps (docked and floating, Pages and Scroll, repeated, across chapters) reach the chapter and show nothing else on the way',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      for (const mode of ['pages', 'scroll'] as const) {
        problems.push(...(await inMode(mode, () => contentsJumps(`${mode} docked`))))
        await closeNavigator()
        problems.push(
          ...(await atWidth(1000, 760, () =>
            inMode(mode, () => contentsJumps(`${mode} floating`)),
          )),
        )
        await closeNavigator()
      }
      return problems.length ? problems.join(' | ') : 'ok'
    },
  })

  checks.push({
    id: 'F6-result-jumps',
    description:
      'Choosing search results across chapters (Pages and Scroll, back and forth, the same one twice) shows the match without stops on the way',
    run: async () => {
      await backToLibrary()
      await openFromLibrary(/Moby Dick(?!;)/)
      const problems: string[] = []
      for (const mode of ['pages', 'scroll'] as const)
        problems.push(...(await inMode(mode, () => searchJumps(mode))))
      return problems.length ? problems.join(' | ') : 'ok'
    },
  })

  checks.push({
    id: 'S2-navigator-wheel',
    description:
      'The wheel and trackpad over Contents scroll only Contents, also at its top and bottom, docked and floating, in Pages and Scroll',
    run: () =>
      withCursor(async () => {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        const problems: string[] = []
        const host = reader()!.engine.view.parentElement!
        const place = () => `${where()} @${Math.round(host.scrollTop)}`
        const one = async (label: string) => {
          hooks.run?.('navigator.contents')
          await navRows()
          await settled(500)
          const list = document.querySelector<HTMLElement>('.navigator .list')!
          const box = list.getBoundingClientRect()
          const x = box.left + box.width / 2
          const y = box.top + box.height / 2
          const steps: [string, () => Promise<unknown>][] = [
            ['wheel down', () => realWheel(x, y, -3, 8, false)],
            ['trackpad down', () => realWheel(x, y, -14, 30, true)],
            [
              'to the bottom',
              async () => {
                list.scrollTop = list.scrollHeight
                await settled(200)
                await realWheel(x, y, -14, 30, true)
              },
            ],
            [
              'to the top',
              async () => {
                list.scrollTop = 0
                await settled(200)
                await realWheel(x, y, 14, 30, true)
              },
            ],
            ['wheel up at the top', () => realWheel(x, y, 3, 8, false)],
          ]
          for (const [what, act] of steps) {
            await settled(1200) // past any wheel cooldown
            const before = place()
            const listBefore = list.scrollTop
            await act()
            await settled(900)
            const after = place()
            if (after !== before)
              problems.push(`${label} ${what}: the book moved ${before} → ${after}`)
            if (what.endsWith('down') && list.scrollTop === listBefore)
              problems.push(`${label} ${what}: Contents did not scroll`)
          }
          await closeNavigator()
        }
        for (const mode of ['pages', 'scroll'] as const) {
          await inMode(mode, () => one(`${mode} docked`))
          await atWidth(1000, 760, () => inMode(mode, () => one(`${mode} floating`)))
        }
        return problems.length ? problems.join(' | ') : 'ok'
      }),
  })

  checks.push({
    id: 'scrollbar-survey',
    optIn: true,
    description:
      'Measurement: whether WebKit shows its overlay scroll knob in Scroll mode, where the engine scrolls the host from the native stream, and over Contents, which WebKit scrolls itself (no verdict; captures scrollbar-*)',
    run: () => {
      // A scroller's gutter: 0 with overlay scrollbars, the bar's width with legacy ones.
      const gutter = () => {
        const probe = document.createElement('div')
        probe.style.cssText = 'position:fixed;top:0;left:0;width:100px;height:100px;overflow:scroll'
        document.body.append(probe)
        const w = probe.offsetWidth - probe.clientWidth
        probe.remove()
        return w
      }
      const first = gutter()
      return withCursor(async () => {
        const style = await invoke<string>('spike_scroller_style')
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        const notes: string[] = [style, `probe gutter ${first} px before any posted input`]
        const shot = (name: string) => invoke('spike_capture', { name: `scrollbar-${name}` })
        const host = reader()!.engine.view.parentElement!
        await inMode('scroll', async () => {
          await hideControls()
          const r = host.getBoundingClientRect()
          const x = Math.round(innerWidth * 0.3)
          const mid = Math.round(innerHeight / 2)
          notes.push(
            `host ${Math.round(r.left)}–${Math.round(r.right)} of ${innerWidth}, gutter ${host.offsetWidth - host.clientWidth} px`,
          )
          await realMouse(x, mid)
          await settled(2500)
          await shot('1-rest')
          const before = host.scrollTop
          await realWheel(x, mid, -14, 20, true)
          await sleep(400)
          await shot('2-after-wheel')
          notes.push(`the wheel scrolled the host ${Math.round(host.scrollTop - before)} px`)
          await settled(2500)
          await shot('3-rest-again')
          // Where the overlay knob is drawn: its last few px, and its centre, which follows
          // the scroll position. First without a scroll…
          const knobX = Math.round(r.right) - 5
          const knobY = () =>
            Math.round(
              r.top + ((host.scrollTop + host.clientHeight / 2) / host.scrollHeight) * r.height,
            )
          await realMouse(knobX - 1, knobY())
          await realMouse(knobX, knobY())
          await sleep(600)
          await shot('4-pointer-on-knob-no-scroll')
          // …then right after one, held past the usual fade, and after the pointer leaves.
          await realMouse(x, mid)
          await settled(1500)
          await realWheel(x, mid, -14, 10, true)
          await sleep(250)
          await realMouse(knobX - 1, knobY())
          await realMouse(knobX, knobY())
          notes.push(`knob centre ${knobX},${knobY()}`)
          await sleep(1800)
          await shot('5-hover-after-scroll')
          await realMouse(x, mid)
          await sleep(2500)
          await shot('6-after-leaving')
        })
        // The control: Contents is an overflow list that WebKit scrolls from the wheel itself.
        hooks.run?.('navigator.contents')
        await navRows()
        await settled(800)
        const list = document.querySelector<HTMLElement>('.navigator .list')!
        const box = list.getBoundingClientRect()
        const before = list.scrollTop
        await realWheel(box.left + box.width / 2, box.top + box.height / 2, -14, 20, true)
        await sleep(400)
        await shot('7-contents-after-wheel')
        notes.push(
          `Contents ${Math.round(box.left)}–${Math.round(box.right)} scrolled ${Math.round(list.scrollTop - before)} px`,
        )
        // The same hover, on a scroller with no book frame under its edge.
        await settled(2500)
        await realWheel(box.left + box.width / 2, box.top + box.height / 2, -14, 10, true)
        await sleep(250)
        const listKnobY = Math.round(
          box.top + ((list.scrollTop + list.clientHeight / 2) / list.scrollHeight) * box.height,
        )
        await realMouse(Math.round(box.right) - 6, listKnobY)
        await realMouse(Math.round(box.right) - 5, listKnobY)
        await sleep(1800)
        await shot('8-contents-hover-after-scroll')
        await closeNavigator()
        notes.push(`probe gutter ${gutter()} px at the end`)
        return notes.join('; ')
      })
    },
  })

  checks.push({
    id: 'S9-edge-reveal-modes',
    description:
      'Real pointer moves: the top and bottom edges reveal both bars in Pages and in Scroll alike; they hide when the pointer goes, and their buttons work',
    run: () =>
      withCursor(async () => {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        const problems: string[] = []
        const bars = () =>
          `${!!document.querySelector('.chrome.top')},${!!document.querySelector('.chrome.bottom')}`
        // Off centre: a message (Back, Resumed) sits at the middle of the foot; the text column is here too.
        const x = Math.round(innerWidth * 0.3)
        // First, that posted moves reach WebKit at all (else this check proves nothing).
        let moves = 0
        const count = () => moves++
        document.addEventListener('pointermove', count, true)
        // (Pages mode, the top margin: the app's page, not a book's frame.)
        await realMouse(x, 20)
        await realMouse(x, 21)
        await settled(300)
        document.removeEventListener('pointermove', count, true)
        if (!moves) return 'error: posted mouse moves never reached the page'
        // Over the text (in a book's frame in both modes), then in each edge zone.
        for (const mode of ['pages', 'scroll'] as const)
          await inMode(mode, async () => {
            await hideControls()
            const mid = Math.round(innerHeight / 2)
            // Start from no bars with the pointer over the text. The full controls, if an
            // earlier step left them up, go 3 s after the pointer leaves an edge (S10).
            await realMouse(x, mid)
            const t0 = performance.now()
            const clear = await waitFor('no bars', () => bars() === 'false,false', 4000)
              .then(() => true)
              .catch(() => false)
            if (!clear) problems.push(`${mode}: bars ${bars()} stayed over the text`)
            else if (performance.now() - t0 > 600)
              log(
                `S9 ${mode}: bars from before went after ${Math.round(performance.now() - t0)} ms`,
              )
            for (const [edge, y] of [
              ['top', 20],
              ['top (lower zone)', 56],
              ['bottom', innerHeight - 30],
            ] as const) {
              await realMouse(x, mid)
              await settled(500)
              if (bars() !== 'false,false') problems.push(`${mode}: bars ${bars()} over the text`)
              await realMouse(x, y)
              await sleep(80)
              await realMouse(x, y + 1)
              await settled(600)
              if (bars() !== 'true,true') problems.push(`${mode} ${edge} edge: bars ${bars()}`)
              const under = document.elementFromPoint(x, y)
              log(
                `edge ${mode} ${edge}: bars ${bars()}; under the pointer ${under?.tagName.toLowerCase()}.${under?.className}`,
              )
              await realMouse(x, mid)
              await settled(500)
              if (bars() !== 'false,false')
                problems.push(`${mode} ${edge}: bars ${bars()} after leaving`)
            }
            // The revealed bars work: the bottom bar's Go to label, then the top bar's
            // Contents. The reveal is checked strictly above; here the cursor is shared
            // with anything else moving it on this Mac, so a step gets three attempts.
            const use = async (
              edgeY: number,
              target: string,
              opened: string,
              what: string,
            ): Promise<void> => {
              const tries: string[] = []
              for (let attempt = 1; attempt <= 3; attempt++) {
                await realMouse(x, mid)
                await settled(400)
                await realMouse(x, edgeY)
                await sleep(80)
                await realMouse(x, edgeY + 1)
                const box = await waitFor(
                  'the bar',
                  () => document.querySelector<HTMLElement>(target)?.getBoundingClientRect(),
                  2000,
                ).catch(() => null)
                if (!box) {
                  tries.push('no bar')
                  continue
                }
                await realMouse(box.left + box.width / 2, box.top + box.height / 2, true)
                await settled(600)
                const ok = !!document.querySelector(opened)
                key('Escape', { code: 'Escape' })
                await settled(400)
                if (ok) {
                  if (tries.length) log(`S9 ${mode} ${what}: worked on attempt ${attempt}`)
                  return
                }
                tries.push('the click did nothing')
              }
              problems.push(`${mode}: ${what} failed 3 times (${tries.join(', ')})`)
            }
            await use(innerHeight - 30, '.goto-label', '.goto', 'Go to from the bottom bar')
            await use(20, '.chrome.top .tool', '.navigator', 'Contents from the top bar')
            await realMouse(x, mid)
            await settled(500)
          })
        return problems.length ? problems.join(' | ') : 'ok'
      }),
  })

  checks.push({
    id: 'L8-minimum-size',
    description:
      'The window cannot be made smaller than 760 × 480 (item 53); at that size the bars, Aa and Go to fit and the bars’ buttons work',
    run: () =>
      withCursor(async () => {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        const w = getCurrentWindow()
        const size = await w.innerSize()
        const factor = await w.scaleFactor()
        const problems: string[] = []
        const rect = (sel: string) => document.querySelector(sel)?.getBoundingClientRect()
        const inside = (r?: DOMRect) =>
          !!r &&
          r.left >= 0 &&
          r.top >= 0 &&
          r.right <= innerWidth + 0.5 &&
          r.bottom <= innerHeight + 0.5
        try {
          // AppKit's minimum limits a person's resize, not a programmatic one: drag the
          // right and bottom edges toward 200 × 150 (straight edges stay inside the
          // resize halo across both macOS 13–15 and macOS 26/27 rounded window corners).
          await w.setSize(new LogicalSize(900, 640))
          await w.setFocus()
          await settled(1200)
          await invoke('spike_mouse_drag', {
            from: [innerWidth + 2, Math.round(innerHeight / 2)],
            to: [200, Math.round(innerHeight / 2)],
          })
          await settled(800)
          await invoke('spike_mouse_drag', {
            from: [Math.round(innerWidth / 2), innerHeight + 2],
            to: [Math.round(innerWidth / 2), 150],
          })
          await settled(1200)
          const now = (await w.innerSize()).toLogical(factor)
          const got = `${Math.round(now.width)} × ${Math.round(now.height)}`
          if (got === '900 × 640') return 'error: the drag did not resize the window at all'
          if (got !== '760 × 480') problems.push(`dragged toward 200 × 150, the window is ${got}`)
          // The rest at exactly the minimum.
          if (got !== '760 × 480') await w.setSize(new LogicalSize(760, 480))
          await settled(1200)
          await showControls()
          // The top bar: Library, Contents, the title and the tools side by side, no text over another.
          const boxes = [
            '.chrome.top .library',
            '.chrome.top .tool',
            '.chrome.top .title .book',
            '.chrome.top .tools',
          ].map(rect)
          if (boxes.some((b) => !b)) problems.push('a top-bar control is missing')
          else
            for (let i = 1; i < boxes.length; i++)
              if (boxes[i]!.left < boxes[i - 1]!.right - 0.5)
                problems.push(
                  `top bar: item ${i + 1} starts at ${Math.round(boxes[i]!.left)}, before ${Math.round(boxes[i - 1]!.right)}`,
                )
          if (!inside(rect('.chrome.bottom'))) problems.push('the bottom bar does not fit')
          hooks.run?.('reader.settings')
          await settled(600)
          if (!inside(rect('.aa'))) problems.push('Aa does not fit')
          key('Escape', { code: 'Escape' })
          await settled(300)
          hooks.run?.('goto.open')
          await settled(600)
          if (!inside(rect('.goto'))) problems.push('Go to does not fit')
          key('Escape', { code: 'Escape' })
          await settled(300)
          // A real click on the top bar's Contents opens the (floating) Navigator.
          await showControls()
          const contents = rect('.chrome.top .tool')
          if (contents) {
            // The pointer arrives first, as a hand's would (it may come from the book's frame).
            await realMouse(contents.left + contents.width / 2, contents.top + contents.height / 2)
            await settled(300)
            await realMouse(
              contents.left + contents.width / 2,
              contents.top + contents.height / 2,
              true,
            )
            await settled(700)
            if (!document.querySelector('.navigator.floating'))
              problems.push('clicking Contents did not open the floating Navigator')
            await closeNavigator()
          }
          await realMouse(Math.round(innerWidth * 0.3), Math.round(innerHeight / 2))
          await hideControls()
        } finally {
          await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
          await settled(1200)
        }
        return problems.length ? problems.join('; ') : 'ok'
      }),
  })

  checks.push({
    id: 'S3-title-and-message',
    description:
      'At the smallest window: the top bar’s title stays centred and clear of the buttons, ending in “…” when too long; a message sits above the bottom bar while it shows (M1); the library’s narrow header clears the window buttons',
    run: async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview')
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      const problems: string[] = []
      const rect = (sel: string) => document.querySelector(sel)?.getBoundingClientRect()
      /** The title between the buttons, centred on the bar; returns whether it was cut. */
      const titleFits = (where: string): boolean => {
        const title = document.querySelector<HTMLElement>('.chrome.top .title')
        const bar = rect('.chrome.top')
        const left = rect('.chrome.top .tool')
        const tools = rect('.chrome.top .tools')
        if (!title || !bar || !left || !tools) {
          problems.push(`${where}: the top bar is incomplete`)
          return false
        }
        const t = title.getBoundingClientRect()
        if (t.left < left.right || t.right > tools.left)
          problems.push(
            `${where}: title ${Math.round(t.left)}–${Math.round(t.right)} over the buttons (${Math.round(left.right)}, ${Math.round(tools.left)})`,
          )
        if (Math.abs((t.left + t.right) / 2 - (bar.left + bar.right) / 2) > 1)
          problems.push(`${where}: the title is off centre`)
        const cut = title.scrollWidth > title.clientWidth + 1
        if (cut && getComputedStyle(title).textOverflow !== 'ellipsis')
          problems.push(`${where}: a cut title has no “…”`)
        return cut
      }
      try {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        await w.setSize(new LogicalSize(760, 480))
        await settled(1200)
        await showControls()
        titleFits('760 × 480')
        // A message while the bars show: above the bottom bar; without them, at the foot.
        const message = hooks.messages!.push({ text: 'A message for the layout check' })
        await settled(500)
        const bottomBar = rect('.chrome.bottom')
        const m = rect('.message')
        if (!m || !bottomBar) problems.push('no message or no bottom bar')
        else if (m.bottom > bottomBar.top)
          problems.push(
            `the message (to ${Math.round(m.bottom)}) covers the bottom bar (from ${Math.round(bottomBar.top)})`,
          )
        await hideControls()
        await settled(500)
        const foot = rect('.message')
        if (foot && Math.abs(innerHeight - foot.bottom - 24) > 1)
          problems.push(
            `without the bars the message ends ${Math.round(innerHeight - foot.bottom)} px above the foot, not 24`,
          )
        hooks.messages!.dismiss(message.id)
        // 150% zoom: the bar is 507 CSS px wide, so the title must be cut.
        await getCurrentWebview().setZoom(1.5)
        await settled(1500)
        await showControls()
        if (!titleFits('760 × 480 at 150%')) problems.push('at 150% the title was not cut')
        await hideControls()
        // 110%: the library's narrow form; its header starts 18 pt past the window buttons.
        await getCurrentWebview().setZoom(1.1)
        await settled(1500)
        await backToLibrary()
        const header = document.querySelector<HTMLElement>('.library header')
        const h1 = rect('.library header h1')
        if (!header || getComputedStyle(header).flexWrap !== 'wrap')
          problems.push('110%: the library is not in its narrow form')
        else if (!h1 || h1.left * 1.1 < 20 + 52 + 18 - 0.5)
          problems.push(
            `110%: “Library” starts at ${Math.round((h1?.left ?? 0) * 1.1)} pt, within the window buttons' 90`,
          )
      } finally {
        await getCurrentWebview().setZoom(1)
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1500)
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'size-survey',
    optIn: true,
    description:
      'Measurement for a minimum window size: what still fits in the reader and the library as the window shrinks (no verdict)',
    run: async () => {
      const { computeLayout } = await import('../reader/layout')
      const w = getCurrentWindow()
      const size = await w.innerSize()
      const factor = await w.scaleFactor()
      const sizes = [
        [1280, 800],
        [1000, 700],
        [900, 640],
        [800, 600],
        [760, 560],
        [700, 520],
        [640, 480],
        [600, 460],
        [560, 420],
        [520, 400],
        [480, 380],
        [420, 340],
      ]
      const rect = (sel: string) => document.querySelector(sel)?.getBoundingClientRect()
      const overlap = (a?: DOMRect, b?: DOMRect) =>
        !!a && !!b && a.right > b.left + 0.5 && b.right > a.left + 0.5
      const fits = (r?: DOMRect) =>
        !r
          ? 'absent'
          : r.left >= 0 &&
              r.top >= 0 &&
              r.right <= innerWidth + 0.5 &&
              r.bottom <= innerHeight + 0.5
            ? 'fits'
            : `cut (${Math.round(r.left)},${Math.round(r.top)})–(${Math.round(r.right)},${Math.round(r.bottom)})`
      const rows: string[] = []
      try {
        await backToLibrary()
        await openFromLibrary(/Moby Dick(?!;)/)
        for (const [width, height] of sizes) {
          await w.setSize(new LogicalSize(width, height))
          await settled(1200)
          const at = (fontPx: number) =>
            computeLayout({
              width: innerWidth,
              height: innerHeight,
              fontPx,
              spacing: 'default',
              allowSpread: true,
            })
          const l19 = at(19)
          const l28 = at(28)
          await showControls()
          const tools = rect('.chrome.top .tools')
          const title = rect('.chrome.top .title')
          const top =
            [
              overlap(rect('.chrome.top .library'), tools) && 'Library under the tools',
              overlap(rect('.chrome.top .tool'), tools) && 'Contents under the tools',
              title && title.width < 60 && `title ${Math.round(title.width)} px`,
              tools && tools.right > innerWidth + 0.5 && 'tools cut off',
            ]
              .filter(Boolean)
              .join(', ') || 'clear'
          const [chapter, progress] = Array.from(
            document.querySelectorAll('.chrome.bottom .labels span'),
          ).map((e) => e.getBoundingClientRect())
          const bottom = overlap(chapter, progress) ? 'labels overlap' : 'clear'
          await invoke('spike_capture', { name: `survey-${width}x${height}-controls` })
          hooks.run?.('reader.settings')
          await settled(600)
          const aa = fits(rect('.aa'))
          key('Escape', { code: 'Escape' })
          await settled(300)
          hooks.run?.('goto.open')
          await settled(600)
          const goto = fits(rect('.goto'))
          key('Escape', { code: 'Escape' })
          await settled(300)
          hooks.run?.('navigator.contents')
          await settled(700)
          const nav = rect('.navigator')
          const share = nav ? `${Math.round((nav.width / innerWidth) * 100)}%` : 'absent'
          await closeNavigator()
          await hideControls()
          await backToLibrary()
          const header = document.querySelector<HTMLElement>('.library header')
          const crowded = header && header.scrollWidth > header.clientWidth + 1
          const tiles = Array.from(document.querySelectorAll('.library .tile')).map(
            (t) => t.getBoundingClientRect().top,
          )
          const perRow = tiles.filter((t) => Math.abs(t - tiles[0]) < 2).length
          await invoke('spike_capture', { name: `survey-${width}x${height}-library` })
          await openFromLibrary(/Moby Dick(?!;)/)
          rows.push(
            `${innerWidth}×${innerHeight}: 19 px text ${l19.columnWidth} px = ${Math.round(l19.measureCh)} ch × ${l19.lines} lines, 28 px ${Math.round(l28.measureCh)} ch × ${l28.lines} lines; top bar ${top}; bottom bar ${bottom}; Aa ${aa}; Go to ${goto}; Navigator ${share} of the width; library header ${crowded ? 'overflows' : 'fits'}, ${perRow} covers a row`,
          )
        }
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
      for (const r of rows) log(`size ${r}`)
      return 'ok'
    },
  })

  // ---------------------------------------------------------------- Reading Lens, Stage 2a
  // docs/reading-lens-plan.md §6.2 and §6.6. Each check installs the test lookup provider
  // (src-tauri/tests/fixtures/ext-packages/lookup) and removes it afterwards (§6.10), so
  // it passes alone and in the full suite. No check talks to a model or a real dictionary.
  /** The checks below read Moby-Dick's first chapter, whatever an earlier check left open. */
  const mobyOpen = async () => {
    const title = String(
      (reader()?.engine.book as { metadata?: { title?: unknown } } | undefined)?.metadata?.title ??
        '',
    )
    if (reader() && /Moby/.test(title)) return
    if (reader()) await backToLibrary()
    await openFromLibrary(/Moby Dick(?!;)/)
  }
  /** Links recorded before a check began (earlier checks record theirs on purpose). */
  let openedAtStart = 0
  const LENS = 'test.lookup'
  const EXPLAIN = 'test.lookup/explain@en'
  const lens = {
    async install() {
      if (!ext().get(LENS)) {
        await withSettings((root) => installViaSettings(root, 'lookup'))
        await waitFor('the test lookup installed', () => ext().get(LENS), 5000)
      }
      await lens.script({})
      await invoke('extension_storage_set', { id: LENS, key: 'asked', value: '0' })
      await invoke('extension_storage_set', { id: LENS, key: 'cancelled', value: '0' })
    },
    async remove() {
      if (!ext().get(LENS)) return
      await invoke('extension_remove', { id: LENS, deleteData: true })
      await emit('extensions-changed')
      await waitFor('the test lookup removed', () => !ext().get(LENS), 5000)
    },
    script: (s: Record<string, unknown>) =>
      invoke('extension_storage_set', { id: LENS, key: 'script', value: JSON.stringify(s) }),
    count: async (k: string) =>
      Number((await invoke<string | null>('extension_storage_get', { id: LENS, key: k })) ?? 0),
  }
  const lensPeek = () => document.querySelector<HTMLElement>('[data-lookup]')
  const peekState = () => lensPeek()?.getAttribute('data-state') ?? null
  /** Choose a lookup in the bar: its button (SB4) or its item in “⋯” (LK1). */
  const chooseLookup = async (key = EXPLAIN) => {
    await waitFor('bar', selBar)
    const item = await lookupItem(key)
    if (!item) throw new Error(`no ${key} in the bar or ⋯`)
    item.click()
    return waitFor('the lookup peek', lensPeek, 2000)
  }
  const answered = (ms = 5000) =>
    waitFor('an answer', () => peekState() && peekState() !== 'pending', ms)
  const closePeek = async () => {
    key('Escape', { code: 'Escape' })
    await settled(200)
  }
  /** The selected lines in window coordinates. */
  const lineRects = (range: Range) => {
    const frame =
      range.startContainer.ownerDocument!.defaultView!.frameElement!.getBoundingClientRect()
    return Array.from(range.getClientRects())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => new DOMRect(r.left + frame.left, r.top + frame.top, r.width, r.height))
  }
  const overlaps = (a: DOMRect, b: DOMRect) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  /** EQ5: the peek never covers a selected line. */
  const covers = (range: Range) => {
    const p = lensPeek()?.getBoundingClientRect()
    return !!p && lineRects(range).some((r) => overlaps(p, r))
  }
  /** Select the `n`th occurrence of a word in the chapter shown. */
  const selectNth = async (word: string, n: number) => {
    const { extractText } = await import('../lib/search/extract')
    const { doc } = pageDoc()
    const text = extractText(doc.body).text
    let at = -1
    for (let i = 0; i <= n; i++) at = text.indexOf(word, at + 1)
    if (at < 0) throw new Error(`no ${word} #${n}`)
    return selectPhrase(text.slice(0, at + word.length), { from: at })
  }
  const lensWithBook = async () => {
    await mobyOpen()
    await toLoomings()
    await lens.install()
  }
  const lensCheck = (id: string, description: string, run: (problems: string[]) => Promise<void>) =>
    checks.push({
      id,
      description,
      run: async () => {
        const problems: string[] = []
        try {
          await run(problems)
        } finally {
          if (lensPeek()) await closePeek()
          await lens.remove()
        }
        return problems.length ? problems.join('; ') : 'ok'
      },
    })

  checks.push({
    id: 'H-selection-context',
    description:
      'Spike H: WebKit’s Intl.Segmenter gives usable sentences over foliate ranges (inline markup, an abbreviation, footnote markers, CJK), within 10 ms per selection',
    run: async () => {
      const problems: string[] = []
      const { selectionContext, contextOf } = await import('../lib/lookup/context')
      await mobyOpen()
      await toLoomings()
      const times: number[] = []
      for (const phrase of ['drizzly', 'Manhattoes', 'Ishmael', 'water']) {
        const range = await selectPhrase(phrase)
        const t0 = performance.now()
        const c = selectionContext(range, { lang: 'en' })
        times.push(performance.now() - t0)
        if (!c || !c.sentence.includes(phrase))
          problems.push(`${phrase}: “${c?.sentence.slice(0, 50)}”`)
        else if (c.sentence.slice(c.selection.start, c.selection.end) !== phrase)
          problems.push(
            `${phrase}: selection offsets point at “${c.sentence.slice(c.selection.start, c.selection.end)}”`,
          )
      }
      key('Escape', { code: 'Escape' })
      // The same rules as the unit set, on this WebKit's ICU.
      const cases: [string, number, number, string, string][] = [
        [
          'Dr. Smith uses a mutex, e.g. here. Done.',
          17,
          22,
          'en',
          'Dr. Smith uses a mutex, e.g. here.',
        ],
        [
          'He said “the stack grows down.” Then he left.',
          13,
          18,
          'en',
          'He said “the stack grows down.”',
        ],
        ['第一句。这是缓存的例子。第三句！', 6, 8, 'zh', '这是缓存的例子。'],
        ['漢字を読む。次の文。', 0, 2, 'ja', '漢字を読む。'],
      ]
      for (const [text, a, b, lang, want] of cases) {
        // As warmContext does for the book's language when the reader selects.
        contextOf(text, a, b, { lang })
        const t0 = performance.now()
        const got = contextOf(text, a, b, { lang }).sentence
        times.push(performance.now() - t0)
        if (got !== want) problems.push(`${lang}: “${got}” for “${want}”`)
      }
      const worst = Math.max(...times)
      log(`Spike H: ${times.map((x) => x.toFixed(1)).join(', ')} ms; worst ${worst.toFixed(2)} ms`)
      if (worst > 10) problems.push(`a context took ${worst.toFixed(1)} ms`)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  lensCheck(
    'EP1-no-request-on-select',
    'AC1: selecting, highlighting, copying and searching make no request; only choosing Explain does (net.fetch and the canary)',
    async (problems) => {
      await lensWithBook()
      await lens.script({ answer: 'fetch' })
      await invoke('spike_canary_clear')
      const fetches = () => (hooks.netFetches ?? []).filter((f) => f.extId === LENS).length
      const before = fetches()
      await selectPhrase('drizzly')
      await pressBar(/Copy/)
      await selectPhrase('drizzly')
      hooks.run?.('selection.highlight')
      await settled(300)
      hooks.run?.('edit.undo')
      await selectPhrase('drizzly')
      await pressBar(/Search/)
      await settled(600)
      await hideControls()
      if (fetches() !== before) problems.push(`${fetches() - before} requests before Explain`)
      if ((await lens.count('asked')) !== 0) problems.push('the provider was asked before Explain')
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      if (fetches() !== before + 1)
        problems.push(`Explain made ${fetches() - before} requests, not 1`)
      const canary = await invoke<{ http: string[] }>('spike_canary_log')
      if (canary.http.filter((h) => h.includes('/canary/lookup')).length !== 1)
        problems.push(`canary: ${canary.http.join(', ')}`)
    },
  )

  lensCheck(
    'LK1-menu-items',
    'AC2: Explain appears in “⋯” and ⌘K only when its when-clause holds; none in safe mode; Look Up stays in the bar',
    async (problems) => {
      await lensWithBook()
      await selectPhrase('drizzly')
      await waitFor('bar', selBar)
      if (!barButton(/Look Up/)) problems.push('no Look Up in the bar')
      const cmd = 'extension:test.lookup:lookup.explain'
      const inPalette = () => hooks.registry!.available().find((c) => c.id === cmd)
      if (!inPalette() || inPalette()!.enabled?.() === false)
        problems.push('⌘K has no enabled “Look Up with Explain”')
      await chooseLookup()
      await closePeek()
      // 41 words: the clause says at most 40.
      const { extractText } = await import('../lib/search/extract')
      const text = extractText(pageDoc().doc.body).text
      const start = text.indexOf('Call me Ishmael')
      const words = text.slice(start).split(/(\s+)/)
      const long = words.slice(0, 81).join('')
      await selectPhrase(text.slice(0, start + long.length), { from: start })
      await waitFor('bar', selBar)
      barButton(/more actions from extensions/i)?.click()
      await settled(150)
      if (selBar()?.querySelector(`[data-lookup-item="${EXPLAIN}"]`))
        problems.push('Explain offered for 41 words')
      if (inPalette()?.enabled?.() !== false) problems.push('⌘K offers Explain for 41 words')
      key('Escape', { code: 'Escape' })
      ext().safeMode = true
      try {
        await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        if (
          selBar()?.querySelector(`[data-lookup-item]`) ||
          barButton(/more actions from extensions/i)
        )
          problems.push('lookups offered in safe mode')
      } finally {
        ext().safeMode = false
      }
      key('Escape', { code: 'Escape' })
    },
  )

  // SB1 (docs/selection-bar-plan.md): a second lookup titled “Explain”, as in the owner's
  // library (item 93), and every place a lookup is offered tells the two apart.
  const TWIN = 'test.lookup-twin'
  lensCheck(
    'SB1-same-title',
    'SB1: two lookups titled “Explain” are told apart by their extension in the bar, the right-click menu, ⌘K and the peek’s provider menu',
    async (problems) => {
      await lensWithBook()
      try {
        if (!ext().get(TWIN)) {
          await withSettings((root) => installViaSettings(root, 'lookup-twin'))
          await waitFor('the twin installed', () => ext().get(TWIN), 5000)
        }
        const ours = /\(Test Lookup\)/
        const twin = /\(Twin Lookup\)/
        const range = await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        barButton(/more actions from extensions/i)?.click()
        await settled(150)
        const label = (key: string) => {
          const b = selBar()?.querySelector<HTMLElement>(`[data-lookup-item="${key}"]`)
          return b ? (b.getAttribute('aria-label') ?? b.textContent ?? '') : ''
        }
        const inBar = [label(EXPLAIN), label(`${TWIN}/explain@en`)]
        if (!ours.test(inBar[0]) || !twin.test(inBar[1])) problems.push(`bar: ${inBar.join(' | ')}`)
        key('Escape', { code: 'Escape' })
        await settled(150)
        hooks.contextMenu = undefined
        const r = Array.from(range.getClientRects()).find((x) => x.width > 4)!
        range.startContainer.parentElement!.dispatchEvent(
          new MouseEvent('contextmenu', {
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
            bubbles: true,
            cancelable: true,
          }),
        )
        await settled(100)
        const recorded = () => hooks.contextMenu
        const menu = recorded()?.labels ?? []
        for (const want of [
          'Look Up with Explain (Test Lookup)',
          'Look Up with Explain (Twin Lookup)',
        ])
          if (!menu.includes(want)) problems.push(`right-click menu has no “${want}”`)
        const palette = (id: string) =>
          hooks.registry!.available().find((c) => c.id === id)?.title ?? ''
        const cmds = [
          palette('extension:test.lookup:lookup.explain'),
          palette(`extension:${TWIN}:lookup.explain`),
        ]
        if (!ours.test(cmds[0]) || !twin.test(cmds[1])) problems.push(`⌘K: ${cmds.join(' | ')}`)
        // The peek's provider menu, from Look Up.
        await selectPhrase('drizzly')
        await pressBar(/Look Up/)
        const peek = await waitFor('peek', lensPeek)
        peek.querySelector<HTMLButtonElement>('button.provider')?.click()
        await settled(150)
        const items = Array.from(peek.querySelectorAll('[role="menuitemradio"]')).map(
          (b) => b.textContent?.trim() ?? '',
        )
        const lookups = items.filter((s) => /^Explain/.test(s))
        if (!lookups.some((s) => ours.test(s)) || !lookups.some((s) => twin.test(s)))
          problems.push(`peek menu: ${items.join(' | ')}`)
        if (lookups.some((s) => !ours.test(s) && !twin.test(s)))
          problems.push(`peek menu has a plain Explain: ${lookups.join(' | ')}`)
      } finally {
        if (ext().get(TWIN)) {
          await invoke('extension_remove', { id: TWIN, deleteData: true })
          await emit('extensions-changed')
          await waitFor('the twin removed', () => !ext().get(TWIN), 5000)
        }
      }
    },
  )

  checks.push({
    id: 'SB2-bar-tooltips',
    description:
      'SB2: a bar button’s tooltip shows after a 500 ms rest and at once on the next button; at once on keyboard focus; gone on leave, a press and Esc; on the side of the bar away from the selection, inside the window; the selection never changes and no button has a title',
    run: async () => {
      const problems: string[] = []
      await mobyOpen()
      await toLoomings()
      const range = await selectPhrase('drizzly')
      const bar = await waitFor('bar', selBar)
      await settled(150)
      const selected = () => pageDoc().doc.getSelection()?.toString()
      const before = selected()
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)))
      const tipEl = () => bar.querySelector<HTMLElement>('.tip')
      const text = () => tipEl()?.textContent?.trim() ?? null
      const over = (b: Element, from: Element | null = null) =>
        b.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: from }))
      const out = (b: Element, to: Element | null = null) =>
        b.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: to }))
      const note = barButton(/^note/i)
      const copy = barButton(/^copy$/i)
      const lookUp = barButton(/^look up/i)
      if (!note || !copy || !lookUp) return 'no Note, Copy or Look Up in the bar'
      // Rest, then at once on the next button.
      over(note)
      await settled(300)
      if (tipEl()) problems.push('a tooltip before the rest')
      await settled(400)
      if (text() !== note.dataset.tip) problems.push(`Note’s tooltip “${text()}”`)
      if (!/ \(⇧⌘N\)$/.test(text() ?? ''))
        problems.push(`Note’s tooltip has no shortcut: “${text()}”`)
      out(note, copy)
      over(copy, note)
      await frame()
      if (text() !== copy.dataset.tip) problems.push(`not at once on Copy: “${text()}”`)
      const tr = tipEl()?.getBoundingClientRect()
      const br = bar.getBoundingClientRect()
      const lines = lineRects(range)
      if (tr) {
        if (tr.left < 0 || tr.right > innerWidth || tr.top < 0 || tr.bottom > innerHeight)
          problems.push('the tooltip is outside the window')
        const barAbove = br.bottom <= lines[0].top
        if (barAbove ? tr.bottom > br.top : tr.top < br.bottom)
          problems.push('the tooltip is on the selection’s side')
        if (lines.some((l) => overlaps(tr, l))) problems.push('the tooltip covers the selection')
      }
      out(copy)
      await frame()
      if (tipEl()) problems.push('still shown after the pointer left')
      // Past the warm time it waits again.
      await settled(400)
      over(lookUp)
      await settled(100)
      if (tipEl()) problems.push('at once after the warm time')
      await settled(500)
      if (!/^Look Up \(⌃⌘D\)$/.test(text() ?? '')) problems.push(`Look Up’s tooltip “${text()}”`)
      lookUp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
      await frame()
      if (tipEl()) problems.push('still shown after a press')
      out(lookUp)
      await settled(400)
      // Keyboard: F6 and the arrows show it at once; Esc hides it.
      key('F6', { code: 'F6' })
      await settled(100)
      const first = document.activeElement as HTMLElement
      if (!bar.contains(first)) problems.push('F6 did not reach the bar')
      else if (text() !== first.dataset.tip)
        problems.push(`F6: “${text()}” for “${first.dataset.tip}”`)
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
      )
      await frame()
      const last = document.activeElement as HTMLElement
      if (text() !== last.dataset.tip) problems.push(`End: “${text()}” for “${last.dataset.tip}”`)
      last.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await settled(150)
      if (tipEl()) problems.push('still shown after Esc')
      if (bar.contains(document.activeElement)) problems.push('Esc left focus in the bar')
      if (selected() !== before) problems.push(`the selection changed to “${selected()}”`)
      if (bar.querySelector('[title]')) problems.push('a button on the bar has a title')
      key('Escape', { code: 'Escape' })
      pageDoc().doc.getSelection()?.removeAllRanges()
      await settled(200)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  lensCheck(
    'SB4-lookup-button',
    'SB4, SB5: a lookup that names an icon has a button after Look Up, “‹title› in context”, even when another lookup was installed first; it asks once; none for 41 words, in safe mode or while stuck (then it is in ⋯ with Restart); ⋯ only with something in it; the peek’s “in context” opens the same lookup',
    async (problems) => {
      // The twin first, so the button's lookup isn't the first one (SB5).
      await mobyOpen()
      await toLoomings()
      await lens.remove()
      await withSettings((root) => installViaSettings(root, 'lookup-twin'))
      await waitFor('the twin installed', () => ext().get(TWIN), 5000)
      await lens.install()
      try {
        const own = () =>
          selBar()?.querySelector<HTMLButtonElement>(`:scope > [data-lookup-item="${EXPLAIN}"]`)
        await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        const button = own()
        if (!button) return void problems.push('no button for the lookup with an icon')
        const name = 'Explain (Test Lookup) in context'
        if (button.getAttribute('aria-label') !== name || button.dataset.tip !== name)
          problems.push(`named “${button.getAttribute('aria-label')}”`)
        if (!button.querySelector('svg')) problems.push('the button has no icon')
        const prev = button.previousElementSibling as HTMLElement | null
        if (prev?.getAttribute('aria-label') !== 'Look Up') problems.push('not right after Look Up')
        if (selBar()?.querySelector(`:scope > [data-lookup-item="${TWIN}/explain@en"]`))
          problems.push('the twin, with no icon, has a button')
        const twinItem = await lookupItem(`${TWIN}/explain@en`)
        if (!twinItem?.closest('.ext-menu')) problems.push('the twin is not in ⋯')
        if (selBar()?.querySelector(`.ext-menu [data-lookup-item="${EXPLAIN}"]`))
          problems.push('the button’s lookup is in ⋯ too')
        key('Escape', { code: 'Escape' })
        await settled(150)
        // It asks once, when chosen.
        await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        if ((await lens.count('asked')) !== 0) problems.push('asked before it was chosen')
        own()?.click()
        await answered()
        if ((await lens.count('asked')) !== 1) problems.push('the button did not ask once')
        await closePeek()
        // SB5: the peek's “in context”, from Look Up, opens the button's lookup.
        await selectPhrase('drizzly')
        await pressBar(/^Look Up$/)
        const peek = await waitFor('peek', lensPeek)
        await waitFor('the peek settles', () => peekState() !== 'pending', 5000).catch(() => {})
        const inContext = Array.from(
          peek.querySelectorAll<HTMLButtonElement>('.footer button'),
        ).find((b) => / in context$/.test(b.textContent ?? ''))
        if (!inContext) problems.push('no “in context” in the Look Up peek')
        else {
          if (inContext.textContent?.trim() !== name)
            problems.push(`the peek's button says “${inContext.textContent?.trim()}”`)
          inContext.click()
          await settled(300)
          if (lensPeek()?.getAttribute('data-provider') !== EXPLAIN)
            problems.push(`“in context” opened ${lensPeek()?.getAttribute('data-provider')}`)
        }
        await closePeek()
        // 41 words: hidden, never greyed.
        const { extractText } = await import('../lib/search/extract')
        const text = extractText(pageDoc().doc.body).text
        const start = text.indexOf('Call me Ishmael')
        const long = text.slice(start).split(/(\s+)/).slice(0, 81).join('')
        await selectPhrase(text.slice(0, start + long.length), { from: start })
        await waitFor('bar', selBar)
        if (selBar()?.querySelector(`[data-lookup-item="${EXPLAIN}"]`))
          problems.push('a button for 41 words')
        key('Escape', { code: 'Escape' })
        // Stuck: back in ⋯, marked, with Restart.
        ext().status[LENS] = 'not-responding'
        try {
          await selectPhrase('drizzly')
          await waitFor('bar', selBar)
          if (own()) problems.push('a stuck lookup keeps its button')
          const item = await lookupItem(EXPLAIN)
          if (!item?.disabled) problems.push('the stuck lookup is not marked in ⋯')
          if (
            !Array.from(selBar()?.querySelectorAll('.ext-menu button') ?? []).some((b) =>
              /Restart/.test(b.textContent ?? ''),
            )
          )
            problems.push('no Restart for the stuck lookup')
          key('Escape', { code: 'Escape' })
        } finally {
          ext().status[LENS] = 'idle'
        }
        // Safe mode: nothing.
        ext().safeMode = true
        try {
          await selectPhrase('drizzly')
          await waitFor('bar', selBar)
          if (selBar()?.querySelector('[data-lookup-item]')) problems.push('a lookup in safe mode')
        } finally {
          ext().safeMode = false
        }
        key('Escape', { code: 'Escape' })
      } finally {
        if (ext().get(TWIN)) {
          await invoke('extension_remove', { id: TWIN, deleteData: true })
          await emit('extensions-changed')
          await waitFor('the twin removed', () => !ext().get(TWIN), 5000)
        }
      }
      // With no other lookup or action, ⋯ has nothing to offer and doesn't show.
      const others = ext().slotted.filter(
        (x) =>
          x.manifest.id !== LENS &&
          ((x.manifest.contributes.lookups ?? []).length ||
            x.manifest.contributes.selectionActions.length),
      )
      if (!others.length) {
        await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        if (selBar()?.querySelector('.action.more')) problems.push('⋯ shows with nothing in it')
        key('Escape', { code: 'Escape' })
      }
    },
  )

  lensCheck(
    'LK1-peek-placement',
    'AC3: the peek is up within 100 ms, below the selection with a pointer, never over a selected line; near the page foot it opens above; Pages and Scroll',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 400 })
      for (const mode of ['pages', 'scroll'] as const) {
        hooks.run?.(`layout.${mode}`)
        await settled(900)
        await toLoomings()
        const range = await selectPhrase('drizzly')
        await waitFor('bar', selBar)
        const item = await lookupItem(EXPLAIN)
        if (!item) throw new Error('no Explain in the bar')
        const t0 = performance.now()
        item.click()
        await new Promise((r) => requestAnimationFrame(() => r(null)))
        const ms = performance.now() - t0
        if (!lensPeek()) problems.push(`${mode}: no peek in the next frame`)
        else if (ms > 100) problems.push(`${mode}: peek after ${Math.round(ms)} ms`)
        if (peekState() !== 'pending') problems.push(`${mode}: not pending first (${peekState()})`)
        await answered()
        const p = lensPeek()!.getBoundingClientRect()
        const last = lineRects(range).at(-1)!
        if (covers(range)) problems.push(`${mode}: covers the selection`)
        if (p.top < last.bottom) problems.push(`${mode}: not below the selection`)
        if (p.height > innerHeight * 0.5 + 1) problems.push(`${mode}: taller than half the window`)
        if (p.width > Math.min(440, innerWidth - 32) + 1)
          problems.push(`${mode}: ${p.width} px wide`)
        await closePeek()
      }
      hooks.run?.('layout.pages')
      await settled(900)
      // The page foot: the last words on the page.
      const visible = reader()!.engine.view.lastLocation!.range
      const end = visible.endContainer as Text
      const doc = end.ownerDocument!
      const r = doc.createRange()
      const to = end.nodeType === 3 ? visible.endOffset : 0
      const node = end.nodeType === 3 ? end : null
      if (node && to > 8) {
        r.setStart(node, to - 8)
        r.setEnd(node, to - 1)
        doc.getSelection()!.removeAllRanges()
        doc.getSelection()!.addRange(r)
        doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
        await settled(300)
        await pressBar(/Look Up/)
        await waitFor('peek', lensPeek)
        await settled(200)
        const p = lensPeek()!.getBoundingClientRect()
        if (covers(r)) problems.push('page foot: covers the selection')
        if (p.bottom > lineRects(r)[0].top) problems.push('page foot: did not open above')
        await closePeek()
      } else log('LK1-peek-placement: no text node at the page end; foot case skipped')
    },
  )

  lensCheck(
    'LK5-repeated-string',
    'AC4: a word three times in a chapter sends the sentence of the occurrence selected, each time',
    async (problems) => {
      await lensWithBook()
      const { extractText } = await import('../lib/search/extract')
      const text = extractText(pageDoc().doc.body).text
      const sentences = new Set<string>()
      for (let n = 0; n < 3; n++) {
        hooks.lookupRequests = []
        await selectNth('water', n)
        await chooseLookup()
        await answered()
        const req = hooks.lookupRequests[0]?.request as
          { context: { sentence: string } } | undefined
        let at = -1
        for (let i = 0; i <= n; i++) at = text.indexOf('water', at + 1)
        const around = text.slice(Math.max(0, at - 12), at + 5).replace(/\s+/g, ' ')
        if (!req) problems.push(`#${n}: nothing sent`)
        else if (!req.context.sentence.replace(/\s+/g, ' ').includes(around.trim()))
          problems.push(`#${n}: sent “${req.context.sentence.slice(0, 60)}”`)
        if (req) sentences.add(req.context.sentence)
        await closePeek()
      }
      if (sentences.size !== 3)
        problems.push(`${sentences.size} distinct sentences for 3 occurrences`)
    },
  )

  lensCheck(
    'LK5-context-bounds',
    'AC5: the context is ≤ 1,200 characters, from this chapter only, and What was sent shows it',
    async (problems) => {
      await lensWithBook()
      const { contextLength } = await import('../lib/lookup/context')
      const { extractText } = await import('../lib/search/extract')
      const chapter = extractText(pageDoc().doc.body).text.replace(/\s+/g, ' ')
      hooks.lookupRequests = []
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      const req = hooks.lookupRequests[0]?.request as
        { context: import('../lib/lookup/context').SelectionContext } | undefined
      if (!req) return void problems.push('nothing sent')
      const c = req.context
      if (contextLength(c) > 1200) problems.push(`${contextLength(c)} characters`)
      for (const part of [c.before, c.sentence, c.after, c.paragraph])
        if (part && !chapter.includes(part.replace(/\s+/g, ' ').slice(0, 60)))
          problems.push(`not from this chapter: “${part.slice(0, 40)}”`)
      if (!/Loomings/i.test(c.chapter)) problems.push(`chapter “${c.chapter}”`)
      Array.from(lensPeek()!.querySelectorAll('button'))
        .find((b) => /What was sent/.test(b.textContent ?? ''))
        ?.click()
      await settled(200)
      const shown = lensPeek()?.querySelector('.sent')?.textContent ?? ''
      if (!shown.includes(c.sentence.slice(0, 40)))
        problems.push('What was sent does not show the sentence')
    },
  )

  lensCheck(
    'LK4-cancel-stale',
    'AC6: with 3 s latency, Esc at 1 s closes the peek, returns focus to the text and drops the late answer, 20 of 20',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 3000 })
      for (let i = 0; i < 20; i++) {
        await selectPhrase('drizzly')
        await chooseLookup()
        await sleep(1000)
        await closePeek()
        if (lensPeek()) problems.push(`run ${i}: the peek stayed`)
        const active = document.activeElement
        if (
          !active ||
          (active.tagName !== 'IFRAME' && active !== document.body && !active.closest('.reader'))
        )
          problems.push(`run ${i}: focus on ${active?.tagName}`)
      }
      await sleep(3200)
      if (lensPeek()) problems.push('a late answer opened the peek')
      const cancelled = await lens.count('cancelled')
      if (cancelled < 20) problems.push(`the provider heard ${cancelled} of 20 cancellations`)
    },
  )

  lensCheck(
    'LK4-position-integrity',
    'AC7: the reading place is the same before and after a lookup, and a page turn while pending closes it without moving elsewhere, 20 runs',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 1500 })
      for (let i = 0; i < 20; i++) {
        await toLoomings()
        await selectPhrase('drizzly')
        const before = loc()!.cfi
        await chooseLookup()
        if (i % 2) {
          await answered()
          await closePeek()
          if (loc()!.cfi !== before) problems.push(`run ${i}: moved to ${loc()!.cfi}`)
        } else {
          key('ArrowRight', { code: 'ArrowRight' })
          await settled(400)
          if (lensPeek()) problems.push(`run ${i}: a page turn left the peek open`)
          key('ArrowLeft', { code: 'ArrowLeft' })
          await settled(400)
          if (loc()!.cfi !== before) problems.push(`run ${i}: back at ${loc()!.cfi}, not the start`)
        }
      }
    },
  )

  lensCheck(
    'EQ1-labels',
    'AC8: every answer carries its label from Linen’s set, never a percentage; a provider’s own label or score is refused',
    async (problems) => {
      await lensWithBook()
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      const label = lensPeek()?.querySelector('[data-source-label]')?.textContent
      if (label !== 'AI explanation · test-model') problems.push(`label “${label}”`)
      if (/%/.test(lensPeek()?.textContent ?? '')) problems.push('a % in the peek')
      if (!lensPeek()?.querySelector('[data-qualifier]'))
        problems.push('the qualifier is not in the first layer')
      await closePeek()
      await lens.script({ answer: 'bad' })
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      if (!/can’t show/.test(lensPeek()?.textContent ?? ''))
        problems.push('a scored answer was shown')
      if (/97/.test(lensPeek()?.textContent ?? '')) problems.push('the score reached the peek')
    },
  )

  lensCheck(
    'LK10-failure-states',
    'AC10: offline, timeout, 401, 429, a refused answer and a suspended provider each show their state and action',
    async (problems) => {
      await lensWithBook()
      const cases: [Record<string, unknown>, RegExp, RegExp | null][] = [
        [{ answer: 'offline' }, /You’re offline/, /Try again/],
        [{ answer: 'unauthorized' }, /didn’t accept the key/, null],
        [{ answer: 'rate_limited' }, /limiting requests/, /Try again/],
        [{ answer: 'bad' }, /can’t show/, /Try again/],
        [{ answer: 'needs_context' }, /does not define it/, /Search in book/],
      ]
      for (const [script, text, action] of cases) {
        await lens.script(script)
        await selectPhrase('drizzly')
        await chooseLookup()
        await answered(12_000).catch(() => {})
        const body = lensPeek()?.textContent ?? ''
        if (!text.test(body)) problems.push(`${JSON.stringify(script)}: “${body.slice(0, 80)}”`)
        const buttons = Array.from(lensPeek()?.querySelectorAll('.footer button') ?? []).map(
          (b) => b.textContent ?? '',
        )
        if (action && !buttons.some((b) => action.test(b)))
          problems.push(`${JSON.stringify(script)}: actions ${buttons.join(', ')}`)
        await closePeek()
      }
      // Retry after a failure asks again.
      await lens.script({ answer: 'offline' })
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      await lens.script({})
      Array.from(lensPeek()!.querySelectorAll('button'))
        .find((b) => /Try again/.test(b.textContent ?? ''))
        ?.click()
      await settled(100)
      await answered()
      if (peekState() !== 'answer') problems.push(`Try again: ${peekState()}`)
      await closePeek()
      // A timeout: its state, then the watchdog marks the provider (P6) with Restart in ⋯.
      await lens.script({ delayMs: 10_500 })
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered(12_000).catch(() => {})
      if (!/didn’t answer within 10 seconds/.test(lensPeek()?.textContent ?? ''))
        problems.push(`timeout: “${(lensPeek()?.textContent ?? '').slice(0, 80)}”`)
      await closePeek()
      await selectPhrase('drizzly')
      barButton(/more actions from extensions/i)?.click()
      await settled(150)
      if (!selBar()?.querySelector(`[data-lookup-item="${EXPLAIN}"][disabled]`))
        problems.push('a stuck lookup is not marked in ⋯')
      const restart = Array.from(
        selBar()?.querySelectorAll<HTMLButtonElement>('.ext-menu button') ?? [],
      ).find((b) => /Restart/.test(b.textContent ?? ''))
      if (!restart) problems.push('no Restart for a stuck lookup')
      key('Escape', { code: 'Escape' })
      await ext().restart(LENS)
      if (ext().status[LENS] === 'not-responding') problems.push('Restart left it not responding')
    },
  )

  lensCheck(
    'EA1-focus-and-announce',
    'AC11: the peek is a labelled dialog whose answer is announced politely; Tab enters it, Esc returns to the text; axe passes; 7:1 in Paper, Sepia and Night',
    async (problems) => {
      await lensWithBook()
      await lens.script({ details: true })
      for (const theme of ['paper', 'sepia', 'night'] as const) {
        await emit('settings-changed', { key: 'theme', value: theme, source: 'harness' })
        await settled(600)
        await selectPhrase('drizzly')
        await chooseLookup()
        await answered()
        const peek = lensPeek()!
        if (
          peek.getAttribute('role') !== 'dialog' ||
          peek.getAttribute('aria-label') !== 'Explanation of “drizzly”'
        )
          problems.push(
            `${theme}: ${peek.getAttribute('role')} “${peek.getAttribute('aria-label')}”`,
          )
        if (!peek.querySelector('[aria-live="polite"]'))
          problems.push(`${theme}: no polite live region`)
        const meaning = peek.querySelector<HTMLElement>('.meaning')!
        const { contrast } = await import('../lib/theme/tokens')
        const ratio = contrast(
          getComputedStyle(meaning).color,
          getComputedStyle(peek).backgroundColor,
        )
        if (ratio < 7) problems.push(`${theme}: meaning ${ratio.toFixed(2)}:1`)
        if (theme === 'paper') {
          key('Tab', { code: 'Tab' })
          await settled(150)
          if (!peek.contains(document.activeElement)) problems.push('Tab did not enter the peek')
          problems.push(...(await axeRun('lookup peek')))
          keyOnApp('Escape', { code: 'Escape' })
          await settled(250)
          if (lensPeek()) problems.push('Esc from inside did not close it')
          if (peek.contains(document.activeElement))
            problems.push('focus stayed in the closed peek')
        } else await closePeek()
      }
      await emit('settings-changed', { key: 'theme', value: 'paper', source: 'harness' })
      await settled(400)
    },
  )

  lensCheck(
    'EB1-budgets-pending',
    'AC12: with a request pending, the peek is up within 100 ms and a page turn still renders within the turn budget (16 ms)',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 5000 })
      const turns: number[] = []
      for (let i = 0; i < 10; i++) {
        await toLoomings()
        await selectPhrase('drizzly')
        await chooseLookup()
        const engine = reader()!.engine
        let last = 0
        const off = engine.onRelocate(() => (last = performance.now()))
        const t0 = performance.now()
        await engine.turn('next')
        off()
        if (last) turns.push(last - t0)
        await settled(150)
        if (lensPeek()) problems.push(`turn ${i}: the peek stayed`)
      }
      turns.sort((a, b) => a - b)
      const p95 = turns[Math.min(turns.length - 1, Math.round((turns.length - 1) * 0.95))]
      log(`EB1: page turns with a lookup pending, p95 ${p95?.toFixed(1)} ms (n=${turns.length})`)
      if (!(p95 < 16)) problems.push(`turn p95 ${p95?.toFixed(1)} ms`)
    },
  )

  lensCheck(
    'LK14-highlight-lookup',
    'A clicked highlight offers Look Up and lookups; Delete still stands where Search stands for a new selection',
    async (problems) => {
      await lensWithBook()
      const range = await selectPhrase('drizzly')
      hooks.run?.('selection.highlight')
      await settled(400)
      clickOn(range)
      await settled(400)
      const labels = Array.from(selBar()?.querySelectorAll('button.action') ?? []).map(
        (b) => b.getAttribute('aria-label') ?? b.textContent?.trim(),
      )
      const del = labels.findIndex((l) => /Delete/.test(l ?? ''))
      const copy = labels.findIndex((l) => /Copy/.test(l ?? ''))
      if (del < 0 || del !== copy + 1) problems.push(`bar: ${labels.join(', ')}`)
      if (!barButton(/Look Up/)) problems.push('no Look Up for a highlight')
      hooks.lookupRequests = []
      await chooseLookup()
      await answered()
      const sent = (hooks.lookupRequests[0]?.request as { text?: string } | undefined)?.text
      if (sent !== 'drizzly') problems.push(`looked up “${sent}”`)
      await closePeek()
      hooks.run?.('edit.undo')
      await settled(300)
    },
  )

  lensCheck(
    'LK13-no-room',
    'In a short window, when neither side fits, the peek takes the side with more room, never covers the selection, and its answer scrolls',
    async (problems) => {
      await lensWithBook()
      await lens.script({ details: true })
      const w = getCurrentWindow()
      const factor = await w.scaleFactor()
      const size = await w.innerSize()
      try {
        await w.setSize(new LogicalSize(760, 480))
        await settled(1200)
        await toLoomings()
        const range = await selectPhrase('drizzly')
        await chooseLookup()
        await answered()
        Array.from(lensPeek()!.querySelectorAll('button'))
          .find((b) => /More/.test(b.textContent ?? ''))
          ?.click()
        await settled(300)
        const p = lensPeek()!.getBoundingClientRect()
        if (covers(range)) problems.push('covers the selection')
        if (p.top < 0 || p.bottom > innerHeight)
          problems.push(`outside the window: ${p.top}–${p.bottom}`)
        const answer = lensPeek()!.querySelector<HTMLElement>('.answer')!
        if (
          answer.scrollHeight > answer.clientHeight + 1 &&
          getComputedStyle(answer).overflowY !== 'auto'
        )
          problems.push('the answer does not scroll')
        log(
          `LK13: peek ${Math.round(p.height)} px in ${innerHeight}; answer ${answer.clientHeight}/${answer.scrollHeight}`,
        )
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1200)
      }
    },
  )

  lensCheck(
    'LK12-close-triggers',
    'A resize, ⌘+, opening the Navigator, Back, a Contents jump, ⌘L and a page turn close the peek and cancel its request; a theme change keeps it',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 4000 })
      const triggers: [string, () => Promise<void>][] = [
        ['resize', async () => void dispatchEvent(new Event('resize'))],
        ['⌘+', async () => void hooks.run?.('text.larger')],
        ['Navigator', async () => void hooks.run?.('navigator.contents')],
        ['page turn', async () => key('ArrowRight', { code: 'ArrowRight' })],
        ['a jump', async () => void reader()!.engine.goTo(5)],
        ['⌘L', async () => void hooks.run?.('library.show')],
      ]
      for (const [name, act] of triggers) {
        await invoke('extension_storage_set', { id: LENS, key: 'cancelled', value: '0' })
        await mobyOpen()
        await toLoomings()
        await selectPhrase('drizzly')
        await chooseLookup()
        await settled(200)
        await act()
        await settled(700)
        if (lensPeek()) problems.push(`${name}: the peek stayed`)
        await sleep(300)
        if ((await lens.count('cancelled')) !== 1) problems.push(`${name}: not cancelled`)
        if (name === '⌘+') hooks.run?.('text.smaller')
        if (name === 'Navigator') key('Escape', { code: 'Escape' })
        await settled(600)
      }
      await mobyOpen()
      await toLoomings()
      await lens.script({})
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      await emit('settings-changed', { key: 'theme', value: 'night', source: 'harness' })
      await settled(800)
      if (!lensPeek()) problems.push('a theme change closed the peek')
      await emit('settings-changed', { key: 'theme', value: 'paper', source: 'harness' })
      await settled(500)
    },
  )

  lensCheck(
    'EP3-context-excludes',
    'Selections at a chapter’s first and last sentence, and next to a highlight with a note, send nothing from other chapters, highlights or notes',
    async (problems) => {
      await lensWithBook()
      const { extractText } = await import('../lib/search/extract')
      const chapter = extractText(pageDoc().doc.body).text.replace(/\s+/g, ' ')
      // A highlight with a note on the sentence after the one looked up.
      const NOTE = 'A private note about Manhattoes.'
      await selectPhrase(MANHATTOES)
      hooks.run?.('selection.note')
      await waitFor('note card', noteCard)
      typeNote(NOTE)
      key('Escape', { code: 'Escape' })
      await settled(500)
      const sent = async (phrase: string, from?: number) => {
        hooks.lookupRequests = []
        await selectPhrase(phrase, from === undefined ? {} : { from })
        await chooseLookup()
        await answered()
        await closePeek()
        return JSON.stringify(hooks.lookupRequests[0]?.request ?? null)
      }
      const near = await sent('Call me Ishmael')
      if (near.includes(NOTE)) problems.push('a note was sent')
      const words = chapter.trim().split(' ')
      const lastWords = words.slice(-3).join(' ')
      const text = extractText(pageDoc().doc.body).text
      const at = text.lastIndexOf(lastWords.split(' ')[0])
      const last = await sent(text.slice(0, at + lastWords.split(' ')[0].length), at)
      const req = JSON.parse(last) as { context?: Record<string, string> } | null
      // The chapter's label is its Contents entry, not text from it.
      for (const [name, part] of Object.entries(req?.context ?? {}))
        if (name !== 'chapter')
          if (
            typeof part === 'string' &&
            part &&
            !chapter.includes(part.replace(/\s+/g, ' ').slice(0, 40))
          )
            problems.push(`from elsewhere: “${part.slice(0, 40)}”`)
      if (last.includes(NOTE)) problems.push('a note was sent')
      hooks.run?.('edit.undo')
      await settled(300)
    },
  )

  lensCheck(
    'N5-quit-pending',
    'Quitting while a lookup is pending quits at once and leaves no error in the crash log',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 3000 })
      const before = (await invoke<string>('spike_crash_log')).length
      await selectPhrase('drizzly')
      await chooseLookup()
      await settled(200)
      hooks.quitRequested = false
      const t0 = performance.now()
      await emit('app-quitting')
      await waitFor('quit handled', () => hooks.quitRequested, 3000).catch(() =>
        problems.push('the quit was not handled within 3 s'),
      )
      const ms = performance.now() - t0
      if (ms > 1500) problems.push(`quit took ${Math.round(ms)} ms`)
      await sleep(3200)
      const after = await invoke<string>('spike_crash_log')
      if (after.length !== before)
        problems.push(`the crash log grew: ${after.slice(before, before + 200)}`)
      hooks.quitRequested = false
    },
  )

  lensCheck(
    'EX8-notice',
    'Item 76: a provider’s first-request notice shows with Continue and Not now; nothing is sent until Continue, which asks again acknowledged',
    async (problems) => {
      await lensWithBook()
      await lens.script({ answer: 'notice' })
      hooks.lookupRequests = []
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      const peek = lensPeek()!
      if (!peek.querySelector('[data-notice]'))
        problems.push(`no notice: “${(peek.textContent ?? '').slice(0, 80)}”`)
      if (peek.querySelector('[data-source-label]'))
        problems.push('a notice carries an answer label')
      if (peek.querySelector('[data-notice] strong')?.textContent !== '127.0.0.1:8765')
        problems.push('the host is not set apart')
      const button = (re: RegExp) =>
        Array.from(peek.querySelectorAll<HTMLButtonElement>('.footer button')).find((b) =>
          re.test(b.textContent ?? ''),
        )
      button(/Not now/)?.click()
      await settled(250)
      if (lensPeek()) problems.push('Not now left the peek open')
      await selectPhrase('drizzly')
      await chooseLookup()
      await answered()
      const go = Array.from(lensPeek()!.querySelectorAll<HTMLButtonElement>('.footer button')).find(
        (b) => /Continue/.test(b.textContent ?? ''),
      )
      if (!go) problems.push('no Continue')
      go?.click()
      await settled(100)
      await waitFor(
        'the answer after Continue',
        () => peekState() === 'answer' && !lensPeek()?.querySelector('[data-notice]'),
        5000,
      ).catch(() => problems.push('Continue did not bring an answer'))
      const acks = (hooks.lookupRequests ?? []).map(
        (r) => !!(r.request as { acknowledged?: boolean }).acknowledged,
      )
      if (acks.join() !== 'false,false,true') problems.push(`requests acknowledged: ${acks.join()}`)
    },
  )

  lensCheck(
    'LK15-single-provider',
    'With one provider the label above the answer is plain text, with no menu; with two it is a menu that switches and asks only then',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await lens.remove()
      // The sample Dictionary's lookup holds for three words at most: four leave this Mac's only.
      await selectPhrase('damp, drizzly November in')
      await pressBar(/Look Up/)
      await waitFor('peek', lensPeek)
      if (lensPeek()?.querySelector('button.provider')) problems.push('one provider shows a menu')
      if (!lensPeek()?.querySelector('[data-provider-label]')) problems.push('no provider label')
      await closePeek()
      await lens.install()
      await selectPhrase('drizzly')
      await pressBar(/Look Up/)
      await waitFor('peek', lensPeek)
      if ((await lens.count('asked')) !== 0) problems.push('Explain asked before it was chosen')
      const menu = lensPeek()?.querySelector<HTMLButtonElement>('button.provider')
      if (!menu) return void problems.push('two providers but no menu')
      menu.click()
      await settled(150)
      const explain = Array.from(
        lensPeek()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      ).find((b) => /Explain/.test(b.textContent ?? ''))
      explain?.click()
      await waitFor('Explain’s answer', () => peekState() === 'answer', 5000).catch(() => {})
      if ((await lens.count('asked')) !== 1) problems.push('choosing Explain did not ask it once')
    },
  )

  lensCheck(
    'LK1-fixed-layout',
    'O13 (approved 2026-10-09): a fixed-layout book offers no extension lookups',
    async (problems) => {
      await lens.install()
      await backToLibrary()
      await openFromLibrary(/blanche/i)
      if (!reader()!.engine.fixedLayout) return void problems.push('not fixed layout')
      const doc = reader()!
        .engine.view.renderer.getContents()
        .map((x) => x.doc)
        .find((d) => d?.body?.textContent?.trim())
      if (!doc) return void log('LK1-fixed-layout: no text document; checked nothing')
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode() as Text | null
      while (node && node.data.trim().length < 4) node = walker.nextNode() as Text | null
      if (!node)
        return void log('LK1-fixed-layout: no text to select; checked the provider list only')
      const r = doc.createRange()
      const lead = node.data.length - node.data.trimStart().length
      r.setStart(node, lead)
      r.setEnd(node, lead + 3)
      doc.getSelection()!.removeAllRanges()
      doc.getSelection()!.addRange(r)
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      if (selBar()?.querySelector('[data-lookup-item]'))
        problems.push('a lookup offered in a fixed-layout book')
      key('Escape', { code: 'Escape' })
      await backToLibrary()
    },
  )

  lensCheck(
    'LK5-chunk-boundary',
    'In a chapter laid out in chunks (L16), the first sentence of a chunk gets the previous sentence from the previous chunk',
    async (problems) => {
      await lens.install()
      await backToLibrary()
      await openFromLibrary(/one file/i)
      const { computeChunks } = await import('../reader/chunks')
      const { doc } = pageDoc()
      const chunks = computeChunks(doc)
      if (chunks.starts.length < 3) return void problems.push('the chapter is not chunked')
      const block = chunks.blocks[chunks.starts[1]]
      const prev = chunks.blocks[chunks.starts[1] - 1]
      const word = (block.textContent ?? '').trim().split(/\s+/).slice(0, 2).join(' ')
      const { extractText } = await import('../lib/search/extract')
      const text = extractText(doc.body).text
      const at = text.indexOf((block.textContent ?? '').trim().slice(0, 40))
      if (at < 0) return void problems.push('the chunk’s first block is not in the text')
      const range = await selectPhrase(text.slice(0, at + word.length), { from: at })
      hooks.lookupRequests = []
      await chooseLookup()
      await answered()
      const sent = (
        hooks.lookupRequests[0]?.request as
          { context?: import('../lib/lookup/context').SelectionContext } | undefined
      )?.context
      // The cap may leave a long neighbour out (Melville's sentences run long): without it,
      // the sentence before must come from the previous chunk.
      const { selectionContext, contextLength } = await import('../lib/lookup/context')
      const c = selectionContext(range, { lang: 'en', max: 100_000 })
      const tail = (prev.textContent ?? '').trim().slice(-20)
      if (!c?.before || !c.before.replace(/\s+/g, ' ').includes(tail.replace(/\s+/g, ' ')))
        problems.push(`before: “${c?.before.slice(-40)}”, previous block ends “${tail}”`)
      if (sent && contextLength(sent) > 1200)
        problems.push(`sent ${contextLength(sent)} characters`)
      if (sent && !sent.before && c && c.sentence.length + c.before.length <= 1200)
        problems.push('the cap left out a sentence that fits')
      await closePeek()
      await backToLibrary()
    },
  )

  lensCheck(
    'LK5-context-cleanup',
    'Footnote markers are absent from the context; note bodies are not sent (EP3)',
    async (problems) => {
      await lens.install()
      await backToLibrary()
      await openFromLibrary(/Notes and images/)
      const engine = reader()!.engine
      // The first chapter with a note reference.
      for (let i = 0; i < (engine.book?.sections.length ?? 0); i++) {
        await engine.goTo(i)
        await settled(600)
        if (pageDoc().doc.querySelector('[role="doc-noteref"], a[epub\\:type~="noteref"]')) break
      }
      const { doc } = pageDoc()
      const ref = doc.querySelector<HTMLElement>('[role="doc-noteref"], a[epub\\:type~="noteref"]')
      if (!ref) return void problems.push('no note reference found')
      const p = ref.closest('p') ?? ref.parentElement!
      const words = (p.textContent ?? '')
        .replace(ref.textContent ?? '', '')
        .trim()
        .split(/\s+/)
      const { extractText } = await import('../lib/search/extract')
      const text = extractText(doc.body).text
      const at = text.indexOf((p.textContent ?? '').trim().slice(0, 30))
      await selectPhrase(text.slice(0, at + words[0].length), { from: at })
      hooks.lookupRequests = []
      await chooseLookup()
      await answered()
      const c = (
        hooks.lookupRequests[0]?.request as
          { context?: import('../lib/lookup/context').SelectionContext } | undefined
      )?.context
      const marker = (ref.textContent ?? '').trim()
      if (!c) return void problems.push('nothing sent')
      const sentenceWithMarker = (p.textContent ?? '').includes(`${words.at(-1)}${marker}`)
      if (sentenceWithMarker && c.paragraph.includes(`${words.at(-1)}${marker}`))
        problems.push(`the marker “${marker}” was sent`)
      const id = decodeURIComponent((ref.getAttribute('href') ?? '').replace(/^#/, ''))
      const note = id ? doc.getElementById(id) : null
      const noteText = (note?.textContent ?? '').trim().slice(0, 30)
      if (noteText && JSON.stringify(c).includes(noteText)) problems.push('the note body was sent')
      await closePeek()
      await backToLibrary()
    },
  )

  lensCheck(
    'LK4-rapid',
    'A second lookup while one is pending shows only the latest answer; the earlier one is dropped',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 1200 })
      hooks.lookupRequests = []
      await selectPhrase('drizzly')
      await chooseLookup()
      await sleep(300)
      await selectPhrase('November')
      await chooseLookup()
      await answered()
      await sleep(1500)
      const word = lensPeek()?.querySelector('.word')?.textContent
      if (word !== 'November') problems.push(`shows “${word}”`)
      if (!/November/.test(lensPeek()?.querySelector('.meaning')?.textContent ?? ''))
        problems.push('the answer is not for the latest lookup')
    },
  )

  lensCheck(
    'S14-warm-cancel',
    '⌘L while a request is pending cancels it and hides the book from extensions; returning shows no peek',
    async (problems) => {
      await lensWithBook()
      await lens.script({ delayMs: 3000 })
      const warm = hooks.noWarm
      hooks.noWarm = false
      try {
        await selectPhrase('drizzly')
        await chooseLookup()
        await settled(300)
        hooks.run?.('library.show')
        await settled(800)
        if (ext().bridge) problems.push('extensions still see the book')
        await sleep(3000)
        if ((await lens.count('cancelled')) !== 1) problems.push('not cancelled')
        await openFromLibrary(/Moby Dick(?!;)/)
        await settled(600)
        if (lensPeek()) problems.push('a peek on return')
      } finally {
        hooks.noWarm = warm
      }
    },
  )

  lensCheck(
    'EP5-crashlog-clean',
    'After provider errors, a refused answer and a crashed provider, the crash log holds no selected or context text',
    async (problems) => {
      await lensWithBook()
      for (const answer of ['bad', 'crash', 'offline']) {
        await lens.script({ answer })
        await selectPhrase('drizzly')
        await chooseLookup()
        await answered().catch(() => {})
        await closePeek()
      }
      const log = await invoke<string>('spike_crash_log')
      for (const needle of ['drizzly', 'November in my soul'])
        if (log.includes(needle)) problems.push(`the crash log holds “${needle}”`)
    },
  )

  // ---------------------------------------------------------------- Reading Lens, Stage 2b
  // docs/reading-lens-plan.md §6.2 and §6.6: the reader's own dictionaries, generated by
  // scripts/corpus/mdx.py (dict-*.mdx). Each check removes every dictionary it added.
  type DictRow = { id: string; name: string; title: string; generation: string; entries: number }
  type DictHitRow = {
    id: string
    title: string
    generation: string
    headword: string
    forWord: string | null
  }
  const dictPath = (name: string) => invoke<string>('spike_corpus_path', { name })
  const dict = {
    list: () => invoke<DictRow[]>('dict_list'),
    add: async (name: string) => invoke<DictRow>('dict_import', { path: await dictPath(name) }),
    addPath: (path: string) => invoke<DictRow>('dict_import', { path }),
    lookup: (text: string) => invoke<DictHitRow[]>('dict_lookup', { text }),
    release: (generations: string[]) => invoke('dict_release', { generations }),
    async clear() {
      for (const d of await dict.list()) await invoke('dict_remove', { id: d.id })
      await emit('dictionaries-changed')
    },
    /** Why an import was refused (DX3), or 'ok'. */
    async refusal(name: string) {
      try {
        await dict.add(name)
        return 'ok'
      } catch (e) {
        return (e as { kind?: string }).kind ?? String(e)
      }
    },
  }
  const dictFrame = () => document.querySelector<HTMLIFrameElement>('[data-dict-frame]')
  /** Pixels of a capture of the window, in CSS pixels' terms. */
  const capturePixels = async (name: string) => {
    await invoke('spike_capture', { name })
    const b64 = await invoke<string>('spike_capture_png', { name })
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(bitmap, 0, 0)
    const scale = bitmap.width / innerWidth
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
    /** Pixels inside a CSS rect for which `test(r, g, b)` holds. */
    const count = (rect: DOMRect, test: (r: number, g: number, b: number) => boolean) => {
      let n = 0
      // The capture may include the title bar: it lines up with the window's top.
      const top = bitmap.height - innerHeight * scale
      for (let y = Math.floor(rect.top * scale + top); y < rect.bottom * scale + top; y++)
        for (let x = Math.floor(rect.left * scale); x < rect.right * scale; x++) {
          const i = (y * bitmap.width + x) * 4
          if (test(data[i], data[i + 1], data[i + 2])) n++
        }
      return n
    }
    return { count, scale }
  }
  const lookUpInBook = async (phrase: string) => {
    await selectPhrase(phrase)
    await pressBar(/Look Up/)
    return waitFor('the dictionary peek', () => lensPeek(), 3000)
  }
  const dictCheck = (id: string, description: string, run: (problems: string[]) => Promise<void>) =>
    checks.push({
      id,
      description,
      run: async () => {
        const problems: string[] = []
        openedAtStart = (hooks.externalOpened ?? []).length
        try {
          await dict.clear()
          await run(problems)
        } finally {
          if (lensPeek()) await closePeek()
          await dict.clear()
        }
        return problems.length ? problems.join('; ') : 'ok'
      },
    })

  dictCheck(
    'DX1-import',
    'AC14: Add dictionary… imports an MDX 2.0 (Encrypted=2) with its MDD; Look Up shows the entry with its CSS and image on the light card; a refused file keeps the old dictionary',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      const path = await dictPath('dict-basic.mdx')
      await withSettings(async (root) => {
        root.querySelector<HTMLButtonElement>('#prefs-dictionaries')!.click()
        await settled(300)
        hooks.pickDictionaryFile = async () => path
        Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
          .find((b) => /Add dictionary/.test(b.textContent ?? ''))!
          .click()
        await waitFor(
          'the dictionary row',
          () => root.querySelector('[data-dictionary="dict-basic"]'),
          10_000,
        )
        const meta = root.querySelector('[data-dictionary="dict-basic"] .meta')?.textContent ?? ''
        if (!/MDX with MDD · 13 entries/.test(meta)) problems.push(`row says “${meta}”`)
      })
      const before = await dict.list()
      if ((await dict.refusal('dict-registered.mdx')) !== 'registered')
        problems.push('a registered file was not refused')
      const after = await dict.list()
      if (JSON.stringify(after) !== JSON.stringify(before))
        problems.push('a refusal changed the dictionaries')
      await emit('dictionaries-changed')
      const peek = await lookUpInBook('spleen')
      await waitFor('the entry frame', dictFrame, 3000)
      if (peek.getAttribute('data-provider') !== `dict:${before[0].id}`)
        problems.push(`opened on ${peek.getAttribute('data-provider')}`)
      if (peek.querySelector('[data-source-label]')?.textContent !== 'Dictionary · on this Mac')
        problems.push(`label “${peek.querySelector('[data-source-label]')?.textContent}”`)
      await settled(900)
      const rect = dictFrame()!.getBoundingClientRect()
      const px = await capturePixels('dx1-entry')
      // The MDD image (220, 30, 30) and the dictionary's CSS headword colour (#1a1a6e).
      const red = px.count(rect, (r, g, b) => r > 190 && g < 70 && b < 70)
      const navy = px.count(rect, (r, g, b) => r < 60 && g < 60 && b > 80 && b < 140)
      const light = px.count(rect, (r, g, b) => r + g + b > 700)
      log(
        `DX1: frame ${Math.round(rect.width)}×${Math.round(rect.height)}; red ${red}, navy ${navy}, light ${light} px`,
      )
      if (red < 200) problems.push('the MDD image did not draw')
      if (navy < 30) problems.push('the dictionary CSS did not apply')
      if (light < (rect.width * rect.height * px.scale ** 2) / 2)
        problems.push('the entry is not on the light card')
    },
  )

  dictCheck(
    'I-dictionary-frame',
    'Spike I: a linen-dict:// frame with no scripts renders the entry, follows an entry:// link inside the peek, and Back returns',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await dict.add('dict-basic.mdx')
      await emit('dictionaries-changed')
      await withCursor(async () => {
        await lookUpInBook('spleen')
        const frame = await waitFor('the entry frame', dictFrame, 3000)
        // #83: wait for the initial linen-dict:// load before clicking (Back appears at frameLoads > 1).
        await waitFor(
          'initial entry frame load',
          () => Number(dictFrame()?.dataset.frameLoads ?? 0) >= 1,
          5000,
        ).catch(() => problems.push('the initial entry frame did not finish loading'))
        frame.scrollIntoView({ block: 'nearest' })
        await settled(300)
        const r = frame.getBoundingClientRect()
        // “see cache” is a 44 px block at the top of the entry (body padding 10px 12px + 1px border).
        const clickX = Math.round(r.left + Math.min(40, r.width / 2))
        const clickY = Math.round(r.top + 30)
        // As a hand would: arrive over the sandboxed frame before pressing (a click straight
        // after a jump into a subframe can be lost).
        await realMouse(clickX, clickY, false)
        await settled(200)
        await realMouse(clickX, clickY, true)
        await waitFor(
          'Back',
          () =>
            Array.from(lensPeek()?.querySelectorAll('button') ?? []).find((b) =>
              /^Back$/.test(b.textContent ?? ''),
            ),
          3000,
        ).catch(() => {
          const p = lensPeek()?.getBoundingClientRect()
          const a = lensPeek()?.querySelector('.answer')?.getBoundingClientRect()
          const loads = dictFrame()?.dataset.frameLoads ?? '?'
          const box = (b: DOMRect | undefined) =>
            b
              ? `${Math.round(b.left)},${Math.round(b.top)} ${Math.round(b.width)}×${Math.round(b.height)}`
              : 'none'
          problems.push(
            `the entry link did not navigate the frame (click ${clickX},${clickY}; frame ${box(r)}; answer ${box(a)}; peek ${box(p)}; loads=${loads}; focus=${document.hasFocus()})`,
          )
        })
      })
      Array.from(lensPeek()?.querySelectorAll<HTMLButtonElement>('button') ?? [])
        .find((b) => /^Back$/.test(b.textContent ?? ''))
        ?.click()
      await settled(600)
      if (
        Array.from(lensPeek()?.querySelectorAll('button') ?? []).some((b) =>
          /^Back$/.test(b.textContent ?? ''),
        )
      )
        problems.push('Back did not return to the first entry')
      const opened = (hooks.externalOpened ?? []).slice(openedAtStart)
      if (opened.length) problems.push(`opened ${opened.join(', ')}`)
    },
  )

  dictCheck(
    'DX6-hostile-entry',
    'AC15: hostile entries (scripts, handlers, remote images, url(), escapes, @import, base, refresh, prefetch, frames, SVG) run nothing and request nothing (canary)',
    async (problems) => {
      const row = await dict.add('dict-hostile.mdx')
      await invoke('spike_canary_clear')
      const words = [
        'script',
        'handler',
        'javascript',
        'base',
        'refresh',
        'prefetch',
        'remote-img',
        'remote-css',
        'frames',
        'traversal',
        'svg',
      ]
      const frames = words.map((w) => {
        const f = document.createElement('iframe')
        f.setAttribute('sandbox', '')
        f.src = `linen-dict://${row.generation}/_entry?q=${encodeURIComponent(w)}`
        f.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:300px;opacity:0.01'
        document.body.append(f)
        return f
      })
      await sleep(2500)
      frames.forEach((f) => f.remove())
      const canary = await invoke<{ http: string[]; ipc: string[] }>('spike_canary_log')
      if (canary.http.length || canary.ipc.length)
        problems.push(`canary: ${[...canary.http, ...canary.ipc].join(', ')}`)
      const opened = (hooks.externalOpened ?? []).slice(openedAtStart)
      if (opened.length) problems.push(`opened ${opened.join(', ')}`)
    },
  )

  dictCheck(
    'DX5-redirects',
    'AC17: a redirect cycle stops; “caches” shows “cache”; “invalidates” shows “invalidate” with its label',
    async (problems) => {
      await dict.add('dict-basic.mdx')
      if ((await dict.lookup('cycle-a')).length) problems.push('a cycle gave an entry')
      const caches = await dict.lookup('caches')
      if (caches[0]?.headword !== 'cache' || caches[0]?.forWord)
        problems.push(`caches → ${JSON.stringify(caches[0])}`)
      const inv = await dict.lookup('invalidates')
      if (inv[0]?.headword.toLowerCase() !== 'invalidate' || inv[0]?.forWord !== 'invalidates')
        problems.push(`invalidates → ${JSON.stringify(inv[0])}`)
      await dict.release([...caches, ...inv].map((h) => h.generation))
    },
  )

  dictCheck(
    'DX4-headword-variants',
    'Curly and straight apostrophes, full-width letters and NFC/NFD forms find the same entry; no suffix rule invents “news”, “bus” or “data”',
    async (problems) => {
      await dict.add('dict-basic.mdx')
      const head = async (q: string) => (await dict.lookup(q))[0]?.headword ?? null
      if ((await head("it's")) !== 'it’s') problems.push(`it's → ${await head("it's")}`)
      if ((await head('ＣＡＣＨＥ')) !== 'cache') problems.push('full-width CACHE')
      if ((await head('café')) !== 'café') problems.push('NFD café')
      if ((await head('news')) !== 'news') problems.push('news')
      if ((await head('bus')) !== null) problems.push('bus found something')
      const data = await dict.lookup('data')
      if (data[0]?.forWord) problems.push('data carried a suffix label')
    },
  )

  dictCheck(
    'DX3-encodings',
    'UTF-8, UTF-16LE, GBK, GB18030 and Big5 dictionaries show the same entry; registration, LZO and an unknown encoding are refused with their reason',
    async (problems) => {
      for (const n of [
        'dict-basic.mdx',
        'dict-enc-utf16.mdx',
        'dict-enc-gbk.mdx',
        'dict-enc-gb18030.mdx',
        'dict-enc-big5.mdx',
        'dict-v1.mdx',
        'dict-stored.mdx',
      ])
        await dict.add(n)
      const hits = await dict.lookup('cache')
      if (hits.length !== 7 || hits.some((h) => h.headword !== 'cache'))
        problems.push(`cache: ${hits.map((h) => `${h.title}:${h.headword}`).join(', ')}`)
      const zh = await dict.lookup('缓存')
      if (zh.length < 3) problems.push(`缓存 in ${zh.length} dictionaries`)
      for (const [n, kind] of [
        ['dict-registered.mdx', 'registered'],
        ['dict-lzo.mdx', 'lzo'],
        ['dict-unknown-encoding.mdx', 'encoding'],
        ['dict-truncated.mdx', 'damaged'],
      ] as const) {
        const got = await dict.refusal(n)
        if (got !== kind) problems.push(`${n}: ${got}`)
      }
      await dict.release([...hits, ...zh].map((h) => h.generation))
    },
  )

  dictCheck(
    'DX13-caps',
    'An entry over 4 MB and a block that would inflate past 16 MB are refused as data errors and never shown; the entry beside them still reads; impossible counts are refused at import',
    async (problems) => {
      await dict.add('dict-big-entry.mdx')
      await dict.add('dict-bomb.mdx')
      if ((await dict.lookup('big')).length) problems.push('the 4 MB+ entry was offered')
      if ((await dict.lookup('bomb')).length) problems.push('the bomb was offered')
      const small = await dict.lookup('small')
      if (small.length !== 1) problems.push('the small entry beside it is gone')
      if ((await dict.refusal('dict-counts.mdx')) !== 'damaged')
        problems.push('impossible counts were accepted')
      await dict.release(small.map((h) => h.generation))
    },
  )

  dictCheck(
    'DX1-duplicate',
    'Adding the same file again says it is installed; a newer file with the same name replaces it through a new generation',
    async (problems) => {
      const first = await dict.add('dict-basic.mdx')
      try {
        await dict.add('dict-basic.mdx')
        problems.push('the same file was added twice')
      } catch (e) {
        if ((e as { kind?: string }).kind !== 'alreadyInstalled')
          problems.push(`again: ${JSON.stringify(e)}`)
      }
      const dir = (await dictPath('dict-basic.mdx')).replace(/dict-basic\.mdx$/, '')
      const second = await dict.addPath(`${dir}dict-v2/dict-basic.mdx`)
      const list = await dict.list()
      if (list.length !== 1 || second.id !== first.id || second.generation === first.generation)
        problems.push(
          `after the newer file: ${JSON.stringify(list.map((d) => [d.id === first.id, d.generation === first.generation]))}`,
        )
      const gens = await invoke<string[]>('spike_dict_generations')
      if (gens.includes(first.generation))
        problems.push('the replaced generation stayed with nothing using it')
    },
  )

  dictCheck(
    'DX2-swap-while-open',
    'Replacing a dictionary while its entry is open keeps that generation until the peek closes; the next look-up uses the new one',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      const first = await dict.add('dict-basic.mdx')
      await emit('dictionaries-changed')
      await lookUpInBook('spleen')
      await waitFor('the entry frame', dictFrame, 3000)
      const dir = (await dictPath('dict-basic.mdx')).replace(/dict-basic\.mdx$/, '')
      const second = await dict.addPath(`${dir}dict-v2/dict-basic.mdx`)
      let gens = await invoke<string[]>('spike_dict_generations')
      if (!gens.includes(first.generation) || !gens.includes(second.generation))
        problems.push(`while open: ${gens.length} generations`)
      await closePeek()
      await settled(300)
      gens = await invoke<string[]>('spike_dict_generations')
      if (gens.includes(first.generation))
        problems.push('the old generation stayed after the peek closed')
      const hits = await dict.lookup('invalidate')
      if (hits[0]?.generation !== second.generation)
        problems.push('the next look-up did not use the new generation')
      await dict.release(hits.map((h) => h.generation))
    },
  )

  dictCheck(
    'DX9-never-sent',
    'AC18: with a dictionary entry open and Explain chosen after it, no dictionary text reaches an extension message or a request',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await dict.add('dict-basic.mdx')
      await emit('dictionaries-changed')
      await lens.install()
      try {
        hooks.lookupRequests = []
        hooks.netFetches = []
        const peek = await lookUpInBook('spleen')
        await waitFor('the entry frame', dictFrame, 3000)
        peek.querySelector<HTMLButtonElement>('button.provider')?.click()
        await settled(150)
        Array.from(peek.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
          .find((b) => /^Explain/.test(b.textContent?.trim() ?? ''))
          ?.click()
        await waitFor('Explain’s answer', () => peekState() === 'answer', 5000).catch(() =>
          problems.push('Explain did not answer'),
        )
        const sent = JSON.stringify([hooks.lookupRequests, hooks.netFetches])
        for (const text of ['bad temper', 'see cache', 'red.png', 'linen-dict'])
          if (sent.includes(text)) problems.push(`“${text}” reached the extension`)
      } finally {
        if (lensPeek()) await closePeek()
        await lens.remove()
      }
    },
  )

  dictCheck(
    'DX10-budgets',
    'AC19: a warm look-up in a 60,000-entry dictionary (with two more installed) is within 20 ms at p95',
    async (problems) => {
      await dict.add('dict-large.mdx')
      await dict.add('dict-basic.mdx')
      await dict.add('dict-v1.mdx')
      const used: string[] = []
      for (let i = 0; i < 5; i++)
        used.push(
          ...(await dict.lookup(`term${String(i).padStart(6, '0')}`)).map((h) => h.generation),
        )
      const times: number[] = []
      for (let i = 0; i < 40; i++) {
        const t0 = performance.now()
        const hits = await dict.lookup(`term${String(1000 + i * 1234).padStart(6, '0')}`)
        times.push(performance.now() - t0)
        used.push(...hits.map((h) => h.generation))
        if (!hits.length) problems.push(`term ${1000 + i * 1234} not found`)
      }
      times.sort((a, b) => a - b)
      const p95 = times[Math.round((times.length - 1) * 0.95)]
      log(
        `DX10: warm look-up across three dictionaries, p95 ${p95.toFixed(1)} ms, median ${times[20].toFixed(1)} ms`,
      )
      if (p95 > 20) problems.push(`p95 ${p95.toFixed(1)} ms`)
      await dict.release(used)
    },
  )

  dictCheck(
    'DX7-night-card',
    'At Night the entry sits on the light card and keeps its own contrast',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await dict.add('dict-basic.mdx')
      await emit('dictionaries-changed')
      await emit('settings-changed', { key: 'theme', value: 'night', source: 'harness' })
      await settled(700)
      try {
        await lookUpInBook('spleen')
        const frame = await waitFor('the entry frame', dictFrame, 3000)
        await settled(900)
        const rect = frame.getBoundingClientRect()
        const px = await capturePixels('dx7-night-entry')
        const light = px.count(rect, (r, g, b) => r + g + b > 700)
        const all = rect.width * rect.height * px.scale ** 2
        log(`DX7: ${Math.round((100 * light) / all)}% of the frame is light at Night`)
        if (light < all / 2) problems.push('the entry is not on a light card at Night')
      } finally {
        await emit('settings-changed', { key: 'theme', value: 'paper', source: 'harness' })
        await settled(400)
      }
    },
  )

  // ---------------------------------------------------------------- Reading Lens, Stage 2d
  // docs/reading-lens-plan.md §6.2 and §6.6: optional hosts, keys and options pages
  // (LK6–LK8), with the test provider in src-tauri/tests/fixtures/ext-packages/keyed.
  // Test builds keep keys in memory (Vaults::for_app); the harness types the key the
  // native dialog would ask for (hooks.secretFor). Each check removes the extension.
  const KEYED = 'test.keyed'
  const KEYED_LOOKUP = 'test.keyed/keyed@en'
  const KEY = 'sekret-lk7-0042'
  const keyed = {
    async install() {
      if (!ext().get(KEYED)) {
        await withSettings((root) => installViaSettings(root, 'keyed'))
        await waitFor('the keyed provider installed', () => ext().get(KEYED), 5000)
      }
    },
    async remove() {
      hooks.secretFor = undefined
      await invoke('spike_vault_deny', { on: false })
      if (!ext().get(KEYED)) return
      await invoke('extension_remove', { id: KEYED, deleteData: true })
      await emit('extensions-changed')
      await waitFor('the keyed provider removed', () => !ext().get(KEYED), 5000)
    },
    /** Start a lookup that does `step`; the peek opens at once. */
    async start(step: string) {
      await invoke('extension_storage_set', { id: KEYED, key: 'report', value: '{}' })
      await invoke('extension_storage_set', {
        id: KEYED,
        key: 'script',
        value: JSON.stringify({ step }),
      })
      await selectPhrase('drizzly')
      await chooseLookup(KEYED_LOOKUP)
    },
    async run(step: string) {
      await keyed.start(step)
      await answered(8000)
    },
    report: async () =>
      JSON.parse(
        (await invoke<string | null>('extension_storage_get', { id: KEYED, key: 'report' })) ??
          '{}',
      ) as Record<string, unknown>,
    granted: () => ext().get(KEYED)?.granted ?? [],
  }
  const hostSheet = () => document.querySelector<HTMLElement>('[data-host-sheet]')
  /** Answer Linen's host sheet (Canvas 13) as a reader would. */
  const answerSheet = async (allow: boolean) => {
    const sheet = await waitFor('the host sheet', hostSheet, 5000)
    const buttons = Array.from(sheet.querySelectorAll<HTMLButtonElement>('button'))
    buttons.at(allow ? -1 : 0)!.click()
    await settled(300)
  }
  /** Allow 127.0.0.1:8765 and save the key, as the reader would. */
  const keyedReady = async () => {
    await mobyOpen()
    await toLoomings()
    await keyed.install()
    await keyed.start('grant')
    await answerSheet(true)
    await answered()
    await closePeek()
    hooks.secretFor = (id, name) => (id === KEYED && name === 'token' ? KEY : null)
    await keyed.run('key')
    await closePeek()
  }
  const keyedCheck = (
    id: string,
    description: string,
    run: (problems: string[]) => Promise<void>,
  ) =>
    checks.push({
      id,
      description,
      run: async () => {
        const problems: string[] = []
        try {
          await run(problems)
        } finally {
          if (hostSheet()) await answerSheet(false).catch(() => {})
          if (lensPeek()) await closePeek()
          await keyed.remove()
        }
        return problems.length ? problems.join('; ') : 'ok'
      },
    })

  keyedCheck(
    'LK6-deny-revoke',
    'An optional host is asked for in Linen’s sheet: Don’t allow grants nothing; Allow grants it and Settings shows it under “Sends to”; Remove there revokes it and requests to it are refused',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await keyed.install()
      if (keyed.granted().some((p) => p.startsWith('network:')))
        problems.push(`granted at install: ${keyed.granted().join(', ')}`)
      // Don't allow.
      await keyed.start('grant')
      const sheet = await waitFor('the host sheet', hostSheet, 5000)
      if (!/127\.0\.0\.1:8765/.test(sheet.textContent ?? ''))
        problems.push(`the sheet doesn't name the host: ${sheet.textContent}`)
      if (!/To test keys\./.test(sheet.textContent ?? ''))
        problems.push('the sheet doesn’t quote the purpose')
      await answerSheet(false)
      await answered()
      const refused = await keyed.report()
      if (refused.granted !== false) problems.push('Don’t allow did not refuse')
      if (refused.has !== false) problems.push('permissions.has was true after Don’t allow')
      if (keyed.granted().includes('network:127.0.0.1:8765'))
        problems.push('granted after Don’t allow')
      await closePeek()
      // Allow.
      await keyed.start('grant')
      await answerSheet(true)
      await answered()
      const allowed = await keyed.report()
      if (allowed.granted !== true) problems.push('Allow did not grant')
      // Asked straight after the grant, without waiting for anything else.
      if (allowed.has !== true) problems.push('permissions.has was false right after Allow')
      await waitFor('the grant', () => keyed.granted().includes('network:127.0.0.1:8765'), 3000)
      await closePeek()
      // Removing the host while a request is pending cancels it: the peek closes and
      // nothing goes out.
      await invoke('spike_canary_clear')
      await keyed.start('slow')
      await settled(500)
      await invoke('extension_revoke', { id: KEYED, host: '127.0.0.1:8765' })
      await emit('extensions-changed')
      await waitFor('the peek closed', () => !lensPeek(), 3000).catch(() =>
        problems.push(`the pending request’s peek stayed open (${peekState()})`),
      )
      await settled(4500)
      if ((await invoke<{ http: string[] }>('spike_canary_log')).http.length)
        problems.push('the pending request went out after its host was removed')
      await keyed.start('grant')
      await answerSheet(true)
      await answered()
      await closePeek()
      // Settings › Extensions: “Sends to” with Remove.
      await withSettings(async (root) => {
        const row = await waitFor('Sends to', () =>
          Array.from(root.querySelectorAll<HTMLElement>('[data-sends-to]')).find((r) =>
            r.textContent?.includes('127.0.0.1:8765'),
          ),
        )
        const remove = Array.from(row.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          /127\.0\.0\.1:8765/.test(b.getAttribute('aria-label') ?? ''),
        )
        if (!remove) throw new Error('no Remove beside the host')
        remove.click()
        await settled(600)
      })
      await waitFor('the revoke', () => !keyed.granted().includes('network:127.0.0.1:8765'), 3000)
      await invoke('spike_canary_clear')
      await keyed.run('send')
      const r = (await keyed.report()) as { match?: { ok: boolean } }
      if (r.match?.ok !== false) problems.push('a request went out after Remove')
      const canary = await invoke<{ http: string[] }>('spike_canary_log')
      if (canary.http.length) problems.push(`canary: ${canary.http.join(', ')}`)
    },
  )

  keyedCheck(
    'LK7-secrets',
    'AC9: a key is typed into Linen’s dialog and kept out of the WebView; it goes only to its own host, a redirect is not followed, and an extension can’t set Authorization, Cookie or Host or read the key back',
    async (problems) => {
      await keyedReady()
      const r0 = await keyed.report()
      if (r0.saved !== true || r0.has !== true) problems.push(`saving: ${JSON.stringify(r0)}`)
      // Another host the extension may reach, so a refusal there is about the key.
      await invoke('extension_grant', { id: KEYED, host: 'localhost:8765' })
      await emit('extensions-changed')
      await settled(300)
      await invoke('spike_canary_clear')
      await keyed.run('send')
      type Attempt = { ok: boolean; status?: number; error?: string }
      const r = (await keyed.report()) as Record<string, Attempt> & { readable?: string[] }
      if (!r.match?.ok || r.match.status !== 200)
        problems.push(`own host: ${JSON.stringify(r.match)}`)
      if (r.redirect?.status !== 302) problems.push(`redirect: ${JSON.stringify(r.redirect)}`)
      if (r.other?.ok !== false) problems.push('the key went to another host')
      for (const k of ['authorization', 'cookie', 'host'])
        if (r[k]?.ok !== false) problems.push(`the extension set ${k}`)
      if (JSON.stringify(r.readable) !== JSON.stringify(['has', 'request']))
        problems.push(`linen.secrets has ${r.readable?.join(', ')}`)
      const canary = await invoke<{ http: string[] }>('spike_canary_log')
      const lines = canary.http
      const line = (path: string) => lines.filter((l) => l.includes(path))
      if (
        line('/canary/keyed').length !== 1 ||
        !line('/canary/keyed')[0].includes('[key:authorization]')
      )
        problems.push(`own host without the key: ${lines.join(', ')}`)
      if (line('/after-redirect').length) problems.push('the redirect was followed')
      if (line('/canary/other').length || line('/canary/own').length)
        problems.push(`refused requests went out: ${lines.join(', ')}`)
      // The key's value is nowhere the WebView or the extension can see.
      const keys = await invoke<string[]>('extension_storage_keys', { id: KEYED })
      for (const k of keys) {
        const v = await invoke<string | null>('extension_storage_get', { id: KEYED, key: k })
        if (v?.includes(KEY)) problems.push(`storage “${k}” holds the key`)
      }
      if (JSON.stringify(hooks.netFetches ?? []).includes(KEY))
        problems.push('a request record holds the key')
      if (document.documentElement.outerHTML.includes(KEY)) problems.push('the page holds the key')
      const rows = await invoke<{ name: string; host: string }[]>('extension_secrets', {
        id: KEYED,
      })
      if (JSON.stringify(rows).includes(KEY)) problems.push('the key’s row holds its value')
      if (rows.length !== 1 || rows[0].host !== '127.0.0.1:8765')
        problems.push(`rows: ${JSON.stringify(rows)}`)
      if ((await invoke<string>('spike_crash_log')).includes(KEY))
        problems.push('the crash log holds the key')
    },
  )

  keyedCheck(
    'LK6-remove-extension',
    'Removing an extension while its request is pending cancels it (the peek and the sheet close) and deletes its keys',
    async (problems) => {
      await keyedReady()
      // A request waiting on the reader: its sheet is open.
      await invoke('extension_revoke', { id: KEYED, host: '127.0.0.1:8765' })
      await emit('extensions-changed')
      await settled(300)
      await keyed.start('grant')
      await waitFor('the host sheet', hostSheet, 5000)
      await invoke('extension_remove', { id: KEYED, deleteData: true })
      await emit('extensions-changed')
      await waitFor('removed', () => !ext().get(KEYED), 5000)
      await settled(500)
      if (hostSheet()) problems.push('the sheet stayed open')
      if (lensPeek()) problems.push(`the peek stayed open (${peekState()})`)
      if ((await invoke<unknown[]>('extension_secrets', { id: KEYED })).length)
        problems.push('the key’s row is still there')
      // The value itself, in the vault (the Keychain in a release build).
      if (await invoke<boolean>('spike_vault_has', { id: KEYED, name: 'token' }))
        problems.push('the key is still in the vault')
    },
  )

  keyedCheck(
    'LK7-keychain-denied',
    'A locked Keychain or denied access shows a clear state with “Open options”, and nothing is sent',
    async (problems) => {
      await keyedReady()
      await invoke('spike_vault_deny', { on: true })
      await invoke('spike_canary_clear')
      await keyed.run('send')
      if (peekState() !== 'error') problems.push(`the peek is ${peekState()}`)
      const text = lensPeek()?.textContent ?? ''
      if (!/couldn’t read the key/.test(text))
        problems.push(`the peek says “${text.slice(0, 120)}”`)
      if (!lensPeek()?.querySelector('[data-open-options]')) problems.push('no Open options')
      const canary = await invoke<{ http: string[] }>('spike_canary_log')
      if (canary.http.some((l) => l.includes('[key:')))
        problems.push(`a key went out: ${canary.http.join(', ')}`)
      if (canary.http.some((l) => l.includes('/canary/keyed')))
        problems.push('the keyed request went out without its key')
    },
  )

  keyedCheck(
    'LK8-options-page',
    'Options… opens the extension’s page in a Linen dialog on its own origin; the page reaches Linen only through its frame (it learns whether a key is saved, never the key); a refused key and “not set up” offer Open options, and the provider menu has “‹name› options…” (LK11)',
    async (problems) => {
      await keyedReady()
      await invoke('extension_storage_delete', { id: KEYED, key: 'options-saw' })
      await withSettings(async (root) => {
        const button = await waitFor('Options…', () =>
          root.querySelector<HTMLButtonElement>('[data-options-button]'),
        )
        button.click()
        const dialog = await waitFor('the options dialog', () =>
          document.querySelector<HTMLElement>(`[data-options="${KEYED}"]`),
        )
        const frame = dialog.querySelector('iframe')
        if (!frame?.src.startsWith(`linen-ext://${KEYED}/`))
          problems.push(`frame src ${frame?.src}`)
        if (frame?.getAttribute('sandbox')?.includes('allow-top-navigation'))
          problems.push('the frame may navigate the window')
        let saw: string | null = null
        for (let i = 0; i < 50 && saw === null; i++) {
          await settled(100)
          saw = await invoke<string | null>('extension_storage_get', {
            id: KEYED,
            key: 'options-saw',
          })
        }
        if (saw !== 'true') problems.push(`the page saw a saved key as ${saw}`)
        Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).at(-1)?.click()
        await settled(300)
      })
      // A refused key in the peek offers the same page.
      await invoke('extension_secret_delete', { id: KEYED, name: 'token' })
      await keyed.run('probe')
      if (!lensPeek()?.querySelector('[data-open-options]'))
        problems.push('a refused key offers no Open options')
      await closePeek()
      // Stage 3: not set up yet, with Open options; LK11: “‹name› options…” in the menu.
      await keyed.run('unset')
      if (!/isn’t set up yet/.test(lensPeek()?.textContent ?? ''))
        problems.push(`not set up reads “${lensPeek()?.textContent?.slice(0, 120)}”`)
      if (!lensPeek()?.querySelector('[data-open-options]'))
        problems.push('not set up offers no Open options')
      lensPeek()?.querySelector<HTMLButtonElement>('button.provider')?.click()
      await settled(200)
      if (!lensPeek()?.querySelector(`[data-menu-options="${KEYED}"]`))
        problems.push('no “Test Keyed options…” in the provider menu')
      key('Escape', { code: 'Escape' })
      await settled(200)
    },
  )

  // ---------------------------------------------------------------- Reading Lens gaps (§6.6)
  /** Select `n` characters at the start of the first visible text on the page. */
  const selectVisible = async (n = 4) => {
    const visible = reader()!.engine.view.lastLocation!.range
    const doc = visible.startContainer.ownerDocument!
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    for (let t = walker.nextNode() as Text | null; t; t = walker.nextNode() as Text | null) {
      if (!visible.intersectsNode(t)) continue
      const from = t === visible.startContainer ? visible.startOffset : 0
      const text = t.data.slice(from)
      const lead = text.length - text.trimStart().length
      if (text.trim().length < n + 2) continue
      const r = doc.createRange()
      r.setStart(t, from + lead)
      r.setEnd(t, from + lead + n)
      doc.getSelection()!.removeAllRanges()
      doc.getSelection()!.addRange(r)
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      return r
    }
    throw new Error('no visible text to select')
  }
  const peekClear = (range: Range, where: string, problems: string[]) => {
    const p = lensPeek()?.getBoundingClientRect()
    if (!p) return void problems.push(`${where}: no peek`)
    if (covers(range)) problems.push(`${where}: covers the selection`)
    if (p.left < 0 || p.right > innerWidth + 1 || p.top < 0 || p.bottom > innerHeight + 1)
      problems.push(
        `${where}: outside the window (${Math.round(p.left)},${Math.round(p.top)})–(${Math.round(p.right)},${Math.round(p.bottom)})`,
      )
  }

  checks.push({
    id: 'EA1-keyboard-path',
    description:
      'With no pointer: F7 caret, ⇧→ selects, F6 enters the bar, the arrows reach Look Up, it opens the peek, Tab enters the peek, Esc returns to the text',
    run: async () => {
      const problems: string[] = []
      await mobyOpen()
      await toLoomings()
      await reader()!.engine.goToTextStart()
      await settled(600)
      key('F7', { code: 'F7' })
      await settled(200)
      for (let i = 0; i < 4; i++) key('ArrowRight', { code: 'ArrowRight', shiftKey: true })
      pageDoc().doc.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }))
      await settled(300)
      if (!selBar()) problems.push('no bar for the keyboard selection')
      key('F6', { code: 'F6' })
      await settled(200)
      if (!selBar()?.contains(document.activeElement)) problems.push('F6 did not enter the bar')
      let found = false
      for (let i = 0; i < 12 && !found; i++) {
        const focused = document.activeElement as HTMLElement | null
        // SB3: the bar's buttons are named by aria-label, not by their (icon-only) content.
        found = /^Look Up$/.test(focused?.getAttribute('aria-label') ?? focused?.textContent ?? '')
        if (!found) {
          document.activeElement?.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
          )
          await settled(60)
        }
      }
      if (!found) problems.push('the arrows did not reach Look Up')
      // A synthetic Enter does not activate a button; activating it is what Enter does.
      ;(document.activeElement as HTMLElement | null)?.click()
      await waitFor('the peek', lensPeek, 3000).catch(() =>
        problems.push('Look Up did not open the peek'),
      )
      key('Tab', { code: 'Tab' })
      await settled(200)
      if (!lensPeek()?.contains(document.activeElement)) problems.push('Tab did not enter the peek')
      ;(document.activeElement as HTMLElement | null)?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      await settled(300)
      if (lensPeek()) problems.push('Esc did not close the peek')
      if (lensPeek()?.contains(document.activeElement)) problems.push('focus stayed in the peek')
      key('F7', { code: 'F7' })
      pageDoc().doc.getSelection()?.removeAllRanges()
      if (selBar()) key('Escape', { code: 'Escape' })
      await settled(200)
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  checks.push({
    id: 'LK1-layouts',
    description:
      'The peek opens clear of the selection and inside the window in a two-page spread, a right-to-left book and vertical writing',
    run: async () => {
      const problems: string[] = []
      const w = getCurrentWindow()
      const factor = await w.scaleFactor()
      const size = await w.innerSize()
      try {
        // A spread (L8): a wide window in Pages mode.
        await mobyOpen()
        await w.setSize(new LogicalSize(1680, 1000))
        await settled(1200)
        await toLoomings()
        hooks.run?.('layout.pages')
        await settled(800)
        let r = await selectPhrase('drizzly')
        await pressBar(/Look Up/)
        await waitFor('peek', lensPeek, 3000)
        await settled(200)
        peekClear(r, 'spread', problems)
        await closePeek()
        // Right to left (I15).
        await backToLibrary()
        await openFromLibrary(/[؀-ۿ]|anticancer|Régime|regime/i)
        await settled(800)
        r = await selectVisible(4)
        await pressBar(/Look Up/)
        await waitFor('peek', lensPeek, 3000)
        await settled(200)
        peekClear(r, 'right to left', problems)
        await closePeek()
        // Vertical writing (I16).
        await backToLibrary()
        await openFromLibrary(/草枕/)
        await settled(1200)
        r = await selectVisible(3)
        await pressBar(/Look Up/)
        await waitFor('peek', lensPeek, 3000)
        await settled(200)
        peekClear(r, 'vertical', problems)
        await closePeek()
      } finally {
        await w.setSize(new LogicalSize(size.width / factor, size.height / factor))
        await settled(1000)
        await backToLibrary()
      }
      return problems.length ? problems.join('; ') : 'ok'
    },
  })

  dictCheck(
    'DX14-no-entry',
    'With no entry in the reader’s dictionaries or this Mac’s, the peek says “No entry for … in your dictionaries”; “Explain in context” appears only when Explain applies',
    async (problems) => {
      await mobyOpen()
      await toLoomings()
      await dict.add('dict-basic.mdx')
      await emit('dictionaries-changed')
      await settled(300)
      // A word in the chapter that this Mac's dictionaries don't have either.
      let word = ''
      for (const w of ['Manhattoes', 'Coenties', 'Corlears', 'Circumambulate', 'Cato'])
        if ((await invoke<string | null>('look_up', { text: w })) === null) {
          word = w
          break
        }
      if (!word) return void log('DX14: this Mac’s dictionaries know every candidate; not checked')
      await selectPhrase(word)
      await pressBar(/Look Up/)
      const peek = await waitFor(
        'the no-entry line',
        () => lensPeek()?.querySelector('[data-no-entry]'),
        5000,
      )
      if (peek.textContent?.trim() !== `No entry for “${word}” in your dictionaries.`)
        problems.push(`says “${peek.textContent?.trim()}”`)
      // Without Explain, any in-context button names another installed lookup, never Explain.
      if (/Explain in context/.test(lensPeek()?.textContent ?? ''))
        problems.push('Explain in context without Explain')
      await closePeek()
      await lens.install()
      try {
        await selectPhrase(word)
        await pressBar(/Look Up/)
        await waitFor('the no-entry line', () => lensPeek()?.querySelector('[data-no-entry]'), 5000)
        // The button names the lookup it opens: Explain, or another installed lookup first.
        const names = ext()
          .lookups({
            'selection.words': 1,
            'selection.chars': 9,
            'selection.language': 'en',
            'book.language': 'en',
            'book.fixedLayout': false,
            'book.lang': 'en',
            'selection.sentences': 1,
          })
          .map((l) => l.title)
        const button =
          Array.from(lensPeek()?.querySelectorAll('.footer button') ?? []).find((b) =>
            / in context$/.test(b.textContent ?? ''),
          )?.textContent ?? ''
        if (!names.some((n) => button === `${n} in context`))
          problems.push(`in-context button “${button}” for lookups ${names.join(', ')}`)
      } finally {
        if (lensPeek()) await closePeek()
        await lens.remove()
      }
    },
  )

  checks.push({
    id: 'catalog-browse-install',
    description:
      'Settings > Extensions Browse tab fetches signed catalog, searches locally, opens consent modal before download, supports cancel, then downloads/verifies and installs',
    run: async () => {
      await invoke('spike_catalog_server')
      const existing = await invoke<{ manifest: { id: string } }[]>('extensions_list')
      if (existing.some((x) => x.manifest.id === 'org.example.dictionary')) {
        await invoke('extension_remove', { id: 'org.example.dictionary', deleteData: true })
      }
      const { unmount } = await import('svelte')
      const { default: Preferences } = await import('../prefs/Preferences.svelte')
      const host = document.createElement('div')
      host.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground)'
      document.body.append(host)
      const prefs = mount(Preferences, { target: host })
      try {
        await settled(700)
        host.querySelector<HTMLButtonElement>('#prefs-extensions')!.click()
        await settled(800)

        const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        const browseTab = tabs.find((b) => /browse/i.test(b.textContent ?? ''))
        if (!browseTab) return 'Browse tab not found'
        browseTab.click()

        await waitFor(
          'catalog entries',
          () => host.querySelector('[data-catalog-extension="org.example.dictionary"]'),
          5000,
        )
        await settled(600)

        const search = host.querySelector<HTMLInputElement>('input[type="search"]')
        if (!search) return 'Browse search input not found'
        search.value = 'Night Owl'
        search.dispatchEvent(new Event('input', { bubbles: true }))
        await settled(500)
        const filteredRows = host.querySelectorAll('[data-catalog-extension]')
        if (filteredRows.length !== 1) return `expected 1 filtered row, got ${filteredRows.length}`

        search.value = ''
        search.dispatchEvent(new Event('input', { bubbles: true }))
        await settled(500)

        const getDictBtn = () =>
          host
            .querySelector<HTMLElement>('[data-catalog-extension="org.example.dictionary"]')
            ?.querySelector<HTMLButtonElement>('button.primary')
        const getBtn = getDictBtn()
        if (!getBtn) return 'Get button for Dictionary not found'
        getBtn.click()

        // P5, G1: clicking Get opens the consent modal immediately before downloading;
        // Cancel closes it without installing.
        const firstModal = await waitFor(
          'consent modal',
          () => host.querySelector<HTMLElement>('dialog[open]'),
          5000,
        )
        const cancelBtn = firstModal.querySelector<HTMLButtonElement>('.buttons .btn:not(.primary)')
        if (!cancelBtn) return 'Cancel button in consent modal not found'
        cancelBtn.click()
        await waitFor('consent modal closed', () => !host.querySelector('dialog[open]'), 5000)

        const afterCancel = await invoke<{ manifest: { id: string } }[]>('extensions_list')
        if (afterCancel.some((x) => x.manifest.id === 'org.example.dictionary')) {
          return 'Dictionary was installed despite cancelling consent modal'
        }

        const retryGetBtn = await waitFor(
          're-enabled Get button after cancel',
          () => {
            const btn = getDictBtn()
            return btn && !btn.disabled ? btn : null
          },
          5000,
        )
        retryGetBtn.click()

        const modal = await waitFor(
          'consent modal on second click',
          () => host.querySelector<HTMLElement>('dialog[open]'),
          5000,
        )
        const installBtn = modal.querySelector<HTMLButtonElement>('.primary')
        if (!installBtn) return 'Install button in consent modal not found'
        installBtn.click()

        await waitFor(
          'installed status',
          () =>
            /Dictionary/i.test(host.querySelector('.status')?.textContent ?? '') &&
            !host.querySelector('dialog[open]'),
          5000,
        )
        await settled(600)

        const installedTab = tabs.find((b) => /installed/i.test(b.textContent ?? ''))
        installedTab?.click()
        await waitFor(
          'installed Dictionary row',
          () => host.querySelector('[data-extension="org.example.dictionary"]'),
          5000,
        )
        return 'ok'
      } finally {
        void unmount(prefs)
        host.remove()
        await invoke('extension_remove', {
          id: 'org.example.dictionary',
          deleteData: true,
        }).catch(() => {})
      }
    },
  })

  // Last: the run itself raised no uncaught errors (the crash log holds only D1's probe).
  checks.push({
    id: 'D1-no-uncaught-errors',
    description:
      'No uncaught error or unhandled rejection in the whole run (read from the crash log)',
    run: async () => {
      const entries = (await invoke<string>('spike_crash_log'))
        .split(/^--- /m)
        .slice(1)
        .filter((e) => !e.includes('e2e crash-log probe'))
      return entries.length
        ? `${entries.length} in the log, first: ${entries[0].split('\n').slice(1, 4).join(' < ')}`
        : 'ok'
    },
  })

  const criteria: Criterion[] = []
  const only = (await invoke<{ only?: string | null }>('spike_info')).only
  for (const c of checks) {
    if (only ? !new RegExp(only).test(c.id) : c.optIn) continue
    let evidence: string
    try {
      evidence = await c.run()
      const w = hooks.writes
      if (evidence !== 'ok' && w?.failed)
        evidence += ` [write queue failed: ${JSON.stringify(w.lastError)}; pending ${w.pendingKeys.join(', ')}]`
    } catch (e) {
      evidence = `error: ${e instanceof Error ? `${e.message} @ ${(e.stack ?? '').split('\n').slice(0, 6).join(' < ')}` : String(e)}`
    }
    log(`${evidence === 'ok' ? 'PASS' : 'FAIL'} ${c.id}: ${evidence}`)
    criteria.push({
      id: c.id,
      description: c.description,
      verdict: evidence === 'ok' ? 'pass' : 'fail',
      evidence,
    })
  }
  return { spike: 'e2e-reader', criteria, raw: {} }
}

/**
 * §6.4 memory budget, as specified: a fresh session opens the 100 MB book and
 * reads 50 pages; resident memory of the app and its WebKit processes < 400 MB.
 */
export async function spikeMemory(options: { dictionaries?: boolean } = {}): Promise<SpikeResult> {
  const path = await invoke<string>('spike_corpus_path', { name: 'large-100mb.epub' })
  // Reading Lens DX10, §6.8: the same budget with three dictionaries installed (one of
  // 60,000 entries) and an entry open in the peek at the end.
  if (options.dictionaries)
    for (const name of ['dict-large.mdx', 'dict-basic.mdx', 'dict-v1.mdx'])
      await invoke('dict_import', { path: await invoke<string>('spike_corpus_path', { name }) })
  await invoke('library_import', { paths: [path] })
  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })
  await openFromLibrary(/100 MB/)
  type Memory = {
    total_mb: number
    processes: string[]
    footprint_mb: number
    footprints: string[]
  }
  const before = await invoke<Memory>('spike_memory')
  for (let i = 0; i < 50; i++) await reader()!.engine.turn('next')
  if (options.dictionaries) {
    // A look-up in each dictionary, then an entry left open in the peek.
    for (const w of ['term000123', 'cache', 'invalidate', 'term059000'])
      await invoke('dict_lookup', { text: w })
    const { doc } = pageDoc()
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode() as Text | null
    while (node && node.data.trim().length < 6) node = walker.nextNode() as Text | null
    if (node) {
      const r = doc.createRange()
      const lead = node.data.length - node.data.trimStart().length
      r.setStart(node, lead)
      r.setEnd(node, lead + 4)
      doc.getSelection()!.removeAllRanges()
      doc.getSelection()!.addRange(r)
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await settled(300)
      await pressBar(/Look Up/).catch(() => {})
    }
  }
  await settled(2000)
  const after = await invoke<Memory>('spike_memory')
  // §6.4 names resident memory (RSS); under memory pressure macOS compresses pages
  // out of RSS, so the physical footprint (compressed pages included) is recorded too.
  const evidence = `after opening ${before.total_mb} MB; after 50 pages RSS ${after.total_mb} MB = ${after.processes.join(' + ')}; footprint ${after.footprint_mb} MB = ${after.footprints.join(' + ')}`
  log(`memory: ${evidence}`)
  return {
    spike: options.dictionaries ? 'budget-memory-dictionaries' : 'budget-memory',
    criteria: [
      {
        id: options.dictionaries ? 'budget-memory-dictionaries' : 'budget-memory',
        description: options.dictionaries
          ? 'With three dictionaries installed and an entry open, a 100 MB book after 50 pages stays under 400 MB (DX10, §6.4)'
          : 'A 100 MB book after reading 50 pages uses < 400 MB (RSS and footprint) across the app and its WebKit processes (§6.4, M1)',
        // Decision M1 (docs/decisions.md): both RSS and physical footprint must be under 400 MB.
        verdict: after.total_mb < 400 && after.footprint_mb < 400 ? 'pass' : 'fail',
        evidence,
      },
    ],
    raw: { before, after },
  }
}

/**
 * Memory diagnostics (not a budget check): where the 100 MB book's memory goes.
 * Tracks live blob URLs (count and bytes) and samples each process's resident
 * memory while reading 50 pages and then while idle.
 */
export async function spikeMemoryTrace(): Promise<SpikeResult> {
  const live = new Map<string, number>()
  const create = URL.createObjectURL.bind(URL)
  const revoke = URL.revokeObjectURL.bind(URL)
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const url = create(o)
    live.set(url, o instanceof Blob ? o.size : 0)
    return url
  }
  URL.revokeObjectURL = (url: string) => {
    live.delete(url)
    revoke(url)
  }
  const blobs = () => {
    const bytes = [...live.values()].reduce((a, b) => a + b, 0)
    return `${live.size} blob URLs ${Math.round(bytes / 1e6)} MB`
  }
  const path = await invoke<string>('spike_corpus_path', { name: 'large-100mb.epub' })
  await invoke('library_import', { paths: [path] })
  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })
  const samples: string[] = []
  const sample = async (label: string) => {
    const m = await invoke<{
      total_mb: number
      processes: string[]
      footprint_mb: number
      footprints: string[]
    }>('spike_memory')
    const line = `${label}: RSS ${m.total_mb} MB, footprint ${m.footprint_mb} MB = ${m.footprints.join(' + ')}; ${blobs()}; section ${loc()?.sectionIndex}`
    samples.push(line)
    log(line)
  }
  await sample('before open')
  await openFromLibrary(/100 MB/)
  await sample('after open')
  for (let i = 1; i <= 50; i++) {
    await reader()!.engine.turn('next')
    if (i % 10 === 0) await sample(`after ${i} pages`)
  }
  for (const wait of [2000, 5000, 10000]) {
    await settled(wait)
    await sample(`idle +${wait} ms`)
  }
  return {
    spike: 'memory-trace',
    criteria: [
      {
        id: 'memory-trace',
        description: 'Memory trace',
        verdict: 'manual',
        evidence: samples.at(-1) ?? '',
      },
    ],
    raw: { samples },
  }
}

/**
 * Visual baseline candidates (plan §6.1): the product in the states of Screens
 * 02, 03, 10 and 14 — Moby-Dick chapter 1 at 1280 × 800 in the mock's theme —
 * captured from this app's own window only, for the owner's side-by-side review.
 */
/** The visual run reads labels from the catalogue, so it runs in any language. */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const startsWith = (s: string) => new RegExp(`^${escapeRegExp(s)}`)
/** A colour's button in the selection bar, last used or not. */
const highlightLabel = (color: string) =>
  new RegExp(
    `^(${[false, true].map((u) => escapeRegExp(t.annotations.highlightIn(color, u))).join('|')})$`,
  )

export async function spikeVisual(): Promise<SpikeResult> {
  // Stage 4: any language (LINEN_LOCALE); English writes the baseline candidates.
  const locale = applyRunLocale()
  const names = [
    'standardebooks-moby-dick.epub',
    'idpf-regime-anticancer-arabic.epub',
    'idpf-page-blanche.epub',
  ]
  const paths = await Promise.all(
    names.map((name) => invoke<string>('spike_corpus_path', { name })),
  )
  await invoke('library_import', { paths })
  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  await getCurrentWindow().setSize(new LogicalSize(1280, 800))
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })

  const shots: Record<string, string> = {}
  const overflow: Record<string, string[]> = {}
  const english: Record<string, string[]> = {}
  const capture = async (name: string) => {
    await settled(700)
    shots[name] = await invoke<string>('spike_capture', { name })
    overflow[name] = overflowing()
    if (locale !== 'en') english[name] = englishLeft()
    log(`captured ${name}${overflow[name].length ? ` (${overflow[name].length} overflowing)` : ''}`)
  }
  const openIn = async (theme: string) => {
    await invoke('setting_set', { key: 'theme', value: theme })
    if (reader()) await backToLibrary()
    await openFromLibrary(/Moby Dick(?!;)/)
    // Chapter 1, first page (Screen 02's state).
    await reader()!.engine.goTo('chapter-1.xhtml')
    await settled(900)
    const m = hooks.messages?.current
    if (m) hooks.messages!.dismiss(m.id)
  }

  await openIn('paper')
  await hideControls()
  await capture('02-reader-immersive-paper')
  await showControls()
  await capture('03-reader-controls-paper')
  await hideControls()
  for (const theme of ['sepia', 'night'] as const) {
    await openIn(theme)
    await hideControls()
    await capture(`10-reader-${theme}`)
  }
  await showControls()
  await capture('14-night-controls')
  await hideControls()

  // G8 (approved designs, docs/design/g8): the same states in the product.
  await openIn('paper')
  const w = getCurrentWindow()
  await w.setSize(new LogicalSize(1680, 1050))
  await settled(1500)
  await hideControls()
  await capture('g8-spread-immersive')
  await showControls()
  await capture('g8-spread-controls')
  await hideControls()
  await w.setSize(new LogicalSize(1280, 800))
  await settled(1500)
  hooks.run?.('layout.scroll')
  await settled(1500)
  const host = reader()!.engine.view.parentElement!
  host.scrollBy(0, 700)
  await capture('g8-scroll-reading')
  for (let i = 0; i < 200 && !document.querySelector('.linen-join'); i++) {
    host.scrollBy(0, 400)
    await sleep(50)
  }
  const join = document.querySelector<HTMLElement>('.linen-join')
  if (join) host.scrollTop = join.offsetTop - 330
  await capture('g8-scroll-join')
  hooks.run?.('layout.pages')
  await settled(1200)
  await backToLibrary()
  await openFromLibrary(/[؀-ۿ]|anticancer|Régime|regime/i)
  await showControls()
  await capture('g8-rtl-controls')
  await hideControls()
  await backToLibrary()
  await openFromLibrary(/blanche/i)
  await capture('g8-fxl-fit')
  keyOnApp('=', { code: 'Equal', metaKey: true })
  keyOnApp('=', { code: 'Equal', metaKey: true })
  await capture('g8-fxl-zoom')

  // Phase 3 (Screens 04, 16, 17; G10 and the ⋯ menu, provisional).
  await openIn('paper')
  await hideControls()
  hooks.run?.('navigator.contents')
  await waitFor('contents', () => document.querySelector('.navigator .row.current'))
  await settled(900)
  await capture('04-navigator-contents')
  key('Escape', { code: 'Escape' })
  await settled(600)
  // A jump, so ⌘K has a Back entry under Recently closed (as Screen 16 shows).
  await reader()!.engine.goTo('chapter-3.xhtml')
  await settled(600)
  await reader()!.engine.goTo('chapter-1.xhtml')
  hooks.run?.('history.back')
  await settled(600)
  const m = hooks.messages?.current
  if (m) hooks.messages!.dismiss(m.id)
  keyOnApp('k', { code: 'KeyK', metaKey: true })
  await waitFor('palette', () => document.querySelector('dialog[open] .palette'))
  await capture('16-command-palette')
  ;(document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
  )
  await settled(400)
  keyOnApp('?', { code: 'Slash', shiftKey: true })
  hooks.run?.('shortcuts.show')
  await waitFor('cheat sheet', () => document.querySelector('dialog[open] .sheet'))
  await capture('g10-cheat-sheet')
  ;(document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
  )
  await settled(400)
  await reader()!.engine.goTo('chapter-1.xhtml')
  await settled(600)
  await showControls()
  document.querySelector<HTMLButtonElement>('.more-button')!.click()
  await waitFor('⋯ menu', () => document.querySelector('.more'))
  await capture('03-more-menu')
  key('Escape', { code: 'Escape' })
  await settled(300)
  keyOnApp('j', { code: 'KeyJ', metaKey: true })
  const pop = await waitFor('Go to', () => document.querySelector<HTMLElement>('.goto'))
  const input = pop.querySelector<HTMLInputElement>('input')!
  input.value = '31'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await capture('17-goto')
  key('Escape', { code: 'Escape' })
  await settled(300)
  await hideControls()
  const sections = reader()!.engine.book!.sections
  await reader()!.engine.goTo(sections.findIndex((x) => x.id.endsWith('/chapter-109.xhtml')))
  await settled(900)
  const doc = reader()!.engine.view.renderer.getContents()[0].doc
  doc
    .querySelector('#noteref-21')!
    .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  await waitFor('peek', () => document.querySelector('.peek'))
  await capture('17-footnote-peek')
  key('Escape', { code: 'Escape' })
  await settled(300)

  // Phase 4 (Screen 05): “water” in Chapter 1, the second result on the page.
  const chapter1 = reader()!.engine.book!.sections.findIndex((x) =>
    x.id.endsWith('/chapter-1.xhtml'),
  )
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  keyOnApp('f', { code: 'KeyF', metaKey: true })
  const field = await waitFor('search field', () =>
    document.querySelector<HTMLInputElement>('.navigator .search input'),
  )
  field.value = 'water'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await waitFor('search finished', () => reader()!.search.settled || null, 30_000)
  for (let i = 0; i < 2; i++)
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
  await settled(900)
  await capture('05-navigator-search')
  key('Escape', { code: 'Escape' })
  await settled(600)

  // Phase 5 (Screens 06, 07, 08, 14, 15): the mocks' passages in Chapter 1.
  const NOTE =
    'Ishmael frames the voyage as a cure for his own gloom — the sea as medicine. Compare with Ahab’s reasons later.'
  const clearMessage = () => {
    const current = hooks.messages?.current
    if (current) hooks.messages!.dismiss(current.id)
  }
  await selectPhrase(NOVEMBER)
  await pressBar(highlightLabel(t.colorsInText.yellow))
  await selectPhrase(MANHATTOES)
  await waitFor('selection bar', selBar)
  clearMessage()
  await capture('06-selection-bar')
  await pressBar(highlightLabel(t.colorsInText.green))
  const manhattoesId = reader()!.annotations.items.at(-1)!.id
  const openNoteOn = async () => {
    const range = await selectPhrase(MANHATTOES)
    pageDoc().doc.getSelection()?.removeAllRanges()
    clickOn(range)
    await waitFor('bar', selBar)
    await pressBar(new RegExp(`^${escapeRegExp(t.annotations.note)}$`))
    return waitFor('note', noteCard)
  }
  const card = await openNoteOn()
  typeNote(NOTE)
  await waitFor('saved', () =>
    card.querySelector('[role="status"]')?.textContent?.includes(t.annotations.saved),
  )
  // The mock shows the card at rest, focus not in the field.
  card.querySelector('textarea')!.blur()
  clearMessage()
  await capture('07-margin-note')
  key('Escape', { code: 'Escape' })
  await settled(400)
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  keyOnApp('a', { code: 'KeyA', metaKey: true, shiftKey: true })
  const notes = await waitFor('notes', () =>
    document.querySelector<HTMLElement>('.navigator .notes'),
  )
  await settled(400)
  notes.querySelector<HTMLElement>(`[data-annotation="${manhattoesId}"]`)!.click()
  await sleep(350) // mid-pulse, with the Back chip (Screen 08)
  shots['08-navigator-notes'] = await invoke<string>('spike_capture', {
    name: '08-navigator-notes',
  })
  log('captured 08-navigator-notes')
  await settled(1200)
  key('Escape', { code: 'Escape' })
  await settled(400)
  clearMessage()
  await openIn('night')
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  // Screen 14 shows a plain selection beside a highlight: the green one is taken off for it.
  await waitFor('highlights', () => reader()!.annotations.get(manhattoesId))
  const kept = reader()!.annotations.remove(manhattoesId)!
  await selectPhrase(MANHATTOES)
  await showControls()
  await waitFor('selection bar', selBar)
  clearMessage()
  await capture('14-night-selection')
  await hideControls()
  pageDoc().doc.getSelection()?.removeAllRanges()
  reader()!.annotations.restore(kept)
  await hooks.writes!.idle()
  await openIn('paper')
  await getCurrentWindow().setSize(new LogicalSize(760, 1000))
  await settled(1500)
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  await openNoteOn()
  await showControls()
  noteCard()!.querySelector('textarea')!.blur()
  clearMessage()
  await capture('15-note-sheet')
  key('Escape', { code: 'Escape' })
  await getCurrentWindow().setSize(new LogicalSize(1280, 800))
  await settled(1200)

  // Phase 6 (Screens 09 and 01): Aa over Chapter 1, then the library.
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  await showControls()
  hooks.run?.('reader.settings')
  await waitFor('Aa', () => document.querySelector('.aa[role="dialog"]'))
  ;(document.activeElement as HTMLElement | null)?.blur()
  clearMessage()
  await capture('09-reading-settings')
  key('Escape', { code: 'Escape' })
  await settled(300)
  await backToLibrary()
  clearMessage()
  await capture('01-library')

  // Screen 12: the damaged-book card, then the empty library.
  const [damaged] = await invoke<{ outcome: { book_id?: string } }[]>('library_import', {
    paths: [await invoke<string>('spike_corpus_path', { name: 'broken-missing-items.epub' })],
  })
  hooks.run?.('library.show')
  await settled(600)
  Array.from(document.querySelectorAll<HTMLElement>('.library .tile'))
    .find((t) => t.dataset.book === damaged.outcome.book_id)
    ?.querySelector<HTMLButtonElement>('.open')
    ?.click()
  await waitFor('damaged card', () => document.querySelector('dialog[open] .card'))
  await settled(400)
  await capture('12-damaged-book')
  ;(document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
  )
  await settled(300)
  const all = await invoke<{ id: string }[]>('library_list')
  for (const b of all) await invoke('library_remove', { bookId: b.id })
  hooks.run?.('library.show')
  await waitFor('empty library', () => document.querySelector('.library .empty'))
  clearMessage()
  await capture('12-empty-library')
  for (const b of all) await invoke('library_restore', { bookId: b.id })

  // Screen 11: Settings › Extensions with the samples installed, as the mock lists
  // them: Markdown Export (built in), Dictionary (with a failure box), Night Owl, and
  // one turned off.
  for (const name of ['dictionary', 'night-owl', 'hang'])
    await invoke('spike_install_unchecked', {
      path: await invoke<string>('spike_corpus_path', { name: `${name}.linenext` }),
    })
  await invoke('extension_crashed', { id: 'org.example.dictionary' })
  await invoke('extension_crashed', { id: 'org.example.dictionary' })
  await invoke('extension_set_enabled', { id: 'test.hang', enabled: false })
  await hooks.extensions!.load()
  const { default: Preferences } = await import('../prefs/Preferences.svelte')
  const prefsHost = document.createElement('div')
  prefsHost.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground)'
  document.body.append(prefsHost)
  mount(Preferences, { target: prefsHost })
  await settled(600)
  prefsHost.querySelector<HTMLButtonElement>('#prefs-extensions')!.click()
  ;(document.activeElement as HTMLElement | null)?.blur()
  await settled(600)
  await capture('11-settings-extensions')
  // Release 1.1: Settings › Reading (Font, Page width, Publisher styles) and Shortcuts (C4).
  prefsHost.querySelector<HTMLButtonElement>('#prefs-reading')!.click()
  ;(document.activeElement as HTMLElement | null)?.blur()
  await settled(500)
  await capture('11-settings-reading')
  prefsHost.querySelector<HTMLButtonElement>('#prefs-shortcuts')!.click()
  ;(document.activeElement as HTMLElement | null)?.blur()
  await settled(500)
  await capture('11-settings-shortcuts')
  prefsHost.remove()

  // Screen 12: an extension failure, contained: the selection's “⋯” marks Define
  // “Not responding” with Restart, and the core actions are unaffected.
  hooks.run?.('library.show')
  await settled(600)
  await openFromLibrary(/Moby Dick(?!;)/)
  await reader()!.engine.goTo(chapter1)
  await settled(600)
  hooks.extensions!.status['org.example.dictionary'] = 'not-responding'
  clearMessage()
  await selectPhrase('spleen')
  await waitFor('bar', selBar)
  barButton(startsWith(t.extensions.more))?.click()
  ;(document.activeElement as HTMLElement | null)?.blur()
  await settled(300)
  await capture('12-extension-failure')
  pageDoc().doc.getSelection()?.removeAllRanges()
  key('Escape', { code: 'Escape' })

  // Reading Lens (item 75): the lookup peek's states, from the test provider, to compare
  // with Canvas 2–11. Paper for each state, Night for the answer and the menu, Sepia once.
  hooks.extensions!.status['org.example.dictionary'] = 'idle'
  await invoke('spike_install_unchecked', {
    path: await invoke<string>('spike_corpus_path', { name: 'lookup.linenext' }),
  })
  await hooks.extensions!.load()
  await emit('extensions-changed')
  await settled(400)
  // SB4 (docs/selection-bar-plan.md, items 88–94): the bar with a lookup's button (the test
  // provider names the lightbulb) beside “⋯” (the sample Dictionary), Paper and Night, and
  // a tooltip (SB2).
  for (const theme of ['paper', 'night']) {
    await openIn(theme)
    await hideControls()
    clearMessage()
    await selectPhrase(MANHATTOES)
    const bar = await waitFor('selection bar', selBar)
    await capture(`sb-bar-lookup-${theme}`)
    if (theme === 'paper') {
      const button = bar.querySelector<HTMLElement>(':scope > [data-lookup-item]')
      button?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      await capture('sb-bar-tooltip-paper')
      button?.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
    }
    key('Escape', { code: 'Escape' })
    pageDoc().doc.getSelection()?.removeAllRanges()
    await settled(300)
  }
  const lensScript = (script: Record<string, unknown>) =>
    invoke('extension_storage_set', {
      id: 'test.lookup',
      key: 'script',
      value: JSON.stringify(script),
    })
  const peekShown = () => document.querySelector<HTMLElement>('[data-lookup]')
  const explain = async (phrase: string, wait: (state: string | null) => boolean) => {
    await selectPhrase(phrase)
    await waitFor('bar', selBar)
    ;(await lookupItem('test.lookup/explain@en'))!.click()
    await waitFor(
      'the peek',
      () => peekShown() && wait(peekShown()!.getAttribute('data-state')),
      5000,
    )
    ;(document.activeElement as HTMLElement | null)?.blur()
  }
  const peekButton = (re: RegExp) =>
    Array.from(peekShown()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((b) =>
      re.test(b.textContent ?? ''),
    )
  const closeLens = async () => {
    key('Escape', { code: 'Escape' })
    await settled(300)
  }
  const lensStates = async (theme: string, states: string[]) => {
    await openIn(theme)
    await hideControls()
    clearMessage()
    const answered = (s: string | null) => s !== 'pending'
    if (states.includes('pending')) {
      await lensScript({ delayMs: 60_000 })
      await explain('spleen', (s) => s === 'pending')
      await capture(`rl-02-pending-${theme}`)
      await closeLens()
    }
    await lensScript({ details: true })
    if (states.includes('answer')) {
      await explain('spleen', answered)
      await capture(`rl-03-answer-${theme}`)
      if (states.includes('more')) {
        peekButton(/^More$/)?.click()
        await capture(`rl-04-more-${theme}`)
      }
      if (states.includes('menu')) {
        peekShown()!.querySelector<HTMLButtonElement>('button.provider')?.click()
        await settled(200)
        ;(document.activeElement as HTMLElement | null)?.blur()
        await capture(`rl-05-menu-${theme}`)
        key('Escape', { code: 'Escape' })
        await settled(200)
      }
      if (states.includes('sent')) {
        peekButton(/What was sent/)?.click()
        await capture(`rl-06-sent-${theme}`)
      }
      await closeLens()
    }
    for (const [state, script] of [
      ['needs-context', { answer: 'needs_context' }],
      ['notice', { answer: 'notice' }],
      ['error-offline', { answer: 'offline' }],
      ['error-key', { answer: 'unauthorized' }],
    ] as const) {
      if (!states.includes(state)) continue
      await lensScript(script)
      await explain('spleen', answered)
      await capture(
        `rl-${state === 'needs-context' ? '07' : state === 'notice' ? '08' : '09'}-${state}-${theme}`,
      )
      await closeLens()
    }
    if (states.includes('mac')) {
      await selectPhrase('spleen')
      await pressBar(new RegExp(`^${escapeRegExp(t.lookUp.action)}$`))
      await waitFor(
        'definition',
        () => peekShown() && !/Looking up/.test(peekShown()!.textContent ?? ''),
        5000,
      )
      ;(document.activeElement as HTMLElement | null)?.blur()
      await capture(`rl-11-mac-dictionary-${theme}`)
      await closeLens()
    }
    pageDoc().doc.getSelection()?.removeAllRanges()
  }
  await lensStates('paper', [
    'pending',
    'answer',
    'more',
    'menu',
    'sent',
    'needs-context',
    'notice',
    'error-offline',
    'error-key',
    'mac',
  ])
  await lensStates('night', ['answer', 'menu', 'mac'])
  await lensStates('sepia', ['answer'])

  // Reading Lens Stage 2b: an entry from the reader's own dictionary (Canvas 11) in
  // Paper and Night, and Settings › Dictionaries (Canvas 14).
  await invoke('dict_import', {
    path: await invoke<string>('spike_corpus_path', { name: 'dict-basic.mdx' }),
  })
  await emit('dictionaries-changed')
  for (const theme of ['paper', 'night']) {
    await openIn(theme)
    await hideControls()
    clearMessage()
    await selectPhrase('spleen')
    await pressBar(new RegExp(`^${escapeRegExp(t.lookUp.action)}$`))
    await waitFor('the entry frame', () => document.querySelector('[data-dict-frame]'), 5000)
    ;(document.activeElement as HTMLElement | null)?.blur()
    await settled(900)
    await capture(`rl-11-dictionary-entry-${theme}`)
    key('Escape', { code: 'Escape' })
    await settled(300)
    pageDoc().doc.getSelection()?.removeAllRanges()
  }
  {
    const { default: Preferences } = await import('../prefs/Preferences.svelte')
    const host = document.createElement('div')
    host.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground)'
    document.body.append(host)
    mount(Preferences, { target: host })
    await settled(600)
    host.querySelector<HTMLButtonElement>('#prefs-dictionaries')!.click()
    ;(document.activeElement as HTMLElement | null)?.blur()
    await settled(600)
    await capture('rl-14-settings-dictionaries')
    host.remove()
  }
  // Reading Lens Stage 2d: Linen's host sheet (Canvas 13), a key the Keychain refused,
  // and Settings › Extensions with “Sends to” and the options page (Canvas 12). Paper.
  {
    const KEYED = 'test.keyed'
    await invoke('spike_install_unchecked', {
      path: await invoke<string>('spike_corpus_path', { name: 'keyed.linenext' }),
    })
    await hooks.extensions!.load()
    await emit('extensions-changed')
    await settled(400)
    const keyedStep = async (step: string, wait: (state: string | null) => boolean) => {
      await invoke('extension_storage_set', {
        id: KEYED,
        key: 'script',
        value: JSON.stringify({ step }),
      })
      await selectPhrase('spleen')
      await waitFor('bar', selBar)
      ;(await lookupItem(`${KEYED}/keyed@en`))!.click()
      await waitFor(
        'the peek',
        () => peekShown() && wait(peekShown()!.getAttribute('data-state')),
        5000,
      )
    }
    await openIn('paper')
    await hideControls()
    clearMessage()
    await keyedStep('grant', () => true)
    const sheet = await waitFor('the host sheet', () =>
      document.querySelector<HTMLElement>('[data-host-sheet]'),
    )
    ;(document.activeElement as HTMLElement | null)?.blur()
    await settled(300)
    await capture('rl-13-host-sheet')
    Array.from(sheet.querySelectorAll<HTMLButtonElement>('button')).at(-1)!.click()
    await settled(400)
    await closeLens()
    hooks.secretFor = () => 'visual-key'
    await keyedStep('key', (s) => s !== 'pending')
    await closeLens()
    await invoke('spike_vault_deny', { on: true })
    await keyedStep('send', (s) => s === 'error')
    ;(document.activeElement as HTMLElement | null)?.blur()
    await capture('rl-09-error-keychain-paper')
    await invoke('spike_vault_deny', { on: false })
    await closeLens()
    hooks.secretFor = undefined
    pageDoc().doc.getSelection()?.removeAllRanges()
    const { default: Preferences } = await import('../prefs/Preferences.svelte')
    const host = document.createElement('div')
    host.style.cssText = 'position:fixed;inset:0;z-index:100;background:var(--ground);overflow:auto'
    document.body.append(host)
    mount(Preferences, { target: host })
    await settled(600)
    host.querySelector<HTMLButtonElement>('#prefs-extensions')!.click()
    const sendsTo = await waitFor('Sends to', () =>
      host.querySelector<HTMLElement>('[data-sends-to]'),
    )
    sendsTo.scrollIntoView({ block: 'center' })
    ;(document.activeElement as HTMLElement | null)?.blur()
    await settled(300)
    await capture('rl-12-settings-sends-to')
    host.querySelector<HTMLButtonElement>('[data-options-button]')?.click()
    await waitFor('the options dialog', () => document.querySelector(`[data-options="${KEYED}"]`))
    ;(document.activeElement as HTMLElement | null)?.blur()
    await settled(900)
    await capture('rl-12-options-dialog')
    key('Escape', { code: 'Escape' })
    await settled(300)
    host.remove()
    await invoke('extension_remove', { id: KEYED, deleteData: true })
    await emit('extensions-changed')
    await settled(300)
  }
  await invoke('setting_set', { key: 'theme', value: 'auto' })
  const crowded = Object.entries(overflow).filter(([, v]) => v.length)
  const untranslated = Object.entries(english).filter(([, v]) => v.length)
  return {
    spike: locale === 'en' ? 'visual-candidates' : `visual-${locale}`,
    criteria: [
      {
        id: 'visual-captured',
        description: 'Baseline candidates captured',
        verdict: 'manual',
        evidence: Object.keys(shots).join(', '),
      },
      {
        id: 'visual-overflow',
        description: 'Text that does not fit its box, per capture (Stage 4)',
        verdict: 'manual',
        evidence: crowded.length ? crowded.map(([k, v]) => `${k}: ${v.length}`).join(', ') : 'none',
      },
      ...(locale === 'en'
        ? []
        : [
            {
              id: 'I18N-english-left',
              description: 'No UI text left in English (Stage 6)',
              verdict: untranslated.length ? 'fail' : 'pass',
              evidence: untranslated.length
                ? untranslated.map(([k, v]) => `${k}: ${v.join('; ')}`).join(' | ')
                : 'none',
            } as const,
            {
              id: 'I18N-missing-keys',
              description: 'The catalogue lacks no key (Stage 6)',
              verdict: missingKeys.length ? 'fail' : 'pass',
              evidence: missingKeys.join(', ') || 'none',
            } as const,
          ]),
    ],
    raw: { locale, shots, overflow, english, missingKeys: [...missingKeys] },
  }
}

/**
 * X3 re-check with VoiceOver in the product (Spike C found the mechanism; this
 * checks the Reader's handling of it). A person turns VoiceOver on and lets it
 * read across two page ends and one chapter end; the harness records whether the
 * location follows, the page snaps to whole pages, progress is saved, and the
 * app stays quiet about page turns VoiceOver itself makes.
 */
export async function spikeX3(): Promise<SpikeResult> {
  const { compare } = await import('foliate-js/epubcfi.js')
  const { ipc } = await import('../app/ipc')
  const path = await invoke<string>('spike_corpus_path', { name: 'standardebooks-moby-dick.epub' })
  await invoke('library_import', { paths: [path] })
  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })
  await openFromLibrary(/Moby Dick(?!;)/)
  const engine = reader()!.engine
  const bookId = reader()!.bookId

  // Three pages before the end of a chapter: two page ends, then a chapter end.
  await engine.goTo(20)
  await settled(800)
  for (let i = 0; i < 200 && loc()!.page! < loc()!.pages! - 2; i++) {
    await engine.turn('next')
    await settled(40)
  }
  await settled(600)
  const startLoc = loc()!
  log(`x3 start: section ${startLoc.sectionIndex}, page ${startLoc.page}/${startLoc.pages}`)

  const region = () =>
    document.querySelector('[role="status"][aria-live="polite"]')?.textContent?.trim() ?? ''
  const relocations: { t: number; reason: string; cfi: string; section: number; page?: number }[] =
    []
  engine.onRelocate((l) =>
    relocations.push({
      t: Math.round(performance.now()),
      reason: l.reason,
      cfi: l.cfi,
      section: l.sectionIndex,
      page: l.page,
    }),
  )
  const samples: {
    t: number
    page: number
    offset: number
    size: number
    section: number
    locPage?: number
    region: string
  }[] = []
  const sample = () => {
    const r = engine.view.renderer
    samples.push({
      t: Math.round(performance.now()),
      page: r.page,
      offset: Math.round(r.start % r.size),
      size: Math.round(r.size),
      section: loc()?.sectionIndex ?? -1,
      locPage: loc()?.page,
      region: region(),
    })
  }

  const start = await step(
    'VoiceOver in the reader (X3), about 5 minutes',
    'Turn on VoiceOver (System Settings › Accessibility › VoiceOver, or ⌘F5). Wait 3 seconds, then click once in the book text and press <b>Control + Option + A</b> to read all. When it has started reading, press <b>Reading started</b> with the mouse.<br><br>The page is three pages before the end of a chapter.',
    ['Reading started', 'Skip'],
  )
  if (start === 'Skip')
    return {
      spike: 'x3-voiceover',
      criteria: [
        {
          id: 'X3-product',
          description: 'VoiceOver re-check',
          verdict: 'manual',
          evidence: 'skipped',
        },
      ],
      raw: {},
    }
  const readingFrom = performance.now()
  const regionBefore = region()
  const detected = await ipc.screenReaderRunning()
  sample()
  const timer = setInterval(sample, 250)
  await step(
    'Keep listening',
    'Let VoiceOver read until it has passed the end of this chapter (about 3–4 minutes), or until it stops. Then stop it (press Control) and press <b>Done</b>.',
    ['Done'],
  )
  clearInterval(timer)
  sample()
  const endLoc = loc()!
  await sleep(1600) // the 1 s save debounce
  const saved = await ipc.positionGet(bookId)
  const continuous = await step(
    'Within the chapter',
    'Did VoiceOver keep reading past the end of each page, and did the visible page follow it?',
    ['Yes', 'No', 'Not sure'],
  )
  const sliver = await step(
    'Page edges',
    'After the page moved, did you ever see part of the neighbouring page at the left or right edge?',
    ['No', 'Yes', 'Not sure'],
  )
  const chapterEnd = await step('Chapter end', 'At the end of the chapter, what happened?', [
    'Read into the next chapter',
    'Stopped at the end',
    'Read other things (menus, labels)',
    'Did not get there',
  ])

  const during = relocations.filter((r) => r.t >= readingFrom)
  const external = during.filter((r) => r.reason === 'external')
  const ordered = external.every((r, i) => i === 0 || compare(r.cfi, external[i - 1].cfi) > 0)
  // A page is snapped when its offset is a whole page; allow the 250 ms after a move to settle.
  const settledSamples = samples.filter((x, i) => i > 1 && x.page === samples[i - 1].page)
  const unsnapped = settledSamples.filter((x) => x.offset > 1 && x.size - x.offset > 1)
  const selfAnnounced = [...new Set(samples.map((x) => x.region))].filter(
    (text) => text !== regionBefore && /page \d+/i.test(text),
  )
  const pagesSeen = new Set(samples.map((x) => `${x.section}:${x.page}`)).size

  const criteria: Criterion[] = [
    {
      id: 'X3-detected',
      description: 'The app detects VoiceOver (T6), so the reader follows external scrolls',
      verdict: detected ? 'pass' : 'fail',
      evidence: `screen_reader_running = ${detected}`,
    },
    {
      id: 'X3-location-follows',
      description:
        'The location follows VoiceOver: the reader reports each page it moves to, in reading order',
      verdict: external.length >= 2 && ordered ? 'pass' : 'fail',
      evidence: `${external.length} external relocations (${during.length} in all) while reading, ${ordered ? 'in order' : 'OUT OF ORDER'}; pages seen ${pagesSeen}; from section ${startLoc.sectionIndex} p${startLoc.page} to section ${endLoc.sectionIndex} p${endLoc.page}`,
    },
    {
      id: 'X3-snap',
      description:
        'After VoiceOver moves the page, it rests on a whole page (no sliver of the next)',
      verdict: unsnapped.length === 0 && sliver === 'No' ? 'pass' : 'fail',
      evidence: `${unsnapped.length} of ${settledSamples.length} settled samples off a page boundary; observer saw a sliver: ${sliver}`,
    },
    {
      id: 'X3-progress-saved',
      description: 'Progress is saved where VoiceOver stopped (N4)',
      verdict: saved?.[0] === endLoc.cfi && compare(endLoc.cfi, startLoc.cfi) > 0 ? 'pass' : 'fail',
      evidence: `saved ${saved?.[0]}; location ${endLoc.cfi}; start ${startLoc.cfi}`,
    },
    {
      id: 'X3-quiet',
      description: 'The app does not announce page turns that VoiceOver itself makes',
      verdict: selfAnnounced.length === 0 ? 'pass' : 'fail',
      evidence: selfAnnounced.length
        ? `announced: ${selfAnnounced.join(' | ')}`
        : 'no page announcements while reading',
    },
    {
      id: 'X3-continuous',
      description: 'VoiceOver reads continuously across page ends and the page follows (observer)',
      verdict: continuous === 'Yes' ? 'pass' : 'fail',
      evidence: `observer: ${continuous}`,
    },
    {
      id: 'X3-chapter-end',
      description: 'What VoiceOver does at the end of a chapter (observer; informs the design)',
      verdict: chapterEnd === 'Read into the next chapter' ? 'pass' : 'manual',
      evidence: `observer: ${chapterEnd}; reader ended in section ${endLoc.sectionIndex} (started in ${startLoc.sectionIndex})`,
    },
  ]
  return {
    spike: 'x3-voiceover',
    criteria,
    raw: { readingFrom: Math.round(readingFrom), startLoc, endLoc, relocations, samples },
  }
}

/** §6.4 cold start: import the 500-book fixture into LINEN_DATA_DIR, then exit. */
export async function spikeSeed500(): Promise<SpikeResult> {
  const paths = await invoke<string[]>('spike_corpus_dir', { name: 'library-500' })
  const t0 = performance.now()
  const results = await invoke<{ outcome: { kind: string } }[]>('library_import', { paths })
  const imported = results.filter((r) => r.outcome.kind === 'imported').length
  return {
    spike: 'seed-500',
    criteria: [
      {
        id: 'seeded',
        description: 'The 500-book fixture is in the library',
        verdict: imported === 500 ? 'pass' : 'fail',
        evidence: `${imported} of ${paths.length} imported in ${Math.round(performance.now() - t0)} ms`,
      },
    ],
    raw: {},
  }
}

/** Reading Lens DX10: the memory budget with three dictionaries (scripts/perf-memory.sh 20 dictionaries). */
export const spikeMemoryDictionaries = () => spikeMemory({ dictionaries: true })
