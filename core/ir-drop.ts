// Static IR drop on the supply nets of a layout: each net's drawn metal, poly and diffusion is
// cut into a resistor mesh (sheet resistance along every shape, cut resistance through every
// contact and via, from the PDK package's parasitics like core/pex.ts), held at its supply
// voltage where its pins are, and loaded with the operating-point current of every device
// terminal on it. The mesh is solved for the voltage at every point, and the worst drop is
// compared with a limit (5 % of the supply by default).
//
// Currents come from a simulation's operating point (core/analog-lint.ts reads them from the
// plots); a transistor's drain current leaves through its drain and source, a resistor's or
// diode's through both of its ends. Pure: runs in the UI and in Node.

import { LAYER, extractLayout, flattenLayout, runLvs, type Box, type LayerName, type LayoutCell, type LayoutEnv } from "./layout.ts";
import { resolveValue, type Circuit, type SourceInstance } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import type { ParasiticTech } from "./pex.ts";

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
const MESH_LAYERS: LayerName[] = ["DIFF", "POLY", "MET1", "MET2", "MET3"];
const CUT_LINKS: Partial<Record<LayerName, [LayerName[], LayerName]>> = { CONT: [["DIFF", "POLY"], "MET1"], VIA1: [["MET1"], "MET2"], VIA2: [["MET2"], "MET3"] };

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
  current: number;
}

export interface IrDropMeshInput {
  pieces: { shape: string; layer: LayerName; box: Box }[];
  cuts: { layer: LayerName; box: Box }[];
  /** Points held at the supply (pins). */
  holds: { layer: LayerName; x: number; y: number }[];
  loads: IrDropLoad[];
  tech?: ParasiticTech;
  /** Maximum conjugate-gradient iterations (default 20 * nodes + 100). */
  maxIter?: number;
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
}

interface Seg {
  shape: string;
  layer: LayerName;
  box: Box;
  n: number;
  horizontal: boolean;
  first: number;
  width: number;
  step: number;
}

const inBox = (b: Box, x: number, y: number) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2;
const overlapsOpen = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

/**
 * One net's resistor mesh, solved: each shape cut along its length into segments about as
 * long as it is wide, touching shapes joined, each contact or via its cut resistance, the
 * holds at 0 V and the loads drawing their currents. Drops come out positive.
 */
