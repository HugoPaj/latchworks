//! Plug-ins (core/plugins.ts, core/plugins-installed.ts, docs/plugins.md) in the desktop app.
//!
//! What an enabled plug-in brings is read here, natively, as core/plugins-installed.ts reads it:
//! its PDK packages (sim/pdk.rs lists them and reads them before the bundled ones of the same id),
//! symbol folders, tools (`addons::addon_launch` and `signoff::tool_launch` fall back to them) and
//! Tcl scripts (Layout → Run script). A plug-in is enabled when its manifest reads, it fits this
//! app (`requires`: the plug-in API and a Latchworks version range, `satisfies_version` as
//! core/version-pins.ts) and every file it names is there; otherwise it is off, never half-loaded.
//!
//! Installing, updating and removing, and the marketplaces, are the bundled CLI's
//! (`<resources>/mcp/latchworks-mcp cli plugins … --json`, core/plugins-node.ts), so the staging,
//! the pinned hashes, the safe unpacking and the checks are one implementation.

use crate::signoff::Launch;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const PLUGIN_FORMAT: &str = "latchworks.plugin/0";
pub const PLUGIN_API: u64 = 1;
const MANIFEST: &str = "latchworks-plugin.json";
const INSTALL_RECORD: &str = ".latchworks-install.json";
/// How long one install, update or marketplace read may take before it is stopped.
const ACTION_LIMIT: Duration = Duration::from_secs(20 * 60);

/// The plug-ins folder: LATCHWORKS_PLUGINS, else ~/.latchworks/plugins.
pub fn plugins_dir() -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("LATCHWORKS_PLUGINS").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(v));
    }
    crate::sim::user_home().map(|h| h.join(".latchworks").join("plugins"))
}

/// This app's version as plug-ins see it: LATCHWORKS_APP_VERSION, else the build's.
pub fn app_version() -> String {
    std::env::var("LATCHWORKS_APP_VERSION").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

pub fn is_plugin_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c)) && !s.contains("..")
}

// ---------- version ranges (core/version-pins.ts) ----------

fn parse_version(v: &str) -> Option<[u64; 3]> {
    let s = v.trim();
    let s = s.strip_prefix('v').unwrap_or(s);
    let mut out = [0u64; 3];
    let mut n = 0;
    for (i, part) in s.split('.').enumerate() {
        if i == 3 {
            break;
        }
        let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            if i == 0 {
                return None;
            }
            break;
        }
        out[i] = digits.parse().ok()?;
        n = i + 1;
        if digits.len() != part.len() {
            break;
        }
    }
    (n > 0).then_some(out)
}

fn split_op(p: &str) -> (&str, &str) {
    for op in [">=", "<=", "^", "~", ">", "<", "="] {
        if let Some(rest) = p.strip_prefix(op) {
            return (op, rest.strip_prefix('v').unwrap_or(rest));
        }
    }
    ("=", p.strip_prefix('v').unwrap_or(p))
}

fn range_readable(range: &str) -> bool {
    let parts: Vec<&str> = range.split_whitespace().collect();
    !parts.is_empty()
        && parts.iter().all(|p| {
            let (_, v) = split_op(p);
            let pieces: Vec<&str> = v.split('.').collect();
            pieces.len() <= 3 && pieces.iter().all(|x| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit()))
        })
}

/// Whether `version` is in `range`: exact (`0.3.23`, `0.3` any 0.3.x), `^`, `~`, or comparators.
pub fn satisfies_version(version: &str, range: &str) -> bool {
    let Some(v) = parse_version(version) else { return version.trim() == range.trim() };
    if !range_readable(range) {
        return version.trim() == range.trim();
    }
    range.split_whitespace().all(|p| {
        let (op, rest) = split_op(p);
        let b = parse_version(rest).unwrap_or([0, 0, 0]);
        let given = rest.split('.').count();
        let c = v.cmp(&b);
        match op {
            "^" => c.is_ge() && if b[0] > 0 { v[0] == b[0] } else if b[1] > 0 { v[0] == 0 && v[1] == b[1] } else { v[0] == 0 && v[1] == 0 && (given < 3 || v[2] == b[2]) },
            "~" => c.is_ge() && v[0] == b[0] && (given < 2 || v[1] == b[1]),
            ">=" => c.is_ge(),
            "<=" => c.is_le(),
            ">" => c.is_gt(),
            "<" => c.is_lt(),
            _ => v[..given].iter().zip(&b[..given]).all(|(x, y)| x == y),
        }
    })
}

