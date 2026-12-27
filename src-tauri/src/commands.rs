//! Typed IPC commands for the frontend (plan Phase 1 “Store: typed IPC”).
//!
//! Errors are returned as `CommandError` values the frontend can act on; a
//! failed write is never swallowed (E5).

use crate::import::{
    delete_unreferenced_files, import_book, keep_both_replacement, undo_replacement, ImportOutcome,
    KeepBothResult, Library,
};
use crate::store::{now_ms, BookRow, Store, StoreError, REPLACEMENT_RETENTION_MS};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub struct AppState {
    pub store: Mutex<Store>,
    pub library: Library,
    /// L17: the open book's validated archive, read entry by entry (one book open, B7).
    pub open_book: Mutex<Option<(String, zip::ZipArchive<std::fs::File>)>>,
    /// D2, item 132: set before detaching the SQLite store for restore until restart exits.
    pub restoring: std::sync::atomic::AtomicBool,
    /// D2, item 132: serializes backup creation and restore operations.
    pub backup_op: Mutex<()>,
}

impl AppState {
    pub fn is_restoring(&self) -> bool {
        self.restoring.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn ensure_not_restoring(&self) -> CmdResult<()> {
        if self.is_restoring() {
            return Err(CommandError::Failed {
                message: "library restore is in progress".into(),
            });
        }
        Ok(())
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CommandError {
    /// A write did not reach the disk. The frontend keeps the write and offers Retry (E5).
    SaveFailed { message: String },
    /// Anything else, with a message for the log.
    Failed { message: String },
}

impl From<StoreError> for CommandError {
    fn from(e: StoreError) -> Self {
        match &e {
            StoreError::Sqlite(rusqlite::Error::SqliteFailure(f, _))
                if matches!(
                    f.code,
                    rusqlite::ErrorCode::DiskFull
                        | rusqlite::ErrorCode::ReadOnly
                        | rusqlite::ErrorCode::SystemIoFailure
                        | rusqlite::ErrorCode::CannotOpen
                        | rusqlite::ErrorCode::DatabaseBusy
                        | rusqlite::ErrorCode::DatabaseLocked
                ) =>
            {
                CommandError::SaveFailed {
                    message: e.to_string(),
                }
            }
            _ => CommandError::Failed {
                message: e.to_string(),
            },
        }
    }
}

impl From<crate::import::ImportError> for CommandError {
    fn from(e: crate::import::ImportError) -> Self {
        match e {
            crate::import::ImportError::Store(s) => s.into(),
            crate::import::ImportError::Sqlite(s) => StoreError::Sqlite(s).into(),
            crate::import::ImportError::Io(io) => CommandError::SaveFailed {
                message: io.to_string(),
            },
            crate::import::ImportError::NotFound(message)
            | crate::import::ImportError::Conflict(message) => CommandError::Failed { message },
        }
    }
}

type CmdResult<T> = Result<T, CommandError>;

/// Open the store and library under the app data folder
/// (~/Library/Application Support/app.linen.reader, B3).
pub fn init<R: Runtime>(app: &tauri::App<R>) -> Result<AppState, Box<dyn std::error::Error>> {
    // Tests and spikes can point the app at a throwaway data folder.
    #[cfg(any(debug_assertions, feature = "spikes"))]
    let root = match std::env::var_os("LINEN_DATA_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => app.path().app_data_dir()?,
    };
    #[cfg(not(any(debug_assertions, feature = "spikes")))]
    let root = app.path().app_data_dir()?;
    std::fs::create_dir_all(&root)?;
    let mut store = Store::open(&root.join("linen.db"))?;
    let library = Library::new(&root)?;
    purge_removed(&mut store, &library);
    refresh_existing_book_damage(&mut store, &library);
    Ok(AppState {
        store: Mutex::new(store),
        library,
        open_book: Mutex::new(None),
        restoring: std::sync::atomic::AtomicBool::new(false),
        backup_op: Mutex::new(()),
    })
}

/// Plan §7.1, E3, #87: backfill `too-large` `book_damage` rows once for books imported
/// before the 16 MiB text-entry cap, so the library shows the E3 damaged-book card
/// and Contents marks the unavailable chapter.
pub fn refresh_existing_book_damage(store: &mut Store, library: &Library) {
    const FLAG: &str = "textCapChecked:16m";
    if store.setting(FLAG).ok().flatten().as_deref() == Some("1") {
        return;
    }
    let Ok(books) = store.books() else {
        return;
    };
    for book in books {
        let Some(path) = library.book_file(&book.file_path) else {
            continue;
        };
        let Ok(file) = std::fs::File::open(path) else {
            continue;
        };
        let Ok(mut archive) = zip::ZipArchive::new(file) else {
            continue;
        };
        let oversized = crate::epub::oversized_text_spine_entries(&mut archive);
        for href in oversized {
            let _ = store.conn().execute(
                "INSERT OR IGNORE INTO book_damage (book_id, item_href, error_kind) VALUES (?1, ?2, 'too-large')",
                rusqlite::params![book.id, href],
            );
        }
    }
    let _ = store.set_setting(FLAG, "1");
}

/// G4 (provisional), B3 (item 130(a)): books removed in an earlier session and
/// replacement snapshots older than 14 days go at launch. Only unreferenced files
/// inside the library are deleted.
pub fn purge_removed(store: &mut Store, library: &Library) {
    purge_removed_at(store, library, now_ms());
}

fn purge_removed_at(store: &mut Store, library: &Library, now: i64) {
    let mut candidates: Vec<(Option<String>, Option<String>)> = store
        .purge_removed()
        .unwrap_or_default()
        .into_iter()
        .map(|(f, c)| (Some(f), c))
        .collect();
    let cutoff = now.saturating_sub(REPLACEMENT_RETENTION_MS);
    if let Ok(expired) = store.purge_expired_replacements(cutoff) {
        candidates.extend(expired.into_iter().map(|(f, c)| (Some(f), c)));
    }
    delete_unreferenced_files(store, library, candidates);
}

#[tauri::command]
pub fn library_list(state: State<AppState>) -> CmdResult<Vec<BookRow>> {
    Ok(state.store.lock().unwrap().books()?)
}

#[derive(Clone, serde::Serialize)]
pub struct ImportResult {
    pub path: String,
    pub outcome: ImportOutcome,
}

pub fn import_paths(state: &AppState, paths: &[PathBuf]) -> CmdResult<Vec<ImportResult>> {
    let mut results = Vec::new();
    {
        let mut store = state.store.lock().unwrap();
        state.ensure_not_restoring()?;
        for path in paths {
            let outcome = import_book(&mut store, &state.library, path)?;
            results.push(ImportResult {
                path: path.to_string_lossy().into_owned(),
                outcome,
            });
        }
    }
    // B3: a replaced book is read from its new file from now on, not from the archive
    // that was open. (Locked after the store: `with_open_book` takes them the other way.)
    let mut open = state.open_book.lock().unwrap();
    let replaced = |id: &str| {
        results
            .iter()
            .any(|r| matches!(&r.outcome, ImportOutcome::Replaced { book_id, .. } if book_id == id))
    };
    if open.as_ref().is_some_and(|(id, _)| replaced(id)) {
        *open = None;
    }
    Ok(results)
}

#[tauri::command]
pub fn library_import(state: State<AppState>, paths: Vec<String>) -> CmdResult<Vec<ImportResult>> {
    let paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    import_paths(&state, &paths)
}

fn replace_undo_inner(
    state: &AppState,
    book_id: &str,
    expected_content_hash: Option<&str>,
) -> CmdResult<BookRow> {
    // Lock ordering: always acquire `open_book` before `store`.
    let mut open = state.open_book.lock().unwrap();
    let mut store = state.store.lock().unwrap();
    state.ensure_not_restoring()?;
    let restored = undo_replacement(&mut store, &state.library, book_id, expected_content_hash)?;
    if open.as_ref().is_some_and(|(id, _)| id == book_id) {
        *open = None;
    }
    Ok(restored)
}

fn replace_keep_both_inner(
    state: &AppState,
    book_id: &str,
    expected_content_hash: Option<&str>,
) -> CmdResult<KeepBothResult> {
    // Lock ordering: always acquire `open_book` before `store`.
    let mut open = state.open_book.lock().unwrap();
    let mut store = state.store.lock().unwrap();
    state.ensure_not_restoring()?;
    let kept = keep_both_replacement(&mut store, &state.library, book_id, expected_content_hash)?;
    if open.as_ref().is_some_and(|(id, _)| id == book_id) {
        *open = None;
    }
    Ok(kept)
}

/// B3, item 130(a): restore the prior edition saved for `book_id`.
#[tauri::command]
pub fn library_replace_undo(
    state: State<AppState>,
    book_id: String,
    expected_content_hash: Option<String>,
) -> CmdResult<BookRow> {
    replace_undo_inner(&state, &book_id, expected_content_hash.as_deref())
}

/// B3, item 130(a): split a replacement snapshot into two books, keeping original
/// annotations intact on the original edition.
#[tauri::command]
pub fn library_replace_keep_both(
    state: State<AppState>,
    book_id: String,
    expected_content_hash: Option<String>,
) -> CmdResult<KeepBothResult> {
    replace_keep_both_inner(&state, &book_id, expected_content_hash.as_deref())
}

/// The book file inside the library, or an error for anything outside it.
fn library_book_path(state: &AppState, book_id: &str) -> CmdResult<PathBuf> {
    let failed = |e: String| CommandError::Failed { message: e };
    let path: String = state
        .store
        .lock()
        .unwrap()
        .conn()
        .query_row(
            "SELECT file_path FROM books WHERE id = ?1",
            [book_id],
            |r| r.get(0),
        )
        .map_err(|e| failed(e.to_string()))?;
    // D2: found by name in the library as it is now, wherever it was restored.
    state
        .library
        .book_file(&path)
        .ok_or_else(|| failed("the book file is not in the library".into()))
}

/// The whole book file (spikes and tests; the reader reads entries on demand, L17).
#[tauri::command]
pub fn book_bytes(state: State<AppState>, book_id: String) -> CmdResult<tauri::ipc::Response> {
    let path = library_book_path(&state, &book_id)?;
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })
}

/// Entries larger than this are never sent to the WebView (a single chapter or image).
const MAX_ENTRY_BYTES: u64 = 256 << 20;

fn with_open_book<T>(
    state: &AppState,
    book_id: &str,
    f: impl FnOnce(&mut zip::ZipArchive<std::fs::File>) -> CmdResult<T>,
) -> CmdResult<T> {
    let mut open = state.open_book.lock().unwrap();
    if open.as_ref().map(|(id, _)| id.as_str()) != Some(book_id) {
        let path = library_book_path(state, book_id)?;
        let file = std::fs::File::open(&path).map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })?;
        // The file was validated at import; check again in case it changed on disk.
        crate::epub::validate_archive(&mut archive).map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })?;
        *open = Some((book_id.to_string(), archive));
    }
    f(&mut open.as_mut().unwrap().1)
}

