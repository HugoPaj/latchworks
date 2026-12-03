// fT, gm and fmax on every PDK package, through native ngspice: the operating point's fT from
// the package's total gate capacitance against the fT the S-parameters give, gm/ID tables that
// read the models' gate capacitance (and say when they could not), finger sizing simulated
// back, and the RF characterisation's gm from Y21 against the operating point.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { characterizeGmidNgspice, clampParam, sizeFromGmid, sizeFromGmidNgspice } from "../core/gmid.ts";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { opPlan, readOp } from "../core/oppoint.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { fingerKey, type PdkDevice } from "../core/pdk.ts";
import { buildRfBench, characterizeRfNgspice, rfPointFromPlots, sizeForRfTarget } from "../core/rf-char.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const within = (a: number, b: number, rel: number, what: string) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${what}: ${a} against ${b} (${((a / b - 1) * 100).toFixed(2)} %)`);

/** The operating point of every device of a circuit, by path. */
function opOf(pdk: LoadedPdk, circuit: Circuit): { op: Record<string, Record<string, number>>; vec: (n: string) => number | undefined } {
  const c = { ...circuit, analyses: [{ type: "op" as const }] };
  const plot = runNetlist(buildNetlist(c, pdk), pdk).plots[0];
  const vec = (n: string) => {
    const i = plot.variables.findIndex((v) => v.name === n);
    return i < 0 ? undefined : plot.data[i][0];
  };
  return { op: Object.fromEntries(readOp(opPlan(c, pdk).entries, vec).map((o) => [o.path, Object.fromEntries(o.values)])), vec };
}

