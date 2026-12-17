// Runs sign-off jobs (Magic, KLayout, Netgen) and native physical-design tools
// (including Yosys and OpenROAD). KLayout, Magic and Netgen ship with the app in
// `resources/signoff/<tool>/` (each with a tool.json saying how to start it, see
// core/signoff-tools.ts); a program is found as LATCHWORKS_<TOOL>, else the bundled copy, else
// on PATH. Mirrors `runSignoffJob` in core/physical-tools.ts and `executePhysicalTool` in
// tools/dev-backend.ts.

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

#[path = "signoff_cache.rs"]
mod cache;

/// Physical tools detected for `detect_physical_tools` and supported by `run_physical_tool`.
const DETECT_TOOLS: [(&str, &[&str], &str); 5] = [
    ("klayout", &["-v"], "DRC / layout viewing"),
    ("netgen", &["-batch", "quit"], "LVS"),
    ("magic", &["--version"], "DRC / PEX"),
    ("yosys", &["-V"], "Synthesis"),
    ("openroad", &["-version"], "Place and route"),
];

/// The only programs `run_signoff` may execute.
const SIGNOFF_TOOLS: &[&str] = &["magic", "klayout", "netgen"];

/// Programs that may sit beside them in `signoff/` (each with its tool.json) but that a build
/// need not have: the EM solver FastHenry (em.rs).
const OPTIONAL_BUNDLED_TOOLS: &[&str] = &["fasthenry"];

/// Environment variables stripped from caller-provided `step.env` to prevent library/shell injection.
const BLOCKED_ENV_VARS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "PATH",
    "BASH_ENV",
    "ENV",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "RUBYOPT",
    "TCLLIBPATH",
];

const STEP_LIMIT: Duration = Duration::from_secs(900);
const PHYSICAL_TOOL_LIMIT: Duration = Duration::from_secs(120);
pub(crate) static RUN: AtomicU64 = AtomicU64::new(0);

pub(crate) struct ActiveRun {
    pub(crate) stop: AtomicBool,
    dir: PathBuf,
    pub(crate) child: Mutex<Option<Child>>,
}

#[derive(Default)]
struct Shared {
    next_id: u64,
    active: HashMap<u64, Arc<ActiveRun>>,
    named: HashMap<String, u64>,
    stopped_early: HashSet<String>,
}

fn shared() -> MutexGuard<'static, Shared> {
    static SHARED: OnceLock<Mutex<Shared>> = OnceLock::new();
    SHARED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) struct ActiveGuard {
    id: u64,
    name: Option<String>,
    dir: PathBuf,
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        {
            let mut s = shared();
            s.active.remove(&self.id);
            if let Some(n) = &self.name {
                if s.named.get(n) == Some(&self.id) {
                    s.named.remove(n);
                }
            }
        }
        unlink_tech(&self.dir.join(TECH_LINK));
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Magic and Netgen split their search paths (the tech file's `include`s, `addpath`) at
/// spaces, so from a tech folder whose path has one Magic finds none of the tech file's parts
/// and checks nothing. Their steps then reach the tech folder as this folder in the job's own
/// folder, by its relative name (`TECH_LINK` / `techNeedsLink` in core/signoff-tools.ts).
const TECH_LINK: &str = "tech";

fn tech_needs_link(tech: &str, tool: &str) -> bool {
    tech.chars().any(char::is_whitespace) && (tool == "magic" || tool == "netgen")
}

/// The folders from the tech folder down to the one of a Magic step's rc file (`-rcfile {tech}/...`).
fn magic_rc_folder(job: &Job) -> Vec<String> {
    for s in &job.steps {
        let rc = s.args.iter().position(|a| a == "-rcfile").and_then(|i| s.args.get(i + 1));
        if let (true, Some(rest)) = (s.tool == "magic", rc.and_then(|r| r.strip_prefix("{tech}/"))) {
            let mut parts: Vec<String> = rest.split('/').map(str::to_string).collect();
            parts.pop();
            return parts;
        }
    }
    Vec::new()
}

/// Puts the tech folder at `at`: real folders down to the folder of Magic's rc file (`chain`),
/// the files on the way copied (a rc file that finds its tech file with `file normalize [info
/// script]` would otherwise follow a link back to the path with a space), every other folder
/// linked (on Windows a symbolic link where allowed, else a junction, which needs no privilege)
/// or, where no link can be made, copied.
fn place_tech(src: &Path, at: &Path, chain: &[String]) -> bool {
    let Ok(entries) = fs::create_dir(at).and_then(|_| fs::read_dir(src)) else {
        return false;
    };
    for e in entries.flatten() {
        let (from, to) = (e.path(), at.join(e.file_name()));
        let is_dir = fs::metadata(&from).map(|m| m.is_dir()).unwrap_or(false);
        let ok = if !is_dir {
            fs::copy(&from, &to).is_ok()
        } else if chain.first().map(|c| c.as_str()) == e.file_name().to_str() {
            place_tech(&from, &to, &chain[1..])
        } else if link_dir(&from, &to) {
            true
        } else {
            copy_dir(&from, &to).is_ok()
        };
        if !ok {
            return false;
        }
    }
    true
}

fn link_dir(from: &Path, to: &Path) -> bool {
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(from, to).is_ok() && to.exists() {
            return true;
        }
        unlink_dir(to);
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(from, to).is_ok() && to.exists() {
            return true;
        }
        unlink_dir(to);
        let (link, target) = (to.to_string_lossy().into_owned(), from.to_string_lossy().into_owned());
        // cmd's own quoting: a Windows path holds no quote; one with cmd's escapes is copied instead.
        if ![&link, &target].iter().any(|p| p.contains(['"', '%', '^', '!'])) {
            use std::os::windows::process::CommandExt;
            let made = Command::new("cmd")
                .raw_arg(format!("/D /C mklink /J \"{link}\" \"{target}\""))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if made && to.exists() {
                return true;
            }
            unlink_dir(to);
        }
    }
    false
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if fs::metadata(e.path())?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            fs::copy(e.path(), &target)?;
        }
    }
    Ok(())
}

/// Removes a link alone, never what it points to.
fn unlink_dir(at: &Path) {
    if fs::symlink_metadata(at).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        if fs::remove_file(at).is_err() {
            let _ = fs::remove_dir(at);
        }
    }
}

/// Removes the links in a job's tech folder (walking it without following any), so that
/// removing the job folder never reaches what they point to.
fn unlink_tech(at: &Path) {
    let Ok(m) = fs::symlink_metadata(at) else { return };
    if m.file_type().is_symlink() {
        unlink_dir(at);
    } else if m.is_dir() {
        for e in fs::read_dir(at).into_iter().flatten().flatten() {
            unlink_tech(&e.path());
        }
    }
}

pub(crate) fn register_run(name: Option<&str>, dir: PathBuf) -> (Arc<ActiveRun>, ActiveGuard) {
    let run = Arc::new(ActiveRun {
        stop: AtomicBool::new(false),
        dir: dir.clone(),
        child: Mutex::new(None),
    });
    let mut s = shared();
    s.next_id += 1;
    let id = s.next_id;
    if let Some(n) = name {
        if s.stopped_early.remove(n) {
            run.stop.store(true, Ordering::SeqCst);
        }
        s.named.insert(n.to_string(), id);
    }
    s.active.insert(id, run.clone());
    let guard = ActiveGuard {
        id,
        name: name.map(str::to_string),
        dir,
    };
    (run, guard)
}

