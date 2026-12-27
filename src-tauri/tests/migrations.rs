//! Migration test (plan §6.3): every shipped schema version's fixture migrates to
//! the current version with no data loss, checked row by row.

use linen_lib::backup::verify_backup;
use linen_lib::store::{Store, MIGRATIONS, SCHEMA_VERSION};
use rusqlite::Connection;
use std::path::PathBuf;

const ACTIVE_TABLES: &[&str] = &[
    "books",
    "book_damage",
    "book_replacements",
    "positions",
    "book_settings",
    "annotations",
    "settings",
    "extensions",
    "extension_storage",
    "search_text",
    "dictionaries",
    "extension_secrets",
];

fn table_names(conn: &Connection) -> Vec<String> {
    conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .unwrap()
    .query_map([], |r| r.get(0))
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

fn dump(conn: &Connection, table: &str) -> Vec<Vec<String>> {
    let mut stmt = conn
        .prepare(&format!("SELECT * FROM {table} ORDER BY 1, 2"))
        .unwrap();
    let cols = stmt.column_count();
    stmt.query_map([], |r| {
        Ok((0..cols)
            .map(|i| format!("{:?}", r.get_ref(i).unwrap()))
            .collect::<Vec<_>>())
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

fn columns(conn: &Connection) -> Vec<(String, Vec<String>)> {
    table_names(conn)
        .into_iter()
        .map(|t| {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({t})")).unwrap();
            let cols = stmt
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            (t, cols)
        })
        .collect()
}

/// Each fixture must have exactly the schema the migrations produce at its version.
#[test]
fn fixtures_match_the_migrations() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for version in 1..=MIGRATIONS.len() {
        let fixture = Connection::open_in_memory().unwrap();
        fixture
            .execute_batch(
                &std::fs::read_to_string(dir.join(format!("schema-v{version}.sql"))).unwrap(),
            )
            .unwrap();
        let migrated = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..version] {
            migrated.execute_batch(sql).unwrap();
        }
        assert_eq!(
            columns(&fixture),
            columns(&migrated),
            "schema-v{version}.sql is out of date"
        );
    }
}

#[test]
fn every_fixture_migrates_without_data_loss() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for version in 1..=MIGRATIONS.len() {
        let fixture = dir.join(format!("schema-v{version}.sql"));
        let sql = std::fs::read_to_string(&fixture).unwrap_or_else(|_| {
            panic!(
                "missing fixture for shipped schema version {version}: {}",
                fixture.display()
            )
        });
        let tmp = tempfile::tempdir().unwrap();
        let lib_dir = tmp.path().join("library");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let path = lib_dir.join("linen.db");
        let (active_before, all_before_nonempty, had_sync_rows) = {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(&sql).unwrap();
            let existing = table_names(&c);
            let all_nonempty = existing.iter().all(|t| !dump(&c, t).is_empty());
            let active_rows = ACTIVE_TABLES
                .iter()
                .copied()
                .filter(|t| existing.iter().any(|name| name == t))
                .map(|t| (t, dump(&c, t)))
                .collect::<Vec<_>>();
            let has_sync_rows = existing.iter().any(|t| t == "sync_versions")
                && c.query_row("SELECT COUNT(*) FROM sync_versions", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
                    > 0;
            (active_rows, all_nonempty, has_sync_rows)
        };
        assert!(
            all_before_nonempty,
            "v{version} fixture must have rows in every table"
        );

        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), MIGRATIONS.len() as i64);

        let integrity: Vec<String> = store
            .conn()
            .prepare("PRAGMA integrity_check")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(integrity, vec!["ok"], "v{version} integrity_check");

        let sync_objects: Vec<String> = store
            .conn()
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type IN ('table', 'index', 'view', 'trigger') AND name LIKE 'sync_%'",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(
            sync_objects.is_empty(),
            "v{version} left sync objects behind: {sync_objects:?}"
        );

        let mut expected_active: Vec<&str> = ACTIVE_TABLES.to_vec();
        expected_active.sort_unstable();
        assert_eq!(
            table_names(store.conn()),
            expected_active,
            "v{version} active product tables"
        );

        for (table, rows) in &active_before {
            let after = dump(store.conn(), table);
            // Later migrations may add columns; the original columns must be unchanged.
            for (old, new) in rows.iter().zip(&after) {
                assert_eq!(&new[..old.len()], &old[..], "v{version} {table}");
            }
            assert_eq!(rows.len(), after.len(), "v{version} {table} row count");
        }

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
        if had_sync_rows {
            assert_eq!(backups.len(), 1, "v{version} expected pre-v17 backup");
            let manifest = verify_backup(&backups[0], SCHEMA_VERSION).unwrap();
            assert_eq!(manifest.reason, "pre-migration");
        } else {
            assert!(backups.is_empty(), "v{version} unexpected pre-v17 backup");
        }
    }
}
