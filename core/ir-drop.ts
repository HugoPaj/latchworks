// Static IR drop on the supply nets of a layout: each net's drawn metal, poly and diffusion is
// cut into a resistor mesh (sheet resistance along every shape, cut resistance through every
// contact and via, from the PDK package's parasitics like core/pex.ts), held at its supply
// voltage where its pins are, and loaded with the operating-point current of every device
// terminal on it. The mesh is solved for the voltage at every point, and the worst drop is
// compared with a limit (5 % of the supply by default).
//
// Currents come from a simulation's operating point (core/analog-lint.ts reads them from the
// plots); a transistor's drain current leaves through its drain and source, a resistor's or
// diode's through both of its ends. This is a static (DC) drop: a switching or clocked circuit's
// dynamic current (its average for electromigration, its peaks for drop) is not in the operating
// point, so pass `deviceCurrents` taken from a transient for those; the analog lint says so when
// such a circuit draws almost nothing at DC. Pure: runs in the UI and in Node.

import { extractLayout, flatDeviceInstances, flattenLayout, runLvs, type Box, type LayerName, type LayoutCell, type LayoutEnv } from "./layout.ts";
import { resolveValue, type Circuit, type SourceInstance } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import type { ParasiticTech } from "./pex.ts";
import { MESH_LAYERS, buildRcMesh, inBox, overlapsOpen, solveMesh, type MeshEdgeKind } from "./rc-mesh.ts";

export interface IrDropOptions {
  /** Current through each device (A), by its schematic path ("M1", "X1/M3"). */
  deviceCurrents: Record<string, number>;
  /** Nets to check; the circuit's ground and every net a DC voltage source holds against it when left out. */
  nets?: string[];
  /** Supply voltage of each net (V); read from the circuit's DC voltage sources when left out. */
  supplies?: Record<string, number>;
  /** Allowed drop as a fraction of the supply (default 0.05); the ground's is a fraction of the highest supply. */
  limitFraction?: number;
  /** Allowed drop in volts; overrides `limitFraction`. */
  limitV?: number;
  /** Overrides the PDK package's `layout.parasitics`. */
  tech?: ParasiticTech;
  /** Keep each net's solved mesh with its branch currents (`IrDropNet.mesh`), for the electromigration check. */
  branches?: boolean;
}

export interface IrDropTerminal {
  device: string;
  role: string;
  /** Current drawn from the net here (A). */
  current: number;
  /** Drop at the terminal (V). */
  drop: number;
}

export interface IrDropNet {
  net: string;
  /** Supply voltage (V), 0 for ground. */
  supply: number;
  /** Total current the devices draw from the net (A). */
  current: number;
  /** Largest drop anywhere on the net (V). */
  worstDrop: number;
  /** Where the largest drop is: the shape and point, and the device when it is at a terminal. */
  worstAt: { shape: string; x: number; y: number; device?: string };
  /** Allowed drop (V). */
  limit: number;
  ok: boolean;
  /** Pins that hold the net (layout coordinates). */
  entries: { x: number; y: number }[];
  /** Worst first. */
  terminals: IrDropTerminal[];
  /** Largest drop on each shape of the net, for a map of the net. */
  shapes: Record<string, number>;
  /** Worst drop over the total current (Ω): the net's effective resistance. */
  resistance: number;
  /** Whether the resistive mesh solver converged within tolerance. */
  converged: boolean;
  warning?: string;
  message: string;
  fix?: string;
  /** With `branches`: the solved mesh and the current in each of its branches. */
  mesh?: IrDropMesh;
}

export interface IrDropReport {
  nets: IrDropNet[];
  ok: boolean;
  /** Devices with a current that the layout does not have. */
  unplaced: string[];
  /** Nets that could not be checked, with why and what to do. */
  skipped: { net: string; reason: string }[];
  warnings?: string[];
  summary: string;
}

