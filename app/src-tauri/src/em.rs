// Runs EM jobs (core/em-job.ts): FastHenry on a layout's deck, written by core/em-extract.ts.
// FastHenry ships with the app in `resources/signoff/fasthenry/` (its tool.json, built by
// tools/signoff-tools/build-fasthenry.sh); openEMS is reserved for a direct run of its XML.
// A program is found as LATCHWORKS_FASTHENRY / LATCHWORKS_OPENEMS, else the bundled copy, else
// on PATH. Mirrors `runEmJob` / `emToolLaunch` in core/physical-tools.ts. Runs are named and
// cancelled with the sign-off jobs (`cancel_jobs`), which share their registry.

use crate::signoff::{bundled_tool, find_on_path, launch_command, plain_name, register_run, run_step, Launch, RUN};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// The EM programs a job may run: name, program on PATH, its variable, whether it is bundled.
const EM_TOOLS: [(&str, &str, &str, bool); 2] = [("fasthenry", "fasthenry", "LATCHWORKS_FASTHENRY", true), ("openems", "openEMS", "LATCHWORKS_OPENEMS", false)];

const STEP_LIMIT: Duration = Duration::from_secs(1800);

#[derive(Deserialize)]
pub struct EmFile {
    name: String,
    content: String,
}

#[derive(Deserialize)]
pub struct EmStep {
    tool: String,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmJob {
    solver: String,
    #[serde(default)]
    job: Option<String>,
    files: Vec<EmFile>,
    steps: Vec<EmStep>,
    outputs: Vec<String>,
}

/// How to start an EM program: its variable when it names a file, else the installed add-on
/// (openEMS, src/addons.rs), else the bundled copy (FastHenry), else PATH.
pub(crate) fn find_em_tool(root: Option<&Path>, tool: &str) -> Option<Launch> {
    let (_, program, var, bundled) = EM_TOOLS.iter().find(|t| t.0 == tool)?;
    if let Some(p) = std::env::var_os(var).map(PathBuf::from) {
        if p.is_file() {
            return Some(Launch::plain(p, "env"));
        }
    }
    if !*bundled {
        if let Some(a) = crate::addons::addon_launch(tool) {
            return Some(a);
        }
    }
    if *bundled {
        if let Some(b) = bundled_tool(root, tool) {
            return Some(b);
        }
    }
    find_on_path(program).map(|p| Launch::plain(p, "path"))
}

/// Which EM programs are here, with where they were found (nothing is run).
pub fn detect(root: Option<&Path>) -> Value {
    let mut all = serde_json::Map::new();
    for (name, ..) in EM_TOOLS {
        let l = find_em_tool(root, name);
        all.insert(
            name.to_string(),
            json!({
                "name": name,
                "available": l.is_some(),
                "path": l.as_ref().map(|l| l.program.to_string_lossy().into_owned()),
                "version": l.as_ref().and_then(|l| l.version.clone()),
                "source": l.as_ref().map(|l| l.source),
            }),
        );
    }
    Value::Object(all)
}

/// Runs a job in a fresh folder: writes its files, runs each step, reads the outputs back and
/// removes the folder. Never fails: a missing program or a cancelled run is in the result.
pub fn run(root: Option<&Path>, job: &EmJob) -> Value {
    let started = Instant::now();
    if job.steps.is_empty() {
        return json!({ "steps": [], "outputs": {}, "durationMs": 0 });
    }
    let solver: String = job.solver.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let dir = std::env::temp_dir().join(format!("latchworks-em-{solver}-{}-{}", std::process::id(), RUN.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = fs::create_dir_all(&dir) {
        return json!({ "steps": [{ "tool": job.steps[0].tool, "code": null, "stdout": "", "stderr": format!("Could not create a working folder: {e}. Free some space in the temporary folder, then run it again.") }], "outputs": {} });
    }
    // The guard removes the folder when the run ends, however it ends.
    let (active, _guard) = register_run(job.job.as_deref(), dir.clone());
    for f in &job.files {
        if !plain_name(&f.name) {
            continue;
        }
        if let Err(e) = fs::write(dir.join(&f.name), &f.content) {
            return json!({ "steps": [{ "tool": job.steps[0].tool, "code": null, "stdout": "", "stderr": format!("Could not write {} into {}: {e}. Free some space in the temporary folder, then run it again.", f.name, dir.display()) }], "outputs": {} });
        }
    }
    let mut steps: Vec<Value> = Vec::new();
    let mut cancelled = false;
    for (i, step) in job.steps.iter().enumerate() {
        if active.stop.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        if !EM_TOOLS.iter().any(|t| t.0 == step.tool) {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "Not an EM program.", "missing": true }));
            break;
        }
        let Some(launch) = find_em_tool(root, &step.tool) else {
            steps.push(json!({ "tool": step.tool, "code": null, "stdout": "", "stderr": "", "missing": true }));
            break;
        };
        let (args, env) = launch_command(&launch, &step.args, BTreeMap::new());
        let (code, stdout, stderr, stopped) = run_step(&launch.program, &args, &env, &dir, &format!("em{i}"), STEP_LIMIT, Some(&active));
        steps.push(json!({ "tool": step.tool, "code": code, "stdout": stdout, "stderr": stderr, "program": launch.program.to_string_lossy(), "source": launch.source }));
        if stopped {
            cancelled = true;
            break;
        }
        if code != Some(0) {
            break;
        }
    }
    let mut outputs = serde_json::Map::new();
    if !cancelled {
        for name in &job.outputs {
            if plain_name(name) {
                if let Ok(bytes) = fs::read(dir.join(name)) {
                    outputs.insert(name.clone(), json!(String::from_utf8_lossy(&bytes)));
                }
            }
        }
    }
    let mut r = json!({ "steps": steps, "outputs": outputs, "durationMs": started.elapsed().as_millis() as u64 });
    if cancelled {
        r["cancelled"] = json!(true);
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Tests that set LATCHWORKS_FASTHENRY or LATCHWORKS_SIGNOFF_TOOLS take turns.
    static ENV: Mutex<()> = Mutex::new(());

    fn job(v: Value) -> EmJob {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn only_em_programs_run_and_files_stay_in_the_folder() {
        let _turn = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let j = job(json!({
            "solver": "fasthenry", "cell": "c", "pdkId": "p",
            "files": [{ "name": "a.inp", "content": "x" }, { "name": "../evil", "content": "x" }],
            "steps": [{ "tool": "sh", "args": ["-c", "echo no"] }],
            "outputs": ["a.inp", "../evil"], "ports": [], "notes": []
        }));
        let r = run(None, &j);
        assert_eq!(r["steps"][0]["missing"], json!(true));
        assert_eq!(r["steps"][0]["stderr"], json!("Not an EM program."));
        assert_eq!(r["outputs"], json!({ "a.inp": "x" }), "only plain names are written and read back");
        let manual = job(json!({ "solver": "palace", "cell": "c", "files": [], "steps": [], "outputs": ["postpro/port-S.csv"] }));
        assert_eq!(run(None, &manual)["steps"], json!([]));
    }

    /// FastHenry is found as LATCHWORKS_FASTHENRY, else from its tool.json beside the sign-off tools.
    #[test]
    fn fasthenry_is_found_from_its_variable_and_its_tool_json() {
        let _turn = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-em-find-{}", std::process::id()));
        let dir = root.join("signoff").join("fasthenry");
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("bin").join("fasthenry"), "").unwrap();
        fs::write(dir.join("tool.json"), r#"{ "tool": "fasthenry", "version": "3.0.1", "program": "bin/fasthenry", "args": [], "env": {} }"#).unwrap();
        std::env::remove_var("LATCHWORKS_FASTHENRY");
        std::env::remove_var("LATCHWORKS_SIGNOFF_TOOLS");
        let l = find_em_tool(Some(&root), "fasthenry").expect("bundled fasthenry");
        assert_eq!(l.source, "bundled");
        assert_eq!(l.version.as_deref(), Some("3.0.1"));
        assert!(l.program.ends_with("bin/fasthenry"));
        let d = detect(Some(&root));
        assert_eq!(d["fasthenry"]["available"], json!(true));
        assert_eq!(d["fasthenry"]["source"], json!("bundled"));
        assert!(d["openems"]["name"] == json!("openems"));
        // openEMS is never taken from the bundle, and unknown tools are not found.
        assert!(find_em_tool(Some(&root), "magic").is_none());
        let own = root.join("my-fasthenry");
        fs::write(&own, "").unwrap();
        std::env::set_var("LATCHWORKS_FASTHENRY", &own);
        let l = find_em_tool(Some(&root), "fasthenry").unwrap();
        std::env::remove_var("LATCHWORKS_FASTHENRY");
        assert_eq!(l.source, "env");
        assert_eq!(l.program, own);
        let _ = fs::remove_dir_all(&root);
    }

    /// A stand-in FastHenry that writes Zc.mat: the output comes back and the folder is removed.
    #[cfg(unix)]
    #[test]
    fn a_job_runs_and_its_output_comes_back() {
        use std::os::unix::fs::PermissionsExt;
        let _turn = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-em-run-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let fake = root.join("fake-fasthenry");
        fs::write(&fake, "#!/bin/sh\ntest -f \"$1\" || exit 3\nprintf 'Row 1:  n1  to  n2, port name: p1\\nImpedance matrix for frequency = 1e+09 1 x 1\\n      0.893296      +7.04676j \\n' > Zc.mat\necho done\n").unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("LATCHWORKS_FASTHENRY", &fake);
        let j = job(json!({
            "solver": "fasthenry", "files": [{ "name": "w.inp", "content": ".end\n" }],
            "steps": [{ "tool": "fasthenry", "args": ["w.inp"] }], "outputs": ["Zc.mat"]
        }));
        let r = run(None, &j);
        std::env::remove_var("LATCHWORKS_FASTHENRY");
        assert_eq!(r["steps"][0]["code"], json!(0), "{r}");
        assert_eq!(r["steps"][0]["source"], json!("env"));
        assert!(r["outputs"]["Zc.mat"].as_str().unwrap().contains("+7.04676j"));
        assert!(r["durationMs"].is_u64());
        let left = fs::read_dir(std::env::temp_dir()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with(&format!("latchworks-em-fasthenry-{}-", std::process::id()))).count();
        assert_eq!(left, 0, "the job folder is removed");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_missing_fasthenry_is_reported() {
        let _turn = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let empty = std::env::temp_dir().join(format!("latchworks-em-none-{}", std::process::id()));
        fs::create_dir_all(&empty).unwrap();
        // No bundle (no resource folder), and the variable names nothing: only PATH is left.
        std::env::set_var("LATCHWORKS_FASTHENRY", empty.join("absent"));
        let found = find_em_tool(None, "fasthenry").map(|l| l.program);
        let r = run(None, &job(json!({ "solver": "fasthenry", "files": [], "steps": [{ "tool": "fasthenry", "args": ["x.inp"] }], "outputs": ["Zc.mat"] })));
        std::env::remove_var("LATCHWORKS_FASTHENRY");
        // A fasthenry on PATH (or in /usr/local/bin, ~/.local/bin) would be found and run.
        if std::env::var_os("LATCHWORKS_SIGNOFF_TOOLS").is_none() && found.is_none() {
            assert_eq!(r["steps"][0]["missing"], json!(true), "{r}");
        }
        let _ = fs::remove_dir_all(&empty);
    }

    #[cfg(unix)]
    #[test]
    fn a_named_job_is_cancelled_with_the_sign_off_jobs() {
        use std::os::unix::fs::PermissionsExt;
        let _turn = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let root = std::env::temp_dir().join(format!("latchworks-em-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let fake = root.join("slow-fasthenry");
        fs::write(&fake, "#!/bin/sh\nsleep 30\n").unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("LATCHWORKS_FASTHENRY", &fake);
        let handle = std::thread::spawn(|| run(None, &job(json!({ "solver": "fasthenry", "job": "em-cancel-job", "files": [], "steps": [{ "tool": "fasthenry", "args": [] }], "outputs": ["Zc.mat"] }))));
        std::thread::sleep(Duration::from_millis(150));
        crate::signoff::cancel_jobs(&["em-cancel-job".into()]);
        let r = handle.join().unwrap();
        std::env::remove_var("LATCHWORKS_FASTHENRY");
        assert_eq!(r["cancelled"], json!(true), "{r}");
        assert!(r["steps"][0]["stderr"].as_str().unwrap_or("").contains("Cancelled"));
        assert_eq!(r["outputs"], json!({}));
        let _ = fs::remove_dir_all(&root);
    }
}
