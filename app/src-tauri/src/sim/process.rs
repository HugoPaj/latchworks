//! Jobs: the state the runs share, starting, watching, stopping and timing a simulator
//! program, finding programs, and job progress and cancellation.

use super::*;

pub(super) static RUN: AtomicU64 = AtomicU64::new(0);
pub(super) const VERSION_TIMEOUT: Duration = Duration::from_secs(10);

/// A run in progress, so that it can be watched and stopped.
pub(super) struct Job {
    pub(super) stop: AtomicBool,
    pub(super) dir: PathBuf,
    pub(super) raw_file: PathBuf,
    pub(super) started: Instant,
    pub(super) child: Mutex<Option<Child>>,
}

/// A large result whose signals are fetched as they are needed. Its folder is kept until released.
pub(super) struct Kept {
    pub(super) dir: PathBuf,
    pub(super) raw_file: PathBuf,
    pub(super) plots: Vec<raw::PlotInfo>,
}

#[derive(Default)]
pub(super) struct Shared {
    pub(super) next_active_id: u64,
    pub(super) active: HashMap<u64, Arc<Job>>,
    pub(super) jobs: HashMap<String, Arc<Job>>,
    /// Jobs that were told to stop before they had started.
    pub(super) stopped_early: HashSet<String>,
    pub(super) results: HashMap<u64, Kept>,
    pub(super) last_result: u64,
}

pub(super) fn shared() -> MutexGuard<'static, Shared> {
    static SHARED: OnceLock<Mutex<Shared>> = OnceLock::new();
    SHARED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn eager_bytes() -> u64 {
    std::env::var("LATCHWORKS_EAGER_BYTES").ok().and_then(|v| v.parse().ok()).unwrap_or(wire::EAGER_BYTES)
}

/// A run is stopped after this long. Large circuits legitimately take many minutes.
pub(super) const RUN_LIMIT: Duration = Duration::from_secs(3600);

pub(super) fn finish(active_id: u64, job: Option<&str>, dir: &Path, result: Vec<u8>, keep: bool) -> Vec<u8> {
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
pub(super) fn start_job(job: Option<&str>) -> Result<(u64, PathBuf, Arc<Job>), Vec<u8>> {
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

pub(super) fn find_program(env_var: &str, names: &[&str]) -> Option<PathBuf> {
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

pub(super) fn probe_version(exe: &Path, arg: &str) -> Option<String> {
    let mut cmd = Command::new(exe);
    cmd.arg(arg);
    let (_ok, stdout, stderr) = run_command_with_timeout(cmd, VERSION_TIMEOUT, true)?;
    let bytes = if stdout.is_empty() { &stderr } else { &stdout };
    let line = String::from_utf8_lossy(bytes).lines().next().unwrap_or("").trim().to_string();
    (!line.is_empty()).then_some(line)
}

/// Starts a program and waits for it, stopping it when the job is stopped or runs too long.
/// Returns its exit status (None when it was killed), whether the user stopped it, and the seconds it took.
pub(super) fn wait_for(mut cmd: Command, job: &Job) -> Result<(Option<std::process::ExitStatus>, bool, f64), Vec<u8>> {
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
