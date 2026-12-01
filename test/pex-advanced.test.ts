// Sign-off-grade extraction: the whole routing stack (metal 4 to the top metals), overlap
// capacitance between layers (with the shielded area taken off the ground capacitance), the
// distributed RC network and its reduction against hand-worked values, layout-dependent
// effects (SA/SB/SD and well proximity) measured on drawn geometry and written only where a
// model takes them, the Magic foundry-extraction job and its netlist read back, the
// hierarchy's view configuration, and pre vs post-layout across corners. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractLayout, generateLayoutFromCell, type LayoutCell } from "../core/layout.ts";
import { buildNetlist } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { backAnnotate, extractParasiticSubckt, netParasitics, pexOnlyNets, type ParasiticTech } from "../core/pex.ts";
import { distributedNet } from "../core/pex-distributed.ts";
import { applyLdeToLine, extractLde, ldeParamsOf, lengthSuffix, wpeIntegrals } from "../core/pex-lde.ts";
import { overlapCapacitance, overlapDensity } from "../core/pex-overlap.ts";
import { comparePrePostCorners } from "../core/pex-corners.ts";
import { buildMagicPexJob, magicPexAvailable, MAGIC_PEX_OUT, readMagicPexNetlist, readMagicPexRun, readSignoffRun, SIGNOFF_PEX_VIEW, signoffChecks } from "../core/signoff.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { applyViewConfig, blockViewRows, describeViewConfig, SIGNOFF_PEX_VIEW_ID } from "../core/model/view-config.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const close = (a: number, b: number, rel = 1e-6) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b) + 1e-21, `${a} vs ${b}`);
const project = (pdk: Pdk, cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const inverter = (pdk: Pdk) => {
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
};

// ---------- the whole stack ----------

test("extraction covers metal 4, metal 5 and the top metals, with overlap between layers", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const { circuit, layout } = inverter(pdk);
  const y = layout.bbox.y2 + 20_000;
  const strip = (id: string, layer: LayoutCell["shapes"][number]["layer"], net: string, b: { x1: number; y1: number; x2: number; y2: number }) => ({ id, layer, net, role: "user" as const, ...b });
  const shapes = [
    strip("m4", "MET4", "aux4", { x1: 0, y1: y, x2: 40_000, y2: y + 1000 }),
    strip("m5", "MET5", "aux5", { x1: 10_000, y1: y - 5000, x2: 12_000, y2: y + 5000 }),
    strip("t1", "TOPMETAL1", "auxt1", { x1: 20_000, y1: y - 5000, x2: 23_000, y2: y + 5000 }),
    strip("t2", "TOPMETAL2", "auxt2", { x1: 0, y1: y + 2000, x2: 40_000, y2: y + 6000 }),
  ];
  const pin = (net: string, layer: LayoutCell["shapes"][number]["layer"], x: number, yy: number) => ({ name: net, net, layer, x1: x - 100, y1: yy - 100, x2: x + 100, y2: yy + 100 });
  const big: LayoutCell = {
    ...layout,
    shapes: [...layout.shapes, ...shapes],
    pins: [...layout.pins, pin("aux4", "MET4", 500, y + 500), pin("aux5", "MET5", 11_000, y - 4500), pin("auxt1", "TOPMETAL1", 21_500, y - 4500), pin("auxt2", "TOPMETAL2", 500, y + 4000)],
    bbox: { ...layout.bbox, y2: y + 6000, x2: Math.max(layout.bbox.x2, 40_000) },
  };
  const tech: ParasiticTech = { layers: { MET4: { sheetRes: 0.05, areaCap: 10, fringeCap: 0 }, MET5: { sheetRes: 0.04, areaCap: 8, fringeCap: 0 }, TOPMETAL1: { sheetRes: 0.02, areaCap: 5, fringeCap: 0 }, TOPMETAL2: { sheetRes: 0.01, areaCap: 4, fringeCap: 0 } } };
  const pex = extractParasiticSubckt(circuit, big, { pdk }, { tech });
  const net = (n: string) => pex.nets.find((x) => x.net === n)!;
  for (const n of ["aux4", "aux5", "auxt1", "auxt2"]) assert.ok(net(n), `${n} is extracted`);
  close(net("aux4").r, 0.05 * 40, 1e-9);
  close(net("aux5").r, 0.04 * 5, 1e-9);
  close(net("auxt1").r, (0.02 * 10) / 3, 1e-9);
  close(net("auxt2").r, 0.01 * 10, 1e-9);
  // MET5 over MET4: 2 µm × 1 µm at 1/(1/8 − 1/10) = 40 aF/µm².
  close(overlapDensity(tech, "MET5", "MET4"), 40, 1e-12);
  const c45 = pex.coupling.find((k) => [k.a, k.b].sort().join() === "aux4,aux5")!;
  close(c45.c, 80e-18, 1e-9);
  assert.ok(pex.overlap!.some((o) => [o.a, o.b].sort().join() === "aux4,aux5"));
  // TOPMETAL2 over TOPMETAL1: 3 µm × 3 µm.
  close(pex.coupling.find((k) => [k.a, k.b].sort().join() === "auxt1,auxt2")!.c, 9 * (1 / (1 / 4 - 1 / 5)) * 1e-18, 1e-9);
  // MET5 under TOPMETAL2 is two layers apart (TOPMETAL1 between): only with a wider reach.
  assert.equal(pex.coupling.some((k) => [k.a, k.b].sort().join() === "aux5,auxt2"), false);
  const wide = extractParasiticSubckt(circuit, big, { pdk }, { tech, overlap: 2 });
  assert.ok(wide.coupling.some((k) => [k.a, k.b].sort().join() === "aux5,auxt2"));
  // The upper wire's plate over the lower one is shielded from the substrate: 2 µm² × 8 aF less.
  const none = extractParasiticSubckt(circuit, big, { pdk }, { tech, overlap: false });
  close(none.nets.find((x) => x.net === "aux5")!.c - net("aux5").c, 2 * 8e-18, 1e-6);
  assert.equal(none.coupling.some((k) => [k.a, k.b].sort().join() === "aux4,aux5"), false);
  assert.match(pex.spice, /overlap between layers counted/);
});

