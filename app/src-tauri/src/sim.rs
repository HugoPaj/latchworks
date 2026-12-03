// Runs ngspice headless, or the user's own Xyce / VACASK when a cell chooses it.
// Also manages PDK loading (bundled + custom), gm/ID characterization, and active job cleanup.

use crate::signoff::{extra_dirs, plain_name};
use crate::versions::run_command_with_timeout;
use crate::{raw, wire};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

static RUN: AtomicU64 = AtomicU64::new(0);
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);

/// A run in progress, so that it can be watched and stopped.
struct Job {
    stop: AtomicBool,
    dir: PathBuf,
    raw_file: PathBuf,
    started: Instant,
    child: Mutex<Option<Child>>,
}

/// A large result whose signals are fetched as they are needed. Its folder is kept until released.
struct Kept {
    dir: PathBuf,
    raw_file: PathBuf,
    plots: Vec<raw::PlotInfo>,
}

#[derive(Default)]
struct Shared {
    next_active_id: u64,
    active: HashMap<u64, Arc<Job>>,
    jobs: HashMap<String, Arc<Job>>,
    /// Jobs that were told to stop before they had started.
    stopped_early: HashSet<String>,
    results: HashMap<u64, Kept>,
    last_result: u64,
}

fn shared() -> MutexGuard<'static, Shared> {
    static SHARED: OnceLock<Mutex<Shared>> = OnceLock::new();
    SHARED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn eager_bytes() -> u64 {
    std::env::var("LATCHWORKS_EAGER_BYTES").ok().and_then(|v| v.parse().ok()).unwrap_or(wire::EAGER_BYTES)
}

/// A run is stopped after this long. Large circuits legitimately take many minutes.
const RUN_LIMIT: Duration = Duration::from_secs(3600);

/// Windows resource paths arrive as `\\?\C:\...`, which ngspice cannot open.
pub fn plain_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
}

fn slashes(p: &Path) -> String {
    plain_path(p).to_string_lossy().replace('\\', "/")
}

fn user_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn custom_pdks_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("LATCHWORKS_CUSTOM_PDKS_DIR") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    user_home().map(|h| h.join(".latchworks").join("pdks"))
}

pub(crate) fn cache_root() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("LATCHWORKS_CACHE") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    user_home().map(|h| h.join(".cache").join("latchworks"))
}

fn safe_custom_pdk_id(id: &str) -> bool {
    if !plain_name(id) {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else { return false };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_bundled_pdk(root: &Path, id: &str) -> bool {
    if !plain_name(id) {
        return false;
    }
    root.join("pdks").join(id).join("pdk.json").is_file()
}

fn pdk_data_dir(root: &Path, id: &str, version: &str) -> PathBuf {
    if is_bundled_pdk(root, id) {
        return root.join("pdk-data").join(id);
    }
    if let Some(cache) = cache_root() {
        let candidate = cache.join("pdks").join(id).join(version);
        if candidate.exists() {
            return candidate;
        }
    }
    root.join("pdk-data").join(id)
}

pub fn pdk_tech_dir(root: &Path, id: &str) -> Option<PathBuf> {
    if !plain_name(id) {
        return None;
    }
    let bundled = root.join("pdk-data").join(id).join("tech");
    if bundled.is_dir() {
        return Some(bundled);
    }
    if let Ok(pdk) = read_pdk(root, id) {
        let ver = pdk["version"].as_str().unwrap_or("");
        if let Some(cache) = cache_root() {
            let tech = cache.join("pdks").join(id).join(ver).join("tech");
            if tech.is_dir() {
                return Some(tech);
            }
        }
    }
    None
}

fn pdk_models_dir(root: &Path, id: &str) -> PathBuf {
    if let Ok(pdk) = read_pdk(root, id) {
        let ver = pdk["version"].as_str().unwrap_or("");
        return pdk_data_dir(root, id, ver).join("models");
    }
    root.join("pdk-data").join(id).join("models")
}

fn read_pdk(root: &Path, id: &str) -> Result<Value, String> {
    if !plain_name(id) {
        return Err(format!("Invalid PDK id \"{id}\"."));
    }
    let bundled_file = root.join("pdks").join(id).join("pdk.json");
    if bundled_file.is_file() {
        let text = fs::read_to_string(&bundled_file).map_err(|e| format!("Could not read {}: {e}", bundled_file.display()))?;
        return serde_json::from_str(&text).map_err(|e| format!("{} is not valid: {e}", bundled_file.display()));
    }
    if let Some(custom_dir) = custom_pdks_dir() {
        let custom_file = custom_dir.join(id).join("pdk.json");
        if custom_file.is_file() {
            let text = fs::read_to_string(&custom_file).map_err(|e| format!("Could not read {}: {e}", custom_file.display()))?;
            let val: Value = serde_json::from_str(&text).map_err(|e| format!("{} is not valid: {e}", custom_file.display()))?;
            validate_custom_pdk_value(&val)?;
            return Ok(val);
        }
    }
    Err(format!("Could not read {}", bundled_file.display()))
}

fn plugin_paths(root: &Path, pdk: &Value, id: &str) -> Vec<PathBuf> {
    let ver = pdk["version"].as_str().unwrap_or("");
    let data = pdk_data_dir(root, id, ver);
    pdk["simulator"]["ngspice"]["plugins"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|p| p["id"].as_str())
                .filter(|p| plain_name(p))
                .map(|p| data.join("plugins").join(format!("{p}.osdi")))
                .collect()
        })
        .unwrap_or_default()
}

fn pdk_installed(root: &Path, pdk: &Value, id: &str) -> bool {
    let ver = pdk["version"].as_str().unwrap_or("");
    let data = pdk_data_dir(root, id, ver);
    data.join("models").is_dir() && plugin_paths(root, pdk, id).iter().all(|p| p.is_file())
}

pub fn list_pdks(root: &Path) -> Result<Vec<Value>, String> {
    let index = root.join("pdks").join("index.json");
    let text = fs::read_to_string(&index).map_err(|e| format!("Could not read {}: {e}", index.display()))?;
    let ids: Vec<String> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for id in ids {
        let pdk = read_pdk(root, &id)?;
        let installed = pdk_installed(root, &pdk, &id);
        out.push(json!({ "pdk": pdk, "installed": installed, "custom": false }));
    }
    if let Some(custom_dir) = custom_pdks_dir() {
        if let Ok(entries) = fs::read_dir(&custom_dir) {
            let mut custom_ids: Vec<String> = entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|id| safe_custom_pdk_id(id) && !is_bundled_pdk(root, id))
                .collect();
            custom_ids.sort();
            for id in custom_ids {
                let file = custom_dir.join(&id).join("pdk.json");
                let Ok(text) = fs::read_to_string(&file) else { continue };
                let Ok(mut pdk) = serde_json::from_str::<Value>(&text) else { continue };
                if pdk["id"].as_str() != Some(id.as_str()) {
                    continue;
                }
                if validate_custom_pdk_value(&pdk).is_err() {
                    continue;
                }
                fill_custom_pdk_defaults(&mut pdk);
                let installed = pdk_installed(root, &pdk, &id);
                out.push(json!({ "pdk": pdk, "installed": installed, "custom": true }));
            }
        }
    }
    Ok(out)
}

fn is_unsafe_spice_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    if trimmed.starts_with('!') {
        return true;
    }
    let low = trimmed.to_ascii_lowercase();
    [".control", ".shell", ".system"].iter().any(|kw| {
        low.strip_prefix(kw)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
    })
}

