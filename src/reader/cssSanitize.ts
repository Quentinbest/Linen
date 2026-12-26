// Zero-dependency CSS token scanner for book stylesheets and inline styles
// (plan §7.1, L13, L14).

export interface CssSanitizeOptions {
  /** Convert absolute `px`/`pt` font sizes to `rem` (L13). Defaults to `true`. */
  convertFontSize?: boolean
}

type CssToken =
  | { kind: 'comment' }
  | { kind: 'space'; raw: string }
  | { kind: 'string'; raw: string }
  | { kind: 'at-keyword'; raw: string; name: string }
  | { kind: 'url'; raw: string; decoded: string; remote: boolean }
  | { kind: 'ident'; raw: string; value: string }
  | { kind: 'number'; raw: string }
  | { kind: 'dimension'; raw: string; num: number; unit: string }
  | { kind: 'punct'; raw: string }
  | { kind: 'other'; raw: string }

const PX_PER_REM = 16
const ALLOWED_CSS_SCHEMES = new Set(['blob', 'data', 'linen-book'])
const ALLOWED_IMPORT_SCHEMES = new Set(['blob', 'linen-book'])
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12
}

function isNewline(c: number): boolean {
  return c === 10 || c === 13 || c === 12
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57
}

function isHex(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

function isNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80
}

function isNameChar(c: number): boolean {
  return isNameStart(c) || isDigit(c) || c === 45
}

function isValidEscape(s: string, i: number): boolean {
  return s.charCodeAt(i) === 92 && i + 1 < s.length && !isNewline(s.charCodeAt(i + 1))
}

function startsIdent(s: string, i: number): boolean {
  if (i >= s.length) return false
  const c = s.charCodeAt(i)
  if (isNameStart(c)) return true
  if (c === 92) return isValidEscape(s, i)
  if (c === 45) {
    if (i + 1 >= s.length) return false
    const c2 = s.charCodeAt(i + 1)
    return isNameStart(c2) || c2 === 45 || isValidEscape(s, i + 1)
  }
  return false
}

function startsNumber(s: string, i: number): boolean {
  if (i >= s.length) return false
  let idx = i
  if (s.charCodeAt(idx) === 43) idx++
  if (idx >= s.length) return false
  const c = s.charCodeAt(idx)
  if (isDigit(c)) return true
  return c === 46 && idx + 1 < s.length && isDigit(s.charCodeAt(idx + 1))
}

/** Decode CSS Syntax Level 3 backslash escapes (`\XXXXXX ` and `\<char>`). */
export function unescapeCss(raw: string, isString = false): string {
  if (!raw.includes('\\')) return raw
  let out = ''
  let i = 0
  while (i < raw.length) {
    if (raw.charCodeAt(i) !== 92) {
      out += raw[i++]
      continue
    }
    if (i + 1 >= raw.length) {
      out += '\uFFFD'
      break
    }
    const next = raw.charCodeAt(i + 1)
    if (isString && isNewline(next)) {
      i += next === 13 && raw.charCodeAt(i + 2) === 10 ? 3 : 2
      continue
    }
    if (isHex(next)) {
      let j = i + 1
      const maxEnd = Math.min(raw.length, i + 7)
      while (j < maxEnd && isHex(raw.charCodeAt(j))) j++
      const cp = parseInt(raw.slice(i + 1, j), 16)
      out +=
        cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
          ? '\uFFFD'
          : String.fromCodePoint(cp)
      if (j < raw.length && isSpace(raw.charCodeAt(j))) {
        j += raw.charCodeAt(j) === 13 && raw.charCodeAt(j + 1) === 10 ? 2 : 1
      }
      i = j
      continue
    }
    out += raw[i + 1]
    i += 2
  }
  return out
}

function unquoteCssString(raw: string): string {
  const quote = raw[0]
  const inner = raw.length >= 2 && raw[raw.length - 1] === quote ? raw.slice(1, -1) : raw.slice(1)
  return unescapeCss(inner, true)
}

/** Remove ASCII tabs/newlines and trim leading/trailing C0 controls and spaces (WHATWG URL). */
export function normalizeUrlCandidate(rawUrl: string): string {
  const stripped = rawUrl.replace(/[\t\r\n]+/g, '')
  let start = 0
  let end = stripped.length
  while (start < end && stripped.charCodeAt(start) <= 0x20) start++
  while (end > start && stripped.charCodeAt(end - 1) <= 0x20) end--
  return stripped.slice(start, end)
}

