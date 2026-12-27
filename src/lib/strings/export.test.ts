import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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

function makeFixtureRepo(): { repoDir: string; scriptPath: string } {
  const repoDir = makeTempDir('linen-i18n-repo-')
  cpSync(join(ROOT, 'scripts/i18n'), join(repoDir, 'scripts/i18n'), { recursive: true })
  cpSync(join(ROOT, 'src/lib/strings'), join(repoDir, 'src/lib/strings'), { recursive: true })
  symlinkSync(join(ROOT, 'node_modules'), join(repoDir, 'node_modules'))

  const enPath = join(repoDir, 'src/lib/strings/en.ts')
  const currentEn = readFileSync(enPath, 'utf8')
  // Build a self-contained baseline commit so the test works in shallow CI clones
  // where release tags such as v0.3.0 are not fetched.
  const baselineEn = currentEn.replace(
    /^\s*(?:autoCheckUpdates|privacy|privacyUpdates):\s*\n?\s*'[^']*',\n/gm,
    '',
  )
  expect(baselineEn).not.toBe(currentEn)

  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: 'pipe',
    })
  git(['init'])
  git(['config', 'user.email', 'test@linen.local'])
  git(['config', 'user.name', 'Linen Test'])
  writeFileSync(enPath, baselineEn)
  git(['add', 'src/lib/strings/en.ts'])
  git(['commit', '-m', 'baseline'])
  git(['tag', 'v0.3.0'])
  writeFileSync(enPath, currentEn)

  return { repoDir, scriptPath: join(repoDir, 'scripts/i18n/export.mjs') }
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
    const { repoDir, scriptPath } = makeFixtureRepo()
    const fullDir = makeTempDir('linen-i18n-full-')
    const diffDir = makeTempDir('linen-i18n-diff-')

    execFileSync(process.execPath, [scriptPath, '--out', fullDir], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    execFileSync(process.execPath, [scriptPath, '--since', 'v0.3.0', '--out', diffDir], {
      cwd: repoDir,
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
