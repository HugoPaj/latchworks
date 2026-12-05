// The predicted measurements of the test chip (README.md, "Predicted measurements"): every spec
// of the measured cells at the five process corners, from the schematic, after layout with
// Latchworks' extraction, and after layout with Magic's; the op-amp's offset spread from mismatch
// (Monte Carlo); and the op-amp and oscillator over temperature and supply. Uses the same planner,
// simulator and measurements as `cli sim`.
//
//   node examples/tt-analog-testchip/predict.ts <projectDir> [corners|mc|pvt|all] [--runs n] [--json file]
//
// Magic must be on PATH for the Magic columns (they are left out, with a note, without it).

import { writeFileSync } from "node:fs";
import { postLayout, readProjectDir, runPlannedHeadless, type PexKind } from "../../tools/cli.ts";
import { loadPdk, type LoadedPdk } from "../../core/pdk-node.ts";
import { magicPexUnavailableReason } from "../../core/signoff.ts";
import { planRuns } from "../../app/src/model/run.ts";
import { contextOf, formatValue, measureAll, sourcesOf, unitOf } from "../../app/src/model/specs.ts";
import type { Circuit } from "../../core/netlist.ts";
import type { Env } from "../../core/model/symbols.ts";
import type { Cell, Project } from "../../core/model/types.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const jsonOut = flag("--json");
const mcRuns = Number(flag("--runs") ?? 200);
const [dir, what = "all"] = args;
if (!dir || !["corners", "mc", "pvt", "all"].includes(what)) {
  console.error("Usage: node examples/tt-analog-testchip/predict.ts <projectDir> [corners|mc|pvt|all] [--runs n] [--json file]");
  process.exit(2);
}

const project: Project = readProjectDir(dir);
const basePdk = loadPdk(project.pdk.id);
const cellOf = (name: string) => {
  const c = project.cells.find((x) => x.name === name);
  if (!c) throw new Error(`No cell "${name}" in ${dir}. Build the project first (build.ts).`);
  return c;
};

type Mode = "schematic" | PexKind;
interface Opts { corner: string; mode: Mode; temperature?: number; supply?: number; sim?: Partial<Cell["sim"]> }

/** A package whose core supply is `v` (the supply source the netlist draws takes its value). */
function withSupply(pdk: LoadedPdk, v: number | undefined): LoadedPdk {
  if (v === undefined) return pdk;
  const key = pdk.defaultSupply;
  return { ...pdk, supplies: { ...pdk.supplies, [key]: { ...pdk.supplies[key], nominal: v } } } as LoadedPdk;
}

/** Every spec of `cell` measured once: per Monte Carlo run when the cell's settings ask for one. */
async function measure(name: string, o: Opts): Promise<Record<string, number | null>[]> {
  const base = cellOf(name);
  const cell: Cell = { ...base, sim: { ...base.sim, ...(o.sim ?? {}) } };
  const pdk = withSupply(basePdk, o.supply);
  const env = { pdk, project } as Env;
  let transform: ((c: Circuit) => Circuit) | undefined;
  if (o.mode !== "schematic") transform = postLayout(cell, env, { pex: o.mode }).transform;
  const plan = planRuns(cell, env, { corner: o.corner, ...(o.temperature !== undefined ? { temperature: o.temperature } : {}), ...(transform ? { transform } : {}) });
  const ms = cell.specs?.measurements ?? [];
  const out: Record<string, number | null>[] = [];
  for (const planned of plan.runs) {
    const run = await runPlannedHeadless(planned, pdk);
    const got = measureAll(ms, contextOf(run.plots, cell.sim, sourcesOf(cell, env)));
    out.push(Object.fromEntries(ms.map((m) => [m.name, got[m.id]?.value ?? null])));
  }
  return out;
}

const unitFor = (cell: string, spec: string) => {
  const m = cellOf(cell).specs?.measurements.find((x) => x.name === spec);
  return m ? unitOf(m) : "";
};
const show = (cell: string, spec: string, v: number | null | undefined) => (v === null || v === undefined ? "—" : formatValue(v, unitFor(cell, spec)));
const results: Record<string, unknown> = {};

// ---------- corners × extraction ----------

