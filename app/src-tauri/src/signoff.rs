// Runs sign-off jobs: a foundry deck in Magic, KLayout or Netgen, when the user has them.
// The UI builds the job (files, steps, outputs) and reads the result; this side only writes
// the files into a fresh folder, runs the programs there and hands the outputs back.
// Mirrors `runSignoffJob` in core/physical-tools.ts.

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// The only programs a job may run, with the arguments that print their version.
const TOOLS: [(&str, &[&str], &str); 3] = [("magic", &["--version"], "DRC / LVS extraction"), ("klayout", &["-v"], "DRC"), ("netgen", &["-batch", "quit"], "LVS")];
const STEP_LIMIT: Duration = Duration::from_secs(900);
static RUN: AtomicU64 = AtomicU64::new(0);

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
    files: Vec<JobFile>,
    steps: Vec<Step>,
    outputs: Vec<String>,
}

fn plain_name(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('.') && s.chars().all(|c| c.is_ascii_alphanumeric() || "_.$-".contains(c))
}

/// Folders searched after PATH: a desktop app started from a launcher often has a short PATH.
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", "/usr/bin"].iter().map(PathBuf::from).collect();
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".local").join("bin"));
        dirs.push(Path::new(&home).join(".nix-profile").join("bin"));
    }
    dirs
}

/// LATCHWORKS_<TOOL> when it names a file, else the first match on PATH.
fn find_tool(name: &str) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os(format!("LATCHWORKS_{}", name.to_uppercase())).map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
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

/// Runs a program in `dir` with nothing on its input; stops it after `limit`.
/// Output goes through files so a chatty tool can never fill a pipe and hang.
fn run_step(program: &Path, args: &[String], env: &BTreeMap<String, String>, dir: &Path, tag: &str, limit: Duration) -> (Option<i32>, String, String) {
    let out_file = dir.join(format!(".{tag}.out"));
    let err_file = dir.join(format!(".{tag}.err"));
    let read = |f: &Path| fs::read(f).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let (Ok(out), Ok(err)) = (fs::File::create(&out_file), fs::File::create(&err_file)) else {
        return (None, String::new(), "Could not write in the working folder.".into());
    };
    let mut cmd = Command::new(program);
    cmd.args(args).envs(env).current_dir(dir).stdin(Stdio::null()).stdout(out).stderr(err);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // no console window
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (None, String::new(), format!("Could not start {}: {e}", program.display())),
    };
    let started = Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if started.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                let mut e = read(&err_file);
                e.push_str(&format!("\nStopped after {} minutes.", limit.as_secs() / 60));
                return (None, read(&out_file), e);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(e) => return (None, read(&out_file), e.to_string()),
        }
    };
    (code, read(&out_file), read(&err_file))
}

/// Which of the sign-off programs are installed, with their versions. Never fails.
pub fn detect() -> Value {
    let mut all = serde_json::Map::new();
    let dir = std::env::temp_dir();
    for (name, args, role) in TOOLS {
        let path = find_tool(name);
        let mut version = Value::Null;
        let mut available = false;
        if let Some(p) = &path {
            let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
            let tag = format!("latchworks-detect-{}-{name}", std::process::id());
            let (code, out, err) = run_step(p, &args, &BTreeMap::new(), &dir, &tag, Duration::from_secs(8));
            for ext in ["out", "err"] {
                let _ = fs::remove_file(dir.join(format!(".{tag}.{ext}")));
            }
            available = code.is_some();
            let text = format!("{out}\n{err}");
            // the first thing that looks like 1.2 or 1.2.3
            let digits: Vec<&str> = text.split(|c: char| !(c.is_ascii_digit() || c == '.')).filter(|t| t.contains('.') && t.chars().next().is_some_and(|c| c.is_ascii_digit()) && !t.ends_with('.')).collect();
            if let Some(v) = digits.first() {
                version = json!(v);
            }
        }
        all.insert(name.to_string(), json!({ "name": name, "available": available, "version": version, "path": path.map(|p| p.to_string_lossy().into_owned()), "role": role }));
    }
    Value::Object(all)
}

/// Runs a job. `root` is the app's resource folder; the PDK's decks are in `pdk-data/<id>/tech`.
pub fn run(root: &Path, job: &Job) -> Value {
    if !plain_name(&job.pdk_id) {
        return json!({ "steps": [], "outputs": {}, "techMissing": true });
    }
    let tech_dir = root.join("pdk-data").join(&job.pdk_id).join("tech");
    if !tech_dir.is_dir() {
        return json!({ "steps": [], "outputs": {}, "techMissing": true });
    }
    let tech = crate::sim::plain_path(&tech_dir).to_string_lossy().replace('\\', "/");
    let fill = |s: &str| s.replace("{tech}", &tech);
    let check: String = job.check.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let dir = std::env::temp_dir().join(format!("latchworks-{check}-{}-{}", std::process::id(), RUN.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = fs::create_dir_all(&dir) {
        return json!({ "steps": [{ "tool": "magic", "code": null, "stdout": "", "stderr": format!("Could not create a working folder: {e}") }], "outputs": {} });
    }
    let mut steps: Vec<Value> = Vec::new();
    let mut outputs = serde_json::Map::new();
    for f in &job.files {
        if !plain_name(&f.name) {
            continue;
        }
        let bytes = match &f.base64 {
            Some(b) => base64::engine::general_purpose::STANDARD.decode(b).unwrap_or_default(),
            None => f.text.clone().unwrap_or_default().into_bytes(),
        };
        let _ = fs::write(dir.join(&f.name), bytes);
    }
    for (i, step) in job.steps.iter().enumerate() {
        if !TOOLS.iter().any(|(name, _, _)| *name == step.tool) {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "Not a sign-off program.", "missing": true }));
            break;
        }
        let Some(program) = find_tool(&step.tool) else {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "", "missing": true }));
            break;
        };
        let args: Vec<String> = step.args.iter().map(|a| fill(a)).collect();
        let env: BTreeMap<String, String> = step.env.iter().flatten().map(|(k, v)| (k.clone(), fill(v))).collect();
        let (code, stdout, stderr) = run_step(&program, &args, &env, &dir, &format!("step{i}"), STEP_LIMIT);
        steps.push(json!({ "tool": step.tool, "code": code, "stdout": stdout, "stderr": stderr }));
        if code.is_none() {
            break;
        }
    }
    for name in &job.outputs {
        if !plain_name(name) {
            continue;
        }
        if let Ok(bytes) = fs::read(dir.join(name)) {
            outputs.insert(name.clone(), json!(String::from_utf8_lossy(&bytes)));
        }
    }
    let _ = fs::remove_dir_all(&dir);
    json!({ "steps": steps, "outputs": outputs })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cannot_leave_the_run_folder() {
        assert!(plain_name("top.gds") && plain_name("drc.lyrdb") && plain_name("a_b-1.spice"));
        assert!(!plain_name("../x") && !plain_name("a/b") && !plain_name("") && !plain_name(".hidden") && !plain_name("a b"));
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
        let tools = detect();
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
}
