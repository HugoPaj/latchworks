// A package inductor (IHP SG13G2's inductor2, and its centre-tapped inductor3): placed in a
// schematic as a device, simulated with the RF extraction of its drawn coil, laid out by the
// generator under its IND marker, extracted with its size measured from the coil (and its centre
// tap), compared by the built-in LVS, and handed to the foundry decks the way they recognise it.
// ngspice runs are skipped when ngspice or the models are missing.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import { exportGds, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { findInductors, inductorModel, inductorOffer } from "../core/layout-inductor.ts";
import { flattenLayout } from "../core/layout-spatial.ts";
import { readGds } from "../core/gds.ts";
import { buildSignoffJob, klayoutLvsSchematicNetlist, parseKlayoutLvsReport } from "../core/signoff.ts";
import { deviceSignoff } from "../core/device-offer.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { addFill } from "../core/fill.ts";

const pdk = loadPdk("ihp-sg13g2");
const dev = pdk.devices.find((d) => d.id === "inductor2")!;
const dev3 = pdk.devices.find((d) => d.id === "inductor3")!;
const BASE = { w: 4, s: 2.1, d: 80, nr: 2 };

function inductorProject(params: Record<string, number>, device = "inductor2", connections?: Record<string, string>): { project: Project; circuit: Circuit } {
  const empty: Project = { format: "latchworks.project/0", name: "ind", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const tapped = device === "inductor3";
  const conn = connections ?? (tapped ? { la: "a", lb: "b", lc: "c", sub: "0" } : { la: "a", lb: "b", sub: "0" });
  const r = patchProject(
    empty,
    "ind",
    [
      { op: "add_device", name: "L1", device, params, connections: conn },
      { op: "add_part", kind: "pin", name: "a", props: { dir: "inout" } },
      { op: "add_part", kind: "pin", name: "b", props: { dir: "inout" } },
      ...(tapped ? [{ op: "add_part", kind: "pin", name: "c", props: { dir: "inout" } }] : []),
    ] as Parameters<typeof patchProject>[2],
    pdk,
    { createIfMissing: true },
  );
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return { project: r.project, circuit: toCircuit(r.project.cells[0], { pdk, project: r.project }).circuit };
}

const layouts = new Map<string, LayoutCell>();
const layoutOf = (params: Record<string, number>, device = "inductor2", connections?: Record<string, string>): LayoutCell => {
  const key = JSON.stringify([params, device, connections]);
  if (!layouts.has(key)) layouts.set(key, generateLayoutFromCell(inductorProject(params, device, connections).circuit, { pdk }, { name: "ind" }));
  return layouts.get(key)!;
};

test("the package declares an inductor device, signed off, with its size params and drawn coil", () => {
  assert.equal(dev.kind, "inductor");
  assert.deepEqual(dev.pins.map((p) => p.role), ["plus", "minus", "substrate"]);
  assert.deepEqual(Object.keys(dev.params), ["w", "s", "d", "nr"]);
  assert.ok(pdk.layout?.devices?.inductor2?.spiral, "layout.devices.inductor2.spiral");
  assert.equal(deviceSignoff(pdk, "inductor2").ready, true);
  const offer = inductorOffer(pdk, "inductor2", BASE)!;
  assert.ok(offer.lNh > 0.3 && offer.lNh < 1.5, `L ≈ ${offer.lNh} nH`);
  assert.ok(offer.q > 1 && offer.srfGhz > offer.fGhz, offer.text);
  assert.equal(inductorOffer(pdk, pdk.defaultDevices.nmos), null);
});

test("add_device places the inductor, and the netlist calls the model of its drawn coil", () => {
  const { circuit } = inductorProject(BASE);
  const inst = circuit.instances.find((i) => i.id === "L1");
  assert.ok(inst && "device" in inst && inst.device === "inductor2");
  const net = buildNetlist({ ...circuit, analyses: [{ type: "op" }] }, pdk);
  const model = inductorModel(pdk, dev, BASE);
  assert.match(net, new RegExp(`^XL1 a b 0 ${model.name}$`, "m"));
  assert.match(net, new RegExp(`^\\.subckt ${model.name} p n sub$`, "m"));
  // Defined once, before it is called, and made of R, L, C and K only (passive; its resistors carry the thermal noise).
  assert.equal(net.split(`.subckt ${model.name} `).length, 2);
  const body = model.lines.filter((l) => !/^[*.]/.test(l));
  assert.ok(body.some((l) => /^R/i.test(l)) && body.some((l) => /^L/i.test(l)) && body.some((l) => /^C/i.test(l)));
  assert.ok(body.every((l) => /^[RLCK]/i.test(l)), body.find((l) => !/^[RLCK]/i.test(l)));
  // The shunts end on the substrate pin, never on the global ground.
  assert.ok(body.every((l) => !/\s0(\s|$)/.test(l.split(/\s+/).slice(1, 3).join(" ") + " ")), "no node 0 in the model");
});

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const modelsInstalled = existsSync(modelsDir(pdk)) || existsSync(join(pdk.dataDir, "models"));

test("the model simulates as a passive inductor with the coil's DC resistance", { skip: !ngspice ? "ngspice is not installed" : !modelsInstalled ? "IHP models are not installed (npm run setup)" : false }, () => {
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "t",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "a", n: "0" }, dc: 0.1, ac: { mag: 1 } },
      { id: "L1", device: "inductor2", conn: { la: "a", lb: "0", sub: "0" }, params: BASE },
    ],
    analyses: [{ type: "op" }, { type: "ac", scale: "dec", points: 10, start: 1e8, stop: 2e10 }],
  };
  const r = runNetlist(buildNetlist(circuit, pdk, { temperature: 27, save: "nets" }), pdk);
  const op = r.plots.find((p) => !p.imag && p.variables.some((v) => v.name === "i(vv1)"))!;
  const rdc = 0.1 / Math.abs(op.data[op.variables.findIndex((v) => v.name === "i(vv1)")][0]);
  assert.ok(rdc > 0.5 && rdc < 6, `R_dc = ${rdc} Ω`);
  const ac = r.plots.find((p) => p.imag)!;
  const ci = ac.variables.findIndex((v) => v.name === "i(vv1)");
  let lAt1G = 0;
  for (let k = 0; k < ac.data[0].length; k++) {
    const f = ac.data[0][k];
    const ir = -ac.data[ci][k], ii = -ac.imag![ci][k];
    const m = ir * ir + ii * ii;
    const zr = ir / m, zi = -ii / m;
    assert.ok(zr > 0, `Re Z = ${zr} Ω at ${f / 1e9} GHz: passive`);
    if (!lAt1G && f >= 1e9) lAt1G = zi / (2 * Math.PI * f);
  }
  const est = inductorOffer(pdk, "inductor2", BASE)!;
  assert.ok(Math.abs(lAt1G * 1e9 / est.lNh - 1) < 0.35, `L(1 GHz) ${lAt1G * 1e9} nH against the estimate ${est.lNh} nH`);
});

