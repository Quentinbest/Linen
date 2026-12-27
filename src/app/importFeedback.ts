// Messages for import outcomes (wording in the catalogue; PROVISIONAL until G4).

import { t } from '../lib/strings'
import type { MessageInput } from '../lib/reader/messages'
import type { ImportResult } from './ipc'

/** Why a file was rejected, in the UI language; an unknown code shows the core's text. */
function reasonText(code: string, args: string[], fallback: string): string {
  const m = (t.import.reasons as Record<string, string | ((...a: string[]) => string)>)[code]
  return typeof m === 'function' ? m(...args) : (m ?? fallback)
}

export interface ImportMessage extends MessageInput {
  /** B3, item 130(a): set for replaced books so the UI can attach Keep both and Undo. */
  bookId?: string
  expectedHash?: string
  replaced?: boolean
}

export function importMessages(results: ImportResult[]): ImportMessage[] {
  const out: ImportMessage[] = []
  for (const { path, outcome } of results) {
    switch (outcome.kind) {
      case 'imported':
        if (outcome.damaged > 0)
          out.push({ text: t.import.addedDamaged(outcome.title, outcome.damaged) })
        break
      case 'alreadyInLibrary':
        out.push({ text: t.import.alreadyInLibrary(path) })
        break
      case 'replaced':
        out.push({
          text:
            outcome.damaged > 0
              ? t.import.replacedDamaged(outcome.title, outcome.damaged)
              : t.import.replaced(outcome.title),
          bookId: outcome.book_id,
          expectedHash: outcome.content_hash,
          replaced: true,
        })
        break
      case 'rejected':
        out.push({
          text: outcome.drm
            ? t.import.drm(path)
            : outcome.hostile
              ? t.import.hostile(path)
              : t.import.rejected(path, reasonText(outcome.code, outcome.args, outcome.reason)),
          politeness: 'assertive',
        })
        break
    }
  }
  return out
}
