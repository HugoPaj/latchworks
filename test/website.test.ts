// The marketing and download website in website/: files, local links, release-asset
// matching and the preview server.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-ignore plain JS module without type declarations
import { detectPlatform, formatBytes, pickReleaseAssets, primaryDownload, ACTIONS_URL, RELEASES_URL } from "../website/releases.js";
// @ts-ignore plain JS module without type declarations
import { createSiteServer, resolvePath } from "../website/serve.mjs";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "..", "website");
const PAGES = ["index.html", "download.html"];

test("website: every required file exists", () => {
  for (const f of [
    "index.html",
    "download.html",
    "styles.css",
    "releases.js",
    "serve.mjs",
    "vercel.json",
    "assets/icon.svg",
    "assets/editor-dark.png",
    "assets/editor-light.png",
    "assets/new-project.png",
    "assets/og.png",
  ]) {
    assert.ok(existsSync(join(SITE, f)), `website/${f} is missing`);
  }
});

test("website: Vercel serves clean URLs (/download, not /download.html)", () => {
  assert.equal(JSON.parse(readFileSync(join(SITE, "vercel.json"), "utf8")).cleanUrls, true);
  for (const page of PAGES) assert.doesNotMatch(readFileSync(join(SITE, page), "utf8"), /href="[^"]*\.html[#"]/, `${page} links to a .html address`);
});

test("website: no broken local src/href links and every in-page anchor exists", () => {
  for (const page of PAGES) {
    const html = readFileSync(join(SITE, page), "utf8");
    const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 5, `${page} has links`);
    for (const ref of refs) {
      if (/^(https?:|mailto:|data:)/.test(ref)) continue;
      const [path, hash] = ref.split("#");
      let target = path === "" ? page : path === "./" ? "index.html" : normalize(path);
      // Clean URLs (website/vercel.json): ./download is download.html.
      if (!extname(target) && !existsSync(join(SITE, target)) && existsSync(join(SITE, target + ".html"))) target += ".html";
      assert.ok(existsSync(join(SITE, target)), `${page}: ${ref} points at a missing file`);
      if (hash) {
        const targetHtml = readFileSync(join(SITE, target), "utf8");
        assert.ok(targetHtml.includes(`id="${hash}"`), `${page}: ${ref} points at a missing anchor`);
      }
    }
    // Tabs point at real panels; copy buttons at real code blocks.
    for (const m of html.matchAll(/aria-controls="([^"]+)"/g)) assert.ok(html.includes(`id="${m[1]}"`), `${page}: panel ${m[1]}`);
    for (const m of html.matchAll(/data-copy="([^"]+)"/g)) assert.ok(html.includes(`id="${m[1]}"`), `${page}: copy target ${m[1]}`);
    assert.match(html, /<meta property="og:title"/, `${page} has OpenGraph tags`);
    assert.doesNotMatch(html.replace(/<meta [^>]*>/g, ""), /og\.png/, `${page} shows the share banner only in its meta tags`);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\.\/assets\/icon\.svg">/, `${page} has the SVG favicon`);
  }
  const download = readFileSync(join(SITE, "download.html"), "utf8");
  for (const a of ["mac", "windows", "appimage", "deb", "rpm"]) assert.ok(download.includes(`data-asset="${a}"`), `download.html has a ${a} button`);
});

test("detectPlatform: OS and architecture from user agents", () => {
  const mac = detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15");
  assert.deepEqual([mac.os, mac.arch, mac.label], ["mac", "arm64", "macOS"]);
  const macIntel = detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", { platform: "macOS", architecture: "x86" });
  assert.equal(macIntel.arch, "x64");
  const win = detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36");
  assert.deepEqual([win.os, win.arch, win.label], ["windows", "x64", "Windows"]);
  const winArm = detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", { platform: "Windows", architecture: "arm" });
  assert.equal(winArm.arch, "arm64");
  const linux = detectPlatform("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0");
  assert.deepEqual([linux.os, linux.arch], ["linux", "x64"]);
  const linuxArm = detectPlatform("Mozilla/5.0 (X11; Linux aarch64)");
  assert.deepEqual([linuxArm.os, linuxArm.arch], ["linux", "arm64"]);
  assert.equal(detectPlatform("Mozilla/5.0 (Linux; Android 14; Pixel 8)").os, "unknown");
  assert.equal(detectPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)").os, "unknown");
  assert.equal(detectPlatform("").os, "unknown");
});

const asset = (name: string, size = 150 * 1024 * 1024) => ({
  name,
  size,
  browser_download_url: `https://github.com/HugoPaj/latchworks/releases/download/v0.1.0/${name}`,
});

// The file names Tauri's bundlers produce for the targets in .github/workflows/build.yml.
const RELEASE = {
  tag_name: "v0.1.0",
  html_url: "https://github.com/HugoPaj/latchworks/releases/tag/v0.1.0",
  published_at: "2026-11-20T12:00:00Z",
  assets: [
    asset("Latchworks_0.1.0_aarch64.dmg"),
    asset("Latchworks_0.1.0_x64-setup.exe"),
    asset("Latchworks_0.1.0_amd64.AppImage"),
    asset("Latchworks_0.1.0_amd64.deb"),
    asset("Latchworks-0.1.0-1.x86_64.rpm"),
  ],
};

