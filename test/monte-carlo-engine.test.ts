// Monte Carlo modes on real ngspice, every bundled PDK.
//
// One circuit per PDK holds identical copies of each kind of device the foundry ships statistical
// models for (core MOS, high-voltage MOS, resistor, MIM capacitor, bipolar, diode), each copy on its
// own net. Several seeds are run in each mode:
// - "process" moves every copy of a kind together (no spread inside a run) and moves them between runs;
// - "mismatch" spreads the copies inside a run;
// - "both" does both.
// Each run must parse cleanly: no redefined subcircuit or model, nothing unknown or undefined.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: the three bundled packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist, type SimResult } from "../core/ngspice.ts";
import { loadPdk, modelsDir, type LoadedPdk } from "../core/pdk-node.ts";
import { findDevice, type MonteCarloMode } from "../core/pdk.ts";
import { existsSync } from "node:fs";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : ["sky130", "gf180mcu", "ihp-sg13g2"];
const SEEDS = [11, 12, 13, 14, 15];
const COPIES = 6;

type Kind = "mos" | "res" | "cap" | "bjt" | "pnp" | "diode";
/** A kind of device, and whether the foundry's models move it with the process and per device. */
interface Group {
  key: string;
  device: string;
  kind: Kind;
  params?: Record<string, number>;
  process: boolean;
  mismatch: boolean;
}

// What the foundry models vary, read from the model files (see the report in docs/pdk-package-format.md):
// SKY130: montecarlo.spice moves MOS, resistors, MIM and bipolars with the process (not the junction diodes); the
//   __mismatch.corner files give them their mismatch.
// GF180MCU: `statistical`, res_statistical, mimcap_statistical, bjt_statistical; mismatch in the
//   MOS (fets_mm) and the vertical pnp (bjt_mc: mis_is, mis_bf) models, none in the npn; no statistical diode models.
// IHP SG13G2: *_stat sections for MOS, resistors, MIM, HBT; mm_ok mismatch for MOS, resistors, MIM, HBT;
//   the junction diodes (diodes.lib) carry no statistics.
const GROUPS: Record<string, Group[]> = {
  sky130: [
    // The process models (montecarlo.spice) are binned only at the characterized sizes.
    { key: "nfet", device: "nfet_01v8", kind: "mos", params: { w: 1, l: 1 }, process: true, mismatch: true },
    { key: "nfet hv", device: "nfet_g5v0d10v5", kind: "mos", params: { w: 3, l: 2 }, process: true, mismatch: true },
    { key: "res", device: "res_high_po", kind: "res", params: { w: 0.35, l: 10 }, process: true, mismatch: true },
    { key: "mim", device: "cap_mim_m3_1", kind: "cap", params: { w: 10, l: 10 }, process: true, mismatch: true },
    { key: "npn", device: "npn_05v5_W1p00L1p00", kind: "bjt", process: true, mismatch: true },
    { key: "diode", device: "diode_pw2nd_05v5", kind: "diode", params: { w: 2, l: 2 }, process: false, mismatch: false },
  ],
  gf180mcu: [
    { key: "nfet", device: "nfet_03v3", kind: "mos", params: { w: 2, l: 2 }, process: true, mismatch: true },
    { key: "nfet hv", device: "nfet_06v0", kind: "mos", params: { w: 2, l: 2 }, process: true, mismatch: true },
    { key: "res", device: "ppolyf_u", kind: "res", params: { w: 1, l: 10 }, process: true, mismatch: false },
    { key: "mim", device: "cap_mim_2f0_m4m5_noshield", kind: "cap", params: { w: 10, l: 10 }, process: true, mismatch: false },
    { key: "npn", device: "npn_10p00x10p00", kind: "bjt", process: true, mismatch: false },
    { key: "pnp", device: "pnp_10p00x10p00", kind: "pnp", process: true, mismatch: true },
    { key: "diode", device: "diode_nd2ps_03v3", kind: "diode", params: { w: 2, l: 2 }, process: false, mismatch: false },
  ],
  "ihp-sg13g2": [
    { key: "nmos", device: "sg13_lv_nmos", kind: "mos", params: { w: 2, l: 2 }, process: true, mismatch: true },
    { key: "nmos hv", device: "sg13_hv_nmos", kind: "mos", params: { w: 2, l: 2 }, process: true, mismatch: true },
    { key: "res", device: "rppd", kind: "res", params: { w: 0.5, l: 10 }, process: true, mismatch: true },
    { key: "mim", device: "cap_cmim", kind: "cap", params: { w: 7, l: 7 }, process: true, mismatch: true },
    { key: "hbt", device: "npn13G2", kind: "bjt", process: true, mismatch: true },
    { key: "diode", device: "dantenna", kind: "diode", params: { w: 2, l: 2 }, process: false, mismatch: false },
  ],
};

