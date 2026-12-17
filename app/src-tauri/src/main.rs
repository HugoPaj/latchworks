// Latchworks backend: runs ngspice, reads its results, and handles files.
// The UI builds netlists; this side never interprets a circuit or names a PDK.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod addons;
mod agent_link;
#[cfg(test)]
mod datapath_bench;
mod em;
mod macros;
mod plugins;
mod raw;
mod recovery;
mod runs;
mod signoff;
mod sim;
mod updater;
mod versions;
mod wire;

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;

type Link<'a> = tauri::State<'a, Option<Arc<agent_link::AgentLink>>>;

/// Folder holding ngspice, the PDK packages and their model data.
fn resources_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = std::env::var("LATCHWORKS_RESOURCES") {
        return Ok(PathBuf::from(dir));
    }
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?.join("resources");
    Ok(sim::plain_path(&dir))
}

#[tauri::command]
fn list_pdks(app: tauri::AppHandle) -> Result<Vec<Value>, String> {
    sim::list_pdks(&resources_root(&app)?)
}

#[tauri::command]
fn save_custom_pdk(app: tauri::AppHandle, json: Value) -> Result<Value, String> {
    sim::save_custom_pdk(&resources_root(&app)?, json)
}

#[tauri::command]
fn delete_custom_pdk(app: tauri::AppHandle, id: String) -> Result<Value, String> {
    sim::delete_custom_pdk(&resources_root(&app)?, &id)
}

/// Results are returned as raw bytes (see wire.rs), not as JSON: the signal values reach
/// the UI as the simulator's own 64-bit floats.
#[tauri::command]
async fn simulate(app: tauri::AppHandle, pdk_id: String, netlist: String, job: Option<String>, engine: Option<String>) -> Result<tauri::ipc::Response, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || match engine.as_deref() {
        // The UI has already rewritten the netlist for Xyce (core/simulators.ts adaptForXyce).
        Some("xyce") => sim::simulate_xyce(&root, &pdk_id, &netlist, job.as_deref()),
        Some("vacask") => sim::simulate_vacask(&root, &pdk_id, &netlist, job.as_deref()),
        None | Some("ngspice") => sim::simulate(&root, &pdk_id, &netlist, job.as_deref()),
        Some(other) => sim::fail(format!("Unknown simulator engine \"{other}\". Choose one of: ngspice, xyce, vacask."), ""),
    })
    .await
    .map(tauri::ipc::Response::new)
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn characterize_gmid(app: tauri::AppHandle, req: Value) -> Result<Value, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || sim::characterize_gmid(&root, req))
        .await
        .map_err(|e| e.to_string())?
}

/// Whether the user's Xyce is installed (Latchworks does not bundle it), where, and its version.
#[tauri::command]
async fn find_xyce() -> Value {
    tauri::async_runtime::spawn_blocking(sim::xyce_info).await.unwrap_or_else(|_| json!({ "available": false }))
}

/// Whether the user's VACASK is installed (Latchworks does not bundle it), where, and its version.
#[tauri::command]
async fn find_vacask() -> Value {
    tauri::async_runtime::spawn_blocking(sim::vacask_info).await.unwrap_or_else(|_| json!({ "available": false }))
}

/// The on-demand add-ons (openEMS, Xyce, Yosys): catalog, what is installed here, what ships with
/// the app (Yosys in resources/yosys) and what would run.
#[tauri::command]
async fn addons_status(app: tauri::AppHandle) -> Value {
    let resources = resources_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || addons::status(resources.as_deref())).await.unwrap_or_else(|e| json!({ "addons": [], "error": e.to_string() }))
}

/// Downloads, checks (pinned SHA-256 and size) and installs an add-on; `archive` installs a local build while the pin is unpublished.
#[tauri::command]
async fn addons_install(id: String, archive: Option<String>) -> Value {
    tauri::async_runtime::spawn_blocking(move || addons::install(&id, archive.as_deref().map(std::path::Path::new)))
        .await
        .unwrap_or_else(|e| json!({ "ok": false, "message": e.to_string(), "fix": "Try again." }))
}

/// Removes an installed add-on.
#[tauri::command]
async fn addons_remove(id: String) -> Value {
    tauri::async_runtime::spawn_blocking(move || addons::remove(&id)).await.unwrap_or_else(|e| json!({ "ok": false, "message": e.to_string(), "fix": "Try again." }))
}

const SIMULATOR_META_JSON: &str = include_str!("../../../core/simulators.json");

/// All supported simulator engines with availability and capabilities.
#[tauri::command]
async fn list_simulators() -> Value {
    tauri::async_runtime::spawn_blocking(|| {
        let meta: Value = serde_json::from_str(SIMULATOR_META_JSON).unwrap_or_else(|_| json!({}));
        let x = sim::xyce_info();
        let v = sim::vacask_info();
        json!([
            {
                "id": "ngspice",
                "label": meta["ngspice"]["label"],
                "description": meta["ngspice"]["description"],
                "capabilities": meta["ngspice"]["capabilities"],
                "available": true,
                "version": "47"
            },
            {
                "id": "xyce",
                "label": meta["xyce"]["label"],
                "description": meta["xyce"]["description"],
                "capabilities": meta["xyce"]["capabilities"],
                "available": x["available"],
                "command": x["command"],
                "version": x["version"]
            },
            {
                "id": "vacask",
                "label": meta["vacask"]["label"],
                "description": meta["vacask"]["description"],
                "capabilities": meta["vacask"]["capabilities"],
                "available": v["available"],
                "command": v["command"],
                "version": v["version"]
            }
        ])
    })
    .await
    .unwrap_or_else(|_| json!([]))
}

/// Signals of a large result that were not sent with it.
#[tauri::command]
async fn result_columns(result: u64, plot: usize, vars: Vec<usize>) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || sim::result_columns(result, plot, &vars))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

/// A foundry cell's GDS file from an installed PDK (bipolars, pads), for layout export.
#[tauri::command]
async fn read_pdk_cell_file(app: tauri::AppHandle, pdk_id: String, file: String) -> Result<tauri::ipc::Response, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || sim::read_pdk_cell_file(&root, &pdk_id, &file))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
fn release_results(results: Vec<u64>) {
    sim::release_results(&results);
}

/// Magic, KLayout, Netgen (bundled with the app), Yosys and OpenROAD (when installed).
#[tauri::command]
async fn detect_physical_tools(app: tauri::AppHandle) -> Result<Value, String> {
    let root = resources_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || signoff::detect(root.as_deref())).await.map_err(|e| e.to_string())
}

/// Runs a native physical-design tool (klayout, magic, netgen, yosys, openroad) in an isolated temp directory.
#[tauri::command]
async fn run_physical_tool(app: tauri::AppHandle, req: signoff::PhysicalToolReq) -> Result<Value, String> {
    let root = resources_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || signoff::run_physical_tool(root.as_deref(), req))
        .await
        .map_err(|e| e.to_string())?
}

/// Runs one sign-off job (a foundry deck) and returns the programs' outputs.
#[tauri::command]
async fn run_signoff(app: tauri::AppHandle, job: signoff::Job) -> Result<Value, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || signoff::run(&root, &job)).await.map_err(|e| e.to_string())
}

/// Which EM solvers (FastHenry bundled with the app, openEMS when installed) are here.
#[tauri::command]
async fn detect_em_tools(app: tauri::AppHandle) -> Result<Value, String> {
    let root = resources_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || em::detect(root.as_deref())).await.map_err(|e| e.to_string())
}

/// Runs one EM job (core/em-job.ts) and returns the solver's outputs; cancelled by `cancel_jobs`.
#[tauri::command]
async fn run_em_job(app: tauri::AppHandle, job: em::EmJob) -> Result<Value, String> {
    let root = resources_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || em::run(root.as_deref(), &job)).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel_jobs(jobs: Vec<String>) {
    sim::cancel_jobs(&jobs);
    signoff::cancel_jobs(&jobs);
}

