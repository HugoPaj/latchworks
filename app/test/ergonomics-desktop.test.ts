// Design Navigator search, shortcut labels, the close guard, dropped files, the per-project Tcl
// console and the batch-edit helpers of the properties panel.
//   node --test test/ergonomics-desktop.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cell, Part } from "../../core/model/types.ts";
import {
  buildPaletteEntries,
  describePart,
  formatShortcut,
  MIXED,
  patchParts,
  searchPalette,
  selectionTitle,
  sharedChoices,
  sharedLimits,
  sharedParamKeys,
  sharedValue,
  supportsOffChip,
  withParam,
} from "../src/model/palette-search.ts";
import { classifyDrops, closeGuardReason, consoleProjectKey, createConsoleSessions, settleWithin, type KeyValueStore } from "../src/desktop-lifecycle.ts";

const commands = [
  { id: "commands", group: "Help", label: "Search commands", keys: "Ctrl+K" },
  { id: "escape", group: "Edit", label: "Cancel" },
  { id: "undo", group: "Edit", label: "Undo", hint: "Undo the last change", keys: "Ctrl+Z" },
  { id: "simulate", group: "Simulate", label: "Simulate", hint: "Run the analyses", keys: "F5" },
  { id: "lay-drc", group: "Layout", label: "Run DRC", hint: "Check the layout's design rules" },
];

const sources = {
  commands,
  cells: [{ id: "c1", name: "ota" }, { id: "c2", name: "bias" }],
  openCellId: "c1",
  parts: [
    { id: "p1", name: "M1", summary: "NMOS 1.8 V · W 2 µm · L 0.15 µm" },
    { id: "p2", name: "M10", summary: "PMOS 1.8 V" },
    { id: "p3", name: "Rbias", summary: "Resistor" },
  ],
  nets: [{ name: "out" }, { name: "outp", plotted: true }, { name: "vbias" }],
  testbenches: [{ name: "default", active: true }, { name: "noise", active: false }],
  recents: [{ dir: "/work/ota", name: "ota" }, { dir: "/work/lna", name: "lna", pdk: "ihp-sg13g2" }],
  currentDir: "/work/ota/",
};

test("the navigator lists commands, cells, parts, nets, testbenches and recent projects", () => {
  const entries = buildPaletteEntries(sources);
  const kinds = new Set(entries.map((e) => e.kind));
  assert.deepEqual([...kinds].sort(), ["cell", "command", "net", "part", "recent", "testbench"]);
  assert.ok(!entries.some((e) => e.ref === "commands" || e.ref === "escape"), "the palette never lists itself or Escape");
  assert.ok(!entries.some((e) => e.kind === "recent" && e.ref === "/work/ota"), "the open project is not a recent entry");
  assert.equal(entries.find((e) => e.key === "cell:c1")?.detail, "Open now");
  assert.match(entries.find((e) => e.key === "net:out")!.detail!, /Shift\+Enter to plot/);
  assert.match(entries.find((e) => e.key === "net:outp")!.detail!, /removes it/);
  // One testbench: nothing to switch to.
  assert.ok(!buildPaletteEntries({ ...sources, testbenches: [{ name: "default", active: true }] }).some((e) => e.kind === "testbench"));
});

test("an empty query lists commands, cells, testbenches and recents, not every part and net", () => {
  const list = searchPalette(buildPaletteEntries(sources), "  ");
  assert.equal(list[0].kind, "command");
  assert.ok(!list.some((e) => e.kind === "part" || e.kind === "net"));
  assert.deepEqual(list.filter((e) => e.kind !== "command").map((e) => e.kind), ["cell", "cell", "testbench", "testbench", "recent"]);
});