const lc = (s: string) => s.toLowerCase();
const normPath = (s: string) => lc(s).replaceAll(".", "/");
const CURRENT_ROLES = new Set(["drain", "source", "plus", "minus", "anode", "cathode", "collector", "emitter"]);

const scaled = (x: number, units: [number, string][]) => {
  const r = Number(x.toPrecision(3));
  const [k, u] = units.find(([k]) => Math.abs(r) >= k) ?? units[units.length - 1];
  return `${Number((r / k).toPrecision(3))} ${u}`;
};
export const formatVolts = (x: number) => scaled(x, [[1, "V"], [1e-3, "mV"], [1e-6, "µV"], [1e-9, "nV"]]);
const formatAmps = (x: number) => scaled(x, [[1, "A"], [1e-3, "mA"], [1e-6, "µA"], [1e-9, "nA"]]);

/** Names a supply rail usually has (vdd, vcc, avdd, vpwr, vddio, …). */
const SUPPLY_NAME = /^(a|d)?v(dd|cc|pwr|dda|ddd|ddio|ddh|ddl)\w*$/i;

/**
 * The supply voltage of each net: the DC voltage sources held against ground, or, for a cell
 * with no sources (its supply a port), the ports named like a supply at the PDK's nominal.
 */
export function supplyVoltages(circuit: Circuit, pdk?: Pdk): Record<string, number> {
  const out: Record<string, number> = {};
  const isG = (n: string) => lc(n) === lc(circuit.ground) || n === "0";
  for (const inst of circuit.instances) {
    if (!("source" in inst) || (inst as SourceInstance).source !== "voltage") continue;
    const s = inst as SourceInstance;
    if (s.pulse || s.sine || s.pwl) continue;
    let v: number | undefined;
    try {
      v = pdk ? resolveValue(s.dc ?? 0, pdk) : typeof s.dc === "number" ? s.dc : Number(s.dc);
    } catch {
      v = undefined;
    }
    if (v === undefined || !Number.isFinite(v)) continue;
    if (isG(s.conn.n) && !isG(s.conn.p)) out[s.conn.p] = v;
    else if (isG(s.conn.p) && !isG(s.conn.n)) out[s.conn.n] = -v;
  }
  if (!Object.keys(out).length && pdk) {
    const nominal = pdk.supplies[pdk.defaultSupply]?.nominal;
    if (nominal !== undefined) for (const n of [...(circuit.ports ?? []), ...(circuit.globals ?? [])]) if (SUPPLY_NAME.test(n)) out[n] = nominal;
  }
  return out;
}

// ---------- one net's mesh ----------

export interface IrDropLoad {
  device: string;
  role: string;
  /** The device's outline: the net's diffusion or poly inside it is where the current leaves. */
  box: Box;
  /** A transistor's channels (its gate fingers): its source and drain diffusion lies beside each. */
  channels?: Box[];
  current: number;
}

export interface IrDropMeshInput {
  pieces: { shape: string; layer: LayerName; box: Box }[];
  cuts: { layer: LayerName; box: Box; shape?: string }[];
  /** Points held at the supply (pins). */
  holds: { layer: LayerName; x: number; y: number }[];
  loads: IrDropLoad[];
  tech?: ParasiticTech;
  /** Maximum conjugate-gradient iterations (default 20 * nodes + 100). */
  maxIter?: number;
  /** Also return the solved mesh with the current in every branch (`IrDropSolution.mesh`). */
  branches?: boolean;
}

export interface IrDropSolution {
  worstDrop: number;
  worstAt: { shape: string; x: number; y: number };
  shapes: Record<string, number>;
  /** Worst first. */
  terminals: IrDropTerminal[];
  /** The holds that landed on a shape. */
  entries: { x: number; y: number }[];
  nodes: number;
  converged: boolean;
  warning?: string;
  /** With `branches`: the solved mesh and its branch currents. */
  mesh?: IrDropMesh;
}

