// Fixes from taking a 2.4 GHz SiGe receiver front end on IHP SG13G2 through MCP and the CLI: an
// HBT cascode LNA (optimized, PDK passives, generated layout, PEX), a spiral from the RF PCells
// through FastHenry back into the schematic, the LC VCO's phase noise and the PA's load-pull.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { fastHenryDc, fastHenryDeckDc, withDcPoint } from "../core/em-job.ts";
import type { FastHenryImpedance } from "../core/em-extract.ts";
import { buildNetlist } from "../core/netlist.ts";
import { opPlan } from "../core/oppoint.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { comparePrePost, deviceAnchors, effectiveNetResistance, extractParasiticSubckt, specDirections } from "../core/pex.ts";
import { computeFastNetParasitics } from "../core/pex-budget.ts";
import { extractLayout, generateLayoutFromCell } from "../core/layout.ts";
import { transientPhaseNoise } from "../core/rf-phase-noise.ts";
import { formatTouchstone, synthesizeTouchstoneSubckt, type TouchstoneData } from "../core/touchstone.ts";
import { runChecks } from "../core/model/checks.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";
import { readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import type { Project } from "../core/model/types.ts";

const ihp = loadPdk("ihp-sg13g2");
const empty = (): Project => ({ format: "latchworks.project/0", name: "rf", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] });

