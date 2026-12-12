// Device operating points without the simulator: how a package's declarations become
// simulator vectors, how values are read back, and the texts the editor shows.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { expressionNames, mosRegion, opLabel, opPlan, opUnit, readOp, resolveElement, type OpValues } from "../core/oppoint.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { annotationLines, instancePaths, netKey, opCsv, opColumns, opSnapshot, opText, sortOps } from "../app/src/model/oppoint.ts";
import type { Project } from "../core/model/types.ts";

test("names in an expression: variables, not functions or numbers", () => {
  assert.deepEqual(expressionNames("gm / id"), ["gm", "id"]);
  assert.deepEqual(expressionNames("abs(ic) / abs(ib)"), ["ic", "ib"]);
  assert.deepEqual(expressionNames("(v_p - v_n) * i_p"), ["v_p", "v_n", "i_p"]);
  assert.deepEqual(expressionNames("1e3 * id + 2.5e-3"), ["id"]);
  assert.deepEqual(expressionNames("max(d1_id, d2_id) + d1_id"), ["d1_id", "d2_id"]);
  assert.deepEqual(expressionNames("0 - i"), ["i"]);
});

test("element templates resolve at the top level and inside blocks", () => {
  const mos = "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sky130_fd_pr__nfet_01v8";
  assert.equal(resolveElement("m.{x}.msky130_fd_pr__nfet_01v8", mos, "M1", ""), "m.xm1.msky130_fd_pr__nfet_01v8");
  assert.equal(resolveElement("m.{x}.msky130_fd_pr__nfet_01v8", mos, "M1", "xb1"), "m.xb1.xm1.msky130_fd_pr__nfet_01v8");
  assert.equal(resolveElement("m.{x}.m0", mos, "M7", "xb1.xb2"), "m.xb1.xb2.xm7.m0");
  // Upper-case letters in a model name are written in lower case by the simulator.
  assert.equal(resolveElement("q.{x}.qnpn13G2", "X{name} c b e s npn13G2", "Q1", ""), "q.xq1.qnpn13g2");
  // A device that is a plain SPICE element is its own element.
  assert.equal(resolveElement("{element}", "D{name} {pin.a} {pin.k} model", "D3", ""), "dd3");
  assert.equal(resolveElement("{element}", "D{name} {pin.a} {pin.k} model", "D3", "xb1"), "d.xb1.dd3");
  assert.equal(resolveElement("{element}", "R{name} {pin.p} {pin.n} model", "R2", "xb1.xb2"), "r.xb1.xb2.rr2");
});

const sky = loadPdk("sky130");
const nmos = sky.defaultDevices.nmos;