/** One branch of a solved mesh: the current through a piece of wire, a join or a cut. */
export interface IrDropBranch {
  /** Mesh nodes at its ends. */
  a: number;
  b: number;
  kind: MeshEdgeKind;
  layer: LayerName;
  /** The shape it runs along ("wire"), or the cut's shape ("cut") when known. */
  shape?: string;
  /** Index of the cut in the input's `cuts` ("cut"). */
  cut?: number;
  /** Width the current flows through (nm), for "wire" and "join". */
  width?: number;
  r: number;
  /** Current from `a` to `b` (A) in the direction the drop rises: |current| is what flows. */
  current: number;
  /** Midpoint (nm). */
  x: number;
  y: number;
}

/** The solved mesh behind an IR-drop result, for the electromigration check (core/em-check.ts). */
export interface IrDropMesh {
  nodes: number;
  x: number[];
  y: number[];
  shape: string[];
  layer: LayerName[];
  /** Width of the shape at each node (nm): across the current. */
  width: number[];
  /** Drop at each node (V). */
  drop: number[];
  /** Current drawn at each node (A). */
  load: number[];
  /** Nodes held at the supply. */
  fixed: number[];
  branches: IrDropBranch[];
  cuts: { layer: LayerName; box: Box; shape?: string }[];
}

/**
 * One net's resistor mesh, solved: each shape cut along its length into segments about as
 * long as it is wide, touching shapes joined, each contact or via its cut resistance, the
 * holds at 0 V and the loads drawing their currents. Drops come out positive.
 */
