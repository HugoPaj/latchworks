// On-demand add-ons for the desktop app (openEMS, Xyce): the same catalog, folder layout and
// checks as core/addons.ts and core/addons-node.ts. The catalog (core/addons.json) is compiled in.
//
// Install: the pinned archive (.tar.gz) is downloaded with curl (on every OS Latchworks supports)
// into a staging folder beside the add-ons, its SHA-256 and size compared with the pin before
// anything is unpacked, unpacked with every entry kept inside the folder (links only to targets
// inside it), its tool.json and program checked, and only then renamed into place; a previous
// copy is put back if that fails. An archive whose pin is null is not published, and is refused.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::signoff::{find_on_path, Launch};

const CATALOG_JSON: &str = include_str!("../../../core/addons.json");

fn catalog() -> Value {
    serde_json::from_str(CATALOG_JSON).expect("core/addons.json is valid JSON")
}

/// Where add-ons live: LATCHWORKS_ADDONS, else `<cache>/addons` (LATCHWORKS_CACHE, else ~/.cache/latchworks).
pub fn addons_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("LATCHWORKS_ADDONS").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    crate::sim::cache_root().map(|c| c.join("addons"))
}

/// This computer as the catalog names it.
pub fn platform_key() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("linux-x64"),
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("windows", "x86_64") => Some("win32-x64"),
        _ => None,
    }
}

/// A real pin: 64 lower-case hex digits, not a run of one digit (a placeholder).
pub fn is_pinned_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && !s.bytes().all(|b| b == s.as_bytes()[0])
}

/// The relative path an archive entry unpacks to, or None when it would leave the add-on's folder.
pub fn safe_entry_path(name: &str) -> Option<String> {
    if name.is_empty() || name.contains('\0') {
        return None;
    }
    let s = name.replace('\\', "/");
    let b = s.as_bytes();
    if s.starts_with('/') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return None;
    }
    let mut parts = Vec::new();
    for p in s.split('/') {
        match p {
            "" | "." => {}
            ".." => return None,
            p => parts.push(p),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// A symbolic link is kept only when its target stays inside the add-on's folder.
pub fn safe_link_target(entry: &str, target: &str) -> bool {
    let b = target.as_bytes();
    if target.is_empty() || target.contains('\0') || target.contains('\\') || target.starts_with('/') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return false;
    }
    let mut parts: Vec<&str> = entry.split('/').collect();
    parts.pop();
    for p in target.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return false;
                }
            }
            p => parts.push(p),
        }
    }
    true
}

/// Where an add-on comes from here: (url, sha256, size), or why not and what to do.
fn source(cat: &Value, id: &str, platform: Option<&str>) -> Result<(String, String, Option<u64>), (String, String)> {
    let Some(a) = cat["addons"].as_array().and_then(|l| l.iter().find(|a| a["id"] == id)) else {
        return Err((format!("There is no add-on \"{id}\"."), "Choose openems or xyce.".into()));
    };
    let name = a["name"].as_str().unwrap_or(id);
    let own = format!("or set {} to your own {name} ({}) or put `{}` on PATH", a["env"].as_str().unwrap_or(""), a["homepage"].as_str().unwrap_or(""), a["program"].as_str().unwrap_or(""));
    let Some(platform) = platform else {
        return Err((format!("{name} is not offered as an add-on for this computer."), format!("Install {name} yourself, {own}.")));
    };
    let arc = &a["archives"][platform];
    if arc.is_null() {
        return Err((format!("The {name} add-on is not built for {platform}."), format!("Install {name} yourself, {own}.")));
    }
    let release = cat["release"].as_str().unwrap_or("");
    let Some(sha) = arc["sha256"].as_str() else {
        return Err((format!("The {name} add-on for {platform} is not published yet ({release} has no pinned archive)."), format!("Wait for a Latchworks update that pins it, {own}.")));
    };
    if !is_pinned_sha256(sha) {
        return Err((format!("The {name} add-on's pinned hash for {platform} is not a SHA-256 (\"{sha}\"), so it is refused."), format!("Update Latchworks, {own}.")));
    }
    let file = arc["file"].as_str().unwrap_or("");
    if file.is_empty() || !file.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err((format!("The {name} add-on's archive name is not a plain file name."), format!("Update Latchworks, {own}.")));
    }
    Ok((format!("{}/{file}", cat["baseUrl"].as_str().unwrap_or("")), sha.to_string(), arc["size"].as_u64()))
}

