// Harmonic balance without a real Xyce: the netlist the planner writes (checked against Xyce's
// parser, src/AnalysisPKG/N_ANP_HB.C), how it is adapted for Xyce, reading Xyce's tables (the
// gold-standard outputs of Xyce's own regression suite in test/fixtures/xyce, and hand-written
// ones), the figures read from them, and the run path through a stand-in Xyce program. A real
// Xyce runs the decks in test/xyce-hb-engine.test.ts (.github/workflows/xyce-verify.yml).

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dbm, dbv, hbAmplitude, hbConversionGain, hbIip3, hbImd3, hbOip3, hbStems, hbThd, HB_PLOT_NAME, HB_TD_PLOT_NAME, parseXyceHbFd, parseXyceHbTd } from "../core/harmonic-balance.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { adaptForVacask, adaptForXyce, engineProblem, parseXyceNoisePrn, SIMULATORS, xyceCommandArgs, xyceIgnoredParameters, XYCE_HB_FD_FILE, XYCE_HB_TD_FILE, XYCE_NOISE_FILE, XYCE_SP_FILE, type Plot } from "../core/simulators.ts";
import { normalizeXyceRawPlots, xyceAnalysisNetlists, xyceAnalysisOf } from "../core/simulator-xyce.ts";
import { decodeResult, type PlotData } from "../app/src/bridge.ts";
import { encodeFrame } from "../core/wire.ts";
import { simProblems } from "../core/model/analyses.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { plotKind, resultSets } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import { contextOf, measureAll } from "../app/src/model/specs.ts";
import type { Cell, Measurement, Project, SimSettings } from "../core/model/types.ts";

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
  assert.match(one, /^\.options hbint numfreq=5$/m, "Xyce's default TAHB=1: a transient gives the first guess");
  assert.doesNotMatch(one, /^\.tran/m);
  const two = planRuns({ ...cell, sim: hbSim({ f2: 1.1e6 }, "xyce") }, env, { corner: "tt" }).runs[0].netlist;
  assert.match(two, /^\.hb 1000000 1100000$/m);
  assert.match(two, /^\.options hbint numfreq=5,5$/m, "NUMFREQ per tone, comma-separated as in Xyce's gilbert_cell_hbtbox.cir");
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
  assert.match(a.netlist, /^\.options hbint numfreq=5$/m, "the hbint options are Xyce's own and pass unchanged");
  assert.match(a.netlist, /^\.print hb v\(\*\)$/m);
  assert.ok(!a.warnings.some((w) => /numfreq|hbint/.test(w)), a.warnings.join("\n"));
  assert.ok(SIMULATORS.ngspice.adaptNetlist(a.netlist).warnings.some((w) => /no harmonic balance/.test(w)));
});

test("Xyce's real .HB.FD.prn and .HB.TD.prn (its regression gold files) read as peak phasors and waveforms", () => {
  const fd = parseXyceHbFd(readFileSync(new URL("./fixtures/xyce/gilbert_cell_hb.cir.HB.FD.prn", import.meta.url), "utf8"));
  assert.deepEqual(fd.variables.map((v) => v.name), ["frequency", "v(6,2)", "v(15,10)", "v(5,3)"]);
  assert.equal(fd.points, 21, "DC and 20 harmonics of NUMFREQ=20");
  close(fd.data[0][1], 1e4);
  // V5 15 10 sin(0 .05V 1e4): a 50 mV peak tone at 10 kHz; the 50 mV DC of VLO on v(6,2).
  const v1510 = { freq: fd.data[0], re: fd.data[2], im: fd.imag![2] };
  close(hbAmplitude(v1510, 1e4), 0.05, 1e-9);
  close(hbAmplitude({ freq: fd.data[0], re: fd.data[1], im: fd.imag![1] }, 0), 0.05, 1e-12);
  const td = parseXyceHbTd(readFileSync(new URL("./fixtures/xyce/lcosc.cir.HB.TD.prn", import.meta.url), "utf8"));
  assert.equal(td.name, HB_TD_PLOT_NAME);
  assert.deepEqual(td.variables.map((v) => v.name), ["time", "v(1)", "i(l1)"]);
  assert.equal(td.variables[2].type, "current");
  assert.ok(td.points >= 20);
  // The oscillator deck those come from: the HBINT options Latchworks writes for one.
  const deck = readFileSync(new URL("./fixtures/xyce/lcosc.cir", import.meta.url), "utf8");
  assert.match(deck, /^\.options hbint numfreq= 10 hbosc=1 refnode= "V\(1\)"$/m);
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
  const { eng, parseEng } = await import("../core/format.ts");
  for (const v of [1e6, 2.5e6, 1e-3, 40e9, 1e5]) assert.equal(parseEng(eng(v, "Hz", 6)), v);
  assert.equal(parseEng("1 MHz"), 1e6);
  assert.equal(parseEng("1 mHz"), 1e-3);
  assert.equal(parseEng("1M"), 1e-3, "a bare M stays milli, as in SPICE");
  assert.equal(parseEng("1meg"), 1e6);
});

