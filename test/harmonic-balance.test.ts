// Harmonic balance without a real Xyce: the netlist the planner writes, how it is adapted
// for Xyce, reading Xyce's frequency-domain table (hand-written here, in the format Xyce
// documents), the figures read from it, and the run path through a stand-in Xyce program
// that writes that table. None of this proves a real Xyce accepts the netlist.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dbv, hbAmplitude, hbConversionGain, hbStems, hbThd, HB_PLOT_NAME, parseXyceHbFd } from "../core/harmonic-balance.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { adaptForXyce, SIMULATORS, XYCE_HB_FD_FILE } from "../core/simulators.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { simProblems } from "../app/src/model/analyses.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { plotKind, resultSets } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import { contextOf, measureAll } from "../app/src/model/specs.ts";
import type { Cell, Measurement, Project, SimSettings } from "../app/src/model/types.ts";

const close = (a: number | null | undefined, b: number, tol = 1e-9) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) <= tol, `${a} is not ${b}`);

const sky = loadPdk("sky130");
const hbSim = (over: Partial<NonNullable<SimSettings["hb"]>> = {}, engine?: SimSettings["engine"]): SimSettings => ({
  tran: false,
  stop: 1e-6,
  step: 1e-9,
  op: false,
  hb: { on: true, f1: 1e6, harmonics: 5, ...over },
  ...(engine ? { engine } : {}),
});
function setup(sim: SimSettings) {
  const base = inverterCell(sky);
  const cell: Cell = { ...base, sim };
  const project: Project = { format: "latchworks.project/0", name: "hb", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [cell] };
  return { cell, env: { pdk: sky, project } };
}

// x(t) = 0.5 + 1.0 cos(wt) + 0.1 cos(2wt) + 0.05 sin(3wt) at OUT; IN is 0.2 cos(wt).
// Two-sided coefficients: X0 = 0.5, X±1 = 0.5, X±2 = 0.05, X±3 = ∓0.025j.
const TWO_SIDED = `Index   FREQ          Re(V(OUT))    Im(V(OUT))    Re(V(IN))     Im(V(IN))
0  -3.000000e+06  0.000000e+00  2.500000e-02  0.000000e+00  0.000000e+00
1  -2.000000e+06  5.000000e-02  0.000000e+00  0.000000e+00  0.000000e+00
2  -1.000000e+06  5.000000e-01  0.000000e+00  1.000000e-01  0.000000e+00
3   0.000000e+00  5.000000e-01  0.000000e+00  0.000000e+00  0.000000e+00
4   1.000000e+06  5.000000e-01  0.000000e+00  1.000000e-01  0.000000e+00
5   2.000000e+06  5.000000e-02  0.000000e+00  0.000000e+00  0.000000e+00
6   3.000000e+06  0.000000e+00 -2.500000e-02  0.000000e+00  0.000000e+00
End of Xyce(TM) Simulation
`;
// The same, positive half only.
const ONE_SIDED = TWO_SIDED.split("\n").filter((l) => !/^\d+\s+-/.test(l)).join("\n");