fn read_spec(dir: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(dir.join("tool.json")).ok()?).ok()
}

/// What is wrong with an unpacked add-on's tool.json, or None.
fn spec_problem(id: &str, name: &str, spec: Option<&Value>) -> Option<String> {
    let Some(s) = spec else { return Some(format!("The {name} add-on has no readable tool.json.")) };
    if s["tool"] != id {
        return Some(format!("The {name} add-on's tool.json is for \"{}\", not \"{id}\".", s["tool"].as_str().unwrap_or("?")));
    }
    if s["program"].as_str().and_then(safe_entry_path).is_none() {
        return Some(format!("The {name} add-on's tool.json names no program inside its folder."));
    }
    None
}

/// How to start an installed add-on's program; None when it is not installed (or broken).
pub(crate) fn addon_launch_in(root: &Path, id: &str) -> Option<Launch> {
    let dir = root.join(id);
    let spec = read_spec(&dir)?;
    if spec_problem(id, id, Some(&spec)).is_some() {
        return None;
    }
    let program = dir.join(spec["program"].as_str()?);
    if !program.is_file() {
        return None;
    }
    let d = dir.to_string_lossy().replace('\\', "/");
    let fill = |s: &str| s.replace("{dir}", &d);
    let prefix = spec["args"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(fill).collect()).unwrap_or_default();
    let env: BTreeMap<String, String> = spec["env"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), fill(v.as_str()?)))).collect()).unwrap_or_default();
    Some(Launch::addon(program, spec["version"].as_str().map(String::from), prefix, env))
}

pub(crate) fn addon_launch(id: &str) -> Option<Launch> {
    addon_launch_in(&addons_dir()?, id)
}

/// Every add-on's state here, as core/addons.ts `AddonStatus`.
pub fn status_in(root: &Path, platform: Option<&str>) -> Value {
    let cat = catalog();
    let list: Vec<Value> = cat["addons"]
        .as_array()
        .map(|l| l.as_slice())
        .unwrap_or_default()
        .iter()
        .map(|a| {
            let id = a["id"].as_str().unwrap_or("");
            let src = source(&cat, id, platform);
            let launch = addon_launch_in(root, id);
            let env = a["env"].as_str().unwrap_or("");
            let own_env = std::env::var_os(env).map(PathBuf::from).filter(|p| p.is_file());
            let program = a["program"].as_str().unwrap_or("");
            let (using, from) = if let Some(p) = own_env {
                (Some(p), "env")
            } else if let Some(l) = &launch {
                (Some(l.program.clone()), "addon")
            } else if let Some(p) = find_on_path(program).or_else(|| find_on_path(&program.to_lowercase())) {
                (Some(p), "path")
            } else {
                (None, "")
            };
            let mut v = json!({
                "id": id, "name": a["name"], "description": a["description"], "version": a["version"], "license": a["license"],
                "homepage": a["homepage"], "capabilities": a["capabilities"], "platform": platform,
                "available": src.is_ok(), "size": src.as_ref().ok().and_then(|s| s.2),
                "installed": launch.is_some(), "installedVersion": launch.as_ref().and_then(|l| l.version.clone()),
                "path": root.join(id).to_string_lossy(),
                "program": using.map(|p| p.to_string_lossy().to_string()), "source": if from.is_empty() { Value::Null } else { json!(from) },
            });
            if let Err((reason, fix)) = &src {
                v["problem"] = json!(reason);
                v["fix"] = json!(fix);
            }
            v
        })
        .collect();
    json!({ "release": cat["release"], "dir": root.to_string_lossy(), "addons": list })
}

pub fn status() -> Value {
    match addons_dir() {
        Some(root) => status_in(&root, platform_key()),
        None => json!({ "release": catalog()["release"], "dir": Value::Null, "addons": [] }),
    }
}

fn fail(message: impl Into<String>, fix: impl Into<String>) -> Value {
    json!({ "ok": false, "message": message.into(), "fix": fix.into() })
}

fn sha256_file(path: &Path) -> std::io::Result<(String, u64)> {
    let mut f = fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        size += n as u64;
    }
    Ok((h.finalize().iter().map(|b| format!("{b:02x}")).collect(), size))
}

