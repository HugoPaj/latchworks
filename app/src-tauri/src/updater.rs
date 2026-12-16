//! Signed updates (docs/ecosystem-plan.md, G2): the window asks for an update on start and once a
//! day (app/src/model/updates.ts decides when), this module checks the channel's `latest.json`
//! with Tauri's updater plugin, downloads the package in the background and installs it when the
//! user chooses Restart now. The plugin verifies every package against the public key in
//! tauri.conf.json (`plugins.updater.pubkey`); while that is the placeholder, the updater is off.
//!
//! Channels: `stable` (the default) and `latest`, each a `latest.json` that the release job of
//! .github/workflows/build.yml uploads to the `updater-<channel>` release (tools/updater-manifest.ts).
//! A Linux `.deb` or `.rpm` install never updates itself (the package manager owns its files): it
//! checks the AppImage's entry only to say that a new version exists and where to get it.

use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// What tauri.conf.json carries until the maintainers put the real public key there.
pub const PUBKEY_PLACEHOLDER: &str = "REPLACE_WITH_THE_UPDATER_PUBLIC_KEY";
const REPO: &str = "https://github.com/HugoPaj/latchworks";

/// The update the last check found, and its verified package once downloaded.
#[derive(Default)]
pub struct Pending {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct UpdaterState(Mutex<Pending>);

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterInfo {
    /// Whether this build may check for updates at all.
    pub enabled: bool,
    /// Why not: `env` (LATCHWORKS_NO_UPDATE), `unsigned` (no public key yet), `dev` (a debug build).
    pub off: Option<&'static str>,
    /// `self`: downloads and installs itself; `notice`: says where to download (a .deb or .rpm).
    pub install: &'static str,
    /// The package this copy runs from: appimage, deb, rpm, nsis, msi, app; null when unknown.
    pub bundle: Option<&'static str>,
    pub version: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOffer {
    pub version: String,
    pub notes: String,
    pub date: Option<String>,
    /// The release's page, where a .deb or .rpm user downloads it.
    pub page: String,
}

/// Why the updater is off, if it is: the variable first, then a missing key, then a debug build.
pub fn off_reason(pubkey: &str, no_update: Option<&str>, debug: bool) -> Option<&'static str> {
    if no_update.is_some_and(|v| !v.trim().is_empty() && v.trim() != "0") {
        return Some("env");
    }
    let key = pubkey.trim();
    if key.is_empty() || key == PUBKEY_PLACEHOLDER {
        return Some("unsigned");
    }
    if debug {
        return Some("dev");
    }
    None
}

pub fn bundle_name(bundle: Option<&BundleType>) -> Option<&'static str> {
    Some(match bundle? {
        BundleType::AppImage => "appimage",
        BundleType::Deb => "deb",
        BundleType::Rpm => "rpm",
        BundleType::Nsis => "nsis",
        BundleType::Msi => "msi",
        BundleType::App => "app",
        BundleType::Dmg => "dmg",
    })
}

/// A package that replaces itself (AppImage, the macOS app, the Windows installers) or one whose
/// files belong to a package manager (.deb, .rpm). On Linux an unknown package (a build run from
/// `target/`) is told where to download; on Windows the signed installer is bundled without the
/// binary patching that records its type (build.yml's SignPath steps), so it installs itself.
pub fn install_kind(bundle: Option<&BundleType>, appimage_env: bool, linux: bool) -> &'static str {
    match bundle {
        Some(BundleType::AppImage | BundleType::App | BundleType::Nsis | BundleType::Msi) => "self",
        Some(BundleType::Deb | BundleType::Rpm) => "notice",
        _ if appimage_env || !linux => "self",
        _ => "notice",
    }
}

/// The channel's manifest; an unknown channel is refused.
pub fn endpoint(channel: &str) -> Result<String, String> {
    match channel {
        "stable" | "latest" => Ok(format!("{REPO}/releases/download/updater-{channel}/latest.json")),
        other => Err(format!("No update channel \"{other}\". Choose stable or latest.")),
    }
}

