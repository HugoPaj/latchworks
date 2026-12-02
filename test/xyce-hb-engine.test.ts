// Harmonic balance on a real Xyce: the decks Latchworks writes (core/simulators.ts) run, and the
// tables Xyce writes read back to the figures circuit theory gives.
// - driven single tone: an RC low-pass at its corner (|H| = 1/√2) and a diode clipper (harmonics);
// - two tones: a cubic nonlinearity y = x + x³, whose IM3 and OIP3 have closed forms;
// - oscillator HB (Xyce's HBOSC option, experimental): an LC tank with a negative tanh conductance;
// - Xyce has no .HBNOISE: Xyce itself says so, which is why Latchworks offers none.
// Skipped when no Xyce is found (LATCHWORKS_XYCE, the Xyce add-on, PATH) unless
// LATCHWORKS_XYCE_REQUIRED=1 (.github/workflows/xyce-verify.yml builds a serial Xyce and sets it).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { buildHarmonicBalanceDirective, SIMULATORS, type Plot } from "../core/simulators.ts";
import { HB_PLOT_NAME, HB_TD_PLOT_NAME, hbAmplitude, hbImd3, hbOip3, hbThd } from "../core/harmonic-balance.ts";

const required = process.env.LATCHWORKS_XYCE_REQUIRED === "1";
const found = await SIMULATORS.xyce.detect();
if (!found.available && required) throw new Error(`LATCHWORKS_XYCE_REQUIRED=1 but no Xyce was found: ${found.install}`);
const skip = found.available ? false : "Xyce is not installed (set LATCHWORKS_XYCE, install the Xyce add-on, or put Xyce on PATH)";
const pdk = loadPdk("sky130");

async function runHb(body: string, hb: string[]): Promise<{ fd: Plot; td: Plot | undefined; log: string }> {
  const netlist = ["* latchworks xyce hb engine test", body.trim(), ...hb, ".end", ""].join("\n");
  const r = await SIMULATORS.xyce.run(netlist, pdk, { timeout: 600 });
  assert.ok(r.ok, r.ok ? "" : `${r.message}\n${r.log}\n${r.netlist}`);
  const fd = r.plots.find((p) => p.name === HB_PLOT_NAME);
  assert.ok(fd, `no harmonic balance spectrum: ${r.plots.map((p) => p.name).join(", ")}\n${r.log}`);
  return { fd, td: r.plots.find((p) => p.name === HB_TD_PLOT_NAME), log: r.log };
}

const signal = (p: Plot, name: string) => {
  const k = p.variables.findIndex((v) => v.name === name);
  assert.ok(k > 0, `${name} is not in ${p.variables.map((v) => v.name).join(", ")}`);
  return { freq: p.data[0], re: p.data[k], im: p.imag![k] };
};

test("driven single-tone .HB: an RC low-pass at its corner is 1/√2, as the linear transfer says", { skip }, async () => {
  const f = 1e6, r = 1e3, c = 1 / (2 * Math.PI * f * r);
  const { fd, td } = await runHb(`V1 in 0 dc 0 sin(0 1 ${f})\nR1 in out ${r}\nC1 out 0 ${c}`, buildHarmonicBalanceDirective([{ freq: f, harmonics: 5 }]));
  const out = signal(fd, "v(out)");
  const a = hbAmplitude(out, f)!;
  assert.ok(Math.abs(a - Math.SQRT1_2) < 0.005, `|v(out)| at the corner ${a}, expected ${Math.SQRT1_2}`);
  assert.ok(Math.abs(hbAmplitude(signal(fd, "v(in)"), f)! - 1) < 1e-3, "the 1 V source");
  assert.ok(td && td.points > 4, "the time-domain table is there too");
});

test("driven single-tone .HB: a diode clipper makes harmonics (THD) and a DC shift", { skip }, async () => {
  const f = 1e5;
  const { fd } = await runHb(`V1 in 0 dc 0 sin(0 2 ${f})\nR1 in out 1k\nD1 out 0 dclip\nD2 0 out dclip\n.model dclip d(is=1e-14 n=1)`, buildHarmonicBalanceDirective([{ freq: f, harmonics: 15 }]));
  const out = signal(fd, "v(out)");
  const a1 = hbAmplitude(out, f)!;
  assert.ok(a1 > 0.5 && a1 < 1.2, `the clipped fundamental ${a1} V`);
  const thd = hbThd(out, f)!;
  assert.ok(thd.ratio > 0.05, `THD ${thd.ratio}`);
  // Symmetric clipping: the third harmonic dominates the second.
  assert.ok(hbAmplitude(out, 3 * f)! > 10 * (hbAmplitude(out, 2 * f) ?? 0), "odd harmonics dominate");
});