test("the navigator ranks exact and prefix matches of design names first", () => {
  const entries = buildPaletteEntries(sources);
  assert.equal(searchPalette(entries, "m1")[0].key, "part:p1", "M1 before M10");
  assert.deepEqual(searchPalette(entries, "m1").slice(0, 2).map((e) => e.label), ["M1", "M10"]);
  assert.equal(searchPalette(entries, "out")[0].key, "net:out");
  assert.equal(searchPalette(entries, "bias")[0].key, "cell:c2");
  assert.equal(searchPalette(entries, "noise")[0].key, "testbench:noise");
  assert.equal(searchPalette(entries, "lna")[0].key, "recent:/work/lna");
  assert.equal(searchPalette(entries, "drc")[0].key, "command:lay-drc");
  // Every word must match; words may match the detail (a device) or the group.
  assert.deepEqual(searchPalette(entries, "pmos").map((e) => e.key), ["part:p2"]);
  assert.deepEqual(searchPalette(entries, "layout design rules").map((e) => e.key), ["command:lay-drc"]);
  assert.deepEqual(searchPalette(entries, "zzz"), []);
  // A command's short name typed exactly beats shorter labels that only contain the word.
  const netlists = buildPaletteEntries({ commands: [
    { id: "export-spice", group: "File", label: "Export SPICE netlist", short: "SPICE" },
    { id: "netlist", group: "Simulate", label: "View the SPICE netlist and simulator log", short: "Netlist" },
  ] });
  assert.equal(searchPalette(netlists, "netlist")[0].key, "command:netlist");
  assert.equal(searchPalette(netlists, "spice")[0].key, "command:export-spice");
  assert.equal(searchPalette(entries, "", 2).length, 2);
});

test("a part's summary names its device and sizes", () => {
  const dev = { label: "NMOS 1.8 V", params: { w: { unit: "um" }, l: { unit: "um" }, nf: {}, m: {} } };
  const m1 = { id: "p1", kind: "device", device: "nfet", name: "M1", x: 0, y: 0, rot: 0, flip: false, params: { w: 2, l: 0.15, nf: 2 } } as unknown as Part;
  assert.equal(describePart(m1, dev), "NMOS 1.8 V · W 2 µm · L 0.15 µm · NF 2");
  assert.equal(describePart({ ...m1, kind: "res" } as Part), "Resistor");
  assert.equal(describePart(m1), "nfet");
});

test("shortcut labels follow the platform", () => {
  assert.equal(formatShortcut("Ctrl+Shift+Z", false), "Ctrl+Shift+Z");
  assert.equal(formatShortcut("Ctrl+Shift+Z", true), "⇧⌘Z");
  assert.equal(formatShortcut("Ctrl+K", true), "⌘K");
  assert.equal(formatShortcut("Ctrl+Alt+R", true), "⌥⌘R");
  assert.equal(formatShortcut("Alt+Shift+F", true), "⌥⇧F");
  assert.equal(formatShortcut("Ctrl+1–3", true), "⌘1–3");
  assert.equal(formatShortcut("Ctrl+,", true), "⌘,");
  assert.equal(formatShortcut("Ctrl+Z, Ctrl+Y", true), "⌘Z, ⌘Y");
  assert.equal(formatShortcut("F5", true), "F5");
  assert.equal(formatShortcut("Double-click a wire", true), "Double-click a wire");
  // Outside a browser (Node) the platform is not macOS.
  assert.equal(formatShortcut("Ctrl+K"), "Ctrl+K");
});

const clean = { hasProject: true, hasDir: true, saveState: "saved" as const, activeJobLabels: [], simRunning: false, dir: "/work/ota" };

test("the window closes at once when nothing would be lost", () => {
  assert.equal(closeGuardReason(clean), null);
  assert.equal(closeGuardReason({ ...clean, hasProject: false, hasDir: false, simRunning: true }), null, "no project open: nothing to guard");
});