test("the planner writes harmonic balance in Xyce syntax, and only for an engine that has it", () => {
  const { cell, env } = setup(hbSim());
  assert.throws(() => planRuns(cell, env, { corner: "tt" }), /bundled ngspice has no harmonic balance.*Choose Xyce/);
  assert.ok(simProblems(cell, sky).some((p) => p.tab === "hb" && /Choose Xyce under Advanced → Engine/.test(p.message)));
  const one = planRuns(cell, env, { corner: "tt", engine: "xyce" }).runs[0].netlist;
  assert.match(one, /^\.hb 1000000$/m);
  assert.match(one, /^\.options hbint numfreq=5 tahb=0$/m);
  assert.doesNotMatch(one, /^\.tran/m);
  const two = planRuns({ ...cell, sim: hbSim({ f2: 1.1e6 }, "xyce") }, env, { corner: "tt" }).runs[0].netlist;
  assert.match(two, /^\.hb 1000000 1100000$/m);
  assert.match(two, /^\.options hbint numfreq=\{5,5\} tahb=0$/m);
  // Settings mistakes, each with what to do.
  const msgs = (sim: SimSettings) => simProblems({ ...cell, sim }, sky).map((p) => p.message).join("\n");
  assert.match(msgs({ ...hbSim({}, "xyce"), tran: true }), /runs on its own: turn off Transient/);
  assert.match(msgs(hbSim({ f2: 1e6 }, "xyce")), /two tones are the same frequency/);
  assert.match(msgs(hbSim({ harmonics: 0 }, "xyce")), /whole number from 1 to 64/);
  assert.match(msgs(hbSim({}, "vacask")), /vacask has no harmonic balance/);
  assert.equal(simProblems({ ...cell, sim: hbSim({}, "xyce") }, sky).length, 0);
});

test("Xyce adaptation keeps the harmonic balance lines and prints the spectrum", () => {
  const { cell, env } = setup(hbSim({}, "xyce"));
  const a = adaptForXyce(planRuns(cell, env, { corner: "tt" }).runs[0].netlist);
  assert.equal(a.netlist.match(/^\.hb /gm)?.length, 1);
  assert.match(a.netlist, /^\.options hbint numfreq=5 tahb=0$/m, "the hbint options are Xyce's own and pass unchanged");
  assert.match(a.netlist, /^\.print hb v\(\*\)$/m);
  assert.ok(!a.warnings.some((w) => /numfreq|hbint/.test(w)), a.warnings.join("\n"));
  assert.ok(SIMULATORS.ngspice.adaptNetlist(a.netlist).warnings.some((w) => /no harmonic balance/.test(w)));
});

test("Xyce's frequency-domain table becomes one-sided peak phasors, folded or not", () => {
  for (const text of [TWO_SIDED, ONE_SIDED]) {
    const p = parseXyceHbFd(text);
    assert.equal(p.name, HB_PLOT_NAME);
    assert.deepEqual(p.variables.map((v) => v.name), ["frequency", "v(out)", "v(in)"]);
    assert.deepEqual(Array.from(p.data[0]), [0, 1e6, 2e6, 3e6]);
    const out = { freq: p.data[0], re: p.data[1], im: p.imag![1] };
    const inp = { freq: p.data[0], re: p.data[2], im: p.imag![2] };
    close(hbAmplitude(out, 0), 0.5);
    close(hbAmplitude(out, 1e6), 1.0);
    close(hbAmplitude(out, 2e6), 0.1);
    close(hbAmplitude(out, 3e6), 0.05);
    close(p.imag![1][3], -0.05, 1e-12); // 0.05 sin(3wt) = Re(-0.05j e^{j3wt})
    assert.equal(hbAmplitude(out, 4e6), null);
    const thd = hbThd(out, 1e6)!;
    close(thd.ratio, Math.sqrt(0.1 ** 2 + 0.05 ** 2));
    assert.equal(thd.harmonics, 2);
    close(hbConversionGain(out, 1e6, inp, 1e6), dbv(1) - dbv(0.2));
  }
  assert.throws(() => parseXyceHbFd("nothing here"), /no header line/);
  assert.throws(() => parseXyceHbFd("Index FREQ V(OUT)\n0 0 1\n"), /no Re\(...\)\/Im\(...\) columns/);
  assert.throws(() => parseXyceHbFd("Index FREQ Re(V(A)) Im(V(A))\nEnd of Xyce(TM) Simulation\n"), /no values/);
  const st = hbStems([1, 2], [-3, -6], -20);
  assert.deepEqual(Array.from(st.x), [1, 1, 1, 2, 2, 2]);
  assert.deepEqual(Array.from(st.y), [-20, -3, -20, -20, -6, -20]);
});

