// Fixes across the app, backends, adapters and checks: the waveform calculator over signals a large
// result has not sent yet, hierarchical cross-probe names, pruning of deleted cells' files, an RF
// port as the AC / noise input, the Xyce and VACASK adapters, DC islands in the checks, and size
// pairs (models that exist only at some W/L combinations).

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkCalcExpr } from "../app/src/ui/waveview.ts";
import { hierarchicalNetName } from "../app/src/model/crossprobe.ts";
import type { ResultSet } from "../app/src/model/results.ts";
import { pruneStaleCells } from "../tools/dev-backend.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { dcIslands, runChecks } from "../core/model/checks.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { inputChoices, simProblems, sourceChoices } from "../core/model/analyses.ts";
import { partPins, type Env } from "../core/model/symbols.ts";
import { defaultSim, type Cell, type Part, type Project } from "../core/model/types.ts";
import { adaptForVacask, adaptForXyce, xyceBehavioralProblem, xyceSwitchModel } from "../core/simulators.ts";
import { fitSizePair, pairedChoices, sizePairProblem } from "../core/device-offer.ts";
import { validateCustomPdk } from "../core/pdk-migrate.ts";
import { loadPdk } from "../core/pdk-node.ts";

const sky = loadPdk("sky130");

// ---------- waveform calculator ----------

function lazySet(): ResultSet {
  const x = Float64Array.from([0, 1, 2]);
  return {
    kind: "tran",
    x: { name: "time", unit: "s", log: false },
    familyName: null,
    variables: ["v(in)", "v(out)", "i(vv1)"],
    families: [{ label: "", value: null, x, columns: new Map([["v(in)", { re: Float64Array.from([0, 1, 2]) }]]), pending: ["v(out)", "i(vv1)"] }],
  };
}

test("calculator: an expression over signals not fetched yet is accepted, and names what to fetch", () => {
  const set = lazySet();
  assert.deepEqual(checkCalcExpr(set, "v(in) - v(out)"), { pending: ["v(out)"] });
  assert.deepEqual(checkCalcExpr(set, "out * 2 + i(vv1)"), { pending: ["v(out)", "i(vv1)"] });
  assert.deepEqual(checkCalcExpr(set, "deriv(in)"), { pending: [] });
  const missing = checkCalcExpr(set, "v(nowhere) + 1");
  assert.ok("error" in missing && /nowhere/.test(missing.error), "a signal the result does not have is refused");
  const syntax = checkCalcExpr(set, "v(in) +");
  assert.ok("error" in syntax, "a syntax error is reported");
  assert.ok("error" in checkCalcExpr(set, "frob(in)"), "an unknown function is reported");
});

// ---------- hierarchical cross-probing ----------

test("cross-probing inside descended blocks plots the hierarchical net", () => {
  assert.equal(hierarchicalNetName([], "out"), "out", "at the top level the name stays");
  assert.equal(hierarchicalNetName([{ instanceName: "X1" }], "Mid"), "xx1.mid");
  assert.equal(hierarchicalNetName([{ instanceName: "1" }, { instanceName: "AMP" }], "out"), "x1.xamp.out");
  assert.equal(hierarchicalNetName([], "X1/mid"), "x1.mid", "a placed layout sub-cell's private net");
});

// ---------- pruning deleted cells ----------