/** True when a URL is protocol-relative (`//...`) or uses a scheme outside `allowedSchemes`. */
export function isDisallowedUrl(rawUrl: string, allowedSchemes: ReadonlySet<string>): boolean {
  const cleaned = normalizeUrlCandidate(rawUrl)
  if (!cleaned) return false
  if (cleaned.startsWith('//')) return true
  const match = SCHEME_RE.exec(cleaned)
  if (!match) return false
  return !allowedSchemes.has(match[1].toLowerCase())
}

function readEscapeEnd(s: string, i: number): number {
  let j = i + 1
  if (j >= s.length) return j
  if (isHex(s.charCodeAt(j))) {
    const maxEnd = Math.min(s.length, j + 6)
    while (j < maxEnd && isHex(s.charCodeAt(j))) j++
    if (j < s.length && isSpace(s.charCodeAt(j))) {
      j += s.charCodeAt(j) === 13 && s.charCodeAt(j + 1) === 10 ? 2 : 1
    }
    return j
  }
  return j + 1
}

function readIdentEnd(s: string, start: number): number {
  let i = start
  while (i < s.length) {
    const c = s.charCodeAt(i)
    if (isNameChar(c)) {
      i++
    } else if (isValidEscape(s, i)) {
      i = readEscapeEnd(s, i)
    } else {
      break
    }
  }
  return i
}

function readStringEnd(s: string, start: number): number {
  const quote = s.charCodeAt(start)
  let i = start + 1
  while (i < s.length) {
    const c = s.charCodeAt(i)
    if (c === 92) {
      if (i + 1 < s.length) {
        i += s.charCodeAt(i + 1) === 13 && s.charCodeAt(i + 2) === 10 ? 3 : 2
      } else {
        i++
      }
    } else if (c === quote) {
      return i + 1
    } else if (isNewline(c)) {
      return i
    } else {
      i++
    }
  }
  return i
}

function readCommentEnd(s: string, start: number): number {
  const end = s.indexOf('*/', start + 2)
  return end < 0 ? s.length : end + 2
}

function readUrlToken(
  s: string,
  start: number,
  openParenIdx: number,
): { token: CssToken; end: number } {
  let i = openParenIdx + 1
  // CSS Syntax Level 3 §4.3.4/§4.3.6: after `url(`, only whitespace is skipped before
  // deciding quoted vs unquoted URL; `/*` is literal URL text, never a comment.
  while (i < s.length && isSpace(s.charCodeAt(i))) i++

  let decoded: string
  if (i < s.length && (s.charCodeAt(i) === 34 || s.charCodeAt(i) === 39)) {
    const strEnd = readStringEnd(s, i)
    decoded = unquoteCssString(s.slice(i, strEnd))
    i = strEnd
    let depth = 1
    while (i < s.length && depth > 0) {
      const c = s.charCodeAt(i)
      if (c === 34 || c === 39) {
        i = readStringEnd(s, i)
      } else if (c === 47 && s.charCodeAt(i + 1) === 42) {
        i = readCommentEnd(s, i)
      } else if (c === 92 && i + 1 < s.length) {
        i += 2
      } else if (c === 40) {
        depth++
        i++
      } else if (c === 41) {
        depth--
        i++
      } else {
        i++
      }
    }
  } else {
    let body = ''
    while (i < s.length) {
      const c = s.charCodeAt(i)
      if (c === 41) {
        i++
        break
      }
      if (c === 92 && i + 1 < s.length) {
        const escEnd = readEscapeEnd(s, i)
        body += s.slice(i, escEnd)
        i = escEnd
      } else {
        body += s[i++]
      }
    }
    decoded = unescapeCss(body).trim()
  }

  return {
    token: {
      kind: 'url',
      raw: s.slice(start, i),
      decoded,
      remote: isDisallowedUrl(decoded, ALLOWED_CSS_SCHEMES),
    },
    end: i,
  }
}