test("pickReleaseAssets: matches every installer format to its platform", () => {
  const p = pickReleaseAssets(RELEASE);
  assert.equal(p.available, true);
  assert.equal(p.version, "v0.1.0");
  assert.equal(p.pageUrl, RELEASE.html_url);
  assert.equal(p.mac.name, "Latchworks_0.1.0_aarch64.dmg");
  assert.equal(p.mac.arch, "arm64");
  assert.equal(p.windows.name, "Latchworks_0.1.0_x64-setup.exe");
  assert.equal(p.appimage.name, "Latchworks_0.1.0_amd64.AppImage");
  assert.equal(p.deb.name, "Latchworks_0.1.0_amd64.deb");
  assert.equal(p.rpm.name, "Latchworks-0.1.0-1.x86_64.rpm");
  assert.equal(p.deb.sizeLabel, "150 MB");
  assert.match(p.windows.url, /^https:\/\/github\.com\/HugoPaj\/latchworks\/releases\/download\//);
});

test("pickReleaseAssets: prefers the visitor's architecture when there is a choice", () => {
  const release = { ...RELEASE, assets: [asset("Latchworks_0.2.0_x64.dmg"), asset("Latchworks_0.2.0_aarch64.dmg")] };
  assert.equal(pickReleaseAssets(release, { arch: "x64" }).mac.name, "Latchworks_0.2.0_x64.dmg");
  assert.equal(pickReleaseAssets(release, { arch: "arm64" }).mac.name, "Latchworks_0.2.0_aarch64.dmg");
  assert.equal(pickReleaseAssets(release).mac.name, "Latchworks_0.2.0_aarch64.dmg");
});

test("pickReleaseAssets: no release, an empty release or junk falls back to Releases", () => {
  for (const r of [null, undefined, {}, { message: "Not Found" }, { tag_name: "v0.1.0", assets: [] }, { assets: [asset("notes.txt")] }]) {
    const p = pickReleaseAssets(r);
    assert.equal(p.available, false);
    assert.equal(p.mac, null);
    assert.equal(p.windows, null);
    assert.equal(p.appimage, null);
    assert.ok(p.pageUrl.startsWith(RELEASES_URL));
  }
  const partial = pickReleaseAssets({ tag_name: "v0.1.1", assets: [asset("Latchworks_0.1.1_amd64.deb")] });
  assert.equal(partial.available, true);
  assert.equal(partial.windows, null);
  assert.equal(partial.deb.name, "Latchworks_0.1.1_amd64.deb");
});

test("primaryDownload: the hero button links straight to the right installer, else to the download page", () => {
  const p = pickReleaseAssets(RELEASE);
  const mac = primaryDownload(detectPlatform("Macintosh; Intel Mac OS X 10_15_7"), p);
  assert.equal(mac.label, "Download for macOS");
  assert.equal(mac.href, p.mac.url);
  assert.equal(mac.direct, true);
  assert.equal(mac.meta, "v0.1.0 · .dmg · 150 MB");
  assert.equal(primaryDownload(detectPlatform("Windows NT 10.0; Win64; x64"), p).href, p.windows.url);
  assert.equal(primaryDownload(detectPlatform("X11; Linux x86_64"), p).href, p.appimage.url);

  const unknown = primaryDownload(detectPlatform("iPhone"), p);
  assert.equal(unknown.href, "./download");
  assert.equal(unknown.label, "Download Latchworks");

  const none = primaryDownload(detectPlatform("Windows NT 10.0"), pickReleaseAssets(null));
  assert.equal(none.href, "./download");
  assert.equal(none.direct, false);
  assert.equal(none.label, "Download for Windows");
  assert.match(none.meta, /Pre-release/);
  assert.match(ACTIONS_URL, /actions\/workflows\/build\.yml$/);
});

test("formatBytes", () => {
  assert.equal(formatBytes(0), "");
  assert.equal(formatBytes(5.5 * 1024 * 1024), "5.5 MB");
  assert.equal(formatBytes(2.25 * 1024 * 1024 * 1024), "2.3 GB");
});

test("serve.mjs: serves the pages and assets, refuses to leave website/", async () => {
  assert.equal(resolvePath("/../package.json"), null, "dot-dot cannot leave website/");
  assert.equal(resolvePath("/%2e%2e/%2e%2e/etc/passwd"), null, "encoded dot-dot cannot leave website/");
  assert.equal(resolvePath("/"), join(SITE, "index.html"));

  const server = createSiteServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const expect: Record<string, string> = {
      "/": "text/html",
      "/download.html": "text/html",
      "/download": "text/html",
      "/styles.css": "text/css",
      "/releases.js": "text/javascript",
      "/assets/editor-dark.png": "image/png",
      "/assets/icon.svg": "image/svg+xml",
    };
    for (const [path, type] of Object.entries(expect)) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get("content-type")?.startsWith(type), `${path} is ${type}`);
      await res.arrayBuffer();
    }
    const missing = await fetch(`http://127.0.0.1:${port}/nope.html`);
    assert.equal(missing.status, 404);
    await missing.text();
    const escape = await fetch(`http://127.0.0.1:${port}/..%2fpackage.json`);
    assert.equal(escape.status, 404);
    await escape.text();
  } finally {
    await new Promise((r) => server.close(r));
  }
});