// ---------- installed plug-ins ----------

#[derive(Clone, Debug)]
pub struct PluginPdk {
    pub id: String,
    pub file: PathBuf,
    pub dir: PathBuf,
    pub version: String,
}

#[derive(Clone, Debug)]
pub struct PluginScript {
    pub name: String,
    pub rel: String,
    pub file: PathBuf,
}

#[derive(Clone, Debug)]
pub struct Plugin {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    /// Why it is off, and what to do.
    pub problem: Option<(String, String)>,
    pub pdks: Vec<PluginPdk>,
    /// (the PDK it is for, or None for the plug-in's own packages; the folder)
    pub symbols: Vec<(Option<String>, PathBuf)>,
    /// (tool id, its tool.json)
    pub tools: Vec<(String, PathBuf)>,
    pub scripts: Vec<PluginScript>,
}

/// A path the manifest names, inside the plug-in's folder.
fn inside(dir: &Path, rel: &str) -> Option<PathBuf> {
    if rel == "." || rel == "./" {
        return Some(dir.to_path_buf());
    }
    let safe = crate::addons::safe_entry_path(rel)?;
    Some(safe.split('/').fold(dir.to_path_buf(), |p, s| p.join(s)))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn off(mut p: Plugin, problem: impl Into<String>, fix: &str) -> Plugin {
    p.enabled = false;
    p.problem = Some((problem.into(), fix.to_string()));
    p.pdks.clear();
    p.symbols.clear();
    p.tools.clear();
    p.scripts.clear();
    p
}

/// Why a manifest does not fit this app (core/plugins.ts `pluginFit`), or None.
pub fn fit_problem(name: &str, requires: &Value, app: &str) -> Option<(String, String)> {
    let api = requires["api"].as_u64().unwrap_or(0);
    if api > PLUGIN_API {
        return Some((format!("{name} needs plug-in API {api}; this Latchworks reads API {PLUGIN_API}."), "Update Latchworks.".into()));
    }
    if api < PLUGIN_API {
        return Some((format!("{name} is written for plug-in API {api}, which this Latchworks no longer reads."), "Update the plug-in.".into()));
    }
    let range = requires["latchworks"].as_str().unwrap_or("");
    if app != "dev" && !satisfies_version(app, range) {
        let v = parse_version(app).unwrap_or([0, 0, 0]);
        let older = range.split_whitespace().any(|p| !satisfies_version(app, p) && parse_version(split_op(p).1).is_some_and(|b| b > v));
        let fix = if older { "Update Latchworks." } else { "Update the plug-in, or remove it." };
        return Some((format!("{name} needs Latchworks {range}; this is {app}."), fix.into()));
    }
    None
}

/// The plug-in in `dir`, read whole: off (with why) unless every part of it loads.
pub fn load_plugin(dir: &Path, app: &str) -> Plugin {
    let folder = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let p = Plugin { id: folder.clone(), name: folder.clone(), enabled: true, problem: None, pdks: vec![], symbols: vec![], tools: vec![], scripts: vec![] };
    let Some(m) = fs::read_to_string(dir.join(MANIFEST)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else {
        return off(p, format!("{MANIFEST} is missing or does not read."), "Reinstall it, or remove it.");
    };
    let mut p = p;
    if let Some(n) = m["name"].as_str() {
        p.name = n.to_string();
    }
    if m["format"] != PLUGIN_FORMAT {
        return off(p, format!("Its manifest is not {PLUGIN_FORMAT}."), "Update the plug-in, or remove it.");
    }
    let id = m["id"].as_str().unwrap_or("");
    if !is_plugin_id(id) || id != folder {
        return off(p, format!("Its folder is {folder} but its manifest's id is {id}."), "Reinstall it, or remove it.");
    }
    if let Some(problem) = fit_problem(&p.name.clone(), &m["requires"], app) {
        p.enabled = false;
        p.problem = Some(problem);
        return p;
    }
    let pv = &m["provides"];
    let mut missing: Vec<String> = Vec::new();
    for rel in strings(&pv["pdks"]) {
        let Some(f) = inside(dir, &rel).filter(|f| f.is_file()) else {
            missing.push(format!("{rel} is missing"));
            continue;
        };
        let val = fs::read_to_string(&f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        match val {
            Some(v) if crate::sim::validate_custom_pdk_value(&v).is_ok() && v["id"].as_str().is_some_and(crate::signoff::plain_name) => p.pdks.push(PluginPdk {
                id: v["id"].as_str().unwrap_or("").to_string(),
                dir: f.parent().map(Path::to_path_buf).unwrap_or_default(),
                version: v["version"].as_str().unwrap_or("").to_string(),
                file: f,
            }),
            _ => missing.push(format!("{rel} is not a valid PDK package")),
        }
    }
    for s in pv["symbols"].as_array().cloned().unwrap_or_default() {
        let (rel, pdk) = match &s {
            Value::String(r) => (r.clone(), None),
            o => (o["path"].as_str().unwrap_or("").to_string(), o["pdk"].as_str().map(String::from)),
        };
        match inside(dir, &rel).filter(|d| d.is_dir()) {
            Some(d) => p.symbols.push((pdk, d)),
            None => missing.push(format!("{rel} is missing")),
        }
    }
    for rel in strings(&pv["tools"]) {
        let Some(f) = inside(dir, &rel).filter(|f| f.is_file()) else {
            missing.push(format!("{rel} is missing"));
            continue;
        };
        let spec = fs::read_to_string(&f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        let tool = spec["tool"].as_str().unwrap_or("");
        if !is_plugin_id(tool) {
            missing.push(format!("{rel} names no tool"));
            continue;
        }
        let prog = spec["program"].as_str().or_else(|| spec["wasm"].as_str()).unwrap_or("");
        let folder = f.parent().unwrap_or(dir);
        if !inside(folder, prog).is_some_and(|x| x.is_file()) {
            missing.push(format!("{rel}'s program {prog} is missing"));
            continue;
        }
        p.tools.push((tool.to_string(), f));
    }
    for rel in strings(&pv["skills"]) {
        if !inside(dir, &rel).is_some_and(|d| d.join("SKILL.md").is_file()) {
            missing.push(format!("{rel} has no SKILL.md"));
        }
    }
    for rel in strings(&pv["scripts"]) {
        if rel.contains('*') {
            let cut = rel.rfind('/').map(|i| i + 1).unwrap_or(0);
            let (folder, pattern) = rel.split_at(cut);
            let (pre, post) = pattern.split_once('*').unwrap_or((pattern, ""));
            let (pre, post) = (pre.to_ascii_lowercase(), post.to_ascii_lowercase());
            let d = if folder.is_empty() { Some(dir.to_path_buf()) } else { inside(dir, folder) };
            let mut hits: Vec<String> = d
                .as_ref()
                .and_then(|d| fs::read_dir(d).ok())
                .map(|it| {
                    it.flatten()
                        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .filter(|n| {
                            let l = n.to_ascii_lowercase();
                            l.len() >= pre.len() + post.len() && l.starts_with(&pre) && l.ends_with(&post)
                        })
                        .collect()
                })
                .unwrap_or_default();
            hits.sort();
            if hits.is_empty() {
                missing.push(format!("{rel} matches no script"));
            }
            for n in hits {
                p.scripts.push(PluginScript { name: strip_tcl(&n), rel: format!("{folder}{n}"), file: d.as_ref().unwrap().join(&n) });
            }
            continue;
        }
        match inside(dir, &rel).filter(|f| f.is_file()) {
            Some(f) => p.scripts.push(PluginScript { name: strip_tcl(&f.file_name().unwrap_or_default().to_string_lossy()), rel: rel.clone(), file: f }),
            None => missing.push(format!("{rel} is missing")),
        }
    }
    if let Some(first) = missing.first() {
        let mut c = first.chars();
        let text = c.next().map(|h| h.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
        return off(p, format!("{text}."), "Reinstall it, or remove it.");
    }
    p
}

fn strip_tcl(n: &str) -> String {
    if n.to_ascii_lowercase().ends_with(".tcl") { n[..n.len() - 4].to_string() } else { n.to_string() }
}

/// A cheap signature of the plug-ins folder: each plug-in's manifest and record times.
fn folder_stamp(root: &Path, app: &str) -> String {
    let mut parts = vec![root.to_string_lossy().into_owned(), app.to_string()];
    let Ok(entries) = fs::read_dir(root) else { return format!("{}|none", parts.join("|")) };
    let mut names: Vec<String> = entries.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    for n in names.into_iter().filter(|n| !n.starts_with('.')) {
        for f in [MANIFEST, INSTALL_RECORD] {
            if let Ok(md) = fs::metadata(root.join(&n).join(f)) {
                let t = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
                parts.push(format!("{n}/{f}:{}:{t}", md.len()));
            }
        }
    }
    parts.join("|")
}

static MEMO: Mutex<Option<(String, Vec<Plugin>)>> = Mutex::new(None);

/// Every plug-in installed in `root`, each on or off (remembered until the folder changes).
pub fn installed_in(root: &Path, app: &str) -> Vec<Plugin> {
    let stamp = folder_stamp(root, app);
    let mut memo = MEMO.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((k, list)) = memo.as_ref() {
        if *k == stamp {
            return list.clone();
        }
    }
    let mut names: Vec<String> = fs::read_dir(root)
        .map(|it| it.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.sort();
    let list: Vec<Plugin> = names.into_iter().filter(|n| !n.starts_with('.') && is_plugin_id(n)).map(|n| load_plugin(&root.join(n), app)).collect();
    *memo = Some((stamp, list.clone()));
    list
}

/// The enabled plug-ins in the plug-ins folder.
pub fn enabled() -> Vec<Plugin> {
    let Some(root) = plugins_dir() else { return vec![] };
    installed_in(&root, &app_version()).into_iter().filter(|p| p.enabled).collect()
}

/// The PDK package an enabled plug-in provides under `id` (the first, by plug-in id).
pub fn plugin_pdk(id: &str) -> Option<PluginPdk> {
    enabled().into_iter().flat_map(|p| p.pdks).find(|k| k.id == id)
}

/// Every PDK package enabled plug-ins provide, one per id.
pub fn plugin_pdks() -> Vec<PluginPdk> {
    let mut out: Vec<PluginPdk> = Vec::new();
    for k in enabled().into_iter().flat_map(|p| p.pdks) {
        if !out.iter().any(|x| x.id == k.id) {
            out.push(k);
        }
    }
    out
}

/// The symbols folders enabled plug-ins give a PDK: those naming it, and a plug-in's own for the PDKs it provides.
pub fn plugin_symbol_dirs(pdk_id: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for p in enabled() {
        let own = p.pdks.iter().any(|k| k.id == pdk_id);
        for (pdk, dir) in &p.symbols {
            if pdk.as_deref() == Some(pdk_id) || (pdk.is_none() && own) {
                out.push(dir.clone());
            }
        }
    }
    out
}

/// How to start the tool an enabled plug-in provides under `id` (an executable; not WebAssembly).
pub(crate) fn plugin_tool_launch(id: &str) -> Option<Launch> {
    let (_, file) = enabled().into_iter().flat_map(|p| p.tools).find(|(t, _)| t == id)?;
    let spec: Value = serde_json::from_str(&fs::read_to_string(&file).ok()?).ok()?;
    let dir = file.parent()?;
    let program = inside(dir, spec["program"].as_str()?)?;
    if !program.is_file() {
        return None;
    }
    let d = dir.to_string_lossy().replace('\\', "/");
    let fill = |s: &str| s.replace("{dir}", &d);
    let prefix = spec["args"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(fill).collect()).unwrap_or_default();
    let env: BTreeMap<String, String> = spec["env"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), fill(v.as_str()?)))).collect()).unwrap_or_default();
    Some(Launch::plugin(program, spec["version"].as_str().map(String::from), prefix, env))
}

/// The scripts enabled plug-ins provide, as the window's `PluginScript`.
pub fn scripts_json() -> Value {
    Value::Array(
        enabled()
            .into_iter()
            .flat_map(|p| {
                let (id, name) = (p.id.clone(), p.name.clone());
                p.scripts.into_iter().map(move |s| json!({ "plugin": id, "pluginName": name, "name": s.name, "rel": s.rel }))
            })
            .collect(),
    )
}

/// A script an enabled plug-in provides, read.
pub fn read_script(plugin: &str, rel: &str) -> Result<String, String> {
    let p = enabled().into_iter().find(|p| p.id == plugin).ok_or_else(|| format!("The plug-in {plugin} is not installed or is off. Open Help → Plug-ins."))?;
    let s = p.scripts.iter().find(|s| s.rel == rel).ok_or_else(|| format!("The plug-in {plugin} has no script {rel}. Update the plug-in."))?;
    fs::read_to_string(&s.file).map_err(|e| format!("Could not read {rel}: {e}. Reinstall the plug-in."))
}

// ---------- the bundled CLI ----------

/// Runs `program cli plugins <args> --json` and returns its stdout and exit code; a run past
/// `limit` is stopped.
fn run_cli(resources: &Path, program: &Path, args: &[String], limit: Duration) -> Result<(String, String, Option<i32>), String> {
    if !program.is_file() {
        return Err(format!("This installation has no command line ({} is missing).", program.display()));
    }
    let n = crate::signoff::RUN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let work = std::env::temp_dir().join(format!("latchworks-plugins-{}-{n}", std::process::id()));
    fs::create_dir_all(&work).map_err(|e| format!("Could not make a working folder: {e}"))?;
    let result = (|| {
        let (out_file, err_file) = (work.join("out.json"), work.join("err.log"));
        let out = fs::File::create(&out_file).map_err(|e| e.to_string())?;
        let err = fs::File::create(&err_file).map_err(|e| e.to_string())?;
        let mut cmd = Command::new(program);
        cmd.arg("cli")
            .arg("plugins")
            .args(args)
            .arg("--json")
            .env("LATCHWORKS_RESOURCES", resources)
            .env("LATCHWORKS_APP_VERSION", app_version())
            .env_remove("NODE_OPTIONS")
            .current_dir(&work)
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(err);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // no console window
        }
        let mut child = cmd.spawn().map_err(|e| format!("Could not start {}: {e}", program.display()))?;
        let started = Instant::now();
        let code = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s.code(),
                Ok(None) if started.elapsed() > limit => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("It took longer than {} minutes and was stopped.", limit.as_secs() / 60));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => return Err(e.to_string()),
            }
        };
        let read = |f: &Path| fs::read(f).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        Ok((read(&out_file), read(&err_file), code))
    })();
    let _ = fs::remove_dir_all(&work);
    result
}

