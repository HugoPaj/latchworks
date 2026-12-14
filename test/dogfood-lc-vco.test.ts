// Dogfood round: an IHP SG13G2 LC VCO on the package's centre-tapped spiral inductor, a
// differential MOS varactor and a MIM capacitor. What it turned up in the tool: the post-layout
// netlist named the inductor's model without defining it, the varactor's terminal on one node of
// its comb, the comb's poly bar fed from one end on a minimum-width metal 1, and the MIM
// capacitor's bottom plate reached through single cuts under a width rule (their cut array, grown
// towards the plate, stood inside Via4's MIM spacing and was dropped whole). Together they took
// the oscillator's 0.8 V swing to nothing after layout.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { describeCircuit, formatDigestText } from "../core/agent-motifs.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { rewriteSubcktPorts } from "../core/model/cell-views.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { deriveRules, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import type { LayoutConstraint } from "../core/layout-constraints.ts";
import { extractParasiticSubckt, type PexResult } from "../core/pex.ts";
import type { PassiveInstance } from "../core/netlist.ts";

const pdk = loadPdk("ihp-sg13g2");
const rules = deriveRules(pdk);

function cellOf(ops: unknown[], pins: string[]): { project: Project; circuit: Circuit } {
  const empty: Project = { format: "latchworks.project/0", name: "vco", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, "tank", [...ops, ...pins.map((name) => ({ op: "add_part", kind: "pin", name, props: { dir: "inout" } }))] as Parameters<typeof patchProject>[2], pdk, { createIfMissing: true });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return { project: r.project, circuit: toCircuit(r.project.cells[0], { pdk, project: r.project }).circuit };
}

/** The resistance between two nodes of the extraction's network of one net. */
function between(pex: PexResult, net: string, a: string, b: string): number {
  const rs = pex.subckt.instances.filter((i): i is PassiveInstance => "passive" in i && i.passive === "r" && (pex.owners[i.id] ?? []).includes(net));
  const conn = (r: PassiveInstance) => r.conn as Record<string, string>;
  const names = [...new Set(rs.flatMap((r) => [conn(r).p, conn(r).n]))];
  assert.ok(names.includes(a) && names.includes(b), `${a}, ${b} in ${names.join(" ")}`);
  const idx = new Map(names.filter((n) => n !== b).map((n, i) => [n, i]));
  const n = idx.size;
  const G = Array.from({ length: n }, () => new Float64Array(n));
  for (const r of rs) {
    const i = idx.get(conn(r).p), j = idx.get(conn(r).n), g = 1 / (r.value as number);
    if (i !== undefined) G[i][i] += g;
    if (j !== undefined) G[j][j] += g;
    if (i !== undefined && j !== undefined) {
      G[i][j] -= g;
      G[j][i] -= g;
    }
  }
  const x = new Float64Array(n);
  x[idx.get(a)!] = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(G[r][c]) > Math.abs(G[p][c])) p = r;
    [G[c], G[p]] = [G[p], G[c]];
    [x[c], x[p]] = [x[p], x[c]];
    for (let r = c + 1; r < n; r++) {
      const f = G[r][c] / G[c][c];
      if (!f) continue;
      for (let k = c; k < n; k++) G[r][k] -= f * G[c][k];
      x[r] -= f * x[c];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let s = x[r];
    for (let k = r + 1; k < n; k++) s -= G[r][k] * x[k];
    x[r] = s / G[r][r];
  }
  return x[idx.get(a)!];
}

const clean = (layout: LayoutCell, circuit: Circuit) => {
  assert.deepEqual(runDrc(layout, rules).map((v) => `${v.rule} ${v.layer}`), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.clean, true, lvs.summary);
};

