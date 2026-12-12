// A project's hardened digital macros, `macros/<cell>/`: macro.json and <cell>.gds, .lef, .cdl,
// .lib (and the views written beside them). Lists them with the hash of their files as they are,
// reads their text views, and writes a folder atomically. The content hash is the one of
// core/digital-macro.ts (`computeMacroContentHash`): SHA-256 over the hashes of the date-free GDS
// and the LF-normalised LEF, CDL and Liberty under a format tag. Mirrors listMacros, readMacro and
// writeMacro in tools/dev-backend.ts (core/digital-macro-node.ts). Importing is checked in the
// window (app/src/model/macros.ts); hardening runs the bundled MCP server executable as
// `latchworks-mcp --harden` (tools/harden-request.ts): the request on its stdin, one JSON reply on
// its stdout, killed by `cancel_jobs` with the request's job name.

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// The manifest format this version reads (`MACRO_SCHEMA_VERSION`).
const MACRO_SCHEMA_VERSION: u64 = 1;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

// GDSII record types (core/gds.ts `GDS_RECORD`).
const BGNLIB: u8 = 0x01;
const ENDLIB: u8 = 0x04;
const BGNSTR: u8 = 0x05;

/// A cell name as `macroDir` accepts it: letters, digits, `_` and `$`, not starting with a digit.
fn valid_cell_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// A file name inside a macro folder: no folder part, no "..", not hidden.
fn valid_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.contains("..")
        && name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '$' | '-'))
}

fn macros_root(project_dir: &str) -> Result<PathBuf, String> {
    Ok(crate::versions::validate_project_dir(project_dir)?.join("macros"))
}

/// `macros/<cell>/` of a project, refusing a name that would leave `macros/` and a folder that is a link.
fn macro_dir(project_dir: &str, cell: &str) -> Result<PathBuf, String> {
    if !valid_cell_name(cell) {
        return Err(format!("\"{cell}\" is not a macro cell name (letters, digits and underscores, starting with a letter). Rename the macro, then save it again."));
    }
    let root = macros_root(project_dir)?;
    if fs::symlink_metadata(&root).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("The project's macros folder is a link. Make it a real folder, then try again.".into());
    }
    let dir = root.join(cell);
    if fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("macros/{cell} is a link. Make it a real folder, then try again."));
    }
    Ok(dir)
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|x| format!("{x:02x}")).collect()
}

/// The GDS with BGNLIB and BGNSTR dates zeroed and any padding after ENDLIB dropped (`canonicalizeGdsForHash`).
pub fn canonicalize_gds_for_hash(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = bytes.to_vec();
    let mut at = 0usize;
    while at + 4 <= out.len() {
        let len = ((out[at] as usize) << 8) | out[at + 1] as usize;
        if len == 0 && out[at..].iter().all(|&b| b == 0) {
            out.truncate(at);
            return Ok(out);
        }
        if len < 4 || len % 2 == 1 || at + len > out.len() {
            return Err(format!("The GDS file is broken at byte {at} (a record of length {len}). Export it again from the tool that made it."));
        }
        let kind = out[at + 2];
        if kind == BGNLIB || kind == BGNSTR {
            out[at + 4..at + len].fill(0);
        }
        at += len;
        if kind == ENDLIB {
            out.truncate(at);
            return Ok(out);
        }
    }
    Err("The GDS file ends without ENDLIB: it was cut short. Export it again from the tool that made it.".into())
}

/// Line endings made LF, as `normText` does (text read as UTF-8, invalid bytes replaced as Node does).
fn norm_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).replace("\r\n", "\n").replace('\r', "\n")
}

/// `computeMacroContentHash` of the four files' bytes.
pub fn macro_content_hash(gds: &[u8], lef: &[u8], cdl: &[u8], lib: &[u8]) -> Result<String, String> {
    let parts = [
        format!("gds {}", hex(&canonicalize_gds_for_hash(gds)?)),
        format!("lef {}", hex(norm_text(lef).as_bytes())),
        format!("cdl {}", hex(norm_text(cdl).as_bytes())),
        format!("lib {}", hex(norm_text(lib).as_bytes())),
    ];
    Ok(hex(format!("latchworks.macro/{MACRO_SCHEMA_VERSION}\n{}\n", parts.join("\n")).as_bytes()))
}

/// Why a value is not a manifest this version reads (`macroManifestProblem`); None when it is fine.
fn manifest_problem(m: &Value) -> Option<String> {
    let cell = m.get("cellName").and_then(Value::as_str);
    let version = m.get("schemaVersion").and_then(Value::as_f64);
    if cell.is_none() || m.get("contentHash").and_then(Value::as_str).is_none() || version.is_none() {
        return Some("macro.json is not a macro manifest (it needs schemaVersion, cellName and contentHash). Import the macro again.".into());
    }
    let version = version.unwrap_or(0.0);
    if version > MACRO_SCHEMA_VERSION as f64 {
        return Some(format!(
            "macro.json of {} is format {version}, newer than this version of Latchworks reads ({MACRO_SCHEMA_VERSION}). Update Latchworks, then open the project again.",
            cell.unwrap_or("")
        ));
    }
    None
}

