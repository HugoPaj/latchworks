// Unit tests for the engine-robustness and differentiator features: pluggable simulator
// back-ends (Xyce / VACASK netlist adaptation, harmonic balance), the gm/ID sizing
// assistant, PDK migration and the custom PDK validator, and the starter circuit library.
// No simulator is run here; see differentiators-engine.test.ts for that.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildNetlist } from "../core/netlist.ts";
import { buildAnalyticalGmidTable, clampParam, interpolateGmid, inversionRegion, mosDevices, sizeFromGmid, usableBranch } from "../core/gmid.ts";
import { fingerKey } from "../core/pdk.ts";
import { COMMUNITY_PDK_PRESETS, mapCorner, mapSupply, matchDevice, migrateProjectPdk, presetJson, validateCustomPdk } from "../core/pdk-migrate.ts";
import { findDevice, type Pdk } from "../core/pdk.ts";
import { listPdkIds, loadPdk, pdksDir } from "../core/pdk-node.ts";
import { adaptForVacask, adaptForXyce, buildHarmonicBalanceDirective, joinContinuations, listSimulators, normalizeVacaskRawPlots, runOnEngine, SIMULATORS, simulatorAdapter, vacaskAnalyses, vacaskEmbeddedFiles, type Plot } from "../core/simulators.ts";
import { integrateDensity } from "../core/simulator-vacask.ts";
import { simProblems } from "../core/model/analyses.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { Env } from "../core/model/symbols.ts";
import { createTemplateCell, freeCellName, STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import type { Cell, Project } from "../core/model/types.ts";

const ids = listPdkIds();
const pdks = Object.fromEntries(ids.map((id) => [id, loadPdk(id)])) as Record<string, Pdk>;
const first = pdks[ids[0]];

const projectOf = (pdk: Pdk, cells: Cell[]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const envOf = (project: Project, pdk: Pdk): Env => ({ pdk, project });

// ---------- simulators ----------

function inverterNetlist(pdk: Pdk, sim?: Partial<Cell["sim"]>) {
  const cell = inverterCell(pdk);
  const c: Cell = { ...cell, sim: { ...cell.sim, ...sim } };
  const project = projectOf(pdk, [c]);
  return buildNetlist(toCircuit(c, envOf(project, pdk)).circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
}

test("harmonic-balance directive lists the tones and their harmonics", () => {
  assert.deepEqual(buildHarmonicBalanceDirective([1e9]), [".hb 1000000000", ".options hbint numfreq=7"]);
  assert.deepEqual(buildHarmonicBalanceDirective([1e9], { method: "hb", startupPeriods: 3 }), [".hb 1000000000", ".options hbint numfreq=7 tahb=2"]);
  assert.deepEqual(buildHarmonicBalanceDirective([{ freq: 2.4e9, harmonics: 9 }, { freq: 2.41e9, harmonics: 3 }], { startupPeriods: 2, method: "tahb" }), [
    ".hb 2400000000 2410000000",
    ".options hbint numfreq=9,3 startupperiods=2 tahb=1",
  ]);
  assert.throws(() => buildHarmonicBalanceDirective([]), /at least one tone/);
  assert.throws(() => buildHarmonicBalanceDirective([-1]), /above zero/);
  assert.throws(() => buildHarmonicBalanceDirective([{ freq: 1e6, harmonics: 0 }]), /whole number/);
});

test("Xyce adaptation: prints, options, uic, temperature, no ngspice-only lines", () => {
  const nl = inverterNetlist(first, { uic: true, options: { reltol: 1e-4, gmin: 1e-13 } });
  const { netlist, warnings, engine } = adaptForXyce(nl);
  assert.equal(engine, "xyce");
  assert.match(netlist, /^\.print tran format=raw v\(\*\) i\(\*\)$/m);
  assert.match(netlist, /^\.tran .* noop$/m, "uic becomes noop");
  assert.doesNotMatch(netlist, /\buic\b/);
  assert.doesNotMatch(netlist, /^\.save/m);
  assert.doesNotMatch(netlist, /^\.probe/m);
  assert.match(netlist, /^\.options device temp=27$/m);
  assert.match(netlist, /^\.options device gmin=1e-13$/m);
  assert.match(netlist, /^\.options timeint reltol=0\.0001$/m);
  assert.equal(netlist.trim().split("\n").at(-1), ".end");
  assert.equal(netlist.match(/^\.end$/gm)?.length, 1);
  assert.ok(Array.isArray(warnings));
  // The device lines and model libraries are carried over untouched.
  for (const line of nl.split("\n").filter((l) => /^X|^\.lib|^\.include/i.test(l))) assert.ok(netlist.includes(line), line);
});

test("Xyce adaptation: S-parameter ports and harmonic balance", () => {
  const nl = [
    "* rf",
    "VP1 in 0 dc 0 ac 1 portnum 1 z0 50",
    "VP2 out 0 dc 0 portnum 2 z0 75",
    "R1 in out 50",
    ".sp dec 10 1e6 1e9 1",
    ".tran 1p 10n",
    ".end",
  ].join("\n");
  const a = adaptForXyce(nl, { hb: { tones: [1e9] } });
  assert.match(a.netlist, /^PP1 in 0 port=1 z0=50$/m);
  assert.match(a.netlist, /^PP2 out 0 port=2 z0=75$/m);
  assert.match(a.netlist, /^\.ac dec 10 1e6 1e9$/m);
  assert.match(a.netlist, /^\.lin sparcalc=1 format=touchstone2$/m);
  assert.doesNotMatch(a.netlist, /^\.tran/m, "the transient is replaced by harmonic balance");
  assert.match(a.netlist, /^\.hb 1000000000$/m);
  assert.match(a.netlist, /^\.print hb v\(\*\)$/m);
  assert.ok(a.warnings.some((w) => /Noise figure/.test(w)));
  // ngspice itself cannot do HB and says so.
  assert.ok(SIMULATORS.ngspice.adaptNetlist(nl, { hb: { tones: [1e9] } }).warnings.some((w) => /harmonic balance/i.test(w)));
});

test("VACASK adaptation: the netlist rides in the deck as ngspice, read by VACASK's own reader; the analyses are native", () => {
  const nl = [
    "* vacask test",
    '.lib "{models}/models.lib" tt',
    ".option scale=1.0u reltol=1e-4",
    ".temp 50",
    ".param wn=2",
    ".global vdd",
    ".subckt inv a y vdd params: w=1",
    "XM1 y a vdd vdd pfet w={w} l=0.15",
    "XM2 y a 0 0 nfet w={w/2} l=0.15",
    ".ends inv",
    "Xu1 in out vdd inv w=2",
    "VV1 in 0 pulse(0 1.8 0 1e-10 1e-10 5e-9 1e-8)",
    "Vsupply vdd 0 dc 1.8 pwl(0 0 1e-9 1.8)",
    "VP1 rf 0 dc 0 ac 1 portnum 1 z0 50 sin(0 0.1 2400000000 0 0 0)",
    "Bclamp lim 0 V = 0.9 + 0.9 * tanh(v(out) / 0.9)",
    "R1 out 0 1k",
    "C1 out 0 1e-15",
    ".ic v(out)=0",
    ".nodeset v(in)=0.9",
    ".save v(out)",
    ".op",
    ".tran 1e-12 2e-8 uic",
    ".ac dec 10 1 10000000000",
    ".noise v(out) VV1 dec 10 1 1e9",
    ".dc VV1 0 1.8 0.1",
    ".end",
  ].join("\n");
  const { netlist, warnings, engine } = adaptForVacask(nl, { threads: 4 });
  assert.equal(engine, "vacask");
  const [deck] = netlist.split("\nembed ");
  assert.match(deck, /^ground 0$/m);
  assert.match(deck, /^include "circuit\.spice" lang=ngspice$/m);
  // VACASK ignores .option scale and wants commas and braces in its lists.
  assert.match(deck, /^ {2}options rawfile="binary" scale=1\.0e-6 reltol=1e-4 temp=50$/m);
  assert.match(deck, /^ {2}options nthreads=4$/m);
  assert.match(deck, /^ {2}analysis op1 op nodeset=\{"in", 0\.9\}$/m);
  assert.match(deck, /^ {2}analysis tran2 tran step=1e-12 stop=2e-8 icmode="uic" ic=\{"out", 0\}$/m);
  // 1e10 written as an integer would wrap round in VACASK.
  assert.match(deck, /^ {2}analysis ac3 ac from=1 to=1e\+10 mode="dec" points=10 nodeset=/m);
  assert.match(deck, /^ {2}analysis noise4 noise out="out" in="vv1" from=1 to=1e9 mode="dec" points=10/m);
  assert.match(deck, /^ {2}sweep s5 instance="vv1" parameter="dc" from=0 to=1\.8 step=0\.1\n {4}analysis dc5 op/m);
  // A PWL source does not parse in VACASK's reader: native, with its DC level.
  assert.match(deck, /^model vsource vsource$/m);
  assert.match(deck, /^vsupply \(vdd 0\) vsource type="pwl" wave=\[0, 0, 1e-9, 1\.8\] dc=1\.8$/m);
  const files = vacaskEmbeddedFiles(netlist);
  assert.deepEqual(files.map((f) => f.name), ["circuit.spice"]);
  const body = files[0].text;
  // The circuit as written, for VACASK's ngspice reader.
  for (const line of ['.lib "{models}/models.lib" tt', ".global vdd", ".subckt inv a y vdd params: w=1", "XM2 y a 0 0 nfet w={w/2} l=0.15", "Xu1 in out vdd inv w=2", "VV1 in 0 pulse(0 1.8 0 1e-10 1e-10 5e-9 1e-8)", "R1 out 0 1k"]) {
    assert.ok(body.split("\n").includes(line), line);
  }
  // A port is its source behind Z0, the big integer in exponent form; a behavioural source braced.
  assert.ok(body.includes("VP1 _vport_vp1 0 dc 0 ac 1 sin(0 0.1 2.4e+9 0 0 0)\nRVP1_z0 rf _vport_vp1 50"), body);
  assert.match(body, /^Bclamp lim 0 V=\{0\.9 \+ 0\.9 \* tanh\(v\(out\) \/ 0\.9\)\}$/m);
  // Nothing that is the deck's: no analyses, options, saves or the PWL source.
  assert.doesNotMatch(body, /^\.(op|tran|ac|noise|dc|option|temp|ic|nodeset|save)\b/m);
  assert.doesNotMatch(body, /^Vsupply/m);
  assert.deepEqual(warnings, []);
  assert.deepEqual(vacaskAnalyses(netlist).map((a) => `${a.name}:${a.kind}${a.sweeps ? `:${a.sweeps}` : ""}`), ["op1:op", "tran2:tran", "ac3:ac", "noise4:noise", "dc5:dc:v"]);
  // A real netlist from the netlister adapts without throwing.
  const real = adaptForVacask(inverterNetlist(first));
  assert.match(real.netlist, /analysis tran1 tran/);
  // VACASK's operating point takes a pulse's first value, not its DC value: said when they differ.
  assert.deepEqual(adaptForVacask("* p\nV1 a 0 dc 0 pulse(0 1 0 1n 1n 5n 10n)\nR1 a 0 1k\n.op\n.end\n").warnings, []);
  assert.deepEqual(adaptForVacask("* p\nV1 a 0 dc 900m pulse(0.9 1 0 1n 1n 5n 10n)\nR1 a 0 1k\n.op\n.end\n").warnings, []);
  assert.match(adaptForVacask("* p\nV1 a 0 dc 900m pulse(0 1 0 1n 1n 5n 10n)\nR1 a 0 1k\n.op\n.end\n").warnings.join(), /sets V1 to its pulse's first value \(0\) at the operating point, not its DC value \(900m\)/);
  assert.match(adaptForVacask("* p\nV1 a 0 dc 1 pulse(0 1 0 1n 1n 5n 10n)\nR1 a 0 1k\n.op\n.end\n").warnings.join(), /sets V1 to its pulse's first value \(0\) at the operating point, not its DC value \(1\)/);
});

test("VACASK's results under ngspice's names: voltages, branch currents, a DC sweep and noise as V/√Hz with its totals", () => {
  const f = Float64Array.of(1, 10, 100);
  const plot = (name: string, vars: string[], data: Float64Array[]): Plot => ({ title: "t", name, variables: vars.map((n) => ({ name: n, type: "notype" })), points: data[0].length, data });
  const deck = adaptForVacask("* t\nV1 in 0 dc 0 ac 1\nR1 in out 1k\n.op\n.dc V1 0 1 0.5\n.noise v(out) V1 dec 1 1 100\n.end\n").netlist;
  const out = normalizeVacaskRawPlots(
    [
      plot("Operating Point", ["in", "out", "x1:mid", "v1:flow(br)"], [Float64Array.of(1), Float64Array.of(0.5), Float64Array.of(0.2), Float64Array.of(-1e-3)]),
      plot("Operating Point", ["s2", "out"], [Float64Array.of(0, 0.5, 1), Float64Array.of(0, 0.25, 0.5)]),
      plot("Small-Signal Noise Analysis", ["frequency", "onoise", "gain", "n(r1)"], [f, Float64Array.of(16e-18, 16e-18, 16e-18), Float64Array.of(4, 4, 4), Float64Array.of(1, 1, 1)]),
    ],
    vacaskAnalyses(deck),
  );
  assert.deepEqual(out.map((p) => p.name), ["Operating Point", "DC transfer characteristic", "Noise Spectral Density Curves", "Integrated Noise"]);
  assert.deepEqual(out[0].variables.map((v) => v.name), ["v(in)", "v(out)", "v(x1.mid)", "i(v1)"]);
  assert.deepEqual(out[1].variables.map((v) => v.name), ["v(v-sweep)", "v(out)"]);
  assert.deepEqual(out[2].variables.map((v) => v.name), ["frequency", "onoise_spectrum", "inoise_spectrum"]);
  assert.ok(Math.abs(out[2].data[1][0] - 4e-9) < 1e-15, "onoise is the root of VACASK's power density");
  assert.ok(Math.abs(out[2].data[2][0] - 2e-9) < 1e-15, "inoise divides by the power gain");
  // A flat density over 1..100 Hz: total = √(S·99 Hz).
  assert.ok(Math.abs(out[3].data[0][0] - Math.sqrt(16e-18 * 99)) < 1e-15, String(out[3].data[0][0]));
  assert.deepEqual(out[3].variables.map((v) => v.name), ["v(onoise_total)", "v(inoise_total)"]);
  // The power-law integration is exact for a 1/f density.
  assert.ok(Math.abs(integrateDensity(Float64Array.of(1, 10, 100), Float64Array.of(1, 0.1, 0.01)) - Math.log(100)) < 1e-12);
});

test("continuation lines are joined before adapting", () => {
  assert.deepEqual(joinContinuations("R1 a b\n+ 1k\n* c\nC1 a 0 1p"), ["R1 a b 1k", "* c", "C1 a 0 1p"]);
});

test("listSimulators reports all three engines with capabilities; missing engines give install help", async () => {
  const savedX = process.env.LATCHWORKS_XYCE;
  const savedV = process.env.LATCHWORKS_VACASK;
  process.env.LATCHWORKS_XYCE = join(pdksDir(), "no-such-xyce");
  process.env.LATCHWORKS_VACASK = join(pdksDir(), "no-such-vacask");
  try {
    const list = await listSimulators();
    assert.deepEqual(list.map((s) => s.id), ["ngspice", "xyce", "vacask"]);
    const by = Object.fromEntries(list.map((s) => [s.id, s]));
    assert.equal(by.xyce.capabilities.harmonicBalance, true);
    assert.equal(by.xyce.capabilities.multiCore, true);
    assert.equal(by.vacask.capabilities.osdi, true);
    assert.equal(by.vacask.capabilities.sparam, false);
    assert.equal(by.ngspice.capabilities.sparam, true);
    assert.equal(by.xyce.available, false);
    assert.match(by.xyce.install!, /xyce\.sandia\.gov/);
    assert.equal(by.vacask.available, false);
    assert.match(by.vacask.install!, /VACASK/);
    const r = await runOnEngine("xyce", inverterNetlist(first), first);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.match(r.install!, /Xyce add-on.*install it from https:\/\/xyce\.sandia\.gov/);
      assert.match(r.netlist, /\.print tran/, "the adapted netlist comes back for inspection");
    }
    assert.throws(() => simulatorAdapter("spectre"), /Unknown simulator/);
  } finally {
    if (savedX === undefined) delete process.env.LATCHWORKS_XYCE;
    else process.env.LATCHWORKS_XYCE = savedX;
    if (savedV === undefined) delete process.env.LATCHWORKS_VACASK;
    else process.env.LATCHWORKS_VACASK = savedV;
  }
});

// ---------- gm/ID ----------

test("clampParam respects min, max, step and choices", () => {
  assert.equal(clampParam({ label: "", unit: "", default: 1, min: 0.42, max: 100, step: 0.01 }, 0.1), 0.42);
  assert.equal(clampParam({ label: "", unit: "", default: 1, min: 0.42, max: 100, step: 0.01 }, 3.14159), 3.14);
  assert.equal(clampParam({ label: "", unit: "", default: 1, min: 0.42, max: 100, step: 0.01 }, 500), 100);
  assert.equal(clampParam({ label: "", unit: "", default: 1, choices: [0.42, 0.7, 1, 4] }, 2), 1);
  assert.equal(clampParam({ label: "", unit: "", default: 1, min: 1, max: 64, integer: true }, 3.6), 4);
});

for (const id of ids) {
  test(`analytical gm/ID table and inverse sizing on ${id}`, () => {
    const pdk = pdks[id];
    for (const dev of mosDevices(pdk).filter((d) => d.id === pdk.defaultDevices.nmos || d.id === pdk.defaultDevices.pmos)) {
      const t = buildAnalyticalGmidTable(pdk, dev.id, 0.5);
      assert.equal(t.source, "analytical");
      assert.ok(t.points.length > 50);
      const br = usableBranch(t);
      assert.ok(br.length > 30, "a long falling branch");
      for (let i = 1; i < br.length; i++) {
        assert.ok(br[i].gmId < br[i - 1].gmId, "gm/ID falls with VGS");
        assert.ok(br[i].idPerW > br[i - 1].idPerW, "current density rises with VGS");
      }
      assert.ok(br[0].gmId > 20 && br[0].gmId < 1 / (1.3 * 0.02585) + 0.1, `weak-inversion gm/ID ${br[0].gmId}`);
      assert.ok(br.at(-1)!.gmId < 8, "reaches strong inversion");
      assert.ok(t.points.every((p) => p.gmRo > 1 && p.ft > 0));

      // Inverse sizing: the current density at the target gm/ID times the width gives the current.
      const s = sizeFromGmid(t, { gmId: 12, id: 20e-6 }, pdk);
      assert.ok(Math.abs(s.gmId - 12) < 1e-9);
      assert.ok(Math.abs(s.idPerW * s.w * s.m - s.id) / s.id < 1e-9);
      assert.ok(Math.abs(s.id - 20e-6) / 20e-6 < 0.05, `current ${s.id}`);
      assert.ok(Math.abs(s.gm - 12 * s.id) < 1e-12);
      assert.ok(s.w >= dev.params.w.min! && s.w <= dev.params.w.max!);
      assert.equal(s.l, t.l);
      const p = interpolateGmid(t, 12).point;
      assert.ok(Math.abs(s.vgs - p.vgs) < 1e-12);
      // Target gm instead of current: same bias point.
      const g = sizeFromGmid(t, { gmId: 12, gm: 12 * 20e-6 }, pdk);
      assert.ok(Math.abs(g.w - s.w) <= (dev.params.w.step ?? 0.01) + 1e-9);

      // A tiny current hits the minimum width; a huge one needs a multiplier.
      const tiny = sizeFromGmid(t, { gmId: 10, id: 1e-9 }, pdk);
      assert.equal(tiny.w, dev.params.w.min);
      assert.ok(tiny.warnings.some((w) => /minimum/.test(w)));
      const huge = sizeFromGmid(t, { gmId: 8, id: 0.2 }, pdk);
      assert.ok(huge.m > 1 && huge.w <= dev.params.w.max!);
      // An analytical table's fT is an estimate, and says so.
      assert.ok(t.ftEstimated && s.ftEstimated);
      // Wider than the characterised finger: split into fingers about that wide, the total
      // (the package's w) within its maximum and every finger at least its minimum.
      const fk = fingerKey(dev)!;
      const wide = sizeFromGmid(t, { gmId: 10, id: 40 * t.wRef * interpolateGmid(t, 10).point.idPerW }, pdk);
      assert.ok(wide.fingers > 1, `${dev.id}: ${wide.fingers} fingers for ${wide.w} µm × ${wide.m}`);
      assert.equal(wide.params[fk], wide.fingers);
      assert.equal(wide.params.w, wide.w);
      assert.ok(Math.abs(wide.w - wide.fingers * wide.wFinger) < 1e-9);
      assert.ok(wide.wFinger >= dev.params.w.min! - 1e-9 && wide.w <= dev.params.w.max! + 1e-9);
      assert.ok(Math.abs(wide.wFinger - t.wRef) <= 0.5 * t.wRef, `${dev.id}: fingers ${wide.wFinger} µm near the ${t.wRef} µm reference`);
      assert.ok(Math.abs(wide.idPerW * wide.w * wide.m - wide.id) / wide.id < 1e-9);
      // Narrower than the minimum finger: one finger at the minimum width.
      assert.equal(tiny.fingers, 1);
      assert.equal(tiny.wFinger, dev.params.w.min);
      // Out-of-range gm/ID is clamped with a warning.
      assert.ok(sizeFromGmid(t, { gmId: 60, id: 1e-6 }, pdk).warnings.some((w) => /weak inversion/.test(w)));
    }
  });
}

test("inversion regions and bad sizing targets", () => {
  assert.equal(inversionRegion(24), "weak");
  assert.equal(inversionRegion(15), "moderate");
  assert.equal(inversionRegion(6), "strong");
  const t = buildAnalyticalGmidTable(first, first.defaultDevices.nmos);
  assert.throws(() => sizeFromGmid(t, { gmId: 0, id: 1e-6 }), /above zero/);
  assert.throws(() => sizeFromGmid(t, { gmId: 10 }), /drain current or transconductance/);
  const res = first.devices.find((d) => d.kind === "resistor")!;
  assert.throws(() => buildAnalyticalGmidTable(first, res.id), /not a MOS/);
});

// ---------- PDK migration ----------

const sky = pdks.sky130;
const ihp = pdks["ihp-sg13g2"];
const gf = pdks.gf180mcu;

test("device matching keeps kind and supply domain", () => {
  if (!sky || !ihp || !gf) return;
  assert.equal(matchDevice(sky, ihp, findDevice(sky, "nmos"))!.id, ihp.defaultDevices.nmos);
  assert.equal(matchDevice(sky, gf, findDevice(sky, "pmos"))!.id, gf.defaultDevices.pmos);
  const ioN = matchDevice(sky, ihp, findDevice(sky, "nfet_g5v0d10v5"))!;
  assert.equal(ioN.kind, "nmos");
  assert.notEqual(ioN.supply, ihp.defaultSupply, "an I/O device stays in the I/O domain");
  const hvP = matchDevice(ihp, gf, findDevice(ihp, "sg13_hv_pmos"))!;
  assert.equal(hvP.kind, "pmos");
  assert.equal(gf.supplies[hvP.supply!].nominal, 3.3, "IHP's 3.3 V device becomes GF180's 3.3 V device");
  for (const kind of ["resistor", "capacitor", "diode", "npn", "pnp"] as const) {
    const d = sky.devices.find((x) => x.kind === kind)!;
    assert.equal(matchDevice(sky, ihp, d)!.kind, kind);
  }
  assert.equal(mapSupply(sky, ihp, "core"), "core");
  assert.equal(mapSupply(sky, gf, "io"), "core", "3.3 V I/O maps to GF180's 3.3 V core");
  assert.equal(mapSupply(ihp, gf, "io"), "core");
  assert.equal(mapSupply(gf, sky, "hv"), "io");
  assert.equal(mapCorner(sky, gf, "tt"), "typical");
  assert.equal(mapCorner(gf, ihp, "typical"), "tt");
  assert.equal(mapCorner(sky, ihp, "ss"), "ss");
});

test("SKY130 → IHP SG13G2 → GF180MCU migration: devices, sizes, supplies, voltages, corner", () => {
  if (!sky || !ihp || !gf) return;
  const inv = inverterCell(sky);
  const opamp = createTemplateCell("miller_opamp", sky);
  const p0 = projectOf(sky, [inv, opamp]);
  const { project: p1, report, warnings } = migrateProjectPdk(p0, sky, ihp);
  assert.deepEqual(p1.pdk, { id: ihp.id, version: ihp.version });
  assert.equal(p1.corner, "tt");
  const m1 = p1.cells[0].parts.find((p) => p.kind === "device" && p.device === ihp.defaultDevices.nmos)!;
  assert.ok(m1, "the NMOS became the IHP NMOS");
  assert.equal(m1.params!.l, 0.13, "minimum length stays minimum length");
  assert.ok("ng" in m1.params! && !("nf" in m1.params!), "fingers use IHP's own parameter");
  const skyN = inv.parts.find((p) => p.kind === "device" && p.device === sky.defaultDevices.nmos)!;
  const wOld = skyN.params?.w ?? findDevice(sky, "nmos").params.w.default;
  assert.ok(Math.abs(m1.params!.w - clampParam(ihp.devices.find((d) => d.id === m1.device)!.params.w, (wOld * 0.13) / 0.15)) < 1e-9, "W scales with L");
  // Pulse levels follow the supply; a supply reference stays a supply reference.
  const v = p1.cells[0].parts.find((p) => p.kind === "vsource")!;
  assert.equal(v.wave!.type, "pulse");
  if (v.wave!.type === "pulse") assert.deepEqual(v.wave!.v2, { supply: "default" });
  const vin = p1.cells[1].parts.find((p) => p.name === "V1")!;
  assert.ok(vin.wave!.type === "dc" && Math.abs((vin.wave!.v as number) - 0.99 * (1.2 / 1.8)) < 1e-9, "0.99 V × 1.2/1.8");
  assert.ok(report.filter((e) => e.kind === "device").every((e) => e.severity !== "error"));
  assert.ok(warnings.some((w) => /scaled by 0\.6667/.test(w)));
  // Analog lengths are kept, only clamped.
  const m3 = p1.cells[1].parts.find((p) => p.name === "M3")!;
  assert.equal(m3.params!.l, opamp.parts.find((p) => p.name === "M3")!.params!.l);
  // The migrated project passes the checks on its new PDK.
  for (const c of p1.cells) assert.deepEqual(runChecks(c, envOf(p1, ihp)).filter((i) => i.severity === "error").map((i) => i.title), []);

  // On to GF180: corners renamed, sizes clamped to its larger minimums.
  const { project: p2 } = migrateProjectPdk(p1, ihp, gf);
  assert.equal(p2.corner, "typical");
  const gn = p2.cells[0].parts.find((p) => p.kind === "device" && p.device === gf.defaultDevices.nmos)!;
  assert.equal(gn.params!.l, 0.28);
  assert.ok(gn.params!.w >= 0.22);
  assert.ok("nf" in gn.params!);
  for (const c of p2.cells) assert.deepEqual(runChecks(c, envOf(p2, gf)).filter((i) => i.severity === "error").map((i) => i.title), []);

  // A node voltage's limits follow the supply the sources were scaled by (a DAC's code level met on
  // SKY130 failed on IHP with SKY130's limits); a current, an expression and a time do not.
  const withSpecs = { ...p0, cells: p0.cells.map((c, i) => (i === 0 ? { ...c, specs: { measurements: [
    { id: "a", name: "Level", analysis: "tran", kind: "value", signal: "out", at: 1.5e-7, min: 0.9, max: 1.2 },
    { id: "b", name: "Cross", analysis: "tran", kind: "cross", signal: "out", at: 0.9, max: 2e-9 },
    { id: "c", name: "Offset", analysis: "tran", kind: "value", signal: "=v(out)-v(in)", at: 1e-7, max: 0.01 },
    { id: "d", name: "Draw", analysis: "op", kind: "current", signal: "supply", max: 1e-3 },
    { id: "e", name: "Branch", analysis: "tran", kind: "max", signal: "@rr1[i]", max: 1e-3 },
    { id: "f", name: "Source", analysis: "tran", kind: "max", signal: "v1", max: 2e-3 },
  ], matrix: {} } } : i === 1 ? { ...c, sim: { ...c.sim, dc: { source: "V1", start: 0, stop: 1.8, step: 0.01 } }, specs: { measurements: [
    // An inverter's transfer curve on a swept supply-sized input: its x axis is in volts too.
    { id: "g", name: "Trip", analysis: "dc", kind: "cross", signal: "out", at: 0.9, min: 0.7, max: 1.1 },
    { id: "h", name: "Low", analysis: "dc", kind: "value", signal: "out", at: 1.5, max: 0.1, from: 0.2 },
  ], matrix: {} } } : c)) } as typeof p0;
  const scaled = migrateProjectPdk(withSpecs, sky, ihp);
  const ms = Object.fromEntries(scaled.project.cells[0].specs!.measurements.map((m) => [m.name, m]));
  assert.deepEqual([ms.Level.min, ms.Level.max, ms.Level.at], [0.6, 0.8, 1.5e-7], "a level's limits × 1.2/1.8, its time kept");
  assert.deepEqual([ms.Cross.at, ms.Cross.max], [0.6, 2e-9], "a crossing's level follows, its time limit does not");
  assert.equal(ms.Offset.max, 0.01, "an expression (an offset) keeps its limit");
  assert.equal(ms.Draw.max, 1e-3, "a current keeps its limit");
  assert.deepEqual([ms.Branch.max, ms.Source.max], [1e-3, 2e-3], "a device's current, a source named in another case, keep theirs");
  const dc = Object.fromEntries(scaled.project.cells[1].specs!.measurements.map((m) => [m.name, m]));
  assert.deepEqual([dc.Trip.at, dc.Trip.min, dc.Trip.max], [0.6, 0.466667, 0.733333], "a DC crossing: its level and its swept value follow");
  assert.deepEqual([dc.Low.at, dc.Low.max, dc.Low.from], [1, 0.0666667, 0.133333], "a DC point and window on the swept input follow");
  assert.ok(scaled.report.some((e) => e.kind === "spec" && e.part === "Level" && /voltage limits × 0\.6667/.test(e.changes[0])));
  assert.equal(migrateProjectPdk(withSpecs, sky, ihp, { scaleVoltages: false }).project.cells[0].specs!.measurements[0].min, 0.9);

  // Without voltage scaling or aspect-ratio keeping.
  const { project: p3 } = migrateProjectPdk(p0, sky, ihp, { scaleVoltages: false, preserveAspectRatio: false });
  const v3 = p3.cells[1].parts.find((p) => p.name === "V1")!;
  assert.ok(v3.wave!.type === "dc" && v3.wave!.v === 0.99);
  const n3 = p3.cells[0].parts.find((p) => p.kind === "device" && p.device === ihp.defaultDevices.nmos)!;
  assert.equal(n3.params!.w, clampParam(findDevice(ihp, "nmos").params.w, wOld));
});

test("migration spreads a width beyond the maximum over the multiplier and remaps spec corners", () => {
  if (!sky || !ihp || !gf) return;
  const cell = inverterCell(sky);
  const wide: Cell = {
    ...cell,
    parts: cell.parts.map((p) => (p.kind === "device" && p.device === sky.defaultDevices.pmos ? { ...p, params: { ...(p.params ?? {}), w: 40, l: 1, m: 1 } } : p)),
    specs: { measurements: [{ id: "p", name: "P", analysis: "tran", kind: "power", signal: "supply_core" }], matrix: { corners: ["tt", "ss", "ff"], temperatures: [-55, 27, 150] } },
  };
  const { project } = migrateProjectPdk(projectOf(sky, [wide]), sky, gf);
  const p = project.cells[0].parts.find((x) => x.kind === "device" && x.device === gf.defaultDevices.pmos)!;
  assert.equal(p.params!.l, 1);
  assert.equal(p.params!.w, 40, "40 µm fits GF180");
  const { project: toIhp } = migrateProjectPdk(projectOf(sky, [wide]), sky, ihp);
  const q = toIhp.cells[0].parts.find((x) => x.kind === "device" && x.device === ihp.defaultDevices.pmos)!;
  assert.ok(q.params!.w <= 10 && q.params!.m * q.params!.w >= 39.9, `W ${q.params!.w} × ${q.params!.m}`);
  const gfSpecs = project.cells[0].specs!;
  assert.deepEqual(gfSpecs.matrix.corners, ["typical", "ss", "ff"]);
  assert.deepEqual(gfSpecs.matrix.temperatures, [-40, 27, 125], "temperatures clamped to the target's range");
});

// ---------- custom PDK validation ----------

test("every bundled pdk.json and every template passes the validator", () => {
  for (const id of ids) {
    const raw = readFileSync(join(pdksDir(), id, "pdk.json"), "utf8");
    const r = validateCustomPdk(raw);
    assert.equal(r.ok, true, `${id}: ${r.ok ? "" : r.errors.join("; ")}`);
  }
  assert.deepEqual(Object.keys(COMMUNITY_PDK_PRESETS).sort(), ["asap7", "freepdk45", "ihp-sg13cmos5l"]);
  for (const [id, pdk] of Object.entries(COMMUNITY_PDK_PRESETS)) {
    const r = validateCustomPdk(presetJson(id));
    assert.equal(r.ok, true, `${id}: ${r.ok ? "" : r.errors.join("; ")}`);
    assert.equal(pdk.id, id);
    assert.ok(pdk.devices.some((d) => d.kind === "nmos") && pdk.devices.some((d) => d.kind === "pmos"));
    assert.ok(pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos));
    // The templates work with the netlister and the sizing assistant.
    const t = buildAnalyticalGmidTable(pdk, pdk.defaultDevices.nmos);
    assert.ok(usableBranch(t).length > 10);
    const nl = buildNetlist({ format: "x", name: "t", ground: "0", instances: [{ id: "M1", device: "nmos", conn: { d: "d", g: "g", s: "0", b: "0" } }, { id: "V1", source: "voltage", conn: { p: "d", n: "0" }, dc: 0.5 }, { id: "V2", source: "voltage", conn: { p: "g", n: "0" }, dc: 0.5 }], analyses: [{ type: "op" }] }, pdk);
    assert.match(nl, /M1|XM1|NM1/i);
  }
  assert.match(COMMUNITY_PDK_PRESETS.asap7.manifest.node, /7 nm FinFET/);
  assert.equal(COMMUNITY_PDK_PRESETS.freepdk45.supplies.core.nominal, 1.1);
  assert.equal(COMMUNITY_PDK_PRESETS["ihp-sg13cmos5l"].defaultDevices.nmos, "sg13_lv_nmos");
});

test("a package's logo is an SVG document; the three bundled processes have one", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) assert.match(loadPdk(id).manifest.logo ?? "", /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[\d. ]+">/, `${id} has a logo`);
  const good = JSON.parse(presetJson("freepdk45"));
  for (const logo of [undefined, '<svg viewBox="0 0 1 1"/>']) assert.equal(validateCustomPdk({ ...good, manifest: { ...good.manifest, logo } }).ok, true);
  for (const logo of [3, "<img src=x>", `<svg>${"x".repeat(16384)}</svg>`]) {
    const r = validateCustomPdk({ ...good, manifest: { ...good.manifest, logo } });
    assert.ok(!r.ok && r.errors.some((e) => e.startsWith("manifest.logo:")), String(logo).slice(0, 20));
  }
});

test("the validator explains what is wrong with a broken package", () => {
  const good = JSON.parse(presetJson("freepdk45"));
  assert.equal(validateCustomPdk(good).ok, true);
  const bad = structuredClone(good);
  bad.id = "Bad ID";
  delete bad.manifest.name;
  bad.supplies.core.max = 0.5;
  bad.defaultSupply = "nope";
  bad.devices[1].id = bad.devices[0].id;
  bad.devices[0].pins = bad.devices[0].pins.filter((p: { role: string }) => p.role !== "bulk");
  bad.devices[2].spice = "M{name} {pin.d} {pin.g} {pin.x} {pin.b} model";
  bad.devices[3].params.w.default = 0.01;
  bad.devices[4].kind = "jfet";
  bad.defaultDevices.pmos = "ghost";
  bad.simulator.ngspice.defaultCorner = "zz";
  bad.simulator.ngspice.corners.tt.lines.push(".control");
  bad.sources = [{ type: "files", baseUrl: "http://insecure/", files: ["a"], dest: "../x" }];
  const r = validateCustomPdk(bad);
  assert.equal(r.ok, false);
  if (r.ok) return;
  const all = r.errors.join("\n");
  for (const want of [
    /^id: lower-case/m,
    /manifest\.name: text required/,
    /supplies\.core: max 0\.5 V is below nominal/,
    /defaultSupply: must name one of the supplies/,
    /is used twice/,
    /needs a "bulk" pin/,
    /\{pin\.x\} is not one of the pins/,
    /default 0\.01 is below min/,
    /kind: one of/,
    /defaultDevices\.pmos: "ghost" is not a device/,
    /defaultCorner: must name one of the corners/,
    /runs commands and is not allowed/,
    /https:\/\/ url/,
    /must stay inside the package/,
  ]) {
    assert.match(all, want);
  }
  assert.deepEqual(validateCustomPdk("{ not json"), { ok: false, errors: [validateCustomPdk("{ not json").ok ? "" : (validateCustomPdk("{ not json") as { errors: string[] }).errors[0]] });
  assert.match((validateCustomPdk("{ not json") as { errors: string[] }).errors[0], /Not valid JSON/);
  assert.deepEqual(validateCustomPdk([]), { ok: false, errors: ["A PDK package must be a JSON object."] });
  // Optional lists are filled in.
  const minimal = structuredClone(good);
  delete minimal.rules;
  delete minimal.sources;
  delete minimal.simulator.ngspice.plugins;
  const ok = validateCustomPdk(minimal);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.pdk.sources, []);
    assert.deepEqual(ok.pdk.simulator.ngspice.plugins, []);
    assert.equal(ok.pdk.rules.bulk.nmos.mustConnectTo, "ground");
  }
});