test("the generated layout is clean under the built-in DRC and LVS, and extraction measures the coil", () => {
  for (const params of [BASE, { w: 4, s: 2.1, d: 80, nr: 1 }, { w: 8, s: 3, d: 150, nr: 4 }]) {
    const { circuit } = inductorProject(params);
    const layout = layoutOf(params);
    assert.deepEqual(layout.notes ?? [], []);
    assert.ok(layout.shapes.some((s) => s.layer === "IND" && s.device === "L1"), "IND marker");
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], JSON.stringify(params));
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, `${JSON.stringify(params)}: ${lvs.summary}`);
    const found = extractLayout(layout, pdk).devices.find((d) => d.kind === "inductor")!;
    assert.deepEqual(found.terms, { plus: "a", minus: "b", substrate: "0" });
    for (const k of ["w", "s", "d"] as const) assert.ok(Math.abs(found.params![k] / params[k] - 1) < 0.02, `${k}: ${found.params![k]} for ${params[k]}`);
    assert.equal(found.params!.nr, params.nr);
  }
});

test("an m an inductor does not take is ignored as in simulation: one coil drawn, one device compared", () => {
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "ind", ground: "0", analyses: [], instances: [{ id: "L1", device: "inductor2", conn: { la: "a", lb: "b", sub: "0" }, params: { ...BASE, m: 2 } }] };
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "ind" });
  assert.equal(layout.shapes.filter((s) => s.layer === "IND").length, 1, "one marker");
  assert.equal(extractLayout(layout, pdk).devices.filter((d) => d.kind === "inductor").length, 1);
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  assert.equal((buildNetlist(circuit, pdk).match(/^XL1/gm) ?? []).length, 1, "the netlist has one");
});

