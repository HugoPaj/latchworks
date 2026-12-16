// Writes a release's update manifest (`latest.json`, core/updater-manifest.ts) from the signed
// updater packages the build jobs uploaded; run by the release job of .github/workflows/build.yml
// when the update signing key is configured:
//
//   node tools/updater-manifest.ts --dir dist --tag v0.4.0 --repo HugoPaj/latchworks \
//     [--notes-file notes.md] [--out dist/latest.json] [--github-output "$GITHUB_OUTPUT"]
//
// Every `<package>.sig` under --dir names a package beside it. --github-output appends
// `channels=stable latest` (or `channels=latest` for a prerelease tag): the job uploads the
// manifest to each channel's `updater-<channel>` release. Exit 2 with what to do when nothing is signed.

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { channelsOf, updaterManifest, type SignedPackage } from "../core/updater-manifest.ts";

function signedPackages(dir: string): SignedPackage[] {
  const out: SignedPackage[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".sig") && existsSync(p.slice(0, -4))) out.push({ name: basename(p.slice(0, -4)), signature: readFileSync(p, "utf8") });
    }
  };
  walk(dir);
  return out;
}

function main(argv: string[]): number {
  const opt = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = opt("dir"), tag = opt("tag"), repo = opt("repo");
  if (!dir || !tag || !repo) {
    console.error("Usage: node tools/updater-manifest.ts --dir <folder> --tag v<version> --repo <owner/name> [--notes-file f] [--out f] [--github-output f]");
    return 2;
  }
  const notesFile = opt("notes-file");
  try {
    const manifest = updaterManifest({ tag, repo, notes: notesFile ? readFileSync(notesFile, "utf8") : "", date: new Date(), packages: signedPackages(dir) });
    const out = opt("out") ?? join(dir, "latest.json");
    writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
    const channels = channelsOf(manifest.version);
    console.log(`${out}: Latchworks ${manifest.version} for ${Object.keys(manifest.platforms).join(", ")}; channels ${channels.join(", ")}.`);
    const gh = opt("github-output");
    if (gh) appendFileSync(gh, `channels=${channels.join(" ")}\n`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

export { main as updaterManifestMain };
