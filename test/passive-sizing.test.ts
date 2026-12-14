// Package resistors and capacitors sized to a value (core/passive-size.ts) on every PDK: the size
// hits the target within 1 % by the package's own model (`pdkResistance`, the measured
// capacitance), keeps to the values on offer, takes a multiplier or segments in series when one
// instance cannot reach the value, and refuses what it cannot do with what to do. Agent edits:
// add_device with a value and the realize op (core/agent-ops.ts), and the MCP schema and device
// list (tools/mcp-*.ts). The ngspice check is test/passive-sizing-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { pdkResistance } from "../core/device-noise.ts";
import { paramValueProblem, passiveDensity } from "../core/device-offer.ts";
import { capacitanceFit, capacitanceFromPoints } from "../core/capacitance-measure.ts";
import { capacitanceFf, defaultPassiveDevice, passiveValue, sizePassive, PassiveSizeError } from "../core/passive-size.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { partPins } from "../core/model/symbols.ts";
import { createTemplateCell } from "../core/model/templates.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { writeCapacitance } from "../tools/measure-capacitance.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const PDKS = ["sky130", "gf180mcu", "ihp-sg13g2"].map((id) => loadPdk(id));
const resistors = (pdk: Pdk) => pdk.devices.filter((d) => d.kind === "resistor" && d.noise?.kind === "resistor");
const fixedCaps = (pdk: Pdk) => pdk.devices.filter((d) => d.kind === "capacitor" && d.capacitance && !d.capacitance.tuning);

/** R by the package's model, recomputed here: segments × pdkResistance. */
const rOf = (dev: PdkDevice, p: Record<string, number>, segments: number) => segments * pdkResistance(dev.noise as Extract<PdkDevice["noise"], { kind: "resistor" }>, p.w, p.l, p.m ?? 1);
/** C by the package's measured coefficients, recomputed here, F. */
const cOf = (dev: PdkDevice, p: Record<string, number>) => {
  const c = dev.capacitance!;
  return (c.areaFfPerUm2 * p.w * p.l + c.perimFfPerUm * 2 * (p.w + p.l) + (c.fixedFf ?? 0)) * (c.multiplier === false ? 1 : p.m ?? 1) * 1e-15;
};
const onStep = (v: number, step: number | undefined) => !step || Math.abs(v / step - Math.round(v / step)) < 1e-6;

test("every PDK: each capacitor carries its measured capacitance, and resistors and capacitors show their density", () => {
  for (const pdk of PDKS) {
    const caps = pdk.devices.filter((d) => d.kind === "capacitor");
    assert.ok(caps.length, pdk.id);
    for (const d of caps) {
      assert.ok(d.capacitance, `${pdk.id} ${d.id} has no capacitance: node tools/measure-capacitance.ts ${pdk.id} --write`);
      assert.ok(d.capacitance.areaFfPerUm2 > 0 && /ngspice .* AC/.test(d.capacitance.measured), `${pdk.id} ${d.id}`);
      const den = passiveDensity(pdk, d.id);
      assert.equal(den?.kind, "capacitor");
      assert.match(den!.text, /fF\/µm²/);
    }
    // A MIM capacitor is about what its label says, and does not move with bias.
    const mim = fixedCaps(pdk);
    assert.ok(mim.length >= 1, pdk.id);
    for (const d of mim) assert.ok(d.capacitance!.areaFfPerUm2 > 0.8 && d.capacitance!.areaFfPerUm2 < 2.5, `${pdk.id} ${d.id} ${d.capacitance!.areaFfPerUm2} fF/µm²`);
    for (const d of resistors(pdk)) {
      const den = passiveDensity(pdk, d.id);
      assert.equal(den?.kind, "resistor");
      assert.match(den!.text, /Ω\/sq/);
    }
    // Neither for a transistor.
    assert.equal(passiveDensity(pdk, pdk.defaultDevices.nmos), null);
  }
  // The label of the ones that name a density agrees with the measurement within 10 %.
  for (const pdk of PDKS) for (const d of fixedCaps(pdk)) {
    const said = /(\d+(?:\.\d+)?) fF\/um2/.exec(d.label)?.[1];
    if (said) assert.ok(Math.abs(d.capacitance!.areaFfPerUm2 / Number(said) - 1) < 0.1, `${d.id}: label ${said}, measured ${d.capacitance!.areaFfPerUm2}`);
  }
});