/// The manifest entry a .deb or .rpm install reads (the AppImage's: the same version and notes).
pub fn notice_target(arch: &str) -> String {
    let arch = match arch {
        "x86" => "i686",
        "arm" => "armv7",
        a => a,
    };
    format!("linux-{arch}-appimage")
}

fn pubkey(app: &AppHandle) -> String {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .unwrap_or("")
        .to_string()
}

fn info(app: &AppHandle) -> UpdaterInfo {
    let bundle = tauri::utils::platform::bundle_type();
    let appimage = cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some();
    let off = off_reason(&pubkey(app), std::env::var("LATCHWORKS_NO_UPDATE").ok().as_deref(), cfg!(debug_assertions));
    UpdaterInfo {
        enabled: off.is_none(),
        off,
        install: install_kind(bundle.as_ref(), appimage, cfg!(target_os = "linux")),
        bundle: bundle_name(bundle.as_ref()).or(if appimage { Some("appimage") } else { None }),
        version: app.package_info().version.to_string(),
    }
}

/// Whether this copy may update, and how.
#[tauri::command]
pub fn updater_info(app: AppHandle) -> UpdaterInfo {
    info(&app)
}

/// Asks the channel for a newer version; null when there is none.
#[tauri::command]
pub async fn check_update(app: AppHandle, state: State<'_, UpdaterState>, channel: String) -> Result<Option<UpdateOffer>, String> {
    let i = info(&app);
    if let Some(off) = i.off {
        return Err(format!("Updates are off here ({off})."));
    }
    let url = endpoint(&channel)?.parse().map_err(|e| format!("{e}"))?;
    let mut builder = app.updater_builder().endpoints(vec![url]).map_err(|e| e.to_string())?.timeout(Duration::from_secs(30));
    if i.install == "notice" && cfg!(target_os = "linux") {
        builder = builder.target(notice_target(std::env::consts::ARCH));
    }
    let found = builder.build().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let mut pending = state.0.lock().unwrap_or_else(|e| e.into_inner());
    pending.bytes = None;
    pending.update = found.clone();
    Ok(found.map(|u| UpdateOffer {
        page: release_page(&u.version).unwrap_or_else(|| format!("{REPO}/releases")),
        version: u.version.clone(),
        notes: u.body.clone().unwrap_or_default(),
        date: u.date.map(|d| d.to_string()),
    }))
}

/// Downloads the update the last check found and verifies its signature; the package stays in
/// memory until Restart now installs it.
#[tauri::command]
pub async fn download_update(app: AppHandle, state: State<'_, UpdaterState>) -> Result<(), String> {
    if info(&app).install != "self" {
        return Err("This copy is updated by its package manager. Download the new version from the release page.".into());
    }
    let update = state.0.lock().unwrap_or_else(|e| e.into_inner()).update.clone();
    let update = update.ok_or("No update to download. Check for updates first.")?;
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    let mut pending = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if pending.update.as_ref().map(|u| &u.version) == Some(&update.version) {
        pending.bytes = Some(bytes);
    }
    Ok(())
}

/// Installs the downloaded update and starts the new version (on Windows its installer does).
#[tauri::command]
pub fn install_update(app: AppHandle, state: State<'_, UpdaterState>) -> Result<(), String> {
    let (update, bytes) = {
        let mut pending = state.0.lock().unwrap_or_else(|e| e.into_inner());
        (pending.update.clone(), pending.bytes.take())
    };
    let (Some(update), Some(bytes)) = (update, bytes) else {
        return Err("The update is not downloaded yet. Try again in a minute.".into());
    };
    update.install(bytes).map_err(|e| e.to_string())?;
    crate::sim::cancel_all();
    crate::signoff::cancel_all();
    app.restart();
}