test("overlap of a wire over its own net couples nothing but still shields", () => {
  const r = overlapCapacitance(
    [
      { id: "a", layer: "MET1", box: { x1: 0, y1: 0, x2: 10_000, y2: 1000 }, net: "n" },
      { id: "b", layer: "MET2", box: { x1: 0, y1: 0, x2: 1000, y2: 10_000 }, net: "n" },
      { id: "c", layer: "POLY", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, net: "m" },
    ],
    undefined,
  );
  assert.equal(r.pairs.size, 1, "only MET1 over POLY couples (different nets)");
  close(r.shielded.get("b")!, 1, 1e-12);
  close(r.shielded.get("a")!, 1, 1e-12);
  assert.ok([...r.pairs.keys()][0].includes("m"));
});

// ---------- distributed RC ----------

test("distributed: a 100 µm strip reduces to the exact series resistance, capacitance conserved", () => {
  const spec = {
    net: "a",
    portName: "a",
    nodePrefix: "a_d",
    pieces: [{ id: "p", shape: "s", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 100_000, y2: 1000 } }],
    cuts: [],
    pins: [{ x: 500, y: 500, layer: "MET1" as const }],
    terminals: [{ name: "a_M1_gate", box: { x1: 99_000, y1: 0, x2: 100_000, y2: 1000 } }],
    pieceCap: new Map([["p", 1000]]),
    tech: { layers: { MET1: { sheetRes: 0.1 } } },
  };
  const r = distributedNet(spec);
  assert.equal(r.meshNodes, 16);
  assert.equal(r.nodes, 2, "the chain between port and terminal is eliminated");
  assert.equal(r.resistors.length, 1);
  close(r.resistors[0].r, 15 * 0.1 * 6.25, 1e-9);
  close(r.caps.reduce((a, c) => a + c.aF, 0), 1000, 1e-9);
  assert.equal(r.alias.get("a_M1_gate"), "a_M1_gate");
  // Finer mesh: 99 squares between the end nodes (each segment's 0.1 Ω kept).
  close(distributedNet({ ...spec, maxSegments: 100, minR: 0.01 }).resistors[0].r, 9.9, 1e-9);
  // No reduction: every segment stays.
  const raw = distributedNet({ ...spec, reduce: false });
  assert.equal(raw.nodes, 16);
  assert.equal(raw.resistors.length, 15);
  // A middle tap stays as a node; the strip splits there.
  const tapped = distributedNet({ ...spec, terminals: [...spec.terminals, { name: "a_M2_gate", box: { x1: 49_000, y1: 0, x2: 51_000, y2: 1000 } }] });
  assert.equal(tapped.nodes, 3);
  close(tapped.resistors.reduce((a, x) => a + x.r, 0), 15 * 0.625, 1e-9);
  // Tiny resistances are merged away: the whole strip becomes one node.
  const merged = distributedNet({ ...spec, minR: 10 });
  assert.equal(merged.nodes, 1);
  assert.equal(merged.alias.get("a_M1_gate"), "a");
});