/// L17: the book's entries and their sizes, so the reader can load them one by one.
#[tauri::command]
pub fn book_entries(state: State<AppState>, book_id: String) -> CmdResult<Vec<(String, u64)>> {
    with_open_book(&state, &book_id, |archive| {
        let mut out = Vec::with_capacity(archive.len());
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i).map_err(|e| CommandError::Failed {
                message: e.to_string(),
            })?;
            if entry.is_file() {
                let name = entry.name().map_err(|e| CommandError::Failed {
                    message: e.to_string(),
                })?;
                out.push((name.into_owned(), entry.size()));
            }
        }
        Ok(out)
    })
}

/// L17, §7.1, #87: one entry of the open book, read from the zip on demand.
/// Text/markup entries (or any read marked `text`) are capped at `MAX_TEXT_ENTRY_BYTES`
/// before reading so a single oversized chapter cannot blow the 400 MB memory budget.
#[tauri::command]
pub fn book_entry(
    state: State<AppState>,
    book_id: String,
    name: String,
    text: Option<bool>,
) -> CmdResult<tauri::ipc::Response> {
    let limit = entry_limit(&name, text.unwrap_or(false));
    with_open_book(&state, &book_id, |archive| {
        read_entry(archive, &name, limit).map(tauri::ipc::Response::new)
    })
}

fn entry_limit(name: &str, text: bool) -> u64 {
    if text || crate::epub::is_text_entry(name) {
        crate::epub::MAX_TEXT_ENTRY_BYTES
    } else {
        MAX_ENTRY_BYTES
    }
}

/// One entry's bytes, checked against `limit` both before allocating and while decompressing.
fn read_entry<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
    limit: u64,
) -> CmdResult<Vec<u8>> {
    use std::io::Read;
    let failed = |e: String| CommandError::Failed { message: e };
    let entry =
        crate::epub::by_decoded_name(archive, name).map_err(|e| failed(format!("{name}: {e}")))?;
    if entry.size() > limit {
        return Err(failed(format!("{name} is too large")));
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| failed(e.to_string()))?;
    if bytes.len() as u64 > limit {
        return Err(failed(format!("{name} is too large")));
    }
    Ok(bytes)
}

/// §6.4 memory: the book's images, audio and video are served to the WebView from
/// the zip through this URL scheme (`linen-book://localhost/<book id>/<entry>`),
/// so they never pass through JavaScript as blobs. Only media entries of the
/// book that is open now are served: never documents, styles or scripts, which
/// go through the content sanitiser (D-E1), and never another book.
pub const BOOK_SCHEME: &str = "linen-book";

/// The media type of a servable entry, from its extension; `None` refuses it.
pub fn media_type(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "mp3" => "audio/mpeg",
        "m4a" | "aac" => "audio/mp4",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        _ => return None,
    })
}

/// Decode a %-encoded URL path segment; `None` for malformed input.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Split `/<book id>/<entry path>` into its parts.
pub fn parse_book_path(path: &str) -> Option<(String, String)> {
    let (id, entry) = path.strip_prefix('/')?.split_once('/')?;
    let entry = entry
        .split('/')
        .map(percent_decode)
        .collect::<Option<Vec<_>>>()?
        .join("/");
    Some((percent_decode(id)?, entry))
}

/// Parsed HTTP `Range` header for a single byte range (RFC 9110 §14.1.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRange {
    /// Inclusive `[start, end]` byte indices, guaranteed `start <= end < total`.
    Single(usize, usize),
    /// Out-of-bounds or malformed `bytes=` range (HTTP 416).
    Unsatisfiable,
    /// Unrecognized range unit or multi-range (RFC 9110 §14.2: ignore and serve HTTP 200).
    Ignore,
}

fn parse_ascii_digits(s: &str) -> Option<usize> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // Any syntactically valid integer above usize::MAX saturates so start >= total
    // rejects it while open-ended end/suffix clamps cleanly to the resource length.
    Some(s.parse::<usize>().unwrap_or(usize::MAX))
}

fn is_valid_range_spec(spec: &str) -> bool {
    let Some((start, end)) = spec.split_once('-') else {
        return false;
    };
    match (start.is_empty(), end.is_empty()) {
        (true, true) => false,
        (true, false) => parse_ascii_digits(end).is_some(),
        (false, true) => parse_ascii_digits(start).is_some(),
        (false, false) => parse_ascii_digits(start).is_some() && parse_ascii_digits(end).is_some(),
    }
}

/// Parse an HTTP `Range` header for a resource of `total` bytes (RFC 9110 §14.1.2).
pub fn parse_byte_range(header: &str, total: usize) -> ByteRange {
    let trimmed = header.trim();
    let Some((unit, spec)) = trimmed.split_once('=') else {
        return ByteRange::Unsatisfiable;
    };
    if unit.is_empty() || !unit.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return ByteRange::Unsatisfiable;
    }
    if !unit.eq_ignore_ascii_case("bytes") {
        // RFC 9110 §14.2: origin servers must ignore unrecognized range units.
        return ByteRange::Ignore;
    }
    if spec.contains(',') {
        // Multi-range (`multipart/byteranges`) is not emitted; ignore syntactically
        // valid multi-range headers (RFC 9110 §14.2) and reject malformed ones.
        return if spec.split(',').all(|part| is_valid_range_spec(part.trim())) {
            ByteRange::Ignore
        } else {
            ByteRange::Unsatisfiable
        };
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return ByteRange::Unsatisfiable;
    };
    if start_str.is_empty() {
        let Some(suffix) = parse_ascii_digits(end_str) else {
            return ByteRange::Unsatisfiable;
        };
        if suffix == 0 || total == 0 {
            return ByteRange::Unsatisfiable;
        }
        return ByteRange::Single(total.saturating_sub(suffix), total - 1);
    }
    let Some(start) = parse_ascii_digits(start_str) else {
        return ByteRange::Unsatisfiable;
    };
    if end_str.is_empty() {
        if total == 0 || start >= total {
            return ByteRange::Unsatisfiable;
        }
        return ByteRange::Single(start, total - 1);
    }
    let Some(end) = parse_ascii_digits(end_str) else {
        return ByteRange::Unsatisfiable;
    };
    if total == 0 || start > end || start >= total {
        return ByteRange::Unsatisfiable;
    }
    ByteRange::Single(start, end.min(total - 1))
}

fn decoded_entry_index<R: std::io::Read + std::io::Seek>(
    archive: &zip::ZipArchive<R>,
    name: &str,
) -> Option<usize> {
    if let Some(index) = archive.index_for_name_raw(name.as_bytes()) {
        return Some(index);
    }
    if name.is_ascii() {
        return None;
    }
    crate::epub::DecodedNames::new(archive).index(archive, name)
}

/// Read an inclusive `[start, end]` byte slice from one archive entry without
/// buffering the entire entry in memory (§6.4 memory, EPUB 3 media playback).
fn read_entry_slice<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    index: usize,
    start: usize,
    end: usize,
) -> CmdResult<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let failed = |e: String| CommandError::Failed { message: e };
    let len = end - start + 1;
    let is_stored = {
        let raw = archive
            .by_index_raw(index)
            .map_err(|e| failed(e.to_string()))?;
        raw.compression() == zip::CompressionMethod::Stored && raw.compressed_size() == raw.size()
    };
    let mut buf = vec![0u8; len];
    if is_stored {
        let mut entry = archive
            .by_index_seek(index)
            .map_err(|e| failed(e.to_string()))?;
        entry
            .seek(SeekFrom::Start(start as u64))
            .map_err(|e| failed(e.to_string()))?;
        entry
            .read_exact(&mut buf)
            .map_err(|e| failed(e.to_string()))?;
    } else {
        let mut entry = archive.by_index(index).map_err(|e| failed(e.to_string()))?;
        if start > 0 {
            let skipped =
                std::io::copy(&mut entry.by_ref().take(start as u64), &mut std::io::sink())
                    .map_err(|e| failed(e.to_string()))?;
            if skipped != start as u64 {
                return Err(failed("unexpected EOF seeking entry".into()));
            }
        }
        entry
            .read_exact(&mut buf)
            .map_err(|e| failed(e.to_string()))?;
    }
    Ok(buf)
}

