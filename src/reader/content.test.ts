// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  injectDocumentCsp,
  isDisallowedUrl,
  markBookStyles,
  sanitizeCss,
  sanitizeDocumentStyles,
  sanitizeSvgDocument,
  transformContent,
} from './content'

describe('L14 CSS sanitiser', () => {
  it('neutralises fixed and sticky positioning', () => {
    expect(sanitizeCss('div{position:fixed;top:0} h1{position: sticky}')).toBe(
      'div{position: static;top:0} h1{position: static}',
    )
  })

  it('removes remote URLs and imports', () => {
    const css =
      '@import url(http://evil/x.css); @import "https://evil/y.css"; p{background:url("http://evil/bg.png")} q{background:url(img/ok.png)}'
    const out = sanitizeCss(css)
    expect(out).not.toMatch(/evil/)
    expect(out).toContain('url(img/ok.png)')
  })

  it('L13: converts absolute font sizes to rem', () => {
    expect(sanitizeCss('p{font-size:12px} h1{font-size: 18pt} small{font-size:.8em}')).toBe(
      'p{font-size: 0.75rem} h1{font-size: 1.5rem} small{font-size:.8em}',
    )
  })

  it('blocks comment, escape, and vendor-prefix bypasses', () => {
    expect(sanitizeCss('div { position: /**/ fixed; }')).toMatch(/position:\s*static/)
    expect(sanitizeCss('div { position: /**/ fixed; }')).not.toMatch(/fixed/i)

    const hexPos = sanitizeCss('div { p\\6fsition: \\66 ixed; }')
    expect(hexPos).toMatch(/position:\s*static/)
    expect(hexPos).not.toMatch(/fixed|\\66/i)

    expect(sanitizeCss('h1 { position: -webkit-sticky; }')).toBe('h1 { position: static; }')

    const hexUrl = sanitizeCss("p { background: \\75rl('https://evil.test/x.png'); }")
    expect(hexUrl).not.toMatch(/evil\.test/)
    expect(hexUrl).toContain('none')

    const strEscUrl = sanitizeCss("p { background: url('\\68 ttps://evil.test/y.png'); }")
    expect(strEscUrl).not.toMatch(/evil\.test/)
    expect(strEscUrl).toContain('none')

    const advImports = sanitizeCss(
      '@im\\70 ort /**/ "https://evil.test/a.css"; @import /**/ url(\\68 ttps://evil.test/b.css); @import "chapter.css";',
    )
    expect(advImports).not.toMatch(/evil\.test/)
    expect(advImports).toContain('@import "chapter.css";')

    expect(sanitizeCss('p { background: url("https://evil.test/a)b.png"); }')).toBe(
      'p { background: none; }',
    )
    expect(sanitizeCss('p { background: url(http\\3a //evil.test/x.png); }')).toBe(
      'p { background: none; }',
    )
    expect(sanitizeCss('div { border: 1px/**/solid/**/red; }')).toBe(
      'div { border: 1px solid red; }',
    )
  })

  it('preserves custom properties, quoted strings, and escaped selectors', () => {
    expect(sanitizeCss(':root { --my-font-size: 14px; --position: fixed; }')).toBe(
      ':root { --my-font-size: 14px; --position: fixed; }',
    )
    expect(sanitizeCss('p::before { content: "font-size: 12px; position: fixed"; }')).toBe(
      'p::before { content: "font-size: 12px; position: fixed"; }',
    )
    expect(sanitizeCss('.fig\\.1 { width: 50%; }')).toBe('.fig\\.1 { width: 50%; }')
  })

  it('respects convertFontSize: false for fixed-layout and SVG styles', () => {
    const out = sanitizeCss(
      'p { font-size: 24px; line-height: 18pt; position: fixed; background: url("https://evil.test/a.png"); } h1 { font-size: 18pt; }',
      { convertFontSize: false },
    )
    expect(out).toContain('font-size: 24px')
    expect(out).toContain('font-size: 18pt')
    expect(out).toContain('position: static')
    expect(out).not.toMatch(/evil\.test/)
  })

  it('blocks @import url("data:text/css,...") and C0 control char URL bypasses', () => {
    const dataImport = sanitizeCss(
      '@import url("data:text/css,body{color:red}"); @import url(data:text/css,p{}); @import url("blob:null/sheet"); @import "local.css";',
    )
    expect(dataImport).not.toMatch(/data:text\/css/i)
    expect(dataImport).toContain('@import url("blob:null/sheet");')
    expect(dataImport).toContain('@import "local.css";')

    const c0Url = sanitizeCss('p { background: url("\\1 https://evil.test/x.png"); }')
    expect(c0Url).toBe('p { background: none; }')
    expect(sanitizeCss('p { background: url(\\1 https://evil.test/y.png); }')).toBe(
      'p { background: none; }',
    )
    expect(sanitizeCss('@import "\\1 https://evil.test/z.css"; p{color:red}')).toBe(' p{color:red}')
    expect(isDisallowedUrl('\u0001 https://evil.test/x.png', new Set(['blob', 'data']))).toBe(true)
    expect(isDisallowedUrl('\u0000//evil.test/x.png', new Set(['blob', 'data']))).toBe(true)
    expect(isDisallowedUrl('\u0001 data:image/png;base64,AA==', new Set(['blob', 'data']))).toBe(
      false,
    )
  })

  it('sanitises remote bare strings inside image-set() and -webkit-image-set()', () => {
    const out = sanitizeCss(
      [
        'p { background-image: image-set("https://evil.test/1x.png" 1x, "img/local.png" 2x, "data:image/png;base64,AA==" 3x, "blob:null/1" 4x, "linen-book:book/a.png" 5x); }',
        'q { background-image: -webkit-image-set("\\1 https://evil.test/a.png" type("image/png") 1x, url("https://evil.test/b.png") 2x); }',
        'r { background-image: \\69mage-set("\\68 ttps://evil.test/c.png" 1x); }',
        's::before { content: "https://example.com/kept"; }',
      ].join(' '),
    )
    expect(out).not.toMatch(/evil\.test/)
    expect(out).toContain('image-set("" 1x, "img/local.png" 2x, "data:image/png;base64,AA==" 3x')
    expect(out).toContain('"blob:null/1" 4x, "linen-book:book/a.png" 5x)')
    expect(out).toContain('-webkit-image-set("" type("image/png") 1x, none 2x)')
    expect(out).toContain('\\69mage-set("" 1x)')
    expect(out).toContain('content: "https://example.com/kept"')
  })

  it('preserves compound selectors across comments while separating merging tokens', () => {
    expect(sanitizeCss('.a/**/.b { color: red; }')).toBe('.a.b { color: red; }')
    expect(sanitizeCss('div/**/#main { color: red; }')).toBe('div#main { color: red; }')
    expect(sanitizeCss('a/**/[href] { color: red; }')).toBe('a[href] { color: red; }')
    expect(sanitizeCss('div/**/p { border: 1px/**/solid; margin: 0/**/auto; }')).toBe(
      'div p { border: 1px solid; margin: 0 auto; }',
    )
    expect(sanitizeCss('div { position:/**/fixed; }')).toBe('div { position: static; }')
    expect(sanitizeCss('div { background: url(https://evil.test/x.png)/**/no-repeat; }')).toBe(
      'div { background: none no-repeat; }',
    )
  })

  it('converts leading-plus font sizes and preserves @namespace declarations', () => {
    expect(sanitizeCss('p { font-size: +12px; } h1 { font-size: +18pt; }')).toBe(
      'p { font-size: 0.75rem; } h1 { font-size: 1.5rem; }',
    )
    const nsCss = [
      '@namespace url(http://www.w3.org/1999/xhtml);',
      '@namespace svg url("http://www.w3.org/2000/svg");',
      '@namespace epub "http://www.idpf.org/2007/ops";',
      'svg|text { fill: url(https://evil.test/x.svg#g); }',
    ].join('\n')
    const out = sanitizeCss(nsCss)
    expect(out).toContain('@namespace url(http://www.w3.org/1999/xhtml);')
    expect(out).toContain('@namespace svg url("http://www.w3.org/2000/svg");')
    expect(out).toContain('@namespace epub "http://www.idpf.org/2007/ops";')
    expect(out).toContain('svg|text { fill: none; }')
    expect(out).not.toMatch(/evil\.test/)

    // Malformed @namespace without semicolon must not shield a following block
    const smuggled = sanitizeCss(
      '@namespace foo { body { background: url(https://evil.test/s.png); } }',
    )
    expect(smuggled).not.toMatch(/evil\.test/)
    expect(smuggled).toContain('background: none')
  })
})