/// The program the plug-in commands run: LATCHWORKS_MCP_EXE, else the bundled MCP executable.
pub fn cli_program(resources: &Path) -> PathBuf {
    crate::macros::harden_program(resources)
}

/// The JSON in the CLI's output: the whole text, else its last line.
fn json_of(text: &str) -> Option<Value> {
    serde_json::from_str(text.trim()).ok().or_else(|| text.lines().rev().find(|l| !l.trim().is_empty()).and_then(|l| serde_json::from_str(l).ok()))
}

/// The plug-ins report (core/plugins.ts `PluginsReport`): installed (bundled among them) and each
/// marketplace's offer, read again from the network when `refresh`.
pub fn status_in(resources: &Path, program: &Path, refresh: bool) -> Result<Value, String> {
    let args: Vec<String> = if refresh { vec!["list".into()] } else { vec!["list".into(), "--offline".into()] };
    let (out, err, code) = run_cli(resources, program, &args, ACTION_LIMIT).map_err(|e| format!("{e} Reinstall Latchworks from https://latchworks.org/download."))?;
    match json_of(&out) {
        Some(v) if v["installed"].is_array() => Ok(v),
        _ => Err(format!("The plug-in list did not read (exit {}): {}", code.map(|c| c.to_string()).unwrap_or_else(|| "by a signal".into()), err.lines().last().unwrap_or("no message"))),
    }
}

