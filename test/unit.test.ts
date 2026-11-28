import assert from "node:assert/strict";
import { test } from "node:test";
import { evalExpr, fmt } from "../core/expr.ts";
import { crossings, delays, lowIntervals, stats, valueAt } from "../core/measure.ts";
import { buildInit, buildNetlist, type Circuit } from "../core/netlist.ts";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import { parseRaw, trace } from "../core/rawfile.ts";

test("expressions", () => {
  assert.equal(evalExpr("int((nf+1)/2) * w/nf * 0.29", { nf: 3, w: 3 }), 2 * 0.29);
  assert.equal(evalExpr("-max(1, 2e0) + .5", {}), -1.5);
  assert.throws(() => evalExpr("process.exit()", {}));
  assert.throws(() => evalExpr("w +", { w: 1 }));
  assert.equal(fmt(0.1 + 0.2), "0.3");
});

const inverter: Circuit = {
  format: "latchworks.circuit/0",
  name: "inv",
  ground: "gnd",
  instances: [
    { id: "MP", device: "pmos", conn: { d: "y", g: "a", s: "vdd", b: "vdd" } },
    { id: "MN", device: "nmos", conn: { d: "y", g: "a", s: "gnd", b: "gnd" }, params: { w: 0.5 } },
    { id: "DD", source: "voltage", conn: { p: "vdd", n: "gnd" }, dc: { supply: "default" } },
  ],
  analyses: [{ type: "op" }],
};

