// Dogfood round: an IHP SG13G2 fully differential folded-cascode OTA (PMOS input pair, NMOS
// cascodes, a transistor-sensed common-mode feedback onto the sinks) through MCP, its differential
// gain, bandwidth and phase margin and the common-mode loop's own stb over PVT. What it turned up
// in the tool: a common-mode feedback of the wrong sign latched the outputs at the supply, and the
// lint gave nine triode warnings, each asking for a resize, instead of saying the circuit was dead;
// add_part dropped a prop it never reads (`acPhase`, `r`), so the AC run was all common mode and a
// resistor lost its value; AC and noise defaulted to the first source (the common-mode one) and
// added a unit stimulus on it to the differential pair's own; a vdd given its net as `value` fell
// back to the default supply; a spec on (v(outp)+v(outn))/2 had no unit; and a stb spec on
// `loopgain` only said the curve was missing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { defaultAcInput } from "../core/model/analyses.ts";
import { runChecks } from "../core/model/checks.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { expressionSignalUnit, measureAll } from "../app/src/model/specs.ts";
import type { ResultSet } from "../app/src/model/results.ts";

const pdk = loadPdk("ihp-sg13g2");
const env = (project: Project) => ({ pdk, project });
const empty = (): Project => ({ format: "latchworks.project/0", name: "fd", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });
const patch = (ops: PatchOp[], project = empty()) => patchProject(project, "top", ops, pdk);

// The output stage as the latched run left it: both sinks and both cascodes with no VDS (the outputs
// held at ground by a common-mode feedback of the wrong sign), the sources' gates on a bias.
const nfet = "sg13_lv_nmos";
const pfet = "sg13_lv_pmos";
const circuit: Circuit = {
  format: "latchworks.circuit/0",
  name: "fd",
  ground: "0",
  instances: [
    { id: "M3", device: nfet, conn: { d: "fn", g: "cmfbg", s: "0", b: "0" }, params: { w: 4, l: 0.5 } },
    { id: "M4", device: nfet, conn: { d: "fp", g: "cmfbg", s: "0", b: "0" }, params: { w: 4, l: 0.5 } },
    { id: "M5", device: nfet, conn: { d: "outn", g: "bn", s: "fn", b: "0" }, params: { w: 2, l: 0.3 } },
    { id: "M6", device: nfet, conn: { d: "outp", g: "bn", s: "fp", b: "0" }, params: { w: 2, l: 0.3 } },
    { id: "M9", device: pfet, conn: { d: "outn", g: "bp", s: "vdd", b: "vdd" }, params: { w: 4, l: 0.5 } },
    { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.2 },
  ],
} as never;
const nmosOp = (path: string, vds: number) => ({ path, kind: "nmos" as const, values: [["vgs", 0.7], ["vth", 0.4], ["vds", vds], ["vdsat", 0.2], ["id", 1e-9]] as [string, number][] });
const netVoltages = { vdd: 1.2, fn: 0, fp: 0, outn: 0.001, outp: 0.001, cmfbg: 0.7, bn: 0.7, bp: 1.2 };
const cutoff = { path: "M9", kind: "pmos" as const, values: [["vgs", 0], ["vth", 0.4], ["vds", 1.2], ["vdsat", 0.1], ["id", 0]] as [string, number][] };

test("current sources that all carry next to nothing are one finding about a dead or latched circuit, not a resize each", () => {
  const op = [nmosOp("M3", 0), nmosOp("M4", 0), nmosOp("M5", 0.001), nmosOp("M6", 0.001), cutoff];
  const report = runAnalogLint({ circuit, pdk, op, netVoltages });
  const starved = report.findings.filter((f) => f.rule === "starved");
  assert.equal(starved.length, 1, JSON.stringify(report.findings.map((f) => f.message)));
  assert.deepEqual(starved[0].devices, ["M3", "M4", "M5", "M6"]);
  assert.match(starved[0].message, /carry almost no current.*sit at a rail.*resizing these devices will not change that/);
  assert.match(starved[0].fix, /M9 is off.*common-mode feedback/);
  assert.equal(report.findings.filter((f) => f.rule === "saturation" && f.severity === "warning").length, 0);
  // One device starved alone is its own triode warning, as before.
  const one = runAnalogLint({ circuit, pdk, op: [nmosOp("M3", 0), { ...nmosOp("M4", 0.3) }], netVoltages: { ...netVoltages, fp: 0.3 } });
  assert.equal(one.findings.filter((f) => f.rule === "starved").length, 0);
  assert.match(one.findings.find((f) => f.rule === "saturation" && f.device === "M3")?.message ?? "", /M3 is in triode/);
  // Two of them with no sign of a dead state (no node at a rail, nothing cut off) keep their own warnings.
  const live = runAnalogLint({ circuit, pdk, op: [nmosOp("M5", 0.001), nmosOp("M6", 0.001)], netVoltages: { ...netVoltages, fn: 0.5, fp: 0.5, outn: 0.501, outp: 0.501 } });
  assert.equal(live.findings.filter((f) => f.rule === "starved").length, 0);
  assert.equal(live.findings.filter((f) => f.rule === "saturation" && f.severity === "warning").length, 2);
  // MOS capacitors (drain on source) have no VDS by design and are never starved current sources.
  const caps: Circuit = { ...circuit, instances: [
    { id: "MC1", device: nfet, conn: { d: "0", g: "outp", s: "0", b: "0" }, params: { w: 10, l: 10 } },
    { id: "MC2", device: nfet, conn: { d: "0", g: "outn", s: "0", b: "0" }, params: { w: 10, l: 10 } },
    { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.2 },
  ] } as never;
  const capRun = runAnalogLint({ circuit: caps, pdk, op: [nmosOp("MC1", 0), nmosOp("MC2", 0)], netVoltages: { ...netVoltages, outp: 0.6, outn: 0.6 } });
  assert.equal(capRun.findings.filter((f) => f.rule === "starved").length, 0);
});