test("every PDK: resistors sized to several values hit them within 1 % by pdkResistance, on offered sizes", () => {
  for (const pdk of PDKS) {
    for (const dev of resistors(pdk)) {
      for (const target of [50, 470, 2e3, 33e3, 250e3]) {
        const s = sizePassive(pdk, dev.id, target);
        const r = rOf(dev, s.params, s.segments);
        assert.ok(Math.abs(r / target - 1) <= 0.01, `${pdk.id} ${dev.id} ${target} Ω: ${r} Ω (${JSON.stringify(s.params)} ×${s.segments})`);
        assert.ok(s.withinTolerance, `${pdk.id} ${dev.id} ${target}`);
        assert.ok(Math.abs(s.achieved / r - 1) < 1e-9, "achieved is the model's value");
        assert.ok(Math.abs(passiveValue(pdk, dev.id, s.params, s.segments)! / r - 1) < 1e-9);
        for (const k of ["w", "l", "m"]) {
          assert.equal(paramValueProblem(pdk, dev.id, k, s.params[k]), null, `${pdk.id} ${dev.id} ${k} ${s.params[k]}`);
          assert.ok(onStep(s.params[k], dev.params[k].step), `${pdk.id} ${dev.id} ${k} ${s.params[k]} off its step`);
        }
      }
    }
  }
});

test("every PDK: capacitors sized to several values hit them within 1 % by the measured capacitance, near square", () => {
  for (const pdk of PDKS) {
    for (const dev of fixedCaps(pdk)) {
      for (const target of [0.2e-12, 1.5e-12, 7e-12, 25e-12]) {
        const s = sizePassive(pdk, dev.id, target);
        const c = cOf(dev, s.params);
        assert.ok(Math.abs(c / target - 1) <= 0.01, `${pdk.id} ${dev.id} ${target} F: ${c} F (${JSON.stringify(s.params)})`);
        assert.ok(Math.abs(capacitanceFf(dev.capacitance!, s.params.w, s.params.l, s.params.m) * 1e-15 / c - 1) < 1e-9);
        assert.ok(Math.abs(s.params.w / s.params.l - 1) < 0.05, `square-ish: ${s.params.w} × ${s.params.l}`);
        for (const k of ["w", "l", "m"]) {
          assert.equal(paramValueProblem(pdk, dev.id, k, s.params[k]), null, `${pdk.id} ${dev.id} ${k} ${s.params[k]}`);
          assert.ok(onStep(s.params[k], dev.params[k].step), `${pdk.id} ${dev.id} ${k} ${s.params[k]} off its step`);
        }
      }
    }
  }
});

