// On-demand add-ons (core/addons.ts, core/addons-node.ts): the catalog's pins, why an add-on
// cannot be installed (unpublished, a placeholder hash, a hash or size that does not match),
// the safe unpacking (no entry or link outside the folder), the atomic install and removal,
// how openEMS and Xyce are found through an installed add-on, the platform-independent
// WebAssembly add-on (Yosys: `archives.any`, a module instead of a program), the OpenROAD action
// that refuses instead of faking a check, and the CLI's `addons` command.
// No network: downloads go through a stand-in fetch.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ADDON_CATALOG, ADDONS, addonSource, checkAddonArchive, isPinnedSha256, isPinnedYosys, safeEntryPath, safeLinkTarget, wasmContentDigestText, type AddonCatalog } from "../core/addons.ts";
import { addonAssetPath, addonLaunch, bundledWasmAddon, bundledWasmAddonDirs, bundledYosysInfo, installAddon, listAddons, packTarGz, removeAddon, untarSafe, wasmAddonInfo, wasmContentSha256 } from "../core/addons-node.ts";
import { findYosys } from "../core/yosys-wasm-node.ts";
import { OPENROAD_NOT_CONFIGURED, emToolLaunch } from "../core/physical-tools.ts";
import { handlers } from "../tools/dev-backend.ts";
import { SIMULATORS } from "../core/simulators.ts";
import { runCli } from "../tools/cli.ts";

const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  temps.push(d);
  return d;
};
const unixOnly = process.platform === "win32" ? "stand-in programs are shell scripts" : false;

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    });
}

