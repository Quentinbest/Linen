//! SQLite store (plan §3 Persistence, §4 data model, E5).
//!
//! WAL journal, one transaction per write, versioned migrations tracked in
//! `PRAGMA user_version`. Spike F measured progress writes at p95 < 0.1 ms with
//! `synchronous=NORMAL`, and no committed write lost across 200 SIGKILLs.

use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

/// Each entry upgrades the schema from version `index` to `index + 1`.
/// Never edit a shipped migration; add a new one (plan §6.3, §6.6).
pub const MIGRATIONS: &[&str] = &[
    // 1: initial schema (plan §4, first cut)
    r#"
    CREATE TABLE books (
        id TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        package_identifier TEXT,
        file_path TEXT NOT NULL,
        title TEXT NOT NULL,
        title_source TEXT NOT NULL,            -- 'package' | 'heading' | 'filename' (E4)
        authors TEXT NOT NULL DEFAULT '[]',    -- JSON array
        language TEXT,
        page_direction TEXT NOT NULL DEFAULT 'default',
        writing_mode TEXT,
        layout TEXT NOT NULL DEFAULT 'reflowable',
        has_page_list INTEGER NOT NULL DEFAULT 0,
        a11y_metadata TEXT NOT NULL DEFAULT '[]',
        cover_path TEXT,
        generated_cover_tint TEXT,
        added_at INTEGER NOT NULL,
        opened_at INTEGER,
        finished_at INTEGER,
        replaced_at INTEGER
    );
    CREATE UNIQUE INDEX books_content_hash ON books(content_hash);
    CREATE INDEX books_package_identifier ON books(package_identifier);

    CREATE TABLE book_damage (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        item_href TEXT NOT NULL,
        error_kind TEXT NOT NULL,
        PRIMARY KEY (book_id, item_href)
    );

    CREATE TABLE positions (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        cfi TEXT NOT NULL,
        fraction REAL NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE book_settings (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        layout_mode TEXT NOT NULL DEFAULT 'pages',
        navigator_docked TEXT                  -- tab name, or NULL (S13)
    );

    CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        anchored_content_hash TEXT NOT NULL,
        color TEXT NOT NULL,
        cfi_range TEXT NOT NULL,
        quote_exact TEXT NOT NULL,
        quote_prefix TEXT NOT NULL DEFAULT '',
        quote_suffix TEXT NOT NULL DEFAULT '',
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        anchor_status TEXT NOT NULL DEFAULT 'anchored'
    );
    CREATE INDEX annotations_book ON annotations(book_id, deleted_at);

    CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE extensions (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        granted_permissions TEXT NOT NULL DEFAULT '[]',
        installed_at INTEGER NOT NULL,
        crash_log TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE extension_storage (
        ext_id TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value BLOB NOT NULL,
        PRIMARY KEY (ext_id, key)
    );
    "#,
    // 2: the search index's extracted chapter text (F8), valid for one version of the file
    r#"
    CREATE TABLE search_text (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL,
        section INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (book_id, section)
    );
    "#,
    // 3: Remove with Undo (G4, provisional): a removed book stays until the next launch;
    // Continue reading names the chapter (E6).
    r#"
    ALTER TABLE books ADD COLUMN removed_at INTEGER;
    ALTER TABLE positions ADD COLUMN chapter_label TEXT;
    "#,
    // 4: Reading Lens Stage 2b (DX1, DX2, DX11): the reader's own MDX dictionaries, in order.
    // Each row names its active generation, a folder in the library's Dictionaries folder.
    r#"
    CREATE TABLE dictionaries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        title TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        generation TEXT NOT NULL,
        position INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        entries INTEGER NOT NULL,
        resources INTEGER NOT NULL DEFAULT 0,
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    "#,
    // 5: Reading Lens Stage 2d (LK7): the names and hosts of extensions' keys. The keys
    // themselves are in the macOS Keychain, never here.
    r#"
    CREATE TABLE extension_secrets (
        ext_id TEXT NOT NULL,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        saved_at INTEGER NOT NULL,
        PRIMARY KEY (ext_id, name)
    );
    "#,
    // 6: Sync Stage 1b (SY7, SY9, SY29; docs/sync-protocol.md SP11, SP15): the sync
    // journal. Nothing here is written until the reader sets sync up (SY6). Bodies are
    // kept by plain hash (SP4); versions keep their exact JSON, unknown fields and all.
    r#"
    CREATE TABLE sync_libraries (
        library TEXT PRIMARY KEY,           -- SP1: the library's ID
        storage TEXT NOT NULL,              -- the storage it lives in (SY29)
        device TEXT NOT NULL,               -- this device's ID there, from its device store (SP28)
        state TEXT NOT NULL DEFAULT 'on',   -- 'on' | 'off' | 'paused' (SY27, SY29)
        active INTEGER NOT NULL DEFAULT 0,  -- the one library syncing now (item 109)
        clock_ms INTEGER NOT NULL DEFAULT 0,
        clock_n INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX sync_libraries_active ON sync_libraries(active) WHERE active = 1;

    CREATE TABLE sync_versions (
        library TEXT NOT NULL REFERENCES sync_libraries(library),
        key TEXT NOT NULL,
        device TEXT NOT NULL,
        seq INTEGER,                        -- NULL: a local change not yet published (SY7)
        hash TEXT NOT NULL,                 -- SP11
        raw TEXT NOT NULL,                  -- the version as written or received (SY9)
        applied INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX sync_versions_published
        ON sync_versions(library, device, seq, key) WHERE seq IS NOT NULL;
    CREATE UNIQUE INDEX sync_versions_unsent
        ON sync_versions(library, key) WHERE seq IS NULL;
    CREATE INDEX sync_versions_key ON sync_versions(library, key);

    CREATE TABLE sync_bodies (
        hash TEXT PRIMARY KEY,              -- plain SHA-256 of the body (SP4)
        body BLOB NOT NULL
    );

    CREATE TABLE sync_books (
        library TEXT NOT NULL,
        sync_id TEXT NOT NULL,              -- SY8
        book_id TEXT,                       -- the local book, NULL once it is purged
        PRIMARY KEY (library, sync_id)
    );
    CREATE UNIQUE INDEX sync_books_local ON sync_books(library, book_id) WHERE book_id IS NOT NULL;

    CREATE TABLE sync_changes (
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL,                 -- the change's payload hash, for frontiers (SP13)
        PRIMARY KEY (library, device, seq)
    );

    CREATE TABLE sync_seen (
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        seq INTEGER NOT NULL,               -- what this device has applied of it (SP29)
        hash TEXT NOT NULL,
        PRIMARY KEY (library, device)
    );

    CREATE TABLE sync_aside (
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        hash TEXT NOT NULL,                 -- repeats of the same are counted once (SY28)
        reason TEXT NOT NULL,
        size INTEGER NOT NULL,
        raw BLOB NOT NULL,
        first_at INTEGER NOT NULL,
        PRIMARY KEY (library, device, hash)
    );
    "#,
    // 7: SY28: versions found by the body they name, so a body is kept or dropped
    // with one indexed look-up, not a scan of the journal
    // and the devices this one has stopped receiving from
    r#"
    CREATE INDEX sync_versions_body ON sync_versions(json_extract(raw, '$.body.hash'));

    CREATE TABLE sync_stopped (             -- SY28: until the reader's Remove (Stage 3)
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        reason TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (library, device)
    );
    "#,
    // 8: SY26: the undo journal, what other devices changed, and the question
    r#"
    CREATE TABLE sync_undo (
        library TEXT NOT NULL,
        key TEXT NOT NULL,
        device TEXT NOT NULL,               -- the version applied: writer, sequence, hash
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL,
        before BLOB,                        -- the body it replaced; NULL: nothing was shown
        at INTEGER NOT NULL,
        turn INTEGER NOT NULL DEFAULT 0     -- orders entries changed in one millisecond
    );
    CREATE INDEX sync_undo_at ON sync_undo(library, at);

    CREATE TABLE sync_counted (
        library TEXT NOT NULL,
        at INTEGER NOT NULL,
        what TEXT NOT NULL,                 -- 'added' | 'changed' | 'deleted'
        kind TEXT NOT NULL,                 -- 'notes' | 'places' | 'settings' | 'books'
        book TEXT,
        bytes INTEGER NOT NULL,
        approved INTEGER NOT NULL           -- part of a change the reader let through
    );
    CREATE INDEX sync_counted_at ON sync_counted(library, at);

    CREATE TABLE sync_question (
        library TEXT PRIMARY KEY,
        asking INTEGER NOT NULL,
        approved INTEGER NOT NULL,
        asked_at INTEGER,
        device TEXT,                        -- the change that waits (NULL: a pass of pending ones)
        seq INTEGER,
        hash TEXT,
        counts TEXT,
        answered_at INTEGER,
        totals_asked_at INTEGER,
        versions TEXT                       -- the versions counted, which an approval lets through
    );
    "#,
    // 9: SY27: the backup a library was restored from
    r#"
    ALTER TABLE sync_libraries ADD COLUMN restored_from INTEGER; -- its time; sync paused
    "#,
    // 10: SY17: when this device first saw each deletion (Restore's week)
    r#"
    CREATE TABLE sync_deleted (
        library TEXT NOT NULL,
        key TEXT NOT NULL,
        device TEXT NOT NULL,               -- the tombstone: its writer and hash
        hash TEXT NOT NULL,
        seq INTEGER,                        -- NULL: this device's, not yet sent
        first_seen INTEGER NOT NULL,        -- time this device can vouch for
        displaced BLOB,                     -- an unsent body this device's tombstone replaced
        displaced_raw TEXT,                 -- and its version, to order it with the rest
        highlight TEXT,                     -- a note's: the hash of the highlight tombstone
                                            -- this device deleted with it, sent or not
        PRIMARY KEY (library, key, device, hash)
    );
    "#,
    // 11: SP26, SP30: late changes, original states and repeat processing.
    r#"
    CREATE TABLE sync_late (
        library TEXT NOT NULL,              -- SP1: library ID
        device TEXT NOT NULL,               -- SP26: removed or quarantined writer
        key TEXT NOT NULL,                  -- SP11: the late version's record
        seq INTEGER NOT NULL,               -- SP11: the late version's sequence
        hash TEXT NOT NULL,                 -- SP11: the late version's hash
        bytes INTEGER NOT NULL,             -- SP26: body bytes; zero for a deletion
        reason TEXT NOT NULL CHECK(reason IN ('removed', 'quarantined')), -- SP26, SP30
        at INTEGER NOT NULL,                -- local time listed or Keep chosen
        state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held', 'kept')), -- SP12: pending Keep
        kept TEXT,                          -- SP12: replacement hash, awaiting a sequence
        PRIMARY KEY (library, device, seq, key)
    );
    CREATE TABLE sync_late_over (
        library TEXT NOT NULL,              -- SP1: library ID
        device TEXT NOT NULL,               -- SP26: writer whose list overflowed
        dropped INTEGER NOT NULL,           -- SP26: unlisted changes blocking cleanup
        PRIMARY KEY (library, device)
    );
    CREATE TABLE sync_late_seen (
        library TEXT NOT NULL,              -- SP1: library ID
        device TEXT NOT NULL,               -- SP26: late writer
        seq INTEGER NOT NULL,               -- SP11: processed version's sequence
        key TEXT NOT NULL,                  -- SP11: processed version's record
        was INTEGER NOT NULL,              -- SP30: original state, applied or pending
        decided INTEGER NOT NULL DEFAULT 0, -- SP12: reader kept or discarded this version
        PRIMARY KEY (library, device, seq, key) -- survives choices and overflow
    );
    CREATE TABLE sync_late_passes (
        library TEXT NOT NULL,              -- SP1: library ID
        device TEXT NOT NULL,               -- SP26, SP30: stopped writer
        cutoff INTEGER NOT NULL,            -- SP29: effective cutoff of this processing pass
        seq INTEGER NOT NULL,               -- last processed sequence at that cutoff
        PRIMARY KEY (library, device, cutoff) -- repeat calls remain no-ops after recovery
    );
    "#,
    // 12: SP15, SP33, SP34: own change lists fixed atomically with numbering.
    r#"
    CREATE TABLE sync_change_lists (
        library TEXT NOT NULL,              -- SP1: library ID; this device's own chain
        seq INTEGER NOT NULL,               -- SP15: includes changes with no versions
        reserve TEXT NOT NULL,              -- SP33: canonical JSON array
        hold TEXT NOT NULL,                 -- SP34: canonical JSON array
        PRIMARY KEY (library, seq)
    );
    "#,
    // 13: SP17, SP18: authenticated versions retained by a peer's spine.
    r#"
    CREATE TABLE sync_spine_versions (
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        seq INTEGER NOT NULL,
        key_hash BLOB NOT NULL CHECK(length(key_hash) = 16),
        hash TEXT NOT NULL,
        PRIMARY KEY (library, device, key_hash, seq)
    );
    "#,
    // 14: SP32, item 113 (a), #148: per-writer touch and the reader's question.
    r#"
    CREATE TABLE sync_touch (
        library TEXT NOT NULL,
        device TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('in', 'out', 'none')),
        witness TEXT,
        since_ms INTEGER,
        asked_at INTEGER,
        answered_at INTEGER,
        PRIMARY KEY (library, device)
    );
    "#,
    // 15: SP32, #148: the reader lets a no-witness writer through this sequence.
    r#"
    ALTER TABLE sync_touch ADD COLUMN released_through INTEGER;
    ALTER TABLE sync_touch ADD COLUMN asked_through INTEGER;
    ALTER TABLE sync_undo ADD COLUMN keep_until INTEGER;
    "#,
    // 16: PS5: caller-owned sync pass state, per library.
    r#"
    CREATE TABLE sync_pass_state (
        library TEXT NOT NULL,
        name TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (library, name)
    );
    "#,
    // 17: item 129(a) (amends SD6/PS8): drop the 20 dormant sync tables.
    // `sync_versions` references `sync_libraries`, so drop it first (FK-safe).
    r#"
    DROP TABLE IF EXISTS sync_versions;
    DROP TABLE IF EXISTS sync_bodies;
    DROP TABLE IF EXISTS sync_books;
    DROP TABLE IF EXISTS sync_changes;
    DROP TABLE IF EXISTS sync_seen;
    DROP TABLE IF EXISTS sync_aside;
    DROP TABLE IF EXISTS sync_stopped;
    DROP TABLE IF EXISTS sync_undo;
    DROP TABLE IF EXISTS sync_counted;
    DROP TABLE IF EXISTS sync_question;
    DROP TABLE IF EXISTS sync_deleted;
    DROP TABLE IF EXISTS sync_late;
    DROP TABLE IF EXISTS sync_late_over;
    DROP TABLE IF EXISTS sync_late_seen;
    DROP TABLE IF EXISTS sync_late_passes;
    DROP TABLE IF EXISTS sync_change_lists;
    DROP TABLE IF EXISTS sync_spine_versions;
    DROP TABLE IF EXISTS sync_touch;
    DROP TABLE IF EXISTS sync_pass_state;
    DROP TABLE IF EXISTS sync_libraries;
    "#,
    // 18: B3, item 130(a): retain prior edition snapshots for 14 days so replacement
    // can be undone or split into both editions without losing pre-reanchor annotations.
    r#"
    CREATE TABLE book_replacements (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        prior_hash TEXT NOT NULL,
        prior_file_path TEXT NOT NULL,
        prior_cover_path TEXT,
        book_json TEXT NOT NULL,
        position_json TEXT,
        damage_json TEXT NOT NULL,
        annotations_json TEXT NOT NULL,
        replaced_at INTEGER NOT NULL
    );
    "#,
];

/// B3, item 130(a): how long superseded edition files and snapshots are kept.
pub const REPLACEMENT_RETENTION_MS: i64 = 14 * 24 * 60 * 60 * 1000;

/// Latest schema version matching `PRAGMA user_version`.
pub const SCHEMA_VERSION: u32 = MIGRATIONS.len() as u32;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error("database schema version {0} is newer than this app ({1})")]
    TooNew(i64, i64),
    #[error("pre-v17 migration backup failed: {0}")]
    PreMigrationBackup(String),
    #[error("replacement snapshot is invalid: {0}")]
    InvalidSnapshot(String),
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// An annotation as stored (A9): a CFI and a text quote, and the file version it was made on.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AnnotationRow {
    pub id: String,
    pub book_id: String,
    pub anchored_content_hash: String,
    pub color: String,
    pub cfi_range: String,
    pub quote_exact: String,
    pub quote_prefix: String,
    pub quote_suffix: String,
    pub note: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// 'anchored' | 'reanchor' (the file was replaced) | 'unplaced' (A8: Couldn't place)
    pub anchor_status: String,
}

