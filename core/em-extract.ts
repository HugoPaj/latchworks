// EM extraction decks for a cell's layout: the same geometry (the flattened metal shapes and
// via cuts, 45° polygons kept as polygons, each on its stackup height and thickness over the
// substrate and oxide of the package's `layout.stackup`) written for one of three solvers.
// - openEMS (FDTD): CSXCAD XML decks (core/em-openems.ts), one per excited port, that the
//   `openEMS` program runs as is (no Python); core/em-job.ts turns the port probes into S. A
//   Python script that builds the same structure goes beside them for anyone who wants to edit it.
// - Palace (FEM): `config.json` (driven solve, lumped ports, materials, each metal layer's skin a
//   finite-conductivity surface impedance with its thickness) and `geometry.json`, with `mesh.py`
//   that builds `geometry.msh` from it in Gmsh with the attributes the config names.
// - FastHenry (partial-inductance, quasi-static): an `.inp` deck of the wiring along each branch
//   (core/pex-rf.ts), with each conductor's ends as a port and closed loops nearby (guard rings) as
//   shorted meshes; `parseFastHenryZ` turns its `Zc.mat` into S-parameters, and core/em-job.ts adds
//   the RLCK extraction's shunts (oxide + substrate) and inter-turn capacitance.
// A port to "ground" in openEMS and Palace is referred to the nearest on-chip ground conductor
// (a guard ring, a shield, a ground pin's metal: a short lumped port and, where they are not in
// line, a PEC bridge), or with none, to a contact on the silicon surface under the pin, never
// through the wafer to its backside.
// `emTouchstoneToCellModel` turns a solver's Touchstone result into a SPICE model (a rational fit,
// `synthesizeTouchstoneSubckt`) and an `sparam` part for the schematic.
// Pure and PDK-agnostic: a job is files, steps and the outputs to read back, shaped like a
// SignoffJob; a backend runs it (`runEmJob` in core/physical-tools.ts, `em.rs` in the desktop
// app) and core/em-job.ts reads the run back. FastHenry and openEMS jobs run live; the Palace
// deck is written for the user to run (`runnable: false`).

import type { Pdk } from "./pdk.ts";
import { CUT_LINKS, LAYER, type LayerName, type LayoutCell, type LayoutPin } from "./layout-types.ts";
import { flattenLayout } from "./layout-spatial.ts";
import { formatTouchstone, synthesizeTouchstoneSubckt, type TouchstoneData } from "./touchstone.ts";
import type { Complex } from "./rf.ts";
import { extractRfParasitics, type RfNetwork } from "./pex-rf.ts";
import { skinDepth, stackLayer, stackupOf, type RfStackup } from "./rf-stackup.ts";
import { cadd, cmatmul, csub, cx, invertComplex } from "./complex-matrix.ts";

export { invertComplex };
import { openEmsDeckXml, openEmsProbeFiles, probeName, smoothMeshLines, type OpenEmsDeck } from "./em-openems.ts";

export type EmSolver = "openems" | "palace" | "fasthenry";

/** The EM programs a backend may run for a job (core/em-job.ts `EM_TOOL_INFO`). */
export type EmTool = "fasthenry" | "openems";

/** One program run in the job folder: `tool` is found by the backend, `args` follow its own. */
export interface EmStep {
  tool: EmTool;
  args: string[];
}

export const EM_SOLVERS: { id: EmSolver; label: string; program: string; note: string }[] = [
  { id: "openems", label: "openEMS (FDTD)", program: "openEMS", note: "Full-wave, time domain; runs the openEMS program on CSXCAD XML decks (the openEMS add-on, or openEMS on PATH). No Python needed." },
  { id: "palace", label: "Palace (FEM)", program: "palace", note: "Full-wave, frequency domain; needs Palace and Gmsh's Python module for the mesh." },
  { id: "fasthenry", label: "FastHenry", program: "fasthenry", note: "Quasi-static R and L (no capacitance); fast, good below the self-resonance." },
];

export interface EmPort {
  name: string;
  /** The pin the port drives. */
  plus: string;
  /**
   * The return: another pin, or "ground": for openEMS and Palace the nearest on-chip ground
   * conductor (EmJobOptions.groundNet, a guard ring), else a contact on the silicon under the pin.
   */
  minus: string;
  /** Reference impedance, Ω (default the job's z0). */
  z0?: number;
}

export interface EmJobOptions {
  solver: EmSolver;
  /** Sweep, GHz (default 0.1 to 20). */
  fStartGhz?: number;
  fStopGhz?: number;
  /** Frequency points (default 101; FastHenry takes points per decade from it). */
  points?: number;
  /** Ports (default: every pin at the end of a conductor's path, to ground; FastHenry: each conductor's two ends). */
  ports?: EmPort[];
  /** Reference impedance, Ω (default 50). */
  z0?: number;
  /** Air and substrate margin around the layout, µm (default 100). */
  marginUm?: number;
  /** Largest mesh step, µm (default 10 for openEMS, 20 for Palace). */
  meshUm?: number;
  /** Names the run, so a backend can cancel it while it goes (`cancel([job])`). */
  job?: string;
  /** The net of the on-chip ground a port to "ground" returns to (default: a pin named like gnd/vss, and guard rings). */
  groundNet?: string;
}

/** The oxide + substrate shunt at a pin for the FastHenry network (core/pex-rf.ts), fF and Ω. */
export interface EmShunt {
  cOxFf: number;
  cSubFf: number;
  /** Infinity over an ideal ground. */
  rSubOhm: number;
  cShieldFf: number;
}

export interface EmJob {
  solver: EmSolver;
  cell: string;
  pdkId: string;
  /** The run's name for cancelling (EmJobOptions.job). */
  job?: string;
  /** Files to write into the job folder (plain names). */
  files: { name: string; content: string }[];
  /** The command to run in the job folder, for people and the README. */
  command: string[];
  /** The programs a backend runs, in order; empty when the job is a deck to run by hand. */
  steps: EmStep[];
  /** True when a backend can run the job itself (`steps` is not empty). */
  runnable: boolean;
  /** The Touchstone (or FastHenry Zc.mat) file the run leaves. */
  output: string;
  /** Files the backend reads back after the steps. */
  outputs: string[];
  ports: EmPort[];
  /**
   * FastHenry: the pins its ports join, in order. The result is read back as a network between
   * them, each referred to ground (core/em-job.ts), so it drops into an `sparam` part as is.
   */
  terminals: string[];
  /** FastHenry: the capacitance to ground at each pin at low frequency (oxide and shield), fF (half of each branch's, as core/pex-rf.ts puts it). */
  substrateCFf: Record<string, number>;
  /** FastHenry: the shunt at each pin, oxide in series with the silicon (R_sub ∥ C_sub), and a shield's capacitance. */
  substrateNetwork?: Record<string, EmShunt>;
  /** FastHenry: the inter-turn and overlap capacitance between pins, fF (lumped by energy, core/pex-rf.ts). */
  pinCapsFf?: { a: string; b: string; cFf: number }[];
  fStartGhz: number;
  fStopGhz: number;
  /** Frequency points of the result (openEMS: linear from start to stop). */
  points?: number;
  /** Reference impedance of the result, Ω. */
  z0: number;
  notes: string[];
  summary: string;
}

interface Solid {
  layer: LayerName;
  /** Bottom and thickness, µm. */
  z: number;
  t: number;
  sigma: number;
  /** Outline, µm. */
  points: [number, number][];
  net?: string;
}

const um = (v: number) => Number((v / 1000).toFixed(4));
const num = (v: number) => Number(v.toPrecision(8));

/** The z extent of a cut: from the top of the metal under it to the bottom of the one over it. */
function cutSpan(pdk: Pdk, cut: LayerName, stack: RfStackup): { z: number; t: number; sigma: number } | null {
  const link = CUT_LINKS.find(([c]) => c === cut);
  if (!link) return null;
  const [lo, hi] = link[1];
  if (!LAYER[lo] || LAYER[lo].kind !== "metal") return null;
  const a = stackLayer(pdk, lo, stack), b = stackLayer(pdk, hi, stack);
  const z = a.zUm + a.thicknessUm;
  return { z, t: Math.max(0.01, b.zUm - z), sigma: Math.min(a.conductivitySm, b.conductivitySm) };
}