/// Serve one HTTP request on BOOK_SCHEME, honoring HTTP Range only on GET
/// (RFC 9110 §14.2: HEAD ignores Range and strips the response body).
pub fn serve_book_media_request(
    state: &AppState,
    method: &tauri::http::Method,
    path: &str,
    range: Option<&str>,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    let is_head = *method == tauri::http::Method::HEAD;
    let effective_range = if is_head { None } else { range };
    let response = serve_book_media(state, path, effective_range);
    if is_head {
        let (parts, _) = response.into_parts();
        tauri::http::Response::from_parts(parts, std::borrow::Cow::Borrowed(&[][..]))
    } else {
        response
    }
}

/// Serve one request on BOOK_SCHEME (§6.4 memory, EPUB 3 media playback).
pub fn serve_book_media(
    state: &AppState,
    path: &str,
    range: Option<&str>,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    use tauri::http::{Response, StatusCode};
    const MEDIA_CSP: &str = "sandbox; default-src 'none'";
    let reply = |status: StatusCode| {
        Response::builder()
            .status(status)
            .body(std::borrow::Cow::Borrowed(&[][..]))
            .unwrap()
    };
    // E6, N6: a book's cover, as extracted at import (`/_cover/<book id>`).
    if let Some(id) = path.strip_prefix("/_cover/") {
        return serve_cover(state, &percent_decode(id).unwrap_or_default());
    }
    let Some((book_id, entry)) = parse_book_path(path) else {
        return reply(StatusCode::BAD_REQUEST);
    };
    let Some(mime) = media_type(&entry) else {
        return reply(StatusCode::FORBIDDEN);
    };
    // Lock ordering: only `open_book` is locked here; never acquire `store` while holding it.
    let Ok(mut open) = state.open_book.lock() else {
        return reply(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let Some((open_id, archive)) = open.as_mut() else {
        return reply(StatusCode::NOT_FOUND);
    };
    if *open_id != book_id {
        return reply(StatusCode::NOT_FOUND);
    }
    let Some(index) = decoded_entry_index(archive, &entry) else {
        return reply(StatusCode::NOT_FOUND);
    };
    let size = match archive.by_index_raw(index) {
        Ok(raw) => raw.size(),
        Err(_) => return reply(StatusCode::NOT_FOUND),
    };
    if size > MAX_ENTRY_BYTES {
        return reply(StatusCode::NOT_FOUND);
    }
    let Ok(total) = usize::try_from(size) else {
        return reply(StatusCode::NOT_FOUND);
    };

    if let Some(header) = range {
        match parse_byte_range(header, total) {
            ByteRange::Single(start, end) => {
                return match read_entry_slice(archive, index, start, end) {
                    Ok(bytes) => Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header("Content-Type", mime)
                        .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                        .header("Content-Length", bytes.len().to_string())
                        .header("Accept-Ranges", "bytes")
                        .header("X-Content-Type-Options", "nosniff")
                        .header("Content-Security-Policy", MEDIA_CSP)
                        .body(std::borrow::Cow::Owned(bytes))
                        .unwrap(),
                    Err(_) => reply(StatusCode::NOT_FOUND),
                };
            }
            ByteRange::Unsatisfiable => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header("Content-Range", format!("bytes */{total}"))
                    .header("Accept-Ranges", "bytes")
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Content-Security-Policy", MEDIA_CSP)
                    .body(std::borrow::Cow::Borrowed(&[][..]))
                    .unwrap();
            }
            ByteRange::Ignore => {}
        }
    }

    match read_entry(archive, &entry, MAX_ENTRY_BYTES) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Content-Length", bytes.len().to_string())
            .header("Accept-Ranges", "bytes")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", MEDIA_CSP)
            .body(std::borrow::Cow::Owned(bytes))
            .unwrap(),
        Err(_) => reply(StatusCode::NOT_FOUND),
    }
}

/// A cover extracted at import into the library's Covers folder; nothing else.
fn serve_cover(
    state: &AppState,
    book_id: &str,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    use tauri::http::{Response, StatusCode};
    let reply = |status: StatusCode| {
        Response::builder()
            .status(status)
            .body(std::borrow::Cow::Borrowed(&[][..]))
            .unwrap()
    };
    let Ok(store) = state.store.lock() else {
        return reply(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let path: Option<String> = store
        .conn()
        .query_row(
            "SELECT cover_path FROM books WHERE id = ?1",
            [book_id],
            |r| r.get(0),
        )
        .ok()
        .flatten();
    drop(store);
    let Some(file) = path.and_then(|p| state.library.cover_file(&p)) else {
        return reply(StatusCode::NOT_FOUND);
    };
    let mime = match file
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
    {
        Some(e) if e == "svg" => "image/svg+xml",
        Some(e) => match media_type(&format!("x.{e}")) {
            Some(m) if m.starts_with("image/") => m,
            _ => return reply(StatusCode::FORBIDDEN),
        },
        None => return reply(StatusCode::FORBIDDEN),
    };
    match std::fs::read(&file) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Content-Length", bytes.len().to_string())
            .header("X-Content-Type-Options", "nosniff")
            .header(
                "Content-Security-Policy",
                "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            )
            .body(std::borrow::Cow::Owned(bytes))
            .unwrap(),
        Err(_) => reply(StatusCode::NOT_FOUND),
    }
}

/// F8: the book's extracted chapter text for search, if it was saved for this
/// version of the file (a replaced file has a new content hash).
#[tauri::command]
pub fn search_text_get(state: State<AppState>, book_id: String) -> CmdResult<Vec<(u32, String)>> {
    let failed = |e: rusqlite::Error| CommandError::Failed {
        message: e.to_string(),
    };
    let store = state.store.lock().unwrap();
    let mut stmt = store
        .conn()
        .prepare(
            "SELECT s.section, s.text FROM search_text s JOIN books b ON b.id = s.book_id
             WHERE s.book_id = ?1 AND s.content_hash = b.content_hash ORDER BY s.section",
        )
        .map_err(failed)?;
    let rows = stmt
        .query_map([&book_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(failed)?
        .collect::<Result<Vec<(u32, String)>, _>>()
        .map_err(failed)?;
    Ok(rows)
}

/// F8: save extracted chapter text for search, stamped with the file's content hash.
#[tauri::command]
pub fn search_text_put(
    state: State<AppState>,
    book_id: String,
    chapters: Vec<(u32, String)>,
) -> CmdResult<()> {
    let failed = |e: rusqlite::Error| CommandError::Failed {
        message: e.to_string(),
    };
    let mut store = state.store.lock().unwrap();
    let tx = store.conn_mut().transaction().map_err(failed)?;
    let hash: String = tx
        .query_row(
            "SELECT content_hash FROM books WHERE id = ?1",
            [&book_id],
            |r| r.get(0),
        )
        .map_err(failed)?;
    // Text from an older version of the file goes.
    tx.execute(
        "DELETE FROM search_text WHERE book_id = ?1 AND content_hash != ?2",
        rusqlite::params![book_id, hash],
    )
    .map_err(failed)?;
    for (section, text) in &chapters {
        tx.execute(
            "INSERT OR REPLACE INTO search_text (book_id, content_hash, section, text) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![book_id, hash, section, text],
        )
        .map_err(failed)?;
    }
    tx.commit().map_err(failed)
}

/// A9: the book's annotations.
#[tauri::command]
pub fn annotations_list(
    state: State<AppState>,
    book_id: String,
) -> CmdResult<Vec<crate::store::AnnotationRow>> {
    Ok(state.store.lock().unwrap().annotations(&book_id)?)
}

#[tauri::command]
pub fn annotation_save(
    state: State<AppState>,
    annotation: crate::store::AnnotationRow,
) -> CmdResult<()> {
    let mut store = state.store.lock().unwrap();
    state.ensure_not_restoring()?;
    Ok(store.save_annotation(&annotation)?)
}

/// G4 (provisional): Remove at once, with Undo; the file goes at the next launch.
#[tauri::command]
pub fn library_remove(state: State<AppState>, book_id: String) -> CmdResult<()> {
    Ok(state.store.lock().unwrap().remove_book(&book_id)?)
}

#[tauri::command]
pub fn library_restore(state: State<AppState>, book_id: String) -> CmdResult<()> {
    Ok(state.store.lock().unwrap().restore_book(&book_id)?)
}

/// E7: “Show in Finder” — the book's file in the library, selected in a Finder window.
#[tauri::command]
pub fn book_show_file(state: State<AppState>, book_id: String) -> CmdResult<()> {
    let path = library_book_path(&state, &book_id)?;
    std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })
}

/// D2 (provisional): the folder that holds everything (books, covers, the database).
#[tauri::command]
pub fn library_folder(state: State<AppState>) -> CmdResult<String> {
    let root = state
        .library
        .books_dir
        .parent()
        .map(PathBuf::from)
        .unwrap_or_default();
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn library_folder_show(state: State<AppState>) -> CmdResult<()> {
    let root = PathBuf::from(library_folder(state)?);
    std::process::Command::new("/usr/bin/open")
        .arg(&root)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError::Failed {
            message: e.to_string(),
        })
}

/// D2, item 132: create a verified library backup in `dest_dir` without holding
/// `store.lock()` during directory cloning.
#[tauri::command]
pub async fn library_backup_create<R: Runtime>(
    app: AppHandle<R>,
    dest_dir: String,
) -> Result<crate::backup::BackupResult, String> {
    let dest = PathBuf::from(dest_dir);
    if !dest.is_absolute() {
        return Err("backup destination must be an absolute path".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _op = state
            .backup_op
            .lock()
            .map_err(|_| crate::backup::BackupError::LockPoisoned.to_string())?;
        if state.is_restoring() {
            return Err(crate::backup::BackupError::RestoreInProgress.to_string());
        }
        let root = state
            .library
            .books_dir
            .parent()
            .map(PathBuf::from)
            .ok_or_else(|| "library folder has no parent directory".to_owned())?;
        crate::backup::create_backup_into_dir(&root, &dest, "manual", |db_path| {
            let store = state
                .store
                .lock()
                .map_err(|_| crate::backup::BackupError::LockPoisoned)?;
            if state.is_restoring() {
                return Err(crate::backup::BackupError::RestoreInProgress);
            }
            crate::backup::snapshot_database(store.conn(), db_path)
        })
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// D2, item 132: verify and stage `backup_dir`, close open book, dictionary, and DB
/// handles, swap the restored library into place (moving the old library to
/// `.before-restore-*`), and restart Linen directly so no stale window overwrites the
/// restored database.
#[tauri::command]
pub async fn library_backup_restore<R: Runtime>(
    app: AppHandle<R>,
    backup_dir: String,
) -> Result<crate::backup::RestoreResult, String> {
    use std::sync::atomic::Ordering;
    let source = PathBuf::from(backup_dir);
    if !source.is_absolute() {
        return Err("backup folder must be an absolute path".into());
    }
    let restart_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let dicts = app.state::<crate::dictionaries::state::DictState>();
        // Lock ordering: `backup_op` -> `dicts.importing` -> `open_book` -> `store`.
        let _op = state
            .backup_op
            .lock()
            .map_err(|_| crate::backup::BackupError::LockPoisoned.to_string())?;
        let root = state
            .library
            .books_dir
            .parent()
            .map(PathBuf::from)
            .ok_or_else(|| "library folder has no parent directory".to_owned())?;
        let staged = crate::backup::stage_restore(&source, &root, crate::store::SCHEMA_VERSION)
            .map_err(|e| e.to_string())?;
        let lib_canon = staged.lib_canon.clone();
        let _importing = dicts
            .importing
            .lock()
            .map_err(|_| crate::backup::BackupError::LockPoisoned.to_string())?;
        let mut open = state
            .open_book
            .lock()
            .map_err(|_| crate::backup::BackupError::LockPoisoned.to_string())?;
        let mut store = state
            .store
            .lock()
            .map_err(|_| crate::backup::BackupError::LockPoisoned.to_string())?;
        state.restoring.store(true, Ordering::SeqCst);
        *open = None;
        dicts.clear_opened();
        let _ = store.checkpoint_truncate();
        if let Err(err) = store.detach_for_restore() {
            state.restoring.store(false, Ordering::SeqCst);
            return Err(err.to_string());
        }
        match crate::backup::swap_staged_restore(staged) {
            Ok(result) => Ok(result),
            Err(err) => match store.reopen_at(&lib_canon.join(crate::backup::DB_FILE)) {
                Ok(()) => {
                    state.restoring.store(false, Ordering::SeqCst);
                    Err(err.to_string())
                }
                Err(reopen_err) => {
                    // Keep `restoring == true` and restart so the app never stays detached.
                    log::error!(
                        "restore swap failed ({err}) and reopening library DB failed ({reopen_err}); restarting"
                    );
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(150));
                        handle.request_restart();
                    });
                    Err(format!(
                        "{err}; reopening library database failed: {reopen_err}"
                    ))
                }
            },
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    // Delay slightly so the IPC reply reaches Settings before restarting.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        restart_app.request_restart();
    });
    Ok(result)
}

/// D2 export: write one file into a folder the reader chose in the save dialog.
/// The name is a plain file name (no folders); an existing file is not overwritten.
#[tauri::command]
pub fn export_write(dir: String, name: String, contents: String) -> CmdResult<String> {
    let failed = |m: String| CommandError::Failed { message: m };
    if name.is_empty() || name.contains(['/', '\\', '\0']) || name.starts_with('.') {
        return Err(failed(format!("bad file name: {name}")));
    }
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        return Err(failed("not a folder".into()));
    }
    let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, ""));
    let mut path = dir.join(&name);
    for n in 2..1000 {
        if !path.exists() {
            break;
        }
        path = dir.join(format!("{stem} {n}.{ext}"));
    }
    std::fs::write(&path, contents).map_err(|e| CommandError::SaveFailed {
        message: e.to_string(),
    })?;
    Ok(path.to_string_lossy().into_owned())
}