/// Installs an add-on: the pinned archive for this computer, or a local `archive` (a build of
/// tools/addons/build-*.sh) while the pin is unpublished; a pinned archive must match its pin.
pub fn install(id: &str, archive: Option<&Path>) -> Value {
    let Some(root) = addons_dir() else { return fail("There is no folder for add-ons (no home folder).", "Set LATCHWORKS_ADDONS to a folder and try again.") };
    install_in(&root, platform_key(), &catalog(), id, archive, &|url, to| download(url, to))
}

/// Downloads `url` to `to` with curl, following redirects and failing on HTTP errors.
fn download(url: &str, to: &Path) -> Result<(), String> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let out = Command::new(curl)
        .args(["--fail", "--location", "--silent", "--show-error", "--retry", "2", "--proto", "=https", "-o"])
        .arg(to)
        .arg(url)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("curl could not start ({e})"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

pub(crate) fn install_in(root: &Path, platform: Option<&str>, cat: &Value, id: &str, archive: Option<&Path>, fetch: &dyn Fn(&str, &Path) -> Result<(), String>) -> Value {
    let Some(a) = cat["addons"].as_array().and_then(|l| l.iter().find(|a| a["id"] == id)) else {
        return fail(format!("There is no add-on \"{id}\"."), "Choose openems or xyce.");
    };
    let name = a["name"].as_str().unwrap_or(id).to_string();
    let src = source(cat, id, platform);
    let unpublished = platform.map(|p| a["archives"][p].is_object() && a["archives"][p]["sha256"].is_null()).unwrap_or(false);
    if let Err((reason, fix)) = &src {
        if !(archive.is_some() && unpublished) {
            return fail(reason.clone(), fix.clone());
        }
    }
    if let Err(e) = fs::create_dir_all(root) {
        return fail(format!("The add-ons folder {} could not be made: {e}", root.display()), "Check the free disk space and the folder's permissions.");
    }
    let staging = root.join(format!(".staging-{id}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    if let Err(e) = fs::create_dir_all(&staging) {
        return fail(format!("The staging folder could not be made: {e}"), "Check the free disk space and try again.");
    }
    let r = install_staged(root, &staging, id, &name, archive, src.ok(), fetch);
    let _ = fs::remove_dir_all(&staging);
    match r {
        Ok(version) => json!({ "ok": true, "message": format!("{name} {version} is installed in {}.", root.join(id).display()), "status": status_in(root, platform)["addons"].as_array().and_then(|l| l.iter().find(|s| s["id"] == id).cloned()) }),
        Err((m, f)) => fail(m, f),
    }
}

fn install_staged(root: &Path, staging: &Path, id: &str, name: &str, archive: Option<&Path>, src: Option<(String, String, Option<u64>)>, fetch: &dyn Fn(&str, &Path) -> Result<(), String>) -> Result<String, (String, String)> {
    let nothing = "Nothing was installed.";
    let file = staging.join("archive.tar.gz");
    match (archive, &src) {
        (Some(local), _) => {
            fs::copy(local, &file).map_err(|e| (format!("The archive {} could not be read: {e}", local.display()), format!("{nothing} Check the file.")))?;
        }
        (None, Some((url, _, _))) => {
            fetch(url, &file).map_err(|e| (format!("Downloading the {name} add-on failed: {e}"), format!("{nothing} Check the connection and try again.")))?;
        }
        (None, None) => return Err((format!("The {name} add-on has no archive to install."), nothing.into())),
    }
    if let Some((_, sha, size)) = &src {
        let (got, got_size) = sha256_file(&file).map_err(|e| (format!("The {name} archive could not be read: {e}"), nothing.into()))?;
        if let Some(size) = size {
            if *size != got_size {
                return Err((format!("The {name} archive is {got_size} bytes, not the {size} pinned: the download was cut short or replaced."), format!("{nothing} Try again; if it fails again, the release was changed and needs a Latchworks update.")));
            }
        }
        if &got != sha {
            return Err((format!("The {name} archive's SHA-256 is {got}, not the pinned {sha}."), format!("{nothing} Try again; if it fails again, do not install it from elsewhere: the release was changed and needs a Latchworks update.")));
        }
    }
    let unpacked = staging.join("unpacked");
    fs::create_dir_all(&unpacked).map_err(|e| (e.to_string(), nothing.into()))?;
    let gz = fs::File::open(&file).map_err(|e| (e.to_string(), nothing.into()))?;
    untar_safe(flate2::read::GzDecoder::new(gz), &unpacked).map_err(|e| (format!("The {name} archive could not be unpacked: {e}"), format!("{nothing} The archive is damaged: try again or update Latchworks.")))?;
    let top = if unpacked.join("tool.json").is_file() { unpacked.clone() } else { unpacked.join(id) };
    let spec = read_spec(&top);
    if let Some(p) = spec_problem(id, name, spec.as_ref()) {
        return Err((p, format!("{nothing} The archive is not a Latchworks add-on: update Latchworks or report it.")));
    }
    let spec = spec.unwrap();
    let program = top.join(spec["program"].as_str().unwrap_or(""));
    if !program.is_file() {
        return Err((format!("The {name} add-on has no program at {}.", spec["program"].as_str().unwrap_or("")), format!("{nothing} The archive is incomplete: update Latchworks or report it.")));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(m) = fs::metadata(&program) {
            if m.permissions().mode() & 0o111 == 0 {
                let _ = fs::set_permissions(&program, fs::Permissions::from_mode(0o755));
            }
        }
    }
    let dest = root.join(id);
    let previous = staging.join("previous");
    let had = dest.exists();
    if had {
        fs::rename(&dest, &previous).map_err(|e| (format!("The installed {name} could not be moved aside: {e}"), "Close anything that uses it (a running job) and try again.".to_string()))?;
    }
    if let Err(e) = fs::rename(&top, &dest) {
        if had {
            let _ = fs::rename(&previous, &dest);
        }
        return Err((format!("The {name} add-on could not be moved into {}: {e}", dest.display()), "Close anything that uses it and try again.".into()));
    }
    Ok(spec["version"].as_str().unwrap_or("").to_string())
}

/// Removes an installed add-on's folder.
pub fn remove(id: &str) -> Value {
    let Some(root) = addons_dir() else { return fail("There is no folder for add-ons.", "Set LATCHWORKS_ADDONS.") };
    remove_in(&root, id)
}

pub(crate) fn remove_in(root: &Path, id: &str) -> Value {
    if safe_entry_path(id).as_deref() != Some(id) || id.contains('/') || !catalog()["addons"].as_array().is_some_and(|l| l.iter().any(|a| a["id"] == id)) {
        return fail(format!("There is no add-on \"{id}\"."), "Choose openems or xyce.");
    }
    let dir = root.join(id);
    if !dir.exists() {
        return json!({ "ok": true, "message": format!("{id} is not installed.") });
    }
    let trash = root.join(format!(".removing-{id}-{}", std::process::id()));
    if let Err(e) = fs::rename(&dir, &trash) {
        return fail(format!("{id} could not be removed: {e}"), "Close anything that uses it (a running job) and try again.");
    }
    let _ = fs::remove_dir_all(&trash);
    json!({ "ok": true, "message": format!("{id} is removed.") })
}

/// Unpacks a tar stream (ustar, GNU long names, pax paths) into `dest`, every entry inside it.
pub(crate) fn untar_safe(mut r: impl Read, dest: &Path) -> Result<usize, String> {
    let mut header = [0u8; 512];
    let mut count = 0;
    let (mut long_name, mut long_link): (Option<String>, Option<String>) = (None, None);
    let mut pax: BTreeMap<String, String> = BTreeMap::new();
    let field = |h: &[u8], o: usize, n: usize| -> String {
        let s = &h[o..o + n];
        let end = s.iter().position(|&b| b == 0).unwrap_or(n);
        String::from_utf8_lossy(&s[..end]).into_owned()
    };
    let octal = |s: String| u64::from_str_radix(s.trim().trim_matches('\0'), 8).unwrap_or(0);
    loop {
        if r.read_exact(&mut header).is_err() || header.iter().all(|&b| b == 0) {
            break;
        }
        let size = octal(field(&header, 124, 12));
        let mode = octal(field(&header, 100, 8)) as u32;
        let kind = if header[156] == 0 { b'0' } else { header[156] };
        let mut body = vec![0u8; size as usize];
        r.read_exact(&mut body).map_err(|e| format!("the archive ends early ({e})"))?;
        let pad = (512 - (size % 512) as usize) % 512;
        let mut skip = vec![0u8; pad];
        r.read_exact(&mut skip).map_err(|e| format!("the archive ends early ({e})"))?;
        let text = |b: &[u8]| String::from_utf8_lossy(b).trim_end_matches('\0').to_string();
        match kind {
            b'L' => {
                long_name = Some(text(&body));
                continue;
            }
            b'K' => {
                long_link = Some(text(&body));
                continue;
            }
            b'x' => {
                pax = parse_pax(&body);
                continue;
            }
            b'g' => continue,
            _ => {}
        }
        let prefix = field(&header, 345, 155);
        let raw = long_name.take().or_else(|| pax.remove("path")).unwrap_or_else(|| if prefix.is_empty() { field(&header, 0, 100) } else { format!("{prefix}/{}", field(&header, 0, 100)) });
        let link = long_link.take().or_else(|| pax.remove("linkpath")).unwrap_or_else(|| field(&header, 157, 100));
        pax.clear();
        let Some(rel) = safe_entry_path(&raw) else {
            if raw.replace('\\', "/").split('/').all(|p| p.is_empty() || p == ".") {
                continue;
            }
            return Err(format!("the entry \"{raw}\" would land outside the add-on's folder"));
        };
        let full = rel.split('/').fold(dest.to_path_buf(), |p, s| p.join(s));
        match kind {
            b'5' => fs::create_dir_all(&full).map_err(|e| e.to_string())?,
            b'0' | b'7' => {
                if let Some(p) = full.parent() {
                    fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                fs::File::create(&full).and_then(|mut f| f.write_all(&body)).map_err(|e| e.to_string())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&full, fs::Permissions::from_mode((mode & 0o777) | 0o600));
                }
                #[cfg(not(unix))]
                let _ = mode;
                count += 1;
            }
            b'2' => {
                if !safe_link_target(&rel, &link) {
                    return Err(format!("the link \"{raw}\" points outside the add-on's folder ({link})"));
                }
                if let Some(p) = full.parent() {
                    fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                let _ = fs::remove_file(&full);
                #[cfg(unix)]
                std::os::unix::fs::symlink(&link, &full).map_err(|e| e.to_string())?;
                #[cfg(not(unix))]
                {
                    // No symbolic links without privileges on Windows: copy the target when it is there.
                    let target = full.parent().map(|p| p.join(&link)).unwrap_or_default();
                    fs::copy(&target, &full).map_err(|e| format!("the link \"{raw}\" could not be copied ({e})"))?;
                }
                count += 1;
            }
            k => return Err(format!("the entry \"{raw}\" is of a kind add-ons may not hold (type {})", k as char)),
        }
    }
    Ok(count)
}

fn parse_pax(body: &[u8]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut i = 0;
    while i < body.len() {
        let Some(sp) = body[i..].iter().position(|&b| b == b' ').map(|p| i + p) else { break };
        let Some(len) = std::str::from_utf8(&body[i..sp]).ok().and_then(|s| s.parse::<usize>().ok()).filter(|&l| l > 0 && i + l <= body.len()) else { break };
        let rec = String::from_utf8_lossy(&body[sp + 1..i + len - 1]).into_owned();
        if let Some((k, v)) = rec.split_once('=') {
            out.insert(k.to_string(), v.to_string());
        }
        i += len;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("latchworks-addons-rs-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// A ustar .tar.gz of (name, kind, body or link, mode).
    fn tar_gz(entries: &[(&str, u8, &[u8], u32)]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, kind, data, mode) in entries {
            let mut h = [0u8; 512];
            h[..name.len()].copy_from_slice(name.as_bytes());
            let body: &[u8] = if *kind == b'0' { data } else { &[] };
            let put = |h: &mut [u8; 512], o: usize, s: String| h[o..o + s.len()].copy_from_slice(s.as_bytes());
            put(&mut h, 100, format!("{mode:07o}\0"));
            put(&mut h, 108, "0000000\0".into());
            put(&mut h, 116, "0000000\0".into());
            put(&mut h, 124, format!("{:011o}\0", body.len()));
            put(&mut h, 136, "00000000000\0".into());
            put(&mut h, 148, "        ".into());
            h[156] = *kind;
            if *kind == b'2' {
                h[157..157 + data.len()].copy_from_slice(data);
            }
            put(&mut h, 257, "ustar\0".into());
            put(&mut h, 263, "00".into());
            let sum: u32 = h.iter().map(|&b| b as u32).sum();
            put(&mut h, 148, format!("{sum:06o}\0 "));
            tar.extend_from_slice(&h);
            tar.extend_from_slice(body);
            tar.extend(std::iter::repeat(0u8).take((512 - body.len() % 512) % 512));
        }
        tar.extend([0u8; 1024]);
        let mut e = GzEncoder::new(Vec::new(), Compression::fast());
        e.write_all(&tar).unwrap();
        e.finish().unwrap()
    }

    fn addon_archive(id: &str, version: &str) -> Vec<u8> {
        let spec = format!(r#"{{"tool":"{id}","version":"{version}","program":"bin/{id}","args":[]}}"#);
        tar_gz(&[
            (&format!("{id}/"), b'5', b"", 0o755),
            (&format!("{id}/tool.json"), b'0', spec.as_bytes(), 0o644),
            (&format!("{id}/bin/{id}"), b'0', b"#!/bin/sh\necho stand-in\n", 0o755),
            (&format!("{id}/lib/libx.so.1.2"), b'0', b"lib", 0o644),
            (&format!("{id}/lib/libx.so.1"), b'2', b"libx.so.1.2", 0o777),
        ])
    }

    fn sha(b: &[u8]) -> String {
        Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
    }

    /// The real catalog with `id` pinned to `bytes` on linux-x64.
    fn pinned(id: &str, bytes: &[u8], size: Option<usize>) -> Value {
        let mut c = catalog();
        for a in c["addons"].as_array_mut().unwrap() {
            if a["id"] == id {
                a["archives"]["linux-x64"] = json!({ "file": format!("{id}-linux-x64.tar.gz"), "sha256": sha(bytes), "size": size.unwrap_or(bytes.len()) });
            }
        }
        c
    }

    fn serve(bytes: Vec<u8>) -> impl Fn(&str, &Path) -> Result<(), String> {
        move |_url: &str, to: &Path| fs::write(to, &bytes).map_err(|e| e.to_string())
    }

    #[test]
    fn the_catalog_is_pinned_or_plainly_unpublished() {
        let c = catalog();
        let ids: Vec<&str> = c["addons"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["openems", "xyce"]);
        for a in c["addons"].as_array().unwrap() {
            for (_, arc) in a["archives"].as_object().unwrap() {
                assert!(arc["sha256"].is_null() || is_pinned_sha256(arc["sha256"].as_str().unwrap()));
            }
        }
        assert!(!is_pinned_sha256(&"0".repeat(64)), "a placeholder is no pin");
        assert!(!is_pinned_sha256("TODO"));
        assert!(is_pinned_sha256(&sha(b"x")));
        let mut unpub = catalog();
        unpub["addons"][0]["archives"]["linux-x64"]["sha256"] = Value::Null;
        let e = source(&unpub, "openems", Some("linux-x64")).unwrap_err();
        assert!(e.0.contains("not published yet") && e.1.contains("LATCHWORKS_OPENEMS"), "{e:?}");
        assert!(source(&catalog(), "xyce", Some("win32-x64")).unwrap_err().0.contains("not built for"));
    }

    #[test]
    fn safe_paths_stay_inside_the_folder() {
        assert_eq!(safe_entry_path("./openems//bin/openEMS").as_deref(), Some("openems/bin/openEMS"));
        for bad in ["../x", "a/../../x", "/etc/passwd", "C:/x", "c:\\x", "", "."] {
            assert_eq!(safe_entry_path(bad), None, "{bad}");
        }
        assert!(safe_link_target("openems/lib/libx.so.1", "libx.so.1.2"));
        assert!(safe_link_target("openems/bin/x", "../lib/y"));
        assert!(!safe_link_target("openems/bin/x", "../../../etc/passwd"));
        assert!(!safe_link_target("openems/lib/x", "/usr/lib/libc.so"));
    }

    #[test]
    fn untar_refuses_entries_and_links_that_leave_the_folder() {
        let d = tmp("untar");
        for (entry, why) in [(("../evil", b'0', &b"x"[..], 0o644), "outside"), (("/tmp/evil-rs", b'0', &b"x"[..], 0o644), "outside"), (("a/link", b'2', &b"../../x"[..], 0o777), "points outside")] {
            let gz = tar_gz(&[entry]);
            let e = untar_safe(flate2::read::GzDecoder::new(&gz[..]), &d).unwrap_err();
            assert!(e.contains(why), "{e}");
        }
        assert!(!d.parent().unwrap().join("evil").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    #[cfg(unix)]
    fn install_checks_the_hash_and_size_before_unpacking_and_replaces_in_one_step() {
        let root = tmp("install");
        let good = addon_archive("openems", "1.0");
        let r = install_in(&root, Some("linux-x64"), &pinned("openems", &good, None), "openems", None, &serve(good.clone()));
        assert_eq!(r["ok"], json!(true), "{r}");
        assert_eq!(r["status"]["installed"], json!(true));
        assert_eq!(r["status"]["installedVersion"], json!("1.0"));
        let l = addon_launch_in(&root, "openems").expect("installed");
        assert_eq!(l.source, "addon");
        assert_eq!(l.program, root.join("openems/bin/openems"));
        assert_eq!(fs::read_link(root.join("openems/lib/libx.so.1")).unwrap(), PathBuf::from("libx.so.1.2"));

        // A different archive than the pinned one: refused, the installed copy untouched.
        let evil = addon_archive("openems", "6.6.6");
        let bad = install_in(&root, Some("linux-x64"), &pinned("openems", &good, None), "openems", None, &serve(evil.clone()));
        assert_eq!(bad["ok"], json!(false));
        let m = bad["message"].as_str().unwrap();
        assert!(m.contains("SHA-256") || m.contains("bytes, not the"), "{m}");
        assert!(bad["fix"].as_str().unwrap().contains("Nothing was installed"));
        let short = install_in(&root, Some("linux-x64"), &pinned("openems", &evil, Some(evil.len() + 3)), "openems", None, &serve(evil.clone()));
        assert!(short["message"].as_str().unwrap().contains("cut short"));
        assert_eq!(read_spec(&root.join("openems")).unwrap()["version"], json!("1.0"));

        // A newer pinned copy replaces it; nothing else is left in the folder.
        let v2 = addon_archive("openems", "2.0");
        assert_eq!(install_in(&root, Some("linux-x64"), &pinned("openems", &v2, None), "openems", None, &serve(v2.clone()))["ok"], json!(true));
        assert_eq!(read_spec(&root.join("openems")).unwrap()["version"], json!("2.0"));
        let names: Vec<String> = fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        assert_eq!(names, ["openems"]);

        // Status, then removal.
        let st = status_in(&root, Some("linux-x64"));
        let oe = st["addons"].as_array().unwrap().iter().find(|a| a["id"] == "openems").unwrap();
        assert_eq!(oe["installed"], json!(true));
        assert_eq!(remove_in(&root, "openems")["ok"], json!(true));
        assert!(!root.join("openems").exists());
        assert_eq!(remove_in(&root, "../etc")["ok"], json!(false));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_unpublished_addon_is_refused_unless_a_local_build_stands_in() {
        let root = tmp("unpublished");
        let mut unpub = catalog();
        unpub["addons"][1]["archives"]["linux-x64"] = json!({ "file": "xyce-linux-x64.tar.gz", "sha256": null, "size": null });
        let no_fetch = |_: &str, _: &Path| -> Result<(), String> { panic!("nothing is downloaded") };
        let r = install_in(&root, Some("linux-x64"), &unpub, "xyce", None, &no_fetch);
        assert_eq!(r["ok"], json!(false));
        assert!(r["message"].as_str().unwrap().contains("not published yet"));
        let file = root.join("xyce-local.tar.gz");
        fs::write(&file, addon_archive("xyce", "7.9.0-local")).unwrap();
        let r = install_in(&root, Some("linux-x64"), &unpub, "xyce", Some(&file), &no_fetch);
        assert_eq!(r["ok"], json!(true), "{r}");
        // A placeholder pin is refused even with a local file.
        unpub["addons"][1]["archives"]["linux-x64"]["sha256"] = json!("0".repeat(64));
        let r = install_in(&root, Some("linux-x64"), &unpub, "xyce", Some(&file), &no_fetch);
        assert!(r["message"].as_str().unwrap().contains("not a SHA-256"), "{r}");
        let _ = fs::remove_dir_all(&root);
    }
}
