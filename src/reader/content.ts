// Transforms applied to book content before foliate-js turns it into documents
// (plan §7.1, L13, L14, C5; decisions D-E1, D-X1).
//
// Book XML with entity declarations never gets here: the importer refuses it.

import {
  isDisallowedUrl,
  normalizeUrlCandidate,
  sanitizeCss,
  type CssSanitizeOptions,
} from './cssSanitize'

export { isDisallowedUrl, sanitizeCss, type CssSanitizeOptions }

/** Per-document CSP (D-E1), in addition to the app CSP that WebKit applies to blob documents. */
export const BOOK_DOCUMENT_CSP =
  "default-src 'none'; img-src blob: data: linen-book:; style-src blob: 'unsafe-inline'; font-src blob: data:; media-src blob: linen-book:"

export interface TransformOptions {
  /** Fixed-layout books (`rendition:layout="pre-paginated"`) preserve exact publisher pixel font sizes. */
  fixedLayout?: boolean
}

const PARSERERROR_NS = 'http://www.mozilla.org/newlayout/xml/parsererror.xml'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/'
const SVG_FORBIDDEN_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'set',
  'animate',
  'animatetransform',
  'animatemotion',
  'meta',
])
const SVG_URL_ATTRS = new Set(['href', 'src', 'poster', 'action', 'formaction', 'data', 'base'])
const SVG_PAINT_URL_ATTRS = new Set([
  'fill',
  'stroke',
  'clip-path',
  'mask',
  'filter',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'color-profile',
  'shape-outside',
])
const ALLOWED_SVG_SCHEMES = new Set(['blob', 'linen-book'])
const SAFE_SVG_DATA_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon);/i

function hasParserError(doc: Document): boolean {
  if (doc.getElementsByTagNameNS(PARSERERROR_NS, 'parsererror').length > 0) return true
  if (doc.getElementsByTagNameNS(XHTML_NS, 'parsererror').length > 0) return true
  const root = doc.documentElement
  return !root || root.localName.toLowerCase() === 'parsererror'
}

function parseHtmlOrXhtml(
  html: string,
  mime: 'application/xhtml+xml' | 'text/html',
): { doc: Document; xml: boolean } {
  const parser = new DOMParser()
  if (mime === 'application/xhtml+xml') {
    const doc = parser.parseFromString(html, 'application/xhtml+xml')
    if (!hasParserError(doc) && doc.documentElement?.namespaceURI === XHTML_NS) {
      return { doc, xml: true }
    }
  }
  return { doc: parser.parseFromString(html, 'text/html'), xml: false }
}

function serializeHtml(doc: Document): string {
  const dt = doc.doctype
  let doctype = ''
  if (dt) {
    const pub = dt.publicId ? ` PUBLIC "${dt.publicId}"` : ''
    const sys = dt.systemId ? `${dt.publicId ? '' : ' SYSTEM'} "${dt.systemId}"` : ''
    doctype = `<!DOCTYPE ${dt.name}${pub}${sys}>`
  }
  return doctype + (doc.documentElement?.outerHTML ?? '')
}

const STANDARD_XML_PREFIXES: Record<string, string> = {
  epub: 'http://www.idpf.org/2007/ops',
  xlink: 'http://www.w3.org/1999/xlink',
}

function stripProcessingInstructions(root: Node): void {
  const remove: Node[] = []
  const walk = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 7) remove.push(child)
      else if (child.hasChildNodes()) walk(child)
    }
  }
  walk(root)
  for (const pi of remove) pi.parentNode?.removeChild(pi)
}

function hasPrefixInScope(el: Element, prefix: string): boolean {
  const decl = `xmlns:${prefix}`
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute(decl)) return true
  }
  return false
}

function serializeDocument(doc: Document, asXml: boolean, fromHtml = false): string {
  if (!asXml) return serializeHtml(doc)
  if (fromHtml) {
    // HTML parsing stores literal `xmlns="..."` in the null namespace while XMLSerializer
    // also emits `xmlns` from `namespaceURI`; drop redundant null-namespace copies so
    // the output never contains duplicate `xmlns` attributes.
    for (const el of doc.querySelectorAll('[xmlns]')) {
      if (el.getAttributeNS(null, 'xmlns') === el.namespaceURI) {
        el.removeAttributeNS(null, 'xmlns')
      }
    }
    // Bind standard EPUB/XLink prefixes or drop unknown unbound `prefix:attr` attributes
    // so XMLSerializer output always reparses cleanly as application/xhtml+xml.
    const root = doc.documentElement
    if (root) {
      for (const el of doc.getElementsByTagName('*')) {
        for (const attr of Array.from(el.attributes)) {
          const colon = attr.name.indexOf(':')
          if (colon <= 0) continue
          const prefix = attr.name.slice(0, colon)
          if (prefix === 'xml' || prefix === 'xmlns') continue
          if (hasPrefixInScope(el, prefix)) continue
          const stdNs = STANDARD_XML_PREFIXES[prefix]
          if (stdNs) {
            root.setAttribute(`xmlns:${prefix}`, stdNs)
          } else {
            el.removeAttributeNode(attr)
          }
        }
      }
    }
  }
  return new XMLSerializer().serializeToString(doc)
}