fn validate_custom_pdk_value(d: &Value) -> Result<(), String> {
    let obj = d.as_object().ok_or("A PDK package must be a JSON object.")?;
    let mut errors = Vec::new();
    let format = obj.get("format").and_then(|v| v.as_str()).unwrap_or("");
    if !format.starts_with("latchworks.pdk/") {
        errors.push("format: must be \"latchworks.pdk/0\"".to_string());
    }
    let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if !safe_custom_pdk_id(id) {
        errors.push("id: lower-case letters, digits, '.', '_' or '-', starting with a letter or digit".to_string());
    }
    if obj.get("version").and_then(|v| v.as_str()).is_none_or(|s| s.trim().is_empty()) {
        errors.push("version: text required".to_string());
    }
    let Some(manifest) = obj.get("manifest").and_then(|v| v.as_object()) else {
        errors.push("manifest: object required".to_string());
        return Err(errors.join("; "));
    };
    for k in ["name", "foundry", "node", "licence", "upstream", "summary"] {
        if manifest.get(k).and_then(|v| v.as_str()).is_none_or(|s| s.trim().is_empty()) {
            errors.push(format!("manifest.{k}: text required"));
        }
    }
    let supplies = obj.get("supplies").and_then(|v| v.as_object());
    if supplies.is_none_or(|m| m.is_empty()) {
        errors.push("supplies: at least one supply required".to_string());
    } else if let Some(sup) = supplies {
        let def_sup = obj.get("defaultSupply").and_then(|v| v.as_str()).unwrap_or("");
        if !sup.contains_key(def_sup) {
            errors.push("defaultSupply: must name one of the supplies".to_string());
        }
        for (k, s) in sup {
            let nom = s.get("nominal").and_then(|v| v.as_f64());
            let max = s.get("max").and_then(|v| v.as_f64());
            if s.get("label").and_then(|v| v.as_str()).is_none() || nom.is_none() || max.is_none() {
                errors.push(format!("supplies.{k}: {{ label, nominal, max }} required"));
            } else if nom.unwrap() <= 0.0 {
                errors.push(format!("supplies.{k}.nominal: must be above zero"));
            }
        }
    }
    let ng = obj.get("simulator").and_then(|s| s.get("ngspice")).and_then(|v| v.as_object());
    if let Some(ng) = ng {
        if let Some(init) = ng.get("init").and_then(|v| v.as_array()) {
            for l in init {
                if let Some(s) = l.as_str() {
                    if is_unsafe_spice_line(s) {
                        errors.push(format!("simulator.ngspice.init: \"{s}\" runs commands and is not allowed"));
                    }
                }
            }
        }
        let corners = ng.get("corners").and_then(|v| v.as_object());
        if corners.is_none_or(|c| c.is_empty()) {
            errors.push("simulator.ngspice.corners: at least one corner required".to_string());
        } else if let Some(c_map) = corners {
            for (k, c) in c_map {
                if let Some(lines) = c.get("lines").and_then(|v| v.as_array()) {
                    for l in lines {
                        if let Some(s) = l.as_str() {
                            if is_unsafe_spice_line(s) {
                                errors.push(format!("simulator.ngspice.corners.{k}: \"{s}\" runs commands and is not allowed"));
                            }
                        }
                    }
                } else {
                    errors.push(format!("simulator.ngspice.corners.{k}: {{ label, lines }} required"));
                }
            }
            let def_c = ng.get("defaultCorner").and_then(|v| v.as_str()).unwrap_or("");
            if !c_map.contains_key(def_c) {
                errors.push("simulator.ngspice.defaultCorner: must name one of the corners".to_string());
            }
        }
    } else {
        errors.push("simulator.ngspice: object required".to_string());
    }
    if obj.get("devices").and_then(|v| v.as_array()).is_none_or(|a| a.is_empty()) {
        errors.push("devices: at least one device required".to_string());
    }
    if obj.get("defaultDevices").and_then(|v| v.as_object()).is_none() {
        errors.push("defaultDevices: object required".to_string());
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn fill_custom_pdk_defaults(pdk: &mut Value) {
    if let Some(ng) = pdk.pointer_mut("/simulator/ngspice").and_then(|v| v.as_object_mut()) {
        ng.entry("init").or_insert_with(|| json!([]));
        ng.entry("plugins").or_insert_with(|| json!([]));
        ng.entry("minVersion").or_insert_with(|| json!(44));
    }
    if let Some(obj) = pdk.as_object_mut() {
        obj.entry("rules").or_insert_with(|| {
            json!({
                "bulk": {
                    "nmos": { "mustConnectTo": "ground", "fix": "Connect the bulk (B) pin of this NMOS to ground." },
                    "pmos": { "mustConnectTo": "supply", "fix": "Connect the bulk (B) pin of this PMOS to the supply (VDD)." }
                }
            })
        });
        obj.entry("sources").or_insert_with(|| json!([]));
    }
}

/// Validates and persists a custom `pdk.json` under the custom PDKs directory.
pub fn save_custom_pdk(root: &Path, input: Value) -> Result<Value, String> {
    let mut pdk: Value = match input {
        Value::String(s) => serde_json::from_str(&s).map_err(|e| format!("Invalid custom PDK JSON: {e}"))?,
        other => other,
    };
    validate_custom_pdk_value(&pdk).map_err(|e| format!("Invalid custom PDK: {e}"))?;
    fill_custom_pdk_defaults(&mut pdk);
    let id = pdk["id"].as_str().ok_or("Missing PDK id")?.to_string();
    if is_bundled_pdk(root, &id) {
        return Err(format!("Cannot overwrite bundled PDK \"{id}\". Choose a different id."));
    }
    let dir = custom_pdks_dir().ok_or("Could not determine custom PDKs directory")?;
    let target_dir = dir.join(&id);
    fs::create_dir_all(&target_dir).map_err(|e| format!("Could not create {}: {e}", target_dir.display()))?;
    let mut formatted = serde_json::to_string_pretty(&pdk).map_err(|e| e.to_string())?;
    formatted.push('\n');
    fs::write(target_dir.join("pdk.json"), formatted).map_err(|e| format!("Could not save custom PDK: {e}"))?;
    let installed = pdk_installed(root, &pdk, &id);
    Ok(json!({ "pdk": pdk, "installed": installed, "custom": true }))
}

/// Deletes a persisted custom PDK by id. Refuses bundled PDKs and unsafe ids.
pub fn delete_custom_pdk(root: &Path, id: &str) -> Result<Value, String> {
    if !safe_custom_pdk_id(id) {
        return Err(format!("Invalid PDK id \"{id}\": use lower-case letters, digits, '.', '_' or '-', with no path separators."));
    }
    if is_bundled_pdk(root, id) {
        return Err(format!("Cannot delete bundled PDK \"{id}\"."));
    }
    let dir = custom_pdks_dir().ok_or("Could not determine custom PDKs directory")?;
    let target_dir = dir.join(id);
    if !target_dir.exists() {
        return Ok(json!({ "deleted": false }));
    }
    fs::remove_dir_all(&target_dir).map_err(|e| format!("Could not delete custom PDK \"{id}\": {e}"))?;
    Ok(json!({ "deleted": true }))
}

fn ngspice_exe(root: &Path) -> Option<PathBuf> {
    let bin = root.join("ngspice").join("bin");
    ["ngspice_con.exe", "ngspice"].iter().map(|n| bin.join(n)).find(|p| p.is_file())
}

pub(crate) fn fail(message: impl Into<String>, log: impl Into<String>) -> Vec<u8> {
    wire::failure(message, log, false)
}

/// Runs a netlist and returns the result as a binary message (see wire.rs). `job` names
/// the run so that `job_progress` and `cancel_jobs` can refer to it while it is going.
pub fn simulate(root: &Path, pdk_id: &str, netlist: &str, job: Option<&str>) -> Vec<u8> {
    if !plain_name(pdk_id) {
        return fail(format!("Invalid PDK id \"{pdk_id}\"."), "");
    }
    let pdk = match read_pdk(root, pdk_id) {
        Ok(p) => p,
        Err(e) => return fail(e, ""),
    };
    let Some(exe) = ngspice_exe(root) else {
        return fail(format!("Could not start the simulator: ngspice was not found in {}", root.join("ngspice").display()), "");
    };
    let models = slashes(&pdk_models_dir(root, pdk_id));
    let netlist = netlist.replace("{models}", &models);

    let mut init = String::from("* generated by latchworks\nset filetype=binary\n");
    for line in pdk["simulator"]["ngspice"]["init"].as_array().into_iter().flatten().filter_map(|l| l.as_str()) {
        init.push_str(line);
        init.push('\n');
    }
    for plugin in plugin_paths(root, &pdk, pdk_id) {
        init.push_str(&format!("osdi '{}'\n", slashes(&plugin)));
    }

    let (active_id, dir, state) = match start_job(job) {
        Ok(j) => j,
        Err(frame) => return frame,
    };
    let (result, keep) = run_in(&dir, &exe, root, &netlist, &init, &state);
    finish(active_id, job, &dir, result, keep)
}

fn finish(active_id: u64, job: Option<&str>, dir: &Path, result: Vec<u8>, keep: bool) -> Vec<u8> {
    {
        let mut all = shared();
        all.active.remove(&active_id);
        if let Some(name) = job {
            all.jobs.remove(name);
        }
    }
    if !keep {
        let _ = fs::remove_dir_all(dir);
    }
    result
}

/// A fresh working folder and a job that can be watched and stopped.
fn start_job(job: Option<&str>) -> Result<(u64, PathBuf, Arc<Job>), Vec<u8>> {
    let dir = std::env::temp_dir().join(format!("latchworks-run-{}-{}", std::process::id(), RUN.fetch_add(1, Ordering::Relaxed)));
    fs::create_dir_all(&dir).map_err(|e| fail(format!("Could not create a working folder: {e}"), ""))?;
    let state = Arc::new(Job {
        stop: AtomicBool::new(false),
        dir: dir.clone(),
        raw_file: dir.join("out.raw"),
        started: Instant::now(),
        child: Mutex::new(None),
    });
    let mut all = shared();
    all.next_active_id += 1;
    let active_id = all.next_active_id;
    all.active.insert(active_id, state.clone());
    if let Some(name) = job {
        if all.stopped_early.remove(name) {
            state.stop.store(true, Ordering::SeqCst);
        }
        all.jobs.insert(name.to_string(), state.clone());
    }
    Ok((active_id, dir, state))
}

fn find_program(env_var: &str, names: &[&str]) -> Option<PathBuf> {
    if let Ok(p) = std::env::var(env_var) {
        if !p.is_empty() {
            let p = PathBuf::from(p);
            return p.is_file().then_some(p);
        }
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(extra_dirs())
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
}

fn probe_version(exe: &Path, arg: &str) -> Option<String> {
    let mut cmd = Command::new(exe);
    cmd.arg(arg);
    let (_ok, stdout, stderr) = run_command_with_timeout(cmd, VERSION_TIMEOUT, true)?;
    let bytes = if stdout.is_empty() { &stderr } else { &stdout };
    let line = String::from_utf8_lossy(bytes).lines().next().unwrap_or("").trim().to_string();
    (!line.is_empty()).then_some(line)
}

// ---------- Xyce ----------

/// Xyce's harmonic balance table (the raw file does not carry it); the UI reads it.
pub const XYCE_HB_FD_FILE: &str = "circuit.cir.HB.FD.prn";
pub const XYCE_HB_TD_FILE: &str = "circuit.cir.HB.TD.prn";
pub const XYCE_NOISE_FILE: &str = "circuit.cir.NOISE.prn";

/// Xyce: LATCHWORKS_XYCE, else the Xyce add-on (src/addons.rs), else `Xyce` / `xyce` on PATH.
pub fn find_xyce() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["Xyce.exe", "xyce.exe"] } else { &["Xyce", "xyce"] };
    if std::env::var("LATCHWORKS_XYCE").map(|v| v.is_empty()).unwrap_or(true) {
        if let Some(a) = crate::addons::addon_launch("xyce") {
            return Some(a.program);
        }
    }
    find_program("LATCHWORKS_XYCE", names)
}

/// Whether Xyce is there, where, and the first line of `Xyce -v`.
pub fn xyce_info() -> Value {
    let Some(exe) = find_xyce() else {
        return json!({ "available": false });
    };
    let version = probe_version(&exe, "-v");
    json!({ "available": true, "command": exe.to_string_lossy(), "version": version })
}

/// Runs a netlist already rewritten for Xyce (the UI does that) on the user's Xyce.
pub fn simulate_xyce(root: &Path, pdk_id: &str, netlist: &str, job: Option<&str>) -> Vec<u8> {
    if !plain_name(pdk_id) {
        return fail(format!("Invalid PDK id \"{pdk_id}\"."), "");
    }
    let Some(exe) = find_xyce() else {
        return fail(
            "Xyce is not installed (no Xyce program on PATH). Install the Xyce add-on (Tools → Add-ons), or install it from https://xyce.sandia.gov/downloads/ and put Xyce on PATH or set LATCHWORKS_XYCE to the program. Or choose ngspice under Simulate → Analyses → Advanced → Engine.",
            "",
        );
    };
    let models = slashes(&pdk_models_dir(root, pdk_id));
    let netlist = netlist.replace("{models}", &models);
    let (active_id, dir, state) = match start_job(job) {
        Ok(j) => j,
        Err(frame) => return frame,
    };
    let (result, keep) = match run_xyce(&dir, &exe, &netlist, &state) {
        Ok(done) => done,
        Err(frame) => (frame, false),
    };
    finish(active_id, job, &dir, result, keep)
}

/// Xyce's arguments: `-r out.raw` except for .HB and .LIN runs, which Xyce stops on
/// ("-r and -a outputs are not supported for ... .HB, .LIN", OutputMgr::prepareOutput).
pub fn xyce_args(netlist: &str) -> Vec<&'static str> {
    if xyce_has(netlist, ".hb") || xyce_has(netlist, ".lin") {
        vec!["circuit.cir"]
    } else {
        vec!["-r", "out.raw", "circuit.cir"]
    }
}

/// Whether a netlist has a line starting with the dot command `cmd` (".hb", ".lin").
fn xyce_has(netlist: &str, cmd: &str) -> bool {
    netlist.lines().any(|l| {
        let l = l.trim_start().to_ascii_lowercase();
        l.starts_with(cmd) && l[cmd.len()..].chars().next().map_or(true, |c| c.is_whitespace())
    })
}

/// The text tables beside the raw file the UI reads (core/simulators.ts): harmonic balance in the
/// frequency and time domain, the noise table and a .LIN run's Touchstone files.
fn xyce_text_files(dir: &Path) -> serde_json::Map<String, Value> {
    let mut files = serde_json::Map::new();
    for name in [XYCE_HB_FD_FILE, XYCE_HB_TD_FILE, XYCE_NOISE_FILE] {
        if let Ok(t) = fs::read_to_string(dir.join(name)) {
            files.insert(name.to_string(), Value::String(t));
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let low = name.to_ascii_lowercase();
            let is_sp = low.strip_prefix("circuit.cir.s").and_then(|r| r.strip_suffix('p')).map_or(false, |n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
            if is_sp {
                if let Ok(t) = fs::read_to_string(e.path()) {
                    files.insert(name, Value::String(t));
                }
            }
        }
    }
    files
}

fn run_xyce(dir: &Path, exe: &Path, netlist: &str, job: &Job) -> Result<(Vec<u8>, bool), Vec<u8>> {
    fs::write(dir.join("circuit.cir"), netlist).map_err(|e| fail(format!("Could not write the netlist: {e}"), ""))?;
    let log_file = fs::File::create(dir.join("out.log")).map_err(|e| fail(format!("Could not write the log: {e}"), ""))?;
    let log_err = log_file.try_clone().map_err(|e| fail(format!("Could not write the log: {e}"), ""))?;
    let mut cmd = Command::new(exe);
    cmd.args(xyce_args(netlist)).current_dir(dir).stdin(Stdio::null()).stdout(Stdio::from(log_file)).stderr(Stdio::from(log_err));
    let (status, stopped, seconds) = wait_for(cmd, job)?;
    let log = fs::read_to_string(dir.join("out.log")).unwrap_or_default();
    let raw_file = if xyce_has(netlist, ".lin") { dir.join("circuit.cir.raw") } else { dir.join("out.raw") };
    if stopped {
        return Err(wire::failure("Stopped.", log, true));
    }
    let Some(status) = status else {
        return Err(fail("The simulation took too long and was stopped", log));
    };
    if !status.success() {
        return Err(fail(format!("Xyce failed ({status}). Its log says why; a model card that Xyce cannot read is the usual cause."), log));
    }
    let texts = xyce_text_files(dir);
    let files = if texts.is_empty() { None } else { Some(Value::Object(texts)) };
    if raw_file.is_file() && raw::scan(&raw_file).map(|p| !p.is_empty()).unwrap_or(false) {
        // Everything at once: an Xyce result is not fetched piece by piece.
        let (frame, _) = result_frame(dir, &raw_file, log.clone(), seconds, false, u64::MAX).map_err(|e| fail(e, log.clone()))?;
        let Some(files) = files else { return Ok((frame, false)) };
        let (mut header, columns) = wire::decode(&frame).map_err(|e| fail(e, log.clone()))?;
        header["files"] = files;
        return Ok((rebuild(&header, &columns), false));
    }
    match files {
        Some(files) => Ok((wire::frame(&json!({ "ok": true, "log": log, "seconds": seconds, "plots": [], "result": null, "columns": [], "files": files }), 0).0, false)),
        None => Err(fail("Xyce wrote no results. Check its log for the reason.", log)),
    }
}

// ---------- VACASK ----------

/// The user's own VACASK: LATCHWORKS_VACASK, or `vacask` on PATH. Latchworks does not bundle it.
pub fn find_vacask() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["vacask.exe"] } else { &["vacask"] };
    find_program("LATCHWORKS_VACASK", names)
}