/// §6.4 cold start: the UI says when the library (or the resumed book) first
/// painted. In debug and spike builds, with LINEN_STARTUP_LOG set, the time is
/// appended to that file (ms since the epoch), and LINEN_EXIT_AFTER_STARTUP=<what>
/// quits there, so a script can time launches. Otherwise it does nothing.
#[tauri::command]
pub fn startup_mark<R: Runtime>(app: AppHandle<R>, what: String) {
    #[cfg(any(debug_assertions, feature = "spikes"))]
    if let Some(path) = std::env::var_os("LINEN_STARTUP_LOG") {
        use std::io::Write;
        let line = format!("{what} {}\n", crate::store::now_ms());
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = f.write_all(line.as_bytes());
        }
        if std::env::var("LINEN_EXIT_AFTER_STARTUP").ok().as_deref() == Some(what.as_str()) {
            app.exit(0);
        }
    }
    #[cfg(not(any(debug_assertions, feature = "spikes")))]
    let _ = (app, what);
}

/// P3 files.export: save text where the reader chose in the save dialog. Never
/// into the library folder (the app's own data).
#[tauri::command]
pub fn export_save_file(state: State<AppState>, path: String, contents: String) -> CmdResult<()> {
    let failed = |m: String| CommandError::Failed { message: m };
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(failed("not a full path".into()));
    }
    let root = state
        .library
        .books_dir
        .parent()
        .map(PathBuf::from)
        .unwrap_or_default();
    let parent = path
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .ok_or(failed("no such folder".into()))?;
    if root.canonicalize().is_ok_and(|r| parent.starts_with(r)) {
        return Err(failed("that folder belongs to Linen's library".into()));
    }
    std::fs::write(&path, contents).map_err(|e| CommandError::SaveFailed {
        message: e.to_string(),
    })
}

