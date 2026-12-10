// Which schematic parts the chip needs and which are the testbench, and the LVS verdict that
// follows: a layout that leaves out a part inside the cell is "incomplete", never "clean".

import assert from "node:assert/strict";
import { test } from "node:test";
import { chipCircuit, chipPartsNote, chipScope, joinProbeNets, listIds } from "../core/chip-parts.ts";
import { generateLayoutFromCell, lvsVerdictText, runLvs } from "../core/layout.ts";
import type { Circuit, Instance } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { createTemplateCell } from "../core/model/templates.ts";
import type { Project } from "../core/model/types.ts";

const pdk = loadPdk("sky130");
const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
const pmos = pdk.devices.find((d) => d.kind === "pmos")!;
const mos = (id: string, dev = nmos, d: string, g: string, s: string, b: string): Instance =>
  ({ id, device: dev.id, conn: { [dev.pins[0].name]: d, [dev.pins[1].name]: g, [dev.pins[2].name]: s, [dev.pins[3].name]: b }, params: { w: 1, l: 0.15 } }) as Instance;
const res = (id: string, p: string, n: string): Instance => ({ id, passive: "r", value: 1000, conn: { p, n } }) as Instance;
const cap = (id: string, p: string, n: string): Instance => ({ id, passive: "c", value: 1e-12, conn: { p, n } }) as Instance;

/** An inverter with a feedback resistor (inside the cell), a load capacitor (on the output pin), a source and a probe. */
function circuit(extra: Partial<Circuit> = {}): Circuit {
  return {
    format: "latchworks.circuit/0",
    name: "inv",
    ground: "0",
    globals: ["vdd"],
    ports: ["in", "out"],
    instances: [
      mos("MN", nmos, "x", "in", "0", "0"),
      mos("MP", pmos, "x", "in", "vdd", "vdd"),
      { id: "VP", probe: true, conn: { p: "x", n: "out" } } as Instance,
      res("RF", "x", "in"),
      cap("CL", "out", "0"),
      { id: "VDD", source: "voltage", dc: 1.8, conn: { p: "vdd", n: "0" } } as Instance,
      res("RS", "src", "in"),
      cap("CS", "src", "0"),
    ],
    analyses: [],
    ...extra,
  };
}

test("parts inside the cell are chip parts; sources, probes, port loads and what hangs off them are the testbench", () => {
  const scope = chipScope(circuit(), { replacements: { resistor: ["sky130_fd_pr__res_xhigh_po"] } });
  assert.deepEqual(scope.chip.map((p) => p.id), ["RF"]);
  assert.deepEqual(scope.testbench.map((p) => p.id).sort(), ["CL", "CS", "RS", "VDD", "VP"]);
  const rf = scope.chip[0];
  assert.equal(rf.what, "ideal resistor");
  assert.match(rf.fix, /Replace RF with a PDK resistor \(sky130_fd_pr__res_xhigh_po\).*off-chip/);
  assert.match(scope.testbench.find((p) => p.id === "CL")!.why, /load on the cell's ports/);
  assert.match(scope.testbench.find((p) => p.id === "VP")!.why, /plain wire/);
  // No resistor device in the PDK: the fix says to build it from other devices.
  assert.match(chipScope(circuit()).chip[0].fix, /no resistor device/);
});

test("a part marked off chip is the testbench, and so is what reaches the chip only through it", () => {
  const scope = chipScope(circuit({ offChip: ["RF"] }));
  assert.deepEqual(scope.chip, []);
  assert.match(scope.testbench.find((p) => p.id === "RF")!.why, /marked off-chip/);
  // A chip part pulls in the parts beyond it: R2 reaches the chip only through R1.
  const chain = circuit({ instances: [...circuit().instances, res("R1", "x", "mid"), res("R2", "mid", "deep")] });
  assert.deepEqual(chipScope(chain).chip.map((p) => p.id).sort(), ["R1", "R2", "RF"]);
});

test("the chip circuit leaves out the testbench and joins the nets of each probe", () => {
  const c = chipCircuit(circuit());
  assert.deepEqual(c.instances.map((i) => i.id).sort(), ["MN", "MP", "RF"]);
  const mn = c.instances.find((i) => i.id === "MN") as { conn: Record<string, string> };
  assert.ok(Object.values(mn.conn).includes("out") || Object.values(mn.conn).includes("x"));
  const rf = c.instances.find((i) => i.id === "RF") as { conn: Record<string, string> };
  assert.equal(rf.conn.p, (mn.conn[nmos.pins[0].name]), "both sides of the probe are one net");
});

test("listIds and the note say which parts and what to do", () => {
  assert.equal(listIds([{ id: "R1" }, { id: "R2" }, { id: "U1" }]), "R1, R2 and U1");
  assert.equal(listIds([{ id: "R1" }]), "R1");
  assert.equal(listIds([1, 2, 3, 4].map((i) => ({ id: `C${i}` })), 2), "C1, C2 and 2 more");
  assert.equal(chipPartsNote({ chip: [], testbench: [] }), "");
  assert.match(chipPartsNote(chipScope(circuit())), /^1 schematic part inside the cell has no layout: RF \(ideal resistor\)\. Replace it with PDK devices, or mark it off-chip/);
});

function templateCircuit(id: string, p: Pdk): Circuit {
  const cell = createTemplateCell(id, p);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: p.id, version: p.version }, corner: p.simulator.ngspice.defaultCorner, cells: [cell] };
  return toCircuit(cell, { pdk: p, project }).circuit;
}