/// Whether VACASK is installed, where, and the first line of `vacask --version`.
pub fn vacask_info() -> Value {
    let Some(exe) = find_vacask() else {
        return json!({ "available": false });
    };
    let version = probe_version(&exe, "--version");
    json!({ "available": true, "command": exe.to_string_lossy(), "version": version })
}

fn extract_vacask_analysis_name(netlist: &str) -> String {
    for line in netlist.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() == Some("analysis") {
            if let Some(name) = parts.next() {
                if plain_name(name) {
                    return name.to_string();
                }
            }
        }
    }
    "op1".to_string()
}

/// Runs a VACASK netlist (adapted in the UI or caller) using the user's VACASK binary.
pub fn simulate_vacask(root: &Path, pdk_id: &str, netlist: &str, job: Option<&str>) -> Vec<u8> {
    if !plain_name(pdk_id) {
        return fail(format!("Invalid PDK id \"{pdk_id}\"."), "");
    }
    let Some(exe) = find_vacask() else {
        return fail(
            "VACASK is not installed (no `vacask` program on PATH). Get it from https://codeberg.org/arpadbuermen/VACASK and put `vacask` on PATH, or set LATCHWORKS_VACASK to its full path.",
            "",
        );
    };
    let models = slashes(&pdk_models_dir(root, pdk_id));
    let netlist = netlist.replace("{models}", &models);
    let (active_id, dir, state) = match start_job(job) {
        Ok(j) => j,
        Err(frame) => return frame,
    };
    let (result, keep) = match run_vacask(&dir, &exe, &netlist, &state) {
        Ok(done) => done,
        Err(frame) => (frame, false),
    };
    finish(active_id, job, &dir, result, keep)
}

fn run_vacask(dir: &Path, exe: &Path, netlist: &str, job: &Job) -> Result<(Vec<u8>, bool), Vec<u8>> {
    fs::write(dir.join("circuit.cir"), netlist).map_err(|e| fail(format!("Could not write the netlist: {e}"), ""))?;
    let log_file = fs::File::create(dir.join("out.log")).map_err(|e| fail(format!("Could not write the log: {e}"), ""))?;
    let log_err = log_file.try_clone().map_err(|e| fail(format!("Could not write the log: {e}"), ""))?;
    let mut cmd = Command::new(exe);
    cmd.arg("circuit.cir").current_dir(dir).stdin(Stdio::null()).stdout(Stdio::from(log_file)).stderr(Stdio::from(log_err));
    let (status, stopped, seconds) = wait_for(cmd, job)?;
    let log = fs::read_to_string(dir.join("out.log")).unwrap_or_default();
    if stopped {
        return Err(wire::failure("Stopped.", log, true));
    }
    let Some(status) = status else {
        return Err(fail("The simulation took too long and was stopped", log));
    };
    if !status.success() {
        return Err(fail(format!("VACASK failed ({status})"), log));
    }
    let expected = dir.join(format!("{}.raw", extract_vacask_analysis_name(netlist)));
    let raw_file = if expected.is_file() {
        expected
    } else {
        fs::read_dir(dir)
            .ok()
            .and_then(|entries| {
                entries
                    .flatten()
                    .map(|e| e.path())
                    .find(|p| p.extension().and_then(|e| e.to_str()) == Some("raw") && p.is_file())
            })
            .unwrap_or(expected)
    };
    if !raw_file.is_file() {
        return Err(fail("VACASK wrote no results. Check its log for the reason.", log));
    }
    result_frame(dir, &raw_file, log.clone(), seconds, false, eager_bytes()).map_err(|e| fail(e, log))
}

/// A message from a header and its columns, in order.
fn rebuild(header: &Value, columns: &[Vec<f64>]) -> Vec<u8> {
    let total: usize = columns.iter().map(|c| c.len() * 8).sum();
    let (mut frame, mut at) = wire::frame(header, total);
    for c in columns {
        for v in c {
            frame[at..at + 8].copy_from_slice(&v.to_le_bytes());
            at += 8;
        }
    }
    frame
}

/// Starts a program and waits for it, stopping it when the job is stopped or runs too long.
/// Returns its exit status (None when it was killed), whether the user stopped it, and the seconds it took.
fn wait_for(mut cmd: Command, job: &Job) -> Result<(Option<std::process::ExitStatus>, bool, f64), Vec<u8>> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let started = Instant::now();
    let child = cmd.spawn().map_err(|e| fail(format!("Could not start the simulator: {e}"), ""))?;
    *job.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
    let mut stopped = false;
    let status = loop {
        if job.stop.load(Ordering::SeqCst) {
            let mut guard = job.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = guard.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            stopped = true;
            break None;
        }
        let step = {
            let mut guard = job.child.lock().unwrap_or_else(|e| e.into_inner());
            let Some(c) = guard.as_mut() else {
                stopped = true;
                break None;
            };
            match c.try_wait() {
                Ok(Some(s)) => {
                    *guard = None;
                    Ok(Some(s))
                }
                Ok(None) if started.elapsed() > RUN_LIMIT => {
                    let mut c = guard.take().unwrap();
                    let _ = c.kill();
                    let _ = c.wait();
                    Ok(None)
                }
                Ok(None) => Err(false),
                Err(_) => {
                    *guard = None;
                    Err(true)
                }
            }
        };
        match step {
            Ok(Some(s)) => break Some(s),
            Ok(None) => break None,
            Err(true) => break None,
            Err(false) => std::thread::sleep(Duration::from_millis(15)),
        }
    };
    Ok((status, stopped, started.elapsed().as_secs_f64()))
}

/// The message for what a run wrote, and whether its folder must be kept for later requests.
pub(crate) fn result_frame(dir: &Path, raw_file: &Path, log: String, seconds: f64, partial: bool, limit: u64) -> Result<(Vec<u8>, bool), String> {
    let plots = raw::scan(raw_file)?;
    if plots.is_empty() {
        return Err("The simulator produced no results".into());
    }
    let lazy = plots.iter().map(|p| p.bytes()).sum::<u64>() > limit;
    // Small plots (an operating point beside a long transient) always go whole.
    let wanted: Vec<Vec<usize>> = plots.iter().map(|p| if lazy && p.bytes() > wire::SMALL_PLOT_BYTES.min(limit) { vec![0] } else { (0..p.vars.len()).collect() }).collect();
    let id = if lazy {
        let mut all = shared();
        all.last_result += 1;
        Some(all.last_result)
    } else {
        None
    };
    let mut header = json!({
        "ok": true,
        "log": log,
        "seconds": seconds,
        "plots": plots.iter().map(|p| json!({ "name": p.name, "vars": p.vars.iter().map(|(n, t)| json!({ "name": n, "type": t })).collect::<Vec<_>>(), "points": p.points, "complex": p.complex })).collect::<Vec<_>>(),
        "result": id,
        "columns": column_list(&plots, &wanted),
    });
    if partial {
        header["partial"] = Value::Bool(true);
    }
    let frame = fill(raw_file, &plots, &wanted, &header)?;
    if let Some(id) = id {
        shared().results.insert(id, Kept { dir: dir.to_path_buf(), raw_file: raw_file.to_path_buf(), plots });
    }
    Ok((frame, lazy))
}

/// The `columns` entry of a header: per chosen variable the real parts, then the imaginary parts.
fn column_list(plots: &[raw::PlotInfo], wanted: &[Vec<usize>]) -> Vec<Value> {
    let mut out = Vec::new();
    for (pi, vars) in wanted.iter().enumerate() {
        for v in vars {
            out.push(json!({ "plot": pi, "variable": v, "length": plots[pi].points }));
            if plots[pi].complex {
                out.push(json!({ "plot": pi, "variable": v, "imag": true, "length": plots[pi].points }));
            }
        }
    }
    out
}

fn fill(raw_file: &Path, plots: &[raw::PlotInfo], wanted: &[Vec<usize>], header: &Value) -> Result<Vec<u8>, String> {
    let total: usize = wanted.iter().enumerate().map(|(pi, vars)| vars.len() * plots[pi].column_bytes()).sum();
    let (mut frame, mut at) = wire::frame(header, total);
    for (pi, vars) in wanted.iter().enumerate() {
        let n = vars.len() * plots[pi].column_bytes();
        raw::copy_columns(raw_file, &plots[pi], vars, &mut frame[at..at + n])?;
        at += n;
    }
    Ok(frame)
}

/// Signals of a kept result that were not sent with it.
pub fn result_columns(result: u64, plot: usize, vars: &[usize]) -> Result<Vec<u8>, String> {
    let (raw_file, plots) = {
        let all = shared();
        let kept = all.results.get(&result).ok_or("That result is no longer available. Simulate again.")?;
        (kept.raw_file.clone(), kept.plots.clone())
    };
    if plot >= plots.len() {
        return Err("No such plot in the result".into());
    }
    let wanted: Vec<Vec<usize>> = (0..plots.len()).map(|i| if i == plot { vars.to_vec() } else { Vec::new() }).collect();
    fill(&raw_file, &plots, &wanted, &json!({ "ok": true, "columns": column_list(&plots, &wanted) }))
}

/// The UI no longer shows these results: delete their folders.
pub fn release_results(ids: &[u64]) {
    let gone: Vec<Kept> = {
        let mut all = shared();
        ids.iter().filter_map(|id| all.results.remove(id)).collect()
    };
    for kept in gone {
        let _ = fs::remove_dir_all(kept.dir);
    }
}

/// Deletes every kept result; called when the app closes.
pub fn release_all() {
    let ids: Vec<u64> = shared().results.keys().copied().collect();
    release_results(&ids);
}

/// Cancels and kills all active simulation jobs and deletes their temp folders; called on app exit.
pub fn cancel_all() {
    let jobs: Vec<Arc<Job>> = shared().active.values().cloned().collect();
    for job in jobs {
        job.stop.store(true, Ordering::SeqCst);
        let mut guard = job.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut c) = guard.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        let _ = fs::remove_dir_all(&job.dir);
    }
}

/// Stops running jobs. Their `simulate` calls then return, with what had been calculated where there is any.
pub fn cancel_jobs(names: &[String]) {
    let mut all = shared();
    for name in names {
        match all.jobs.get(name) {
            Some(job) => job.stop.store(true, Ordering::SeqCst),
            None => {
                // The request to stop can arrive before the run has been set up.
                if all.stopped_early.len() > 256 {
                    all.stopped_early.clear();
                }
                all.stopped_early.insert(name.clone());
            }
        }
    }
}

/// How far a running job has got: seconds since it started and, once the simulator writes
/// points, the analysis and its latest sweep value (time, for a transient run).
pub fn job_progress(name: &str) -> Value {
    let Some(job) = shared().jobs.get(name).cloned() else { return Value::Null };
    let mut out = json!({ "seconds": job.started.elapsed().as_secs_f64(), "plot": null, "value": null });
    if let Some(last) = raw::scan(&job.raw_file).ok().and_then(|mut plots| plots.pop()) {
        out["value"] = if last.partial { json!(raw::last_sweep_value(&job.raw_file, &last)) } else { Value::Null };
        out["plot"] = json!(last.name);
    }
    out
}