function cellOf(ops: PatchOp[], name = "c") {
  const r = patchProject(empty(), name, ops, ihp, { allowErrors: true, createIfMissing: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  return { project: r.project, cell: r.project.cells.find((c) => c.name === name)! };
}

test("an IHP HBT's multiplier is m parallel copies in the netlist (its model ignores m), and its op current is the sum of the copies", () => {
  const { project, cell } = cellOf([
    { op: "add_device", name: "Q1", device: "npn13G2", params: { nx: 1, m: 3 }, connections: { c: "c", b: "b", e: "0", s: "0" } },
    { op: "add_part", kind: "vsource", name: "VC", props: { dc: 1 }, connections: { p: "c", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VB", props: { dc: 0.85 }, connections: { p: "b", n: "0" } },
  ]);
  const circuit = toCircuit(cell, { pdk: ihp, project }).circuit;
  const lines = buildNetlist(circuit, ihp).split("\n").filter((l) => /npn13G2\b/.test(l) && /^X/.test(l));
  assert.deepEqual(lines.map((l) => l.split(" ")[0]), ["XQ1", "XQ1__2", "XQ1__3"]);
  for (const l of lines) assert.match(l, / m=1$/);
  const q = opPlan(circuit, ihp).entries.find((e) => e.path === "Q1")!;
  const ic = q.values.find(([k]) => k === "ic")![1];
  const vbe = q.values.find(([k]) => k === "vbe")![1];
  // Summed over every copy, each from its own element (a Monte Carlo run varies them apart).
  assert.equal(ic, "(abs(ic)) + (abs(ic__c2)) + (abs(ic__c3))");
  assert.equal(q.vars.ic__c3, "@q.xq1__3.qnpn13g2[ic]");
  assert.equal(vbe, "vbe");
  // A MOSFET's m is the model's own: one line.
  const mos = cellOf([{ op: "add_device", name: "M1", device: "sg13_lv_nmos", params: { m: 3 }, connections: { d: "d", g: "d", s: "0", b: "0" } }]);
  const net = buildNetlist(toCircuit(mos.cell, { pdk: ihp, project: mos.project }).circuit, ihp);
  assert.equal(net.split("\n").filter((l) => /^XM1/.test(l)).length, 1);
});

test("over-voltage on a bipolar ignores its substrate pin: a cascode HBT's collector may sit above BVceo from the substrate", () => {
  const { project, cell } = cellOf([{ op: "add_device", name: "Q2", device: "npn13G2", params: { nx: 1 }, connections: { c: "out", b: "vcas", e: "x", s: "0" } }]);
  const circuit = toCircuit(cell, { pdk: ihp, project }).circuit;
  const lint = (v: Record<string, number>) => runAnalogLint({ circuit, pdk: ihp, netVoltages: v }).findings.filter((f) => f.rule === "soa-dc-vmax");
  assert.deepEqual(lint({ out: 2, vcas: 1.5, x: 0.67, "0": 0 }), []);
  assert.equal(lint({ out: 2.5, vcas: 1.5, x: 0.2, "0": 0 }).length, 1, "a C-E voltage over the rating is still flagged");
  // The isolation junction has a rating of its own (by default the package's highest supply
  // maximum, 3.6 V on IHP) and must never be forward-biased.
  const sub = (v: Record<string, number>) => runAnalogLint({ circuit, pdk: ihp, netVoltages: v }).findings.filter((f) => f.rule === "soa-dc-vsub" || f.rule === "soa-dc-sub-fwd").map((f) => [f.rule, f.severity]);
  assert.deepEqual(sub({ out: 2, vcas: 1.5, x: 0.67, "0": 0 }), []);
  assert.deepEqual(sub({ out: 4.5, vcas: 4, x: 3.2, "0": 0 }), [["soa-dc-vsub", "error"]]);
  const sunk = cellOf([{ op: "add_device", name: "Q3", device: "npn13G2", params: { nx: 1 }, connections: { c: "out", b: "b", e: "e", s: "vsub" } }]);
  const lintSunk = (v: Record<string, number>) => runAnalogLint({ circuit: toCircuit(sunk.cell, { pdk: ihp, project: sunk.project }).circuit, pdk: ihp, netVoltages: v }).findings.filter((f) => f.rule === "soa-dc-sub-fwd").map((f) => f.severity);
  assert.deepEqual(lintSunk({ out: 0, b: 0.2, e: 0, vsub: 0.7 }), ["error"]);
  assert.deepEqual(lintSunk({ out: 0.5, b: 0.2, e: 0, vsub: 0 }), []);
});

test("pre- against post-layout: a spec's limit says which way is worse, so a gain that drops is a degradation", () => {
  const specs = [
    { name: "S21", kind: "gain_at", min: 15 },
    { name: "NF", kind: "sp_nf", max: 2.5 },
    { name: "K", kind: "sp_k", min: 1 },
    { name: "Ripple", kind: "pkpk" },
    { name: "IIP3", kind: "hb_iip3", min: -20, max: 10 },
  ];
  const dirs = specDirections(specs);
  assert.deepEqual(dirs, { S21: true, NF: false, K: true, IIP3: true });
  const c = comparePrePost({ S21: 21.5, NF: 1.3, K: 194 }, { S21: 1.6, NF: 6.6, K: 17.8 }, { higherIsBetter: dirs });
  assert.deepEqual(Object.fromEntries(c.rows.map((r) => [r.name, r.worse])), { S21: true, NF: true, K: true });
});

test("a block made only of passives between its pins needs no ground of its own", () => {
  const coil = cellOf([
    { op: "add_part", kind: "ind", name: "L1", props: { value: "3n" }, connections: { p: "p", n: "n" } },
    { op: "add_part", kind: "pin", name: "p", props: { dir: "inout" } },
    { op: "add_part", kind: "pin", name: "n", props: { dir: "inout" } },
  ]);
  assert.equal(runChecks(coil.cell, { pdk: ihp, project: coil.project }).some((i) => i.id === "no-ground"), false);
  const driven = cellOf([
    { op: "add_part", kind: "vsource", name: "V1", props: { dc: 1 }, connections: { p: "p", n: "n" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: "1k" }, connections: { p: "p", n: "n" } },
    { op: "add_part", kind: "pin", name: "p", props: { dir: "inout" } },
  ]);
  assert.equal(runChecks(driven.cell, { pdk: ihp, project: driven.project }).some((i) => i.id === "no-ground"), true);
});

/** A 2-port series inductor with resistance, sampled from `fmin`. */
function seriesCoil(freqs: number[], rOhm = 3, lH = 3.5e-9): TouchstoneData {
  const z0 = 50;
  const matrix = freqs.map((f) => {
    const z = { re: rOhm, im: 2 * Math.PI * f * lH };
    // Series Z between two ground-referenced ports: S11 = Z/(Z+2z0), S21 = 2z0/(Z+2z0).
    const d = { re: z.re + 2 * z0, im: z.im };
    const m = d.re * d.re + d.im * d.im;
    const s11 = { re: (z.re * d.re + z.im * d.im) / m, im: (z.im * d.re - z.re * d.im) / m };
    const s21 = { re: (2 * z0 * d.re) / m, im: (-2 * z0 * d.im) / m };
    return [[s11, s21], [s21, s11]];
  });
  return { version: "1.1", ports: 2, parameter: "S", z0, freq: freqs, matrix, comments: [], freqUnit: "GHZ", format: "RI" } as TouchstoneData;
}

test("an S-parameter model makes no noise of its own (its realization resistors were thermal sources: NF 160 dB) and says when its DC is extrapolated", () => {
  const freqs = Array.from({ length: 11 }, (_, i) => 0.5e9 * Math.pow(20, i / 10));
  const r = synthesizeTouchstoneSubckt(seriesCoil(freqs), "coil");
  assert.equal(r.subckt.split("\n").filter((l) => /^R/i.test(l)).length, 0, "no resistor elements");
  assert.match(r.subckt, /^GRu1 q1 n1 q1 n1 0\.02$/m);
  assert.ok(r.warnings.some((w) => /extrapolation/.test(w)));
  const withDc = synthesizeTouchstoneSubckt(seriesCoil([0, ...freqs]), "coil");
  assert.ok(!withDc.warnings.some((w) => /extrapolation/.test(w)));
});

test("a FastHenry network's DC point is each branch's resistance with no shunt", () => {
  const fh = { freq: [0.5e9, 1e9], z: [[[{ re: 3.1, im: 11 }]], [[{ re: 3.3, im: 22 }]]], ports: [{ name: "P1" }] } as unknown as FastHenryImpedance;
  const job = { ports: [{ plus: "p", minus: "n" }], terminals: ["p", "n"], z0: 50 };
  const s = fastHenryDc(fh, job as never);
  // 3.1 Ω between two 50 Ω ports.
  assert.ok(Math.abs(s[0][0].re - 3.1 / 103.1) < 1e-9 && Math.abs(s[0][0].im) < 1e-12);
  assert.ok(Math.abs(s[1][0].re - 100 / 103.1) < 1e-9);
  // With the deck, DC comes from its segments (exact), not the lowest frequency (skin effect).
  const deck = [
    "* two segments in series, a via link and a shorted loop with no port", ".units um", ".default sigma=58",
    "N1 x=0 y=0 z=0", "N2 x=100 y=0 z=0", "N3 x=100 y=0 z=2",
    "E1 N1 N2 w=10 h=1", "E2 N2 N3 w=2 h=2 sigma=0.5",
    "N4 x=0 y=50 z=0", "N5 x=50 y=50 z=0", "E3 N4 N5 w=5 h=1", "E4 N5 N4 w=5 h=1",
    ".external N1 N3 P1", ".freq fmin=1e9 fmax=1e10 ndec=1", ".end",
  ].join("\n");
  const r = fastHenryDeckDc(deck)!;
  // 100/(58·10·1) + 2/(0.5·2·2) Ω.
  assert.ok(Math.abs(r.r[0][0] - (100 / 580 + 1)) < 1e-9, String(r.r[0][0]));
  const exact = fastHenryDc(fh, { ...job, files: [{ name: "coil.inp", content: deck }] } as never);
  assert.ok(Math.abs(exact[0][0].re - r.r[0][0] / (r.r[0][0] + 100)) < 1e-9);
  const ts = withDcPoint(seriesCoil([0.5e9, 1e9]), s);
  assert.deepEqual(ts.freq, [0, 0.5e9, 1e9]);
  assert.equal(withDcPoint(ts, s).freq.length, 3, "a point at 0 Hz is not added twice");
});

test("phase noise says when an offset the caller asked for lies outside the result, and how much longer to simulate", () => {
  const f0 = 1e9, dt = 1 / (f0 * 40), n = 40 * 400;
  const time = Float64Array.from({ length: n }, (_, i) => i * dt);
  let phase = 0;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5);
  const wave = Float64Array.from({ length: n }, () => {
    phase += 2 * Math.PI * f0 * dt + 1e-4 * rnd();
    return Math.sin(phase);
  });
  const r = transientPhaseNoise(time, wave, { offsets: [1e3, 1e7] });
  const w = r.warnings.find((x) => /^No L at/.test(x));
  assert.ok(w, r.warnings.join(" | "));
  assert.match(w!, /1\.00e\+3/);
  assert.match(w!, /simulate about [\d.]+× longer/);
  assert.equal(transientPhaseNoise(time, wave).warnings.some((x) => /^No L at/.test(x)), false, "the default offsets do not warn");
});

test("MCP experiments are kept in the project folder, so the next server process can compare and promote them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lw-exp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let id = 1;
  const call = async (server: McpServer, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "experiment", arguments: args } })) as { result: { structuredContent?: any; content: { text?: string }[]; isError?: boolean } };
    assert.ok(!r.result.isError, r.result.content[0]?.text);
    return r.result.structuredContent ?? JSON.parse(r.result.content[0].text!);
  };
  const first = await createMcpServer({ projectDir: dir, pdk: "ihp-sg13g2", log: () => {} });
  await call(first, { action: "fork", name: "wide-coil", note: "8 µm turns" });
  await first.close();
  assert.ok(existsSync(join(dir, ".latchworks", "experiments", "wide-coil.json")));
  assert.match(readFileSync(join(dir, ".latchworks", ".gitignore"), "utf8"), /^\*$/m);
  const second = await createMcpServer({ projectDir: dir, pdk: "ihp-sg13g2", log: () => {} });
  t.after(() => second.close());
  const listed = await call(second, { action: "list" });
  assert.deepEqual(listed.experiments.map((e: { name: string; note?: string }) => [e.name, e.note]), [["wide-coil", "8 µm turns"]]);
  await call(second, { action: "drop", name: "wide-coil" });
  assert.equal(existsSync(join(dir, ".latchworks", "experiments", "wide-coil.json")), false);
});