const node = (g: number, k: number) => `n${g}_${k}`;

/** Every copy on its own net: MOS, bipolars and diodes take a small current, resistors 10 µA, capacitors a 1 A AC current. */
function mcCircuit(pdk: LoadedPdk, groups: Group[]): Circuit {
  const instances: Instance[] = [];
  groups.forEach((g, gi) => {
    const dev = findDevice(pdk, g.device);
    for (let k = 0; k < COPIES; k++) {
      const n = node(gi, k);
      const pins = dev.pins.map((p) => p.name);
      const conn: Record<string, string> = {};
      if (g.kind === "mos") Object.assign(conn, { d: n, g: n, s: "0", b: "0" });
      else if (g.kind === "bjt") Object.assign(conn, { c: n, b: n, e: "0", s: "0" });
      else if (g.kind === "pnp") Object.assign(conn, { e: n, b: "0", c: "0" });
      else if (g.kind === "diode") Object.assign(conn, { a: n, k: "0" });
      else Object.assign(conn, { p: n, n: "0", b: "0" });
      for (const p of Object.keys(conn)) if (!pins.includes(p)) delete conn[p];
      instances.push({ id: `D${gi}_${k}`, device: dev.id, conn, params: g.params ?? {} });
      if (g.kind === "cap") {
        instances.push({ id: `I${gi}_${k}`, source: "current", conn: { p: "0", n }, dc: 0, ac: { mag: 1 } });
        instances.push({ id: `R${gi}_${k}`, passive: "r", conn: { p: n, n: "0" }, value: 1e12 });
      } else {
        const i = g.kind === "res" ? 10e-6 : g.kind === "mos" ? 200e-9 : 1e-6;
        instances.push({ id: `I${gi}_${k}`, source: "current", conn: { p: "0", n }, dc: i });
      }
    }
  });
  return {
    format: "latchworks.circuit/0",
    name: `mc_${pdk.id}`,
    ground: "0",
    instances,
    analyses: [{ type: "op" }, { type: "ac", scale: "lin", points: 1, start: 1e6, stop: 2e6 }],
  };
}

/** The value of each copy of each group: |V| at the op, or |V| at 1 MHz for capacitors. */
function values(r: SimResult, groups: Group[]): number[][] {
  const op = r.plots.find((p) => /operating|op/i.test(p.name) || /operating/i.test(p.title)) ?? r.plots[0];
  const ac = r.plots.find((p) => /ac/i.test(p.name) && p.imag);
  assert.ok(ac, "an AC plot");
  const read = (plot: typeof op, name: string, complex: boolean) => {
    const i = plot.variables.findIndex((v) => v.name.toLowerCase() === `v(${name})` || v.name.toLowerCase() === name);
    assert.ok(i >= 0, `${name} saved`);
    return complex ? Math.hypot(plot.data[i][0], plot.imag![i][0]) : Math.abs(plot.data[i][0]);
  };
  return groups.map((g, gi) => Array.from({ length: COPIES }, (_, k) => read(g.kind === "cap" ? ac! : op, node(gi, k), g.kind === "cap")));
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const std = (xs: number[]) => Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / Math.max(1, xs.length - 1));