test("large values go to a multiplier or to segments in series; constraints are kept", () => {
  for (const pdk of PDKS) {
    const res = defaultPassiveDevice(pdk, "resistor", 100e6)!;
    const big = sizePassive(pdk, res.id, 100e6);
    assert.ok(big.segments > 1, `${pdk.id}: 100 MΩ in series segments`);
    assert.ok(big.params.l <= res.params.l.max!);
    assert.ok(Math.abs(rOf(res, big.params, big.segments) / 100e6 - 1) <= 0.01);
    assert.ok(big.notes.some((n) => /in series/.test(n)));
    // maxL forces segments sooner.
    const short = sizePassive(pdk, res.id, 1e6, { maxL: 100 });
    assert.ok(short.params.l <= 100 && short.segments > 1, `${pdk.id}: ${JSON.stringify(short)}`);
    assert.ok(Math.abs(rOf(res, short.params, short.segments) / 1e6 - 1) <= 0.01);
    // A value below the shortest instance at a fixed width: parallel copies.
    const w = res.params.w.choices?.[0] ?? res.params.w.default;
    const low = passiveValue(pdk, res.id, { w, l: res.params.l.min, m: 1 })! / 5;
    const small = sizePassive(pdk, res.id, low, { w });
    assert.ok((small.params.m ?? 1) > 1, `${pdk.id}: ${low} Ω at a narrow width takes m > 1`);
    assert.ok(Math.abs(rOf(res, small.params, small.segments) / low - 1) <= 0.01);
    // Out of reach even with every copy: refused, saying what to allow.
    assert.throws(() => sizePassive(pdk, res.id, low / 1e4, { w }), /cannot reach/);
    // A given multiplier and width are used.
    const m4 = sizePassive(pdk, res.id, 10e3, { m: 4 });
    assert.equal(m4.params.m, 4);
    assert.ok(Math.abs(rOf(res, m4.params, m4.segments) / 10e3 - 1) <= 0.01);

    const cap = defaultPassiveDevice(pdk, "capacitor", 2e-9)!;
    const huge = sizePassive(pdk, cap.id, 2e-9);
    assert.ok(huge.params.m > 1, `${pdk.id}: 2 nF takes m > 1`);
    assert.ok(huge.params.w <= cap.params.w.max! && huge.params.l <= cap.params.l.max!);
    assert.ok(Math.abs(cOf(cap, huge.params) / 2e-9 - 1) <= 0.01);
    // A plate of the asked aspect, and one at a given width.
    const wide = sizePassive(pdk, cap.id, 2e-12, { aspect: 2 });
    assert.ok(Math.abs(wide.params.w / wide.params.l - 2) < 0.05, JSON.stringify(wide.params));
    assert.ok(Math.abs(cOf(cap, wide.params) / 2e-12 - 1) <= 0.01);
    const atW = sizePassive(pdk, cap.id, 2e-12, { w: 20 });
    assert.equal(atW.params.w, 20);
    assert.ok(Math.abs(cOf(cap, atW.params) / 2e-12 - 1) <= 0.01);
    // Below the smallest plate: refused, saying the smallest.
    assert.throws(() => sizePassive(pdk, cap.id, 1e-18), (e: Error) => e instanceof PassiveSizeError && /smallest instance/.test(e.message));
    assert.throws(() => sizePassive(pdk, cap.id, -1), PassiveSizeError);
  }
});

test("withheld and listed values: a width the package withholds is refused with its reason; only listed widths are used", () => {
  // A stand-in: SKY130's high-resistance poly with its narrowest width withheld.
  const base = PDKS[0];
  const withhold = (d: PdkDevice): PdkDevice => ({ ...d, params: { ...d.params, w: { ...d.params.w, choices: d.params.w.choices!.filter((v) => v !== 0.35), withheld: { values: [0.35], reason: "a deck flags this width (a stand-in reason for this test)" } } } });
  const sky: Pdk = { ...base, devices: base.devices.map((d) => (d.id === "res_high_po" ? withhold(d) : d)) };
  const dev = sky.devices.find((d) => d.id === "res_high_po")!;
  const withheld = dev.params.w.withheld!.values[0];
  assert.throws(() => sizePassive(sky, dev.id, 5e3, { w: withheld }), (e: Error) => e instanceof PassiveSizeError && e.message.includes(dev.params.w.withheld!.reason.slice(0, 30)));
  for (const v of [10, 3e3, 1e6]) assert.ok(dev.params.w.choices!.includes(sizePassive(sky, dev.id, v).params.w), `${v} Ω`);
});

test("sizePairs: a device modelled only at some W/L pairs is sized among them", () => {
  const base = PDKS[2];
  const rppd = base.devices.find((d) => d.id === "rppd")!;
  const paired: PdkDevice = { ...rppd, id: "rpair", sizePairs: { params: ["w", "l"], pairs: [[0.5, 2], [0.5, 4], [1, 4], [1, 8]] } };
  const pdk: Pdk = { ...base, devices: [...base.devices, paired] };
  const s = sizePassive(pdk, "rpair", 1.4e3, { tolerancePct: 100 });
  assert.ok(paired.sizePairs!.pairs.some(([w, l]) => w === s.params.w && l === s.params.l), JSON.stringify(s.params));
  // 1.4 kΩ is not on the coarse list: the closest pair, flagged.
  assert.ok(Math.abs(s.achieved / 1.4e3 - 1) < 0.25);
  const strict = sizePassive(pdk, "rpair", 1.4e3);
  assert.equal(strict.withinTolerance, false);
  assert.ok(strict.notes.some((n) => /too coarse/.test(n)));
});