test("MCP rf_layout draws a spiral as a cell of its own and em_extract puts its physical model into the LNA's schematic, wired", async (t) => {
  const project = empty();
  const lna = cellOf([
    { op: "add_part", kind: "res", name: "R1", props: { value: "50" }, connections: { p: "rfin", n: "0" } },
    { op: "add_part", kind: "pin", name: "rfin", props: { dir: "in" } },
  ], "lna");
  project.cells = lna.project.cells;
  const server = await createMcpServer({ project, log: () => {} });
  t.after(() => server.close());
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } })) as { result: { structuredContent?: any; content: { text?: string }[]; isError?: boolean } };
    return { error: r.result.isError ? r.result.content[0]?.text : undefined, json: r.result.structuredContent ?? (r.result.isError ? null : JSON.parse(r.result.content[0].text!)) };
  };
  const drawn = await call("rf_layout", { cell: "Lg", kind: "inductor", turns: 3.5, innerDiameterUm: 80, widthUm: 8, save: true });
  assert.equal(drawn.error, undefined, drawn.error);
  assert.match(drawn.json.readout, /L ≈ [\d.]+ nH/);
  assert.deepEqual(drawn.json.ports, ["p", "n"]);
  assert.equal(drawn.json.drc.violations, 0, JSON.stringify(drawn.json.drc));
  assert.ok(server.store.read().cells.find((c) => c.name === "Lg")?.layout, "saved as the new cell's layout");
  const unknown = await call("rf_layout", { cell: "Lg", kind: "inductor", turnz: 3 });
  assert.match(unknown.error ?? "", /turnz/, "a mistyped key is refused");

  const em = await call("em_extract", { cell: "Lg", solver: "rlc", fStartGhz: 0.5, fStopGhz: 10, insertInto: "lna", connections: { p: "rfin", n: "gate" } });
  assert.equal(em.error, undefined, em.error);
  assert.ok(em.json.sweep.points.length > 5 && em.json.sweep.peakQ > 2);
  assert.equal(em.json.inserted.kind, "extsubckt");
  const after = server.store.read();
  const lib = after.libraries?.find((l) => l.name === em.json.inserted.block || after.cells.find((c) => c.name === "lna")!.parts.some((p) => p.subcktId === l.id));
  assert.ok(lib && /^R/m.test(lib.raw) && /^L/m.test(lib.raw), "real R and L elements");
  const cell = after.cells.find((c) => c.name === "lna")!;
  const net = buildNetlist(toCircuit(cell, { pdk: ihp, project: after }).circuit, ihp);
  assert.match(net, new RegExp(`^X${em.json.inserted.block} rfin gate ${lib!.name}`, "mi"));
  // Again: the same block is refreshed, not a second one.
  const again = await call("em_extract", { cell: "Lg", solver: "rlc", insertInto: "lna" });
  assert.equal(again.json.inserted.block, em.json.inserted.block);
  assert.equal(server.store.read().cells.find((c) => c.name === "lna")!.parts.filter((p) => p.kind === "extsubckt").length, 1);
  assert.equal(server.store.read().libraries!.length, 1);

  const framed = await call("rf_layout", { action: "probe_frame", cell: "Lg", signalsW: ["p"], signalsE: ["n"] });
  assert.equal(framed.error, undefined, framed.error);
  assert.ok(framed.json.sizeUm[0] > drawn.json.sizeUm[0]);
});