#[tauri::command]
fn job_progress(job: String) -> Value {
    sim::job_progress(&job)
}

#[tauri::command]
fn default_projects_dir(app: tauri::AppHandle) -> Result<String, String> {
    let docs = app.path().document_dir().or_else(|_| app.path().home_dir()).map_err(|e| e.to_string())?;
    Ok(docs.join("Latchworks").to_string_lossy().into_owned())
}

#[tauri::command]
fn read_project(link: Link<'_>, dir: String) -> Result<Option<BTreeMap<String, String>>, String> {
    let dir = versions::validate_project_dir(&dir)?;
    let index = dir.join("project.json");
    if !index.exists() {
        return Ok(None);
    }
    // Taken before reading: a change made while reading shows up as a change next time.
    if let Some(link) = link.inner() {
        link.seen(&dir, agent_link::signature(&dir));
    }
    let mut files = BTreeMap::new();
    files.insert("project.json".to_string(), fs::read_to_string(&index).map_err(|e| e.to_string())?);
    if let Ok(entries) = fs::read_dir(dir.join("cells")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") {
                files.insert(format!("cells/{name}"), fs::read_to_string(entry.path()).map_err(|e| e.to_string())?);
            }
        }
    }
    // The digital workspace's RTL and constraints (model/digital-files.ts), editable in any editor.
    for (name, path) in rtl_files(&dir) {
        if let Ok(text) = fs::read_to_string(&path) {
            files.insert(format!("rtl/{name}"), text);
        }
    }
    // Saved spec results, kept next to the drawings.
    if let Ok(entries) = fs::read_dir(dir.join("results")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") {
                if let Ok(text) = fs::read_to_string(entry.path()) {
                    files.insert(format!("results/{name}"), text);
                }
            }
        }
    }
    Ok(Some(files))
}

/// Prefix of the error a save gets when another program changed the folder since the window
/// last read it; the window then merges those changes (store.ts) and saves again.
const CHANGED_ON_DISK: &str = "CHANGED_ON_DISK";

#[tauri::command]
fn write_project(link: Link<'_>, dir: String, files: BTreeMap<String, String>) -> Result<(), String> {
    let root = versions::validate_project_dir(&dir)?;
    if let Some(link) = link.inner() {
        if link.changed_behind_our_back(&root) {
            return Err(format!("{CHANGED_ON_DISK}: another program changed the project folder; reloading it before saving."));
        }
    }
    for (rel, text) in &files {
        if rel.contains('\0')
            || Path::new(&rel).is_absolute()
            || Path::new(&rel).components().any(|c| matches!(c, Component::ParentDir))
            || rel.split(['/', '\\']).any(|part| part == ".." || part == ".git")
        {
            return Err(format!("Refusing to write outside the project folder: {rel}"));
        }
        let out = root.join(rel);
        // Unchanged files keep their times, so git and folder watchers see only real edits.
        if fs::read_to_string(&out).is_ok_and(|old| old == *text) {
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }
        atomic_write_bytes(&out, text.as_bytes())?;
    }
    prune_stale_cells(&root, &files)?;
    prune_stale_rtl(&root, &files)?;
    if let Some(link) = link.inner() {
        link.seen(&root, agent_link::signature(&root));
    }
    Ok(())
}

/// A whole-project save (one that carries `project.json`) removes the `cells/*.json` files no
/// longer in the project, so a deleted or renamed cell does not come back on the next load.
/// Only regular files directly inside a real `cells` folder are removed; symbolic links, folders
/// and other files are left alone. Saves of a few files (spec results, exports) prune nothing.
fn prune_stale_cells(root: &Path, files: &BTreeMap<String, String>) -> Result<(), String> {
    if !files.contains_key("project.json") {
        return Ok(());
    }
    let cells = root.join("cells");
    match fs::symlink_metadata(&cells) {
        Ok(meta) if meta.file_type().is_dir() => {}
        _ => return Ok(()),
    }
    let Ok(entries) = fs::read_dir(&cells) else { return Ok(()) };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if !kind.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") || files.contains_key(&format!("cells/{name}")) {
            continue;
        }
        fs::remove_file(entry.path()).map_err(|e| format!("Could not remove the old cell file {}: {e}", entry.path().display()))?;
    }
    Ok(())
}

/// The largest RTL file read from rtl/ (as `MAX_RTL_FILE_BYTES` in app/src/model/digital-files.ts).
const MAX_RTL_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// A plain RTL file name (app/src/model/digital-files.ts `isSafeRtlFileName`): letters, digits,
/// `_`, `-` and `.`, no dotfiles, no `..`, ending in .v, .sv, .vh, .svh or .sdc.
pub fn is_safe_rtl_file_name(name: &str) -> bool {
    if name.len() < 3 || name.len() > 96 || name.contains("..") {
        return false;
    }
    let mut chars = name.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    if !first_ok || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
        return false;
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    matches!(ext.as_str(), "v" | "sv" | "vh" | "svh" | "sdc")
}

/// The regular files directly inside a real `rtl` folder with an RTL name (no links, no folders,
/// none over the size limit), sorted by name.
pub fn rtl_files(root: &Path) -> Vec<(String, PathBuf)> {
    let rtl = root.join("rtl");
    match fs::symlink_metadata(&rtl) {
        Ok(meta) if meta.file_type().is_dir() => {}
        _ => return Vec::new(),
    }
    let Ok(entries) = fs::read_dir(&rtl) else { return Vec::new() };
    let mut out: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(|e| e.metadata().is_ok_and(|m| m.len() <= MAX_RTL_FILE_BYTES))
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(n, _)| is_safe_rtl_file_name(n))
        .collect();
    out.sort();
    out
}

/// A whole-project save removes the rtl/ files no longer in the project (a deleted or renamed
/// RTL file), as `prune_stale_cells` does for cells. Only RTL-named regular files go.
fn prune_stale_rtl(root: &Path, files: &BTreeMap<String, String>) -> Result<(), String> {
    if !files.contains_key("project.json") {
        return Ok(());
    }
    for (name, path) in rtl_files(root) {
        if !files.contains_key(&format!("rtl/{name}")) {
            fs::remove_file(&path).map_err(|e| format!("Could not remove the old RTL file {}: {e}", path.display()))?;
        }
    }
    Ok(())
}

fn atomic_write_bytes(target: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".latchworks-tmp-{}-{seq}", std::process::id()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", target.display()));
    }

    if let Err(e) = fs::rename(&tmp, target) {
        #[cfg(windows)]
        {
            let backup = parent.join(format!(".latchworks-bak-{}-{seq}", std::process::id()));
            if target.exists() && fs::rename(target, &backup).is_ok() {
                if let Err(e2) = fs::rename(&tmp, target) {
                    let _ = fs::rename(&backup, target);
                    let _ = fs::remove_file(&tmp);
                    return Err(format!("Could not write {}: {e2}", target.display()));
                }
                let _ = fs::remove_file(&backup);
                return Ok(());
            }
        }
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", target.display()));
    }
    Ok(())
}

#[tauri::command]
fn write_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let valid = versions::validate_user_file_path(&path, true)?;
    fs::write(&valid, bytes).map_err(|e| format!("Could not write {path}: {e}"))
}

fn smoke_dir() -> PathBuf {
    std::env::temp_dir().join(format!("latchworks-smoke-{}", std::process::id()))
}

/// Folder and kind of the window self-check, when the app was started with LATCHWORKS_UI_SMOKE
/// (LATCHWORKS_UI_SMOKE_MODE=agent: wait for an AI agent to edit a project live, tools/ci-check.ts).
#[tauri::command]
fn smoke_config() -> Option<Value> {
    std::env::var("LATCHWORKS_UI_SMOKE").ok()?;
    let dir = smoke_dir();
    let _ = fs::remove_dir_all(&dir);
    let mode = std::env::var("LATCHWORKS_UI_SMOKE_MODE").unwrap_or_default();
    Some(json!({ "dir": dir.to_string_lossy().replace('\\', "/"), "mode": mode }))
}