test("down to IHP's 2 µm wire: one to four turns at 2, 2.5 and 3 µm are clean under the built-in DRC and LVS", () => {
  assert.equal(dev.params.w.min, 2);
  for (const w of [2, 2.5, 3])
    for (const nr of [1, 2, 3, 4]) {
      const params = { w, s: 2.1, d: 60, nr };
      const { circuit } = inductorProject(params);
      const layout = layoutOf(params);
      assert.deepEqual(layout.notes ?? [], [], JSON.stringify(params));
      assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], JSON.stringify(params));
      const lvs = runLvs(circuit, layout, { pdk });
      assert.equal(lvs.clean, true, `${JSON.stringify(params)}: ${lvs.summary}`);
      const found = extractLayout(layout, pdk).devices.find((d) => d.kind === "inductor")!;
      assert.ok(Math.abs(found.params!.w / w - 1) < 0.02, `w: ${found.params!.w} for ${w}`);
      assert.equal(found.params!.nr, nr);
    }
});

test("a layout with other turns or another diameter than the schematic fails LVS on that parameter", () => {
  const { circuit } = inductorProject(BASE);
  for (const [k, v] of [["nr", 3], ["d", 60], ["s", 3]] as const) {
    const lvs = runLvs(circuit, layoutOf({ ...BASE, [k]: v }), { pdk });
    assert.equal(lvs.clean, false, `${k}=${v}`);
    assert.deepEqual(lvs.paramMismatches?.map((m) => [m.param, m.schematicValue, Math.round(m.layoutValue * 10) / 10]), [[k, BASE[k], v]]);
  }
  // A coil too small for its crossings is not drawn, and the generator says what to do.
  const tight = layoutOf({ ...BASE, w: 6 });
  assert.match((tight.notes ?? []).join(" "), /inner diameter is too small .* make it at least \d+ µm/);
});

test("the GDS carries the IND marker, port boxes on its pin layer, LA/LB and the device text, each once", () => {
  const lib = readGds(exportGds(layoutOf(BASE), { pdk, flatten: true }));
  const top = lib.cells[lib.cells.length - 1];
  const boxes = [...(top.boxes ?? []), ...(top.polygons ?? [])];
  const marker = (top.boxes ?? []).filter((b) => b.layer === 27 && b.datatype === 0);
  assert.equal(marker.length, 1);
  const pins = (top.boxes ?? []).filter((b) => b.layer === 27 && b.datatype === 2);
  assert.equal(pins.length, 2);
  // Each port box straddles the marker's edge.
  for (const p of pins) assert.ok(p.y1 < marker[0].y2 && p.y2 > marker[0].y2, "on the marker's top edge");
  const texts = (top.texts ?? []).map((t) => `${t.layer}/${t.texttype}:${t.text}`).sort();
  assert.deepEqual(texts.filter((t) => t.startsWith("27/25:") || t.startsWith("63/0:")), ["27/25:LA", "27/25:LB", "63/0:inductor2"]);
  const la = top.texts!.find((t) => t.text === "LA")!, lb = top.texts!.find((t) => t.text === "LB")!;
  assert.ok(la.x < lb.x, "LA on the left, where the la pin's lead is");
  assert.ok(boxes.some((b) => b.layer === 134), "TopMetal2 coil");
});