function tokenizeCss(css: string): CssToken[] {
  const tokens: CssToken[] = []
  let i = 0
  const n = css.length

  while (i < n) {
    const c = css.charCodeAt(i)

    if (c === 47 && css.charCodeAt(i + 1) === 42) {
      i = readCommentEnd(css, i)
      tokens.push({ kind: 'comment' })
      continue
    }

    if (isSpace(c)) {
      const start = i
      while (i < n && isSpace(css.charCodeAt(i))) i++
      tokens.push({ kind: 'space', raw: css.slice(start, i) })
      continue
    }

    if (c === 34 || c === 39) {
      const end = readStringEnd(css, i)
      tokens.push({ kind: 'string', raw: css.slice(i, end) })
      i = end
      continue
    }

    if (c === 64 && startsIdent(css, i + 1)) {
      const end = readIdentEnd(css, i + 1)
      const raw = css.slice(i, end)
      tokens.push({ kind: 'at-keyword', raw, name: unescapeCss(raw.slice(1)).toLowerCase() })
      i = end
      continue
    }

    if (startsNumber(css, i)) {
      const start = i
      if (css.charCodeAt(i) === 43) i++
      while (i < n && isDigit(css.charCodeAt(i))) i++
      if (css.charCodeAt(i) === 46 && i + 1 < n && isDigit(css.charCodeAt(i + 1))) {
        i++
        while (i < n && isDigit(css.charCodeAt(i))) i++
      }
      if ((css.charCodeAt(i) === 101 || css.charCodeAt(i) === 69) && i + 1 < n) {
        let e = i + 1
        if (css.charCodeAt(e) === 43 || css.charCodeAt(e) === 45) e++
        if (e < n && isDigit(css.charCodeAt(e))) {
          while (e < n && isDigit(css.charCodeAt(e))) e++
          i = e
        }
      }
      const numEnd = i
      if (startsIdent(css, i)) {
        const unitEnd = readIdentEnd(css, i)
        const raw = css.slice(start, unitEnd)
        const num = parseFloat(css.slice(start, numEnd))
        const unit = unescapeCss(css.slice(numEnd, unitEnd)).toLowerCase()
        tokens.push({ kind: 'dimension', raw, num, unit })
        i = unitEnd
      } else {
        tokens.push({ kind: 'number', raw: css.slice(start, numEnd) })
      }
      continue
    }

    if (startsIdent(css, i)) {
      const end = readIdentEnd(css, i)
      const raw = css.slice(i, end)
      const value = unescapeCss(raw).toLowerCase()
      if (value === 'url' && css.charCodeAt(end) === 40) {
        const parsed = readUrlToken(css, i, end)
        tokens.push(parsed.token)
        i = parsed.end
      } else {
        tokens.push({ kind: 'ident', raw, value })
        i = end
      }
      continue
    }

    if (
      c === 58 || // :
      c === 59 || // ;
      c === 123 || // {
      c === 125 || // }
      c === 40 || // (
      c === 41 || // )
      c === 44 // ,
    ) {
      tokens.push({ kind: 'punct', raw: css[i++] })
      continue
    }

    tokens.push({ kind: 'other', raw: css[i++] })
  }

  return tokens
}

function nextSignificant(tokens: readonly CssToken[], from: number): number {
  for (let i = from; i < tokens.length; i++) {
    const kind = tokens[i].kind
    if (kind !== 'space' && kind !== 'comment') return i
  }
  return -1
}

function isWordLikeToken(tok: CssToken): boolean {
  return (
    tok.kind === 'ident' ||
    tok.kind === 'dimension' ||
    tok.kind === 'number' ||
    tok.kind === 'url' ||
    tok.kind === 'at-keyword'
  )
}