export function solveDrop(input: IrDropMeshInput): IrDropSolution {
  const { tech } = input;
  const mesh = buildRcMesh(input.pieces, input.cuts, tech);
  const { segs, nodes, nodeIn } = mesh;
  const cx = mesh.x, cy = mesh.y, nodeShape = mesh.shape;
  // Holds.
  const fixed = new Set<number>();
  const entries: { x: number; y: number }[] = [];
  for (const h of input.holds) {
    const s = segs.find((q) => q.layer === h.layer && inBox(q.box, h.x, h.y)) ?? segs.find((q) => inBox(q.box, h.x, h.y));
    if (!s) continue;
    fixed.add(nodeIn(s, h.x, h.y));
    entries.push({ x: Math.round(h.x), y: Math.round(h.y) });
  }
  // Loads: a transistor's source or drain is the net's diffusion beside each of its channels
  // (never its gate poly, which may be on the same net); any other device's terminal is the net's
  // diffusion or poly inside its outline, or beside it; else any of the net's shapes there, else
  // the nearest point. On the diffusion the current reaches the metal through the terminal's own
  // contacts, so they carry it in the check as on the chip.
  const load = new Float64Array(nodes);
  const termNodes: number[][] = [];
  const sharesEdge = (a: Box, b: Box) => {
    const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
    return ox >= 0 && oy >= 0 && (ox > 0 || oy > 0);
  };
  const nodesOf = (s: (typeof segs)[number], near: Box, at: Box) => {
    const inside = Array.from({ length: s.n }, (_, k) => s.first + k).filter((k) => inBox(near, cx[k], cy[k]));
    return inside.length ? inside : [nodeIn(s, (Math.max(s.box.x1, at.x1) + Math.min(s.box.x2, at.x2)) / 2, (Math.max(s.box.y1, at.y1) + Math.min(s.box.y2, at.y2)) / 2)];
  };
  for (const l of input.loads) {
    const sd = l.role === "source" || l.role === "drain";
    const terminal = (s: (typeof segs)[number]) => s.layer === "DIFF" || (!sd && s.layer === "POLY");
    // Each channel (or the outline) with the pieces inside it, else beside it: a piece beside it
    // takes the nodes within its own width of the shared edge, along the edge's span alone. Each
    // channel carries an equal share of the current, however finely its diffusion is meshed.
    const groups: number[][] = [];
    for (const g of sd && l.channels?.length ? l.channels : [l.box]) {
      const tn: number[] = [];
      groups.push(tn);
      const inside = segs.filter((s) => terminal(s) && overlapsOpen(s.box, g));
      if (inside.length) {
        tn.push(...inside.flatMap((s) => nodesOf(s, g, g)));
        continue;
      }
      for (const s of segs) {
        if (!terminal(s) || !sharesEdge(s.box, g)) continue;
        const reach = Math.min(s.box.x2 - s.box.x1, s.box.y2 - s.box.y1);
        const acrossX = Math.min(s.box.y2, g.y2) - Math.max(s.box.y1, g.y1) > 0; // they meet on a vertical edge
        const near: Box = acrossX ? { x1: g.x1 - reach, y1: g.y1, x2: g.x2 + reach, y2: g.y2 } : { x1: g.x1, y1: g.y1 - reach, x2: g.x2, y2: g.y2 + reach };
        tn.push(...nodesOf(s, near, g));
      }
    }
    let shares = groups.filter((g) => g.length);
    if (!shares.length) shares = [segs.filter((s) => overlapsOpen(s.box, l.box)).flatMap((s) => nodesOf(s, l.box, l.box))].filter((g) => g.length);
    if (!shares.length && nodes) {
      const mx = (l.box.x1 + l.box.x2) / 2, my = (l.box.y1 + l.box.y2) / 2;
      let best = 0;
      for (let k = 1; k < nodes; k++) if (Math.hypot(cx[k] - mx, cy[k] - my) < Math.hypot(cx[best] - mx, cy[best] - my)) best = k;
      shares = [[best]];
    }
    for (const g of shares) for (const k of g) load[k] += l.current / shares.length / g.length;
    termNodes.push(shares.flat());
  }
  const solved = fixed.size ? solveMesh(nodes, mesh.edges, load, fixed, input.maxIter) : { x: new Float64Array(nodes), converged: nodes === 0, iterations: 0 };
  const v = solved.x;
  let worst = 0;
  for (let k = 1; k < nodes; k++) if (Math.abs(v[k]) > Math.abs(v[worst])) worst = k;
  const shapes: Record<string, number> = {};
  for (let k = 0; k < nodes; k++) shapes[nodeShape[k]] = Math.max(shapes[nodeShape[k]] ?? 0, Math.abs(v[k]));
  const terminals = input.loads.map((l, i) => ({ device: l.device, role: l.role, current: l.current, drop: termNodes[i].length ? Math.max(...termNodes[i].map((k) => Math.abs(v[k]))) : 0 })).sort((a, b) => b.drop - a.drop);
  const warning = !solved.converged
    ? fixed.size
      ? `Conjugate gradient solver did not converge within ${solved.iterations} iterations; voltage drop may be approximate.`
      : "No held pin landed on the mesh; voltage drop could not be solved."
    : undefined;
  const out: IrDropSolution = {
    worstDrop: nodes ? Math.abs(v[worst]) : 0,
    worstAt: nodes ? { shape: nodeShape[worst], x: Math.round(cx[worst]), y: Math.round(cy[worst]) } : { shape: "", x: 0, y: 0 },
    shapes,
    terminals,
    entries,
    nodes,
    converged: solved.converged,
    ...(warning ? { warning } : {}),
  };
  if (input.branches) {
    const branches: IrDropBranch[] = mesh.edges.map((e) => ({
      a: e.a,
      b: e.b,
      kind: e.kind,
      layer: e.layer,
      ...(e.shape !== undefined ? { shape: e.shape } : e.cut !== undefined && mesh.cuts[e.cut].shape ? { shape: mesh.cuts[e.cut].shape } : {}),
      ...(e.cut !== undefined ? { cut: e.cut } : {}),
      ...(e.width !== undefined ? { width: e.width } : {}),
      r: e.r,
      current: (v[e.a] - v[e.b]) / e.r,
      x: (cx[e.a] + cx[e.b]) / 2,
      y: (cy[e.a] + cy[e.b]) / 2,
    }));
    out.mesh = { nodes, x: cx, y: cy, shape: nodeShape, layer: mesh.layer, width: segs.flatMap((s) => Array.from({ length: s.n }, () => s.width)), drop: Array.from(v), load: Array.from(load), fixed: [...fixed], branches, cuts: mesh.cuts };
  }
  return out;
}