test("closing asks while jobs run, for a live-session guest, and when saving failed", () => {
  const jobs = closeGuardReason({ ...clean, activeJobLabels: ["Simulate ota", "DRC (Magic)", "LVS", "PEX"] })!;
  assert.match(jobs, /4 jobs are still running \(Simulate ota, DRC \(Magic\), LVS, …\)\. Closing stops them\./);
  assert.match(closeGuardReason({ ...clean, activeJobLabels: ["LVS"] })!, /A job is still running \(LVS\)\. Closing stops it\./);
  assert.match(closeGuardReason({ ...clean, simRunning: true })!, /A simulation is still running/);
  const guest = closeGuardReason({ ...clean, hasDir: false, dir: null })!;
  assert.match(guest, /live session/);
  assert.match(guest, /Save a copy/);
  const failed = closeGuardReason({ ...clean, saveState: "error" })!;
  assert.match(failed, /could not be written to \/work\/ota/);
  assert.match(failed, /crash recovery/);
  assert.equal(closeGuardReason({ ...clean, hasDir: false, saveState: "error", simRunning: true })!.split("\n\n").length, 2, "a guest has no folder to save to");
});

test("a save that hangs does not keep the window open", async () => {
  assert.equal(await settleWithin(new Promise<string>(() => {}), 20, "gave up"), "gave up");
  assert.equal(await settleWithin(Promise.resolve("saved"), 1000, "gave up"), "saved");
  assert.equal(await settleWithin(Promise.reject(new Error("disk full")), 1000, "gave up"), "gave up");
});

test("dropped paths open a project, import layouts or import xschem cells", () => {
  assert.deepEqual(classifyDrops(["/work/ota"]), { project: "/work/ota", gds: [], xschem: [], other: [] });
  assert.equal(classifyDrops(["/work/ota/project.json"]).project, "/work/ota");
  assert.equal(classifyDrops(["C:\\Users\\Ann Lee\\ota\\project.json"]).project, "C:\\Users\\Ann Lee\\ota");
  assert.deepEqual(classifyDrops(["/x/top.GDS", "/x/chip.oas"]).gds, ["/x/top.GDS", "/x/chip.oas"]);
  assert.deepEqual(classifyDrops(["/x/inv.sch", "/x/inv.sym"]).xschem, ["/x/inv.sch", "/x/inv.sym"]);
  assert.deepEqual(classifyDrops(["/x/notes.pdf"]).other, ["/x/notes.pdf"]);
});

function memoryStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

test("the Tcl console keeps its folder, transcript and history per project", () => {
  const store = memoryStore();
  const c = createConsoleSessions(store, 5);
  let changes = 0;
  c.subscribe(() => changes++);
  c.setProject(consoleProjectKey("/work/ota", "ota"));
  c.remember("box 0 0 10 10");
  c.remember("box 0 0 10 10");
  c.remember("paint met1");
  c.current().fs.files.set("out.gds", "gds");
  c.current().lines.push({ text: "paint met1", kind: "in" });
  assert.deepEqual(c.current().history, ["box 0 0 10 10", "paint met1"], "a repeat is not stored twice");

  c.setProject(consoleProjectKey("/work/lna", "lna"));
  assert.deepEqual(c.current().history, []);
  assert.equal(c.current().fs.files.size, 0, "another project's files do not leak");
  assert.deepEqual(c.current().lines, []);

  c.setProject("/work/ota");
  assert.equal(c.current().fs.files.get("out.gds"), "gds", "switching back within the window keeps them");
  assert.ok(changes >= 3);

  // Closing forgets folders and transcripts; the history stays on this computer.
  c.reset();
  assert.equal(c.current().key, "");
  c.setProject("/work/ota");
  assert.equal(c.current().fs.files.size, 0);
  assert.deepEqual(c.current().history, ["box 0 0 10 10", "paint met1"]);

  // A new console (the next app start) reads it back, capped.
  for (let i = 0; i < 8; i++) c.remember(`cmd ${i}`);
  assert.equal(c.current().history.length, 5);
  const next = createConsoleSessions(store, 5);
  next.setProject("/work/ota");
  assert.deepEqual(next.current().history, ["cmd 3", "cmd 4", "cmd 5", "cmd 6", "cmd 7"]);
});

