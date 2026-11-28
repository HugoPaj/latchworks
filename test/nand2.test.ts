// Engine spike: the same NAND2 circuit, simulated by native ngspice with each PDK
// package. Only the package differs. The waveform itself is checked.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { crossings, lowIntervals, range, valueAt } from "../core/measure.ts";
import { type Circuit } from "../core/netlist.ts";
import { findNgspice, simulate, SimulationError } from "../core/ngspice.ts";
import { loadPdk, pdksDir, platformKey } from "../core/pdk-node.ts";
import { trace } from "../core/rawfile.ts";

const root = resolve(import.meta.dirname, "..");
const circuit = JSON.parse(readFileSync(join(root, "examples", "nand2.circuit.json"), "utf8")) as Circuit;
const all = readdirSync(pdksDir()).filter((d) => existsSync(join(pdksDir(), d, "pdk.json")));
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : all;
const resultsDir = join(root, "results");
mkdirSync(resultsDir, { recursive: true });

const ns = 1e-9;
const ngspiceVersion = (() => {
  const out = spawnSync(findNgspice(), ["-v"], { encoding: "utf8" });
  return /ngspice-(\S+)/.exec((out.stdout ?? "") + (out.stderr ?? ""))?.[1] ?? "unknown";
})();

for (const id of ids) {
  test(`NAND2 transient on ${id}`, () => {
    const pdk = loadPdk(id);
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const half = vdd / 2;

    let result;
    try {
      result = simulate(circuit, pdk);
    } catch (e) {
      if (e instanceof SimulationError) console.error(`--- netlist ---\n${e.netlist}\n--- ngspice log ---\n${e.log}`);
      throw e;
    }
    const plot = result.plots[0];
    const t = trace(plot, "time");
    const a = trace(plot, "a");
    const b = trace(plot, "b");
    const y = trace(plot, "y");
    assert.ok(t[t.length - 1] >= 39.99 * ns, "simulation reached 40 ns");

    // 1. Full swing: settles to both rails, never far outside them.
    const whole = range(t, y);
    const yLow = valueAt(t, y, 4.9 * ns);
    const yHigh = valueAt(t, y, 8 * ns);
    assert.ok(yLow < 0.02 * vdd, `Y low level ${yLow} V should be within 2% of ground`);
    assert.ok(yHigh > 0.98 * vdd, `Y high level ${yHigh} V should be within 2% of VDD (${vdd} V)`);
    assert.ok(whole.min > -0.25 * vdd && whole.max < 1.25 * vdd, `Y stays near the rails (min ${whole.min}, max ${whole.max})`);

    // 2. Y is low for two long stretches: while A and B are both high (0-5 ns and 20-25 ns).
    //    Anything else below VDD/2 must be one of the two expected glitches (checked in 4).
    const allLows = lowIntervals(t, y, half);
    const lows = allLows.filter(([from, to]) => to - from > 1 * ns);
    const spikes = allLows.filter(([from, to]) => to - from <= 1 * ns);
    const show = (list: [number, number][]) => JSON.stringify(list.map((l) => l.map((x) => x / ns)));
    assert.equal(lows.length, 2, `Y should be low for exactly two long stretches, got ${show(allLows)} ns`);
    for (const [k, start] of [0, 20 * ns].entries()) {
      const [from, to] = lows[k];
      assert.ok(from >= start && from < start + 1 * ns, `low interval ${k} starts at ${from / ns} ns`);
      assert.ok(to > start + 5.1 * ns && to < start + 6.1 * ns, `low interval ${k} ends at ${to / ns} ns`);
    }

    // 3. Truth table at settled points in every 5 ns phase.
    for (let k = 0; k < 8; k++) {
      const at = (2.5 + 5 * k) * ns;
      const expectHigh = !(valueAt(t, a, at) > half && valueAt(t, b, at) > half);
      const got = valueAt(t, y, at);
      assert.ok(expectHigh ? got > 0.98 * vdd : got < 0.02 * vdd, `at ${at / ns} ns Y=${got} V, expected ${expectHigh ? "high" : "low"}`);
    }

    // 4. Glitches at 10 ns and 30 ns only. A finishes rising at 10.1 ns exactly as B starts
    //    falling, so both are high for about 100 ps: Y dips briefly and recovers.
    const glitch = (at: number) => {
      const r = range(t, y, at - 0.1 * ns, at + 1.5 * ns);
      return { dip: vdd - r.min, bump: r.max - vdd };
    };
    const quiet = range(t, y, 7 * ns, 9.5 * ns);
    const g10 = glitch(10 * ns);
    const g30 = glitch(30 * ns);
    for (const [name, g] of [["10 ns", g10], ["30 ns", g30]] as const) {
      assert.ok(Math.max(g.dip, g.bump) > 0.01 * vdd, `expected a visible glitch at ${name}`);
    }
    for (const [from, to] of spikes) {
      const expected = [10 * ns, 30 * ns].some((at) => from >= at && to <= at + 0.4 * ns);
      assert.ok(expected, `unexpected low pulse on Y from ${from / ns} to ${to / ns} ns`);
      assert.ok(to - from < 0.3 * ns, `glitch from ${from / ns} to ${to / ns} ns is too wide`);
    }
    assert.ok(quiet.max - quiet.min < 0.005 * vdd, "Y is quiet between events");

    // Timing, recorded so runs on different OSes can be compared.
    const edge = (sig: Float64Array, dir: "rise" | "fall", after: number) =>
      crossings(t, sig, half).find((c) => c.direction === dir && c.time >= after)!.time;
    const tpHL = edge(y, "fall", 20 * ns) - edge(a, "rise", 20 * ns);
    const tpLH = edge(y, "rise", 25 * ns) - edge(a, "fall", 25 * ns);
    assert.ok(tpHL > 0 && tpHL < 1 * ns && tpLH > 0 && tpLH < 1 * ns, `delays are plausible (tpHL ${tpHL}, tpLH ${tpLH})`);

    const round = (v: number, digits = 6) => Number(v.toPrecision(digits));
    const summary = {
      pdk: pdk.id,
      pdkVersion: pdk.version,
      platform: platformKey(),
      ngspice: ngspiceVersion,
      corner: pdk.simulator.ngspice.defaultCorner,
      vdd,
      points: plot.points,
      simSeconds: round(result.seconds, 3),
      yMin: round(whole.min),
      yMax: round(whole.max),
      tpHL_ps: round(tpHL / 1e-12),
      tpLH_ps: round(tpLH / 1e-12),
      glitch10_dip_mV: round(g10.dip * 1e3),
      glitch10_bump_mV: round(g10.bump * 1e3),
      glitch30_dip_mV: round(g30.dip * 1e3),
      glitch30_bump_mV: round(g30.bump * 1e3),
      lowIntervals_ns: lows.map((l) => l.map((x) => round(x / ns))),
      glitchPulses_ns: spikes.map((l) => l.map((x) => round(x / ns))),
      // Y sampled every 0.25 ns, for cross-platform comparison.
      ySamples: Array.from({ length: 161 }, (_, i) => round(valueAt(t, y, i * 0.25 * ns), 5)),
    };
    writeFileSync(join(resultsDir, `nand2-${pdk.id}-${platformKey()}.json`), JSON.stringify(summary) + "\n");
    writeFileSync(join(resultsDir, `nand2-${pdk.id}-${platformKey()}.cir`), result.netlist);
    const { ySamples, ...print } = summary;
    console.log(JSON.stringify(print));
  });
}
