// FastHenry against the built-in RF extraction (core/pex-rf.ts: Grover's inductance, the
// skin-effect resistance) on each PDK's default spiral inductor, through the real solver:
// the job core/em-job.ts builds, runEmJob, and readEmRun. Then the S-parameter model of the
// result simulates in ngspice and gives back the inductance FastHenry found.
//
// FastHenry is found as for the app (LATCHWORKS_FASTHENRY, the bundled copy, PATH). Without it the
// tests are skipped, unless LATCHWORKS_EM_REQUIRED=1 or LATCHWORKS_SIGNOFF_REQUIRED=1 (CI), which
// makes that a failure. Select PDKs with LATCHWORKS_PDKS=sky130,ihp-sg13g2 (default: all).
//
// The bands: L within 8 % of Grover (with the cross-sections' own mean distances it reads within 2 %
// of FastHenry, which also sees the current crowd to the inner edges),
// the DC resistance within 3 % (both sum sheet resistance and via cuts), the resistance at 5 GHz within
// 15 % (Grover's skin model is coarser in thick metal), R rising with frequency, a passive network.

import assert from "node:assert/strict";
import { test } from "node:test";
import { spiralInductorCell, transformerBalunCell } from "../core/layout.ts";
import { buildEmJob, readEmRun } from "../core/em-job.ts";
import { parseFastHenryImpedance } from "../core/em-extract.ts";
import { extractRfParasitics, rfImpedanceSweep } from "../core/pex-rf.ts";
import { detectEmTools, runEmJob } from "../core/physical-tools.ts";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";

const required = process.env.LATCHWORKS_EM_REQUIRED === "1" || process.env.LATCHWORKS_SIGNOFF_REQUIRED === "1";
const fh = detectEmTools().fasthenry;
const skip = fh.available || required ? false : "FastHenry is not installed (npm run setup, or set LATCHWORKS_FASTHENRY)";
const ngspice = (() => {
  try {
    findNgspice();
    return true;
  } catch {
    return false;
  }
})();
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const pct = (a: number, b: number) => ((a / b - 1) * 100).toFixed(1) + " %";

test("FastHenry is installed for the EM correlation", { skip }, () => {
  assert.ok(fh.available, "FastHenry was not found: run npm run setup, or set LATCHWORKS_FASTHENRY to the program");
});

