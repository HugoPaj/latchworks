// On-demand add-ons (core/addons.ts, core/addons-node.ts): the catalog's pins, why an add-on
// cannot be installed (unpublished, a placeholder hash, a hash or size that does not match),
// the safe unpacking (no entry or link outside the folder), the atomic install and removal,
// how openEMS and Xyce are found through an installed add-on, and the CLI's `addons` command.
// No network: downloads go through a stand-in fetch.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ADDON_CATALOG, ADDONS, addonSource, checkAddonArchive, isPinnedSha256, safeEntryPath, safeLinkTarget, type AddonCatalog } from "../core/addons.ts";
import { addonLaunch, installAddon, listAddons, packTarGz, removeAddon, untarSafe } from "../core/addons-node.ts";
import { emToolLaunch } from "../core/physical-tools.ts";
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

test("the catalog: openEMS and Xyce, each with a licence, capabilities and one archive per platform, pinned or plainly unpublished", () => {
  assert.deepEqual(ADDONS.map((a) => a.id), ["openems", "xyce"]);
  for (const a of ADDONS) {
    assert.ok(a.name && a.description.length > 40 && a.version && a.license && a.homepage.startsWith("https://"));
    assert.ok(a.capabilities.length > 0);
    assert.match(a.env, /^LATCHWORKS_[A-Z]+$/);
    for (const [platform, arc] of Object.entries(a.archives)) {
      assert.match(arc!.file, new RegExp(`^${a.id}-${platform}\\.tar\\.gz$`));
      assert.ok(arc!.sha256 === null || isPinnedSha256(arc!.sha256), `${a.id} ${platform}: a pin is 64 hex digits or null`);
      assert.ok(arc!.sha256 === null || (typeof arc!.size === "number" && arc!.size > 0), "a pinned archive has its size");
    }
  }
  assert.ok(ADDONS.find((a) => a.id === "openems")!.archives["win32-x64"], "openEMS is offered on Windows too");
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
    const st = listAddons({ root, platform: "linux-x64" });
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
    assert.deepEqual(j.addons.map((a: { id: string }) => a.id), ["openems", "xyce"]);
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