/** Every metal shape and via cut of the layout as a solid on its stackup height. */
export function emSolids(layout: LayoutCell, pdk: Pdk): Solid[] {
  const stack = stackupOf(pdk);
  const out: Solid[] = [];
  for (const s of flattenLayout(layout).shapes) {
    if (s.role === "fill" || s.role === "keepout") continue;
    const kind = LAYER[s.layer]?.kind;
    const pts: [number, number][] = s.points ? s.points.map(([x, y]) => [um(x), um(y)]) : [[um(s.x1), um(s.y1)], [um(s.x2), um(s.y1)], [um(s.x2), um(s.y2)], [um(s.x1), um(s.y2)]];
    if (kind === "metal") {
      const l = stackLayer(pdk, s.layer, stack);
      out.push({ layer: s.layer, z: l.zUm, t: l.thicknessUm, sigma: l.conductivitySm, points: pts, net: s.net });
    } else if (kind === "cut") {
      const c = cutSpan(pdk, s.layer, stack);
      if (c) out.push({ layer: s.layer, ...c, points: pts, net: s.net });
    }
  }
  return out;
}

/** Area of a simple polygon (shoelace), in the points' units squared. */
function polygonArea(pts: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

/** Perimeter of a polygon, in the points' units. */
function polygonPerimeter(pts: [number, number][]): number {
  let p = 0;
  for (let i = 0; i < pts.length; i++) p += Math.hypot(pts[(i + 1) % pts.length][0] - pts[i][0], pts[(i + 1) % pts.length][1] - pts[i][1]);
  return p;
}

/** Default ports: each pin at the end of a conductor's path, driven against ground. */
function defaultPorts(layout: LayoutCell, pdk: Pdk, solver: EmSolver): EmPort[] {
  if (solver === "fasthenry") return pinPairPorts(layout, pdk);
  return extractRfParasitics(layout, pdk).ports.map((pin, i) => ({ name: `P${i + 1}`, plus: pin, minus: "ground" }));
}

/** A port between the two ends of each conductor (FastHenry's, and the field solvers' without an on-chip ground). */
function pinPairPorts(layout: LayoutCell, pdk: Pdk): EmPort[] {
  const x = extractRfParasitics(layout, pdk);
  {
    // Each conductor's ends: group the branches by the stops they share.
    const parent = new Map<string, string>();
    const find = (a: string): string => {
      while (parent.has(a) && parent.get(a) !== a) a = parent.get(a)!;
      return a;
    };
    for (const p of x.paths) {
      const a = find(p.from), b = find(p.to);
      if (a !== b) parent.set(a, b);
    }
    const groups = new Map<string, string[]>();
    for (const pin of x.ports) (groups.get(find(pin)) ?? groups.set(find(pin), []).get(find(pin))!).push(pin);
    const ports: EmPort[] = [];
    for (const pins of groups.values()) for (const other of pins.slice(1)) ports.push({ name: `P${ports.length + 1}`, plus: pins[0], minus: other });
    return ports;
  }
}

function pinOf(layout: LayoutCell, name: string): LayoutPin {
  const p = layout.pins.find((q) => q.name === name || q.net === name);
  if (!p) throw new Error(`${layout.name} has no pin "${name}" for an EM port. Pick one of its pins (${layout.pins.map((q) => q.name).join(", ") || "none"}), or add the pin first.`);
  return p;
}

/** Builds the EM deck of a layout for one solver: files, the command line and what the run leaves. */
export function buildEmJob(layout: LayoutCell, pdk: Pdk, opts: EmJobOptions): EmJob {
  const solver = opts.solver;
  if (!EM_SOLVERS.some((s) => s.id === solver)) throw new Error(`Unknown EM solver "${solver}". Pick openems, palace or fasthenry.`);
  const fStartGhz = opts.fStartGhz ?? 0.1, fStopGhz = opts.fStopGhz ?? 20;
  if (!(fStartGhz > 0 && fStopGhz > fStartGhz)) throw new Error(`The sweep must go up from above 0 GHz (got ${fStartGhz} to ${fStopGhz} GHz). Set a start above 0 and a stop above it.`);
  const points = Math.max(2, Math.round(opts.points ?? 101));
  const z0 = opts.z0 ?? 50;
  const notes: string[] = [];
  const stack = stackupOf(pdk);
  if (stack.generic) notes.push(`${pdk.manifest.name} has no layout.stackup: the deck uses generic heights and thicknesses. Add a stackup to the package for a trustworthy result.`);
  let ports = opts.ports?.length ? opts.ports : defaultPorts(layout, pdk, solver);
  if (!ports.length) throw new Error(`${layout.name} has no ports for an EM run: no two pins share a conductor. Give the coil or line a pin at each end, or name the ports.`);
  for (const p of ports) {
    pinOf(layout, p.plus);
    if (p.minus !== "ground") pinOf(layout, p.minus);
  }
  const name = layout.name.replace(/[^A-Za-z0-9_]/g, "_") || "cell";
  const files: { name: string; content: string }[] = [];
  let command: string[];
  let output: string;
  let steps: EmStep[] = [];
  let outputFiles: string[] | null = null;
  const terminals: string[] = [];
  const substrateCFf: Record<string, number> = {};
  let substrateNetwork: Record<string, EmShunt> | undefined;
  let pinCapsFf: { a: string; b: string; cFf: number }[] | undefined;
  const margin = opts.marginUm ?? 100;
  const bb = layout.bbox;
  const box = { x1: um(bb.x1) - margin, y1: um(bb.y1) - margin, x2: um(bb.x2) + margin, y2: um(bb.y2) + margin };
  const solids = solver === "fasthenry" ? [] : emSolids(layout, pdk);
  const metalTop = Math.max(...Object.values(stack.layers).map((l) => l.zUm + l.thicknessUm), 1);
  const oxideTop = metalTop + (stack.passivation?.thicknessUm ?? 1);
  const subT = stack.substrate.thicknessUm;
  const kappaSub = stack.substrate.resistivityOhmCm > 0 ? 100 / stack.substrate.resistivityOhmCm : 0;
  // The on-chip ground a single-ended port returns to: the metal of the ground net, and guard rings.
  const portNets = new Set(ports.flatMap((p) => [p.plus, p.minus]).map((nm) => layout.pins.find((q) => q.name === nm || q.net === nm)?.net ?? nm));
  const groundNets = new Set(opts.groundNet ? [opts.groundNet] : layout.pins.map((q) => q.net).filter((nt) => GROUND_NET.test(nt) && !portNets.has(nt)));
  const groundShapes = solver === "fasthenry" ? [] : flattenLayout(layout).shapes.filter((sh) => LAYER[sh.layer]?.kind === "metal" && sh.role !== "fill" && sh.role !== "keepout" && ((sh.net && groundNets.has(sh.net)) || sh.role === "guard")).map((sh) => {
    const l = stackLayer(pdk, sh.layer, stack);
    return { layer: sh.layer, net: sh.net, x1: um(sh.x1), y1: um(sh.y1), x2: um(sh.x2), y2: um(sh.y2), z: l.zUm, t: l.thicknessUm };
  });
  // With no on-chip ground, a port to ground would return through a contact on the silicon, whose
  // spreading resistance (kilohms on a few-micron pad) leaves the port all but open: drive each
  // conductor between its ends instead, as FastHenry does.
  if (!opts.ports?.length && solver !== "fasthenry" && !groundShapes.length && ports.every((p) => p.minus === "ground")) {
    const pairs = pinPairPorts(layout, pdk);
    if (pairs.length) {
      ports = pairs;
      notes.push(`No on-chip ground: each port is between a conductor's two ends (${ports.map((p) => `${p.plus}→${p.minus}`).join(", ")}), as FastHenry's, since a port to a contact on the silicon would see kilohms of spreading resistance. Add a ground ring or a ground pin beside the device for ports to ground.`);
    }
  }
  const n = ports.length;
  const touchstone = `${name}.s${n}p`;
  const refNotes = new Set<string>();
  /**
   * The bottom of the conductor stack under a pin, µm: from the pin's layer down through every metal
   * and via that touches the one above it over the port's footprint. A vertical port ends there, not
   * on the pin's own layer, so it never runs through the pin's own vias and lower metal (which would
   * short it).
   */
  const stackBottom = (x1: number, y1: number, x2: number, y2: number, zTop: number): number => {
    let z = zTop;
    for (;;) {
      let next = z;
      for (const s of solids) {
        if (Math.abs(s.z + s.t - z) > 1e-6 || s.z >= z) continue;
        const xs = s.points.map((q) => q[0]), ys = s.points.map((q) => q[1]);
        if (Math.min(...xs) < x2 && Math.max(...xs) > x1 && Math.min(...ys) < y2 && Math.max(...ys) > y1) next = Math.min(next, s.z);
      }
      if (next === z) return z;
      z = next;
    }
  };
  /**
   * A port's geometry, µm. Between two pins: a horizontal strip from one to the other. To ground: a
   * short lumped port from the nearest on-chip ground conductor to the pin (vertical when it lies
   * under or over the pin, else horizontal at the pin's height with a PEC bridge into the ground
   * metal when they are not in line), or, with no on-chip ground, a vertical port from a contact pad
   * on the silicon surface (z = 0) up to the pin. The return side is `start`, the pin `stop`.
   */
  const portGeom = (p: EmPort): PortGeom => {
    const a = pinOf(layout, p.plus);
    const la = stackLayer(pdk, a.layer, stack);
    const ax = um((a.x1 + a.x2) / 2), ay = um((a.y1 + a.y2) / 2);
    const hw = Math.max(0.5, Math.min(um(a.x2 - a.x1), um(a.y2 - a.y1)) / 2);
    if (p.minus === "ground") {
      const px1 = ax - hw, px2 = ax + hw, py1 = ay - hw, py2 = ay + hw;
      let best: (typeof groundShapes)[number] | null = null, bd = Infinity, bz = Infinity;
      for (const g of groundShapes) {
        if (g.net && g.net === a.net) continue;
        const sameZ = g.z < la.zUm + la.thicknessUm && la.zUm < g.z + g.t;
        const dx = Math.max(0, g.x1 - px2, px1 - g.x2), dy = Math.max(0, g.y1 - py2, py1 - g.y2);
        if (sameZ && dx === 0 && dy === 0) continue;
        const d = Math.hypot(dx, dy), dz = Math.abs(g.z - la.zUm);
        if (d < bd - 1e-9 || (Math.abs(d - bd) <= 1e-9 && dz < bz)) (best = g), (bd = d), (bz = dz);
      }
      if (!best) {
        const pad = hw + Math.max(1, hw);
        const spreadK = kappaSub > 0 ? 1 / (4 * kappaSub * pad * 1e-6) / 1e3 : Infinity;
        refNotes.add(`No on-chip ground conductor near ${p.plus}: its port returns to a contact on the silicon surface under it (z = 0), whose spreading resistance (${Number.isFinite(spreadK) ? `about ${spreadK.toPrecision(2)} kΩ` : "no limit on undoped silicon"}) is in series with the port, so it reads nearly open. Add a ground ring or a ground pin beside the device, or give a port between the pins.`);
        return { start: [ax - hw, ay - hw, 0], stop: [ax + hw, ay + hw, stackBottom(ax - hw, ay - hw, ax + hw, ay + hw, la.zUm)], dir: "z", bridge: { start: [ax - pad, ay - pad, 0], stop: [ax + pad, ay + pad, 0] }, reference: "a contact on the silicon surface" };
      }
      const g = best;
      const reference = `${g.net ?? "the guard ring"} on ${LAYER[g.layer].label}`;
      refNotes.add(`Ports to ground return to the on-chip ground (${reference}) by the shortest local path, not through the wafer.`);
      if (bd === 0) {
        // Under (or over) the pin: a vertical port where they overlap.
        const ox1 = Math.max(px1, g.x1), ox2 = Math.min(px2, g.x2), oy1 = Math.max(py1, g.y1), oy2 = Math.min(py2, g.y2);
        const cx0 = (ox1 + ox2) / 2, cy0 = (oy1 + oy2) / 2, h = Math.max(0.05, Math.min(hw, (ox2 - ox1) / 2, (oy2 - oy1) / 2));
        const below = g.z + g.t <= la.zUm;
        return below
          ? { start: [cx0 - h, cy0 - h, g.z + g.t], stop: [cx0 + h, cy0 + h, Math.max(g.z + g.t, stackBottom(cx0 - h, cy0 - h, cx0 + h, cy0 + h, la.zUm))], dir: "z", reference }
          : { start: [cx0 - h, cy0 - h, g.z], stop: [cx0 + h, cy0 + h, la.zUm + la.thicknessUm], dir: "z", reference };
      }
      // Beside it: a horizontal port at the pin's height across the gap, along the axis the gap is widest.
      const dx = Math.max(g.x1 - px2, px1 - g.x2), dy = Math.max(g.y1 - py2, py1 - g.y2);
      const z0p = la.zUm, z1p = la.zUm + la.thicknessUm;
      const zLo = Math.min(z0p, g.z), zHi = Math.max(z1p, g.z + g.t);
      const sameZ = g.z <= z0p + 1e-9 && g.z + g.t >= z1p - 1e-9;
      if (dx >= dy) {
        const right = g.x1 >= px2;
        const xg = right ? g.x1 : g.x2, xp = right ? px2 : px1;
        const inLine = ay - hw >= g.y1 && ay + hw <= g.y2;
        const depth = Math.min(2 * hw, g.x2 - g.x1);
        const yg = Math.min(Math.max(ay, g.y1 + Math.min(hw, (g.y2 - g.y1) / 2)), g.y2 - Math.min(hw, (g.y2 - g.y1) / 2));
        const geom: PortGeom = { start: [xg, ay - hw, z0p], stop: [xp, ay + hw, z1p], dir: "x", reference };
        if (!(sameZ && inLine)) geom.bridge = { start: [right ? xg : xg - depth, Math.min(ay - hw, yg - hw), zLo], stop: [right ? xg + depth : xg, Math.max(ay + hw, yg + hw), zHi] };
        return geom;
      }
      const up = g.y1 >= py2;
      const yg0 = up ? g.y1 : g.y2, yp = up ? py2 : py1;
      const inLine = ax - hw >= g.x1 && ax + hw <= g.x2;
      const depth = Math.min(2 * hw, g.y2 - g.y1);
      const xg = Math.min(Math.max(ax, g.x1 + Math.min(hw, (g.x2 - g.x1) / 2)), g.x2 - Math.min(hw, (g.x2 - g.x1) / 2));
      const geom: PortGeom = { start: [ax - hw, yg0, z0p], stop: [ax + hw, yp, z1p], dir: "y", reference };
      if (!(sameZ && inLine)) geom.bridge = { start: [Math.min(ax - hw, xg - hw), up ? yg0 : yg0 - depth, zLo], stop: [Math.max(ax + hw, xg + hw), up ? yg0 + depth : yg0, zHi] };
      return geom;
    }
    const b = pinOf(layout, p.minus);
    const lb = stackLayer(pdk, b.layer, stack);
    const bx = um((b.x1 + b.x2) / 2), by = um((b.y1 + b.y2) / 2);
    const dir = Math.abs(bx - ax) >= Math.abs(by - ay) ? ("x" as const) : ("y" as const);
    const z = la.zUm, t = la.thicknessUm;
    const zLo = Math.min(la.zUm, lb.zUm), zHi = Math.max(la.zUm + la.thicknessUm, lb.zUm + lb.thicknessUm);
    const sameZ = Math.abs(la.zUm - lb.zUm) < 1e-6 && Math.abs(la.thicknessUm - lb.thicknessUm) < 1e-6;
    // Keep the lumped port as a narrow strip (2*hw) along `dir` at the plus pin's transverse axis;
    // when the minus pin is offset transversely or on another layer, route to it via a narrow PEC bridge
    // instead of expanding the port box across the full 2D (ax..bx, ay..by) rectangle.
    if (dir === "x") {
      const geom: PortGeom = { start: [Math.min(ax, bx), ay - hw, z], stop: [Math.max(ax, bx), ay + hw, z + t], dir, reference: p.minus };
      if (Math.abs(by - ay) > 1e-3 || !sameZ) {
        geom.bridge = { start: [bx - hw, Math.min(ay, by) - hw, zLo], stop: [bx + hw, Math.max(ay, by) + hw, zHi] };
      }
      return geom;
    }
    const geom: PortGeom = { start: [ax - hw, Math.min(ay, by), z], stop: [ax + hw, Math.max(ay, by), z + t], dir, reference: p.minus };
    if (Math.abs(bx - ax) > 1e-3 || !sameZ) {
      geom.bridge = { start: [Math.min(ax, bx) - hw, by - hw, zLo], stop: [Math.max(ax, bx) + hw, by + hw, zHi] };
    }
    return geom;
  };
  const zRef = z0;
  const mixedZ0 = ports.some((p) => (p.z0 ?? z0) !== z0);

  if (solver === "openems") {
    const mesh = opts.meshUm ?? 10;
    const geom = ports.map((p) => ({ name: p.name, z0: p.z0 ?? z0, ...portGeom(p) }));
    const bridges = geom.flatMap((g) => (g.bridge ? [g.bridge] : []));
    const py = [
      `# openEMS deck for ${layout.name} (${pdk.manifest.name}), written by Latchworks.`,
      `# Run: python3 ${name}_openems.py   (needs openEMS with its Python modules CSXCAD and openEMS)`,
      `# Each port is excited in turn; the S-parameters go to ${touchstone} next to this file,`,
      `# each port measured against its own z0 and renormalised to ${zRef} ohm for the file.`,
      "import os",
      "import numpy as np",
      "from CSXCAD import ContinuousStructure",
      "from openEMS import openEMS",
      "",
      "UNIT = 1e-6  # coordinates in um",
      `F_START, F_STOP, N_FREQ = ${num(fStartGhz * 1e9)}, ${num(fStopGhz * 1e9)}, ${points}`,
      `MESH_MAX = ${mesh}`,
      `Z_REF = ${zRef}`,
      `BOX = ${JSON.stringify([box.x1, box.y1, box.x2, box.y2])}`,
      `SUBSTRATE = dict(t=${subT}, er=${stack.substrate.er}, kappa=${num(kappaSub)})`,
      `OXIDE = dict(top=${num(oxideTop)}, er=${stack.oxideEr})`,
      `AIR_ABOVE = ${Math.max(200, margin)}`,
      "# layer, z bottom, thickness, conductivity S/m, outline [[x, y], ...]",
      "SOLIDS = [",
      ...solids.map((sd) => `    (${JSON.stringify(sd.layer)}, ${num(sd.z)}, ${num(sd.t)}, ${num(sd.sigma)}, ${JSON.stringify(sd.points)}),`),
      "]",
      "# Each port runs from its return (start) to its pin (stop): the on-chip ground, or a contact on the silicon.",
      "PORTS = [",
      ...geom.map((g) => `    dict(name=${JSON.stringify(g.name)}, z0=${g.z0}, start=${JSON.stringify(g.start.map(num))}, stop=${JSON.stringify(g.stop.map(num))}, dir=${JSON.stringify(g.dir)}),`),
      "]",
      "# PEC bridges from a port to its ground metal, and contact pads on the silicon",
      "BRIDGES = [",
      ...bridges.map((b) => `    (${JSON.stringify(b.start.map(num))}, ${JSON.stringify(b.stop.map(num))}),`),
      "]",
      "HERE = os.path.dirname(os.path.abspath(__file__))",
      "",
      "",
      "def build(excite):",
      "    fdtd = openEMS(NrTS=300000, EndCriteria=1e-4)",
      "    fdtd.SetGaussExcite((F_START + F_STOP) / 2, (F_STOP - F_START) / 2)",
      "    # PEC under the substrate (the backside), absorbing everywhere else",
      "    fdtd.SetBoundaryCond(['PML_8', 'PML_8', 'PML_8', 'PML_8', 'PEC', 'PML_8'])",
      "    csx = ContinuousStructure()",
      "    fdtd.SetCSX(csx)",
      "    mesh = csx.GetGrid()",
      "    mesh.SetDeltaUnit(UNIT)",
      "    x1, y1, x2, y2 = BOX",
      "    sub = csx.AddMaterial('substrate', epsilon=SUBSTRATE['er'], kappa=SUBSTRATE['kappa'])",
      "    sub.AddBox([x1, y1, -SUBSTRATE['t']], [x2, y2, 0], priority=1)",
      "    ox = csx.AddMaterial('oxide', epsilon=OXIDE['er'])",
      "    ox.AddBox([x1, y1, 0], [x2, y2, OXIDE['top']], priority=1)",
      "    mats = {}",
      "    xs, ys, zs = {x1, x2}, {y1, y2}, {-SUBSTRATE['t'], 0, OXIDE['top'], OXIDE['top'] + AIR_ABOVE}",
      "    for layer, z, t, sigma, pts in SOLIDS:",
      "        if layer not in mats:",
      "            mats[layer] = csx.AddMaterial(layer, kappa=sigma)",
      "        p = np.array(pts, dtype=float).T",
      "        mats[layer].AddLinPoly(points=p, norm_dir='z', elevation=z, length=t, priority=10)",
      "        xs.update(p[0]); ys.update(p[1]); zs.update([z, z + t])",
      "        delta_um = (1.0 / np.sqrt(np.pi * F_STOP * 4e-7 * np.pi * sigma)) * 1e6 if sigma > 0 else float('inf')",
      "        if t > 0.25 and t > delta_um:",
      "            h = min(t / 3.0, max(t / 10.0, delta_um / 3.0))",
      "            zs.update([z + h, z + t - h])",
      "            if t - 2.0 * h > 2.5 * h:",
      "                zs.add(z + 0.5 * t)",
      "    if BRIDGES:",
      "        pec = csx.AddMetal('port_ground')",
      "        for a, b in BRIDGES:",
      "            pec.AddBox(a, b, priority=15)",
      "            xs.update([a[0], b[0]]); ys.update([a[1], b[1]]); zs.update([a[2], b[2]])",
      "    ports = []",
      "    for k, pt in enumerate(PORTS):",
      "        ports.append(fdtd.AddLumpedPort(k + 1, pt['z0'], pt['start'], pt['stop'], pt['dir'], excite=1.0 if k == excite else 0, priority=20))",
      "        xs.update([pt['start'][0], pt['stop'][0]]); ys.update([pt['start'][1], pt['stop'][1]]); zs.update([pt['start'][2], pt['stop'][2]])",
      "    mesh.AddLine('x', sorted(xs)); mesh.AddLine('y', sorted(ys)); mesh.AddLine('z', sorted(zs))",
      "    mesh.SmoothMeshLines('x', MESH_MAX, 1.4)",
      "    mesh.SmoothMeshLines('y', MESH_MAX, 1.4)",
      "    mesh.SmoothMeshLines('z', MESH_MAX, 1.4)",
      "    return fdtd, ports",
      "",
      "",
      "def main():",
      "    f = np.linspace(F_START, F_STOP, N_FREQ)",
      "    n = len(PORTS)",
      "    z0 = np.array([pt['z0'] for pt in PORTS], dtype=float)",
      "    s = np.zeros((len(f), n, n), dtype=complex)",
      "    for e in range(n):",
      "        fdtd, ports = build(e)",
      "        d = os.path.join(HERE, 'sim', 'port%d' % (e + 1))",
      "        fdtd.Run(d, cleanup=True)",
      "        # Each port's waves against its own reference impedance",
      "        for k, p in enumerate(ports):",
      "            p.CalcPort(d, f, ref_impedance=z0[k])",
      "        for k, p in enumerate(ports):",
      "            s[:, k, e] = p.uf_ref / ports[e].uf_inc",
      "    # Z = D (I + S)(I - S)^-1 D with D = diag(sqrt(z0)), then S again against Z_REF on every port",
      "    if np.any(z0 != Z_REF):",
      "        D = np.diag(np.sqrt(z0))",
      "        I = np.eye(n)",
      "        for i in range(len(f)):",
      "            Z = D @ (I + s[i]) @ np.linalg.inv(I - s[i]) @ D",
      "            s[i] = (Z - Z_REF * I) @ np.linalg.inv(Z + Z_REF * I)",
      `    with open(os.path.join(HERE, ${JSON.stringify(touchstone)}), 'w') as out:`,
      `        out.write('! ${layout.name}: openEMS, written by Latchworks\\n')`,
      "        out.write('# HZ S RI R %g\\n' % Z_REF)",
      "        for i, fi in enumerate(f):",
      "            vals = []",
      "            # Touchstone 1.1 orders 2-ports by column (S11 S21 S12 S22), others row by row",
      "            order = [(0, 0), (1, 0), (0, 1), (1, 1)] if n == 2 else [(r, c) for r in range(n) for c in range(n)]",
      "            for r, c in order:",
      "                vals += ['%.9g' % s[i, r, c].real, '%.9g' % s[i, r, c].imag]",
      "            out.write('%.9g ' % fi + ' '.join(vals) + '\\n')",
      "",
      "",
      "if __name__ == '__main__':",
      "    main()",
      "",
    ];
    // The deck openEMS runs: CSXCAD XML, one per excited port (core/em-openems.ts); the Python
    // script beside it builds the same structure for anyone who wants to change it in Python.
    const deck: OpenEmsDeck = {
      unit: 1e-6,
      fStartHz: fStartGhz * 1e9,
      fStopHz: fStopGhz * 1e9,
      boundary: ["PML_8", "PML_8", "PML_8", "PML_8", "PEC", "PML_8"],
      materials: [
        { name: "substrate", epsilon: stack.substrate.er, kappa: kappaSub, primitives: [{ kind: "box", start: [box.x1, box.y1, -subT], stop: [box.x2, box.y2, 0], priority: 1 }] },
        { name: "oxide", epsilon: stack.oxideEr, primitives: [{ kind: "box", start: [box.x1, box.y1, 0], stop: [box.x2, box.y2, oxideTop], priority: 1 }] },
        ...[...new Set(solids.map((sd) => sd.layer))].map((layer) => {
          const own = solids.filter((sd) => sd.layer === layer);
          return { name: layer, kappa: own[0].sigma, primitives: own.map((sd) => ({ kind: "linpoly" as const, points: sd.points, elevation: sd.z, length: sd.t, priority: 10 })) };
        }),
        ...(bridges.length ? [{ name: "port_ground", pec: true, primitives: bridges.map((b) => ({ kind: "box" as const, start: b.start as [number, number, number], stop: b.stop as [number, number, number], priority: 15 })) }] : []),
      ],
      ports: geom.map((g, k) => ({ number: k + 1, name: g.name, z0: g.z0, start: g.start as [number, number, number], stop: g.stop as [number, number, number], dir: g.dir })),
      mesh: { x: [], y: [], z: [] },
      maxTimesteps: 300000,
      endCriteria: 1e-4,
    };
    const air = oxideTop + Math.max(200, margin);
    const lx = [box.x1, box.x2], ly = [box.y1, box.y2], lz = [-subT, 0, oxideTop, air];
    const fStopHz = fStopGhz * 1e9;
    for (const sd of solids) {
      for (const [x, y] of sd.points) lx.push(x), ly.push(y);
      lz.push(sd.z, sd.z + sd.t);
      // Subdivide metal thickness when thicker than skin depth at fStop so volumetric Kappa resolves skin effect.
      const deltaUm = sd.sigma > 0 ? skinDepth(fStopHz, sd.sigma) * 1e6 : Infinity;
      if (sd.t > 0.25 && sd.t > deltaUm) {
        const h = Math.min(sd.t / 3, Math.max(sd.t / 10, deltaUm / 3));
        lz.push(sd.z + h, sd.z + sd.t - h);
        if (sd.t - 2 * h > 2.5 * h) lz.push(sd.z + 0.5 * sd.t);
      }
    }
    for (const g of geom) lx.push(g.start[0], g.stop[0]), ly.push(g.start[1], g.stop[1]), lz.push(g.start[2], g.stop[2]);
    for (const b of bridges) lx.push(b.start[0], b.stop[0]), ly.push(b.start[1], b.stop[1]), lz.push(b.start[2], b.stop[2]);
    deck.mesh = { x: smoothMeshLines(lx, mesh), y: smoothMeshLines(ly, mesh), z: smoothMeshLines(lz, mesh) };
    const cells = (deck.mesh.x.length - 1) * (deck.mesh.y.length - 1) * (deck.mesh.z.length - 1);
    for (const p of deck.ports) files.push({ name: `${name}_p${p.number}.xml`, content: openEmsDeckXml(deck, p.number) });
    files.push({ name: `${name}_openems.py`, content: py.join("\n") });
    command = ["openEMS", `${name}_p1.xml`];
    steps = deck.ports.map((p) => ({ tool: "openems" as const, args: [`${name}_p${p.number}.xml`, "--disable-dumps"] }));
    output = probeName(1, 1, "u");
    outputFiles = openEmsProbeFiles(n);
    for (const p of ports) for (const pin of [p.plus, p.minus]) if (pin !== "ground" && !terminals.includes(pin)) terminals.push(pin);
    notes.push(`openEMS runs ${n} deck${n === 1 ? "" : "s"} (${n === 1 ? "" : "one per excited port, "}${name}_p<k>.xml) on a ${deck.mesh.x.length - 1}×${deck.mesh.y.length - 1}×${deck.mesh.z.length - 1} mesh (${cells.toLocaleString("en-US")} cells); ${name}_openems.py builds the same structure in Python.`);
    if (cells > 20e6) notes.push(`The mesh has ${(cells / 1e6).toFixed(0)} million cells: the run needs several GB and hours. Raise the mesh step or cut the margin.`);
    if (ports.some((p) => p.minus !== "ground")) notes.push("A port between two pins measures the impedance between them; the Touchstone file refers each pin to ground with that impedance floating between them, so it holds no path from a pin to ground.");
    notes.push(...refNotes);
    notes.push(`The substrate is lossy (${stack.substrate.resistivityOhmCm} Ω·cm) over a PEC backside.`);
    if (mixedZ0) notes.push(`The ports have their own reference impedances (${geom.map((g) => g.z0).join(", ")} Ω): each is measured against its own, and the Touchstone file is renormalised to ${zRef} Ω.`);
  } else if (solver === "palace") {
    const mesh = opts.meshUm ?? 20;
    const geom = ports.map((p, i) => ({ name: p.name, index: i + 1, attribute: 100 + i + 1, z0: p.z0 ?? z0, ...portGeom(p) }));
    const bridges = geom.flatMap((g) => (g.bridge ? [g.bridge] : []));
    // One boundary attribute per conductor layer, so each skin gets its own conductivity and thickness.
    const layers = [...new Set(solids.map((sd) => sd.layer))];
    const layerAttr = Object.fromEntries(layers.map((l, i) => [l, 20 + i]));
    const geometry = {
      cell: layout.name,
      pdk: pdk.id,
      unitM: 1e-6,
      box,
      meshMaxUm: mesh,
      substrate: { thicknessUm: subT, er: stack.substrate.er, conductivitySm: kappaSub, attribute: 1 },
      oxide: { topUm: oxideTop, er: stack.oxideEr, attribute: 2 },
      air: { aboveUm: Math.max(200, margin), attribute: 3 },
      metalAttributes: layerAttr,
      backsideAttribute: 11,
      farFieldAttribute: 12,
      portGroundAttribute: 13,
      solids: solids.map((sd) => ({ layer: sd.layer, attribute: layerAttr[sd.layer], zUm: sd.z, thicknessUm: sd.t, conductivitySm: sd.sigma, points: sd.points })),
      bridges,
      ports: geom,
    };
    const step = (fStopGhz - fStartGhz) / Math.max(1, points - 1);
    const conductivity = layers.map((l) => {
      const own = solids.filter((sd) => sd.layer === l);
      // A conductor's volume is cut out of the mesh, so its skin carries its current, each face with
      // Palace's finite-thickness impedance (External doubles Thickness, in mesh units, µm here; a
      // face's DC sheet conductance is then σ·Thickness). Thickness is set so the whole skin has the
      // conductor's own DC conductance: a metal's current runs along its top, bottom and sides
      // (skin 2A + P·t for area A and perimeter P), a via's up its sides (P per unit height). A bare
      // half thickness would leave the sides as extra metal: about 20 % too little resistance on a
      // trace five times as wide as it is thick.
      const area = own.reduce((a, sd) => a + polygonArea(sd.points), 0);
      const perim = own.reduce((a, sd) => a + polygonPerimeter(sd.points), 0);
      const t = own[0].t;
      const raw = LAYER[l]?.kind === "metal"
        ? (2 * area + perim * t > 0 ? (area * t) / (2 * area + perim * t) : t / 2)
        : (perim > 0 ? area / perim : t / 2);
      const thickness = raw > 0 ? raw : t / 2;
      return { Attributes: [layerAttr[l]], Conductivity: num(own[0].sigma), Permeability: 1.0, Thickness: num(thickness), External: true };
    });
    const config = {
      Problem: { Type: "Driven", Verbose: 2, Output: "postpro" },
      Model: { Mesh: "geometry.msh", L0: 1e-6 },
      Domains: {
        Materials: [
          { Attributes: [1], Permeability: 1.0, Permittivity: stack.substrate.er, Conductivity: kappaSub },
          { Attributes: [2], Permeability: 1.0, Permittivity: stack.oxideEr },
          { Attributes: [3], Permeability: 1.0, Permittivity: 1.0 },
        ],
      },
      Boundaries: {
        // The backside (and any port bridge or contact pad) is a perfect conductor; every metal and
        // via is a finite-conductivity surface (its volume is cut out of the dielectric).
        PEC: { Attributes: bridges.length ? [11, 13] : [11] },
        Conductivity: conductivity,
        Absorbing: { Attributes: [12], Order: 1 },
        LumpedPort: geom.map((g, i) => ({ Index: g.index, R: g.z0, Excitation: i === 0 ? true : false, Attributes: [g.attribute], Direction: `${g.stop[AXIS[g.dir]] >= g.start[AXIS[g.dir]] ? "+" : "-"}${g.dir.toUpperCase()}` })),
      },
      Solver: {
        Order: 2,
        Driven: { MinFreq: num(fStartGhz), MaxFreq: num(fStopGhz), FreqStep: num(step), SaveStep: 0 },
        Linear: { Type: "Default", KSPType: "GMRES", Tol: 1e-8, MaxIts: 400 },
      },
    };
    const meshPy = [
      `# Gmsh mesh for the Palace deck of ${layout.name}, written by Latchworks.`,
      "# Run: python3 mesh.py   (needs Gmsh's Python module: pip install gmsh); writes geometry.msh",
      "import json, os",
      "import gmsh",
      "",
      "HERE = os.path.dirname(os.path.abspath(__file__))",
      "g = json.load(open(os.path.join(HERE, 'geometry.json')))",
      "gmsh.initialize()",
      "gmsh.model.add(g['cell'])",
      "occ = gmsh.model.occ",
      "x1, y1, x2, y2 = g['box']['x1'], g['box']['y1'], g['box']['x2'], g['box']['y2']",
      "ts, top, air = g['substrate']['thicknessUm'], g['oxide']['topUm'], g['air']['aboveUm']",
      "sub = occ.addBox(x1, y1, -ts, x2 - x1, y2 - y1, ts)",
      "ox = occ.addBox(x1, y1, 0, x2 - x1, y2 - y1, top)",
      "airv = occ.addBox(x1, y1, top, x2 - x1, y2 - y1, air)",
      "",
      "",
      "def rect(c):",
      "    pts = [occ.addPoint(*q) for q in c]",
      "    lines = [occ.addLine(pts[i], pts[(i + 1) % 4]) for i in range(4)]",
      "    return occ.addPlaneSurface([occ.addCurveLoop(lines)])",
      "",
      "",
      "metals = []  # (attribute, (3, tag))",
      "for s in g['solids']:",
      "    pts = [occ.addPoint(x, y, s['zUm']) for x, y in s['points']]",
      "    lines = [occ.addLine(pts[i], pts[(i + 1) % len(pts)]) for i in range(len(pts))]",
      "    surf = occ.addPlaneSurface([occ.addCurveLoop(lines)])",
      "    ext = occ.extrude([(2, surf)], 0, 0, s['thicknessUm'])",
      "    metals += [(s['attribute'], e) for e in ext if e[0] == 3]",
      "# PEC bridges to the on-chip ground (boxes), contact pads on the silicon (sheets)",
      "bridges = []",
      "for b in g['bridges']:",
      "    lo = [min(b['start'][i], b['stop'][i]) for i in range(3)]",
      "    hi = [max(b['start'][i], b['stop'][i]) for i in range(3)]",
      "    d = [hi[i] - lo[i] for i in range(3)]",
      "    if min(d) > 1e-9:",
      "        bridges.append((3, occ.addBox(lo[0], lo[1], lo[2], d[0], d[1], d[2])))",
      "    else:",
      "        k = d.index(min(d))",
      "        u, v = [i for i in range(3) if i != k]",
      "        c = []",
      "        for (a, b2) in [(lo[u], lo[v]), (hi[u], lo[v]), (hi[u], hi[v]), (lo[u], hi[v])]:",
      "            q = list(lo)",
      "            q[u], q[v] = a, b2",
      "            c.append(tuple(q))",
      "        bridges.append((2, rect(c)))",
      "ports = []",
      "for p in g['ports']:",
      "    (a, b) = (p['start'], p['stop'])",
      "    if p['dir'] == 'z':",
      "        xm = (a[0] + b[0]) / 2",
      "        c = [(xm, a[1], a[2]), (xm, b[1], a[2]), (xm, b[1], b[2]), (xm, a[1], b[2])]",
      "    else:",
      "        zm = (a[2] + b[2]) / 2",
      "        c = [(a[0], a[1], zm), (b[0], a[1], zm), (b[0], b[1], zm), (a[0], b[1], zm)]",
      "    ports.append((p['attribute'], rect(c)))",
      "# Fragment everything so touching solids share their faces",
      "dielectrics = [(3, sub), (3, ox), (3, airv)]",
      "tools = [e for _, e in metals] + bridges + [(2, s) for _, s in ports]",
      "out, out_map = occ.fragment(dielectrics, tools)",
      "occ.synchronize()",
      "n_d, n_m, n_b = len(dielectrics), len(metals), len(bridges)",
      "vol_of = lambda i: [e[1] for e in out_map[i] if e[0] == 3]",
      "by_attr = {}",
      "for k, (attr, _) in enumerate(metals):",
      "    by_attr.setdefault(attr, set()).update(vol_of(n_d + k))",
      "metal_vols = set().union(*by_attr.values()) if by_attr else set()",
      "bridge_vols = set(t for k in range(n_b) for t in vol_of(n_d + n_m + k)) - metal_vols",
      "sheets = [e[1] for k in range(n_b) for e in out_map[n_d + n_m + k] if e[0] == 2]",
      "removed = metal_vols | bridge_vols",
      "for i, attr in enumerate([g['substrate']['attribute'], g['oxide']['attribute'], g['air']['attribute']]):",
      "    vols = [v for v in vol_of(i) if v not in removed]",
      "    gmsh.model.addPhysicalGroup(3, vols, attr)",
      "# The conductors leave the mesh; each layer's skin carries its own attribute (a finite-conductivity",
      "# surface in config.json), the bridges' skins the PEC one. A face two conductors share is inside metal.",
      "skins = {}",
      "groups = list(by_attr.items()) + ([(g['portGroundAttribute'], bridge_vols)] if bridge_vols else [])",
      "for attr, vols in groups:",
      "    skins[attr] = set(abs(s[1]) for s in gmsh.model.getBoundary([(3, v) for v in vols], oriented=False)) if vols else set()",
      "count = {}",
      "for faces in skins.values():",
      "    for f in faces:",
      "        count[f] = count.get(f, 0) + 1",
      "# A port sheet's pieces inside a conductor (a port between two pins starts on their metal) leave with it.",
      "def in_conductor(f):",
      "    c = occ.getCenterOfMass(2, f)",
      "    for v in removed:",
      "        b = gmsh.model.getBoundingBox(3, v)",
      "        if all(b[i] - 1e-9 <= c[i] <= b[i + 3] + 1e-9 for i in range(3)) and gmsh.model.isInside(3, v, list(c)) > 0:",
      "            return True",
      "    return False",
      "port_faces = []",
      "for k, (attr, _) in enumerate(ports):",
      "    faces = [e[1] for e in out_map[n_d + n_m + n_b + k] if e[0] == 2]",
      "    port_faces.append((attr, [f for f in faces if not in_conductor(f)]))",
      "gmsh.model.removeEntities([(3, v) for v in removed])",
      "for attr, faces in skins.items():",
      "    keep = sorted(f for f in faces if count[f] == 1)",
      "    if attr == g['portGroundAttribute']:",
      "        keep += sheets",
      "    if keep:",
      "        gmsh.model.addPhysicalGroup(2, keep, attr)",
      "if sheets and not bridge_vols:",
      "    gmsh.model.addPhysicalGroup(2, sheets, g['portGroundAttribute'])",
      "for attr, faces in port_faces:",
      "    gmsh.model.addPhysicalGroup(2, faces, attr)",
      "outer = gmsh.model.getBoundary([(3, v) for i in range(n_d) for v in vol_of(i) if v not in removed], oriented=False)",
      "eps = 1e-6",
      "back, far = [], []",
      "for d, t in outer:",
      "    bb = gmsh.model.getBoundingBox(2, abs(t))",
      "    if abs(bb[2] + ts) < eps and abs(bb[5] + ts) < eps:",
      "        back.append(abs(t))",
      "    elif min(abs(bb[0] - x1), abs(bb[3] - x2), abs(bb[1] - y1), abs(bb[4] - y2)) < eps or abs(bb[5] - top - air) < eps:",
      "        far.append(abs(t))",
      "gmsh.model.addPhysicalGroup(2, back, g['backsideAttribute'])",
      "gmsh.model.addPhysicalGroup(2, far, g['farFieldAttribute'])",
      "gmsh.option.setNumber('Mesh.MeshSizeMax', g['meshMaxUm'])",
      "gmsh.option.setNumber('Mesh.MshFileVersion', 2.2)",
      "gmsh.model.mesh.generate(3)",
      "gmsh.write(os.path.join(HERE, 'geometry.msh'))",
      "gmsh.finalize()",
      "",
    ];
    files.push({ name: "geometry.json", content: JSON.stringify(geometry, null, 1) + "\n" });
    files.push({ name: "config.json", content: JSON.stringify(config, null, 2) + "\n" });
    files.push({ name: "mesh.py", content: meshPy.join("\n") });
    command = ["sh", "-c", "python3 mesh.py && palace config.json"];
    output = "postpro/port-S.csv";
    notes.push("Palace solves each metal and via as a finite-conductivity surface (its conductivity and thickness from the stackup: the DC resistance and the skin effect), so the conductor loss and Q are in the result. Its S-parameters land in postpro/port-S.csv.");
    notes.push(...refNotes);
    if (n > 1) notes.push(`Palace excites port 1 only in this deck; for the full ${n}×${n} matrix set "Excitation" on each LumpedPort in turn (or an index per port in Palace 0.13+).`);
  } else {
    // FastHenry: the branches' oriented centerlines, joined at their ends.
    const x = extractRfParasitics(layout, pdk);
    const lines = [`* FastHenry deck for ${layout.name} (${pdk.manifest.name}), written by Latchworks`, ".units um", ""];
    const nodeAt = new Map<string, [number, number, number]>();
    let nn = 0, ne = 0;
    const node = (x0: number, y0: number, z0: number) => {
      const id = `N${++nn}`;
      lines.push(`${id} x=${num(x0)} y=${num(y0)} z=${num(z0)}`);
      return id;
    };
    const stopNode = new Map<string, string>();
    const seg = (a: string, b: string, w: number, h: number, sigma: number) => lines.push(`E${++ne} ${a} ${b} w=${num(w)} h=${num(h)} sigma=${num(sigma * 1e-6)} nwinc=5 nhinc=3`);
    for (const p of x.paths) {
      if (!p.segs.length) continue;
      const s0 = p.segs[0];
      const startP: [number, number, number] = nodeAt.get(p.from) ?? [um(s0.sx), um(s0.sy), s0.zUm + s0.tUm / 2];
      if (!stopNode.has(p.from)) {
        stopNode.set(p.from, node(...startP));
        nodeAt.set(p.from, startP);
      }
      let prev = stopNode.get(p.from)!;
      let prevP = startP;
      let prevW = s0.w / 1000, prevT = s0.tUm, prevSigma = stackLayer(pdk, s0.layer, stack).conductivitySm;
      // The path's via cuts (their resistance from core/pex-rf.ts) are shared by its layer changes:
      // a link of metal alone would leave them out (FastHenry's R on IHP's spiral came out 9 % low).
      const changes = p.segs.filter((sg, k) => k > 0 && sg.layer !== p.segs[k - 1].layer).length;
      const viaOhm = x.branches.find((b) => b.name === p.branch)?.viaOhm ?? 0;
      const viaEach = changes > 0 && viaOhm > 0 ? viaOhm / changes : 0;
      let prevLayer = s0.layer;
      p.segs.forEach((sg, k) => {
        const sigma = stackLayer(pdk, sg.layer, stack).conductivitySm;
        const a: [number, number, number] = [um(sg.sx), um(sg.sy), sg.zUm + sg.tUm / 2];
        const b: [number, number, number] = [um(sg.ex), um(sg.ey), sg.zUm + sg.tUm / 2];
        // A jump (a via, or the gap between overlapping pieces) as a short link of the narrower wire;
        // across a via, with the conductivity that gives it the cuts' resistance.
        const jump = Math.hypot(a[0] - prevP[0], a[1] - prevP[1], a[2] - prevP[2]);
        if (jump > 1e-3) {
          const na = node(...a);
          const w = Math.min(prevW, sg.w / 1000), h = Math.min(prevT, sg.tUm);
          const viaSigma = viaEach > 0 && sg.layer !== prevLayer ? (jump / (viaEach * w * h)) * 1e6 : 0;
          seg(prev, na, w, h, viaSigma > 0 ? viaSigma : Math.min(prevSigma, sigma));
          prev = na;
        }
        prevLayer = sg.layer;
        const last = k === p.segs.length - 1;
        const nb = last && stopNode.has(p.to) ? stopNode.get(p.to)! : node(...b);
        seg(prev, nb, sg.w / 1000, sg.tUm, sigma);
        prev = nb;
        prevP = b;
        prevW = sg.w / 1000;
        prevT = sg.tUm;
        prevSigma = sigma;
        if (last && !stopNode.has(p.to)) {
          stopNode.set(p.to, nb);
          nodeAt.set(p.to, b);
        }
      });
    }
    // Closed loops off the paths (guard rings) as shorted meshes: FastHenry solves their eddy current.
    for (const g of x.loops) {
      lines.push(`* ${g.name}: closed loop${g.net ? ` (${g.net})` : ""}, no port: its induced current is solved with the rest`);
      let first: string | null = null, prev: string | null = null;
      g.segs.forEach((sg, k) => {
        const sigma = stackLayer(pdk, sg.layer, stack).conductivitySm;
        const a = node(um(sg.sx), um(sg.sy), sg.zUm + sg.tUm / 2);
        if (prev) seg(prev, a, sg.w / 1000, sg.tUm, sigma);
        first ??= a;
        const b = k === g.segs.length - 1 ? first : node(um(sg.ex), um(sg.ey), sg.zUm + sg.tUm / 2);
        seg(a, b, sg.w / 1000, sg.tUm, sigma);
        prev = b;
      });
    }
    lines.push("");
    for (const p of ports) {
      const a = stopNode.get(p.plus), b = stopNode.get(p.minus);
      if (!a || !b) throw new Error(`FastHenry port ${p.name} needs two pins on one conductor (got ${p.plus} and ${p.minus}). Name the two ends of a coil or line.`);
      lines.push(`.external ${a} ${b} ${p.name}`);
    }
    // FastHenry reads ndec as a real number and steps while f <= 1.001·fmax: a whole ndec would
    // stop short of fmax (21 points over 0.1–20 GHz ended at 16.7 GHz), so it is written exact.
    const decades = Math.max(1e-6, Math.log10(fStopGhz / fStartGhz));
    lines.push(`.freq fmin=${num(fStartGhz * 1e9)} fmax=${num(fStopGhz * 1e9)} ndec=${num((points - 1) / decades)}`);
    lines.push(".end", "");
    files.push({ name: `${name}.inp`, content: lines.join("\n") });
    command = ["fasthenry", `${name}.inp`];
    steps = [{ tool: "fasthenry", args: [`${name}.inp`] }];
    output = "Zc.mat";
    for (const p of ports) for (const pin of [p.plus, p.minus]) if (!terminals.includes(pin)) terminals.push(pin);
    const mapped = networkAtTerminals(x.network, terminals);
    substrateNetwork = mapped.shunts;
    pinCapsFf = mapped.caps;
    for (const [pin, sh] of Object.entries(mapped.shunts)) substrateCFf[pin] = sh.cOxFf + sh.cShieldFf;
    notes.push("FastHenry gives the series R and L of each port's conductor (no capacitance); the report adds the RLCK extraction's shunts at each pin (oxide in series with the silicon, R_sub ∥ C_sub) and the inter-turn and underpass capacitance between the pins.");
    if (x.loops.length) notes.push(`${x.loops.map((g) => g.name).join(", ")}: closed loop${x.loops.length === 1 ? "" : "s"} around the wiring (a guard ring), in the deck as ${x.loops.length === 1 ? "a shorted mesh" : "shorted meshes"}, so FastHenry includes ${x.loops.length === 1 ? "its" : "their"} eddy current.`);
    notes.push(...x.notes);
  }
  const readme = [
    `EM extraction of ${layout.name} (${pdk.manifest.name}) with ${EM_SOLVERS.find((s) => s.id === solver)!.label}, ${fStartGhz}–${fStopGhz} GHz.`,
    `Ports: ${ports.map((p) => `${p.name} ${p.plus}→${p.minus}`).join(", ")}.`,
    `Run in this folder: ${command.join(" ")}`,
    `Result: ${output}. Load it back as a Touchstone model (Latchworks: Layout → Verify → RF / EM Extraction → Load result).`,
    ...notes,
    "",
  ];
  files.push({ name: "README.txt", content: readme.join("\n") });
  const summary = `${EM_SOLVERS.find((s) => s.id === solver)!.label} deck for ${layout.name}: ${files.length} files, ${n} port${n === 1 ? "" : "s"}, ${fStartGhz}–${fStopGhz} GHz. Run "${command.join(" ")}" in the folder, then load ${output}.`;
  return {
    solver, cell: layout.name, pdkId: pdk.id, ...(opts.job ? { job: opts.job } : {}), files, command, steps, runnable: steps.length > 0, output, outputs: outputFiles ?? [output],
    ports, terminals, substrateCFf, ...(substrateNetwork ? { substrateNetwork } : {}), ...(pinCapsFf ? { pinCapsFf } : {}), fStartGhz, fStopGhz, points, z0, notes, summary,
  };
}

const AXIS = { x: 0, y: 1, z: 2 } as const;
/** Nets an on-chip ground is recognised by when the job names none. */
const GROUND_NET = /^(?:[ad]?gnd|vss|ground|0)[!_a-z0-9]*$/i;

interface PortGeom {
  start: number[];
  stop: number[];
  dir: "x" | "y" | "z";
  /** A PEC box joining the port to its ground metal, or a contact pad on the silicon (zero thickness). */
  bridge?: { start: number[]; stop: number[] };
  /** What the port returns to, for the notes. */
  reference: string;
}

/**
 * The RLCK extraction's shunts and capacitors at a FastHenry job's terminals: what sits on a node
 * that is not a terminal (a centre tap's junction) is shared out among the terminals of the
 * branches that meet there. fF and Ω.
 */
export function networkAtTerminals(net: RfNetwork, terminals: string[]): { shunts: Record<string, EmShunt>; caps: { a: string; b: string; cFf: number }[] } {
  const isT = new Set(terminals);
  const near = (node: string): string[] => {
    if (isT.has(node)) return [node];
    const seen = new Set([node]);
    let front = [node];
    while (front.length) {
      const next: string[] = [];
      for (const n0 of front) for (const e of net.inductors) for (const [u, v] of [[e.a, e.b], [e.b, e.a]]) if (u === n0 && v !== "0" && !seen.has(v)) (seen.add(v), next.push(v));
      const hit = next.filter((n1) => isT.has(n1));
      if (hit.length) return hit;
      front = next;
    }
    return [];
  };
  const acc = new Map<string, { cOx: number; cSub: number; gSub: number; cSh: number }>();
  for (const sh of net.shunts) {
    const to = near(sh.node);
    for (const t of to) {
      const a = acc.get(t) ?? acc.set(t, { cOx: 0, cSub: 0, gSub: 0, cSh: 0 }).get(t)!;
      a.cOx += sh.cOx / to.length;
      a.cSub += sh.cSub / to.length;
      a.gSub += sh.gSub / to.length;
      a.cSh += sh.cShield / to.length;
    }
  }
  const shunts: Record<string, EmShunt> = {};
  for (const [t, a] of acc) shunts[t] = { cOxFf: a.cOx * 1e15, cSubFf: a.cSub * 1e15, rSubOhm: a.gSub > 0 ? 1 / a.gSub : Infinity, cShieldFf: a.cSh * 1e15 };
  const capAcc = new Map<string, number>();
  for (const c of net.caps) {
    const as = near(c.a), bs = near(c.b);
    for (const a of as) for (const b of bs) {
      if (a === b) continue;
      const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
      capAcc.set(key, (capAcc.get(key) ?? 0) + c.c / (as.length * bs.length));
    }
  }
  const caps = [...capAcc].map(([key, c]) => {
    const [a, b] = key.split("\u0000");
    return { a, b, cFf: c * 1e15 };
  });
  return { shunts, caps };
}

// ---------- results ----------

/**
 * S = D⁻¹(Z − Z_R)(Z + Z_R)⁻¹D with Z_R = diag(z0) and D = diag(√z0): one reference impedance for
 * every port, or one per port (the power waves openEMS's ports measure).
 */
export function zToS(z: Complex[][], z0: number | number[] = 50): Complex[][] {
  const n = z.length;
  const r = (i: number) => (Array.isArray(z0) ? z0[i] : z0);
  const minus = z.map((row, i) => row.map((c, j) => (i === j ? csub(c, cx(r(i))) : c)));
  const plusInv = invertComplex(z.map((row, i) => row.map((c, j) => (i === j ? cadd(c, cx(r(i))) : c))));
  const s = cmatmul(minus, plusInv);
  return s.map((row, i) => row.map((c, j) => {
    const k = Math.sqrt(r(j) / r(i));
    return cx(c.re * k, c.im * k);
  }));
}

/** FastHenry's impedance matrices as it wrote them: one n×n Z per frequency, and its ports. */
export interface FastHenryImpedance {
  /** Hz, as written. */
  freq: number[];
  /** Z[f][row][col], Ω. */
  z: Complex[][][];
  /** Each row's port: its name and the two nodes (lowercased by FastHenry), from the "Row k:" lines. */
  ports: { name: string; from: string; to: string }[];
}

/** A `%13.6lg %+13.6lgj` entry: the real part, the sign, the imaginary part's magnitude. */
const ZC_ENTRY = /([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|[-+]?(?:inf|nan))\s*([-+])\s*((?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|inf|nan)j/gi;

/**
 * Reads FastHenry's `Zc.mat`: "Row k: <from> to <to>, port name: <name>" lines, then one
 * "Impedance matrix for frequency = f n x n" block per frequency, each entry written as
 * `%13.6lg %+13.6lgj` (core/em-extract.ts fixtures hold real files).
 */
export function parseFastHenryImpedance(text: string): FastHenryImpedance {
  const freq: number[] = [];
  const z: Complex[][][] = [];
  const ports: FastHenryImpedance["ports"] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const row = /^\s*Row\s+(\d+):\s*([^\s,]+)\s+to\s+([^\s,]+)(?:\s*,\s*port name:\s*([^\s,]+))?/i.exec(lines[i]);
    if (row) {
      ports[Number(row[1]) - 1] = { name: row[4] ?? `P${row[1]}`, from: row[2], to: row[3] };
      continue;
    }
    if (/ADMITTANCE matrix for frequency/i.test(lines[i])) throw new Error("FastHenry wrote an admittance matrix (some conductors have no .external port), not an impedance matrix. Give every conductor a port, then run it again.");
    const h = /Impedance matrix for frequency\s*=\s*([-+0-9.eE]+)\s+(\d+)\s*x\s*(\d+)/i.exec(lines[i]);
    if (!h) continue;
    const f = Number(h[1]), rows = Number(h[2]), cols = Number(h[3]);
    if (rows !== cols) throw new Error(`FastHenry's matrix at ${f} Hz is ${rows}×${cols}, not square. Read the Zc.mat of a run with ports named by .external.`);
    const m: Complex[][] = [];
    for (let r = 0; r < rows; r++) {
      const line = lines[++i] ?? "";
      const vals = [...line.matchAll(ZC_ENTRY)].map((v) => ({ re: Number(v[1]), im: (v[2] === "-" ? -1 : 1) * Number(v[3]) }));
      if (vals.length !== cols) throw new Error(`FastHenry's matrix at ${f} Hz has ${vals.length} values in row ${r + 1}, not ${cols}. The file looks cut short: run FastHenry again.`);
      if (vals.some((v) => !Number.isFinite(v.re) || !Number.isFinite(v.im))) throw new Error(`FastHenry's matrix at ${f} Hz holds inf or nan: the geometry is degenerate (a zero-length or overlapping segment). Check the deck's segments, then run it again.`);
      m.push(vals);
    }
    freq.push(f);
    z.push(m);
  }
  if (!freq.length) throw new Error("No impedance matrix found. Pick FastHenry's Zc.mat (it starts each frequency with \"Impedance matrix for frequency = …\").");
  const n = z[0].length;
  if (z.some((m) => m.length !== n)) throw new Error("FastHenry's matrices change size between frequencies. The file mixes two runs: run FastHenry again in an empty folder.");
  for (let k = 0; k < n; k++) ports[k] ??= { name: `P${k + 1}`, from: "", to: "" };
  return { freq, z, ports: ports.slice(0, n) };
}

/**
 * Reads FastHenry's `Zc.mat` as Touchstone S-parameters against `z0`, each FastHenry port as one
 * Touchstone port (its two ends as the port's terminals). For a model that drops into a schematic
 * with every pin referred to ground, use `readEmRun` (core/em-job.ts).
 */
export function parseFastHenryZ(text: string, z0 = 50): TouchstoneData {
  const fh = parseFastHenryImpedance(text);
  return { version: "1.1", ports: fh.z[0].length, parameter: "S", z0, freq: fh.freq, matrix: fh.z.map((m) => zToS(m, z0)), comments: [`FastHenry impedance matrix, converted to S against ${z0} ohm by Latchworks`], freqUnit: "GHZ", format: "RI" };
}

export interface EmCellModel {
  subcktName: string;
  subckt: string;
  /** Touchstone text of the result (for the `sparam` part and for keeping). */
  touchstone: string;
  touchstoneName: string;
  ports: number;
  passive: boolean;
  maxError: number;
  warnings: string[];
  /** Fields of an `sparam` part that holds the model in a schematic. */
  part: { kind: "sparam"; name: string; touchstone: string; touchstoneName: string; ports: number; sparamFitOrder: number; enforcePassivity: boolean };
}

/** An EM result as a SPICE model of the cell: the rational fit of its S-parameters and an `sparam` part. */
export function emTouchstoneToCellModel(ts: TouchstoneData, name: string, opts: { polesPerDecade?: number; enforcePassivity?: boolean } = {}): EmCellModel {
  if (ts.parameter !== "S") throw new Error(`An EM model needs S-parameters (this result holds ${ts.parameter}). Export S-parameters from the solver, then load it again.`);
  const subcktName = (name.replace(/[^A-Za-z0-9_]/g, "_") || "em") + "_em";
  const fit = opts.polesPerDecade ?? 3;
  const passivity = opts.enforcePassivity ?? true;
  const r = synthesizeTouchstoneSubckt(ts, subcktName, { polesPerDecade: fit, enforcePassivity: passivity });
  const touchstone = formatTouchstone(ts, { format: "RI", freqUnit: "GHZ" });
  const touchstoneName = `${subcktName}.s${ts.ports}p`;
  return {
    subcktName, subckt: r.subckt, touchstone, touchstoneName, ports: ts.ports, passive: r.passive, maxError: r.maxError, warnings: r.warnings,
    part: { kind: "sparam", name: subcktName, touchstone, touchstoneName, ports: ts.ports, sparamFitOrder: fit, enforcePassivity: passivity },
  };
}