for (const id of listPdkIds()) {
  test(`[${id}] distributed extraction is a valid, connected netlist with the lumped totals`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout } = inverter(pdk);
    const ports = ["in", "out"];
    const lumped = extractParasiticSubckt(circuit, layout, { pdk }, { ports });
    const dist = extractParasiticSubckt(circuit, layout, { pdk }, { ports, mode: "distributed" });
    assert.equal(dist.mode, "distributed");
    assert.ok(dist.network!.length >= 4);
    assert.ok(dist.network!.every((n) => n.nodes <= n.meshNodes));
    close(dist.stats.totalC, lumped.stats.totalC, 1e-3);
    assert.deepEqual(dist.nets.map((n) => [n.net, n.r]), lumped.nets.map((n) => [n.net, n.r]), "per-net figures are the same in both modes");
    assert.match(dist.spice, /\* Model: distributed RC along the wiring/);
    // Every node reaches a port or ground through resistors and devices.
    const parent = new Map<string, string>();
    const find = (a: string): string => (parent.get(a) ?? a) === a ? a : find(parent.get(a)!);
    const join = (a: string, b: string) => parent.set(find(a), find(b));
    const nodes = new Set<string>();
    for (const i of dist.subckt.instances) {
      const conn = Object.values((i as { conn: Record<string, string> }).conn);
      conn.forEach((n) => nodes.add(n));
      if ("passive" in i && i.passive === "c") continue;
      for (const n of conn.slice(1)) join(conn[0], n);
    }
    for (const n of nodes) assert.ok([...dist.ports, "0"].some((p) => find(p) === find(n)), `${n} floats`);
    for (const i of dist.subckt.instances) if ("passive" in i) assert.ok(dist.owners[i.id]?.length, i.id);
    // It back-annotates and netlists like the lumped one, and the per-net view still works.
    const post = backAnnotate(circuit, dist);
    assert.match(buildNetlist(post, pdk), new RegExp(`^\\.subckt ${dist.name} in out`, "m"));
    assert.ok(netParasitics(dist).get("out"));
    assert.ok(pexOnlyNets(dist, pdk, ["out"]).stats.capacitors > 0);
  });
}

// ---------- layout-dependent effects ----------