fn kill_active_run(run: &ActiveRun) {
    run.stop.store(true, Ordering::SeqCst);
    let mut guard = run.child.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut c) = guard.take() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// Cancels matching named sign-off jobs (or records early cancellation if not yet started).
pub fn cancel_jobs(names: &[String]) {
    let to_kill: Vec<Arc<ActiveRun>> = {
        let mut s = shared();
        let mut out = Vec::new();
        for name in names {
            if let Some(id) = s.named.get(name).copied() {
                if let Some(run) = s.active.get(&id) {
                    run.stop.store(true, Ordering::SeqCst);
                    out.push(run.clone());
                }
            } else {
                if s.stopped_early.len() > 256 {
                    s.stopped_early.clear();
                }
                s.stopped_early.insert(name.clone());
            }
        }
        out
    };
    for run in to_kill {
        kill_active_run(&run);
    }
}

/// Cancels and kills all active sign-off and physical-tool processes and cleans their temp folders.
pub fn cancel_all() {
    let runs: Vec<Arc<ActiveRun>> = {
        let s = shared();
        s.active.values().cloned().collect()
    };
    for run in runs {
        kill_active_run(&run);
        unlink_tech(&run.dir.join(TECH_LINK));
        let _ = fs::remove_dir_all(&run.dir);
    }
}

#[derive(Deserialize)]
pub struct JobFile {
    name: String,
    text: Option<String>,
    base64: Option<String>,
}

#[derive(Deserialize)]
pub struct Step {
    tool: String,
    args: Vec<String>,
    env: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    check: String,
    pdk_id: String,
    #[serde(default)]
    job: Option<String>,
    files: Vec<JobFile>,
    steps: Vec<Step>,
    outputs: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalToolReq {
    tool: String,
    action: String,
    #[serde(default)]
    cell_name: String,
    gds_base64: Option<String>,
    spice: Option<String>,
    verilog: Option<String>,
}

pub(crate) fn plain_name(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('.') && !s.contains("..") && s.chars().all(|c| c.is_ascii_alphanumeric() || "_.$-".contains(c))
}

fn sanitize_cell_name(raw: &str) -> String {
    let mut s: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' { c } else { '_' })
        .collect();
    while s.contains("..") {
        s = s.replace("..", "_");
    }
    let trimmed = s.trim_start_matches(['.', '-']);
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '_' || c == '.' || c == '-') {
        "cell".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Removes dangerous dynamic-linker, PATH, and interpreter-injection variables from step env.
pub(crate) fn sanitize_step_env<'a, I>(entries: I, fill: impl Fn(&str) -> String) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (&'a String, &'a String)>,
{
    let mut out = BTreeMap::new();
    for (k, v) in entries {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        let upper = k.to_ascii_uppercase();
        if BLOCKED_ENV_VARS.contains(&upper.as_str()) {
            continue;
        }
        out.insert(k.clone(), fill(v));
    }
    out
}

/// Folders searched after PATH: a desktop app started from a launcher often has a short PATH.
pub(crate) fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", "/usr/bin"].iter().map(PathBuf::from).collect();
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".local").join("bin"));
        dirs.push(Path::new(&home).join(".nix-profile").join("bin"));
    }
    dirs
}

/// The first match for `name` on PATH, then in `extra_dirs()`.
pub(crate) fn find_on_path(name: &str) -> Option<PathBuf> {
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into()).split(';').map(|e| e.to_lowercase()).collect()
    } else {
        vec![String::new()]
    };
    let path = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path).chain(extra_dirs()) {
        for ext in &exts {
            let f = dir.join(format!("{name}{ext}"));
            if f.is_file() {
                return Some(f);
            }
        }
    }
    None
}

/// How to start one program: the executable, the arguments put before the job's, the
/// variables it needs, and whether its arguments are translated (see core/signoff-tools.ts).
pub(crate) struct Launch {
    pub program: PathBuf,
    pub version: Option<String>,
    pub source: &'static str,
    prefix: Vec<String>,
    env: BTreeMap<String, String>,
    strmrun: bool,
    cygwin: bool,
}

impl Launch {
    pub(crate) fn plain(program: PathBuf, source: &'static str) -> Self {
        Launch { program, version: None, source, prefix: Vec::new(), env: BTreeMap::new(), strmrun: false, cygwin: false }
    }

    /// An installed add-on's program (app/src-tauri/src/addons.rs).
    pub(crate) fn addon(program: PathBuf, version: Option<String>, prefix: Vec<String>, env: BTreeMap<String, String>) -> Self {
        Launch { program, version, source: "addon", prefix, env, strmrun: false, cygwin: false }
    }

    /// An enabled plug-in's program (app/src-tauri/src/plugins.rs).
    pub(crate) fn plugin(program: PathBuf, version: Option<String>, prefix: Vec<String>, env: BTreeMap<String, String>) -> Self {
        Launch { program, version, source: "plugin", prefix, env, strmrun: false, cygwin: false }
    }
}

/// The folder of the bundled tools: LATCHWORKS_SIGNOFF_TOOLS when set (empty: none), else
/// `<resources>/signoff`.
fn signoff_tools_dir(root: Option<&Path>) -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("LATCHWORKS_SIGNOFF_TOOLS") {
        let p = PathBuf::from(v);
        return (!p.as_os_str().is_empty() && p.is_dir()).then_some(p);
    }
    let d = root?.join("signoff");
    d.is_dir().then_some(d)
}

/// A bundled tool's start-up from `<signoff>/<tool>/tool.json`; None when it is not bundled.
pub(crate) fn bundled_tool(root: Option<&Path>, name: &str) -> Option<Launch> {
    if !SIGNOFF_TOOLS.contains(&name) && !OPTIONAL_BUNDLED_TOOLS.contains(&name) {
        return None;
    }
    let dir = signoff_tools_dir(root)?.join(name);
    let spec: Value = serde_json::from_str(&fs::read_to_string(dir.join("tool.json")).ok()?).ok()?;
    let program = dir.join(spec["program"].as_str()?);
    if !program.is_file() {
        return None;
    }
    let d = dir.to_string_lossy().replace('\\', "/");
    let fill = |s: &str| s.replace("{dir}", &d);
    let prefix = spec["args"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(fill).collect()).unwrap_or_default();
    let env = spec["env"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), fill(v.as_str()?)))).collect()).unwrap_or_default();
    Some(Launch {
        program,
        version: spec["version"].as_str().map(String::from),
        source: "bundled",
        prefix,
        env,
        strmrun: spec["argStyle"].as_str() == Some("strmrun"),
        cygwin: spec["paths"].as_str() == Some("cygwin"),
    })
}

/// LATCHWORKS_<TOOL> when it names a file, else an enabled plug-in's (src/plugins.rs), else the
/// bundled copy, else the first match on PATH.
pub(crate) fn tool_launch(root: Option<&Path>, name: &str) -> Option<Launch> {
    if let Some(p) = std::env::var_os(format!("LATCHWORKS_{}", name.to_uppercase())).map(PathBuf::from) {
        if p.is_file() {
            return Some(Launch::plain(p, "env"));
        }
    }
    if let Some(p) = crate::plugins::plugin_tool_launch(name) {
        return Some(p);
    }
    if let Some(b) = bundled_tool(root, name) {
        return Some(b);
    }
    find_on_path(name).map(|p| Launch::plain(p, "path"))
}