fn run_in(dir: &Path, exe: &Path, root: &Path, netlist: &str, init: &str, job: &Job) -> (Vec<u8>, bool) {
    match run_checked(dir, exe, root, netlist, init, job) {
        Ok(done) => done,
        Err(frame) => (frame, false),
    }
}

fn run_checked(dir: &Path, exe: &Path, root: &Path, netlist: &str, init: &str, job: &Job) -> Result<(Vec<u8>, bool), Vec<u8>> {
    if let Err(e) = fs::write(dir.join("circuit.cir"), netlist).and_then(|_| fs::write(dir.join(".spiceinit"), init)) {
        return Err(fail(format!("Could not write the netlist: {e}"), ""));
    }
    #[cfg(unix)]
    {
        // Some package formats drop the executable bit from bundled files.
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(exe) {
            if meta.permissions().mode() & 0o111 == 0 {
                let _ = fs::set_permissions(exe, fs::Permissions::from_mode(0o755));
            }
        }
    }
    let mut cmd = Command::new(exe);
    cmd.args(["-b", "-r", "out.raw", "-o", "out.log", "circuit.cir"])
        .current_dir(dir)
        // Our own (empty) system init: the stock one loads code models from absolute paths.
        .env("SPICE_SCRIPTS", root.join("ngspice").join("scripts"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let (status, stopped, seconds) = wait_for(cmd, job)?;
    let log = fs::read_to_string(dir.join("out.log")).unwrap_or_default();
    let raw_file = dir.join("out.raw");
    if stopped {
        // A stopped run keeps what the simulator had written, when that is enough to draw.
        let drawable = raw::scan(&raw_file).map(|plots| plots.iter().any(|p| p.points >= 2)).unwrap_or(false);
        if !drawable {
            return Err(wire::failure("Stopped.", log, true));
        }
        return result_frame(dir, &raw_file, log.clone(), seconds, true, eager_bytes()).map_err(|e| fail(e, log));
    }
    let Some(status) = status else {
        return Err(fail("The simulation took too long and was stopped", log));
    };
    if !status.success() || !raw_file.is_file() {
        return Err(fail(format!("ngspice failed ({status})"), log));
    }
    result_frame(dir, &raw_file, log.clone(), seconds, false, eager_bytes()).map_err(|e| fail(e, log))
}

// ---------- gm/ID characterization & inverse sizing ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterizeGmidReq {
    pdk_id: String,
    device: String,
    length: Option<f64>,
    vds: Option<f64>,
    corner: Option<String>,
    temp: Option<f64>,
    w: Option<f64>,
    steps: Option<usize>,
    target_gmid: Option<f64>,
    target_id: Option<f64>,
    target_gm: Option<f64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GmidPoint {
    vgs: f64,
    id: f64,
    id_per_w: f64,
    gm: f64,
    gds: f64,
    gm_id: f64,
    gm_ro: f64,
    vov: f64,
    ft: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GmidTable {
    pdk_id: String,
    device_id: String,
    l: f64,
    vds: f64,
    corner: String,
    points: Vec<GmidPoint>,
    w_ref: f64,
    source: &'static str,
    /// fT comes from an oxide estimate, not the models: the package declares no `cgg`.
    ft_estimated: bool,
    vth: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GmidSizing {
    /// Total width of one instance across its fingers (the package's `w`), µm.
    w: f64,
    l: f64,
    fingers: usize,
    w_finger: f64,
    m: usize,
    /// The parameters to put on the part, by the package's own names.
    params: serde_json::Map<String, Value>,
    id: f64,
    gm: f64,
    gm_id: f64,
    ro: f64,
    gm_ro: f64,
    vov: f64,
    vgs: f64,
    ft: f64,
    ft_estimated: bool,
    id_per_w: f64,
    warnings: Vec<String>,
}

fn fmt_num(v: f64) -> String {
    let s = format!("{v:.6e}");
    // Parse back and format compactly with ~6 sig digits, matching core/expr.ts fmt()
    let _ = s;
    let rounded: f64 = format!("{v:.5e}").parse().unwrap_or(v);
    if rounded == 0.0 {
        "0".to_string()
    } else {
        let abs = rounded.abs();
        if (1e-4..1e6).contains(&abs) {
            let text = format!("{rounded:.6}");
            text.trim_end_matches('0').trim_end_matches('.').to_string()
        } else {
            format!("{rounded}")
        }
    }
}

fn precision_round(v: f64, sig: usize) -> f64 {
    if v == 0.0 || !v.is_finite() {
        return v;
    }
    let mag = v.abs().log10().floor();
    let pow = 10f64.powf((sig as f64) - 1.0 - mag);
    (v * pow).round() / pow
}

fn clamp_param(def: Option<&Value>, v: f64) -> f64 {
    let Some(def) = def.and_then(|d| d.as_object()) else {
        return v;
    };
    if let Some(choices) = def.get("choices").and_then(|c| c.as_array()) {
        let nums: Vec<f64> = choices.iter().filter_map(|x| x.as_f64()).collect();
        if !nums.is_empty() {
            return nums
                .into_iter()
                .min_by(|a, b| (a - v).abs().partial_cmp(&(b - v).abs()).unwrap_or(std::cmp::Ordering::Equal))
                .unwrap_or(v);
        }
    }
    let mut x = v;
    if let Some(min) = def.get("min").and_then(|m| m.as_f64()) {
        x = x.max(min);
    }
    if let Some(max) = def.get("max").and_then(|m| m.as_f64()) {
        x = x.min(max);
    }
    if def.get("integer").and_then(|b| b.as_bool()) == Some(true) {
        x = x.round();
    } else if let Some(step) = def.get("step").and_then(|s| s.as_f64()).filter(|s| *s > 0.0) {
        x = (x / step).round() * step;
        if let Some(min) = def.get("min").and_then(|m| m.as_f64()) {
            if x < min - 1e-12 {
                x += step;
            }
        }
        if let Some(max) = def.get("max").and_then(|m| m.as_f64()) {
            if x > max + 1e-12 {
                x -= step;
            }
        }
        x = precision_round(x, 10);
    }
    x
}

fn min_of(def: Option<&Value>, fallback: f64) -> f64 {
    let Some(def) = def.and_then(|d| d.as_object()) else {
        return fallback;
    };
    if let Some(choices) = def.get("choices").and_then(|c| c.as_array()) {
        let mut nums = choices.iter().filter_map(|x| x.as_f64());
        if let Some(first) = nums.next() {
            return nums.fold(first, f64::min);
        }
    }
    def.get("min")
        .or_else(|| def.get("default"))
        .and_then(|v| v.as_f64())
        .unwrap_or(fallback)
}

fn reference_width(dev: &Value) -> f64 {
    let w = dev.get("params").and_then(|p| p.get("w"));
    let w_min = min_of(w, 1.0);
    let w_max = w.and_then(|d| d.get("max")).and_then(|m| m.as_f64()).unwrap_or(10.0);
    clamp_param(w, (w_min * 10.0).max(w_max.min(5.0)))
}

#[derive(Clone, Debug, PartialEq)]
enum ExprTok {
    Num(f64),
    Ident(String),
    Op(char),
    LParen,
    RParen,
    Comma,
}

fn eval_spice_expr(src: &str, vars: &HashMap<String, f64>) -> Result<f64, String> {
    let mut toks = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
        } else if b.is_ascii_digit() || b == b'.' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
                i += 1;
                if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                    i += 1;
                }
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
            }
            let num: f64 = src[start..i].parse().map_err(|_| format!("Bad number in {src}"))?;
            toks.push(ExprTok::Num(num));
        } else if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            toks.push(ExprTok::Ident(src[start..i].to_string()));
        } else if matches!(b, b'+' | b'-' | b'*' | b'/') {
            toks.push(ExprTok::Op(b as char));
            i += 1;
        } else if b == b'(' {
            toks.push(ExprTok::LParen);
            i += 1;
        } else if b == b')' {
            toks.push(ExprTok::RParen);
            i += 1;
        } else if b == b',' {
            toks.push(ExprTok::Comma);
            i += 1;
        } else {
            return Err(format!("Cannot parse expression: {src}"));
        }
    }

    struct Parser<'a> {
        toks: &'a [ExprTok],
        pos: usize,
        vars: &'a HashMap<String, f64>,
        src: &'a str,
    }
    impl<'a> Parser<'a> {
        fn peek(&self) -> Option<&ExprTok> {
            self.toks.get(self.pos)
        }
        fn primary(&mut self) -> Result<f64, String> {
            let tok = self.toks.get(self.pos).cloned().ok_or_else(|| format!("Unexpected end of {}", self.src))?;
            self.pos += 1;
            match tok {
                ExprTok::LParen => {
                    let v = self.sum()?;
                    if self.peek() != Some(&ExprTok::RParen) {
                        return Err(format!("Expected ')' in {}", self.src));
                    }
                    self.pos += 1;
                    Ok(v)
                }
                ExprTok::Op('-') => Ok(-self.primary()?),
                ExprTok::Op('+') => self.primary(),
                ExprTok::Num(n) => Ok(n),
                ExprTok::Ident(name) => {
                    if self.peek() == Some(&ExprTok::LParen) {
                        self.pos += 1;
                        let mut args = Vec::new();
                        if self.peek() != Some(&ExprTok::RParen) {
                            args.push(self.sum()?);
                            while self.peek() == Some(&ExprTok::Comma) {
                                self.pos += 1;
                                args.push(self.sum()?);
                            }
                        }
                        if self.peek() != Some(&ExprTok::RParen) {
                            return Err(format!("Expected ')' in {}", self.src));
                        }
                        self.pos += 1;
                        let a0 = args.first().copied().unwrap_or(0.0);
                        let a1 = args.get(1).copied().unwrap_or(0.0);
                        let val = match name.as_str() {
                            "int" => a0.trunc(),
                            "floor" => a0.floor(),
                            "ceil" => a0.ceil(),
                            "min" => args.into_iter().reduce(f64::min).unwrap_or(0.0),
                            "max" => args.into_iter().reduce(f64::max).unwrap_or(0.0),
                            "abs" => a0.abs(),
                            "sqrt" => a0.sqrt(),
                            "exp" => a0.exp(),
                            "ln" => a0.ln(),
                            "log10" => a0.log10(),
                            "pow" => a0.powf(a1),
                            "db" => 20.0 * a0.abs().log10(),
                            _ => return Err(format!("Unknown function \"{name}\" in {}", self.src)),
                        };
                        Ok(val)
                    } else {
                        self.vars.get(&name).copied().ok_or_else(|| format!("Unknown variable \"{name}\" in {}", self.src))
                    }
                }
                _ => Err(format!("Unexpected token in {}", self.src)),
            }
        }
        fn product(&mut self) -> Result<f64, String> {
            let mut v = self.primary()?;
            while let Some(ExprTok::Op(op @ ('*' | '/'))) = self.peek().cloned() {
                self.pos += 1;
                let r = self.primary()?;
                v = if op == '*' { v * r } else { v / r };
            }
            Ok(v)
        }
        fn sum(&mut self) -> Result<f64, String> {
            let mut v = self.product()?;
            while let Some(ExprTok::Op(op @ ('+' | '-'))) = self.peek().cloned() {
                self.pos += 1;
                let r = self.product()?;
                v = if op == '+' { v + r } else { v - r };
            }
            Ok(v)
        }
    }

    let mut p = Parser { toks: &toks, pos: 0, vars, src };
    let v = p.sum()?;
    if p.pos != toks.len() || !v.is_finite() {
        return Err(format!("Invalid expression result in {src}"));
    }
    Ok(v)
}

fn find_mos_device<'a>(pdk: &'a Value, ref_id: &str) -> Result<&'a Value, String> {
    let target_id = pdk["defaultDevices"][ref_id].as_str().unwrap_or(ref_id);
    let dev = pdk["devices"]
        .as_array()
        .and_then(|arr| arr.iter().find(|d| d["id"].as_str() == Some(target_id)))
        .ok_or_else(|| format!("PDK has no device \"{ref_id}\""))?;
    let kind = dev["kind"].as_str().unwrap_or("");
    if kind != "nmos" && kind != "pmos" {
        return Err(format!("{} is not a MOS transistor; gm/ID sizing needs an NMOS or PMOS.", dev["label"].as_str().unwrap_or(target_id)));
    }
    if dev["params"]["w"].is_null() || dev["params"]["l"].is_null() {
        return Err(format!("{} has no width and length parameters.", dev["label"].as_str().unwrap_or(target_id)));
    }
    Ok(dev)
}