test("bias-dependent capacitors: sized at 0 V with a note, never picked by default, m refused where the models ignore it", () => {
  for (const pdk of PDKS) {
    const vars = pdk.devices.filter((d) => d.kind === "capacitor" && d.capacitance?.tuning);
    for (const v of vars) {
      const target = 3 * capacitanceFf(v.capacitance!, v.params.w.default, v.params.l.default) * 1e-15;
      let s;
      try {
        s = sizePassive(pdk, v.id, target);
      } catch (e) {
        assert.ok(e instanceof PassiveSizeError, (e as Error).message);
        continue;
      }
      assert.ok(s.notes.some((n) => /depends on its bias/.test(n)), v.id);
      if (v.capacitance!.multiplier === false) assert.throws(() => sizePassive(pdk, v.id, target, { m: 2 }), /do not multiply/);
    }
    const d = defaultPassiveDevice(pdk, "capacitor", 1e-12)!;
    assert.ok(!d.capacitance!.tuning && d.capacitance!.multiplier !== false, `${pdk.id}: ${d.id}`);
  }
});

test("a device without measured data is refused with the command that measures it", () => {
  const pdk = PDKS[1];
  const dev = resistors(pdk)[0];
  const bare: Pdk = { ...pdk, devices: pdk.devices.map((d) => (d.id === dev.id ? { ...d, noise: undefined } : d.kind === "capacitor" ? { ...d, capacitance: undefined } : d)) };
  assert.throws(() => sizePassive(bare, dev.id, 1e3), /measure-noise\.ts/);
  assert.throws(() => sizePassive(bare, fixedCaps(pdk)[0].id, 1e-12), /measure-capacitance\.ts/);
  assert.throws(() => sizePassive(pdk, pdk.defaultDevices.nmos, 1e3), /only resistors and capacitors/);
});

