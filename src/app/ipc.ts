// Typed wrappers over the Rust commands (src-tauri/src/commands.rs).

import { invoke } from '@tauri-apps/api/core'
import type { AnnotationRow } from '../lib/annotations/model'

export interface Book {
  id: string
  content_hash: string
  package_identifier: string | null
  file_path: string
  title: string
  title_source: 'package' | 'heading' | 'filename'
  authors: string[]
  language: string | null
  page_direction: string
  layout: 'reflowable' | 'fixed'
  has_page_list: boolean
  cover_path: string | null
  generated_cover_tint: string | null
  added_at: number
  opened_at: number | null
  finished_at: number | null
  replaced_at: number | null
  /** B3, item 130(a): true while a prior edition snapshot can still be restored. */
  has_replacement: boolean
  damaged_items: number
  fraction: number | null
  /** E6: the chapter at the saved position (Continue reading). */
  chapter_label: string | null
}

/** E10, G3: the book info sheet's extra fields. */
export interface BookInfo {
  a11y: [string, string][]
  file_size: number
  added_at: number
  publisher: string | null
  published: string | null
  identifier: string | null
  description: string | null
  /** Spine items, damaged ones included (E3: “3 of 62 chapters are damaged”). */
  chapters: number
}

export type ImportOutcome =
  | { kind: 'imported'; book_id: string; title: string; damaged: number }
  | { kind: 'alreadyInLibrary'; book_id: string }
  | {
      kind: 'replaced'
      book_id: string
      title: string
      damaged: number
      content_hash: string
    }
  | {
      kind: 'rejected'
      /** L-1: worded by `t.import.reasons[code]`; `reason` is the core's English text. */
      code: string
      args: string[]
      reason: string
      hostile: boolean
      drm: boolean
    }

export interface ImportResult {
  path: string
  outcome: ImportOutcome
}

export interface KeepBothResult {
  original_book_id: string
  new_book_id: string
}

export type CommandError =
  { kind: 'saveFailed'; message: string } | { kind: 'failed'; message: string }

export function isCommandError(e: unknown): e is CommandError {
  return typeof e === 'object' && e !== null && 'kind' in e && 'message' in e
}