fn result(ok: bool, message: impl Into<String>, fix: &str) -> Value {
    json!({ "ok": ok, "message": message.into(), "fix": fix })
}

/// One plug-in action through the CLI, as a list of core/plugins.ts `PluginResult`.
pub fn action_in(resources: &Path, program: &Path, action: &str, arg: &str, marketplace: Option<&str>) -> Value {
    if !["install", "update", "remove", "add-marketplace", "remove-marketplace"].contains(&action) {
        return json!([result(false, format!("Unknown plug-in action \"{action}\"."), "Use install, update, remove, add-marketplace or remove-marketplace.")]);
    }
    let mut args = vec![action.to_string()];
    if !arg.is_empty() {
        args.push(arg.to_string());
    }
    if let Some(m) = marketplace.filter(|m| !m.is_empty()) {
        args.push("--marketplace".into());
        args.push(m.to_string());
    }
    match run_cli(resources, program, &args, ACTION_LIMIT) {
        Err(e) => json!([result(false, e, "Try again; if it keeps failing, reinstall Latchworks.")]),
        Ok((out, err, code)) => match json_of(&out) {
            Some(v) if v["results"].is_array() => v["results"].clone(),
            Some(v) if v["ok"].is_boolean() => json!([v]),
            _ => {
                let msg = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("It stopped without a result.").trim().to_string();
                let _ = code;
                json!([result(false, msg, "Try again.")])
            }
        },
    }
}