/// A release's page, for a version as the manifest names it; None for anything that is not one.
pub fn release_page(version: &str) -> Option<String> {
    let v = version.trim().trim_start_matches('v');
    let ok = !v.is_empty() && v.len() <= 40 && v.starts_with(|c: char| c.is_ascii_digit()) && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    ok.then(|| format!("{REPO}/releases/tag/v{v}"))
}

/// Opens a release's page in the browser (the window itself opens no outside page).
#[tauri::command]
pub fn open_release_page(version: String) -> Result<(), String> {
    let url = release_page(&version).ok_or("That is not a release version.")?;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &url]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(&url);
        c
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(&url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open {url}: {e}. Open it in a browser."))
}

pub fn manage(app: &tauri::App) {
    app.manage(UpdaterState::default());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_until_a_key_and_with_the_variable() {
        assert_eq!(off_reason(PUBKEY_PLACEHOLDER, None, false), Some("unsigned"));
        assert_eq!(off_reason("  ", None, false), Some("unsigned"));
        assert_eq!(off_reason("dW50cnVzdGVk", Some("1"), false), Some("env"));
        assert_eq!(off_reason("dW50cnVzdGVk", Some("0"), false), None);
        assert_eq!(off_reason("dW50cnVzdGVk", Some(""), false), None);
        assert_eq!(off_reason("dW50cnVzdGVk", None, true), Some("dev"));
        assert_eq!(off_reason("dW50cnVzdGVk", None, false), None);
    }

    #[test]
    fn only_self_contained_packages_install() {
        assert_eq!(install_kind(Some(&BundleType::AppImage), false, true), "self");
        assert_eq!(install_kind(Some(&BundleType::Nsis), false, true), "self");
        assert_eq!(install_kind(Some(&BundleType::App), false, true), "self");
        assert_eq!(install_kind(Some(&BundleType::Deb), true, true), "notice");
        assert_eq!(install_kind(Some(&BundleType::Rpm), false, true), "notice");
        assert_eq!(install_kind(None, true, true), "self");
        assert_eq!(install_kind(None, false, true), "notice");
        assert_eq!(install_kind(None, false, false), "self");
    }

    #[test]
    fn channels_and_targets() {
        assert_eq!(endpoint("stable").unwrap(), "https://github.com/HugoPaj/latchworks/releases/download/updater-stable/latest.json");
        assert!(endpoint("latest").unwrap().ends_with("/updater-latest/latest.json"));
        assert!(endpoint("nightly").unwrap_err().contains("stable or latest"));
        assert_eq!(notice_target("x86_64"), "linux-x86_64-appimage");
        assert_eq!(notice_target("aarch64"), "linux-aarch64-appimage");
        assert_eq!(release_page("0.4.0").unwrap(), "https://github.com/HugoPaj/latchworks/releases/tag/v0.4.0");
        assert_eq!(release_page("v0.4.0-rc.1").unwrap(), "https://github.com/HugoPaj/latchworks/releases/tag/v0.4.0-rc.1");
        assert!(release_page("0.4.0 & calc").is_none());
        assert!(release_page("../x").is_none());
    }

    #[test]
    fn the_shipped_config_keeps_the_updater_off() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let key = conf["plugins"]["updater"]["pubkey"].as_str().expect("tauri.conf.json names plugins.updater.pubkey");
        // The placeholder until the maintainers configure signing, then the base64 of the minisign
        // public key `tauri signer generate` writes (docs/ecosystem-plan.md, Open decisions).
        if key != PUBKEY_PLACEHOLDER {
            use base64::Engine;
            let text = base64::engine::general_purpose::STANDARD.decode(key.trim()).expect("the updater public key is base64");
            assert!(String::from_utf8_lossy(&text).starts_with("untrusted comment: minisign public key"), "the updater public key is a minisign public key");
        }
        assert_eq!(conf["plugins"]["updater"]["endpoints"], serde_json::json!([]));
    }
}