fn resolve_model_set_lines(pdk: &Value, dev: &Value, corner: &str) -> Vec<String> {
    let sets = &pdk["simulator"]["ngspice"]["modelSets"];
    let mut done = HashSet::new();
    let mut out = Vec::new();
    fn visit(sets: &Value, name: &str, corner: &str, trail: &mut Vec<String>, done: &mut HashSet<String>, out: &mut Vec<String>) {
        if done.contains(name) || trail.iter().any(|t| t == name) {
            return;
        }
        let Some(set) = sets.get(name) else { return };
        trail.push(name.to_string());
        if let Some(reqs) = set["requires"].as_array() {
            for r in reqs.iter().filter_map(|v| v.as_str()) {
                visit(sets, r, corner, trail, done, out);
            }
        }
        trail.pop();
        done.insert(name.to_string());
        for l in set["lines"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
            out.push(l.to_string());
        }
        for l in set["corners"][corner].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
            out.push(l.to_string());
        }
    }
    let mut trail = Vec::new();
    for m in dev["models"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        visit(sets, m, corner, &mut trail, &mut done, &mut out);
    }
    out
}

fn expand_device_spice(dev: &Value, vars: &HashMap<String, f64>, pin_map: &HashMap<String, &str>) -> Result<String, String> {
    let tmpl = dev["spice"].as_str().ok_or("Device missing spice template")?;
    let mut out = String::with_capacity(tmpl.len());
    let mut rest = tmpl;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let close = after.find('}').ok_or("Unclosed '{' in device spice template")?;
        let body = &after[..close];
        if body == "name" {
            out.push_str("M1");
        } else if let Some(pin) = body.strip_prefix("pin.") {
            let net = pin_map.get(pin).ok_or_else(|| format!("Missing pin {pin}"))?;
            out.push_str(net);
        } else {
            out.push_str(&fmt_num(eval_spice_expr(body, vars)?));
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

struct GmidBench {
    netlist: String,
    id_vec: String,
    gm_vec: Option<String>,
    gds_vec: Option<String>,
    vth_vec: Option<String>,
    /// The package's total gate capacitance expression (`op.values.cgg`) and the vector of each name in it.
    cgg: Option<(String, Vec<(String, String)>)>,
    w: f64,
    l: f64,
    vds: f64,
    vdd: f64,
    corner: String,
    polarity: i8,
}

fn build_gmid_bench(pdk: &Value, dev: &Value, w_opt: Option<f64>, l_opt: Option<f64>, vds_opt: Option<f64>, corner_opt: Option<&str>, temp_opt: Option<f64>, steps_opt: Option<usize>, with_caps: bool) -> Result<GmidBench, String> {
    let supply_key = dev["supply"].as_str().unwrap_or_else(|| pdk["defaultSupply"].as_str().unwrap_or("core"));
    let vdd = pdk["supplies"][supply_key]["nominal"]
        .as_f64()
        .or_else(|| pdk["supplies"][pdk["defaultSupply"].as_str().unwrap_or("core")]["nominal"].as_f64())
        .ok_or("PDK has no valid supply voltage")?;
    let l = clamp_param(dev["params"].get("l"), l_opt.unwrap_or_else(|| min_of(dev["params"].get("l"), 0.15)));
    let w = match w_opt {
        Some(wv) => clamp_param(dev["params"].get("w"), wv),
        None => reference_width(dev),
    };
    let vds = vdd.min(vds_opt.unwrap_or(vdd / 2.0).max(0.05));
    let steps = steps_opt.unwrap_or(121).clamp(21, 2001);
    let step = precision_round(vdd / ((steps - 1) as f64), 6);
    let ng = &pdk["simulator"]["ngspice"];
    let default_corner = ng["defaultCorner"].as_str().unwrap_or("tt");
    let corner = corner_opt
        .filter(|c| !ng["corners"][*c].is_null())
        .unwrap_or(default_corner)
        .to_string();
    let temp = temp_opt.unwrap_or_else(|| ng["temperature"]["default"].as_f64().unwrap_or(27.0));
    let nmos = dev["kind"].as_str() == Some("nmos");

    let mut roles: HashMap<&str, &str> = HashMap::new();
    for p in dev["pins"].as_array().into_iter().flatten() {
        if let (Some(role), Some(name)) = (p["role"].as_str(), p["name"].as_str()) {
            roles.insert(role, name);
        }
    }
    let mut pin_map: HashMap<String, &str> = HashMap::new();
    if let Some(p) = roles.get("drain") {
        pin_map.insert((*p).to_string(), "d");
    }
    if let Some(p) = roles.get("gate") {
        pin_map.insert((*p).to_string(), "g");
    }
    if let Some(p) = roles.get("source") {
        pin_map.insert((*p).to_string(), if nmos { "0" } else { "vs" });
    }
    if let Some(p) = roles.get("bulk") {
        pin_map.insert((*p).to_string(), if nmos { "0" } else { "vs" });
    }

    let mut vars: HashMap<String, f64> = HashMap::new();
    if let Some(params) = dev["params"].as_object() {
        for (k, def) in params {
            if let Some(d) = def["default"].as_f64() {
                vars.insert(k.clone(), d);
            }
        }
    }
    vars.insert("w".into(), w);
    vars.insert("l".into(), l);

    let dev_line = expand_device_spice(dev, &vars, &pin_map)?;
    let mut lines = vec![format!("* gmid_{} | {} | corner {corner}", dev["id"].as_str().unwrap_or("dev"), pdk["id"].as_str().unwrap_or(""))];
    for l in ng["corners"][&corner]["lines"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        lines.push(l.to_string());
    }
    lines.extend(resolve_model_set_lines(pdk, dev, &corner));
    lines.push(format!(".temp {}", fmt_num(temp)));
    lines.push(dev_line);
    lines.push(format!("VVD d 0 dc {}", fmt_num(if nmos { vds } else { vdd - vds })));
    lines.push("VVG g 0 dc 0".to_string());
    if !nmos {
        lines.push(format!("VVS vs 0 dc {}", fmt_num(vdd)));
    }

    let (vd_start, vd_stop) = if nmos { (vds, vds + 0.02) } else { (vdd - vds - 0.02, vdd - vds) };
    lines.push(".save all".to_string());

    let mut gm_vec = None;
    let mut gds_vec = None;
    let mut vth_vec = None;
    let mut cgg = None;
    let mut saves = Vec::new();
    if let Some(el_tmpl) = dev["op"]["element"].as_str() {
        let first_letter = dev["spice"].as_str().unwrap_or("x").trim_start().chars().next().unwrap_or('x').to_ascii_lowercase();
        let el = el_tmpl
            .replace("{x}", "xm1")
            .replace("{element}", &format!("{first_letter}m1"))
            .to_ascii_lowercase();
        let op_vals = &dev["op"]["values"];
        if !op_vals["gm"].is_null() {
            let v = format!("@{el}[gm]");
            saves.push(v.clone());
            gm_vec = Some(v);
        }
        if !op_vals["gds"].is_null() {
            let v = format!("@{el}[gds]");
            saves.push(v.clone());
            gds_vec = Some(v);
        }
        if !op_vals["vth"].is_null() {
            let v = format!("@{el}[vth]");
            saves.push(v.clone());
            vth_vec = Some(v);
        }
        // The total gate capacitance as the package declares it (intrinsic plus overlap terms).
        if let Some(expr) = op_vals["cgg"].as_str().filter(|_| with_caps) {
            let names: Vec<(String, String)> = expr_names(expr).into_iter().map(|n| (n.clone(), format!("@{el}[{}]", n.to_ascii_lowercase()))).collect();
            for (_, v) in &names {
                if !saves.contains(v) {
                    saves.push(v.clone());
                }
            }
            cgg = Some((expr.to_string(), names));
        }
    }

    lines.push(format!(".dc VVG 0 {} {} VVD {} {} 0.02", fmt_num(vdd), fmt_num(step), fmt_num(vd_start), fmt_num(vd_stop)));
    if !saves.is_empty() {
        lines.push(format!(".save all {}", saves.join(" ")));
    }
    lines.push(".end".to_string());
    lines.push(String::new());

    Ok(GmidBench {
        netlist: lines.join("\n"),
        id_vec: "i(vvd)".to_string(),
        gm_vec,
        gds_vec,
        vth_vec,
        cgg,
        w,
        l,
        vds,
        vdd,
        corner,
        polarity: if nmos { 1 } else { -1 },
    })
}

fn run_gmid_ngspice(root: &Path, pdk: &Value, pdk_id: &str, netlist: &str) -> Result<Vec<(String, Vec<String>, Vec<Vec<f64>>)>, String> {
    let frame = simulate(root, pdk_id, netlist, None);
    let (header, columns) = wire::decode(&frame)?;
    if header["ok"] != true {
        let msg = header["message"].as_str().unwrap_or("ngspice failed");
        let log = header["log"].as_str().unwrap_or("");
        return Err(if log.is_empty() { msg.to_string() } else { format!("{msg}: {log}") });
    }
    let _ = pdk;
    let plots_json = header["plots"].as_array().ok_or("Missing plots")?;
    let mut out = Vec::new();
    for (pi, p) in plots_json.iter().enumerate() {
        let name = p["name"].as_str().unwrap_or("").to_string();
        let vars: Vec<String> = p["vars"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| v["name"].as_str().unwrap_or("").to_ascii_lowercase())
            .collect();
        let mut cols = vec![Vec::new(); vars.len()];
        for (ci, c) in header["columns"].as_array().into_iter().flatten().enumerate() {
            if c["plot"].as_u64() == Some(pi as u64) && c["imag"] != true {
                if let Some(vi) = c["variable"].as_u64().map(|x| x as usize) {
                    if vi < cols.len() && ci < columns.len() {
                        cols[vi] = columns[ci].clone();
                    }
                }
            }
        }
        out.push((name, vars, cols));
    }
    Ok(out)
}

/// Names an expression refers to (not the functions it calls), as `core/oppoint.ts` reads them.
fn expr_names(src: &str) -> Vec<String> {
    let bytes = src.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_digit() || b == b'.' {
            // A number, with its exponent (1e3 is not a name).
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'.') {
                i += 1;
            }
        } else if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let name = &src[start..i];
            if bytes.get(j) != Some(&b'(') && !out.iter().any(|n| n == name) {
                out.push(name.to_string());
            }
        } else {
            i += 1;
        }
    }
    out
}

fn analytical_cgg(pdk: &Value, dev: &Value, w: f64, l: f64) -> f64 {
    let supply_key = dev["supply"].as_str().unwrap_or_else(|| pdk["defaultSupply"].as_str().unwrap_or("core"));
    let vdd = pdk["supplies"][supply_key]["nominal"]
        .as_f64()
        .or_else(|| pdk["supplies"][pdk["defaultSupply"].as_str().unwrap_or("core")]["nominal"].as_f64())
        .unwrap_or(1.8);
    let tox = (vdd * 2.3e-9).clamp(1.2e-9, 12e-9);
    let cox = (3.9 * 8.854e-12) / tox;
    (2.0 / 3.0) * cox * w * 1e-6 * l * 1e-6 + 0.3e-15 * w
}

fn deriv(x: &[f64], y: &[f64], i: usize) -> f64 {
    let a = i.saturating_sub(1);
    let b = (i + 1).min(x.len().saturating_sub(1));
    let dx = x[b] - x[a];
    (y[b] - y[a]) / (if dx == 0.0 { 1e-30 } else { dx })
}