/** A common-source stage, a divider of ideal resistors, and the same stage once more inside a block. */
const circuit: Circuit = {
  format: "latchworks.circuit/0",
  name: "t",
  ground: "0",
  globals: ["vdd"],
  subcircuits: [
    {
      name: "cell_stage",
      ports: ["in", "out"],
      instances: [
        { id: "M1", device: nmos, conn: { d: "mid", g: "in", s: "0", b: "0" } },
        { id: "R1", device: "res_high_po", conn: { p: "out", n: "mid", b: "0" } },
        { id: "R2", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e4 },
      ],
    },
  ],
  instances: [
    { id: "M1", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" } },
    { id: "R1", device: "res_high_po", conn: { p: "vdd", n: "d", b: "0" } },
    { id: "R3", passive: "r", conn: { p: "g", n: "0" }, value: 1e5 },
    { id: "C1", passive: "c", conn: { p: "d", n: "0" }, value: 1e-12 },
    { id: "V1", source: "voltage", conn: { p: "g", n: "0" }, dc: 0.9 },
    { id: "I1", source: "current", conn: { p: "vdd", n: "d" }, dc: 1e-6 },
    { id: "B1", block: "cell_stage", nets: ["g", "o2"] },
    { id: "supply_core", source: "voltage", conn: { p: "vdd", n: "0" }, dc: { supply: "default" } },
  ],
  analyses: [{ type: "op" }],
};

test("the plan lists every device at every depth with the vectors it needs", () => {
  const plan = opPlan(circuit, sky);
  assert.deepEqual(plan.entries.map((e) => e.path), ["M1", "R1", "R3", "C1", "V1", "I1", "B1/M1", "B1/R1", "B1/R2", "supply_core"]);
  const by = Object.fromEntries(plan.entries.map((e) => [e.path, e]));

  assert.equal(by.M1.kind, "nmos");
  assert.equal(by.M1.device, nmos);
  assert.equal(by.M1.vars.gm, `@m.xm1.msky130_fd_pr__${nmos}[gm]`);
  assert.equal(by["B1/M1"].vars.vth, `@m.xb1.xm1.msky130_fd_pr__${nmos}[vth]`);
  assert.deepEqual(by.M1.values.map(([k]) => k), ["id", "vgs", "vds", "vth", "vov", "vdsat", "gm", "gds", "gmb", "gm_id", "cgg"]);
  // The total gate capacitance is the intrinsic part plus the overlaps, each its own vector.
  assert.equal(by.M1.values.find(([k]) => k === "cgg")?.[1], "cgg + cgso + cgdo + cgbo");
  assert.equal(by.M1.vars.cgso, `@m.xm1.msky130_fd_pr__${nmos}[cgso]`);

  // A process resistor at the top level: its current is measured at its terminal.
  assert.deepEqual(by.R1.vars, { v_p: "v(vdd)", v_n: "v(d)", i_p: "i(xr1:r0)" });
  assert.deepEqual(plan.probe, ["I(XR1)"]);
  // Inside a block the terminal current falls back to the internal element current.
  assert.deepEqual(by["B1/R1"].values, [["v", "v_p - v_n"], ["i", "i_p"], ["p", "(v_p - v_n) * i_p"], ["r", "(v_p - v_n) / i_p"]]);
  // Ports resolve to the outer net, inner nets to their hierarchical name, supplies stay global.
  assert.deepEqual(by["B1/R1"].vars, { v_p: "v(o2)", v_n: "v(xb1.mid)", i_p: "@r.xb1.xr1.rhead[i]" });
  assert.deepEqual(by["B1/R2"].vars, { v_p: "v(vdd)", v_n: "v(o2)", i: "@r.xb1.rr2[i]" });

  assert.deepEqual(by.R3.vars, { v_p: "v(g)", v_n: "0", i: "@rr3[i]" });
  assert.deepEqual(by.C1.values, [["v", "v_p - v_n"]]);
  assert.deepEqual(by.V1.vars, { v_p: "v(g)", v_n: "0", i: "i(vv1)" });
  assert.equal(by.I1.vars.i, "@ii1[current]");

  for (const v of ["v(xb1.mid)", "@rr3[i]", `@m.xb1.xm1.msky130_fd_pr__${nmos}[id]`, "i(vv1)", "i(xr1:r0)"]) assert.ok(plan.save.includes(v), `${v} is saved`);
  assert.ok(!plan.save.includes("0"));
  assert.deepEqual(plan.nets.filter((n) => n.scope === "B1"), [
    { scope: "B1", net: "mid", vector: "v(xb1.mid)" },
    { scope: "B1", net: "in", vector: "v(g)" },
    { scope: "B1", net: "out", vector: "v(o2)" },
    { scope: "B1", net: "vdd", vector: "v(vdd)" },
  ]);
});

test("device vectors are saved for an operating point, not for a transient", () => {
  const op = buildNetlist(circuit, sky);
  assert.match(op, new RegExp(`^\\.save .*@m\\.xm1\\.msky130_fd_pr__${nmos}\\[gm\\]`, "m"));
  assert.match(op, /^\.save .*v\(xb1\.mid\)/m);
  assert.match(op, /^\.probe I\(XR1\)$/m);
  const tran: Circuit = { ...circuit, analyses: [{ type: "tran", stop: 1e-9, step: 1e-11 }, { type: "op" }] };
  assert.doesNotMatch(buildNetlist(tran, sky), /@m\.xm1|\.probe/);
  assert.match(buildNetlist(tran, sky, { devicePoints: true }), /@m\.xm1/);
  assert.doesNotMatch(buildNetlist(circuit, sky, { devicePoints: false }), /@m\.xm1|\.probe/);
  // With everything saved, the device vectors come on top of "all".
  const all = buildNetlist(circuit, sky, { save: "all" });
  assert.match(all, /^\.save all$/m);
  assert.match(all, /^\.save .*@rr3\[i\]/m);
});

test("several elements of one device are read by alias", () => {
  const ihp = loadPdk("ihp-sg13g2");
  const c: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "D1", device: "dantenna", conn: { a: "a", k: "0" } }], analyses: [{ type: "op" }] };
  const [e] = opPlan(c, ihp).entries;
  assert.equal(e.vars.d1_id, "@d.xd1.d1[id]");
  assert.equal(e.vars.d3_id, "@d.xd1.d3[id]");
  const [v] = readOp([e], (n) => ({ "v(a)": 0.5, "i(@d.xd1.d1[id])": 1e-9, "i(@d.xd1.d2[id])": 2e-9, "i(@d.xd1.d3[id])": 3e-9 })[n]);
  assert.deepEqual(v.values.map(([k, x]) => [k, Number(x.toPrecision(6))]), [["v", 0.5], ["i", 6e-9], ["p", 3e-9]]);
});

