// AI agents on this computer, and changes to the open project's folder.
//
// Agents: the app listens on 127.0.0.1 (a port the system picks) and advertises the port
// and a random key in `<home>/.latchworks/live/<pid>.json`, readable only by this user.
// An MCP server started with `--project <dir>` (tools/app-link.ts) finds the file of the
// window that has its project open and connects. This side only checks the key and passes
// messages between the agent and the window, which merges them into the open project
// (app/src/collab/agent-link.ts). Frames both ways: [u32 big-endian length][u8 kind][payload],
// kind 0 = UTF-8 JSON, kind 1 = a binary Yjs message.
//
// Folder: while a project is open its files are checked every 0.7 s. When something else
// (an agent in folder mode, git, an editor) changes them, the window is told so it can reload
// and merge, and a save that would overwrite such a change is refused until it has.

use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const MAX_FRAME: usize = 256 * 1024 * 1024;
const MAX_HELLO_FRAME: usize = 64 * 1024;
const MAX_CONNS: usize = 32;
const MAX_SERVE_THREADS: usize = 64;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

#[derive(Default)]
struct Watch {
    dir: Option<PathBuf>,
    /// The folder as the window last read or wrote it.
    known: String,
    /// The folder as the window was last told about it.
    told: String,
}

pub struct AgentLink {
    port: u16,
    key: String,
    file: Option<PathBuf>,
    conns: Mutex<HashMap<u64, TcpStream>>,
    next: AtomicU64,
    serve_threads: AtomicUsize,
    project: Mutex<Option<String>>,
    watch: Mutex<Watch>,
}

struct ServeSlot<'a>(&'a AtomicUsize);
impl Drop for ServeSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Where running apps advertise themselves; LATCHWORKS_LIVE_DIR overrides it (tests).
fn live_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("LATCHWORKS_LIVE_DIR") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    app.path().home_dir().ok().map(|h| h.join(".latchworks").join("live"))
}

fn random_key() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::fill(&mut bytes).is_err() {
        // Never expected; a key that is at least different per run.
        let t = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        bytes[..16].copy_from_slice(&t.to_le_bytes());
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Compares in constant time, so the key cannot be guessed a character at a time.
fn same_key(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 5);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.push(kind);
    out.extend_from_slice(payload);
    out
}

pub fn read_frame_limited(r: &mut impl Read, max_len: usize) -> std::io::Result<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head)?;
    let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
    if len > max_len {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    Ok((head[4], body))
}

pub fn read_frame(r: &mut impl Read) -> std::io::Result<(u8, Vec<u8>)> {
    read_frame_limited(r, MAX_FRAME)
}

fn error_frame(reason: &str) -> Vec<u8> {
    frame(0, json!({ "t": "error", "reason": reason }).to_string().as_bytes())
}

/// Names, sizes and times of the files that make up a project: changes when anyone writes them.
pub fn signature(dir: &Path) -> String {
    let mut rows = Vec::new();
    let mut add = |rel: String, path: PathBuf| {
        if let Ok(meta) = fs::metadata(&path) {
            let at = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            rows.push(format!("{rel}:{}:{at}", meta.len()));
        }
    };
    add("project.json".into(), dir.join("project.json"));
    if let Ok(entries) = fs::read_dir(dir.join("cells")) {
        let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".json")).collect();
        names.sort();
        for n in names {
            add(format!("cells/{n}"), dir.join("cells").join(&n));
        }
    }
    // The RTL files, which another editor may change.
    for (n, path) in crate::rtl_files(dir) {
        add(format!("rtl/{n}"), path);
    }
    rows.join("|")
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let canon = |p: &Path| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    canon(a) == canon(b)
}

impl AgentLink {
    /// Writes (or rewrites) this window's file with the project it has open.
    fn advertise(&self) {
        let Some(file) = &self.file else { return };
        let project = self.project.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let text = json!({
            "format": "latchworks.live/0",
            "pid": std::process::id(),
            "port": self.port,
            "key": self.key,
            "project": project,
            "updated": now,
            "app": env!("CARGO_PKG_VERSION"),
        })
        .to_string();
        if let Some(parent) = file.parent() {
            let _ = fs::create_dir_all(parent);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }
        let tmp = file.with_extension("tmp");
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let written = options.open(&tmp).and_then(|mut f| f.write_all(text.as_bytes()));
        if written.is_ok() {
            let _ = fs::rename(&tmp, file);
        } else {
            eprintln!("[latchworks] Could not write {}: AI agents cannot find this window.", tmp.display());
        }
    }