fn gmid_table_from_plot(pdk: &Value, dev: &Value, bench: &GmidBench, vars: &[String], data: &[Vec<f64>]) -> Result<GmidTable, String> {
    let col = |name: Option<&str>| -> Option<&[f64]> {
        let name = name?.to_ascii_lowercase();
        let idx = vars
            .iter()
            .position(|v| *v == name)
            .or_else(|| vars.iter().position(|v| *v == format!("v({name})")))?;
        data.get(idx).map(|v| v.as_slice())
    };
    let id_col = col(Some(&bench.id_vec)).ok_or_else(|| format!("The characterisation run did not return {}.", bench.id_vec))?;
    let n = id_col.len() / 2;
    if n < 5 {
        return Err(format!("The characterisation run returned only {} points.", id_col.len()));
    }
    let sweep = data.first().ok_or("Missing sweep vector")?;
    let vgs: Vec<f64> = (0..n)
        .map(|i| if bench.polarity == 1 { sweep[i] } else { bench.vdd - sweep[i] })
        .collect();
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|a, b| vgs[*a].partial_cmp(&vgs[*b]).unwrap_or(std::cmp::Ordering::Equal));
    let x: Vec<f64> = order.iter().map(|&i| vgs[i]).collect();
    let base = if bench.polarity == 1 { 0 } else { n };
    let other = n - base;
    let id0: Vec<f64> = order.iter().map(|&i| id_col[base + i].abs()).collect();
    let id1: Vec<f64> = order.iter().map(|&i| id_col[other + i].abs()).collect();
    let gm_col = col(bench.gm_vec.as_deref());
    let gds_col = col(bench.gds_vec.as_deref());
    let vth_col = col(bench.vth_vec.as_deref());
    let cgg_cols: Option<(&str, Vec<(&str, &[f64])>)> = bench.cgg.as_ref().and_then(|(expr, names)| {
        let cols: Option<Vec<(&str, &[f64])>> = names.iter().map(|(n, v)| col(Some(v)).map(|c| (n.as_str(), c))).collect();
        cols.map(|c| (expr.as_str(), c))
    });
    let at = |c: Option<&[f64]>, k: usize| -> f64 { c.and_then(|s| s.get(base + order[k])).map(|v| v.abs()).unwrap_or(f64::NAN) };

    let gm: Vec<f64> = (0..n)
        .map(|k| {
            let m = at(gm_col, k);
            if m.is_finite() && m > 0.0 {
                m
            } else {
                deriv(&x, &id0, k).max(0.0)
            }
        })
        .collect();
    let gds: Vec<f64> = (0..n)
        .map(|k| {
            let m = at(gds_col, k);
            if m.is_finite() && m > 0.0 {
                m
            } else {
                ((id1[k] - id0[k]).abs() / 0.02).max(1e-30)
            }
        })
        .collect();

    let mut vth = f64::NAN;
    if let Some(vc) = vth_col {
        let mid = order[(n * 6) / 10];
        vth = vc.get(base + mid).map(|v| v.abs()).unwrap_or(f64::NAN);
    }
    if !vth.is_finite() || vth <= 0.0 || vth > bench.vdd {
        let mut best = 1usize;
        let mut top = f64::NEG_INFINITY;
        for k in 1..(n - 1) {
            let dx = x[k + 1] - x[k - 1];
            let d2 = (gm[k + 1] - gm[k - 1]) / (if dx == 0.0 { 1e-30 } else { dx });
            if d2 > top {
                top = d2;
                best = k;
            }
        }
        vth = x[best];
    }

    // The models' total gate capacitance at point k, or NaN when the run lacks any part of it.
    let cgg_at = |k: usize| -> f64 {
        let Some((expr, cols)) = cgg_cols.as_ref() else { return f64::NAN };
        let mut vars = HashMap::new();
        for (n, c) in cols {
            match c.get(base + order[k]) {
                Some(v) => {
                    vars.insert((*n).to_string(), *v);
                }
                None => return f64::NAN,
            }
        }
        eval_spice_expr(expr, &vars).map(f64::abs).unwrap_or(f64::NAN)
    };
    let cgg_fallback = analytical_cgg(pdk, dev, bench.w, bench.l);
    let mut ft_estimated = false;
    let mut points = Vec::new();
    for k in 0..n {
        let id = id0[k];
        if !(id > 1e-12 * bench.w) || !(gm[k] > 0.0) {
            continue;
        }
        let c = cgg_at(k);
        let simulated = c.is_finite() && c > 0.0;
        if !simulated {
            ft_estimated = true;
        }
        let cgg = if simulated { c } else { cgg_fallback };
        let gm_id = gm[k] / id;
        points.push(GmidPoint {
            vgs: x[k],
            id,
            id_per_w: id / bench.w,
            gm: gm[k],
            gds: gds[k],
            gm_id,
            gm_ro: gm[k] / gds[k],
            vov: x[k] - vth,
            ft: gm[k] / (2.0 * std::f64::consts::PI * cgg),
        });
    }
    if points.len() < 5 {
        return Err(format!("{} conducts too little in this sweep to build a gm/ID table.", dev["label"].as_str().unwrap_or("device")));
    }
    Ok(GmidTable {
        pdk_id: pdk["id"].as_str().unwrap_or("").to_string(),
        device_id: dev["id"].as_str().unwrap_or("").to_string(),
        l: bench.l,
        vds: bench.vds,
        corner: bench.corner.clone(),
        points,
        w_ref: bench.w,
        source: "ngspice",
        ft_estimated,
        vth,
    })
}

fn usable_branch(table: &GmidTable) -> Vec<GmidPoint> {
    let mut pts = table.points.clone();
    pts.sort_by(|a, b| a.vgs.partial_cmp(&b.vgs).unwrap_or(std::cmp::Ordering::Equal));
    if pts.is_empty() {
        return pts;
    }
    let mut peak = 0;
    for i in 1..pts.len() {
        if pts[i].gm_id > pts[peak].gm_id {
            peak = i;
        }
    }
    let mut out = vec![pts[peak].clone()];
    for p in pts.into_iter().skip(peak + 1) {
        if p.gm_id < out.last().unwrap().gm_id {
            out.push(p);
        }
    }
    out
}

fn interpolate_gmid(table: &GmidTable, gm_id: f64) -> Result<(GmidPoint, Option<&'static str>), String> {
    let br = usable_branch(table);
    if br.is_empty() {
        return Err("The gm/ID table is empty.".into());
    }
    if gm_id >= br[0].gm_id {
        let clamped = if gm_id > br[0].gm_id * 1.0001 { Some("high") } else { None };
        return Ok((br[0].clone(), clamped));
    }
    let last = br.last().unwrap();
    if gm_id <= last.gm_id {
        let clamped = if gm_id < last.gm_id * 0.9999 { Some("low") } else { None };
        return Ok((last.clone(), clamped));
    }
    let mut i = 0;
    while i + 2 < br.len() && br[i + 1].gm_id > gm_id {
        i += 1;
    }
    let a = &br[i];
    let b = &br[i + 1];
    let f = (a.gm_id - gm_id) / (a.gm_id - b.gm_id);
    let lin = |x: f64, y: f64| x + (y - x) * f;
    let log = |x: f64, y: f64| if x > 0.0 && y > 0.0 { (x.ln() + (y.ln() - x.ln()) * f).exp() } else { lin(x, y) };
    Ok((
        GmidPoint {
            vgs: lin(a.vgs, b.vgs),
            id: log(a.id, b.id),
            id_per_w: log(a.id_per_w, b.id_per_w),
            gm: log(a.gm, b.gm),
            gds: log(a.gds, b.gds),
            gm_id,
            gm_ro: lin(a.gm_ro, b.gm_ro),
            vov: lin(a.vov, b.vov),
            ft: log(a.ft, b.ft),
        },
        None,
    ))
}

fn size_from_gmid(table: &GmidTable, dev: &Value, target_gmid: f64, target_id: Option<f64>, target_gm: Option<f64>) -> Result<GmidSizing, String> {
    let mut warnings = Vec::new();
    if !(target_gmid > 0.0) {
        return Err("The target gm/ID must be above zero.".into());
    }
    let has_id = target_id.is_some_and(|v| v > 0.0);
    let has_gm = target_gm.is_some_and(|v| v > 0.0);
    if !has_id && !has_gm {
        return Err("Give a target drain current or transconductance above zero.".into());
    }
    let (point, clamped) = interpolate_gmid(table, target_gmid)?;
    if clamped == Some("high") {
        warnings.push(format!("gm/ID of {target_gmid:.1} /V is beyond weak inversion for this device; the highest reachable is {:.1} /V.", point.gm_id));
    }
    if clamped == Some("low") {
        warnings.push(format!("gm/ID of {target_gmid:.1} /V needs more gate voltage than the supply allows; the lowest reachable is {:.1} /V.", point.gm_id));
    }
    let gm_id = point.gm_id;
    let id_target = if has_id { target_id.unwrap() } else { target_gm.unwrap() / gm_id };
    let want_w = id_target / point.id_per_w;
    let label = dev["label"].as_str().unwrap_or("device");
    let w_def = dev["params"].get("w").filter(|v| !v.is_null());
    let mut m = 1usize;
    if let Some(wd) = w_def {
        let wmax = wd["choices"]
            .as_array()
            .and_then(|c| c.iter().filter_map(|x| x.as_f64()).reduce(f64::max))
            .or_else(|| wd["max"].as_f64());
        if let Some(wm) = wmax {
            if want_w > wm {
                m = (want_w / wm).ceil() as usize;
                if let Some(m_max) = dev["params"]["m"]["max"].as_f64().map(|v| v as usize) {
                    if m > m_max {
                        m = m_max;
                        warnings.push(format!("The width needed ({want_w:.2} µm) is more than {label} allows even with {m} in parallel."));
                    }
                }
            }
        }
    }
    let w_inst = want_w / (m as f64);
    let (fingers, w_finger) = finger_split(dev, w_inst, table.w_ref);
    if let Some(wd) = w_def {
        let step = wd["step"].as_f64().unwrap_or(0.0);
        let per = w_inst / (fingers as f64);
        if w_finger > per + (step / 2.0 + 1e-9).max(1e-9) && w_finger <= min_of(Some(wd), 0.0) + 1e-9 {
            warnings.push(format!("The width {per:.3} µm is below the minimum {w_finger} µm; the current rises to keep gm/ID."));
        }
    }
    let w = precision_round(w_finger * (fingers as f64), 10);
    let w_total = w * (m as f64);
    let id_actual = point.id_per_w * w_total;
    if (id_actual - id_target).abs() / id_target > 0.02 {
        warnings.push(format!(
            "With W = {w} µm{}{} the drain current is {:.3} µA.",
            if fingers > 1 { format!(" ({fingers} × {w_finger} µm)") } else { String::new() },
            if m > 1 { format!(" × {m}") } else { String::new() },
            id_actual * 1e6
        ));
    }
    let gm = gm_id * id_actual;
    let gds = point.gds * (w_total / table.w_ref);
    let ro = if gds > 0.0 { 1.0 / gds } else { 1e30 };
    if point.vov < -0.05 && gm_id < 10.0 {
        warnings.push("The device is near threshold at this length; check the result with an operating-point run.".into());
    }
    if table.ft_estimated && table.source == "ngspice" {
        warnings.push(format!("fT is an estimate: {label} declares no gate capacitance (cgg) in its package, so ngspice could not give it. Add cgg to the device's op.values in pdk.json."));
    }
    let mut params = serde_json::Map::new();
    params.insert("w".into(), json!(w));
    params.insert("l".into(), json!(table.l));
    if let Some(fk) = finger_key(dev) {
        params.insert(fk.into(), json!(fingers));
    }
    if !dev["params"]["m"].is_null() {
        params.insert("m".into(), json!(m));
    }
    Ok(GmidSizing {
        w,
        l: table.l,
        fingers,
        w_finger,
        m,
        params,
        id: id_actual,
        gm,
        gm_id,
        ro,
        gm_ro: gm * ro,
        vov: point.vov,
        vgs: point.vgs,
        ft: point.ft,
        ft_estimated: table.ft_estimated,
        id_per_w: point.id_per_w,
        warnings,
    })
}

/// Parameter key carrying a transistor's finger count (`fingerKey` in core/pdk.ts).
fn finger_key(dev: &Value) -> Option<&'static str> {
    ["nf", "ng", "fingers", "nfing"].into_iter().find(|k| !dev["params"][*k].is_null())
}