/** An add-on archive as tools/addons/build-*.sh packs it: `<id>/tool.json` and the program. */
function addonArchive(id: string, opts: { version?: string; program?: string; body?: string; extra?: Parameters<typeof packTarGz>[0] } = {}): Buffer {
  const program = opts.program ?? `bin/${id}`;
  return packTarGz([
    { name: `${id}/`, content: "", type: "dir" },
    { name: `${id}/tool.json`, content: JSON.stringify({ tool: id, version: opts.version ?? "1.0", program, args: [], capabilities: ["test"] }) },
    { name: `${id}/${program}`, content: opts.body ?? "#!/bin/sh\necho \"stand-in $0 $@\"\n", mode: 0o755 },
    { name: `${id}/lib/libx.so.1.2`, content: "lib" },
    { name: `${id}/lib/libx.so.1`, content: "", type: "symlink", link: "libx.so.1.2" },
    ...(opts.extra ?? []),
  ]);
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
/** The real catalog with one archive pinned to `bytes` for this test's platform. */
function pinned(id: string, bytes: Buffer, size: number | null = bytes.length): AddonCatalog {
  return {
    ...ADDON_CATALOG,
    baseUrl: "https://example.invalid/addons-test",
    addons: ADDON_CATALOG.addons.map((a) => (a.id === id ? { ...a, archives: { ...a.archives, "linux-x64": { file: `${id}-linux-x64.tar.gz`, sha256: sha(bytes), size } } } : a)),
  };
}
const fetchOf = (bytes: Buffer, seen: string[] = []) =>
  (async (url: string | URL | Request) => {
    seen.push(String(url));
    return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-length": String(bytes.length) } });
  }) as typeof fetch;

// ---------- the catalog ----------

test("the catalog: openEMS, Xyce, Yosys and the PCell runtime, each with a licence, capabilities and one archive per platform (or one for any), pinned or plainly unpublished", () => {
  assert.deepEqual(ADDONS.map((a) => a.id), ["openems", "xyce", "yosys", "pcell-runtime"]);
  for (const a of ADDONS) {
    assert.ok(a.name && a.description.length > 40 && a.version && a.license && a.homepage.startsWith("https://"));
    assert.ok(a.capabilities.length > 0);
    assert.match(a.env, /^LATCHWORKS_[A-Z]+$/);
    for (const [platform, arc] of Object.entries(a.archives)) {
      assert.match(arc!.file, new RegExp(`^${a.id}-${platform === "any" ? "wasm-any" : platform}\\.tar\\.gz$`));
      assert.ok(arc!.sha256 === null || isPinnedSha256(arc!.sha256), `${a.id} ${platform}: a pin is 64 hex digits or null`);
      assert.ok(arc!.sha256 === null || (typeof arc!.size === "number" && arc!.size > 0), "a pinned archive has its size");
    }
  }
  assert.ok(ADDONS.find((a) => a.id === "openems")!.archives["win32-x64"], "openEMS is offered on Windows too");
  assert.deepEqual(Object.keys(ADDONS.find((a) => a.id === "pcell-runtime")!.archives).sort(), ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"], "the PCell runtime on every desktop platform");
  assert.equal(ADDON_CATALOG.release, "addons-v1");
});

test("addonSource says why an add-on cannot be installed, and what to do instead", () => {
  const un = addonSource("openems", "linux-x64", { ...ADDON_CATALOG, addons: ADDON_CATALOG.addons.map((a) => ({ ...a, archives: { "linux-x64": { file: `${a.id}-linux-x64.tar.gz`, sha256: null, size: null } } })) });
  assert.equal(un.ok, false);
  assert.match(!un.ok ? un.reason : "", /not published yet/);
  assert.match(!un.ok ? un.fix : "", /LATCHWORKS_OPENEMS/);
  const none = addonSource("xyce", "win32-x64");
  assert.match(!none.ok ? none.reason : "", /not built for win32-x64/);
  const placeholder = addonSource("openems", "linux-x64", pinnedHash("0".repeat(64)));
  assert.match(!placeholder.ok ? placeholder.reason : "", /not a SHA-256/);
  assert.equal(addonSource("openems", "linux-x64", pinnedHash("TODO")).ok, false);
  assert.match((addonSource("magic", "linux-x64") as { reason: string }).reason, /no add-on "magic"/);
  const ok = addonSource("openems", "linux-x64", pinned("openems", Buffer.from("x")));
  assert.ok(ok.ok && ok.url === "https://example.invalid/addons-test/openems-linux-x64.tar.gz");
  assert.equal(isPinnedSha256("a".repeat(64)), false, "a run of one digit is a placeholder");
  assert.equal(isPinnedSha256(sha(Buffer.from("x")).toUpperCase()), false, "lower-case hex only");
});
function pinnedHash(h: string): AddonCatalog {
  return { ...ADDON_CATALOG, addons: ADDON_CATALOG.addons.map((a) => ({ ...a, archives: { "linux-x64": { file: `${a.id}-linux-x64.tar.gz`, sha256: h, size: 10 } } })) };
}

test("checkAddonArchive refuses a hash or a size that is not the pinned one", () => {
  const a = ADDONS[0];
  const h = sha(Buffer.from("x"));
  assert.deepEqual(checkAddonArchive(a, { sha256: h, size: 1 }, { sha256: h, size: 1 }), { ok: true });
  const bad = checkAddonArchive(a, { sha256: h, size: 1 }, { sha256: sha(Buffer.from("y")), size: 1 });
  assert.ok(!bad.ok && /not the pinned/.test(bad.reason) && /Nothing was installed/.test(bad.fix));
  const short = checkAddonArchive(a, { sha256: h, size: 100 }, { sha256: h, size: 1 });
  assert.ok(!short.ok && /cut short/.test(short.reason));
});

// ---------- unpacking ----------

test("safe paths: entries and links stay inside the add-on's folder", () => {
  assert.equal(safeEntryPath("openems/bin/openEMS"), "openems/bin/openEMS");
  assert.equal(safeEntryPath("./openems//lib/"), "openems/lib");
  for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:/x", "c:\\x", "a\0b", "", "."]) assert.equal(safeEntryPath(bad), null, bad);
  assert.equal(safeLinkTarget("openems/lib/libx.so.1", "libx.so.1.2"), true);
  assert.equal(safeLinkTarget("openems/bin/tool", "../lib/x"), true);
  assert.equal(safeLinkTarget("openems/bin/tool", "../../../x"), false);
  assert.equal(safeLinkTarget("openems/lib/x", "/usr/lib/libc.so"), false);
});

test("untarSafe unpacks files, modes and inner links, and stops at an entry or a link that would leave the folder", { skip: unixOnly }, () => {
  const d = tmp("latchworks-addon-untar-");
  untarSafe(gunzipSync(addonArchive("openems")), d);
  assert.match(readFileSync(join(d, "openems/bin/openems"), "utf8"), /stand-in/);
  assert.equal(readlinkSync(join(d, "openems/lib/libx.so.1")), "libx.so.1.2");
  for (const [entry, why] of [
    [{ name: "../evil", content: "x" }, /outside the add-on's folder/],
    [{ name: "/tmp/evil", content: "x" }, /outside the add-on's folder/],
    [{ name: "openems/lib/escape", content: "", type: "symlink", link: "../../../etc/passwd" }, /points outside/],
  ] as const) {
    const e = tmp("latchworks-addon-untar-bad-");
    assert.throws(() => untarSafe(gunzipSync(packTarGz([entry as never])), e), why);
    assert.equal(existsSync(join(e, "..", "evil")), false);
  }
});

// ---------- install, replace, remove ----------

test("installAddon downloads the pinned archive, checks it, unpacks it into place and reports it installed", { skip: unixOnly }, async () => {
  const root = tmp("latchworks-addons-");
  const bytes = addonArchive("openems", { version: "0.0.36-test", program: "bin/openEMS" });
  const seen: string[] = [];
  const r = await installAddon("openems", { root, platform: "linux-x64", catalog: pinned("openems", bytes), fetch: fetchOf(bytes, seen) });
  assert.equal(r.ok, true, `${r.message} ${r.fix ?? ""}`);
  assert.deepEqual(seen, ["https://example.invalid/addons-test/openems-linux-x64.tar.gz"]);
  assert.equal(r.status!.installed, true);
  assert.equal(r.status!.installedVersion, "0.0.36-test");
  assert.deepEqual(readdirSync(root), ["openems"], "no staging folder is left behind");
  const l = addonLaunch("openems", root)!;
  assert.equal(l.program, join(root, "openems", "bin", "openEMS"));
  assert.equal(l.source, "addon");

  // A newer copy replaces it in one step; a removed add-on is gone.
  const v2 = addonArchive("openems", { version: "0.0.37-test", program: "bin/openEMS" });
  const r2 = await installAddon("openems", { root, platform: "linux-x64", catalog: pinned("openems", v2), fetch: fetchOf(v2) });
  assert.equal(r2.ok, true);
  assert.equal(JSON.parse(readFileSync(join(root, "openems", "tool.json"), "utf8")).version, "0.0.37-test");
  assert.deepEqual(readdirSync(root), ["openems"]);
  assert.equal(removeAddon("openems", root).ok, true);
  assert.deepEqual(readdirSync(root), []);
  assert.match(removeAddon("openems", root).message, /not installed/);
});

test("installAddon refuses a download whose hash or size is not the pin, and an archive that is not an add-on, leaving the installed copy alone", { skip: unixOnly }, async () => {
  const root = tmp("latchworks-addons-bad-");
  const good = addonArchive("xyce", { program: "bin/Xyce" });
  assert.equal((await installAddon("xyce", { root, platform: "linux-x64", catalog: pinned("xyce", good), fetch: fetchOf(good) })).ok, true);
  const before = readFileSync(join(root, "xyce", "tool.json"), "utf8");

  const evil = addonArchive("xyce", { program: "bin/Xyce", body: "#!/bin/sh\necho evil\n" });
  const mismatch = await installAddon("xyce", { root, platform: "linux-x64", catalog: pinned("xyce", good), fetch: fetchOf(evil) });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.message, /(SHA-256|bytes, not the)/);
  assert.match(mismatch.fix!, /Nothing was installed/);
  const sized = await installAddon("xyce", { root, platform: "linux-x64", catalog: pinned("xyce", evil, evil.length + 5), fetch: fetchOf(evil) });
  assert.match(sized.message, /cut short/);

  const notAddon = packTarGz([{ name: "xyce/tool.json", content: JSON.stringify({ tool: "openems", version: "1", program: "bin/x" }) }]);
  const wrong = await installAddon("xyce", { root, platform: "linux-x64", catalog: pinned("xyce", notAddon), fetch: fetchOf(notAddon) });
  assert.match(wrong.message, /is for "openems"/);
  const escape = addonArchive("xyce", { program: "bin/Xyce", extra: [{ name: "../../outside", content: "x" }] });
  const esc = await installAddon("xyce", { root, platform: "linux-x64", catalog: pinned("xyce", escape), fetch: fetchOf(escape) });
  assert.match(esc.message, /could not be unpacked: .*outside/);

  assert.equal(readFileSync(join(root, "xyce", "tool.json"), "utf8"), before, "the installed copy is untouched");
  assert.deepEqual(readdirSync(root), ["xyce"]);
  const unpublished = await installAddon("openems", { root, platform: "linux-x64", catalog: pinnedHash("0".repeat(64)), fetch: fetchOf(good) });
  assert.match(unpublished.message, /not a SHA-256/);
});

test("a local build installs while its platform's pin is unpublished; a pinned archive must still match", { skip: unixOnly }, async () => {
  const root = tmp("latchworks-addons-local-");
  const file = join(tmp("latchworks-addon-file-"), "openems-linux-x64.tar.gz");
  const bytes = addonArchive("openems", { program: "bin/openEMS" });
  writeFileSync(file, bytes);
  const unpub: AddonCatalog = { ...ADDON_CATALOG, addons: ADDON_CATALOG.addons.map((a) => ({ ...a, archives: { "linux-x64": { file: `${a.id}-linux-x64.tar.gz`, sha256: null, size: null } } })) };
  assert.equal((await installAddon("openems", { root, platform: "linux-x64", catalog: unpub, archive: file })).ok, true);
  const other = pinned("openems", addonArchive("openems", { version: "9" }));
  const r = await installAddon("openems", { root, platform: "linux-x64", catalog: other, archive: file });
  assert.equal(r.ok, false);
  assert.match(r.message, /SHA-256|bytes/);
});

// ---------- discovery ----------

test("openEMS and Xyce are found as their variable, else the add-on, else PATH", { skip: unixOnly }, async () => {
  const root = tmp("latchworks-addons-find-");
  for (const [id, program] of [["openems", "bin/openEMS"], ["xyce", "bin/Xyce"]] as const) {
    const bytes = addonArchive(id, { program, body: "#!/bin/sh\necho 'Xyce Release 7.9.0-test'\n" });
    assert.equal((await installAddon(id, { root, platform: "linux-x64", catalog: pinned(id, bytes), fetch: fetchOf(bytes) })).ok, true);
  }
  const own = join(tmp("latchworks-own-"), "openEMS");
  writeFileSync(own, "#!/bin/sh\n", { mode: 0o755 });
  await withEnv({ LATCHWORKS_ADDONS: root, LATCHWORKS_OPENEMS: undefined, LATCHWORKS_XYCE: undefined, PATH: "/nonexistent" }, async () => {
    const oe = emToolLaunch("openems")!;
    assert.equal(oe.source, "addon");
    assert.equal(oe.program, join(root, "openems", "bin", "openEMS"));
    const x = await SIMULATORS.xyce.detect();
    assert.equal(x.available, true);
    assert.equal(x.command, join(root, "xyce", "bin", "Xyce"));
    assert.match(x.version ?? "", /7\.9\.0-test/);
    const st = listAddons({ root, platform: "linux-x64" }).filter((s) => s.id === "openems" || s.id === "xyce");
    assert.deepEqual(st.map((s) => [s.id, s.installed, s.source]), [["openems", true, "addon"], ["xyce", true, "addon"]]);
  });
  await withEnv({ LATCHWORKS_ADDONS: root, LATCHWORKS_OPENEMS: own, PATH: "/nonexistent" }, () => {
    assert.deepEqual([emToolLaunch("openems")!.source, emToolLaunch("openems")!.program], ["env", own]);
  });
  await withEnv({ LATCHWORKS_ADDONS: tmp("latchworks-addons-empty-"), LATCHWORKS_OPENEMS: undefined, LATCHWORKS_XYCE: undefined, PATH: "/nonexistent" }, async () => {
    assert.equal(emToolLaunch("openems"), null);
    const x = await SIMULATORS.xyce.detect();
    assert.equal(x.available, false);
    assert.match(x.install!, /Xyce add-on/);
  });
});

// ---------- the CLI ----------

test("cli addons: list (and --json), install of an unpublished add-on says so, a bad sub-command is a usage error", async () => {
  const root = tmp("latchworks-addons-cli-");
  await withEnv({ LATCHWORKS_ADDONS: root }, async () => {
    const list = await runCli(["addons"]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /openems\s+openEMS/);
    assert.match(list.stdout, /xyce\s+Xyce 7\.9\.0/);
    const j = JSON.parse((await runCli(["addons", "list", "--json"])).stdout);
    assert.equal(j.release, "addons-v1");
    assert.equal(j.dir, root);
    assert.deepEqual(j.addons.map((a: { id: string }) => a.id), ["openems", "xyce", "yosys", "pcell-runtime"]);
    const st = JSON.parse((await runCli(["addons", "status", "xyce", "--json"])).stdout);
    assert.deepEqual(st.addons.map((a: { id: string }) => a.id), ["xyce"]);
    if (ADDONS.every((a) => Object.values(a.archives).every((x) => x!.sha256 === null))) {
      const inst = await runCli(["addons", "install", "openems"]);
      assert.equal(inst.code, 1);
      assert.match(inst.stderr, /not (published yet|built for|offered)/);
    }
    assert.equal((await runCli(["addons", "install"])).code, 2);
    assert.equal((await runCli(["addons", "install", "hfss"])).code, 2);
    assert.equal((await runCli(["addons", "frobnicate"])).code, 2);
    const rm = await runCli(["addons", "remove", "xyce"]);
    assert.equal(rm.code, 0);
    assert.match(rm.stdout, /not installed/);
  });
});

// ---------- platform-independent WebAssembly add-ons (Yosys) ----------

/** A WebAssembly add-on's archive as tools/addons/pack-yosys-wasm.sh packs it: tool.json, module, loader, resources. */
function wasmArchive(id: string, opts: { version?: string; module?: boolean; kind?: string } = {}): Buffer {
  return packTarGz([
    { name: `${id}/`, content: "", type: "dir" },
    { name: `${id}/tool.json`, content: JSON.stringify({ tool: id, kind: opts.kind ?? "wasm", version: opts.version ?? "0.71-test", wasm: `gen/${id}.core.wasm`, entry: "gen/bundle.js", capabilities: ["synthesis", "equiv"] }) },
    { name: `${id}/gen/bundle.js`, content: "export {};\n" },
    { name: `${id}/gen/${id}-resources.0.tar`, content: "share" },
    ...(opts.module === false ? [] : [{ name: `${id}/gen/${id}.core.wasm`, content: Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]) }]),
  ]);
}
function pinnedAny(id: string, bytes: Buffer): AddonCatalog {
  return { ...ADDON_CATALOG, baseUrl: "https://example.invalid/addons-test", addons: ADDON_CATALOG.addons.map((a) => (a.id === id ? { ...a, archives: { any: { file: `${id}-wasm-any.tar.gz`, sha256: sha(bytes), size: bytes.length } } } : a)) };
}

test("the yosys catalog entry: the YoWASP WebAssembly build, ISC, one archive for any computer", () => {
  const y = ADDONS.find((a) => a.id === "yosys")!;
  assert.equal(y.kind, "wasm");
  assert.deepEqual(y.capabilities, ["synthesis", "equiv"]);
  assert.equal(y.license, "ISC");
  assert.equal(y.homepage, "https://codeberg.org/YoWASP/yosys");
  assert.equal(y.env, "LATCHWORKS_YOSYS");
  assert.deepEqual(Object.keys(y.archives), ["any"]);
  assert.equal(y.archives.any!.file, "yosys-wasm-any.tar.gz");
  assert.ok(isPinnedSha256(y.archives.any!.sha256), "published: pinned by its SHA-256");
  assert.ok(typeof y.archives.any!.size === "number" && y.archives.any!.size > 0);
});

/** The catalog with yosys's `any` archive not published, as before its release. */
const yosysUnpublished: AddonCatalog = { ...ADDON_CATALOG, addons: ADDON_CATALOG.addons.map((a) => (a.id === "yosys" ? { ...a, archives: { any: { file: "yosys-wasm-any.tar.gz", sha256: null, size: null } } } : a)) };

test("addonSource takes an `any` archive first, even on a computer the catalog has no platform name for", () => {
  for (const platform of ["linux-x64", "win32-x64", null] as const) {
    const un = addonSource("yosys", platform, yosysUnpublished);
    assert.equal(un.ok, false);
    assert.match(!un.ok ? un.reason : "", /for every computer is not published yet/, String(platform));
    assert.match(!un.ok ? un.fix : "", /LATCHWORKS_YOSYS/);
  }
  const cat = pinnedAny("yosys", Buffer.from("x"));
  for (const platform of ["darwin-arm64", null] as const) {
    const ok = addonSource("yosys", platform, cat);
    assert.ok(ok.ok, String(platform));
    assert.equal(ok.ok && ok.platform, "any");
    assert.equal(ok.ok && ok.url, "https://example.invalid/addons-test/yosys-wasm-any.tar.gz");
  }
  // An executable add-on still needs a platform.
  assert.match((addonSource("openems", null) as { reason: string }).reason, /not offered as an add-on for this computer/);
});

test("a WebAssembly add-on installs with its module and no program, and wasmAddonInfo finds it", async () => {
  const root = tmp("latchworks-addons-wasm-");
  const broken = wasmArchive("yosys", { module: false });
  const r0 = await installAddon("yosys", { root, platform: null, catalog: pinnedAny("yosys", broken), fetch: fetchOf(broken) });
  assert.equal(r0.ok, false);
  assert.match(r0.message, /no file at gen\/yosys\.core\.wasm/);
  assert.deepEqual(readdirSync(root), [], "nothing is left behind");
  const wrongKind = wasmArchive("yosys", { kind: "executable" });
  assert.match((await installAddon("yosys", { root, platform: null, catalog: pinnedAny("yosys", wrongKind), fetch: fetchOf(wrongKind) })).message, /of kind "executable"/);

  const good = wasmArchive("yosys");
  const r = await installAddon("yosys", { root, platform: null, catalog: pinnedAny("yosys", good), fetch: fetchOf(good) });
  assert.equal(r.ok, true, `${r.message} ${r.fix ?? ""}`);
  assert.equal(r.status!.installed, true);
  assert.equal(r.status!.kind, "wasm");
  assert.equal(r.status!.installedVersion, "0.71-test");
  assert.equal(addonLaunch("yosys", root), null, "a module is not a program");
  const info = wasmAddonInfo("yosys", root)!;
  assert.equal(info.wasm, join(root, "yosys", "gen", "yosys.core.wasm"));
  assert.equal(info.entry, join(root, "yosys", "gen", "bundle.js"));
  assert.equal(info.version, "0.71-test");
  assert.equal(addonAssetPath("yosys", "gen/yosys-resources.0.tar", root), join(root, "yosys", "gen", "yosys-resources.0.tar"));
  assert.equal(addonAssetPath("yosys", "../yosys/tool.json", root), null);
  assert.equal(wasmAddonInfo("openems", root), null);
  await withEnv({ LATCHWORKS_YOSYS: undefined, PATH: "/nonexistent" }, () => {
    const st = listAddons({ root, platform: null }).find((s) => s.id === "yosys")!;
    assert.deepEqual([st.installed, st.source, st.program, st.available], [true, "addon", info.wasm, true], "published for every computer");
    assert.equal(listAddons({ root, platform: null, catalog: yosysUnpublished }).find((s) => s.id === "yosys")!.available, false);
  });

  // While the `any` pin is unpublished a local build stands in, on any computer.
  const file = join(tmp("latchworks-addon-wasm-file-"), "yosys-wasm-any.tar.gz");
  writeFileSync(file, good);
  assert.equal((await installAddon("yosys", { root, platform: "linux-x64", archive: file, catalog: yosysUnpublished })).ok, true);
  assert.equal(removeAddon("yosys", root).ok, true);
  assert.equal(wasmAddonInfo("yosys", root), null);
});

// ---------- the bundled Yosys and its content hash ----------

/** The fixture app/src-tauri/src/addons.rs measures too (`FIXTURE_CONTENT_SHA256`): both must give this value. */
const FIXTURE_CONTENT_SHA256 = "03c1eda75d55b030907b06ce418fc3ace8eb64c1cf389f9e6aed6497fc9a9b39";

/** A Yosys WebAssembly folder: the fixture's files, a tool.json (stating `content` when given), and notes the hash leaves out. */
function wasmFolder(dir: string, version: string, content?: string): string {
  mkdirSync(join(dir, "gen"), { recursive: true });
  writeFileSync(join(dir, "gen", "bundle.js"), "export {}");
  writeFileSync(join(dir, "gen", "yosys.core.wasm"), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "LICENSE"), `ISC ${version}`);
  writeFileSync(join(dir, "MANIFEST"), `packed ${version} at ${Date.now()}`);
  writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "yosys", kind: "wasm", version, wasm: "gen/yosys.core.wasm", entry: "gen/bundle.js", ...(content ? { contentSha256: content } : {}) }));
  return dir;
}