// ---------- the supply nets of a layout ----------

/**
 * The static IR drop of the supply nets of `layout`, with the devices drawing their
 * operating-point currents. A net that cannot be checked (no pin, no known current) is listed
 * in `skipped` with what to do.
 */
export function irDrop(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: IrDropOptions): IrDropReport {
  layout = flattenLayout(layout);
  const tech = opts.tech ?? (env.pdk.layout?.parasitics as ParasiticTech | undefined);
  const ex = extractLayout(layout);
  const lvs = runLvs(circuit, layout, env);
  const schOf = new Map(lvs.matchedDevices.map((m) => [m.layout, m.schematic]));
  // A transistor's source and drain are one diffusion to the extraction, which names them by
  // where they lie (a mirrored device swaps them): the schematic says which is which.
  const schConn = new Map(flatDeviceInstances(circuit).map((d) => [normPath(d.id), d.conn]));
  const sdRole = (sch: string | undefined, role: string, names: Set<string>) => {
    if (role !== "source" && role !== "drain") return role;
    const conn = sch !== undefined ? schConn.get(normPath(sch)) : undefined;
    if (!conn) return role;
    const on = (re: RegExp) => Object.entries(conn).some(([pin, n]) => re.test(pin) && names.has(lc(n)));
    const s = on(/^s(ource)?$/i), d = on(/^d(rain)?$/i);
    return s && !d ? "source" : d && !s ? "drain" : role;
  };
  const currents = new Map(Object.entries(opts.deviceCurrents).map(([k, v]) => [normPath(k), v]));
  const supplies = opts.supplies ?? supplyVoltages(circuit, env.pdk);
  const groundAliases = new Set([lc(circuit.ground), "0", "gnd", "vss"]);
  const exNets = ex.nets.map((n) => n.name);
  const findNet = (want: string) => exNets.find((n) => lc(n) === lc(want)) ?? (groundAliases.has(lc(want)) ? exNets.find((n) => groundAliases.has(lc(n))) : undefined);
  const wanted = opts.nets ?? [circuit.ground, ...Object.keys(supplies)];
  const maxSupply = Math.max(0, ...Object.values(supplies).map(Math.abs));
  const fraction = opts.limitFraction ?? 0.05;

  const nets: IrDropNet[] = [];
  const skipped: IrDropReport["skipped"] = [];
  const seen = new Set<string>();
  for (const want of wanted) {
    const net = findNet(want);
    if (!net) {
      if (!groundAliases.has(lc(want)) || opts.nets) skipped.push({ net: want, reason: `The layout has no net ${want}. Label the supply metal ${want} (or fix LVS), then check again.` });
      continue;
    }
    if (seen.has(net)) continue;
    seen.add(net);
    const isGround = groundAliases.has(lc(net)) || groundAliases.has(lc(want));
    const supply = isGround ? 0 : (supplies[want] ?? Object.entries(supplies).find(([k]) => lc(k) === lc(net))?.[1] ?? 0);
    const names = new Set([lc(net), lc(want), ...(isGround ? groundAliases : [])]);
    const holds = layout.pins.filter((p) => names.has(lc(p.net))).map((p) => ({ layer: p.layer, x: (p.x1 + p.x2) / 2, y: (p.y1 + p.y2) / 2 }));
    if (!holds.length) for (const l of layout.labels) if (names.has(lc(l.text))) holds.push({ layer: l.layer, x: l.x, y: l.y });
    const loads: IrDropLoad[] = [];
    for (const d of ex.devices) {
      const roles = Object.entries(d.terms).filter(([role, n]) => n === net && CURRENT_ROLES.has(role));
      // A device with both current terminals on this net carries nothing into it.
      if (!roles.length || !Object.entries(d.terms).some(([role, n]) => CURRENT_ROLES.has(role) && n !== net)) continue;
      const sch = schOf.get(d.id) ?? d.tag;
      const i = sch !== undefined ? currents.get(normPath(sch)) : undefined;
      if (!i) continue;
      for (const [role] of roles) loads.push({ device: sch!, role: sdRole(sch, role, names), box: d.bbox, ...(d.gates?.length ? { channels: d.gates } : {}), current: i / roles.length });
    }
    // Every conductor of the net (a transistor's source and drain are pieces of its split diffusion).
    const pieces = ex.pieces.filter((p) => p.net === net && MESH_LAYERS.includes(p.layer)).map((p) => ({ shape: p.shape, layer: p.layer, box: p.box }));
    if (!pieces.length) {
      skipped.push({ net, reason: `Net ${net} has no drawn conductor to check. Route it, then check again.` });
      continue;
    }
    if (!loads.length) {
      skipped.push({ net, reason: `No device draws a known current from ${net}. Run a simulation with an operating point (Simulate), then check again.` });
      continue;
    }
    const sol = solveDrop({ pieces, cuts: ex.cuts.filter((c) => c.net === net), holds, loads, tech, ...(opts.branches ? { branches: true } : {}) });
    if (!sol.entries.length) {
      skipped.push({ net, reason: `Net ${net} has no pin, so nothing holds it at its supply. Add a pin on its metal (Layout, Pin), then check again.` });
      continue;
    }
    const current = loads.reduce((a, l) => a + l.current, 0);
    const limit = opts.limitV ?? fraction * (isGround ? maxSupply || 1 : Math.abs(supply) || maxSupply || 1);
    const ok = sol.worstDrop <= limit;
    const top = sol.terminals[0];
    const atTerm = top && top.drop >= sol.worstDrop * 0.999 ? top.device : undefined;
    nets.push({
      net,
      supply,
      current,
      worstDrop: sol.worstDrop,
      worstAt: { ...sol.worstAt, ...(atTerm ? { device: atTerm } : {}) },
      limit,
      ok,
      entries: sol.entries,
      terminals: sol.terminals,
      shapes: sol.shapes,
      resistance: Math.abs(current) > 0 ? sol.worstDrop / Math.abs(current) : 0,
      converged: sol.converged,
      ...(sol.warning ? { warning: sol.warning } : {}),
      message: `${net}: ${formatAmps(current)} drawn, worst drop ${formatVolts(sol.worstDrop)}${atTerm ? ` at ${atTerm}` : ""}, ${ok ? "within" : "over"} the ${formatVolts(limit)} limit.${sol.warning ? ` (${sol.warning})` : ""}`,
      ...(sol.mesh ? { mesh: sol.mesh } : {}),
      ...(ok ? {} : { fix: `Widen the ${net} metal between its pin and ${top?.device ?? "the worst point"}, strap it on a higher metal with more vias, or add a second ${net} pin nearer to it.` }),
    });
  }

  const known = new Set(ex.devices.map((d) => normPath(schOf.get(d.id) ?? d.tag ?? "")));
  const unplaced = Object.keys(opts.deviceCurrents).filter((k) => Math.abs(opts.deviceCurrents[k]) > 0 && !known.has(normPath(k)));
  const bad = nets.filter((n) => !n.ok);
  const warnings = nets.filter((n) => !n.converged).map((n) => `${n.net}: ${n.warning ?? "Solver did not converge."}`);
  const summary = !nets.length
    ? `No supply net could be checked. ${skipped[0]?.reason ?? "Give the circuit a DC supply source, then check again."}`
    : bad.length
      ? `IR drop over the limit on ${bad.map((n) => n.net).join(", ")}. ${bad[0].fix}`
      : `IR drop within the limit on ${nets.map((n) => `${n.net} (worst ${formatVolts(n.worstDrop)} of ${formatVolts(n.limit)})`).join(", ")}.`;
  return { nets, ok: bad.length === 0 && nets.length > 0, unplaced, skipped, ...(warnings.length ? { warnings } : {}), summary };
}