test("the result viewer and saved measurements read fundamental, THD and conversion gain", () => {
  const p = parseXyceHbFd(TWO_SIDED);
  const plot: PlotData = { name: p.name, vars: p.variables, points: p.points, data: p.data, imag: p.imag };
  assert.equal(plotKind(plot), "hb");
  const sim = hbSim({ f2: 2e6 }, "xyce");
  const sets = resultSets([plot], null, sim);
  assert.equal(sets[0].kind, "hb");
  assert.deepEqual(sets[0].tones, [1e6, 2e6]);
  const ms: Measurement[] = [
    { id: "a", name: "fund", analysis: "hb", kind: "hb_fund", signal: "out" },
    { id: "b", name: "thd", analysis: "hb", kind: "hb_thd", signal: "out" },
    { id: "c", name: "conv", analysis: "hb", kind: "hb_conv", signal: "out", reference: "in" },
    { id: "d", name: "conv3", analysis: "hb", kind: "hb_conv", signal: "out", reference: "in", at: 3e6 },
    { id: "e", name: "missing", analysis: "hb", kind: "hb_conv", signal: "out", reference: "in", at: 5e6 },
  ];
  const got = measureAll(ms, contextOf([plot], sim, {}));
  close(got.a.value, 1.0);
  close(got.b.value, 100 * Math.sqrt(0.0125));
  // |f2 − f1| = 1 MHz at OUT (1 V) over 0.2 V at IN.
  close(got.c.value, 20 * Math.log10(5), 1e-9);
  close(got.d.value, 20 * Math.log10(0.05 / 0.2), 1e-9);
  assert.equal(got.e.value, null);
  assert.match(got.e.why!, /no tone at 5 MHz/);
});

test("the Xyce run path reads the harmonic balance table (stand-in Xyce program)", { skip: process.platform === "win32" && "needs a shell script" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-fake-xyce-"));
  const fake = join(dir, "Xyce");
  // Writes the hand-written table where Xyce writes it, and no raw file.
  writeFileSync(join(dir, "fd.prn"), TWO_SIDED);
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "Xyce stand-in"; exit 0; fi\ngrep -q '^\\.print hb' circuit.cir || exit 3\ncp "${join(dir, "fd.prn")}" ${XYCE_HB_FD_FILE}\n`);
  chmodSync(fake, 0o755);
  const before = process.env.LATCHWORKS_XYCE;
  process.env.LATCHWORKS_XYCE = fake;
  try {
    const { cell, env } = setup(hbSim({}, "xyce"));
    const netlist = planRuns(cell, env, { corner: "tt" }).runs[0].netlist;
    const out = await SIMULATORS.xyce.run(netlist, sky);
    assert.ok(out.ok, out.ok ? "" : `${out.message}\n${out.log}`);
    if (out.ok) {
      assert.equal(out.plots.length, 1);
      assert.equal(out.plots[0].name, HB_PLOT_NAME);
      assert.equal(out.plots[0].points, 4);
    }
    // A Xyce that writes no table says what to check.
    writeFileSync(fake, `#!/bin/sh\nexit 0\n`);
    const none = await SIMULATORS.xyce.run(netlist, sky);
    assert.ok(!none.ok && /wrote no circuit\.cir\.HB\.FD\.prn.*harmonic balance/.test(none.message), none.ok ? "" : none.message);
  } finally {
    if (before === undefined) delete process.env.LATCHWORKS_XYCE;
    else process.env.LATCHWORKS_XYCE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frequency fields read back what they show: 1 MHz stays 1 MHz", async () => {
  const { eng, parseEng } = await import("../app/src/ui/format.ts");
  for (const v of [1e6, 2.5e6, 1e-3, 40e9, 1e5]) assert.equal(parseEng(eng(v, "Hz", 6)), v);
  assert.equal(parseEng("1 MHz"), 1e6);
  assert.equal(parseEng("1 mHz"), 1e-3);
  assert.equal(parseEng("1M"), 1e-3, "a bare M stays milli, as in SPICE");
  assert.equal(parseEng("1meg"), 1e6);
});