test("a whole-project save removes the files of deleted or renamed cells, and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-prune-"));
  try {
    const cells = join(root, "cells");
    mkdirSync(join(cells, "folder.json"), { recursive: true });
    writeFileSync(join(cells, "amp.cell.json"), "{}");
    writeFileSync(join(cells, "old.cell.json"), "{}");
    writeFileSync(join(cells, "notes.txt"), "keep");
    writeFileSync(join(root, "outside.json"), "keep");
    if (process.platform !== "win32") symlinkSync(join(root, "outside.json"), join(cells, "link.json"));
    pruneStaleCells(root, { "results/amp.json": "{}" });
    assert.ok(existsSync(join(cells, "old.cell.json")), "a save of a few files prunes nothing");
    pruneStaleCells(root, { "project.json": "{}", "cells/amp.cell.json": "{}" });
    assert.ok(existsSync(join(cells, "amp.cell.json")));
    assert.ok(!existsSync(join(cells, "old.cell.json")), "the stale cell file is gone");
    assert.ok(existsSync(join(cells, "notes.txt")));
    assert.ok(lstatSync(join(cells, "folder.json")).isDirectory());
    if (process.platform !== "win32") assert.ok(lstatSync(join(cells, "link.json")).isSymbolicLink(), "links stay");
    assert.ok(existsSync(join(root, "outside.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------- schematic helpers ----------

let nextId = 0;
const part = (kind: Part["kind"], name: string, extra: Partial<Part> = {}): Part => ({ id: `p${nextId++}`, kind, name, x: (nextId % 40) * 200, y: Math.floor(nextId / 40) * 300, rot: 0, flip: false, ...extra }) as Part;
const projectOf = (cell: Cell): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [cell] }) as Project;
const envOf = (cell: Cell): Env => ({ pdk: sky, project: projectOf(cell) });

/** A cell whose pins are joined by name: a label (or a ground / supply symbol) on each pin. */
function wired(parts: Part[], nets: Record<string, string>): Cell {
  const cell: Cell = { id: "c1", name: "t", parts: [...parts], wires: [], sim: defaultSim() };
  const env = envOf(cell);
  for (const p of parts) {
    for (const pin of partPins(p, env)) {
      const net = nets[`${p.name}.${pin.name}`];
      if (net === undefined) continue;
      if (net === "0") cell.parts.push(part("gnd", "", { x: pin.x, y: pin.y }));
      else if (net === "vdd") cell.parts.push(part("vdd", "", { x: pin.x, y: pin.y }));
      else cell.parts.push(part("label", net, { x: pin.x, y: pin.y }));
    }
  }
  return cell;
}

// ---------- RF port as the AC / noise input ----------

test("an RF port can be the AC and noise input: it is offered, gets the unit stimulus, and the noise line names it", () => {
  const p1 = part("port", "P1", { portNum: 1, z0: 50 } as Partial<Part>);
  const r1 = part("res", "R1", { value: 1000 } as Partial<Part>);
  const r2 = part("res", "R2", { value: 10000 } as Partial<Part>);
  const cell = wired([p1, r1, r2], { "P1.p": "in", "P1.n": "0", "R1.p": "in", "R1.n": "out", "R2.p": "out", "R2.n": "0" });
  cell.sim = { ...cell.sim, tran: false, ac: { on: true, input: "P1", scale: "dec", points: 5, start: 1e3, stop: 1e7 }, noise: { on: true, output: "out", input: "P1", scale: "dec", points: 5, start: 1e3, stop: 1e7 } } as Cell["sim"];
  const env = envOf(cell);
  assert.ok(inputChoices(cell, sky).some((c) => c.value === "P1"), "offered as an input");
  assert.ok(!sourceChoices(cell, sky).some((c) => c.value === "P1"), "but not as a DC sweep source");
  assert.deepEqual(simProblems(cell, sky).filter((p) => p.tab === "ac" || p.tab === "noise"), []);
  const { circuit } = toCircuit(cell, env);
  const port = circuit.instances.find((i) => "port" in i && i.id === "P1");
  assert.deepEqual(port && "port" in port ? port.ac : null, { mag: 1, phase: 0 });
  const netlist = buildNetlist(circuit, sky, { corner: "tt" });
  assert.match(netlist, /^VP1 in 0 dc 0 ac 1 0 portnum 1 z0 50$/m);
  assert.match(netlist, /^\.noise v\(out\) VP1 dec 5 1000 10000000$/m);
  // A DC sweep of a port is refused with what to do.
  const dc: Circuit = { ...circuit, analyses: [{ type: "dc", source: "P1", start: 0, stop: 1, step: 0.1 }] };
  assert.throws(() => buildNetlist(dc, sky, { corner: "tt" }), /cannot sweep the RF port "P1"/);
});

// ---------- Xyce and VACASK adapters ----------

test("Xyce: a port keeps its AC stimulus outside S-parameter runs; .op prints; ngspice-only items are reported", () => {
  const ac = adaptForXyce("* t\nVP1 in 0 dc 0 ac 1 30 portnum 1 z0 50\nR1 in 0 50\n.ac dec 5 1e3 1e6\n.end\n");
  assert.match(ac.netlist, /^PP1 in 0 ac 1 30 port=1 z0=50$/m);
  const sp = adaptForXyce("* t\nVP1 in 0 dc 0 ac 1 portnum 1 z0 50\nVP2 out 0 dc 0 portnum 2 z0 50\nR1 in out 50\n.sp dec 5 1e6 1e9 0\n.end\n");
  assert.match(sp.netlist, /^PP1 in 0 port=1 z0=50$/m, ".lin makes its own excitation");

  const op = adaptForXyce("* t\nV1 a 0 dc 1\nR1 a 0 1k\n.op\n.end\n");
  assert.match(op.netlist, /^\.op$/m);
  assert.match(op.netlist, /^\.print dc format=raw v\(\*\) i\(\*\)$/m, "a lone .op writes its values");
  const opTran = adaptForXyce("* t\nV1 a 0 dc 1\nR1 a 0 1k\n.op\n.tran 1n 10n\n.end\n");
  assert.doesNotMatch(opTran.netlist, /^\.print dc/m, "with another analysis, only its print");

  const saved = adaptForXyce("* t\nV1 a 0 dc 1\nR1 a 0 1k\n.save v(a) @r1[i]\n.op\n.end\n");
  assert.ok(saved.warnings.some((w) => /@r1\[i\].*ngspice-only/.test(w)), saved.warnings.join("\n"));

  const sw = adaptForXyce("* t\n.model sw_s1 sw vt=0.5 vh=0.1 ron=1 roff=1e9\nS1 a 0 c 0 sw_s1\nV1 c 0 1\nR1 a 0 1k\n.op\n.end\n");
  assert.match(sw.netlist, /^\.model sw_s1 vswitch von=0\.6 voff=0\.4 ron=1 roff=1000000000$/m);
  assert.ok(sw.warnings.some((w) => /hysteresis/.test(w)));
  assert.equal(xyceSwitchModel(".model m1 nmos level=1"), null);
  assert.match(xyceSwitchModel(".model s sw vt=1 vh=0 ron=10 roff=1meg")!.line, /von=1\.001 voff=0\.999 ron=10 roff=1000000/);

  const b = adaptForXyce("* t\nB1 o 0 V = 2*u(v(a)-1)\nB2 p 0 V = ternary_fcn(v(a) > 1, 1, 0)\nB3 q 0 V = v(a)*2\nV1 a 0 1\n.op\n.end\n");
  // Braced: Xyce reads an unbraced expression only up to its first space.
  assert.match(b.netlist, /^B1 o 0 V=\{2\*stp\(v\(a\)-1\)\}$/m);
  assert.match(b.netlist, /^B2 p 0 V=\{ternary_fcn\(v\(a\) > 1, 1, 0\)\}$/m);
  assert.ok(b.warnings.some((w) => /B1: u\(\) → stp\(\) was rewritten/.test(w)));
  assert.ok(b.warnings.some((w) => /B2: ternary_fcn\(\) is ngspice-only/.test(w)));
  assert.ok(!b.warnings.some((w) => /B3/.test(w)));
  assert.equal(xyceBehavioralProblem("B9 a 0 I = v(a)/1k"), null);
});

test("VACASK: the AC phase is kept; .pz and elements its ngspice reader does not read are reported", () => {
  const r = adaptForVacask("* t\nV1 in 0 dc 0 ac 1 45\nV2 in2 0 dc 0 ac 2\nR1 in 0 1k\nS1 a 0 c 0 swm\nH1 b 0 V1 10\nK1 L1 L2 0.9\n.pz in 0 out 0 vol pz\n.ac dec 5 1 1k\n.end\n");
  assert.match(r.netlist, /^V1 in 0 dc 0 ac 1 45$/m);
  assert.match(r.netlist, /^V2 in2 0 dc 0 ac 2$/m);
  assert.match(r.netlist, /^H1 b 0 V1 10$/m);
  assert.ok(r.warnings.some((w) => /\.pz is not run on VACASK/.test(w)));
  assert.ok(r.warnings.some((w) => /S1 \(voltage-controlled switch\) is not read/.test(w)));
  assert.ok(r.warnings.some((w) => /K1 \(mutual inductance\) is not read/.test(w)));
  assert.doesNotMatch(r.netlist, /^S1 |^K1 /m);
});

// ---------- DC islands ----------

test("a group of nets with no DC path to ground or a source is an error; a biased one is fine", () => {
  const nmos = sky.devices.find((d) => d.kind === "nmos")!;
  const m1 = part("device", "M1", { device: nmos.id } as Partial<Part>);
  const r1 = part("res", "R1", { value: 1e3 } as Partial<Part>);
  const c1 = part("cap", "C1", { value: 1e-12 } as Partial<Part>);
  const nets = { "M1.d": "vdd", "M1.g": "g", "M1.s": "0", "M1.b": "0", "R1.p": "g", "R1.n": "mid", "C1.p": "mid", "C1.n": "0" };
  const floating = wired([m1, r1, c1], nets);
  const env = envOf(floating);
  const islands = dcIslands(floating, connectivity(floating, env), env);
  assert.equal(islands.length, 1);
  assert.deepEqual(islands[0].nets.map((n) => n.name).sort(), ["g", "mid"]);
  assert.deepEqual(islands[0].parts.map((p) => p.name), ["R1"]);
  const issue = runChecks(floating, env).find((i) => i.id.startsWith("dc-island-"));
  assert.ok(issue && issue.severity === "error" && issue.stopsSimulation, "reported as an error that stops the run");
  assert.match(issue.title, /no DC path to ground or a source/);
  assert.match(issue.fix, /through a resistor/);

  // A resistor from the capacitor's node to ground gives the group its DC voltage.
  const r2 = part("res", "R2", { value: 1e6 } as Partial<Part>);
  const biased = wired([m1, r1, c1, r2], { ...nets, "R2.p": "mid", "R2.n": "0" });
  const env2 = envOf(biased);
  assert.deepEqual(dcIslands(biased, connectivity(biased, env2), env2), []);
  // So does a cell pin (the drawing is a block; the parent sets the voltage).
  const pin = part("pin", "bias", { dir: "in" } as Partial<Part>);
  const asBlock = wired([m1, r1, c1, pin], { ...nets, "bias.p": "mid" });
  const env3 = envOf(asBlock);
  assert.deepEqual(dcIslands(asBlock, connectivity(asBlock, env3), env3), []);
});

// ---------- size pairs ----------

const native = sky.devices.find((d) => d.sizePairs)!;

test("size pairs: SKY130's native transistors list their modelled W/L pairs; any other pair is refused", () => {
  assert.ok(native, "SKY130 declares size pairs on a native transistor");
  for (const id of ["nfet_03v3_nvt", "nfet_05v0_nvt"]) {
    const dev = sky.devices.find((d) => d.id === id)!;
    assert.deepEqual(dev.sizePairs?.params, ["w", "l"], id);
    assert.equal(sizePairProblem(sky, id, {}), null, `${id}: the defaults pair`);
  }
  assert.equal(sizePairProblem(sky, "nfet_03v3_nvt", { w: 0.42, l: 0.8 }), null);
  const off = sizePairProblem(sky, "nfet_03v3_nvt", { w: 10, l: 0.8 });
  assert.match(off!, /not modelled at Width 10 µm with Length 0\.8 µm/);
  assert.match(off!, /With Width 10 µm, choose Length 0\.5 µm/);
  assert.deepEqual(pairedChoices(sky, "nfet_03v3_nvt", "l", { w: 0.42 }), [0.5, 0.6, 0.8]);
  assert.deepEqual(pairedChoices(sky, "nfet_03v3_nvt", "w", { l: 0.8 }), [0.42]);
  assert.equal(pairedChoices(sky, "nfet_01v8", "w", {}), undefined, "devices without pairs take any combination");
  assert.deepEqual(fitSizePair(sky, "nfet_03v3_nvt", { w: 10, l: 0.6 }, "w"), { w: 10, l: 0.5 }, "the other size moves to the nearest pair");
  assert.deepEqual(fitSizePair(sky, "nfet_05v0_nvt", { w: 1, l: 25 }, "w"), { w: 1, l: 25 });
  assert.deepEqual(fitSizePair(sky, "nfet_05v0_nvt", { w: 10, l: 25 }, "w"), { w: 10, l: 4 });

  // The checks stop the run, with the pairs.
  const m1 = part("device", "M1", { device: "nfet_03v3_nvt", params: { w: 10, l: 0.8, m: 1 } } as Partial<Part>);
  const cell = wired([m1], { "M1.d": "vdd", "M1.g": "vdd", "M1.s": "0", "M1.b": "0" });
  const issue = runChecks(cell, envOf(cell)).find((i) => i.id === `sizepair-${m1.id}`);
  assert.ok(issue && issue.severity === "error" && issue.stopsSimulation, "an error that stops the run");
  m1.params = { w: 0.42, l: 0.8, m: 1 };
  assert.ok(!runChecks(cell, envOf(cell)).some((i) => i.id.startsWith("sizepair-")));
});

test("size pairs: the package validator checks them", () => {
  const raw = JSON.parse(JSON.stringify(sky)) as Record<string, unknown> & { devices: Record<string, unknown>[] };
  const dev = raw.devices.find((d) => d.id === native.id)!;
  dev.sizePairs = { params: ["w", "q"], pairs: [[1, 0.5], [3, 0.5]] };
  const r = validateCustomPdk(raw);
  assert.ok(!r.ok);
  const errors = r.ok ? [] : r.errors;
  assert.ok(errors.some((e) => /sizePairs\.params: the device has no parameter "q"/.test(e)), errors.join("\n"));
  dev.sizePairs = { params: ["w", "l"], pairs: [[3, 0.5]] };
  const r2 = validateCustomPdk(raw);
  const errors2 = r2.ok ? [] : r2.errors;
  assert.ok(errors2.some((e) => /w 3 in \[3, 0\.5\] is not one of its choices/.test(e)), errors2.join("\n"));
  assert.ok(errors2.some((e) => /the defaults w 1 and l .* are not one of the pairs/.test(e)), errors2.join("\n"));
});
