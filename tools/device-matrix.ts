// The device matrix: a small circuit around one PDK device, built for its pins' roles, and the
// figures (op, AC, noise, transient) read from its runs. Shared by the composition matrix
// (test/composition-matrix-engine.test.ts) and `cli plugin test` (tools/plugin-test.ts).

import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { analysisDefaults } from "../core/model/analyses.ts";
import { connectivity } from "../core/model/connectivity.ts";
import type { Cell, Project } from "../core/model/types.ts";
import type { PdkDevice } from "../core/pdk.ts";
import { passiveValue } from "../core/passive-size.ts";
import { inductorOffer } from "../core/layout-inductor.ts";
import type { LoadedPdk } from "../core/pdk-node.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { PlotData } from "../app/src/bridge.ts";
import type { postLayout, runPlannedHeadless } from "./cli.ts";

/** The CLI's runners, passed in (the CLI imports this module, so it cannot import the CLI back). */
export interface MatrixRunners {
  postLayout: typeof postLayout;
  runPlannedHeadless: typeof runPlannedHeadless;
}

type Role = string;

/**
 * How far a passive's high-frequency figure may move after layout: its bench is sized to it, so the
 * wiring's few fF and ohms move it by per cents, and a coil shorted or a capacitor missing by more.
 */
export const PASSIVE_BAND = 1.3;

/**
 * A circuit around one device, by its pins' roles: the device is the only part laid out (the
 * sources, loads and bias are off-chip), `out` is the net whose figures are compared, `in` the
 * source the AC stimulus is on, `fHigh` where the high-frequency figure is read. A passive's bench
 * is sized to its own value, so its figures move with it: a resistor against a load of its own
 * resistance, a capacitor and an inductor read where their impedance sets the divider (a missing
 * capacitor, a shorted coil or a resistor ten times off would otherwise read the same).
 */
export function circuitFor(dev: PdkDevice, pdk: LoadedPdk): { ops: PatchOp[]; out: string; fHigh?: number; highBand?: number } | null {
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const off = { offChip: true };
  const pins = (map: Record<Role, string>) => {
    const conn: Record<string, string> = {};
    for (const p of dev.pins) {
      const role = (p as { role?: string }).role ?? "";
      conn[p.name] = map[role] ?? "0";
    }
    return conn;
  };
  const supply: PatchOp = { op: "add_part", kind: "vsource", name: "VS", props: { dc: vdd }, connections: { p: "vdd", n: "0" } };
  switch (dev.kind) {
    case "nmos":
    case "pmos": {
      // Diode-connected on a current: in saturation whatever its size (a fixed gate bias leaves a
      // wide ESD device deep in triode, where its gain is only R_on against the load and any series
      // resistance swings it). `out` is its V_GS, the AC figure its 1/gm.
      const n = dev.kind === "nmos";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { sine: { offset: "20u", amplitude: "1u", freq: "1M" }, ac: 1e-6 }, connections: n ? { p: "vdd", n: "out" } : { p: "out", n: "0" } },
          { op: "add_part", kind: "cap", name: "CL", props: { value: "50f", ...off }, connections: { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ drain: "out", gate: "out", source: n ? "0" : "vdd", bulk: n ? "0" : "vdd" }) },
        ],
      };
    }
    case "resistor": {
      // A load equal to the resistor: out is half of in, and a resistor off by 2× moves it by a third.
      // The 200 fF load's pole (with both resistors) is where the high figure is read.
      const r = passiveValue(pdk, dev.id, {}) ?? 100e3;
      return {
        out: "out",
        fHigh: 1 / (2 * Math.PI * (r / 2) * 200e-15),
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.5, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RL", props: { value: r, ...off }, connections: { p: "out", n: "0" } },
          { op: "add_part", kind: "cap", name: "CL", props: { value: "200f", ...off }, connections: { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "in", minus: "out", substrate: "0" }) },
        ],
      };
    }
    case "capacitor": {
      // The RC pole a decade below 100 MHz: out reads about a tenth there, in proportion to 1/C.
      const c = passiveValue(pdk, dev.id, {});
      const rs = c ? 10 / (2 * Math.PI * 1e8 * c) : 10e3;
      return {
        out: "out",
        fHigh: 1e8,
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.6, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RS", props: { value: rs, ...off }, connections: { p: "in", n: "out" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "out", minus: "0", bulk: "0", substrate: "0" }) },
        ],
      };
    }
    case "inductor": {
      // 10 Ω either side of the coil, read well below its self-resonance where ωL is several times
      // that: out is about RL/ωL there, against RL/(RS + RL + R_dc) with the coil shorted (about
      // 1.5× on IHP's coils, past the passive band).
      // Not less: the leads' via stacks down to metal 2 add about 0.8 Ω each after layout (IHP),
      // which the DC figure must hold within its 12 %.
      const e = inductorOffer(pdk, dev.id);
      const fHigh = e ? Math.min(5e9, (e.srfGhz * 1e9) / 4) : 1e8;
      return {
        out: "out",
        fHigh,
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RS", props: { value: 10, ...off }, connections: { p: "in", n: "la" } },
          { op: "add_part", kind: "res", name: "RL", props: { value: 10, ...off }, connections: { p: "out", n: "0" } },
          { op: "add_part", kind: "res", name: "RT", props: { value: "1Meg", ...off }, connections: { p: "ct", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "la", minus: "out", centretap: "ct", substrate: "0" }) },
        ],
      };
    }
    case "diode": {
      // Forward biased by a current: the anode is `out`; the cathode (and a supply-side substrate) at a rail.
      const conn = pins({ anode: "out", cathode: "0", substrate: "0" });
      // An ESD diode to the supply rail has its substrate on the supply.
      for (const p of dev.pins) if ((p as { role?: string }).role === "substrate" && /vdd/i.test(p.name)) conn[p.name] = "vdd";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { dc: "10u", ac: 1e-6 }, connections: { p: "0", n: "out" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: conn },
        ],
      };
    }
    case "npn":
    case "pnp": {
      const n = dev.kind === "npn";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { dc: "10u", ac: 1e-6 }, connections: n ? { p: "vdd", n: "out" } : { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: n ? pins({ collector: "out", base: "out", emitter: "0", substrate: "0" }) : pins({ emitter: "vdd", base: "out", collector: "out", substrate: "0" }) },
        ],
      };
    }
    default:
      return null;
  }
}

