use std::path::Path;
use std::process::Command;

fn emit_spikes_build_commit() {
    if std::env::var_os("CARGO_FEATURE_SPIKES").is_none() {
        return;
    }
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into());
    let git = |args: &[&str]| -> Option<String> {
        let out = Command::new("git")
            .current_dir(&manifest_dir)
            .args(args)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8(out.stdout).ok()?.trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    };

    if let Some(head_path) = git(&["rev-parse", "--git-path", "HEAD"]) {
        println!("cargo:rerun-if-changed={head_path}");
        if let Ok(head_contents) =
            std::fs::read_to_string(Path::new(&manifest_dir).join(&head_path))
        {
            if let Some(ref_name) = head_contents.trim().strip_prefix("ref: ") {
                if let Some(ref_path) = git(&["rev-parse", "--git-path", ref_name]) {
                    println!("cargo:rerun-if-changed={ref_path}");
                }
            }
        }
    }
    if let Some(packed_refs) = git(&["rev-parse", "--git-path", "packed-refs"]) {
        println!("cargo:rerun-if-changed={packed_refs}");
    }

    let commit = git(&["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=LINEN_BUILD_COMMIT={commit}");
}

fn main() {
    emit_spikes_build_commit();
    tauri_build::build()
}