/// E10, G3: what the book info sheet shows, read-only: the stored metadata, the
/// EPUB accessibility metadata, the file's size, and the publisher and date from
/// the package (read from the library copy now, as they are not stored).
#[tauri::command]
pub fn book_info(state: State<AppState>, book_id: String) -> CmdResult<serde_json::Value> {
    let failed = |e: String| CommandError::Failed { message: e };
    let path = library_book_path(&state, &book_id)?;
    let (a11y, added_at): (String, i64) = state
        .store
        .lock()
        .unwrap()
        .conn()
        .query_row(
            "SELECT a11y_metadata, added_at FROM books WHERE id = ?1",
            [&book_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| failed(e.to_string()))?;
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let package = std::panic::catch_unwind(|| crate::epub::open(&path))
        .ok()
        .and_then(|r| r.ok())
        .map(|(_, p)| p);
    let chapters = package
        .as_ref()
        .map(|p| p.spine.len() + p.damage.len())
        .unwrap_or(0);
    let md = package.map(|p| p.metadata).unwrap_or_default();
    Ok(serde_json::json!({
        "a11y": serde_json::from_str::<serde_json::Value>(&a11y).unwrap_or_default(),
        "file_size": size,
        "added_at": added_at,
        "publisher": md.publisher,
        "published": md.date,
        "identifier": md.package_identifier,
        "description": md.description,
        "chapters": chapters,
    }))
}

/// A7: delete at once; Undo restores it.
#[tauri::command]
pub fn annotation_delete(state: State<AppState>, id: String) -> CmdResult<()> {
    Ok(state.store.lock().unwrap().delete_annotation(&id)?)
}

#[tauri::command]
pub fn annotation_restore(state: State<AppState>, id: String) -> CmdResult<()> {
    Ok(state.store.lock().unwrap().restore_annotation(&id)?)
}

/// E3, N6, #87: the book's damaged spine items (zip paths), recorded at import or
/// backfilled from the open archive when an existing book predates the text-entry cap.
#[tauri::command]
pub fn book_damage(state: State<AppState>, book_id: String) -> CmdResult<Vec<String>> {
    let failed = |e: rusqlite::Error| CommandError::Failed {
        message: e.to_string(),
    };
    // Lock `open_book` before `store` (same order as `with_open_book`, never nested the other way).
    let oversized = {
        let mut open = state.open_book.lock().unwrap();
        match open.as_mut() {
            Some((id, archive)) if id == &book_id => {
                crate::epub::oversized_text_spine_entries(archive)
            }
            _ => Vec::new(),
        }
    };
    let store = state.store.lock().unwrap();
    for href in oversized {
        let _ = store.conn().execute(
            "INSERT OR IGNORE INTO book_damage (book_id, item_href, error_kind) VALUES (?1, ?2, 'too-large')",
            rusqlite::params![&book_id, href],
        );
    }
    let mut stmt = store
        .conn()
        .prepare("SELECT item_href FROM book_damage WHERE book_id = ?1 ORDER BY item_href")
        .map_err(failed)?;
    let rows = stmt
        .query_map([&book_id], |r| r.get(0))
        .map_err(failed)?
        .collect::<Result<Vec<String>, _>>()
        .map_err(failed)?;
    Ok(rows)
}

/// Per-book settings (S13): layout mode and the docked Navigator tab.
#[tauri::command]
pub fn book_settings_get(
    state: State<AppState>,
    book_id: String,
) -> CmdResult<Option<(String, Option<String>)>> {
    use rusqlite::OptionalExtension;
    Ok(state
        .store
        .lock()
        .unwrap()
        .conn()
        .query_row(
            "SELECT layout_mode, navigator_docked FROM book_settings WHERE book_id = ?1",
            [&book_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(StoreError::from)?)
}

#[tauri::command]
pub fn book_settings_set(
    state: State<AppState>,
    book_id: String,
    layout_mode: String,
    navigator_docked: Option<String>,
) -> CmdResult<()> {
    state
        .store
        .lock()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO book_settings (book_id, layout_mode, navigator_docked) VALUES (?1, ?2, ?3)
             ON CONFLICT(book_id) DO UPDATE SET layout_mode = excluded.layout_mode,
             navigator_docked = excluded.navigator_docked",
            rusqlite::params![book_id, layout_mode, navigator_docked],
        )
        .map_err(StoreError::from)?;
    Ok(())
}

#[tauri::command]
pub fn position_save(
    state: State<AppState>,
    book_id: String,
    cfi: String,
    fraction: f64,
    chapter_label: Option<String>,
) -> CmdResult<()> {
    let mut store = state.store.lock().unwrap();
    state.ensure_not_restoring()?;
    Ok(store.save_position(&book_id, &cfi, fraction, chapter_label.as_deref())?)
}

#[tauri::command]
pub fn position_get(state: State<AppState>, book_id: String) -> CmdResult<Option<(String, f64)>> {
    Ok(state.store.lock().unwrap().position(&book_id)?)
}

#[tauri::command]
pub fn setting_get(state: State<AppState>, key: String) -> CmdResult<Option<String>> {
    Ok(state.store.lock().unwrap().setting(&key)?)
}

#[tauri::command]
pub fn setting_set(state: State<AppState>, key: String, value: String) -> CmdResult<()> {
    let mut store = state.store.lock().unwrap();
    state.ensure_not_restoring()?;
    Ok(store.set_setting(&key, &value)?)
}

/// Files opened before the store existed, and results the UI has not collected yet.
/// macOS delivers launch documents before `setup` runs, so opens are buffered.
#[derive(Default)]
pub struct PendingOpens {
    urls: Mutex<Vec<tauri::Url>>,
    results: Mutex<Vec<ImportResult>>,
}

/// Files opened from the OS (Finder “Open With”, Dock drop, double-click): import
/// them and tell the frontend, which opens the book and skips the library (E8).
pub fn handle_opened<R: Runtime>(app: &AppHandle<R>, urls: Vec<tauri::Url>) {
    let Some(state) = app.try_state::<AppState>() else {
        if let Some(pending) = app.try_state::<PendingOpens>() {
            pending.urls.lock().unwrap().extend(urls);
        }
        return;
    };
    let paths: Vec<PathBuf> = urls.iter().filter_map(|u| u.to_file_path().ok()).collect();
    log::info!("opened from the OS: {} file(s)", paths.len());
    if paths.is_empty() {
        return;
    }
    match import_paths(&state, &paths) {
        Ok(results) => {
            if let Some(pending) = app.try_state::<PendingOpens>() {
                pending.results.lock().unwrap().extend(results.clone());
            }
            let _ = app.emit("os-opened", results);
        }
        Err(e) => {
            let _ = app.emit("os-open-failed", e);
        }
    }
}

/// Import files that arrived before the store was ready (call at the end of setup).
pub fn flush_pending_opens<R: Runtime>(app: &AppHandle<R>) {
    let urls = match app.try_state::<PendingOpens>() {
        Some(p) => std::mem::take(&mut *p.urls.lock().unwrap()),
        None => return,
    };
    if !urls.is_empty() {
        handle_opened(app, urls);
    }
}

/// Results of OS opens the UI has not shown yet (for opens during launch).
#[tauri::command]
pub fn opened_take(pending: State<PendingOpens>) -> Vec<ImportResult> {
    std::mem::take(&mut *pending.results.lock().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// G4 (provisional): a book removed in an earlier session goes at launch with its
    /// copied file, cover and annotations; files outside the library are never touched.
    #[test]
    fn purge_deletes_the_removed_books_files_and_rows_only() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::new(dir.path()).unwrap();
        let mut store = Store::open(&dir.path().join("linen.db")).unwrap();
        let file = library.books_dir.join("b1.epub");
        let cover = library.covers_dir.join("b1.png");
        let outside = dir.path().join("outside.epub");
        for f in [&file, &cover, &outside] {
            std::fs::write(f, b"x").unwrap();
        }
        for (id, path, cover) in [
            ("b1", file.to_str().unwrap(), Some(cover.to_str().unwrap())),
            ("b2", outside.to_str().unwrap(), None),
        ] {
            store
                .conn()
                .execute(
                    "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at, cover_path)
                     VALUES (?1, ?1, ?2, ?1, 'package', 0, ?3)",
                    rusqlite::params![id, path, cover],
                )
                .unwrap();
        }
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range, quote_exact, created_at, updated_at)
                 VALUES ('a1', 'b1', 'b1', 'yellow', 'x', 'q', 0, 0)",
                [],
            )
            .unwrap();
        store.remove_book("b1").unwrap();
        store.remove_book("b2").unwrap();
        purge_removed(&mut store, &library);
        assert!(
            !file.exists() && !cover.exists(),
            "the library copy and cover are deleted"
        );
        assert!(
            outside.exists(),
            "a file outside the library is never deleted"
        );
        let count = |sql: &str| {
            store
                .conn()
                .query_row(sql, [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count("SELECT COUNT(*) FROM books"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM annotations"), 0);
    }

    /// B3, item 130(a): expired (>= 14d) replacement snapshots are purged and only
    /// unreferenced superseded files are deleted; fresh snapshots (< 14d) survive.
    #[test]
    fn purge_removes_expired_replacements_only_when_unreferenced() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::new(dir.path()).unwrap();
        let mut store = Store::open(&dir.path().join("linen.db")).unwrap();
        let now = 20 * REPLACEMENT_RETENTION_MS;
        let expired_at = now - REPLACEMENT_RETENTION_MS;
        let fresh_at = now - REPLACEMENT_RETENTION_MS + 1;

        let f_expired = library.books_dir.join("exp-old.epub");
        let c_expired = library.covers_dir.join("exp-old.png");
        let f_shared = library.books_dir.join("shared.epub");
        let f_fresh = library.books_dir.join("fresh-old.epub");
        let c_fresh = library.covers_dir.join("fresh-old.png");
        let f_cur = library.books_dir.join("cur.epub");
        let f_rem_cur = library.books_dir.join("rem-cur.epub");
        let f_rem_old = library.books_dir.join("rem-old.epub");
        for f in [
            &f_expired, &c_expired, &f_shared, &f_fresh, &c_fresh, &f_cur, &f_rem_cur, &f_rem_old,
        ] {
            std::fs::write(f, b"x").unwrap();
        }
        let insert_book = |s: &Store, id: &str, hash: &str, file: &Path| {
            s.conn()
                .execute(
                    "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                     VALUES (?1, ?2, ?3, ?1, 'package', 0)",
                    rusqlite::params![id, hash, file.to_string_lossy()],
                )
                .unwrap();
        };
        let insert_snap = |s: &Store, id: &str, file: &Path, cover: Option<&Path>, at: i64| {
            s.conn()
                .execute(
                    "INSERT INTO book_replacements (book_id, prior_hash, prior_file_path,
                         prior_cover_path, book_json, position_json, damage_json,
                         annotations_json, replaced_at)
                     VALUES (?1, 'old-h', ?2, ?3, '{}', NULL, '[]', '[]', ?4)",
                    rusqlite::params![
                        id,
                        file.to_string_lossy(),
                        cover.map(|c| c.to_string_lossy().into_owned()),
                        at
                    ],
                )
                .unwrap();
        };
        insert_book(&store, "b-exp", "h1", &f_cur);
        insert_snap(&store, "b-exp", &f_expired, Some(&c_expired), expired_at);
        insert_book(&store, "b-shared-owner", "h2", &f_shared);
        insert_snap(&store, "b-shared-owner", &f_shared, None, expired_at);
        insert_book(&store, "b-fresh", "h3", &f_cur);
        insert_snap(&store, "b-fresh", &f_fresh, Some(&c_fresh), fresh_at);
        insert_book(&store, "b-rem", "h4", &f_rem_cur);
        insert_snap(&store, "b-rem", &f_rem_old, None, fresh_at);
        store.remove_book("b-rem").unwrap();

        purge_removed_at(&mut store, &library, now);

        assert!(!f_expired.exists() && !c_expired.exists());
        assert!(f_shared.exists(), "still referenced by books row");
        assert!(f_fresh.exists() && c_fresh.exists(), "< 14 days kept");
        assert!(
            !f_rem_cur.exists() && !f_rem_old.exists(),
            "removed book and its snapshot deleted"
        );
        assert!(!store.book("b-exp").unwrap().unwrap().has_replacement);
        assert!(
            !store
                .book("b-shared-owner")
                .unwrap()
                .unwrap()
                .has_replacement
        );
        assert!(store.book("b-fresh").unwrap().unwrap().has_replacement);
    }

    #[test]
    fn replace_undo_and_keep_both_close_open_book_only_when_matching() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::new(dir.path()).unwrap();
        let store = Store::open(&dir.path().join("linen.db")).unwrap();
        let v1 = library.books_dir.join("b1-old.epub");
        let v2 = library.books_dir.join("b1-new.epub");
        let make_zip = |p: &Path| {
            let mut zw = zip::ZipWriter::new(std::fs::File::create(p).unwrap());
            zw.start_file("a.txt", zip::write::SimpleFileOptions::default())
                .unwrap();
            std::io::Write::write_all(&mut zw, b"ok").unwrap();
            zw.finish().unwrap();
        };
        make_zip(&v1);
        make_zip(&v2);
        let snap_book = |hash: &str, path: &Path| crate::store::BookSnapshot {
            id: "b1".into(),
            content_hash: hash.into(),
            package_identifier: Some("urn:test:b1".into()),
            file_path: path.to_string_lossy().into_owned(),
            title: "Book".into(),
            title_source: "package".into(),
            authors: "[]".into(),
            language: Some("en".into()),
            page_direction: "default".into(),
            writing_mode: None,
            layout: "reflowable".into(),
            has_page_list: 0,
            a11y_metadata: "[]".into(),
            cover_path: None,
            generated_cover_tint: None,
            added_at: 1,
            opened_at: None,
            finished_at: None,
            replaced_at: None,
            removed_at: None,
        };
        let seed = |s: &Store| {
            s.conn()
                .execute("DELETE FROM book_replacements", [])
                .unwrap();
            s.conn().execute("DELETE FROM books", []).unwrap();
            s.conn()
                .execute(
                    "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                     VALUES ('b1', 'h2', ?1, 'Book', 'package', 2)",
                    [v2.to_string_lossy().as_ref()],
                )
                .unwrap();
            let book_json = serde_json::to_string(&snap_book("h1", &v1)).unwrap();
            s.conn()
                .execute(
                    "INSERT INTO book_replacements (book_id, prior_hash, prior_file_path,
                         prior_cover_path, book_json, position_json, damage_json,
                         annotations_json, replaced_at)
                     VALUES ('b1', 'h1', ?1, NULL, ?2, NULL, '[]', '[]', 10)",
                    rusqlite::params![v1.to_string_lossy().as_ref(), book_json],
                )
                .unwrap();
        };
        let open_archive =
            |p: &Path| zip::ZipArchive::new(std::fs::File::open(p).unwrap()).unwrap();
        seed(&store);
        let state = AppState {
            store: Mutex::new(store),
            library,
            open_book: Mutex::new(Some(("other".into(), open_archive(&v2)))),
            restoring: std::sync::atomic::AtomicBool::new(false),
            backup_op: Mutex::new(()),
        };
        // Non-matching open book stays open.
        replace_undo_inner(&state, "b1", Some("h2")).unwrap();
        assert_eq!(
            state
                .open_book
                .lock()
                .unwrap()
                .as_ref()
                .map(|(id, _)| id.as_str()),
            Some("other")
        );
        // Matching open book closes on Undo (and keep-both).
        make_zip(&v2);
        seed(&state.store.lock().unwrap());
        *state.open_book.lock().unwrap() = Some(("b1".into(), open_archive(&v2)));
        replace_undo_inner(&state, "b1", Some("h2")).unwrap();
        assert!(state.open_book.lock().unwrap().is_none());

        make_zip(&v2);
        seed(&state.store.lock().unwrap());
        *state.open_book.lock().unwrap() = Some(("b1".into(), open_archive(&v2)));
        replace_keep_both_inner(&state, "b1", Some("h2")).unwrap();
        assert!(state.open_book.lock().unwrap().is_none());
    }

    /// E5: a full disk surfaces as SaveFailed, and the same write succeeds once space returns.
    #[test]
    fn disk_full_is_a_save_failure_and_retry_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("linen.db")).unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES ('b1', 'h', '/x', 'T', 'package', 0)",
                [],
            )
            .unwrap();
        let pages: i64 = store
            .conn()
            .pragma_query_value(None, "page_count", |r| r.get(0))
            .unwrap();
        // Simulate a full disk: no room for another page.
        store
            .conn()
            .pragma_update(None, "max_page_count", pages)
            .unwrap();
        let big = "x".repeat(64 * 1024);
        let err = store.set_setting("big", &big).unwrap_err();
        assert!(matches!(
            CommandError::from(err),
            CommandError::SaveFailed { .. }
        ));
        // Space returns: the retried write succeeds and nothing was lost.
        store
            .conn()
            .pragma_update(None, "max_page_count", 1_073_741_823)
            .unwrap();
        store.set_setting("big", &big).unwrap();
        assert_eq!(
            store.setting("big").unwrap().map(|v| v.len()),
            Some(big.len())
        );
    }
}