for (const id of ids) {
  test(`${id}: FastHenry on the spiral inductor agrees with the built-in extraction, and its model simulates`, { skip: fh.available ? false : skip || "FastHenry is not installed" }, async () => {
    const pdk = loadPdk(id);
    const cell = spiralInductorCell(pdk, {});
    const job = buildEmJob(cell.layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 20, points: 31 });
    const run = await runEmJob(job, { timeoutMs: 10 * 60_000 });
    const r = readEmRun(job, run);
    assert.equal(r.status, "ok", `${r.summary}\n${r.fix ?? ""}\n${r.log.slice(-2000)}`);
    const p = r.ports[0];
    const at = (fGhz: number) => p.points.reduce((a, b) => (Math.abs(Math.log(b.fGhz / fGhz)) < Math.abs(Math.log(a.fGhz / fGhz)) ? b : a));

    const dc = extractRfParasitics(cell.layout, pdk, { fGhz: 1 }).branches[0];
    const lines = [`${id}: DC R FastHenry ${p.points[0].rOhm.toFixed(3)} Ω, Grover ${dc.rDcOhm.toFixed(3)} Ω (${pct(p.points[0].rOhm, dc.rDcOhm)})`];
    assert.ok(Math.abs(p.points[0].rOhm / dc.rDcOhm - 1) < 0.03, lines[0]);
    for (const f of [1, 5]) {
      const q = at(f);
      const g = extractRfParasitics(cell.layout, pdk, { fGhz: q.fGhz }).branches[0];
      const line = `${id} @ ${q.fGhz.toFixed(2)} GHz: L FastHenry ${q.lNh.toFixed(3)} nH, Grover ${g.lNh.toFixed(3)} nH (${pct(q.lNh, g.lNh)}); R FastHenry ${q.rOhm.toFixed(3)} Ω, Grover ${g.rOhm.toFixed(3)} Ω (${pct(q.rOhm, g.rOhm)})`;
      lines.push(line);
      assert.ok(Math.abs(q.lNh / g.lNh - 1) < 0.08, line);
      if (f === 5) assert.ok(Math.abs(q.rOhm / g.rOhm - 1) < 0.15, line);
    }
    for (let i = 1; i < p.points.length; i++) assert.ok(p.points[i].rOhm >= p.points[i - 1].rOhm * 0.999, `R falls at ${p.points[i].fGhz} GHz`);
    assert.ok(r.passive, `the network is not passive (max singular value ${r.maxSigma})`);
    const se = p.singleEnded!;
    assert.ok(se.srfGhz && se.srfGhz > 5, `self-resonance ${se.srfGhz} GHz`);
    lines.push(`${id}: Q peak ${se.peakQ.toFixed(1)} at ${se.peakQGhz.toFixed(2)} GHz, SRF ${se.srfGhz.toFixed(2)} GHz (${se.srfFrom}), ${run.durationMs} ms`);
    console.log(lines.join("\n"));

    // The model the sparam part holds, driven at its first pin with the second grounded.
    const m = r.model!;
    assert.ok(m.maxError <= 0.02, `fit error ${m.maxError}`);
    if (!ngspice) return;
    for (const fGhz of [1, 2]) {
      const net = ["* em model", m.subckt, `X1 a 0 ${m.subcktName}`, "I1 0 a AC 1", `.ac lin 1 ${fGhz * 1e9} ${fGhz * 1e9}`, ".end"].join("\n");
      const res = runNetlist(net, pdk);
      const plot = res.plots[0];
      const vi = plot.variables.findIndex((v) => v.name.toLowerCase() === "v(a)");
      assert.ok(vi >= 0 && plot.imag, `ngspice gave no v(a): ${JSON.stringify(res).slice(0, 500)}`);
      const lSim = plot.imag![vi][0] / (2 * Math.PI * fGhz * 1e9) * 1e9;
      const q = se.points.reduce((a, b) => (Math.abs(b.fGhz - fGhz) < Math.abs(a.fGhz - fGhz) ? b : a));
      // The table is sampled at 31 points, so compare against the nearest one, allowing its step.
      assert.ok(Math.abs(lSim / q.lNh - 1) < 0.05, `${id} @ ${fGhz} GHz: the model gives ${lSim.toFixed(3)} nH in ngspice, FastHenry ${q.lNh.toFixed(3)} nH at ${q.fGhz.toFixed(2)} GHz`);
    }
  });
}