function isDisallowedSvgUrl(raw: string): boolean {
  const cleaned = normalizeUrlCandidate(raw)
  if (!cleaned) return false
  if (SAFE_SVG_DATA_RE.test(cleaned)) return false
  return isDisallowedUrl(cleaned, ALLOWED_SVG_SCHEMES)
}

function hasDisallowedSrcset(value: string): boolean {
  let i = 0
  const n = value.length
  while (i < n) {
    while (i < n && (value.charCodeAt(i) <= 0x20 || value[i] === ',')) i++
    if (i >= n) break
    const urlStart = i
    while (i < n && value.charCodeAt(i) > 0x20) i++
    let url = value.slice(urlStart, i)
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      let parenDepth = 0
      while (i < n) {
        const ch = value[i]
        if (ch === '(') parenDepth++
        else if (ch === ')' && parenDepth > 0) parenDepth--
        else if (ch === ',' && parenDepth === 0) {
          i++
          break
        }
        i++
      }
    }
    if (isDisallowedSvgUrl(url)) return true
    if (!normalizeUrlCandidate(url).toLowerCase().startsWith('data:') && url.includes(',')) {
      for (const part of url.split(',')) {
        if (isDisallowedSvgUrl(part)) return true
      }
    }
  }
  return false
}

function injectCspInDocument(doc: Document, xml: boolean): void {
  const root = doc.documentElement
  if (!root) return
  const ns = root.namespaceURI
  const createEl = (tag: string) => (xml ? doc.createElementNS(ns, tag) : doc.createElement(tag))

  let head: Element | null = doc.head ?? null
  if (!head) {
    for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
      if (child.localName.toLowerCase() === 'head') {
        head = child
        break
      }
    }
  }
  if (!head && root.localName.toLowerCase() === 'head') head = root
  if (!head) {
    head = createEl('head')
    root.insertBefore(head, root.firstChild)
  }

  const first = head.firstElementChild
  if (
    first?.localName.toLowerCase() === 'meta' &&
    first.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
    first.getAttribute('content') === BOOK_DOCUMENT_CSP
  ) {
    return
  }

  const meta = createEl('meta')
  meta.setAttribute('http-equiv', 'Content-Security-Policy')
  meta.setAttribute('content', BOOK_DOCUMENT_CSP)
  head.insertBefore(meta, head.firstChild)
}

function isInsideSvg(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.namespaceURI === SVG_NS || cur.localName.toLowerCase() === 'svg') return true
  }
  return false
}

function sanitizeStylesInDocument(doc: Document, convertFontSize: boolean): void {
  const hasSvg =
    convertFontSize &&
    (doc.getElementsByTagNameNS(SVG_NS, 'svg').length > 0 ||
      doc.getElementsByTagName('svg').length > 0)
  // `<style>` inside inline `<svg>` in XHTML still applies document-wide, so L13
  // font-size conversion intentionally applies to all `<style>` elements here.
  for (const el of doc.getElementsByTagNameNS('*', 'style')) {
    const raw = el.textContent
    if (!raw) continue
    el.textContent = sanitizeCss(raw, { convertFontSize })
  }
  for (const el of doc.querySelectorAll('[style]')) {
    const raw = el.getAttribute('style')
    if (!raw) continue
    const insideSvg = hasSvg && isInsideSvg(el)
    el.setAttribute('style', sanitizeCss(raw, { convertFontSize: convertFontSize && !insideSvg }))
  }
}

function markBookStylesInDocument(doc: Document): void {
  for (const el of doc.getElementsByTagNameNS('*', 'style')) {
    el.setAttribute('data-linen-book', '')
  }
  for (const el of doc.getElementsByTagNameNS('*', 'link')) {
    const rel = el.getAttribute('rel') ?? ''
    if (rel.trim().toLowerCase().split(/\s+/).includes('stylesheet')) {
      el.setAttribute('data-linen-book', '')
    }
  }
}