/** A two-finger NMOS in one diffusion, its outer source/drain joined in metal 1. */
function twoFinger(base: LayoutCell, well?: { x1: number; y1: number; x2: number; y2: number }): LayoutCell {
  const r = (id: string, layer: LayoutCell["shapes"][number]["layer"], x1: number, y1: number, x2: number, y2: number) => ({ id, layer, x1, y1, x2, y2 });
  return {
    ...base,
    shapes: [
      r("d", "DIFF", 0, 0, 3000, 1000),
      r("g1", "POLY", 1000, -200, 1150, 1200),
      r("g2", "POLY", 1850, -200, 2000, 1200),
      r("gb", "POLY", 1000, 1200, 2000, 1400),
      r("c1", "CONT", 200, 400, 400, 600),
      r("c2", "CONT", 2600, 400, 2800, 600),
      r("m", "MET1", 100, 300, 2900, 700),
      r("c3", "CONT", 1400, 400, 1600, 600),
      r("m2", "MET1", 1350, 350, 1650, 650),
      ...(well ? [r("w", "NWELL", well.x1, well.y1, well.x2, well.y2)] : []),
    ].map((s) => ({ ...s, role: "user" as const })),
    labels: [],
    pins: [],
    devices: [],
    terminals: [],
    refs: undefined,
    library: undefined,
    bbox: { x1: -500, y1: -500, x2: 9000, y2: 2000 },
  };
}

test("SA, SB and SD are measured from each gate finger to the edges of its diffusion", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const lay = twoFinger(layout);
  const ex = extractLayout(lay);
  const mos = ex.devices.filter((d) => d.kind === "nmos");
  assert.equal(mos.length, 1, JSON.stringify(ex.devices));
  assert.equal(mos[0].fingers, 2);
  const [l] = extractLde(lay, ex);
  assert.equal(l.fingers, 2);
  assert.equal(l.axis, "x");
  assert.equal(l.sharedDiffusion, true);
  close(l.sa, 1.0);
  close(l.sb, 1.0);
  close(l.sd, 0.7);
  close(l.l, 0.15);
  // BSIM4 effective SA over the fingers: 1/mean(1/(sa_i + L/2)) − L/2, finger 2 sits 1.85 µm from the left edge.
  close(l.saEff, 1 / ((1 / (1 + 0.075) + 1 / (1.85 + 0.075)) / 2) - 0.075, 1e-5);
  assert.equal(l.wellEdge, undefined, "no well near");
  assert.equal(l.sca, 0);
});

test("well proximity: the distance to an N-well edge and its SCA/SCB/SCC integrals", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  // A well 2 µm to the right of the gates (they span x 1.0 … 2.0 µm, 1 µm tall).
  const lay = twoFinger(layout, { x1: 4000, y1: -3000, x2: 8000, y2: 4000 });
  const [l] = extractLde(lay, extractLayout(lay));
  assert.equal(l.inWell, false);
  close(l.wellEdge!, 2.0);
  const i = wpeIntegrals(2.0, 1.0);
  close(l.sca, Math.round(i.sca * 1e6) / 1e6, 1e-9);
  // Closed form for SCA: SCref²/W·(1/SC − 1/(SC+W)).
  close(i.sca, 1 / 2 - 1 / 3, 1e-12);
  assert.ok(i.scb > 0 && i.scc > 0 && i.scc < i.scb);
  // Nearer, stronger.
  assert.ok(wpeIntegrals(0.5, 1).sca > i.sca);
});