test("a noise analysis through an S-parameter block warns that the block is noiseless and says to use the physical model", () => {
  const ts = formatTouchstone(seriesCoil(Array.from({ length: 6 }, (_, i) => 1e9 * (i + 1))));
  const { project, cell } = cellOf([
    { op: "add_part", kind: "sparam", name: "S1", props: { touchstone: ts, touchstoneName: "coil.s2p", ports: 2 }, connections: { p1: "a", p2: "b" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: "50" }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "res", name: "R2", props: { value: "50" }, connections: { p: "b", n: "0" } },
  ]);
  const warn = (c: typeof cell) => runChecks(c, { pdk: ihp, project }).find((i) => i.id === "sparam-noiseless");
  assert.equal(warn(cell), undefined, "no noise analysis, no warning");
  const noisy = { ...cell, sim: { ...cell.sim, noise: { on: true, output: "b", input: "V1", scale: "dec", points: 10, start: 1e6, stop: 1e9 } } } as typeof cell;
  const w = warn(noisy);
  assert.ok(w, "warned");
  assert.match(w!.title, /S1 is an S-parameter block: noiseless/);
  assert.match(w!.fix, /em_extract model=physical/);
});

test("CLI rf draws a spiral as a new cell and em --insert puts its physical model into another cell, wired", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lw-rf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lnaProject = cellOf([{ op: "add_part", kind: "res", name: "R1", props: { value: "50" }, connections: { p: "rfin", n: "0" } }], "lna").project;
  const both = patchProject(lnaProject, "lna2", [{ op: "add_part", kind: "res", name: "R1", props: { value: "50" }, connections: { p: "rfin", n: "0" } }], ihp, { allowErrors: true, createIfMissing: true });
  writeProjectDir(dir, both.project);
  const drawn = await runCli(["rf", dir, "--cell", "Lg", "--kind", "inductor", "--turns", "3.5", "--inner", "80", "--width", "8", "--save", "--json"]);
  assert.equal(drawn.code, 0, drawn.stderr + drawn.stdout);
  const out = JSON.parse(drawn.stdout);
  assert.deepEqual(out.ports, ["p", "n"]);
  assert.match(out.readout, /nH/);
  assert.ok(readProjectDir(dir).cells.find((c) => c.name === "Lg")?.layout);
  const bad = await runCli(["rf", dir, "--cell", "Lg", "--kind", "coil"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr + bad.stdout, /kind takes inductor/);
  const em = await runCli(["em", dir, "--cell", "Lg", "--solver", "rlc", "--insert", "lna", "--connect", "p=rfin,n=gate", "--json"]);
  assert.equal(em.code, 0, em.stderr + em.stdout);
  assert.match(JSON.parse(em.stdout).inserted, /^lna\/X1 \(physical/);
  const p = readProjectDir(dir);
  const lna = p.cells.find((c) => c.name === "lna")!;
  const net = buildNetlist(toCircuit(lna, { pdk: ihp, project: p }).circuit, ihp);
  assert.match(net, /^XX1 rfin gate Lg$/m);
  assert.doesNotMatch(JSON.parse(em.stdout).inserted, /not wired yet/);
  // Inserted again without --connect: the block is refreshed in place and keeps its wiring.
  const again = await runCli(["em", dir, "--cell", "Lg", "--solver", "rlc", "--insert", "lna", "--json"]);
  assert.equal(again.code, 0, again.stderr + again.stdout);
  assert.doesNotMatch(JSON.parse(again.stdout).inserted, /not wired yet/, "a refreshed block is still wired");
  // Into a cell that has none yet, unwired: say which pins to wire and how.
  const fresh = await runCli(["em", dir, "--cell", "Lg", "--solver", "rlc", "--insert", "lna2", "--json"]);
  assert.equal(fresh.code, 0, fresh.stderr + fresh.stdout);
  assert.match(JSON.parse(fresh.stdout).inserted, /its pins p, n are not wired yet: connect X\d+\.p, X\d+\.n .*--connect p=<net>,n=<net>/);
  assert.equal((await runCli(["em", dir, "--cell", "Lg", "--solver", "rlc", "--connect", "p=a"])).code, 2, "--connect without --insert");
});

test("net resistance: a device's copies are reached each at its own place, and a resistor's own poly head is not the net's", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const tech = pdk.layout!.parasitics as Parameters<typeof effectiveNetResistance>[3];
  // A 20 µm metal-1 wire 1 µm wide (20 squares), and an island of poly that only a contact joins.
  const wire = [0, 10000].map((x, k) => ({ shape: `w${k}`, layer: "MET1" as const, box: { x1: x, y1: 0, x2: x + 10000, y2: 1000 } }));
  const head = { shape: "h", layer: "POLY" as const, box: { x1: 30000, y1: 0, x2: 30400, y2: 2000 } };
  const ends = [{ x: 0, y: 500 }, { x: 20000, y: 500 }];
  const rWire = effectiveNetResistance(wire, [], ends, tech);
  assert.ok(rWire > 0.75 * 20 * tech!.layers!.MET1!.sheetRes! && rWire <= 20 * tech!.layers!.MET1!.sheetRes!, String(rWire));
  assert.equal(effectiveNetResistance([...wire, head], [], ends, tech), rWire, "the head holds no terminal: its resistance is the resistor's");
  // Two copies drawn apart are anchored each in its own outline, a transistor at its middle alone.
  const a = { x1: 0, y1: 0, x2: 1000, y2: 1000 }, b = { x1: 9000, y1: 0, x2: 10000, y2: 1000 };
  assert.deepEqual(deviceAnchors({ kind: "npn", bbox: { x1: 0, y1: 0, x2: 10000, y2: 1000 }, parts: [a, b] }).map((p) => [p.x, p.y, p.metal]), [[500, 500, true], [9500, 500, true]]);
  assert.deepEqual(deviceAnchors({ kind: "nmos", bbox: a }), [{ x: 500, y: 500 }]);
  assert.deepEqual(deviceAnchors({ kind: "nmos", bbox: a }, "gate"), [{ x: 500, y: 500, layer: "POLY" }], "a gate is reached on its poly");
  assert.deepEqual(deviceAnchors({ kind: "pmos", bbox: a }, "drain"), [{ x: 500, y: 500 }]);

  // The HBT LNA stage: Q1 at m = 2 is two cells, one extracted device with both outlines.
  const ops: PatchOp[] = [
    { op: "add_device", name: "Q1", device: "npn13G2", params: { nx: 1, m: 2 }, connections: { c: "out", b: "in", e: "e", s: "0" } },
    { op: "add_device", name: "R1", device: "rsil", params: { w: 2, l: 4 }, connections: { p: "e", n: "0", b: "0" } },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
  ];
  const r = patchProject(empty(), "lna", ops, pdk, { createIfMissing: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === "lna")!;
  const layout = generateLayoutFromCell(toCircuit(cell, { pdk, project: r.project }).circuit, { pdk });
  const q1 = extractLayout(layout).devices.find((d) => d.tag === "Q1")!;
  assert.equal(q1.m, 2);
  assert.equal(q1.parts?.length, 2);
  // Emitter: the routing and the single vias (9 Ω each) from each copy's pin, not R1's 35 Ω head.
  const re = computeFastNetParasitics(layout, tech, { stateless: true }).nets.e.r;
  assert.ok(re > 20 && re < 60, String(re));
});

test("a latch's cross-coupled nets each reach their own gate bars: the net that is also a drain nearby is not cut short", () => {
  // The StrongARM's outp drives M3's and M5's gates and is M4's and M6's drain; in modgens with
  // dummies its gate bar runs far from those drains. Anchored on the nearest metal, outp landed on
  // the drain's strap and left its bar out (32 Ω against outn's 2.6 kΩ on SKY130).
  const groups = [["M1", "M2"], ["M3", "M4"], ["M5", "M6"]].map((devices, k) => ({ id: `MG${k + 1}`, kind: "matched-group" as const, devices, pattern: "common-centroid-1d" as const, dummies: true }));
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const project = templateProject("strongarm", pdk);
    const cell = project.cells[0];
    const { circuit } = toCircuit(cell, { pdk, project });
    const layout = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, layoutConstraints: groups });
    const r = Object.fromEntries(extractParasiticSubckt(circuit, layout, { pdk }).nets.map((n) => [n.net, n.r]));
    assert.ok(r.outp > 0.4 * r.outn && r.outn > 0.4 * r.outp, `${id}: outp ${r.outp} Ω, outn ${r.outn} Ω`);
  }
});