export interface Figures {
  op: number;
  acLow: number;
  acHigh: number;
  noise: number;
  tranMean: number;
}

const varIndex = (p: PlotData, name: string) => p.vars.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
export function figures(plots: PlotData[], out: string, fHigh = 1e8): Figures {
  const node = `v(${out})`;
  const op = plots.find((p) => p.points === 1 && varIndex(p, node) >= 0);
  const ac = plots.find((p) => p.imag && p.vars[0]?.type === "frequency" && varIndex(p, node) >= 0);
  const noise = plots.find((p) => varIndex(p, "onoise_spectrum") >= 0);
  const tran = plots.find((p) => p.vars[0]?.type === "time" && varIndex(p, node) >= 0);
  const magAt = (f: number) => {
    if (!ac) return NaN;
    const k = varIndex(ac, node);
    const fr = ac.data[0];
    let best = 0;
    for (let i = 0; i < fr.length; i++) if (Math.abs(Math.log(fr[i] / f)) < Math.abs(Math.log(fr[best] / f))) best = i;
    return Math.hypot(ac.data[k][best], ac.imag![k][best]);
  };
  const tranMean = (() => {
    if (!tran) return NaN;
    const col = tran.data[varIndex(tran, node)];
    let s = 0;
    for (const v of col) s += v;
    return s / col.length;
  })();
  const noiseAt = (() => {
    if (!noise) return NaN;
    const col = noise.data[varIndex(noise, "onoise_spectrum")];
    return col[Math.floor(col.length / 2)];
  })();
  return { op: op ? op.data[varIndex(op, node)][0] : NaN, acLow: magAt(1e3), acHigh: magAt(fHigh), noise: noiseAt, tranMean };
}

export async function simulate(runners: MatrixRunners, cell: Cell, project: Project, pdk: LoadedPdk, out: string, fHigh: number | undefined, pex?: "lumped" | "distributed") {
  const env = { pdk, project };
  const post = pex ? runners.postLayout(cell, env, { pex }) : undefined;
  const plan = planRuns(cell, env, { corner: project.corner, engine: "ngspice", ...(post ? { transform: post.transform } : {}) });
  const plots: PlotData[] = [];
  for (const run of plan.runs) plots.push(...(await runners.runPlannedHeadless(run, pdk, "ngspice")).plots);
  return figures(plots, out, fHigh);
}

/** Within a tolerance for what wiring adds: a few per cent and a floor, never a factor. */
export function near(pre: number, post: number, rel: number, abs: number) {
  return Number.isFinite(pre) && Number.isFinite(post) && Math.abs(post - pre) <= rel * Math.abs(pre) + abs;
}

/** The device's matrix circuit as a one-cell project with op, AC, noise and transient set up; a string says why there is none. */
export function deviceMatrixCell(dev: PdkDevice, pdk: LoadedPdk): { project: Project; cell: Cell; out: string; fHigh?: number; highBand?: number } | string {
  const c = circuitFor(dev, pdk);
  if (!c) return `no matrix circuit for a ${dev.kind}`;
  const empty: Project = { format: "latchworks.project/0", name: "matrix", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const made = patchProject(empty, "top", c.ops, pdk, { allowErrors: true });
  if (!made.ok) return `the circuit was refused: ${made.errors.join("; ")}`;
  let cell = made.project.cells[0];
  const nets = connectivity(cell, { pdk, project: made.project }).nets.filter((n) => !n.isGround).map((n) => n.name);
  const defs = analysisDefaults(cell, pdk, nets);
  const input = cell.parts.find((p) => p.name === "VIN" || p.name === "IB")!.name;
  cell = { ...cell, sim: { ...cell.sim, op: true, tran: true, stop: 2e-6, step: 2e-9, ac: { ...defs.ac(), input, points: 20 }, noise: { ...defs.noise(), output: c.out, input, points: 5 } } };
  return { project: { ...made.project, cells: [cell] }, cell, out: c.out, ...(c.fHigh !== undefined ? { fHigh: c.fHigh } : {}), ...(c.highBand !== undefined ? { highBand: c.highBand } : {}) };
}