export function solveDrop(input: IrDropMeshInput): IrDropSolution {
  const { tech } = input;
  const sheet = (l: LayerName) => tech?.layers?.[l]?.sheetRes ?? LAYER[l].sheetRes ?? 0;
  const cutRes = (l: LayerName) => tech?.layers?.[l]?.cutRes ?? LAYER[l].cutRes ?? 0;
  const segs: Seg[] = [];
  const cx: number[] = [], cy: number[] = [], nodeShape: string[] = [];
  let nodes = 0;
  for (const p of input.pieces) {
    const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
    const horizontal = w >= h;
    const len = Math.max(w, h), width = Math.max(1, Math.min(w, h));
    const n = Math.max(1, Math.min(256, Math.round(len / width)));
    const s: Seg = { shape: p.shape, layer: p.layer, box: p.box, n, horizontal, first: nodes, width, step: Math.max(1, len) / n };
    for (let k = 0; k < n; k++) {
      const c = (horizontal ? p.box.x1 : p.box.y1) + (k + 0.5) * s.step;
      cx.push(horizontal ? c : (p.box.x1 + p.box.x2) / 2);
      cy.push(horizontal ? (p.box.y1 + p.box.y2) / 2 : c);
      nodeShape.push(p.shape);
    }
    nodes += n;
    segs.push(s);
  }
  const nodeIn = (s: Seg, x: number, y: number) => s.first + Math.max(0, Math.min(s.n - 1, Math.floor(((s.horizontal ? x - s.box.x1 : y - s.box.y1)) / s.step)));
  const edges: [number, number, number][] = [];
  // Along each shape.
  for (const s of segs) for (let k = 1; k < s.n; k++) edges.push([s.first + k - 1, s.first + k, Math.max(1e-6, (sheet(s.layer) * s.step) / s.width)]);
  // Between touching shapes of a layer: from each node to the middle of the overlap.
  for (const layer of MESH_LAYERS) {
    const list = segs.filter((s) => s.layer === layer).sort((a, b) => a.box.x1 - b.box.x1);
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length && list[j].box.x1 <= list[i].box.x2; j++) {
        const a = list[i], b = list[j];
        const o = { x1: Math.max(a.box.x1, b.box.x1), y1: Math.max(a.box.y1, b.box.y1), x2: Math.min(a.box.x2, b.box.x2), y2: Math.min(a.box.y2, b.box.y2) };
        if (o.x2 < o.x1 || o.y2 < o.y1) continue;
        const px = (o.x1 + o.x2) / 2, py = (o.y1 + o.y2) / 2;
        const na = nodeIn(a, px, py), nb = nodeIn(b, px, py);
        const r = sheet(layer) * ((Math.abs(cx[na] - px) + Math.abs(cy[na] - py)) / a.width + (Math.abs(cx[nb] - px) + Math.abs(cy[nb] - py)) / b.width);
        edges.push([na, nb, Math.max(1e-6, r)]);
      }
  }
  // Through contacts and vias: each cut connects all overlapping lower and upper segments.
  for (const c of input.cuts) {
    const link = CUT_LINKS[c.layer];
    if (!link) continue;
    const px = (c.box.x1 + c.box.x2) / 2, py = (c.box.y1 + c.box.y2) / 2;
    const lowers = segs.filter((s) => link[0].includes(s.layer) && (inBox(s.box, px, py) || overlapsOpen(s.box, c.box)));
    const uppers = segs.filter((s) => s.layer === link[1] && (inBox(s.box, px, py) || overlapsOpen(s.box, c.box)));
    if (!lowers.length || !uppers.length) continue;
    const r = Math.max(1e-6, cutRes(c.layer)) * lowers.length * uppers.length;
    for (const lower of lowers) {
      const nl = nodeIn(lower, px, py);
      for (const upper of uppers) edges.push([nl, nodeIn(upper, px, py), r]);
    }
  }
  // Holds.
  const fixed = new Set<number>();
  const entries: { x: number; y: number }[] = [];
  for (const h of input.holds) {
    const s = segs.find((q) => q.layer === h.layer && inBox(q.box, h.x, h.y)) ?? segs.find((q) => inBox(q.box, h.x, h.y));
    if (!s) continue;
    fixed.add(nodeIn(s, h.x, h.y));
    entries.push({ x: Math.round(h.x), y: Math.round(h.y) });
  }
  // Loads: the net's diffusion or poly inside the device, else any of its shapes there, else the nearest point.
  const load = new Float64Array(nodes);
  const termNodes: number[][] = [];
  for (const l of input.loads) {
    let at = segs.filter((s) => (s.layer === "DIFF" || s.layer === "POLY") && overlapsOpen(s.box, l.box));
    if (!at.length) at = segs.filter((s) => overlapsOpen(s.box, l.box));
    // Spread along the terminal: every node of those shapes inside the device.
    let tn = at.flatMap((s) => {
      const inside = Array.from({ length: s.n }, (_, k) => s.first + k).filter((k) => inBox(l.box, cx[k], cy[k]));
      return inside.length ? inside : [nodeIn(s, (Math.max(s.box.x1, l.box.x1) + Math.min(s.box.x2, l.box.x2)) / 2, (Math.max(s.box.y1, l.box.y1) + Math.min(s.box.y2, l.box.y2)) / 2)];
    });
    if (!tn.length && nodes) {
      const mx = (l.box.x1 + l.box.x2) / 2, my = (l.box.y1 + l.box.y2) / 2;
      let best = 0;
      for (let k = 1; k < nodes; k++) if (Math.hypot(cx[k] - mx, cy[k] - my) < Math.hypot(cx[best] - mx, cy[best] - my)) best = k;
      tn = [best];
    }
    for (const k of tn) load[k] += l.current / tn.length;
    termNodes.push(tn);
  }
  const solved = fixed.size ? solve(nodes, edges, load, fixed, input.maxIter) : { x: new Float64Array(nodes), converged: nodes === 0, iterations: 0 };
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
  return {
    worstDrop: nodes ? Math.abs(v[worst]) : 0,
    worstAt: nodes ? { shape: nodeShape[worst], x: Math.round(cx[worst]), y: Math.round(cy[worst]) } : { shape: "", x: 0, y: 0 },
    shapes,
    terminals,
    entries,
    nodes,
    converged: solved.converged,
    ...(warning ? { warning } : {}),
  };
}