#[tauri::command]
fn smoke_done(app: tauri::AppHandle, report: String) {
    let Ok(file) = std::env::var("LATCHWORKS_UI_SMOKE") else { return };
    let _ = fs::write(&file, &report);
    let _ = fs::remove_dir_all(smoke_dir());
    let ok = serde_json::from_str::<Value>(&report).map(|v| v["ok"] == true).unwrap_or(false);
    app.exit(if ok { 0 } else { 1 });
}

/// Where the bundled resources sit relative to the program, without starting the UI:
/// next to it (Windows), in ../Resources (macOS app), or in ../lib/<name> (Linux packages).
fn installed_resources() -> PathBuf {
    if let Ok(dir) = std::env::var("LATCHWORKS_RESOURCES") {
        return PathBuf::from(dir);
    }
    let exe = std::env::current_exe().unwrap_or_default();
    let here = sim::plain_path(exe.parent().unwrap_or(Path::new(".")));
    let mut candidates = vec![here.join("resources"), here.join("../Resources/resources")];
    if let Ok(entries) = fs::read_dir(here.join("../lib")) {
        candidates.extend(entries.flatten().map(|e| e.path().join("resources")));
    }
    candidates.iter().find(|c| c.join("pdks").join("index.json").is_file()).cloned().unwrap_or_else(|| here.join("resources"))
}

/// File name of the MCP server executable inside `<resources>/mcp` (tools/build-mcp.ts).
const MCP_SERVER: &str = if cfg!(windows) { "latchworks-mcp.exe" } else { "latchworks-mcp" };

/// The program an AI agent's config starts as `<launcher> mcp ...`: a path that stays valid
/// after the app quits and across updates. Inside an AppImage the running program sits in a
/// temporary mount, so the AppImage file itself is the launcher there.
fn launcher_path() -> PathBuf {
    let exe = sim::plain_path(&std::env::current_exe().unwrap_or_default());
    if let (Some(image), Some(mount)) = (std::env::var_os("APPIMAGE"), std::env::var_os("APPDIR")) {
        // Only when this program really is the one inside that mount (the variables are also
        // inherited by anything started from another AppImage).
        let mount = fs::canonicalize(&mount).unwrap_or_else(|_| PathBuf::from(&mount));
        if !image.is_empty() && !mount.as_os_str().is_empty() && exe.starts_with(&mount) {
            return PathBuf::from(image);
        }
    }
    exe
}

/// The launcher for AI agent configs, when this installation ships the MCP server. A
/// development build without it gets an error, and the UI falls back to a source checkout.
#[tauri::command]
fn mcp_launcher(app: tauri::AppHandle) -> Result<String, String> {
    let server = resources_root(&app)?.join("mcp").join(MCP_SERVER);
    if !server.is_file() {
        return Err(format!("The MCP server is not part of this build ({} is missing). Run: node tools/bundle.ts", server.display()));
    }
    Ok(launcher_path().to_string_lossy().into_owned())
}

/// The relay this app hosts for live sessions with other computers (Share → Host a relay).
static RELAY: std::sync::Mutex<Option<(std::process::Child, String)>> = std::sync::Mutex::new(None);

/// This computer's address on its network, as others would reach it (no packet is sent).
fn lan_address() -> String {
    std::net::UdpSocket::bind(("0.0.0.0", 0))
        .and_then(|s| s.connect(("192.0.2.1", 9)).map(|_| s))
        .and_then(|s| s.local_addr())
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".into())
}

fn start_relay(server: &Path, root: &Path, port: u16) -> Result<(std::process::Child, u16), String> {
    use std::io::BufRead;
    let mut cmd = std::process::Command::new(server);
    cmd.args(["--relay", "--host", "0.0.0.0", "--port", &port.to_string(), "--exit-with-stdin"])
        .env("LATCHWORKS_RESOURCES", root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("Could not start the relay: {e}"))?;
    let stdout = child.stdout.take().ok_or("The relay has no output")?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = std::io::BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    let line = rx.recv_timeout(std::time::Duration::from_secs(20)).unwrap_or_default();
    let port = line.trim().rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
    match port {
        Some(p) if line.contains("listening") => Ok((child, p)),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("The relay did not start{}", if line.is_empty() { String::new() } else { format!(": {}", line.trim()) }))
        }
    }
}

/// Hosts a relay on this computer (port 5245, or any free one), reachable from its network.
/// Returns the address to start a session on. It stops when the app does.
#[tauri::command]
async fn host_relay(app: tauri::AppHandle) -> Result<String, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut relay = RELAY.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((child, url)) = relay.as_mut() {
            if matches!(child.try_wait(), Ok(None)) {
                return Ok(url.clone());
            }
        }
        let server = root.join("mcp").join(MCP_SERVER);
        if !server.is_file() {
            return Err(format!("This build has no relay ({} is missing). Run: node tools/bundle.ts", server.display()));
        }
        let (child, port) = start_relay(&server, &root, 5245).or_else(|_| start_relay(&server, &root, 0))?;
        let url = format!("ws://{}:{port}", lan_address());
        *relay = Some((child, url.clone()));
        Ok(url)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `latchworks mcp [--project <dir> | --session <link> ...]`: run the MCP server shipped in
/// the app's resources on this process's stdin and stdout, without opening a window. This is
/// the stable entry point AI agent configs use; where the server sits inside the app can change.
fn mcp(args: &[String]) -> i32 {
    let root = installed_resources();
    let server = root.join("mcp").join(MCP_SERVER);
    if !server.is_file() {
        eprintln!(
            "[latchworks] The MCP server is missing from this installation (expected {}). Reinstall Latchworks from https://latchworks.org/download, or set LATCHWORKS_RESOURCES to the app's resources folder.",
            server.display()
        );
        return 2;
    }
    let mut cmd = std::process::Command::new(&server);
    cmd.args(args)
        .env("LATCHWORKS_RESOURCES", &root)
        .env("LATCHWORKS_MCP_EXECUTABLE", format!("{} mcp", launcher_path().display()));
    match run_server(cmd) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("[latchworks] Could not start the MCP server {}: {e}. Reinstall Latchworks from https://latchworks.org/download.", server.display());
            2
        }
    }
}

/// `latchworks cli <command> …`: the headless CLI (tools/cli.ts) from the same executable as the
/// MCP server, with the same commands, flags and exit codes as `node tools/cli.ts` in a checkout.
fn cli(args: &[String]) -> i32 {
    let root = installed_resources();
    let server = root.join("mcp").join(MCP_SERVER);
    if !server.is_file() {
        eprintln!(
            "The command line is missing from this installation (expected {}). Reinstall Latchworks from https://latchworks.org/download, or set LATCHWORKS_RESOURCES to the app's resources folder.",
            server.display()
        );
        return 2;
    }
    let mut cmd = std::process::Command::new(&server);
    cmd.args(cli_args(args))
        .env("LATCHWORKS_RESOURCES", &root)
        .env("LATCHWORKS_MCP_EXECUTABLE", format!("{} mcp", launcher_path().display()));
    match run_cli(cmd) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("Could not start the command line {}: {e}. Reinstall Latchworks from https://latchworks.org/download.", server.display());
            2
        }
    }
}

/// What the bundled executable is given for `latchworks cli <args>`: its `cli` entry, then the args as typed.
fn cli_args(args: &[String]) -> Vec<String> {
    std::iter::once("cli".to_string()).chain(args.iter().cloned()).collect()
}

/// Becomes the CLI on Unix. On Windows it runs in this console (unlike the MCP server, which an
/// agent starts on pipes with no window), so its output reaches the terminal it was typed in.
#[cfg(unix)]
fn run_cli(cmd: std::process::Command) -> std::io::Result<i32> {
    run_server(cmd)
}

#[cfg(not(unix))]
fn run_cli(mut cmd: std::process::Command) -> std::io::Result<i32> {
    Ok(cmd.status()?.code().unwrap_or(1))
}