test("LVS is incomplete, not clean, when parts inside the cell have no layout", () => {
  const ldo = templateCircuit("ldo", pdk);
  const lvs = runLvs(ldo, generateLayoutFromCell(ldo, { pdk }), { pdk });
  assert.equal(lvs.verdict, "incomplete");
  assert.equal(lvs.clean, false, "not clean while the chip is missing parts");
  assert.equal(lvs.devicesMatch, true, "the transistors that were laid out match");
  assert.deepEqual(lvs.unlaid.chip.map((p) => p.id).sort(), ["R1", "R2", "U1"]);
  assert.ok(lvs.unlaid.testbench.some((p) => p.id === "CL") && lvs.unlaid.testbench.some((p) => p.id === "RL"), "the load is off chip");
  assert.match(lvs.summary, /3 schematic parts inside the cell have no layout/);
  assert.match(lvs.summary, /Replace them with PDK devices, or mark them off-chip/);
  assert.deepEqual(lvsVerdictText(lvs), { badge: "LVS incomplete", status: "LVS: 3 parts without layout", tone: "warn" });

  // The cell holding that layout: its pins (vout, vdd, ...) are not the schematic's ports, so the
  // parts on those nets stay chip parts rather than "loads on the cell's ports".
  const cell = createTemplateCell("ldo", pdk);
  const withLayout = { ...cell, layout: generateLayoutFromCell(ldo, { pdk }) };
  assert.ok(withLayout.layout.pins?.length, "the generated layout has pins");
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [withLayout] };
  const saved = toCircuit(withLayout, { pdk, project }).circuit;
  assert.deepEqual(runLvs(saved, withLayout.layout, { pdk }).unlaid.chip.map((p) => p.id).sort(), ["R1", "R2", "U1"]);

  // Marked off chip, the same parts leave a clean verdict.
  const marked = { ...ldo, offChip: [...(ldo.offChip ?? []), "R1", "R2", "U1"] };
  const again = runLvs(marked, generateLayoutFromCell(marked, { pdk }), { pdk });
  assert.equal(again.verdict, "clean");
  assert.equal(again.clean, true);
  assert.deepEqual(lvsVerdictText(again).tone, "good");
});

test("a cell made only of PDK devices (and its testbench) is LVS clean", () => {
  for (const id of ["folded_cascode", "strongarm", "ring_vco"]) {
    const c = templateCircuit(id, pdk);
    const lvs = runLvs(c, generateLayoutFromCell(c, { pdk }), { pdk });
    assert.equal(lvs.verdict, "clean", `${id}: ${lvs.summary}`);
    assert.deepEqual(lvs.unlaid.chip, []);
  }
});

/** A unity-gain buffer: the amplifier's inverting input is the output, through a loop probe. */
function buffer(): Circuit {
  return {
    format: "latchworks.circuit/0",
    name: "buf",
    ground: "0",
    globals: ["vdd"],
    ports: ["inp", "out"],
    instances: [
      mos("M1", nmos, "o1", "fb", "t", "0"),
      mos("M2", nmos, "out", "inp", "t", "0"),
      mos("M3", pmos, "o1", "o1", "vdd", "vdd"),
      mos("M4", pmos, "out", "o1", "vdd", "vdd"),
      mos("M5", nmos, "t", "vdd", "0", "0"),
      { id: "IP", probe: true, conn: { p: "out", n: "fb" } } as Instance,
    ],
    analyses: [],
  };
}

test("a loop probe is a wire on the chip: the generator draws its two nets as one, keeping the port's name, and LVS compares them so", () => {
  const c = buffer();
  const layout = generateLayoutFromCell(c, { pdk });
  assert.ok(!layout.ports.includes("fb") && layout.ports.includes("out"), `ports ${layout.ports.join(", ")}: the probe's inner net is not brought out apart`);
  assert.equal(runLvs(c, layout, { pdk }).verdict, "clean");
  // A layout that leaves the loop open (the input on a pin of its own) does not match.
  const open = { ...c, ports: [...c.ports!, "fb"], instances: c.instances.filter((i) => i.id !== "IP") };
  assert.notEqual(runLvs(c, generateLayoutFromCell(open, { pdk }), { pdk }).verdict, "clean");
  const joined = joinProbeNets(c);
  const m1 = joined.instances.find((i) => i.id === "M1") as { conn: Record<string, string> };
  assert.equal(m1.conn[nmos.pins[1].name], "out", "the port keeps its name");
  assert.equal(joinProbeNets(open), open, "nothing to join: the same circuit");
});

test("inside a block, the block's own off-chip parts and probes are its testbench too", () => {
  const inner = buffer();
  const top: Circuit = {
    ...inner,
    name: "top",
    ports: ["a", "y"],
    instances: [{ id: "X1", block: "buf", nets: ["a", "y"] } as Instance],
    subcircuits: [{ name: "buf", ports: ["inp", "out"], instances: [...inner.instances, cap("CL", "out", "0"), cap("CC", "o1", "out")] as never, offChip: ["CC"] }],
  };
  const sub = chipCircuit(top).subcircuits![0];
  assert.deepEqual(sub.instances.map((i) => i.id).sort(), ["M1", "M2", "M3", "M4", "M5"], "the block's port load, off-chip part and probe are gone");
  const m1 = sub.instances.find((i) => i.id === "M1") as { conn: Record<string, string> };
  assert.equal(m1.conn[nmos.pins[1].name], "out", "the probe's nets are one inside the block");
  assert.deepEqual(chipScope(top).testbench, [], "the block's testbench is not the cell's");
  assert.deepEqual(chipScope(top).chip, []);
});