function needsSeparator(prev: CssToken | undefined, next: CssToken | undefined): boolean {
  if (!prev || !next || prev.kind === 'space' || next.kind === 'space' || next.kind === 'comment') {
    return false
  }
  if (isWordLikeToken(prev) && isWordLikeToken(next)) return true
  if (
    (prev.kind === 'ident' || prev.kind === 'dimension' || prev.kind === 'at-keyword') &&
    next.kind === 'other' &&
    (next.raw === '-' || next.raw === '\\')
  ) {
    return true
  }
  if (prev.kind === 'number' && next.kind === 'other' && (next.raw === '.' || next.raw === '%')) {
    return true
  }
  if (prev.kind === 'ident' && next.kind === 'punct' && next.raw === '(') return true
  if (prev.kind === 'other') {
    if (
      prev.raw === '-' &&
      (isWordLikeToken(next) ||
        (next.kind === 'other' && (next.raw === '-' || next.raw === '\\' || next.raw === '>')))
    ) {
      return true
    }
    if (
      (prev.raw === '@' || prev.raw === '#') &&
      (isWordLikeToken(next) || (next.kind === 'other' && (next.raw === '-' || next.raw === '\\')))
    ) {
      return true
    }
    if (
      prev.raw === '+' &&
      (next.kind === 'number' ||
        next.kind === 'dimension' ||
        (next.kind === 'other' && next.raw === '.'))
    ) {
      return true
    }
    if (prev.raw === '.' && (next.kind === 'number' || next.kind === 'dimension')) {
      return true
    }
    if (prev.raw === '/' && next.kind === 'other' && next.raw === '*') return true
    if (prev.raw === '*' && next.kind === 'other' && next.raw === '/') return true
    if (prev.raw === '<' && next.kind === 'other' && next.raw === '!') return true
    if (
      (prev.raw === '~' ||
        prev.raw === '|' ||
        prev.raw === '^' ||
        prev.raw === '$' ||
        prev.raw === '*') &&
      next.kind === 'other' &&
      next.raw === '='
    ) {
      return true
    }
    if (prev.raw === '|' && next.kind === 'other' && next.raw === '|') return true
  }
  return false
}

/**
 * L14 and L13 on a CSS string:
 * - strips CSS comments and decodes CSS escapes before checking properties and URLs;
 * - `position: fixed`, `sticky`, and `-webkit-sticky` become `static` (custom properties untouched);
 * - remote `url(...)`, `image-set(...)` strings, and `@import` of disallowed sheets are removed;
 * - `@namespace` URL declarations are preserved untouched;
 * - absolute font sizes (`px`, `pt`) become `rem` when `convertFontSize` is not `false`.
 */