test("add_part refuses a prop the part never reads, takes r/c/l for a value, and a vdd by its net", () => {
  const phase = patch([{ op: "add_part", kind: "vsource", name: "VIN", props: { ac: 0.5, acPhase: 180 }, connections: { p: "inn", n: "0" } } as never]);
  assert.equal(phase.ok, false);
  assert.match(phase.errors.join(" "), /does not take props\.acPhase \(an AC phase is ac: \{mag, phase\}\).*nothing was changed/);
  const typo = patch([{ op: "add_part", kind: "pin", name: "o", props: { dri: "out" }, connections: { p: "o" } } as never]);
  assert.match(typo.errors.join(" "), /props\.dri \(did you mean dir\?\)/);

  const ok = patch([
    { op: "add_part", kind: "res", name: "R1", props: { r: "1k" }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "cap", name: "CL", props: { capacitance: "500f", offChip: true }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "ind", name: "L1", props: { l: "1n" }, connections: { p: "a", n: "b" } },
    { op: "add_part", kind: "vdd", name: "VDD", props: { value: "vdd" }, connections: { p: "vdd" } },
  ] as never);
  assert.equal(ok.ok, true, ok.errors.join("; "));
  const parts = Object.fromEntries(ok.project.cells[0].parts.map((p) => [p.name, p]));
  assert.equal(parts.R1.value, 1000);
  assert.ok(Math.abs(parts.CL.value! - 500e-15) < 1e-20);
  assert.equal(parts.CL.offChip, true);
  assert.ok(Math.abs(parts.L1.value! - 1e-9) < 1e-15);
  assert.equal(parts.VDD.supply, pdk.defaultSupply);

  const twice = patch([{ op: "add_part", kind: "res", name: "R1", props: { value: "1k", r: "2k" }, connections: { p: "a", n: "0" } } as never]);
  assert.match(twice.errors.join(" "), /gives its value twice \(value and r\)/);
  // A field of another kind is refused (an AC phase on a source, a gain on a resistor), and a
  // suggestion names only the kind's own fields.
  assert.match(patch([{ op: "add_part", kind: "vsource", name: "V1", props: { ac: 1, phase: 180 }, connections: { p: "a", n: "0" } } as never]).errors.join(" "), /does not take props\.phase \(an AC phase is ac: \{mag, phase\}\)/);
  const wrong = patch([{ op: "add_part", kind: "res", name: "R1", props: { r: "1k", gain: 10, w: 2 }, connections: { p: "a", n: "0" } } as never]).errors.join(" ");
  assert.match(wrong, /props\.gain, props\.w\./);
  assert.doesNotMatch(wrong, /did you mean/);
  // Each kind keeps its own fields: a pin named twice alike, a behavioural source's expression, a
  // switch's resistances, an RF port's power.
  const kinds = patch([
    { op: "add_part", kind: "pin", name: "out", props: { name: "out", dir: "out" }, connections: { p: "out" } },
    { op: "add_part", kind: "bsource", name: "B1", props: { expr: "V(a)-V(b)", behavKind: "current" }, connections: { p: "out", n: "0" } },
    { op: "add_part", kind: "vswitch", name: "S1", props: { ron: 5, roff: "1G", vt: 0.6 }, connections: { p: "a", n: "0", cp: "out", cn: "0" } },
    { op: "add_part", kind: "port", name: "P1", props: { powerDbm: -20, freq: "2.4G", z0: 50 }, connections: { p: "rf", n: "0" } },
  ] as never);
  assert.equal(kinds.ok, true, kinds.errors.join("; "));
  const k = Object.fromEntries(kinds.project.cells[0].parts.map((p) => [p.name, p]));
  assert.equal(kinds.project.cells[0].parts.find((p) => p.kind === "pin")?.dir, "out");
  assert.equal(k.B1.expr, "V(a)-V(b)");
  assert.equal(k.B1.behavKind, "current");
  assert.deepEqual([k.S1.ron, k.S1.roff, k.S1.vt], [5, 1e9, 0.6]);
  assert.deepEqual([k.P1.powerDbm, k.P1.freq], [-20, 2.4e9]);
  assert.match(patch([{ op: "add_part", kind: "bsource", name: "B2", props: { expr: "V(a)", behavKind: "current", type: "current" }, connections: { p: "a", n: "0" } } as never]).errors.join(" "), /gives its kind twice/);
  assert.match(patch([{ op: "add_part", kind: "vdd", name: "VX", props: { supply: "core", value: "vdd" }, connections: { p: "vdd" } } as never]).errors.join(" "), /gives its supply twice/);
  const unknown = patch([{ op: "add_part", kind: "vdd", name: "VX", props: { supply: "vddq" }, connections: { p: "vdd" } } as never]);
  assert.match(unknown.errors.join(" "), /"vddq" is not a supply.*"core"/);
});