/// KLayout's batch arguments (`-b -r <script> -rd name=value`) as strmrun's (`-v name=value <script>`).
pub(crate) fn strmrun_args(args: &[String]) -> Vec<String> {
    let (mut vars, mut other, mut script) = (Vec::new(), Vec::new(), None);
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-b" | "-zz" | "-nc" | "-rx" => {}
            "-r" if i + 1 < args.len() => {
                i += 1;
                // Forward slashes: decks glob from their own folder, and Ruby's glob
                // matches nothing on a path with backslashes.
                script = Some(args[i].replace('\\', "/"));
            }
            "-rd" if i + 1 < args.len() => {
                i += 1;
                vars.push("-v".to_string());
                vars.push(args[i].clone());
            }
            _ if a.starts_with("-rd=") => {
                vars.push("-v".to_string());
                vars.push(a[4..].to_string());
            }
            _ => other.push(a.to_string()),
        }
        i += 1;
    }
    vars.into_iter().chain(other).chain(script).collect()
}

/// `C:\Users\x` or `C:/Users/x` as `/cygdrive/c/Users/x`; anything else unchanged.
pub(crate) fn cygwin_path(s: &str) -> String {
    let b = s.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        format!("/cygdrive/{}/{}", (b[0] as char).to_ascii_lowercase(), s[3..].replace('\\', "/"))
    } else {
        s.to_string()
    }
}

/// The arguments and variables for one step (see `launchCommand` in core/signoff-tools.ts):
/// the launch's arguments, then the job's; the launch's variables over the step's, PATH in front.
pub(crate) fn launch_command(l: &Launch, args: &[String], step_env: BTreeMap<String, String>) -> (Vec<String>, BTreeMap<String, String>) {
    let conv = |s: &str| if l.cygwin { cygwin_path(s) } else { s.to_string() };
    let job: Vec<String> = if l.strmrun { strmrun_args(args) } else { args.to_vec() };
    let full = l.prefix.iter().chain(job.iter()).map(|a| conv(a)).collect();
    let mut env: BTreeMap<String, String> = step_env.into_iter().map(|(k, v)| { let v = conv(&v); (k, v) }).collect();
    for (k, v) in &l.env {
        if k.eq_ignore_ascii_case("PATH") {
            let dir = if cfg!(windows) { v.replace('/', "\\") } else { v.clone() };
            let mut paths = vec![PathBuf::from(dir)];
            paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
            if let Ok(joined) = std::env::join_paths(paths) {
                env.insert("PATH".into(), joined.to_string_lossy().into_owned());
            }
        } else {
            env.insert(k.clone(), conv(v));
        }
    }
    (full, env)
}

/// Runs a program in `dir` with nothing on its input; stops it on cancellation or after `limit`.
/// Output goes through files so a chatty tool can never fill a pipe and hang.
pub(crate) fn run_step(
    program: &Path,
    args: &[String],
    env: &BTreeMap<String, String>,
    dir: &Path,
    tag: &str,
    limit: Duration,
    active: Option<&ActiveRun>,
) -> (Option<i32>, String, String, bool) {
    if active.is_some_and(|a| a.stop.load(Ordering::SeqCst)) {
        return (None, String::new(), "Cancelled.".into(), true);
    }
    let out_file = dir.join(format!(".{tag}.out"));
    let err_file = dir.join(format!(".{tag}.err"));
    let read = |f: &Path| fs::read(f).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let (Ok(out), Ok(err)) = (fs::File::create(&out_file), fs::File::create(&err_file)) else {
        return (None, String::new(), "Could not write in the working folder.".into(), false);
    };
    let mut cmd = Command::new(program);
    cmd.args(args).envs(env).current_dir(dir).stdin(Stdio::null()).stdout(out).stderr(err);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // no console window
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (None, String::new(), format!("Could not start {}: {e}", program.display()), false),
    };
    if let Some(a) = active {
        *a.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
    } else {
        let mut child = child;
        let started = Instant::now();
        let code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) if started.elapsed() > limit => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let mut e = read(&err_file);
                    e.push_str(&format!("\nStopped after {} seconds.", limit.as_secs()));
                    return (None, read(&out_file), e, false);
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(30)),
                Err(e) => return (None, read(&out_file), e.to_string(), false),
            }
        };
        return (code, read(&out_file), read(&err_file), false);
    }

    let a = active.unwrap();
    let started = Instant::now();
    let mut cancelled = false;
    let code = loop {
        if a.stop.load(Ordering::SeqCst) {
            let mut guard = a.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = guard.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            cancelled = true;
            break None;
        }
        let status = {
            let mut guard = a.child.lock().unwrap_or_else(|e| e.into_inner());
            let Some(c) = guard.as_mut() else {
                // Taken and killed externally (e.g. cancel_all on exit)
                cancelled = true;
                break None;
            };
            match c.try_wait() {
                Ok(Some(s)) => {
                    *guard = None;
                    Ok(Some(s))
                }
                Ok(None) if started.elapsed() > limit => {
                    let mut c = guard.take().unwrap();
                    let _ = c.kill();
                    let _ = c.wait();
                    Ok(None)
                }
                Ok(None) => Err(None),
                Err(e) => {
                    *guard = None;
                    Err(Some(e.to_string()))
                }
            }
        };
        match status {
            Ok(Some(s)) => break s.code(),
            Ok(None) => {
                let mut e = read(&err_file);
                e.push_str(&format!("\nStopped after {} minutes.", limit.as_secs() / 60));
                return (None, read(&out_file), e, false);
            }
            Err(Some(err_msg)) => return (None, read(&out_file), err_msg, false),
            Err(None) => std::thread::sleep(Duration::from_millis(30)),
        }
    };
    let mut stderr = read(&err_file);
    if cancelled && !stderr.contains("Cancelled") {
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr.push_str("Cancelled.");
    }
    (code, read(&out_file), stderr, cancelled)
}

fn extract_version(out: &str, err: &str) -> Value {
    let text = format!("{out}\n{err}");
    let digits: Vec<&str> = text
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .filter(|t| t.contains('.') && t.chars().next().is_some_and(|c| c.is_ascii_digit()) && !t.ends_with('.'))
        .collect();
    if let Some(v) = digits.first() {
        return json!(v);
    }
    let first_line = text.trim().lines().next().unwrap_or("").trim();
    if !first_line.is_empty() {
        let short: String = first_line.chars().take(80).collect();
        return json!(short);
    }
    Value::Null
}

/// Which of the physical-design programs are bundled or installed, with their versions. Never fails.
pub fn detect(root: Option<&Path>) -> Value {
    let mut all = serde_json::Map::new();
    let dir = std::env::temp_dir();
    for (name, args, role) in DETECT_TOOLS {
        let launch = tool_launch(root, name);
        if let Some(l) = launch.as_ref().filter(|l| l.source == "bundled") {
            // The bundled copies say their version; running them is not needed to know it.
            all.insert(
                name.to_string(),
                json!({ "name": name, "available": true, "version": l.version, "path": l.program.to_string_lossy(), "role": role, "source": "bundled" }),
            );
            continue;
        }
        let source = launch.as_ref().map(|l| l.source);
        let path = launch.map(|l| l.program);
        let mut version = Value::Null;
        let mut available = false;
        if let Some(p) = &path {
            let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
            let seq = RUN.fetch_add(1, Ordering::Relaxed);
            let tag = format!("latchworks-detect-{}-{seq}-{name}", std::process::id());
            let (code, out, err, _) = run_step(p, &args, &BTreeMap::new(), &dir, &tag, Duration::from_secs(8), None);
            for ext in ["out", "err"] {
                let _ = fs::remove_file(dir.join(format!(".{tag}.{ext}")));
            }
            available = code.is_some();
            if available {
                version = extract_version(&out, &err);
            }
        }
        all.insert(
            name.to_string(),
            json!({ "name": name, "available": available, "version": version, "path": path.map(|p| p.to_string_lossy().into_owned()), "role": role, "source": source }),
        );
    }
    Value::Object(all)
}

