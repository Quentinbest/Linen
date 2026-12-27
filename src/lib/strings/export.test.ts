import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = new URL('../../..', import.meta.url).pathname
const SCRIPT = join(ROOT, 'scripts/i18n/export.mjs')
const LOCALES = ['zh-Hans', 'zh-Hant', 'ja', 'es'] as const

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function parseKeys(csv: string): string[] {
  expect(csv.startsWith('\uFEFF')).toBe(true)
  const text = csv.slice(1)
  const keys: string[] = []
  let field = ''
  let row: string[] = []
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      field = ''
      if (row.length > 1) keys.push(row[0])
      row = []
    } else if (ch !== '\r') {
      field += ch
    }
  }
  expect(inQuotes).toBe(false)
  return keys
}

describe('scripts/i18n/export.mjs --since (item 133, L-6)', () => {
  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('exports only added or changed English keys since a git ref across all 4 locales', () => {
    const fullDir = makeTempDir('linen-i18n-full-')
    const diffDir = makeTempDir('linen-i18n-diff-')

    execFileSync(process.execPath, [SCRIPT, '--out', fullDir], { cwd: ROOT, encoding: 'utf8' })
    execFileSync(process.execPath, [SCRIPT, '--since', 'v0.3.0', '--out', diffDir], {
      cwd: ROOT,
      encoding: 'utf8',
    })

    for (const locale of LOCALES) {
      const fullPath = join(fullDir, `${locale}.csv`)
      const diffPath = join(diffDir, `${locale}.csv`)
      const fullSize = statSync(fullPath).size
      const diffSize = statSync(diffPath).size
      expect(diffSize).toBeGreaterThan(0)
      expect(diffSize).toBeLessThan(fullSize)

      const keys = parseKeys(readFileSync(diffPath, 'utf8'))
      expect(keys[0]).toBe('key')
      expect(keys).toContain('prefs.autoCheckUpdates')
      expect(keys).toContain('prefs.privacy')
      expect(keys).toContain('prefs.privacyUpdates')
      expect(keys).not.toContain('library.title')
    }
  })

  it('rejects unknown flags and refs starting with a dash', () => {
    const outDir = makeTempDir('linen-i18n-err-')
    expect(() =>
      execFileSync(process.execPath, [SCRIPT, '--bogus', '--out', outDir], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()
    expect(() =>
      execFileSync(process.execPath, [SCRIPT, '--since', '--help', '--out', outDir], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()
  })
})
