// EM extraction decks for a cell's layout: the same geometry (the flattened metal shapes and
// via cuts, 45° polygons kept as polygons, each on its stackup height and thickness over the
// substrate and oxide of the package's `layout.stackup`) written for one of three solvers.
// - openEMS (FDTD): CSXCAD XML decks (core/em-openems.ts), one per excited port, that the
//   `openEMS` program runs as is (no Python); core/em-job.ts turns the port probes into S. A
//   Python script that builds the same structure goes beside them for anyone who wants to edit it.
// - Palace (FEM): `config.json` (driven solve, lumped ports, materials) and `geometry.json`, with
//   `mesh.py` that builds `geometry.msh` from it in Gmsh with the attributes the config names.
// - FastHenry (partial-inductance, quasi-static): an `.inp` deck of the wiring along each branch
//   (core/pex-rf.ts), with each conductor's ends as a port; `parseFastHenryZ` turns its `Zc.mat`
//   into S-parameters.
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
import { extractRfParasitics } from "./pex-rf.ts";
import { stackLayer, stackupOf, type RfStackup } from "./rf-stackup.ts";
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
  /** The return: another pin, or "ground" (the substrate's backside for openEMS and Palace). */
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
  /** FastHenry: the substrate capacitance at each pin, fF (half of each branch's, as core/pex-rf.ts puts it). */
  substrateCFf: Record<string, number>;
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