test("the same circuit netlists differently per PDK package", () => {
  const sky = buildNetlist(inverter, loadPdk("sky130"));
  assert.match(sky, /^XMN y a 0 0 sky130_fd_pr__nfet_01v8 L=0\.15 W=0\.5 nf=1 ad=0\.145 /m);
  assert.match(sky, /^\.include "\{models\}\/.*nfet_01v8__tt\.pm3\.spice"$/m);
  assert.match(buildNetlist(inverter, loadPdk("sky130"), { modelsDir: "/m" }), /^\.include "\/m\/sky130A/m);
  assert.match(sky, /^VDD vdd 0 dc 1\.8$/m);
  const gf = buildNetlist(inverter, loadPdk("gf180mcu"), { corner: "ss" });
  assert.match(gf, /^XMN y a 0 0 nfet_03v3 L=0\.28u W=0\.5u nf=1 ad=0\.09p /m);
  assert.match(gf, /^\.lib ".*sm141064\.spice" ss$/m);
  assert.match(gf, /^VDD vdd 0 dc 3\.3$/m);
  const ihp = loadPdk("ihp-sg13g2");
  assert.match(buildNetlist(inverter, ihp), /^XMN y a 0 0 sg13_lv_nmos w=0\.5u l=0\.13u ng=1 m=1$/m);
  assert.match(buildInit(ihp, ["C:\\data\\psp103.osdi"]), /^osdi '.*psp103\.osdi'$/m);
});

test("parameter limits and missing pins are reported in plain language", () => {
  const sky = loadPdk("sky130");
  const tooSmall = structuredClone(inverter);
  (tooSmall.instances[1] as { params: Record<string, number> }).params = { w: 0.1 };
  assert.throws(() => buildNetlist(tooSmall, sky), /MN: Width 0\.1 um is below the minimum 0\.42 um/);
  const floating = structuredClone(inverter);
  delete (floating.instances[0] as { conn: Record<string, string> }).conn.b;
  assert.throws(() => buildNetlist(floating, sky), /MP: pin "b" of PMOS 1\.8 V is not connected/);
  assert.throws(() => buildNetlist(inverter, sky, { corner: "nope" }), /no corner "nope"/);
});

test("raw file parser and measurements", () => {
  const header = "Title: t\nDate: d\nPlotname: Transient Analysis\nFlags: real\nNo. Variables: 2\nNo. Points: 3\nVariables:\n\t0\ttime\ttime\n\t1\tv(y)\tvoltage\nBinary:\n";
  const body = Buffer.alloc(48);
  [0, 1, 1, 0, 2, 1].forEach((v, i) => body.writeDoubleLE(v, i * 8));
  const [plot] = parseRaw(Buffer.concat([Buffer.from(header), body]));
  const t = trace(plot, "time");
  const y = trace(plot, "y");
  assert.deepEqual([...y], [1, 0, 1]);
  assert.equal(valueAt(t, y, 0.25), 0.75);
  assert.deepEqual(crossings(t, y, 0.5).map((c) => [c.time, c.direction]), [[0.5, "fall"], [1.5, "rise"]]);
  assert.deepEqual(lowIntervals(t, y, 0.5), [[0.5, 1.5]]);
});

test("measurements are exact for known waveforms", () => {
  const close = (a: number | null, b: number, tol = 1e-12) => assert.ok(a !== null && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} != ${b}`);
  // Trapezoid 0..1 V: 1 ns rise, 3 ns high, 2 ns fall, 4 ns low; period 10 ns; unevenly sampled.
  const t: number[] = [];
  const v: number[] = [];
  for (let k = 0; k < 4; k++) {
    const o = k * 10e-9;
    t.push(o, o + 1e-9, o + 2.3e-9, o + 4e-9, o + 6e-9, o + 7.1e-9);
    v.push(0, 1, 1, 1, 0, 0);
  }
  t.push(40e-9);
  v.push(0);
  const s = stats(t, v)!;
  close(s.min, 0);
  close(s.max, 1);
  close(s.mean, 0.45); // (0.5 + 3 + 1) / 10
  close(s.rms, Math.sqrt((1 / 3 + 3 + 2 / 3) / 10));
  close(s.period, 10e-9);
  close(s.rise, 0.8e-9);
  close(s.fall, 1.6e-9);
  close(s.duty, 0.45); // 50 % crossings at 0.5 ns and 5 ns
  // A window that does not fall on time points is interpolated at both ends.
  const w = stats(t, v, 0.25e-9, 0.75e-9)!;
  close(w.min, 0.25);
  close(w.max, 0.75);
  close(w.mean, 0.5);
  assert.equal(w.period, null);
  // Inverted copy delayed by 0.2 ns.
  const t2 = [0, 1e-9, 1.2e-9, 2.2e-9, 5e-9, 5.2e-9, 6.2e-9, 10e-9];
  const a = [0, 1, 1, 1, 1, 1, 0, 0].map((_, i) => valueAt([0, 1e-9, 5.2e-9, 6.2e-9, 10e-9], [0, 1, 1, 0, 0], t2[i]));
  const b = t2.map((x) => 1 - valueAt([0, 1e-9, 5.2e-9, 6.2e-9, 10e-9], [0, 1, 1, 0, 0], x - 0.2e-9));
  const d = delays(t2, a, b);
  assert.deepEqual(d.map((x) => [x.from, x.to]), [["rise", "fall"], ["fall", "rise"]]);
  close(d[0].time, 0.2e-9, 1e-9);
  close(d[1].time, 0.2e-9, 1e-9);
});

// ---------- sources, ideal parts, model sets, the full device lists ----------

const bench = (instances: Circuit["instances"]): Circuit => ({ format: "latchworks.circuit/0", name: "b", ground: "0", instances, analyses: [{ type: "op" }] });

test("current, sine and piecewise-linear sources netlist as SPICE writes them", () => {
  const sky = loadPdk("sky130");
  const n = buildNetlist(
    bench([
      { id: "1", source: "voltage", conn: { p: "a", n: "0" }, sine: { offset: { supply: "default" }, amplitude: 0.2, freq: 1e6 } },
      { id: "2", source: "voltage", conn: { p: "b", n: "0" }, sine: { offset: 0.9, amplitude: 0.5, freq: 2e6, delay: 1e-9, damping: 1e3, phase: 90 }, ac: { mag: 1 } },
      { id: "3", source: "voltage", conn: { p: "c", n: "0" }, pwl: [[0, 0], [1e-9, 1.8], [5e-9, 0.4]] },
      { id: "4", source: "current", conn: { p: "vdd", n: "d" }, dc: 10e-6 },
      { id: "5", source: "current", conn: { p: "vdd", n: "e" }, pulse: { v1: 0, v2: 1e-6, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 }, ac: { mag: 0.5, phase: 45 } },
      { id: "6", source: "voltage", conn: { p: "f", n: "0" }, dc: 0.9, ac: { mag: 1, phase: 180 } },
      { id: "7", source: "voltage", conn: { p: "g", n: "0" }, dc: 0.9, ac: { mag: 0 } },
    ]),
    sky,
  );
  assert.match(n, /^V1 a 0 sin\(1\.8 0\.2 1000000 0 0 0\)$/m);
  assert.match(n, /^V2 b 0 ac 1 0 sin\(0\.9 0\.5 2000000 1e-9 1000 90\)$/m);
  assert.match(n, /^V3 c 0 pwl\(0 0 1e-9 1\.8 5e-9 0\.4\)$/m);
  assert.match(n, /^I4 vdd d dc 0\.00001$/m);
  assert.match(n, /^I5 vdd e ac 0\.5 45 pulse\(0 0\.000001 0 1e-10 1e-10 5e-9 1e-8\)$/m);
  assert.match(n, /^V6 f 0 dc 0\.9 ac 1 180$/m);
  // A magnitude of zero means "not an AC input": nothing is added.
  assert.match(n, /^V7 g 0 dc 0\.9$/m);

  const bad = (inst: Circuit["instances"][number]) => () => buildNetlist(bench([inst]), sky);
  assert.throws(bad({ id: "S", source: "voltage", conn: { p: "a", n: "0" }, sine: { offset: 0, amplitude: 1, freq: 0 } }), /S: the sine frequency must be above zero/);
  assert.throws(bad({ id: "P", source: "voltage", conn: { p: "a", n: "0" }, pwl: [] }), /P: the piecewise-linear source has no points/);
  assert.throws(bad({ id: "P", source: "voltage", conn: { p: "a", n: "0" }, pwl: [[0, 0], [2e-9, 1], [1e-9, 0]] }), /P: point 3 of the piecewise-linear source must be later than point 2/);
});

test("ideal resistors, capacitors and inductors netlist with their values", () => {
  const sky = loadPdk("sky130");
  const n = buildNetlist(
    bench([
      { id: "R1", passive: "r", conn: { p: "a", n: "b" }, value: 10e3 },
      { id: "C1", passive: "c", conn: { p: "b", n: "0" }, value: 2e-12 },
      { id: "L1", passive: "l", conn: { p: "b", n: "c" }, value: 1e-9 },
    ]),
    sky,
  );
  assert.match(n, /^RR1 a b 10000$/m);
  assert.match(n, /^CC1 b 0 2e-12$/m);
  assert.match(n, /^LL1 b c 1e-9$/m);
  assert.throws(() => buildNetlist(bench([{ id: "R1", passive: "r", conn: { p: "a", n: "b" }, value: 0 }]), sky), /R1: the resistance must be above zero/);
  // Ideal parts stay inside a block; they are part of the design, unlike test sources.
  const inBlock = buildNetlist({ ...bench([{ id: "X1", block: "rc", nets: ["a", "b"] }]), subcircuits: [{ name: "rc", ports: ["i", "o"], instances: [{ id: "R1", passive: "r", conn: { p: "i", n: "o" }, value: 50 }] }] }, sky);
  assert.match(inBlock, /^\.subckt rc i o\nRR1 i o 50\n\.ends/m);
});

test("only the model files of the devices in a circuit are read", () => {
  const sky = loadPdk("sky130");
  const plain = buildNetlist(inverter, sky);
  assert.doesNotMatch(plain, /nonfet|nfet_g5v0d10v5|res_high_po/, "an inverter loads the two 1.8 V transistor families only");
  const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

  const withRes = buildNetlist(bench([{ id: "R1", device: "res_high_po", conn: { p: "a", n: "0", b: "0" } }, { id: "D1", device: "diode_pw2nd_05v5", conn: { a: "0", k: "a" } }]), sky);
  assert.match(withRes, /^XR1 a 0 0 sky130_fd_pr__res_high_po w=0\.35 l=3\.5 mult=1 m=1$/m);
  assert.match(withRes, /^DD1 0 a sky130_fd_pr__diode_pw2nd_05v5 area=1 pj=4 m=1$/m);
  assert.equal(count(withRes, /corners\/tt\/nonfet\.spice/g), 1, "a set two devices share is read once");
  assert.ok(withRes.indexOf("pfet_01v8__tt") < withRes.indexOf("nonfet.spice"), "a set's requirements come first");

  // The 11 V diode needs the 5 V transistor parameters and the common non-transistor set.
  const hv = buildNetlist(bench([{ id: "D1", device: "diode_pw2nd_11v0", conn: { a: "0", k: "a" } }]), sky, { corner: "ss" });
  for (const need of [/nonfet\.spice/, /nfet_g5v0d10v5__ss/, /pfet_g5v0d10v5__ss/, /diode_pw2nd_11v0\.model/]) assert.match(hv, need);
  assert.ok(hv.indexOf("nfet_g5v0d10v5__ss") < hv.indexOf("diode_pw2nd_11v0.model"));

  const gf = buildNetlist(bench([{ id: "R1", device: "ppolyf_u", conn: { p: "a", n: "0", b: "0" } }]), loadPdk("gf180mcu"), { corner: "ff" });
  assert.match(gf, /^\.lib ".*sm141064\.spice" res_ff$/m);
  assert.match(gf, /^XR1 a 0 0 ppolyf_u r_width=1u r_length=10u m=1$/m);
  const ihp = buildNetlist(bench([{ id: "Q1", device: "npn13G2", conn: { c: "a", b: "b", e: "0", s: "0" }, params: { nx: 2 } }]), loadPdk("ihp-sg13g2"));
  assert.match(ihp, /^\.lib ".*cornerHBT\.lib" hbt_typ$/m);
  assert.match(ihp, /^XQ1 a b 0 0 npn13G2 Nx=2 m=1$/m);
});

test("a size the models do not cover is refused with the sizes that exist", () => {
  const sky = loadPdk("sky130");
  const res = (w: number) => bench([{ id: "R1", device: "res_xhigh_po", conn: { p: "a", n: "0", b: "0" }, params: { w } }]);
  assert.match(buildNetlist(res(1.41), sky), /sky130_fd_pr__res_xhigh_po w=1\.41 /);
  assert.throws(() => buildNetlist(res(1), sky), /R1: Width 1 um is not available for .*; choose one of 0\.35, 0\.69, 1\.41, 2\.85, 5\.73 um/);
});

test("every device of every PDK package is complete and netlists with its defaults", () => {
  const kinds = { nmos: ["drain", "gate", "source", "bulk"], pmos: ["drain", "gate", "source", "bulk"], resistor: ["plus", "minus"], capacitor: ["plus", "minus"], diode: ["anode", "cathode"], npn: ["collector", "base", "emitter"], pnp: ["collector", "base", "emitter"] };
  const seen: Record<string, Set<string>> = {};
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    seen[id] = new Set(pdk.devices.map((d) => d.kind));
    for (const dev of pdk.devices) {
      const where = `${id}/${dev.id}`;
      assert.ok(dev.label && dev.description, `${where} has a label and a description`);
      assert.ok(pdk.supplies[dev.supply], `${where} names a supply`);
      const roles = dev.pins.map((p) => p.role);
      for (const role of kinds[dev.kind]) assert.ok(roles.includes(role as (typeof roles)[number]), `${where} has a ${role} pin`);
      assert.equal(new Set(dev.pins.map((p) => p.name)).size, dev.pins.length, `${where} pin names are unique`);
      assert.ok(Math.max(dev.ratings.vgsMax ?? 0, dev.ratings.vdsMax ?? 0, dev.ratings.vMax ?? 0) > 0, `${where} has a voltage rating`);
      for (const [k, def] of Object.entries(dev.params)) {
        if (def.choices) assert.ok(def.choices.includes(def.default), `${where}.${k} default is one of its choices`);
        else assert.ok((def.min === undefined || def.default >= def.min) && (def.max === undefined || def.default <= def.max), `${where}.${k} default is inside its limits`);
      }
      for (const corner of Object.keys(pdk.simulator.ngspice.corners)) {
        const n = buildNetlist(bench([{ id: "U1", device: dev.id, conn: Object.fromEntries(dev.pins.map((p) => [p.name, `n_${p.name}`])) }]), pdk, { corner });
        assert.match(n, /^[XRDQM]U1 /m, `${where} writes one instance line`);
      }
      const map = pdk.xschem?.devices[dev.id];
      if (map?.pins) assert.deepEqual(Object.keys(map.pins).filter((p) => !dev.pins.some((x) => x.name === p)), [], `${where}: xschem pins are pins of the device`);
    }
  }
  for (const id of Object.keys(seen)) for (const kind of ["nmos", "pmos", "resistor", "capacitor", "diode", "npn", "pnp"]) assert.ok(seen[id].has(kind), `${id} offers a ${kind}`);
});
