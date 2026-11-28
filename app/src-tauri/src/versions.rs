// Versions of a cell to compare against: local snapshots kept in the project folder, and
// the git history when the project is inside a git repository. Mirrors tools/dev-backend.ts.

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn history_dir(dir: &str, key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("Bad history key".into());
    }
    Ok(Path::new(dir).join(".latchworks").join("history").join(key))
}

fn is_snapshot(name: &str) -> bool {
    name.strip_suffix(".json").is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// Snapshot file names, oldest first.
fn snapshot_names(folder: &Path) -> Vec<(u128, String)> {
    let mut names: Vec<(u128, String)> = fs::read_dir(folder)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| is_snapshot(n))
                .filter_map(|n| n.trim_end_matches(".json").parse::<u128>().ok().map(|at| (at, n)))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// Output of `git -C dir ...`, or None when git is missing, it is not a repository, or it failed.
fn git(dir: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args).stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Writes a snapshot unless the newest one already has this content; keeps the newest `keep`.
#[tauri::command]
pub fn snapshot(dir: String, key: String, text: String, keep: usize) -> Result<bool, String> {
    let folder = history_dir(&dir, &key)?;
    fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
    let names = snapshot_names(&folder);
    if let Some((_, newest)) = names.last() {
        if fs::read_to_string(folder.join(newest)).ok().as_deref() == Some(text.as_str()) {
            return Ok(false);
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    fs::write(folder.join(format!("{now}.json")), text).map_err(|e| format!("Could not write the snapshot: {e}"))?;
    let extra = (names.len() + 1).saturating_sub(keep);
    for (_, old) in names.iter().take(extra) {
        let _ = fs::remove_file(folder.join(old));
    }
    Ok(true)
}

#[tauri::command]
pub fn list_versions(dir: String, file: String, key: String) -> Result<Value, String> {
    let folder = history_dir(&dir, &key)?;
    let snapshots: Vec<Value> = snapshot_names(&folder).into_iter().rev().map(|(at, name)| json!({ "name": name, "at": at as u64 })).collect();
    // One record per commit that touched the file, following renames: header line, then the path it had.
    let log = git(&dir, &["log", "--follow", "-n", "60", "--format=%x1e%H%x1f%aI%x1f%an%x1f%s", "--name-only", "--", &file]);
    let commits = match log {
        Some(log) if git(&dir, &["rev-parse", "--show-toplevel"]).is_some() => Value::Array(
            log.split('\u{1e}')
                .filter(|r| !r.trim().is_empty())
                .map(|record| {
                    let mut lines = record.lines();
                    let mut head = lines.next().unwrap_or("").split('\u{1f}');
                    let mut next = || head.next().unwrap_or("").to_string();
                    let (sha, at, author, subject) = (next(), next(), next(), next());
                    let path = lines.find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string();
                    json!({ "sha": sha, "at": at, "author": author, "subject": subject, "path": path })
                })
                .collect(),
        ),
        _ => Value::Null,
    };
    Ok(json!({ "snapshots": snapshots, "commits": commits }))
}

#[tauri::command]
pub fn read_version(dir: String, key: String, snapshot: Option<String>, commit: Option<String>, path: Option<String>) -> Result<String, String> {
    if let Some(name) = snapshot {
        if !is_snapshot(&name) {
            return Err("Bad snapshot name".into());
        }
        return fs::read_to_string(history_dir(&dir, &key)?.join(&name)).map_err(|e| format!("Could not read the snapshot: {e}"));
    }
    let commit = commit.unwrap_or_default();
    let path = path.unwrap_or_default();
    let hex = (7..=40).contains(&commit.len()) && commit.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
    if !hex || path.is_empty() || path.starts_with('-') || path.contains("..") {
        return Err("Bad version".into());
    }
    git(&dir, &["show", &format!("{commit}:{path}")]).ok_or_else(|| "Could not read that version from the git history.".to_string())
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("Could not read {path}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> bool {
        Command::new("git").arg("-C").arg(dir).args(args).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    }

    #[test]
    fn snapshots_and_history() {
        let dir = std::env::temp_dir().join(format!("latchworks-versions-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("cells")).unwrap();
        let d = dir.to_string_lossy().into_owned();

        // Snapshots: identical content is not written twice, and only the newest are kept.
        assert!(snapshot(d.clone(), "c1".into(), "one".into(), 2).unwrap());
        assert!(!snapshot(d.clone(), "c1".into(), "one".into(), 2).unwrap());
        for text in ["two", "three"] {
            std::thread::sleep(std::time::Duration::from_millis(3));
            assert!(snapshot(d.clone(), "c1".into(), text.into(), 2).unwrap());
        }
        let listed = list_versions(d.clone(), "cells/a.cell.json".into(), "c1".into()).unwrap();
        let names: Vec<String> = listed["snapshots"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names.len(), 2);
        assert_eq!(read_version(d.clone(), "c1".into(), Some(names[0].clone()), None, None).unwrap(), "three");
        assert!(snapshot(d.clone(), "../x".into(), "t".into(), 2).is_err());
        assert!(read_version(d.clone(), "c1".into(), Some("../../x.json".into()), None, None).is_err());

        // Git history, following a rename of the file.
        if !run(&dir, &["init", "-q"]) {
            return; // git is not installed here
        }
        run(&dir, &["config", "user.email", "t@example.invalid"]);
        run(&dir, &["config", "user.name", "Tester"]);
        fs::write(dir.join("cells/a.cell.json"), "{\"v\": 1, \"padding\": \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\"}\n").unwrap();
        run(&dir, &["add", "-A"]);
        assert!(run(&dir, &["commit", "-q", "-m", "first version"]));
        run(&dir, &["mv", "cells/a.cell.json", "cells/b.cell.json"]);
        assert!(run(&dir, &["commit", "-q", "-m", "rename"]));
        let listed = list_versions(d.clone(), "cells/b.cell.json".into(), "c1".into()).unwrap();
        let commits = listed["commits"].as_array().unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0]["subject"], "rename");
        assert_eq!(commits[1]["subject"], "first version");
        assert_eq!(commits[1]["author"], "Tester");
        assert_eq!(commits[1]["path"], "cells/a.cell.json");
        let old = read_version(d.clone(), "c1".into(), None, Some(commits[1]["sha"].as_str().unwrap().into()), Some("cells/a.cell.json".into())).unwrap();
        assert!(old.starts_with("{\"v\": 1"));
        assert!(read_version(d.clone(), "c1".into(), None, Some("--help".into()), Some("x".into())).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
