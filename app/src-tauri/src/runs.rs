// The run history kept in the project folder, `.latchworks/runs/` (app/src/model/run-history.ts
// decides what goes there): `index.json` and one `<run id>.bin` per waveform run. The folder
// is not part of the project's change signature (agent_link.rs), so writing a run never makes
// the window reload. Mirrors tools/dev-backend.ts.

use std::fs;
use std::path::{Path, PathBuf};

fn plain_run_name(name: &str) -> bool {
    if name == "index.json" {
        return true;
    }
    name.strip_suffix(".bin").is_some_and(|id| !id.is_empty() && id.len() <= 96 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
}

fn runs_dir(dir: &str) -> Result<PathBuf, String> {
    Ok(crate::versions::validate_project_dir(dir)?.join(".latchworks").join("runs"))
}

fn run_file(dir: &str, name: &str) -> Result<PathBuf, String> {
    if !plain_run_name(name) {
        return Err("Bad run file name".into());
    }
    Ok(runs_dir(dir)?.join(name))
}

pub fn list_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(folder)
        .map(|entries| entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| plain_run_name(n)).collect())
        .unwrap_or_default();
    names.sort();
    names
}

fn decode_header(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).ok_or("Bad header")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "Bad header")?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Bad header".into())
}

#[tauri::command]
pub fn list_run_files(dir: String) -> Result<Vec<String>, String> {
    Ok(list_in(&runs_dir(&dir)?))
}

/// The file's bytes; empty when it is not there.
#[tauri::command]
pub async fn read_run_file(dir: String, name: String) -> Result<tauri::ipc::Response, String> {
    let file = run_file(&dir, &name)?;
    tauri::async_runtime::spawn_blocking(move || match fs::read(&file) {
        Ok(bytes) => Ok(tauri::ipc::Response::new(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(tauri::ipc::Response::new(Vec::new())),
        Err(e) => Err(format!("Could not read {}: {e}", file.display())),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Keeps the runs out of git: `.latchworks/.gitignore` lists `runs/` (added to a file the user already has).
fn ignore_runs(folder: &Path) {
    let Some(latchworks) = folder.parent() else { return };
    let file = latchworks.join(".gitignore");
    let text = fs::read_to_string(&file).unwrap_or_default();
    if text.lines().any(|l| matches!(l.trim(), "runs" | "runs/" | "/runs" | "/runs/")) {
        return;
    }
    let sep = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
    let _ = fs::write(&file, format!("{text}{sep}# Run history kept by Latchworks (large, local)\nruns/\n"));
}

pub fn write_in(dir: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let file = run_file(dir, name)?;
    let folder = file.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
    ignore_runs(folder);
    crate::atomic_write_bytes(&file, bytes)
}

/// The bytes come as the request's raw body; the project folder (URI-encoded) and the file name as headers.
#[tauri::command]
pub fn write_run_file(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("The run was not sent as raw bytes".into());
    };
    let header = |key: &str| request.headers().get(key).and_then(|v| v.to_str().ok()).map(str::to_string).ok_or_else(|| format!("Missing {key}"));
    let dir = decode_header(&header("x-dir")?)?;
    let name = header("x-name")?;
    write_in(&dir, &name, bytes)
}

#[tauri::command]
pub fn remove_run_file(dir: String, name: String) -> Result<(), String> {
    match fs::remove_file(run_file(&dir, &name)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_files_stay_in_their_folder() {
        let dir = std::env::temp_dir().join(format!("latchworks-runs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().into_owned();
        write_in(&d, "index.json", b"{}").unwrap();
        write_in(&d, "run_abc-1.bin", &[1, 2, 3]).unwrap();
        assert_eq!(fs::read(dir.join(".latchworks/runs/run_abc-1.bin")).unwrap(), vec![1, 2, 3]);
        assert_eq!(list_run_files(d.clone()).unwrap(), vec!["index.json", "run_abc-1.bin"]);
        assert_eq!(fs::read_to_string(dir.join(".latchworks/.gitignore")).unwrap().matches("runs/").count(), 1, "written once");
        fs::write(dir.join(".latchworks/.gitignore"), "history/").unwrap();
        write_in(&d, "index.json", b"{}").unwrap();
        assert!(fs::read_to_string(dir.join(".latchworks/.gitignore")).unwrap().starts_with("history/\n# Run history"), "added to the user's own file");
        for bad in ["../x.bin", "a/b.bin", "x.json", ".bin", "x.bin.tmp"] {
            assert!(write_in(&d, bad, b"no").is_err(), "{bad}");
        }
        remove_run_file(d.clone(), "run_abc-1.bin".into()).unwrap();
        remove_run_file(d.clone(), "run_abc-1.bin".into()).unwrap();
        assert_eq!(list_run_files(d).unwrap(), vec!["index.json"]);
        assert_eq!(decode_header("%2Fhome%2Fa%20b%C3%A9").unwrap(), "/home/a bé");
        assert!(decode_header("%zz").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
