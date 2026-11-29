// Latchworks backend: runs ngspice, reads its results, and handles files.
// The UI builds netlists; this side never interprets a circuit or names a PDK.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(test)]
mod datapath_bench;
mod raw;
mod sim;
mod versions;
mod wire;

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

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

/// Results are returned as raw bytes (see wire.rs), not as JSON: the signal values reach
/// the UI as the simulator's own 64-bit floats.
#[tauri::command]
async fn simulate(app: tauri::AppHandle, pdk_id: String, netlist: String, job: Option<String>) -> Result<tauri::ipc::Response, String> {
    let root = resources_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || sim::simulate(&root, &pdk_id, &netlist, job.as_deref()))
        .await
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

/// Signals of a large result that were not sent with it.
#[tauri::command]
async fn result_columns(result: u64, plot: usize, vars: Vec<usize>) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || sim::result_columns(result, plot, &vars))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
fn release_results(results: Vec<u64>) {
    sim::release_results(&results);
}

#[tauri::command]
fn cancel_jobs(jobs: Vec<String>) {
    sim::cancel_jobs(&jobs);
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
fn read_project(dir: String) -> Result<Option<BTreeMap<String, String>>, String> {
    let dir = Path::new(&dir);
    let index = dir.join("project.json");
    if !index.exists() {
        return Ok(None);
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

#[tauri::command]
fn write_project(dir: String, files: BTreeMap<String, String>) -> Result<(), String> {
    for (rel, text) in files {
        if rel.split(['/', '\\']).any(|part| part == "..") || Path::new(&rel).is_absolute() {
            return Err(format!("Refusing to write outside the project folder: {rel}"));
        }
        let out = Path::new(&dir).join(&rel);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }
        fs::write(&out, text).map_err(|e| format!("Could not write {}: {e}", out.display()))?;
    }
    Ok(())
}

#[tauri::command]
fn write_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    fs::write(&path, bytes).map_err(|e| format!("Could not write {path}: {e}"))
}

fn smoke_dir() -> PathBuf {
    std::env::temp_dir().join(format!("latchworks-smoke-{}", std::process::id()))
}

/// Folder for the window self-check, when the app was started with LATCHWORKS_UI_SMOKE.
#[tauri::command]
fn smoke_config() -> Option<String> {
    std::env::var("LATCHWORKS_UI_SMOKE").ok()?;
    let dir = smoke_dir();
    let _ = fs::remove_dir_all(&dir);
    Some(dir.to_string_lossy().replace('\\', "/"))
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

/// `latchworks mcp [--project <dir> | --session <link> ...]`: run the MCP server shipped in
/// the app's resources on this process's stdin and stdout, without opening a window. This is
/// the stable entry point AI agent configs use; where the server sits inside the app can change.
fn mcp(args: &[String]) -> i32 {
    let root = installed_resources();
    let server = root.join("mcp").join(MCP_SERVER);
    if !server.is_file() {
        eprintln!(
            "[latchworks] The MCP server is missing from this installation (expected {}). Reinstall Latchworks from https://hugopaj.github.io/latchworks/download.html, or set LATCHWORKS_RESOURCES to the app's resources folder.",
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
            eprintln!("[latchworks] Could not start the MCP server {}: {e}. Reinstall Latchworks from https://hugopaj.github.io/latchworks/download.html.", server.display());
            2
        }
    }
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

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 3 && args[1] == "--selftest" {
        std::process::exit(selftest(&args[2]));
    }
    if args.len() >= 2 && args[1] == "mcp" {
        std::process::exit(mcp(&args[2..]));
    }
    if let Ok(file) = std::env::var("LATCHWORKS_UI_SMOKE") {
        // Never hang a CI job: give up if the window has not reported back in time.
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(120));
            let _ = fs::write(&file, r#"{"ok": false, "error": "the window did not report back within 120 s"}"#);
            std::process::exit(3);
        });
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![list_pdks, simulate, result_columns, release_results, cancel_jobs, job_progress, default_projects_dir, mcp_launcher, read_project, write_project, write_file, smoke_config, smoke_done, versions::snapshot, versions::list_versions, versions::read_version, versions::read_text_file])
        .build(tauri::generate_context!())
        .expect("error while running Latchworks")
        .run(|_, event| {
            // Large results are kept on disk while they are shown; do not leave them behind.
            if let tauri::RunEvent::Exit = event {
                sim::release_all();
            }
        });
}
