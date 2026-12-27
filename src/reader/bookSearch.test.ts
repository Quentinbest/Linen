/// <reference types="node" />
import { Worker as NodeWorker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Book } from 'foliate-js/view.js'
import { ipc } from '../app/ipc'
import type { SearchRequest } from '../lib/search/search.worker'
import { SearchSession, type SearchEvent } from '../lib/search/session'
import { BookSearch, SEARCH_WATCHDOG_MS, type SearchWorker } from './bookSearch'

function makeBook(chapters: string[]): Book {
  return {
    sections: chapters.map((text) => ({
      createDocument: async () =>
        ({
          body: {
            nodeType: 1,
            localName: 'body',
            firstChild: { nodeType: 3, data: text, nextSibling: null },
          },
        }) as unknown as Document,
    })),
  } as unknown as Book
}

describe('BookSearch ReDoS watchdog and worker respawn', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('exports SEARCH_WATCHDOG_MS = 1500 and terminates, respawns, replays cached chapters, and recovers on the next query', async () => {
    expect(SEARCH_WATCHDOG_MS).toBe(1_500)
    vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([
      [0, 'Call me Ishmael. Some years ago a whale appeared.'],
      [1, 'The second chapter has another whale sighting.'],
    ])
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    const spawned: {
      terminated: boolean
      received: SearchRequest[]
      session: SearchSession
    }[] = []

    const createWorker = (): SearchWorker => {
      const state = {
        terminated: false,
        received: [] as SearchRequest[],
        session: new SearchSession(),
      }
      spawned.push(state)
      const worker: SearchWorker = {
        onmessage: null,
        postMessage(msg: SearchRequest) {
          if (state.terminated) return
          state.received.push(msg)
          if (msg.type === 'add') {
            const indices = state.session.index(msg.chapters)
            const events = state.session.flush()
            queueMicrotask(() => {
              if (!state.terminated) {
                worker.onmessage?.({
                  data: [{ type: 'indexed', indices }, ...events],
                } as MessageEvent<SearchEvent[]>)
              }
            })
            return
          }
          if (msg.type === 'cancel') {
            state.session.cancel()
            return
          }
          // Simulate catastrophic ReDoS hang on the first worker for `(a+)+$`.
          if (msg.query === '(a+)+$') return
          const events = state.session.search(msg.id, msg.query, msg.order, msg.options)
          if (events.length) {
            queueMicrotask(() => {
              if (!state.terminated) {
                worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>)
              }
            })
          }
        },
        terminate() {
          state.terminated = true
        },
      }
      return worker
    }

    const search = new BookSearch('book-1', makeBook(['', '']), {
      watchdogMs: 40,
      createWorker,
    })

    try {
      // 1. Trigger a wedged ReDoS query.
      const timedOutEvents: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search(
          '(a+)+$',
          0,
          (events) => {
            timedOutEvents.push(...events)
            if (events.some((e) => e.type === 'done')) resolve()
          },
          { regex: true },
        )
      })

      expect(timedOutEvents.at(-1)).toMatchObject({ type: 'done', timedOut: true })
      expect(spawned).toHaveLength(2)
      expect(spawned[0].terminated).toBe(true)
      expect(spawned[1].terminated).toBe(false)
      // Cached chapters were replayed into the fresh worker.
      const replayedAdds = spawned[1].received.filter((m) => m.type === 'add')
      expect(replayedAdds.flatMap((m) => m.chapters).map((c) => c.index)).toEqual([0, 1])

      // 2. Next normal query succeeds immediately on the fresh worker.
      const nextEvents: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search('whale', 0, (events) => {
          nextEvents.push(...events)
          if (events.some((e) => e.type === 'done')) resolve()
        })
      })

      const hits = nextEvents.filter((e) => e.type === 'chapter')
      expect(hits.map((h) => h.index)).toEqual([0, 1])
      expect(nextEvents.at(-1)).toEqual({ type: 'done', id: 2, searched: 2, total: 2 })
    } finally {
      search.close()
    }
  })

  it('resets the watchdog on streaming regex progress and cancels cleanly without firing timedOut', async () => {
    vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([
      [0, 'whale one'],
      [1, 'whale two'],
      [2, 'whale three'],
    ])
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    const emitted: SearchEvent[] = []
    let terminated = false
    const createWorker = (): SearchWorker => {
      const worker: SearchWorker = {
        onmessage: null,
        postMessage(msg: SearchRequest) {
          if (msg.type === 'search') {
            // Stream progress every 20 ms across 3 ticks (total 60 ms > 45 ms watchdog), then done.
            setTimeout(() => {
              if (!terminated)
                worker.onmessage?.({
                  data: [{ type: 'progress', id: msg.id, searched: 1, total: 3 }],
                } as MessageEvent<SearchEvent[]>)
            }, 20)
            setTimeout(() => {
              if (!terminated)
                worker.onmessage?.({
                  data: [{ type: 'progress', id: msg.id, searched: 2, total: 3 }],
                } as MessageEvent<SearchEvent[]>)
            }, 40)
            setTimeout(() => {
              if (!terminated)
                worker.onmessage?.({
                  data: [{ type: 'done', id: msg.id, searched: 3, total: 3 }],
                } as MessageEvent<SearchEvent[]>)
            }, 60)
          }
        },
        terminate() {
          terminated = true
        },
      }
      return worker
    }

    const search = new BookSearch('book-stream', makeBook(['a', 'b', 'c']), {
      watchdogMs: 45,
      createWorker,
    })

    try {
      await new Promise<void>((resolve) => {
        search.search(
          'wh\\w+',
          0,
          (events) => {
            emitted.push(...events)
            if (events.some((e) => e.type === 'done')) resolve()
          },
          { regex: true },
        )
      })
      expect(terminated).toBe(false)
      expect(emitted.at(-1)).toEqual({ type: 'done', id: 1, searched: 3, total: 3 })

      // Cancelling an active regex query clears the watchdog and respawns the worker so no timedOut event arrives later.
      const afterCancel: SearchEvent[] = []
      const cancel = search.search('wh\\w+', 0, (events) => afterCancel.push(...events), {
        regex: true,
      })
      cancel()
      await new Promise((r) => setTimeout(r, 80))
      expect(afterCancel).toEqual([])
      expect(terminated).toBe(true)
    } finally {
      search.close()
    }
  })

  it('does not falsely time out during slow main-thread extraction or non-regex searches', async () => {
    vi.spyOn(ipc, 'searchTextGet').mockImplementation(
      () => new Promise((r) => setTimeout(() => r([]), 70)),
    )
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    const slowBook = {
      sections: ['First whale chapter', 'Second whale chapter'].map((text) => ({
        createDocument: () =>
          new Promise<Document>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  body: {
                    nodeType: 1,
                    localName: 'body',
                    firstChild: { nodeType: 3, data: text, nextSibling: null },
                  },
                } as unknown as Document),
              70,
            ),
          ),
      })),
    } as unknown as Book

    let terminatedCount = 0
    const createWorker = (): SearchWorker => {
      const session = new SearchSession()
      const worker: SearchWorker = {
        onmessage: null,
        postMessage(msg: SearchRequest) {
          if (msg.type === 'add') {
            const events = session.add(msg.chapters)
            if (events.length) {
              queueMicrotask(() =>
                worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>),
              )
            }
          } else if (msg.type === 'search') {
            const events = session.search(msg.id, msg.query, msg.order, msg.options)
            if (events.length) {
              queueMicrotask(() =>
                worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>),
              )
            }
          } else {
            session.cancel()
          }
        },
        terminate() {
          terminatedCount++
        },
      }
      return worker
    }

    // Extraction takes ~210 ms total (70 ms IPC + 2 * 70 ms DOM) while watchdogMs is 30 ms.
    const search = new BookSearch('slow-extract', slowBook, {
      watchdogMs: 30,
      createWorker,
    })

    try {
      // 1. Regex search over slow main-thread extraction must complete without timing out.
      const regexEvents: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search(
          'wh\\w+',
          0,
          (events) => {
            regexEvents.push(...events)
            if (events.some((e) => e.type === 'done')) resolve()
          },
          { regex: true },
        )
      })
      expect(terminatedCount).toBe(0)
      expect(regexEvents.filter((e) => e.type === 'chapter').map((e) => e.index)).toEqual([0, 1])
      expect(regexEvents.at(-1)).toEqual({ type: 'done', id: 1, searched: 2, total: 2 })

      // 2. Non-regex search never arms the watchdog even if the worker responds slower than watchdogMs.
      vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([[0, 'whale here']])
      const plainEvents: SearchEvent[] = []
      const slowPlainWorker = (): SearchWorker => {
        const session = new SearchSession()
        const send = (events: SearchEvent[]) => {
          if (!events.length) return
          setTimeout(() => worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>), 80)
        }
        const worker: SearchWorker = {
          onmessage: null,
          postMessage(msg: SearchRequest) {
            if (msg.type === 'add') send(session.add(msg.chapters))
            else if (msg.type === 'search')
              send(session.search(msg.id, msg.query, msg.order, msg.options))
          },
          terminate() {
            terminatedCount++
          },
        }
        return worker
      }
      const plainSearch = new BookSearch('plain-slow', makeBook(['whale here']), {
        watchdogMs: 25,
        createWorker: slowPlainWorker,
      })
      try {
        await new Promise<void>((resolve) => {
          plainSearch.search('whale', 0, (events) => {
            plainEvents.push(...events)
            if (events.some((e) => e.type === 'done')) resolve()
          })
        })
        expect(terminatedCount).toBe(0)
        expect(plainEvents.at(-1)).toEqual({ type: 'done', id: 1, searched: 1, total: 1 })
      } finally {
        plainSearch.close()
      }
    } finally {
      search.close()
    }
  })

  it('recovers from a real catastrophic backtracking regex in an OS worker thread in < 2,000 ms', async () => {
    // Real Node worker_threads script running JS RegExp so `(a+)+$` genuinely blocks the thread.
    const workerCode = `
      const { parentPort } = require('node:worker_threads')
      const chapters = new Map()
      parentPort.on('message', (msg) => {
        if (msg.type === 'add') {
          const indices = []
          for (const c of msg.chapters) {
            chapters.set(c.index, c.text)
            indices.push(c.index)
          }
          parentPort.postMessage([{ type: 'indexed', indices }])
          return
        }
        if (msg.type !== 'search') return
        const events = []
        const re = msg.options?.regex ? new RegExp(msg.query, 'giu') : null
        for (const index of msg.order) {
          const text = chapters.get(index) ?? ''
          const matches = []
          if (re) {
            re.lastIndex = 0
            for (const m of text.matchAll(re)) {
              if (m[0].length) matches.push({ start: m.index, end: m.index + m[0].length, snippet: { before: '', match: m[0], after: '' } })
            }
          } else {
            let from = 0
            const low = text.toLowerCase()
            const q = msg.query.toLowerCase()
            for (;;) {
              const at = low.indexOf(q, from)
              if (at < 0) break
              matches.push({ start: at, end: at + q.length, snippet: { before: '', match: text.slice(at, at + q.length), after: '' } })
              from = at + q.length
            }
          }
          if (matches.length) events.push({ type: 'chapter', id: msg.id, index, matches })
        }
        events.push({ type: 'done', id: msg.id, searched: msg.order.length, total: msg.order.length })
        parentPort.postMessage(events)
      })
    `

    const evilText = `${'a'.repeat(32)}! whale in the deep.`
    vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([[0, evilText]])
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    const liveWorkers: NodeWorker[] = []
    const createWorker = (): SearchWorker => {
      const nw = new NodeWorker(workerCode, { eval: true })
      liveWorkers.push(nw)
      const adapter: SearchWorker = {
        onmessage: null,
        postMessage(msg) {
          nw.postMessage(msg)
        },
        terminate() {
          void nw.terminate()
        },
      }
      nw.on('message', (data: SearchEvent[]) => {
        adapter.onmessage?.({ data } as MessageEvent<SearchEvent[]>)
      })
      return adapter
    }

    const search = new BookSearch('redos-book', makeBook(['']), {
      watchdogMs: SEARCH_WATCHDOG_MS,
      createWorker,
    })

    try {
      // Warm up cached chapter load before timing the ReDoS recovery.
      await new Promise<void>((resolve) => {
        search.search('whale', 0, (events) => {
          if (events.some((e) => e.type === 'done')) resolve()
        })
      })

      const t0 = performance.now()
      const timedOutEvents: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search(
          '(a+)+$',
          0,
          (events) => {
            timedOutEvents.push(...events)
            if (events.some((e) => e.type === 'done')) resolve()
          },
          { regex: true },
        )
      })
      const recoveryMs = performance.now() - t0

      expect(timedOutEvents.at(-1)).toMatchObject({ type: 'done', timedOut: true })
      expect(recoveryMs).toBeLessThan(2_000)

      // Immediately after recovery, a normal search runs on the fresh thread and finds "whale".
      const followUp: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search('whale', 0, (events) => {
          followUp.push(...events)
          if (events.some((e) => e.type === 'done')) resolve()
        })
      })
      expect(followUp.filter((e) => e.type === 'chapter')).toHaveLength(1)
      expect(followUp.at(-1)).toMatchObject({ type: 'done', searched: 1, total: 1 })
    } finally {
      search.close()
      await Promise.all(liveWorkers.map((w) => w.terminate()))
    }
  })

  it('respawns a potentially wedged worker when cancelling a regex before watchdogMs', async () => {
    vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([[0, 'Call me Ishmael.']])
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    const spawned: { terminated: boolean; wedged: boolean; session: SearchSession }[] = []
    const createWorker = (): SearchWorker => {
      const state = { terminated: false, wedged: false, session: new SearchSession() }
      spawned.push(state)
      const worker: SearchWorker = {
        onmessage: null,
        postMessage(msg: SearchRequest) {
          if (state.terminated || state.wedged) return
          if (msg.type === 'add') {
            const events = state.session.add(msg.chapters)
            if (events.length) {
              queueMicrotask(() => {
                if (!state.terminated) {
                  worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>)
                }
              })
            }
            return
          }
          if (msg.type === 'cancel') {
            state.session.cancel()
            return
          }
          if (msg.options?.regex && msg.query === '(a+)+$') {
            // Worker is synchronously stuck in backtracking and cannot process cancel or later messages.
            state.wedged = true
            return
          }
          const events = state.session.search(msg.id, msg.query, msg.order, msg.options)
          if (events.length) {
            queueMicrotask(() => {
              if (!state.terminated) {
                worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>)
              }
            })
          }
        },
        terminate() {
          state.terminated = true
        },
      }
      return worker
    }

    const search = new BookSearch('cancel-regex-book', makeBook(['']), {
      watchdogMs: 5_000,
      createWorker,
    })

    try {
      const cancelRegex = search.search('(a+)+$', 0, () => {}, { regex: true })
      // Cancel well before watchdogMs (e.g. user toggles regex off or edits query).
      await Promise.resolve()
      cancelRegex()

      expect(spawned).toHaveLength(2)
      expect(spawned[0].terminated).toBe(true)
      expect(spawned[1].terminated).toBe(false)

      // Subsequent plain-text search runs immediately on the fresh worker.
      const events: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search('Ishmael', 0, (batch) => {
          events.push(...batch)
          if (batch.some((e) => e.type === 'done')) resolve()
        })
      })
      expect(events.filter((e) => e.type === 'chapter')).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'done', searched: 1, total: 1 })
    } finally {
      search.close()
    }
  })

  it('waits for worker indexing confirmation before arming the regex watchdog', async () => {
    vi.spyOn(ipc, 'searchTextGet').mockResolvedValue([[0, 'Call me Ishmael.']])
    vi.spyOn(ipc, 'searchTextPut').mockResolvedValue(undefined)

    let terminated = false
    const createWorker = (): SearchWorker => {
      const session = new SearchSession()
      const worker: SearchWorker = {
        onmessage: null,
        postMessage(msg: SearchRequest) {
          if (terminated) return
          if (msg.type === 'add') {
            // Simulate heavy CJK normalization in the worker taking 90 ms (> 40 ms watchdogMs).
            setTimeout(() => {
              if (terminated) return
              const indices = session.index(msg.chapters)
              const events = session.flush()
              worker.onmessage?.({
                data: [{ type: 'indexed', indices }, ...events],
              } as MessageEvent<SearchEvent[]>)
            }, 90)
            return
          }
          if (msg.type === 'search') {
            const events = session.search(msg.id, msg.query, msg.order, msg.options)
            if (events.length) {
              queueMicrotask(() => {
                if (!terminated) {
                  worker.onmessage?.({ data: events } as MessageEvent<SearchEvent[]>)
                }
              })
            }
          }
        },
        terminate() {
          terminated = true
        },
      }
      return worker
    }

    const search = new BookSearch('slow-index-book', makeBook(['']), {
      watchdogMs: 40,
      createWorker,
    })

    try {
      const events: SearchEvent[] = []
      await new Promise<void>((resolve) => {
        search.search(
          'Ish\\w+',
          0,
          (batch) => {
            events.push(...batch)
            if (batch.some((e) => e.type === 'done')) resolve()
          },
          { regex: true },
        )
      })
      expect(terminated).toBe(false)
      expect(events.filter((e) => e.type === 'chapter')).toHaveLength(1)
      expect(events.at(-1)).toEqual({ type: 'done', id: 1, searched: 1, total: 1 })
    } finally {
      search.close()
    }
  })
})