pub struct Store {
    conn: Connection,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct BookRow {
    pub id: String,
    pub content_hash: String,
    pub package_identifier: Option<String>,
    pub file_path: String,
    pub title: String,
    pub title_source: String,
    pub authors: Vec<String>,
    pub language: Option<String>,
    pub page_direction: String,
    pub layout: String,
    pub has_page_list: bool,
    pub cover_path: Option<String>,
    pub generated_cover_tint: Option<String>,
    pub added_at: i64,
    pub opened_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub replaced_at: Option<i64>,
    /// B3, item 130(a): whether a prior edition snapshot is still available to restore.
    pub has_replacement: bool,
    pub damaged_items: i64,
    pub fraction: Option<f64>,
    /// E6: the chapter at the saved position, for Continue reading.
    pub chapter_label: Option<String>,
}

/// B3, item 130(a): full `books` row captured before a replacement modifies it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct BookSnapshot {
    pub id: String,
    pub content_hash: String,
    pub package_identifier: Option<String>,
    pub file_path: String,
    pub title: String,
    pub title_source: String,
    pub authors: String,
    pub language: Option<String>,
    pub page_direction: String,
    pub writing_mode: Option<String>,
    pub layout: String,
    pub has_page_list: i64,
    pub a11y_metadata: String,
    pub cover_path: Option<String>,
    pub generated_cover_tint: Option<String>,
    pub added_at: i64,
    pub opened_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub replaced_at: Option<i64>,
    pub removed_at: Option<i64>,
}