test("values are read as the simulator names them, and what is missing is left out", () => {
  const plan = opPlan(circuit, sky);
  const m = `m.xm1.msky130_fd_pr__${nmos}`;
  // Currents come wrapped in i(), voltages in v(), conductances bare.
  const vectors: Record<string, number> = {
    [`i(@${m}[id])`]: 100e-6,
    [`v(@${m}[vgs])`]: 0.9,
    [`v(@${m}[vds])`]: 1.2,
    [`v(@${m}[vth])`]: 0.5,
    [`v(@${m}[vdsat])`]: 0.3,
    [`@${m}[gm])`]: 0,
    [`@${m}[gm]`]: 1e-3,
    "v(g)": 0.9,
    "v(vdd)": 1.8,
    "v(d)": 1.2,
    "@rr3[i]": 9e-6,
    "i(vv1)": -9e-6,
  };
  const out = Object.fromEntries(readOp(plan.entries, (n) => vectors[n]).map((o) => [o.path, o]));
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) <= 1e-9 * Math.abs(b), `${a} is ${b}`);
  const mos = Object.fromEntries(out.M1.values);
  // gds and gmb were not in the result: they are absent, and nothing stands in for them.
  assert.deepEqual(Object.keys(mos), ["id", "vgs", "vds", "vth", "vov", "vdsat", "gm", "gm_id"]);
  close(mos.vov, 0.4);
  close(mos.gm_id, 10);
  assert.equal(out.M1.region, "saturation");
  // The terminal current of R1 is missing, so only its voltage is known.
  assert.deepEqual(out.R1.values.map(([k]) => k), ["v"]);
  close(out.R1.values[0][1], 0.6);
  assert.deepEqual(out.R3.values.map(([k, v]) => [k, Number(v.toPrecision(6))]), [["v", 0.9], ["i", 9e-6], ["p", 8.1e-6]]);
  // A voltage source delivers what flows out of its plus pin.
  assert.deepEqual(out.V1.values.map(([k, v]) => [k, Number(v.toPrecision(6))]), [["v", 0.9], ["i", 9e-6], ["p", 8.1e-6]]);
  // Nothing at all could be read for the transistor inside the block.
  assert.equal(out["B1/M1"], undefined);

  // A ratio with a zero current is not a number: it is left out.
  const off = readOp([plan.entries[0]], (n) => ({ ...vectors, [`i(@${m}[id])`]: 0 })[n])[0];
  assert.ok(!off.values.some(([k]) => k === "gm_id"));
  assert.ok(off.values.some(([k, v]) => k === "id" && v === 0));
});

