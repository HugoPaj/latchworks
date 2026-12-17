//! PDKs: bundled and custom packages, their data, models and plug-ins, saving and deleting
//! custom packages, and the foundry cell files (unpacked from their Brotli copies).

use super::*;

/// Windows resource paths arrive as `\\?\C:\...`, which ngspice cannot open.
pub fn plain_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
}

pub(super) fn slashes(p: &Path) -> String {
    plain_path(p).to_string_lossy().replace('\\', "/")
}

pub fn user_home() -> Option<PathBuf> {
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

pub(super) fn safe_custom_pdk_id(id: &str) -> bool {
    if !plain_name(id) {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else { return false };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

pub(super) fn is_bundled_pdk(root: &Path, id: &str) -> bool {
    if !plain_name(id) {
        return false;
    }
    root.join("pdks").join(id).join("pdk.json").is_file()
}

/// A plug-in package's data (core/pdk-node.ts `pluginPdkDataDir`): its own `data/` folder, else
/// the bundled package's at the same version, else the setup cache's.
fn plugin_data_dir(root: &Path, pkg: &crate::plugins::PluginPdk) -> PathBuf {
    let own = pkg.dir.join("data");
    if own.exists() {
        return own;
    }
    let bundled = root.join("pdks").join(&pkg.id).join("pdk.json");
    let same = fs::read_to_string(&bundled).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).is_some_and(|v| v["version"].as_str() == Some(pkg.version.as_str()));
    if same {
        return root.join("pdk-data").join(&pkg.id);
    }
    cache_root().map(|c| c.join("pdks").join(&pkg.id).join(&pkg.version)).unwrap_or_else(|| root.join("pdk-data").join(&pkg.id))
}

pub(super) fn pdk_data_dir(root: &Path, id: &str, version: &str) -> PathBuf {
    if plain_name(id) {
        if let Some(pkg) = crate::plugins::plugin_pdk(id) {
            return plugin_data_dir(root, &pkg);
        }
    }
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
    if let Some(pkg) = crate::plugins::plugin_pdk(id) {
        let tech = plugin_data_dir(root, &pkg).join("tech");
        return tech.is_dir().then_some(tech);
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

pub(super) fn pdk_models_dir(root: &Path, id: &str) -> PathBuf {
    if let Ok(pdk) = read_pdk(root, id) {
        let ver = pdk["version"].as_str().unwrap_or("");
        return pdk_data_dir(root, id, ver).join("models");
    }
    root.join("pdk-data").join(id).join("models")
}

pub(super) fn read_pdk(root: &Path, id: &str) -> Result<Value, String> {
    if !plain_name(id) {
        return Err(format!("Invalid PDK id \"{id}\"."));
    }
    // An enabled plug-in's package first: installing one of a bundled id is how it is updated.
    if let Some(pkg) = crate::plugins::plugin_pdk(id) {
        let text = fs::read_to_string(&pkg.file).map_err(|e| format!("Could not read {}: {e}", pkg.file.display()))?;
        let mut val: Value = serde_json::from_str(&text).map_err(|e| format!("{} is not valid: {e}", pkg.file.display()))?;
        validate_custom_pdk_value(&val)?;
        fill_custom_pdk_defaults(&mut val);
        return Ok(val);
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

/// The package's `symbols/<name>.json` and xschem `symbols/<name>.sym` files read into the
/// package's `symbols` (an entry pdk.json gives itself wins), as `withSymbolFiles` in
/// core/pdk-node.ts does: a `.json` parsed, a `.sym` as `{ "xschem": text, "file": ... }`, which
/// the window reads (core/model/pdk-symbol.ts); a `.json` that does not parse as `{ "error", "file" }`.
pub(super) fn with_symbol_files(pdk: &mut Value, package_dir: &Path) {
    with_symbol_dir(pdk, &package_dir.join("symbols"), "symbols/");
}

/// A package's symbols with every enabled plug-in's symbols folder for it read in after its own
/// (core/pdk-node.ts `withPluginSymbols`).
pub(super) fn with_all_symbols(pdk: &mut Value, package_dir: &Path) {
    with_symbol_files(pdk, package_dir);
    let id = pdk["id"].as_str().unwrap_or("").to_string();
    for dir in crate::plugins::plugin_symbol_dirs(&id) {
        if dir != package_dir.join("symbols") {
            with_symbol_dir(pdk, &dir, "");
        }
    }
}

fn with_symbol_dir(pdk: &mut Value, dir: &Path, shown: &str) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(n, _)| {
            let Some((stem, ext)) = n.rsplit_once('.') else { return false };
            (ext == "json" || ext == "sym") && !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
        })
        .collect();
    if files.is_empty() || !pdk.is_object() {
        return;
    }
    files.sort();
    if !pdk["symbols"].is_object() {
        pdk["symbols"] = json!({});
    }
    for (name, path) in files {
        let (stem, ext) = name.rsplit_once('.').unwrap();
        if pdk["symbols"].get(stem).is_some() {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else { continue };
        let entry = if ext == "sym" {
            json!({ "xschem": text, "file": format!("{shown}{name}") })
        } else {
            serde_json::from_str::<Value>(&text).unwrap_or_else(|e| json!({ "error": format!("it is not valid JSON ({e})"), "file": format!("{shown}{name}") }))
        };
        pdk["symbols"][stem] = entry;
    }
}

pub(super) fn plugin_paths(root: &Path, pdk: &Value, id: &str) -> Vec<PathBuf> {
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

pub(super) fn pdk_installed(root: &Path, pdk: &Value, id: &str) -> bool {
    let ver = pdk["version"].as_str().unwrap_or("");
    let data = pdk_data_dir(root, id, ver);
    data.join("models").is_dir() && plugin_paths(root, pdk, id).iter().all(|p| p.is_file())
}

pub fn list_pdks(root: &Path) -> Result<Vec<Value>, String> {
    let index = root.join("pdks").join("index.json");
    let text = fs::read_to_string(&index).map_err(|e| format!("Could not read {}: {e}", index.display()))?;
    let ids: Vec<String> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let from_plugins = crate::plugins::plugin_pdks();
    // A plug-in's package of a bundled id takes the bundled one's place; the others follow them.
    let mut listed: Vec<String> = Vec::new();
    for id in ids.iter().cloned().chain(from_plugins.iter().map(|p| p.id.clone()).filter(|p| !ids.contains(p))) {
        if listed.contains(&id) || !plain_name(&id) {
            continue;
        }
        listed.push(id.clone());
        let plugin = from_plugins.iter().find(|p| p.id == id);
        let mut pdk = match read_pdk(root, &id) {
            Ok(p) => p,
            // A plug-in's broken package is left out (Plug-ins says why); a bundled one is an error.
            Err(_) if plugin.is_some() => continue,
            Err(e) => return Err(e),
        };
        let dir = plugin.map(|p| p.dir.clone()).unwrap_or_else(|| root.join("pdks").join(&id));
        with_all_symbols(&mut pdk, &dir);
        let installed = pdk_installed(root, &pdk, &id);
        let mut entry = json!({ "pdk": pdk, "installed": installed, "custom": false });
        if let Some(p) = plugin {
            entry["plugin"] = json!(crate::plugins::enabled().into_iter().find(|x| x.pdks.iter().any(|k| k.file == p.file)).map(|x| x.id).unwrap_or_default());
        }
        out.push(entry);
    }
    if let Some(custom_dir) = custom_pdks_dir() {
        if let Ok(entries) = fs::read_dir(&custom_dir) {
            let mut custom_ids: Vec<String> = entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|id| safe_custom_pdk_id(id) && !is_bundled_pdk(root, id) && !listed.contains(id))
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
                with_all_symbols(&mut pdk, &custom_dir.join(&id));
                let installed = pdk_installed(root, &pdk, &id);
                out.push(json!({ "pdk": pdk, "installed": installed, "custom": true }));
            }
        }
    }
    Ok(out)
}

pub(super) fn is_unsafe_spice_line(line: &str) -> bool {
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

/// The PDK package format this build reads up to; core/model/project-format.ts PDK_FORMAT_VERSION.
const PDK_FORMAT_VERSION: u32 = 0;

pub fn validate_custom_pdk_value(d: &Value) -> Result<(), String> {
    let obj = d.as_object().ok_or("A PDK package must be a JSON object.")?;
    let mut errors = Vec::new();
    let format = obj.get("format").and_then(|v| v.as_str()).unwrap_or("");
    // The package format this build reads up to (PDK_FORMAT_VERSION in core/model/project-format.ts).
    match format.strip_prefix("latchworks.pdk/").map(|v| v.parse::<u32>()) {
        Some(Ok(v)) if v > PDK_FORMAT_VERSION => {
            return Err(format!("This PDK package needs a newer Latchworks (format {v}; this version reads up to {PDK_FORMAT_VERSION}). Update Latchworks to load it."));
        }
        Some(Ok(_)) => {}
        _ => errors.push(format!("format: must be \"latchworks.pdk/{PDK_FORMAT_VERSION}\"")),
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

pub(super) fn fill_custom_pdk_defaults(pdk: &mut Value) {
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