/// Becomes the server, so the agent's signals and pipes reach it directly; returns only on failure.
#[cfg(unix)]
fn run_server(mut cmd: std::process::Command) -> std::io::Result<i32> {
    use std::os::unix::process::CommandExt;
    Err(cmd.exec())
}

/// Runs the server on the inherited stdin, stdout and stderr and waits for it; it stops when
/// the agent closes stdin. No console window opens for it.
#[cfg(not(unix))]
fn run_server(mut cmd: std::process::Command) -> std::io::Result<i32> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    Ok(cmd.status()?.code().unwrap_or(1))
}

/// `latchworks --selftest <report.json>`: simulate the bundled reference circuits without
/// opening a window. Used by CI to prove the packaged engine works on each OS.
fn selftest(report: &str) -> i32 {
    let root = installed_resources();
    let mut results = Vec::new();
    let mut ok = true;
    match sim::list_pdks(&root) {
        Err(e) => {
            ok = false;
            results.push(json!({ "error": e }));
        }
        Ok(pdks) => {
            for entry in pdks {
                let id = entry["pdk"]["id"].as_str().unwrap_or("").to_string();
                let vdd = entry["pdk"]["supplies"][entry["pdk"]["defaultSupply"].as_str().unwrap_or("")]["nominal"].as_f64().unwrap_or(0.0);
                let netlist = fs::read_to_string(root.join("selftest").join(format!("{id}.cir"))).unwrap_or_default();
                let out = sim::simulate(&root, &id, &netlist, None);
                let (pass, detail, seconds) = sim::check_nand2(&out, vdd);
                ok &= pass && entry["installed"].as_bool().unwrap_or(false);
                results.push(json!({ "pdk": id, "installed": entry["installed"], "pass": pass, "detail": detail, "seconds": seconds }));
            }
        }
    }
    let text = serde_json::to_string_pretty(&json!({ "ok": ok, "resources": root, "results": results })).unwrap_or_default();
    let _ = fs::write(report, &text);
    println!("{text}");
    if ok { 0 } else { 1 }
}

/// `latchworks --selftest-signoff <report.json>`: run the bundled reference sign-off jobs (an
/// inverter through each PDK's DRC and LVS decks, `resources/selftest/signoff`) with the
/// bundled KLayout, Magic and Netgen, and write each job with its run. tools/ci-check.ts reads
/// the runs with the app's own report reader and requires every one to be clean.
fn selftest_signoff(report: &str) -> i32 {
    let root = installed_resources();
    let tools = signoff::detect(Some(&root));
    let mut ok = ["klayout", "magic", "netgen"].iter().all(|t| tools[*t]["source"] == "bundled");
    let mut results = Vec::new();
    let mut files: Vec<PathBuf> = fs::read_dir(root.join("selftest").join("signoff")).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    files.sort();
    ok &= !files.is_empty();
    for f in files {
        let text = fs::read_to_string(&f).unwrap_or_default();
        let (Ok(raw), Ok(job)) = (serde_json::from_str::<Value>(&text), serde_json::from_str::<signoff::Job>(&text)) else {
            ok = false;
            results.push(json!({ "file": f, "error": "not a sign-off job" }));
            continue;
        };
        let started = std::time::Instant::now();
        let run = signoff::run(&root, &job);
        let ran = run["steps"].as_array().is_some_and(|s| !s.is_empty() && s.iter().all(|s| s["code"].is_number() && s["missing"].is_null()));
        ok &= ran;
        eprintln!("{}: {} in {:.1} s", f.display(), if ran { "ran" } else { "did not run" }, started.elapsed().as_secs_f64());
        results.push(json!({ "file": f, "ran": ran, "seconds": started.elapsed().as_secs_f64(), "job": raw, "run": run }));
    }
    // EM jobs (bundle.ts writes them when FastHenry is bundled): each must run and leave its output.
    let mut em_results = Vec::new();
    let mut em_files: Vec<PathBuf> = fs::read_dir(root.join("selftest").join("em")).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    em_files.sort();
    for f in em_files {
        let text = fs::read_to_string(&f).unwrap_or_default();
        let (Ok(raw), Ok(job)) = (serde_json::from_str::<Value>(&text), serde_json::from_str::<em::EmJob>(&text)) else {
            ok = false;
            em_results.push(json!({ "file": f, "error": "not an EM job" }));
            continue;
        };
        let started = std::time::Instant::now();
        let run = em::run(Some(&root), &job);
        let ran = run["steps"].as_array().is_some_and(|s| !s.is_empty() && s.iter().all(|s| s["code"] == json!(0))) && run["outputs"].as_object().is_some_and(|o| !o.is_empty());
        ok &= ran;
        eprintln!("{}: {} in {:.1} s", f.display(), if ran { "ran" } else { "did not run" }, started.elapsed().as_secs_f64());
        em_results.push(json!({ "file": f, "ran": ran, "seconds": started.elapsed().as_secs_f64(), "job": raw, "run": run }));
    }
    let text = serde_json::to_string(&json!({ "ok": ok, "resources": root, "tools": tools, "emTools": em::detect(Some(&root)), "results": results, "em": em_results })).unwrap_or_default();
    let _ = fs::write(report, &text);
    if ok { 0 } else { 1 }
}

/// A program built for the Windows GUI subsystem has no console of its own: borrow the one it
/// was started from, so `--help` and `mcp --help` print there. Pipes (an agent, a script
/// capturing output) are left as they are.
#[cfg(windows)]
fn use_parent_console() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut core::ffi::c_void;
        fn AttachConsole(process: u32) -> i32;
    }
    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    unsafe {
        let out = GetStdHandle(STD_OUTPUT_HANDLE);
        if out.is_null() || out as isize == -1 {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}
#[cfg(not(windows))]
fn use_parent_console() {}

// ---------- the project given on the command line ----------

/// The project folder in `latchworks <folder>` (or `latchworks <folder>/project.json`), made
/// absolute against `cwd`. Flags (`--x`, macOS's `-psn_…`) are skipped; `mcp` and the other
/// subcommands never reach the window, so they are not projects either.
fn launch_project_arg(args: &[String], cwd: &Path) -> Option<String> {
    let arg = args.iter().skip(1).find(|a| !a.starts_with('-'))?;
    if matches!(arg.as_str(), "mcp" | "cli" | "help") || arg.trim().is_empty() {
        return None;
    }
    let mut path = PathBuf::from(arg);
    if path.is_relative() {
        path = cwd.join(path);
    }
    if path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("project.json")) {
        path = path.parent()?.to_path_buf();
    }
    // Tidy `.` and `..` without touching the disk (the folder may be a link or not exist).
    let mut clean = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other),
        }
    }
    Some(clean.to_string_lossy().into_owned())
}

/// The launch project, handed to the window once.
struct LaunchProject(std::sync::Mutex<Option<String>>);

#[tauri::command]
fn take_launch_project(state: tauri::State<'_, LaunchProject>) -> Option<String> {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Files a drop on the window may hand to the UI: layouts and xschem schematics.
const DROPPABLE: &[&str] = &["gds", "gds2", "gdsii", "oas", "oasis", "sch", "sym"];
const MAX_DROPPED_BYTES: u64 = 1 << 30;

fn droppable(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| DROPPABLE.iter().any(|d| d.eq_ignore_ascii_case(e)))
}

/// The bytes of a GDS/OASIS or xschem file the user dropped on the window.
#[tauri::command]
async fn read_dropped_file(path: String) -> Result<tauri::ipc::Response, String> {
    let p = PathBuf::from(&path);
    if !droppable(&p) {
        return Err(format!("{path} is not a GDS, OASIS or xschem file. Drop a .gds, .oas, .sch or .sym file."));
    }
    let meta = fs::metadata(&p).map_err(|e| format!("Could not read {path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file."));
    }
    if meta.len() > MAX_DROPPED_BYTES {
        return Err(format!("{path} is larger than 1 GB. Import it with the CLI: node tools/cli.ts import-gds."));
    }
    let bytes = fs::read(&p).map_err(|e| format!("Could not read {path}: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

// ---------- the window's size and place ----------

/// The main window's place and size in logical pixels, kept in `<app config>/window-state.json`.
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq)]
struct WindowBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    maximized: bool,
}

