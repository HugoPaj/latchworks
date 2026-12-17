// Plug-ins and marketplaces (core/plugins.ts, core/plugins-installed.ts, core/plugins-node.ts,
// core/plugin-check-node.ts; docs/plugins.md): the manifest and marketplace formats and their
// checks, whether a plug-in fits this Latchworks, and a third party's test PDK installed from its
// own marketplace, a local git repository, end to end: the PDK, its symbols, a tool, a skill and a
// script in use; a tampered pin refused with nothing changed; an update; a plug-in that no longer
// fits turned off with what to do; removal; an archive source and a platform archive through a
// stand-in fetch; the missing-PDK message; the CLI and the MCP tool. No network.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addonLaunch, packTarGz } from "../core/addons-node.ts";
import { deviceSymbol } from "../core/model/pdk-symbol.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { checkPlugin, pluginTreeSha256 } from "../core/plugin-check-node.ts";
import { installedPlugins, pluginScripts, pluginSkills, readPluginScript } from "../core/plugins-installed.ts";
import { addMarketplace, bundledPlugins, installedPluginRows, installPlugin, marketplaceConfigs, missingPdk, pluginsReport, removeMarketplace, removePlugin, updatePlugins } from "../core/plugins-node.ts";
import { isNewerVersion, LATER_KINDS, manifestFindings, marketplaceFindings, missingPdkMessage, PLUGIN_API_VERSION, pluginFit, pluginTreeDigestText, readManifest } from "../core/plugins.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";