test("fT comes from the package's total gate capacitance, and is left out without it", () => {
  const plan = opPlan(circuit, sky);
  const m = `m.xm1.msky130_fd_pr__${nmos}`;
  const vectors: Record<string, number> = {
    [`i(@${m}[id])`]: 100e-6,
    [`@${m}[gm]`]: 1e-3,
    [`@${m}[cgg]`]: 4e-15,
    [`@${m}[cgso]`]: 1e-15,
    [`@${m}[cgdo]`]: 1e-15,
    [`@${m}[cgbo]`]: 0,
  };
  const mos = Object.fromEntries(readOp([plan.entries[0]], (n) => vectors[n])[0].values);
  // Intrinsic plus overlap: 6 fF, so fT = 1 mS / (2π · 6 fF).
  assert.ok(Math.abs(mos.cgg - 6e-15) < 1e-27);
  assert.ok(Math.abs(mos.ft - 1e-3 / (2 * Math.PI * 6e-15)) < 1e-3 * mos.ft);
  // One overlap term missing: no Cgg, so no fT, rather than an fT from part of the capacitance.
  const partial = Object.fromEntries(readOp([plan.entries[0]], (n) => (n.endsWith("[cgdo]") ? undefined : vectors[n]))[0].values);
  assert.equal(partial.cgg, undefined);
  assert.equal(partial.ft, undefined);

});

test("region of a MOSFET from its own values", () => {
  const base = { vth: 0.5, vdsat: 0.2 };
  assert.equal(mosRegion({ ...base, vgs: 0.9, vds: 1.0, id: 1e-4 }), "saturation");
  assert.equal(mosRegion({ ...base, vgs: 0.9, vds: 0.2, id: 1e-4 }), "saturation");
  assert.equal(mosRegion({ ...base, vgs: 0.9, vds: 0.1, id: 5e-5 }), "triode");
  assert.equal(mosRegion({ ...base, vgs: 0.9, vds: 0, id: 0 }), "triode");
  assert.equal(mosRegion({ ...base, vgs: 0.45, vds: 1.0, id: 2e-7 }), "subthreshold");
  assert.equal(mosRegion({ ...base, vgs: 0.45, vds: 1.0, id: -2e-7 }), "subthreshold");
  assert.equal(mosRegion({ ...base, vgs: 0, vds: 1.0, id: 3e-12 }), "cutoff");
  assert.equal(mosRegion({ ...base, vgs: 0, vds: 1.0 }), "cutoff");
  // A native device has a negative threshold and conducts at vgs = 0.
  assert.equal(mosRegion({ vth: -0.05, vdsat: 0.4, vgs: 0, vds: 1.0, id: 1e-5 }), "saturation");
  // Without what the rule needs there is no region rather than a guess.
  assert.equal(mosRegion({ vgs: 0.9, vds: 1.0 }), undefined);
  assert.equal(mosRegion({ vgs: 0.9, vth: 0.5, vds: 1.0 }), undefined);
});

test("units and names of quantities", () => {
  assert.deepEqual(["id", "vgs", "gm", "gm_id", "beta", "p", "r", "gds"].map((k) => opUnit(k)), ["A", "V", "S", "1/V", "", "W", "Ω", "S"]);
  assert.equal(opUnit("q", { q: "C" }), "C");
  assert.deepEqual(["vgs", "vds", "vth", "id", "gm_id"].map((k) => opLabel(k, "pmos")), ["vsg", "vsd", "|vth|", "id", "gm/id"]);
  assert.deepEqual(["vbe", "vce", "ic"].map((k) => opLabel(k, "pnp")), ["veb", "vec", "ic"]);
  assert.equal(opLabel("vgs", "nmos"), "vgs");
});

