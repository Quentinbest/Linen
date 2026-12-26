// A8, A9, P§18: W3C AnnotationCollection exposed to extensions (including Markdown Export).
import { toW3C, type Annotation, type W3CAnnotation } from '../lib/annotations/model'

export type ExportedAnnotation = W3CAnnotation & { 'linen:chapter': string }

export interface AnnotationCollection {
  '@context': 'http://www.w3.org/ns/anno.jsonld'
  type: 'AnnotationCollection'
  label: string
  total: number
  first: { type: 'AnnotationPage'; items: ExportedAnnotation[] }
}

/**
 * Project the book's annotations into a W3C AnnotationCollection: placed and
 * reanchorable highlights in reading order, followed by unplaced highlights so
 * export never silently drops them (A8, A9).
 */
export function buildAnnotationCollection(o: {
  title: string
  source: string
  items: readonly Annotation[]
  order: (a: string, b: string) => number
  chapterOf: (a: Annotation) => string
}): AnnotationCollection {
  const placed = o.items
    .filter((a) => a.status !== 'unplaced')
    .sort((a, b) => o.order(a.cfi, b.cfi))
    .map((a) => ({
      ...toW3C(a, o.source),
      'linen:chapter': o.chapterOf(a),
    }))
  const unplaced = o.items
    .filter((a) => a.status === 'unplaced')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((a) => ({
      ...toW3C(a, o.source),
      'linen:chapter': '',
    }))
  const items = [...placed, ...unplaced]
  return {
    '@context': 'http://www.w3.org/ns/anno.jsonld',
    type: 'AnnotationCollection',
    label: o.title,
    total: items.length,
    first: { type: 'AnnotationPage', items },
  }
}
