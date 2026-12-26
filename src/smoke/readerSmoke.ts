// Dev-only browser harness for Playwright WebKit & Chromium reader smoke tests (R4, R9).
// Never listed in vite.config.ts build.rollupOptions.input.

import { extractText, rubyCopyPayload } from '../lib/search/extract'
import type { SearchEvent } from '../lib/search/session'
import { THEMES } from '../lib/theme/tokens'
import { BookSearch, SEARCH_WATCHDOG_MS } from '../reader/bookSearch'
import { BOOK_DOCUMENT_CSP, transformContent } from '../reader/content'
import { ReaderEngine } from '../reader/engine'
import { computeLayout } from '../reader/layout'
import { readerStyles } from '../reader/styles'

interface ZipInputEntry {
  path: string
  data: string | Uint8Array
}

interface SpineEntry {
  id: string
  href: string
  mediaType: string
  content: string
  title?: string
  linear?: boolean
}

interface ExtraManifestEntry {
  id: string
  href: string
  mediaType: string
  content: string
}

interface SyntheticEpubSpec {
  title: string
  fixedLayout?: boolean
  spine: SpineEntry[]
  extras?: ExtraManifestEntry[]
}

const encoder = new TextEncoder()

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Minimal pure-TS stored-ZIP builder (method 0, UTF-8 names) for in-memory synthetic EPUBs. */
export function buildStoredZip(entries: readonly ZipInputEntry[]): Uint8Array {
  const prepared = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.path)
    const dataBytes = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    return {
      nameBytes,
      dataBytes,
      crc: crc32(dataBytes),
      offset: 0,
    }
  })

  let localSize = 0
  let centralSize = 0
  for (const item of prepared) {
    item.offset = localSize
    localSize += 30 + item.nameBytes.length + item.dataBytes.length
    centralSize += 46 + item.nameBytes.length
  }

  const out = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(out.buffer)
  let pos = 0

  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true)
    view.setUint16(pos + 4, 20, true)
    view.setUint16(pos + 6, 0x0800, true)
    view.setUint16(pos + 8, 0, true)
    view.setUint16(pos + 10, 0, true)
    view.setUint16(pos + 12, 0, true)
    view.setUint32(pos + 14, item.crc, true)
    view.setUint32(pos + 18, item.dataBytes.length, true)
    view.setUint32(pos + 22, item.dataBytes.length, true)
    view.setUint16(pos + 26, item.nameBytes.length, true)
    view.setUint16(pos + 28, 0, true)
    pos += 30
    out.set(item.nameBytes, pos)
    pos += item.nameBytes.length
    out.set(item.dataBytes, pos)
    pos += item.dataBytes.length
  }

  const centralOffset = pos
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true)
    view.setUint16(pos + 4, 20, true)
    view.setUint16(pos + 6, 20, true)
    view.setUint16(pos + 8, 0x0800, true)
    view.setUint16(pos + 10, 0, true)
    view.setUint16(pos + 12, 0, true)
    view.setUint16(pos + 14, 0, true)
    view.setUint32(pos + 16, item.crc, true)
    view.setUint32(pos + 20, item.dataBytes.length, true)
    view.setUint32(pos + 24, item.dataBytes.length, true)
    view.setUint16(pos + 28, item.nameBytes.length, true)
    view.setUint16(pos + 30, 0, true)
    view.setUint16(pos + 32, 0, true)
    view.setUint16(pos + 34, 0, true)
    view.setUint16(pos + 36, 0, true)
    view.setUint32(pos + 38, 0, true)
    view.setUint32(pos + 42, item.offset, true)
    pos += 46
    out.set(item.nameBytes, pos)
    pos += item.nameBytes.length
  }

  view.setUint32(pos, 0x06054b50, true)
  view.setUint16(pos + 4, 0, true)
  view.setUint16(pos + 6, 0, true)
  view.setUint16(pos + 8, prepared.length, true)
  view.setUint16(pos + 10, prepared.length, true)
  view.setUint32(pos + 12, centralSize, true)
  view.setUint32(pos + 16, centralOffset, true)
  view.setUint16(pos + 20, 0, true)

  return out
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function buildSyntheticEpub(spec: SyntheticEpubSpec): File {
  const manifestItems = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    ...spec.spine.map(
      (item) =>
        `<item id="${escapeXml(item.id)}" href="${escapeXml(item.href)}" media-type="${escapeXml(item.mediaType)}"/>`,
    ),
    ...(spec.extras ?? []).map(
      (item) =>
        `<item id="${escapeXml(item.id)}" href="${escapeXml(item.href)}" media-type="${escapeXml(item.mediaType)}"/>`,
    ),
  ].join('\n    ')

  const spineItems = spec.spine
    .map(
      (item) =>
        `<itemref idref="${escapeXml(item.id)}"${item.linear === false ? ' linear="no"' : ''}/>`,
    )
    .join('\n    ')

  const navLinks = spec.spine
    .map(
      (item, index) =>
        `<li><a href="${escapeXml(item.href)}">${escapeXml(item.title ?? `Section ${index + 1}`)}</a></li>`,
    )
    .join('\n      ')

  const renditionMeta = spec.fixedLayout
    ? '<meta property="rendition:layout">pre-paginated</meta>'
    : '<meta property="rendition:layout">reflowable</meta>'

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:linen-smoke-${escapeXml(spec.title.toLowerCase().replace(/\s+/g, '-'))}</dc:identifier>
    <dc:title>${escapeXml(spec.title)}</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    ${renditionMeta}
  </metadata>
  <manifest>
    ${manifestItems}
  </manifest>
  <spine>
    ${spineItems}
  </spine>