for (const id of listPdkIds()) {
  test(`[${id}] LDE values are written only where the device's own template passes them`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout } = inverter(pdk);
    const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out"] });
    assert.equal(pex.lde!.length, 2, "both transistors measured");
    for (const l of pex.lde!) {
      assert.ok(l.sa > 0 && l.sb > 0, JSON.stringify(l));
      const dev = pdk.devices.find((d) => d.id === pdk.defaultDevices[l.kind])!;
      const takes = ldeParamsOf(dev);
      assert.deepEqual(Object.keys(l.written).sort(), takes.filter((k) => k === "sa" || k === "sb" || k === "sd").sort());
    }
    const lines = pex.spice.split("\n").filter((l) => /^X/i.test(l) && /(nmos|pmos|fet)/i.test(l));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const dev = pdk.devices.find((d) => line.includes(d.spice.split(/\s+/).find((w, k) => k > 0 && !w.startsWith("{"))!))!;
      const takes = ldeParamsOf(dev);
      for (const k of ["sa", "sb", "sd", "sca", "scb", "scc"]) assert.equal(new RegExp(`\\s${k}=`, "i").test(line), takes.includes(k as never), `${k} on ${line}`);
      if (takes.includes("sa")) assert.match(line, new RegExp(`\\ssa=[0-9.]+${lengthSuffix(dev)}(\\s|$)`), "a measured value in the template's unit");
    }
    // Turned off: the template's own values stay.
    const off = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out"], includeLde: false });
    assert.equal(off.ldeParams, undefined);
    for (const line of off.spice.split("\n").filter((l) => /\ssa=/i.test(l))) assert.match(line, /\ssa=0(\s|$)/);
    // pexOnlyNets keeps the values.
    if (pex.ldeParams) assert.equal(pexOnlyNets(pex, pdk, ["out"]).spice.split("\n").filter((l) => /\ssa=0\.\d/.test(l)).length, lines.length);
  });
}

test("LDE tokens: replaced in place, lengths in the template's unit, the WPE integrals without one", () => {
  assert.equal(applyLdeToLine("XM1 d g s b nch L=0.15 W=1 sa=0 sb=0 sd=0 m=1", { sa: 0.54, sb: 0.6, sd: 0 }, ""), "XM1 d g s b nch L=0.15 W=1 sa=0.54 sb=0.6 sd=0 m=1");
  assert.equal(applyLdeToLine("XM1 d g s b nch L=0.15u sa=0 sca=0", { sa: 0.5, sca: 1.25 }, "u"), "XM1 d g s b nch L=0.15u sa=0.5u sca=1.25");
  assert.equal(lengthSuffix({ spice: "X{name} a b c d n L={l}u W={w}u" }), "u");
  assert.equal(lengthSuffix({ spice: "X{name} a b c d n L={l} W={w}" }), "");
  assert.deepEqual(ldeParamsOf({ spice: "X{name} a n L={l} W={w} m={m}" }), []);
});

// ---------- Magic foundry extraction ----------

const MAGIC_NETLIST = `* NGSPICE file created from inverter.ext - technology: sky130A

.subckt inverter in out vdd vss
X0 out in vdd vdd sky130_fd_pr__pfet_01v8 ad=0.58 pd=4.58 as=0.58 ps=4.58 w=2 l=0.15
X1 out in vss vss sky130_fd_pr__nfet_01v8 ad=0.29 pd=2.58 as=0.29 ps=2.58 w=1 l=0.15
R0 out out.n1 12.5
C0 in out 0.21f
C1 out vdd 0.18f
C2 in vss 0.75f
C3 out.n1 0 1.2f
.ends
.end
`;

test("the Magic extraction job runs the package's start-up file and keeps every R and C", () => {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const { layout } = inverter(pdk);
    if (!magicPexAvailable(pdk)) {
      assert.throws(() => buildMagicPexJob({ pdk, layout }), /declares no Magic start-up file.*built-in extraction/);
      continue;
    }
    const job = buildMagicPexJob({ pdk, layout });
    assert.equal(job.check, "pex-magic");
    assert.deepEqual(job.outputs, [MAGIC_PEX_OUT]);
    assert.deepEqual(job.steps.map((s) => s.tool), ["magic"]);
    assert.deepEqual(job.steps[0].args.slice(0, 4), ["-dnull", "-noconsole", "-rcfile", `{tech}/${pdk.layout!.signoff!.magic!.file}`]);
    const script = job.files.find((f) => f.name === "pex.tcl")!.text!;
    for (const line of ["extract all", "ext2spice lvs", "ext2spice cthresh 0", "ext2spice rthresh 0", `ext2spice -o ${MAGIC_PEX_OUT}`]) assert.ok(script.includes(line), line);
    assert.ok(job.files.some((f) => f.name.endsWith(".gds") && f.base64));
    // Not one of the rule-deck checks "run every check" starts.
    assert.equal(signoffChecks(pdk).some((c) => c.check === ("pex-magic" as never)), false);
  }
  assert.ok(listPdkIds().some((id) => magicPexAvailable(loadPdk(id))), "at least one package runs it");
});