fn read_manifest(dir: &Path, cell: &str) -> Result<Value, String> {
    let text = fs::read_to_string(dir.join("macro.json")).map_err(|e| format!("Could not read macros/{cell}/macro.json: {e}. Import or harden the macro again."))?;
    let manifest: Value = serde_json::from_str(&text).map_err(|e| format!("macros/{cell}/macro.json is not valid JSON ({e}). Import or harden the macro again."))?;
    if let Some(p) = manifest_problem(&manifest) {
        return Err(p);
    }
    if manifest.get("cellName").and_then(Value::as_str) != Some(cell) {
        return Err(format!("macros/{cell}/macro.json describes another cell. Rename the folder to its cellName, or import the macro again."));
    }
    Ok(manifest)
}

/// One macro folder as `listMacroDirs` reports it (core/digital-macro.ts `LocalMacroInfo`).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalMacro {
    cell_name: String,
    dir: String,
    manifest: Option<Value>,
    files_present: bool,
    hash_ok: bool,
    local_content_hash: Option<String>,
    /// Its sign-off record (`signoff.json`, core/macro-signoff.ts), null when it has none or it does not read.
    signoff: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<String>,
}

/// The sign-off record kept beside a macro (`MACRO_SIGNOFF_FILE`).
const SIGNOFF_FILE: &str = "signoff.json";

/// Why a value is not a sign-off record (`macroSignoffRecordProblem`), or None when it is one.
fn signoff_problem(r: &Value) -> Option<&'static str> {
    let text = |k: &str| r.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    if !r.is_object() {
        return Some("Bad sign-off record.");
    }
    if !text("contentHash") || !text("pdk") || !text("at") {
        return Some("Bad sign-off record: no contentHash, pdk or date.");
    }
    let ok = r.get("checks").and_then(Value::as_array).is_some_and(|cs| {
        cs.iter().all(|c| c.get("check").and_then(Value::as_str).is_some() && c.get("status").and_then(Value::as_str).is_some() && c.get("clean").and_then(Value::as_bool).is_some())
    });
    if !ok {
        return Some("Bad sign-off record: no checks.");
    }
    None
}

fn read_signoff(dir: &Path) -> Option<Value> {
    let path = dir.join(SIGNOFF_FILE);
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
        return None;
    }
    let v: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
    signoff_problem(&v).is_none().then_some(v)
}

/// Writes `macros/<cell>/signoff.json` (the window merges it with the old record first,
/// `mergeMacroSignoff`). Refuses a record of other files than the macro's manifest names.
pub fn write_signoff_in(project_dir: &str, cell: &str, record: &Value) -> Result<PathBuf, String> {
    let dir = macro_dir(project_dir, cell)?;
    if !dir.join("macro.json").is_file() {
        return Err(format!("macros/{cell}/ is missing. Harden or import it."));
    }
    if let Some(p) = signoff_problem(record) {
        return Err(p.to_string());
    }
    let manifest = read_manifest(&dir, cell)?;
    if record.get("contentHash") != manifest.get("contentHash") {
        return Err(format!("{cell} changed during sign-off. Sign it off again."));
    }
    let path = dir.join(SIGNOFF_FILE);
    // One staging file per write: two writes at once (worker threads of one process) never share it.
    static STAGES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = STAGES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let stage = dir.join(format!(".{SIGNOFF_FILE}.tmp-{}-{n}", std::process::id()));
    let text = serde_json::to_string_pretty(record).map_err(|e| e.to_string())? + "\n";
    fs::write(&stage, text).map_err(|e| format!("Could not write macros/{cell}/{SIGNOFF_FILE}: {e}"))?;
    fs::rename(&stage, &path).map_err(|e| {
        let _ = fs::remove_file(&stage);
        format!("Could not save macros/{cell}/{SIGNOFF_FILE}: {e}")
    })?;
    Ok(path)
}

/// Records a macro's sign-off run beside it, `macros/<cell>/signoff.json`.
#[tauri::command]
pub async fn write_macro_signoff(project_dir: String, cell_name: String, record: Value) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || write_signoff_in(&project_dir, &cell_name, &record).map(|p| p.display().to_string())).await.map_err(|e| e.to_string())?
}

fn one_macro(dir: &Path, cell: &str) -> LocalMacro {
    let mut out = LocalMacro { cell_name: cell.into(), dir: dir.display().to_string(), manifest: None, files_present: false, hash_ok: false, local_content_hash: None, signoff: None, problem: None };
    let manifest = match read_manifest(dir, cell) {
        Ok(m) => m,
        Err(e) => {
            out.problem = Some(e);
            return out;
        }
    };
    let read = |ext: &str| fs::read(dir.join(format!("{cell}.{ext}"))).ok();
    let files = (read("gds"), read("lef"), read("cdl"), read("lib"));
    out.files_present = files.0.is_some() && files.1.is_some() && files.2.is_some() && files.3.is_some();
    if let (Some(gds), Some(lef), Some(cdl), Some(lib)) = files {
        match macro_content_hash(&gds, &lef, &cdl, &lib) {
            Ok(h) => {
                out.hash_ok = manifest.get("contentHash").and_then(Value::as_str) == Some(h.as_str());
                out.local_content_hash = Some(h);
            }
            Err(e) => out.problem = Some(e),
        }
    } else {
        out.problem = Some(format!("macros/{cell}/ is missing one of {cell}.gds, .lef, .cdl, .lib. Fetch the macro from the host or import it again."));
    }
    out.signoff = read_signoff(dir);
    out.manifest = Some(manifest);
    out
}