// ---------- starter templates ----------

test("the Miller op-amp starter names its nets (an agent or a script connects to them by name)", () => {
  for (const id of ids) {
    const cell = createTemplateCell("miller_opamp", pdks[id]);
    const { circuit } = toCircuit(cell, { pdk: pdks[id], project: templateProject("miller_opamp", pdks[id]) });
    const conn = (name: string) => (circuit.instances.find((i) => i.id === name) as { conn: Record<string, string> }).conn;
    const nets = new Set(circuit.instances.flatMap((i) => Object.values((i as { conn?: Record<string, string> }).conn ?? {})));
    for (const n of ["ib", "tail", "x", "o1", "cz", "inp", "fb", "out"]) assert.ok(nets.has(n), `${id}: net ${n}`);
    assert.ok(![...nets].some((n) => /^n\d+$/.test(n)), `${id}: no generated net names (${[...nets].join(", ")})`);
    assert.deepEqual([conn("M2").g, conn("M2").d, conn("M1").g, conn("CC").n, conn("I1").n], ["inp", "o1", "fb", "cz", "ib"]);
  }
});

test("the starter library has ten templates in four categories", () => {
  assert.deepEqual(STARTER_TEMPLATES.map((t) => t.id), ["miller_opamp", "folded_cascode", "ring_vco", "strongarm", "ldo", "bandgap", "rf_lna", "rf_lc_vco", "rf_mixer", "rf_pa"]);
  assert.deepEqual([...new Set(STARTER_TEMPLATES.map((t) => t.category))].sort(), ["Analog", "Mixed-Signal", "Oscillators", "RF"]);
  for (const t of STARTER_TEMPLATES) assert.ok(t.description.length > 40 && t.highlights.length >= 3 && t.analyses.length >= 1);
  assert.throws(() => createTemplateCell("nope", first), /No starter circuit/);
  const p = templateProject("ldo", first);
  assert.equal(freeCellName(p, "ldo"), "ldo_2");
  assert.equal(freeCellName(p, "bandgap"), "bandgap");
});