/// Splits one instance's total width into fingers about as wide as the characterised single
/// finger (`fingerSplit` in core/gmid.ts): each finger at least the package's minimum width,
/// the finger count within its limits, the total within the package's maximum.
fn finger_split(dev: &Value, w_inst: f64, w_ref: f64) -> (usize, f64) {
    let Some(wd) = dev["params"].get("w").filter(|v| !v.is_null()) else {
        return (1, precision_round(w_inst, 4));
    };
    let wmin = min_of(Some(wd), 0.0);
    let has_choices = wd["choices"].as_array().is_some_and(|c| !c.is_empty());
    let wmax = wd["choices"]
        .as_array()
        .and_then(|c| c.iter().filter_map(|x| x.as_f64()).reduce(f64::max))
        .or_else(|| wd["max"].as_f64());
    let mut fingers = 1usize;
    if let Some(fk) = finger_key(dev) {
        if w_ref > 0.0 {
            let by_ref = (w_inst / w_ref).round().max(1.0);
            let by_min = if wmin > 0.0 { (w_inst / wmin + 1e-9).floor().max(1.0) } else { by_ref };
            fingers = clamp_param(dev["params"].get(fk), by_ref.min(by_min)).round().max(1.0) as usize;
        }
    }
    let mut w_finger = clamp_param(Some(wd), w_inst / (fingers as f64));
    if let (Some(wm), Some(step)) = (wmax, wd["step"].as_f64().filter(|s| *s > 0.0 && !has_choices)) {
        while w_finger * (fingers as f64) > wm + 1e-9 && w_finger - step >= wmin - 1e-12 {
            w_finger = precision_round(w_finger - step, 10);
        }
    }
    (fingers, w_finger)
}

fn characterize_once(root: &Path, pdk: &Value, dev: &Value, req: &CharacterizeGmidReq, w_override: Option<f64>) -> Result<GmidTable, String> {
    let mut bench = build_gmid_bench(pdk, dev, w_override.or(req.w), req.length, req.vds, req.corner.as_deref(), req.temp, req.steps, true)?;
    let plots = match run_gmid_ngspice(root, pdk, &req.pdk_id, &bench.netlist) {
        Ok(p) => p,
        Err(e) => {
            if bench.cgg.is_none() {
                return Err(e);
            }
            bench = build_gmid_bench(pdk, dev, w_override.or(req.w), req.length, req.vds, req.corner.as_deref(), req.temp, req.steps, false)?;
            run_gmid_ngspice(root, pdk, &req.pdk_id, &bench.netlist)?
        }
    };
    let dc = plots
        .iter()
        .find(|(name, _, _)| name.to_ascii_lowercase().starts_with("dc"))
        .or_else(|| plots.first())
        .ok_or("The characterisation run returned no results.")?;
    gmid_table_from_plot(pdk, dev, &bench, &dc.1, &dc.2)
}

/// Runs live ngspice gm/ID characterization (and optional width-refinement sizing).
pub fn characterize_gmid(root: &Path, req_val: Value) -> Result<Value, String> {
    let req: CharacterizeGmidReq = serde_json::from_value(req_val).map_err(|e| format!("Invalid gm/ID request: {e}"))?;
    let pdk = read_pdk(root, &req.pdk_id)?;
    let dev = find_mos_device(&pdk, &req.device)?;
    let mut table = characterize_once(root, &pdk, dev, &req, None)?;
    let has_target = req.target_gmid.is_some_and(|g| g > 0.0) && (req.target_id.is_some_and(|i| i > 0.0) || req.target_gm.is_some_and(|g| g > 0.0));
    if has_target {
        let gmid = req.target_gmid.unwrap();
        let mut sizing = size_from_gmid(&table, dev, gmid, req.target_id, req.target_gm)?;
        // The table is taken on one finger: re-characterise at the finger width chosen.
        for _ in 0..4 {
            if (sizing.w_finger - table.w_ref).abs() <= 0.02 * sizing.w_finger {
                break;
            }
            table = characterize_once(root, &pdk, dev, &req, Some(sizing.w_finger))?;
            let next = size_from_gmid(&table, dev, gmid, req.target_id, req.target_gm)?;
            let settled = (next.w - sizing.w).abs() < 1e-12 && next.m == sizing.m && next.fingers == sizing.fingers;
            sizing = next;
            if settled {
                break;
            }
        }
        return Ok(json!({ "table": table, "sizing": sizing }));
    }
    Ok(json!({ "table": table }))
}

/// Used by the self-test: a NAND2 output must be low at 2.5 ns and high at 7.5 ns.
/// Returns whether it passed, a description, and the run time.
pub fn check_nand2(frame: &[u8], vdd: f64) -> (bool, String, f64) {
    let (out, columns) = match wire::decode(frame) {
        Ok(v) => v,
        Err(e) => return (false, e, 0.0),
    };
    if out["ok"] != true {
        return (false, format!("{} | {}", out["message"].as_str().unwrap_or(""), out["log"].as_str().unwrap_or("").lines().rev().take(6).collect::<Vec<_>>().join(" / ")), 0.0);
    }
    let vars = out["plots"][0]["vars"].as_array().cloned().unwrap_or_default();
    let col = |name: &str| -> Vec<f64> {
        let index = vars.iter().position(|v| v["name"] == name).map(|i| i as u64);
        out["columns"]
            .as_array()
            .and_then(|list| list.iter().position(|c| c["plot"] == 0 && c["variable"].as_u64() == index && c["imag"] != true))
            .map(|k| columns[k].clone())
            .unwrap_or_default()
    };
    let (t, y) = (col("time"), col("v(y)"));
    let at = |when: f64| t.iter().position(|x| *x >= when).and_then(|i| y.get(i).copied()).unwrap_or(f64::NAN);
    let (low, high) = (at(2.5e-9), at(7.5e-9));
    (low < 0.05 * vdd && high > 0.95 * vdd, format!("{} points, Y(2.5ns)={low:.4} V, Y(7.5ns)={high:.4} V", t.len()), out["seconds"].as_f64().unwrap_or(0.0))
}

/// A file of an installed package as it is, or unpacked from its Brotli copy `<file>.br` (the
/// bundle ships large foundry cell files compressed). `None` when neither exists.
pub fn read_packed_file(path: &Path) -> Option<Result<Vec<u8>, String>> {
    if path.is_file() {
        return Some(fs::read(path).map_err(|e| format!("Could not read {}: {e}. Check its permissions, then try again.", path.display())));
    }
    let mut packed = path.as_os_str().to_owned();
    packed.push(".br");
    let packed = PathBuf::from(packed);
    if !packed.is_file() {
        return None;
    }
    Some((|| {
        let file = fs::File::open(&packed).map_err(|e| format!("Could not read {}: {e}. Check its permissions, then try again.", packed.display()))?;
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut brotli_decompressor::Decompressor::new(file, 1 << 16), &mut out)
            .map_err(|e| format!("{} is damaged ({e}). Reinstall the app or the PDK, then try again.", packed.display()))?;
        Ok(out)
    })())
}

