// Dogfood, round 3: a GF180MCU two-stage Miller OTA taken through the MCP tools to a Tiny Tapeout
// submission, as an agent would. What it showed, held here without a simulator:
// - A package capacitor or resistor added by value ("CC.value") is a knob: its length at its
//   present width, the value's bounds turned into lengths (`passiveValueKnob`).
// - The analog tile keeps Metal5 for its power grid and GF180MCU's only capacitors are MIM on
//   Metal4/Metal5: the shuttle check says what to use instead (a MOS capacitor at the measured
//   Cox), and `harness` op=plan says so before anything is placed (`harnessDeviceProblems`).
// - A loop-gain spec with no signal reads "of the loop gain" in its description (CACE), not "of ?".
// - A symmetric pair one side of which the loop probe joins to the output (the buffer's input pair)
//   is not compared for balance (`probeJoinedNets`, `MismatchOptions.joined`).
// The optimizer and the sensitivity run on the value knob are in the -engine test.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { passiveValue } from "../core/passive-size.ts";
import { layoutCircuit } from "../core/model/circuit.ts";
import { probeJoinedNets } from "../core/chip-parts.ts";
import { checkParasiticMismatch } from "../core/pex-budget.ts";
import { deviceDrawsOn, harnessDeviceProblems } from "../core/harness-submission.ts";
import { describe } from "../app/src/model/specs.ts";
import { passiveValueKnob } from "../tools/mcp-tools-sim.ts";
import type { Circuit } from "../core/netlist.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { call, millerOtaServer } from "./dogfood-gf180-miller-ota-fixture.ts";

const pdk = loadPdk("gf180mcu");
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a / b - 1) < tol, `${what}: ${a} against ${b}`);

async function otaProject() {
  const server = await millerOtaServer(pdk);
  const project = server.store.read() as Project;
  return { server, project, cell: project.cells.find((c) => c.name === "ota")! as Cell };
}