test("the foundry decks get the device as they recognise it", () => {
  const { circuit } = inductorProject(BASE);
  const layout = layoutOf(BASE);
  // KLayout LVS: an L element with the deck's parameters, in a wrapper since its substrate net is "0".
  const sch = klayoutLvsSchematicNetlist(circuit, pdk, "ind", ["a", "b"]);
  assert.match(sch, /^LL1 t1 t2 t3 inductor w=4u s=2\.1u d=80u nr_r=2$/m);
  assert.match(sch, /^XLL1 a b 0 lw_inductor_\d+$/m);
  const kl = buildSignoffJob("lvs-klayout", { pdk, layout, circuit });
  assert.deepEqual(kl.portTexts, ["LA", "LB"]);
  // Netgen: the device left out with why, and its coil out of the GDS (Magic would read it as a wire joining LA and LB).
  const ng = buildSignoffJob("lvs-netgen", { pdk, layout, circuit });
  assert.equal(ng.coilsCut, true);
  assert.deepEqual(ng.uncompared?.map((u) => u.device), ["inductor2"]);
  const gds = readGds(Uint8Array.from(Buffer.from(ng.files.find((f) => f.name.endsWith(".gds"))!.base64!, "base64")));
  const top = gds.cells[gds.cells.length - 1];
  const m = top.boxes!.find((b) => b.layer === 27 && b.datatype === 0)!;
  const insideMarker = [...(top.boxes ?? []), ...(top.polygons ?? []).map((p) => ({ layer: p.layer, x1: Math.min(...p.points.map((q) => q[0])), x2: Math.max(...p.points.map((q) => q[0])), y1: Math.min(...p.points.map((q) => q[1])), y2: Math.max(...p.points.map((q) => q[1])) }))].filter((b) => (b.layer === 134 || b.layer === 126) && b.x2 > m.x1 && b.x1 < m.x2 && b.y2 > m.y1 && b.y1 < m.y2);
  assert.deepEqual(insideMarker, []);
  // Magic DRC: TM2.bR inside the marker is exempt (the foundry's KLayout deck checks it outside IND only).
  const md = buildSignoffJob("drc-magic", { pdk, layout, circuit });
  assert.deepEqual(md.exemptAreas?.map((a) => [a.device, a.rules]), [["L1", ["TM2.bR"]]]);
  assert.equal(buildSignoffJob("drc-klayout", { pdk, layout, circuit }).exemptAreas, undefined);
});

test("KLayout LVS: a port named by an inductor's port text as well as the schematic's name is not a mismatch", () => {
  const db = (msgs: string[]) => `#%lvsdb-klayout\nZ(\n X(ind IND 1\n  L(\n${msgs.map((m) => `   M(E B('${m.replace(/'/g, "\\'")}'))`).join("\n")}\n  )\n  Z(\n   N(1 1 1)\n  )\n )\n)\n`;
  const aliased = db(["Port mismatch 'LA,a' vs. 'A'", "Port mismatch 'LB,b' vs. 'B'"]);
  assert.equal(parseKlayoutLvsReport(aliased, "lvs-klayout").clean, false);
  const r = parseKlayoutLvsReport(aliased, "lvs-klayout", ["LA", "LB"]);
  assert.equal(r.clean, true);
  assert.deepEqual(r.portsNamedByDevices, ["A", "B"]);
  // Another name, or the schematic's name missing, still fails.
  assert.equal(parseKlayoutLvsReport(db(["Port mismatch 'LA,x' vs. 'A'"]), "lvs-klayout", ["LA", "LB"]).clean, false);
  assert.equal(parseKlayoutLvsReport(db(["Port mismatch 'LA,a,c' vs. 'A'"]), "lvs-klayout", ["LA", "LB"]).clean, false);
});