pub fn list_in(project_dir: &str) -> Result<Vec<LocalMacro>, String> {
    let root = macros_root(project_dir)?;
    if !fs::symlink_metadata(&root).is_ok_and(|m| m.is_dir()) {
        return Ok(Vec::new());
    }
    let mut names: Vec<String> = fs::read_dir(&root)
        .map_err(|e| format!("Could not list {}: {e}", root.display()))?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| valid_cell_name(n))
        .collect();
    names.sort();
    Ok(names.into_iter().filter(|n| root.join(n).join("macro.json").is_file()).map(|n| one_macro(&root.join(&n), &n)).collect())
}

/// The project's macro folders with their manifests and the hash of their files as they are.
#[tauri::command]
pub async fn list_macros(project_dir: String) -> Result<Vec<LocalMacro>, String> {
    tauri::async_runtime::spawn_blocking(move || list_in(&project_dir)).await.map_err(|e| e.to_string())?
}

/// What `read_macro` gives: the manifest and the text views the folder has (`MacroViews`).
#[derive(Serialize, Debug)]
pub struct MacroViews {
    manifest: Value,
    views: BTreeMap<String, String>,
    /// `<cell>.gds` as base64, only when asked for (`includeGds`).
    #[serde(rename = "gdsBase64", skip_serializing_if = "Option::is_none")]
    gds_base64: Option<String>,
}

/// The suffix of each text view after the cell name (`MACRO_VIEW_FILES`).
const VIEW_FILES: [(&str, &str); 7] = [("lef", ".lef"), ("cdl", ".cdl"), ("lib", ".lib"), ("spef", ".spef"), ("sdf", ".sdf"), ("xspice", ".xspice.cir"), ("verilog", ".v")];

pub fn read_in(project_dir: &str, cell: &str, include_gds: bool) -> Result<Option<MacroViews>, String> {
    let dir = macro_dir(project_dir, cell)?;
    if !dir.join("macro.json").is_file() {
        return Ok(None);
    }
    let manifest = read_manifest(&dir, cell)?;
    let mut views = BTreeMap::new();
    for (key, suffix) in VIEW_FILES {
        let path = dir.join(format!("{cell}{suffix}"));
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            if let Ok(bytes) = fs::read(&path) {
                views.insert(key.to_string(), String::from_utf8_lossy(&bytes).into_owned());
            }
        }
    }
    let mut gds_base64 = None;
    if include_gds {
        let path = dir.join(format!("{cell}.gds"));
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            let bytes = fs::read(&path).map_err(|e| format!("Could not read macros/{cell}/{cell}.gds ({e}). Import or harden the macro again."))?;
            gds_base64 = Some(B64.encode(bytes));
        }
    }
    Ok(Some(MacroViews { manifest, views, gds_base64 }))
}

/// macro.json and the text views of one macro (and, with `include_gds`, its GDS as base64);
/// null when the project has no such macro.
#[tauri::command]
pub fn read_macro(project_dir: String, cell_name: String, include_gds: Option<bool>) -> Result<Option<MacroViews>, String> {
    read_in(&project_dir, &cell_name, include_gds.unwrap_or(false))
}

/// One file to write: text, or bytes as base64 (the GDS).
#[derive(Deserialize, Debug)]
pub struct MacroFile {
    text: Option<String>,
    base64: Option<String>,
}

fn file_bytes(name: &str, f: &MacroFile) -> Result<Vec<u8>, String> {
    match (&f.text, &f.base64) {
        (Some(t), _) => Ok(t.as_bytes().to_vec()),
        (None, Some(b)) => B64.decode(b).map_err(|e| format!("{name} is not valid base64 ({e}).")),
        _ => Err(format!("{name} has neither text nor base64.")),
    }
}