/// N5: on quit or restart the reader saves before the app exits. The core asks
/// the frontend (`app-quitting`), which saves and answers `quit_ready(saved)`.
/// A failed save keeps the app open (E5: nothing is dropped silently) until the
/// reader retries or chooses to quit anyway (`quit_discard`). A fallback timer
/// leaves only when the frontend does not answer at all.
///
/// Restarts go through the same gate: Tauri ignores `prevent_exit` for its
/// restart exit code, so a restart is only requested once the save is done.
#[derive(Default)]
pub struct QuitState(std::sync::Mutex<QuitMachine>);

/// How long a silent frontend is waited for, and how long once it said it is saving.
const QUIT_ANSWER_WAIT: std::time::Duration = std::time::Duration::from_millis(1500);
const QUIT_SAVE_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum QuitPhase {
    #[default]
    Running,
    /// The frontend was asked to save; `restart` is what happens after.
    Saving { restart: bool },
    /// A save failed; the app stayed open. `quit_discard` still leaves.
    Blocked { restart: bool },
    /// Saved (or no answer came): exit requests go through.
    Leaving,
}

/// The quit sequence, apart from the app so it can be tested. `generation` tells
/// a stale fallback timer from the current one.
#[derive(Debug, Default)]
struct QuitMachine {
    phase: QuitPhase,
    generation: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum QuitStep {
    /// Ask the frontend to save; start a fallback timer for this generation.
    AskToSave(u64),
    /// Already asked; nothing more to do (the exit stays held).
    Wait,
    /// Leave now (restart when true).
    Leave(bool),
    /// Let this exit request through.
    Allow,
}

impl QuitMachine {
    /// A quit (or a restart) was asked for.
    fn request(&mut self, restart: bool) -> QuitStep {
        match self.phase {
            QuitPhase::Leaving => QuitStep::Allow,
            QuitPhase::Saving { restart: r } => {
                // A restart asked for during a quit's save wins: the app comes back.
                self.phase = QuitPhase::Saving {
                    restart: r || restart,
                };
                QuitStep::Wait
            }
            QuitPhase::Running | QuitPhase::Blocked { .. } => {
                self.phase = QuitPhase::Saving { restart };
                self.generation += 1;
                QuitStep::AskToSave(self.generation)
            }
        }
    }

    /// The frontend's answer.
    fn answer(&mut self, saved: bool) -> QuitStep {
        let QuitPhase::Saving { restart } = self.phase else {
            return QuitStep::Wait;
        };
        self.generation += 1; // the fallback timer no longer applies
        if saved {
            self.phase = QuitPhase::Leaving;
            QuitStep::Leave(restart)
        } else {
            self.phase = QuitPhase::Blocked { restart };
            QuitStep::Wait
        }
    }

    /// The frontend is alive and saving: a longer timer replaces the first one.
    fn saving(&mut self) -> Option<u64> {
        matches!(self.phase, QuitPhase::Saving { .. }).then(|| {
            self.generation += 1;
            self.generation
        })
    }

    /// A fallback timer ran out.
    fn timeout(&mut self, generation: u64) -> QuitStep {
        match self.phase {
            QuitPhase::Saving { restart } if generation == self.generation => {
                self.phase = QuitPhase::Leaving;
                QuitStep::Leave(restart)
            }
            _ => QuitStep::Wait,
        }
    }

    /// The reader chose to quit without the unsaved changes.
    fn discard(&mut self) -> QuitStep {
        let restart = match self.phase {
            QuitPhase::Blocked { restart } | QuitPhase::Saving { restart } => restart,
            QuitPhase::Running | QuitPhase::Leaving => false,
        };
        self.phase = QuitPhase::Leaving;
        QuitStep::Leave(restart)
    }
}

fn quit_step<R: Runtime>(
    app: &AppHandle<R>,
    f: impl FnOnce(&mut QuitMachine) -> QuitStep,
) -> QuitStep {
    match app.try_state::<QuitState>() {
        Some(q) => f(&mut q.0.lock().unwrap_or_else(|e| e.into_inner())),
        None => QuitStep::Allow,
    }
}

fn run_quit_step<R: Runtime>(app: &AppHandle<R>, step: QuitStep) {
    match step {
        QuitStep::AskToSave(generation) => {
            let _ = app.emit("app-quitting", ());
            quit_fallback(app, generation, QUIT_ANSWER_WAIT);
        }
        QuitStep::Leave(true) => app.request_restart(),
        QuitStep::Leave(false) => app.exit(0),
        QuitStep::Wait | QuitStep::Allow => {}
    }
}

fn quit_fallback<R: Runtime>(app: &AppHandle<R>, generation: u64, wait: std::time::Duration) {
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        let step = quit_step(&handle, |m| m.timeout(generation));
        run_quit_step(&handle, step);
    });
}

/// Quit or restart once the reader has saved (N5). Restarts (the update line's
/// Restart, D6; Restart without extensions, P7) must come through here.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>, restart: bool) {
    let step = quit_step(app, |m| m.request(restart));
    // Nothing to hold (no quit state): leave at once.
    let step = if step == QuitStep::Allow {
        QuitStep::Leave(restart)
    } else {
        step
    };
    run_quit_step(app, step);
}

/// The frontend's answer to `app-quitting`: everything saved, or not.
#[tauri::command]
pub fn quit_ready<R: Runtime>(app: AppHandle<R>, saved: bool) {
    let step = quit_step(&app, |m| m.answer(saved));
    run_quit_step(&app, step);
}