test("two-tone .HB: IM3 and OIP3 of y = x + x³ match the closed form", { skip }, async () => {
  const f1 = 1e6, f2 = 1.1e6, a = 0.1;
  // v(out) = v(b) + v(b)³ through a dependent current into 1 kΩ (a purely dependent B source works in HB).
  const body = `V1 a 0 dc 0 sin(0 ${a} ${f1})\nV2 b a dc 0 sin(0 ${a} ${f2})\nB1 0 out I={1e-3*V(b) + 1e-3*V(b)*V(b)*V(b)}\nR1 out 0 1k`;
  const { fd } = await runHb(body, buildHarmonicBalanceDirective([{ freq: f1, harmonics: 5 }, { freq: f2, harmonics: 5 }]));
  const out = signal(fd, "v(out)");
  // Each fundamental: A + (9/4) A³; each IM3 product at 2f1 − f2 and 2f2 − f1: (3/4) A³.
  const fund = a + (9 / 4) * a ** 3, im3 = (3 / 4) * a ** 3;
  assert.ok(Math.abs(hbAmplitude(out, f1)! - fund) < 1e-4, `fundamental ${hbAmplitude(out, f1)} vs ${fund}`);
  const imd = hbImd3(out, f1, f2)!;
  assert.ok(imd.im3Low !== null && Math.abs(imd.im3Low - im3) < 2e-5, `IM3 low ${imd.im3Low} vs ${im3}`);
  assert.ok(imd.im3High !== null && Math.abs(imd.im3High - im3) < 2e-5, `IM3 high ${imd.im3High} vs ${im3}`);
  const dbc = 20 * Math.log10(im3 / fund);
  assert.ok(Math.abs(imd.dbc - dbc) < 0.1, `IMD3 ${imd.dbc} dBc vs ${dbc}`);
  const oip3 = 20 * Math.log10(fund) - dbc / 2;
  assert.ok(Math.abs(hbOip3(out, f1, f2)! - oip3) < 0.1, `OIP3 ${hbOip3(out, f1, f2)} dBV vs ${oip3}`);
});

test("oscillator .HB (Xyce's HBOSC, experimental): an LC tank with negative resistance settles to a waveform", { skip }, async () => {
  // Xyce's own regression deck HB/RC/lcosc.cir, with the options Latchworks writes for an oscillator.
  const l = 4.869e-7 / 2 / Math.PI, c = 2e-12 / 2 / Math.PI, r = 20e3, gn = -1.1 / r, sat = 1 / r;
  const body = `r1 1 0 ${r}\nc1 1 0 ${c}\nl1 1 0 ${l}\nB1 1 0 I={${sat}*tanh(${gn / sat}*V(1))}\n.ic V(1)=0.53`;
  const { fd, td } = await runHb(body, buildHarmonicBalanceDirective([{ freq: 1e9, harmonics: 10 }], { oscillator: { node: "1" } }));
  const v = signal(fd, "v(1)");
  const peak = Math.max(...Array.from({ length: fd.points }, (_, i) => Math.hypot(v.re[i], v.im[i])));
  assert.ok(peak > 0.1, `the oscillation amplitude ${peak} V`);
  assert.ok(td && td.points > 4);
});

test("Xyce has no .HBNOISE: Xyce itself ignores or refuses the line", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-xyce-hbnoise-"));
  try {
    writeFileSync(join(dir, "circuit.cir"), "* hbnoise\nV1 in 0 dc 0 sin(0 1 1meg)\nR1 in out 1k\nC1 out 0 1n\n.hb 1meg\n.hbnoise v(out) dec 10 1k 100k\n.print hb v(out)\n.end\n");
    const p = spawnSync(found.command!, ["circuit.cir"], { cwd: dir, encoding: "utf8", timeout: 300_000 });
    const log = `${p.stdout}\n${p.stderr}`;
    assert.ok(p.status !== 0 || /unrecognized dot line|hbnoise/i.test(log), log);
    assert.doesNotMatch(log, /HB ?NOISE analysis|\.HB\.NOISE/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
