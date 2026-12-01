// Versions of a cell to compare against: local snapshots kept in the project folder, and
// the git history when the project is inside a git repository. Mirrors tools/dev-backend.ts.

use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const GIT_TIMEOUT: Duration = Duration::from_secs(15);

const SENSITIVE_DOT_COMPONENTS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".gpg",
    ".kube",
    ".docker",
    ".azure",
    ".gcloud",
    ".pki",
    ".password-store",
    ".git",
    ".svn",
    ".hg",
    ".cargo",
    ".rustup",
    ".npm",
    ".nvm",
    ".pyenv",
    ".rbenv",
    ".conda",
    ".mozilla",
    ".thunderbird",
    ".config",
    ".bashrc",
    ".bash_profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".profile",
    ".login",
    ".bash_history",
    ".zsh_history",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    ".env",
    ".xauthority",
    ".iceauthority",
];

const BLOCKED_UNIX_PREFIXES: &[&str] = &[
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/lib32",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/root",
    "/run",
    "/var/log",
    "/var/run",
    "/var/spool",
    "/var/db",
    "/var/root",
    "/var/lib",
    "/private/etc",
    "/private/var/root",
    "/private/var/db",
    "/private/var/log",
    "/private/var/run",
    "/system",
    "/library",
    "/applications",
    "/cores",
];

const BLOCKED_WINDOWS_DIRS: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "recovery",
    "system volume information",
    "boot",
    "perflogs",
];

fn normalize_for_policy(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|s| format!("//{s}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_string))
        .unwrap_or_else(|| raw.into_owned());
    stripped.replace('\\', "/").to_ascii_lowercase()
}

pub(crate) fn is_blocked_normalized_path(norm: &str) -> bool {
    if norm.is_empty() || norm == "/" {
        return true;
    }
    if norm.starts_with("//") {
        return true;
    }
    let clean = norm.trim_end_matches('/');
    if clean.is_empty() {
        return true;
    }
    for prefix in BLOCKED_UNIX_PREFIXES {
        if clean == *prefix || clean.starts_with(&format!("{prefix}/")) {
            return true;
        }
    }
    let bytes = clean.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let rest = clean[2..].trim_start_matches('/');
        if rest.is_empty() {
            return true;
        }
        let first = rest.split('/').next().unwrap_or("");
        if BLOCKED_WINDOWS_DIRS.contains(&first) {
            return true;
        }
    }
    for seg in clean.split('/').filter(|s| !s.is_empty()) {
        if SENSITIVE_DOT_COMPONENTS.contains(&seg) {
            return true;
        }
    }
    false
}

fn has_blocked_raw_components(raw: &str) -> bool {
    if raw.is_empty() || raw.contains('\0') {
        return true;
    }
    if raw.starts_with(r"\\") && !raw.starts_with(r"\\?\") {
        return true;
    }
    let p = Path::new(raw);
    if !p.is_absolute() {
        return true;
    }
    for comp in p.components() {
        match comp {
            Component::ParentDir => return true,
            Component::Normal(seg) => {
                let low = seg.to_string_lossy().to_ascii_lowercase();
                if SENSITIVE_DOT_COMPONENTS.contains(&low.as_str()) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Validates a user-chosen file path for `write_file` (`for_write = true`) or
/// `read_text_file` (`for_write = false`), rejecting traversal, symlinks on write,
/// sensitive dotfiles, and critical OS locations.
pub fn validate_user_file_path(raw: &str, for_write: bool) -> Result<PathBuf, String> {
    if has_blocked_raw_components(raw) {
        return Err(format!("Refusing unsafe file path: {raw}"));
    }
    let path = Path::new(raw);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("Refusing invalid file path: {raw}"))?;
    if file_name.is_empty() || file_name == "." || file_name == ".." || file_name.starts_with('.') {
        return Err(format!("Refusing hidden or invalid file name: {raw}"));
    }

    if for_write {
        let parent = path.parent().ok_or_else(|| format!("Refusing path without parent directory: {raw}"))?;
        let canon_parent = fs::canonicalize(parent).map_err(|e| format!("Could not resolve parent directory {}: {e}", parent.display()))?;
        let target = canon_parent.join(file_name);
        if let Ok(meta) = fs::symlink_metadata(&target) {
            if meta.file_type().is_symlink() {
                return Err(format!("Refusing to write through symbolic link: {}", target.display()));
            }
            if meta.is_dir() {
                return Err(format!("Refusing to overwrite directory: {}", target.display()));
            }
        }
        let norm = normalize_for_policy(&target);
        if is_blocked_normalized_path(&norm) {
            return Err(format!("Refusing to write to protected path: {}", target.display()));
        }
        Ok(target)
    } else {
        let canon = fs::canonicalize(path).map_err(|e| format!("Could not read {raw}: {e}"))?;
        let meta = fs::metadata(&canon).map_err(|e| format!("Could not read {raw}: {e}"))?;
        if !meta.is_file() {
            return Err(format!("Refusing non-file path: {raw}"));
        }
        let canon_name = canon.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if canon_name.starts_with('.') {
            return Err(format!("Refusing hidden file: {}", canon.display()));
        }
        let norm = normalize_for_policy(&canon);
        if is_blocked_normalized_path(&norm) {
            return Err(format!("Refusing to read protected path: {}", canon.display()));
        }
        Ok(canon)
    }
}

/// Validates a project folder path before filesystem / git operations.
pub fn validate_project_dir(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("Refusing empty project directory".into());
    }
    let path = Path::new(raw);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("Refusing unsafe project directory: {raw}"));
    }
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let norm = normalize_for_policy(&resolved);
    if is_blocked_normalized_path(&norm) {
        return Err(format!("Refusing protected directory: {}", resolved.display()));
    }
    Ok(path.to_path_buf())
}

