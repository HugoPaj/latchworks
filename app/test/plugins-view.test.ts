// The Plug-ins dialog's rows, the unreviewed note, the start-up notice and the plug-in scripts
// menu (app/src/model/plugins-view.ts), from a plug-in report as the backends give it.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { InstalledPlugin, MarketplaceStatus, PluginsReport } from "../../core/plugins.ts";
import { addMarketplaceNote, browseRows, contentTags, installedRows, isGitAddress, offNotice, scriptGroups } from "../src/model/plugins-view.ts";

const none = { pdks: [], symbols: [], tools: [], skills: [], scripts: [] };
const plugin = (p: Partial<InstalledPlugin> & { id: string }): InstalledPlugin => ({ name: p.id, version: "1.0.0", publisher: "Example", license: "MIT", dir: `/p/${p.id}`, bundled: false, marketplace: "example", enabled: true, provides: none, ...p });
const market = (m: Partial<MarketplaceStatus> & { name: string }): MarketplaceStatus => ({ url: `https://example.com/${m.name}`, official: false, plugins: [], ...m });

test("installed rows: state, tone, tags, the problem of one that is off and an update offered", () => {
  const r: PluginsReport = {
    api: 1,
    app: "0.3.24",
    dir: "/p",
    installed: [
      plugin({ id: "sky130", bundled: true, marketplace: null, publisher: "Latchworks", provides: { ...none, pdks: ["sky130"] } }),
      plugin({ id: "demo", provides: { ...none, pdks: ["demo"], symbols: ["sky130"], scripts: ["scripts/ring.tcl"] } }),
      plugin({ id: "old", enabled: false, problem: "It needs Latchworks >=9.0.0.", fix: "Update Latchworks." }),
    ],
    marketplaces: [market({ name: "example", plugins: [{ id: "demo", version: "1.1.0", source: { path: "demo" }, sha256: "x", installedVersion: "1.0.0", update: true }] })],
  };
  const [sky, demo, old] = installedRows(r);
  assert.equal(sky.state, "Bundled");
  assert.equal(sky.canRemove, false);
  assert.deepEqual(sky.tags, ["PDK sky130"]);
  assert.equal(demo.state, "From example");
  assert.equal(demo.update, "1.1.0");
  assert.deepEqual(demo.tags, ["PDK demo", "Symbols for sky130", "Script ring"]);
  assert.equal(demo.meta, "1.0.0 · Example · MIT");
  assert.equal(old.state, "Off");
  assert.equal(old.tone, "bad");
  assert.equal(old.problem, "It needs Latchworks >=9.0.0. Update Latchworks.");
  assert.equal(old.update, null);
});

test("browse rows offer install, update or nothing", () => {
  const rows = browseRows(market({
    name: "m",
    plugins: [
      { id: "a", version: "1", source: { path: "a" }, sha256: "x", installedVersion: null, update: false, provides: { tools: ["xyce"] } },
      { id: "b", version: "2", source: { path: "b" }, sha256: "x", installedVersion: "1", update: true },
      { id: "c", version: "1", source: { path: "c" }, sha256: "x", installedVersion: "1", update: false },
    ],
  }));
  assert.deepEqual(rows.map((r) => [r.action, r.state]), [["install", null], ["update", "Installed 1"], [null, "Installed"]]);
  assert.deepEqual(rows[0].tags, ["Tool xyce"]);
  assert.deepEqual(contentTags({ symbols: ["own"] }), ["Symbols"]);
});

test("adding a marketplace: every one but the official is said to be unreviewed", () => {
  assert.equal(addMarketplaceNote(""), null);
  assert.equal(addMarketplaceNote("https://github.com/HugoPaj/latchworks-plugins"), null);
  assert.equal(addMarketplaceNote("https://github.com/hugopaj/latchworks-plugins.git/"), null);
  assert.match(addMarketplaceNote("https://github.com/someone/plugins") ?? "", /not reviewed/);
  assert.match(addMarketplaceNote("/home/me/market") ?? "", /not reviewed/);
  assert.ok(isGitAddress("https://github.com/a/b"));
  assert.ok(isGitAddress("git@github.com:a/b.git"));
  assert.ok(!isGitAddress("/home/me/market"));
});

test("the start-up notice names what is off, once per app version and set", () => {
  const installed = [plugin({ id: "old", name: "Old PDK", enabled: false, problem: "It needs API 2." }), plugin({ id: "sky130", bundled: true, enabled: false })];
  const n = offNotice({ installed, app: "0.4.0" }, null);
  assert.ok(n);
  assert.match(n.text, /^The plug-in Old PDK is off: It needs API 2\. Open Help → Plug-ins/);
  assert.equal(offNotice({ installed, app: "0.4.0" }, n.key), null);
  assert.ok(offNotice({ installed, app: "0.4.1" }, n.key));
  assert.equal(offNotice({ installed: [plugin({ id: "ok" })], app: "0.4.0" }, null), null);
  const two = offNotice({ installed: [...installed, plugin({ id: "b", enabled: false })], app: "0.4.0" }, null);
  assert.match(two?.text ?? "", /^2 plug-ins are off/);
});

test("plug-in scripts are grouped by plug-in, sorted by name", () => {
  const g = scriptGroups([
    { plugin: "z", pluginName: "Zeta", name: "a", rel: "scripts/a.tcl" },
    { plugin: "b", pluginName: "Beta", name: "x", rel: "x.tcl" },
    { plugin: "z", pluginName: "Zeta", name: "b", rel: "scripts/b.tcl" },
  ]);
  assert.deepEqual(g.map((x) => [x.label, x.scripts.map((s) => s.name)]), [["Beta", ["x"]], ["Zeta", ["a", "b"]]]);
});
