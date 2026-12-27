//! D2, item 132: library backup and restore using SQLite's online backup API and
//! APFS copy-on-write directory cloning (`std::fs::copy`).
//!
//! Backups are self-contained folders holding `linen.db` (snapshotted live with WAL
//! rows included), `backup.json`, and copies of `Books/`, `Covers/`, `Extensions/`
//! (excluding `.staging` and `.installing-*`), and `Dictionaries/` (excluding `.tmp*`).
//! Keychain API keys are never included (item 132).

use crate::import::sha256_file;
use crate::store::now_ms;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

pub const MANIFEST_FILE: &str = "backup.json";
pub const DB_FILE: &str = "linen.db";
pub const MANIFEST_VERSION: u32 = 1;
pub const BACKUP_DIR_PREFIX: &str = "Linen-Backup-";

const LIBRARY_DIRS: &[&str] = &["Books", "Covers", "Extensions", "Dictionaries"];

type Result<T> = std::result::Result<T, BackupError>;

#[derive(Debug, thiserror::Error)]
pub enum BackupError {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("backup manifest: {0}")]
    Manifest(#[from] serde_json::Error),
    #[error("backup destination cannot be inside or equal to the library folder")]
    DestinationInsideLibrary,
    #[error("backup folder cannot contain the library folder")]
    BackupContainsLibrary,
    #[error("backup destination already exists: {0}")]
    DestinationExists(PathBuf),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("invalid backup manifest: {0}")]
    InvalidManifest(String),
    #[error("backup database is missing")]
    MissingDatabase,
    #[error("backup checksum mismatch (expected {expected}, got {actual})")]
    ChecksumMismatch { expected: String, actual: String },
    #[error("backup schema version mismatch (manifest {manifest}, database {database})")]
    SchemaMismatch { manifest: u32, database: i64 },
    #[error("backup schema version {found} is newer than this app supports ({max})")]
    SchemaTooNew { found: i64, max: u32 },
    #[error("backup integrity check failed: {0}")]
    IntegrityCheckFailed(String),
    #[error("library state lock poisoned")]
    LockPoisoned,
    #[error("failed to swap restored library: {message}{}", rollback_error.as_deref().map(|r| format!(" (rollback failed: {r})")).unwrap_or_default())]
    SwapFailed {
        message: String,
        rollback_error: Option<String>,
    },
}

/// D2, item 132: metadata stored in `backup.json` beside `linen.db`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupManifest {
    pub version: u32,
    pub created_at: String,
    pub app_version: String,
    pub schema_version: u32,
    pub db_sha256: String,
    pub book_count: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupResult {
    pub path: String,
    pub manifest: BackupManifest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreResult {
    pub restored_from: String,
    pub before_restore_path: String,
    pub manifest: BackupManifest,
}

/// Metadata collected while holding the live SQLite connection lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DbSnapshot {
    pub schema_version: u32,
    pub book_count: u64,
}

/// Verified copy of a backup staged next to `library_root`, ready for atomic swap.
/// Cleans up `staging_dir` on drop if `swap_staged_restore` does not commit it.
pub struct StagedRestore {
    pub backup_dir: PathBuf,
    pub staging_dir: PathBuf,
    pub before_restore_dir: PathBuf,
    pub manifest: BackupManifest,
    committed: bool,
}

impl Drop for StagedRestore {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_dir_all(&self.staging_dir);
        }
    }
}

/// D2, item 132: snapshot `conn` using SQLite's online backup API (capturing live WAL
/// frames) and record schema version and active book count. Callers should hold the
/// store mutex only for this call, never during directory cloning.
pub fn snapshot_database(conn: &Connection, dest_db: &Path) -> Result<DbSnapshot> {
    conn.backup(rusqlite::MAIN_DB, dest_db, rusqlite::backup::NO_PROGRESS)?;
    let schema_version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let schema_version = u32::try_from(schema_version).map_err(|_| {
        BackupError::InvalidManifest(format!("negative schema_version: {schema_version}"))
    })?;
    let book_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM books WHERE removed_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    Ok(DbSnapshot {
        schema_version,
        book_count: u64::try_from(book_count).unwrap_or(0),
    })
}