/// A foundry cell's GDS file from a PDK's installed data (`<tech>/cells/...`), for export,
/// unpacked when the bundle ships it compressed. The path must stay inside the PDK's `cells`
/// folder. The window checks the bytes against the SHA-256 the package pins.
pub fn read_pdk_cell_file(root: &Path, id: &str, file: &str) -> Result<Vec<u8>, String> {
    let parts: Vec<&str> = file.split('/').collect();
    if parts.len() < 2 || parts[0] != "cells" || !parts.iter().all(|p| crate::signoff::plain_name(p)) {
        return Err(format!("{file} is not a foundry cell file. Foundry cells live under cells/ in the PDK's tech folder; fix the package's pdk.json."));
    }
    let Some(tech) = pdk_tech_dir(root, id) else {
        return Err(format!("The {id} package is not installed. Install it (or run `npm run setup {id}`), then try again."));
    };
    let path = parts.iter().fold(tech, |p, s| p.join(s));
    read_packed_file(&path).unwrap_or_else(|| Err(format!("The foundry cell file {file} of the {id} package is missing. Reinstall the PDK (or run `npm run setup {id}`), then try again.")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foundry_cell_files_stay_in_the_cells_folder() {
        let dir = std::env::temp_dir().join(format!("latchworks-cells-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pdk-data/demo/tech/cells/bjt")).unwrap();
        fs::write(dir.join("pdk-data/demo/tech/cells/bjt/q.gds"), b"GDS").unwrap();
        fs::write(dir.join("pdk-data/demo/tech/secret.txt"), b"no").unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/bjt/q.gds").unwrap(), b"GDS");
        assert!(read_pdk_cell_file(&dir, "demo", "cells/../secret.txt").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "secret.txt").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "/etc/passwd").is_err());
        assert!(read_pdk_cell_file(&dir, "../demo", "cells/bjt/q.gds").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "cells/bjt/none.gds").unwrap_err().contains("Reinstall"));
        let _ = fs::remove_dir_all(&dir);
    }

    const PACKED_SAMPLE: &[u8] = &[
        0x1b, 0xc7, 0x32, 0xf8, 0x1d, 0x09, 0x36, 0x4e, 0x71, 0x8f, 0x26, 0x21, 0xbc, 0x3e, 0x4a, 0x73, 0x9b, 0xd3, 0x20, 0x44, 0x53, 0x74, 0x5a, 0xa1, 0x25, 0x8c, 0x4c, 0x1c,
        0x18, 0x0d, 0x5c, 0xa7, 0x02, 0x80, 0xf1, 0xb5, 0x06,
    ];

    #[test]
    fn packed_foundry_cell_files_are_unpacked() {
        let dir = std::env::temp_dir().join(format!("latchworks-packed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pdk-data/demo/tech/cells")).unwrap();
        // "GDS stand-in\n" x 1000, packed by Node's zlib.brotliCompressSync (quality 11).
        let want: Vec<u8> = b"GDS stand-in\n".repeat(1000);
        fs::write(dir.join("pdk-data/demo/tech/cells/io.gds.br"), PACKED_SAMPLE).unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/io.gds").unwrap(), want);
        // The plain file wins when both are there.
        fs::write(dir.join("pdk-data/demo/tech/cells/io.gds"), b"plain").unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/io.gds").unwrap(), b"plain");
        // A damaged copy says what to do.
        fs::write(dir.join("pdk-data/demo/tech/cells/bad.gds.br"), b"\xffnot brotli at all").unwrap();
        assert!(read_pdk_cell_file(&dir, "demo", "cells/bad.gds").unwrap_err().contains("Reinstall"));
        // The packed name itself is not a way around the cells folder.
        assert!(read_pdk_cell_file(&dir, "demo", "cells/../io.gds").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdk_id_cannot_traverse_directories() {
        let dir = std::env::temp_dir().join(format!("latchworks-pdk-sec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(read_pdk(&dir, "../etc/passwd").is_err());
        assert!(read_pdk(&dir, "a..b").is_err());
        assert!(read_pdk(&dir, ".hidden").is_err());
        let bad_sim = simulate(&dir, "../evil", "* x\n.end\n", None);
        let (h, _) = wire::decode(&bad_sim).unwrap();
        assert_eq!(h["ok"], false);
        assert!(h["message"].as_str().unwrap().contains("Invalid PDK id"));
        let bad_xyce = simulate_xyce(&dir, "../evil", "* x\n.end\n", None);
        let (h2, _) = wire::decode(&bad_xyce).unwrap();
        assert_eq!(h2["ok"], false);
        assert!(h2["message"].as_str().unwrap().contains("Invalid PDK id"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_pdk_save_list_and_delete_roundtrip() {
        let root = std::env::temp_dir().join(format!("latchworks-cpdk-root-{}", std::process::id()));
        let custom = std::env::temp_dir().join(format!("latchworks-cpdk-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&custom);
        fs::create_dir_all(root.join("pdks").join("sky130")).unwrap();
        fs::write(root.join("pdks").join("sky130").join("pdk.json"), "{}").unwrap();
        fs::write(root.join("pdks").join("index.json"), "[]").unwrap();
        std::env::set_var("LATCHWORKS_CUSTOM_PDKS_DIR", &custom);

        let valid_json = json!({
            "format": "latchworks.pdk/0",
            "id": "my-custom-pdk",
            "version": "1.0.0",
            "manifest": {
                "name": "My Custom",
                "foundry": "Test",
                "node": "180nm",
                "licence": "Apache-2.0",
                "upstream": "https://example.invalid",
                "summary": "Test PDK"
            },
            "supplies": { "core": { "label": "1.8 V", "nominal": 1.8, "max": 1.95 } },
            "defaultSupply": "core",
            "defaultDevices": { "nmos": "n1", "pmos": "p1" },
            "devices": [
                { "id": "n1", "kind": "nmos", "label": "N1", "description": "N", "supply": "core", "pins": [], "params": {}, "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} n1", "ratings": { "vgsMax": 1.95, "vdsMax": 1.95 } },
                { "id": "p1", "kind": "pmos", "label": "P1", "description": "P", "supply": "core", "pins": [], "params": {}, "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} p1", "ratings": { "vgsMax": 1.95, "vdsMax": 1.95 } }
            ],
            "simulator": {
                "ngspice": {
                    "corners": { "tt": { "label": "Typ", "lines": [".lib \"{models}/tt.lib\" tt"] } },
                    "defaultCorner": "tt",
                    "temperature": { "default": 27, "min": -40, "max": 125 }
                }
            }
        });
        let saved = save_custom_pdk(&root, Value::String(valid_json.to_string())).unwrap();
        assert_eq!(saved["custom"], true);
        assert_eq!(saved["pdk"]["id"], "my-custom-pdk");

        let listed = list_pdks(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["custom"], true);

        // Refuses overwriting bundled PDKs
        let mut bundled = valid_json.clone();
        bundled["id"] = json!("sky130");
        assert!(save_custom_pdk(&root, bundled).is_err());
        assert!(delete_custom_pdk(&root, "sky130").is_err());

        // Refuses shell-exec lines in corners
        let mut evil = valid_json;
        evil["id"] = json!("evil-pdk");
        evil["simulator"]["ngspice"]["corners"]["tt"]["lines"] = json!(["!rm -rf /"]);
        assert!(save_custom_pdk(&root, evil).is_err());

        assert_eq!(delete_custom_pdk(&root, "my-custom-pdk").unwrap()["deleted"], true);
        assert_eq!(delete_custom_pdk(&root, "my-custom-pdk").unwrap()["deleted"], false);
        assert!(list_pdks(&root).unwrap().is_empty());

        std::env::remove_var("LATCHWORKS_CUSTOM_PDKS_DIR");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&custom);
    }

    #[test]
    fn spice_expr_evaluator_matches_core_expr() {
        let mut vars = HashMap::new();
        vars.insert("w".into(), 1.0);
        vars.insert("nf".into(), 3.0);
        let v = eval_spice_expr("int((nf+1)/2)*w/nf*0.29", &vars).unwrap();
        assert!((v - (2.0 * 1.0 / 3.0 * 0.29)).abs() < 1e-12);
    }

    #[test]
    fn gmid_table_and_sizing_from_synthetic_dc_sweep() {
        let pdk = json!({
            "id": "testpdk",
            "supplies": { "core": { "label": "1.8 V", "nominal": 1.8, "max": 1.95 } },
            "defaultSupply": "core",
            "defaultDevices": { "nmos": "nfet" },
            "devices": [{
                "id": "nfet",
                "kind": "nmos",
                "label": "NMOS",
                "supply": "core",
                "pins": [
                    { "name": "d", "role": "drain" },
                    { "name": "g", "role": "gate" },
                    { "name": "s", "role": "source" },
                    { "name": "b", "role": "bulk" }
                ],
                "params": {
                    "w": { "label": "Width", "unit": "um", "default": 1.0, "min": 0.4, "max": 50.0, "step": 0.01 },
                    "l": { "label": "Length", "unit": "um", "default": 0.15, "min": 0.15, "max": 10.0, "step": 0.01 },
                    "m": { "label": "Mult", "unit": "", "default": 1, "min": 1, "max": 100, "step": 1, "integer": true }
                },
                "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} nfet w={w}u l={l}u"
            }],
            "simulator": {
                "ngspice": {
                    "corners": { "tt": { "label": "Typ", "lines": [] } },
                    "defaultCorner": "tt",
                    "temperature": { "default": 27, "min": -40, "max": 125 }
                }
            }
        });
        let dev = find_mos_device(&pdk, "nfet").unwrap();
        let bench = build_gmid_bench(&pdk, dev, None, None, None, None, None, Some(21), true).unwrap();
        assert!(bench.netlist.contains("VVD d 0 dc 0.9"));
        assert!(bench.netlist.contains(".dc VVG 0 1.8"));

        // Synthetic 21*2 point sweep with realistic exponential->quadratic Id(Vgs)
        let n = 21usize;
        let mut sweep = Vec::with_capacity(n * 2);
        let mut id_col = Vec::with_capacity(n * 2);
        for pass in 0..2 {
            for k in 0..n {
                let vg = 1.8 * (k as f64) / ((n - 1) as f64);
                let vov = vg - 0.5;
                let id = if vov <= 0.0 {
                    1e-7 * (vov / 0.05).exp()
                } else {
                    1e-7 + 2e-4 * vov * vov
                };
                sweep.push(vg);
                id_col.push(id * (1.0 + 0.05 * (pass as f64)));
            }
        }
        let vars = vec!["v-sweep".to_string(), "i(vvd)".to_string()];
        let data = vec![sweep, id_col];
        let table = gmid_table_from_plot(&pdk, dev, &bench, &vars, &data).unwrap();
        assert!(table.points.len() >= 5);
        // The package declares no gate capacitance: fT is the oxide estimate, and says so.
        assert!(table.ft_estimated);
        let sizing = size_from_gmid(&table, dev, 10.0, Some(50e-6), None).unwrap();
        assert!(sizing.w >= 0.4 && sizing.m >= 1);
        assert!(sizing.id > 0.0 && sizing.gm > 0.0);
        assert!(sizing.ft_estimated && sizing.warnings.iter().any(|w| w.contains("cgg")));
        assert_eq!(sizing.fingers, 1);

        // With `cgg` (intrinsic plus overlap) in op.values, the bench saves each term and fT is the models'.
        let mut pdk2 = pdk.clone();
        pdk2["devices"][0]["op"] = json!({ "element": "{element}", "values": { "gm": "gm", "gds": "gds", "cgg": "cgg + cgso + cgdo" } });
        pdk2["devices"][0]["params"]["nf"] = json!({ "label": "Fingers", "unit": "", "default": 1, "min": 1, "max": 16, "step": 1, "integer": true });
        let dev2 = find_mos_device(&pdk2, "nfet").unwrap();
        let bench2 = build_gmid_bench(&pdk2, dev2, None, None, None, None, None, Some(21), true).unwrap();
        for v in ["@mm1[cgg]", "@mm1[cgso]", "@mm1[cgdo]"] {
            assert!(bench2.netlist.contains(v), "saves {v}");
        }
        let len = data[0].len();
        let mut vars2 = vars.clone();
        let mut data2 = data.clone();
        for (name, c) in [("@mm1[cgg]", 6e-15), ("@mm1[cgso]", 1e-15), ("@mm1[cgdo]", 1e-15)] {
            vars2.push(name.to_string());
            data2.push(vec![c; len]);
        }
        let table2 = gmid_table_from_plot(&pdk2, dev2, &bench2, &vars2, &data2).unwrap();
        assert!(!table2.ft_estimated);
        let p = &table2.points[table2.points.len() / 2];
        assert!((p.ft - p.gm / (2.0 * std::f64::consts::PI * 8e-15)).abs() < 1e-6 * p.ft);
        // 200 µm at a 5 µm reference: fingers about 5 µm wide, within w.max = 50 µm per instance.
        let big = size_from_gmid(&table2, dev2, 10.0, Some(50e-6 * 200.0 / sizing.w.max(1e-9)), None).unwrap();
        assert!(big.fingers > 1, "{} fingers", big.fingers);
        assert!(big.w <= 50.0 + 1e-9 && big.w_finger >= 0.4 - 1e-9);
        assert!((big.w - big.w_finger * big.fingers as f64).abs() < 1e-9);
        assert_eq!(big.params["nf"], json!(big.fingers));
    }

    #[test]
    fn expression_names_skip_functions_and_numbers() {
        assert_eq!(expr_names("cgg + cgso + cgdo + cgbo"), vec!["cgg", "cgso", "cgdo", "cgbo"]);
        assert_eq!(expr_names("abs(cbe) + 1e-15 + cbex"), vec!["cbe", "cbex"]);
    }

    /// A stand-in Xyce (a shell script): writes the harmonic balance table, or fails.
    #[cfg(unix)]
    #[test]
    fn xyce_runs_from_latchworks_xyce_and_its_table_reaches_the_ui() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("latchworks-xyce-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("Xyce");
        fs::write(&fake, "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo 'Xyce Release 7.9'; exit 0; fi\nif [ \"$1\" = \"-r\" ] && grep -qi '^.hb' circuit.cir; then echo '-r and -a outputs are not supported for .HB'; exit 1; fi\ngrep -q FAIL circuit.cir && { echo 'bad model card'; exit 3; }\necho 'Index FREQ VR(OUT) VI(OUT)' > circuit.cir.HB.FD.prn\necho '0 0 0.5 0' >> circuit.cir.HB.FD.prn\necho 'Index TIME V(OUT)' > circuit.cir.HB.TD.prn\necho 'Xyce done'\n").unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("LATCHWORKS_XYCE", &fake);
        assert_eq!(find_xyce().as_deref(), Some(fake.as_path()));
        let info = xyce_info();
        assert_eq!(info["available"], true);
        assert_eq!(info["version"], "Xyce Release 7.9");

        let out = simulate_xyce(&dir, "none", "* hb\n.hb 1e6\n.end\n", Some("xyce-test"));
        let (header, columns) = wire::decode(&out).unwrap();
        assert_eq!(header["ok"], true, "{header}");
        assert!(columns.is_empty());
        assert!(header["files"][XYCE_HB_FD_FILE].as_str().unwrap().contains("VR(OUT)"));
        assert!(header["files"][XYCE_HB_TD_FILE].as_str().unwrap().contains("TIME"));
        assert_eq!(xyce_args(".HB 1e6\n"), vec!["circuit.cir"]);
        assert_eq!(xyce_args(".lin sparcalc=1\n"), vec!["circuit.cir"]);
        assert_eq!(xyce_args(".tran 1n 1u\n.hbx\n"), vec!["-r", "out.raw", "circuit.cir"]);
        assert!(header["log"].as_str().unwrap().contains("Xyce done"));

        let bad = simulate_xyce(&dir, "none", "* FAIL\n.end\n", None);
        let (header, _) = wire::decode(&bad).unwrap();
        assert_eq!(header["ok"], false);
        assert!(header["message"].as_str().unwrap().contains("Xyce failed"));
        assert!(header["log"].as_str().unwrap().contains("bad model card"));

        std::env::set_var("LATCHWORKS_XYCE", dir.join("nowhere"));
        assert!(find_xyce().is_none());
        let missing = simulate_xyce(&dir, "none", "* x\n.end\n", None);
        let (header, _) = wire::decode(&missing).unwrap();
        assert!(header["message"].as_str().unwrap().contains("Xyce is not installed"));
        assert!(header["message"].as_str().unwrap().contains("LATCHWORKS_XYCE"));
        std::env::remove_var("LATCHWORKS_XYCE");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn vacask_runs_from_latchworks_vacask_and_parses_version() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("latchworks-vacask-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("vacask");
        fs::write(
            &fake,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'VACASK 0.2.0'; exit 0; fi\necho 'VACASK failed' >&2; exit 2\n",
        )
        .unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("LATCHWORKS_VACASK", &fake);
        assert_eq!(find_vacask().as_deref(), Some(fake.as_path()));
        let info = vacask_info();
        assert_eq!(info["available"], true);
        assert_eq!(info["version"], "VACASK 0.2.0");

        let bad = simulate_vacask(&dir, "none", "control\n  analysis op1 op\nendc\n", None);
        let (header, _) = wire::decode(&bad).unwrap();
        assert_eq!(header["ok"], false);
        assert!(header["message"].as_str().unwrap().contains("VACASK failed"));
        std::env::remove_var("LATCHWORKS_VACASK");
        let _ = fs::remove_dir_all(&dir);
    }
}