export function sanitizeCss(css: string, opts?: CssSanitizeOptions): string {
  const convertFontSize = opts?.convertFontSize !== false
  const tokens = tokenizeCss(css)
  const out: string[] = []
  let prevToken: CssToken | undefined
  let parenDepth = 0
  const imageSetDepths: number[] = []
  let i = 0

  while (i < tokens.length) {
    const tok = tokens[i]

    if (tok.kind === 'comment') {
      if (needsSeparator(prevToken, tokens[i + 1])) {
        out.push(' ')
        prevToken = { kind: 'space', raw: ' ' }
      }
      i++
      continue
    }

    if (tok.kind === 'at-keyword' && tok.name === 'namespace') {
      let j = i + 1
      while (j < tokens.length) {
        const t = tokens[j]
        if (t.kind === 'punct' && (t.raw === ';' || t.raw === '{' || t.raw === '}')) break
        j++
      }
      const endTok = tokens[j]
      const ruleEnd = endTok?.kind === 'punct' && endTok.raw === ';' ? j + 1 : j
      for (let k = i; k < ruleEnd; k++) {
        const t = tokens[k]
        if (t.kind === 'comment') {
          if (needsSeparator(prevToken, tokens[k + 1])) {
            out.push(' ')
            prevToken = { kind: 'space', raw: ' ' }
          }
          continue
        }
        out.push(t.raw)
        prevToken = t
      }
      i = ruleEnd
      continue
    }

    if (tok.kind === 'at-keyword' && tok.name === 'import') {
      let j = i + 1
      while (j < tokens.length) {
        const t = tokens[j]
        if (t.kind === 'punct' && (t.raw === ';' || t.raw === '{' || t.raw === '}')) break
        j++
      }
      const endTok = tokens[j]
      const ruleEnd = endTok?.kind === 'punct' && endTok.raw === ';' ? j + 1 : j
      let remote = false
      const targetIdx = nextSignificant(tokens, i + 1)
      if (targetIdx >= 0 && targetIdx < ruleEnd) {
        const target = tokens[targetIdx]
        if (target.kind === 'string') {
          remote = isDisallowedUrl(unquoteCssString(target.raw), ALLOWED_IMPORT_SCHEMES)
        } else if (target.kind === 'url') {
          remote = isDisallowedUrl(target.decoded, ALLOWED_IMPORT_SCHEMES)
        }
      }
      if (!remote) {
        for (let k = i + 1; k < ruleEnd; k++) {
          const tk = tokens[k]
          if (tk.kind === 'url' && tk.remote) {
            remote = true
            break
          }
        }
      }
      if (remote) {
        i = ruleEnd
        continue
      }
      out.push(tok.raw)
      prevToken = tok
      i++
      continue
    }

    if (tok.kind === 'url') {
      if (tok.remote) {
        const replacement: CssToken = { kind: 'ident', raw: 'none', value: 'none' }
        out.push('none')
        if (needsSeparator(replacement, tokens[i + 1])) {
          out.push(' ')
          prevToken = { kind: 'space', raw: ' ' }
        } else {
          prevToken = replacement
        }
      } else {
        out.push(tok.raw)
        prevToken = tok
      }
      i++
      continue
    }

    if (tok.kind === 'ident' && (tok.value === 'image-set' || tok.value === '-webkit-image-set')) {
      const nextTok = tokens[i + 1]
      if (nextTok?.kind === 'punct' && nextTok.raw === '(') {
        out.push(tok.raw, '(')
        parenDepth++
        imageSetDepths.push(parenDepth)
        prevToken = nextTok
        i += 2
        continue
      }
    }

    if (tok.kind === 'punct') {
      if (tok.raw === '(') {
        parenDepth++
      } else if (tok.raw === ')') {
        if (imageSetDepths.length > 0 && imageSetDepths[imageSetDepths.length - 1] === parenDepth) {
          imageSetDepths.pop()
        }
        if (parenDepth > 0) parenDepth--
      } else if (tok.raw === ';' || tok.raw === '}') {
        parenDepth = 0
        imageSetDepths.length = 0
      }
      out.push(tok.raw)
      prevToken = tok
      i++
      continue
    }

    if (
      tok.kind === 'string' &&
      imageSetDepths.length > 0 &&
      imageSetDepths[imageSetDepths.length - 1] === parenDepth
    ) {
      const disallowed = isDisallowedUrl(unquoteCssString(tok.raw), ALLOWED_CSS_SCHEMES)
      out.push(disallowed ? '""' : tok.raw)
      prevToken = tok
      i++
      continue
    }

    if (tok.kind === 'ident' && tok.value === 'position') {
      const colonIdx = nextSignificant(tokens, i + 1)
      const colonTok = colonIdx >= 0 ? tokens[colonIdx] : undefined
      if (colonTok?.kind === 'punct' && colonTok.raw === ':') {
        const valIdx = nextSignificant(tokens, colonIdx + 1)
        const valTok = valIdx >= 0 ? tokens[valIdx] : undefined
        if (
          valTok?.kind === 'ident' &&
          (valTok.value === 'fixed' ||
            valTok.value === 'sticky' ||
            valTok.value === '-webkit-sticky')
        ) {
          out.push('position: static')
          prevToken = valTok
          i = valIdx + 1
          continue
        }
      }
    }

    if (convertFontSize && tok.kind === 'ident' && tok.value === 'font-size') {
      const colonIdx = nextSignificant(tokens, i + 1)
      const colonTok = colonIdx >= 0 ? tokens[colonIdx] : undefined
      if (colonTok?.kind === 'punct' && colonTok.raw === ':') {
        const valIdx = nextSignificant(tokens, colonIdx + 1)
        const valTok = valIdx >= 0 ? tokens[valIdx] : undefined
        if (
          valTok?.kind === 'dimension' &&
          (valTok.unit === 'px' || valTok.unit === 'pt') &&
          Number.isFinite(valTok.num) &&
          valTok.num >= 0
        ) {
          const px = valTok.unit === 'pt' ? (valTok.num * 4) / 3 : valTok.num
          out.push(`font-size: ${Number((px / PX_PER_REM).toFixed(4))}rem`)
          prevToken = valTok
          i = valIdx + 1
          continue
        }
      }
    }

    out.push(tok.raw)
    prevToken = tok
    i++
  }

  return out.join('')
}