// The symmetric (differential) spiral with its centre tap: three pins on one conductor, so the deck's
// ports are p→n and p→ct, each along the winding the extraction follows (not across the 2 µm gaps
// between the tap's landing and the leads beside it).
for (const id of ids) {
  test(`${id}: FastHenry on the symmetric spiral agrees with the built-in extraction from p to n and p to ct`, { skip: fh.available ? false : skip || "FastHenry is not installed" }, async () => {
    const pdk = loadPdk(id);
    const cell = spiralInductorCell(pdk, { topology: "symmetric", turns: 3 });
    const job = buildEmJob(cell.layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 10, points: 11 });
    const run = await runEmJob(job, { timeoutMs: 10 * 60_000 });
    const r = readEmRun(job, run);
    assert.equal(r.status, "ok", `${r.summary}\n${r.fix ?? ""}\n${r.log.slice(-2000)}`);
    const x = extractRfParasitics(cell.layout, pdk, { fGhz: 0.1 });
    const lines: string[] = [];
    for (const [plus, minus] of [["p", "n"], ["p", "ct"]]) {
      const port = r.ports.find((q) => q.plus === plus && q.minus === minus);
      assert.ok(port, `no FastHenry port ${plus}→${minus}: ${r.ports.map((q) => `${q.plus}→${q.minus}`).join(", ")}`);
      const f = port.points[0], g = rfImpedanceSweep(x.network, [f.fGhz * 1e9], plus, minus).points[0];
      const line = `${id} symmetric ${plus}→${minus} @ ${f.fGhz.toFixed(2)} GHz: L FastHenry ${f.lNh.toFixed(3)} nH, Grover ${g.lNh.toFixed(3)} nH (${pct(f.lNh, g.lNh)}); R FastHenry ${f.rOhm.toFixed(3)} Ω, extraction ${g.rOhm.toFixed(3)} Ω (${pct(f.rOhm, g.rOhm)})`;
      lines.push(line);
      assert.ok(Math.abs(f.lNh / g.lNh - 1) < 0.08, line);
      assert.ok(Math.abs(f.rOhm / g.rOhm - 1) < 0.03, line);
    }
    // The whole coil from p to n, as the estimate (which leaves out the via cuts) gives it.
    const pn = r.ports.find((q) => q.plus === "p" && q.minus === "n")!.points[0];
    assert.ok(Math.abs(pn.lNh / cell.estimate.lNh - 1) < 0.15, `${id}: FastHenry ${pn.lNh.toFixed(3)} nH, estimate ${cell.estimate.lNh} nH`);
    console.log(lines.join("\n"));
  });
}

// The transformer's readout (each winding's L, |k|, each winding's R) against FastHenry's 2 × 2
// impedance matrix at 100 MHz: interleaved and stacked, each at its default size. Stacked on
// GF180MCU's thin metals, 1.3 µm apart, k reads 0.03 high (FastHenry 0.84).
for (const id of ids) {
  test(`${id}: FastHenry on the transformer agrees with its readout (Lp, Ls, k, R)`, { skip: fh.available ? false : skip || "FastHenry is not installed" }, async () => {
    const pdk = loadPdk(id);
    const lines: string[] = [];
    for (const topology of ["interleaved", "stacked"] as const) {
      const cell = transformerBalunCell(pdk, { topology });
      const job = buildEmJob(cell.layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 1, points: 2 });
      const run = await runEmJob(job, { timeoutMs: 10 * 60_000 });
      const r = readEmRun(job, run);
      assert.equal(r.status, "ok", `${r.summary}\n${r.fix ?? ""}\n${r.log.slice(-2000)}`);
      const zc = parseFastHenryImpedance(run.outputs["Zc.mat"]);
      const w = 2 * Math.PI * zc.freq[0];
      const [[zp, zm], [, zs]] = zc.z[0];
      const lp = (zp.im / w) * 1e9, ls = (zs.im / w) * 1e9, k = Math.abs(zm.im / w * 1e9) / Math.sqrt(lp * ls);
      const e = cell.estimate;
      const line = `${id} ${topology}: Lp ${e.lpNh}/${lp.toFixed(3)} nH (${pct(e.lpNh, lp)}), Ls ${e.lsNh}/${ls.toFixed(3)} nH (${pct(e.lsNh, ls)}), k ${e.kEst}/${k.toFixed(3)}, Rp ${e.rpDcOhm}/${zp.re.toFixed(3)} Ω, Rs ${e.rsDcOhm}/${zs.re.toFixed(3)} Ω (readout/FastHenry)`;
      lines.push(line);
      assert.ok(Math.abs(e.lpNh / lp - 1) < 0.05 && Math.abs(e.lsNh / ls - 1) < 0.05, line);
      assert.ok(Math.abs(e.kEst - k) < 0.04, line);
      assert.ok(Math.abs(e.rpDcOhm / zp.re - 1) < 0.05 && Math.abs(e.rsDcOhm / zs.re - 1) < 0.05, line);
    }
    console.log(lines.join("\n"));
  });
}