test("Magic's netlist is read back as a subcircuit to simulate, renamed, with its models listed", () => {
  const pdk = loadPdk("sky130");
  const pex = readMagicPexNetlist(MAGIC_NETLIST, "inverter", pdk)!;
  assert.equal(pex.name, "inverter_signoff_pex");
  assert.deepEqual(pex.ports, ["in", "out", "vdd", "vss"]);
  assert.match(pex.spice, /^\.subckt inverter_signoff_pex in out vdd vss$/m);
  assert.doesNotMatch(pex.spice, /^\.end\s*$/m);
  assert.deepEqual(pex.devices.sort(), ["nfet_01v8", "pfet_01v8"]);
  assert.match(pex.spice, /^\* latchworks-devices: /m);
  assert.equal(pex.stats.devices, 2);
  assert.equal(pex.stats.resistors, 1);
  assert.equal(pex.stats.capacitors, 4);
  assert.equal(pex.stats.couplingCaps, 2);
  assert.equal(readMagicPexNetlist("* nothing\n", "inverter", pdk), null);
  // Read through the run: ran, a summary with the counts, and the view to adopt.
  const { layout } = inverter(pdk);
  const job = buildMagicPexJob({ pdk, layout });
  const ok = readMagicPexRun(job, { steps: [{ tool: "magic", code: 0, stdout: "", stderr: "" }], outputs: { [MAGIC_PEX_OUT]: MAGIC_NETLIST } }, pdk, "inverter");
  assert.equal(ok.report.status, "ran");
  assert.match(ok.report.summary, /2 devices, 1 resistors, 4 capacitors \(2 coupling\)/);
  assert.match(ok.report.note!, /Extracted \(sign-off\)/);
  assert.equal(ok.pex!.name, "inverter_signoff_pex");
  assert.equal(SIGNOFF_PEX_VIEW, SIGNOFF_PEX_VIEW_ID, "the app stores it where the view switcher finds it");
  // Missing Magic, or no netlist: a report that says what to do, nothing to adopt.
  const missing = readMagicPexRun(job, { steps: [{ tool: "magic", code: null, stdout: "", stderr: "", missing: true }], outputs: {} }, pdk, "inverter");
  assert.equal(missing.report.status, "missing");
  assert.equal(missing.pex, null);
  assert.ok(missing.report.fix);
  const empty = readSignoffRun(job, { steps: [{ tool: "magic", code: 0, stdout: "", stderr: "" }], outputs: { [MAGIC_PEX_OUT]: "" } });
  assert.equal(empty.status, "failed");
  assert.match(empty.summary, /wrote no extracted netlist/);
});

// ---------- the view configuration ----------