/// D2, item 132: create a timestamped `Linen-Backup-YYYY-MM-DD-HHMMSS` subfolder inside
/// `dest_parent_dir` (adding `-1`, `-2`, … on collision). `snapshot_fn` is called once
/// with the path to `.partial-.../linen.db` so callers can release `store.lock()` before
/// directory cloning begins.
pub fn create_backup_into_dir<F>(
    library_root: &Path,
    dest_parent_dir: &Path,
    reason: &str,
    snapshot_fn: F,
) -> Result<BackupResult>
where
    F: FnOnce(&Path) -> Result<DbSnapshot>,
{
    let (lib_canon, dest_parent_canon) = ensure_outside_library(library_root, dest_parent_dir)?;
    std::fs::create_dir_all(&dest_parent_canon)?;
    let ts_ms = now_ms();
    let base = format!("{BACKUP_DIR_PREFIX}{}", folder_stamp_utc(ts_ms));
    let (partial_dir, done_dir) = create_unique_partial_dir(&dest_parent_canon, &base)?;
    let result = populate_backup(&lib_canon, &partial_dir, reason, ts_ms, snapshot_fn).and_then(
        |manifest| {
            let final_dir =
                rename_to_unique_dir(&partial_dir, &dest_parent_canon, &base, &done_dir)?;
            Ok(BackupResult {
                path: final_dir.to_string_lossy().into_owned(),
                manifest,
            })
        },
    );
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&partial_dir);
    }
    result
}

/// D2, item 132: write a backup directly to `target_dir` (used for automatic
/// `"pre-migration"` backups and direct unit tests).
pub fn create_backup_at(
    conn: &Connection,
    library_root: &Path,
    target_dir: &Path,
    reason: &str,
) -> Result<BackupResult> {
    let (lib_canon, target_canon) = ensure_outside_library(library_root, target_dir)?;
    if target_canon.exists() {
        return Err(BackupError::DestinationExists(target_canon));
    }
    let parent = target_canon
        .parent()
        .ok_or_else(|| BackupError::InvalidPath("backup target has no parent directory".into()))?;
    let name = target_canon
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| BackupError::InvalidPath("backup target has no valid file name".into()))?;
    std::fs::create_dir_all(parent)?;
    let partial_dir = parent.join(format!(".partial-{name}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&partial_dir)?;
    let ts_ms = now_ms();
    let result = populate_backup(&lib_canon, &partial_dir, reason, ts_ms, |dest_db| {
        snapshot_database(conn, dest_db)
    })
    .and_then(|manifest| {
        if target_canon.exists() {
            return Err(BackupError::DestinationExists(target_canon.clone()));
        }
        std::fs::rename(&partial_dir, &target_canon)?;
        Ok(BackupResult {
            path: target_canon.to_string_lossy().into_owned(),
            manifest,
        })
    });
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&partial_dir);
    }
    result
}