const CORNERS = ["tt", "ss", "ff", "sf", "fs"];
const CELLS = ["ring", "osc", "drv", "opamp", "dut"];
if (what === "corners" || what === "all") {
  const magicWhy = magicPexUnavailableReason(basePdk);
  const modes: Mode[] = magicWhy ? ["schematic", "builtin"] : ["schematic", "builtin", "magic"];
  if (magicWhy) console.log(`note: no Magic PEX column: ${magicWhy}`);
  const table: Record<string, Record<string, Record<string, Record<string, number | null>>>> = {};
  for (const cell of CELLS) {
    table[cell] = {};
    for (const mode of modes) {
      table[cell][mode] = {};
      for (const corner of CORNERS) {
        const t0 = Date.now();
        // Magic's netlist joins a loop probe's two nets, so the loop-gain analysis is left out there.
        const sim = mode === "magic" && cellOf(cell).sim.stb?.on ? { stb: { ...cellOf(cell).sim.stb!, on: false } } : undefined;
        table[cell][mode][corner] = (await measure(cell, { corner, mode, ...(sim ? { sim } : {}) }))[0];
        console.error(`${cell} ${mode} ${corner} ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      }
    }
    // Typical, then the lowest and highest over the corners with the corner that gives them.
    console.log(`\n${cell}`);
    for (const spec of Object.keys(table[cell].schematic.tt)) {
      const cols = modes.map((mode) => {
        const vals = CORNERS.map((c) => [c, table[cell][mode][c][spec]] as const).filter((x): x is readonly [string, number] => typeof x[1] === "number");
        if (!vals.length) return "—";
        const lo = vals.reduce((a, b) => (b[1] < a[1] ? b : a)), hi = vals.reduce((a, b) => (b[1] > a[1] ? b : a));
        return `${show(cell, spec, table[cell][mode].tt[spec])} (${show(cell, spec, lo[1])} ${lo[0]} … ${show(cell, spec, hi[1])} ${hi[0]})`;
      });
      console.log(`  ${spec.padEnd(30)} ${modes.map((m, i) => `${m}: ${cols[i]}`).join(" | ")}`);
    }
  }
  results.corners = table;
}

// ---------- mismatch: the op-amp's offset ----------

/** The op-amp with its operating point only: the offset is its output at rest less the 0.9 V input. */
const OP_ONLY = (): Partial<Cell["sim"]> => {
  const s = cellOf("opamp").sim;
  return { tran: false, ...(s.dc ? { dc: { ...s.dc, on: false } } : {}), ...(s.ac ? { ac: { ...s.ac, on: false } } : {}), ...(s.stb ? { stb: { ...s.stb, on: false } } : {}), op: true };
};
const stats = (xs: number[]) => {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
  return { n: xs.length, mean, sd, min: Math.min(...xs), max: Math.max(...xs) };
};
if (what === "mc" || what === "all") {
  const mc: Record<string, ReturnType<typeof stats>> = {};
  for (const mode of ["schematic", "builtin"] as Mode[]) {
    const runs = await measure("opamp", { corner: "tt", mode, sim: { ...OP_ONLY(), mc: { on: true, runs: mcRuns, seed: 1, mode: "mismatch" } } });
    const vos = runs.map((r) => r["Output at rest"]).filter((v): v is number => typeof v === "number").map((v) => v - 0.9);
    mc[mode] = stats(vos);
    const s = mc[mode];
    console.log(`\nop-amp offset, mismatch Monte Carlo (${mode}, tt, 27 °C, ${s.n} runs, seed 1): mean ${(s.mean * 1e3).toFixed(2)} mV, σ ${(s.sd * 1e3).toFixed(2)} mV, range ${(s.min * 1e3).toFixed(2)} … ${(s.max * 1e3).toFixed(2)} mV`);
  }
  results.mc = mc;
}

// ---------- temperature and supply ----------

if (what === "pvt" || what === "all") {
  const pvt: Record<string, Record<string, number | null>> = {};
  const specs: [string, string[]][] = [
    ["opamp", ["Output at rest", "Supply current", "Loop gain", "Unity-gain frequency", "Phase margin", "Closed-loop bandwidth", "Slew rate (rising)"]],
    ["osc", ["Output frequency", "Output swing", "Supply current", "Peak supply current"]],
  ];
  for (const mode of ["schematic", "builtin"] as Mode[])
    for (const temperature of [0, 27, 85])
      for (const supply of [1.62, 1.8, 1.98])
        for (const [cell, names] of specs) {
          const t0 = Date.now();
          const r = (await measure(cell, { corner: "tt", mode, temperature, supply }))[0];
          const key = `${cell} ${mode} ${temperature} °C ${supply} V`;
          pvt[key] = Object.fromEntries(names.map((n) => [n, r[n]]));
          console.error(`${key} ${((Date.now() - t0) / 1000).toFixed(1)} s`);
          console.log(`${key.padEnd(34)} ${names.map((n) => `${n}: ${n === "Output at rest" && typeof r[n] === "number" ? `offset ${((r[n]! - 0.9) * 1e3).toFixed(2)} mV` : show(cell, n, r[n])}`).join(", ")}`);
        }
  results.pvt = pvt;
}

if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));
process.exit(0);