for (const id of ids) {
  test(`all ten starter templates pass the design checks and plan on ${id}`, () => {
    const pdk = pdks[id];
    for (const t of STARTER_TEMPLATES) {
      const project = templateProject(t.id, pdk);
      const cell = project.cells[0];
      const env = envOf(project, pdk);
      const issues = runChecks(cell, env);
      assert.deepEqual(issues.filter((i) => i.severity === "error").map((i) => i.title), [], `${t.id}: no errors`);
      // The only warning: ideal parts inside the cell that the layout will not hold (the loads are off chip).
      const noLayout: Record<string, string[]> = { miller_opamp: ["CC", "RZ"], ldo: ["U1", "R1", "R2"], bandgap: ["R1", "R2", "U1"], rf_lna: ["LS", "LD", "RD", "CD", "COUT", "CIN", "LG", "CEX", "RB"], rf_lc_vco: ["L1", "R1", "L2", "R2", "CT"], rf_mixer: ["RL1", "RL2", "CL", "CIN", "RB1", "CLO", "RB2"], rf_pa: ["LD", "RD", "CD", "COUT", "LM", "CM", "CIN", "LG", "RB"] };
      const want = noLayout[cell.name] ?? [];
      assert.deepEqual(issues.filter((i) => i.id !== "no-layout").map((i) => i.title), [], `${t.id}: no other warnings`);
      const warned = issues.find((i) => i.id === "no-layout");
      assert.deepEqual(warned ? warned.parts.map((p) => cell.parts.find((x) => x.id === p)!.name).sort() : [], [...want].sort(), `${t.id}: ideal parts inside the cell`);
      if (warned) assert.match(warned.fix, /PDK devices.*Off chip/s, "the fix says what to do");
      assert.deepEqual(simProblems(cell, pdk, project.params), [], `${t.id}: simulation settings are complete`);
      const plan = planRuns(cell, env, { corner: project.corner });
      assert.equal(plan.runs.length, 1);
      assert.ok(plan.runs[0].netlist || plan.runs[0].stability, `${t.id}: something to run`);
      // Every device is one of this PDK's and within its limits (the netlister would throw otherwise).
      for (const part of cell.parts.filter((p) => p.kind === "device")) assert.ok(pdk.devices.some((d) => d.id === part.device), `${t.id}/${part.name}`);
      assert.ok((cell.specs?.measurements.length ?? 0) >= 2, `${t.id}: ships with measurements`);
    }
  });
}

test("the bandgap moves to a higher-voltage domain when the core supply is too low", () => {
  if (!ihp) return;
  const cell = createTemplateCell("bandgap", ihp);
  const supplies = new Set(cell.parts.filter((p) => p.kind === "vdd").map((p) => p.supply));
  assert.deepEqual([...supplies], ["io"]);
  assert.ok(cell.parts.filter((p) => p.kind === "device" && p.name.startsWith("M")).every((p) => findDevice(ihp, p.device!).supply === "io"));
  if (sky) assert.deepEqual([...new Set(createTemplateCell("bandgap", sky).parts.filter((p) => p.kind === "vdd").map((p) => p.supply))], ["core"]);
});