/// D2, item 132: verify a backup folder before touching the live library.
pub fn verify_backup(backup_dir: &Path, max_schema_version: u32) -> Result<BackupManifest> {
    if !backup_dir.is_dir() {
        return Err(BackupError::InvalidPath(format!(
            "backup folder does not exist: {}",
            backup_dir.display()
        )));
    }
    let manifest_path = backup_dir.join(MANIFEST_FILE);
    ensure_regular_file(&manifest_path, "backup manifest is missing or not a file")?;
    let raw = std::fs::read_to_string(&manifest_path)?;
    let manifest: BackupManifest = serde_json::from_str(&raw)?;
    if manifest.version != MANIFEST_VERSION {
        return Err(BackupError::InvalidManifest(format!(
            "unsupported manifest version {}",
            manifest.version
        )));
    }

    let db_path = backup_dir.join(DB_FILE);
    let db_meta = std::fs::symlink_metadata(&db_path).map_err(|_| BackupError::MissingDatabase)?;
    if !db_meta.file_type().is_file() {
        return Err(BackupError::MissingDatabase);
    }
    if std::fs::symlink_metadata(backup_dir.join(format!("{DB_FILE}-wal"))).is_ok() {
        return Err(BackupError::InvalidManifest(
            "backup contains an unexpected WAL file".into(),
        ));
    }
    let actual_sha = sha256_file(&db_path)?;
    if actual_sha != manifest.db_sha256 {
        return Err(BackupError::ChecksumMismatch {
            expected: manifest.db_sha256,
            actual: actual_sha,
        });
    }

    let conn = Connection::open_with_flags(
        sqlite_readonly_immutable_uri(&db_path)?,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?;
    let db_version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if db_version != i64::from(manifest.schema_version) {
        return Err(BackupError::SchemaMismatch {
            manifest: manifest.schema_version,
            database: db_version,
        });
    }
    if db_version > i64::from(max_schema_version) {
        return Err(BackupError::SchemaTooNew {
            found: db_version,
            max: max_schema_version,
        });
    }

    let mut stmt = conn.prepare("PRAGMA integrity_check")?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if rows.len() != 1 || rows[0] != "ok" {
        return Err(BackupError::IntegrityCheckFailed(rows.join("; ")));
    }
    Ok(manifest)
}

/// D2, item 132: verify `backup_dir` and copy it into a sibling staging folder next to
/// `library_root` without mutating either `backup_dir` or `library_root`.
pub fn stage_restore(
    backup_dir: &Path,
    library_root: &Path,
    max_schema_version: u32,
) -> Result<StagedRestore> {
    let (lib_canon, backup_canon) = ensure_outside_library(library_root, backup_dir)?;
    if lib_canon.starts_with(&backup_canon) {
        return Err(BackupError::BackupContainsLibrary);
    }
    let manifest = verify_backup(&backup_canon, max_schema_version)?;

    let parent = lib_canon
        .parent()
        .ok_or_else(|| BackupError::InvalidPath("library folder has no parent directory".into()))?;
    let dir_name = lib_canon
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| BackupError::InvalidPath("library folder has no valid file name".into()))?;
    let stamp = folder_stamp_utc(now_ms());
    let staging_base = format!(".linen-restore-staging-{stamp}");
    let staging_dir = create_unique_dir(parent, &staging_base)?;
    let before_base = format!("{dir_name}.before-restore-{stamp}");
    let before_restore_dir = unique_path(parent, &before_base);

    let staged = StagedRestore {
        backup_dir: backup_canon.clone(),
        staging_dir,
        before_restore_dir,
        manifest,
        committed: false,
    };

    let staged_db = staged.staging_dir.join(DB_FILE);
    std::fs::copy(backup_canon.join(DB_FILE), &staged_db)?;
    let staged_sha = sha256_file(&staged_db)?;
    if staged_sha != staged.manifest.db_sha256 {
        return Err(BackupError::ChecksumMismatch {
            expected: staged.manifest.db_sha256.clone(),
            actual: staged_sha,
        });
    }
    copy_library_dirs(&backup_canon, &staged.staging_dir, true)?;
    Ok(staged)
}

/// D2, item 132: move `library_root` aside to `.before-restore-*` and rename `staged`
/// into place, rolling back if the second rename fails.
pub fn swap_staged_restore(
    library_root: &Path,
    mut staged: StagedRestore,
) -> Result<RestoreResult> {
    let parent = library_root
        .parent()
        .ok_or_else(|| BackupError::InvalidPath("library folder has no parent directory".into()))?;
    let dir_name = library_root
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| BackupError::InvalidPath("library folder has no valid file name".into()))?;
    let before_restore_dir = if staged.before_restore_dir.exists() {
        let stamp = folder_stamp_utc(now_ms());
        unique_path(parent, &format!("{dir_name}.before-restore-{stamp}"))
    } else {
        staged.before_restore_dir.clone()
    };

    let had_original = library_root.exists();
    if had_original {
        std::fs::rename(library_root, &before_restore_dir)?;
    }
    if let Err(err) = std::fs::rename(&staged.staging_dir, library_root) {
        let rollback_error = if had_original {
            std::fs::rename(&before_restore_dir, library_root)
                .err()
                .map(|e| e.to_string())
        } else {
            None
        };
        return Err(BackupError::SwapFailed {
            message: err.to_string(),
            rollback_error,
        });
    }

    staged.committed = true;
    Ok(RestoreResult {
        restored_from: staged.backup_dir.to_string_lossy().into_owned(),
        before_restore_path: before_restore_dir.to_string_lossy().into_owned(),
        manifest: staged.manifest.clone(),
    })
}

/// D2, item 132: verify `backup_dir`, stage a fresh copy beside `library_root`, move
/// `library_root` to `.before-restore-*`, and atomically swap the staged copy in.
pub fn restore_backup(
    backup_dir: &Path,
    library_root: &Path,
    max_schema_version: u32,
) -> Result<RestoreResult> {
    let staged = stage_restore(backup_dir, library_root, max_schema_version)?;
    swap_staged_restore(library_root, staged)
}

