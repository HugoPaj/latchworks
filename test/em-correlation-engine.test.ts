// FastHenry against the built-in RF extraction (core/pex-rf.ts: Grover's inductance, the
// skin-effect resistance) on each PDK's default spiral inductor, through the real solver:
// the job core/em-job.ts builds, runEmJob, and readEmRun. Then the S-parameter model of the
// result simulates in ngspice and gives back the inductance FastHenry found.
//
// FastHenry is found as for the app (LATCHWORKS_FASTHENRY, the bundled copy, PATH). Without it the
// tests are skipped, unless LATCHWORKS_EM_REQUIRED=1 or LATCHWORKS_SIGNOFF_REQUIRED=1 (CI), which
// makes that a failure. Select PDKs with LATCHWORKS_PDKS=sky130,ihp-sg13g2 (default: all).
//
// The bands: L within 8 % of Grover (FastHenry sees the current crowd to the inner edges and the
// proximity of the turns, which Grover's sums of straight segments leave out: it reads 2–5 % higher),
// the DC resistance within 3 % (both sum sheet resistance and via cuts), the resistance at 5 GHz within
// 15 % (Grover's skin model is coarser in thick metal), R rising with frequency, a passive network.

import assert from "node:assert/strict";
import { test } from "node:test";
import { spiralInductorCell } from "../core/layout.ts";
import { buildEmJob, readEmRun } from "../core/em-job.ts";
import { extractRfParasitics } from "../core/pex-rf.ts";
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