</package>`

  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
        ${navLinks}
      </ol>
    </nav>
  </body>
</html>`

  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`

  const zipBytes = buildStoredZip([
    { path: 'mimetype', data: 'application/epub+zip' },
    { path: 'META-INF/container.xml', data: container },
    { path: 'OEBPS/content.opf', data: opf },
    { path: 'OEBPS/nav.xhtml', data: nav },
    ...spec.spine.map((item) => ({ path: `OEBPS/${item.href}`, data: item.content })),
    ...(spec.extras ?? []).map((item) => ({ path: `OEBPS/${item.href}`, data: item.content })),
  ])

  const buffer = new ArrayBuffer(zipBytes.byteLength)
  new Uint8Array(buffer).set(zipBytes)
  return new File([buffer], 'smoke.epub', { type: 'application/epub+zip' })
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function settled(): Promise<void> {
  await nextFrame()
  await nextFrame()
}

async function waitFor<T>(
  what: string,
  check: () => T | null | undefined | false,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value) return value
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function currentDoc(engine: ReaderEngine): Document {
  const doc = engine.view.renderer?.getContents()[0]?.doc
  if (!doc) throw new Error('No active reader document')
  return doc
}

async function withEngine<T>(epub: File, run: (engine: ReaderEngine) => Promise<T>): Promise<T> {
  const host = document.getElementById('reader-host')
  if (!host) throw new Error('Missing #reader-host')
  host.replaceChildren()
  const engine = new ReaderEngine(host)
  const layout = computeLayout({ width: 1280, height: 800, fontPx: 19, spacing: 'default' })
  const styles = readerStyles({
    fontPx: 19,
    lineHeight: layout.lineHeight,
    theme: THEMES.paper,
    hyphenate: false,
    pageHeight: layout.pageHeight,
  })
  engine.applyLayout(layout, styles)
  try {
    await engine.open(epub)
    if (engine.fixedLayout) engine.applyLayout(layout, styles)
    await waitFor('initial reader document', () => engine.view.renderer?.getContents()[0]?.doc)
    await settled()
    return await run(engine)
  } finally {
    engine.close()
    host.replaceChildren()
  }
}

function xhtml(headExtra: string, body: string, title = 'Chapter'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head>
    <meta charset="UTF-8"/>
    <title>${escapeXml(title)}</title>
    ${headExtra}
  </head>
  <body>
    ${body}
  </body>
</html>`
}