    pub fn forget(&self) {
        if let Some(file) = &self.file {
            let _ = fs::remove_file(file);
        }
        for (_, s) in self.conns.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            let _ = s.shutdown(Shutdown::Both);
        }
    }

    /// True when `dir` is the watched folder and someone else changed it since the window saw it.
    pub fn changed_behind_our_back(&self, dir: &Path) -> bool {
        let w = self.watch.lock().unwrap_or_else(|e| e.into_inner());
        match &w.dir {
            Some(d) if same_dir(d, dir) => signature(d) != w.known,
            _ => false,
        }
    }

    /// The window has just read or written the folder: this is the state it knows.
    pub fn seen(&self, dir: &Path, sig: String) {
        let mut w = self.watch.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(&w.dir, Some(d) if same_dir(d, dir)) {
            w.told = sig.clone();
            w.known = sig;
        }
    }

    fn send_bytes(&self, conn: u64, bytes: &[u8]) {
        let stream = {
            let conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            conns.get(&conn).and_then(|s| s.try_clone().ok())
        };
        if let Some(mut s) = stream {
            let _ = s.set_write_timeout(Some(WRITE_TIMEOUT));
            if s.write_all(bytes).is_err() {
                let _ = s.shutdown(Shutdown::Both);
                self.conns.lock().unwrap_or_else(|e| e.into_inner()).remove(&conn);
            }
        }
    }
}

/// Starts listening for agents and watching the open project's folder.
pub fn start(app: &tauri::AppHandle) -> Option<Arc<AgentLink>> {
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[latchworks] AI agents cannot connect to this window: {e}");
            return None;
        }
    };
    let port = listener.local_addr().ok()?.port();
    let file = live_dir(app).map(|d| d.join(format!("{}.json", std::process::id())));
    let link = Arc::new(AgentLink {
        port,
        key: random_key(),
        file,
        conns: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
        serve_threads: AtomicUsize::new(0),
        project: Mutex::new(None),
        watch: Mutex::new(Watch::default()),
    });

    let (l, handle) = (link.clone(), app.clone());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let prev = l.serve_threads.fetch_add(1, Ordering::AcqRel);
            if prev >= MAX_SERVE_THREADS {
                l.serve_threads.fetch_sub(1, Ordering::AcqRel);
                let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
                let _ = stream.write_all(&error_frame("too-many-connections"));
                let _ = stream.shutdown(Shutdown::Both);
                continue;
            }
            let (l, handle) = (l.clone(), handle.clone());
            std::thread::spawn(move || serve(l, handle, stream));
        }
    });

    let (l, handle) = (link.clone(), app.clone());
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(700));
        let changed = {
            let mut w = l.watch.lock().unwrap_or_else(|e| e.into_inner());
            let Some(dir) = w.dir.clone() else { continue };
            let now = signature(&dir);
            if now != w.told && now != w.known {
                w.told = now;
                Some(dir)
            } else {
                None
            }
        };
        if let Some(dir) = changed {
            let _ = handle.emit("project-files-changed", json!({ "dir": dir.to_string_lossy() }));
        }
    });
    Some(link)
}

/// One agent connection: check its key, then pass its messages to the window until it leaves.
fn serve(link: Arc<AgentLink>, app: tauri::AppHandle, mut stream: TcpStream) {
    let _slot = ServeSlot(&link.serve_threads);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let hello: Value = match read_frame_limited(&mut stream, MAX_HELLO_FRAME) {
        Ok((0, body)) => serde_json::from_slice(&body).unwrap_or(Value::Null),
        _ => Value::Null,
    };
    if hello["t"] != "hello" {
        let _ = stream.write_all(&error_frame("no-hello"));
        return;
    }
    if !same_key(hello["key"].as_str().unwrap_or(""), &link.key) {
        let _ = stream.write_all(&error_frame("wrong-key"));
        return;
    }
    let _ = stream.set_read_timeout(None);
    let Ok(writer) = stream.try_clone() else { return };
    let conn = link.next.fetch_add(1, Ordering::Relaxed);
    {
        let mut conns = link.conns.lock().unwrap_or_else(|e| e.into_inner());
        if conns.len() >= MAX_CONNS {
            drop(conns);
            let _ = stream.write_all(&error_frame("too-many-connections"));
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }
        conns.insert(conn, writer);
    }
    let _ = app.emit("agent-link", json!({ "conn": conn, "kind": "open", "name": hello["name"], "project": hello["project"] }));
    while let Ok((kind, body)) = read_frame(&mut stream) {
        let event = if kind == 0 {
            json!({ "conn": conn, "kind": "text", "text": String::from_utf8_lossy(&body) })
        } else {
            json!({ "conn": conn, "kind": "bin", "data": B64.encode(&body) })
        };
        let _ = app.emit("agent-link", event);
    }
    link.conns.lock().unwrap_or_else(|e| e.into_inner()).remove(&conn);
    let _ = app.emit("agent-link", json!({ "conn": conn, "kind": "close" }));
}