test("every device of every PDK package says how its operating point is read", () => {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    for (const dev of pdk.devices) {
      assert.ok(dev.op, `${id}/${dev.id} has an "op" entry`);
      const conn = Object.fromEntries(dev.pins.map((p) => [p.name, `n_${p.name}`]));
      const c: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "X1", device: dev.id, conn }], analyses: [{ type: "op" }] };
      const [entry] = opPlan(c, pdk).entries;
      // At the top level every declared quantity resolves to vectors: no name is left dangling.
      assert.deepEqual(entry.values.map(([k]) => k), Object.keys(dev.op.values), `${id}/${dev.id}`);
      const keys = entry.values.map(([k]) => k);
      // Every transistor gives its input capacitance, so the operating point has its fT.
      if (dev.kind === "nmos" || dev.kind === "pmos") for (const k of ["id", "vgs", "vds", "vth", "vdsat", "gm", "gds", "gm_id", "cgg"]) assert.ok(keys.includes(k), `${id}/${dev.id} reports ${k}`);
      if (dev.kind === "npn" || dev.kind === "pnp") assert.deepEqual(keys, ["ic", "ib", "vbe", "vce", "gm", "beta"], `${id}/${dev.id}`);
      if (dev.kind === "resistor") assert.deepEqual(keys, ["v", "i", "p", "r"], `${id}/${dev.id}`);
      if (dev.kind === "diode") for (const k of ["v", "i", "p"]) assert.ok(keys.includes(k), `${id}/${dev.id} reports ${k}`);
      if (dev.kind === "capacitor") assert.deepEqual(keys, ["v"], `${id}/${dev.id}`);
      if (dev.kind === "inductor") assert.deepEqual(keys, ["v"], `${id}/${dev.id}`);
    }
  }
});

// ---------- the editor's side ----------

const mos = (path: string, id: number, region: OpValues["region"], kind: "nmos" | "pmos" = "nmos"): OpValues => ({
  path,
  kind,
  device: "nfet",
  region,
  values: [["id", id], ["vgs", 0.9], ["vds", 1.2], ["vth", 0.5], ["vov", 0.4], ["vdsat", 0.3], ["gm", 1.2e-3], ["gds", 2e-5], ["gm_id", 1.2e-3 / id]],
});

test("the lines beside a device, by annotation mode", () => {
  const m = mos("M1", 125.5e-6, "saturation");
  assert.deepEqual(annotationLines(m, "off"), []);
  assert.deepEqual(annotationLines(m, "region"), [{ text: "saturation", region: "saturation" }]);
  assert.deepEqual(annotationLines(m, "key").map((l) => l.text), ["saturation", "id 126 µA", "vgs 900 mV", "vds 1.2 V", "gm 1.2 mS"]);
  assert.equal(annotationLines(m, "all").length, 10);
  assert.deepEqual(annotationLines(mos("M2", 1e-4, "triode", "pmos"), "key").map((l) => l.text).slice(1, 3), ["id 100 µA", "vsg 900 mV"]);
  const r: OpValues = { path: "R1", kind: "resistor", values: [["v", 0.6], ["i", 6e-5], ["p", 3.6e-5]] };
  assert.deepEqual(annotationLines(r, "region"), []);
  assert.deepEqual(annotationLines(r, "key").map((l) => l.text), ["v 600 mV", "i 60 µA"]);
  assert.deepEqual(annotationLines(r, "all").map((l) => l.text), ["v 600 mV", "i 60 µA", "p 36 µW"]);
});