test("the post-layout netlist defines the package inductor's model it places", () => {
  const { circuit } = cellOf([{ op: "add_device", name: "L1", device: "inductor2", params: { w: 4, s: 2.1, d: 80, nr: 2 }, connections: { la: "a", lb: "b", sub: "0" } }], ["a", "b"]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "tank" });
  for (const mode of ["distributed", "lumped"] as const) {
    const pex = extractParasiticSubckt(circuit, layout, { pdk }, { mode });
    const model = /^\.subckt (lw_inductor2_\S+) /m.exec(pex.spice);
    assert.ok(model, `${mode}: ${pex.spice.slice(0, 1500)}`);
    assert.match(pex.spice, new RegExp(`^X\\S* .* ${model[1]}$`, "m"), `${mode}: the coil placed on its model`);
    // Defined before the extraction's own subcircuit closes, never inside it.
    const top = pex.spice.search(/^\.subckt (?!lw_inductor)/m);
    assert.ok(model.index < top, `${mode}: the model comes first`);
  }
});

test("a differential varactor's combs are strapped on metal 2 over every finger, and its terminals sit on each finger", () => {
  const nx = 10;
  const { circuit } = cellOf([{ op: "add_device", name: "CV1", device: "sg13_hv_svaricap", params: { w: 9.74, l: 0.8, nx }, connections: { g1: "a", g2: "b", w: "vdd", bn: "0" } }], ["a", "b", "vdd"]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "tank" });
  clean(layout, circuit);
  const gates = layout.shapes.filter((s) => s.layer === "POLY" && s.role === "gate");
  for (const net of ["a", "b"]) {
    const fingers = gates.filter((s) => s.net === net);
    assert.equal(fingers.length, nx);
    const vias = layout.shapes.filter((s) => s.layer === "VIA1" && s.net === net);
    for (const f of fingers) assert.ok(vias.some((v) => v.x1 >= f.x1 && v.x2 <= f.x2), `${net}: a via 1 over the finger at ${f.x1}`);
    const xs = fingers.map((f) => (f.x1 + f.x2) / 2);
    assert.ok(
      layout.shapes.some((s) => s.layer === "MET2" && s.net === net && s.x1 <= Math.min(...xs) && s.x2 >= Math.max(...xs)),
      `${net}: one metal-2 strap from the first finger to the last`,
    );
  }
  const ex = extractLayout(layout, { pdk });
  const cv = ex.devices.find((d) => d.id === "CV1" || d.kind === "capacitor")!;
  assert.equal(cv.plates?.plus?.length, nx);
  assert.equal(cv.plates?.minus?.length, nx);
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { mode: "distributed" });
  // From the pin to the comb: 16 and 13 Ω before the strap (a 13.5 Ω metal-1 line fed from one
  // end); 6.3 and 3.4 Ω with it, the plus comb's riser crossing the device's height.
  for (const [net, role] of [["a", "plus"], ["b", "minus"]]) {
    const node = Object.keys(Object.fromEntries(pex.subckt.instances.flatMap((i) => ("passive" in i ? Object.values(i.conn as Record<string, string>) : [])).map((n) => [n, 1]))).find((n) => n.startsWith(`${net}_`) && n.endsWith(`_${role}`))!;
    assert.ok(node, `${net}: the varactor's terminal node`);
    const r = between(pex, net, net, node);
    assert.ok(r < 8, `${net}: ${r.toFixed(2)} Ω from the pin to the comb`);
  }
});

test("a MIM capacitor's bottom plate on a wide net goes down through cut arrays, clear of the plate's Via4 spacing", () => {
  const { circuit } = cellOf([{ op: "add_device", name: "CT", device: "cap_cmim", params: { w: 20, l: 20 }, connections: { p: "a", n: "b" } }], ["a", "b"]);
  const wide: LayoutConstraint[] = ["a", "b"].map((net) => ({ id: `W${net}`, kind: "net", net, minWidthNm: 4000 }) as LayoutConstraint);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "tank", layoutConstraints: wide });
  clean(layout, circuit);
  for (const cut of ["VIA2", "VIA3", "VIA4"]) {
    const n = layout.shapes.filter((s) => s.layer === cut && s.net === "b").length;
    assert.ok(n > 1, `${cut} on the bottom plate's net: ${n}`);
  }
});