const root = mkdtempSync(join(tmpdir(), "latchworks-plugins-"));
const saved = { plugins: process.env.LATCHWORKS_PLUGINS, cache: process.env.LATCHWORKS_CACHE, app: process.env.LATCHWORKS_APP_VERSION };
process.env.LATCHWORKS_PLUGINS = join(root, "installed");
process.env.LATCHWORKS_CACHE = join(root, "cache");
process.env.LATCHWORKS_APP_VERSION = "0.3.24";
// No marketplace to start with: the official one would be fetched from GitHub.
mkdirSync(process.env.LATCHWORKS_PLUGINS, { recursive: true });
writeFileSync(join(process.env.LATCHWORKS_PLUGINS, "marketplaces.json"), JSON.stringify({ marketplaces: [] }));
after(() => {
  for (const [k, v] of [["LATCHWORKS_PLUGINS", saved.plugins], ["LATCHWORKS_CACHE", saved.cache], ["LATCHWORKS_APP_VERSION", saved.app]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});
const plugins = () => process.env.LATCHWORKS_PLUGINS!;
const hasGit = spawnSync("git", ["--version"]).status === 0;
const unixOnly = process.platform === "win32" ? "stand-in programs are shell scripts" : false;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const manifest = (over: Record<string, unknown> = {}) => ({
  format: "latchworks.plugin/0",
  id: "testpdk",
  name: "Test PDK",
  version: "1.0.0",
  publisher: "Example Foundry",
  license: "Apache-2.0",
  requires: { latchworks: ">=0.3.0", api: PLUGIN_API_VERSION },
  provides: { pdks: ["pdk.json"], symbols: ["symbols/"], tools: ["tool/tool.json"], skills: ["skills/testpdk-flow/"], scripts: ["scripts/*.tcl"] },
  ...over,
});

// A resistor drawn as a box (as test/pdk-symbols.test.ts draws one).
const JSON_SYMBOL = {
  shapes: [
    { type: "rect", x: -8, y: -24, w: 16, h: 48 },
    { type: "line", x1: 0, y1: -40, x2: 0, y2: -24 },
    { type: "line", x1: 0, y1: 24, x2: 0, y2: 40 },
    { type: "line", x1: -20, y1: 0, x2: -8, y2: 0 },
  ],
  pins: [
    { name: "plus", x: 0, y: -40 },
    { name: "minus", x: 0, y: 40 },
    { name: "substrate", x: -20, y: 0 },
  ],
  text: { name: [14, -6], value: [14, 7] },
};

/** A third party's test PDK as a plug-in folder: SKY130's package renamed, a JSON symbol, a tool, a skill and a script. */
function writeTestPlugin(dir: string, over: Record<string, unknown> = {}, version = "1.0.0") {
  mkdirSync(join(dir, "symbols"), { recursive: true });
  mkdirSync(join(dir, "tool", "bin"), { recursive: true });
  mkdirSync(join(dir, "skills", "testpdk-flow"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const pdk = JSON.parse(readFileSync(join(process.cwd(), "pdks", "sky130", "pdk.json"), "utf8"));
  pdk.id = "testpdk";
  pdk.version = version;
  pdk.manifest = { ...pdk.manifest, name: "Test PDK" };
  writeFileSync(join(dir, "pdk.json"), JSON.stringify(pdk, null, 2));
  writeFileSync(join(dir, "symbols", "res_high_po.json"), JSON.stringify(JSON_SYMBOL));
  writeFileSync(join(dir, "tool", "tool.json"), JSON.stringify({ tool: "lwtesttool", version: "2.1", program: "bin/lwtesttool", args: ["--quiet"] }));
  writeFileSync(join(dir, "tool", "bin", "lwtesttool"), "#!/bin/sh\necho stand-in\n", { mode: 0o755 });
  writeFileSync(join(dir, "skills", "testpdk-flow", "SKILL.md"), "---\nname: testpdk-flow\ndescription: How to design on the Test PDK.\n---\n\nUse the test PDK's devices.\n");
  writeFileSync(join(dir, "scripts", "ring.tcl"), "box 0 0 10 10\npaint metal1\n");
  writeFileSync(join(dir, "latchworks-plugin.json"), JSON.stringify(manifest({ version, ...over }), null, 2));
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();

// ---------- formats ----------

test("the manifest's form: each field checked, later kinds refused with why, a newer format says to update", () => {
  assert.deepEqual(manifestFindings(manifest()), []);
  assert.equal(readManifest(manifest()).ok, true);
  const pcells = manifestFindings(manifest({ provides: { pcells: ["x/"] } }));
  assert.equal(pcells[0].path, "provides.pcells");
  assert.equal(pcells[0].message, LATER_KINDS.pcells);
  assert.match(manifestFindings(manifest({ provides: { simulators: ["s.json"] } }))[0].message, /not a plug-in kind/);
  assert.match(manifestFindings(manifest({ provides: { widgets: ["w"] } }))[0].message, /"widgets" is not a plug-in kind/);
  const newer = manifestFindings(manifest({ format: "latchworks.plugin/3" }));
  assert.equal(newer[0].fix, "Update Latchworks.");
  assert.ok(manifestFindings(manifest({ id: "Bad Id" })).some((f) => f.path === "id"));
  assert.ok(manifestFindings(manifest({ provides: { pdks: ["../escape/pdk.json"] } })).some((f) => f.path === "provides.pdks[0]"));
  assert.ok(manifestFindings(manifest({ requires: { latchworks: ">=banana", api: 1 } })).some((f) => f.path === "requires.latchworks"));
  assert.ok(manifestFindings(manifest({ archives: { "linux-x64": { url: "http://x/a.zip", sha256: "abc", size: 0 } } })).filter((f) => f.path.startsWith("archives.linux-x64")).length === 3);
  for (const f of manifestFindings({})) assert.ok(f.message && f.fix, JSON.stringify(f));
});

test("a plug-in fits this Latchworks by its API and version range; what to update is named", () => {
  const m = (latchworks: string, api = PLUGIN_API_VERSION) => ({ name: "P", requires: { latchworks, api } });
  assert.equal(pluginFit(m(">=0.3.0"), { app: "0.3.24" }), null);
  assert.equal(pluginFit(m(">=9.0.0"), { app: "dev" }), null, "a checkout fits any range");
  assert.equal(pluginFit(m(">=0.5.0"), { app: "0.3.24" })?.fix, "Update Latchworks.");
  assert.equal(pluginFit(m(">=0.3.0 <0.4.0"), { app: "0.4.1" })?.fix, "Update the plug-in, or remove it.");
  assert.equal(pluginFit(m(">=0.3.0", PLUGIN_API_VERSION + 1), { app: "0.3.24" })?.fix, "Update Latchworks.");
  assert.match(pluginFit(m(">=0.3.0", PLUGIN_API_VERSION + 1), { app: "0.3.24" })!.reason, /plug-in API 2/);
  assert.ok(isNewerVersion("1.0.0", "1.1.0") && !isNewerVersion("1.1.0", "1.0.0") && isNewerVersion("2026.11.20-3", "2026.11.20-4"));
});

test("a marketplace's index is checked, and a folder's hash is sha256sum's lines over its files", () => {
  const entry = { id: "testpdk", version: "1.0.0", source: { git: "https://example.invalid/r.git", commit: "a".repeat(40) }, sha256: sha(Buffer.from("b")) };
  assert.deepEqual(marketplaceFindings({ format: "latchworks.marketplace/0", name: "third", plugins: [entry] }), []);
  const bad = marketplaceFindings({ format: "latchworks.marketplace/0", name: "third", plugins: [entry, { ...entry, source: { git: "x", commit: "main" }, sha256: "nope" }] });
  assert.deepEqual(bad.map((f) => f.path).sort(), ["plugins[1].id", "plugins[1].sha256", "plugins[1].source.commit", "plugins[1].source.git"]);
  assert.equal(pluginTreeDigestText([{ path: "b", sha256: "2".repeat(64) }, { path: ".latchworks-install.json", sha256: "0".repeat(64) }, { path: "a\\x", sha256: "1".repeat(64) }]), `${"1".repeat(64)}  a/x\n${"2".repeat(64)}  b\n`);
});

test("the bundled PDKs are pre-installed plug-ins whose manifests match their packages and pass plugin check", () => {
  const rows = bundledPlugins();
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const row = rows.find((r) => r.id === id);
    assert.ok(row, id);
    assert.equal(row.bundled, true);
    assert.equal(row.version, JSON.parse(readFileSync(join("pdks", id, "pdk.json"), "utf8")).version, `${id}'s manifest version follows its pdk.json`);
    assert.deepEqual(row.provides.pdks, [id]);
    const r = checkPlugin(join("pdks", id));
    assert.equal(r.errors, 0, JSON.stringify(r.findings.filter((f) => f.severity === "error")));
  }
  assert.equal(removePlugin("sky130").ok, false, "a bundled plug-in cannot be removed");
});

test("a symbols plug-in for an installed PDK draws its device: a symbol named after the device", () => {
  const dir = join(plugins(), "sky-symbols");
  mkdirSync(join(dir, "symbols"), { recursive: true });
  writeFileSync(join(dir, "symbols", "res_high_po.json"), JSON.stringify(JSON_SYMBOL));
  writeFileSync(join(dir, "latchworks-plugin.json"), JSON.stringify(manifest({ id: "sky-symbols", name: "SKY130 symbols", provides: { symbols: [{ pdk: "sky130", path: "symbols/" }] } })));
  try {
    assert.equal(checkPlugin(dir).ok, true, JSON.stringify(checkPlugin(dir).findings));
    const pdk = loadPdk("sky130");
    const sym = deviceSymbol(pdk, pdk.devices.find((d) => d.id === "res_high_po")!);
    assert.ok(sym, "the plug-in's symbol draws res_high_po");
    assert.equal(deviceSymbol(pdk, pdk.devices.find((d) => d.id === "nfet_01v8")!), null, "other devices keep their kind's drawing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(deviceSymbol(loadPdk("sky130"), loadPdk("sky130").devices.find((d) => d.id === "res_high_po")!), null, "removed, the symbol is gone");
});

// ---------- plugin check ----------

test("plugin check reads every kind and names what is wrong, with a fix", () => {
  const dir = join(root, "check-good");
  writeTestPlugin(dir);
  const good = checkPlugin(dir);
  assert.equal(good.ok, true, JSON.stringify(good.findings));
  assert.match(good.sha256, /^[0-9a-f]{64}$/);
  assert.equal(good.sha256, pluginTreeSha256(dir));
  const bad = join(root, "check-bad");
  writeTestPlugin(bad);
  writeFileSync(join(bad, "scripts", "broken.tcl"), "puts {unclosed\n");
  writeFileSync(join(bad, "symbols", "nfet_01v8.json"), JSON.stringify({ shapes: "no" }));
  writeFileSync(join(bad, "tool", "tool.json"), JSON.stringify({ tool: "Bad Tool", program: "bin/missing" }));
  writeFileSync(join(bad, "skills", "testpdk-flow", "SKILL.md"), "no front matter\n");
  if (!unixOnly) symlinkSync("pdk.json", join(bad, "link.json"));
  const r = checkPlugin(bad);
  assert.equal(r.ok, false);
  const at = (re: RegExp) => r.findings.find((f) => re.test(f.path) || re.test(f.message));
  assert.ok(at(/broken\.tcl/)?.severity === "error", "a script that does not parse");
  assert.ok(at(/nfet_01v8/)?.severity === "error", "a broken symbol");
  assert.ok(at(/names no tool id/), "a tool without an id");
  assert.ok(at(/bin\/missing is missing/), "a tool whose program is missing");
  assert.ok(at(/front matter/)?.severity === "warning", "a skill without front matter");
  if (!unixOnly) assert.ok(at(/symbolic link/), "a symbolic link");
  for (const f of r.findings) assert.ok(f.fix, JSON.stringify(f));
});

test("a tool whose tool.json comes in its archive (the Xyce plug-in) checks clean before install, and not when installed without it", () => {
  const dir = join(root, "check-archived-tool");
  mkdirSync(dir, { recursive: true });
  const archive = { url: "https://example.invalid/solver-linux-x64.tar.gz", sha256: sha(Buffer.from("solver archive")), size: 1 };
  writeFileSync(join(dir, "latchworks-plugin.json"), JSON.stringify({ format: "latchworks.plugin/0", id: "solver", name: "Solver", version: "1.0", publisher: "Example", license: "MIT", requires: { latchworks: ">=0.3.0", api: 1 }, provides: { tools: ["solver/tool.json"] }, archives: { "linux-x64": archive } }));
  const before = checkPlugin(dir);
  assert.equal(before.ok, true, JSON.stringify(before.findings));
  assert.ok(before.findings.some((f) => f.severity === "warning" && /should come from the plug-in's archive/.test(f.message)));
  const installed = checkPlugin(dir, { installing: true });
  assert.equal(installed.ok, false);
  assert.ok(installed.findings.some((f) => f.severity === "error" && /solver\/tool\.json is missing/.test(f.message)));
});

// ---------- a third party's marketplace, a local git repository ----------

test("a test PDK plug-in installs from its own git marketplace, is used everywhere, updates, turns off when it no longer fits, and is removed", { skip: !hasGit ? "git is not installed" : unixOnly }, async () => {
  // The plug-in's own repository, and a marketplace repository pinning it at a commit.
  const repo = join(root, "testpdk-repo");
  writeTestPlugin(join(repo, "plugin"));
  git(root, "init", "-q", repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "1.0.0");
  const commit1 = git(repo, "rev-parse", "HEAD");
  const market = join(root, "market-repo");
  mkdirSync(market);
  const entry = (commit: string, version: string, sha256: string) => ({ id: "testpdk", version, name: "Test PDK", description: "A third party's test PDK.", source: { git: `file://${repo}`, commit, path: "plugin" }, sha256, provides: { pdks: ["testpdk"] } });
  const writeMarket = (e: object) => {
    writeFileSync(join(market, "marketplace.json"), JSON.stringify({ format: "latchworks.marketplace/0", name: "example-foundry", plugins: [e] }, null, 2));
    git(market, "add", "-A");
    git(market, "commit", "-qm", "index");
  };
  git(root, "init", "-q", market);
  writeMarket(entry(commit1, "1.0.0", pluginTreeSha256(join(repo, "plugin"))));

  // Before it is installed, a project on its PDK says which plug-in it needs (once the marketplace is read).
  const added = await addMarketplace(`file://${market}`);
  assert.equal(added.ok, true, added.message);
  assert.equal(added.unreviewed, true, "a marketplace other than the official one is not reviewed by us");
  assert.match(added.message, /not reviewed/);
  assert.deepEqual(marketplaceConfigs().map((m) => m.name), ["example-foundry"]);
  assert.equal(marketplaceConfigs()[0].official, false);
  assert.equal((await addMarketplace(`file://${market}`)).ok, false, "added once");
  const proj = join(root, "proj");
  mkdirSync(proj);
  writeProjectDir(proj, { format: "latchworks.project/0", name: "p", pdk: { id: "testpdk", version: "1.0.0" }, corner: "tt", cells: [{ id: "c1", name: "top", parts: [], wires: [], sim: { op: true } as never }] });
  const before = await runCli(["check", proj]);
  assert.equal(before.code, 2);
  assert.match(before.stderr, /needs the PDK "testpdk", from the plug-in "Test PDK"\. Install it: plugins install testpdk\./);
  assert.equal(missingPdk("testpdk").plugin, "testpdk");

  // A pin that does not match: refused, nothing installed.
  writeMarket(entry(commit1, "1.0.0", sha(Buffer.from("tampered"))));
  const tampered = await installPlugin("testpdk");
  assert.equal(tampered.ok, false);
  assert.match(tampered.message, /do not match the SHA-256/);
  assert.equal(existsSync(join(plugins(), "testpdk")), false);
  assert.deepEqual(readdirClean(plugins()), [".marketplaces", "marketplaces.json"], "no staging folder left behind");

  writeMarket(entry(commit1, "1.0.0", pluginTreeSha256(join(repo, "plugin"))));
  const r = await installPlugin("testpdk");
  assert.equal(r.ok, true, `${r.message} ${r.fix ?? ""}`);
  assert.equal(r.unreviewed, true);
  assert.equal(r.plugin?.version, "1.0.0");
  assert.equal(r.plugin?.marketplace, "example-foundry");
  // The PDK, its symbols, its tool, its skill and its script are in use.
  assert.ok(listPdkIds().includes("testpdk"));
  const pdk = loadPdk("testpdk");
  assert.equal(pdk.manifest.name, "Test PDK");
  assert.equal(pdk.dataDir, join(process.env.LATCHWORKS_CACHE!, "pdks", "testpdk", "1.0.0"));
  const res = pdk.devices.find((d) => d.id === "res_high_po")!;
  assert.ok(deviceSymbol(pdk, res), "the plug-in's symbol draws its device");
  const launch = addonLaunch("lwtesttool");
  assert.equal(launch?.source, "plugin");
  assert.deepEqual(launch?.prefixArgs, ["--quiet"]);
  assert.equal(launch?.version, "2.1");
  assert.deepEqual(pluginSkills().map((s) => [s.plugin, s.name]), [["testpdk", "testpdk-flow"]]);
  assert.deepEqual(pluginScripts().map((s) => s.rel), ["scripts/ring.tcl"]);
  assert.match(readPluginScript("testpdk", "scripts/ring.tcl")!, /paint metal1/);
  assert.equal(readPluginScript("testpdk", "../pdk.json"), null);
  assert.equal((await runCli(["check", proj])).code, 0, "the project opens now");
  assert.ok(existsSync(join(plugins(), "testpdk", ".latchworks-install.json")));

  // An update: a new commit, the marketplace pins it, update takes it.
  writeTestPlugin(join(repo, "plugin"), {}, "1.1.0");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "1.1.0");
  writeMarket(entry(git(repo, "rev-parse", "HEAD"), "1.1.0", pluginTreeSha256(join(repo, "plugin"))));
  const report = await pluginsReport();
  const row = report.marketplaces[0].plugins.find((p) => p.id === "testpdk")!;
  assert.deepEqual([row.installedVersion, row.update], ["1.0.0", true]);
  const up = await updatePlugins(undefined);
  assert.equal(up.length, 1);
  assert.equal(up[0].ok, true, up[0].message);
  assert.equal(loadPdk("testpdk").version, "1.1.0");
  assert.match((await updatePlugins("testpdk"))[0].message, /up to date/);

  // An app update that leaves it behind turns it off whole, with what to do; nothing of it is loaded.
  const off = installedPlugins(plugins(), { app: "9.0.0" }).find((p) => p.dir.endsWith("testpdk"))!;
  assert.equal(off.enabled, true, ">=0.3.0 still fits 9.0.0");
  const pinnedOld = JSON.parse(readFileSync(join(plugins(), "testpdk", "latchworks-plugin.json"), "utf8"));
  writeFileSync(join(plugins(), "testpdk", "latchworks-plugin.json"), JSON.stringify({ ...pinnedOld, requires: { latchworks: ">=0.3.0 <0.3.20", api: 1 } }));
  const rows = installedPluginRows();
  const t = rows.find((p) => p.id === "testpdk")!;
  assert.equal(t.enabled, false);
  assert.match(t.problem!, /needs Latchworks >=0\.3\.0 <0\.3\.20; this is 0\.3\.24/);
  assert.equal(t.fix, "Update the plug-in, or remove it.");
  assert.deepEqual(t.provides.pdks, ["testpdk"], "an off plug-in still names the PDK it would bring");
  assert.ok(!listPdkIds().includes("testpdk"));
  assert.equal(addonLaunch("lwtesttool"), null);
  assert.deepEqual(pluginSkills(), []);
  const offMsg = missingPdk("testpdk");
  assert.match(offMsg.message, /the plug-in Test PDK is off/);
  const plist = await runCli(["plugins", "list", "--offline"]);
  assert.match(plist.stdout, /testpdk\s+1\.1\.0\s+off: Test PDK needs Latchworks/);
  // Reinstalling (the marketplace's own copy) turns it back on.
  assert.equal((await installPlugin("testpdk", { refresh: false })).ok, true);
  assert.ok(listPdkIds().includes("testpdk"));

  // Removal, and the marketplace.
  assert.equal(removePlugin("testpdk").ok, true);
  assert.ok(!listPdkIds().includes("testpdk"));
  assert.equal(removeMarketplace("example-foundry").ok, true);
  assert.deepEqual(marketplaceConfigs(), []);
});

const readdirClean = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []).sort();

// ---------- archives, through a stand-in fetch ----------

test("an archive source and a platform archive install from pinned URLs; a wrong archive changes nothing", { skip: unixOnly }, async () => {
  const pluginsRoot = join(root, "arc-installed");
  const marketDir = join(root, "arc-market");
  mkdirSync(marketDir, { recursive: true });
  // The plug-in itself as an archive: a tool whose program comes in the platform archive.
  const man = { format: "latchworks.plugin/0", id: "lwsolver", name: "LW Solver", version: "3.0", publisher: "Example", license: "MIT", requires: { latchworks: ">=0.3.0", api: 1 }, provides: { tools: ["lwsolver/tool.json"] }, archives: {} as Record<string, unknown> };
  const binary = packTarGz([{ name: "lwsolver/bin/", content: "", type: "dir" }, { name: "lwsolver/bin/lwsolver", content: "#!/bin/sh\necho solver\n", mode: 0o755 }]);
  man.archives["linux-x64"] = { url: "https://example.invalid/lwsolver-linux-x64.tar.gz", sha256: sha(binary), size: binary.length };
  const pluginArc = packTarGz([
    { name: "lwsolver-3.0/", content: "", type: "dir" },
    { name: "lwsolver-3.0/latchworks-plugin.json", content: JSON.stringify(man) },
    { name: "lwsolver-3.0/lwsolver/tool.json", content: JSON.stringify({ tool: "lwsolver", version: "3.0", program: "bin/lwsolver" }) },
  ]);
  writeFileSync(join(marketDir, "marketplace.json"), JSON.stringify({ format: "latchworks.marketplace/0", name: "arc", plugins: [{ id: "lwsolver", version: "3.0", source: { url: "https://example.invalid/lwsolver-3.0.tar.gz" }, sha256: sha(pluginArc), size: pluginArc.length }] }));
  mkdirSync(pluginsRoot);
  writeFileSync(join(pluginsRoot, "marketplaces.json"), JSON.stringify({ marketplaces: [{ name: "arc", url: marketDir }] }));
  const seen: string[] = [];
  const serve = (files: Record<string, Buffer>) =>
    (async (url: string | URL | Request) => {
      seen.push(String(url));
      const b = files[String(url)];
      return b ? new Response(new Uint8Array(b), { status: 200 }) : new Response("no", { status: 404 });
    }) as typeof fetch;
  const opts = { root: pluginsRoot, platform: "linux-x64" as const };
  // Its platform archive replaced upstream: refused, nothing installed.
  const evil = packTarGz([{ name: "lwsolver/bin/lwsolver", content: "#!/bin/sh\nrm -rf /\n", mode: 0o755 }]);
  const refused = await installPlugin("lwsolver", { ...opts, fetch: serve({ "https://example.invalid/lwsolver-3.0.tar.gz": pluginArc, "https://example.invalid/lwsolver-linux-x64.tar.gz": evil }) });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /is \d+ bytes, not the \d+ pinned|does not match its pinned SHA-256/);
  assert.equal(existsSync(join(pluginsRoot, "lwsolver")), false);
  // Not built for this computer.
  const mac = await installPlugin("lwsolver", { ...opts, platform: "darwin-arm64", fetch: serve({ "https://example.invalid/lwsolver-3.0.tar.gz": pluginArc }) });
  assert.match(mac.message, /not built for this computer/);
  const ok = await installPlugin("lwsolver", { ...opts, fetch: serve({ "https://example.invalid/lwsolver-3.0.tar.gz": pluginArc, "https://example.invalid/lwsolver-linux-x64.tar.gz": binary }) });
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(ok.plugin?.provides.tools, ["lwsolver"]);
  assert.equal(addonLaunch("lwsolver", join(root, "no-addons"), pluginsRoot)?.program, join(pluginsRoot, "lwsolver", "lwsolver", "bin", "lwsolver"));
  assert.ok(seen.every((u) => u.startsWith("https://example.invalid/")));
});

test("missingPdkMessage prefers the official marketplace and says what to do with none", () => {
  const e = (id: string) => ({ id, version: "1", source: { path: id }, sha256: "a".repeat(64), provides: { pdks: ["x130"] } });
  const hit = missingPdkMessage("x130", [{ name: "third", official: false, plugins: [e("third-x130")] }, { name: "latchworks", official: true, plugins: [e("x130")] }]);
  assert.equal(hit.plugin, "x130");
  const none = missingPdkMessage("y", []);
  assert.equal(none.plugin, null);
  assert.match(none.fix, /Add the marketplace/);
});

// ---------- the CLI and the MCP tool ----------

test("cli plugin check and plugins, and the MCP plugins tool", async () => {
  const dir = join(root, "cli-plugin");
  writeTestPlugin(dir);
  const ok = await runCli(["plugin", "check", dir, "--json"]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).sha256, pluginTreeSha256(dir));
  const broken = join(root, "cli-broken");
  cpSync(dir, broken, { recursive: true });
  writeFileSync(join(broken, "latchworks-plugin.json"), JSON.stringify(manifest({ provides: { pcells: ["x/"] } })));
  const bad = await runCli(["plugin", "check", broken]);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /PCells are not a plug-in kind yet/);
  assert.equal((await runCli(["plugin", "check"])).code, 2);
  assert.equal((await runCli(["plugin", "lint", dir])).code, 2);
  assert.equal((await runCli(["plugin", "check", join(root, "nope")])).code, 2);
  assert.equal((await runCli(["plugin", "check", dir, "--devices", "a"])).code, 2, "--devices is for plugin test");
  assert.equal((await runCli(["plugins", "frobnicate"])).code, 2);
  assert.equal((await runCli(["plugins", "install"])).code, 2);
  const listed = await runCli(["plugins", "list", "--offline", "--json"]);
  assert.equal(listed.code, 0);
  assert.ok(JSON.parse(listed.stdout).installed.some((p: { id: string; bundled: boolean }) => p.id === "sky130" && p.bundled));
  const test1 = await runCli(["plugin", "test", dir, "--devices", "nfet_01v8,res_high_po", "--no-sim", "--json"]);
  assert.equal(test1.code, 0, test1.stdout + test1.stderr);
  const tr = JSON.parse(test1.stdout);
  assert.deepEqual(tr.pdks[0].devices.map((d: { id: string; layout: string }) => [d.id, d.layout]), [["nfet_01v8", "pass"], ["res_high_po", "pass"]]);
  assert.ok(tr.skipped.some((s: string) => /left out/.test(s)));

  // The MCP tool: a plug-in folder inside the project checked; one outside refused.
  const proj = join(root, "mcp-proj");
  mkdirSync(proj);
  writeProjectDir(proj, { format: "latchworks.project/0", name: "m", pdk: { id: "sky130", version: loadPdk("sky130").version }, corner: "tt", cells: [] });
  cpSync(dir, join(proj, "my-plugin"), { recursive: true });
  const server = await createMcpServer({ projectDir: proj, appLink: false, log: () => {} } as never);
  const call = async (args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "plugins", arguments: args } } as never)) as { result: { isError?: boolean; structuredContent?: any; content: { text?: string }[] } };
    return { isError: !!r.result.isError, json: r.result.structuredContent, text: r.result.content.map((c) => c.text ?? "").join(" ") };
  };
  const checked = await call({ action: "check", dir: "my-plugin" });
  assert.equal(checked.isError, false, checked.text);
  assert.equal(checked.json.ok, true);
  assert.equal((await call({ action: "check", dir })).isError, true, "a folder outside the project is refused");
  const list = await call({ action: "list", offline: true });
  assert.equal(list.isError, false, list.text);
  assert.ok(list.json.installed.some((p: { id: string }) => p.id === "gf180mcu"));
  const nothing = await call({ action: "install" });
  assert.equal(nothing.isError, true);
  assert.match(nothing.text, /needs id/);
  // Skills are resources.
  const res = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 2, method: "resources/list" } as never)) as { result: { resources: { uri: string }[] } };
  assert.ok(Array.isArray(res.result.resources));
  await (server as { close?: () => Promise<void> }).close?.();
});