/** Conjugate gradient with a Jacobi preconditioner on the free nodes; fixed nodes are 0. */
function solve(n: number, edges: [number, number, number][], load: Float64Array, fixed: Set<number>, maxIterOverride?: number): { x: Float64Array; converged: boolean; iterations: number } {
  const adj: { to: number; g: number }[][] = Array.from({ length: n }, () => []);
  const diag = new Float64Array(n);
  for (const [a, b, r] of edges) {
    if (a === b) continue;
    const g = 1 / r;
    adj[a].push({ to: b, g });
    adj[b].push({ to: a, g });
    diag[a] += g;
    diag[b] += g;
  }
  // Nodes no pin reaches float (an open, which LVS reports): leave them out.
  const reach = new Uint8Array(n);
  const stack = [...fixed];
  for (const k of stack) reach[k] = 1;
  while (stack.length) {
    const k = stack.pop()!;
    for (const e of adj[k])
      if (!reach[e.to]) {
        reach[e.to] = 1;
        stack.push(e.to);
      }
  }
  const free = new Uint8Array(n);
  for (let k = 0; k < n; k++) free[k] = reach[k] && !fixed.has(k) ? 1 : 0;
  const mul = (x: Float64Array, out: Float64Array) => {
    for (let k = 0; k < n; k++) {
      if (!free[k]) {
        out[k] = 0;
        continue;
      }
      let s = diag[k] * x[k];
      for (const e of adj[k]) if (free[e.to]) s -= e.g * x[e.to];
      out[k] = s;
    }
  };
  const x = new Float64Array(n), r = new Float64Array(n), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
  for (let k = 0; k < n; k++) r[k] = free[k] ? load[k] : 0;
  const pre = () => {
    for (let k = 0; k < n; k++) z[k] = free[k] && diag[k] > 0 ? r[k] / diag[k] : 0;
  };
  pre();
  p.set(z);
  let rz = 0;
  for (let k = 0; k < n; k++) rz += r[k] * z[k];
  let norm0 = 0;
  for (let k = 0; k < n; k++) norm0 += r[k] * r[k];
  norm0 = Math.sqrt(norm0);
  if (norm0 === 0) return { x, converged: true, iterations: 0 };
  const maxIter = maxIterOverride ?? 20 * n + 100;
  let converged = false;
  let it = 0;
  for (; it < maxIter && rz > 0; it++) {
    mul(p, q);
    let pq = 0;
    for (let k = 0; k < n; k++) pq += p[k] * q[k];
    if (pq <= 0) break;
    const alpha = rz / pq;
    let rr = 0;
    for (let k = 0; k < n; k++) {
      x[k] += alpha * p[k];
      r[k] -= alpha * q[k];
      rr += r[k] * r[k];
    }
    if (Math.sqrt(rr) < 1e-13 * norm0) {
      converged = true;
      it++;
      break;
    }
    pre();
    let rz2 = 0;
    for (let k = 0; k < n; k++) rz2 += r[k] * z[k];
    if (rz2 <= 0) break;
    const beta = rz2 / rz;
    rz = rz2;
    for (let k = 0; k < n; k++) p[k] = z[k] + beta * p[k];
  }
  return { x, converged, iterations: it };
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
      for (const [role] of roles) loads.push({ device: sch!, role, box: d.bbox, current: i / roles.length });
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
    const sol = solveDrop({ pieces, cuts: ex.cuts.filter((c) => c.net === net), holds, loads, tech });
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