/** A transistor with a source on every pin (gate and drain in the device's own polarity). */
function biased(pdk: LoadedPdk, dev: PdkDevice, vgs: number, vds: number, params: Record<string, number> = {}): Circuit {
  const vdd = pdk.supplies[dev.supply].nominal;
  const p = dev.kind === "pmos";
  const at: Record<string, number> = p ? { drain: vdd - vds, gate: vdd - vgs, source: vdd, bulk: vdd } : { drain: vds, gate: vgs, source: 0, bulk: 0 };
  const conn: Record<string, string> = {};
  const instances: Instance[] = [];
  for (const pin of dev.pins) {
    conn[pin.name] = `n${pin.role}`;
    instances.push({ id: `S${pin.role}`, source: "voltage", conn: { p: `n${pin.role}`, n: "0" }, dc: at[pin.role] });
  }
  instances.push({ id: "M1", device: dev.id, conn, params });
  return { format: "latchworks.circuit/0", name: "t", ground: "0", instances, analyses: [{ type: "op" }] };
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const mos = pdk.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos");
  const defaults = [pdk.defaultDevices.nmos, pdk.defaultDevices.pmos].map((x) => pdk.devices.find((d) => d.id === x)!);

  test(`every transistor's operating point has its total gate capacitance and fT on ${id}`, () => {
    for (const dev of mos) {
      const vdd = pdk.supplies[dev.supply].nominal;
      const l = clampParam(dev.params.l, 0);
      const w = clampParam(dev.params.w, 5);
      const { op } = opOf(pdk, biased(pdk, dev, 0.7 * vdd, vdd / 2, { w, l }));
      const m = op.M1;
      assert.ok(m.cgg > 1e-15 && m.cgg < 1e-12, `${dev.id}: Cgg ${m.cgg} F for ${w} µm`);
      assert.ok(m.ft > 0.3e9 && m.ft < 400e9, `${dev.id}: fT ${(m.ft / 1e9).toFixed(2)} GHz`);
      within(m.ft, m.gm / (2 * Math.PI * m.cgg), 1e-9, `${dev.id} fT = gm / 2πCgg`);
      // The multiplier scales gm and Cgg together: fT stays.
      const twice = opOf(pdk, biased(pdk, dev, 0.7 * vdd, vdd / 2, { w, l, ...(dev.params.m ? { m: 2 } : {}) })).op.M1;
      if (dev.params.m) {
        within(twice.cgg, 2 * m.cgg, 0.01, `${dev.id}: Cgg at m = 2`);
        within(twice.ft, m.ft, 0.01, `${dev.id}: fT at m = 2`);
      }
    }
  });

  test(`the operating point's fT agrees with the S-parameters' h21 on ${id}`, () => {
    for (const dev of defaults) {
      const vdd = pdk.supplies[dev.supply].nominal;
      for (const vb of [0.5 * vdd, 0.75 * vdd]) {
        const bench = buildRfBench(pdk, dev.id, vb, { freq: 2.4e9 });
        const op = opOf(pdk, bench.circuit).op.X1;
        const pt = rfPointFromPlots({ freq: 2.4e9 }, vb, (i) => i, runNetlist(bench.netlist, pdk).plots);
        assert.ok(pt, `${dev.id} at ${vb} V: an RF point`);
        // Cgg (intrinsic plus overlap) is what the gate charges: the two fT agree within 3 %.
        within(op.ft, pt.ft, 0.03, `${dev.id} at ${vb.toFixed(2)} V: OP fT against h21 fT`);
        // gm from Re(Y21) is the device's own gm, with no 50 Ω loading in it.
        within(pt.gm, op.gm, 0.002, `${dev.id} at ${vb.toFixed(2)} V: gm from Y21 against the OP`);
      }
    }
  });

  test(`gm/ID tables read the models' gate capacitance, and say when it is estimated, on ${id}`, async () => {
    for (const dev of defaults) {
      const table = await characterizeGmidNgspice(pdk, dev.id);
      assert.equal(table.source, "ngspice");
      assert.equal(table.ftEstimated, false, `${dev.id}: fT from the models`);
      // A table point against the operating point of the same device at the same bias.
      const p = table.points.reduce((a, b) => (Math.abs(b.gmId - 10) < Math.abs(a.gmId - 10) ? b : a));
      const { op } = opOf(pdk, biased(pdk, dev, p.vgs, table.vds, { w: table.wRef, l: table.l }));
      within(p.ft, op.M1.ft, 0.03, `${dev.id}: table fT at gm/ID ${p.gmId.toFixed(1)}`);

      // A package without cgg for the device: the table still builds, flagged, and the sizing says so.
      const bare = structuredClone(pdk) as LoadedPdk;
      const bd = bare.devices.find((d) => d.id === dev.id)!;
      delete bd.op!.values.cgg;
      const est = await characterizeGmidNgspice(bare, dev.id);
      assert.equal(est.ftEstimated, true, `${dev.id}: fT flagged as estimated`);
      const s = sizeFromGmid(est, { gmId: 12, id: 20e-6 }, bare);
      assert.ok(s.ftEstimated && s.warnings.some((w) => /cgg/.test(w)), s.warnings.join("\n"));
    }
  });

  test(`gm/ID sizing splits a wide device into fingers and simulates back on ${id}`, async () => {
    for (const dev of defaults) {
      const fk = fingerKey(dev);
      assert.ok(fk, `${dev.id} has a finger parameter`);
      const vdd = pdk.supplies[dev.supply].nominal;
      const target = dev.kind === "nmos" ? 2e-3 : 1e-3;
      const { sizing: s, table } = await sizeFromGmidNgspice(pdk, dev.id, { gmId: 10, id: target }, { l: 0.5 });
      assert.ok(s.fingers > 1, `${dev.id}: ${s.fingers} fingers for ${s.w} µm`);
      assert.equal(s.params[fk], s.fingers);
      assert.ok(Math.abs(s.w - s.fingers * s.wFinger) < 1e-9, "w is the total of the fingers");
      assert.ok(s.wFinger >= dev.params.w.min! - 1e-9 && s.w <= dev.params.w.max! + 1e-9);
      // The table was re-characterised at the finger width chosen.
      within(table.wRef, s.wFinger, 0.02, `${dev.id}: reference width`);
      const op = opOf(pdk, biased(pdk, dev, s.vgs, table.vds, s.params));
      const drain = Math.abs(op.vec("i(vsdrain)")!);
      within(drain, s.id, 0.05, `${dev.id}: simulated ID with ${s.fingers} × ${s.wFinger} µm${s.m > 1 ? ` × ${s.m}` : ""}`);
      within(op.op.M1.gm / drain, 10, 0.05, `${dev.id}: simulated gm/ID`);
      assert.ok(vdd > 0);
    }
  });

  test(`RF characterisation: gm from Y21, fmax only where the models give it, noise from ngspice, on ${id}`, async () => {
    const nmos = defaults[0];
    const t = await characterizeRfNgspice(pdk, nmos.id, { steps: 5 });
    assert.equal(t.source, "ngspice");
    // ngspice's .sp with noise gives NFmin and Sopt for every bias: nothing is filled in.
    assert.ok(t.points.every((p) => p.noise === "ngspice" && Number.isFinite(p.nfMinDb) && Number.isFinite(p.zOpt.re)), JSON.stringify(t.points));
    assert.ok(!t.notes.some((n) => /NFmin/.test(n)), t.notes.join("\n"));
    // fmax never stands in for fT: either measured (and above fT/2) or null with a note.
    for (const p of t.points) if (p.fmax !== null) assert.ok(p.fmax > 0.5 * p.ft && p.fmax !== p.ft);
    const missing = t.points.filter((p) => p.fmax === null).length;
    assert.equal(missing > 0, t.notes.some((n) => /fmax is not available/.test(n)), t.notes.join("\n"));
    if (missing === t.points.length) assert.throws(() => sizeForRfTarget(t, pdk, nmos.id, { mode: "peak_fmax", current: 1e-3 }), /no fmax/);
    const s = sizeForRfTarget(t, pdk, nmos.id, { mode: "peak_ft", current: 1e-3 });
    assert.equal(s.noise, "ngspice");
    if (s.fmax === null) assert.ok(s.warnings.some((w) => /fmax/.test(w)));
  });
}

/**
 * The short-circuit transconductance measured directly: the bench with ideal sources on the
 * gate (base) and drain (collector), an AC volt on the input, and the output current at f.
 */