const MIN_WIDTH: f64 = 980.0;
const MIN_HEIGHT: f64 = 640.0;
/// Beyond this a saved value is corrupt, not a real screen.
const MAX_EXTENT: f64 = 100_000.0;

/// Saved bounds made usable: sizes at least the window's minimum, or None when a value is not a
/// number or absurd.
fn sane_bounds(b: WindowBounds) -> Option<WindowBounds> {
    let all = [b.x, b.y, b.width, b.height];
    if all.iter().any(|v| !v.is_finite() || v.abs() > MAX_EXTENT) || b.width <= 0.0 || b.height <= 0.0 {
        return None;
    }
    Some(WindowBounds { width: b.width.max(MIN_WIDTH), height: b.height.max(MIN_HEIGHT), ..b })
}

fn parse_bounds(text: &str) -> Option<WindowBounds> {
    sane_bounds(serde_json::from_str(text).ok()?)
}

/// Whether at least a 100 × 60 corner of the window's title area lies on one of the monitors
/// (logical x, y, width, height), so a window saved on a screen that is gone is not restored there.
fn reachable(b: &WindowBounds, monitors: &[(f64, f64, f64, f64)]) -> bool {
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let w = (b.x + b.width).min(mx + mw) - b.x.max(mx);
        let h = (b.y + 60.0).min(my + mh) - b.y.max(my);
        w >= 100.0 && h >= 30.0
    })
}

fn window_state_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window-state.json"))
}

/// The last normal (not maximized, not minimized) bounds and whether the window is maximized.
static WINDOW_BOUNDS: std::sync::Mutex<Option<WindowBounds>> = std::sync::Mutex::new(None);

fn current_bounds(w: &tauri::Window) -> Option<WindowBounds> {
    let sf = w.scale_factor().ok()?;
    let pos = w.outer_position().ok()?.to_logical::<f64>(sf);
    let size = w.inner_size().ok()?.to_logical::<f64>(sf);
    Some(WindowBounds { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized: false })
}

/// Follows the main window as it moves and resizes and writes its bounds when it closes (only
/// the main window's place is remembered; a project window opens where its tab was dropped).
/// When any window goes, the pop-out panels it opened go with it, and only those: closing one
/// project window leaves the others and their pop-outs open.
fn track_window(w: &tauri::Window, event: &tauri::WindowEvent) {
    if matches!(event, tauri::WindowEvent::Destroyed) {
        let label = w.label().to_string();
        PENDING_POPOUTS.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
        let owned = popouts_of(&mut POPOUT_PARENTS.lock().unwrap_or_else(|e| e.into_inner()), &label);
        for popout in owned {
            if let Some(win) = w.app_handle().get_webview_window(&popout) {
                let _ = win.close();
            }
        }
    }
    if w.label() != "main" {
        return;
    }
    match event {
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            if w.is_minimized().unwrap_or(false) {
                return;
            }
            let maximized = w.is_maximized().unwrap_or(false);
            let mut saved = WINDOW_BOUNDS.lock().unwrap_or_else(|e| e.into_inner());
            match (maximized, current_bounds(w)) {
                // Maximized: keep the size to restore to, note the state.
                (true, _) => {
                    if let Some(b) = saved.as_mut() {
                        b.maximized = true;
                    }
                }
                (false, Some(b)) => *saved = sane_bounds(b),
                (false, None) => {}
            }
        }
        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
            let saved = *WINDOW_BOUNDS.lock().unwrap_or_else(|e| e.into_inner());
            if let (Some(b), Some(file)) = (saved, window_state_file(w.app_handle())) {
                if let Some(dir) = file.parent() {
                    let _ = fs::create_dir_all(dir);
                }
                if let Ok(text) = serde_json::to_string_pretty(&b) {
                    let _ = atomic_write_bytes(&file, text.as_bytes());
                }
            }
        }
        _ => {}
    }
}

/// Only blank pop-out windows created by the UI (`PopoutWindow.tsx`) may open via `window.open`.
fn allow_popout_url(url: &tauri::Url) -> bool {
    url.as_str() == "about:blank"
}

/// Which window opened each pop-out panel (pop-out label → parent label).
static POPOUT_PARENTS: std::sync::Mutex<BTreeMap<String, String>> = std::sync::Mutex::new(BTreeMap::new());

/// Newly created pop-out labels waiting for the opener's `claim_popout_window` call (parent → FIFO).
static PENDING_POPOUTS: std::sync::Mutex<BTreeMap<String, std::collections::VecDeque<String>>> =
    std::sync::Mutex::new(BTreeMap::new());

fn record_popout(
    parents: &mut BTreeMap<String, String>,
    pending: &mut BTreeMap<String, std::collections::VecDeque<String>>,
    label: String,
    parent: String,
) {
    parents.insert(label.clone(), parent.clone());
    pending.entry(parent).or_default().push_back(label);
}

fn claim_popout(
    pending: &mut BTreeMap<String, std::collections::VecDeque<String>>,
    parent: &str,
) -> Option<String> {
    let queue = pending.get_mut(parent)?;
    let label = queue.pop_front();
    if queue.is_empty() {
        pending.remove(parent);
    }
    label
}

fn take_owned_popout(parents: &mut BTreeMap<String, String>, parent: &str, label: &str) -> bool {
    if parents.get(label).map(String::as_str) != Some(parent) {
        return false;
    }
    parents.remove(label);
    true
}

/// Returns the label of the oldest unclaimed pop-out window opened by `window`, so the UI can
/// close the native window directly when docking (`window.close()` inside wry only tears down the
/// inner webview on Windows/Linux and is ignored on macOS, leaving a blank window behind).
#[tauri::command]
fn claim_popout_window(window: tauri::Window) -> Option<String> {
    claim_popout(&mut PENDING_POPOUTS.lock().unwrap_or_else(|e| e.into_inner()), window.label())
}

/// Closes a pop-out window opened by `window`.
#[tauri::command]
fn close_popout_window(app: tauri::AppHandle, window: tauri::Window, label: String) {
    if !take_owned_popout(&mut POPOUT_PARENTS.lock().unwrap_or_else(|e| e.into_inner()), window.label(), &label) {
        return;
    }
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
}

/// Takes the pop-outs `parent` opened out of the map (and forgets the parent's own entry, when it
/// was a pop-out itself): the windows to close with it.
fn popouts_of(map: &mut BTreeMap<String, String>, parent: &str) -> Vec<String> {
    map.remove(parent);
    let owned: Vec<String> = map.iter().filter(|(_, p)| p.as_str() == parent).map(|(c, _)| c.clone()).collect();
    for c in &owned {
        map.remove(c);
    }
    owned
}

/// The `window.open` handler of an app window: pop-out panels (layout, results, review dock,
/// floating tools) open as real OS windows, owned by the window that opened them.
fn popout_handler(
    handle: tauri::AppHandle,
    parent: String,
) -> impl Fn(tauri::Url, tauri::webview::NewWindowFeatures) -> tauri::webview::NewWindowResponse<tauri::Wry> + Send + Sync + 'static {
    move |url, features| {
        if !allow_popout_url(&url) {
            return tauri::webview::NewWindowResponse::Deny;
        }
        static NEXT_POPOUT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let label = format!("popout-{}", NEXT_POPOUT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let Ok(blank) = "about:blank".parse() else {
            return tauri::webview::NewWindowResponse::Deny;
        };
        let builder = tauri::WebviewWindowBuilder::new(&handle, label.clone(), tauri::WebviewUrl::External(blank))
            .title("Latchworks")
            .inner_size(1100.0, 760.0)
            .window_features(features)
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            });
        match builder.build() {
            Ok(window) => {
                record_popout(
                    &mut POPOUT_PARENTS.lock().unwrap_or_else(|e| e.into_inner()),
                    &mut PENDING_POPOUTS.lock().unwrap_or_else(|e| e.into_inner()),
                    label,
                    parent.clone(),
                );
                tauri::webview::NewWindowResponse::Create { window }
            }
            Err(_) => tauri::webview::NewWindowResponse::Deny,
        }
    }
}