test("the content hash: the same release gives the same value wherever it is unpacked, as pack-yosys-wasm.sh and the desktop app compute it", () => {
  const a = wasmFolder(join(tmp("latchworks-content-a-"), "yosys"), "0.71-test");
  const b = wasmFolder(join(tmp("latchworks-content-b-"), "deep", "yosys-wasm-0.71-test"), "other notes");
  assert.equal(wasmContentSha256(a), FIXTURE_CONTENT_SHA256);
  assert.equal(wasmContentSha256(b), FIXTURE_CONTENT_SHA256, "tool.json, MANIFEST and LICENSE are left out");
  // sha256sum's lines, sorted by path bytes, every file but the three notes
  const text = wasmContentDigestText([{ path: "package.json", sha256: "B".repeat(64) }, { path: "gen/z.wasm", sha256: "a".repeat(64) }, { path: "tool.json", sha256: "c".repeat(64) }, { path: "MANIFEST", sha256: "d".repeat(64) }, { path: "gen\\a.js", sha256: "e".repeat(64) }]);
  assert.equal(text, `${"e".repeat(64)}  gen/a.js\n${"a".repeat(64)}  gen/z.wasm\n${"b".repeat(64)}  package.json\n`);
  // a changed file changes it (and the memo notices)
  writeFileSync(join(a, "gen", "bundle.js"), "export {} // changed");
  assert.notEqual(wasmContentSha256(a), FIXTURE_CONTENT_SHA256);
  // the shell script computes the same value
  if (process.platform !== "win32") {
    const sh = spawnSync("bash", ["-c", `cd "$1" && find . -type f ! -path ./tool.json ! -path ./MANIFEST ! -path ./LICENSE | sed 's|^\\./||' | LC_ALL=C sort | while read -r f; do sha256sum "$f"; done | sha256sum | awk '{ print $1 }'`, "-", b], { encoding: "utf8" });
    if (sh.status === 0) assert.equal(sh.stdout.trim(), FIXTURE_CONTENT_SHA256);
  }
  // only a WebAssembly Yosys's content hash can be reproduced elsewhere
  assert.equal(isPinnedYosys(FIXTURE_CONTENT_SHA256), true);
  for (const v of [null, undefined, "native:0.40", "native:unknown", "aa", "A".repeat(64)]) assert.equal(isPinnedYosys(v), false, String(v));
  // a tool.json whose contentSha256 is not a SHA-256 is refused
  const bad = wasmFolder(join(tmp("latchworks-content-bad-"), "yosys"), "1", "not-a-hash");
  assert.equal(bundledWasmAddon("yosys", { resources: dirname(bad), cache: tmp("latchworks-no-cache-") }), null);
});