export const ipc = {
  libraryList: () => invoke<Book[]>('library_list'),
  libraryImport: (paths: string[]) => invoke<ImportResult[]>('library_import', { paths }),
  libraryReplaceUndo: (bookId: string, expectedContentHash?: string | null) =>
    invoke<Book>('library_replace_undo', {
      bookId,
      expectedContentHash: expectedContentHash ?? null,
    }),
  libraryReplaceKeepBoth: (bookId: string, expectedContentHash?: string | null) =>
    invoke<KeepBothResult>('library_replace_keep_both', {
      bookId,
      expectedContentHash: expectedContentHash ?? null,
    }),
  /** The book file for the reader (library files only). */
  bookBytes: (bookId: string) => invoke<ArrayBuffer>('book_bytes', { bookId }),
  bookDamage: (bookId: string) => invoke<string[]>('book_damage', { bookId }),
  searchTextGet: (bookId: string) => invoke<[number, string][]>('search_text_get', { bookId }),
  searchTextPut: (bookId: string, chapters: [number, string][]) =>
    invoke<void>('search_text_put', { bookId, chapters }),
  annotationsList: (bookId: string) => invoke<AnnotationRow[]>('annotations_list', { bookId }),
  annotationSave: (annotation: AnnotationRow) => invoke<void>('annotation_save', { annotation }),
  annotationDelete: (id: string) => invoke<void>('annotation_delete', { id }),
  annotationRestore: (id: string) => invoke<void>('annotation_restore', { id }),
  openExternal: (url: string) => invoke<void>('open_external', { url }),
  openSoftwareUpdate: () => invoke<void>('open_software_update'),
  /** 1.1: a definition from this Mac's dictionaries, or null. */
  lookUp: (text: string) => invoke<string | null>('look_up', { text }),
  openDictionary: (text: string) => invoke<void>('open_dictionary', { text }),
  // Reading Lens Stage 2b: the reader's MDX dictionaries (DX1, DX2, DX11).
  dictList: () => invoke<DictionaryRow[]>('dict_list'),
  dictImport: (path: string) => invoke<DictionaryRow>('dict_import', { path }),
  dictCancelImport: () => invoke<void>('dict_cancel_import'),
  dictRemove: (id: string) => invoke<void>('dict_remove', { id }),
  dictEnable: (id: string, enabled: boolean) => invoke<void>('dict_enable', { id, enabled }),
  dictReorder: (ids: string[]) => invoke<void>('dict_reorder', { ids }),
  dictLookup: (text: string) => invoke<DictHit[]>('dict_lookup', { text }),
  dictRelease: (generations: string[]) => invoke<void>('dict_release', { generations }),
  copyText: (text: string) => invoke<void>('copy_text', { text }),
  bookSettingsGet: (bookId: string) =>
    invoke<[string, string | null] | null>('book_settings_get', { bookId }),
  bookSettingsSet: (bookId: string, layoutMode: string, navigatorDocked: string | null) =>
    invoke<void>('book_settings_set', { bookId, layoutMode, navigatorDocked }),
  positionSave: (bookId: string, cfi: string, fraction: number, chapterLabel: string | null) =>
    invoke<void>('position_save', { bookId, cfi, fraction, chapterLabel }),
  libraryRemove: (bookId: string) => invoke<void>('library_remove', { bookId }),
  libraryRestore: (bookId: string) => invoke<void>('library_restore', { bookId }),
  bookShowFile: (bookId: string) => invoke<void>('book_show_file', { bookId }),
  bookInfo: (bookId: string) => invoke<BookInfo>('book_info', { bookId }),
  libraryFolder: () => invoke<string>('library_folder'),
  /** §6.4: first paint of the library or of the resumed book (timed in test builds). */
  startupMark: (what: 'library' | 'book') => invoke<void>('startup_mark', { what }),
  libraryFolderShow: () => invoke<void>('library_folder_show'),
  /** D2, item 132: create a verified backup inside `destDir`, or restore from `backupDir`. */
  libraryBackupCreate: (destDir: string) =>
    invoke<BackupResult>('library_backup_create', { destDir }),
  libraryBackupRestore: (backupDir: string) =>
    invoke<RestoreResult>('library_backup_restore', { backupDir }),
  crashLogExists: () => invoke<boolean>('crash_log_exists'),
  crashLogShow: () => invoke<void>('crash_log_show'),
  appRestart: () => invoke<void>('app_restart'),
  openReleasePage: (version: string) => invoke<void>('open_release_page', { version }),
  /** D6, item 131: run one on-demand update check regardless of `autoCheckUpdates`. */
  updaterCheckNow: () => invoke<UpdateCheckStatus>('updater_check_now'),
  positionGet: (bookId: string) => invoke<[string, number] | null>('position_get', { bookId }),
  settingGet: (key: string) => invoke<string | null>('setting_get', { key }),
  settingSet: (key: string, value: string) => invoke<void>('setting_set', { key, value }),
  /** Results of files opened from the OS before the UI was listening. */
  openedTake: () => invoke<ImportResult[]>('opened_take'),
  /** T8, S11: Dock auto-hide and full screen, for the chrome's reveal zones. */
  screenEdges: () =>
    invoke<{
      dock_autohide: boolean
      dock_edge: string
      fullscreen: boolean
      menu_bar_height: number
    }>('screen_edges'),
  /** Screens 02/03: the window buttons show with the reader's controls. */
  setWindowControls: (visible: boolean) => invoke<void>('set_window_controls', { visible }),
  /** N5: the answer to `app-quitting`: saved (the app quits or restarts), or not (it stays open). */
  quitReady: (saved: boolean) => invoke<void>('quit_ready', { saved }),
  /** N5: `app-quitting` arrived and saving is under way (the core waits longer). */
  quitSaving: () => invoke<void>('quit_saving'),
  /** E5: “Quit Anyway”: leave without the changes that could not be saved. */
  quitDiscard: () => invoke<void>('quit_discard'),
  /** L-4: macOS's preferred languages, most preferred first (follows the per-app language). */
  preferredLanguages: () => invoke<string[]>('preferred_languages'),
  /** T6: VoiceOver running (single-key shortcuts and page-turn motion switch off). */
  screenReaderRunning: () => invoke<boolean>('screen_reader_running'),
  /** T7: what each physical key prints in the current layout, keyed by KeyboardEvent.code. */
  keyboardLayoutLabels: () => invoke<Record<string, string>>('keyboard_layout_labels'),
}

/** Reading Lens DX1: a dictionary the reader added. */
export interface DictionaryRow {
  id: string
  name: string
  title: string
  source_hash: string
  generation: string
  position: number
  enabled: boolean
  entries: number
  resources: number
  added_at: number
  updated_at: number
}

/** DX11: a dictionary with an entry for a selection; its entry shows at `linen-dict://<generation>/`. */
export interface DictHit {
  id: string
  title: string
  generation: string
  headword: string
  forWord: string | null
}

/** D2, item 132: metadata stored in `backup.json` beside `linen.db`. */
export interface BackupManifest {
  version: number
  created_at: string
  app_version: string
  schema_version: number
  db_sha256: string
  book_count: number
  reason: string
}

export interface BackupResult {
  path: string
  manifest: BackupManifest
}

export interface RestoreResult {
  restored_from: string
  before_restore_path: string
  manifest: BackupManifest
}

/** D6, item 131: result returned by `updater_check_now`. */
export type UpdateCheckStatus =
  | { status: 'up-to-date' }
  | { status: 'available'; version: string }
  | { status: 'installed'; version: string }
  | { status: 'unavailable'; message?: string }

/** DX3: why a dictionary could not be added. */
export type DictError =
  | { kind: 'alreadyInstalled'; title: string }
  | { kind: 'registered' | 'lzo' | 'changed' | 'cancelled' | 'notMdx' }
  | { kind: 'encoding'; name: string }
  | { kind: 'damaged' | 'tooLarge' | 'failed'; message: string }
