#!/usr/bin/env node
// Export the catalogue for translators and reviewers (docs/i18n/README.md, L-6):
// one CSV per language, a row per entry, with its context, the English, the
// translation so far and the room it has. Opens in Numbers, Excel or Sheets.
//
//   node scripts/i18n/export.mjs ja                    → i18n-out/ja.csv
//   node scripts/i18n/export.mjs                       → every language in LOCALES
//   node scripts/i18n/export.mjs --since v0.3.0        → added/changed English keys since v0.3.0
//   node scripts/i18n/export.mjs --since v0.3.0 --out dir
//
// Messages are shown as written in TypeScript (`${n} books`): `${…}` are values
// Linen fills in, and must stay.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readCatalogue, readCatalogueSource, words } from './catalogue.mjs'

const ROOT = new URL('../..', import.meta.url).pathname
const STRINGS = join(ROOT, 'src/lib/strings')
const OUT = join(ROOT, 'i18n-out')
const LOCALES = ['zh-Hans', 'zh-Hant', 'ja', 'es']

const limits = JSON.parse(readFileSync(join(ROOT, 'scripts/i18n/limits.json'), 'utf8'))
const english = readCatalogue(join(STRINGS, 'en.ts'))

function parseArgs(argv) {
  let since = null
  let out = OUT
  const wanted = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--since') {
      const value = argv[++i]
      if (!value) throw new Error('--since requires a git ref')
      since = value
    } else if (arg.startsWith('--since=')) {
      since = arg.slice('--since='.length)
      if (!since) throw new Error('--since requires a git ref')
    } else if (arg === '--out') {
      const value = argv[++i]
      if (!value) throw new Error('--out requires a directory')
      out = value
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length)
      if (!out) throw new Error('--out requires a directory')
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`)
    } else {
      wanted.push(arg)
    }
  }
  if (since && since.startsWith('-')) throw new Error(`invalid git ref ${since}`)
  return { since, out, wanted }
}

function diffSince(entries, ref) {
  // item 133, L-6: read the baseline catalogue straight from git without checking it out.
  const source = execFileSync('git', ['show', `${ref}:src/lib/strings/en.ts`], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const previous = new Map(
    readCatalogueSource(source, `${ref}:src/lib/strings/en.ts`).map((e) => [e.key, e]),
  )
  return entries.filter((e) => {
    const prev = previous.get(e.key)
    return (
      !prev ||
      prev.text !== e.text ||
      prev.kind !== e.kind ||
      prev.params.join(', ') !== e.params.join(', ')
    )
  })
}

const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
const row = (cells) => cells.map(cell).join(',')

function exportLocale(locale, entries, outDir) {
  const path = join(STRINGS, `${locale}.ts`)
  const translated = existsSync(path)
    ? new Map(readCatalogue(path).map((e) => [e.key, e]))
    : new Map()
  const lines = [
    row([
      'key',
      'kind',
      'values',
      'context',
      'English',
      locale,
      'room',
      'status',
      'reviewer notes',
    ]),
  ]
  const counts = { missing: 0, same: 0, translated: 0 }
  for (const e of entries) {
    const t = translated.get(e.key)
    const status = !t ? 'missing' : t.text === e.text ? 'same as English' : 'translated'
    counts[status === 'same as English' ? 'same' : status]++
    lines.push(
      row([
        e.key,
        e.kind,
        e.params.join(', '),
        e.context.join(' · '),
        e.text,
        t?.text ?? '',
        limits[e.key]?.room ?? '',
        status,
        '',
      ]),
    )
  }
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `${locale}.csv`)
  // A byte-order mark, so spreadsheet apps read the file as UTF-8.
  writeFileSync(file, '﻿' + lines.join('\n') + '\n')
  return { file, ...counts }
}

const { since, out, wanted } = parseArgs(process.argv.slice(2))
for (const l of wanted) if (!LOCALES.includes(l)) throw new Error(`unknown language ${l}`)
const selected = since ? diffSince(english, since) : english
const total = selected.reduce((n, e) => n + words(e), 0)
if (since)
  console.log(
    `English (since ${since}): ${selected.length} of ${english.length} entries, about ${total} words`,
  )
else console.log(`English: ${english.length} entries, about ${total} words`)
for (const l of wanted.length ? wanted : LOCALES) {
  const r = exportLocale(l, selected, out)
  console.log(
    `${l}: ${r.translated} translated, ${r.same} same as English, ${r.missing} missing → ${r.file}`,
  )
}
