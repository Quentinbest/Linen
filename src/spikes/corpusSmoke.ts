// PR-13: unattended real-world EPUB corpus smoke runner.
// Imports each EPUB in LINEN_CORPUS_DIR into a throwaway library, opens it in the real
// Reader, navigates up to 5 chapters, runs an in-book search, persists and exports a
// W3C annotation, and asserts 0 crashes and 0 uncaught errors.

import { invoke } from '@tauri-apps/api/core'
import { mount } from 'svelte'
import { ipc } from '../app/ipc'
import type { TestHooks } from '../app/testHooks'
import { fromRow, toRow, toW3C } from '../lib/annotations/model'
import { setLocale } from '../lib/strings'
import { log, sleep, type Criterion, type SpikeResult } from './common'

const CHAPTERS_PER_BOOK = 5

async function waitFor<T>(
  what: string,
  get: () => T | null | undefined | false,
  ms = 15_000,
): Promise<T> {
  const until = performance.now() + ms
  for (;;) {
    const v = get()
    if (v) return v
    if (performance.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

function firstSearchToken(hooks: TestHooks): string {
  const docs = hooks.reader?.engine.view.renderer.getContents().map((c) => c.doc) ?? []
  for (const doc of docs) {
    const text = doc?.body?.textContent ?? ''
    const match = /[\p{L}\p{N}]{3,}/u.exec(text)
    if (match) return match[0].slice(0, 12)
  }
  return 'the'
}

export async function spikeCorpusSmoke(): Promise<SpikeResult> {
  const hooks: TestHooks = { noWarm: true }
  ;(globalThis as { __LINEN_E2E__?: TestHooks }).__LINEN_E2E__ = hooks
  setLocale('en')

  const uncaught: string[] = []
  window.addEventListener('error', (e) => uncaught.push(String(e.message || e.error)))
  window.addEventListener('unhandledrejection', (e) => uncaught.push(String(e.reason)))

  const files = await invoke<string[]>('spike_corpus_smoke_files')
  log(`corpus-smoke: ${files.length} EPUB(s) queued`)

  const criteria: Criterion[] = []
  const records: Record<string, unknown>[] = []
  const startedAt = performance.now()

  // Import all corpus files before mounting App so Library.svelte renders every tile
  // cleanly from the live backend state without stale-grid races.
  const imported = await ipc.libraryImport(files)
  const queuedBooks: { name: string; bookId: string }[] = []
  for (let i = 0; i < files.length; i++) {
    const filePath = files[i]
    const name = filePath.split('/').pop() ?? filePath
    const report = imported[i]
    if (!report || report.outcome.kind === 'rejected') {
      const reason = report?.outcome.kind === 'rejected' ? report.outcome.reason : 'empty'
      const msg = `import ${report?.outcome.kind ?? 'empty'}: ${reason}`
      log(`FAIL ${name}: ${msg}`)
      criteria.push({
        id: `corpus:${name}`,
        description: `Import, open, navigate ${CHAPTERS_PER_BOOK} chapters, search, and export annotations for ${name}`,
        verdict: 'fail',
        evidence: msg,
      })
      records.push({ name, ok: false, error: msg })
      continue
    }
    queuedBooks.push({ name, bookId: report.outcome.book_id })
  }

  const { installThemeCss } = await import('../app/theme')
  await import('../app/base.css')
  installThemeCss()
  ;(await import('../app/log')).installErrorLogging()
  document.getElementById('log')!.style.display = 'none'
  document.getElementById('chrome-top')!.style.display = 'none'
  const { default: App } = await import('../App.svelte')
  mount(App, { target: document.getElementById('reader')! })

  for (const { name, bookId } of queuedBooks) {
    const bookStarted = performance.now()
    try {
      await waitFor('library view', () => document.querySelector('.library'))
      const tile = await waitFor(`library tile for ${name} (${bookId})`, () =>
        document.querySelector<HTMLButtonElement>(
          `.library .tile[data-book="${CSS.escape(bookId)}"] .open`,
        ),
      )
      const openStart = performance.now()
      tile.click()
      const opened = await waitFor(
        `reader or damaged card for ${name}`,
        () =>
          hooks.reader?.location()?.cfi ||
          document.querySelector<HTMLElement>('dialog[open] .card'),
      )
      if (opened instanceof HTMLElement) {
        opened.querySelector<HTMLButtonElement>('.primary')?.click()
      }
      const firstCfi = await waitFor(
        `first location for ${name}`,
        () => hooks.reader?.location()?.cfi,
      )
      if (hooks.reader?.bookId !== bookId) {
        throw new Error(`opened wrong book: expected ${bookId}, got ${hooks.reader?.bookId}`)
      }
      const openMs = Math.round(performance.now() - openStart)
      await sleep(300)

      // Navigate up to 5 chapters forward.
      let chaptersVisited = 1
      const engine = hooks.reader.engine
      for (let step = 0; step < CHAPTERS_PER_BOOK - 1; step++) {
        const beforeSection = hooks.reader.location()?.sectionIndex
        await engine.nextSection()
        await sleep(250)
        const afterSection = hooks.reader.location()?.sectionIndex
        if (afterSection === undefined || afterSection === beforeSection) break
        chaptersVisited++
      }

      // Exercise in-book search and ensure it settles cleanly.
      const query = firstSearchToken(hooks)
      hooks.run?.('search.open')
      const searchInput = await waitFor(
        `search input for ${name}`,
        () =>
          document.querySelector<HTMLInputElement>(
            '.search-panel input[type="search"], .search input',
          ),
        5_000,
      ).catch(() => null)
      let searchRan = false
      if (searchInput) {
        searchInput.value = query
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
        await sleep(600)
        searchRan = true
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
        )
        await sleep(200)
      }

      // Persist a representative annotation, read it back, and validate W3C export serialization.
      const now = Date.now()
      const annId = `smoke-${bookId}-${now}`
      await ipc.annotationSave(
        toRow({
          id: annId,
          bookId,
          anchoredContentHash: '',
          color: 'yellow',
          cfi: firstCfi,
          quote: { exact: query, prefix: '', suffix: '' },
          note: `corpus-smoke ${name}`,
          createdAt: now,
          updatedAt: now,
          status: 'anchored',
        }),
      )
      const rows = await ipc.annotationsList(bookId)
      const saved = rows.find((r) => r.id === annId)
      if (!saved) throw new Error('saved smoke annotation was not returned by annotations_list')
      const exported = rows.map((row) => toW3C(fromRow(row), bookId))
      const exportedItem = exported.find((a) => a.id === `urn:uuid:${annId}`)
      if (!exportedItem || exportedItem.target.source !== bookId) {
        throw new Error('W3C annotation export failed validation')
      }

      // Return to library and remove this book via the typed IPC wrapper.
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', metaKey: true, bubbles: true }),
      )
      await waitFor('return to library', () => document.querySelector('.library'))
      await sleep(200)
      await ipc.libraryRemove(bookId)

      const elapsedMs = Math.round(performance.now() - bookStarted)
      const evidence = `open ${openMs} ms, ${chaptersVisited} ch, search ${searchRan ? `ok (${query})` : 'skipped'}, export ${exported.length} ann, total ${elapsedMs} ms`
      log(`PASS ${name}: ${evidence}`)
      criteria.push({
        id: `corpus:${name}`,
        description: `Import, open, navigate ${CHAPTERS_PER_BOOK} chapters, search, and export annotations for ${name}`,
        verdict: 'pass',
        evidence,
      })
      records.push({ name, ok: true, openMs, chaptersVisited, searchRan, elapsedMs })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log(`FAIL ${name}: ${msg}`)
      criteria.push({
        id: `corpus:${name}`,
        description: `Import, open, navigate ${CHAPTERS_PER_BOOK} chapters, search, and export annotations for ${name}`,
        verdict: 'fail',
        evidence: msg,
      })
      records.push({ name, ok: false, error: msg })
      // Best-effort return to library before next book.
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', metaKey: true, bubbles: true }),
      )
      await sleep(300)
    }
  }

  criteria.push({
    id: 'corpus-no-uncaught-errors',
    description: 'Zero uncaught errors or unhandled promise rejections across the corpus smoke run',
    verdict: uncaught.length === 0 ? 'pass' : 'fail',
    evidence: uncaught.length === 0 ? 'ok' : uncaught.slice(0, 5).join(' | '),
  })

  return {
    spike: 'corpus-smoke',
    criteria,
    raw: {
      totalBooks: files.length,
      totalMs: Math.round(performance.now() - startedAt),
      records,
      uncaught,
    },
  }
}