/// Runs a job. `root` is the app's resource folder; the PDK's decks are in `pdk-data/<id>/tech`.
pub fn run(root: &Path, job: &Job) -> Value {
    if !plain_name(&job.pdk_id) {
        return json!({ "steps": [], "outputs": {}, "techMissing": true });
    }
    let Some(tech_dir) = crate::sim::pdk_tech_dir(root, &job.pdk_id) else {
        return json!({ "steps": [], "outputs": {}, "techMissing": true });
    };
    let tech = crate::sim::plain_path(&tech_dir).to_string_lossy().replace('\\', "/");
    // A deck whose inputs (files, steps, tech folder, programs) are those of an earlier finished
    // run is not run again: that run's result comes back with `reused` (signoff_cache.rs).
    let launches: Option<Vec<Launch>> = job.steps.iter().map(|s| if SIGNOFF_TOOLS.contains(&s.tool.as_str()) { tool_launch(Some(root), &s.tool) } else { None }).collect();
    let cached = match (cache::cache_dir(), &launches) {
        (Some(d), Some(l)) if !job.steps.is_empty() => cache::key(job, &tech_dir, l).map(|k| (d, k)),
        _ => None,
    };
    if let Some(hit) = cached.as_ref().and_then(|(d, k)| cache::read(d, k)) {
        return with_tools(hit, job, launches.as_deref());
    }
    let check: String = job.check.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let dir = std::env::temp_dir().join(format!("latchworks-{check}-{}-{}", std::process::id(), RUN.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = fs::create_dir_all(&dir) {
        return json!({ "steps": [{ "tool": "magic", "code": null, "stdout": "", "stderr": format!("Could not create a working folder: {e}") }], "outputs": {} });
    }
    let (active, _guard) = register_run(job.job.as_deref(), dir.clone());
    let mut steps: Vec<Value> = Vec::new();
    let mut outputs = serde_json::Map::new();
    // A file that cannot be decoded or written stops the job: the tools must never run on a missing or empty GDS.
    let first = job.steps.first().map(|s| s.tool.clone()).unwrap_or_else(|| "magic".into());
    for f in &job.files {
        if !plain_name(&f.name) {
            continue;
        }
        let bytes = match &f.base64 {
            Some(b) => match base64::engine::general_purpose::STANDARD.decode(b) {
                Ok(b) => b,
                Err(e) => {
                    let _ = fs::remove_dir_all(&dir);
                    return json!({ "steps": [{ "tool": first, "code": null, "stdout": "", "stderr": format!("The job's file {} is damaged ({e}). Run the check again; if it fails again, export the GDS and run the deck by hand.", f.name) }], "outputs": {} });
                }
            },
            None => f.text.clone().unwrap_or_default().into_bytes(),
        };
        if let Err(e) = fs::write(dir.join(&f.name), &bytes) {
            let _ = fs::remove_dir_all(&dir);
            return json!({ "steps": [{ "tool": first, "code": null, "stdout": "", "stderr": format!("Could not write {} ({} bytes) into the working folder {}: {e}. Free some disk space in the temporary folder, then run the check again.", f.name, bytes.len(), dir.display()) }], "outputs": {} });
        }
    }
    // A tech path with a space reaches Magic and Netgen through a link in the job folder.
    let linked = job.steps.iter().any(|s| tech_needs_link(&tech, &s.tool)) && place_tech(&crate::sim::plain_path(&tech_dir), &dir.join(TECH_LINK), &magic_rc_folder(job));
    for (i, step) in job.steps.iter().enumerate() {
        let step_tech = if linked && tech_needs_link(&tech, &step.tool) { TECH_LINK } else { tech.as_str() };
        let fill = |s: &str| s.replace("{tech}", step_tech);
        if active.stop.load(Ordering::SeqCst) {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "Cancelled." }));
            break;
        }
        if !SIGNOFF_TOOLS.contains(&step.tool.as_str()) {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "Not a sign-off program.", "missing": true }));
            break;
        }
        let Some(launch) = tool_launch(Some(root), &step.tool) else {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "", "missing": true }));
            break;
        };
        let args: Vec<String> = step.args.iter().map(|a| fill(a)).collect();
        let (args, env) = launch_command(&launch, &args, sanitize_step_env(step.env.iter().flatten(), fill));
        let (code, stdout, stderr, cancelled) = run_step(&launch.program, &args, &env, &dir, &format!("step{i}"), STEP_LIMIT, Some(&active));
        steps.push(json!({ "tool": step.tool, "code": code, "stdout": stdout, "stderr": stderr }));
        if code.is_none() || cancelled {
            break;
        }
    }
    // A run stopped on request (`cancel_jobs`) reads nothing back and says so (core/signoff-read.ts reports it as cancelled).
    if active.stop.load(Ordering::SeqCst) {
        return json!({ "steps": steps, "outputs": outputs, "cancelled": true });
    }
    for name in &job.outputs {
        if !plain_name(name) {
            continue;
        }
        if let Ok(bytes) = fs::read(dir.join(name)) {
            outputs.insert(name.clone(), json!(String::from_utf8_lossy(&bytes)));
        }
    }
    let result = json!({ "steps": steps, "outputs": outputs });
    if let Some((d, k)) = &cached {
        if cache::cacheable(job, &result) {
            cache::write(d, k, &result);
        }
    }
    with_tools(result, job, launches.as_deref())
}

/// The run's record of its programs (`SignoffRun.tools`, core/version-pins.ts): each step's tool
/// once, with the version its tool.json gives (null for one found on PATH) and where it came from.
fn with_tools(mut run: Value, job: &Job, launches: Option<&[Launch]>) -> Value {
    let Some(launches) = launches else { return run };
    let mut seen: Vec<&str> = Vec::new();
    let mut tools: Vec<Value> = Vec::new();
    for (step, l) in job.steps.iter().zip(launches) {
        if seen.contains(&step.tool.as_str()) {
            continue;
        }
        seen.push(&step.tool);
        tools.push(json!({ "tool": step.tool, "version": l.version, "source": l.source }));
    }
    if let (Some(obj), false) = (run.as_object_mut(), tools.is_empty()) {
        obj.insert("tools".into(), Value::Array(tools));
    }
    run
}

fn contains_ci_word(lower: &str, words: &[&str]) -> bool {
    words.iter().any(|w| {
        lower.match_indices(w).any(|(idx, _)| {
            let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric();
            let end = idx + w.len();
            let after_ok = end == lower.len() || !lower.as_bytes()[end].is_ascii_alphanumeric();
            before_ok && after_ok
        })
    })
}