/// B3, item 130(a): `positions` row captured before a replacement.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PositionSnapshot {
    pub cfi: String,
    pub fraction: f64,
    pub updated_at: i64,
    pub chapter_label: Option<String>,
}

/// B3, item 130(a): `book_damage` row captured before a replacement.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct DamageSnapshot {
    pub item_href: String,
    pub error_kind: String,
}

/// B3, item 130(a): full `annotations` row (including `deleted_at`) before re-anchoring.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AnnotationSnapshot {
    pub id: String,
    pub book_id: String,
    pub anchored_content_hash: String,
    pub color: String,
    pub cfi_range: String,
    pub quote_exact: String,
    pub quote_prefix: String,
    pub quote_suffix: String,
    pub note: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub anchor_status: String,
}

/// B3, item 130(a): deserialized `book_replacements` snapshot row.
#[derive(Debug, Clone, PartialEq)]
pub struct ReplacementSnapshot {
    pub book_id: String,
    pub prior_hash: String,
    pub prior_file_path: String,
    pub prior_cover_path: Option<String>,
    pub book: BookSnapshot,
    pub position: Option<PositionSnapshot>,
    pub damage: Vec<DamageSnapshot>,
    pub annotations: Vec<AnnotationSnapshot>,
    pub replaced_at: i64,
}

/// A dictionary the reader added (Reading Lens DX1, DX11).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct DictionaryRow {
    pub id: String,
    pub name: String,
    pub title: String,
    pub source_hash: String,
    pub generation: String,
    pub position: i64,
    pub enabled: bool,
    pub entries: i64,
    pub resources: i64,
    pub added_at: i64,
    pub updated_at: i64,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Schema version that drops the dormant `sync_*` tables (item 129(a)).
const DROP_SYNC_TABLES_VERSION: usize = 17;