pub fn write_in(project_dir: &str, cell: &str, files: &BTreeMap<String, MacroFile>) -> Result<PathBuf, String> {
    let dir = macro_dir(project_dir, cell)?;
    let mut bytes = BTreeMap::new();
    for (name, f) in files {
        if !valid_file_name(name) {
            return Err(format!("Refusing macro file name \"{name}\": give plain file names inside macros/{cell}/."));
        }
        bytes.insert(name.clone(), file_bytes(name, f)?);
    }
    let manifest: Value = serde_json::from_slice(bytes.get("macro.json").ok_or_else(|| format!("The macro {cell} has no macro.json. Import or harden it again."))?)
        .map_err(|e| format!("macro.json is not valid JSON ({e}). Import or harden the macro again."))?;
    if let Some(p) = manifest_problem(&manifest) {
        return Err(p);
    }
    if manifest.get("cellName").and_then(Value::as_str) != Some(cell) {
        return Err(format!("macro.json describes another cell than {cell}. Save it under macros/<its cellName>/."));
    }
    let need = |ext: &str| bytes.get(&format!("{cell}.{ext}")).ok_or_else(|| format!("The macro {cell} has no {cell}.{ext}. Give its GDS, LEF, CDL, Liberty and macro.json."));
    let hash = macro_content_hash(need("gds")?, need("lef")?, need("cdl")?, need("lib")?)?;
    let expected = manifest.get("contentHash").and_then(Value::as_str).unwrap_or("");
    if hash != expected {
        return Err(format!(
            "The files of {cell} hash to {}…, but its manifest says {}…. Import or harden the macro again so the manifest describes these files.",
            &hash[..12],
            expected.chars().take(12).collect::<String>()
        ));
    }
    let root = dir.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
    fs::create_dir_all(&root).map_err(|e| format!("Could not create {}: {e}", root.display()))?;
    let mut tag = [0u8; 6];
    let _ = getrandom::fill(&mut tag);
    let tag: String = tag.iter().map(|b| format!("{b:02x}")).collect();
    // Staging folders start with a dot, so `list_macros` never shows one.
    let stage = root.join(format!(".{cell}.tmp-{}-{tag}", std::process::id()));
    let old = root.join(format!(".{cell}.old-{}-{tag}", std::process::id()));
    let fail = |e: String| {
        let _ = fs::remove_dir_all(&stage);
        e
    };
    fs::create_dir_all(&stage).map_err(|e| fail(format!("Could not create {}: {e}", stage.display())))?;
    for (name, data) in &bytes {
        fs::write(stage.join(name), data).map_err(|e| fail(format!("Could not write {name}: {e}")))?;
    }
    let had = dir.exists();
    if had {
        fs::rename(&dir, &old).map_err(|e| fail(format!("Could not move the old macros/{cell} aside: {e}. Close programs using it, then save again.")))?;
    }
    if let Err(e) = fs::rename(&stage, &dir) {
        if had {
            let _ = fs::rename(&old, &dir);
        }
        return Err(fail(format!("Could not put macros/{cell} in place: {e}. Close programs using it, then save again.")));
    }
    if had {
        let _ = fs::remove_dir_all(&old);
    }
    Ok(dir)
}

/// Writes `macros/<cell>/` from `{ name: { text } | { base64 } }` into a staging folder, then renames it into place.
#[tauri::command]
pub async fn write_macro(project_dir: String, cell_name: String, files: BTreeMap<String, MacroFile>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || write_in(&project_dir, &cell_name, &files).map(|d| d.display().to_string())).await.map_err(|e| e.to_string())?
}

/// One file of a folder a macro is imported from: text, or the GDS as base64.
#[derive(Serialize, Debug, PartialEq)]
#[serde(untagged)]
pub enum SourceFile {
    Text { text: String },
    Bytes { base64: String },
}

/// The extensions a macro folder's files may have (`MACRO_SOURCE_EXTENSIONS`).
const SOURCE_EXTENSIONS: [&str; 7] = ["gds", "lef", "cdl", "spice", "sp", "lib", "v"];
/// Larger folders are refused: a block's macro is far smaller.
const MAX_SOURCE_BYTES: u64 = 1 << 30;

pub fn source_in(dir: &str) -> Result<BTreeMap<String, SourceFile>, String> {
    let root = crate::versions::validate_project_dir(dir)?;
    if !fs::metadata(&root).is_ok_and(|m| m.is_dir()) {
        return Err(format!("There is no folder {}. Pick the folder holding the macro's GDS, LEF, CDL and Liberty.", root.display()));
    }
    let mut out = BTreeMap::new();
    let mut total = 0u64;
    for entry in fs::read_dir(&root).map_err(|e| format!("Could not list {}: {e}", root.display()))?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
        // Regular files only: a link could lead out of the folder.
        if !SOURCE_EXTENSIONS.contains(&ext.as_str()) || !valid_file_name(&name) || !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let bytes = fs::read(entry.path()).map_err(|e| format!("Could not read {name}: {e}"))?;
        total += bytes.len() as u64;
        if total > MAX_SOURCE_BYTES {
            return Err(format!("{} holds more than 1 GB of macro files. Pick the folder of one macro.", root.display()));
        }
        let file = if ext == "gds" { SourceFile::Bytes { base64: B64.encode(&bytes) } } else { SourceFile::Text { text: String::from_utf8_lossy(&bytes).into_owned() } };
        out.insert(name, file);
    }
    Ok(out)
}

/// The macro files (GDS as base64, the others as text) of a folder a macro hardened elsewhere is imported from.
#[tauri::command]
pub async fn read_macro_source(dir: String) -> Result<BTreeMap<String, SourceFile>, String> {
    tauri::async_runtime::spawn_blocking(move || source_in(&dir)).await.map_err(|e| e.to_string())?
}

// ---------- hardening (latchworks-mcp --harden) ----------