test("view configuration: per-instance and per-cell views, netlisted without touching the schematic", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const nand = { ...nand2Cell(pdk), views: [{ id: "extracted", name: "Extracted (PEX)", kind: "extracted" as const, code: ".subckt nand2_pex a b y\nR1 a y 1k\n.ends nand2_pex\n", subckt: "nand2_pex" }] };
  const bench = nand2BenchCell(nand);
  const proj = project(pdk, [nand, bench]);
  const rows = blockViewRows(bench, proj);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].choice, "schematic");
  assert.deepEqual(rows[0].available, ["schematic", "extracted-builtin"]);
  const inst = rows[0].instance;
  const applied = applyViewConfig(bench, proj, { [`inst:${inst}`]: "extracted-builtin" });
  assert.equal(applied.cell.parts.find((p) => p.name === inst)!.view, "extracted");
  assert.equal(bench.parts.find((p) => p.name === inst)!.view, undefined, "the schematic is left as drawn");
  const { circuit } = toCircuit(applied.cell, { pdk, project: applied.project });
  assert.ok((circuit.rawSubckts ?? []).some((s) => s.includes(".subckt nand2_pex")), "the extracted view is netlisted");
  assert.equal(blockViewRows(applied.cell, applied.project)[0].choice, "extracted-builtin");
  assert.equal(blockViewRows(bench, proj, { [`inst:${inst}`]: "extracted-builtin" })[0].from, "instance");
  // A view the cell does not have is reported and the instance keeps its own.
  const miss = applyViewConfig(bench, proj, { [`cell:${nand.id}`]: "extracted-signoff" });
  assert.deepEqual(miss.missing.map((m) => m.choice), ["extracted-signoff"]);
  assert.equal(miss.cell.parts.find((p) => p.name === inst)!.view, undefined);
  // Per cell, and the instance's own entry wins over it.
  const withSignoff = { ...nand, views: [...nand.views, { id: SIGNOFF_PEX_VIEW_ID, name: "Extracted (sign-off)", kind: "extracted" as const, code: ".subckt nand2_signoff_pex a b y\n.ends\n" }] };
  const proj2 = project(pdk, [withSignoff, bench]);
  const both = applyViewConfig(bench, proj2, { [`cell:${nand.id}`]: "extracted-signoff", [`inst:${inst}`]: "schematic" });
  assert.equal(both.cell.parts.find((p) => p.name === inst)!.view, undefined);
  const byCell = applyViewConfig(bench, proj2, { [`cell:${nand.id}`]: "extracted-signoff" });
  assert.equal(byCell.cell.parts.find((p) => p.name === inst)!.view, SIGNOFF_PEX_VIEW_ID);
  assert.match(describeViewConfig(blockViewRows(byCell.cell, byCell.project)), /1 extracted \(foundry pex\)/);
});

// ---------- pre vs post across corners ----------

test("pre vs post across corners: each measurement's worst corner and the overall worst", () => {
  const r = comparePrePostCorners([
    { corner: "tt", label: "Typical", pre: { gain: 40, delay: 1e-9, power: 1e-3 }, post: { gain: 38, delay: 1.2e-9, power: 1e-3 } },
    { corner: "ss", label: "Slow", pre: { gain: 36, delay: 2e-9, power: 0.8e-3 }, post: { gain: 35.5, delay: 2.8e-9, power: 0.7e-3 } },
    { corner: "ff", pre: { gain: 42, delay: 0.7e-9, power: 1.3e-3 }, post: { gain: 42.1, delay: 0.75e-9, power: 1.3e-3 } },
  ]);
  assert.equal(r.corners.length, 3);
  const m = (n: string) => r.measurements.find((x) => x.name === n)!;
  assert.equal(m("delay").worstCorner, "ss");
  close(m("delay").worstPct, 40, 1e-9);
  assert.deepEqual(m("delay").worseIn, ["tt", "ss", "ff"]);
  assert.equal(m("gain").worstCorner, "tt");
  close(m("gain").worstPct, 5, 1e-9);
  assert.deepEqual(m("gain").worseIn, ["tt", "ss"], "gain is higher-better: ff improves");
  assert.deepEqual(m("power").worseIn, [], "power drops at ss: not worse");
  close(m("power").maxAbsPct, 12.5, 1e-9);
  assert.deepEqual(r.worst, { name: "delay", corner: "ss", pct: m("delay").worstPct });
  assert.equal(r.measurements[0].name, "delay", "worst first");
  assert.match(r.summary, /Over 3 corners, 2 of 3 measurements degrade.*delay at Slow \(40\.0 %\)/);
  assert.match(comparePrePostCorners([]).summary, /Nothing to compare/);
});