/// Item 129(a): if a file-backed pre-v17 database holds rows in `sync_versions`,
/// snapshot the library beside `lib_root` before migration v17 drops the tables.
fn maybe_backup_before_v17(conn: &Connection, db_path: &Path) -> Result<()> {
    let has_sync_versions: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_versions')",
        [],
        |r| r.get(0),
    )?;
    if !has_sync_versions {
        return Ok(());
    }
    let row_count: i64 = conn.query_row("SELECT COUNT(*) FROM sync_versions", [], |r| r.get(0))?;
    if row_count == 0 {
        return Ok(());
    }
    let abs_db = if db_path.is_absolute() {
        db_path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| StoreError::PreMigrationBackup(e.to_string()))?
            .join(db_path)
    };
    let Some(lib_root) = abs_db.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return Err(StoreError::PreMigrationBackup(format!(
            "database {} has no parent library folder",
            db_path.display()
        )));
    };
    let lib_canon = std::fs::canonicalize(lib_root)
        .map_err(|e| StoreError::PreMigrationBackup(e.to_string()))?;
    let Some(parent) = lib_canon.parent() else {
        return Err(StoreError::PreMigrationBackup(format!(
            "library folder {} has no parent directory",
            lib_canon.display()
        )));
    };
    let name = lib_canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("library");
    let stamp = crate::backup::folder_stamp_utc(now_ms());
    let backup_dir =
        crate::backup::unique_path(parent, &format!("{name}.pre-v17-migration-{stamp}"));
    crate::backup::create_backup_at(conn, &lib_canon, &backup_dir, "pre-migration")
        .map_err(|e| StoreError::PreMigrationBackup(e.to_string()))?;
    Ok(())
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        Self::init(Connection::open(path)?, Some(path))
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?, None)
    }

    fn init(conn: Connection, db_path: Option<&Path>) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.busy_timeout(std::time::Duration::from_secs(2))?;
        let mut store = Store { conn };
        store.migrate(db_path)?;
        Ok(store)
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .pragma_query_value(None, "user_version", |r| r.get(0))?)
    }

    fn migrate(&mut self, db_path: Option<&Path>) -> Result<()> {
        let current = self.schema_version()?;
        let latest = i64::from(SCHEMA_VERSION);
        if current > latest {
            return Err(StoreError::TooNew(current, latest));
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
            if i + 1 == DROP_SYNC_TABLES_VERSION {
                if let Some(path) = db_path {
                    maybe_backup_before_v17(&self.conn, path)?;
                }
            }
            let tx = self.conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", (i + 1) as i64)?;
            tx.commit()?;
            if i + 1 == DROP_SYNC_TABLES_VERSION {
                // Reclaim pages freed by dropping the 20 sync tables (item 129(a)).
                if let Err(e) = self.conn.execute_batch("VACUUM;") {
                    log::warn!("post-v17 VACUUM skipped: {e}");
                }
            }
        }
        Ok(())
    }

    /// D2, item 132: fold WAL frames into the main DB file before moving the library away.
    pub fn checkpoint_truncate(&self) -> Result<()> {
        self.conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

    /// D2, item 132: close the live DB file handle before swapping the library directory.
    /// Replaces `self.conn` with an empty in-memory connection so no stale handle writes
    /// to either the old `.before-restore` folder or the newly restored DB before restart.
    pub fn detach_for_restore(&mut self) -> Result<()> {
        let _old = std::mem::replace(&mut self.conn, Connection::open_in_memory()?);
        Ok(())
    }

    /// D2, item 132: reopen the library DB after a failed restore swap rolled back.
    pub fn reopen_at(&mut self, path: &Path) -> Result<()> {
        *self = Self::open(path)?;
        Ok(())
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn book_by_hash(&self, hash: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id FROM books WHERE content_hash = ?1",
                [hash],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Books with this OPF identifier: (id, file_path, title), newest first.
    pub fn books_by_package_identifier(
        &self,
        ident: &str,
    ) -> Result<Vec<(String, String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, file_path, title FROM books WHERE package_identifier = ?1 ORDER BY added_at DESC",
        )?;
        let rows = stmt.query_map([ident], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn books(&self) -> Result<Vec<BookRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT b.id, b.content_hash, b.package_identifier, b.file_path, b.title, b.title_source,
                    b.authors, b.language, b.page_direction, b.layout, b.has_page_list, b.cover_path,
                    b.generated_cover_tint, b.added_at, b.opened_at, b.finished_at, b.replaced_at,
                    EXISTS(SELECT 1 FROM book_replacements r WHERE r.book_id = b.id),
                    (SELECT COUNT(*) FROM book_damage d WHERE d.book_id = b.id), p.fraction,
                    p.chapter_label
             FROM books b LEFT JOIN positions p ON p.book_id = b.id
             WHERE b.removed_at IS NULL
             ORDER BY COALESCE(b.opened_at, b.added_at) DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let authors: String = r.get(6)?;
            Ok(BookRow {
                id: r.get(0)?,
                content_hash: r.get(1)?,
                package_identifier: r.get(2)?,
                file_path: r.get(3)?,
                title: r.get(4)?,
                title_source: r.get(5)?,
                authors: serde_json::from_str(&authors).unwrap_or_default(),
                language: r.get(7)?,
                page_direction: r.get(8)?,
                layout: r.get(9)?,
                has_page_list: r.get::<_, i64>(10)? != 0,
                cover_path: r.get(11)?,
                generated_cover_tint: r.get(12)?,
                added_at: r.get(13)?,
                opened_at: r.get(14)?,
                finished_at: r.get(15)?,
                replaced_at: r.get(16)?,
                has_replacement: r.get::<_, i64>(17)? != 0,
                damaged_items: r.get(18)?,
                fraction: r.get(19)?,
                chapter_label: r.get(20)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn book(&self, book_id: &str) -> Result<Option<BookRow>> {
        Ok(self.books()?.into_iter().find(|b| b.id == book_id))
    }

    /// B3, item 130(a): capture the current state of `book_id` inside an open transaction
    /// before replacing the book and queuing annotations for re-anchoring.
    pub fn snapshot_book_in_tx(
        tx: &rusqlite::Transaction<'_>,
        book_id: &str,
        replaced_at: i64,
    ) -> Result<ReplacementSnapshot> {
        let book = read_book_snapshot(tx, book_id)?;
        let position = read_position_snapshot(tx, book_id)?;
        let damage = {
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
        let annotations = {
            let mut stmt = tx.prepare(
                "SELECT id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                        quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at,
                        anchor_status
                 FROM annotations WHERE book_id = ?1 ORDER BY created_at, id",
            )?;
            let rows = stmt.query_map([book_id], |r| {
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
        };
        Ok(ReplacementSnapshot {
            book_id: book_id.to_string(),
            prior_hash: book.content_hash.clone(),
            prior_file_path: book.file_path.clone(),
            prior_cover_path: book.cover_path.clone(),
            book,
            position,
            damage,
            annotations,
            replaced_at,
        })
    }

    /// B3, item 130(a): save `snapshot`, returning any even-older replacement files it superseded.
    pub fn write_replacement_in_tx(
        tx: &rusqlite::Transaction<'_>,
        snapshot: &ReplacementSnapshot,
    ) -> Result<Option<(String, Option<String>)>> {
        let superseded: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT prior_file_path, prior_cover_path FROM book_replacements WHERE book_id = ?1",
                [&snapshot.book_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let book_json = serde_json::to_string(&snapshot.book)
            .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
        let position_json = snapshot
            .position
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
        let damage_json = serde_json::to_string(&snapshot.damage)
            .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
        let annotations_json = serde_json::to_string(&snapshot.annotations)
            .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
        tx.execute(
            "INSERT OR REPLACE INTO book_replacements (
                 book_id, prior_hash, prior_file_path, prior_cover_path,
                 book_json, position_json, damage_json, annotations_json, replaced_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                snapshot.book_id,
                snapshot.prior_hash,
                snapshot.prior_file_path,
                snapshot.prior_cover_path,
                book_json,
                position_json,
                damage_json,
                annotations_json,
                snapshot.replaced_at
            ],
        )?;
        Ok(superseded)
    }

    pub fn replacement_snapshot(&self, book_id: &str) -> Result<Option<ReplacementSnapshot>> {
        read_replacement_snapshot(&self.conn, book_id)
    }

    /// B3, item 130(a): restore a book row, position, damage and pre-reanchor annotations
    /// from `snapshot` inside `tx`, keeping `removed_at = NULL` so the restored book stays visible.
    pub fn restore_snapshot_in_tx(
        tx: &rusqlite::Transaction<'_>,
        snapshot: &ReplacementSnapshot,
    ) -> Result<()> {
        let b = &snapshot.book;
        if b.id != snapshot.book_id {
            return Err(StoreError::InvalidSnapshot(format!(
                "book id mismatch: row has {}, snapshot has {}",
                snapshot.book_id, b.id
            )));
        }
        if b.content_hash != snapshot.prior_hash {
            return Err(StoreError::InvalidSnapshot(format!(
                "content hash mismatch for {}",
                snapshot.book_id
            )));
        }
        if b.file_path != snapshot.prior_file_path {
            return Err(StoreError::InvalidSnapshot(format!(
                "file path mismatch for {}",
                snapshot.book_id
            )));
        }
        if b.cover_path != snapshot.prior_cover_path {
            return Err(StoreError::InvalidSnapshot(format!(
                "cover path mismatch for {}",
                snapshot.book_id
            )));
        }
        tx.execute(
            "UPDATE books SET content_hash = ?2, package_identifier = ?3, file_path = ?4,
                 title = ?5, title_source = ?6, authors = ?7, language = ?8, page_direction = ?9,
                 writing_mode = ?10, layout = ?11, has_page_list = ?12, a11y_metadata = ?13,
                 cover_path = ?14, generated_cover_tint = ?15, added_at = ?16, opened_at = ?17,
                 finished_at = ?18, replaced_at = ?19, removed_at = NULL
             WHERE id = ?1",
            params![
                snapshot.book_id,
                b.content_hash,
                b.package_identifier,
                b.file_path,
                b.title,
                b.title_source,
                b.authors,
                b.language,
                b.page_direction,
                b.writing_mode,
                b.layout,
                b.has_page_list,
                b.a11y_metadata,
                b.cover_path,
                b.generated_cover_tint,
                b.added_at,
                b.opened_at,
                b.finished_at,
                b.replaced_at,
            ],
        )?;
        tx.execute(
            "DELETE FROM positions WHERE book_id = ?1",
            [&snapshot.book_id],
        )?;
        if let Some(pos) = &snapshot.position {
            tx.execute(
                "INSERT INTO positions (book_id, cfi, fraction, updated_at, chapter_label)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    snapshot.book_id,
                    pos.cfi,
                    pos.fraction,
                    pos.updated_at,
                    pos.chapter_label
                ],
            )?;
        }
        tx.execute(
            "DELETE FROM book_damage WHERE book_id = ?1",
            [&snapshot.book_id],
        )?;
        for d in &snapshot.damage {
            tx.execute(
                "INSERT INTO book_damage (book_id, item_href, error_kind) VALUES (?1, ?2, ?3)",
                params![snapshot.book_id, d.item_href, d.error_kind],
            )?;
        }
        tx.execute(
            "DELETE FROM annotations WHERE book_id = ?1",
            [&snapshot.book_id],
        )?;
        for a in &snapshot.annotations {
            tx.execute(
                "INSERT INTO annotations (
                     id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                     quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at,
                     anchor_status
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    a.id,
                    snapshot.book_id,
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
        tx.execute(
            "DELETE FROM search_text WHERE book_id = ?1 AND content_hash != ?2",
            params![snapshot.book_id, b.content_hash],
        )?;
        tx.execute(
            "DELETE FROM book_replacements WHERE book_id = ?1",
            [&snapshot.book_id],
        )?;
        Ok(())
    }

    /// B3, item 130(a): file names currently referenced by any `books` or `book_replacements` row.
    pub fn referenced_asset_names(
        &self,
    ) -> Result<(
        std::collections::HashSet<std::ffi::OsString>,
        std::collections::HashSet<std::ffi::OsString>,
    )> {
        let mut books = std::collections::HashSet::new();
        let mut covers = std::collections::HashSet::new();
        let push = |set: &mut std::collections::HashSet<std::ffi::OsString>, p: &str| {
            if let Some(name) = Path::new(p).file_name() {
                set.insert(name.to_os_string());
            }
        };
        {
            let mut stmt = self
                .conn
                .prepare("SELECT file_path, cover_path FROM books")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (file, cover) = row?;
                push(&mut books, &file);
                if let Some(c) = cover {
                    push(&mut covers, &c);
                }
            }
        }
        {
            let mut stmt = self
                .conn
                .prepare("SELECT prior_file_path, prior_cover_path FROM book_replacements")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (file, cover) = row?;
                push(&mut books, &file);
                if let Some(c) = cover {
                    push(&mut covers, &c);
                }
            }
        }
        Ok((books, covers))
    }

    pub fn save_position(
        &mut self,
        book_id: &str,
        cfi: &str,
        fraction: f64,
        chapter_label: Option<&str>,
    ) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO positions (book_id, cfi, fraction, updated_at, chapter_label)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(book_id) DO UPDATE SET cfi = excluded.cfi, fraction = excluded.fraction,
             updated_at = excluded.updated_at, chapter_label = excluded.chapter_label",
            params![book_id, cfi, fraction, now_ms(), chapter_label],
        )?;
        tx.execute(
            "UPDATE books SET opened_at = ?2 WHERE id = ?1",
            params![book_id, now_ms()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// G4 (provisional): Remove takes the book out of the library at once; Undo puts it
    /// back. Its file, cover and annotations go at the next launch (`purge_removed`).
    pub fn remove_book(&mut self, book_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE books SET removed_at = ?2 WHERE id = ?1",
            params![book_id, now_ms()],
        )?;
        Ok(())
    }

    pub fn restore_book(&mut self, book_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE books SET removed_at = NULL WHERE id = ?1",
            [book_id],
        )?;
        Ok(())
    }

    /// Delete books removed in an earlier session, with everything that belongs to
    /// them (including any retained replacement files, item 130(a)). Returns candidate
    /// files and covers for the caller to delete from disk when unreferenced.
    pub fn purge_removed(&mut self) -> Result<Vec<(String, Option<String>)>> {
        let tx = self.conn.transaction()?;
        let gone: Vec<(String, String, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT id, file_path, cover_path FROM books WHERE removed_at IS NOT NULL",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut candidates: Vec<(String, Option<String>)> = Vec::new();
        for (id, file, cover) in gone {
            if let Some((prior_file, prior_cover)) = tx
                .query_row(
                    "SELECT prior_file_path, prior_cover_path FROM book_replacements WHERE book_id = ?1",
                    [&id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()?
            {
                candidates.push((prior_file, prior_cover));
            }
            candidates.push((file, cover));
            // Annotations and replacement snapshots cascade on delete.
            tx.execute("DELETE FROM books WHERE id = ?1", [id])?;
        }
        tx.commit()?;
        Ok(candidates)
    }

    /// B3, item 130(a): remove replacement snapshots at or older than `cutoff_ms`,
    /// returning their prior file and cover paths as cleanup candidates.
    pub fn purge_expired_replacements(
        &mut self,
        cutoff_ms: i64,
    ) -> Result<Vec<(String, Option<String>)>> {
        let tx = self.conn.transaction()?;
        let expired: Vec<(String, String, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT book_id, prior_file_path, prior_cover_path
                 FROM book_replacements WHERE replaced_at <= ?1",
            )?;
            let rows = stmt.query_map([cutoff_ms], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        for (book_id, _, _) in &expired {
            tx.execute(
                "DELETE FROM book_replacements WHERE book_id = ?1",
                [book_id],
            )?;
        }
        tx.commit()?;
        Ok(expired.into_iter().map(|(_, f, c)| (f, c)).collect())
    }

    /// A9: the book's live annotations (deleted ones are kept for Undo, not listed).
    pub fn annotations(&self, book_id: &str) -> Result<Vec<AnnotationRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, book_id, anchored_content_hash, color, cfi_range, quote_exact, quote_prefix,
                    quote_suffix, note, created_at, updated_at, anchor_status
             FROM annotations WHERE book_id = ?1 AND deleted_at IS NULL ORDER BY created_at",
        )?;
        let rows = stmt
            .query_map([book_id], |r| {
                Ok(AnnotationRow {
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
                    anchor_status: r.get(11)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Insert or update an annotation; saving a deleted one restores it (Undo, A7).
    pub fn save_annotation(&mut self, a: &AnnotationRow) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range, quote_exact,
                 quote_prefix, quote_suffix, note, created_at, updated_at, deleted_at, anchor_status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12)
             ON CONFLICT(id) DO UPDATE SET book_id = excluded.book_id,
                 created_at = excluded.created_at,
                 anchored_content_hash = excluded.anchored_content_hash,
                 color = excluded.color, cfi_range = excluded.cfi_range,
                 quote_exact = excluded.quote_exact, quote_prefix = excluded.quote_prefix,
                 quote_suffix = excluded.quote_suffix, note = excluded.note,
                 updated_at = excluded.updated_at, deleted_at = NULL,
                 anchor_status = excluded.anchor_status",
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
                a.anchor_status
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// A7: delete at once; the row stays (marked deleted) so Undo can restore it exactly.
    pub fn delete_annotation(&mut self, id: &str) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE annotations SET deleted_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// A7's Undo: restores a deleted annotation.
    pub fn restore_annotation(&mut self, id: &str) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE annotations SET deleted_at = NULL WHERE id = ?1",
            [id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn position(&self, book_id: &str) -> Result<Option<(String, f64)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT cfi, fraction FROM positions WHERE book_id = ?1",
                [book_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_setting(&mut self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

pub(crate) fn read_book_snapshot(conn: &Connection, book_id: &str) -> Result<BookSnapshot> {
    Ok(conn.query_row(
        "SELECT id, content_hash, package_identifier, file_path, title, title_source, authors,
                language, page_direction, writing_mode, layout, has_page_list, a11y_metadata,
                cover_path, generated_cover_tint, added_at, opened_at, finished_at, replaced_at,
                removed_at
         FROM books WHERE id = ?1",
        [book_id],
        |r| {
            Ok(BookSnapshot {
                id: r.get(0)?,
                content_hash: r.get(1)?,
                package_identifier: r.get(2)?,
                file_path: r.get(3)?,
                title: r.get(4)?,
                title_source: r.get(5)?,
                authors: r.get(6)?,
                language: r.get(7)?,
                page_direction: r.get(8)?,
                writing_mode: r.get(9)?,
                layout: r.get(10)?,
                has_page_list: r.get(11)?,
                a11y_metadata: r.get(12)?,
                cover_path: r.get(13)?,
                generated_cover_tint: r.get(14)?,
                added_at: r.get(15)?,
                opened_at: r.get(16)?,
                finished_at: r.get(17)?,
                replaced_at: r.get(18)?,
                removed_at: r.get(19)?,
            })
        },
    )?)
}

pub(crate) fn read_position_snapshot(
    conn: &Connection,
    book_id: &str,
) -> Result<Option<PositionSnapshot>> {
    Ok(conn
        .query_row(
            "SELECT cfi, fraction, updated_at, chapter_label FROM positions WHERE book_id = ?1",
            [book_id],
            |r| {
                Ok(PositionSnapshot {
                    cfi: r.get(0)?,
                    fraction: r.get(1)?,
                    updated_at: r.get(2)?,
                    chapter_label: r.get(3)?,
                })
            },
        )
        .optional()?)
}

fn read_replacement_snapshot(
    conn: &Connection,
    book_id: &str,
) -> Result<Option<ReplacementSnapshot>> {
    struct RawReplacementRow {
        book_id: String,
        prior_hash: String,
        prior_file_path: String,
        prior_cover_path: Option<String>,
        book_json: String,
        position_json: Option<String>,
        damage_json: String,
        annotations_json: String,
        replaced_at: i64,
    }
    let row: Option<RawReplacementRow> = conn
        .query_row(
            "SELECT book_id, prior_hash, prior_file_path, prior_cover_path,
                    book_json, position_json, damage_json, annotations_json, replaced_at
             FROM book_replacements WHERE book_id = ?1",
            [book_id],
            |r| {
                Ok(RawReplacementRow {
                    book_id: r.get(0)?,
                    prior_hash: r.get(1)?,
                    prior_file_path: r.get(2)?,
                    prior_cover_path: r.get(3)?,
                    book_json: r.get(4)?,
                    position_json: r.get(5)?,
                    damage_json: r.get(6)?,
                    annotations_json: r.get(7)?,
                    replaced_at: r.get(8)?,
                })
            },
        )
        .optional()?;
    let Some(raw) = row else {
        return Ok(None);
    };
    let book: BookSnapshot = serde_json::from_str(&raw.book_json)
        .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
    let position: Option<PositionSnapshot> = raw
        .position_json
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
    let damage: Vec<DamageSnapshot> = serde_json::from_str(&raw.damage_json)
        .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
    let annotations: Vec<AnnotationSnapshot> = serde_json::from_str(&raw.annotations_json)
        .map_err(|e| StoreError::InvalidSnapshot(e.to_string()))?;
    Ok(Some(ReplacementSnapshot {
        book_id: raw.book_id,
        prior_hash: raw.prior_hash,
        prior_file_path: raw.prior_file_path,
        prior_cover_path: raw.prior_cover_path,
        book,
        position,
        damage,
        annotations,
        replaced_at: raw.replaced_at,
    }))
}

// ---- Reading Lens dictionaries (DX1, DX2, DX11)
impl Store {
    pub fn dictionaries(&self) -> Result<Vec<DictionaryRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, title, source_hash, generation, position, enabled, entries, resources,
                    added_at, updated_at FROM dictionaries ORDER BY position, added_at",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(DictionaryRow {
                id: r.get(0)?,
                name: r.get(1)?,
                title: r.get(2)?,
                source_hash: r.get(3)?,
                generation: r.get(4)?,
                position: r.get(5)?,
                enabled: r.get::<_, i64>(6)? != 0,
                entries: r.get(7)?,
                resources: r.get(8)?,
                added_at: r.get(9)?,
                updated_at: r.get(10)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// DX1, DX2: a new dictionary, or a new generation of one with the same name.
    /// Returns the row and the generation it replaced, if any.
    pub fn dictionary_activate(
        &mut self,
        name: &str,
        title: &str,
        source_hash: &str,
        generation: &str,
        entries: i64,
        resources: i64,
    ) -> Result<(DictionaryRow, Option<String>)> {
        let tx = self.conn.transaction()?;
        let now = now_ms();
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT id, generation FROM dictionaries WHERE name = ?1",
                [name],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (id, replaced) = match existing {
            Some((id, old)) => {
                tx.execute(
                    "UPDATE dictionaries SET title = ?2, source_hash = ?3, generation = ?4, entries = ?5,
                     resources = ?6, updated_at = ?7 WHERE id = ?1",
                    params![id, title, source_hash, generation, entries, resources, now],
                )?;
                (id, Some(old))
            }
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                let position: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(position) + 1, 0) FROM dictionaries",
                    [],
                    |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT INTO dictionaries (id, name, title, source_hash, generation, position, enabled,
                     entries, resources, added_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?9)",
                    params![id, name, title, source_hash, generation, position, entries, resources, now],
                )?;
                (id, None)
            }
        };
        tx.commit()?;
        let row = self
            .dictionaries()?
            .into_iter()
            .find(|d| d.id == id)
            .expect("the row just written");
        Ok((row, replaced))
    }

    pub fn dictionary_remove(&mut self, id: &str) -> Result<Option<String>> {
        let tx = self.conn.transaction()?;
        let generation: Option<String> = tx
            .query_row(
                "SELECT generation FROM dictionaries WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        tx.execute("DELETE FROM dictionaries WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(generation)
    }

    pub fn dictionary_set_enabled(&mut self, id: &str, enabled: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE dictionaries SET enabled = ?2 WHERE id = ?1",
            params![id, enabled as i64],
        )?;
        Ok(())
    }

    /// DX11: the order the peek tries them in.
    pub fn dictionary_reorder(&mut self, ids: &[String]) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE dictionaries SET position = ?2 WHERE id = ?1",
                params![id, i as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_a_new_database_to_the_latest_version() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.schema_version().unwrap(), MIGRATIONS.len() as i64);
        let tables: Vec<String> = s
            .conn()
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        for t in [
            "annotations",
            "book_damage",
            "book_replacements",
            "book_settings",
            "books",
            "dictionaries",
            "extension_secrets",
            "extension_storage",
            "extensions",
            "positions",
            "search_text",
            "settings",
        ] {
            assert!(tables.contains(&t.to_string()), "{t}");
        }
        assert!(
            !tables.iter().any(|t| t.starts_with("sync_")),
            "unexpected sync table(s): {tables:?}"
        );
    }

    #[test]
    fn v16_with_sync_versions_backs_up_before_dropping_tables() {
        let tmp = tempfile::tempdir().unwrap();
        let lib_dir = tmp.path().join("library");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let db_path = lib_dir.join("linen.db");
        let v16_sql = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schema-v16.sql"),
        )
        .unwrap();
        {
            let c = Connection::open(&db_path).unwrap();
            c.execute_batch(&v16_sql).unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        assert_eq!(store.schema_version().unwrap(), i64::from(SCHEMA_VERSION));

        let sync_objs: Vec<String> = store
            .conn()
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type IN ('table', 'index', 'view', 'trigger') AND name LIKE 'sync_%'",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert!(sync_objs.is_empty(), "leftover sync objects: {sync_objs:?}");
        let integrity: String = store
            .conn()
            .pragma_query_value(None, "integrity_check", |r| r.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
        assert_eq!(store.books().unwrap().len(), 2);

        let backups: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("library.pre-v17-migration-"))
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected one pre-v17 backup: {backups:?}");
        let manifest = crate::backup::verify_backup(&backups[0], SCHEMA_VERSION).unwrap();
        assert_eq!(manifest.reason, "pre-migration");
        assert_eq!(manifest.schema_version, 16);

        let backup_conn = Connection::open(backups[0].join("linen.db")).unwrap();
        let saved_rows: i64 = backup_conn
            .query_row("SELECT COUNT(*) FROM sync_versions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(saved_rows, 1);
    }

    #[test]
    fn v16_with_empty_sync_versions_skips_backup_and_drops_tables() {
        let tmp = tempfile::tempdir().unwrap();
        let lib_dir = tmp.path().join("library");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let db_path = lib_dir.join("linen.db");
        let v16_sql = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schema-v16.sql"),
        )
        .unwrap();
        {
            let c = Connection::open(&db_path).unwrap();
            c.execute_batch(&v16_sql).unwrap();
            c.execute("DELETE FROM sync_versions", []).unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        assert_eq!(store.schema_version().unwrap(), i64::from(SCHEMA_VERSION));
        let sync_tables: i64 = store
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name LIKE 'sync_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sync_tables, 0);
        let backups: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("library.pre-v17-migration-"))
            })
            .collect();
        assert!(backups.is_empty(), "unexpected backup(s): {backups:?}");
    }

    #[test]
    fn reopening_does_not_rerun_migrations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("linen.db");
        {
            let mut s = Store::open(&path).unwrap();
            s.set_setting("theme", "sepia").unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.setting("theme").unwrap().as_deref(), Some("sepia"));
        let mode: String = s
            .conn()
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
    }

    #[test]
    fn refuses_a_database_from_a_newer_app() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("linen.db");
        {
            let c = Connection::open(&path).unwrap();
            c.pragma_update(None, "user_version", 999).unwrap();
        }
        assert!(matches!(
            Store::open(&path),
            Err(StoreError::TooNew(999, _))
        ));
    }

    #[test]
    fn restore_snapshot_rejects_mismatched_identity_fields() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES ('b1', 'h2', '/lib/v2.epub', 'Book', 'package', 2)",
                [],
            )
            .unwrap();
        let valid = ReplacementSnapshot {
            book_id: "b1".into(),
            prior_hash: "h1".into(),
            prior_file_path: "/lib/v1.epub".into(),
            prior_cover_path: Some("/lib/v1.png".into()),
            book: BookSnapshot {
                id: "b1".into(),
                content_hash: "h1".into(),
                package_identifier: None,
                file_path: "/lib/v1.epub".into(),
                title: "Book".into(),
                title_source: "package".into(),
                authors: "[]".into(),
                language: None,
                page_direction: "default".into(),
                writing_mode: None,
                layout: "reflowable".into(),
                has_page_list: 0,
                a11y_metadata: "[]".into(),
                cover_path: Some("/lib/v1.png".into()),
                generated_cover_tint: None,
                added_at: 1,
                opened_at: None,
                finished_at: None,
                replaced_at: None,
                removed_at: None,
            },
            position: None,
            damage: vec![],
            annotations: vec![],
            replaced_at: 10,
        };
        {
            let tx = store.conn_mut().transaction().unwrap();
            Store::write_replacement_in_tx(&tx, &valid).unwrap();
            tx.commit().unwrap();
        }
        let mut bad_id = valid.clone();
        bad_id.book.id = "other".into();
        let mut bad_hash = valid.clone();
        bad_hash.book.content_hash = "tampered".into();
        let mut bad_file = valid.clone();
        bad_file.book.file_path = "/lib/other.epub".into();
        let mut bad_cover = valid.clone();
        bad_cover.book.cover_path = Some("/lib/other.png".into());

        for (label, snap) in [
            ("id", bad_id),
            ("hash", bad_hash),
            ("file", bad_file),
            ("cover", bad_cover),
        ] {
            let tx = store.conn_mut().transaction().unwrap();
            assert!(
                matches!(
                    Store::restore_snapshot_in_tx(&tx, &snap),
                    Err(StoreError::InvalidSnapshot(_))
                ),
                "expected InvalidSnapshot for mismatched {label}"
            );
            drop(tx);
            assert_eq!(store.book("b1").unwrap().unwrap().content_hash, "h2");
            assert!(store.replacement_snapshot("b1").unwrap().is_some());
        }
    }
}

#[cfg(test)]
mod removal_tests {
    use super::*;

    fn book(store: &Store, id: &str) {
        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES (?1, ?1, ?1, ?1, 'package', 0)",
                [id],
            )
            .unwrap();
    }

    #[test]
    fn remove_hides_the_book_restore_brings_it_back_and_purge_deletes_everything() {
        let mut store = Store::open_in_memory().unwrap();
        book(&store, "b1");
        book(&store, "b2");
        store
            .save_position("b1", "epubcfi(/6/2!/4)", 0.5, Some("One"))
            .unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO annotations (id, book_id, anchored_content_hash, color, cfi_range, quote_exact, created_at, updated_at)
                 VALUES ('a1', 'b1', 'b1', 'yellow', 'x', 'q', 0, 0)",
                [],
            )
            .unwrap();
        store.remove_book("b1").unwrap();
        assert_eq!(
            store
                .books()
                .unwrap()
                .iter()
                .map(|b| b.id.as_str())
                .collect::<Vec<_>>(),
            ["b2"]
        );
        store.restore_book("b1").unwrap();
        let listed = store.books().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(
            listed
                .iter()
                .find(|b| b.id == "b1")
                .unwrap()
                .chapter_label
                .as_deref(),
            Some("One")
        );
        store.remove_book("b1").unwrap();
        let gone = store.purge_removed().unwrap();
        assert_eq!(gone, vec![("b1".to_string(), None)]);
        let count = |sql: &str| {
            store
                .conn()
                .query_row(sql, [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count("SELECT COUNT(*) FROM books"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM annotations"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM positions"), 0);
    }
}

#[cfg(test)]
mod annotation_tests {
    use super::*;

    fn row(id: &str) -> AnnotationRow {
        AnnotationRow {
            id: id.into(),
            book_id: "b1".into(),
            anchored_content_hash: "h1".into(),
            color: "yellow".into(),
            cfi_range: "epubcfi(/6/4!/4/2,/1:0,/1:5)".into(),
            quote_exact: "Call me".into(),
            quote_prefix: String::new(),
            quote_suffix: " Ishmael".into(),
            note: None,
            created_at: 1,
            updated_at: 1,
            anchor_status: "anchored".into(),
        }
    }

    #[test]
    fn save_delete_and_undo_restore_the_exact_annotation() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("linen.db")).unwrap();
        store
            .conn()
            .execute(
                "INSERT INTO books (id, content_hash, file_path, title, title_source, added_at)
                 VALUES ('b1', 'h1', '/b1.epub', 'B', 'package', 0)",
                [],
            )
            .unwrap();
        let mut a = row("a1");
        store.save_annotation(&a).unwrap();
        a.note = Some("a note".into());
        a.color = "green".into();
        a.updated_at = 2;
        store.save_annotation(&a).unwrap();
        assert_eq!(store.annotations("b1").unwrap(), vec![a.clone()]);
        store.delete_annotation("a1").unwrap();
        assert!(store.annotations("b1").unwrap().is_empty());
        store.restore_annotation("a1").unwrap();
        assert_eq!(store.annotations("b1").unwrap(), vec![a]);
    }
}
