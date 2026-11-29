// Crash-recovery snapshots of unsaved changes (app/src/model/recovery.ts decides what and when),
// kept outside the project folders in ~/.latchworks/recovery so a crash of the window leaves
// them behind. LATCHWORKS_RECOVERY_DIR moves the folder (tests). Mirrors tools/dev-backend.ts.

use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

fn store_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = std::env::var("LATCHWORKS_RECOVERY_DIR") {
        if !dir.is_empty() {
            return Ok(PathBuf::from(dir));
        }
    }
    app.path().home_dir().map(|h| h.join(".latchworks").join("recovery")).map_err(|e| e.to_string())
}

fn file_for(folder: &Path, key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || key.len() > 64 || !key.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("Bad recovery key".into());
    }
    Ok(folder.join(format!("{key}.json")))
}

/// Writes one snapshot (whole file replaced at once, so a crash mid-write keeps the previous one).
pub fn write_in(folder: &Path, key: &str, text: &str) -> Result<(), String> {
    let file = file_for(folder, key)?;
    fs::create_dir_all(folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
    let tmp = folder.join(format!("{key}.json.tmp"));
    fs::write(&tmp, text).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, &file).map_err(|e| format!("Could not write {}: {e}", file.display()))
}

/// Every snapshot's text (unreadable files are skipped).
pub fn list_in(folder: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(folder) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") {
                if let Ok(text) = fs::read_to_string(e.path()) {
                    out.push(text);
                }
            }
        }
    }
    out
}

pub fn clear_in(folder: &Path, key: &str) -> Result<(), String> {
    let file = file_for(folder, key)?;
    match fs::remove_file(&file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not remove {}: {e}", file.display())),
    }
}

#[tauri::command]
pub fn write_recovery(app: tauri::AppHandle, key: String, text: String) -> Result<(), String> {
    write_in(&store_dir(&app)?, &key, &text)
}

#[tauri::command]
pub fn list_recovery(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    Ok(list_in(&store_dir(&app)?))
}

#[tauri::command]
pub fn clear_recovery(app: tauri::AppHandle, key: String) -> Result<(), String> {
    clear_in(&store_dir(&app)?, &key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_lists_replaces_and_clears_snapshots() {
        let dir = std::env::temp_dir().join(format!("latchworks-recovery-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert!(list_in(&dir).is_empty(), "a missing folder lists nothing");
        write_in(&dir, "abc123", "one").unwrap();
        write_in(&dir, "abc123", "two").unwrap();
        write_in(&dir, "def456", "three").unwrap();
        let mut all = list_in(&dir);
        all.sort();
        assert_eq!(all, vec!["three".to_string(), "two".to_string()]);
        clear_in(&dir, "abc123").unwrap();
        clear_in(&dir, "abc123").unwrap();
        assert_eq!(list_in(&dir), vec!["three".to_string()]);
        assert!(write_in(&dir, "../escape", "x").is_err(), "keys cannot leave the folder");
        assert!(clear_in(&dir, "").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