test("table: columns, sorting, CSV and the text copied from the properties panel", () => {
  const rows = [mos("M10", 2e-6, "subthreshold"), mos("M2", 3e-4, "saturation"), mos("X1/M1", 1e-4, "triode"), { path: "M3", kind: "nmos" as const, values: [["vgs", 0.1] as [string, number]] }];
  assert.deepEqual(opColumns(rows), ["id", "vgs", "vds", "vth", "vov", "vdsat", "gm", "gds", "gm_id"]);
  assert.deepEqual(sortOps(rows, { column: "name", down: false }).map((r) => r.path), ["M2", "M3", "M10", "X1/M1"]);
  assert.deepEqual(sortOps(rows, { column: "id", down: true }).map((r) => r.path), ["M2", "X1/M1", "M10", "M3"]);
  assert.deepEqual(sortOps(rows, { column: "id", down: false }).map((r) => r.path), ["M10", "X1/M1", "M2", "M3"]);
  assert.deepEqual(sortOps(rows, { column: "region", down: false }).map((r) => r.region ?? ""), ["", "saturation", "subthreshold", "triode"]);
  const csv = opCsv(sortOps(rows, { column: "name", down: false })).split("\n");
  assert.equal(csv[0], "device,kind,type,region,id (A),vgs (V),vds (V),vth (V),vov (V),vdsat (V),gm (S),gds (S),gm_id (1/V)");
  assert.equal(csv[1], "M2,nmos,nfet,saturation,0.0003,0.9,1.2,0.5,0.4,0.3,0.0012,0.00002,4");
  assert.equal(csv[2], "M3,nmos,,,,0.1,,,,,,,");
  assert.equal(opText("M2", rows[1], "tt, 27 °C").split("\n").slice(0, 3).join("|"), "M2 (nfet)  tt, 27 °C|region  saturation|id      300 µA");
});

test("a block's devices are found under every place the block is used", () => {
  const nand = nand2Cell(sky);
  const bench = nand2BenchCell(nand);
  const two = { ...bench, parts: [...bench.parts, { ...bench.parts.find((p) => p.kind === "block")!, id: "second", name: "X2", x: 600 }] };
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: "sky130", version: sky.version }, corner: "tt", cells: [nand, two] };
  assert.deepEqual(instancePaths(two, two, project), [""]);
  assert.deepEqual(instancePaths(two, nand, project), ["X1/", "X2/"]);
  assert.deepEqual(instancePaths(nand, two, project), []);

  // Reading a run: device vectors by hierarchical path, net voltages by sheet.
  const env = { pdk: sky, project };
  const m = (x: string, n: string) => `m.${x}.x${n}.msky130_fd_pr__`;
  const names = [`i(@${m("xx1", "m3")}${nmos}[id])`, `v(@${m("xx1", "m3")}${nmos}[vgs])`, `v(@${m("xx1", "m3")}${nmos}[vth])`, "v(y)", "v(xx1.net1)", "v(a)"];
  const plot = { name: "Operating Point", vars: names.map((name) => ({ name, kind: "voltage" })), data: [[1e-12], [0], [0.5], [1.8], [0.2], [0]] };
  const snap = opSnapshot(two, env, [plot as never])!;
  // V1 sits on net a, whose voltage is in the result; its current is not, and is left out.
  assert.deepEqual([...snap.devices.keys()], ["X1/M3", "V1"]);
  assert.deepEqual(snap.devices.get("V1")!.values, [["v", 0]]);
  assert.equal(snap.devices.get("X1/M3")!.region, "cutoff");
  assert.equal(snap.nets.get(netKey("", "y")), 1.8);
  assert.equal(snap.nets.get(netKey("X1", "y")), 1.8);
  // A run that kept nothing about the devices (a transient's operating point) gives no snapshot.
  assert.equal(opSnapshot(two, env, [{ ...plot, vars: plot.vars.slice(3), data: plot.data.slice(3) } as never]), null);
  assert.equal(opSnapshot(two, env, []), null);
});

test("the annotation choice is saved with the project", () => {
  const nand = nand2Cell(sky);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: "sky130", version: sky.version }, corner: "tt", cells: [nand] };
  assert.equal(fromFiles(toFiles(project)).annotate, undefined);
  assert.ok(!toFiles({ ...project, annotate: "off" })["project.json"].includes("annotate"));
  assert.equal(fromFiles(toFiles({ ...project, annotate: "key" })).annotate, "key");
});