fn populate_backup<F>(
    library_root: &Path,
    partial_dir: &Path,
    reason: &str,
    ts_ms: i64,
    snapshot_fn: F,
) -> Result<BackupManifest>
where
    F: FnOnce(&Path) -> Result<DbSnapshot>,
{
    let db_path = partial_dir.join(DB_FILE);
    let snapshot = snapshot_fn(&db_path)?;
    copy_library_dirs(library_root, partial_dir, false)?;
    let db_sha256 = sha256_file(&db_path)?;
    let manifest = BackupManifest {
        version: MANIFEST_VERSION,
        created_at: iso_utc(ts_ms),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        schema_version: snapshot.schema_version,
        db_sha256,
        book_count: snapshot.book_count,
        reason: reason.to_owned(),
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
    std::fs::write(partial_dir.join(MANIFEST_FILE), manifest_bytes)?;
    Ok(manifest)
}

fn copy_library_dirs(src_root: &Path, dst_root: &Path, create_empty: bool) -> Result<()> {
    for dir_name in LIBRARY_DIRS {
        let src = src_root.join(dir_name);
        let dst = dst_root.join(dir_name);
        let Ok(meta) = std::fs::symlink_metadata(&src) else {
            if create_empty {
                std::fs::create_dir_all(&dst)?;
            }
            continue;
        };
        if !meta.file_type().is_dir() {
            if create_empty {
                std::fs::create_dir_all(&dst)?;
            }
            continue;
        }
        std::fs::create_dir_all(&dst)?;
        copy_tree_filtered(&src, &dst, dir_name, true)?;
    }
    Ok(())
}

fn copy_tree_filtered(src: &Path, dst: &Path, top_dir: &str, is_top: bool) -> Result<()> {
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let name_lossy = name.to_string_lossy();
        if should_skip_entry(top_dir, &name_lossy, is_top) {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        if ft.is_dir() {
            std::fs::create_dir_all(&dst_path)?;
            copy_tree_filtered(&src_path, &dst_path, top_dir, false)?;
        } else if ft.is_file() {
            // APFS: `std::fs::copy` clones (`fclonefileat`), taking no extra space until modified.
            std::fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

fn should_skip_entry(top_dir: &str, name: &str, is_top: bool) -> bool {
    match top_dir {
        "Extensions" => is_top && (name == ".staging" || name.starts_with(".installing-")),
        "Dictionaries" => name.starts_with(".tmp"),
        _ => false,
    }
}

fn sqlite_readonly_immutable_uri(path: &Path) -> Result<String> {
    use std::fmt::Write as _;
    let raw = path
        .to_str()
        .ok_or_else(|| BackupError::InvalidPath(path.display().to_string()))?;
    // Percent-encode special and non-ASCII bytes so spaces, `#`, `?`, `%`, and Unicode
    // folder names stay valid in SQLite URIs. `immutable=1` stops SQLite from creating
    // `-wal`/`-shm` sidecars inside the backup folder (since `conn.backup` preserves
    // `journal_mode=WAL` in the DB header) and allows verifying backups on read-only volumes.
    let mut uri = String::from("file:");
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~') {
            uri.push(b as char);
        } else {
            let _ = write!(&mut uri, "%{b:02X}");
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    Ok(uri)
}

fn ensure_regular_file(path: &Path, message: &str) -> Result<()> {
    let meta = std::fs::symlink_metadata(path)
        .map_err(|_| BackupError::InvalidManifest(message.to_owned()))?;
    if !meta.file_type().is_file() {
        return Err(BackupError::InvalidManifest(message.to_owned()));
    }
    Ok(())
}

fn ensure_outside_library(library_root: &Path, candidate: &Path) -> Result<(PathBuf, PathBuf)> {
    let lib_canon = resolve_with_existing_ancestor(library_root)?;
    let cand_canon = resolve_with_existing_ancestor(candidate)?;
    if cand_canon.starts_with(&lib_canon) {
        return Err(BackupError::DestinationInsideLibrary);
    }
    Ok((lib_canon, cand_canon))
}

fn resolve_with_existing_ancestor(path: &Path) -> Result<PathBuf> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut existing = abs.as_path();
    let mut tail = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(BackupError::InvalidPath(abs.display().to_string()));
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return Err(BackupError::InvalidPath(abs.display().to_string()));
        };
        existing = parent;
    }
    let mut resolved = std::fs::canonicalize(existing)?;
    for part in tail.into_iter().rev() {
        let comp_path = Path::new(&part);
        for comp in comp_path.components() {
            match comp {
                Component::Normal(s) => resolved.push(s),
                Component::CurDir => {}
                _ => {
                    return Err(BackupError::InvalidPath(abs.display().to_string()));
                }
            }
        }
    }
    Ok(resolved)
}

fn unique_path(parent: &Path, base: &str) -> PathBuf {
    let mut suffix = 0_u64;
    loop {
        let name = if suffix == 0 {
            base.to_owned()
        } else {
            format!("{base}-{suffix}")
        };
        let path = parent.join(name);
        if !path.exists() {
            return path;
        }
        suffix += 1;
    }
}

fn create_unique_dir(parent: &Path, base: &str) -> Result<PathBuf> {
    let mut suffix = 0_u64;
    loop {
        let name = if suffix == 0 {
            base.to_owned()
        } else {
            format!("{base}-{suffix}")
        };
        let path = parent.join(name);
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => suffix += 1,
            Err(e) => return Err(e.into()),
        }
    }
}