fn parse_log_findings(tool: &str, action: &str, log: &str) -> Vec<Value> {
    let mut findings = Vec::new();
    for raw_line in log.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let low = line.to_ascii_lowercase();
        if action == "drc" && contains_ci_word(&low, &["violation", "error", "drc error", "total drc"]) {
            let sev = if contains_ci_word(&low, &["0"]) && contains_ci_word(&low, &["total"]) {
                "info"
            } else {
                "error"
            };
            findings.push(json!({ "rule": format!("{tool}-drc"), "message": line, "severity": sev }));
        } else if action == "lvs" && contains_ci_word(&low, &["mismatch", "do not match", "error", "failed"]) {
            findings.push(json!({ "rule": format!("{tool}-lvs"), "message": line, "severity": "error" }));
        } else if low.contains("error:") && contains_ci_word(&low, &["error"]) {
            findings.push(json!({ "rule": format!("{tool}-{action}"), "message": line, "severity": "error" }));
        } else if low.contains("warning:") && contains_ci_word(&low, &["warning"]) {
            findings.push(json!({ "rule": format!("{tool}-{action}"), "message": line, "severity": "warning" }));
        }
    }
    findings
}

/// Why `openroad` runs nothing (the same text as `OPENROAD_NOT_CONFIGURED` in `core/physical-tools.ts`).
pub(crate) const OPENROAD_NOT_CONFIGURED: &str = "OpenROAD place and route needs a configured foundry standard-cell flow (the PDK's Liberty timing, cell and technology LEF, a floorplan and a place-and-route script), and Latchworks has none set up for OpenROAD, so nothing was run and nothing was checked. Harden the design with the foundry standard-cell library in the digital flow (or import a hardened foundry macro), then run DRC and LVS on the result in the layout workspace.";