test("extraction finds the inductor of a GDS read back, and post-layout simulation keeps the drawn size", () => {
  const layout = layoutOf(BASE);
  const found = findInductors(flattenLayout(layout), pdk);
  assert.equal(found.length, 1);
  assert.equal(found[0].ports.length, 2);
  const { circuit } = inductorProject(BASE);
  const pex = extractParasiticSubckt(circuit, layout, { pdk });
  const x = pex.spice.split("\n").find((l) => /^XL1\s/i.test(l));
  assert.ok(x, pex.spice.slice(0, 600));
  assert.match(x!, /lw_inductor2_w4_s2p\d+_d80_n2/);
});

test("dummy fill stays out of the inductor's marker on every layer", () => {
  const layout = layoutOf(BASE);
  const b = layout.bbox;
  const { layout: filled } = addFill(layout, pdk, { area: { x1: b.x1 - 40_000, y1: b.y1 - 40_000, x2: b.x2 + 40_000, y2: b.y2 + 40_000 } });
  const marker = layout.shapes.find((s) => s.layer === "IND")!;
  const fill = filled.shapes.filter((s) => s.role === "fill");
  assert.ok(fill.length > 0, "fill was added around it");
  assert.deepEqual(fill.filter((s) => s.x2 > marker.x1 && s.x1 < marker.x2 && s.y2 > marker.y1 && s.y1 < marker.y2).map((s) => s.layer), []);
});

// ---------- inductor3: the centre-tapped coil ----------

const BASE3 = { w: 4, s: 2.1, d: 80, nr: 2 };

test("inductor3: a centre-tapped device with plus, minus, centre tap and substrate pins, even turns, signed off", () => {
  assert.equal(dev3.kind, "inductor");
  assert.deepEqual(dev3.pins.map((p) => [p.name, p.role]), [["la", "plus"], ["lb", "minus"], ["lc", "centretap"], ["sub", "substrate"]]);
  assert.deepEqual(Object.keys(dev3.params), ["w", "s", "d", "nr"]);
  assert.equal(dev3.params.w.min, 2);
  assert.deepEqual(dev3.params.nr.choices, [2, 4, 6, 8]);
  const rec = pdk.layout?.devices?.inductor3?.spiral;
  assert.ok(rec?.portsInside, "drawn with the ports inside, the tap outside");
  assert.deepEqual(rec?.ports, { la: "LA", lb: "LB", lc: "LC" });
  assert.equal(deviceSignoff(pdk, "inductor3").ready, true);
  const offer = inductorOffer(pdk, "inductor3", BASE3)!;
  assert.ok(offer.lNh > 0.3 && offer.lNh < 1.5, offer.text);
});

test("inductor3: the netlist calls the model of its drawn coil with the centre tap, made of R, L, C and K", () => {
  const { circuit } = inductorProject(BASE3, "inductor3");
  const net = buildNetlist({ ...circuit, analyses: [{ type: "op" }] }, pdk);
  const model = inductorModel(pdk, dev3, BASE3);
  assert.match(net, new RegExp(`^XL1 a b c 0 ${model.name}$`, "m"));
  assert.match(net, new RegExp(`^\\.subckt ${model.name} p n ct sub$`, "m"));
  const body = model.lines.filter((l) => !/^[*.]/.test(l));
  assert.ok(body.every((l) => /^[RLCK]/i.test(l)), body.find((l) => !/^[RLCK]/i.test(l)));
  // The tap is a node of the coil's own path, between p and n.
  const nodes = (l: string) => l.split(/\s+/).slice(1, 3);
  assert.ok(body.some((l) => /^L/i.test(l) && nodes(l).includes("ct")) || body.some((l) => /^[RL]/i.test(l) && nodes(l).includes("ct")), "the centre tap is wired into the coil");
  assert.ok(body.every((l) => !/\s0(\s|$)/.test(nodes(l).join(" ") + " ")), "no node 0 in the model");
});