/** Default ports: each pin at the end of a conductor's path, driven against ground. */
function defaultPorts(layout: LayoutCell, pdk: Pdk, solver: EmSolver): EmPort[] {
  const x = extractRfParasitics(layout, pdk);
  if (solver === "fasthenry") {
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
  return x.ports.map((pin, i) => ({ name: `P${i + 1}`, plus: pin, minus: "ground" }));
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
  const ports = opts.ports?.length ? opts.ports : defaultPorts(layout, pdk, solver);
  if (!ports.length) throw new Error(`${layout.name} has no ports for an EM run: no two pins share a conductor. Give the coil or line a pin at each end, or name the ports.`);
  for (const p of ports) {
    pinOf(layout, p.plus);
    if (p.minus !== "ground") pinOf(layout, p.minus);
  }
  const name = layout.name.replace(/[^A-Za-z0-9_]/g, "_") || "cell";
  const n = ports.length;
  const touchstone = `${name}.s${n}p`;
  const files: { name: string; content: string }[] = [];
  let command: string[];
  let output: string;
  let steps: EmStep[] = [];
  let outputFiles: string[] | null = null;
  const terminals: string[] = [];
  const substrateCFf: Record<string, number> = {};
  const margin = opts.marginUm ?? 100;
  const bb = layout.bbox;
  const box = { x1: um(bb.x1) - margin, y1: um(bb.y1) - margin, x2: um(bb.x2) + margin, y2: um(bb.y2) + margin };
  const solids = solver === "fasthenry" ? [] : emSolids(layout, pdk);
  const metalTop = Math.max(...Object.values(stack.layers).map((l) => l.zUm + l.thicknessUm), 1);
  const oxideTop = metalTop + (stack.passivation?.thicknessUm ?? 1);
  const subT = stack.substrate.thicknessUm;
  const kappaSub = stack.substrate.resistivityOhmCm > 0 ? 100 / stack.substrate.resistivityOhmCm : 0;
  /** A port's geometry, µm: a vertical strip from the backside to the pin, or a horizontal one between two pins. */
  const portGeom = (p: EmPort) => {
    const a = pinOf(layout, p.plus);
    const la = stackLayer(pdk, a.layer, stack);
    const ax = um((a.x1 + a.x2) / 2), ay = um((a.y1 + a.y2) / 2);
    const hw = Math.max(0.5, Math.min(um(a.x2 - a.x1), um(a.y2 - a.y1)) / 2);
    if (p.minus === "ground") return { start: [ax - hw, ay - hw, -subT], stop: [ax + hw, ay + hw, la.zUm], dir: "z" as const };
    const b = pinOf(layout, p.minus);
    const bx = um((b.x1 + b.x2) / 2), by = um((b.y1 + b.y2) / 2);
    const dir = Math.abs(bx - ax) >= Math.abs(by - ay) ? ("x" as const) : ("y" as const);
    const z = la.zUm, t = la.thicknessUm;
    return dir === "x"
      ? { start: [Math.min(ax, bx), Math.min(ay, by) - hw, z], stop: [Math.max(ax, bx), Math.max(ay, by) + hw, z + t], dir }
      : { start: [Math.min(ax, bx) - hw, Math.min(ay, by), z], stop: [Math.max(ax, bx) + hw, Math.max(ay, by), z + t], dir };
  };

  if (solver === "openems") {
    const mesh = opts.meshUm ?? 10;
    const geom = ports.map((p) => ({ name: p.name, z0: p.z0 ?? z0, ...portGeom(p) }));
    const py = [
      `# openEMS deck for ${layout.name} (${pdk.manifest.name}), written by Latchworks.`,
      `# Run: python3 ${name}_openems.py   (needs openEMS with its Python modules CSXCAD and openEMS)`,
      `# Each port is excited in turn; the S-parameters go to ${touchstone} next to this file.`,
      "import os",
      "import numpy as np",
      "from CSXCAD import ContinuousStructure",
      "from openEMS import openEMS",
      "",
      "UNIT = 1e-6  # coordinates in um",
      `F_START, F_STOP, N_FREQ = ${num(fStartGhz * 1e9)}, ${num(fStopGhz * 1e9)}, ${points}`,
      `MESH_MAX = ${mesh}`,
      `BOX = ${JSON.stringify([box.x1, box.y1, box.x2, box.y2])}`,
      `SUBSTRATE = dict(t=${subT}, er=${stack.substrate.er}, kappa=${num(kappaSub)})`,
      `OXIDE = dict(top=${num(oxideTop)}, er=${stack.oxideEr})`,
      `AIR_ABOVE = ${Math.max(200, margin)}`,
      "# layer, z bottom, thickness, conductivity S/m, outline [[x, y], ...]",
      "SOLIDS = [",
      ...solids.map((s) => `    (${JSON.stringify(s.layer)}, ${num(s.z)}, ${num(s.t)}, ${num(s.sigma)}, ${JSON.stringify(s.points)}),`),
      "]",
      "PORTS = [",
      ...geom.map((g) => `    dict(name=${JSON.stringify(g.name)}, z0=${g.z0}, start=${JSON.stringify(g.start.map(num))}, stop=${JSON.stringify(g.stop.map(num))}, dir=${JSON.stringify(g.dir)}),`),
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
      "    s = np.zeros((len(f), n, n), dtype=complex)",
      "    for e in range(n):",
      "        fdtd, ports = build(e)",
      "        d = os.path.join(HERE, 'sim', 'port%d' % (e + 1))",
      "        fdtd.Run(d, cleanup=True)",
      "        for p in ports:",
      "            p.CalcPort(d, f, ref_impedance=PORTS[0]['z0'])",
      "        for k, p in enumerate(ports):",
      "            s[:, k, e] = p.uf_ref / ports[e].uf_inc",
      `    with open(os.path.join(HERE, ${JSON.stringify(touchstone)}), 'w') as out:`,
      `        out.write('! ${layout.name}: openEMS, written by Latchworks\\n')`,
      "        out.write('# HZ S RI R %g\\n' % PORTS[0]['z0'])",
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
        ...[...new Set(solids.map((s) => s.layer))].map((layer) => {
          const own = solids.filter((s) => s.layer === layer);
          return { name: layer, kappa: own[0].sigma, primitives: own.map((s) => ({ kind: "linpoly" as const, points: s.points, elevation: s.z, length: s.t, priority: 10 })) };
        }),
      ],
      ports: geom.map((g, k) => ({ number: k + 1, name: g.name, z0: g.z0, start: g.start as [number, number, number], stop: g.stop as [number, number, number], dir: g.dir })),
      mesh: { x: [], y: [], z: [] },
      maxTimesteps: 300000,
      endCriteria: 1e-4,
    };
    const air = oxideTop + Math.max(200, margin);
    const lx = [box.x1, box.x2], ly = [box.y1, box.y2], lz = [-subT, 0, oxideTop, air];
    for (const s of solids) {
      for (const [x, y] of s.points) lx.push(x), ly.push(y);
      lz.push(s.z, s.z + s.t);
    }
    for (const g of geom) lx.push(g.start[0], g.stop[0]), ly.push(g.start[1], g.stop[1]), lz.push(g.start[2], g.stop[2]);
    deck.mesh = { x: smoothMeshLines(lx, mesh), y: smoothMeshLines(ly, mesh), z: smoothMeshLines(lz, mesh) };
    const cells = (deck.mesh.x.length - 1) * (deck.mesh.y.length - 1) * (deck.mesh.z.length - 1);
    for (const p of deck.ports) files.push({ name: `${name}_p${p.number}.xml`, content: openEmsDeckXml(deck, p.number) });
    files.push({ name: `${name}_openems.py`, content: py.join("\n") });
    command = ["openEMS", `${name}_p1.xml`];
    steps = deck.ports.map((p) => ({ tool: "openems" as const, args: [`${name}_p${p.number}.xml`, "--disable-dumps"] }));
    output = probeName(1, 1, "u");
    outputFiles = openEmsProbeFiles(n);
    terminals.push(...ports.map((p) => p.plus));
    notes.push(`openEMS runs ${n} deck${n === 1 ? "" : "s"} (${n === 1 ? "" : "one per excited port, "}${name}_p<k>.xml) on a ${deck.mesh.x.length - 1}×${deck.mesh.y.length - 1}×${deck.mesh.z.length - 1} mesh (${cells.toLocaleString("en-US")} cells); ${name}_openems.py builds the same structure in Python.`);
    if (cells > 20e6) notes.push(`The mesh has ${(cells / 1e6).toFixed(0)} million cells: the run needs several GB and hours. Raise the mesh step or cut the margin.`);
    if (ports.some((p) => p.minus !== "ground")) notes.push("A port between two pins is a differential port: the S-parameters are between those ports, not each pin to ground.");
    notes.push(`openEMS drives each port against ${ports.some((p) => p.minus === "ground") ? "a PEC backside under the substrate" : "its return pin"}; the substrate is lossy (${stack.substrate.resistivityOhmCm} Ω·cm).`);
  } else if (solver === "palace") {
    const mesh = opts.meshUm ?? 20;
    const geom = ports.map((p, i) => ({ name: p.name, index: i + 1, attribute: 100 + i + 1, z0: p.z0 ?? z0, ...portGeom(p) }));
    const geometry = {
      cell: layout.name,
      pdk: pdk.id,
      unitM: 1e-6,
      box,
      meshMaxUm: mesh,
      substrate: { thicknessUm: subT, er: stack.substrate.er, conductivitySm: kappaSub, attribute: 1 },
      oxide: { topUm: oxideTop, er: stack.oxideEr, attribute: 2 },
      air: { aboveUm: Math.max(200, margin), attribute: 3 },
      metalAttribute: 10,
      backsideAttribute: 11,
      farFieldAttribute: 12,
      solids: solids.map((s) => ({ layer: s.layer, zUm: s.z, thicknessUm: s.t, conductivitySm: s.sigma, points: s.points })),
      ports: geom,
    };
    const step = (fStopGhz - fStartGhz) / Math.max(1, points - 1);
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
        // Metals as perfect conductors (their volumes are cut out of the dielectric); the backside is ground.
        PEC: { Attributes: [10, 11] },
        Absorbing: { Attributes: [12], Order: 1 },
        LumpedPort: geom.map((g, i) => ({ Index: g.index, R: g.z0, Excitation: i === 0 ? true : false, Attributes: [g.attribute], Direction: `+${g.dir.toUpperCase()}` })),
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
      "metals = []",
      "for s in g['solids']:",
      "    pts = [occ.addPoint(x, y, s['zUm']) for x, y in s['points']]",
      "    lines = [occ.addLine(pts[i], pts[(i + 1) % len(pts)]) for i in range(len(pts))]",
      "    surf = occ.addPlaneSurface([occ.addCurveLoop(lines)])",
      "    ext = occ.extrude([(2, surf)], 0, 0, s['thicknessUm'])",
      "    metals += [e for e in ext if e[0] == 3]",
      "ports = []",
      "for p in g['ports']:",
      "    (a, b) = (p['start'], p['stop'])",
      "    if p['dir'] == 'z':",
      "        xm = (a[0] + b[0]) / 2",
      "        c = [(xm, a[1], a[2]), (xm, b[1], a[2]), (xm, b[1], b[2]), (xm, a[1], b[2])]",
      "    else:",
      "        zm = (a[2] + b[2]) / 2",
      "        c = [(a[0], a[1], zm), (b[0], a[1], zm), (b[0], b[1], zm), (a[0], b[1], zm)]",
      "    pts = [occ.addPoint(*q) for q in c]",
      "    lines = [occ.addLine(pts[i], pts[(i + 1) % 4]) for i in range(4)]",
      "    ports.append((p['attribute'], occ.addPlaneSurface([occ.addCurveLoop(lines)])))",
      "# Merge metal solids of one net into one, fragment everything so faces are shared",
      "if metals:",
      "    metals, _ = occ.fuse(metals[:1], metals[1:]) if len(metals) > 1 else (metals, None)",
      "dielectrics = [(3, sub), (3, ox), (3, airv)]",
      "out, out_map = occ.fragment(dielectrics, metals + [(2, s) for _, s in ports])",
      "occ.synchronize()",
      "n_d = len(dielectrics)",
      "vol_of = lambda i: [e[1] for e in out_map[i] if e[0] == 3]",
      "metal_vols = set(t for i in range(n_d, n_d + len(metals)) for t in vol_of(i))",
      "for i, attr in enumerate([g['substrate']['attribute'], g['oxide']['attribute'], g['air']['attribute']]):",
      "    vols = [v for v in vol_of(i) if v not in metal_vols]",
      "    gmsh.model.addPhysicalGroup(3, vols, attr)",
      "# The metals are perfect conductors: their volumes leave the mesh, their skins carry the PEC attribute",
      "skins = gmsh.model.getBoundary([(3, v) for v in metal_vols], oriented=False) if metal_vols else []",
      "gmsh.model.removeEntities([(3, v) for v in metal_vols])",
      "gmsh.model.addPhysicalGroup(2, sorted(set(abs(s[1]) for s in skins)), g['metalAttribute'])",
      "for k, (attr, _) in enumerate(ports):",
      "    faces = [e[1] for e in out_map[n_d + len(metals) + k] if e[0] == 2]",
      "    gmsh.model.addPhysicalGroup(2, faces, attr)",
      "outer = gmsh.model.getBoundary([(3, v) for i in range(n_d) for v in vol_of(i) if v not in metal_vols], oriented=False)",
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
    notes.push("Palace solves with the metals as perfect conductors (no conductor loss); use FastHenry or the RLCK extraction for the series resistance. Its S-parameters land in postpro/port-S.csv.");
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
      const changes = p.segs.filter((s, k) => k > 0 && s.layer !== p.segs[k - 1].layer).length;
      const viaOhm = x.branches.find((b) => b.name === p.branch)?.viaOhm ?? 0;
      const viaEach = changes > 0 && viaOhm > 0 ? viaOhm / changes : 0;
      let prevLayer = s0.layer;
      p.segs.forEach((s, k) => {
        const sigma = stackLayer(pdk, s.layer, stack).conductivitySm;
        const a: [number, number, number] = [um(s.sx), um(s.sy), s.zUm + s.tUm / 2];
        const b: [number, number, number] = [um(s.ex), um(s.ey), s.zUm + s.tUm / 2];
        // A jump (a via, or the gap between overlapping pieces) as a short link of the narrower wire;
        // across a via, with the conductivity that gives it the cuts' resistance.
        const jump = Math.hypot(a[0] - prevP[0], a[1] - prevP[1], a[2] - prevP[2]);
        if (jump > 1e-3) {
          const na = node(...a);
          const w = Math.min(prevW, s.w / 1000), h = Math.min(prevT, s.tUm);
          const viaSigma = viaEach > 0 && s.layer !== prevLayer ? (jump / (viaEach * w * h)) * 1e6 : 0;
          seg(prev, na, w, h, viaSigma > 0 ? viaSigma : Math.min(prevSigma, sigma));
          prev = na;
        }
        prevLayer = s.layer;
        const last = k === p.segs.length - 1;
        const nb = last && stopNode.has(p.to) ? stopNode.get(p.to)! : node(...b);
        seg(prev, nb, s.w / 1000, s.tUm, sigma);
        prev = nb;
        prevP = b;
        prevW = s.w / 1000;
        prevT = s.tUm;
        prevSigma = sigma;
        if (last && !stopNode.has(p.to)) {
          stopNode.set(p.to, nb);
          nodeAt.set(p.to, b);
        }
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
    for (const b of x.branches) for (const pin of [b.from, b.to]) if (terminals.includes(pin)) substrateCFf[pin] = (substrateCFf[pin] ?? 0) + b.cFf / 2;
    notes.push("FastHenry gives the series R and L of each port's conductor (no capacitance): read Zc.mat with parseFastHenryZ, then add the substrate capacitance from the RLCK extraction if you need it.");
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
    ports, terminals, substrateCFf, fStartGhz, fStopGhz, points, z0, notes, summary,
  };
}

// ---------- results ----------

const cadd = (a: Complex, b: Complex): Complex => ({ re: a.re + b.re, im: a.im + b.im });
const csub = (a: Complex, b: Complex): Complex => ({ re: a.re - b.re, im: a.im - b.im });
const cmul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const cdiv = (a: Complex, b: Complex): Complex => {
  const d = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
};

/** Inverse of a complex matrix (Gauss–Jordan with partial pivoting). */
export function invertComplex(m: Complex[][]): Complex[][] {
  const n = m.length;
  const a = m.map((row, i) => [...row.map((c) => ({ ...c })), ...Array.from({ length: n }, (_, j) => ({ re: i === j ? 1 : 0, im: 0 }))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.hypot(a[r][c].re, a[r][c].im) > Math.hypot(a[p][c].re, a[p][c].im)) p = r;
    if (Math.hypot(a[p][c].re, a[p][c].im) < 1e-300) throw new Error("The impedance matrix is singular: two ports short each other. Check the ports' pins.");
    [a[c], a[p]] = [a[p], a[c]];
    const piv = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] = cdiv(a[c][j], piv);
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = a[r][c];
      for (let j = 0; j < 2 * n; j++) a[r][j] = csub(a[r][j], cmul(f, a[c][j]));
    }
  }
  return a.map((row) => row.slice(n));
}

/** S = (Z − z0·I)(Z + z0·I)⁻¹ for one reference impedance. */
export function zToS(z: Complex[][], z0 = 50): Complex[][] {
  const n = z.length;
  const id = (i: number, j: number): Complex => ({ re: i === j ? z0 : 0, im: 0 });
  const minus = z.map((row, i) => row.map((c, j) => csub(c, id(i, j))));
  const plusInv = invertComplex(z.map((row, i) => row.map((c, j) => cadd(c, id(i, j)))));
  return minus.map((row) => plusInv[0].map((_, j) => row.reduce((acc, c, k) => cadd(acc, cmul(c, plusInv[k][j])), { re: 0, im: 0 })));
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
