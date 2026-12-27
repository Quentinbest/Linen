//! D6 (approved 2026-09-26): Tauri's updater, checked once a day. An update is signed
//! with the Linen update key and served from GitHub Releases. It downloads and installs
//! in the background; the page shows a quiet “Update ready · Restart” line, and
//! otherwise the new version starts at the next launch. Reading is never interrupted.
//!
//! The check runs here, in the core, so no page gets the updater's permissions.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::UpdaterExt;

use crate::commands::AppState;

const SETTING: &str = "updateCheckedAt";
/// D6, item 131: automatic update checks on ("on", default) or off ("off" / "false").
const AUTO_CHECK: &str = "autoCheckUpdates";
/// Item 32: the last version announced as “available” to an install that cannot update itself.
const ANNOUNCED: &str = "updateAnnounced";
/// Where “Download” goes: the release page of that version, on the update source (item 29).
const RELEASES: &str = "https://github.com/Quentinbest/Linen/releases/tag/v";
const DAY: u64 = 24 * 60 * 60;
/// How often the loop looks at the clock (a Mac asleep overnight still checks on waking).
const TICK: Duration = Duration::from_secs(60 * 60);

/// D6, item 131: serializes update checks and remembers an update already installed this session.
#[derive(Default)]
pub struct UpdaterState(std::sync::Mutex<UpdaterInner>);

#[derive(Default)]
struct UpdaterInner {
    checking: bool,
    installed: Option<String>,
}

enum CheckPermit<'a> {
    Started(CheckGuard<'a>),
    Installed(String),
    Busy,
}

struct CheckGuard<'a>(&'a UpdaterState);

impl Drop for CheckGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.0 .0.lock() {
            inner.checking = false;
        }
    }
}

impl UpdaterState {
    fn try_begin(&self) -> CheckPermit<'_> {
        let Ok(mut inner) = self.0.lock() else {
            return CheckPermit::Busy;
        };
        if let Some(version) = inner.installed.clone() {
            return CheckPermit::Installed(version);
        }
        if inner.checking {
            return CheckPermit::Busy;
        }
        inner.checking = true;
        CheckPermit::Started(CheckGuard(self))
    }

    fn mark_installed(&self, version: &str) {
        if let Ok(mut inner) = self.0.lock() {
            inner.installed = Some(version.to_string());
        }
    }
}

/// D6, item 131: result returned by the manual `updater_check_now` command.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum UpdateCheckStatus {
    UpToDate,
    Available {
        version: String,
    },
    Installed {
        version: String,
    },
    Unavailable {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

/// D6, item 131: automatic update checks are enabled by default and stop on `"off"` or `"false"`.
pub fn enabled(setting: Option<&str>) -> bool {
    !matches!(setting, Some("off" | "false"))
}

/// Whether a check is due, given the last one (Unix seconds) and now.
pub fn due(last: Option<u64>, now: u64) -> bool {
    match last {
        None => true,
        Some(t) => now.saturating_sub(t) >= DAY || t > now,
    }
}

/// Start the daily check. Development and test builds never update themselves.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    if cfg!(debug_assertions) || cfg!(feature = "spikes") {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Not in the first minute: launch is for opening the book.
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            // D6, item 131: check the opt-out setting before any network request so toggling takes effect without restart.
            // Fail closed if the store is restoring, poisoned, or unreadable.
            let auto = match setting_of(&app, AUTO_CHECK) {
                Ok(v) => enabled(v.as_deref()),
                Err(()) => false,
            };
            if auto {
                let now = unix_now();
                let Ok(last_raw) = setting(&app) else {
                    tokio::time::sleep(TICK).await;
                    continue;
                };
                let last = last_raw.and_then(|s| s.parse().ok());
                if due(last, now) {
                    let state = app.try_state::<UpdaterState>();
                    let _guard = match state.as_deref().map(UpdaterState::try_begin) {
                        Some(CheckPermit::Installed(_)) => return,
                        Some(CheckPermit::Busy) => {
                            tokio::time::sleep(TICK).await;
                            continue;
                        }
                        Some(CheckPermit::Started(guard)) => Some(guard),
                        None => None,
                    };
                    match check_and_install(&app).await {
                        Ok(Checked::Installed(version)) => {
                            if let Some(state) = state.as_deref() {
                                state.mark_installed(&version);
                            }
                            set_setting(&app, &now.to_string());
                            // The update waits for Restart or the next launch. This version
                            // checks no more: each check would find, and install, it again.
                            return;
                        }
                        Ok(Checked::UpToDate) => set_setting(&app, &now.to_string()),
                        Ok(Checked::CannotInstall(version)) => {
                            set_setting(&app, &now.to_string());
                            // Item 32: say so once per version, with a link to download it.
                            if let Ok(announced) = setting_of(&app, ANNOUNCED) {
                                if should_announce(announced.as_deref(), &version) {
                                    let _ = app.emit("update-available", &version);
                                    set_setting_of(&app, ANNOUNCED, &version);
                                }
                            }
                        }
                        // Offline, or a server error: tried again at the next tick, not in a day.
                        Err(e) => log::warn!("update check: {e}"),
                    }
                }
            }
            tokio::time::sleep(TICK).await;
        }
    });
}

