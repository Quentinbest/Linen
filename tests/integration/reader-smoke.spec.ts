import { expect, test, type Page } from '@playwright/test'
import type { readerSmokeApi } from '../../src/smoke/readerSmoke'

type SmokeApi = typeof readerSmokeApi

async function loadSmokeHarness(
  page: Page,
  options: { allowCspScriptRefusalConsoleError?: boolean } = {},
) {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err))
  })
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (
      options.allowCspScriptRefusalConsoleError &&
      /Content Security Policy|Refused to execute inline script/i.test(text)
    ) {
      return
    }
    consoleErrors.push(text)
  })

  await page.goto('/reader-smoke.html')
  await page.waitForFunction(() => Boolean(window.__LINEN_READER_SMOKE__))

  return {
    assertNoErrors() {
      expect(pageErrors, 'unexpected pageerror events').toEqual([])
      expect(consoleErrors, 'unexpected console error messages').toEqual([])
    },
  }
}

async function runScenario<K extends keyof SmokeApi>(
  page: Page,
  name: K,
): Promise<Awaited<ReturnType<SmokeApi[K]>>> {
  return page.evaluate(async (scenarioName) => {
    const api = window.__LINEN_READER_SMOKE__
    if (!api) throw new Error('Reader smoke harness did not initialize')
    return api[scenarioName]()
  }, name) as Promise<Awaited<ReturnType<SmokeApi[K]>>>
}

test('1. reflowable EPUB opens, renders, turns pages, and navigates chapters', async ({ page }) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioReflowableNavigation')

  expect(result.initialSection).toBe(0)
  expect(result.ch1Rendered).toBe(true)
  expect(result.pagesInChapter1).toBeGreaterThanOrEqual(2)
  expect(result.turnChangedCfi).toBe(true)
  expect(result.afterTurnPage).toBeGreaterThan(result.initialPage)
  expect(result.ch2Section).toBe(1)
  expect(result.ch2Rendered).toBe(true)
  harness.assertNoErrors()
})

test('2. standalone SVG spine item and <img> SVG render as valid XML with scripts stripped', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioSvgSpineAndImage')

  expect(result.rootTag).toBe('svg')
  expect(result.parserErrors).toBe(0)
  expect(result.metaCount).toBe(0)
  expect(result.scriptCount).toBe(0)
  expect(result.hasOnclick).toBe(false)
  expect(result.scriptExecuted).toBe(false)
  expect(result.rectRendered).toBe(true)
  expect(result.transformValidXml).toBe(true)
  expect(result.transformMetaCount).toBe(0)
  expect(result.transformScriptCount).toBe(0)
  expect(result.imgComplete).toBe(true)
  expect(result.imgNaturalWidth).toBeGreaterThan(0)
  expect(result.imgNaturalHeight).toBeGreaterThan(0)
  harness.assertNoErrors()
})

test('3. fixed-layout pre-paginated EPUB preserves px font-size and neutralizes position: fixed', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioFixedLayout')

  expect(result.isFixedLayout).toBe(true)
  expect(result.titleFontSize).toBe('32px')
  expect(result.bannerPosition).toBe('static')
  harness.assertNoErrors()
})

test('4. hostile CSS smuggling and inline scripts are blocked with CSP <meta> first in <head>', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page, { allowCspScriptRefusalConsoleError: true })
  const result = await runScenario(page, 'scenarioHostileCssAndCsp')

  expect(result.transformedCspFirstInHead).toBe(true)
  expect(result.liveCspPresent).toBe(true)
  expect(result.liveCspBeforeBookHeadNodes).toBe(true)
  expect(result.computedPosition).toBe('static')
  expect(result.computedBackgroundImage).toBe('none')
  expect(result.styleMentionsRemoteHost).toBe(false)
  expect(result.styleMentionsSticky).toBe(false)
  expect(result.scriptExecuted).toBe(false)
  harness.assertNoErrors()
})

test('5. malformed %ZZ footnote href renders cleanly without aborting footnote hiding', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioMalformedFootnoteHref')

  expect(result.renderedHeading).toBe('notes-chapter')
  expect(result.validFootnoteMarkedHidden).toBe(true)
  expect(result.validFootnoteDisplay).toBe('none')
  harness.assertNoErrors()
})

test('6. chunked long chapter lands cleanly on a cross-realm element anchor', async ({ page }) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioChunkedCrossRealmAnchor')

  expect(result.initialApproximate).toBe(true)
  expect(result.hiddenInitially).toBe(true)
  expect(result.hiddenAfterGoTo).toBe(false)
  expect(result.displayAfterGoTo).not.toBe('none')
  expect(result.sectionFractionAfter).toBeGreaterThan(0.5)
  harness.assertNoErrors()
})

test('7. search ReDoS watchdog terminates wedged worker and recovers for the next query', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioSearchRedosWatchdog')

  expect(result.watchdogMs).toBe(1500)
  expect(result.warmupHits).toBe(1)
  expect(result.redosTimedOut).toBe(true)
  expect(result.redosMs).toBeLessThan(4000)
  expect(result.recoveredHitCount).toBe(1)
  expect(result.recoveredDoneClean).toBe(true)
  harness.assertNoErrors()
})

test('8. ruby selection inside <rt> snaps to base text and copies without furigana', async ({
  page,
}) => {
  const harness = await loadSmokeHarness(page)
  const result = await runScenario(page, 'scenarioRubySelectionAndCopy')

  expect(result.selectionText).toBe('漢')
  expect(result.reportedSelection).toBe('漢')
  expect(result.copyPrevented).toBe(true)
  expect(result.copiedPlain).toBe('漢')
  expect(result.copiedHtml).toContain('漢')
  expect(result.copiedHtml).not.toContain('かん')
  expect(result.copiedHtml).not.toContain('<rt')
  expect(result.payloadText).toBe('漢')
  expect(result.payloadHtml).not.toContain('かん')
  harness.assertNoErrors()
})