test("a console saved into a folder keeps its transcript; a broken store loses only the history", () => {
  const c = createConsoleSessions(memoryStore());
  c.setProject(consoleProjectKey(null, "shared-amp"));
  c.remember("drc check");
  c.current().lines.push({ text: "drc check", kind: "in" });
  c.moveTo("/work/shared-amp");
  assert.equal(c.current().key, "/work/shared-amp");
  assert.equal(c.current().lines.length, 1);
  assert.deepEqual(c.current().history, ["drc check"]);

  const broken: KeyValueStore = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
  const b = createConsoleSessions(broken);
  b.setProject("/work/x");
  assert.deepEqual(b.current().history, []);
  b.remember("box 0 0 1 1");
  assert.deepEqual(b.current().history, ["box 0 0 1 1"]);
  const none = createConsoleSessions(null);
  none.setProject("/work/x");
  none.remember("x");
  assert.deepEqual(none.current().history, ["x"]);
});

const part = (id: string, extra: Partial<Part>): Part => ({ id, name: id.toUpperCase(), x: 0, y: 0, rot: 0, flip: false, kind: "res", ...extra }) as Part;

test("batch editing shows shared values, marks mixed ones and edits every part in one step", () => {
  assert.equal(sharedValue([1, 1, 1]), 1);
  assert.equal(sharedValue([1, 2]), MIXED);
  assert.equal(sharedValue([]), MIXED);
  assert.equal(sharedValue([1, 1 + 1e-15], (a, b) => Math.abs(a - b) < 1e-12), 1);
  assert.deepEqual(sharedParamKeys([{ w: {}, l: {}, nf: {} }, { l: {}, w: {}, m: {} }]), ["w", "l"]);
  assert.deepEqual(sharedChoices([[0.15, 0.18, 0.5], [0.18, 0.5, 1]]), [0.18, 0.5]);
  assert.deepEqual(sharedLimits([{ min: 0.42, max: 100 }, { min: 0.36, max: 50, integer: true }]), { min: 0.42, max: 50, integer: true });

  const label = (id: string) => ({ nfet: "NMOS 1.8 V", pfet: "PMOS 1.8 V" })[id];
  const n = (id: string) => part(id, { kind: "device", device: "nfet", params: { w: 1, l: 0.15 } });
  assert.equal(selectionTitle([n("m1"), n("m2"), n("m3"), n("m4")], 0, label), "4 NMOS 1.8 V selected");
  assert.equal(selectionTitle([n("m1"), part("m2", { kind: "device", device: "pfet" })], 0, label), "2 devices selected");
  assert.equal(selectionTitle([part("r1", {}), part("r2", {}), part("r3", {})], 0, label), "3 resistors selected");
  assert.equal(selectionTitle([part("r1", {}), part("c1", { kind: "cap" })], 0, label), "2 items selected");
  assert.equal(selectionTitle([n("m1"), n("m2")], 2, label), "4 items selected");

  const isElectrical = (k: Part["kind"]) => !["label", "noconn"].includes(k);
  assert.ok(supportsOffChip({ kind: "res" }, isElectrical));
  assert.ok(!supportsOffChip({ kind: "device" }, isElectrical));
  assert.ok(!supportsOffChip({ kind: "mutual" }, isElectrical));
  assert.ok(!supportsOffChip({ kind: "label" }, isElectrical));

  const cell = { id: "c", name: "top", parts: [n("m1"), { ...n("m2"), paramExprs: { w: "2*wn", l: "lmin" } }, n("m3")], wires: [], sim: {} } as unknown as Cell;
  const next = patchParts(cell, ["m1", "m2"], (p) => withParam(p, "w", 4));
  assert.notEqual(next, cell);
  assert.deepEqual(next.parts.map((p) => p.params?.w), [4, 4, 1]);
  assert.deepEqual(next.parts[1].paramExprs, { l: "lmin" }, "the number replaces the expression of that parameter only");
  assert.equal(next.parts[0].paramExprs, undefined);
  assert.equal(patchParts(cell, ["m1"], () => null), cell, "nothing to change: the same cell, so no undo step");
});
