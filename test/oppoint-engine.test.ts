// Device operating points on every PDK package, through native ngspice: what the editor
// shows beside a transistor is checked against the circuit around it.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { opPlan, readOp, type OpValues } from "../core/oppoint.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { PdkDevice } from "../core/pdk.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { netKey, opSnapshot } from "../app/src/model/oppoint.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { Cell, Project, SimSettings } from "../core/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();

interface Run {
  /** Operating point by device path. */
  op: Record<string, Record<string, number> & { region?: string }>;
  /** First value of a simulator vector. */
  vec: (name: string) => number;
}

/** Runs the operating point of a circuit and reads every device. */
function run(pdk: LoadedPdk, instances: Instance[], extra: Partial<Circuit> = {}): Run {
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances, analyses: [{ type: "op" }], ...extra };
  const plot = runNetlist(buildNetlist(circuit, pdk), pdk).plots[0];
  const lookup = (n: string) => {
    const i = plot.variables.findIndex((v) => v.name === n);
    return i < 0 ? undefined : plot.data[i][0];
  };
  const op: Run["op"] = {};
  for (const o of readOp(opPlan(circuit, pdk).entries, lookup)) op[o.path] = { ...Object.fromEntries(o.values), ...(o.region ? { region: o.region } : {}) } as Run["op"][string];
  return {
    op,
    vec: (n) => {
      const v = lookup(n);
      assert.ok(v !== undefined, `the result has ${n}`);
      return v;
    },
  };
}