test("the desktop backend's Xyce result: the harmonic balance table rides in the message and becomes a plot", () => {
  const frame = encodeFrame({ ok: true, log: "Xyce done", seconds: 0.1, plots: [], result: null, columns: [], files: { [XYCE_HB_FD_FILE]: TWO_SIDED } });
  const buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
  const out = decodeResult(buf);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.plots.length, 1);
  assert.equal(plotKind(out.plots[0]), "hb");
  assert.deepEqual(out.plots[0].vars.map((v) => v.name), ["frequency", "v(out)", "v(in)"]);
  const bad = encodeFrame({ ok: true, log: "", seconds: 0, plots: [], result: null, columns: [], files: { [XYCE_HB_FD_FILE]: "nothing here" } });
  const no = decodeResult(bad.buffer.slice(bad.byteOffset, bad.byteOffset + bad.byteLength) as ArrayBuffer);
  assert.equal(no.ok, false);
  if (!no.ok) assert.match(no.message, /could not read.*no header line/);
});

test("hbThd skips missing even harmonics in differential circuits and hbImd3/OIP3/IIP3 work", () => {
  // Differential circuit: only fundamental (1 MHz) and odd harmonics (3 MHz, 5 MHz).
  const diffSig = {
    freq: [0, 1e6, 3e6, 5e6],
    re: [0, 1.0, 0.03, 0.04],
    im: [0, 0, 0, 0],
  };
  const thd = hbThd(diffSig, 1e6)!;
  assert.equal(thd.harmonics, 2, "must not break at missing 2nd harmonic");
  close(thd.ratio, 0.05);

  // Two-tone IMD3 / OIP3 / IIP3: tones at 10 MHz and 11 MHz, IM3 at 9 MHz and 12 MHz.
  // Input = 0.1 V peak each, Output = 1.0 V peak each (20 dB gain), IM3 = 1e-3 V (-60 dBc).
  const inp = { freq: [10e6, 11e6], re: [0.1, 0.1], im: [0, 0] };
  const out = { freq: [9e6, 10e6, 11e6, 12e6], re: [5e-4, 1.0, 1.0, 1e-3], im: [0, 0, 0, 0] };
  const imd = hbImd3(out, 10e6, 11e6)!;
  assert.equal(imd.fLow, 9e6);
  assert.equal(imd.fHigh, 12e6);
  close(imd.im3Low, 5e-4);
  close(imd.im3High, 1e-3);
  close(imd.dbc, -60);
  close(hbOip3(out, 10e6, 11e6), 30, 1e-9); // 0 dBV + 60/2 = +30 dBV
  close(hbIip3(out, 10e6, 11e6, { voltage: inp }), 10, 1e-9); // +30 - 20 = +10 dBV
  close(hbOip3(out, 10e6, 11e6, 50), dbm(1.0, 50) + 30, 1e-9);
  close(hbIip3(out, 10e6, 11e6, { gainDb: 20, zLoad: 50 }), dbm(1.0, 50) + 10, 1e-9);
  close(hbIip3(out, 10e6, 11e6, { availableDbm: -20 }), -20 + 30, 1e-9); // P_avs + |IMD3| / 2
});

