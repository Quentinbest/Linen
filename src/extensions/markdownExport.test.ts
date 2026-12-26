// Phase 7 Done-when: Markdown Export output matches a golden file. The built-in
// extension's own script runs here with a stand-in for the Host API.
import { describe, expect, it } from 'vitest'
import source from '../../src-tauri/src/extensions/builtin/markdown-export/main.js?raw'
import input from './golden/markdown-export.input.json'
import expected from './golden/markdown-export.expected.md?raw'
import { buildAnnotationCollection } from '../reader/annotationCollection'
import type { Annotation } from '../lib/annotations/model'

function load() {
  const self: { markdownExport?: { markdown(c: unknown): string } } = {}
  const linen = { commands: { register: () => Promise.resolve(true) } }
  new Function('self', 'linen', source)(self, linen)
  return self.markdownExport!
}

describe('Markdown Export (built in)', () => {
  it('matches the golden file', () => {
    expect(load().markdown(input)).toBe(expected)
  })

  it('omits the Unplaced heading when all items are anchored', () => {
    const anchoredOnly = {
      ...input,
      first: {
        ...input.first,
        items: input.first.items.map((item) => ({ ...item, 'linen:anchorStatus': 'anchored' })),
      },
    }
    const md = load().markdown(anchoredOnly)
    expect(md).toBe(expected)
    expect(md).not.toContain('## Unplaced')
  })

  it('groups unplaced annotations under ## Unplaced at the end', () => {
    const mixed = {
      ...input,
      total: 5,
      first: {
        ...input.first,
        items: [
          ...input.first.items.map((item) => ({ ...item, 'linen:anchorStatus': 'anchored' })),
          {
            id: 'urn:uuid:4',
            type: 'Annotation',
            motivation: 'commenting',
            body: [
              {
                type: 'TextualBody',
                value: 'Still valuable after the revised edition.',
                format: 'text/plain',
                purpose: 'commenting',
              },
            ],
            target: {
              source: 'urn:x',
              selector: [
                { type: 'FragmentSelector', value: 'epubcfi(/6/4!/4/8,/1:0,/1:20)' },
                {
                  type: 'TextQuoteSelector',
                  exact: 'A passage cut from the second edition',
                  prefix: '',
                  suffix: '',
                },
              ],
            },
            'linen:color': 'blue',
            'linen:anchorStatus': 'unplaced',
            'linen:chapter': '',
          },
          {
            id: 'urn:uuid:5',
            type: 'Annotation',
            motivation: 'highlighting',
            body: [],
            target: {
              source: 'urn:x',
              selector: [
                { type: 'FragmentSelector', value: 'epubcfi(/6/8!/4/2,/1:0,/1:12)' },
                {
                  type: 'TextQuoteSelector',
                  exact: 'Another lost line',
                  prefix: '',
                  suffix: '',
                },
              ],
            },
            'linen:color': 'yellow',
            'linen:anchorStatus': 'unplaced',
            'linen:chapter': '',
          },
        ],
      },
    }
    const md = load().markdown(mixed)
    expect(md).toBe(
      [
        '# Moby Dick',
        '',
        '5 highlights',
        '',
        '## I: Loomings',
        '',
        '> a damp, drizzly November in my soul',
        '',
        '*Yellow*',
        '',
        '> There now is your insular city of the Manhattoes,',
        '> belted round by wharves',
        '',
        'Ishmael frames the voyage as a cure for his own gloom.',
        '',
        '*Green*',
        '',
        '## II: The Carpetbag',
        '',
        '> I stuffed a shirt or two into my old carpetbag',
        '',
        '*Rose*',
        '',
        '## Unplaced',
        '',
        '> A passage cut from the second edition',
        '',
        'Still valuable after the revised edition.',
        '',
        '*Blue*',
        '',
        '> Another lost line',
        '',
        '*Yellow*',
        '',
      ].join('\n'),
    )
  })

  it('exports the collection produced by buildAnnotationCollection end-to-end', () => {
    const items: Annotation[] = [
      {
        id: '1',
        bookId: 'b1',
        anchoredContentHash: 'h2',
        color: 'yellow',
        cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:10)',
        quote: { exact: 'Placed quote', prefix: '', suffix: '' },
        note: null,
        createdAt: 1000,
        updatedAt: 1000,
        status: 'anchored',
      },
      {
        id: '2',
        bookId: 'b1',
        anchoredContentHash: 'h1',
        color: 'rose',
        cfi: 'epubcfi(/6/6!/4/2,/1:0,/1:10)',
        quote: { exact: 'Unplaced quote', prefix: '', suffix: '' },
        note: 'Kept on export',
        createdAt: 2000,
        updatedAt: 2000,
        status: 'unplaced',
      },
    ]
    const collection = buildAnnotationCollection({
      title: 'Test Book',
      source: 'urn:uuid:test',
      items,
      order: (a, b) => a.localeCompare(b),
      chapterOf: () => 'Chapter 1',
    })
    expect(load().markdown(collection)).toBe(
      [
        '# Test Book',
        '',
        '2 highlights',
        '',
        '## Chapter 1',
        '',
        '> Placed quote',
        '',
        '*Yellow*',
        '',
        '## Unplaced',
        '',
        '> Unplaced quote',
        '',
        'Kept on export',
        '',
        '*Rose*',
        '',
      ].join('\n'),
    )
  })
})