/// Builds the main window from `tauri.conf.json` with the pop-out handler.
fn create_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("missing main window config")?;
    let label = config.label.clone();
    tauri::WebviewWindowBuilder::from_config(app, &config)?
        .on_new_window(popout_handler(app.handle().clone(), label))
        .build()?;
    Ok(())
}

/// A query value with everything but RFC 3986's unreserved characters percent-encoded (UTF-8).
fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The app page a project window loads: `index.html?project=<folder>` (read by `projectFromUrl`).
fn project_window_url(dir: &str) -> String {
    format!("index.html?project={}", percent_encode(dir))
}

const PROJECT_WINDOW_PREFIX: &str = "project-";

/// A project window's size, at least the app's minimum and at most a sane screen.
fn project_window_size(width: Option<f64>, height: Option<f64>) -> (f64, f64) {
    let fit = |v: Option<f64>, min: f64, default: f64| match v {
        Some(v) if v.is_finite() && v > 0.0 => v.clamp(min, MAX_EXTENT),
        _ => default.max(min),
    };
    (fit(width, MIN_WIDTH, 1360.0), fit(height, MIN_HEIGHT, 860.0))
}

/// Opens a project in a new app window, a peer of the others (a tab torn off its strip, or Open
/// in new window): its title bar near (x, y) when that is on a screen, else centred.
#[tauri::command]
async fn open_project_window(
    app: tauri::AppHandle,
    dir: String,
    title: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    if dir.trim().is_empty() {
        return Err("No project folder was given: open the project in this window first, then move its tab.".into());
    }
    static NEXT_PROJECT_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let label = loop {
        let n = NEXT_PROJECT_WINDOW.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let label = format!("{PROJECT_WINDOW_PREFIX}{n}");
        if app.get_webview_window(&label).is_none() {
            break label;
        }
    };
    let (w, h) = project_window_size(width, height);
    let name = title.filter(|t| !t.trim().is_empty()).map(|t| format!("{t} · Latchworks")).unwrap_or_else(|| "Latchworks".into());
    let mut builder = tauri::WebviewWindowBuilder::new(&app, label.clone(), tauri::WebviewUrl::App(project_window_url(&dir).into()))
        .title(name)
        .inner_size(w, h)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .on_new_window(popout_handler(app.clone(), label.clone()))
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        });
    let placed = match (x, y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => {
            let b = WindowBounds { x, y, width: w, height: h, maximized: false };
            let monitors: Vec<(f64, f64, f64, f64)> = app
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .map(|m| {
                    let sf = m.scale_factor();
                    let p = m.position().to_logical::<f64>(sf);
                    let s = m.size().to_logical::<f64>(sf);
                    (p.x, p.y, s.width, s.height)
                })
                .collect();
            (monitors.is_empty() || reachable(&b, &monitors)).then_some((x, y))
        }
        _ => None,
    };
    builder = match placed {
        Some((x, y)) => builder.position(x, y),
        None => builder.center(),
    };
    builder.build().map_err(|e| format!("Could not open a new window: {e}. Open the project from this window's start screen instead."))?;
    Ok(label)
}

/// The app windows that show projects (the main window and the project windows), not pop-outs.
#[tauri::command]
fn list_project_windows(app: tauri::AppHandle) -> Vec<String> {
    let mut labels: Vec<String> = app.webview_windows().into_keys().filter(|l| is_project_window(l)).collect();
    labels.sort();
    labels
}

fn is_project_window(label: &str) -> bool {
    label == "main" || label.starts_with(PROJECT_WINDOW_PREFIX)
}

/// Brings an app window to the front (another window already showing the project asked for).
#[tauri::command]
fn focus_project_window(app: tauri::AppHandle, label: String) -> Result<(), String> {
    if !is_project_window(&label) {
        return Err(format!("{label} is not a project window."));
    }
    let w = app.get_webview_window(&label).ok_or_else(|| "That window has closed. Open the project again from the start screen.".to_string())?;
    let _ = w.unminimize();
    w.set_focus().map_err(|e| e.to_string())
}

/// Puts the main window back where it was last closed, when that place is still on a screen.
fn restore_window(app: &tauri::App) {
    let Some(w) = app.get_webview_window("main") else { return };
    let Some(b) = window_state_file(app.handle()).and_then(|f| fs::read_to_string(f).ok()).and_then(|t| parse_bounds(&t)) else {
        return;
    };
    let monitors: Vec<(f64, f64, f64, f64)> = w
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let sf = m.scale_factor();
            let p = m.position().to_logical::<f64>(sf);
            let s = m.size().to_logical::<f64>(sf);
            (p.x, p.y, s.width, s.height)
        })
        .collect();
    let _ = w.set_size(tauri::LogicalSize::new(b.width, b.height));
    if monitors.is_empty() || reachable(&b, &monitors) {
        let _ = w.set_position(tauri::LogicalPosition::new(b.x, b.y));
    } else {
        let _ = w.center();
    }
    *WINDOW_BOUNDS.lock().unwrap_or_else(|e| e.into_inner()) = Some(b);
    if b.maximized {
        let _ = w.maximize();
    }
}

fn help() -> String {
    format!(
        "Latchworks {}: analog and mixed-signal IC design on open PDKs.

Usage:
  latchworks                         Open the app.
  latchworks <project folder>        Open the app with that project (or its project.json).
  latchworks mcp [options]           Run the MCP server that lets an AI agent (Claude Code, Codex,
                                     Cursor, ...) work on your design. Your agent starts it; see
                                     `latchworks mcp --help`, or Connect AI agent in the app.
  latchworks cli <command> [options] Run a command of the headless CLI (check, sim, verify,
                                     signoff, export, ...) without opening a window; see
                                     `latchworks cli --help`.
  latchworks --selftest <report>     Simulate the bundled reference circuits and exit.
  latchworks --selftest-signoff <report>
                                     Run the bundled sign-off programs on each PDK's decks and exit.
  latchworks --help                  Show this help.
  latchworks --version               Show the version.
",
        env!("CARGO_PKG_VERSION")
    )
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 && matches!(args[1].as_str(), "--help" | "-h" | "/?" | "help") {
        use_parent_console();
        print!("{}", help());
        std::process::exit(0);
    }
    if args.len() >= 2 && matches!(args[1].as_str(), "--version" | "-V") {
        use_parent_console();
        println!("latchworks {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }
    if args.len() >= 3 && args[1] == "--selftest" {
        std::process::exit(selftest(&args[2]));
    }
    if args.len() >= 3 && args[1] == "--selftest-signoff" {
        std::process::exit(selftest_signoff(&args[2]));
    }
    if args.len() >= 2 && args[1] == "mcp" {
        use_parent_console();
        std::process::exit(mcp(&args[2..]));
    }
    if args.len() >= 2 && args[1] == "cli" {
        use_parent_console();
        std::process::exit(cli(&args[2..]));
    }
    if let Ok(file) = std::env::var("LATCHWORKS_UI_SMOKE") {
        // Never hang a CI job: give up if the window has not reported back in time.
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(120));
            let _ = fs::write(&file, r#"{"ok": false, "error": "the window did not report back within 120 s"}"#);
            std::process::exit(3);
        });
    }
    let launch = std::env::current_dir().ok().and_then(|cwd| launch_project_arg(&args, &cwd));
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(LaunchProject(std::sync::Mutex::new(launch)))
        .setup(|app| {
            app.manage(agent_link::start(app.handle()));
            updater::manage(app);
            create_main_window(app)?;
            restore_window(app);
            Ok(())
        })
        .on_window_event(track_window)
        .invoke_handler(tauri::generate_handler![
            open_project_window,
            list_project_windows,
            focus_project_window,
            claim_popout_window,
            close_popout_window,
            list_pdks,
            save_custom_pdk,
            delete_custom_pdk,
            simulate,
            characterize_gmid,
            find_xyce,
            find_vacask,
            list_simulators,
            result_columns,
            release_results,
            cancel_jobs,
            job_progress,
            detect_physical_tools,
            run_physical_tool,
            run_signoff,
            detect_em_tools,
            run_em_job,
            addons_status,
            addons_install,
            addons_remove,
            plugins::plugins_status,
            plugins::plugins_action,
            plugins::plugin_scripts,
            plugins::read_plugin_script,
            read_pdk_cell_file,
            default_projects_dir,
            mcp_launcher,
            read_project,
            write_project,
            write_file,
            smoke_config,
            smoke_done,
            versions::snapshot,
            versions::list_versions,
            versions::read_version,
            versions::read_text_file,
            runs::list_run_files,
            runs::read_run_file,
            runs::write_run_file,
            runs::remove_run_file,
            macros::list_macros,
            macros::read_macro,
            macros::write_macro,
            macros::write_macro_signoff,
            macros::read_macro_source,
            macros::harden_digital,
            recovery::write_recovery,
            recovery::list_recovery,
            recovery::clear_recovery,
            agent_link::agent_link_send,
            agent_link::agent_link_close,
            agent_link::agent_link_project,
            updater::updater_info,
            updater::check_update,
            updater::download_update,
            updater::install_update,
            updater::open_release_page,
            host_relay,
            take_launch_project,
            read_dropped_file
        ])
        .build(tauri::generate_context!())
        .expect("error while running Latchworks")
        .run(|app, event| {
            // Stop active child processes and remove temporary directories when closing.
            if let tauri::RunEvent::Exit = event {
                sim::cancel_all();
                sim::release_all();
                signoff::cancel_all();
                if let Some((mut child, _)) = RELAY.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                if let Some(Some(link)) = app.try_state::<Option<Arc<agent_link::AgentLink>>>().as_deref() {
                    link.forget();
                }
            }
        });
}