test("the digest gives every size a device has, and a spiral inductor's L, R, Q and self-resonance", () => {
  const { project } = cellOf(
    [
      { op: "add_device", name: "L1", device: "inductor2", params: { w: 4, s: 2.1, d: 80, nr: 2 }, connections: { la: "a", lb: "b", sub: "0" } },
      { op: "add_device", name: "CV1", device: "sg13_hv_svaricap", params: { w: 3.74, l: 0.3, nx: 4 }, connections: { g1: "a", g2: "b", w: "vdd", bn: "0" } },
    ],
    ["a", "b", "vdd"],
  );
  const text = formatDigestText(describeCircuit(project, project.cells[0], { pdk, project }));
  assert.match(text, /- L1 inductor2 w=4 .*s=2\.1.*d=80.*nr=2 .*\(.*nH.*Q/, text);
  assert.match(text, /- CV1 sg13_hv_svaricap w=3\.74 l=0\.3 .*nx=4/, text);
});

test("an extracted view that defines the inductor's model first: Sync ports rewrites the view's own subcircuit, and two views' copies of the model are written once", () => {
  const { circuit } = cellOf([{ op: "add_device", name: "L1", device: "inductor2", params: { w: 4, s: 2.1, d: 80, nr: 2 }, connections: { la: "a", lb: "b", sub: "0" } }], ["a", "b"]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "tank" });
  const pex = extractParasiticSubckt(circuit, layout, { pdk });
  const model = /^\.subckt (lw_inductor2_\S+) (.*)$/m.exec(pex.spice)!;
  const own = /^\.subckt (tank\S*) /m.exec(pex.spice)![1];
  const synced = rewriteSubcktPorts(pex.spice, "tank", ["a", "b", "c"], own);
  assert.ok(synced.includes(model[0]), "the model's ports are left alone");
  assert.match(synced, new RegExp(`^\\.subckt ${own} a b c$`, "m"));
  // Two blocks on extracted views of the same coil: one definition of its model.
  const view = (name: string) => pex.spice.replace(new RegExp(`\\b${own}\\b`, "g"), name);
  const top: Circuit = {
    format: "latchworks.circuit/0",
    name: "t",
    ground: "0",
    rawSubckts: [view("half1"), view("half2")],
    instances: [
      { id: "X1", block: "half1", nets: pex.ports.map((p) => (p === "0" ? "0" : `${p}1`)) },
      { id: "X2", block: "half2", nets: pex.ports.map((p) => (p === "0" ? "0" : `${p}2`)) },
    ],
    analyses: [{ type: "op" }],
  } as unknown as Circuit;
  const net = buildNetlist(top, pdk, {});
  assert.equal(net.match(new RegExp(`^\\.subckt ${model[1]} `, "gm"))?.length, 1, net.slice(0, 3000));
  assert.equal(net.match(/^\.subckt half[12] /gm)?.length, 2);
});

test("the digest leaves out a coil's figures when its size is an expression", () => {
  const { project } = cellOf([{ op: "add_device", name: "L1", device: "inductor2", params: { w: 4, s: 2.1, d: 80, nr: 2 }, connections: { la: "a", lb: "b", sub: "0" } }], ["a", "b"]);
  const cell = project.cells[0];
  const part = cell.parts.find((p) => p.name === "L1")!;
  part.paramExprs = { d: "dcoil" };
  cell.params = { dcoil: "80" };
  const text = formatDigestText(describeCircuit(project, cell, { pdk, project }));
  assert.match(text, /- L1 inductor2 .*d=\{dcoil\}/, text);
  assert.doesNotMatch(text, /- L1 .*nH/, text);
});