/** Log lines that mean the models did not load as written. */
function parseProblems(log: string): string[] {
  return log
    .split("\n")
    .filter((l) => /redefinition|redefined|unknown subckt|unknown model|undefined|not found|could not|error/i.test(l))
    .filter((l) => !/pspnqs103va/i.test(l));
}

interface Stats { within: number; across: number }
function runMode(pdk: LoadedPdk, groups: Group[], mode: MonteCarloMode): Stats[] {
  const circuit = mcCircuit(pdk, groups);
  const runs = SEEDS.map((seed) => {
    const r = runNetlist(buildNetlist(circuit, pdk, { monteCarlo: { seed, mode }, save: "nets", devicePoints: false, modelsDir: modelsDir(pdk) }), pdk);
    assert.deepEqual(parseProblems(r.log), [], `${pdk.id} ${mode} seed ${seed}: the netlist loads cleanly`);
    return values(r, groups);
  });
  return groups.map((_, gi) => {
    const perRun = runs.map((r) => r[gi]);
    const m = mean(perRun.map(mean));
    return { within: Math.max(...perRun.map((xs) => std(xs))) / m, across: std(perRun.map(mean)) / m };
  });
}

// Relative spreads: copies the models leave alike agree to the solver tolerance (below 1e-6); a real draw is above 1e-5
// (the smallest is GF180MCU's 10x10 pnp: σ(Is) 0.077 %, about 20 µV of Vbe).
const NONE = 1e-6;
const SOME = 1e-5;

for (const id of ids) {
  const pdk = loadPdk(id);
  const installed = existsSync(modelsDir(pdk));
  test(`${id}: Monte Carlo modes vary what the foundry models say, and the netlists load cleanly`, { skip: installed ? false : `models not installed (npm run setup -- ${id})` }, () => {
    const groups = GROUPS[id];
    const stats = Object.fromEntries((["process", "mismatch", "both"] as const).map((mode) => [mode, runMode(pdk, groups, mode)]));
    const table = groups.map((g, gi) => `${g.key.padEnd(8)} ${(["process", "mismatch", "both"] as const).map((m) => `${m}: in-run ${stats[m][gi].within.toExponential(1)} between-runs ${stats[m][gi].across.toExponential(1)}`).join(" | ")}`);
    console.log(`${id}\n  ${table.join("\n  ")}`);
    groups.forEach((g, gi) => {
      const p = stats.process[gi];
      const mm = stats.mismatch[gi];
      const b = stats.both[gi];
      // Process: every copy alike inside a run; the run moves them when the foundry varies the process.
      assert.ok(p.within < NONE, `${id} ${g.key}: "process" moves every copy together (in-run spread ${p.within})`);
      if (g.process) assert.ok(p.across > SOME, `${id} ${g.key}: "process" moves the copies between runs (${p.across})`);
      else assert.ok(p.across < NONE, `${id} ${g.key}: no statistical models, so nothing moves (${p.across})`);
      // Mismatch: copies differ inside a run when the foundry models device mismatch.
      if (g.mismatch) assert.ok(mm.within > SOME, `${id} ${g.key}: "mismatch" spreads the copies (${mm.within})`);
      else assert.ok(mm.within < NONE, `${id} ${g.key}: no mismatch models, so no spread (${mm.within})`);
      // Both: the two together.
      if (g.mismatch) assert.ok(b.within > SOME, `${id} ${g.key}: "both" spreads the copies (${b.within})`);
      else assert.ok(b.within < NONE, `${id} ${g.key}: "both" has no spread without mismatch models (${b.within})`);
      if (g.process) assert.ok(b.across > SOME, `${id} ${g.key}: "both" moves the copies between runs (${b.across})`);
      // Process is a global draw: with mismatch on as well, the runs move by more than the copies' own spread allows.
      if (g.process && g.mismatch) assert.ok(b.across > b.within / Math.sqrt(COPIES), `${id} ${g.key}: "both" carries the process draw (${b.across} vs ${b.within / Math.sqrt(COPIES)})`);
    });
  });
}