// ---------- commands ----------

/// Sends a message to an agent: JSON text, or a base64 binary Yjs message.
#[tauri::command]
pub fn agent_link_send(state: tauri::State<'_, Option<Arc<AgentLink>>>, conn: u64, text: Option<String>, data: Option<String>) -> Result<(), String> {
    let Some(link) = state.inner() else { return Err("AI agent connections are not available in this window.".into()) };
    let bytes = match (text, data) {
        (Some(t), _) => frame(0, t.as_bytes()),
        (None, Some(d)) => frame(1, &B64.decode(d).map_err(|e| e.to_string())?),
        _ => return Ok(()),
    };
    link.send_bytes(conn, &bytes);
    Ok(())
}

/// Sends an agent away with a reason it can report (e.g. "other-project").
#[tauri::command]
pub fn agent_link_close(state: tauri::State<'_, Option<Arc<AgentLink>>>, conn: u64, reason: String) {
    let Some(link) = state.inner() else { return };
    if let Some(mut s) = link.conns.lock().unwrap_or_else(|e| e.into_inner()).remove(&conn) {
        let _ = s.set_write_timeout(Some(WRITE_TIMEOUT));
        let _ = s.write_all(&error_frame(&reason));
        let _ = s.shutdown(Shutdown::Both);
    }
}

/// The window opened a project (or closed it, with None): advertise it and watch its folder.
#[tauri::command]
pub fn agent_link_project(state: tauri::State<'_, Option<Arc<AgentLink>>>, dir: Option<String>) {
    let Some(link) = state.inner() else { return };
    let dir = dir.filter(|d| !d.is_empty());
    {
        let mut w = link.watch.lock().unwrap_or_else(|e| e.into_inner());
        w.dir = dir.as_ref().map(PathBuf::from);
        let sig = w.dir.as_deref().map(signature).unwrap_or_default();
        w.known = sig.clone();
        w.told = sig;
    }
    *link.project.lock().unwrap_or_else(|e| e.into_inner()) = dir;
    link.advertise();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let bytes = [frame(0, b"{\"t\":\"hello\"}"), frame(1, &[0, 1, 2, 3])].concat();
        let mut r = &bytes[..];
        assert_eq!(read_frame(&mut r).unwrap(), (0, b"{\"t\":\"hello\"}".to_vec()));
        assert_eq!(read_frame(&mut r).unwrap(), (1, vec![0, 1, 2, 3]));
        assert!(read_frame(&mut r).is_err());
    }

    #[test]
    fn hello_frame_limit_caps_oversized_pre_auth_frames() {
        let oversized = frame(0, &vec![b'a'; MAX_HELLO_FRAME + 1]);
        let mut r = &oversized[..];
        assert!(read_frame_limited(&mut r, MAX_HELLO_FRAME).is_err());

        let mut r2 = &oversized[..];
        assert_eq!(read_frame(&mut r2).unwrap().1.len(), MAX_HELLO_FRAME + 1);
    }

    #[test]
    fn send_bytes_drops_conns_lock_before_writing() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().unwrap();

        let link = AgentLink {
            port: addr.port(),
            key: "k".into(),
            file: None,
            conns: Mutex::new(HashMap::from([(1, client)])),
            next: AtomicU64::new(2),
            serve_threads: AtomicUsize::new(0),
            project: Mutex::new(None),
            watch: Mutex::new(Watch::default()),
        };

        let payload = frame(0, b"{\"t\":\"ping\"}");
        link.send_bytes(1, &payload);
        assert_eq!(read_frame(&mut server).unwrap(), (0, b"{\"t\":\"ping\"}".to_vec()));
    }

    #[test]
    fn keys() {
        let k = random_key();
        assert!(k.len() >= 40);
        assert_ne!(k, random_key());
        assert!(same_key(&k, &k.clone()));
        assert!(!same_key(&k, &k[1..]));
        assert!(!same_key("abc", "abd"));
    }

    #[test]
    fn signature_sees_changes() {
        let dir = std::env::temp_dir().join(format!("latchworks-sig-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("cells")).unwrap();
        fs::write(dir.join("project.json"), "{}").unwrap();
        fs::write(dir.join("cells").join("a.cell.json"), "{}").unwrap();
        let before = signature(&dir);
        assert_eq!(before, signature(&dir));
        fs::write(dir.join("cells").join("a.cell.json"), "{\"x\":1}").unwrap();
        assert_ne!(before, signature(&dir));
        fs::write(dir.join("notes.txt"), "not part of the project").unwrap();
        let s = signature(&dir);
        fs::write(dir.join("notes.txt"), "still not").unwrap();
        assert_eq!(s, signature(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}