/** Inject the per-document CSP `<meta>` as the first child of the real `<head>` (D-E1). */
export function injectDocumentCsp(html: string): string {
  const { doc, xml } = parseHtmlOrXhtml(html, 'application/xhtml+xml')
  injectCspInDocument(doc, xml)
  return serializeDocument(doc, true, !xml)
}

/** Apply `sanitizeCss` to `<style>` elements and `style` attributes without touching prose. */
export function sanitizeDocumentStyles(html: string, opts?: TransformOptions): string {
  const { doc, xml } = parseHtmlOrXhtml(html, 'application/xhtml+xml')
  sanitizeStylesInDocument(doc, !opts?.fixedLayout)
  return serializeDocument(doc, true, !xml)
}

/**
 * C5: mark the book's own stylesheets, so Publisher styles “Off” can turn them
 * off in place (the reader's and foliate's style elements carry no mark).
 */
export function markBookStyles(html: string): string {
  const { doc, xml } = parseHtmlOrXhtml(html, 'application/xhtml+xml')
  markBookStylesInDocument(doc)
  return serializeDocument(doc, true, !xml)
}

/**
 * Sanitise standalone `image/svg+xml` without injecting `<meta>` (keeps XML valid):
 * strips `<script>`, `<foreignObject>`, SMIL animation elements, embedded frame/object/meta tags,
 * `on*` handlers, remote/unsafe URL attributes, and remote `url(...)` paint attributes;
 * sanitises styles with `convertFontSize: false` and marks `<style>`.
 */
export function sanitizeSvgDocument(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, 'image/svg+xml')
  if (hasParserError(doc)) return `<svg xmlns="${SVG_NS}"/>`
  stripProcessingInstructions(doc)

  const elements = Array.from(doc.getElementsByTagName('*'))
  for (const el of elements) {
    if (!el.isConnected) continue
    const tag = el.localName.toLowerCase()
    if (SVG_FORBIDDEN_TAGS.has(tag)) {
      el.remove()
      continue
    }

    for (const attr of Array.from(el.attributes)) {
      const nameLower = attr.name.toLowerCase()
      if (
        attr.namespaceURI === XMLNS_NS ||
        nameLower === 'xmlns' ||
        nameLower.startsWith('xmlns:')
      ) {
        continue
      }
      const local = attr.localName.toLowerCase()
      if (local.startsWith('on')) {
        el.removeAttributeNode(attr)
        continue
      }
      if (local === 'srcset') {
        if (hasDisallowedSrcset(attr.value)) el.removeAttributeNode(attr)
        continue
      }
      if (SVG_URL_ATTRS.has(local)) {
        if (isDisallowedSvgUrl(attr.value)) el.removeAttributeNode(attr)
        continue
      }
      if (
        SVG_PAINT_URL_ATTRS.has(local) &&
        (/url/i.test(attr.value) || attr.value.includes('\\'))
      ) {
        attr.value = sanitizeCss(attr.value, { convertFontSize: false })
      }
    }

    if (tag === 'style') {
      if (el.textContent) el.textContent = sanitizeCss(el.textContent, { convertFontSize: false })
      el.setAttribute('data-linen-book', '')
    }
    const inlineStyle = el.getAttribute('style')
    if (inlineStyle) {
      el.setAttribute('style', sanitizeCss(inlineStyle, { convertFontSize: false }))
    }
  }

  return new XMLSerializer().serializeToString(doc)
}

/** Parse, sanitise styles, mark book stylesheets, and inject per-document CSP in a single DOM pass. */
export function sanitizeHtmlDocument(
  html: string,
  mime: 'application/xhtml+xml' | 'text/html',
  opts?: TransformOptions,
): string {
  const { doc, xml } = parseHtmlOrXhtml(html, mime)
  if (xml) stripProcessingInstructions(doc)
  sanitizeStylesInDocument(doc, !opts?.fixedLayout)
  markBookStylesInDocument(doc)
  injectCspInDocument(doc, xml)
  return serializeDocument(doc, mime === 'application/xhtml+xml', !xml)
}

/** foliate-js `transformTarget` hook: everything the WebView will parse passes through here. */
export function transformContent(data: unknown, type: string, opts?: TransformOptions): unknown {
  if (typeof data !== 'string') return data
  const mime = type.toLowerCase()
  if (mime.includes('css')) return sanitizeCss(data, { convertFontSize: !opts?.fixedLayout })
  if (mime.includes('svg')) return sanitizeSvgDocument(data)
  if (mime.includes('xhtml')) return sanitizeHtmlDocument(data, 'application/xhtml+xml', opts)
  if (mime.includes('html')) return sanitizeHtmlDocument(data, 'text/html', opts)
  return data
}
