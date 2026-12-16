// The update manifest the release job writes (core/updater-manifest.ts, tools/updater-manifest.ts):
// the platform keys Tauri's updater looks up, the channels a tag goes to, and the script on a
// folder laid out as the release job downloads the build artifacts.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { channelsOf, platformKeys, tagVersion, updaterManifest } from "../core/updater-manifest.ts";
import { updaterManifestMain } from "../tools/updater-manifest.ts";

test("platform keys: the AppImage alone on Linux, both keys on macOS and Windows", () => {
  assert.deepEqual(platformKeys("Latchworks_0.4.0_amd64.AppImage"), ["linux-x86_64-appimage"]);
  assert.deepEqual(platformKeys("Latchworks_0.4.0_aarch64.AppImage"), ["linux-aarch64-appimage"]);
  assert.deepEqual(platformKeys("Latchworks_0.4.0_x64-setup.exe"), ["windows-x86_64-nsis", "windows-x86_64"]);
  assert.deepEqual(platformKeys("Latchworks_0.4.0_aarch64.app.tar.gz"), ["darwin-aarch64-app", "darwin-aarch64"]);
  for (const other of ["Latchworks_0.4.0_amd64.deb", "Latchworks-0.4.0-1.x86_64.rpm", "Latchworks_0.4.0_aarch64.dmg", "Latchworks.app.tar.gz", "SHA256SUMS.txt"]) assert.deepEqual(platformKeys(other), [], other);
});

test("tags and channels: a prerelease goes to latest only", () => {
  assert.equal(tagVersion("v0.4.0"), "0.4.0");
  assert.equal(tagVersion("refs/tags/v0.4.0-rc.1"), "0.4.0-rc.1");
  assert.throws(() => tagVersion("updater-stable"), /not a version/);
  assert.deepEqual(channelsOf("0.4.0"), ["stable", "latest"]);
  assert.deepEqual(channelsOf("0.4.0-rc.1"), ["latest"]);
});

test("the manifest: one entry per key, the release's download URL, refusals that say what to do", () => {
  const m = updaterManifest({
    tag: "v0.4.0",
    repo: "HugoPaj/latchworks",
    notes: "  Symbols in the package.\n",
    date: new Date("2026-12-16T10:00:00.123Z"),
    packages: [
      { name: "Latchworks_0.4.0_amd64.AppImage", signature: "c2lnLWxpbnV4\n" },
      { name: "Latchworks_0.4.0_x64-setup.exe", signature: "c2lnLXdpbg==" },
      { name: "Latchworks_0.4.0_aarch64.app.tar.gz", signature: "c2lnLW1hYw==" },
    ],
  });
  assert.equal(m.version, "0.4.0");
  assert.equal(m.notes, "Symbols in the package.");
  assert.equal(m.pub_date, "2026-12-16T10:00:00Z");
  assert.deepEqual(Object.keys(m.platforms).sort(), ["darwin-aarch64", "darwin-aarch64-app", "linux-x86_64-appimage", "windows-x86_64", "windows-x86_64-nsis"]);
  assert.deepEqual(m.platforms["linux-x86_64-appimage"], { signature: "c2lnLWxpbnV4", url: "https://github.com/HugoPaj/latchworks/releases/download/v0.4.0/Latchworks_0.4.0_amd64.AppImage" });
  assert.throws(() => updaterManifest({ tag: "v0.4.0", repo: "HugoPaj/latchworks", notes: "", date: new Date(), packages: [] }), /No signed updater package/);
  assert.throws(() => updaterManifest({ tag: "v0.4.0", repo: "HugoPaj/latchworks", notes: "", date: new Date(), packages: [{ name: "Latchworks_0.4.0_amd64.AppImage", signature: " " }] }), /TAURI_SIGNING_PRIVATE_KEY/);
  assert.throws(() => updaterManifest({ tag: "v0.4.0", repo: "a b", notes: "", date: new Date(), packages: [] }), /owner\/name/);
});

test("the script reads the release job's folder and names the channels", () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-updater-"));
  try {
    mkdirSync(join(dir, "bundle/appimage"), { recursive: true });
    mkdirSync(join(dir, "bundle/macos"), { recursive: true });
    writeFileSync(join(dir, "bundle/appimage/Latchworks_0.4.0-rc.1_amd64.AppImage"), "elf");
    writeFileSync(join(dir, "bundle/appimage/Latchworks_0.4.0-rc.1_amd64.AppImage.sig"), "c2ln");
    writeFileSync(join(dir, "bundle/macos/Latchworks_0.4.0-rc.1_aarch64.app.tar.gz.sig"), "orphan, no package beside it");
    writeFileSync(join(dir, "notes.md"), "Release candidate.");
    const gh = join(dir, "gh-output");
    const errors: string[] = [];
    const log = console.log, err = console.error;
    console.log = () => {};
    console.error = (m: string) => errors.push(m);
    let code: number;
    try {
      code = updaterManifestMain(["--dir", dir, "--tag", "v0.4.0-rc.1", "--repo", "HugoPaj/latchworks", "--notes-file", join(dir, "notes.md"), "--github-output", gh]);
    } finally {
      console.log = log;
      console.error = err;
    }
    assert.equal(code, 0, errors.join("\n"));
    const m = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.deepEqual(Object.keys(m.platforms), ["linux-x86_64-appimage"]);
    assert.equal(m.notes, "Release candidate.");
    assert.equal(readFileSync(gh, "utf8"), "channels=latest\n");
    console.error = () => {};
    try {
      assert.equal(updaterManifestMain(["--dir", join(dir, "bundle/macos"), "--tag", "v0.4.0", "--repo", "HugoPaj/latchworks"]), 2);
      assert.equal(updaterManifestMain(["--dir", dir]), 2);
    } finally {
      console.error = err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