/// The frontend got `app-quitting` and is saving: wait longer than for silence.
#[tauri::command]
pub fn quit_saving<R: Runtime>(app: AppHandle<R>) {
    let generation = app
        .try_state::<QuitState>()
        .and_then(|q| q.0.lock().unwrap_or_else(|e| e.into_inner()).saving());
    if let Some(generation) = generation {
        quit_fallback(&app, generation, QUIT_SAVE_WAIT);
    }
}

/// “Quit Anyway” after a failed save: the reader chose to lose the unsaved changes.
#[tauri::command]
pub fn quit_discard<R: Runtime>(app: AppHandle<R>) {
    let step = quit_step(&app, |m| m.discard());
    run_quit_step(&app, step);
}

/// Handle an exit request (⌘Q, the Dock's Quit, logging out). Returns true when
/// the exit should be prevented now, while the frontend saves.
pub fn hold_exit_for_save<R: Runtime>(app: &AppHandle<R>, code: Option<i32>) -> bool {
    // A restart cannot be held (Tauri ignores prevent_exit for it); ours are
    // only requested after the save (request_quit).
    if code == Some(tauri::RESTART_EXIT_CODE) {
        return false;
    }
    let step = quit_step(app, |m| m.request(false));
    let hold = step != QuitStep::Allow;
    run_quit_step(app, step);
    hold
}

#[cfg(test)]
mod quit_tests {
    use super::{QuitMachine, QuitStep};

    #[test]
    fn a_saved_quit_leaves_once_and_lets_its_exit_through() {
        let mut m = QuitMachine::default();
        let QuitStep::AskToSave(g) = m.request(false) else {
            panic!("the first request asks the frontend to save");
        };
        assert_eq!(
            m.request(false),
            QuitStep::Wait,
            "a second ⌘Q waits for the same save"
        );
        assert_eq!(m.answer(true), QuitStep::Leave(false));
        assert_eq!(
            m.request(false),
            QuitStep::Allow,
            "the exit it caused goes through"
        );
        assert_eq!(m.timeout(g), QuitStep::Wait, "the old timer does nothing");
    }

    #[test]
    fn a_failed_save_keeps_the_app_open_and_the_timer_cannot_override_it() {
        let mut m = QuitMachine::default();
        let QuitStep::AskToSave(g) = m.request(true) else {
            panic!()
        };
        assert_eq!(m.answer(false), QuitStep::Wait);
        assert_eq!(
            m.timeout(g),
            QuitStep::Wait,
            "E5: a known failure is not overridden"
        );
        // Quit Anyway keeps what was asked for (here a restart).
        assert_eq!(m.discard(), QuitStep::Leave(true));
    }

    #[test]
    fn a_failed_save_can_be_retried_by_quitting_again() {
        let mut m = QuitMachine::default();
        m.request(false);
        m.answer(false);
        assert!(matches!(m.request(false), QuitStep::AskToSave(_)));
        assert_eq!(m.answer(true), QuitStep::Leave(false));
    }

    #[test]
    fn a_silent_frontend_is_left_after_the_timer_and_saving_extends_it() {
        let mut m = QuitMachine::default();
        let QuitStep::AskToSave(first) = m.request(false) else {
            panic!()
        };
        let longer = m.saving().expect("saving while asked");
        assert_eq!(
            m.timeout(first),
            QuitStep::Wait,
            "the short timer was replaced"
        );
        assert_eq!(m.timeout(longer), QuitStep::Leave(false));
    }

    #[test]
    fn a_restart_asked_for_during_a_quit_restarts() {
        let mut m = QuitMachine::default();
        m.request(false);
        assert_eq!(m.request(true), QuitStep::Wait);
        assert_eq!(m.answer(true), QuitStep::Leave(true));
    }

    #[test]
    fn a_late_answer_is_ignored() {
        let mut m = QuitMachine::default();
        assert_eq!(m.answer(true), QuitStep::Wait, "no quit was asked for");
        assert_eq!(m.saving(), None);
    }
}

#[cfg(test)]
mod book_scheme_tests {
    use super::{
        entry_limit, media_type, parse_book_path, parse_byte_range, read_entry, serve_book_media,
        serve_book_media_request, AppState, ByteRange, MAX_ENTRY_BYTES,
    };
    use crate::epub::MAX_TEXT_ENTRY_BYTES;
    use std::io::{Cursor, Write};
    use std::sync::Mutex;
    use tauri::http::StatusCode;

    #[test]
    fn serves_only_media_types() {
        assert_eq!(media_type("OEBPS/plate-3.PNG"), Some("image/png"));
        assert_eq!(media_type("a/b.jpeg"), Some("image/jpeg"));
        assert_eq!(media_type("audio/x.mp3"), Some("audio/mpeg"));
        // Documents, styles, scripts, SVG and fonts always go through the sanitiser or decoder.
        for name in [
            "c.xhtml", "c.html", "s.css", "x.js", "i.svg", "f.otf", "f.woff2", "noext",
        ] {
            assert_eq!(media_type(name), None, "{name}");
        }
    }

    #[test]
    fn parses_book_and_entry() {
        assert_eq!(
            parse_book_path("/abc123/OEBPS/images/a%20b.png"),
            Some(("abc123".into(), "OEBPS/images/a b.png".into()))
        );
        assert_eq!(parse_book_path("/abc123"), None);
        assert_eq!(parse_book_path("/abc/%zz.png"), None);
    }

    #[test]
    fn entry_limit_caps_text_and_keeps_media_limit() {
        for name in ["c.xhtml", "c.HTML", "s.css", "i.svg", "toc.ncx", "a.xml"] {
            assert_eq!(entry_limit(name, false), MAX_TEXT_ENTRY_BYTES, "{name}");
        }
        assert_eq!(
            entry_limit("chapter_without_ext", true),
            MAX_TEXT_ENTRY_BYTES
        );
        assert_eq!(entry_limit("OEBPS/plate.png", false), MAX_ENTRY_BYTES);
        assert_eq!(entry_limit("OEBPS/font.woff2", false), MAX_ENTRY_BYTES);
    }

