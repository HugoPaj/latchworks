// The update manifest (`latest.json`) Tauri's updater reads (docs/ecosystem-plan.md, G2), pure:
// from a release's signed updater packages, the entry per platform the app looks up, and the
// channels a tag goes to. tools/updater-manifest.ts writes it in the release job of
// .github/workflows/build.yml; app/src-tauri/src/updater.rs reads it.
//
// The plugin looks up `{os}-{arch}-{installer}`, then `{os}-{arch}`. The AppImage is the only
// Linux package that updates itself, so Linux gets `linux-<arch>-appimage` alone (a .deb or .rpm
// install reads that entry for the version and notes, and is told where to download). macOS and
// Windows get both keys.

export interface SignedPackage {
  /** The file name as uploaded to the release (`Latchworks_0.4.0_amd64.AppImage`). */
  name: string;
  /** The `.sig` file's content: the minisign signature, base64, as `tauri build` writes it. */
  signature: string;
}

export interface UpdaterManifest {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

const ARCH: Record<string, string> = { amd64: "x86_64", x86_64: "x86_64", x64: "x86_64", aarch64: "aarch64", arm64: "aarch64", i386: "i686", x86: "i686", armhf: "armv7" };

/** The manifest keys a package serves, or [] for a file that is not an updater package. */
export function platformKeys(name: string): string[] {
  const arch = (tag: string | undefined) => (tag ? ARCH[tag.toLowerCase()] : undefined);
  let m = /_([A-Za-z0-9]+)\.AppImage$/.exec(name);
  if (m) return arch(m[1]) ? [`linux-${arch(m[1])}-appimage`] : [];
  m = /_([A-Za-z0-9]+)-setup\.exe$/.exec(name);
  if (m) return arch(m[1]) ? [`windows-${arch(m[1])}-nsis`, `windows-${arch(m[1])}`] : [];
  m = /_([A-Za-z0-9]+)\.msi$/.exec(name);
  if (m) return arch(m[1]) ? [`windows-${arch(m[1])}-msi`] : [];
  m = /_([A-Za-z0-9]+)\.app\.tar\.gz$/.exec(name);
  if (m) return arch(m[1]) ? [`darwin-${arch(m[1])}-app`, `darwin-${arch(m[1])}`] : [];
  return [];
}

/** `v0.4.0` as `0.4.0`; refuses a tag that is not a version. */
export function tagVersion(tag: string): string {
  const v = tag.trim().replace(/^refs\/tags\//, "").replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(v)) throw new Error(`The tag "${tag}" is not a version (v1.2.3 or v1.2.3-rc.1).`);
  return v;
}

/** The channels a release goes to: every release to `latest`, one without a prerelease suffix to `stable` too. */
export function channelsOf(version: string): ("stable" | "latest")[] {
  return version.includes("-") ? ["latest"] : ["stable", "latest"];
}

/** The manifest for a release's signed packages; refuses one with none, or two packages for one key. */
export function updaterManifest(o: { tag: string; repo: string; notes: string; date: Date; packages: readonly SignedPackage[] }): UpdaterManifest {
  const version = tagVersion(o.tag);
  if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`"${o.repo}" is not a GitHub repository (owner/name).`);
  const platforms: UpdaterManifest["platforms"] = {};
  for (const p of [...o.packages].sort((a, b) => a.name.localeCompare(b.name))) {
    const signature = p.signature.trim();
    if (!signature) throw new Error(`${p.name}.sig is empty. Build with TAURI_SIGNING_PRIVATE_KEY set.`);
    const url = `https://github.com/${o.repo}/releases/download/${encodeURIComponent(`v${version}`)}/${encodeURIComponent(p.name)}`;
    for (const key of platformKeys(p.name)) {
      if (platforms[key]) throw new Error(`Two packages for ${key}: ${p.name} and another. Keep one per platform.`);
      platforms[key] = { signature, url };
    }
  }
  if (!Object.keys(platforms).length) throw new Error("No signed updater package (AppImage, -setup.exe or .app.tar.gz with its .sig) was found.");
  return { version, notes: o.notes.trim(), pub_date: o.date.toISOString().replace(/\.\d{3}Z$/, "Z"), platforms };
}
