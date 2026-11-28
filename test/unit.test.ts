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