test("capacitance fit and the --write splice: area and perimeter recovered; the package text only gains one line per device", () => {
  const pts = [[2, 2], [7, 7], [40, 40], [10, 40], [40, 10]].map(([w, l]) => ({ w, l, fF: 1.5 * w * l + 0.1 * 2 * (w + l) }));
  const fit = capacitanceFit(pts);
  assert.ok(Math.abs(fit.a - 1.5) < 1e-3 && Math.abs(fit.p - 0.1) < 1e-3 && fit.errPct < 0.01, JSON.stringify(fit));
  const dev = fixedCaps(PDKS[2])[0];
  const r = capacitanceFromPoints(dev, [...pts.map((p) => ({ ...p, m: 1, bias: 0 })), { w: dev.params.w.default, l: dev.params.l.default, m: 2, bias: 0, fF: 2 * (1.5 * 49 + 0.1 * 28) }], "test");
  assert.equal(r.capacitance?.multiplier, undefined);
  const text = `{\n  "devices": [\n    {\n      "id": "${dev.id}",\n      "kind": "capacitor",\n      "label": "x"\n    }\n  ]\n}\n`;
  const out = writeCapacitance(text, { pdk: "x", results: [{ ...r, stored: null }], errors: [] });
  const added = out.split("\n").filter((l) => !text.split("\n").includes(l));
  assert.equal(added.length, 1);
  assert.match(added[0], /^ {6}"capacitance": \{"areaFfPerUm2":1\.5,/);
  // Writing again replaces that line, nothing else.
  assert.equal(writeCapacitance(out, { pdk: "x", results: [{ ...r, stored: null }], errors: [] }), out);
  assert.equal(JSON.parse(out).devices[0].capacitance.areaFfPerUm2, 1.5);
});

// ---------- agent edits ----------

const empty = (pdk: LoadedPdk): Project => ({ format: "latchworks.project/0", name: "ps", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

/** pin -> net of the named part. */
function netsOf(cell: Cell, project: Project, pdk: Pdk, name: string): Record<string, string> {
  const env = { pdk, project };
  const conn = connectivity(cell, env);
  const part = cell.parts.find((p) => p.name === name)!;
  return Object.fromEntries(partPins(part, env).map((p) => [p.name, conn.byPin.get(`${part.id}.${p.name}`)!.name]));
}

const RC: PatchOp[] = [
  { op: "add_part", kind: "vsource", name: "V1", props: { dc: 1, ac: 1 }, connections: { p: "in", n: "0" } },
  { op: "add_part", kind: "res", name: "R1", props: { value: "2k" }, connections: { p: "in", n: "mid" } },
  { op: "add_part", kind: "cap", name: "C1", props: { value: "1.5p" }, connections: { p: "mid", n: "0" } },
];

test("every PDK: realize replaces an ideal res and cap with sized package devices on the same nets, at their places", () => {
  for (const pdk of PDKS) {
    const built = patchProject(empty(pdk), "rc", RC, pdk);
    assert.ok(built.ok, built.errors.join("; "));
    const before = built.project.cells[0];
    const at = Object.fromEntries(before.parts.filter((p) => p.name === "R1" || p.name === "C1").map((p) => [p.name, { x: p.x, y: p.y }]));
    const r = patchProject(built.project, "rc", [{ op: "realize", name: "R1" }, { op: "realize", name: "C1" }], pdk);
    assert.ok(r.ok, `${pdk.id}: ${r.errors.join("; ")}`);
    const cell = r.project.cells[0];
    const r1 = cell.parts.find((p) => p.name === "R1")!;
    const c1 = cell.parts.find((p) => p.name === "C1")!;
    assert.equal(r1.kind, "device");
    assert.equal(c1.kind, "device");
    assert.equal(pdk.devices.find((d) => d.id === r1.device)!.kind, "resistor");
    assert.equal(pdk.devices.find((d) => d.id === c1.device)!.kind, "capacitor");
    assert.deepEqual({ x: r1.x, y: r1.y }, at.R1, "R1 keeps its place");
    assert.deepEqual({ x: c1.x, y: c1.y }, at.C1, "C1 keeps its place");
    const rDev = pdk.devices.find((d) => d.id === r1.device)!;
    const plus = (d: PdkDevice) => d.pins.find((p) => p.role === "plus")!.name;
    const minus = (d: PdkDevice) => d.pins.find((p) => p.role === "minus")!.name;
    const rn = netsOf(cell, r.project, pdk, "R1");
    assert.equal(rn[plus(rDev)], "in");
    assert.equal(rn[minus(rDev)], "mid");
    for (const p of rDev.pins.filter((x) => x.role === "substrate")) assert.equal(rn[p.name], "0", "substrate on ground");
    const cDev = pdk.devices.find((d) => d.id === c1.device)!;
    const cn = netsOf(cell, r.project, pdk, "C1");
    assert.equal(cn[plus(cDev)], "mid");
    assert.equal(cn[minus(cDev)], "0");
    // The reported sizes are the ones drawn, and they hit the values.
    assert.equal(r.sized?.length, 2);
    const sr = r.sized!.find((s) => s.parts[0] === "R1")!;
    assert.deepEqual(r1.params, sr.params);
    assert.ok(Math.abs(rOf(rDev, r1.params!, 1) / 2e3 - 1) <= 0.01);
    assert.ok(Math.abs(cOf(cDev, c1.params!) / 1.5e-12 - 1) <= 0.01);
    assert.ok(r.applied.some((a) => /realized R1 \(ideal 2 kΩ\) as R1/.test(a)), r.applied.join("\n"));
    // A named device, and a value other than the part's.
    const named = patchProject(built.project, "rc", [{ op: "realize", name: "R1", device: resistors(pdk).at(-1)!.id, value: "5k" }], pdk);
    assert.ok(named.ok, named.errors.join("; "));
    const nr = named.project.cells[0].parts.find((p) => p.name === "R1")!;
    assert.equal(nr.device, resistors(pdk).at(-1)!.id);
    assert.ok(Math.abs(rOf(resistors(pdk).at(-1)!, nr.params!, 1) / 5e3 - 1) <= 0.01);
    // Refusals: not a res/cap, a capacitor for a resistor.
    assert.equal(patchProject(built.project, "rc", [{ op: "realize", name: "V1" }], pdk).ok, false);
    const wrong = patchProject(built.project, "rc", [{ op: "realize", name: "R1", device: fixedCaps(pdk)[0].id }], pdk);
    assert.equal(wrong.ok, false);
    assert.match(wrong.errors[0], /is a capacitor/);
  }
});

test("realize keeps every connection of the starter templates' resistors and capacitors", () => {
  const pdk = PDKS[2];
  for (const id of ["miller_opamp", "rf_pa", "ldo", "rf_mixer"]) {
    const cell = createTemplateCell(id, pdk, "top");
    const project: Project = { ...empty(pdk), cells: [cell] };
    const env = { pdk, project };
    const conn = connectivity(cell, env);
    const rc = cell.parts.filter((p) => (p.kind === "res" || p.kind === "cap") && p.value);
    const members = (net: { pins: { part: { name: string; kind: string }; pin: string }[] }, skip: string) =>
      net.pins.filter((q) => q.part.name !== skip && !["label", "gnd", "vdd"].includes(q.part.kind) && q.pin !== "b").map((q) => `${q.part.name}.${q.pin}`).sort().join(",");
    const before = Object.fromEntries(rc.map((p) => [p.name, ["p", "n"].map((pin) => members(conn.byPin.get(`${p.id}.${pin}`)!, p.name))]));
    const r = patchProject(project, "top", rc.map((p) => ({ op: "realize" as const, name: p.name })), pdk);
    assert.ok(r.ok, `${id}: ${r.errors.join("; ")}`);
    const after = r.project.cells[0];
    const conn2 = connectivity(after, { pdk, project: r.project });
    for (const p of rc) {
      const np = after.parts.find((x) => x.name === p.name)!;
      assert.equal(np.kind, "device", `${id} ${p.name}`);
      const dev = pdk.devices.find((d) => d.id === np.device)!;
      const pins = [dev.pins.find((x) => x.role === "plus")!.name, dev.pins.find((x) => x.role === "minus")!.name];
      assert.deepEqual(pins.map((pin) => members(conn2.byPin.get(`${np.id}.${pin}`)!, p.name)), before[p.name], `${id} ${p.name}`);
    }
  }
});

test("add_device with a value sizes the device and reports it; constraints and refusals", () => {
  for (const pdk of PDKS) {
    const r = patchProject(empty(pdk), "t", [
      { op: "add_part", kind: "vsource", name: "V1", props: { dc: 1 }, connections: { p: "a", n: "0" } },
      { op: "add_device", name: "RB", device: "resistor", value: "2k", connections: { p: "a", n: "b" } },
      { op: "add_device", name: "CB", device: "capacitor", value: "1.5p", sizing: { aspect: 2 }, connections: { p: "b", n: "0" } },
      { op: "add_device", name: "RH", device: "resistor", value: "100meg", connections: { p: "b", n: "0" } },
    ], pdk);
    assert.ok(r.ok, `${pdk.id}: ${r.errors.join("; ")}`);
    const cell = r.project.cells[0];
    const rb = cell.parts.find((p) => p.name === "RB")!;
    const rDev = pdk.devices.find((d) => d.id === rb.device)!;
    assert.ok(Math.abs(rOf(rDev, rb.params!, 1) / 2e3 - 1) <= 0.01);
    const cb = cell.parts.find((p) => p.name === "CB")!;
    const cDev = pdk.devices.find((d) => d.id === cb.device)!;
    assert.ok(Math.abs(cOf(cDev, cb.params!) / 1.5e-12 - 1) <= 0.01);
    assert.ok(Math.abs(cb.params!.w / cb.params!.l - 2) < 0.05);
    // 100 MΩ: segments in series, chained from b to ground through nets of their own.
    const rh = r.sized!.find((s) => s.parts[0] === "RH")!;
    assert.ok(rh.segments > 1 && rh.parts.length === rh.segments);
    const first = netsOf(cell, r.project, pdk, rh.parts[0]);
    const last = netsOf(cell, r.project, pdk, rh.parts.at(-1)!);
    const hDev = pdk.devices.find((d) => d.id === rh.device)!;
    assert.equal(first[hDev.pins.find((p) => p.role === "plus")!.name], "b");
    assert.equal(last[hDev.pins.find((p) => p.role === "minus")!.name], "0");
    assert.ok(Math.abs(rOf(hDev, rh.params, rh.segments) / 100e6 - 1) <= 0.01);
    assert.ok(r.applied.some((a) => /added RB \(.*\) w=.* 2 kΩ/.test(a)), r.applied.join("\n"));
    // A width constraint in params, a named device.
    const dev = resistors(pdk)[0];
    const w = dev.params.w.choices?.at(-1) ?? 2;
    const r2 = patchProject(r.project, "t", [{ op: "add_device", name: "RW", device: dev.id, value: "10k", params: { w }, connections: { p: "a", n: "0" } }], pdk);
    assert.ok(r2.ok, r2.errors.join("; "));
    assert.equal(r2.sized![0].params.w, w);
    // Refusals: l with a value, a value on a transistor, a value that is not one.
    for (const op of [
      { op: "add_device", device: dev.id, value: "10k", params: { l: 5 }, connections: { p: "a", n: "0" } },
      { op: "add_device", device: "nmos", value: "10k", connections: { d: "a", g: "a", s: "0" } },
      { op: "add_device", device: "resistor", value: "lots", connections: { p: "a", n: "0" } },
    ] as PatchOp[]) {
      const bad = patchProject(r.project, "t", [op], pdk);
      assert.equal(bad.ok, false, JSON.stringify(op));
      assert.ok(bad.errors[0].length > 20);
    }
  }
});

// ---------- MCP ----------

let nextId = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as JsonRpcMessage & { result?: any };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}

test("MCP: get_pdk_devices shows the density; patch_schematic takes value, sizing and realize", async () => {
  const pdk = PDKS[2];
  const built = patchProject(empty(pdk), "rc", RC, pdk);
  const server = await createMcpServer({ project: built.project, log: () => {} });
  const devs = await callTool(server, "get_pdk_devices", { kind: "capacitor" });
  const cmim = devs.structuredContent.devices.find((d: { id: string }) => d.id === "cap_cmim");
  assert.equal(cmim.density.kind, "capacitor");
  assert.ok(Math.abs(cmim.density.areaFfPerUm2 - 1.5) < 0.05);
  const res = await callTool(server, "get_pdk_devices", { kind: "resistor" });
  assert.ok(res.structuredContent.devices.every((d: { density?: { sheetOhmPerSq: number } }) => d.density && d.density.sheetOhmPerSq > 0));

  const patch = await callTool(server, "patch_schematic", {
    cell: "rc",
    ops: [
      { op: "add_device", name: "R9", device: "rppd", value: "2k", sizing: { w: 1, maxL: 50, tolerancePct: 0.5, maxSegments: 4 }, connections: { p: "mid", n: "0" } },
      { op: "realize", name: "C1", sizing: { aspect: 1, m: 1 } },
      { op: "realize", name: "R1", device: "resistor", value: "3k" },
    ],
  });
  assert.ok(!patch.isError, patch.content[0].text);
  assert.equal(patch.structuredContent.ok, true, JSON.stringify(patch.structuredContent.errors));
  assert.equal(patch.structuredContent.sized.length, 3);
  const r9 = patch.structuredContent.sized.find((s: { parts: string[] }) => s.parts[0] === "R9");
  assert.equal(r9.params.w, 1);
  assert.ok(Math.abs(r9.achieved / 2e3 - 1) <= 0.005);
  // A key the schema does not list is refused, naming it.
  const bad = await callTool(server, "patch_schematic", { cell: "rc", ops: [{ op: "add_device", device: "rppd", value: "1k", sizing: { width: 2 }, connections: { p: "mid", n: "0" } }] });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text!, /sizing\.width/);
});