function shortCircuitGm(pdk: LoadedPdk, devId: string, vb: number, f: number): number {
  const bench = buildRfBench(pdk, devId, vb, { freq: 2.4e9 });
  const keep = bench.circuit.instances.filter((i) => ["X1", "VS"].includes(i.id));
  const src = (id: string) => bench.circuit.instances.find((i) => i.id === id) as Instance & { dc: number };
  const circuit: Circuit = {
    ...bench.circuit,
    instances: [...keep, { id: "VG", source: "voltage", conn: { p: "g", n: "0" }, dc: src("VG").dc, ac: { mag: 1 } }, { id: "VD", source: "voltage", conn: { p: "d", n: "0" }, dc: src("VD").dc }],
    analyses: [{ type: "ac", scale: "lin", points: 2, start: f, stop: f * 1.001 }],
  };
  const plot = runNetlist(buildNetlist(circuit, pdk), pdk).plots.find((p) => p.name.toLowerCase().startsWith("ac"))!;
  const i = plot.variables.findIndex((v) => v.name === "i(vvd)");
  // The current the drain (collector) draws out of VD's plus pin flows backwards through VD.
  return -plot.data[i][0];
}

test("RF gm from Y21 is the short-circuit transconductance, for MOSFETs and bipolars", () => {
  const cases: [string, string, number][] = [];
  for (const id of ids) {
    const pdk = loadPdk(id);
    cases.push([id, pdk.defaultDevices.nmos, 0.6 * pdk.supplies[pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!.supply].nominal]);
  }
  if (ids.includes("ihp-sg13g2")) cases.push(["ihp-sg13g2", "npn13G2", 0.86]);
  if (ids.includes("sky130")) cases.push(["sky130", "npn_05v5_W1p00L1p00", 0.8]);
  if (ids.includes("gf180mcu")) cases.push(["gf180mcu", "npn_05p00x05p00", 0.75]);
  for (const [pdkId, devId, vb] of cases) {
    const pdk = loadPdk(pdkId);
    const bench = buildRfBench(pdk, devId, vb, { freq: 2.4e9 });
    const plots = runNetlist(bench.netlist, pdk).plots;
    const pt = rfPointFromPlots({ freq: 2.4e9 }, vb, (i) => i, plots)!;
    const f0 = plots.find((p) => p.name.toLowerCase().startsWith("sp"))!.data[0][0];
    // Through 50 Ω ports and bias tees, converted to Y, against ideal sources at the same frequency.
    within(pt.gm, shortCircuitGm(pdk, devId, vb, f0), 0.003, `${pdkId} ${devId}: gm from Y21 against the short-circuit output current`);
    const op = opOf(pdk, bench.circuit).op.X1;
    if (devId.startsWith("npn")) {
      // A bipolar's own gm is the intrinsic one; the emitter and base resistances bring the terminal gm below it.
      assert.ok(op.gm >= pt.gm, `${devId}: intrinsic gm ${op.gm} ≥ terminal ${pt.gm}`);
    } else within(pt.gm, op.gm, 0.002, `${pdkId} ${devId}: gm from Y21 against the OP`);
  }
});

test("a bipolar without self-heating: gm from Y21 is dIc/dVBE at the terminals", { skip: !ids.includes("sky130") && "needs SKY130" }, () => {
  const pdk = loadPdk("sky130");
  const devId = "npn_05v5_W1p00L1p00";
  const vbe = 0.8;
  const dv = 1e-3;
  const ic = (v: number) => Math.abs(opOf(pdk, buildRfBench(pdk, devId, v, { freq: 2.4e9 }).circuit).vec("i(vvd)")!);
  const terminal = (ic(vbe + dv) - ic(vbe - dv)) / (2 * dv);
  const bench = buildRfBench(pdk, devId, vbe, { freq: 2.4e9 });
  const pt = rfPointFromPlots({ freq: 2.4e9 }, vbe, (i) => i, runNetlist(bench.netlist, pdk).plots)!;
  within(pt.gm, terminal, 0.01, `${devId}: gm from Y21 against dIc/dVBE`);
});

test("the IHP HBT's fmax comes from its base resistance, above its fT", { skip: !ids.includes("ihp-sg13g2") && "needs IHP SG13G2" }, async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const t = await characterizeRfNgspice(pdk, "npn13G2", { steps: 6 });
  const top = t.points.reduce((a, b) => (b.ft > a.ft ? b : a));
  assert.ok(top.fmax !== null && top.fmax > top.ft, `fmax ${top.fmax} against fT ${top.ft}`);
  assert.ok(top.ft > 150e9 && top.ft < 450e9, `peak fT ${(top.ft / 1e9).toFixed(0)} GHz`);
  assert.ok(t.points.every((p) => p.noise === "ngspice"));
  const s = sizeForRfTarget(t, pdk, "npn13G2", { mode: "peak_fmax", current: 5e-3 });
  assert.ok(s.fmax !== null && s.fmax > 0 && !s.warnings.some((w) => /analytical|fmax/.test(w)), s.warnings.join("\n"));
});