fn history_dir(dir: &str, key: &str) -> Result<PathBuf, String> {
    let base = validate_project_dir(dir)?;
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("Bad history key".into());
    }
    Ok(base.join(".latchworks").join("history").join(key))
}

/// What `.latchworks/.gitignore` holds: the folder is local working data (run history,
/// automatic versions), so git leaves all of it alone, this file included.
pub const LOCAL_DATA_IGNORE: &str = "# Latchworks' local working data (run history, automatic versions of each schematic).\n# Not part of the design; git ignores this whole folder.\n*\n";
const OLD_RUNS_IGNORE: &str = "# Run history kept by Latchworks (large, local)";

/// Writes `.latchworks/.gitignore` when the app first writes into the folder. A file that
/// already ignores everything is left alone, as is one the user wrote (without `*`); the
/// `runs/` entry earlier versions added is replaced.
pub fn ignore_local_data(latchworks: &Path) {
    let file = latchworks.join(".gitignore");
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(_) => return drop(fs::create_dir_all(latchworks).and_then(|_| fs::write(&file, LOCAL_DATA_IGNORE))),
    };
    if text.lines().any(|l| l.trim() == "*") || !text.contains(OLD_RUNS_IGNORE) {
        return;
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut skip_runs = false;
    for line in text.lines() {
        if line.trim() == OLD_RUNS_IGNORE {
            skip_runs = true;
            continue;
        }
        if skip_runs && line.trim() == "runs/" {
            skip_runs = false;
            continue;
        }
        skip_runs = false;
        kept.push(line);
    }
    let rest: String = kept.iter().filter(|l| !l.trim().is_empty()).map(|l| format!("{l}\n")).collect();
    let _ = fs::write(&file, format!("{rest}{LOCAL_DATA_IGNORE}"));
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

/// Runs a short-lived command with a hard timeout, draining stdout so pipes cannot deadlock.
pub(crate) fn run_command_with_timeout(mut cmd: Command, timeout: Duration, capture_stderr: bool) -> Option<(bool, Vec<u8>, Vec<u8>)> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(if capture_stderr { Stdio::piped() } else { Stdio::null() });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stdout {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let out_bytes = out_handle.join().unwrap_or_default();
    let err_bytes = err_handle.join().unwrap_or_default();
    status.map(|s| (s.success(), out_bytes, err_bytes))
}

/// Output of `git -C dir ...`, or None when git is missing, times out, is not a repository, or fails.
fn git(dir: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    let (ok, out, _) = run_command_with_timeout(cmd, GIT_TIMEOUT, false)?;
    ok.then(|| String::from_utf8_lossy(&out).into_owned())
}

/// Writes a snapshot unless the newest one already has this content; keeps the newest `keep`.
#[tauri::command]
pub fn snapshot(dir: String, key: String, text: String, keep: usize) -> Result<bool, String> {
    let folder = history_dir(&dir, &key)?;
    fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
    if let Some(history) = folder.parent() {
        if let Some(latchworks) = history.parent() {
            ignore_local_data(latchworks);
        }
    }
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

pub fn list_versions_sync(dir: String, file: String, key: String) -> Result<Value, String> {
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
pub async fn list_versions(dir: String, file: String, key: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || list_versions_sync(dir, file, key))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_version_sync(dir: String, key: String, snapshot: Option<String>, commit: Option<String>, path: Option<String>) -> Result<String, String> {
    if let Some(name) = snapshot {
        if !is_snapshot(&name) {
            return Err("Bad snapshot name".into());
        }
        return fs::read_to_string(history_dir(&dir, &key)?.join(&name)).map_err(|e| format!("Could not read the snapshot: {e}"));
    }
    let _ = validate_project_dir(&dir)?;
    let commit = commit.unwrap_or_default();
    let path = path.unwrap_or_default();
    let hex = (7..=40).contains(&commit.len()) && commit.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
    if !hex || path.is_empty() || path.starts_with('-') || path.contains("..") {
        return Err("Bad version".into());
    }
    git(&dir, &["show", &format!("{commit}:{path}")]).ok_or_else(|| "Could not read that version from the git history.".to_string())
}

#[tauri::command]
pub async fn read_version(dir: String, key: String, snapshot: Option<String>, commit: Option<String>, path: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_version_sync(dir, key, snapshot, commit, path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let valid = validate_user_file_path(&path, false)?;
    fs::read_to_string(&valid).map_err(|e| format!("Could not read {path}: {e}"))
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
        assert_eq!(fs::read_to_string(dir.join(".latchworks/.gitignore")).unwrap(), LOCAL_DATA_IGNORE, "git leaves the local data alone");
        assert!(!snapshot(d.clone(), "c1".into(), "one".into(), 2).unwrap());
        for text in ["two", "three"] {
            std::thread::sleep(std::time::Duration::from_millis(3));
            assert!(snapshot(d.clone(), "c1".into(), text.into(), 2).unwrap());
        }
        let listed = list_versions_sync(d.clone(), "cells/a.cell.json".into(), "c1".into()).unwrap();
        let names: Vec<String> = listed["snapshots"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names.len(), 2);
        assert_eq!(read_version_sync(d.clone(), "c1".into(), Some(names[0].clone()), None, None).unwrap(), "three");
        assert!(snapshot(d.clone(), "../x".into(), "t".into(), 2).is_err());
        assert!(read_version_sync(d.clone(), "c1".into(), Some("../../x.json".into()), None, None).is_err());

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
        let listed = list_versions_sync(d.clone(), "cells/b.cell.json".into(), "c1".into()).unwrap();
        let commits = listed["commits"].as_array().unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0]["subject"], "rename");
        assert_eq!(commits[1]["subject"], "first version");
        assert_eq!(commits[1]["author"], "Tester");
        assert_eq!(commits[1]["path"], "cells/a.cell.json");
        let old = read_version_sync(d.clone(), "c1".into(), None, Some(commits[1]["sha"].as_str().unwrap().into()), Some("cells/a.cell.json".into())).unwrap();
        assert!(old.starts_with("{\"v\": 1"));
        assert!(read_version_sync(d.clone(), "c1".into(), None, Some("--help".into()), Some("x".into())).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_policy_rejects_traversal_sensitive_dotfiles_and_os_paths() {
        let dir = std::env::temp_dir().join(format!("latchworks-path-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Allowed user file in temp dir
        let ok_file = dir.join("design.json");
        assert!(validate_user_file_path(ok_file.to_str().unwrap(), true).is_ok());
        fs::write(&ok_file, "{}").unwrap();
        assert_eq!(read_text_file(ok_file.to_string_lossy().into_owned()).unwrap(), "{}");

        // Relative / traversal / hidden leaf / sensitive dotdirs / OS dirs rejected
        assert!(validate_user_file_path("relative.json", true).is_err());
        assert!(validate_user_file_path(&format!("{}/../escape.json", dir.display()), true).is_err());
        assert!(validate_user_file_path(&format!("{}/.bashrc", dir.display()), true).is_err());
        assert!(validate_user_file_path(&format!("{}/.ssh/id_rsa", dir.display()), true).is_err());
        assert!(validate_user_file_path(&format!("{}/.aws/credentials", dir.display()), true).is_err());
        assert!(validate_user_file_path("/etc/passwd", false).is_err());
        assert!(validate_user_file_path("/etc/latchworks-nope.txt", true).is_err());
        assert!(validate_user_file_path("/usr/bin/nope", true).is_err());

        // Symlink write refusal
        #[cfg(unix)]
        {
            let link = dir.join("sym.json");
            let _ = std::os::unix::fs::symlink(&ok_file, &link);
            assert!(validate_user_file_path(link.to_str().unwrap(), true).is_err());
        }

        // Cross-platform normalized policy checks (macOS / Windows)
        assert!(is_blocked_normalized_path("/system/library/foo"));
        assert!(is_blocked_normalized_path("/etc/hosts"));
        assert!(is_blocked_normalized_path("c:/windows/system32/drivers/etc/hosts"));
        assert!(is_blocked_normalized_path("c:/program files/app/foo.txt"));
        assert!(is_blocked_normalized_path("//server/share/file.txt"));
        assert!(is_blocked_normalized_path("/home/alice/.ssh/authorized_keys"));
        assert!(is_blocked_normalized_path("/home/alice/.aws/credentials"));
        assert!(!is_blocked_normalized_path("/home/alice/.t3/projects/latchworks/cell.json"));
        assert!(!is_blocked_normalized_path("/private/var/folders/xx/abc/t/latchworks.json"));
        assert!(!is_blocked_normalized_path("c:/users/alice/documents/latchworks/out.gds"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn command_timeout_kills_stalled_process() {
        #[cfg(unix)]
        {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "sleep 5"]);
            let res = run_command_with_timeout(cmd, Duration::from_millis(80), false);
            assert!(res.is_none());
        }
    }
}