test("adaptForXyce strips .pz and trnoise with warnings, includes i(*) in HB_PRINT when requested, and adaptForVacask keeps 4-terminal BJTs", () => {
  const nl = [
    "* mixed",
    "VV1 in 0 dc 0.9 trnoise(0.01 1e-9 0 0)",
    "R1 in out 1k",
    ".save v(out) i(VV1)",
    ".pz in 0 out 0 vol pz",
    ".hb 1000000",
    ".end",
  ].join("\n");
  const a = adaptForXyce(nl);
  assert.doesNotMatch(a.netlist, /^\.pz/m);
  assert.doesNotMatch(a.netlist, /trnoise/i);
  assert.match(a.netlist, /^VV1 in 0 dc 0\.9$/m);
  assert.match(a.netlist, /^\.print hb v\(\*\) i\(\*\)$/m);
  assert.ok(a.warnings.some((w) => /Pole-zero/.test(w)));
  assert.ok(a.warnings.some((w) => /Transient noise/.test(w)));

  const vac = adaptForVacask([
    "* bjt",
    "Q1 c b e sub npn13g2 nx=2 m=1",
    "Q2 c b e pnp_lat m=1",
    ".op",
    ".tran 1n 10n",
    ".end",
  ].join("\n"));
  // VACASK's own ngspice reader takes both bipolar forms, so they reach it as written.
  assert.match(vac.netlist, /^Q1 c b e sub npn13g2 nx=2 m=1$/m);
  assert.match(vac.netlist, /^Q2 c b e pnp_lat m=1$/m);
});