const src = (id: string, net: string, v: number): Instance => ({ id, source: "voltage", conn: { p: net, n: "0" }, dc: v });
const within = (a: number, b: number, rel: number, what: string) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${what}: ${a} against ${b} (${((a / b - 1) * 100).toFixed(3)} %)`);

/** A transistor with a source on every pin: drain at vds, gate at vgs (both in the device's own polarity). */
function biased(pdk: LoadedPdk, dev: PdkDevice, vgs: number, vds: number, params?: Record<string, number>): Instance[] {
  const vdd = pdk.supplies[dev.supply].nominal;
  const p = dev.kind === "pmos";
  // A p-channel device hangs from the supply: its source and well sit at vdd.
  const at: Record<string, number> = p ? { drain: vdd - vds, gate: vdd - vgs, source: vdd, bulk: vdd } : { drain: vds, gate: vgs, source: 0, bulk: 0 };
  const conn: Record<string, string> = {};
  const out: Instance[] = [];
  for (const pin of dev.pins) {
    conn[pin.name] = `n${pin.role}`;
    out.push(src(`S${pin.role}`, `n${pin.role}`, at[pin.role]));
  }
  out.push({ id: "M1", device: dev.id, conn, ...(params ? { params } : {}) });
  return out;
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const mosDevices = pdk.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos");
  const defaults = [pdk.defaultDevices.nmos, pdk.defaultDevices.pmos].map((x) => pdk.devices.find((d) => d.id === x)!);

  test(`KCL: the drain current shown equals the current of the source feeding it, on ${id}`, () => {
    for (const dev of mosDevices) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const r = run(pdk, biased(pdk, dev, vdd * 0.6, vdd));
      const m = r.op.M1;
      // The drain source delivers (n-channel) or absorbs (p-channel) the drain current.
      const fed = Math.abs(r.vec("i(vsdrain)"));
      assert.ok(m.id > 1e-6, `${dev.id} conducts: ${m.id} A`);
      within(m.id, fed, 0.01, `${dev.id} id`);
      // The same current comes back out of the source pin.
      within(m.id, Math.abs(r.vec("i(vssource)")), 0.01, `${dev.id} id at the source`);
      within(m.vgs, vdd * 0.6, 0.005, `${dev.id} vgs`);
      within(m.vds, vdd, 0.005, `${dev.id} vds`);
      within(m.vov, m.vgs - m.vth, 1e-9, `${dev.id} vov`);
      within(m.gm_id, m.gm / m.id, 1e-9, `${dev.id} gm/id`);
    }
  });

  test(`KCL holds with several fingers and a multiplier on ${id}`, () => {
    for (const dev of defaults) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const one = run(pdk, biased(pdk, dev, vdd * 0.6, vdd)).op.M1;
      const params: Record<string, number> = {};
      if (dev.params.m) params.m = 3;
      const fingers = dev.params.nf ?? dev.params.ng;
      const key = dev.params.nf ? "nf" : "ng";
      if (fingers) {
        params[key] = 2;
        if (dev.params.w) params.w = dev.params.w.default * 2;
      }
      if (Object.keys(params).length === 0) continue;
      const r = run(pdk, biased(pdk, dev, vdd * 0.6, vdd, params));
      within(r.op.M1.id, Math.abs(r.vec("i(vsdrain)")), 0.01, `${dev.id} id with ${JSON.stringify(params)}`);
      assert.ok(r.op.M1.id > one.id * 1.5, `${dev.id}: more current with ${JSON.stringify(params)} (${r.op.M1.id} against ${one.id})`);
      // gm scales with the device like the current does.
      within(r.op.M1.gm / r.op.M1.id, one.gm / one.id, 0.25, `${dev.id} gm/id with ${JSON.stringify(params)}`);
    }
  });

  // BSIM4 adds RSH·NRD and RSH·NRS of the whole instance (not per finger), so with the package's
  // NRD = NRS = L/W the series resistance is the same for every nf at the same total width.
  test(`the drain and source diffusion resistance does not change with the finger count on ${id}`, () => {
    const vds = 0.01;
    for (const dev of mosDevices) {
      if (!dev.params.nf || !/\bnrd=/i.test(dev.spice)) continue;
      const vdd = pdk.supplies[dev.supply].nominal;
      const w = dev.params.w.choices ? dev.params.w.default : Math.max(dev.params.w.default, 4 * (dev.params.w.min ?? 0), 8);
      const added: number[] = [];
      for (const nf of [1, 2, 3, 4]) {
        const nl = buildNetlist({ format: "latchworks.circuit/0", name: "t", ground: "0", instances: biased(pdk, dev, vdd, vds, { w, nf }), analyses: [{ type: "op" }] }, pdk);
        const squares = /nrd=(\S+) nrs=(\S+)/.exec(nl)!;
        const r = (src: string) => {
          const plot = runNetlist(src, pdk).plots[0];
          return vds / Math.abs(plot.data[plot.variables.findIndex((v) => v.name === "i(vsdrain)")][0]);
        };
        // The resistance the squares add, against the same device without them.
        added.push(r(nl) - r(nl.replace(squares[0], "nrd=0 nrs=0")));
      }
      assert.ok(added[0] > 0, `${dev.id}: the diffusion squares add resistance (${added[0]} Ω)`);
      for (const [k, ohms] of added.entries()) within(ohms, added[0], 0.01, `${dev.id} diffusion resistance at nf=${k + 1}`);
    }
  });

  if (id === ids[0]) {
    test("BSIM4 in ngspice takes NRD/NRS for the whole instance, and its own finger geometry agrees with L/W", () => {
      // A plain BSIM4 with only the sheet resistance in series: RSH = 100 Ω/sq, stripes 0.29 µm long.
      const model = (name: string, extra: string) => `.model ${name} nmos level=54 version=4.8 rdsmod=0 rdsw=0 rdswmin=0 rdw=0 rdwmin=0 rsw=0 rswmin=0 wint=0 dwj=0 ${extra}`;
      const lines = [
        "* nrd and nf",
        model("bare", "rsh=0 rgeomod=0"),
        model("sq", "rsh=100 rgeomod=0"),
        model("geo", "rsh=100 rgeomod=1 dmcg=0.29u dmci=0.29u dmdg=0 dmcgt=0"),
        "vd d 0 0.01",
        "vg g 0 1.8",
      ];
      const devs: string[] = [];
      for (const nf of [1, 2, 3, 4]) {
        lines.push(`m0_${nf} d g 0 0 bare w=4u l=1u nf=${nf}`, `msq_${nf} d g 0 0 sq w=4u l=1u nf=${nf} nrd=${0.29 / 4} nrs=${0.29 / 4}`, `mgeo_${nf} d g 0 0 geo w=4u l=1u nf=${nf} geomod=0 rgeomod=1`);
        devs.push(`m0_${nf}`, `msq_${nf}`, `mgeo_${nf}`);
      }
      lines.push(`.save ${devs.map((d) => `@${d}[id]`).join(" ")}`, ".op", ".end");
      const plot = runNetlist(lines.join("\n"), pdk).plots[0];
      const r = (d: string) => 0.01 / plot.data[plot.variables.findIndex((v) => v.name === `i(@${d}[id])`)][0];
      for (const nf of [1, 2, 3, 4]) {
        // 100 Ω/sq × (0.29 / 4 + 0.29 / 4) squares, whatever nf is.
        within(r(`msq_${nf}`) - r(`m0_${nf}`), 14.5, 0.005, `RSH·(NRD+NRS) at nf=${nf}`);
        within(r(`mgeo_${nf}`) - r(`m0_${nf}`), 14.5, 0.005, `BSIM4's own diffusion resistance at nf=${nf}`);
      }
    });
  }

  test(`gm equals the slope of the drain current between two operating points on ${id}`, () => {
    for (const dev of mosDevices) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const vgs = vdd * 0.6;
      const dv = 1e-3;
      const at = (v: number) => run(pdk, biased(pdk, dev, v, vdd)).op.M1;
      const mid = at(vgs);
      const slope = (at(vgs + dv).id - at(vgs - dv).id) / (2 * dv);
      within(mid.gm, slope, 0.01, `${dev.id} gm`);
      // gds the same way, from the drain voltage. At half the supply: near the full supply
      // impact ionisation adds drain current that some models count in gds and not in id.
      const half = (v: number) => run(pdk, biased(pdk, dev, vgs, v)).op.M1;
      within(half(vdd / 2).gds, (half(vdd / 2 + dv).id - half(vdd / 2 - dv).id) / (2 * dv), 0.03, `${dev.id} gds`);
    }
  });

  test(`regions at known bias points on ${id}`, () => {
    for (const dev of mosDevices) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const sat = run(pdk, biased(pdk, dev, vdd * 0.6, vdd)).op.M1;
      assert.equal(sat.region, "saturation", `${dev.id} with a full drain voltage`);
      assert.ok(sat.vds > sat.vdsat && sat.vgs > sat.vth);

      const tri = run(pdk, biased(pdk, dev, vdd, 0.02)).op.M1;
      assert.equal(tri.region, "triode", `${dev.id} with 20 mV across it and the gate fully on`);

      // Native devices have a threshold near or below zero and never switch off at vgs = 0.
      if (sat.vth > 0.25) {
        // Switched off. A low-threshold device may still leak more than 1 nA, which is then
        // reported as subthreshold conduction; the standard devices must be properly off.
        const off = run(pdk, biased(pdk, dev, 0, vdd)).op.M1;
        assert.ok(off.vgs < off.vth);
        assert.equal(off.region, Math.abs(off.id) < 1e-9 ? "cutoff" : "subthreshold", `${dev.id} with the gate at the source (${off.id} A)`);
        if (defaults.includes(dev)) assert.equal(off.region, "cutoff", `${dev.id} with the gate at the source (${off.id} A)`);

        // Just below threshold the channel still carries a small current.
        const sub = run(pdk, biased(pdk, dev, sat.vth - 0.06, vdd)).op.M1;
        assert.ok(sub.vgs < sub.vth, `${dev.id}: ${sub.vgs} V is below the threshold ${sub.vth} V`);
        assert.equal(sub.region, "subthreshold", `${dev.id} 60 mV below threshold (${sub.id} A)`);
        assert.ok(sub.id > 1e-9 && sub.id < sat.id / 10);
      } else {
        const on = run(pdk, biased(pdk, dev, 0, vdd)).op.M1;
        assert.ok(on.region === "saturation" || on.region === "subthreshold", `${dev.id} is a native device: ${on.region} at vgs = 0`);
      }
    }
  });

  test(`every declared quantity of every device is read on ${id}`, () => {
    for (const dev of pdk.devices) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const p = dev.kind === "pmos" || dev.kind === "pnp";
      const at: Record<string, number> = p
        ? { drain: 0, gate: vdd * 0.4, source: vdd, bulk: vdd, collector: 0, base: vdd - 0.7, emitter: vdd, substrate: 0 }
        : { drain: vdd, gate: vdd * 0.6, source: 0, bulk: 0, plus: vdd / 2, minus: 0, anode: 0.5, cathode: 0, collector: vdd, base: 0.7, emitter: 0, substrate: 0 };
      const conn: Record<string, string> = {};
      const inst: Instance[] = [];
      for (const pin of dev.pins) {
        conn[pin.name] = `n${pin.name}`;
        inst.push(src(`S${pin.name}`, `n${pin.name}`, at[pin.role]));
      }
      inst.push({ id: "X1", device: dev.id, conn });
      const r = run(pdk, inst);
      const got = r.op.X1;
      assert.ok(got, `${dev.id} has an operating point`);
      const derived = new Set(["region", "ro", "gain", "ft"]);
      assert.deepEqual(Object.keys(got).filter((k) => !derived.has(k)), Object.keys(dev.op!.values), `${dev.id}`);
      if ((dev.kind === "nmos" || dev.kind === "pmos") && got.gds > 0) {
        within(got.ro, 1 / got.gds, 1e-9, `${dev.id} ro`);
        within(got.gain, got.gm / got.gds, 1e-9, `${dev.id} gain`);
      }
      for (const [k, v] of Object.entries(got)) if (k !== "region") assert.ok(Number.isFinite(v as number), `${dev.id} ${k} is a number`);

      const first = dev.pins[0].name;
      const pinOf = (role: string) => dev.pins.find((x) => x.role === role)?.name;
      // A three-terminal (ESD) diode's well diode shares one of its pins: the diode's own
      // current is the one at the other pin, the smaller of the two.
      const fed = dev.kind === "diode" && pinOf("substrate")
        ? Math.min(Math.abs(r.vec(`i(vs${pinOf("anode")})`)), Math.abs(r.vec(`i(vs${pinOf("cathode")})`)))
        : Math.abs(r.vec(`i(vs${first})`));
      if (dev.kind === "npn" || dev.kind === "pnp") {
        // Collector current against the collector's source; beta is the ratio of the two currents.
        within(got.ic, fed, 0.01, `${dev.id} ic`);
        within(got.beta, got.ic / got.ib, 1e-9, `${dev.id} beta`);
        within(got.vbe, 0.7, 0.01, `${dev.id} vbe`);
        within(got.vce, vdd, 1e-6, `${dev.id} vce`);
        assert.ok(got.gm > 0);
      } else if (dev.kind === "resistor") {
        within(got.i, fed, 1e-6, `${dev.id} current`);
        within(got.v, vdd / 2, 1e-9, `${dev.id} voltage`);
        within(got.p, got.v * got.i, 1e-9, `${dev.id} power`);
        within(got.r, got.v / got.i, 1e-9, `${dev.id} resistance`);
      } else if (dev.kind === "diode") {
        within(got.i, fed, 0.01, `${dev.id} current`);
        assert.ok(got.v > 0.3 && got.v <= 0.5 + 1e-9, `${dev.id} forward voltage ${got.v}`);
        within(got.p, got.v * got.i, 1e-9, `${dev.id} power`);
      } else if (dev.kind === "capacitor") {
        within(got.v, vdd / 2, 1e-9, `${dev.id} voltage`);
      }
    }
  });

  test(`ideal parts and sources: current, voltage and power on ${id}`, () => {
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const r = run(pdk, [
      src("V1", "a", vdd),
      { id: "R1", passive: "r", conn: { p: "a", n: "b" }, value: 1e3 },
      { id: "R2", passive: "r", conn: { p: "b", n: "0" }, value: 3e3 },
      { id: "C1", passive: "c", conn: { p: "b", n: "0" }, value: 1e-12 },
      { id: "L1", passive: "l", conn: { p: "a", n: "c" }, value: 1e-9 },
      { id: "R3", passive: "r", conn: { p: "c", n: "0" }, value: 2e3 },
      { id: "I1", source: "current", conn: { p: "d", n: "0" }, dc: 1e-3 },
      { id: "R4", passive: "r", conn: { p: "d", n: "0" }, value: 500 },
    ]);
    const i12 = vdd / 4e3;
    within(r.op.R1.i, i12, 1e-6, "R1 current");
    within(r.op.R1.v, vdd / 4, 1e-6, "R1 voltage");
    within(r.op.R1.p, (vdd / 4) * i12, 1e-6, "R1 power");
    within(r.op.R2.v, (vdd * 3) / 4, 1e-6, "R2 voltage");
    within(r.op.C1.v, (vdd * 3) / 4, 1e-6, "C1 voltage");
    within(r.op.L1.i, vdd / 2e3, 1e-6, "L1 current");
    assert.ok(Math.abs(r.op.L1.v) < 1e-9, "no voltage across an inductor at DC");
    // The voltage source delivers both branches.
    within(r.op.V1.i, i12 + vdd / 2e3, 1e-6, "V1 current");
    within(r.op.V1.p, vdd * (i12 + vdd / 2e3), 1e-6, "V1 power");
    // The current source pushes 1 mA from its plus pin to its minus pin through itself,
    // pulling net d below ground; it delivers the power the resistor burns.
    within(r.op.I1.i, 1e-3, 1e-9, "I1 current");
    within(r.op.I1.v, -0.5, 1e-6, "I1 voltage");
    within(r.op.I1.p, 0.5e-3, 1e-6, "I1 power");
    within(r.op.R4.p, 0.5e-3, 1e-6, "R4 power");
  });

  // ---------- through the editor's model ----------

  const opOnly: SimSettings = { tran: false, stop: 1e-9, step: 1e-11, op: true };

  function editorRun(cell: Cell, cells: Cell[]) {
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells };
    const env = { pdk, project };
    const plan = planRuns(cell, env, { corner: project.corner, sim: opOnly });
    assert.equal(plan.runs.length, 1);
    const plots: PlotData[] = runNetlist(plan.runs[0].netlist, pdk).plots.map((p) => ({ name: p.name, vars: p.variables, data: p.data.map((d) => Array.from(d)) }));
    const snap = opSnapshot(cell, env, plots);
    assert.ok(snap, "the run holds the device operating points");
    return snap;
  }
  const get = (o: OpValues | undefined, k: string) => {
    const v = o?.values.find(([key]) => key === k)?.[1];
    assert.ok(v !== undefined, `${o?.path} has ${k}`);
    return v;
  };

  test(`the inverter with its input at mid-supply, as the editor reads it, on ${id}`, () => {
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const base = inverterCell(pdk);
    const cell: Cell = { ...base, parts: base.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: vdd / 2 } } : p)) };
    const snap = editorRun(cell, [cell]);
    const [mp, mn] = cell.parts.filter((p) => p.kind === "device").map((p) => snap.devices.get(p.name));
    assert.equal(mp?.kind, "pmos");
    assert.equal(mn?.kind, "nmos");
    // One branch: both transistors and the supply carry the same current.
    within(get(mp, "id"), get(mn, "id"), 0.01, "PMOS and NMOS current");
    within(get(snap.devices.get(`supply_${pdk.defaultSupply}`), "i"), get(mn, "id"), 0.01, "supply current");
    assert.ok(get(mn, "id") > 1e-6, "both conduct at mid-supply");
    within(get(mn, "vgs"), vdd / 2, 0.005, "NMOS vgs");
    within(get(mp, "vgs"), vdd / 2, 0.005, "PMOS source-gate voltage");
    // Output voltage, three ways: the net, the NMOS vds, and the supply minus the PMOS vsd.
    const out = snap.nets.get(netKey("", "out"))!;
    within(get(mn, "vds"), out, 0.005, "NMOS vds is the output voltage");
    within(get(mp, "vds"), vdd - out, 0.005, "PMOS vsd is the rest of the supply");
    for (const m of [mp, mn]) assert.ok(m?.region === "saturation" || m?.region === "triode", `${m?.path} is on: ${m?.region}`);
    // The input source drives a gate: no current.
    assert.ok(Math.abs(get(snap.devices.get("V1"), "i")) < 1e-9);
  });

  test(`devices inside a block are read by their path on ${id}`, () => {
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const nand = nand2Cell(pdk);
    const benchBase = nand2BenchCell(nand);
    // Both inputs high: the pull-down conducts, the pull-ups are off, the output is low.
    const bench: Cell = { ...benchBase, parts: benchBase.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: { supply: "default" } } } : p)) };
    const snap = editorRun(bench, [nand, bench]);
    const block = bench.parts.find((p) => p.kind === "block")!.name;
    const inside = nand.parts.filter((p) => p.kind === "device");
    assert.equal(inside.length, 4);
    for (const part of inside) {
      const o = snap.devices.get(`${block}/${part.name}`);
      assert.ok(o, `${block}/${part.name} has an operating point`);
      const kind = pdk.devices.find((d) => d.id === part.device)!.kind;
      assert.equal(o.kind, kind);
      // Pull-ups have no gate drive; pull-downs are fully on with next to no voltage across them.
      assert.equal(o.region, kind === "pmos" ? "cutoff" : "triode", `${o.path}`);
      within(get(o, "vgs"), kind === "pmos" ? 1e-12 : vdd, kind === "pmos" ? 1e9 : 0.01, `${o.path} vgs`);
    }
    // Nets of the block's own sheet: its ports carry the bench's voltages, its inner net its own.
    assert.ok(snap.nets.get(netKey(block, "y"))! < 0.01);
    within(snap.nets.get(netKey(block, "a"))!, vdd, 1e-6, "block input a");
    const inner = [...snap.nets.keys()].filter((k) => k.startsWith(`${block}\n`)).map((k) => k.split("\n")[1]).filter((n) => !["a", "b", "y", "vdd"].includes(n));
    assert.equal(inner.length, 1, `one net between the two pull-down transistors: ${inner}`);
    assert.ok(snap.nets.get(netKey(block, inner[0]))! < 0.01);
    assert.equal(snap.nets.get(netKey("", "y")), snap.nets.get(netKey(block, "y")));
  });
}