/// D6, item 131: run one on-demand update check regardless of `autoCheckUpdates`.
#[tauri::command]
pub async fn updater_check_now<R: Runtime>(app: AppHandle<R>) -> UpdateCheckStatus {
    if cfg!(debug_assertions) || cfg!(feature = "spikes") {
        return UpdateCheckStatus::Unavailable { message: None };
    }
    if app
        .try_state::<AppState>()
        .is_some_and(|s| s.is_restoring())
    {
        return UpdateCheckStatus::Unavailable { message: None };
    }
    let state = app.try_state::<UpdaterState>();
    let _guard = match state.as_deref().map(UpdaterState::try_begin) {
        Some(CheckPermit::Installed(version)) => {
            return UpdateCheckStatus::Installed { version };
        }
        Some(CheckPermit::Busy) => {
            return UpdateCheckStatus::Unavailable {
                message: Some("update check already in progress".into()),
            };
        }
        Some(CheckPermit::Started(guard)) => Some(guard),
        None => None,
    };
    let now = unix_now();
    match check_and_install(&app).await {
        Ok(Checked::UpToDate) => {
            set_setting(&app, &now.to_string());
            UpdateCheckStatus::UpToDate
        }
        Ok(Checked::Installed(version)) => {
            if let Some(state) = state.as_deref() {
                state.mark_installed(&version);
            }
            set_setting(&app, &now.to_string());
            UpdateCheckStatus::Installed { version }
        }
        Ok(Checked::CannotInstall(version)) => {
            set_setting(&app, &now.to_string());
            UpdateCheckStatus::Available { version }
        }
        Err(e) => {
            log::warn!("manual update check: {e}");
            UpdateCheckStatus::Unavailable { message: Some(e) }
        }
    }
}

enum Checked {
    UpToDate,
    Installed(String),
    /// An update exists but this account cannot replace the app (see `bundle_writable`).
    CannotInstall(String),
}

async fn check_and_install<R: Runtime>(app: &AppHandle<R>) -> Result<Checked, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(Checked::UpToDate);
    };
    let version = update.version.clone();
    if !bundle_writable() {
        log::info!(
            "update {version} available; the app bundle is not writable, so it is not installed"
        );
        return Ok(Checked::CannotInstall(version));
    }
    // Verified against the public key in tauri.conf.json before it is installed.
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("update-ready", &version);
    Ok(Checked::Installed(version))
}

/// D6 “reading is never interrupted”: the updater replaces the app bundle, and
/// where this account cannot (a standard account, an app an administrator put in
/// /Applications, an app run from a read-only disk image) it falls back to asking
/// for an administrator's password. That dialog must not appear mid-book, so the
/// install is only tried when the bundle and its folder are writable.
#[cfg(target_os = "macos")]
fn bundle_writable() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    // …/Linen.app/Contents/MacOS/linen
    let Some(bundle) = exe.ancestors().nth(3) else {
        return false;
    };
    if bundle.extension() != Some(std::ffi::OsStr::new("app")) {
        return false;
    }
    bundle.parent().is_some_and(writable) && writable(bundle)
}

#[cfg(not(target_os = "macos"))]
fn bundle_writable() -> bool {
    true
}