async function scenarioReflowableNavigation() {
  const paragraphs = Array.from(
    { length: 40 },
    (_, i) =>
      `<p>paragraph ${i + 1}: ishmael-marker some years ago never mind how long precisely having little or no money in my purse i thought i would sail about a little and see the watery part of the world.</p>`,
  ).join('\n')

  const epub = buildSyntheticEpub({
    title: 'smoke-reflowable',
    spine: [
      {
        id: 'ch1',
        href: 'ch1.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'chapter-1',
        content: xhtml('', `<h1>chapter-1</h1>${paragraphs}`, 'chapter-1'),
      },
      {
        id: 'ch2',
        href: 'ch2.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'chapter-2',
        content: xhtml(
          '',
          `<h1>chapter-2-arrival</h1><p>second chapter synthetic reflowable book content.</p>`,
          'chapter-2',
        ),
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const startLoc = await waitFor('initial location', () => engine.location)
    const ch1Text = currentDoc(engine).body?.textContent ?? ''
    await engine.turn('next')
    await settled()
    const afterTurnLoc = await waitFor('next-page location', () =>
      engine.location &&
      (engine.location.cfi !== startLoc.cfi || engine.location.page !== startLoc.page)
        ? engine.location
        : null,
    )

    await engine.goTo(1)
    await settled()
    const ch2Loc = await waitFor('chapter 2 location', () =>
      engine.location?.sectionIndex === 1 ? engine.location : null,
    )
    const ch2Text = currentDoc(engine).body?.textContent ?? ''

    return {
      initialSection: startLoc.sectionIndex,
      initialPage: startLoc.page ?? 0,
      pagesInChapter1: startLoc.pages ?? 0,
      turnChangedCfi: afterTurnLoc.cfi !== startLoc.cfi,
      afterTurnPage: afterTurnLoc.page ?? 0,
      ch1Rendered: ch1Text.includes('ishmael-marker'),
      ch2Section: ch2Loc.sectionIndex,
      ch2Rendered: ch2Text.includes('chapter-2-arrival'),
    }
  })
}

async function scenarioSvgSpineAndImage() {
  const plateSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120">
  <script>window.__svgSpineExec = 1;</script>
  <rect id="plate-rect" x="10" y="10" width="220" height="100" fill="#2a6f97" onclick="window.__svgClick = 1"/>
  <text x="24" y="68" fill="#ffffff" font-size="20">SVG Spine Plate</text>
</svg>`

  const diagramSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 80" width="160" height="80">
  <script>window.__svgImgExec = 1;</script>
  <rect x="0" y="0" width="160" height="80" fill="#4f772d"/>
  <circle cx="80" cy="40" r="26" fill="#ecf39e"/>
</svg>`

  const sanitizedRaw = String(transformContent(plateSvg, 'image/svg+xml'))
  const parsedSanitized = new DOMParser().parseFromString(sanitizedRaw, 'image/svg+xml')

  // Standalone SVG spine items use fixed-layout (rendition:layout="pre-paginated"),
  // matching EPUB 3 SVG-in-spine books such as idpf-svg-in-spine.epub.
  const svgSpineEpub = buildSyntheticEpub({
    title: 'smoke-svg-spine',
    fixedLayout: true,
    spine: [
      {
        id: 'plate',
        href: 'plate.svg',
        mediaType: 'image/svg+xml',
        title: 'plate',
        content: plateSvg,
      },
    ],
  })

  const spineSummary = await withEngine(svgSpineEpub, async (engine) => {
    const svgDoc = await waitFor(
      'standalone SVG spine document',
      () =>
        engine.view.renderer
          ?.getContents()
          .find((c) => c.doc?.documentElement?.localName.toLowerCase() === 'svg')?.doc,
    )
    const rect = svgDoc.getElementById('plate-rect')
    const svgWin = svgDoc.defaultView as (Window & { __svgSpineExec?: unknown }) | null
    return {
      rootTag: svgDoc.documentElement?.localName.toLowerCase() ?? '',
      parserErrors: svgDoc.getElementsByTagName('parsererror').length,
      metaCount: svgDoc.getElementsByTagName('meta').length,
      scriptCount: svgDoc.getElementsByTagName('script').length,
      hasOnclick: rect?.hasAttribute('onclick') ?? true,
      scriptExecuted: svgWin?.__svgSpineExec !== undefined,
      rectRendered: (rect?.getBoundingClientRect().width ?? 0) > 0,
    }
  })

  const svgImgEpub = buildSyntheticEpub({
    title: 'smoke-svg-img',
    spine: [
      {
        id: 'ch1',
        href: 'ch1.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'chapter-svg-image',
        content: xhtml(
          '',
          `<h1>svg-image-chapter</h1><p><img id="diagram-img" src="diagram.svg" alt="diagram" width="160" height="80"/></p>`,
          'chapter-svg-image',
        ),
      },
    ],
    extras: [
      {
        id: 'diagram',
        href: 'diagram.svg',
        mediaType: 'image/svg+xml',
        content: diagramSvg,
      },
    ],
  })

  const imgSummary = await withEngine(svgImgEpub, async (engine) => {
    const chDoc = await waitFor(
      'chapter with diagram img',
      () =>
        engine.view.renderer?.getContents().find((c) => c.doc?.getElementById('diagram-img'))?.doc,
    )
    const img = chDoc.getElementById('diagram-img') as HTMLImageElement
    await waitFor('SVG image load', () => img.complete && img.naturalWidth > 0)
    return {
      imgComplete: img.complete,
      imgNaturalWidth: img.naturalWidth,
      imgNaturalHeight: img.naturalHeight,
    }
  })

  return {
    ...spineSummary,
    transformValidXml: parsedSanitized.getElementsByTagName('parsererror').length === 0,
    transformMetaCount: parsedSanitized.getElementsByTagName('meta').length,
    transformScriptCount: parsedSanitized.getElementsByTagName('script').length,
    ...imgSummary,
  }
}

async function scenarioFixedLayout() {
  const pageContent = xhtml(
    `<meta name="viewport" content="width=600, height=800"/>
    <style>
      body { margin: 0; width: 600px; height: 800px; }
      .fxl-title { font-size: 32px; }
      .fxl-fixed { position: fixed; top: 0; left: 0; width: 100%; }
    </style>`,
    `<h1 class="fxl-title">fxl-title</h1><div class="fxl-fixed">fxl-banner</div>`,
    'fixed-page',
  )

  const epub = buildSyntheticEpub({
    title: 'smoke-fixed-layout',
    fixedLayout: true,
    spine: [
      {
        id: 'p1',
        href: 'p1.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'page-1',
        content: pageContent,
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const doc = await waitFor(
      'fixed-layout page document',
      () =>
        engine.view.renderer?.getContents().find((c) => c.doc?.querySelector('.fxl-title'))?.doc,
    )
    const win = doc.defaultView
    if (!win) throw new Error('Fixed-layout document missing defaultView')
    const titleEl = doc.querySelector('.fxl-title')
    const fixedEl = doc.querySelector('.fxl-fixed')
    if (!titleEl || !fixedEl) throw new Error('Fixed-layout elements missing')
    return {
      isFixedLayout: engine.fixedLayout,
      titleFontSize: win.getComputedStyle(titleEl).fontSize,
      bannerPosition: win.getComputedStyle(fixedEl).position,
    }
  })
}

async function scenarioHostileCssAndCsp() {
  const hostileContent = xhtml(
    `<style>
      .smuggled {
        position: -/**/webkit-sticky;
        position: fixed;
        background-image: url("https://evil.example/pixel.png");
      }
    </style>
    <script>window.__hostileRan = true;</script>`,
    `<div class="smuggled">hostile-css-csp-probe</div>`,
    'hostile',
  )

  const transformed = String(transformContent(hostileContent, 'application/xhtml+xml'))
  const transformedDoc = new DOMParser().parseFromString(transformed, 'application/xhtml+xml')
  const transformedFirstHead = transformedDoc.head?.firstElementChild
  const transformedCspFirstInHead =
    transformedFirstHead?.localName.toLowerCase() === 'meta' &&
    transformedFirstHead.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
    transformedFirstHead.getAttribute('content') === BOOK_DOCUMENT_CSP

  const epub = buildSyntheticEpub({
    title: 'smoke-hostile-content',
    spine: [
      {
        id: 'hostile',
        href: 'hostile.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'hostile',
        content: hostileContent,
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const doc = currentDoc(engine)
    const win = doc.defaultView as (Window & { __hostileRan?: unknown }) | null
    if (!win) throw new Error('Hostile document missing defaultView')
    const headChildren = Array.from(doc.head?.children ?? [])
    const cspIndex = headChildren.findIndex(
      (el) =>
        el.localName.toLowerCase() === 'meta' &&
        el.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
        el.getAttribute('content') === BOOK_DOCUMENT_CSP,
    )
    const liveCspPresent = cspIndex >= 0
    const liveCspBeforeBookHeadNodes =
      liveCspPresent &&
      headChildren.every((el, idx) => {
        if (idx === cspIndex) return true
        const tag = el.localName.toLowerCase()
        const isBookNode =
          tag === 'meta' ||
          tag === 'link' ||
          tag === 'script' ||
          (tag === 'style' && el.hasAttribute('data-linen-book'))
        return !isBookNode || cspIndex < idx
      })
    const smuggled = doc.querySelector('.smuggled')
    if (!smuggled) throw new Error('Missing .smuggled element')
    const computed = win.getComputedStyle(smuggled)
    const bookStyleText = Array.from(doc.querySelectorAll('style[data-linen-book]'))
      .map((el) => el.textContent ?? '')
      .join('\n')

    return {
      transformedCspFirstInHead,
      liveCspPresent,
      liveCspBeforeBookHeadNodes,
      computedPosition: computed.position,
      computedBackgroundImage: computed.backgroundImage,
      styleMentionsRemoteHost: bookStyleText.includes('evil.example'),
      styleMentionsSticky:
        /-webkit-sticky/i.test(bookStyleText) ||
        /position:\s*(?:fixed|sticky)\b/i.test(bookStyleText),
      scriptExecuted: win.__hostileRan !== undefined,
    }
  })
}

async function scenarioMalformedFootnoteHref() {
  const content = xhtml(
    '',
    `<h1>notes-chapter</h1>
    <p>first note with malformed percent escape<a epub:type="noteref" href="#bad%ZZ">1</a> and second valid note<a epub:type="noteref" href="#fn-ok">2</a>.</p>
    <aside id="fn-ok" epub:type="footnote"><p>valid footnote hidden from flow.</p></aside>`,
    'notes',
  )

  const epub = buildSyntheticEpub({
    title: 'smoke-malformed-footnote',
    spine: [
      {
        id: 'notes',
        href: 'notes.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'notes',
        content,
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const doc = currentDoc(engine)
    const win = doc.defaultView
    if (!win) throw new Error('Notes document missing defaultView')
    const aside = doc.getElementById('fn-ok')
    if (!aside) throw new Error('Missing valid footnote aside')
    return {
      renderedHeading: doc.querySelector('h1')?.textContent ?? '',
      validFootnoteMarkedHidden: aside.hasAttribute('data-linen-footnote'),
      validFootnoteDisplay: win.getComputedStyle(aside).display,
    }
  })
}

async function scenarioChunkedCrossRealmAnchor() {
  // Exceeds CHUNK_THRESHOLD_BYTES (1_000_000) so ReaderEngine enables L16 chunking.
  const filler =
    'long narrative sentence repeated to exercise chapter chunking cleanly across iframe realms without stalling layout. '.repeat(
      5,
    )
  const parts: string[] = ['<h1>chunked-long-chapter</h1>']
  for (let i = 0; i < 1_750; i++) {
    parts.push(`<p>block-${i}: ${filler}</p>`)
  }
  parts.push(
    `<p id="late-anchor">cross-realm anchor landed cleanly at the tail of the chapter.</p>`,
  )
  for (let i = 0; i < 150; i++) {
    parts.push(`<p>tail-${i}: ${filler}</p>`)
  }

  const epub = buildSyntheticEpub({
    title: 'smoke-chunked-chapter',
    spine: [
      {
        id: 'long',
        href: 'long.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'chunked-long-chapter',
        content: xhtml('', parts.join('\n'), 'chunked-long-chapter'),
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const doc = currentDoc(engine)
    const win = doc.defaultView
    if (!win) throw new Error('Chunked document missing defaultView')
    const anchor = doc.getElementById('late-anchor')
    if (!anchor) throw new Error('Missing #late-anchor')
    const hiddenInitially = anchor.hasAttribute('data-linen-hidden')
    const initialApproximate = engine.location?.approximate ?? false

    await engine.goTo('OEBPS/long.xhtml#late-anchor')
    await settled()

    const hiddenAfterGoTo = anchor.hasAttribute('data-linen-hidden')
    const displayAfterGoTo = win.getComputedStyle(anchor).display
    const sectionFractionAfter = engine.location?.sectionFraction ?? 0

    return {
      initialApproximate,
      hiddenInitially,
      hiddenAfterGoTo,
      displayAfterGoTo,
      sectionFractionAfter,
    }
  })
}

async function scenarioSearchRedosWatchdog() {
  // Repeated moderate backtracking blocks stay under JSC YARR's per-exec matchLimit
  // while wedging both V8 and JSC for > 8 s inside a single chapter unless killed.
  const evilChapter = `${'a'.repeat(23)}! ab `.repeat(200) + 'linen recovery needle in the deep.'
  const epub = buildSyntheticEpub({
    title: 'smoke-redos-search',
    spine: [
      {
        id: 'ch1',
        href: 'ch1.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'chapter-1',
        content: xhtml('', `<p>${evilChapter}</p>`, 'chapter-1'),
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    if (!engine.book) throw new Error('Book not opened')
    const search = new BookSearch('smoke-redos', engine.book, {
      watchdogMs: SEARCH_WATCHDOG_MS,
    })

    const runQuery = (query: string, regex: boolean) =>
      new Promise<SearchEvent[]>((resolve) => {
        const collected: SearchEvent[] = []
        search.search(
          query,
          0,
          (events) => {
            collected.push(...events)
            if (events.some((event) => event.type === 'done')) resolve(collected)
          },
          { regex },
        )
      })

    try {
      // Warm up extraction so the ReDoS timing measures worker termination + recovery.
      const warmup = await runQuery('recovery needle', false)
      const warmupHits = warmup.filter((event) => event.type === 'chapter').length

      const t0 = performance.now()
      const redosEvents = await runQuery('(a+)+b', true)
      const redosMs = Math.round(performance.now() - t0)
      const redosDone = redosEvents.findLast((event) => event.type === 'done')

      const followUpEvents = await runQuery('recovery needle', false)
      const followUpHits = followUpEvents.filter((event) => event.type === 'chapter')
      const followUpDone = followUpEvents.findLast((event) => event.type === 'done')

      return {
        watchdogMs: SEARCH_WATCHDOG_MS,
        warmupHits,
        redosTimedOut: redosDone?.type === 'done' && redosDone.timedOut === true,
        redosMs,
        recoveredHitCount: followUpHits.length,
        recoveredDoneClean: followUpDone?.type === 'done' && !followUpDone.timedOut,
      }
    } finally {
      search.close()
    }
  })
}

async function scenarioRubySelectionAndCopy() {
  const content = xhtml(
    '',
    `<p id="ruby-line">前<ruby>漢<rp>(</rp><rt>かん</rt><rp>)</rp></ruby>後</p>`,
    'ruby-chapter',
  )

  const epub = buildSyntheticEpub({
    title: 'smoke-ruby',
    spine: [
      {
        id: 'ruby',
        href: 'ruby.xhtml',
        mediaType: 'application/xhtml+xml',
        title: 'ruby',
        content,
      },
    ],
  })

  return withEngine(epub, async (engine) => {
    const doc = currentDoc(engine)
    const rt = doc.querySelector('rt')
    const rtText = rt?.firstChild
    if (!rt || !rtText || rtText.nodeType !== Node.TEXT_NODE) {
      throw new Error('Missing <rt> text node')
    }

    const selectionEvents: string[] = []
    const unsub = engine.onSelection((ev) => {
      if (ev) selectionEvents.push(ev.text)
    })

    try {
      const range = doc.createRange()
      range.setStart(rtText, 0)
      range.setEnd(rtText, rtText.textContent?.length ?? 0)
      const sel = doc.getSelection()
      if (!sel) throw new Error('Missing document selection')
      sel.removeAllRanges()
      sel.addRange(range)

      const selectionText = engine.selectionText
      doc.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await waitFor('selection event from <rt>', () => selectionEvents.length > 0)

      const copied = new Map<string, string>()
      const copyEvent = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(copyEvent, 'clipboardData', {
        value: {
          setData(type: string, value: string) {
            copied.set(type, value)
          },
        },
      })
      doc.dispatchEvent(copyEvent)

      const payload = rubyCopyPayload(extractText(doc.body), range)
      return {
        selectionText,
        reportedSelection: selectionEvents.at(-1) ?? '',
        copyPrevented: copyEvent.defaultPrevented,
        copiedPlain: copied.get('text/plain') ?? '',
        copiedHtml: copied.get('text/html') ?? '',
        payloadText: payload?.text ?? '',
        payloadHtml: payload?.html ?? '',
      }
    } finally {
      unsub()
    }
  })
}

export const readerSmokeApi = {
  scenarioReflowableNavigation,
  scenarioSvgSpineAndImage,
  scenarioFixedLayout,
  scenarioHostileCssAndCsp,
  scenarioMalformedFootnoteHref,
  scenarioChunkedCrossRealmAnchor,
  scenarioSearchRedosWatchdog,
  scenarioRubySelectionAndCopy,
}

declare global {
  interface Window {
    __LINEN_READER_SMOKE__?: typeof readerSmokeApi
  }
}

window.__LINEN_READER_SMOKE__ = readerSmokeApi