test("a package passive added by value is tuned as its length: the bounds and start in lengths, the value following", async () => {
  const { server, project, cell } = await otaProject();
  const part = (name: string) => cell.parts.find((p) => p.name === name) as { device: string; params: Record<string, number> };
  const value = (name: string, l: number) => passiveValue(pdk, part(name).device, { ...part(name).params, l })!;
  const rz = passiveValueKnob(project, cell, pdk, "RZ.value", { min: 2e3, max: 1e4, initial: 5e3 })!;
  assert.equal(rz.target, "RZ.l");
  near(value("RZ", rz.min!), 2e3, 1e-4, "RZ at its lower length");
  near(value("RZ", rz.max!), 1e4, 1e-4, "RZ at its upper length");
  near(value("RZ", rz.initial!), 5e3, 1e-4, "RZ at its start");
  near(rz.initial!, part("RZ").params.l, 0.01, "the start is the length it was sized to");
  assert.match(rz.note, /^RZ\.value is tuned as RZ\.l at w = [\d.]+ µm: 2 kΩ to 10 kΩ is l = [\d.]+ to [\d.]+ µm\.$/);
  const cc = passiveValueKnob(project, cell, pdk, "CC.value", { min: 0.3e-12, max: 3e-12 })!;
  assert.equal(cc.target, "CC.l");
  near(value("CC", cc.max!), 3e-12, 1e-4, "CC at its upper length");
  // A value the width cannot reach is kept within l's limits, and the note says so.
  // A step in Ω is the same step in length, on the package's grid.
  const stepped = passiveValueKnob(project, cell, pdk, "RZ.value", { min: 2e3, max: 1e4, step: 500 })!;
  const lGrid = pdk.devices.find((d) => d.id === part("RZ").device)!.params.l.step!;
  assert.ok(Math.abs(stepped.step! / lGrid - Math.round(stepped.step! / lGrid)) < 1e-6, `${stepped.step} on the ${lGrid} µm grid`);
  near(value("RZ", stepped.min! + stepped.step!) - value("RZ", stepped.min!), 500, 0.05, "one step");
  // Through the tool, a range one step wide keeps both ends (bounds on the grid, not on the step).
  assert.doesNotMatch(JSON.stringify(await call(server, "optimize_circuit", { cell: "ota", params: [{ target: "CC.value", min: 0.6e-12, max: 1.1e-12, step: 0.5e-12 }], maxEvals: 1 }, null)), /maximum must be above/);
  // A range the length cannot span at this width says what it can reach.
  const far = passiveValueKnob(project, cell, pdk, "CC.value", { min: 10e-9, max: 20e-9 })!;
  assert.match(far.problem!, /^CC\.value cannot span 10 nF to 20 nF at w = [\d.]+ µm: its length reaches [\d.]+ [fp]F to [\d.]+ pF\. Give bounds within that range, or change its width or m first\.$/);
  assert.match((await call(server, "optimize_circuit", { cell: "ota", params: [{ target: "CC.value", min: 10e-9, max: 20e-9 }] }, true)).text, /CC\.value cannot span 10 nF to 20 nF/);
  const wide = passiveValueKnob(project, cell, pdk, "CC.value", { min: 1e-15, max: 1e-9 })!;
  assert.equal(wide.min, pdk.devices.find((d) => d.id === part("CC").device)!.params.l.min);
  assert.equal(wide.max, pdk.devices.find((d) => d.id === part("CC").device)!.params.l.max);
  assert.match(wide.note, /kept within l's limits \(/);
  // Without bounds (sensitivity) only the target and a note.
  assert.deepEqual(Object.keys(passiveValueKnob(project, cell, pdk, "CC.value")!).sort(), ["note", "target"]);
  // The key's case does not matter; anything else is not a value knob and is left to the usual checks.
  assert.equal(passiveValueKnob(project, cell, pdk, "CC.VALUE")?.target, "CC.l");
  for (const t of ["M1.value", "var:CC.value", "CC+RZ.value", "NOSUCH.value", "CC.w", "CC", "", ".value", "CC.value.x", "IB.value", "CL.value"]) {
    assert.equal(passiveValueKnob(project, cell, pdk, t, { min: 1, max: 2 }), null, t);
  }
  // A width written as an expression is not known here: no mapping, rather than one at the default width.
  const exprCell = { ...cell, parts: cell.parts.map((p) => (p.name === "CC" ? { ...p, params: { ...(p as { params: object }).params, w: "wcap" } } : p)) } as Cell;
  assert.equal(passiveValueKnob({ ...project, cells: [exprCell] }, exprCell, pdk, "CC.value", { min: 1e-12, max: 2e-12 }), null);
});

test("the analog tile's Metal5: the plan names the MIM capacitor and a MOS capacitor at the measured Cox; placing says the same", async () => {
  const server = await millerOtaServer(pdk);
  const project = server.store.read() as Project;
  const cell = project.cells.find((c) => c.name === "ota")!;
  const { circuit } = layoutCircuit(cell, { pdk, project });
  const [p] = harnessDeviceProblems(circuit, pdk, "tt-analog-1x2");
  assert.equal(p.id, "layers");
  const cox = (pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!.noise as { cox: number }).cox;
  assert.match(p.message, /^CC \(cap_mim_2f0_m4m5_noshield\) is drawn on Metal 5 \(Metal5\), which the shuttle keeps for its own power grid\. No capacitor of the package avoids it: use a MOS capacitor \(nfet_03v3 with drain, source and bulk on one net, its gate biased past threshold, about ([\d.]+) fF\/µm² of gate\) or keep it off chip, then generate the core and place it\.$/);
  assert.equal(Number(p.message.match(/about ([\d.]+) fF/)![1]), Number((cox * 1e15).toPrecision(2)));
  // Every MIM capacitor of the package is on Metal5; none of its transistors is.
  for (const d of pdk.devices) assert.equal(deviceDrawsOn(pdk, d.id, "MET5"), d.kind === "capacitor", d.id);
  // Off chip, nothing to say; a block's device is named under the block; a hostile name is no device.
  const off: Circuit = { ...circuit, offChip: [...(circuit.offChip ?? []), "CC"] };
  assert.deepEqual(harnessDeviceProblems(off, pdk, "tt-analog-1x2"), []);
  const cc = circuit.instances.find((i) => i.id === "CC")!;
  const comp = { name: "comp", ports: ["a", "b"], instances: [cc] } as never;
  const nested: Circuit = { ...circuit, instances: [...circuit.instances.filter((i) => i.id !== "CC"), { id: "X1", block: "comp", nets: ["x2", "mid"] } as never], subcircuits: [...(circuit.subcircuits ?? []), comp] };
  assert.match(harnessDeviceProblems(nested, pdk, "tt-analog-1x2")[0].message, /^X1\/CC \(/);
  // A block off the chip (a test bench's driver) is not drawn, nor a block placed by nothing, nor a part of a block its own cell keeps off chip.
  assert.deepEqual(harnessDeviceProblems({ ...nested, offChip: [...(nested.offChip ?? []), "X1"] }, pdk, "tt-analog-1x2"), []);
  assert.deepEqual(harnessDeviceProblems({ ...nested, instances: nested.instances.filter((i) => i.id !== "X1") }, pdk, "tt-analog-1x2"), []);
  assert.deepEqual(harnessDeviceProblems({ ...nested, subcircuits: [{ ...(comp as object), offChip: ["CC"] } as never] }, pdk, "tt-analog-1x2"), []);
  // A block placing itself is walked once.
  const loop = { name: "comp", ports: ["a", "b"], instances: [cc, { id: "X9", block: "comp", nets: ["a", "b"] }] } as never;
  assert.equal(harnessDeviceProblems({ ...nested, subcircuits: [loop] }, pdk, "tt-analog-1x2").length, 1);
  // A package with a capacitor drawn clear of Metal5 names it instead of a MOS capacitor.
  const clearCap = { ...pdk.devices.find((d) => d.kind === "capacitor")!, id: "cap_mos_test" };
  const withClear = { ...pdk, devices: [...pdk.devices, clearCap] };
  assert.match(harnessDeviceProblems(circuit, withClear, "tt-analog-1x2")[0].message, /Use cap_mos_test instead, then generate the core and place it\.$/);
  const hostile: Circuit = { ...circuit, instances: [{ id: "X", device: "toString", conn: {} }, { id: "Y", device: "constructor", conn: {} }] as never, subcircuits: [] };
  assert.deepEqual(harnessDeviceProblems(hostile, pdk, "tt-analog-1x2"), []);
  assert.equal(deviceDrawsOn(pdk, "__proto__", "MET5"), false);
  assert.deepEqual(harnessDeviceProblems(circuit, pdk, "no-such-harness"), []);
  // SKY130's harnesses keep no layer.
  const sky = loadPdk("sky130");
  for (const id of Object.keys(sky.layout?.harnesses ?? {})) assert.deepEqual(harnessDeviceProblems({ instances: [{ id: "C1", device: sky.devices.find((d) => d.kind === "capacitor")!.id, conn: {} }] as never }, sky, id), []);

  // Through the tools: the plan says it, the placement's shuttle check says it with its own next step.
  const plan = await call(server, "harness", { op: "plan", cell: "ota" });
  assert.deepEqual(plan.problems, [p.message]);
  const placed = await call(server, "harness", { op: "place", cell: "ota" });
  assert.equal(placed.shuttlePrecheck.pass, false);
  assert.match(placed.shuttlePrecheck.problems[0], /^CORE\/CC \(cap_mim_2f0_m4m5_noshield\) is drawn on Metal 5 .* use a MOS capacitor .* or keep it off chip, then place the core again\.$/);
});

test("the buffer's input pair is not compared across the loop probe; the other pairs still are", async () => {
  const server = await millerOtaServer(pdk);
  await call(server, "set_layout_constraints", { cell: "ota", action: "add", constraints: [
    { kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d", dummies: true },
    { kind: "matched-group", devices: ["M3", "M4"], pattern: "common-centroid-1d" },
    { kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]] },
  ] });
  const r = await call(server, "generate_and_verify_layout", { cell: "ota" });
  assert.equal(r.lvs.clean, true, r.lvs.summary);
  assert.deepEqual(r.pex.notCompared, ["out and inn are not compared: IP1 joins inp to out on the chip, so the pair's two sides are different nets."]);
  for (const u of r.pex.unbalanced ?? []) assert.ok(!u.nets.includes("out") && !u.nets.includes("inn"), JSON.stringify(u));

  // The rule itself: one side joined is left out; both joined (each its own probe) or neither, compared.
  const nets = { a: { r: 10, c: 10e-15, cc: 0 }, b: { r: 10, c: 30e-15, cc: 0 } };
  const pair = [{ id: "N1", kind: "net", net: "a", role: "diff-pair", partnerNet: "b" }] as never;
  const one = checkParasiticMismatch(pair, { nets }, { joined: new Map([["A", { nets: ["fb"], probes: ["IP1"] }]]) });
  assert.deepEqual([one.alerts.length, one.notCompared], [0, ["a and b are not compared: IP1 joins fb to A on the chip, so the pair's two sides are different nets."]]);
  const both = checkParasiticMismatch(pair, { nets }, { joined: new Map([["a", { nets: ["fa"], probes: ["P1"] }], ["b", { nets: ["fb"], probes: ["P2"] }]]) });
  assert.deepEqual([both.alerts.length, both.notCompared], [1, undefined]);
  assert.deepEqual([checkParasiticMismatch(pair, { nets }).alerts.length, checkParasiticMismatch(pair, { nets }, { joined: new Map() }).notCompared], [1, undefined]);
});

test("probeJoinedNets: the net each probe chain keeps, the nets merged into it, and nothing without probes", () => {
  const probe = (id: string, p: string, n: string) => ({ id, probe: true, conn: { p, n } });
  const c = (instances: unknown[], ports: string[] = []): Circuit => ({ name: "t", instances, ports, ground: "0" }) as never;
  assert.deepEqual([...probeJoinedNets(c([{ id: "R1", passive: "res", conn: { p: "a", n: "b" }, value: 1 }]))], []);
  assert.deepEqual([...probeJoinedNets(c([probe("P1", "out", "inp"), probe("P2", "inp", "fb")], ["out"]))], [["out", { nets: ["inp", "fb"], probes: ["P1", "P2"] }]]);
  // A probe on one net joins nothing; one to ground keeps ground's name.
  assert.deepEqual([...probeJoinedNets(c([probe("P1", "a", "a")]))], []);
  assert.deepEqual([...probeJoinedNets(c([probe("P1", "out", "inp"), probe("P2", "out", "out")], ["out"]))], [["out", { nets: ["inp"], probes: ["P1"] }]]);
  assert.deepEqual([...probeJoinedNets(c([probe("P1", "x", "0")]))], [["0", { nets: ["x"], probes: ["P1"] }]]);
});

test("a loop-gain spec without a signal is described as the loop gain; one supply as the supply (the CACE descriptions)", async () => {
  const m = (analysis: string, kind: string, extra: Record<string, unknown> = {}) => ({ name: "x", analysis, kind, ...extra }) as never;
  assert.equal(describe(m("stb", "gain")), "Low-frequency gain of the loop gain · Stability");
  assert.equal(describe(m("stb", "pm")), "Phase margin of the loop gain · Stability");
  assert.match(describe(m("stb", "gain", { signal: "loop_gain" })), /^Low-frequency gain of (?!the loop gain).+ · Stability$/);
  assert.equal(describe(m("ac", "gain")), "Low-frequency gain of ? · AC");
  assert.equal(describe(m("op", "current", { signal: "supply" })), "Supply current of the supply · Operating point");
  assert.equal(describe(m("op", "current", { signal: "supply_core" })), "Supply current of CORE supply · Operating point");
  assert.match(describe(m("hb", "rf_pae", { signal: "out", reference: "supply" })), / from the supply · /);
  const server = await millerOtaServer(pdk);
  const yaml = (await call(server, "export_design", { format: "cace", cell: "ota" })).files["cace.yaml"] as string;
  assert.doesNotMatch(yaml, / of \?/);
  assert.match(yaml, /description: "?Low-frequency gain of the loop gain · Stability"?\n/);
});