test("Xyce ingests .HB.TD.prn, .NOISE.prn, .s2p and VACASK concatenates all .raw files", { skip: process.platform === "win32" && "needs a shell script" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-sim-ingest-"));
  const fakeXyce = join(dir, "Xyce");
  const fakeVacask = join(dir, "vacask");
  const tdText = "Index TIME V(OUT)\n0 0 0.5\n1 2.5e-7 1.5\nEnd of Xyce(TM) Simulation\n";
  const noiseText = "Index FREQ INOISE ONOISE\n0 1e3 1e-8 1e-7\n1 1e6 2e-9 2e-8\nEnd of Xyce(TM) Simulation\n";
  const s2pText = "# GHZ S RI R 50\n1 0.1 0 0.8 0 0.05 0 0.2 0\n";
  writeFileSync(join(dir, "fd.prn"), TWO_SIDED);
  writeFileSync(join(dir, "td.prn"), tdText);
  writeFileSync(join(dir, "noise.prn"), noiseText);
  writeFileSync(join(dir, "out.s2p"), s2pText);
  writeFileSync(
    fakeXyce,
    `#!/bin/sh
if [ "$1" = "-v" ]; then echo "Xyce stand-in"; exit 0; fi
if grep -q '^\\.hb ' circuit.cir; then cp "${join(dir, "fd.prn")}" ${XYCE_HB_FD_FILE}; cp "${join(dir, "td.prn")}" ${XYCE_HB_TD_FILE}; fi
if grep -q '^\\.noise ' circuit.cir; then cp "${join(dir, "noise.prn")}" ${XYCE_NOISE_FILE}; fi
if grep -q '^\\.lin ' circuit.cir; then cp "${join(dir, "out.s2p")}" ${XYCE_SP_FILE}; fi
`,
  );
  chmodSync(fakeXyce, 0o755);

  const makeRaw = (plotName: string, varName: string, val: number) => {
    const hdr = `Title: t\nDate: d\nPlotname: ${plotName}\nFlags: real\nNo. Variables: 2\nNo. Points: 1\nVariables:\n\t0\ttime\ttime\n\t1\tv(${varName})\tvoltage\nBinary:\n`;
    const body = Buffer.alloc(16);
    body.writeDoubleLE(0, 0);
    body.writeDoubleLE(val, 8);
    return Buffer.concat([Buffer.from(hdr), body]);
  };
  writeFileSync(join(dir, "r1.raw"), makeRaw("Operating Point", "out", 0.9));
  writeFileSync(join(dir, "r2.raw"), makeRaw("Transient Analysis", "out", 1.2));
  writeFileSync(
    fakeVacask,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "vacask 0.1"; exit 0; fi
cp "${join(dir, "r1.raw")}" op1.raw
cp "${join(dir, "r2.raw")}" tran2.raw
`,
  );
  chmodSync(fakeVacask, 0o755);

  const beforeX = process.env.LATCHWORKS_XYCE;
  const beforeV = process.env.LATCHWORKS_VACASK;
  process.env.LATCHWORKS_XYCE = fakeXyce;
  process.env.LATCHWORKS_VACASK = fakeVacask;
  try {
    // 1. HB TD + FD
    const hbRes = await SIMULATORS.xyce.run("* hb\nV1 in 0 dc 0\n.hb 1e6\n.end\n", sky);
    assert.equal(hbRes.ok, true);
    if (hbRes.ok) {
      assert.equal(hbRes.plots.length, 2);
      assert.equal(hbRes.plots[0].name, HB_PLOT_NAME);
      assert.equal(hbRes.plots[1].name, HB_TD_PLOT_NAME);
      assert.ok(hbRes.files?.[XYCE_HB_TD_FILE]);
    }
    // 2. Noise + SP
    const rfRes = await SIMULATORS.xyce.run("* rf\nVP1 in 0 dc 0 portnum 1 z0 50\nVP2 out 0 dc 0 portnum 2 z0 50\nR1 in out 50\n.noise v(out) VP1 dec 5 1e3 1e6\n.sp dec 5 1e9 2e9\n.end\n", sky);
    assert.equal(rfRes.ok, true);
    if (rfRes.ok) {
      // ngspice's noise plots: V/√Hz from Xyce's V²/Hz, and the totals.
      const nz = rfRes.plots.find((p) => p.name === "Noise Spectral Density Curves")!;
      assert.deepEqual(nz.variables.map((v) => v.name), ["frequency", "onoise_spectrum", "inoise_spectrum"]);
      assert.ok(Math.abs(nz.data[1][0] - Math.sqrt(1e-7)) < 1e-12);
      assert.ok(rfRes.plots.some((p) => p.name === "Integrated Noise"));
      assert.ok(rfRes.plots.some((p) => p.name === "SP Analysis"));
      assert.ok(rfRes.files?.[XYCE_NOISE_FILE]);
      assert.ok(rfRes.files?.[XYCE_SP_FILE]);
    }
    // 3. Unloaded PDK without dataDir surfaces a warning diagnostic instead of silent catch
    const barePdk = { ...sky, dataDir: undefined } as unknown as typeof sky;
    const warnRes = await SIMULATORS.xyce.run('* m\n.include "{models}/x.lib"\n.hb 1e6\n.end\n', barePdk);
    assert.ok(warnRes.warnings.some((w) => /models directory/i.test(w)));

    // 4. VACASK reads all .raw files
    const vacRes = await SIMULATORS.vacask.run("* vac\nR1 in 0 1k\n.op\n.tran 1n 10n\n.end\n", sky);
    assert.equal(vacRes.ok, true);
    if (vacRes.ok) {
      assert.equal(vacRes.plots.length, 2);
      assert.deepEqual(vacRes.plots.map((p) => p.name), ["Operating Point", "Transient Analysis"]);
    }
    // sanity check exported parsers directly
    assert.equal(parseXyceHbTd(tdText).points, 2);
    assert.deepEqual(parseXyceNoisePrn(noiseText).map((p) => p.name), ["Noise Spectral Density Curves", "Integrated Noise"]);
  } finally {
    if (beforeX === undefined) delete process.env.LATCHWORKS_XYCE;
    else process.env.LATCHWORKS_XYCE = beforeX;
    if (beforeV === undefined) delete process.env.LATCHWORKS_VACASK;
    else process.env.LATCHWORKS_VACASK = beforeV;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Xyce: one netlist per analysis, its results under ngspice's names, what its reader needs", () => {
  // Xyce runs one analysis per netlist, and drops .op beside another.
  const nl = "* t\nV1 in 0 dc 1 ac 1\nR1 in out 1k\n.op\n.ac dec 5 1 1e6\n.control\nop\n.endc\n.dc V1 0 1 0.5\n.end\n";
  const pieces = xyceAnalysisNetlists(nl);
  assert.equal(pieces.length, 3);
  assert.deepEqual(pieces.map((p) => xyceAnalysisOf(p)), [{ kind: "op" }, { kind: "ac" }, { kind: "dc", sweeps: "v" }]);
  assert.ok(pieces.every((p) => p.includes("R1 in out 1k") && p.includes(".control\nop\n.endc")));
  assert.deepEqual(xyceAnalysisNetlists("* t\nR1 a 0 1\n.tran 1n 1u\n.end\n"), ["* t\nR1 a 0 1\n.tran 1n 1u\n.end\n"]);
  assert.deepEqual(xyceAnalysisOf("* t\n.dc temp -40 125 5\n"), { kind: "dc", sweeps: "temp" });
  // A continuation line on an analysis stays with that analysis when splitting.
  const cont = xyceAnalysisNetlists("* t\nR1 a 0 1\n.op\n.dc V1 0 1 0.5\n+ V2 0 1 0.5\n.end\n");
  assert.equal(cont.length, 2);
  assert.ok(!cont[0].includes("+ V2") && cont[1].includes(".dc V1 0 1 0.5\n+ V2 0 1 0.5"));

  const plot = (name: string, vars: string[], rows: number[][]): Plot => ({ title: "t", name, variables: vars.map((n) => ({ name: n, type: "voltage" })), points: rows[0].length, data: rows.map((r) => Float64Array.from(r)) });
  const op = normalizeXyceRawPlots([plot("DC transfer characteristic", ["sweep", "out", "v1#branch", "x1:mid", "x1:v2#branch", "m:xm1:nfet_drainprime"], [[0], [0.5], [-1e-3], [0.2], [0], [0.1]])], { kind: "op" });
  assert.equal(op[0].name, "Operating Point");
  assert.deepEqual(op[0].variables.map((v) => v.name), ["v(out)", "i(v1)", "v(x1.mid)", "i(x1.v2)", "m:xm1:nfet_drainprime"]);
  assert.deepEqual([...op[0].data[0]], [0.5]);
  const dc = normalizeXyceRawPlots([plot("DC transfer characteristic", ["sweep", "out"], [[0, 1], [0, 0.5]])], { kind: "dc", sweeps: "i" });
  assert.deepEqual(dc[0].variables.map((v) => v.name), ["i(i-sweep)", "v(out)"]);
  const tran = normalizeXyceRawPlots([plot("Transient Analysis", ["time", "out"], [[0], [1]]), plot("SP Analysis", ["frequency", "s_1_1"], [[1], [0]])], { kind: "tran" });
  assert.deepEqual(tran.map((p) => p.variables.map((v) => v.name)), [["time", "v(out)"], ["frequency", "s_1_1"]]);

  // Noise as ngspice gives it: V/√Hz, the totals integrated; without -r, which would take the table.
  const [spectra, totals] = parseXyceNoisePrn("Index FREQ INOISE ONOISE\n0 1 4e-18 1.6e-17\n1 10 4e-18 1.6e-17\nEnd of Xyce(TM) Simulation\n");
  assert.deepEqual(spectra.variables.map((v) => v.name), ["frequency", "onoise_spectrum", "inoise_spectrum"]);
  assert.ok(Math.abs(spectra.data[1][0] - 4e-9) < 1e-15);
  assert.ok(Math.abs(totals.data[0][0] - Math.sqrt(1.6e-17 * 9)) < 1e-15);
  assert.deepEqual(xyceCommandArgs("* t\n.noise v(out) V1 dec 5 1 1e6\n"), ["circuit.cir"]);

  // ngspice's scale is Xyce's parser option; a spaced expression braced; a .nodeset on a node a
  // source drives (which Xyce would fix twice, a singular matrix) left out.
  const x = adaptForXyce("* t\n.option scale=1e-6\nBo gp 0 V = 0.9 + tanh(v(a))\nVs vdd 0 1.8\nR1 a 0 1k\n.nodeset v(a)=0.6 v(gp)=0.9 v(vdd)=1.8\n.op\n.end\n").netlist;
  assert.match(x, /^\.options parser scale=1e-6$/m);
  assert.match(x, /^Bo gp 0 V=\{0\.9 \+ tanh\(v\(a\)\)\}$/m);
  assert.match(x, /^\.nodeset v\(a\)=0\.6$/m);

  // Model parameters Xyce does not have are said, with the model.
  assert.match(xyceIgnoredParameters(" No model parameter TNF2 found for model\n SKY130_PNP__MODEL of type PNP, parameter ignored.\n No model parameter TREF found for model\n SKY130_PNP__MODEL of type PNP, parameter ignored.\n")!, /sky130_pnp__model \(tnf2, tref\)/);
  assert.equal(xyceIgnoredParameters("all fine"), null);

  // Packages whose models Xyce cannot read refuse it with the reason.
  assert.match(engineProblem(loadPdk("ihp-sg13g2"), "xyce")!, /cannot run on Xyce.*OSDI/);
  assert.match(engineProblem(loadPdk("gf180mcu"), "xyce")!, /unbraced l=l/);
  assert.equal(engineProblem(loadPdk("sky130"), "xyce"), null);
});