fn create_unique_partial_dir(parent: &Path, base: &str) -> Result<(PathBuf, PathBuf)> {
    let mut suffix = 0_u64;
    loop {
        let name = if suffix == 0 {
            base.to_owned()
        } else {
            format!("{base}-{suffix}")
        };
        let done = parent.join(&name);
        if done.exists() {
            suffix += 1;
            continue;
        }
        let partial = parent.join(format!(".partial-{name}-{}", uuid::Uuid::new_v4().simple()));
        match std::fs::create_dir(&partial) {
            Ok(()) => return Ok((partial, done)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => suffix += 1,
            Err(e) => return Err(e.into()),
        }
    }
}

fn rename_to_unique_dir(
    partial_dir: &Path,
    parent: &Path,
    base: &str,
    preferred: &Path,
) -> Result<PathBuf> {
    let target = if !preferred.exists() {
        preferred.to_path_buf()
    } else {
        unique_path(parent, base)
    };
    std::fs::rename(partial_dir, &target)?;
    Ok(target)
}

fn civil_utc(ms: i64) -> (i64, i64, i64, i64, i64, i64, i64) {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (
        year,
        month,
        day,
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000,
    )
}

fn iso_utc(ms: i64) -> String {
    let (year, month, day, hour, min, sec, millis) = civil_utc(ms);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn folder_stamp_utc(ms: i64) -> String {
    let (year, month, day, hour, min, sec, _) = civil_utc(ms);
    format!("{year:04}-{month:02}-{day:02}-{hour:02}{min:02}{sec:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::Library;
    use crate::store::{Store, SCHEMA_VERSION};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    fn make_library() -> (tempfile::TempDir, PathBuf, Store) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("library");
        std::fs::create_dir_all(&root).unwrap();
        let _lib = Library::new(&root).unwrap();
        let store = Store::open(&root.join(DB_FILE)).unwrap();
        (tmp, root, store)
    }

    fn insert_book(store: &Store, id: &str, title: &str) {
        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES (?1, ?2, ?3, ?4, 'package', 1)",
                rusqlite::params![id, format!("hash-{id}"), format!("{id}.epub"), title],
            )
            .unwrap();
    }

    #[test]
    fn live_wal_writes_survive_backup_and_pass_integrity_check() {
        let (tmp, root, mut store) = make_library();
        let dest = tmp.path().join("backups");
        // Keep WAL frames uncheckpointed in linen.db-wal.
        store
            .conn()
            .pragma_update(None, "wal_autocheckpoint", 0)
            .unwrap();
        insert_book(&store, "b1", "Moby-Dick");
        store
            .save_position("b1", "epubcfi(/6/2)", 0.42, Some("Chapter 1"))
            .unwrap();
        std::fs::write(root.join("Books/b1.epub"), b"PK epub bytes").unwrap();

        let wal_path = root.join("linen.db-wal");
        assert!(
            wal_path.exists() && std::fs::metadata(&wal_path).unwrap().len() > 0,
            "expected live uncheckpointed WAL file before backup"
        );

        let result = create_backup_into_dir(&root, &dest, "manual", |db_path| {
            snapshot_database(store.conn(), db_path)
        })
        .unwrap();
        let backup_path = PathBuf::from(&result.path);
        assert!(backup_path
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with(BACKUP_DIR_PREFIX));
        assert_eq!(result.manifest.version, MANIFEST_VERSION);
        assert_eq!(result.manifest.schema_version, SCHEMA_VERSION);
        assert_eq!(result.manifest.book_count, 1);
        assert_eq!(result.manifest.app_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(result.manifest.reason, "manual");

        // Also ensure backup creation itself left no WAL sidecar before verify_backup runs.
        assert!(
            !backup_path.join(format!("{DB_FILE}-wal")).exists(),
            "create_backup should not leave a WAL sidecar"
        );
        let verified = verify_backup(&backup_path, SCHEMA_VERSION).unwrap();
        assert_eq!(verified, result.manifest);
        assert!(
            !backup_path.join(format!("{DB_FILE}-wal")).exists(),
            "backup should be self-contained without a WAL sidecar"
        );
        assert!(
            !backup_path.join(format!("{DB_FILE}-shm")).exists(),
            "verify_backup should not leave a SHM sidecar"
        );

        let copy = Store::open(&backup_path.join(DB_FILE)).unwrap();
        assert_eq!(copy.books().unwrap()[0].title, "Moby-Dick");
        assert_eq!(copy.position("b1").unwrap().unwrap().0, "epubcfi(/6/2)");
        assert_eq!(
            std::fs::read(backup_path.join("Books/b1.epub")).unwrap(),
            b"PK epub bytes"
        );
    }

    #[test]
    fn destination_inside_library_or_via_symlink_is_rejected() {
        let (tmp, root, store) = make_library();
        let link = tmp.path().join("lib-link");
        std::os::unix::fs::symlink(&root, &link).unwrap();

        for bad in [
            root.clone(),
            root.join("nested"),
            root.join("new/deep"),
            link.clone(),
            link.join("nested"),
            link.join("new/deep"),
        ] {
            let err = create_backup_into_dir(&root, &bad, "manual", |db| {
                snapshot_database(store.conn(), db)
            })
            .unwrap_err();
            assert!(
                matches!(err, BackupError::DestinationInsideLibrary),
                "expected rejection for {}, got {err:?}",
                bad.display()
            );

            let err_at = create_backup_at(store.conn(), &root, &bad, "pre-migration").unwrap_err();
            assert!(
                matches!(err_at, BackupError::DestinationInsideLibrary),
                "expected create_backup_at rejection for {}, got {err_at:?}",
                bad.display()
            );
        }
        // Backup folder with spaces, `#`, `%`, and non-ASCII characters verifies cleanly.
        let tricky = tmp.path().join("bk #1 100% 備份");
        create_backup_at(store.conn(), &root, &tricky, "test").unwrap();
        verify_backup(&tricky, SCHEMA_VERSION).unwrap();
        assert!(!tricky.join(format!("{DB_FILE}-wal")).exists());
        assert!(!tricky.join(format!("{DB_FILE}-shm")).exists());
    }

    #[test]
    fn excludes_temp_dirs_and_skips_symlinks() {
        let (tmp, root, store) = make_library();
        let outside = tmp.path().join("secret.txt");
        std::fs::write(&outside, b"do not copy").unwrap();

        std::fs::write(root.join("Books/a.epub"), b"book").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("Books/escape.epub")).unwrap();
        std::fs::write(root.join("Covers/a.png"), b"cover").unwrap();

        std::fs::create_dir_all(root.join("Extensions/org.example.ok")).unwrap();
        std::fs::write(root.join("Extensions/org.example.ok/main.js"), b"ok").unwrap();
        std::fs::create_dir_all(root.join("Extensions/.staging")).unwrap();
        std::fs::write(root.join("Extensions/.staging/half.linenext"), b"tmp").unwrap();
        std::fs::create_dir_all(root.join("Extensions/.installing-org.example.new")).unwrap();
        std::fs::write(
            root.join("Extensions/.installing-org.example.new/main.js"),
            b"tmp",
        )
        .unwrap();

        std::fs::create_dir_all(root.join("Dictionaries/gen1")).unwrap();
        std::fs::write(root.join("Dictionaries/gen1/dictionary.mdx"), b"mdx").unwrap();
        std::fs::create_dir_all(root.join("Dictionaries/.tmp-import")).unwrap();
        std::fs::write(root.join("Dictionaries/.tmp-import/part"), b"tmp").unwrap();
        std::fs::write(root.join("Dictionaries/gen1/.tmp-index"), b"tmp").unwrap();

        let target = tmp.path().join("out-backup");
        create_backup_at(store.conn(), &root, &target, "test").unwrap();

        assert!(target.join("Books/a.epub").is_file());
        assert!(!target.join("Books/escape.epub").exists());
        assert!(target.join("Covers/a.png").is_file());
        assert!(target.join("Extensions/org.example.ok/main.js").is_file());
        assert!(!target.join("Extensions/.staging").exists());
        assert!(!target
            .join("Extensions/.installing-org.example.new")
            .exists());
        assert!(target.join("Dictionaries/gen1/dictionary.mdx").is_file());
        assert!(!target.join("Dictionaries/.tmp-import").exists());
        assert!(!target.join("Dictionaries/gen1/.tmp-index").exists());
    }

    #[test]
    fn corrupt_db_checksum_is_rejected_on_restore() {
        let (tmp, root, store) = make_library();
        insert_book(&store, "orig", "Original");
        let backup_dir = tmp.path().join("backup");
        create_backup_at(store.conn(), &root, &backup_dir, "test").unwrap();

        let mut bytes = std::fs::read(backup_dir.join(DB_FILE)).unwrap();
        bytes[0] ^= 0xff;
        std::fs::write(backup_dir.join(DB_FILE), bytes).unwrap();

        let err = restore_backup(&backup_dir, &root, SCHEMA_VERSION).unwrap_err();
        assert!(matches!(err, BackupError::ChecksumMismatch { .. }));
    }

    #[test]
    fn newer_schema_version_is_rejected_on_restore() {
        let (tmp, root, store) = make_library();
        let backup_dir = tmp.path().join("backup");
        create_backup_at(store.conn(), &root, &backup_dir, "test").unwrap();

        let err = restore_backup(&backup_dir, &root, SCHEMA_VERSION - 1).unwrap_err();
        assert!(matches!(err, BackupError::SchemaTooNew { .. }));

        // Manifest claiming a different schema version than PRAGMA user_version also fails.
        let mut manifest: BackupManifest =
            serde_json::from_str(&std::fs::read_to_string(backup_dir.join(MANIFEST_FILE)).unwrap())
                .unwrap();
        manifest.schema_version = SCHEMA_VERSION + 1;
        std::fs::write(
            backup_dir.join(MANIFEST_FILE),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
        let err = restore_backup(&backup_dir, &root, SCHEMA_VERSION + 2).unwrap_err();
        assert!(matches!(err, BackupError::SchemaMismatch { .. }));
    }

    #[test]
    fn failed_restore_preserves_original_library_intact() {
        let (tmp, root, store) = make_library();
        insert_book(&store, "orig", "Keep Me");
        std::fs::write(root.join("Books/orig.epub"), b"original book").unwrap();
        let backup_dir = tmp.path().join("backup");
        create_backup_at(store.conn(), &root, &backup_dir, "test").unwrap();

        // Corrupt the backup so verification fails before touching `root`.
        std::fs::write(backup_dir.join(DB_FILE), b"corrupt").unwrap();
        drop(store);
        assert!(restore_backup(&backup_dir, &root, SCHEMA_VERSION).is_err());

        let reopened = Store::open(&root.join(DB_FILE)).unwrap();
        assert_eq!(reopened.books().unwrap()[0].title, "Keep Me");
        assert_eq!(
            std::fs::read(root.join("Books/orig.epub")).unwrap(),
            b"original book"
        );
        let siblings: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !siblings.iter().any(|n| n.contains(".before-restore-")),
            "unexpected before-restore dir after failed verify: {siblings:?}"
        );
        assert!(
            !siblings
                .iter()
                .any(|n| n.starts_with(".linen-restore-staging-")),
            "unexpected staging dir after failed verify: {siblings:?}"
        );
        drop(reopened);

        // Exercise rollback when the second rename fails after moving `library_root` aside.
        let missing_staging = tmp.path().join(".linen-restore-staging-missing");
        let staged = StagedRestore {
            backup_dir,
            staging_dir: missing_staging,
            before_restore_dir: tmp.path().join("library.before-restore-rollback-test"),
            manifest: BackupManifest {
                version: MANIFEST_VERSION,
                created_at: iso_utc(now_ms()),
                app_version: env!("CARGO_PKG_VERSION").to_owned(),
                schema_version: SCHEMA_VERSION,
                db_sha256: String::new(),
                book_count: 1,
                reason: "test".to_owned(),
            },
            committed: false,
        };
        let err = swap_staged_restore(&root, staged).unwrap_err();
        assert!(matches!(
            err,
            BackupError::SwapFailed {
                rollback_error: None,
                ..
            }
        ));
        let rolled_back = Store::open(&root.join(DB_FILE)).unwrap();
        assert_eq!(rolled_back.books().unwrap()[0].title, "Keep Me");
        assert_eq!(
            std::fs::read(root.join("Books/orig.epub")).unwrap(),
            b"original book"
        );
    }

    #[test]
    fn successful_restore_moves_original_and_keeps_backup_intact() {
        let (tmp, root, store) = make_library();
        insert_book(&store, "v1", "First Version");
        std::fs::write(root.join("Books/v1.epub"), b"v1 bytes").unwrap();
        let backup_dir = tmp.path().join("backup");
        create_backup_at(store.conn(), &root, &backup_dir, "test").unwrap();

        insert_book(&store, "v2", "Second Version");
        std::fs::write(root.join("Books/v2.epub"), b"v2 bytes").unwrap();
        drop(store);

        let result = restore_backup(&backup_dir, &root, SCHEMA_VERSION).unwrap();
        let before_path = PathBuf::from(&result.before_restore_path);
        assert!(before_path.is_dir());
        assert!(before_path
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .contains(".before-restore-"));

        // Restored library matches the backup and has no backup.json.
        let restored = Store::open(&root.join(DB_FILE)).unwrap();
        let restored_titles: Vec<String> = restored
            .books()
            .unwrap()
            .into_iter()
            .map(|b| b.title)
            .collect();
        assert_eq!(restored_titles, vec!["First Version"]);
        assert_eq!(
            std::fs::read(root.join("Books/v1.epub")).unwrap(),
            b"v1 bytes"
        );
        assert!(!root.join("Books/v2.epub").exists());
        assert!(!root.join(MANIFEST_FILE).exists());

        // Original library is preserved in `.before-restore-*`.
        let old = Store::open(&before_path.join(DB_FILE)).unwrap();
        let mut old_titles: Vec<String> =
            old.books().unwrap().into_iter().map(|b| b.title).collect();
        old_titles.sort();
        assert_eq!(old_titles, vec!["First Version", "Second Version"]);
        assert_eq!(
            std::fs::read(before_path.join("Books/v2.epub")).unwrap(),
            b"v2 bytes"
        );

        // User's backup folder was not mutated or consumed.
        verify_backup(&backup_dir, SCHEMA_VERSION).unwrap();
        assert_eq!(
            std::fs::read(backup_dir.join("Books/v1.epub")).unwrap(),
            b"v1 bytes"
        );

        // An unexpected WAL sidecar beside linen.db is rejected rather than replayed.
        std::fs::write(backup_dir.join(format!("{DB_FILE}-wal")), b"rogue wal").unwrap();
        let err = verify_backup(&backup_dir, SCHEMA_VERSION).unwrap_err();
        assert!(matches!(err, BackupError::InvalidManifest(_)));
    }

    #[test]
    fn perf_500_books_lock_hold_and_total_time() {
        let (tmp, root, mut store) = make_library();
        let dest = tmp.path().join("backups");
        let payload = vec![b'B'; 4096];
        let tx = store.conn_mut().transaction().unwrap();
        for i in 0..500 {
            let id = format!("book-{i:04}");
            tx.execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES (?1, ?2, ?3, ?4, 'package', ?5)",
                rusqlite::params![
                    id,
                    format!("hash-{i}"),
                    format!("{id}.epub"),
                    format!("Title {i}"),
                    i
                ],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO positions (book_id, cfi, fraction, updated_at)
                 VALUES (?1, 'epubcfi(/6/2)', 0.5, ?2)",
                rusqlite::params![id, i],
            )
            .unwrap();
            std::fs::write(root.join("Books").join(format!("{id}.epub")), &payload).unwrap();
        }
        tx.commit().unwrap();

        let store_mutex = Mutex::new(store);
        let mut lock_hold = Duration::ZERO;
        let total_start = Instant::now();
        let result = create_backup_into_dir(&root, &dest, "manual", |db_path| {
            let lock_start = Instant::now();
            let guard = store_mutex.lock().unwrap();
            let snap = snapshot_database(guard.conn(), db_path);
            drop(guard);
            lock_hold = lock_start.elapsed();
            snap
        })
        .unwrap();
        let total = total_start.elapsed();

        eprintln!(
            "backup perf (500 books): lock_hold={:.2}ms total={:.2}ms",
            lock_hold.as_secs_f64() * 1000.0,
            total.as_secs_f64() * 1000.0
        );
        assert_eq!(result.manifest.book_count, 500);
        assert!(
            lock_hold < Duration::from_millis(250),
            "store.lock() held too long: {lock_hold:?}"
        );
        assert!(
            total < Duration::from_secs(3),
            "total backup took too long: {total:?}"
        );
    }
}
