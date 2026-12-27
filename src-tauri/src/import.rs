//! Import pipeline (plan Phase 1, B3, E3, E4).
//!
//! validate (zip limits, XML entities, DRM) → hash → duplicate or updated-file
//! check (B3) → copy into the library atomically → metadata and cover → store.

use crate::epub::{self, Rejection};
use crate::store::{
    now_ms, read_book_snapshot, read_position_snapshot, AnnotationSnapshot, BookRow,
    DamageSnapshot, Store, StoreError,
};
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Covers larger than this are not extracted; the generated cover is used instead.
const MAX_COVER_BYTES: u64 = 10 << 20;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImportOutcome {
    /// A new book. `damaged` counts unreadable spine items (E3).
    Imported {
        book_id: String,
        title: String,
        damaged: usize,
    },
    /// The same file is already in the library (B3): nothing copied.
    AlreadyInLibrary { book_id: String },
    /// A changed file of a book already in the library (same OPF identifier, B3):
    /// the copy was replaced and its annotations are queued for re-anchoring.
    Replaced {
        book_id: String,
        title: String,
        damaged: usize,
        content_hash: String,
    },
    /// Not imported. The UI words `code` with `args` (L-1); `reason` is the English
    /// text, for logs.
    Rejected {
        code: String,
        args: Vec<String>,
        reason: String,
        hostile: bool,
        drm: bool,
    },
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct KeepBothResult {
    pub original_book_id: String,
    pub new_book_id: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error("could not write to the library: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
}

pub struct Library {
    /// ~/Library/Application Support/app.linen.reader/Books (B3)
    pub books_dir: PathBuf,
    pub covers_dir: PathBuf,
    /// Installed extension packages, one folder per extension id (§7.2).
    pub extensions_dir: PathBuf,
    /// Reading Lens DX1: the reader's dictionaries, one folder per generation.
    pub dictionaries_dir: PathBuf,
}

impl Library {
    pub fn new(root: &Path) -> std::io::Result<Self> {
        let lib = Library {
            books_dir: root.join("Books"),
            covers_dir: root.join("Covers"),
            extensions_dir: root.join("Extensions"),
            dictionaries_dir: root.join("Dictionaries"),
        };
        std::fs::create_dir_all(&lib.books_dir)?;
        std::fs::create_dir_all(&lib.covers_dir)?;
        std::fs::create_dir_all(&lib.extensions_dir)?;
        std::fs::create_dir_all(&lib.dictionaries_dir)?;
        Ok(lib)
    }

    /// A book file the store recorded, found in this library by its file name. D2: the
    /// folder is the whole backup and can come back somewhere else (a new Mac, another
    /// user name), so the recorded folder is not trusted; nothing outside the library is.
    pub fn book_file(&self, stored: &str) -> Option<PathBuf> {
        inside(&self.books_dir, stored)
    }

    /// A cover the store recorded, found in this library by its file name (as `book_file`).
    pub fn cover_file(&self, stored: &str) -> Option<PathBuf> {
        inside(&self.covers_dir, stored)
    }
}

/// `dir` joined with the file name of `stored`, if that is a file really inside `dir`
/// (a symbolic link out of it does not count).
fn inside(dir: &Path, stored: &str) -> Option<PathBuf> {
    let name = Path::new(stored).file_name()?;
    let file = dir.join(name).canonicalize().ok()?;
    let dir = dir.canonicalize().ok()?;
    (file.starts_with(&dir) && file.is_file()).then_some(file)
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn hostile(r: &Rejection) -> bool {
    matches!(
        r,
        Rejection::TooManyEntries
            | Rejection::TooLarge
            | Rejection::CompressionRatio(_)
            | Rejection::UnsafePath(_)
            | Rejection::Symlink(_)
            | Rejection::XmlEntities(_)
    )
}

/// Write `data` to `dest` atomically: a temporary file in the same folder, synced, then renamed (E5).
fn write_atomic(dest: &Path, mut data: impl Read) -> std::io::Result<()> {
    let tmp = dest.with_extension("partial");
    {
        let mut f = std::fs::File::create(&tmp)?;
        std::io::copy(&mut data, &mut f)?;
        f.flush()?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, dest)
}

/// A stable tint for the generated typographic cover (E4), derived from the title.
pub fn cover_tint(title: &str) -> String {
    // Screen 01's cover tints (the same list as src/lib/library/tint.ts, whose test
    // keeps the lettering above 7:1, X1); chosen by a hash of the title.
    const TINTS: [&str; 14] = [
        "#B9C6CC", "#D8C8A8", "#C9BED6", "#BCC9A8", "#E0C4BE", "#A9B4A4", "#D6CFC0", "#CDB592",
        "#D9B8A0", "#C8D3B6", "#C9A9A6", "#B8B3A6", "#D8C3CF", "#CFC39A",
    ];
    let h = title
        .bytes()
        .fold(2166136261u32, |h, b| (h ^ b as u32).wrapping_mul(16777619));
    TINTS[(h as usize) % TINTS.len()].to_string()
}

/// B3-guard: a title with case and spacing ignored. Sync matches books by it too (SY8).
pub fn fold_title(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn same_title(a: &str, b: &str) -> bool {
    fold_title(a) == fold_title(b)
}

fn file_stem_title(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().replace(['_', '-'], " "))
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Untitled".into())
}

pub fn import_book(
    store: &mut Store,
    lib: &Library,
    source: &Path,
) -> Result<ImportOutcome, ImportError> {
    let hash = sha256_file(source)?;
    if let Some(book_id) = store.book_by_hash(&hash)? {
        // A book removed this session comes back as it was (G4, provisional).
        store.restore_book(&book_id)?;
        return Ok(ImportOutcome::AlreadyInLibrary { book_id });
    }
    // Parsing untrusted files must never take the app down: a panic here (a parser
    // bug) rejects this one file. It could not unwind through the WebView's native
    // callback, so uncaught it would abort the process.
    let parsed = std::panic::catch_unwind(|| epub::open(source))
        .unwrap_or_else(|_| Err(Rejection::BadPackage));
    let (mut archive, package) = match parsed {
        Ok(x) => x,
        Err(r) => {
            let (code, args) = r.code();
            return Ok(ImportOutcome::Rejected {
                code: code.into(),
                args,
                hostile: hostile(&r),
                drm: matches!(r, Rejection::Drm(_)),
                reason: r.to_string(),
            });
        }
    };
    if package.spine.is_empty() {
        return Ok(ImportOutcome::Rejected {
            code: "no_chapters".into(),
            args: vec![],
            hostile: false,
            drm: false,
            reason: "none of the book's chapters could be opened".into(),
        });
    }

    // E4: title from the package, else the first heading, else the file name.
    let md = &package.metadata;
    let (title, title_source) = match (&md.title, &package.first_heading) {
        (Some(t), _) => (t.clone(), "package"),
        (None, Some(h)) => (h.clone(), "heading"),
        (None, None) => (file_stem_title(source), "filename"),
    };

    // B3: the same OPF identifier with different bytes is an updated file. Guard
    // (assumption, docs/decisions.md): identifiers are sometimes reused or left as
    // placeholders, so the package titles must also match; otherwise it is a new book.
    let existing = match (md.package_identifier.as_deref(), md.title.as_deref()) {
        (Some(ident), Some(package_title)) => store
            .books_by_package_identifier(ident)?
            .into_iter()
            .find(|(_, _, t)| same_title(t, package_title))
            .map(|(id, path, _)| (id, path)),
        _ => None,
    };
    let book_id = existing
        .as_ref()
        .map(|(id, _)| id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    // B3, E5, item 130(a): each version of a book has files of its own. A replacement
    // is written beside the copy it replaces; the prior edition and its snapshot are
    // retained for 14 days so replacement is reversible with Undo or Keep both.
    let stem = format!("{book_id}-{}", &hash[..12]);
    let dest = lib.books_dir.join(format!("{stem}.epub"));
    let old_files: Vec<PathBuf> = match &existing {
        Some((_, old_path)) => {
            let old_cover: Option<String> = store
                .conn()
                .query_row(
                    "SELECT cover_path FROM books WHERE id = ?1",
                    [&book_id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            [
                lib.book_file(old_path),
                old_cover.and_then(|c| lib.cover_file(&c)),
            ]
            .into_iter()
            .flatten()
            .collect()
        }
        None => Vec::new(),
    };
    let mut new_cover: Option<String> = None;
    let mut superseded_replacement: Option<(String, Option<String>)> = None;
    let stored = (|| -> Result<(), ImportError> {
        write_atomic(&dest, std::fs::File::open(source)?)?;

        let cover_path = match &package.cover {
            Some(href) => extract_cover(&mut archive, href, &lib.covers_dir, &stem)?,
            None => None,
        };
        new_cover.clone_from(&cover_path);
        let tint = cover_path.is_none().then(|| cover_tint(&title));
        let authors = serde_json::to_string(&md.authors).unwrap_or_else(|_| "[]".into());
        let a11y = serde_json::to_string(&md.a11y).unwrap_or_else(|_| "[]".into());
        let now = now_ms();

        let tx = store.conn_mut().transaction()?;
        if existing.is_some() {
            // B3, item 130(a): snapshot the book, position, damage, and pre-reanchor
            // annotations before updating the row or marking annotations for re-anchoring.
            let snapshot = Store::snapshot_book_in_tx(&tx, &book_id, now)?;
            superseded_replacement = Store::write_replacement_in_tx(&tx, &snapshot)?;
            tx.execute(
                "UPDATE books SET content_hash = ?2, file_path = ?3, title = ?4, title_source = ?5, authors = ?6,
                     language = ?7, page_direction = ?8, layout = ?9, has_page_list = ?10, a11y_metadata = ?11,
                     cover_path = ?12, generated_cover_tint = ?13, replaced_at = ?14, removed_at = NULL
                 WHERE id = ?1",
                params![
                    book_id, hash, dest.to_string_lossy(), title, title_source, authors, md.language,
                    md.page_direction, md.layout, md.has_page_list as i64, a11y, cover_path, tint, now
                ],
            )?;
            // Annotations were anchored to the old file; re-anchoring runs when the book opens (B3, Phase 5).
            tx.execute(
                "UPDATE annotations SET anchor_status = 'reanchor' WHERE book_id = ?1 AND anchored_content_hash != ?2",
                params![book_id, hash],
            )?;
            tx.execute("DELETE FROM book_damage WHERE book_id = ?1", [&book_id])?;
        } else {
            tx.execute(
                "INSERT INTO books (id, content_hash, package_identifier, file_path, title, title_source, authors,
                     language, page_direction, layout, has_page_list, a11y_metadata, cover_path, generated_cover_tint,
                     added_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    book_id, hash, md.package_identifier, dest.to_string_lossy(), title, title_source, authors,
                    md.language, md.page_direction, md.layout, md.has_page_list as i64, a11y, cover_path, tint, now
                ],
            )?;
        }
        for d in &package.damage {
            tx.execute(
                "INSERT OR REPLACE INTO book_damage (book_id, item_href, error_kind) VALUES (?1, ?2, ?3)",
                params![book_id, d.item_href, d.error_kind],
            )?;
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = stored {
        let new_file = (!old_files.contains(&dest)).then(|| dest.to_string_lossy().into_owned());
        let new_cov = new_cover.filter(|c| !old_files.contains(&PathBuf::from(c)));
        if new_file.is_some() || new_cov.is_some() {
            delete_unreferenced_files(store, lib, [(new_file, new_cov)]);
        }
        return Err(e);
    }
    if let Some((even_older_file, even_older_cover)) = superseded_replacement {
        delete_unreferenced_files(store, lib, [(Some(even_older_file), even_older_cover)]);
    }

    let damaged = package.damage.len();
    Ok(if existing.is_some() {
        ImportOutcome::Replaced {
            book_id,
            title,
            damaged,
            content_hash: hash,
        }
    } else {
        ImportOutcome::Imported {
            book_id,
            title,
            damaged,
        }
    })
}

/// B3, item 130(a): delete candidate book/cover files inside `lib` only when no row
/// in `books` or `book_replacements` references their file name.
pub fn delete_unreferenced_files(
    store: &Store,
    lib: &Library,
    candidates: impl IntoIterator<Item = (Option<String>, Option<String>)>,
) {
    let Ok((ref_books, ref_covers)) = store.referenced_asset_names() else {
        return;
    };
    let remove_if_unused = |resolve: fn(&Library, &str) -> Option<PathBuf>,
                            refs: &HashSet<std::ffi::OsString>,
                            stored: &str| {
        if stored.is_empty() {
            return;
        }
        let Some(name) = Path::new(stored).file_name() else {
            return;
        };
        if refs.contains(name) {
            return;
        }
        if let Some(path) = resolve(lib, stored) {
            if path.file_name().is_some_and(|n| refs.contains(n)) {
                return;
            }
            let _ = std::fs::remove_file(path);
        }
    };
    for (file, cover) in candidates {
        if let Some(f) = file.as_deref() {
            remove_if_unused(Library::book_file, &ref_books, f);
        }
        if let Some(c) = cover.as_deref() {
            remove_if_unused(Library::cover_file, &ref_covers, c);
        }
    }
}

/// B3, item 130(a): restore the saved prior edition onto `book_id` in one transaction
/// and delete the discarded new edition's files once unreferenced. When
/// `expected_content_hash` is set, refuses cleanly if a later replacement changed the book.
pub fn undo_replacement(
    store: &mut Store,
    lib: &Library,
    book_id: &str,
    expected_content_hash: Option<&str>,
) -> Result<BookRow, ImportError> {
    let snapshot = store
        .replacement_snapshot(book_id)?
        .ok_or_else(|| ImportError::NotFound("no previous edition is available".into()))?;
    if lib.book_file(&snapshot.prior_file_path).is_none() {
        return Err(ImportError::NotFound(
            "the previous edition file is missing from the library".into(),
        ));
    }
    let tx = store.conn_mut().transaction()?;
    let (current_hash, discarded_file, discarded_cover): (String, String, Option<String>) = tx
        .query_row(
            "SELECT content_hash, file_path, cover_path FROM books WHERE id = ?1",
            [book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
    if expected_content_hash.is_some_and(|expected| current_hash != expected) {
        return Err(ImportError::Conflict(
            "the book has changed since this update".into(),
        ));
    }
    Store::restore_snapshot_in_tx(&tx, &snapshot)?;
    tx.commit()?;
    delete_unreferenced_files(store, lib, [(Some(discarded_file), discarded_cover)]);
    store
        .book(book_id)?
        .ok_or_else(|| ImportError::NotFound("restored book was not found".into()))
}

/// B3, item 130(a): keep both editions as distinct books. The original `book_id` gets
/// back its prior edition and 100% of its pre-reanchor annotations; the newly imported
/// edition moves to a fresh `new_book_id` with any new-edition-only annotations and state.
/// When `expected_content_hash` is set, refuses cleanly if a later replacement changed the book.
pub fn keep_both_replacement(
    store: &mut Store,
    lib: &Library,
    book_id: &str,
    expected_content_hash: Option<&str>,
) -> Result<KeepBothResult, ImportError> {
    let snapshot = store
        .replacement_snapshot(book_id)?
        .ok_or_else(|| ImportError::NotFound("no previous edition is available".into()))?;
    if lib.book_file(&snapshot.prior_file_path).is_none() {
        return Err(ImportError::NotFound(
            "the previous edition file is missing from the library".into(),
        ));
    }
    let new_book_id = uuid::Uuid::new_v4().to_string();
    let tx = store.conn_mut().transaction()?;
    let current_book = read_book_snapshot(&tx, book_id)?;
    if expected_content_hash.is_some_and(|expected| current_book.content_hash != expected) {
        return Err(ImportError::Conflict(
            "the book has changed since this update".into(),
        ));
    }
    if lib.book_file(&current_book.file_path).is_none() {
        return Err(ImportError::NotFound(
            "the updated edition file is missing from the library".into(),
        ));
    }
    let current_position = read_position_snapshot(&tx, book_id)?;
    let current_damage: Vec<DamageSnapshot> = {
        let mut stmt = tx.prepare(
            "SELECT item_href, error_kind FROM book_damage WHERE book_id = ?1 ORDER BY item_href",
        )?;
        let rows = stmt.query_map([book_id], |r| {
            Ok(DamageSnapshot {
                item_href: r.get(0)?,
                error_kind: r.get(1)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let current_search_text: Vec<(i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT section, text FROM search_text WHERE book_id = ?1 AND content_hash = ?2 ORDER BY section",
        )?;
        let rows = stmt.query_map(params![book_id, current_book.content_hash], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let prior_ids: HashSet<&str> = snapshot.annotations.iter().map(|a| a.id.as_str()).collect();
    let new_only_annotations: Vec<AnnotationSnapshot> = {
        let mut stmt = tx.prepare(
            "SELECT id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                    quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at,
                    anchor_status
             FROM annotations WHERE book_id = ?1 AND anchored_content_hash = ?2
             ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map(params![book_id, current_book.content_hash], |r| {
            Ok(AnnotationSnapshot {
                id: r.get(0)?,
                book_id: r.get(1)?,
                anchored_content_hash: r.get(2)?,
                color: r.get(3)?,
                cfi_range: r.get(4)?,
                quote_exact: r.get(5)?,
                quote_prefix: r.get(6)?,
                quote_suffix: r.get(7)?,
                note: r.get(8)?,
                created_at: r.get(9)?,
                updated_at: r.get(10)?,
                deleted_at: r.get(11)?,
                anchor_status: r.get(12)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|a| !prior_ids.contains(a.id.as_str()))
            .collect()
    };

    // Restore the original book first so `current_book.content_hash` is freed in the
    // UNIQUE `books_content_hash` index before inserting the new edition row.
    Store::restore_snapshot_in_tx(&tx, &snapshot)?;

    let new_added_at = current_book.replaced_at.unwrap_or_else(now_ms);
    let new_opened_at = (current_book.opened_at != snapshot.book.opened_at)
        .then_some(current_book.opened_at)
        .flatten();
    let new_finished_at = (current_book.finished_at != snapshot.book.finished_at)
        .then_some(current_book.finished_at)
        .flatten();
    tx.execute(
        "INSERT INTO books (id, content_hash, package_identifier, file_path, title, title_source,
             authors, language, page_direction, writing_mode, layout, has_page_list, a11y_metadata,
             cover_path, generated_cover_tint, added_at, opened_at, finished_at, replaced_at, removed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, NULL, NULL)",
        params![
            new_book_id,
            current_book.content_hash,
            current_book.package_identifier,
            current_book.file_path,
            current_book.title,
            current_book.title_source,
            current_book.authors,
            current_book.language,
            current_book.page_direction,
            current_book.writing_mode,
            current_book.layout,
            current_book.has_page_list,
            current_book.a11y_metadata,
            current_book.cover_path,
            current_book.generated_cover_tint,
            new_added_at,
            new_opened_at,
            new_finished_at,
        ],
    )?;
    if current_position != snapshot.position {
        if let Some(pos) = current_position {
            tx.execute(
                "INSERT INTO positions (book_id, cfi, fraction, updated_at, chapter_label)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    new_book_id,
                    pos.cfi,
                    pos.fraction,
                    pos.updated_at,
                    pos.chapter_label
                ],
            )?;
        }
    }
    for d in &current_damage {
        tx.execute(
            "INSERT INTO book_damage (book_id, item_href, error_kind) VALUES (?1, ?2, ?3)",
            params![new_book_id, d.item_href, d.error_kind],
        )?;
    }
    for (section, text) in &current_search_text {
        tx.execute(
            "INSERT INTO search_text (book_id, content_hash, section, text) VALUES (?1, ?2, ?3, ?4)",
            params![new_book_id, current_book.content_hash, section, text],
        )?;
    }
    for a in &new_only_annotations {
        tx.execute(
            "INSERT INTO annotations (
                 id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                 quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at,
                 anchor_status
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                a.id,
                new_book_id,
                a.anchored_content_hash,
                a.color,
                a.cfi_range,
                a.quote_exact,
                a.quote_prefix,
                a.quote_suffix,
                a.note,
                a.created_at,
                a.updated_at,
                a.deleted_at,
                a.anchor_status,
            ],
        )?;
    }
    tx.commit()?;
    Ok(KeepBothResult {
        original_book_id: book_id.to_string(),
        new_book_id,
    })
}

fn extract_cover<R: Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    href: &str,
    dir: &Path,
    stem: &str,
) -> std::io::Result<Option<String>> {
    let Ok(entry) = crate::epub::by_decoded_name(archive, href) else {
        return Ok(None);
    };
    if entry.size() > MAX_COVER_BYTES {
        return Ok(None);
    }
    let ext = Path::new(href)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| {
            ["jpg", "jpeg", "png", "gif", "webp", "svg"].contains(&e.to_ascii_lowercase().as_str())
        })
        .unwrap_or("img")
        .to_ascii_lowercase();
    let dest = dir.join(format!("{stem}.{ext}"));
    write_atomic(&dest, entry.take(MAX_COVER_BYTES))?;
    Ok(Some(dest.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cover_tints_match_the_ui_list() {
        // src/lib/library/tint.ts holds the same list, with the contrast test.
        let ts = include_str!("../../src/lib/library/tint.ts");
        for n in 0..40 {
            let tint = cover_tint(&format!("Title {n}"));
            assert!(
                ts.contains(&format!("'{tint}'")),
                "{tint} is not in tint.ts"
            );
        }
    }

    /// Where CI and scripts/ci-local.sh fetch and generate the corpus, a missing file
    /// fails the test instead of skipping it, so a green run means the corpus ran.
    fn corpus_required() -> bool {
        std::env::var_os("LINEN_REQUIRE_CORPUS").is_some_and(|v| !v.is_empty() && v != "0")
    }

    fn corpus(name: &str) -> Option<PathBuf> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("corpus");
        let found = [
            root.join("cache").join(name),
            root.join("generated").join(name),
        ]
        .into_iter()
        .find(|p| p.exists());
        assert!(
            found.is_some() || !corpus_required(),
            "corpus file {name} is missing: run scripts/corpus/fetch.py and generate.py"
        );
        found
    }

    fn setup() -> (tempfile::TempDir, Store, Library) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("linen.db")).unwrap();
        let lib = Library::new(dir.path()).unwrap();
        (dir, store, lib)
    }

    /// Every corpus file gives the expected outcome (plan Phase 1 Done-when).
    /// Skipped when the corpus has not been fetched and generated.
    #[test]
    fn corpus_outcomes() {
        let expected: &[(&str, &str)] = &[
            ("standardebooks-moby-dick.epub", "imported"),
            ("gutenberg-2701-moby-dick-epub2.epub", "imported"),
            ("idpf-wasteland-otf-obf.epub", "imported"),
            ("idpf-page-blanche.epub", "imported"),
            ("idpf-regime-anticancer-arabic.epub", "imported"),
            ("hostile-content.epub", "imported"), // content is neutralised at render time (Spike E)
            ("broken-missing-items.epub", "damaged"),
            ("broken-no-metadata.epub", "imported"),
            ("broken-no-toc.epub", "imported"),
            ("broken-bad-css-and-font.epub", "imported"),
            ("broken-truncated.epub", "rejected"),
            ("broken-bad-opf.epub", "rejected"),
            ("zip-traversal.epub", "hostile"),
            ("zip-absolute.epub", "hostile"),
            ("zip-symlink.epub", "hostile"),
            ("zip-bomb.epub", "hostile"),
            ("zip-100k-entries.epub", "hostile"),
            ("xml-billion-laughs.epub", "hostile"),
            ("xml-external-entity.epub", "hostile"),
        ];
        let (_dir, mut store, lib) = setup();
        let mut checked = 0;
        for (name, want) in expected {
            let Some(path) = corpus(name) else { continue };
            let got = match import_book(&mut store, &lib, &path).unwrap() {
                ImportOutcome::Imported { damaged: 0, .. } => "imported",
                ImportOutcome::Imported { .. } => "damaged",
                ImportOutcome::Rejected { hostile: true, .. } => "hostile",
                ImportOutcome::Rejected { .. } => "rejected",
                other => panic!("{name}: unexpected {other:?}"),
            };
            assert_eq!(got, *want, "{name}");
            checked += 1;
        }
        eprintln!(
            "corpus_outcomes: {checked}/{} corpus files present and checked",
            expected.len()
        );
    }

    /// Every corpus file imports or is refused; none takes the importer down
    /// (a Japanese book once panicked the entity check at a character boundary).
    #[test]
    fn every_corpus_file_imports_or_is_refused() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../corpus");
        let (_dir, mut store, lib) = setup();
        let mut seen = 0;
        for dir in ["cache", "generated"] {
            let Ok(entries) = std::fs::read_dir(root.join(dir)) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().is_none_or(|e| e != "epub") {
                    continue;
                }
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    import_book(&mut store, &lib, &path)
                }));
                assert!(outcome.is_ok(), "{} panicked", path.display());
                seen += 1;
            }
        }
        eprintln!("every_corpus_file_imports_or_is_refused: {seen} files");
        assert!(
            seen > 0 || !corpus_required(),
            "no corpus files: run scripts/corpus/fetch.py and generate.py"
        );
    }

    /// D2: the library folder is the whole backup. Put back in another place (another
    /// user name on a new Mac), its books and covers still open.
    #[test]
    fn a_library_folder_restored_elsewhere_still_opens_its_books() {
        let Some(path) = corpus("standardebooks-moby-dick.epub") else {
            return;
        };
        let (dir, mut store, lib) = setup();
        import_book(&mut store, &lib, &path).unwrap();
        drop(store);
        let moved = tempfile::tempdir().unwrap();
        let root = moved.path().join("app.linen.reader");
        copy_dir(dir.path(), &root);
        drop(dir); // the old place is gone

        let store = Store::open(&root.join("linen.db")).unwrap();
        let lib = Library::new(&root).unwrap();
        let book = &store.books().unwrap()[0];
        let file = lib.book_file(&book.file_path).expect("the book file");
        assert!(file.starts_with(root.canonicalize().unwrap()));
        crate::epub::open(&file).unwrap();
        let cover = book.cover_path.as_deref().expect("Moby Dick has a cover");
        assert!(lib.cover_file(cover).is_some());
        // Nothing outside the library resolves, whatever the store says.
        assert!(lib.book_file("/etc/hosts").is_none());
        assert!(lib.book_file("/etc/..").is_none());
    }

    fn copy_dir(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let dest = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_dir(&entry.path(), &dest);
            } else {
                std::fs::copy(entry.path(), dest).unwrap();
            }
        }
    }

    #[test]
    fn missing_metadata_falls_back_to_the_first_heading_and_a_generated_cover() {
        let Some(path) = corpus("broken-no-metadata.epub") else {
            return;
        };
        let (_dir, mut store, lib) = setup();
        import_book(&mut store, &lib, &path).unwrap();
        let book = &store.books().unwrap()[0];
        assert_eq!(book.title_source, "heading");
        assert!(book.cover_path.is_none());
        assert!(book.generated_cover_tint.is_some());
    }

    #[test]
    fn duplicates_and_updated_files_follow_b3() {
        let Some(path) = corpus("standardebooks-moby-dick.epub") else {
            return;
        };
        let (dir, mut store, lib) = setup();
        let first = import_book(&mut store, &lib, &path).unwrap();
        let ImportOutcome::Imported { book_id, .. } = first else {
            panic!("{first:?}")
        };

        // Same bytes: already in the library, nothing copied.
        assert_eq!(
            import_book(&mut store, &lib, &path).unwrap(),
            ImportOutcome::AlreadyInLibrary {
                book_id: book_id.clone()
            }
        );

        // Same OPF identifier, different bytes: an updated file replaces the copy.
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range, quote_exact, created_at, updated_at)
                 VALUES ('a1', ?1, (SELECT content_hash FROM books WHERE id = ?1), 'yellow', 'epubcfi(/6/4!/4/2,/1:0,/1:4)', 'Call', 0, 0)",
                [&book_id],
            )
            .unwrap();
        let changed = dir.path().join("moby-changed.epub");
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice(b"trailing bytes change the hash, not the archive");
        std::fs::write(&changed, bytes).unwrap();
        let replaced = import_book(&mut store, &lib, &changed).unwrap();
        assert!(
            matches!(&replaced, ImportOutcome::Replaced { book_id: id, .. } if *id == book_id),
            "{replaced:?}"
        );
        assert_eq!(store.books().unwrap().len(), 1);
        let status: String = store
            .conn()
            .query_row(
                "SELECT anchor_status FROM annotations WHERE id = 'a1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "reanchor");
        // B3, item 130(a): the prior edition stays on disk alongside the replacement for 14 days.
        assert_eq!(std::fs::read_dir(&lib.books_dir).unwrap().count(), 2);
        assert!(store.books().unwrap()[0].has_replacement);
    }

    #[test]
    fn a_replacement_that_fails_to_commit_keeps_the_previous_book() {
        let Some(path) = corpus("standardebooks-moby-dick.epub") else {
            return;
        };
        let (dir, mut store, lib) = setup();
        let ImportOutcome::Imported { book_id, .. } = import_book(&mut store, &lib, &path).unwrap()
        else {
            panic!()
        };
        let (old_hash, old_file): (String, String) = store
            .conn()
            .query_row(
                "SELECT content_hash, file_path FROM books WHERE id = ?1",
                [&book_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let old_bytes = std::fs::read(&old_file).unwrap();
        let listing = |d: &Path| {
            let mut names: Vec<_> = std::fs::read_dir(d)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            names.sort();
            names
        };
        let (books_before, covers_before) = (listing(&lib.books_dir), listing(&lib.covers_dir));

        let changed = dir.path().join("moby-changed.epub");
        let mut bytes = old_bytes.clone();
        bytes.extend_from_slice(b"trailing bytes change the hash, not the archive");
        std::fs::write(&changed, bytes).unwrap();
        // The store refuses writes: the transaction fails after the files are written.
        store
            .conn()
            .pragma_update(None, "query_only", true)
            .unwrap();
        assert!(import_book(&mut store, &lib, &changed).is_err());
        store
            .conn()
            .pragma_update(None, "query_only", false)
            .unwrap();

        let hash: String = store
            .conn()
            .query_row(
                "SELECT content_hash FROM books WHERE id = ?1",
                [&book_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hash, old_hash);
        assert_eq!(
            std::fs::read(&old_file).unwrap(),
            old_bytes,
            "the old copy is intact"
        );
        assert_eq!(listing(&lib.books_dir), books_before, "no stray new copy");
        assert_eq!(
            listing(&lib.covers_dir),
            covers_before,
            "no stray new cover"
        );

        // Once the store accepts writes, the replacement goes through and retains the old files (item 130(a)).
        let replaced = import_book(&mut store, &lib, &changed).unwrap();
        assert!(
            matches!(replaced, ImportOutcome::Replaced { .. }),
            "{replaced:?}"
        );
        assert!(Path::new(&old_file).exists());
        assert_eq!(listing(&lib.books_dir).len(), 2);
        assert_eq!(listing(&lib.covers_dir).len(), covers_before.len() + 1);
        assert!(store.books().unwrap()[0].has_replacement);
    }

    fn write_test_epub(
        path: &Path,
        identifier: &str,
        title: &str,
        chapter_text: &str,
        cover: &[u8],
    ) {
        let file = std::fs::File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let container = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
        let opf = format!(
            r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">{identifier}</dc:identifier><dc:title>{title}</dc:title><dc:language>en</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="cov" href="cover.png" media-type="image/png" properties="cover-image"/></manifest><spine><itemref idref="c1"/></spine></package>"#
        );
        let chapter = format!(
            r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>{chapter_text}</p></body></html>"#
        );
        zw.start_file("META-INF/container.xml", stored).unwrap();
        zw.write_all(container).unwrap();
        zw.start_file("OEBPS/content.opf", stored).unwrap();
        zw.write_all(opf.as_bytes()).unwrap();
        zw.start_file("OEBPS/c1.xhtml", stored).unwrap();
        zw.write_all(chapter.as_bytes()).unwrap();
        zw.start_file("OEBPS/cover.png", stored).unwrap();
        zw.write_all(cover).unwrap();
        zw.finish().unwrap();
    }

    #[test]
    fn replace_then_undo_restores_prior_edition_and_cleans_up_new_files() {
        let (dir, mut store, lib) = setup();
        let path = dir.path().join("moby-v1.epub");
        write_test_epub(
            &path,
            "urn:uuid:moby-undo",
            "Moby-Dick",
            "Call me Ishmael.",
            b"png-v1",
        );
        let ImportOutcome::Imported { book_id, .. } = import_book(&mut store, &lib, &path).unwrap()
        else {
            panic!()
        };
        let orig = store.book(&book_id).unwrap().unwrap();
        let orig_file = PathBuf::from(&orig.file_path);
        let orig_cover = orig.cover_path.as_ref().map(PathBuf::from).unwrap();
        store
            .save_position(&book_id, "epubcfi(/6/6!/4/2)", 0.25, Some("Ch 2"))
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO book_damage (book_id, item_href, error_kind) VALUES (?1, 'OEBPS/old.xhtml', 'missing')",
                [&book_id],
            )
            .unwrap();
        let orig_ann = crate::store::AnnotationSnapshot {
            id: "a1".into(),
            book_id: book_id.clone(),
            anchored_content_hash: orig.content_hash.clone(),
            color: "yellow".into(),
            cfi_range: "epubcfi(/6/4!/4/2,/1:0,/1:4)".into(),
            quote_exact: "Call".into(),
            quote_prefix: "pre ".into(),
            quote_suffix: " me".into(),
            note: Some("note".into()),
            created_at: 100,
            updated_at: 120,
            deleted_at: None,
            anchor_status: "anchored".into(),
        };
        let deleted_ann = crate::store::AnnotationSnapshot {
            id: "a-del".into(),
            deleted_at: Some(150),
            note: None,
            ..orig_ann.clone()
        };
        for a in [&orig_ann, &deleted_ann] {
            store
                .conn()
                .execute(
                    "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range,
                         quote_exact, quote_prefix, quote_suffix, note, created_at, updated_at,
                         deleted_at, anchor_status)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        a.id,
                        a.book_id,
                        a.anchored_content_hash,
                        a.color,
                        a.cfi_range,
                        a.quote_exact,
                        a.quote_prefix,
                        a.quote_suffix,
                        a.note,
                        a.created_at,
                        a.updated_at,
                        a.deleted_at,
                        a.anchor_status
                    ],
                )
                .unwrap();
        }
        let orig_book_snap = read_book_snapshot(store.conn(), &book_id).unwrap();

        // Replace with a changed edition, then open and mutate position, damage, and annotations.
        let changed = dir.path().join("moby-v2.epub");
        write_test_epub(
            &changed,
            "urn:uuid:moby-undo",
            "Moby-Dick",
            "Call me Ishmael, revised.",
            b"png-v2",
        );
        assert!(matches!(
            import_book(&mut store, &lib, &changed).unwrap(),
            ImportOutcome::Replaced { .. }
        ));
        let v2 = store.book(&book_id).unwrap().unwrap();
        assert!(v2.has_replacement);
        let v2_file = PathBuf::from(&v2.file_path);
        let v2_cover = v2.cover_path.as_ref().map(PathBuf::from).unwrap();
        assert_ne!(v2.content_hash, orig.content_hash);
        assert!(orig_file.exists() && v2_file.exists());
        assert!(orig_cover.exists() && v2_cover.exists());

        store
            .save_position(&book_id, "epubcfi(/6/20!/4/2)", 0.88, Some("Ch 90"))
            .unwrap();
        store
            .conn()
            .execute(
                "UPDATE annotations SET cfi_range = 'epubcfi(/6/20!/moved)', anchored_content_hash = ?2, anchor_status = 'anchored' WHERE id = 'a1'",
                params![book_id, v2.content_hash],
            )
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range,
                     quote_exact, created_at, updated_at, anchor_status)
                 VALUES ('a-v2', ?1, ?2, 'blue', 'epubcfi(/6/22!/1)', 'New', 200, 200, 'anchored')",
                params![book_id, v2.content_hash],
            )
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO book_damage (book_id, item_href, error_kind) VALUES (?1, 'OEBPS/v2.xhtml', 'too-large')",
                [&book_id],
            )
            .unwrap();

        let restored =
            undo_replacement(&mut store, &lib, &book_id, Some(&v2.content_hash)).unwrap();
        assert!(!restored.has_replacement);
        assert_eq!(restored.content_hash, orig.content_hash);
        assert_eq!(restored.file_path, orig.file_path);
        assert_eq!(restored.cover_path, orig.cover_path);
        assert_eq!(
            read_book_snapshot(store.conn(), &book_id).unwrap(),
            orig_book_snap
        );
        let pos = read_position_snapshot(store.conn(), &book_id)
            .unwrap()
            .unwrap();
        assert_eq!(pos.cfi, "epubcfi(/6/6!/4/2)");
        assert_eq!(pos.fraction, 0.25);
        assert_eq!(pos.chapter_label.as_deref(), Some("Ch 2"));
        let damage: Vec<(String, String)> = store
            .conn()
            .prepare("SELECT item_href, error_kind FROM book_damage WHERE book_id = ?1")
            .unwrap()
            .query_map([&book_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(damage, vec![("OEBPS/old.xhtml".into(), "missing".into())]);
        let anns: Vec<AnnotationSnapshot> = store
            .conn()
            .prepare(
                "SELECT id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                        quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at,
                        anchor_status
                 FROM annotations WHERE book_id = ?1 ORDER BY id",
            )
            .unwrap()
            .query_map([&book_id], |r| {
                Ok(AnnotationSnapshot {
                    id: r.get(0)?,
                    book_id: r.get(1)?,
                    anchored_content_hash: r.get(2)?,
                    color: r.get(3)?,
                    cfi_range: r.get(4)?,
                    quote_exact: r.get(5)?,
                    quote_prefix: r.get(6)?,
                    quote_suffix: r.get(7)?,
                    note: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                    deleted_at: r.get(11)?,
                    anchor_status: r.get(12)?,
                })
            })
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(anns, vec![deleted_ann, orig_ann]);
        assert!(store.replacement_snapshot(&book_id).unwrap().is_none());
        assert!(orig_file.exists() && orig_cover.exists());
        assert!(!v2_file.exists() && !v2_cover.exists());
    }

    #[test]
    fn undo_refuses_when_prior_file_is_missing_and_second_replace_cleans_first() {
        let (dir, mut store, lib) = setup();
        let path = dir.path().join("v1.epub");
        write_test_epub(&path, "urn:uuid:moby-multi", "Moby-Dick", "v1", b"cov1");
        let ImportOutcome::Imported { book_id, .. } = import_book(&mut store, &lib, &path).unwrap()
        else {
            panic!()
        };
        let v1_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);

        let v2_src = dir.path().join("v2.epub");
        write_test_epub(&v2_src, "urn:uuid:moby-multi", "Moby-Dick", "v2", b"cov2");
        import_book(&mut store, &lib, &v2_src).unwrap();
        let v2_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);
        assert!(v1_file.exists() && v2_file.exists());

        // Replacing again (v2 -> v3) snapshots v2 and cleans up the even-older v1 file.
        let v3_src = dir.path().join("v3.epub");
        write_test_epub(&v3_src, "urn:uuid:moby-multi", "Moby-Dick", "v3", b"cov3");
        import_book(&mut store, &lib, &v3_src).unwrap();
        let v3_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);
        assert!(
            !v1_file.exists(),
            "v1 should be cleaned up once superseded by v2 snapshot"
        );
        assert!(v2_file.exists() && v3_file.exists());

        // If v2 disappears on disk, Undo fails cleanly and leaves v3 untouched.
        std::fs::remove_file(&v2_file).unwrap();
        assert!(matches!(
            undo_replacement(&mut store, &lib, &book_id, None),
            Err(ImportError::NotFound(_))
        ));
        assert_eq!(
            store.book(&book_id).unwrap().unwrap().file_path,
            v3_file.to_string_lossy()
        );
        assert!(v3_file.exists());
    }

    #[test]
    fn reimporting_prior_edition_bytes_does_not_delete_the_reinstated_file() {
        let (dir, mut store, lib) = setup();
        let path = dir.path().join("v1.epub");
        write_test_epub(&path, "urn:uuid:moby-reinstate", "Moby-Dick", "v1", b"cov1");
        let ImportOutcome::Imported { book_id, .. } = import_book(&mut store, &lib, &path).unwrap()
        else {
            panic!()
        };
        let v1_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);
        let v2_src = dir.path().join("v2.epub");
        write_test_epub(
            &v2_src,
            "urn:uuid:moby-reinstate",
            "Moby-Dick",
            "v2",
            b"cov2",
        );
        import_book(&mut store, &lib, &v2_src).unwrap();

        // Re-importing v1 writes to v1_file and supersedes the old snapshot pointing to v1_file.
        // Cleanup must keep v1_file because `books` now references it.
        import_book(&mut store, &lib, &path).unwrap();
        assert!(v1_file.exists(), "reinstated v1 file must not be deleted");
        assert_eq!(
            store.book(&book_id).unwrap().unwrap().file_path,
            v1_file.to_string_lossy()
        );
    }

    #[test]
    fn replace_then_keep_both_creates_two_books_with_original_annotations_intact() {
        let (dir, mut store, lib) = setup();
        let path = dir.path().join("v1.epub");
        write_test_epub(&path, "urn:uuid:moby-both", "Moby-Dick", "v1", b"cov1");
        let ImportOutcome::Imported { book_id, .. } = import_book(&mut store, &lib, &path).unwrap()
        else {
            panic!()
        };
        let orig = store.book(&book_id).unwrap().unwrap();
        store
            .save_position(&book_id, "epubcfi(/6/4!/4/2)", 0.12, Some("Ch 1"))
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range,
                     quote_exact, note, created_at, updated_at, anchor_status)
                 VALUES ('orig-1', ?1, ?2, 'green', 'epubcfi(/6/4!/4/2,/1:0,/1:4)', 'Call', 'kept', 10, 10, 'anchored')",
                params![book_id, orig.content_hash],
            )
            .unwrap();

        let v2_src = dir.path().join("moby-v2.epub");
        write_test_epub(&v2_src, "urn:uuid:moby-both", "Moby-Dick", "v2", b"cov2");
        import_book(&mut store, &lib, &v2_src).unwrap();
        let v2_hash = store.book(&book_id).unwrap().unwrap().content_hash;
        let v2_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);
        // Simulate re-anchoring `orig-1` and creating a brand-new annotation on v2.
        store
            .conn()
            .execute(
                "UPDATE annotations SET cfi_range = 'epubcfi(/6/99!/moved)', anchored_content_hash = ?2, anchor_status = 'anchored' WHERE id = 'orig-1'",
                params![book_id, v2_hash],
            )
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range,
                     quote_exact, created_at, updated_at, anchor_status)
                 VALUES ('new-1', ?1, ?2, 'rose', 'epubcfi(/6/8!/4/2,/1:0,/1:3)', 'New', 20, 20, 'anchored')",
                params![book_id, v2_hash],
            )
            .unwrap();

        let kept = keep_both_replacement(&mut store, &lib, &book_id, Some(&v2_hash)).unwrap();
        assert_eq!(kept.original_book_id, book_id);
        assert_ne!(kept.original_book_id, kept.new_book_id);

        let all = store.books().unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|b| !b.has_replacement));
        let b_orig = all.iter().find(|b| b.id == kept.original_book_id).unwrap();
        let b_new = all.iter().find(|b| b.id == kept.new_book_id).unwrap();
        assert_eq!(b_orig.content_hash, orig.content_hash);
        assert_eq!(b_new.content_hash, v2_hash);
        assert!(Path::new(&orig.file_path).exists() && v2_file.exists());
        assert!(store.replacement_snapshot(&book_id).unwrap().is_none());

        let orig_anns = store.annotations(&kept.original_book_id).unwrap();
        assert_eq!(orig_anns.len(), 1);
        assert_eq!(orig_anns[0].id, "orig-1");
        assert_eq!(orig_anns[0].anchored_content_hash, orig.content_hash);
        assert_eq!(orig_anns[0].cfi_range, "epubcfi(/6/4!/4/2,/1:0,/1:4)");
        assert_eq!(orig_anns[0].anchor_status, "anchored");
        assert_eq!(orig_anns[0].note.as_deref(), Some("kept"));

        let new_anns = store.annotations(&kept.new_book_id).unwrap();
        assert_eq!(new_anns.len(), 1);
        assert_eq!(new_anns[0].id, "new-1");
        assert_eq!(new_anns[0].anchored_content_hash, v2_hash);
    }

    #[test]
    fn stale_expected_content_hash_rejects_undo_and_keep_both_without_changes() {
        let (dir, mut store, lib) = setup();
        let v1_src = dir.path().join("v1.epub");
        let v2_src = dir.path().join("v2.epub");
        let v3_src = dir.path().join("v3.epub");
        write_test_epub(&v1_src, "urn:uuid:moby-stale", "Moby-Dick", "v1", b"cov1");
        write_test_epub(&v2_src, "urn:uuid:moby-stale", "Moby-Dick", "v2", b"cov2");
        write_test_epub(&v3_src, "urn:uuid:moby-stale", "Moby-Dick", "v3", b"cov3");

        let ImportOutcome::Imported { book_id, .. } =
            import_book(&mut store, &lib, &v1_src).unwrap()
        else {
            panic!()
        };
        let ImportOutcome::Replaced {
            content_hash: v2_hash,
            ..
        } = import_book(&mut store, &lib, &v2_src).unwrap()
        else {
            panic!()
        };
        let ImportOutcome::Replaced {
            content_hash: v3_hash,
            ..
        } = import_book(&mut store, &lib, &v3_src).unwrap()
        else {
            panic!()
        };
        assert_ne!(v2_hash, v3_hash);
        let v3_file = PathBuf::from(store.book(&book_id).unwrap().unwrap().file_path);
        let snap_before = store.replacement_snapshot(&book_id).unwrap().unwrap();

        assert!(matches!(
            undo_replacement(&mut store, &lib, &book_id, Some(&v2_hash)),
            Err(ImportError::Conflict(_))
        ));
        assert!(matches!(
            keep_both_replacement(&mut store, &lib, &book_id, Some(&v2_hash)),
            Err(ImportError::Conflict(_))
        ));
        assert_eq!(store.books().unwrap().len(), 1);
        assert_eq!(store.book(&book_id).unwrap().unwrap().content_hash, v3_hash);
        assert!(v3_file.exists());
        assert_eq!(
            store.replacement_snapshot(&book_id).unwrap().unwrap(),
            snap_before
        );
    }

    #[test]
    fn a_reused_identifier_with_a_different_title_is_a_new_book() {
        let (Some(a), Some(b)) = (corpus("broken-no-toc.epub"), corpus("code-heavy.epub")) else {
            return;
        };
        let (_dir, mut store, lib) = setup();
        // Give both the same identifier.
        let ident = "urn:uuid:11111111-1111-4111-8111-111111111111";
        let retag = |src: &Path, dst: &Path| {
            let mut input = zip::ZipArchive::new(std::fs::File::open(src).unwrap()).unwrap();
            let mut out = zip::ZipWriter::new(std::fs::File::create(dst).unwrap());
            for i in 0..input.len() {
                let mut e = input.by_index(i).unwrap();
                let name = e.name().unwrap().into_owned();
                let mut data = Vec::new();
                e.read_to_end(&mut data).unwrap();
                if name.ends_with(".opf") {
                    let text = String::from_utf8(data).unwrap();
                    let start = text.find("<dc:identifier id=\"uid\">").unwrap() + 24;
                    let end = start + text[start..].find('<').unwrap();
                    data = format!("{}{}{}", &text[..start], ident, &text[end..]).into_bytes();
                }
                out.start_file(name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                out.write_all(&data).unwrap();
            }
            out.finish().unwrap();
        };
        let (a2, b2) = (_dir.path().join("a.epub"), _dir.path().join("b.epub"));
        retag(&a, &a2);
        retag(&b, &b2);
        assert!(matches!(
            import_book(&mut store, &lib, &a2).unwrap(),
            ImportOutcome::Imported { .. }
        ));
        assert!(matches!(
            import_book(&mut store, &lib, &b2).unwrap(),
            ImportOutcome::Imported { .. }
        ));
        assert_eq!(store.books().unwrap().len(), 2);
    }

    /// B9: DRM-protected files are detected and not added.
    #[test]
    fn drm_protected_books_are_rejected_as_drm() {
        let Some(src) = corpus("broken-no-toc.epub") else {
            return;
        };
        let (dir, mut store, lib) = setup();
        let dst = dir.path().join("drm.epub");
        let mut input = zip::ZipArchive::new(std::fs::File::open(&src).unwrap()).unwrap();
        let mut out = zip::ZipWriter::new(std::fs::File::create(&dst).unwrap());
        for i in 0..input.len() {
            let mut e = input.by_index(i).unwrap();
            let name = e.name().unwrap().into_owned();
            let mut data = Vec::new();
            e.read_to_end(&mut data).unwrap();
            out.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            out.write_all(&data).unwrap();
        }
        out.start_file(
            "META-INF/encryption.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        out.write_all(br#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/chapter-1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>"#).unwrap();
        out.finish().unwrap();
        let outcome = import_book(&mut store, &lib, &dst).unwrap();
        assert!(
            matches!(
                outcome,
                ImportOutcome::Rejected {
                    drm: true,
                    hostile: false,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(store.books().unwrap().is_empty());
    }

    #[test]
    fn tints_are_stable() {
        assert_eq!(cover_tint("Moby-Dick"), cover_tint("Moby-Dick"));
    }
}