#[cfg(target_os = "macos")]
fn writable(path: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `c` is a valid NUL-terminated path for the duration of the call.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

/// “Restart” on the update line: the new version starts; the reader saves first (N5).
#[tauri::command]
pub fn app_restart<R: Runtime>(app: AppHandle<R>) {
    crate::commands::request_quit(&app, true);
}

/// Item 32: whether to announce `version`, given the version announced last.
pub fn should_announce(announced: Option<&str>, version: &str) -> bool {
    announced != Some(version)
}

/// Item 32: “Download” on the update-available line. The core builds the address, so a
/// page can only ask for a release page on the update source.
#[tauri::command]
pub fn open_release_page(version: String) -> Result<(), String> {
    let ok = !version.is_empty()
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    if !ok {
        return Err("not a version".into());
    }
    crate::native::open_external(format!("{RELEASES}{version}"))
}

fn setting<R: Runtime>(app: &AppHandle<R>) -> Result<Option<String>, ()> {
    setting_of(app, SETTING)
}

fn set_setting<R: Runtime>(app: &AppHandle<R>, value: &str) {
    set_setting_of(app, SETTING, value)
}

fn setting_of<R: Runtime>(app: &AppHandle<R>, key: &str) -> Result<Option<String>, ()> {
    let state = app.try_state::<AppState>().ok_or(())?;
    if state.is_restoring() {
        return Err(());
    }
    let store = state.store.lock().map_err(|_| ())?;
    store.setting(key).map_err(|_| ())
}

fn set_setting_of<R: Runtime>(app: &AppHandle<R>, key: &str, value: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        if state.is_restoring() {
            return;
        }
        if let Ok(mut store) = state.store.lock() {
            let _ = store.set_setting(key, value);
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_checks_respect_opt_out_setting() {
        assert!(enabled(None));
        assert!(enabled(Some("on")));
        assert!(enabled(Some("unexpected")));
        assert!(!enabled(Some("off")));
        assert!(!enabled(Some("false")));
    }

    #[test]
    fn update_check_status_serializes_as_tagged_object() {
        assert_eq!(
            serde_json::to_value(UpdateCheckStatus::UpToDate).unwrap(),
            serde_json::json!({ "status": "up-to-date" })
        );
        assert_eq!(
            serde_json::to_value(UpdateCheckStatus::Available {
                version: "0.7.0".into(),
            })
            .unwrap(),
            serde_json::json!({ "status": "available", "version": "0.7.0" })
        );
        assert_eq!(
            serde_json::to_value(UpdateCheckStatus::Installed {
                version: "0.7.0".into(),
            })
            .unwrap(),
            serde_json::json!({ "status": "installed", "version": "0.7.0" })
        );
        assert_eq!(
            serde_json::to_value(UpdateCheckStatus::Unavailable { message: None }).unwrap(),
            serde_json::json!({ "status": "unavailable" })
        );
        assert_eq!(
            serde_json::to_value(UpdateCheckStatus::Unavailable {
                message: Some("offline".into()),
            })
            .unwrap(),
            serde_json::json!({ "status": "unavailable", "message": "offline" })
        );
    }

    #[test]
    fn updater_state_serializes_checks_and_remembers_install() {
        let state = UpdaterState::default();
        let guard = match state.try_begin() {
            CheckPermit::Started(g) => g,
            _ => panic!("expected first check to start"),
        };
        assert!(matches!(state.try_begin(), CheckPermit::Busy));
        drop(guard);
        state.mark_installed("0.7.0");
        assert!(matches!(
            state.try_begin(),
            CheckPermit::Installed(ref v) if v == "0.7.0"
        ));
    }

    #[test]
    fn a_check_is_due_once_a_day() {
        assert!(due(None, 1000));
        assert!(!due(Some(1000), 1000 + DAY - 1));
        assert!(due(Some(1000), 1000 + DAY));
        // A clock set back does not stop checks forever.
        assert!(due(Some(5000), 1000));
    }

    #[test]
    fn an_available_update_is_announced_once_per_version() {
        assert!(should_announce(None, "0.2.0"));
        assert!(!should_announce(Some("0.2.0"), "0.2.0"));
        assert!(should_announce(Some("0.2.0"), "0.3.0"));
    }

    #[test]
    fn the_release_page_takes_only_a_version() {
        assert!(open_release_page("".into()).is_err());
        assert!(open_release_page("1.0/../../evil".into()).is_err());
        assert!(open_release_page("1.0?x=y".into()).is_err());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn only_a_writable_folder_counts_as_writable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        assert!(writable(dir.path()));
        let locked = dir.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!writable(&locked));
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!writable(&dir.path().join("missing")));
    }
}