/// Runs one native physical-design tool (`klayout`, `magic`, `netgen`, `yosys`, `openroad`)
/// in an isolated temp folder with injection-safe inputs. Mirrors `executePhysicalTool` in `tools/dev-backend.ts`.
pub fn run_physical_tool(root: Option<&Path>, req: PhysicalToolReq) -> Result<Value, String> {
    let tool = req.tool.as_str();
    let action = req.action.as_str();
    if !DETECT_TOOLS.iter().any(|(name, _, _)| *name == tool) {
        return Err(format!("Unknown physical tool \"{}\". Choose one of: klayout, netgen, magic, yosys, openroad.", req.tool));
    }
    if !matches!(action, "drc" | "lvs" | "pex" | "synth") {
        return Err(format!("Unknown physical tool action \"{}\". Choose one of: drc, lvs, pex, synth.", req.action));
    }
    if tool == "openroad" {
        // There is no OpenROAD flow behind this action yet: say so rather than report a check
        // that never ran.
        return Ok(json!({
            "ok": false,
            "tool": tool,
            "available": tool_launch(root, tool).is_some(),
            "findings": [],
            "log": OPENROAD_NOT_CONFIGURED,
        }));
    }
    let Some(launch) = tool_launch(root, tool) else {
        return Ok(json!({
            "ok": false,
            "tool": tool,
            "available": false,
            "findings": [],
            "log": format!("{tool} is not bundled with this build and not installed on PATH (or LATCHWORKS_{}). Latchworks' built-in {} engine can be used without installing {tool}.", tool.to_uppercase(), action.to_uppercase()),
        }));
    };

    let safe_cell = sanitize_cell_name(&req.cell_name);
    let dir = std::env::temp_dir().join(format!("latchworks-{tool}-{action}-{}-{}", std::process::id(), RUN.fetch_add(1, Ordering::Relaxed)));
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create a working folder: {e}"))?;
    let (active, _guard) = register_run(None, dir.clone());

    if let Some(b64) = &req.gds_base64 {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid gdsBase64 payload: {e}"))?;
        fs::write(dir.join(format!("{safe_cell}.gds")), bytes).map_err(|e| format!("Could not write GDS: {e}"))?;
    }
    if let Some(spice) = &req.spice {
        fs::write(dir.join(format!("{safe_cell}.spice")), spice).map_err(|e| format!("Could not write SPICE: {e}"))?;
    }
    if let Some(verilog) = &req.verilog {
        fs::write(dir.join(format!("{safe_cell}.v")), verilog).map_err(|e| format!("Could not write Verilog: {e}"))?;
    }

    let mut artifact_files: BTreeMap<&str, PathBuf> = BTreeMap::new();
    let cli_args: Vec<String> = match (tool, action) {
        ("klayout", "drc") => {
            if req.gds_base64.is_none() {
                return Ok(json!({ "ok": false, "tool": tool, "available": true, "findings": [], "log": "KLayout DRC requires gdsBase64 input." }));
            }
            let script = format!(
                "source(\"{safe_cell}.gds\")\nreport(\"Latchworks DRC\", \"report.lyrdb\")\n# Basic geometry sanity pass when no foundry DRC deck is configured\nputs \"Loaded {safe_cell}.gds\"\n"
            );
            fs::write(dir.join("drc.rb"), script).map_err(|e| e.to_string())?;
            artifact_files.insert("report.lyrdb", dir.join("report.lyrdb"));
            vec!["-b".into(), "-r".into(), "drc.rb".into()]
        }
        ("magic", "drc") => {
            if req.gds_base64.is_none() {
                return Ok(json!({ "ok": false, "tool": tool, "available": true, "findings": [], "log": "Magic DRC requires gdsBase64 input." }));
            }
            let tcl = format!("gds read {safe_cell}.gds\nload {safe_cell}\ndrc check\ndrc catchup\ndrc count total\nquit -noprompt\n");
            fs::write(dir.join("run.tcl"), tcl).map_err(|e| e.to_string())?;
            vec!["-dnull".into(), "-noconsole".into(), "run.tcl".into()]
        }
        ("magic", "pex") => {
            if req.gds_base64.is_none() {
                return Ok(json!({ "ok": false, "tool": tool, "available": true, "findings": [], "log": "Magic PEX requires gdsBase64 input." }));
            }
            let tcl = format!("gds read {safe_cell}.gds\nload {safe_cell}\nextract all\next2spice lvs\next2spice cthresh 0\next2spice -o {safe_cell}_extracted.spice\nquit -noprompt\n");
            fs::write(dir.join("run.tcl"), tcl).map_err(|e| e.to_string())?;
            artifact_files.insert("extracted.spice", dir.join(format!("{safe_cell}_extracted.spice")));
            vec!["-dnull".into(), "-noconsole".into(), "run.tcl".into()]
        }
        ("netgen", "lvs") => {
            if req.spice.is_none() {
                return Ok(json!({ "ok": false, "tool": tool, "available": true, "findings": [], "log": "Netgen LVS requires spice netlist input." }));
            }
            fs::write(dir.join("setup.tcl"), "# Latchworks default Netgen setup\n").map_err(|e| e.to_string())?;
            artifact_files.insert("lvs_report.txt", dir.join("lvs_report.txt"));
            let target = format!("{safe_cell}.spice {safe_cell}");
            vec!["-batch".into(), "lvs".into(), target.clone(), target, "setup.tcl".into(), "lvs_report.txt".into()]
        }
        ("yosys", "synth") => {
            if req.verilog.is_none() {
                return Ok(json!({ "ok": false, "tool": tool, "available": true, "findings": [], "log": "Yosys synthesis requires verilog input." }));
            }
            let ys = format!("read_verilog {safe_cell}.v\nsynth -top {safe_cell}\nstat\nwrite_json {safe_cell}_netlist.json\nwrite_verilog {safe_cell}_synth.v\n");
            fs::write(dir.join("synth.ys"), ys).map_err(|e| e.to_string())?;
            artifact_files.insert("netlist.json", dir.join(format!("{safe_cell}_netlist.json")));
            artifact_files.insert("synth.v", dir.join(format!("{safe_cell}_synth.v")));
            vec!["-s".into(), "synth.ys".into()]
        }
        _ => {
            return Ok(json!({
                "ok": false,
                "tool": tool,
                "available": true,
                "findings": [],
                "log": format!("Tool \"{tool}\" does not support action \"{action}\"."),
            }));
        }
    };

    let (cli_args, env) = launch_command(&launch, &cli_args, BTreeMap::new());
    let (code, stdout, stderr, cancelled) = run_step(&launch.program, &cli_args, &env, &dir, "phys", PHYSICAL_TOOL_LIMIT, Some(&active));
    let log = [stdout.as_str(), stderr.as_str()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n").trim().to_string();
    let findings = parse_log_findings(tool, action, &log);
    let mut artifacts = serde_json::Map::new();
    for (k, path) in artifact_files {
        if let Ok(text) = fs::read_to_string(path) {
            artifacts.insert(k.to_string(), json!(text));
        }
    }
    let ok = !cancelled && code == Some(0);
    let mut result = json!({
        "ok": ok,
        "tool": tool,
        "available": true,
        "findings": findings,
        "log": log,
    });
    if !artifacts.is_empty() {
        result["artifacts"] = Value::Object(artifacts);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests that run a Magic job (and set LATCHWORKS_MAGIC, or cancel every run) take turns.
    static MAGIC_JOBS: Mutex<()> = Mutex::new(());

    #[test]
    fn file_names_cannot_leave_the_run_folder() {
        assert!(plain_name("top.gds") && plain_name("drc.lyrdb") && plain_name("a_b-1.spice"));
        assert!(!plain_name("../x") && !plain_name("a..b") && !plain_name("a/b") && !plain_name("") && !plain_name(".hidden") && !plain_name("a b"));
    }

    #[test]
    fn dangerous_env_vars_are_stripped() {
        let mut raw = BTreeMap::new();
        raw.insert("LD_PRELOAD".into(), "/tmp/evil.so".into());
        raw.insert("ld_library_path".into(), "/tmp/evil".into());
        raw.insert("DYLD_INSERT_LIBRARIES".into(), "/tmp/evil.dylib".into());
        raw.insert("DYLD_LIBRARY_PATH".into(), "/tmp".into());
        raw.insert("PATH".into(), "/tmp".into());
        raw.insert("BASH_ENV".into(), "/tmp/evil.sh".into());
        raw.insert("ENV".into(), "/tmp/evil.sh".into());
        raw.insert("NODE_OPTIONS".into(), "--require /tmp/x".into());
        raw.insert("PYTHONPATH".into(), "/tmp".into());
        raw.insert("RUBYOPT".into(), "-r/tmp/x".into());
        raw.insert("TCLLIBPATH".into(), "/tmp".into());
        raw.insert("PDK_ROOT".into(), "{tech}".into());

        let clean = sanitize_step_env(&raw, |s| s.replace("{tech}", "/opt/pdk"));
        assert_eq!(clean.len(), 1);
        assert_eq!(clean.get("PDK_ROOT").map(String::as_str), Some("/opt/pdk"));
    }

    #[test]
    fn detect_reports_all_five_physical_tools() {
        // detect runs `magic --version`, so not while another test points LATCHWORKS_MAGIC at a stand-in.
        let _turn = MAGIC_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        let tools = detect(None);
        for name in ["klayout", "netgen", "magic", "yosys", "openroad"] {
            assert!(tools.get(name).is_some(), "missing {name}");
            assert!(tools[name]["role"].is_string());
        }
    }

    #[test]
    fn klayout_batch_arguments_become_strmrun_arguments() {
        let a: Vec<String> = ["-b", "-r", "/t/deck.drc", "-rd", "input=x.gds", "-rd", "report=r.lyrdb"].iter().map(|s| s.to_string()).collect();
        assert_eq!(strmrun_args(&a), ["-v", "input=x.gds", "-v", "report=r.lyrdb", "/t/deck.drc"]);
        let w: Vec<String> = ["-b", "-r", "C:\\t\\drc\\deck.drc"].iter().map(|s| s.to_string()).collect();
        assert_eq!(strmrun_args(&w), ["C:/t/drc/deck.drc"]);
        assert_eq!(cygwin_path("C:\\Users\\a b\\tech/x.magicrc"), "/cygdrive/c/Users/a b/tech/x.magicrc");
        assert_eq!(cygwin_path("D:/p"), "/cygdrive/d/p");
        assert_eq!(cygwin_path("layout.spice inv"), "layout.spice inv");
    }

    /// A bundled tool is started the way its tool.json says, before PATH and after LATCHWORKS_<TOOL>.
    #[test]
    fn a_bundled_tool_starts_from_its_tool_json() {
        let root = std::env::temp_dir().join(format!("latchworks-bundled-{}", std::process::id()));
        let dir = root.join("signoff").join("netgen");
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("bin").join("tclsh"), "").unwrap();
        fs::write(
            dir.join("tool.json"),
            r#"{ "tool": "netgen", "version": "1.5.272", "program": "bin/tclsh", "args": ["{dir}/netgen.tcl"], "env": { "TCL_LIBRARY": "{dir}/lib", "PATH": "{dir}/bin" }, "paths": "cygwin" }"#,
        )
        .unwrap();
        let l = bundled_tool(Some(&root), "netgen").expect("bundled netgen");
        assert_eq!(l.source, "bundled");
        assert_eq!(l.version.as_deref(), Some("1.5.272"));
        assert!(bundled_tool(Some(&root), "magic").is_none());
        assert!(bundled_tool(Some(&root), "yosys").is_none());
        let mut step = BTreeMap::new();
        step.insert("PDK_ROOT".to_string(), "C:/pdk/tech".to_string());
        let (args, env) = launch_command(&l, &["-batch".into(), "lvs".into(), "C:\\t\\setup.tcl".into()], step);
        assert_eq!(args[1..], ["-batch", "lvs", "/cygdrive/c/t/setup.tcl"]);
        assert!(args[0].ends_with("/netgen/netgen.tcl"));
        assert_eq!(env["PDK_ROOT"], "/cygdrive/c/pdk/tech");
        assert!(env["TCL_LIBRARY"].ends_with("/netgen/lib"));
        assert!(env["PATH"].contains("netgen"));
        let _ = fs::remove_dir_all(&root);
    }

    /// The tech folder placed in a job folder: real folders and copied files down to Magic's rc
    /// file, the other folders linked (a junction on Windows); removing the job folder leaves the
    /// tech folder and its files alone.
    #[test]
    fn a_tech_folder_with_a_space_is_placed_and_left_alone() {
        let root = std::env::temp_dir().join(format!("latchworks-link {}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let tech = root.join("my cache").join("tech");
        fs::create_dir_all(tech.join("pdk").join("magic")).unwrap();
        fs::create_dir_all(tech.join("pdk").join("netgen")).unwrap();
        fs::create_dir_all(tech.join("cells")).unwrap();
        fs::write(tech.join("pdk").join("magic").join("deck.magicrc"), "rc").unwrap();
        fs::write(tech.join("pdk").join("netgen").join("setup.tcl"), "setup").unwrap();
        fs::write(tech.join("cells").join("big.gds"), "gds").unwrap();
        assert!(tech_needs_link(&tech.to_string_lossy(), "magic") && tech_needs_link("C:/a b", "netgen"));
        assert!(!tech_needs_link("/opt/pdk", "magic") && !tech_needs_link("/a b", "klayout"));
        let job: Job = serde_json::from_value(json!({ "check": "lvs-netgen", "pdkId": "p", "title": "t", "files": [], "steps": [{ "tool": "magic", "args": ["-dnull", "-rcfile", "{tech}/pdk/magic/deck.magicrc", "x.tcl"] }], "outputs": [] })).unwrap();
        assert_eq!(magic_rc_folder(&job), ["pdk", "magic"]);
        let dir = root.join("job");
        fs::create_dir_all(&dir).unwrap();
        let at = dir.join(TECH_LINK);
        assert!(place_tech(&tech, &at, &magic_rc_folder(&job)));
        let real = |p: &Path| !fs::symlink_metadata(p).unwrap().file_type().is_symlink();
        assert!(real(&at.join("pdk")) && real(&at.join("pdk").join("magic")) && real(&at.join("pdk").join("magic").join("deck.magicrc")));
        assert_eq!(fs::read_to_string(at.join("pdk").join("magic").join("deck.magicrc")).unwrap(), "rc");
        assert_eq!(fs::read_to_string(at.join("pdk").join("netgen").join("setup.tcl")).unwrap(), "setup");
        assert_eq!(fs::read_to_string(at.join("cells").join("big.gds")).unwrap(), "gds");
        unlink_tech(&at);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(fs::read_to_string(tech.join("cells").join("big.gds")).unwrap(), "gds");
        assert_eq!(fs::read_to_string(tech.join("pdk").join("netgen").join("setup.tcl")).unwrap(), "setup");
        let _ = fs::remove_dir_all(&root);
    }

    /// A Magic step of a job whose tech folder has a space in its path gets the relative link.
    #[cfg(unix)]
    #[test]
    fn magic_reads_a_spaced_tech_folder_through_the_link() {
        let _turn = MAGIC_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-spaced root {}", std::process::id()));
        let tech = root.join("pdk-data").join("demo").join("tech");
        fs::create_dir_all(&tech).unwrap();
        fs::write(tech.join("demo.magicrc"), "the rc file").unwrap();
        let tool = root.join("signoff").join("magic");
        fs::create_dir_all(&tool).unwrap();
        crate::write_stand_in(&tool.join("magic"), "#!/bin/sh\necho \"$@\" > args.txt\necho \"$PDK_ROOT\" >> args.txt\ncat \"$4\" > rc.txt\n");
        fs::write(tool.join("tool.json"), r#"{ "tool": "magic", "version": "8.3.709", "program": "magic" }"#).unwrap();
        let job: Job = serde_json::from_value(json!({
            "check": "drc-magic", "pdkId": "demo", "title": "t", "files": [],
            "steps": [{ "tool": "magic", "args": ["-dnull", "-noconsole", "-rcfile", "{tech}/demo.magicrc", "drc.tcl"], "env": { "PDK_ROOT": "{tech}" } }],
            "outputs": ["args.txt", "rc.txt"]
        }))
        .unwrap();
        if std::env::var_os("LATCHWORKS_MAGIC").is_none() {
            let r = run(&root, &job);
            assert_eq!(r["outputs"]["args.txt"], "-dnull -noconsole -rcfile tech/demo.magicrc drc.tcl\ntech\n");
            assert_eq!(r["outputs"]["rc.txt"], "the rc file");
        }
        assert_eq!(fs::read_to_string(tech.join("demo.magicrc")).unwrap(), "the rc file");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cell_name_sanitization_prevents_script_injection() {
        assert_eq!(sanitize_cell_name("inv_1"), "inv_1");
        assert_eq!(sanitize_cell_name("foo\"; rm -rf /; #"), "foo___rm_-rf_____");
        assert_eq!(sanitize_cell_name("../../../etc"), "______etc");
        assert_eq!(sanitize_cell_name("..."), "cell");
        assert_eq!(sanitize_cell_name("-rf"), "rf");
    }

    #[cfg(unix)]
    #[test]
    fn run_physical_tool_executes_yosys_and_collects_artifacts() {
        let dir = std::env::temp_dir().join(format!("latchworks-phys-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("yosys");
        crate::write_stand_in(&fake, "#!/bin/sh\necho 'Warning: unused wire'\necho '{}' > top_netlist.json\necho 'module top(); endmodule' > top_synth.v\nexit 0\n");
        let _env = crate::TEST_YOSYS_ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("LATCHWORKS_YOSYS", &fake);

        let req: PhysicalToolReq = serde_json::from_value(json!({
            "tool": "yosys",
            "action": "synth",
            "pdkId": "demo_pdk",
            "cellName": "top",
            "verilog": "module top(); endmodule\n"
        }))
        .unwrap();
        let res = run_physical_tool(None, req).unwrap();
        std::env::remove_var("LATCHWORKS_YOSYS");
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(res["ok"], true);
        assert_eq!(res["available"], true);
        assert_eq!(res["artifacts"]["netlist.json"], "{}\n");
        assert_eq!(res["artifacts"]["synth.v"], "module top(); endmodule\n");
        assert_eq!(res["findings"][0]["severity"], "warning");
    }

    #[cfg(unix)]
    #[test]
    fn openroad_refuses_instead_of_reporting_a_check_that_never_ran() {
        let dir = std::env::temp_dir().join(format!("latchworks-openroad-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("openroad");
        let marker = dir.join("ran");
        crate::write_stand_in(&fake, &format!("#!/bin/sh\n[ \"$1\" = -version ] && exit 0\ntouch '{}'\nexit 0\n", marker.display()));
        std::env::set_var("LATCHWORKS_OPENROAD", &fake);
        let req: PhysicalToolReq = serde_json::from_value(json!({ "tool": "openroad", "action": "synth", "pdkId": "demo_pdk", "cellName": "top", "verilog": "module top(); endmodule\n" })).unwrap();
        let res = run_physical_tool(None, req).unwrap();
        std::env::remove_var("LATCHWORKS_OPENROAD");
        let ran = marker.exists();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(res["ok"], false);
        assert_eq!(res["available"], true);
        assert!(!ran, "OpenROAD is not started");
        let log = res["log"].as_str().unwrap();
        assert!(log.contains("nothing was checked") && log.contains("foundry standard-cell library"), "{log}");
    }

    #[test]
    fn a_job_without_installed_decks_says_so() {
        let root = std::env::temp_dir().join(format!("latchworks-signoff-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let job: Job = serde_json::from_value(json!({ "check": "drc-magic", "pdkId": "nope", "title": "t", "files": [], "steps": [], "outputs": [] })).unwrap();
        assert_eq!(run(&root, &job)["techMissing"], json!(true));
        let job: Job = serde_json::from_value(json!({ "check": "drc-magic", "pdkId": "../x", "title": "t", "files": [], "steps": [], "outputs": [] })).unwrap();
        assert_eq!(run(&root, &job)["techMissing"], json!(true));
        let _ = fs::remove_dir_all(&root);
    }

    /// Runs a real job when LATCHWORKS_SIGNOFF_JOB names a job file (JSON from core/signoff.ts)
    /// and LATCHWORKS_SIGNOFF_ROOT a resource folder; writes the result beside the job.
    #[test]
    fn a_real_job_runs_when_one_is_given() {
        let (Ok(job_file), Ok(root)) = (std::env::var("LATCHWORKS_SIGNOFF_JOB"), std::env::var("LATCHWORKS_SIGNOFF_ROOT")) else {
            return;
        };
        let job: Job = serde_json::from_str(&fs::read_to_string(&job_file).unwrap()).unwrap();
        let result = run(Path::new(&root), &job);
        assert!(result["steps"].as_array().is_some_and(|s| !s.is_empty()), "the job ran: {result}");
        fs::write(format!("{job_file}.result.json"), result.to_string()).unwrap();
        let tools = detect(Some(Path::new(&root)));
        assert!(tools["magic"]["role"].is_string());
        fs::write(format!("{job_file}.tools.json"), tools.to_string()).unwrap();
    }

    #[test]
    fn only_sign_off_programs_run_and_outputs_come_back() {
        let root = std::env::temp_dir().join(format!("latchworks-signoff-test2-{}", std::process::id()));
        fs::create_dir_all(root.join("pdk-data").join("p").join("tech")).unwrap();
        let job: Job = serde_json::from_value(json!({
            "check": "drc-magic", "pdkId": "p", "title": "t",
            "files": [{ "name": "in.txt", "text": "hello" }, { "name": "../evil", "text": "x" }, { "name": "b.bin", "base64": "aGk=" }],
            "steps": [{ "tool": "sh", "args": ["-c", "echo no"] }],
            "outputs": ["in.txt", "b.bin", "../evil", "absent.txt"]
        }))
        .unwrap();
        let r = run(&root, &job);
        assert_eq!(r["steps"][0]["missing"], json!(true));
        assert_eq!(r["outputs"], json!({ "in.txt": "hello", "b.bin": "hi" }));
        let _ = fs::remove_dir_all(&root);
    }

    /// A full-chip job (the GDS with the foundry's pad cells is about 43 MB as base64) parses
    /// from the JSON the window sends and reaches the tool byte for byte; a damaged file stops
    /// the job instead of running the deck on an empty GDS.
    #[cfg(unix)]
    #[test]
    fn a_full_chip_sized_job_reaches_the_tool_whole() {
        let root = std::env::temp_dir().join(format!("latchworks-signoff-big-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("pdk-data").join("p").join("tech")).unwrap();
        let bytes: Vec<u8> = (0..33_000_000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
        let expected = root.join("expected.gds");
        fs::write(&expected, &bytes).unwrap();
        let fake = root.join("fake-netgen");
        crate::write_stand_in(&fake, &format!("#!/bin/sh\ncmp chip.gds '{}' && echo same > same.txt\n", expected.display()));
        std::env::set_var("LATCHWORKS_NETGEN", &fake);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        assert!(b64.len() > 40_000_000);
        let text = json!({
            "check": "lvs-netgen", "pdkId": "p", "title": "t",
            "files": [{ "name": "chip.gds", "base64": b64 }],
            "steps": [{ "tool": "netgen", "args": [] }],
            "outputs": ["same.txt"]
        })
        .to_string();
        let job: Job = serde_json::from_str(&text).unwrap();
        let r = run(&root, &job);
        assert_eq!(r["steps"][0]["code"], json!(0), "{r}");
        assert_eq!(r["outputs"]["same.txt"], json!("same\n"));
        let bad: Job = serde_json::from_value(json!({
            "check": "lvs-netgen", "pdkId": "p", "files": [{ "name": "chip.gds", "base64": "not base64!" }],
            "steps": [{ "tool": "netgen", "args": [] }], "outputs": ["same.txt"]
        }))
        .unwrap();
        let r = run(&root, &bad);
        std::env::remove_var("LATCHWORKS_NETGEN");
        assert_eq!(r["steps"][0]["code"], json!(null));
        assert!(r["steps"][0]["stderr"].as_str().unwrap().contains("chip.gds is damaged"), "{r}");
        assert_eq!(r["outputs"], json!({}));
        let _ = fs::remove_dir_all(&root);
    }

    /// A deck whose inputs are those of an earlier finished run is not run again; any change to
    /// a file, the tech folder or the program runs it, and a failed run is never kept.
    #[cfg(unix)]
    #[test]
    fn a_finished_run_is_reused_until_an_input_changes() {
        let _turn = MAGIC_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-signoff-reuse-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let tech = root.join("pdk-data").join("p").join("tech");
        fs::create_dir_all(&tech).unwrap();
        fs::write(tech.join("rules.tech"), "a").unwrap();
        let count = root.join("count.txt");
        let fake = root.join("fake-magic");
        crate::write_stand_in(&fake, &format!("#!/bin/sh\necho run >> '{}'\ncat in.gds > out.txt\n", count.display()));
        std::env::set_var("LATCHWORKS_MAGIC", &fake);
        std::env::set_var("LATCHWORKS_SIGNOFF_CACHE", root.join("cache"));
        let job = |gds: &str| -> Job {
            serde_json::from_value(json!({
                "check": "drc-magic", "pdkId": "p", "files": [{ "name": "in.gds", "text": gds }],
                "steps": [{ "tool": "magic", "args": ["{tech}/rules.tech"] }], "outputs": ["out.txt"]
            }))
            .unwrap()
        };
        let runs = || fs::read_to_string(&count).map(|s| s.lines().count()).unwrap_or(0);
        let first = run(&root, &job("one"));
        assert_eq!(first["outputs"]["out.txt"], json!("one"), "{first}");
        assert!(first.get("reused").is_none());
        let again = run(&root, &job("one"));
        assert_eq!(runs(), 1, "the same inputs are not run again");
        assert_eq!(again["outputs"], first["outputs"]);
        assert!(again["reused"]["at"].as_str().is_some_and(|t| t.ends_with('Z')), "{again}");
        // Both say which program made them (core/version-pins.ts ToolVersion), the reused one too.
        for r in [&first, &again] {
            assert_eq!(r["tools"], json!([{ "tool": "magic", "version": null, "source": "env" }]), "{r}");
        }
        run(&root, &job("two"));
        assert_eq!(runs(), 2, "another GDS runs");
        fs::write(tech.join("rules.tech"), "b").unwrap();
        run(&root, &job("two"));
        assert_eq!(runs(), 3, "another deck runs");
        crate::write_stand_in(&fake, &format!("#!/bin/sh\necho run >> '{}'\necho changed > out.txt\nexit 1\n", count.display()));
        run(&root, &job("two"));
        run(&root, &job("two"));
        assert_eq!(runs(), 5, "another program runs, and a run that failed is not kept");
        std::env::remove_var("LATCHWORKS_MAGIC");
        std::env::remove_var("LATCHWORKS_SIGNOFF_CACHE");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn signoff_cancel_kills_active_child_and_cleans_dir() {
        let _turn = MAGIC_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-signoff-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("pdk-data").join("p").join("tech")).unwrap();
        let fake = root.join("fake-magic");
        crate::write_stand_in(&fake, "#!/bin/sh\nsleep 30\n");
        std::env::set_var("LATCHWORKS_MAGIC", &fake);

        let root_c = root.clone();
        let handle = std::thread::spawn(move || {
            let job: Job = serde_json::from_value(json!({
                "check": "drc-magic", "pdkId": "p", "job": "signoff-cancel-job",
                "files": [], "steps": [{ "tool": "magic", "args": [] }], "outputs": []
            }))
            .unwrap();
            run(&root_c, &job)
        });
        std::thread::sleep(Duration::from_millis(120));
        cancel_jobs(&["signoff-cancel-job".into()]);
        let res = handle.join().unwrap();
        std::env::remove_var("LATCHWORKS_MAGIC");
        assert!(res["steps"][0]["stderr"].as_str().unwrap_or("").contains("Cancelled"));
        assert_eq!(res["cancelled"], json!(true), "the run says it was cancelled, so the app reports it as such and not as a failure");
        let _ = fs::remove_dir_all(&root);
    }
}