test("inductor3: the model splits the coil at its tap: half the DC resistance either side", { skip: !ngspice ? "ngspice is not installed" : !modelsInstalled ? "IHP models are not installed (npm run setup)" : false }, () => {
  const rdc = (conn: Record<string, string>) => {
    const circuit: Circuit = {
      format: "latchworks.circuit/0",
      name: "t",
      ground: "0",
      instances: [
        { id: "V1", source: "voltage", conn: { p: "x", n: "0" }, dc: 0.1 },
        { id: "L1", device: "inductor3", conn: { sub: "0", ...conn }, params: BASE3 },
      ],
      analyses: [{ type: "op" }],
    };
    const r = runNetlist(buildNetlist(circuit, pdk, { temperature: 27, save: "nets" }), pdk);
    const op = r.plots.find((p) => !p.imag && p.variables.some((v) => v.name === "i(vv1)"))!;
    return 0.1 / Math.abs(op.data[op.variables.findIndex((v) => v.name === "i(vv1)")][0]);
  };
  const whole = rdc({ la: "x", lb: "0", lc: "open" });
  const half = rdc({ la: "x", lb: "open2", lc: "0" });
  const other = rdc({ la: "open", lb: "x", lc: "0" });
  assert.ok(whole > 0.5 && whole < 8, `R(la, lb) = ${whole} Ω`);
  assert.ok(Math.abs((half + other) / whole - 1) < 0.1, `R(la, lc) ${half} + R(lb, lc) ${other} against R(la, lb) ${whole}`);
  // Each half is a part of the coil (the crossings' vias and underpasses lie on one side, so the halves differ).
  for (const r of [half, other]) assert.ok(r > 0.25 * whole && r < 0.75 * whole, `a half: ${r} Ω of ${whole} Ω`);
});

test("inductor3: generated layouts are clean under the built-in DRC and LVS, and extraction measures the coil and finds its tap", () => {
  for (const params of [BASE3, { w: 2, s: 2.1, d: 60, nr: 2 }, { w: 3, s: 2.1, d: 60, nr: 2 }, { w: 2, s: 2.1, d: 90, nr: 4 }, { w: 4, s: 2.1, d: 120, nr: 4 }, { w: 2.5, s: 2.1, d: 140, nr: 6 }]) {
    const { circuit } = inductorProject(params, "inductor3");
    const layout = layoutOf(params, "inductor3");
    assert.deepEqual(layout.notes ?? [], [], JSON.stringify(params));
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], JSON.stringify(params));
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, `${JSON.stringify(params)}: ${lvs.summary}`);
    const found = extractLayout(layout, pdk).devices.find((d) => d.kind === "inductor")!;
    assert.equal(found.device, "inductor3");
    assert.deepEqual(found.terms, { plus: "a", minus: "b", centretap: "c", substrate: "0" });
    for (const k of ["w", "s", "d"] as const) assert.ok(Math.abs(found.params![k] / params[k] - 1) < 0.02, `${k}: ${found.params![k]} for ${params[k]}`);
    assert.equal(found.params!.nr, params.nr);
  }
});