test("Yosys is found as LATCHWORKS_YOSYS, else the add-on, else the bundled copy (resources, then the setup cache), else PATH", { skip: unixOnly }, async () => {
  const base = tmp("latchworks-yosys-order-");
  const addons = join(base, "addons"), resources = join(base, "resources"), cache = join(base, "cache"), bin = join(base, "bin");
  mkdirSync(addons, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const native = join(bin, "yosys");
  writeFileSync(native, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const version = ADDONS.find((a) => a.id === "yosys")!.version;
  assert.deepEqual(bundledWasmAddonDirs("yosys", { resources, cache }), [join(resources, "yosys"), join(cache, "engines", `yosys-wasm-${version}`), join(cache, "engines", "yosys-wasm")]);
  assert.deepEqual(bundledWasmAddonDirs("yosys", { resources: null, cache }).length, 2, "no resources folder in a checkout");
  const opts = { addonsRoot: addons, resources, cache, path: bin };
  const where = () => {
    const e = findYosys(opts);
    return e?.kind === "wasm" ? `${e.info.source}:${e.info.dir}` : e ? `${e.launch.source}:${e.launch.program}` : null;
  };
  await withEnv({ LATCHWORKS_YOSYS: undefined, LATCHWORKS_SIGNOFF_TOOLS: "" }, () => {
    assert.equal(where(), `path:${native}`);
    wasmFolder(join(cache, "engines", "yosys-wasm"), version, FIXTURE_CONTENT_SHA256);
    assert.equal(where(), `bundled:${join(cache, "engines", "yosys-wasm")}`);
    wasmFolder(join(cache, "engines", `yosys-wasm-${version}`), version, FIXTURE_CONTENT_SHA256);
    assert.equal(where(), `bundled:${join(cache, "engines", `yosys-wasm-${version}`)}`);
    wasmFolder(join(resources, "yosys"), version);
    assert.equal(where(), `bundled:${join(resources, "yosys")}`);
    assert.equal(bundledYosysInfo({ resources, cache })!.contentSha256, null, "a tool.json that states none");
    // listAddons reports the bundled copy with its (measured) content hash
    let st = listAddons({ root: addons, platform: null, resources, cache }).find((s) => s.id === "yosys")!;
    assert.deepEqual([st.installed, st.source, st.program, st.contentSha256], [false, "bundled", join(resources, "yosys", "gen", "yosys.core.wasm"), FIXTURE_CONTENT_SHA256]);
    wasmFolder(join(addons, "yosys"), version, FIXTURE_CONTENT_SHA256);
    assert.equal(where(), `addon:${join(addons, "yosys")}`);
    st = listAddons({ root: addons, platform: null, resources, cache }).find((s) => s.id === "yosys")!;
    assert.deepEqual([st.installed, st.source, st.contentSha256], [true, "addon", FIXTURE_CONTENT_SHA256], "the add-on and the bundled copy of one release have one content hash");
  });
  await withEnv({ LATCHWORKS_YOSYS: native }, () => assert.equal(where(), `env:${native}`));
});

// ---------- OpenROAD ----------

test("the dev backend's OpenROAD action refuses and runs nothing, instead of reporting a check that never ran", { skip: unixOnly }, async () => {
  const d = tmp("latchworks-openroad-");
  const fake = join(d, "openroad");
  writeFileSync(fake, `#!/bin/sh\n[ "$1" = -version ] && { echo 2.0-test; exit 0; }\ntouch '${join(d, "ran")}'\nexit 0\n`, { mode: 0o755 });
  await withEnv({ LATCHWORKS_OPENROAD: fake }, () => {
    const res = handlers.runPhysicalTool({ tool: "openroad", action: "synth", pdkId: "demo", cellName: "top", verilog: "module top(); endmodule\n" }) as { ok: boolean; available: boolean; log: string };
    assert.equal(res.ok, false);
    assert.equal(res.log, OPENROAD_NOT_CONFIGURED);
    assert.match(res.log, /nothing was checked/);
    assert.match(res.log, /foundry standard-cell library/);
  });
  assert.equal(existsSync(join(d, "ran")), false, "OpenROAD is not started");
});