// ---------- commands ----------

#[tauri::command]
pub async fn plugins_status(app: tauri::AppHandle, refresh: Option<bool>) -> Result<Value, String> {
    let resources = crate::resources_root(&app)?;
    let program = cli_program(&resources);
    tauri::async_runtime::spawn_blocking(move || status_in(&resources, &program, refresh.unwrap_or(true))).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugins_action(app: tauri::AppHandle, action: String, arg: Option<String>, marketplace: Option<String>) -> Value {
    let resources = match crate::resources_root(&app) {
        Ok(r) => r,
        Err(e) => return json!([result(false, e, "Reinstall Latchworks from https://latchworks.org/download.")]),
    };
    let program = cli_program(&resources);
    tauri::async_runtime::spawn_blocking(move || action_in(&resources, &program, &action, arg.as_deref().unwrap_or(""), marketplace.as_deref()))
        .await
        .unwrap_or_else(|e| json!([result(false, e.to_string(), "Try again.")]))
}

#[tauri::command]
pub async fn plugin_scripts() -> Value {
    tauri::async_runtime::spawn_blocking(scripts_json).await.unwrap_or_else(|_| json!([]))
}

#[tauri::command]
pub async fn read_plugin_script(plugin: String, rel: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_script(&plugin, &rel)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Held by the tests that set LATCHWORKS_PLUGINS (and read what it names).
    pub(crate) static ENV: Mutex<()> = Mutex::new(());

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("latchworks-plugins-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn manifest(id: &str, latchworks: &str, provides: Value) -> String {
        json!({ "format": PLUGIN_FORMAT, "id": id, "name": format!("{id} plug-in"), "version": "1.0.0", "publisher": "Test", "license": "MIT", "requires": { "latchworks": latchworks, "api": 1 }, "provides": provides }).to_string()
    }

    const PDK: &str = r#"{"format":"latchworks.pdk/0","id":"demo","version":"1.2.0",
        "manifest":{"name":"Demo","foundry":"Test","node":"180nm","licence":"Apache-2.0","upstream":"https://example.invalid","summary":"Test PDK"},
        "supplies":{"core":{"label":"1.8 V","nominal":1.8,"max":1.95}},"defaultSupply":"core","defaultDevices":{"nmos":"n1","pmos":"n1"},
        "devices":[{"id":"n1","kind":"nmos","label":"N1","description":"N","supply":"core","pins":[],"params":{},"spice":"M{name} {pin.d} {pin.g} {pin.s} {pin.b} n1","ratings":{"vgsMax":1.95,"vdsMax":1.95}}],
        "simulator":{"ngspice":{"corners":{"tt":{"label":"Typ","lines":[]}},"defaultCorner":"tt","temperature":{"default":27,"min":-40,"max":125}}}}"#;

    #[test]
    fn version_ranges_match_core() {
        // The same table as test/version-pins.test.ts reads through satisfiesVersion.
        for (v, r, want) in [
            ("0.3.24", ">=0.3.24", true),
            ("0.3.23", ">=0.3.24", false),
            ("0.3.24", "^0.3.0", true),
            ("0.4.0", "^0.3.0", false),
            ("1.4.0", "^1.2", true),
            ("0.0.5", "^0.0.4", false),
            ("0.3.9", "~0.3.2", true),
            ("0.4.0", "~0.3.2", false),
            ("0.3.7", "0.3", true),
            ("0.3.24", ">=0.3 <0.4", true),
            ("0.4.0", ">=0.3 <0.4", false),
            ("0.3.24", "v0.3.24", true),
            ("dev", "dev", true),
        ] {
            assert_eq!(satisfies_version(v, r), want, "{v} in {r}");
        }
        assert!(fit_problem("X", &json!({ "latchworks": ">=0.1.0", "api": 1 }), "0.3.24").is_none());
        assert_eq!(fit_problem("X", &json!({ "latchworks": ">=9.0.0", "api": 1 }), "0.3.24").unwrap().1, "Update Latchworks.");
        assert_eq!(fit_problem("X", &json!({ "latchworks": "<0.2.0", "api": 1 }), "0.3.24").unwrap().1, "Update the plug-in, or remove it.");
        assert!(fit_problem("X", &json!({ "latchworks": ">=0.1.0", "api": 2 }), "0.3.24").unwrap().0.contains("API 2"));
        assert!(fit_problem("X", &json!({ "latchworks": ">=9.0.0", "api": 1 }), "dev").is_none());
    }

    #[test]
    fn enabled_plugins_bring_pdks_symbols_tools_and_scripts() {
        let root = temp("enabled");
        let a = root.join("demo");
        write(&a.join(MANIFEST), &manifest("demo", ">=0.1.0", json!({ "pdks": ["pdk/pdk.json"], "symbols": ["symbols", { "pdk": "sky130", "path": "sky" }], "tools": ["xyce/tool.json"], "scripts": ["scripts/*.tcl", "top.tcl"] })));
        write(&a.join("pdk/pdk.json"), PDK);
        write(&a.join("symbols/res.json"), "{}");
        write(&a.join("sky/nfet.json"), "{}");
        write(&a.join("xyce/tool.json"), r#"{"tool":"xyce","version":"7.9","program":"bin/Xyce","args":["--root={dir}"]}"#);
        write(&a.join("xyce/bin/Xyce"), "#!/bin/sh\n");
        write(&a.join("scripts/ring.tcl"), "box 0 0 1 1\n");
        write(&a.join("scripts/Pads.TCL"), "box 0 0 2 2\n");
        write(&a.join("scripts/notes.txt"), "x");
        write(&a.join("top.tcl"), "puts hi\n");
        // Off: needs a newer Latchworks; another names a file it lacks; another's folder is not its id.
        write(&root.join("newer").join(MANIFEST), &manifest("newer", ">=99.0.0", json!({ "pdks": ["pdk.json"] })));
        write(&root.join("broken").join(MANIFEST), &manifest("broken", ">=0.1.0", json!({ "scripts": ["gone.tcl"] })));
        write(&root.join("moved").join(MANIFEST), &manifest("other", ">=0.1.0", json!({})));
        let list = installed_in(&root, "0.3.24");
        let by = |id: &str| list.iter().find(|p| p.id == id).unwrap();
        let d = by("demo");
        assert!(d.enabled, "{:?}", d.problem);
        assert_eq!(d.pdks.len(), 1);
        assert_eq!((d.pdks[0].id.as_str(), d.pdks[0].version.as_str()), ("demo", "1.2.0"));
        assert_eq!(d.symbols.len(), 2);
        assert_eq!(d.tools[0].0, "xyce");
        let names: Vec<(&str, &str)> = d.scripts.iter().map(|s| (s.name.as_str(), s.rel.as_str())).collect();
        assert_eq!(names, vec![("Pads", "scripts/Pads.TCL"), ("ring", "scripts/ring.tcl"), ("top", "top.tcl")]);
        let n = by("newer");
        assert!(!n.enabled);
        assert_eq!(n.problem.as_ref().unwrap().1, "Update Latchworks.");
        assert!(by("broken").problem.as_ref().unwrap().0.starts_with("Gone.tcl is missing"));
        assert!(by("moved").problem.as_ref().unwrap().0.contains("manifest's id is other"));

        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("LATCHWORKS_PLUGINS", &root);
        std::env::set_var("LATCHWORKS_APP_VERSION", "0.3.24");
        assert_eq!(plugin_pdk("demo").unwrap().file, a.join("pdk/pdk.json"));
        assert!(plugin_pdk("newer").is_none());
        assert_eq!(plugin_symbol_dirs("demo"), vec![a.join("symbols")]);
        assert_eq!(plugin_symbol_dirs("sky130"), vec![a.join("sky")]);
        let l = plugin_tool_launch("xyce").unwrap();
        assert_eq!((l.program.clone(), l.source, l.version.as_deref()), (a.join("xyce/bin/Xyce"), "plugin", Some("7.9")));
        assert_eq!(scripts_json().as_array().unwrap().len(), 3);
        assert_eq!(read_script("demo", "top.tcl").unwrap(), "puts hi\n");
        assert!(read_script("demo", "../demo/top.tcl").is_err());
        assert!(read_script("newer", "x.tcl").is_err());
        // The window lists the plug-in's package, with its symbols; its data is its own data/ folder.
        let res = root.join(".resources");
        write(&res.join("pdks/index.json"), "[]");
        let listed = crate::sim::list_pdks(&res).unwrap();
        let demo = listed.iter().find(|e| e["pdk"]["id"] == "demo").expect("listed");
        assert_eq!((demo["plugin"].as_str(), demo["custom"].as_bool()), (Some("demo"), Some(false)));
        assert!(demo["pdk"]["symbols"]["res"].is_object());
        fs::create_dir_all(a.join("pdk/data/tech")).unwrap();
        assert_eq!(crate::sim::pdk_tech_dir(&res, "demo"), Some(a.join("pdk/data/tech")));
        // An update past what the plug-in allows turns it off.
        std::env::set_var("LATCHWORKS_APP_VERSION", "0.0.1");
        assert!(plugin_pdk("demo").is_none());
        std::env::remove_var("LATCHWORKS_APP_VERSION");
        std::env::remove_var("LATCHWORKS_PLUGINS");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn actions_go_through_the_bundled_cli() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("cli");
        // A stand-in for `latchworks-mcp cli plugins … --json`: echoes what it was asked.
        let exe = dir.join("latchworks-mcp");
        write(
            &exe,
            "#!/bin/sh\n[ \"$1 $2\" = \"cli plugins\" ] || exit 2\nshift 2\ncase \"$1\" in\n  list) echo '{\"api\":1,\"app\":\"'\"$LATCHWORKS_APP_VERSION\"'\",\"dir\":\"x\",\"installed\":[],\"marketplaces\":[],\"args\":\"'\"$*\"'\"}' ;;\n  update) echo '{\"ok\":true,\"results\":[{\"ok\":true,\"message\":\"a\"},{\"ok\":true,\"message\":\"b\"}]}' ;;\n  install) echo '{\"ok\":true,\"message\":\"Installed '\"$2\"' from '\"$4\"'.\"}' ;;\n  *) echo 'plugins takes list, not that.' >&2; exit 2 ;;\nesac\n",
        );
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        let s = status_in(&dir, &exe, false).unwrap();
        assert_eq!(s["args"], "list --offline --json");
        assert_eq!(s["app"], app_version());
        assert_eq!(status_in(&dir, &exe, true).unwrap()["args"], "list --json");
        let r = action_in(&dir, &exe, "install", "demo", Some("market"));
        assert_eq!(r[0]["message"], "Installed demo from market.");
        assert_eq!(action_in(&dir, &exe, "update", "", None).as_array().unwrap().len(), 2);
        let bad = action_in(&dir, &exe, "remove-marketplace", "m", None);
        assert_eq!((bad[0]["ok"].as_bool(), bad[0]["message"].as_str()), (Some(false), Some("plugins takes list, not that.")));
        assert_eq!(action_in(&dir, &exe, "explode", "", None)[0]["ok"], false);
        assert!(status_in(&dir, &dir.join("missing"), false).unwrap_err().contains("is missing"));
        let _ = fs::remove_dir_all(&dir);
    }
}