test("AC defaults to a source that carries AC, and an input with none under sources that do is a warning", () => {
  const built = patch([
    { op: "add_part", kind: "vsource", name: "VCM", props: { dc: 0.45 }, connections: { p: "vcm", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VIP", props: { dc: 0.45, ac: { mag: 0.5, phase: 0 } }, connections: { p: "inp", n: "vcm" } },
    { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.45, ac: { mag: 0.5, phase: 180 } }, connections: { p: "inn", n: "vcm" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: "1k" }, connections: { p: "inp", n: "inn" } },
  ] as never);
  assert.equal(built.ok, true, built.errors.join("; "));
  const cell = built.project.cells[0];
  assert.equal(defaultAcInput(cell), "VIP");
  assert.equal(defaultAcInput({ parts: cell.parts.filter((p) => p.name === "VCM") }), "VCM");
  // An RF port that carries AC is an input too.
  assert.equal(defaultAcInput({ parts: [...cell.parts.filter((p) => p.name === "VCM"), { kind: "port", name: "P1", ac: { mag: 1, phase: 0 } } as never] }), "P1");

  const withAc = (input: string) => ({ ...cell, sim: { ...cell.sim, ac: { on: true, input, scale: "dec" as const, points: 10, start: 1, stop: 1e9 } } });
  const mixed = runChecks(withAc("VCM"), env(built.project)).find((i) => i.id === "ac-input-mixed");
  assert.match(mixed?.title ?? "", /drives VCM with 1 V while VIP, VIN carry their own AC: the response is their sum/);
  assert.match(mixed?.fix ?? "", /Choose VIP as the AC input, or clear the AC value of VIP and VIN/);
  assert.equal(runChecks(withAc("VIP"), env(built.project)).find((i) => i.id === "ac-input-mixed"), undefined);
  // An input no longer drawn (renamed, removed) is not a sum.
  assert.equal(runChecks(withAc("VOLD"), env(built.project)).find((i) => i.id === "ac-input-mixed"), undefined);
});

test("a spec on a scaled sum of voltages is in volts, a factor that converts units has none, and a missing curve names the one meant", () => {
  assert.equal(expressionSignalUnit("=(v(outp)+v(outn))/2"), "V");
  assert.equal(expressionSignalUnit("=0.5*(v(outp)+v(outn))"), "V");
  assert.equal(expressionSignalUnit("=v(out)/2"), "V");
  assert.equal(expressionSignalUnit("=(i(VL)-i(VR))*2"), "A");
  assert.equal(expressionSignalUnit("=(v(outp)-v(outn))*1e3"), "");
  assert.equal(expressionSignalUnit("=(v(a)*v(b))/2"), "");
  for (const s of ["=.5*(v(a)+v(b))", "=-(v(a)+v(b))/2", "=-v(a)/2", "=(v(a)+v(b))"]) assert.equal(expressionSignalUnit(s), "V", s);

  const x = Float64Array.from({ length: 41 }, (_, i) => 10 ** (i / 5));
  const re = x.map((f) => 100 / (1 + (f / 1e3) ** 2)), im = x.map((f) => (-100 * (f / 1e3)) / (1 + (f / 1e3) ** 2));
  const set: ResultSet = { kind: "stb", x: { name: "frequency", unit: "Hz", log: true }, familyName: null, variables: ["loop_gain"], families: [{ label: "", value: null, x, columns: new Map([["loop_gain", { re, im }]]) }] } as never;
  const got = measureAll([{ id: "pm", name: "PM", analysis: "stb", kind: "pm", signal: "loopgain" } as never], { sets: [set], op: null, sources: {} });
  assert.match(got.pm.why ?? "", /is not in the .* results\. Did you mean loop_gain\?/);
});