describe('documents', () => {
  it('sanitises <style> blocks and style attributes without mutating prose', () => {
    const html =
      '<html><head><style>div{position:fixed}</style></head><body><p style="position:fixed;font-size:32px">Use style="font-size: 12px" and style="position: fixed" in CSS.</p></body></html>'
    const out = sanitizeDocumentStyles(html)
    const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
    expect(doc.querySelector('style')?.textContent).toBe('div{position: static}')
    const p = doc.querySelector('p')
    expect(p?.getAttribute('style')).toBe('position: static;font-size: 2rem')
    expect(p?.textContent).toBe('Use style="font-size: 12px" and style="position: fixed" in CSS.')
  })

  it('injects the per-document CSP (D-E1)', () => {
    expect(injectDocumentCsp('<html><head><title>t</title></head></html>')).toMatch(
      /<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'/,
    )
    const noHead = injectDocumentCsp('<html><body/></html>')
    expect(noHead).toMatch(/<html(?:\s+xmlns="[^"]+")?><head><meta/)
    const parsed = new DOMParser().parseFromString(noHead, 'application/xhtml+xml')
    expect(parsed.querySelector('parsererror')).toBeNull()
  })

  it('handles self-closing <head/> and comment-wrapped <head> cleanly', () => {
    for (const src of [
      '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><p>a</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head /><body><p>a</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><!-- <head><title>fake</title></head> --><head><title>real</title></head><body><p>a</p></body></html>',
    ]) {
      const out = transformContent(src, 'application/xhtml+xml') as string
      const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
      expect(doc.querySelector('parsererror')).toBeNull()
      const heads = doc.querySelectorAll('head')
      expect(heads).toHaveLength(1)
      const first = heads[0].firstElementChild
      expect(first?.localName).toBe('meta')
      expect(first?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
      expect(first?.getAttribute('content')).toContain("default-src 'none'")
    }
  })

  it('repairs malformed or namespace-less XHTML via text/html and serialises as valid XML', () => {
    const broken =
      '<html><head><title>A & B</title><style>p{position:fixed;font-size:24px}</style></head><body><p>unclosed<br><p style="position:sticky">next</body></html>'
    const out = transformContent(broken, 'application/xhtml+xml') as string
    expect(out).toContain('Content-Security-Policy')
    const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(doc.querySelector('head')?.firstElementChild?.getAttribute('http-equiv')).toBe(
      'Content-Security-Policy',
    )
    expect(doc.querySelector('style')?.hasAttribute('data-linen-book')).toBe(true)
    expect(doc.querySelector('style')?.textContent).toContain('position: static')
    expect(doc.querySelector('style')?.textContent).toContain('font-size: 1.5rem')
    expect(doc.querySelectorAll('p')[1]?.getAttribute('style')).toBe('position: static')

    // Well-formed XML lacking xmlns falls back to HTML parsing but must still round-trip as XHTML.
    const noNs = '<html><head/><body><p>Hello</p></body></html>'
    const noNsOut = transformContent(noNs, 'application/xhtml+xml') as string
    const noNsDoc = new DOMParser().parseFromString(noNsOut, 'application/xhtml+xml')
    expect(noNsDoc.querySelector('parsererror')).toBeNull()
    expect(noNsDoc.querySelector('head')?.firstElementChild?.getAttribute('http-equiv')).toBe(
      'Content-Security-Policy',
    )
    expect(noNsDoc.querySelector('p')?.textContent).toBe('Hello')

    const html5 =
      '<!DOCTYPE html><html><head><style>div > p { color: red; }</style></head><body><p>ok</p></body></html>'
    const html5Out = transformContent(html5, 'text/html') as string
    expect(html5Out).toContain('div > p { color: red; }')
    expect(html5Out).not.toContain('&gt;')
  })

  it('marks only real <style> and stylesheet <link> elements without corrupting custom tags', () => {
    const html =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="a.css"/><link rel="icon" href="f.ico"/><style>p{}</style></head><body><style-sheet/><link-item/></body></html>'
    const out = markBookStyles(html)
    const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(doc.querySelector('style')?.hasAttribute('data-linen-book')).toBe(true)
    expect(doc.querySelector('link[rel="stylesheet"]')?.hasAttribute('data-linen-book')).toBe(true)
    expect(doc.querySelector('link[rel="icon"]')?.hasAttribute('data-linen-book')).toBe(false)
    expect(doc.querySelector('style-sheet')?.hasAttribute('data-linen-book')).toBe(false)
    expect(doc.querySelector('link-item')?.hasAttribute('data-linen-book')).toBe(false)
  })

  it('sanitises standalone image/svg+xml as valid XML without injecting <meta>', () => {
    const svg = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">',
      '  <style>text { font-size: 24px; position: fixed; background: url(https://evil.test/x.png); }</style>',
      '  <script>alert("xss")</script>',
      '  <foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>',
      '  <image href="https://evil.test/track.png" width="10" height="10"/>',
      '  <image xlink:href="http://evil.test/track2.png" width="10" height="10"/>',
      '  <image href="img/ok.png" onclick="alert(2)" style="font-size: 18pt; position: sticky" width="10" height="10"/>',
      '  <use xlink:href="#shape"/>',
      '</svg>',
    ].join('\n')

    const out = transformContent(svg, 'image/svg+xml') as string
    expect(out).not.toMatch(/<meta\b/i)
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(doc.documentElement.localName).toBe('svg')
    expect(doc.documentElement.hasAttribute('onload')).toBe(false)
    expect(doc.querySelector('script')).toBeNull()
    expect(doc.querySelector('foreignObject')).toBeNull()

    const images = doc.querySelectorAll('image')
    expect(images[0].hasAttribute('href')).toBe(false)
    expect(images[1].getAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBeNull()
    expect(images[2].getAttribute('href')).toBe('img/ok.png')
    expect(images[2].hasAttribute('onclick')).toBe(false)
    expect(images[2].getAttribute('style')).toContain('font-size: 18pt')
    expect(images[2].getAttribute('style')).toContain('position: static')
    expect(doc.querySelector('use')?.getAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBe(
      '#shape',
    )

    const style = doc.querySelector('style')
    expect(style?.hasAttribute('data-linen-book')).toBe(true)
    expect(style?.textContent).toContain('font-size: 24px')
    expect(style?.textContent).toContain('position: static')
    expect(style?.textContent).not.toMatch(/evil\.test/)

    // Unsafe data: and javascript: hrefs stripped; safe data:image/ kept; broken SVG fails closed
    const svg2 =
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"/><image href="data:text/html;base64,PHNjcmlwdD4xPC9zY3JpcHQ+"/><image href="data:image/png;base64,AA=="/></svg>'
    const doc2 = new DOMParser().parseFromString(
      transformContent(svg2, 'image/svg+xml') as string,
      'image/svg+xml',
    )
    expect(doc2.querySelector('a')?.hasAttribute('href')).toBe(false)
    expect(doc2.querySelectorAll('image')[0]?.hasAttribute('href')).toBe(false)
    expect(doc2.querySelectorAll('image')[1]?.getAttribute('href')).toBe(
      'data:image/png;base64,AA==',
    )

    const brokenSvg = transformContent('<svg><script>alert(1)</svg>', 'image/svg+xml') as string
    const brokenDoc = new DOMParser().parseFromString(brokenSvg, 'image/svg+xml')
    expect(brokenDoc.querySelector('parsererror')).toBeNull()
    expect(brokenDoc.querySelector('script')).toBeNull()
  })

  it('preserves px/pt font sizes for fixed-layout books while still neutralising position and remote URLs', () => {
    const xhtml =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><style>p{font-size:24px;position:fixed;background:url("https://evil.test/bg.png")}</style></head><body><p style="font-size:18pt;position:sticky">FXL</p></body></html>'
    const out = transformContent(xhtml, 'application/xhtml+xml', { fixedLayout: true }) as string
    const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(doc.head.firstElementChild?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    const style = doc.querySelector('style')
    expect(style?.hasAttribute('data-linen-book')).toBe(true)
    expect(style?.textContent).toContain('font-size:24px')
    expect(style?.textContent).toContain('position: static')
    expect(style?.textContent).not.toMatch(/evil\.test/)
    const pStyle = doc.querySelector('p')?.getAttribute('style') ?? ''
    expect(pStyle).toContain('font-size:18pt')
    expect(pStyle).toContain('position: static')

    const cssOut = transformContent(
      'p { font-size: 24px; font-size: 18pt; position: fixed; background: url(https://evil.test/x.png); }',
      'text/css',
      { fixedLayout: true },
    ) as string
    expect(cssOut).toContain('font-size: 24px')
    expect(cssOut).toContain('font-size: 18pt')
    expect(cssOut).toContain('position: static')
    expect(cssOut).not.toMatch(/evil\.test/)
  })

  it('detects XHTML-namespace <parsererror> (WebKit/Blink) in SVG and XHTML', () => {
    const webkitErr =
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><parsererror>error</parsererror><script>alert(1)</script></body></html>'
    expect(sanitizeSvgDocument(webkitErr)).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>')

    const xhtmlFallback = transformContent(webkitErr, 'application/xhtml+xml') as string
    // Repaired via text/html but still serialised as valid XHTML (no duplicate xmlns, self-closed <meta/>)
    expect(xhtmlFallback).toContain('<meta http-equiv="Content-Security-Policy"')
    expect(xhtmlFallback).toMatch(/<meta[^>]*\/>/)
    expect(xhtmlFallback.match(/xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/g)).toHaveLength(1)
    const reparsed = new DOMParser().parseFromString(xhtmlFallback, 'application/xhtml+xml')
    expect(reparsed.querySelector('head')?.firstElementChild?.getAttribute('http-equiv')).toBe(
      'Content-Security-Policy',
    )
  })

  it('strips SMIL/meta, unsafe URL attrs, paint url(...) in SVG while keeping xmlns:onix', () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:onix="http://ns.editeur.org/onix/3.0/reference" onload="alert(1)">',
      '  <set attributeName="href" to="https://evil.test/a.png"/>',
      '  <animate attributeName="href" values="https://evil.test/b.png"/>',
      '  <animateTransform attributeName="transform" type="rotate" from="0" to="360"/>',
      '  <animateMotion path="M0,0 L10,10"/>',
      '  <meta http-equiv="refresh" content="0;url=https://evil.test/"/>',
      '  <rect id="r1" onix:code="A1" fill="url(https://evil.test/p.svg#g)" stroke="\\75rl(https://evil.test/s.svg#g)" filter="url(#local-blur)"/>',
      '  <rect id="r2" fill="url(#local-grad)" clip-path="url(https://evil.test/c.svg#c)"/>',
      '  <image id="i1" href="&#x09;ht&#x0a;tps://evil.test/tab.png" poster="https://evil.test/p.png" srcset="img/1.png 1x, https://evil.test/2.png 2x" action="https://evil.test/a" formaction="https://evil.test/fa" data="https://evil.test/d"/>',
      '  <image id="i2" srcset="data:image/png;base64,AA== 1x, img/ok.png 2x" href="img/ok.png"/>',
      '</svg>',
    ].join('\n')

    const out = sanitizeSvgDocument(svg)
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(doc.documentElement.getAttribute('xmlns:onix')).toBe(
      'http://ns.editeur.org/onix/3.0/reference',
    )
    expect(doc.documentElement.hasAttribute('onload')).toBe(false)
    expect(doc.querySelector('set')).toBeNull()
    expect(doc.querySelector('animate')).toBeNull()
    expect(doc.querySelector('animateTransform')).toBeNull()
    expect(doc.querySelector('animateMotion')).toBeNull()
    expect(doc.querySelector('meta')).toBeNull()

    const r1 = doc.querySelector('#r1')
    expect(r1).not.toBeNull()
    expect(r1?.getAttributeNS('http://ns.editeur.org/onix/3.0/reference', 'code')).toBe('A1')
    expect(r1?.getAttribute('fill')).toBe('none')
    expect(r1?.getAttribute('stroke')).toBe('none')
    expect(r1?.getAttribute('filter')).toBe('url(#local-blur)')
    const r2 = doc.querySelector('#r2')
    expect(r2).not.toBeNull()
    expect(r2?.getAttribute('fill')).toBe('url(#local-grad)')
    expect(r2?.getAttribute('clip-path')).toBe('none')

    const i1 = doc.querySelector('#i1')
    expect(i1).not.toBeNull()
    expect(i1?.hasAttribute('href')).toBe(false)
    expect(i1?.hasAttribute('poster')).toBe(false)
    expect(i1?.hasAttribute('srcset')).toBe(false)
    expect(i1?.hasAttribute('action')).toBe(false)
    expect(i1?.hasAttribute('formaction')).toBe(false)
    expect(i1?.hasAttribute('data')).toBe(false)

    const i2 = doc.querySelector('#i2')
    expect(i2).not.toBeNull()
    expect(i2?.getAttribute('srcset')).toBe('data:image/png;base64,AA== 1x, img/ok.png 2x')
    expect(i2?.getAttribute('href')).toBe('img/ok.png')
    expect(out).not.toMatch(/evil\.test/)
  })

  it('repairs namespace-less XHTML via text/html into valid XML and preserves epub namespaces', () => {
    const noNs = '<html><head><title>t</title></head><body><p>hi</p></body></html>'
    const noNsOut = injectDocumentCsp(noNs)
    expect(noNsOut).toContain('<meta http-equiv="Content-Security-Policy"')
    expect(noNsOut).toMatch(/<meta[^>]*\/>/)
    const noNsDoc = new DOMParser().parseFromString(noNsOut, 'application/xhtml+xml')
    expect(noNsDoc.querySelector('parsererror')).toBeNull()
    expect(noNsDoc.querySelector('p')?.textContent).toBe('hi')

    const epubXhtml = [
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">',
      '  <head><title>Ch 1</title></head>',
      '  <body><section epub:type="chapter"><p>Hello</p></section></body>',
      '</html>',
    ].join('\n')
    const epubOut = transformContent(epubXhtml, 'application/xhtml+xml') as string
    const epubDoc = new DOMParser().parseFromString(epubOut, 'application/xhtml+xml')
    expect(epubDoc.querySelector('parsererror')).toBeNull()
    expect(epubDoc.documentElement.namespaceURI).toBe('http://www.w3.org/1999/xhtml')
    expect(epubDoc.documentElement.getAttribute('xmlns:epub')).toBe('http://www.idpf.org/2007/ops')
    expect(
      epubDoc.querySelector('section')?.getAttributeNS('http://www.idpf.org/2007/ops', 'type'),
    ).toBe('chapter')
    expect(epubDoc.head.firstElementChild?.getAttribute('http-equiv')).toBe(
      'Content-Security-Policy',
    )
  })

  it('handles prefixed <svg:svg> in XHTML without converting SVG [style] font-size while still converting <style>', () => {
    const xhtml = [
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:svg="http://www.w3.org/2000/svg">',
      '  <head><title>SVG</title></head>',
      '  <body>',
      '    <p style="font-size: 24px; position: fixed">prose</p>',
      '    <svg:svg viewBox="0 0 100 100">',
      '      <svg:style>p { font-size: 24px; position: fixed; }</svg:style>',
      '      <svg:text style="font-size: 24px; position: fixed">label</svg:text>',
      '    </svg:svg>',
      '  </body>',
      '</html>',
    ].join('\n')

    const out = transformContent(xhtml, 'application/xhtml+xml') as string
    const doc = new DOMParser().parseFromString(out, 'application/xhtml+xml')
    expect(doc.querySelector('parsererror')).toBeNull()

    const pStyle = doc.querySelector('p')?.getAttribute('style') ?? ''
    expect(pStyle).toContain('font-size: 1.5rem')
    expect(pStyle).toContain('position: static')

    const svgStyle = doc.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'style')[0]
    expect(svgStyle?.hasAttribute('data-linen-book')).toBe(true)
    expect(svgStyle?.textContent).toContain('font-size: 1.5rem')
    expect(svgStyle?.textContent).toContain('position: static')

    const svgText = doc.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'text')[0]
    expect(svgText?.getAttribute('style')).toContain('font-size: 24px')
    expect(svgText?.getAttribute('style')).toContain('position: static')
  })

  it('prevents CSS comment smuggling across delimiter tokens while keeping compound selectors intact', () => {
    const outSticky = sanitizeCss('p { position: -/**/webkit-sticky; }')
    expect(outSticky).not.toMatch(/-webkit-sticky/i)
    expect(outSticky).toContain('- webkit-sticky')

    const outImageSet = sanitizeCss(
      'p { background: -/**/webkit-image-set("https://evil.test/a.png" 1x); }',
    )
    expect(outImageSet).not.toMatch(/-webkit-image-set/i)
    expect(outImageSet).toContain('- webkit-image-set')

    const outImport = sanitizeCss('@/**/import url("data:text/css,body{color:red}");')
    expect(outImport).not.toMatch(/@import/i)
    expect(outImport).toContain('@ import')

    expect(sanitizeCss('p { margin: +/**/12px; padding: 10px -/**/5px; }')).toContain('+ 12px')
    expect(sanitizeCss('p { margin: +/**/12px; padding: 10px -/**/5px; }')).toContain('- 5px')
    expect(sanitizeCss('p { line-height: ./**/5; }')).toContain('. 5')
    expect(sanitizeCss('p { content: //**/*; }')).toContain('/ *')
    expect(sanitizeCss('p { content: //**/*; }')).not.toContain('/*')
    expect(sanitizeCss('.a/**/.b, div/**/#main, a/**/[href] { color: red; }')).toBe(
      '.a.b, div#main, a[href] { color: red; }',
    )
  })

  it('strips remote xml:base and marker URLs in standalone SVG', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.test/"><path marker="url(https://evil.test/m.svg#a)" d="M0 0"/></svg>'
    const out = transformContent(svg, 'image/svg+xml') as string
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml')
    expect(doc.querySelector('parsererror')).toBeNull()
    expect(
      doc.documentElement.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'base'),
    ).toBeNull()
    expect(doc.querySelector('path')?.getAttribute('marker')).toBe('none')
    expect(out).not.toMatch(/evil\.test/)
  })

  it('routes by media type and leaves binary data alone', () => {
    const blob = new Uint8Array([1])
    expect(transformContent(blob, 'image/png')).toBe(blob)
    expect(transformContent('p{position:fixed}', 'text/css')).toBe('p{position: static}')
    expect(transformContent('<html><head></head></html>', 'application/xhtml+xml')).toContain(
      'Content-Security-Policy',
    )
  })

  it('blocks unquoted url(/*) comment-skipping bypasses and preserves token separation after none', () => {
    const bypass =
      'a{x:url(/*)}b{position:fixed;font-size:40px;background:url(https://evil.example/x.png)}/*x*/'
    const out = sanitizeCss(bypass)
    expect(out).toContain('position: static')
    expect(out).toContain('font-size: 2.5rem')
    expect(out).not.toMatch(/position:\s*fixed/i)
    expect(out).not.toMatch(/evil\.example/)

    const inlineBypass =
      'background: url(a.png/*); position: fixed; font-size: 40px; background-image: url(https://evil.example/track.png); /* */'
    const inlineOut = sanitizeCss(inlineBypass)
    expect(inlineOut).toContain('position: static')
    expect(inlineOut).toContain('font-size: 2.5rem')
    expect(inlineOut).not.toMatch(/evil\.example/)

    expect(sanitizeCss('p{background:url("https://evil.test/a.png")no-repeat, #fff}')).toBe(
      'p{background:none no-repeat, #fff}',
    )
  })

  it('strips <?xml-stylesheet?> processing instructions and binds/drops unbound prefixes in XHTML fallback', () => {
    const svgWithPi =
      '<?xml version="1.0"?><?xml-stylesheet type="text/css" href="https://evil.example/leak.css"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'
    const svgOut = sanitizeSvgDocument(svgWithPi)
    expect(svgOut).not.toMatch(/xml-stylesheet|evil\.example/)
    expect(
      new DOMParser().parseFromString(svgOut, 'image/svg+xml').querySelector('parsererror'),
    ).toBeNull()

    const xhtmlUnbound =
      '<html><head><title>t</title></head><body><p>a &nbsp; b</p><aside epub:type="footnote" bogus:attr="1">fn</aside></body></html>'
    const xhtmlOut = transformContent(xhtmlUnbound, 'application/xhtml+xml') as string
    const xhtmlDoc = new DOMParser().parseFromString(xhtmlOut, 'application/xhtml+xml')
    expect(xhtmlDoc.querySelector('parsererror')).toBeNull()
    expect(
      xhtmlDoc.querySelector('aside')?.getAttributeNS('http://www.idpf.org/2007/ops', 'type'),
    ).toBe('footnote')
    expect(xhtmlDoc.querySelector('aside')?.hasAttribute('bogus:attr')).toBe(false)
  })
})