/// How long one hardening run may take before it is stopped.
const HARDEN_LIMIT: Duration = Duration::from_secs(3600);

/// The program that hardens: `LATCHWORKS_MCP_EXE` (tests, a development build), else the MCP
/// server executable in `<resources>/mcp` (tools/build-mcp.ts).
pub fn harden_program(resources: &Path) -> PathBuf {
    match std::env::var_os("LATCHWORKS_MCP_EXE") {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => resources.join("mcp").join(crate::MCP_SERVER),
    }
}

fn harden_failure(step: &str, error: impl Into<String>, fix: &str) -> Value {
    json!({ "ok": false, "step": step, "error": error.into(), "fix": fix })
}

fn harden_cancelled() -> Value {
    json!({ "ok": false, "cancelled": true, "step": "cancelled", "error": "Hardening was cancelled.", "fix": "Harden again when you are ready." })
}

/// The last lines of a log, for a failure's `logTail`.
fn tail(text: &str, lines: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

/// Runs one harden request (`HardenDigitalRequest` with `projectDir`) through `program --harden`
/// and returns its JSON reply; a run stopped by `cancel_jobs` with `job` says `cancelled`.
pub fn harden_in(resources: &Path, program: &Path, mut req: Value, job: Option<&str>) -> Value {
    let Some(obj) = req.as_object_mut() else {
        return harden_failure("input", "The harden request is not a JSON object.", "Harden again from the Foundry tab.");
    };
    let raw = obj.get("projectDir").or_else(|| obj.get("dir")).and_then(Value::as_str).unwrap_or("").to_string();
    let dir = match crate::versions::validate_project_dir(&raw) {
        Ok(d) if d.is_absolute() && d.is_dir() => d,
        Ok(_) => return harden_failure("input", format!("The project folder {raw} does not exist."), "Save the project in a folder (File → Save), then harden again."),
        Err(e) => return harden_failure("input", e, "Save the project in a folder of your own (File → Save), then harden again."),
    };
    obj.remove("dir");
    obj.remove("job");
    obj.insert("projectDir".into(), json!(dir.to_string_lossy()));
    if !program.is_file() {
        return harden_failure(
            "backend",
            format!("This installation has no hardening program ({} is missing).", program.display()),
            "Reinstall Latchworks from https://latchworks.org/download, or harden from a checkout with node tools/cli.ts harden <project> --save.",
        );
    }
    let body = match serde_json::to_vec(&req) {
        Ok(b) => b,
        Err(e) => return harden_failure("input", e.to_string(), "Harden again from the Foundry tab."),
    };
    let n = crate::signoff::RUN.fetch_add(1, Ordering::SeqCst);
    let work = std::env::temp_dir().join(format!("latchworks-harden-{}-{n}", std::process::id()));
    if let Err(e) = fs::create_dir_all(&work) {
        return harden_failure("backend", format!("Could not make a working folder: {e}"), "Free some disk space, then harden again.");
    }
    // Removes the working folder when this returns, and lets `cancel_jobs` find the run.
    let (active, _guard) = crate::signoff::register_run(job, work.clone());
    if active.stop.load(Ordering::SeqCst) {
        return harden_cancelled();
    }
    let (out_file, err_file) = (work.join("reply.json"), work.join("harden.log"));
    let (Ok(out), Ok(err)) = (fs::File::create(&out_file), fs::File::create(&err_file)) else {
        return harden_failure("backend", "Could not write in the working folder.", "Free some disk space, then harden again.");
    };
    let mut cmd = Command::new(program);
    cmd.arg("--harden")
        .env("LATCHWORKS_RESOURCES", resources)
        .env_remove("NODE_OPTIONS")
        .current_dir(&work)
        .stdin(Stdio::piped())
        .stdout(out)
        .stderr(err);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // no console window
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return harden_failure("backend", format!("Could not start {}: {e}", program.display()), "Reinstall Latchworks from https://latchworks.org/download."),
    };
    // The request goes in on a thread of its own and stdin is closed after it, so a program that
    // stops reading can never hold up a cancel. Output goes to files, so no pipe can fill.
    let stdin = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let Some(mut s) = stdin {
            let _ = s.write_all(&body);
        }
    });
    *active.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
    let started = Instant::now();
    let mut timed_out = false;
    let code = loop {
        if active.stop.load(Ordering::SeqCst) {
            if let Some(mut c) = active.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            let _ = writer.join();
            return harden_cancelled();
        }
        let mut guard = active.child.lock().unwrap_or_else(|e| e.into_inner());
        let Some(c) = guard.as_mut() else {
            // Killed by cancel_jobs or cancel_all.
            drop(guard);
            let _ = writer.join();
            return harden_cancelled();
        };
        match c.try_wait() {
            Ok(Some(status)) => {
                *guard = None;
                break status.code();
            }
            Ok(None) if started.elapsed() > HARDEN_LIMIT => {
                if let Some(mut c) = guard.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
                timed_out = true;
                break None;
            }
            Ok(None) => {
                drop(guard);
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                *guard = None;
                return harden_failure("backend", e.to_string(), "Harden again.");
            }
        }
    };
    let _ = writer.join();
    let log = fs::read(&err_file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    if timed_out {
        let mut v = harden_failure("timeout", format!("Hardening took longer than {} minutes and was stopped.", HARDEN_LIMIT.as_secs() / 60), "Harden a smaller block, or raise the utilization, then harden again.");
        v["logTail"] = json!(tail(&log, 20));
        return v;
    }
    let stdout = fs::read(&out_file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    match stdout.lines().rev().find(|l| !l.trim().is_empty()).and_then(|l| serde_json::from_str::<Value>(l).ok()) {
        Some(reply) if reply.get("ok").is_some_and(Value::is_boolean) => reply,
        _ => {
            let exit = code.map(|c| c.to_string()).unwrap_or_else(|| "by a signal".into());
            let mut v = harden_failure(
                "backend",
                format!("The hardening program stopped (exit {exit}) without a result."),
                "Harden again; if it keeps failing, reinstall Latchworks or run node tools/cli.ts harden <project> from a checkout to see why.",
            );
            v["logTail"] = json!(tail(&log, 20));
            v
        }
    }
}

/// Hardens RTL onto the package's standard cells with the bundled `latchworks-mcp --harden`;
/// `cancel_jobs([job])` stops it.
#[tauri::command]
pub async fn harden_digital(app: tauri::AppHandle, req: Value, job: Option<String>) -> Value {
    let resources = match crate::resources_root(&app) {
        Ok(r) => r,
        Err(e) => return harden_failure("backend", e, "Reinstall Latchworks from https://latchworks.org/download."),
    };
    let program = harden_program(&resources);
    tauri::async_runtime::spawn_blocking(move || harden_in(&resources, &program, req, job.as_deref()))
        .await
        .unwrap_or_else(|e| harden_failure("backend", e.to_string(), "Harden again."))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(kind: u8, dt: u8, data: &[u8]) -> Vec<u8> {
        let len = 4 + data.len();
        let mut v = vec![(len >> 8) as u8, (len & 255) as u8, kind, dt];
        v.extend_from_slice(data);
        v
    }

    fn dates(seed: usize) -> Vec<u8> {
        (0..24).map(|i| ((i * 7 + seed) & 255) as u8).collect()
    }

    /// The same stream as the vector computed with core/digital-macro.ts.
    fn gds(seed: usize, pad: usize) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend(rec(0x00, 0x02, &[0, 5]));
        v.extend(rec(0x01, 0x02, &dates(seed)));
        v.extend(rec(0x02, 0x06, b"LIB\0"));
        v.extend(rec(0x05, 0x02, &dates(seed + 3)));
        v.extend(rec(0x06, 0x06, b"TOP\0"));
        v.extend(rec(0x07, 0x00, &[]));
        v.extend(rec(0x04, 0x00, &[]));
        v.extend(std::iter::repeat_n(0u8, pad));
        v
    }

    const LEF: &str = "MACRO TOP\r\nEND TOP\r\n";
    const CDL: &str = ".subckt TOP a\r.ends\n";
    const LIB: &str = "library (x) { }\n";
    /// `computeMacroContentHash` of these files, from core/digital-macro.ts.
    const TS_HASH: &str = "9a07dc6a93c8ebf4cbc4627c766bda25f26b5847e87e23cbaf7e8f83f5038a1f";

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("latchworks-macros-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn files_for(cell: &str, hash: &str, gds_bytes: &[u8]) -> BTreeMap<String, MacroFile> {
        let manifest = serde_json::json!({ "schemaVersion": 1, "cellName": cell, "contentHash": hash, "pdkId": "x", "origin": "imported" });
        let text = |t: &str| MacroFile { text: Some(t.into()), base64: None };
        BTreeMap::from([
            ("macro.json".into(), text(&manifest.to_string())),
            (format!("{cell}.gds"), MacroFile { text: None, base64: Some(B64.encode(gds_bytes)) }),
            (format!("{cell}.lef"), text(LEF)),
            (format!("{cell}.cdl"), text(CDL)),
            (format!("{cell}.lib"), text(LIB)),
            (format!("{cell}.spef"), text("*SPEF\n")),
        ])
    }

    #[test]
    fn canonical_hash_matches_core() {
        let a = gds(1, 0);
        assert_eq!(hex(&canonicalize_gds_for_hash(&a).unwrap()), "0f71b8608082b33069d48befffb019d05d3408fc2afb415f090bc7bfcb55f274");
        assert_eq!(macro_content_hash(&a, LEF.as_bytes(), CDL.as_bytes(), LIB.as_bytes()).unwrap(), TS_HASH);
        // Other dates and padding after ENDLIB hash alike; LF line endings too.
        assert_eq!(macro_content_hash(&gds(9, 6), b"MACRO TOP\nEND TOP\n", CDL.as_bytes(), LIB.as_bytes()).unwrap(), TS_HASH);
        // A geometry byte does not.
        let mut b = gds(1, 0);
        let at = b.windows(4).position(|w| w == b"TOP\0").unwrap();
        b[at] = b'X';
        assert_ne!(macro_content_hash(&b, LEF.as_bytes(), CDL.as_bytes(), LIB.as_bytes()).unwrap(), TS_HASH);
        assert!(canonicalize_gds_for_hash(&a[..a.len() - 4]).is_err());
        assert!(canonicalize_gds_for_hash(&[0, 3, 0, 0]).is_err());
    }

    #[test]
    fn refuses_path_traversal() {
        let dir = temp("traversal");
        let project = dir.to_str().unwrap();
        for bad in ["..", "../x", "a/b", "a\\b", ".hidden", "1abc", "", "x y"] {
            assert!(macro_dir(project, bad).is_err(), "{bad} should be refused");
            assert!(read_in(project, bad, false).is_err(), "{bad} should be refused");
            assert!(write_in(project, bad, &BTreeMap::new()).is_err(), "{bad} should be refused");
        }
        assert!(list_in(&format!("{project}/../{project}")).is_err());
        let mut files = files_for("TOP", TS_HASH, &gds(1, 0));
        files.insert("../evil.v".into(), MacroFile { text: Some("x".into()), base64: None });
        assert!(write_in(project, "TOP", &files).unwrap_err().contains("Refusing"));
        assert!(!dir.join("evil.v").exists());
        #[cfg(unix)]
        {
            let outside = temp("traversal-outside");
            fs::create_dir_all(dir.join("macros")).unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("macros").join("LINKED")).unwrap();
            assert!(read_in(project, "LINKED", true).is_err());
            assert!(list_in(project).unwrap().is_empty());
            let _ = fs::remove_dir_all(outside);
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reads_an_import_folder() {
        let dir = temp("source");
        fs::write(dir.join("TOP.gds"), gds(1, 0)).unwrap();
        fs::write(dir.join("TOP.lef"), LEF).unwrap();
        fs::write(dir.join("notes.txt"), "x").unwrap();
        fs::create_dir_all(dir.join("sub.v")).unwrap();
        let got = source_in(dir.to_str().unwrap()).unwrap();
        assert_eq!(got.keys().cloned().collect::<Vec<_>>(), vec!["TOP.gds".to_string(), "TOP.lef".to_string()]);
        assert_eq!(got["TOP.gds"], SourceFile::Bytes { base64: B64.encode(gds(1, 0)) });
        assert_eq!(got["TOP.lef"], SourceFile::Text { text: LEF.into() });
        assert!(source_in(&format!("{}/../x", dir.display())).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_list_read_round_trip() {
        let dir = temp("roundtrip");
        let project = dir.to_str().unwrap();
        assert!(list_in(project).unwrap().is_empty());
        // A manifest whose hash is not the files' is refused, and nothing is written.
        assert!(write_in(project, "TOP", &files_for("TOP", "0000", &gds(1, 0))).unwrap_err().contains("hash to"));
        assert!(!dir.join("macros").join("TOP").exists());
        write_in(project, "TOP", &files_for("TOP", TS_HASH, &gds(1, 0))).unwrap();
        // Written again over itself (the old copy is moved aside and removed).
        write_in(project, "TOP", &files_for("TOP", TS_HASH, &gds(4, 2))).unwrap();
        let names: Vec<String> = fs::read_dir(dir.join("macros")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["TOP".to_string()], "no staging folder is left");
        let listed = list_in(project).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].files_present && listed[0].hash_ok);
        assert_eq!(listed[0].local_content_hash.as_deref(), Some(TS_HASH));
        assert!(listed[0].signoff.is_none());
        // A sign-off record of these files is kept beside them and listed; one of other files is refused.
        let record = json!({"contentHash": TS_HASH, "pdk": "p", "at": "2026-01-01T00:00:00Z", "checks": [{"check": "drc-magic", "title": "DRC", "status": "ran", "clean": true, "findings": 0, "summary": "clean"}]});
        write_signoff_in(project, "TOP", &record).unwrap();
        assert_eq!(list_in(project).unwrap()[0].signoff.as_ref(), Some(&record));
        let other = json!({"contentHash": "0000", "pdk": "p", "at": "x", "checks": []});
        assert!(write_signoff_in(project, "TOP", &other).unwrap_err().contains("changed during sign-off"));
        assert!(write_signoff_in(project, "TOP", &json!({"contentHash": TS_HASH})).unwrap_err().contains("no contentHash, pdk or date"));
        assert!(write_signoff_in(project, "OTHER", &record).unwrap_err().contains("macros/OTHER/ is missing"));
        assert!(write_signoff_in(project, "../x", &record).is_err());
        let read = read_in(project, "TOP", false).unwrap().unwrap();
        assert_eq!(read.manifest["cellName"], "TOP");
        assert!(read.gds_base64.is_none(), "metadata reads leave the GDS out");
        let with_gds = read_in(project, "TOP", true).unwrap().unwrap();
        assert_eq!(with_gds.gds_base64.as_deref().map(|b| B64.decode(b).unwrap()), Some(gds(4, 2)));
        assert_eq!(serde_json::to_value(&with_gds).unwrap()["gdsBase64"], B64.encode(gds(4, 2)));
        assert!(serde_json::to_value(&read).unwrap().get("gdsBase64").is_none());
        assert_eq!(read.views.get("lef").map(String::as_str), Some(LEF));
        assert_eq!(read.views.get("spef").map(String::as_str), Some("*SPEF\n"));
        assert!(!read.views.contains_key("sdf"));
        assert!(read_in(project, "OTHER", true).unwrap().is_none());
        // A file changed after the manifest was written: listed, but its hash no longer matches.
        fs::write(dir.join("macros/TOP/TOP.lib"), "library (y) { }\n").unwrap();
        let stale = &list_in(project).unwrap()[0];
        assert!(stale.files_present && !stale.hash_ok);
        fs::remove_file(dir.join("macros/TOP/TOP.cdl")).unwrap();
        let broken = &list_in(project).unwrap()[0];
        assert!(!broken.files_present && broken.problem.is_some());
        let _ = fs::remove_dir_all(dir);
    }

    /// Held by the tests that set LATCHWORKS_MCP_EXE.
    static MCP_EXE_ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(unix)]
    #[test]
    fn harden_round_trips_json_through_the_program() {
        let _env = MCP_EXE_ENV.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp("harden-ok");
        let project = dir.join("proj");
        fs::create_dir_all(&project).unwrap();
        let exe = dir.join("latchworks-mcp");
        crate::write_stand_in(
            &exe,
            "#!/bin/sh\n[ \"$1\" = --harden ] || exit 9\nREQ=$(cat)\necho 'progress on stderr' >&2\nprintf '{\"ok\":true,\"top\":\"ctr\",\"resources\":\"%s\",\"request\":%s}\\n' \"$LATCHWORKS_RESOURCES\" \"$REQ\"\n",
        );
        std::env::set_var("LATCHWORKS_MCP_EXE", &exe);
        let program = harden_program(&dir.join("resources"));
        std::env::remove_var("LATCHWORKS_MCP_EXE");
        assert_eq!(program, exe);
        assert_eq!(harden_program(&dir.join("resources")), dir.join("resources").join("mcp").join(crate::MCP_SERVER));

        let req = json!({ "dir": project.to_string_lossy(), "verilog": "module ctr; endmodule", "top": "ctr", "clockMHz": 50, "save": true, "job": "x" });
        let r = harden_in(&dir.join("resources"), &program, req, Some("harden-ok-job"));
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["top"], "ctr");
        assert_eq!(r["resources"], dir.join("resources").to_string_lossy().as_ref());
        assert_eq!(r["request"]["projectDir"], project.to_string_lossy().as_ref());
        assert_eq!(r["request"]["clockMHz"], 50);
        assert!(r["request"].get("dir").is_none() && r["request"].get("job").is_none());

        // A program that dies without a reply, a missing program and a bad folder each say what to do.
        let broken = dir.join("broken");
        crate::write_stand_in(&broken, "#!/bin/sh\ncat >/dev/null\necho 'boom' >&2\nexit 3\n");
        let r = harden_in(&dir, &broken, json!({ "projectDir": project.to_string_lossy() }), None);
        assert_eq!((r["ok"].clone(), r["step"].clone()), (json!(false), json!("backend")));
        assert!(r["error"].as_str().unwrap().contains("exit 3") && r["logTail"].as_str().unwrap().contains("boom"), "{r}");
        let r = harden_in(&dir, &dir.join("none"), json!({ "projectDir": project.to_string_lossy() }), None);
        assert!(r["error"].as_str().unwrap().contains("missing") && r["fix"].as_str().unwrap().contains("Reinstall"), "{r}");
        let r = harden_in(&dir, &exe, json!({ "projectDir": format!("{}/../x", project.display()) }), None);
        assert_eq!(r["step"], "input");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn harden_cancel_kills_a_slow_program() {
        let dir = temp("harden-cancel");
        let project = dir.join("proj");
        fs::create_dir_all(&project).unwrap();
        let exe = dir.join("slow");
        crate::write_stand_in(&exe, "#!/bin/sh\ncat >/dev/null\nexec sleep 60\n");
        let (res, prog, proj) = (dir.clone(), exe.clone(), project.clone());
        let started = Instant::now();
        let run = std::thread::spawn(move || harden_in(&res, &prog, json!({ "projectDir": proj.to_string_lossy() }), Some("harden-cancel-job")));
        std::thread::sleep(Duration::from_millis(400));
        crate::signoff::cancel_jobs(&["harden-cancel-job".into()]);
        let r = run.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(20), "cancel did not stop the program");
        assert_eq!((r["ok"].clone(), r["cancelled"].clone(), r["step"].clone()), (json!(false), json!(true), json!("cancelled")), "{r}");
        // Told to stop before it started: it never runs.
        crate::signoff::cancel_jobs(&["harden-cancel-early".into()]);
        let r = harden_in(&dir, &exe, json!({ "projectDir": project.to_string_lossy() }), Some("harden-cancel-early"));
        assert_eq!(r["cancelled"], true);
        let _ = fs::remove_dir_all(&dir);
    }
}