test("inductor3: other turns, another diameter or the centre tap on the wrong net fail the built-in LVS", () => {
  const wide = { ...BASE3, d: 120 };
  for (const [k, v] of [["nr", 4], ["d", 100]] as const) {
    const lvs = runLvs(inductorProject(wide, "inductor3").circuit, layoutOf({ ...wide, [k]: v }, "inductor3"), { pdk });
    assert.equal(lvs.clean, false, `${k}=${v}`);
    assert.deepEqual(lvs.paramMismatches?.map((m) => m.param), [k]);
  }
  const { circuit } = inductorProject(BASE3, "inductor3");
  // The tap drawn on b (the schematic has it on c).
  const wrong = layoutOf(BASE3, "inductor3", { la: "a", lb: "b", lc: "b", sub: "0" });
  assert.equal(extractLayout(wrong, pdk).devices.find((d) => d.kind === "inductor")!.terms.centretap, "b");
  assert.equal(runLvs(circuit, wrong, { pdk }).clean, false);
  // A two-port coil is not a centre-tapped one.
  const two = inductorProject(BASE3, "inductor2");
  assert.equal(runLvs(two.circuit, layoutOf(BASE3, "inductor3"), { pdk }).clean, false);
});

test("inductor3: the GDS carries LA and LB on the crossing metal, LC on the winding, and the device text", () => {
  const lib = readGds(exportGds(layoutOf(BASE3, "inductor3"), { pdk, flatten: true }));
  const top = lib.cells[lib.cells.length - 1];
  const texts = (top.texts ?? []).map((t) => `${t.layer}/${t.texttype}:${t.text}`).sort();
  assert.deepEqual(texts.filter((t) => t.startsWith("27/25:") || t.startsWith("63/0:")), ["27/25:LA", "27/25:LB", "27/25:LC", "63/0:inductor3"]);
  const pins = (top.boxes ?? []).filter((b) => b.layer === 27 && b.datatype === 2);
  assert.equal(pins.length, 3);
  const at = (name: string) => top.texts!.find((t) => t.text === name)!;
  assert.ok(at("LA").x < at("LC").x && at("LC").x < at("LB").x, "LA, LC, LB left to right");
  const metal = [...(top.boxes ?? []), ...(top.polygons ?? []).map((p) => ({ layer: p.layer, x1: Math.min(...p.points.map((q) => q[0])), x2: Math.max(...p.points.map((q) => q[0])), y1: Math.min(...p.points.map((q) => q[1])), y2: Math.max(...p.points.map((q) => q[1])) }))];
  const under = (t: { x: number; y: number }, layer: number) => metal.some((b) => b.layer === layer && b.x1 <= t.x && b.x2 >= t.x && b.y1 <= t.y && b.y2 >= t.y);
  // IHP: TopMetal1 126, TopMetal2 134.
  assert.ok(under(at("LA"), 126) && under(at("LB"), 126), "LA and LB on TopMetal1");
  assert.ok(under(at("LC"), 134), "LC on TopMetal2");
});

test("inductor3: the foundry decks get it as they recognise it", () => {
  const { circuit } = inductorProject(BASE3, "inductor3");
  const layout = layoutOf(BASE3, "inductor3");
  // KLayout LVS: an L element with four nets in the order the deck sorts the ports (left to right: LA, LC, LB), then the substrate.
  const sch = klayoutLvsSchematicNetlist(circuit, pdk, "ind", ["a", "b", "c"]);
  assert.match(sch, /^LL1 t1 t2 t3 t4 inductor3 w=4u s=2\.1u d=80u nr_r=2$/m);
  assert.match(sch, /^XLL1 a c b 0 lw_inductor3_\d+$/m);
  assert.deepEqual(buildSignoffJob("lvs-klayout", { pdk, layout, circuit }).portTexts, ["LA", "LB", "LC"]);
  const ng = buildSignoffJob("lvs-netgen", { pdk, layout, circuit });
  assert.equal(ng.coilsCut, true);
  assert.deepEqual(ng.uncompared?.map((u) => u.device), ["inductor3"]);
  assert.deepEqual(buildSignoffJob("drc-magic", { pdk, layout, circuit }).exemptAreas?.map((a) => [a.device, a.rules]), [["L1", ["TM2.bR"]]]);
});