    #[test]
    fn read_entry_refuses_oversized_text_entry_and_enforces_stream_cap() {
        let mut buf = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(Cursor::new(&mut buf));
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zw.start_file("OEBPS/small.xhtml", stored).unwrap();
            zw.write_all(b"<p>hello</p>").unwrap();
            zw.start_file("OEBPS/huge.xhtml", stored).unwrap();
            zw.write_all(&vec![b'x'; MAX_TEXT_ENTRY_BYTES as usize + 1])
                .unwrap();
            zw.finish().unwrap();
        }
        let mut archive = zip::ZipArchive::new(Cursor::new(buf)).unwrap();
        assert_eq!(
            read_entry(
                &mut archive,
                "OEBPS/small.xhtml",
                entry_limit("OEBPS/small.xhtml", true)
            )
            .unwrap(),
            b"<p>hello</p>"
        );
        assert!(read_entry(
            &mut archive,
            "OEBPS/huge.xhtml",
            entry_limit("OEBPS/huge.xhtml", false),
        )
        .is_err());
        // Exact boundary passes; one byte under refuses.
        assert!(read_entry(&mut archive, "OEBPS/small.xhtml", 12).is_ok());
        assert!(read_entry(&mut archive, "OEBPS/small.xhtml", 11).is_err());
    }

    #[test]
    fn refresh_existing_book_damage_backfills_pre_cap_books() {
        let tmp = tempfile::tempdir().unwrap();
        let lib = crate::import::Library::new(tmp.path()).unwrap();
        let mut store = crate::store::Store::open(&tmp.path().join("linen.db")).unwrap();

        // Build an EPUB with one normal chapter and one >16 MiB chapter, stored directly
        // as a pre-#87 library book without any `book_damage` rows.
        let epub_path = lib.books_dir.join("precap-1234567890ab.epub");
        {
            let file = std::fs::File::create(&epub_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let container = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
            let opf = br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>PreCap</dc:title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#;
            let mut huge = b"<!DOCTYPE html><html><body><p>".to_vec();
            huge.resize(MAX_TEXT_ENTRY_BYTES as usize + 1, b'a');
            for (name, data) in [
                ("META-INF/container.xml", container.as_slice()),
                ("OEBPS/content.opf", opf.as_slice()),
                (
                    "OEBPS/c1.xhtml",
                    b"<html><body><p>ok</p></body></html>".as_slice(),
                ),
                ("OEBPS/c2.xhtml", huge.as_slice()),
            ] {
                zw.start_file(name, stored).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }

        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, authors,
                     page_direction, layout, has_page_list, a11y_metadata, added_at)
                 VALUES ('b1', 'hash1', ?1, 'PreCap', 'opf', '[]', 'default', 'reflowable', 0, '[]', 1)",
                [epub_path.to_string_lossy().as_ref()],
            )
            .unwrap();
        assert_eq!(store.books().unwrap()[0].damaged_items, 0);

        super::refresh_existing_book_damage(&mut store, &lib);

        assert_eq!(store.books().unwrap()[0].damaged_items, 1);
        let row: (String, String) = store
            .conn()
            .query_row(
                "SELECT item_href, error_kind FROM book_damage WHERE book_id = 'b1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, ("OEBPS/c2.xhtml".into(), "too-large".into()));
        assert_eq!(
            store.setting("textCapChecked:16m").unwrap().as_deref(),
            Some("1")
        );
    }

    fn media_test_state(
        entries: &[(&str, &[u8], zip::CompressionMethod)],
    ) -> (tempfile::TempDir, AppState) {
        let tmp = tempfile::tempdir().unwrap();
        let lib = crate::import::Library::new(tmp.path()).unwrap();
        let store = crate::store::Store::open(&tmp.path().join("linen.db")).unwrap();
        let epub_path = lib.books_dir.join("media-test.epub");
        {
            let file = std::fs::File::create(&epub_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            for (name, data, method) in entries {
                let opts = zip::write::SimpleFileOptions::default().compression_method(*method);
                zw.start_file(*name, opts).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }
        let archive = zip::ZipArchive::new(std::fs::File::open(&epub_path).unwrap()).unwrap();
        let state = AppState {
            store: Mutex::new(store),
            library: lib,
            open_book: Mutex::new(Some(("book-1".into(), archive))),
            restoring: std::sync::atomic::AtomicBool::new(false),
            backup_op: Mutex::new(()),
        };
        (tmp, state)
    }

    #[test]
    fn parse_byte_range_handles_rfc_9110_cases() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), ByteRange::Single(0, 9));
        assert_eq!(
            parse_byte_range("bytes=10-", 100),
            ByteRange::Single(10, 99)
        );
        assert_eq!(parse_byte_range("bytes=-5", 100), ByteRange::Single(95, 99));
        assert_eq!(
            parse_byte_range("bytes=-500", 100),
            ByteRange::Single(0, 99)
        );
        assert_eq!(
            parse_byte_range("bytes=5-99999", 100),
            ByteRange::Single(5, 99)
        );
        assert_eq!(parse_byte_range("bytes=0-0", 1), ByteRange::Single(0, 0));

        // Out-of-bounds and malformed `bytes=` specs return Unsatisfiable (416).
        for bad in [
            "bytes=100-",
            "bytes=9999-",
            "bytes=10-5",
            "bytes=-0",
            "bytes=abc",
            "bytes=-",
            "bytes=+0-5",
            "bytes=0-5foo",
            "bytes=0-1, bad",
            "garbage",
        ] {
            assert_eq!(
                parse_byte_range(bad, 100),
                ByteRange::Unsatisfiable,
                "{bad}"
            );
        }
        // Empty resource cannot satisfy any byte range.
        for empty_case in ["bytes=0-0", "bytes=0-", "bytes=-5"] {
            assert_eq!(
                parse_byte_range(empty_case, 0),
                ByteRange::Unsatisfiable,
                "{empty_case}"
            );
        }

        // Unrecognized range unit or valid multi-range is ignored (200 OK per RFC 9110 §14.2).
        assert_eq!(parse_byte_range("items=0-5", 100), ByteRange::Ignore);
        assert_eq!(parse_byte_range("bytes=0-1, 2-3", 100), ByteRange::Ignore);
    }

    #[test]
    fn serve_book_media_full_and_partial_ranges() {
        let payload: Vec<u8> = (0..100u8).collect();
        let (_tmp, state) = media_test_state(&[
            ("OEBPS/audio.mp3", &payload, zip::CompressionMethod::Stored),
            ("OEBPS/clip.mp4", &payload, zip::CompressionMethod::Deflated),
            ("OEBPS/empty.mp3", &[], zip::CompressionMethod::Stored),
        ]);

        for path in ["/book-1/OEBPS/audio.mp3", "/book-1/OEBPS/clip.mp4"] {
            // Full response without Range header emits Accept-Ranges and Content-Length.
            let full = serve_book_media(&state, path, None);
            assert_eq!(full.status(), StatusCode::OK, "{path}");
            assert_eq!(full.headers()["Accept-Ranges"], "bytes");
            assert_eq!(full.headers()["Content-Length"], "100");
            assert_eq!(full.body().as_ref(), payload.as_slice());

            // Single range: bytes=0-9
            let single = serve_book_media(&state, path, Some("bytes=0-9"));
            assert_eq!(single.status(), StatusCode::PARTIAL_CONTENT, "{path}");
            assert_eq!(single.headers()["Accept-Ranges"], "bytes");
            assert_eq!(single.headers()["Content-Range"], "bytes 0-9/100");
            assert_eq!(single.headers()["Content-Length"], "10");
            assert_eq!(single.body().as_ref(), &payload[0..10]);

            // Open-ended range: bytes=10-
            let open = serve_book_media(&state, path, Some("bytes=10-"));
            assert_eq!(open.status(), StatusCode::PARTIAL_CONTENT, "{path}");
            assert_eq!(open.headers()["Content-Range"], "bytes 10-99/100");
            assert_eq!(open.headers()["Content-Length"], "90");
            assert_eq!(open.body().as_ref(), &payload[10..100]);

            // Suffix range: bytes=-5
            let suffix = serve_book_media(&state, path, Some("bytes=-5"));
            assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT, "{path}");
            assert_eq!(suffix.headers()["Content-Range"], "bytes 95-99/100");
            assert_eq!(suffix.headers()["Content-Length"], "5");
            assert_eq!(suffix.body().as_ref(), &payload[95..100]);

            // Suffix larger than total clamps to full body.
            let big_suffix = serve_book_media(&state, path, Some("bytes=-9999"));
            assert_eq!(big_suffix.status(), StatusCode::PARTIAL_CONTENT, "{path}");
            assert_eq!(big_suffix.headers()["Content-Range"], "bytes 0-99/100");
            assert_eq!(big_suffix.headers()["Content-Length"], "100");
            assert_eq!(big_suffix.body().as_ref(), payload.as_slice());

            // End clamped past total: bytes=5-99999
            let clamped = serve_book_media(&state, path, Some("bytes=5-99999"));
            assert_eq!(clamped.status(), StatusCode::PARTIAL_CONTENT, "{path}");
            assert_eq!(clamped.headers()["Content-Range"], "bytes 5-99/100");
            assert_eq!(clamped.headers()["Content-Length"], "95");
            assert_eq!(clamped.body().as_ref(), &payload[5..100]);

            // Invalid / out-of-bounds ranges return 416 with Content-Range: bytes */{total}.
            for bad in ["bytes=9999-", "bytes=10-5", "bytes=-0", "bytes=abc"] {
                let resp = serve_book_media(&state, path, Some(bad));
                assert_eq!(
                    resp.status(),
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    "{path} {bad}"
                );
                assert_eq!(resp.headers()["Content-Range"], "bytes */100");
                assert_eq!(resp.headers()["Accept-Ranges"], "bytes");
                assert!(resp.body().is_empty());
            }

            // Unknown unit and multi-range fall back to 200 full body per RFC 9110 §14.2.
            for ignored in ["items=0-5", "bytes=0-1, 2-3"] {
                let resp = serve_book_media(&state, path, Some(ignored));
                assert_eq!(resp.status(), StatusCode::OK, "{path} {ignored}");
                assert_eq!(resp.headers()["Accept-Ranges"], "bytes");
                assert_eq!(resp.headers()["Content-Length"], "100");
                assert_eq!(resp.body().as_ref(), payload.as_slice());
            }
        }

        // Empty resource returns 416 with Content-Range: bytes */0 on any byte range.
        let empty_range = serve_book_media(&state, "/book-1/OEBPS/empty.mp3", Some("bytes=0-0"));
        assert_eq!(empty_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(empty_range.headers()["Content-Range"], "bytes */0");
        assert_eq!(empty_range.headers()["Accept-Ranges"], "bytes");

        // RFC 9110 §14.2: HEAD ignores Range (both in-bounds and out-of-bounds) and strips body.
        for hdr in [None, Some("bytes=0-9"), Some("bytes=99999-")] {
            let head = serve_book_media_request(
                &state,
                &tauri::http::Method::HEAD,
                "/book-1/OEBPS/audio.mp3",
                hdr,
            );
            assert_eq!(head.status(), StatusCode::OK, "HEAD {hdr:?}");
            assert_eq!(head.headers()["Accept-Ranges"], "bytes");
            assert_eq!(head.headers()["Content-Length"], "100");
            assert!(head.headers().get("Content-Range").is_none());
            assert!(head.body().is_empty());
        }
    }

    #[test]
    fn serve_book_media_returns_500_on_poisoned_mutexes() {
        let (_tmp, state) =
            media_test_state(&[("OEBPS/a.mp3", b"0123456789", zip::CompressionMethod::Stored)]);

        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = state.open_book.lock().unwrap();
            panic!("poison open_book");
        }));
        let media_resp = serve_book_media(&state, "/book-1/OEBPS/a.mp3", Some("bytes=0-3"));
        assert_eq!(media_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);

        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = state.store.lock().unwrap();
            panic!("poison store");
        }));
        let cover_resp = serve_book_media(&state, "/_cover/book-1", None);
        assert_eq!(cover_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn serve_book_media_handles_50_concurrent_spawn_blocking_requests() {
        let total = 2 * 1024 * 1024;
        let payload: Vec<u8> = (0..total).map(|i| (i % 251) as u8).collect();
        let (_tmp, state) =
            media_test_state(&[("OEBPS/track.mp3", &payload, zip::CompressionMethod::Stored)]);
        let state = std::sync::Arc::new(state);
        let payload = std::sync::Arc::new(payload);

        tauri::async_runtime::block_on(async {
            let mut handles = Vec::with_capacity(50);
            for i in 0..50usize {
                let state = state.clone();
                let payload = payload.clone();
                let start = (i * 40_000) % (total - 1024);
                let end = start + 1023;
                handles.push(tauri::async_runtime::spawn_blocking(move || {
                    let header = format!("bytes={start}-{end}");
                    let resp = serve_book_media(&state, "/book-1/OEBPS/track.mp3", Some(&header));
                    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
                    assert_eq!(
                        resp.headers()["Content-Range"],
                        format!("bytes {start}-{end}/{total}")
                    );
                    assert_eq!(resp.headers()["Content-Length"], "1024");
                    assert_eq!(resp.body().as_ref(), &payload[start..=end]);
                }));
            }
            for h in handles {
                h.await.unwrap();
            }
        });
    }
}
