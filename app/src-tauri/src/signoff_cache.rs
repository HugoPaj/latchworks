//! A sign-off deck's result, kept by what went into it (core/signoff-cache.ts in Rust).
//!
//! The key hashes the job's files by content, its steps, its outputs, the tech folder by content
//! (each file's hash kept while its size and time stay the same) and each step's program by its
//! path, size, time, version and launch settings. Only runs whose every step ran to the end with
//! exit code 0 are kept; a hit comes back with `reused: { at }`. The entries live in
//! `<cache>/signoff-runs` (LATCHWORKS_SIGNOFF_CACHE moves the folder, or with `0` / `off` turns
//! the cache off), the newest `MAX_ENTRIES` kept. Node's keys start differently, so the two
//! backends never read each other's entries as their own.

use super::{Job, Launch};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const FORMAT: &str = "latchworks.signoff-cache/1";
const MAX_ENTRIES: usize = 256;

pub(super) fn cache_dir() -> Option<PathBuf> {
    if let Ok(set) = std::env::var("LATCHWORKS_SIGNOFF_CACHE") {
        let set = set.trim();
        if ["0", "off", "false", "no"].iter().any(|w| set.eq_ignore_ascii_case(w)) {
            return None;
        }
        if !set.is_empty() {
            return Some(PathBuf::from(set));
        }
    }
    // Tests keep out of the user's cache unless they name a folder.
    if cfg!(test) {
        return None;
    }
    crate::sim::cache_root().map(|r| r.join("signoff-runs"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn millis(t: SystemTime) -> u128 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// Each tech file's hash, kept while its size and modification time are the same.
fn file_hash(path: &Path) -> Option<(u64, String)> {
    static MEMO: OnceLock<Mutex<HashMap<PathBuf, (u64, u128, String)>>> = OnceLock::new();
    let meta = fs::metadata(path).ok()?;
    let (size, mtime) = (meta.len(), meta.modified().map(millis).unwrap_or(0));
    let memo = MEMO.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((s, m, h)) = memo.lock().ok()?.get(path) {
        if *s == size && *m == mtime {
            return Some((size, h.clone()));
        }
    }
    let mut hasher = Sha256::new();
    let mut f = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let h = hex(&hasher.finalize());
    if let Ok(mut m) = memo.lock() {
        m.insert(path.to_path_buf(), (size, mtime, h.clone()));
    }
    Some((size, h))
}

/// Every file under the tech folder (links followed), with its content hash, in a fixed order.
fn tech_digest(tech: &Path) -> String {
    fn walk(root: &Path, dir: &Path, depth: u32, lines: &mut Vec<String>) {
        if depth > 16 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut names: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let p = dir.join(&name);
            let Ok(meta) = fs::metadata(&p) else { continue };
            if meta.is_dir() {
                walk(root, &p, depth + 1, lines);
            } else if meta.is_file() {
                if let Some((size, h)) = file_hash(&p) {
                    let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    lines.push(format!("{rel} {size} {h}"));
                }
            }
        }
    }
    let mut lines = Vec::new();
    walk(tech, tech, 0, &mut lines);
    sha256(lines.join("\n").as_bytes())
}

fn program_line(l: &Launch) -> String {
    let meta = fs::metadata(&l.program).ok();
    json!([
        l.program.to_string_lossy(),
        meta.as_ref().map(|m| m.len()),
        meta.as_ref().and_then(|m| m.modified().ok()).map(|t| millis(t) as u64),
        l.version,
        l.source,
        l.prefix,
        l.env,
        l.strmrun,
        l.cygwin
    ])
    .to_string()
}

/// The key of a job's result; `launches` are the programs its steps run, one per step.
pub(super) fn key(job: &Job, tech: &Path, launches: &[Launch]) -> Option<String> {
    let mut h = Sha256::new();
    h.update(format!("{FORMAT} app\n{}\n{}\n", job.check, job.pdk_id));
    let mut files: Vec<_> = job.files.iter().collect();
    files.sort_by(|a, b| a.name.cmp(&b.name));
    for f in files {
        let bytes = match &f.base64 {
            Some(b) => base64::engine::general_purpose::STANDARD.decode(b).ok()?,
            None => f.text.clone().unwrap_or_default().into_bytes(),
        };
        h.update(format!("file {} {} {}\n", f.name, bytes.len(), sha256(&bytes)));
    }
    for (step, launch) in job.steps.iter().zip(launches) {
        h.update(format!("step {}\nprogram {}\n", json!([step.tool, step.args, step.env.clone().unwrap_or_default()]), program_line(launch)));
    }
    h.update(format!("outputs {}\ntech {}\n", json!(job.outputs), tech_digest(tech)));
    Some(hex(&h.finalize()))
}

fn entry(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("{key}.json.gz"))
}

/// The kept result of `key`, marked `reused` with the time it ran.
pub(super) fn read(dir: &Path, key: &str) -> Option<Value> {
    let p = entry(dir, key);
    let mut text = String::new();
    flate2::read::GzDecoder::new(fs::File::open(&p).ok()?).read_to_string(&mut text).ok()?;
    let stored: Value = serde_json::from_str(&text).ok()?;
    if stored["format"] != FORMAT || stored["key"] != key || !stored["run"]["steps"].is_array() {
        return None;
    }
    // Most recently used: kept longest.
    if let Ok(f) = fs::File::options().write(true).open(&p) {
        let _ = f.set_modified(SystemTime::now());
    }
    let mut run = stored["run"].clone();
    run["reused"] = json!({ "at": stored["at"] });
    Some(run)
}

/// Whether a run is worth keeping: every step ran to the end with exit code 0, nothing stopped.
pub(super) fn cacheable(job: &Job, run: &Value) -> bool {
    let Some(steps) = run["steps"].as_array() else { return false };
    run["cancelled"] != true && run["techMissing"] != true && steps.len() == job.steps.len() && steps.iter().all(|s| s["code"] == 0 && s["missing"] != true)
}

fn now_iso() -> String {
    // UTC, as JavaScript's toISOString writes it.
    let ms = millis(SystemTime::now());
    let secs = (ms / 1000) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, ms % 1000)
}

/// Keeps a finished run under `key` (written whole, then renamed into place), dropping the least recently used past `MAX_ENTRIES`.
pub(super) fn write(dir: &Path, key: &str, run: &Value) {
    let _ = (|| -> std::io::Result<()> {
        fs::create_dir_all(dir)?;
        let p = entry(dir, key);
        let tmp = dir.join(format!("{key}.json.gz.{}.tmp", std::process::id()));
        let mut gz = flate2::write::GzEncoder::new(fs::File::create(&tmp)?, flate2::Compression::default());
        gz.write_all(json!({ "format": FORMAT, "key": key, "at": now_iso(), "run": run }).to_string().as_bytes())?;
        gz.finish()?;
        fs::rename(&tmp, &p)?;
        prune(dir);
        Ok(())
    })();
}

fn prune(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<(SystemTime, PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json.gz"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if entries.len() <= MAX_ENTRIES {
        return;
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in entries.into_iter().skip(MAX_ENTRIES) {
        let _ = fs::remove_file(p);
    }
}