/// Writes a `/bin/sh` stand-in program for a test and waits until it can be run. Tests run in
/// parallel, and a child another test forks while the file is still open for writing keeps a copy
/// of that handle until it execs, so running the new file can fail with ETXTBSY ("Text file
/// busy"); the probe line lets the script be run once harmlessly until the kernel accepts it.
/// Held by tests that set or depend on LATCHWORKS_YOSYS, which the tests of one binary share.
#[cfg(test)]
pub(crate) static TEST_YOSYS_ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(all(test, unix))]
pub(crate) fn write_stand_in(path: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let body = script.strip_prefix("#!/bin/sh\n").expect("a stand-in is a /bin/sh script");
    fs::write(path, format!("#!/bin/sh\n[ -n \"$LATCHWORKS_STAND_IN_PROBE\" ] && exit 0\n{body}")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    const ETXTBSY: i32 = 26;
    for _ in 0..500 {
        match std::process::Command::new(path).env("LATCHWORKS_STAND_IN_PROBE", "1").status() {
            Ok(_) => return,
            Err(e) if e.raw_os_error() == Some(ETXTBSY) => std::thread::sleep(std::time::Duration::from_millis(10)),
            Err(e) => panic!("the stand-in {} does not run: {e}", path.display()),
        }
    }
    panic!("the stand-in {} stayed busy for 5 s", path.display());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("latchworks").chain(list.iter().copied()).map(String::from).collect()
    }

    /// A path as the platform writes it ("/work/amp" is `\work\amp` on Windows).
    fn native(p: &str) -> Option<String> {
        Some(Path::new(p).components().collect::<PathBuf>().to_string_lossy().into_owned())
    }

    #[test]
    fn the_cli_subcommand_hands_its_arguments_to_the_bundled_cli_as_typed() {
        let typed: Vec<String> = ["check", "/work/my amp", "--json"].iter().map(|s| s.to_string()).collect();
        assert_eq!(cli_args(&typed), vec!["cli", "check", "/work/my amp", "--json"]);
        assert_eq!(cli_args(&[]), vec!["cli"]);
    }

    #[test]
    fn launch_project_comes_from_the_first_positional_argument() {
        let cwd = Path::new("/home/me");
        assert_eq!(launch_project_arg(&args(&[]), cwd), None);
        assert_eq!(launch_project_arg(&args(&["--verbose"]), cwd), None);
        assert_eq!(launch_project_arg(&args(&["mcp", "--project", "/x"]), cwd), None);
        assert_eq!(launch_project_arg(&args(&["cli", "check", "/x"]), cwd), None);
        assert_eq!(launch_project_arg(&args(&["-psn_0_12345", "/work/amp"]), cwd), native("/work/amp"));
        assert_eq!(launch_project_arg(&args(&["designs/amp"]), cwd), native("/home/me/designs/amp"));
        assert_eq!(launch_project_arg(&args(&["./amp/../lna/"]), cwd), native("/home/me/lna"));
        assert_eq!(launch_project_arg(&args(&["/work/amp/project.json"]), cwd), native("/work/amp"));
        assert_eq!(launch_project_arg(&args(&["/work/amp/PROJECT.JSON"]), cwd), native("/work/amp"));
    }

    #[test]
    fn only_layout_and_xschem_files_may_be_read_from_a_drop() {
        assert!(droppable(Path::new("/x/top.gds")));
        assert!(droppable(Path::new("/x/top.OAS")));
        assert!(droppable(Path::new("/x/inv.sch")));
        assert!(!droppable(Path::new("/home/me/.ssh/id_ed25519")));
        assert!(!droppable(Path::new("/x/project.json")));
    }

    #[test]
    fn window_bounds_are_checked_and_round_trip() {
        let b = WindowBounds { x: 120.0, y: 80.0, width: 1400.0, height: 900.0, maximized: true };
        let text = serde_json::to_string(&b).unwrap();
        assert_eq!(parse_bounds(&text), Some(b));
        // Too small: grown to the window's minimum.
        let small = parse_bounds(r#"{"x":0,"y":0,"width":300,"height":200}"#).unwrap();
        assert_eq!((small.width, small.height, small.maximized), (MIN_WIDTH, MIN_HEIGHT, false));
        assert_eq!(parse_bounds(r#"{"x":0,"y":0,"width":0,"height":700}"#), None);
        assert_eq!(parse_bounds(r#"{"x":1e9,"y":0,"width":1200,"height":700}"#), None);
        assert_eq!(parse_bounds("not json"), None);
        assert_eq!(sane_bounds(WindowBounds { x: f64::NAN, y: 0.0, width: 1200.0, height: 800.0, maximized: false }), None);
    }

    #[test]
    fn a_window_on_a_screen_that_is_gone_is_not_restored_there() {
        let screens = [(0.0, 0.0, 1920.0, 1080.0), (1920.0, 0.0, 2560.0, 1440.0)];
        let at = |x: f64, y: f64| WindowBounds { x, y, width: 1200.0, height: 800.0, maximized: false };
        assert!(reachable(&at(100.0, 100.0), &screens));
        assert!(reachable(&at(3000.0, 200.0), &screens));
        assert!(!reachable(&at(5000.0, 100.0), &screens));
        assert!(!reachable(&at(100.0, 1075.0), &screens));
        assert!(reachable(&at(-1100.0, 10.0), &screens));
        assert!(!reachable(&at(-1150.0, 10.0), &screens));
    }

    #[test]
    fn write_file_validates_target_paths() {
        let dir = std::env::temp_dir().join(format!("latchworks-write-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let ok = dir.join("export.gds");
        write_file(ok.to_string_lossy().into_owned(), vec![0, 1, 2, 3]).unwrap();
        assert_eq!(fs::read(&ok).unwrap(), vec![0, 1, 2, 3]);

        assert!(write_file(format!("{}/.ssh/authorized_keys", dir.display()), b"ssh-rsa AAAA".to_vec()).is_err());
        assert!(write_file(format!("{}/../escape.txt", dir.display()), b"x".to_vec()).is_err());
        assert!(write_file("/etc/latchworks-denied".into(), b"x".to_vec()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn whole_project_save_removes_stale_rtl_files() {
        let dir = std::env::temp_dir().join(format!("lw-rtl-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let rtl = dir.join("rtl");
        fs::create_dir_all(&rtl).unwrap();
        for n in ["ctr.v", "old.sv", "constraints.sdc", "notes.txt", ".hidden.v"] {
            fs::write(rtl.join(n), "x").unwrap();
        }
        let names: Vec<String> = rtl_files(&dir).into_iter().map(|(n, _)| n).collect();
        assert_eq!(names, ["constraints.sdc", "ctr.v", "old.sv"], "only RTL names are read");
        let mut partial = BTreeMap::new();
        partial.insert("rtl/ctr.v".to_string(), "x".to_string());
        prune_stale_rtl(&dir, &partial).unwrap();
        assert!(rtl.join("old.sv").exists(), "a save of a few files prunes nothing");
        partial.insert("project.json".to_string(), "{}".to_string());
        partial.insert("rtl/constraints.sdc".to_string(), "x".to_string());
        prune_stale_rtl(&dir, &partial).unwrap();
        assert!(rtl.join("ctr.v").exists() && rtl.join("constraints.sdc").exists());
        assert!(!rtl.join("old.sv").exists(), "a deleted RTL file is removed");
        assert!(rtl.join("notes.txt").exists() && rtl.join(".hidden.v").exists(), "other files stay");
        assert!(!is_safe_rtl_file_name("../x.v") && !is_safe_rtl_file_name("a/b.v") && !is_safe_rtl_file_name("x.txt"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn whole_project_save_removes_stale_cell_files() {
        let dir = std::env::temp_dir().join(format!("latchworks-prune-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cells = dir.join("cells");
        fs::create_dir_all(cells.join("nested.json")).unwrap();
        fs::write(cells.join("amp.cell.json"), "{}").unwrap();
        fs::write(cells.join("old_name.cell.json"), "{}").unwrap();
        fs::write(cells.join("notes.txt"), "keep").unwrap();
        let outside = dir.join("outside.json");
        fs::write(&outside, "keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, cells.join("link.json")).unwrap();

        // A save of a few files (spec results) prunes nothing.
        let mut partial = BTreeMap::new();
        partial.insert("results/amp.json".to_string(), "{}".to_string());
        prune_stale_cells(&dir, &partial).unwrap();
        assert!(cells.join("old_name.cell.json").exists());

        let mut whole = BTreeMap::new();
        whole.insert("project.json".to_string(), "{}".to_string());
        whole.insert("cells/amp.cell.json".to_string(), "{}".to_string());
        prune_stale_cells(&dir, &whole).unwrap();
        assert!(cells.join("amp.cell.json").exists());
        assert!(!cells.join("old_name.cell.json").exists(), "a renamed or deleted cell's file is removed");
        assert!(cells.join("notes.txt").exists());
        assert!(cells.join("nested.json").is_dir(), "folders are left alone");
        assert!(outside.exists());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(cells.join("link.json")).is_ok(), "symbolic links are left alone");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_replaces_existing_and_leaves_no_temp_files() {
        let dir = std::env::temp_dir().join(format!("latchworks-atomic-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let target = dir.join("project.json");
        atomic_write_bytes(&target, b"first version").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first version");

        atomic_write_bytes(&target, b"second version").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second version");

        let entries: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.file_name().to_string_lossy().into_owned()))
            .collect();
        assert_eq!(entries, vec!["project.json".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn project_window_url_encodes_the_folder() {
        assert_eq!(project_window_url("/home/me/My Chip"), "index.html?project=%2Fhome%2Fme%2FMy%20Chip");
        assert_eq!(project_window_url(r"C:\Users\Jo Ann\amp&co#1"), "index.html?project=C%3A%5CUsers%5CJo%20Ann%5Camp%26co%231");
        assert_eq!(project_window_url("/tmp/é"), "index.html?project=%2Ftmp%2F%C3%A9");
        assert_eq!(percent_encode("a-b_c.d~e+f?"), "a-b_c.d~e%2Bf%3F");
        // It joins onto the app's URL as a query, so the page reads the folder back unchanged.
        let url = "tauri://localhost/".parse::<tauri::Url>().unwrap().join(&project_window_url("/a b/c?d")).unwrap();
        let dir = url.query_pairs().find(|(k, _)| k == "project").map(|(_, v)| v.into_owned());
        assert_eq!(url.path(), "/index.html");
        assert_eq!(dir.as_deref(), Some("/a b/c?d"));
    }

    #[test]
    fn project_window_size_is_clamped() {
        assert_eq!(project_window_size(Some(400.0), Some(300.0)), (MIN_WIDTH, MIN_HEIGHT));
        assert_eq!(project_window_size(Some(1500.0), Some(900.0)), (1500.0, 900.0));
        assert_eq!(project_window_size(None, Some(f64::NAN)), (1360.0, 860.0));
        assert_eq!(project_window_size(Some(1e9), Some(-5.0)), (MAX_EXTENT, 860.0));
        assert!(is_project_window("main") && is_project_window("project-3"));
        assert!(!is_project_window("popout-1"));
    }

    #[test]
    fn a_window_closes_only_its_own_popouts() {
        let mut map: BTreeMap<String, String> = [
            ("popout-1", "main"),
            ("popout-2", "project-1"),
            ("popout-3", "main"),
            ("popout-4", "project-2"),
        ]
        .into_iter()
        .map(|(c, p)| (c.to_string(), p.to_string()))
        .collect();
        assert_eq!(popouts_of(&mut map, "project-1"), vec!["popout-2".to_string()]);
        assert_eq!(map.len(), 3);
        // A pop-out closed by hand is forgotten, and its siblings stay with their window.
        assert!(popouts_of(&mut map, "popout-1").is_empty());
        assert_eq!(map.len(), 2);
        assert_eq!(popouts_of(&mut map, "main"), vec!["popout-3".to_string()]);
        assert_eq!(map.keys().cloned().collect::<Vec<_>>(), vec!["popout-4".to_string()]);
        assert!(popouts_of(&mut map, "project-9").is_empty());
    }

    #[test]
    fn only_about_blank_is_allowed_for_popout_windows() {
        assert!(allow_popout_url(&"about:blank".parse().unwrap()));
        assert!(!allow_popout_url(&"https://example.com/".parse().unwrap()));
        assert!(!allow_popout_url(&"file:///etc/passwd".parse().unwrap()));
        assert!(!allow_popout_url(&"javascript:alert(1)".parse().unwrap()));
    }

    #[test]
    fn popout_claim_is_fifo_per_parent_and_close_checks_ownership() {
        let mut parents = BTreeMap::new();
        let mut pending = BTreeMap::new();
        record_popout(&mut parents, &mut pending, "popout-1".into(), "main".into());
        record_popout(&mut parents, &mut pending, "popout-2".into(), "project-1".into());
        record_popout(&mut parents, &mut pending, "popout-3".into(), "main".into());

        assert_eq!(claim_popout(&mut pending, "main").as_deref(), Some("popout-1"));
        assert_eq!(claim_popout(&mut pending, "main").as_deref(), Some("popout-3"));
        assert_eq!(claim_popout(&mut pending, "main"), None);
        assert!(!pending.contains_key("main"));
        assert_eq!(claim_popout(&mut pending, "project-1").as_deref(), Some("popout-2"));
        assert!(pending.is_empty());

        // A window may only close pop-outs it opened, never another window's or a main/project window.
        assert!(!take_owned_popout(&mut parents, "project-1", "popout-1"));
        assert!(!take_owned_popout(&mut parents, "main", "main"));
        assert!(take_owned_popout(&mut parents, "main", "popout-1"));
        assert!(!take_owned_popout(&mut parents, "main", "popout-1"));
        assert!(take_owned_popout(&mut parents, "project-1", "popout-2"));
        assert_eq!(parents.keys().cloned().collect::<Vec<_>>(), vec!["popout-3".to_string()]);
    }
}
