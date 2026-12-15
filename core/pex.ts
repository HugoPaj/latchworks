// Post-layout parasitic extraction (PEX) and pre- vs post-layout comparison.
// Geometry-based wire resistance (sheet resistance, contact/via resistance), area + fringe
// capacitance to substrate, junction capacitance of drawn diffusion the device models do
// not already count, and coupling capacitance between neighbouring wires. The result is a
// runnable ngspice `.subckt` that uses the PDK's own device models.
// Pure: runs in the UI and in Node.

import { fmt } from "./expr.ts";
import { buildNetlist, type Circuit, type DeviceInstance, type PassiveInstance, type Subcircuit } from "./netlist.ts";
import { joinProbeNets } from "./chip-parts.ts";
import { findDevice, type Pdk, type PinRole } from "./pdk.ts";
import { LAYER, ROUTING, flatDeviceInstances, flattenBlocks, rawBlockDevices, rawDeviceSubckts, flattenLayout, rectilinearView, runLvs, type Box, type ExtractedDevice, type LayerName, type LayoutCell, type LayoutEnv } from "./layout.ts";
import { SpatialIndex } from "./layout-spatial.ts";
import { macroPortName, rawSubcktPorts } from "./layout-macro.ts";
import { couplingReach, disjointPieces, edgeFringe, edgeFringeModel, overlapCapacitance, overWells, sidewallCoupling, unshieldedRun } from "./pex-overlap.ts";
import { distributedNet, RESISTOR_HEAD_REACH, type RcNetResult } from "./pex-distributed.ts";
import { buildRcMesh, solveMesh, type MeshCut, type MeshPiece } from "./rc-mesh.ts";
import { extractLde, ldeValues, type LdeDevice } from "./pex-lde.ts";
import { waveExprDeps } from "./wavemath.ts";

export interface ParasiticTech {
  /**
   * Per layer: sheet resistance (ohm/sq), area cap (aF/µm²), fringe cap (aF/µm), coupling cap at
   * min spacing (aF/µm), and the sidewall offset (µm): at a gap g the coupling is
   * couplingCap · (s_min + couplingOffset) / (g + couplingOffset), Magic's `sidewall` form
   * (plain 1/g without one).
   */
  layers?: Partial<Record<LayerName, { sheetRes?: number; areaCap?: number; fringeCap?: number; couplingCap?: number; couplingOffset?: number; cutRes?: number }>>;
  /** Side-by-side coupling reaches this far (µm, Magic's `sidehalo`); 3 minimum spacings without it. */
  couplingHalo?: number;
  /** Fringe from an edge to a plate of another layer outside it (aF/µm), keyed "EDGE/PLATE" (core/pex-overlap.ts `edgeFringe`). */
  sideOverlapCap?: Record<string, number>;
  /** How far an edge's fringe spreads (µm, the Magic deck's `sidehalo`); without it only a plate at the edge takes it. */
  fringeHalo?: number;
  /**
   * Capacitance between two layers where they overlap (aF/µm²), keyed "UPPER/LOWER" ("MET2/MET1").
   * Derived from the layers' area capacitance when left out (core/pex-overlap.ts).
   */
  overlapCap?: Record<string, number>;
  /** Junction capacitance of drawn diffusion (aF/µm²). */
  junctionCap?: number;
  /** Where the numbers come from; written into the netlist header. */
  source?: string;
}

export interface PexOptions {
  /** Subcircuit ports, in order; the layout's ports (minus ground) when left out. */
  ports?: string[];
  /** Subcircuit name; `<layout>_pex` when left out. */
  name?: string;
  /** Overrides the PDK package's `layout.parasitics`; generic estimates are used when neither exists. */
  tech?: ParasiticTech;
  /** Couple wires up to this many minimum spacings apart (default 3). */
  couplingRange?: number;
  /** Ignore capacitors smaller than this (F), default 1e-18. */
  minCap?: number;
  /**
   * "lumped" (default): one node per net, a resistor to each device terminal. "distributed": an
   * RC network along the drawn wires and vias of each net, reduced (core/pex-distributed.ts).
   */
  mode?: "lumped" | "distributed";
  /**
   * Overlap capacitance between conductors on different layers of the stack: true (default)
   * for every pair of layers, a number for at most that many layers apart, false for none.
   * Conductors on the layers between a pair shield it (core/pex-overlap.ts).
   */
  overlap?: boolean | number;
  /** Write the transistors' layout-dependent effects (SA/SB/SD, well proximity) where their models take them (default true). */
  includeLde?: boolean;
  /** Distributed: most mesh nodes along one wire before reduction (default 16). */
  maxSegments?: number;
  /** Distributed: resistors below this are merged away (Ω, default 0.5). */
  minR?: number;
  /** Distributed: eliminate series and dangling nodes (default true). */
  reduce?: boolean;
  /**
   * Loop probes to keep as a break in the extraction (`loopBreaks`; default: those of the
   * circuit's loop-gain analyses). A break applies only when its `side` is among `ports`.
   */
  loopBreaks?: LoopBreak[];
}

/**
 * Where a schematic loop probe breaks its loop, for a post-layout loop-gain run. The layout
 * draws the probe as a wire, so its two nets are one net (`net`) there; the device terminals the
 * schematic has on the probe's other side (`side`) are taken off that net in the extraction and
 * brought out on a port `side` of their own, so the probe can sit between the two ports again.
 * The wire's R and C stay on `net`: the loop is broken right at those terminals.
 */
/** The pins a symmetric device may be extracted with the other way round (MOS d/s, a resistor's p/n). */
const BREAK_MATES: Record<string, string> = { d: "s", s: "d", p: "n", n: "p" };

export interface LoopBreak {
  probe: string;
  /** The net the layout has (the name the outside sees). */
  net: string;
  /** The probe's other net, brought out as a port. */
  side: string;
  /**
   * Device pins on `side`, by device id as `flattenBlocks` names it (`X1/M1`) and pin name; in
   * `PexResult.loopBreaks`, the extracted pins moved onto it (a resistor extracted the other way
   * round has its other pin there).
   */
  terminals: { device: string; pin: string }[];
}

export interface PexNetStats {
  net: string;
  /** Total wire + via resistance in ohm. */
  r: number;
  /** Total capacitance to ground in farad (wire + junction). */
  c: number;
  terminals: number;
}

export interface PexResult {
  name: string;
  ports: string[];
  subckt: Subcircuit;
  /** The `.subckt ... .ends` text (device lines use the PDK's models, which the parent netlist must load). */
  spice: string;
  /** The placed macros written into `subckt` as instances of their blocks' models (placement paths): `backAnnotate` drops those blocks from the parent. */
  macros?: string[];
  /** Blocks on a subcircuit of package devices only (a standard cell's SPICE) whose transistors the extraction holds: `backAnnotate` drops them too. */
  cells?: string[];
  nets: PexNetStats[];
  /** Capacitance between nets: side-by-side wires on a layer and overlaps between layers. */
  coupling: { a: string; b: string; c: number }[];
  stats: PexStats;
  /** The layout nets each parasitic R and C of `subckt` belongs to (a coupling capacitor: both). */
  owners: Record<string, string[]>;
  /** How the wiring was modelled. */
  mode?: "lumped" | "distributed";
  /** Distributed: the network's size per net, before and after reduction. */
  network?: { net: string; meshNodes: number; nodes: number; resistors: number }[];
  /** Overlap capacitance between layers (F), per net pair; also counted in `coupling`. */
  overlap?: { a: string; b: string; c: number }[];
  /** Layout-dependent effects of each transistor, by layout device id. */
  lde?: (LdeDevice & { schematic?: string; written: Record<string, number> })[];
  /** Values written into device lines, by instance id (kept so `pexOnlyNets` writes them again). */
  ldeParams?: Record<string, Record<string, number>>;
  /** Loop probes kept as a break: their `side` is a port and its device terminals are on it (`PexOptions.loopBreaks`). */
  loopBreaks?: LoopBreak[];
}

/**
 * Where a device's terminals meet the wiring: the middle of each of its copies (`parts`), else
 * the middle of its outline (a device merged from copies drawn apart has nothing at its middle).
 * A transistor's gate (`role` "gate") is its poly, reached on each of its own fingers (`gates`, one `group`), so a gate bar
 * shared by fingers counts for every gate net alike (on the nearest wire of any layer, a gate net
 * that is also a drain nearby would land on that drain's metal and leave its bar out); its other
 * terminals land on the nearest wire of any layer. Any other device is reached on metal (a
 * resistor's head, a fixed cell's pin), the lowest inside it.
 */
export function deviceAnchors(d: Pick<ExtractedDevice, "id" | "kind" | "bbox" | "parts" | "gates" | "dummy">, role?: string): { x: number; y: number; layer?: LayerName; metal?: true; box?: Box; group?: string }[] {
  const mos = d.kind === "nmos" || d.kind === "pmos";
  // A dummy carries no current: it is no terminal of the nets it is tied to.
  if (mos && d.dummy) return [];
  // A gate on each of its own fingers, as one terminal (`group`: its R is the mean over them):
  // in a modgen the outline's middle may lie on the partner's fingers, at one end of this gate's bar.
  if (mos && role === "gate" && d.gates?.length) {
    const group = `${d.id}|gate`;
    return d.gates.map((b) => ({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2, layer: "POLY" as LayerName, group }));
  }
  // A transistor whose fingers stand in clusters apart (a modgen split about a symmetry axis, rows
  // of a 2D one far apart): its source and drain are reached at each cluster, as one terminal; its
  // outline's middle may lie between them, on nothing of its own.
  if (mos && role !== "gate" && d.gates && d.gates.length > 1) {
    const cl = fingerClusters(d.gates);
    if (cl.length > 1) return cl.map((b) => ({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2, group: `${d.id}|${role ?? ""}` }));
  }
  return (d.parts?.length ? d.parts : [d.bbox]).map((b) => ({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2, ...(mos ? (role === "gate" ? { layer: "POLY" as LayerName } : {}) : { metal: true as const, box: b }) }));
}

/**
 * A transistor's gate fingers in clusters: fingers closer than 2 µm (or four gate lengths) to a
 * finger of the cluster belong to it, so interleaved fingers stay one cluster and halves far apart do not.
 */
function fingerClusters(gates: Box[]): Box[] {
  const L = Math.min(...gates.map((g) => Math.min(g.x2 - g.x1, g.y2 - g.y1)));
  const reach = Math.max(2000, 4 * L);
  const gap = (a: Box, b: Box) => Math.max(0, a.x1 - b.x2, b.x1 - a.x2, a.y1 - b.y2, b.y1 - a.y2);
  const of = gates.map((_, i) => i);
  const find = (i: number): number => (of[i] === i ? i : (of[i] = find(of[i])));
  for (let i = 0; i < gates.length; i++) for (let j = i + 1; j < gates.length; j++) if (gap(gates[i], gates[j]) <= reach) of[find(i)] = find(j);
  const out = new Map<number, Box>();
  gates.forEach((g, i) => {
    const r = find(i), b = out.get(r);
    out.set(r, b ? { x1: Math.min(b.x1, g.x1), y1: Math.min(b.y1, g.y1), x2: Math.max(b.x2, g.x2), y2: Math.max(b.y2, g.y2) } : { ...g });
  });
  return [...out.values()];
}

const sanitize = (n: string) => (n === "0" ? "0" : n.replace(/[^A-Za-z0-9_]/g, "_"));

/** The largest mesh (nodes) and terminal count the net resistance solves exactly (dense, all pairs); larger nets solve between their extreme terminals. */
const EXACT_NODES = 128;
const EXACT_ANCHORS = 32;

/**
 * Computes effective end-to-end resistance (Ohm) of a net from its RC mesh conductance matrix,
 * combining parallel metal paths and redundant via clusters in parallel: the largest between two
 * of its terminals. Anchors sharing a `group` are one terminal (a gate's fingers), reached at the
 * mean of the resistances to its anchors, as a bar feeding fingers along its length is.
 */
export function effectiveNetResistance(
  pieces: MeshPiece[],
  cuts: MeshCut[],
  anchors: { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box; group?: string }[],
  tech: ParasiticTech | undefined,
): number {
  // A contact counts where it lands on the net's poly (a gate's or a resistor head's); on a
  // diffusion, which is not in the mesh, it would only hang a stub its terminal could snap onto.
  const poly = pieces.filter((p) => p.layer === "POLY");
  cuts = cuts.filter((c) => c.layer !== "CONT" || poly.some((p) => p.box.x1 < c.box.x2 && p.box.x2 > c.box.x1 && p.box.y1 < c.box.y2 && p.box.y2 > c.box.y1));
  if (!pieces.length && !cuts.length) return 0;
  if (pieces.length === 1 && !cuts.length) {
    const p = pieces[0];
    const t = layerTech(tech, p.layer);
    const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
    return (t.sheetRes * Math.max(w, h)) / Math.max(1, Math.min(w, h));
  }
  const maxSeg = pieces.length > 24 ? 1 : 6;
  const mesh = buildRcMesh(pieces, cuts, tech, { maxSegments: maxSeg });
  if (mesh.nodes < 2 || !mesh.edges.length) return 0;
  // Contract zero-resistance edges first: touching same-layer joins and a cut's landings, which the
  // mesh floors at 1 µΩ. Solving through them leaves a matrix so ill-conditioned that the answer
  // would follow the order the edges were listed in.
  const ZERO_R = 1e-6;
  const parent = Array.from({ length: mesh.nodes }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const e of mesh.edges) if (e.r <= ZERO_R) parent[find(e.b)] = find(e.a);
  // Group positive-resistance edges into connected components of supernodes.
  const compUf = Array.from({ length: mesh.nodes }, (_, i) => find(i));
  const cfind = (i: number): number => (compUf[i] === i ? i : (compUf[i] = cfind(compUf[i])));
  const posEdges = mesh.edges.filter((e) => e.r > ZERO_R && find(e.a) !== find(e.b));
  if (!posEdges.length) return 0;
  for (const e of posEdges) compUf[cfind(find(e.b))] = cfind(find(e.a));

  // For huge nets (power rails with hundreds of devices), reduce anchors to geometric extremes
  // + a small sample so anchor lookup stays O(N) rather than O(A * N). The sample is taken in
  // geometric order (a mirrored net samples mirrored anchors only when the step divides evenly;
  // nets up to EXACT_ANCHORS anchors are solved exactly and are not sampled).
  let pickedAnchors = anchors;
  if (anchors.length > EXACT_ANCHORS) {
    anchors = [...anchors].sort((p, q) => p.x - q.x || p.y - q.y);
    let minX = anchors[0], maxX = anchors[0], minY = anchors[0], maxY = anchors[0];
    for (const a of anchors) {
      if (a.x < minX.x) minX = a;
      if (a.x > maxX.x) maxX = a;
      if (a.y < minY.y) minY = a;
      if (a.y > maxY.y) maxY = a;
    }
    const set = new Set([minX, maxX, minY, maxY]);
    const step = Math.max(1, Math.floor(anchors.length / 8));
    for (let i = 0; i < anchors.length; i += step) set.add(anchors[i]);
    pickedAnchors = [...set];
  }

  // A device terminal meets the net on metal (a contact on its head, gate or diffusion, or a
  // fixed cell's pin): the lowest metal of the net inside the device, else the nearest metal.
  const hasMetal = mesh.layer.some((l) => l !== "POLY" && l !== "DIFF");
  const level = (l: LayerName) => ROUTING.indexOf(l);
  const nearestSuper = (pt: { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box }) => {
    if (pt.metal && pt.box && hasMetal) {
      let pick = -1, pickLevel = Infinity, pickD = Infinity;
      for (let i = 0; i < mesh.nodes; i++) {
        const l = mesh.layer[i];
        if (l === "POLY" || l === "DIFF" || mesh.x[i] < pt.box.x1 || mesh.x[i] > pt.box.x2 || mesh.y[i] < pt.box.y1 || mesh.y[i] > pt.box.y2) continue;
        const lv = level(l), d = Math.hypot(mesh.x[i] - pt.x, mesh.y[i] - pt.y);
        if (lv < pickLevel || (lv === pickLevel && d < pickD)) { pick = i; pickLevel = lv; pickD = d; }
      }
      if (pick >= 0) return find(pick);
    }
    let bestLayer = -1, bestLayerD = Infinity;
    let best = 0, bestD = Infinity;
    const metalOnly = pt.metal && hasMetal;
    for (let i = 0; i < mesh.nodes; i++) {
      if (metalOnly && (mesh.layer[i] === "POLY" || mesh.layer[i] === "DIFF")) continue;
      const d = Math.hypot(mesh.x[i] - pt.x, mesh.y[i] - pt.y);
      if (pt.layer && mesh.layer[i] === pt.layer && d < bestLayerD) { bestLayerD = d; bestLayer = i; }
      if (d < bestD) { bestD = d; best = i; }
    }
    return find(bestLayer >= 0 ? bestLayer : best);
  };
  const anchorNodes = pickedAnchors.map((a) => {
    const node = nearestSuper(a);
    return { node, group: a.group ?? `@${node}` };
  });
  const anchorSuper = [...new Set(anchorNodes.map((a) => a.node))];

  const byComp = new Map<number, typeof posEdges>();
  for (const e of posEdges) {
    const c = cfind(find(e.a));
    const list = byComp.get(c);
    if (list) list.push(e);
    else byComp.set(c, [e]);
  }

  // A piece of poly reached only through contacts that no terminal lands on is a device's own
  // (a resistor's head, a gate's contacted end): its model carries that resistance, and no
  // current runs along it between the net's terminals.
  const anchoredComps = new Set(anchorSuper.map((n) => cfind(n)));
  const deviceOwnPoly = (edges: typeof posEdges) => anchoredComps.size > 0 && edges.every((e) => mesh.layer[e.a] === "POLY" && mesh.layer[e.b] === "POLY");

  let totalR = 0;
  for (const [comp, edges] of byComp) {
    if (!anchoredComps.has(comp) && deviceOwnPoly(edges)) continue;
    const nodes = [...new Set(edges.flatMap((e) => [find(e.a), find(e.b)]))];
    if (nodes.length < 2) continue;
    const idxOf = new Map(nodes.map((n, i) => [n, i]));
    let compAnchors = anchorSuper.filter((n) => idxOf.has(n)).map((n) => idxOf.get(n)!);
    // Fewer than two terminals in this piece of the net: from its terminal (or any end) to the
    // node farthest from it, so the value follows the geometry, not the order it was drawn in
    // (a mirrored copy measures the same).
    if (compAnchors.length < 2) {
      const far = (from: number) => {
        let best = from, bestD = -1;
        for (let i = 0; i < nodes.length; i++) {
          const d = Math.hypot(mesh.x[nodes[i]] - mesh.x[nodes[from]], mesh.y[nodes[i]] - mesh.y[nodes[from]]);
          if (d > bestD + 1e-6) { bestD = d; best = i; }
        }
        return best;
      };
      const start = compAnchors.length ? compAnchors[0] : far(0);
      compAnchors = [start, far(start)];
    }
    const N = nodes.length;
    if (N <= EXACT_NODES && compAnchors.length <= EXACT_ANCHORS) {
      // Exact nodal conductance solve for small/medium nets.
      const ref = compAnchors[0];
      const map = nodes.map((_, i) => (i === ref ? -1 : i < ref ? i : i - 1));
      const M = N - 1;
      const A = Array.from({ length: M }, () => new Float64Array(M));
      for (const e of edges) {
        const u = map[idxOf.get(find(e.a))!], v = map[idxOf.get(find(e.b))!];
        const g = 1 / e.r;
        if (u >= 0) A[u][u] += g;
        if (v >= 0) A[v][v] += g;
        if (u >= 0 && v >= 0) { A[u][v] -= g; A[v][u] -= g; }
      }
      const targets = compAnchors.slice(1).map((a) => map[a]);
      const rhs = targets.map((t) => {
        const b = new Float64Array(M);
        b[t] = 1;
        return b;
      });
      const sol = solveLinearMulti(A, rhs);
      // Resistance between the k-th and l-th anchors of this piece (0 is the reference).
      const K = compAnchors.length;
      const R = Array.from({ length: K }, () => new Float64Array(K));
      for (let i = 0; i < targets.length; i++) {
        R[0][i + 1] = R[i + 1][0] = sol[i][targets[i]];
        for (let j = i + 1; j < targets.length; j++) R[i + 1][j + 1] = R[j + 1][i + 1] = sol[i][targets[i]] + sol[j][targets[j]] - 2 * sol[i][targets[j]];
      }
      const at = new Map(compAnchors.map((a, k) => [nodes[a], k]));
      const groups = new Map<string, number[]>();
      for (const a of anchorNodes) {
        const k = at.get(a.node);
        if (k === undefined) continue;
        const list = groups.get(a.group);
        if (!list) groups.set(a.group, [k]);
        else if (!list.includes(k)) list.push(k);
      }
      let maxR = 0;
      const terms = [...groups.values()];
      if (terms.length >= 2) {
        for (let g = 0; g < terms.length; g++)
          for (let h = g + 1; h < terms.length; h++) {
            let sum = 0;
            for (const a of terms[g]) for (const b of terms[h]) sum += R[a][b];
            maxR = Math.max(maxR, sum / (terms[g].length * terms[h].length));
          }
      } else for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) maxR = Math.max(maxR, R[a][b]);
      totalR += maxR;
    } else {
      // Sparse Jacobi-PCG solve (O(E * iters)) for large meshes (e.g. chip-wide power rails).
      const localEdges = edges.map((e) => ({ a: idxOf.get(find(e.a))!, b: idxOf.get(find(e.b))!, r: e.r }));
      let minX = compAnchors[0], maxX = compAnchors[0], minY = compAnchors[0], maxY = compAnchors[0];
      for (const a of compAnchors) {
        const ni = nodes[a];
        if (mesh.x[ni] < mesh.x[nodes[minX]]) minX = a;
        if (mesh.x[ni] > mesh.x[nodes[maxX]]) maxX = a;
        if (mesh.y[ni] < mesh.y[nodes[minY]]) minY = a;
        if (mesh.y[ni] > mesh.y[nodes[maxY]]) maxY = a;
      }
      const pairs: [number, number][] = [];
      if (minX !== maxX) pairs.push([minX, maxX]);
      if (minY !== maxY && !(minY === minX && maxY === maxX) && !(minY === maxX && maxY === minX)) pairs.push([minY, maxY]);
      if (!pairs.length) pairs.push([compAnchors[0], compAnchors[compAnchors.length - 1]]);
      let maxR = 0;
      for (const [a, b] of pairs) {
        const load = new Float64Array(N);
        load[b] = 1;
        const sol = solveMesh(N, localEdges, load, new Set([a]), Math.min(2000, 20 * N + 100));
        if (sol.x[b] > maxR) maxR = sol.x[b];
      }
      totalR += maxR;
    }
  }
  return totalR;
}

function solveLinearMulti(A: Float64Array[], B: Float64Array[]): Float64Array[] {
  const n = A.length;
  const M = A.map((r) => Float64Array.from(r));
  const R = B.map((b) => Float64Array.from(b));
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    if (piv !== i) [M[i], M[piv]] = [M[piv], M[i]];
    if (piv !== i) for (const b of R) [b[i], b[piv]] = [b[piv], b[i]];
    const diag = M[i][i];
    if (Math.abs(diag) < 1e-18) continue;
    for (let j = i + 1; j < n; j++) {
      const f = M[j][i] / diag;
      if (!f) continue;
      for (let k = i; k < n; k++) M[j][k] -= f * M[i][k];
      for (const b of R) b[j] -= f * b[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    const diag = M[i][i];
    if (Math.abs(diag) < 1e-18) continue;
    for (const b of R) {
      let s = b[i];
      for (let k = i + 1; k < n; k++) s -= M[i][k] * b[k];
      b[i] = s / diag;
    }
  }
  return R;
}

function layerTech(tech: ParasiticTech | undefined, layer: LayerName) {
  const d = LAYER[layer];
  const o = tech?.layers?.[layer] ?? {};
  return { sheetRes: o.sheetRes ?? d.sheetRes ?? 0, areaCap: o.areaCap ?? d.areaCap ?? 0, fringeCap: o.fringeCap ?? d.fringeCap ?? 0, couplingCap: o.couplingCap ?? d.couplingCap ?? 0, cutRes: o.cutRes ?? d.cutRes ?? 0 };
}

/** The conducting routing stack: poly and every metal up to the top metals. */
const WIRES: LayerName[] = ROUTING;
const ovl = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));

const ROLE_KEYS: PinRole[] = ["drain", "gate", "source", "bulk", "plus", "minus", "anode", "cathode", "collector", "base", "emitter", "substrate", "centretap"];

/**
 * Extracts a post-layout netlist from the layout geometry: the devices (with their drawn
 * sizes, matched to the schematic's PDK device types, and their layout-dependent effects),
 * plus parasitic R and C on every net, lumped per net or distributed along the wiring.
 */
export function extractParasiticSubckt(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: PexOptions = {}): PexResult {
  const pdk = env.pdk;
  // Through the hierarchy: placed sub-cells are copied in, and their devices are X1/M1.
  layout = rectilinearView(flattenLayout(layout));
  const lvs = runLvs(circuit, layout, env);
  const ex = lvs.extraction;
  const ground = circuit.ground;
  const lam = layout.lambda;
  // The PDK package's own numbers (from its extraction deck) unless the caller overrides them.
  const tech: ParasiticTech | undefined = opts.tech ?? (pdk.layout?.parasitics as ParasiticTech | undefined);
  const name = opts.name ?? `${layout.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;
  const minCap = opts.minCap ?? 1e-18;
  const mode = opts.mode ?? "lumped";

  const pieces = ex.pieces;
  const netList = [...new Set(pieces.map((p) => p.net))];
  // Devices: geometry from the layout, device type from the matching schematic device.
  const byLayoutId = new Map(lvs.matchedDevices.map((m) => [m.layout, m.schematic]));
  // A standard cell's transistors too (its SPICE read device by device), so each keeps its model (an hvt PMOS).
  const schInst = new Map([...flatDeviceInstances(circuit), ...rawBlockDevices(circuit, pdk)].map((i) => [i.id, i]));
  const schOf = (d: ExtractedDevice) => {
    const schId = byLayoutId.get(d.id);
    return { schId, inst: schId ? schInst.get(schId) : undefined };
  };
  // A device no schematic one matches (a dummy finger) keeps the model it was drawn with.
  const pdkDeviceOf = (d: ExtractedDevice) => {
    const { inst } = schOf(d);
    return inst ? findDevice(pdk, inst.device) : (pdk.devices.find((x) => x.id === d.device && x.kind === d.kind) ?? pdk.devices.find((x) => x.id === pdk.defaultDevices[d.kind]) ?? pdk.devices.find((x) => x.kind === d.kind));
  };
  // Device terminals per net: the roles its model has a pin for (a MIM capacitor's plates, not the
  // substrate under it, which the extraction names but the model has no pin on: a node of that
  // net would float in the netlist and leave the operating point singular).
  const termsOn = new Map<string, { dev: ExtractedDevice; role: PinRole }[]>();
  for (const d of ex.devices) {
    const model = pdkDeviceOf(d);
    const has = model ? new Set(model.pins.map((p) => p.role)) : null;
    for (const role of ROLE_KEYS) {
      const net = d.terms[role];
      if (!net || net === "?" || (has && !has.has(role))) continue;
      termsOn.set(net, [...(termsOn.get(net) ?? []), { dev: d, role }]);
    }
  }

  // Resistance per net: single-piece nets use exact L/W sheet resistance; multi-piece or cut
  // nets compute effective end-to-end resistance from the RC mesh conductance matrix so parallel
  // straps and redundant via clusters combine in parallel rather than in series.
  const rNet = new Map<string, number>();
  const lc = (s: string) => s.toLowerCase();
  const wireSet = new Set(WIRES);
  const wirePiecesByNet = new Map<string, MeshPiece[]>();
  for (const p of pieces) {
    if (!wireSet.has(p.layer)) continue;
    let list = wirePiecesByNet.get(p.net);
    if (!list) wirePiecesByNet.set(p.net, (list = []));
    list.push({ shape: p.shape, layer: p.layer, box: p.box });
  }
  const cutsByNet = new Map<string, MeshCut[]>();
  // Contacts too: a gate's poly reaches its metal through one (`effectiveNetResistance` keeps those
  // on the net's poly).
  for (const c of ex.cuts) {
    let list = cutsByNet.get(c.net);
    if (!list) cutsByNet.set(c.net, (list = []));
    list.push({ layer: c.layer, box: c.box, shape: c.shape });
  }
  const pinsByNetLc = new Map<string, { x: number; y: number; layer: LayerName }[]>();
  for (const p of layout.pins) {
    const k = lc(p.net);
    let list = pinsByNetLc.get(k);
    if (!list) pinsByNetLc.set(k, (list = []));
    list.push({ x: (p.x1 + p.x2) / 2, y: (p.y1 + p.y2) / 2, layer: p.layer });
  }
  const labelsByNetLc = new Map<string, { x: number; y: number; layer: LayerName }[]>();
  for (const l of layout.labels) {
    const k = lc(l.text);
    let list = labelsByNetLc.get(k);
    if (!list) labelsByNetLc.set(k, (list = []));
    list.push({ x: l.x, y: l.y, layer: l.layer });
  }
  for (const net of new Set([...netList, ...termsOn.keys()])) {
    const wirePieces = wirePiecesByNet.get(net) ?? [];
    const netCuts = cutsByNet.get(net) ?? [];
    if (!wirePieces.length && !netCuts.length) continue;
    if (wirePieces.length === 1 && !netCuts.length) {
      const p = wirePieces[0];
      const t = layerTech(tech, p.layer);
      const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
      rNet.set(net, (t.sheetRes * Math.max(w, h)) / Math.max(1, Math.min(w, h)));
      continue;
    }
    const anchors = [
      ...(termsOn.get(net) ?? []).flatMap((t) => deviceAnchors(t.dev, t.role)),
      ...(pinsByNetLc.get(lc(net)) ?? []),
      ...(labelsByNetLc.get(lc(net)) ?? []),
    ];
    rNet.set(net, effectiveNetResistance(wirePieces, netCuts, anchors, tech));
  }

  // The capacitances are reckoned on the wiring with no area of a net counted twice (a via pad
  // on its riser, a strap over a rail): each cut piece names the piece it came from (`of`), which
  // the distributed network places its capacitance on.
  const capWires = disjointPieces(pieces.filter((p) => WIRES.includes(p.layer)));
  const ofPiece = new Map(capWires.map((p) => [p.id, p.of]));
  const of = (id: string) => ofPiece.get(id) ?? id;
  // Overlap capacitance between layers, and the area of each wire it shields from the substrate.
  const overlapLevels = opts.overlap === false ? 0 : typeof opts.overlap === "number" ? opts.overlap : WIRES.length;
  // A MIM capacitor's plates are the device's own capacitance, not the wiring's (`dielectrics`).
  const dielectrics = ex.dielectrics;
  const ov = overlapLevels > 0 ? overlapCapacitance(capWires, tech, { levels: overlapLevels, dielectrics }) : null;
  const ef = overlapLevels > 0 ? edgeFringe(capWires, tech, { levels: overlapLevels, dielectrics }) : null;
  // The edge model drops where a net's boxes meet; without it they are left out here (`seam`).
  const seamsInEdges = !(ef && edgeFringeModel(tech));

  // Coupling between nets (aF), per net pair and per piece pair.
  const coup = new Map<string, number>();
  const coupPieces: { a: string; b: string; aF: number; x: number; y: number }[] = [];
  const wells = ef ? pieces.filter((p) => p.layer === "NWELL" && p.net !== ground && p.net !== "?").map((p) => ({ id: p.id, box: p.box, net: p.net })) : [];
  // Capacitance to ground per net (aF), and per piece for the distributed network.
  const cNet = new Map<string, number>();
  const pieceCap = new Map<string, number>();
  const addC = (net: string, aF: number, piece?: string) => {
    cNet.set(net, (cNet.get(net) ?? 0) + aF);
    if (piece) pieceCap.set(piece, (pieceCap.get(piece) ?? 0) + aF);
  };
  const channels = pieces.filter((p) => p.layer === "DIFF" && p.channel);
  // A tie under poly is a MOS varactor's (its gate over the well's own tie), whose model holds that area too.
  const active = layout.shapes.filter((s) => s.layer === "DIFF" && s.role !== "guard");
  for (const p of capWires) {
    const t = layerTech(tech, p.layer);
    const wUm = (p.box.x2 - p.box.x1) / 1000, hUm = (p.box.y2 - p.box.y1) / 1000;
    let area = wUm * hUm, edge = 2 * (wUm + hUm) - (seamsInEdges ? p.seam / 1000 : 0);
    // Poly over a channel is the gate: the MOS model already holds its area and edge
    // (overlap) capacitance, so only field poly counts here.
    if (p.layer === "POLY")
      for (const c of active) {
        const o = { x1: Math.max(p.box.x1, c.x1), y1: Math.max(p.box.y1, c.y1), x2: Math.min(p.box.x2, c.x2), y2: Math.min(p.box.y2, c.y2) };
        if (o.x2 <= o.x1 || o.y2 <= o.y1) continue;
        area -= ((o.x2 - o.x1) * (o.y2 - o.y1)) / 1e6;
        const onEdge = (o.x1 === p.box.x1 ? o.y2 - o.y1 : 0) + (o.x2 === p.box.x2 ? o.y2 - o.y1 : 0) + (o.y1 === p.box.y1 ? o.x2 - o.x1 : 0) + (o.y2 === p.box.y2 ? o.x2 - o.x1 : 0);
        edge -= onEdge / 1000;
      }
    // Where a conductor lies right below, this wire's plate sees it, not the substrate.
    if (ov) area -= ov.shielded.get(p.id) ?? 0;
    // The fringe term is each edge's field to the substrate. When the package declares Magic's
    // model (sideOverlapCap, fringeHalo), plates below an edge and the layer's neighbours beside it
    // take their share of that field (edgeFringe: coupling to a plate, less to the substrate);
    // without it the fringe is kept whole.
    const fringe = Math.max(0, Math.max(0, edge) * t.fringeCap - (ef?.substrate.get(p.id) ?? 0));
    let toGround = Math.max(0, area) * t.areaCap + fringe;
    // With Magic's model, an N-well under the wire is a plate of the well's net, as in its decks.
    if (wells.length) {
      const fullArea = wUm * hUm, fullEdge = 2 * (wUm + hUm);
      for (const w of overWells(p.box, wells)) {
        const aF = Math.max(0, area) * t.areaCap * (w.areaUm2 / fullArea) + fringe * (w.edgeUm / fullEdge);
        if (aF <= 0) continue;
        toGround -= aF;
        if (w.net === p.net) continue;
        const k = [p.net, w.net].sort().join("\u0000");
        coup.set(k, (coup.get(k) ?? 0) + aF);
        const o = { x1: Math.max(p.box.x1, w.box.x1), y1: Math.max(p.box.y1, w.box.y1), x2: Math.min(p.box.x2, w.box.x2), y2: Math.min(p.box.y2, w.box.y2) };
        coupPieces.push({ a: p.of, b: w.well.id, aF, x: (o.x1 + o.x2) / 2, y: (o.y1 + o.y2) / 2 });
      }
    }
    addC(p.net, Math.max(0, toGround), p.of);
  }
  // Junction capacitance of diffusion the device models do not count (dogbone pads: the
  // models' ad/as/pd/ps cover the source and drain next to the gate, not a pad drawn over
  // them). The junction's other plate is the device's body: the well (bulk) net of a PMOS in
  // its n-well, the substrate of an NMOS, so the capacitor goes there, not to ground.
  const cj = tech?.junctionCap ?? LAYER.DIFF.areaCap ?? 0;
  const mosDevices = ex.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos");
  const touches = (a: Box, b: Box) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
  /** Junction capacitance (aF) per diffusion piece, with the net of its body plate. */
  const junction = new Map<string, { net: string; body: string; aF: number }>();
  for (const p of pieces) {
    if (p.layer !== "DIFF" || p.channel) continue;
    const ch = channels.filter((c) => ovl(c.box, p.box) > 0);
    if (!ch.length) continue;
    const excess = ((p.box.x2 - p.box.x1) * (p.box.y2 - p.box.y1) - ch.reduce((a, c) => a + ovl(c.box, p.box), 0)) / 1e6;
    if (excess <= 0) continue;
    const dev = mosDevices.find((d) => ch.some((c) => touches(d.bbox, c.box)) && d.terms.bulk && d.terms.bulk !== "?");
    // A pad on the body net itself (a source tied to its bulk) stays on ground as before.
    const body = dev?.terms.bulk && dev.terms.bulk !== p.net ? dev.terms.bulk : ground;
    const toBody = body !== ground && excess * cj * 1e-18 >= minCap;
    addC(p.net, excess * cj, toBody ? undefined : p.id);
    if (toBody) junction.set(p.id, { net: p.net, body, aF: excess * cj });
  }
  // Coupling between neighbouring wires of different nets (aF), per net pair and per piece pair
  // (the wells' share of the ground capacitance above is in it already).
  for (const layer of WIRES) {
    const t = layerTech(tech, layer);
    const smin = layout.rules.minSpacing[layer] ?? 3 * lam;
    const list = capWires.filter((p) => p.layer === layer);
    if (!list.length) continue;
    const reach = couplingReach(tech, smin, opts.couplingRange);
    const idx = new SpatialIndex(list.map((p, i) => ({ ...p.box, i })), Math.min(Math.max(2000, reach * 2), 4000));
    list.forEach((a, i) => {
      // Every piece within reach; the gap between a and any of them lies inside this box too.
      const near = idx.query({ x1: a.box.x1 - reach, y1: a.box.y1 - reach, x2: a.box.x2 + reach, y2: a.box.y2 + reach });
      const nearBoxes = near.map((s) => list[s.i].box);
      for (const q of near) {
        if (q.i <= i) continue;
        const b = list[q.i];
        if (a.net === b.net) continue;
        // Parallel run: overlap in one axis, a gap in the other; a wire of the layer between
        // them (any net) shields that part of the run.
        const run = unshieldedRun(a.box, b.box, nearBoxes);
        if (!run || run.gap > reach || run.open <= 0) continue;
        const c = sidewallCoupling(t.couplingCap, tech?.layers?.[layer]?.couplingOffset, smin, run.gap, run.open);
        const nk = [a.net, b.net].sort().join("\u0000");
        coup.set(nk, (coup.get(nk) ?? 0) + c);
        // The capacitor sits at the middle of the open part of the run.
        const along = (run.intervals[0][0] + run.intervals[run.intervals.length - 1][1]) / 2;
        const across = run.horizontal ? (Math.min(a.box.y2, b.box.y2) + Math.max(a.box.y1, b.box.y1)) / 2 : (Math.min(a.box.x2, b.box.x2) + Math.max(a.box.x1, b.box.x1)) / 2;
        coupPieces.push({ a: a.of, b: b.of, aF: c, x: run.horizontal ? along : across, y: run.horizontal ? across : along });
      }
    });
  }
  // Overlap between layers couples nets too.
  const pieceById = new Map(pieces.map((p) => [p.id, p]));
  const capById = new Map(capWires.map((p) => [p.id, p]));
  if (ov) {
    for (const [k, aF] of ov.pairs) coup.set(k, (coup.get(k) ?? 0) + aF);
    for (const o of ov.overlaps) {
      const u = capById.get(o.upper)!.box, l = capById.get(o.lower)!.box;
      coupPieces.push({ a: of(o.upper), b: of(o.lower), aF: o.aF, x: (Math.max(u.x1, l.x1) + Math.min(u.x2, l.x2)) / 2, y: (Math.max(u.y1, l.y1) + Math.min(u.y2, l.y2)) / 2 });
    }
  }
  if (ef) {
    for (const [k, aF] of ef.pairs) coup.set(k, (coup.get(k) ?? 0) + aF);
    for (const c of ef.couplings) coupPieces.push({ a: of(c.edge), b: of(c.plate), aF: c.aF, x: c.x, y: c.y });
  }

  // Build the subcircuit. A loop break applies only when the caller brings its side out.
  // A placed macro or standard cell the extraction holds (see below) brings out every net it
  // shares with the rest of the circuit (a bench source driving its input), which ports
  // counted from the schematic's devices alone leave inside.
  const heldIds = [
    ...(layout.opaque ?? []).filter((o) => o.foundry.macro).map((o) => o.id),
    ...heldCellIds(circuit, pdk, lvs.matchedDevices),
  ].filter((id) => circuit.instances.some((i) => "block" in i && i.id.toLowerCase() === id.toLowerCase()));
  const heldNets = new Set(circuit.instances.filter((i) => "block" in i && heldIds.some((h) => h.toLowerCase() === i.id.toLowerCase())).flatMap((i) => ("nets" in i ? i.nets : [])));
  const given = opts.ports ?? layout.ports;
  const wanted = heldIds.length ? [...given, ...backAnnotatePorts(circuit, { held: heldIds, start: false }).filter((n) => heldNets.has(n) && !given.includes(n))] : given;
  const breaks = (opts.loopBreaks ?? loopBreaks(circuit)).filter((b) => b.terminals.length && wanted.includes(b.side) && !netList.includes(b.side));
  const ports = wanted.filter((p) => p !== ground && (netList.includes(p) || breaks.some((b) => b.side === p)));
  const instances: Subcircuit["instances"] = [];
  const termNode = (net: string, dev: string, role: string) => (net === "?" ? `nc_${sanitize(dev)}_${role}` : `${sanitize(net)}_${sanitize(dev)}_${role}`);
  const centre = (net: string) => (net === ground ? "0" : sanitize(net));
  let ri = 0, cix = 0;
  const netStats: PexNetStats[] = [];
  const owners: Record<string, string[]> = {};
  const coupling: PexResult["coupling"] = [];
  /** Distributed: terminal node -> the network node it is joined to. */
  const termAlias = new Map<string, string>();
  const network: NonNullable<PexResult["network"]> = [];
  const allNets = new Set([...netList, ...termsOn.keys()]);
  if (mode === "distributed") {
    const nets = new Map<string, RcNetResult>();
    const lc = (s: string) => s.toLowerCase();
    for (const net of allNets) {
      const terms = termsOn.get(net) ?? [];
      netStats.push({ net, r: rNet.get(net) ?? 0, c: (cNet.get(net) ?? 0) * 1e-18, terminals: terms.length });
      const mine = pieces.filter((p) => p.net === net && (WIRES.includes(p.layer) || p.layer === "DIFF"));
      if (!mine.length) {
        for (const t of terms) termAlias.set(termNode(net, t.dev.id, t.role), centre(net));
        continue;
      }
      const pins = [
        ...layout.pins.filter((p) => lc(p.net) === lc(net)).map((p) => ({ x: (p.x1 + p.x2) / 2, y: (p.y1 + p.y2) / 2, layer: p.layer })),
        ...layout.labels.filter((l) => lc(l.text) === lc(net)).map((l) => ({ x: l.x, y: l.y, layer: l.layer })),
      ];
      const r = distributedNet({
        net,
        portName: centre(net),
        nodePrefix: `${net === ground ? "gnd" : sanitize(net)}_d`,
        pieces: mine.map((p) => ({ id: p.id, shape: p.shape, layer: p.layer, box: p.box })),
        cuts: ex.cuts.filter((c) => c.net === net).map((c) => ({ layer: c.layer, box: c.box, shape: c.shape })),
        pins,
        terminals: terms.map((t) => {
          const mos = t.dev.kind === "nmos" || t.dev.kind === "pmos";
          // Any other device: on its plates' poly at each finger (a varactor), else at each copy drawn apart.
          const plates = mos ? undefined : t.dev.plates?.[t.role];
          return { name: termNode(net, t.dev.id, t.role), box: t.dev.bbox, ...(mos ? (t.role === "gate" ? { at: "gate" as const, ...(t.dev.gates?.length ? { gates: t.dev.gates } : {}) } : { at: "diffusion" as const }) : plates?.length ? { at: "gate" as const, gates: plates } : { at: "metal" as const, ...(t.dev.kind === "resistor" ? { reach: RESISTOR_HEAD_REACH } : {}), ...(t.dev.parts && t.dev.parts.length > 1 ? { parts: t.dev.parts } : {}) }) };
        }),
        pieceCap: net === ground ? new Map() : pieceCap,
        tech,
        ...(opts.maxSegments !== undefined ? { maxSegments: opts.maxSegments } : {}),
        ...(opts.minR !== undefined ? { minR: opts.minR } : {}),
        ...(opts.reduce !== undefined ? { reduce: opts.reduce } : {}),
      });
      nets.set(net, r);
      for (const [t, node] of r.alias) termAlias.set(t, node);
      network.push({ net, meshNodes: r.meshNodes, nodes: r.nodes, resistors: r.resistors.length });
      for (const res of r.resistors) {
        owners[`pex${++ri}`] = [net];
        instances.push({ id: `pex${ri}`, passive: "r", conn: { p: res.a, n: res.b }, value: Math.max(1e-3, res.r) } as PassiveInstance);
      }
      if (net === ground) continue;
      for (const c of r.caps) {
        const f = c.aF * 1e-18;
        if (f < minCap) continue;
        owners[`pexg${++cix}`] = [net];
        instances.push({ id: `pexg${cix}`, passive: "c", conn: { p: c.node, n: ground }, value: f } as PassiveInstance);
      }
    }
    // Junction capacitance of diffusion pads to the device body (well or substrate net).
    for (const [pid, j] of junction) {
      const p = pieceById.get(pid)!;
      const f = j.aF * 1e-18;
      const node = nets.get(j.net)?.nodeAt(pid, (p.box.x1 + p.box.x2) / 2, (p.box.y1 + p.box.y2) / 2) ?? centre(j.net);
      owners[`pexb${++cix}`] = [j.net];
      instances.push({ id: `pexb${cix}`, passive: "c", conn: { p: node, n: centre(j.body) }, value: f } as PassiveInstance);
    }
    // Coupling capacitors land on the nodes nearest where the wires run side by side or cross.
    const nodeOf = (pieceId: string, x: number, y: number) => {
      const p = pieceById.get(pieceId)!;
      return nets.get(p.net)?.nodeAt(pieceId, x, y) ?? centre(p.net);
    };
    const byNodes = new Map<string, { a: string; b: string; na: string; nb: string; aF: number }>();
    for (const k of coupPieces) {
      const pa = pieceById.get(k.a)!, pb = pieceById.get(k.b)!;
      const na = nodeOf(k.a, k.x, k.y), nb = nodeOf(k.b, k.x, k.y);
      const key = [na, nb].sort().join("\u0000");
      const cur = byNodes.get(key);
      if (cur) cur.aF += k.aF;
      else byNodes.set(key, { a: pa.net, b: pb.net, na, nb, aF: k.aF });
    }
    for (const [k, aF] of coup) {
      const [a, b] = k.split("\u0000");
      if (aF * 1e-18 >= minCap) coupling.push({ a, b, c: aF * 1e-18 });
    }
    for (const e of byNodes.values()) {
      const c = e.aF * 1e-18;
      if (c < minCap || e.na === e.nb) continue;
      owners[`pexc${++cix}`] = [e.a, e.b];
      instances.push({ id: `pexc${cix}`, passive: "c", conn: { p: e.na, n: e.nb }, value: c } as PassiveInstance);
    }
  } else {
    for (const net of allNets) {
      const terms = termsOn.get(net) ?? [];
      const R = rNet.get(net) ?? 0;
      const Ctotal = (cNet.get(net) ?? 0) * 1e-18;
      netStats.push({ net, r: R, c: Ctotal, terminals: terms.length });
      // Junction capacitance to a body other than ground goes to that net.
      const body = new Map<string, number>();
      for (const j of junction.values()) if (j.net === net) body.set(j.body, (body.get(j.body) ?? 0) + j.aF * 1e-18);
      for (const [b, f] of body) {
        owners[`pexb${++cix}`] = [net];
        instances.push({ id: `pexb${cix}`, passive: "c", conn: { p: centre(net), n: centre(b) }, value: f } as PassiveInstance);
      }
      const C = Ctotal - [...body.values()].reduce((a, f) => a + f, 0);
      const branch = Math.max(1e-3, R / Math.max(1, terms.length));
      for (const t of terms) {
        owners[`pex${++ri}`] = [net];
        instances.push({ id: `pex${ri}`, passive: "r", conn: { p: centre(net), n: termNode(net, t.dev.id, t.role) }, value: branch } as PassiveInstance);
      }
      if (net === ground || C < minCap) continue;
      // half on the centre node, the rest shared by the terminals
      const share = terms.length ? C / 2 / terms.length : 0;
      // Capacitors are pexg… so their ids (the keys of `owners`) never equal a resistor's.
      owners[`pexg${++cix}`] = [net];
      instances.push({ id: `pexg${cix}`, passive: "c", conn: { p: centre(net), n: ground }, value: terms.length ? C / 2 : C } as PassiveInstance);
      if (share >= minCap)
        for (const t of terms) {
          owners[`pexj${++cix}`] = [net];
          instances.push({ id: `pexj${cix}`, passive: "c", conn: { p: termNode(net, t.dev.id, t.role), n: ground }, value: share } as PassiveInstance);
        }
    }
    for (const [k, aF] of coup) {
      const [a, b] = k.split("\u0000");
      const c = aF * 1e-18;
      if (c < minCap) continue;
      coupling.push({ a, b, c });
      owners[`pexc${++cix}`] = [a, b];
      instances.push({ id: `pexc${cix}`, passive: "c", conn: { p: centre(a), n: centre(b) }, value: c } as PassiveInstance);
    }
  }

  // Devices: geometry from the layout, device type from the matching schematic device (pdkDeviceOf).
  const ldeOf = new Map(extractLde(layout, ex).map((l) => [l.device, l]));
  const ldeOut: NonNullable<PexResult["lde"]> = [];
  const ldeParams: Record<string, Record<string, number>> = {};
  let xi = 0;
  /** Each extracted pin's layout net (`<instance>.<pin>`), lower case: a loop break moves the pins on its joined net. */
  const pinNets = new Map<string, string>();
  for (const d of ex.devices) {
    const { schId, inst } = schOf(d);
    const dev = pdkDeviceOf(d);
    if (!dev) continue;
    const params: Record<string, number> = { ...Object.fromEntries(Object.entries(dev.params).map(([k, p]) => [k, p.default])), ...(inst?.params ?? {}) };
    const fk = ["nf", "ng", "fingers", "nfing"].find((k) => k in dev.params);
    if (d.kind === "nmos" || d.kind === "pmos") {
      if ("w" in dev.params) params.w = round(d.w);
      if ("l" in dev.params) params.l = round(d.l);
      if (fk) params[fk] = d.fingers;
      if ("m" in dev.params) params.m = 1;
      // A device wider than the model allows in one instance (a 40-finger pass device or a
      // single-finger wide transistor): split into `m` parallel copies, each within the limit.
      const wMax = dev.params.w?.max;
      if (wMax && "w" in dev.params && "m" in dev.params && d.w > wMax) {
        let k = 1;
        for (let n = 2; n <= d.fingers; n++) if (d.fingers % n === 0 && d.w / n <= wMax) { k = n; break; }
        if (k === 1) {
          k = Math.ceil(d.w / wMax);
          params.w = round(d.w / k);
          if (fk) params[fk] = 1;
          params.m = k;
        } else {
          params.w = round(d.w / k);
          if (fk) params[fk] = d.fingers / k;
          params.m = k;
        }
        for (const ak of ["ad", "as", "pd", "ps"]) if (inst?.params?.[ak] !== undefined) params[ak] = round(inst.params[ak] / k);
      }
      // Fingers in alike separate diffusions (a matched modgen's): one copy per diffusion, so the
      // model sees each copy's own SA, SB and SD instead of one shared diffusion's.
      const isl = opts.includeLde !== false ? ldeOf.get(d.id)?.islands : undefined;
      if (isl && fk && "m" in dev.params && params.m === 1 && d.fingers % isl === 0) {
        params.w = round(d.w / isl);
        params[fk] = d.fingers / isl;
        params.m = isl;
      }
    } else if (d.kind === "resistor" || d.kind === "capacitor" || d.kind === "diode") {
      if ("w" in dev.params) params.w = round(d.w);
      if ("l" in dev.params) params.l = round(d.l);
      if ("m" in dev.params) params.m = d.m;
    } else if (d.kind === "inductor") {
      // The coil as drawn: its width, space, inner diameter and turns measured under its marker (the model is of that coil).
      for (const k of ["w", "s", "d", "nr"]) if (d.params?.[k] !== undefined && k in dev.params) params[k] = d.params[k];
    } else if ("m" in dev.params) params.m = d.m;
    const conn: Record<string, string> = {};
    const id = sanitize(schId ?? `${d.id}_x${++xi}`);
    for (const pin of dev.pins) {
      const net = d.terms[pin.role] ?? ex.substrate;
      const t = termNode(net, d.id, pin.role);
      conn[pin.name] = termAlias.get(t) ?? t;
      pinNets.set(`${id}.${pin.name}`, net.toLowerCase());
    }
    const l = ldeOf.get(d.id);
    const written = l && opts.includeLde !== false ? ldeValues(dev, l, fk ? params[fk] : 1, params.m ?? 1) : {};
    const hasLde = Object.keys(written).length > 0;
    instances.push({ id, device: dev.id, conn, params, ...(hasLde ? { lde: written } : {}) } as DeviceInstance);
    if (hasLde) ldeParams[id] = written;
    if (l) ldeOut.push({ ...l, ...(schId ? { schematic: schId } : {}), written });
  }

  // A placed hardened macro is a closed box: an instance of its block's model (the XSPICE or
  // SPICE view the schematic runs) on the extracted nets at its pins, so the run after layout keeps it.
  const schBlocks = new Map(flattenBlocks(joinProbeNets(circuit)).instances.filter((i): i is Extract<Circuit["instances"][number], { block: string }> => "block" in i).map((i) => [i.id.toLowerCase(), i]));
  // A standard cell placed in the cell itself: its transistors are in the extraction.
  const heldCells = heldCellIds(circuit, pdk, lvs.matchedDevices);
  const macros: string[] = [];
  for (const op of layout.opaque ?? []) {
    if (!op.foundry.macro) continue;
    const inst = schBlocks.get(op.id.toLowerCase());
    const ports = inst ? rawSubcktPorts(circuit.rawSubckts ?? [], inst.block) : null;
    if (!inst || !ports || ports.length !== inst.nets.length) continue;
    const nets = ports.map((port, k) => {
      const pin = op.pins.find((p) => macroPortName(p.name).toLowerCase() === macroPortName(port).toLowerCase());
      const x = pin ? (pin.box.x1 + pin.box.x2) / 2 : 0, y = pin ? (pin.box.y1 + pin.box.y2) / 2 : 0;
      const piece = pin ? pieces.find((q) => q.layer === pin.layer && q.box.x1 <= x && x <= q.box.x2 && q.box.y1 <= y && y <= q.box.y2) : undefined;
      // A wire the extraction named (a label, a port) is the pin's node; else the schematic's net.
      return centre(piece && piece.net !== "?" && !/^net\d+$/.test(piece.net) ? piece.net : inst.nets[k]);
    });
    instances.push({ id: sanitize(op.id), block: inst.block, nets } as Subcircuit["instances"][number]);
    macros.push(op.id);
  }

  // Loop breaks: the schematic's terminals on a probe's other side move to that side's port. A
  // device whose ends are alike may stand the other way round in the layout (a resistor's plus
  // drawn on the far net, a transistor's drain and source swapped): its pins on the joined net
  // move then, as many as the schematic has on the side.
  for (const [k, b] of breaks.entries()) {
    const joined = b.net.toLowerCase();
    const moved: LoopBreak["terminals"] = [];
    for (const device of new Set(b.terminals.map((t) => t.device))) {
      const inst = instances.find((i): i is DeviceInstance => "device" in i && i.id === sanitize(device));
      if (!inst) continue;
      const pins = b.terminals.filter((t) => t.device === device && t.pin in inst.conn).map((t) => t.pin);
      // A device extracted the other way round (mirrored) has the probe's net on the mate of the
      // pin the schematic names: drain for source, minus for plus. Any other pin moves as named.
      const on = (pin: string) => pinNets.get(`${inst.id}.${pin}`) === joined;
      const move: string[] = [];
      for (const pin of pins) {
        const mate = BREAK_MATES[pin];
        move.push(!on(pin) && mate && mate in inst.conn && on(mate) && !pins.includes(mate) && !move.includes(mate) ? mate : pin);
      }
      for (const pin of move) inst.conn = { ...inst.conn, [pin]: sanitize(b.side) };
      moved.push(...move.map((pin) => ({ device, pin })));
    }
    // The pins the extraction moved, which a device drawn the other way round has as its others.
    breaks[k] = { ...b, terminals: moved };
  }

  const subckt: Subcircuit = { name, ports: ports.map(sanitize), instances };
  const head = [
    `* Latchworks post-layout extraction of ${layout.name} (${pdk.id})`,
    `* ${lvs.summary}`,
    `* Wire parasitics: ${tech?.source ?? (tech ? "values given by the caller" : "generic estimates, because this PDK package has no layout.parasitics section")}`,
    ...breaks.map((b) => `* Loop probe ${b.probe} kept as a break: ${b.terminals.map((t) => `${t.device}.${t.pin}`).join(", ")} on port ${sanitize(b.side)}, the wiring on ${sanitize(b.net)}`),
    `* Model: ${mode === "distributed" ? `distributed RC along the wiring (${network.reduce((a, n) => a + n.nodes, 0)} nodes from ${network.reduce((a, n) => a + n.meshNodes, 0)})` : "lumped per net"}; ${ov ? "overlap between layers counted" : "no overlap between layers"}${Object.keys(ldeParams).length ? `; layout-dependent effects written for ${Object.keys(ldeParams).length} transistor(s)` : ""}`,
  ];
  const spice = subcktSpice(subckt, ground, pdk, head);
  const overlap = ov ? [...ov.pairs].map(([k, aF]) => { const [a, b] = k.split("\u0000"); return { a, b, c: aF * 1e-18 }; }).filter((o) => o.c >= minCap) : [];
  return {
    name,
    ports: subckt.ports,
    subckt,
    spice,
    nets: netStats,
    coupling,
    stats: parsePexStats(spice),
    owners,
    mode,
    ...(mode === "distributed" ? { network } : {}),
    overlap,
    lde: ldeOut,
    ...(Object.keys(ldeParams).length ? { ldeParams } : {}),
    ...(breaks.length ? { loopBreaks: breaks } : {}),
    ...(macros.length ? { macros } : {}),
    ...(heldCells.length ? { cells: heldCells } : {}),
  };
}

/** The `.subckt … .ends` text of an extracted subcircuit, with the header lines and the device list. */
function subcktSpice(subckt: Subcircuit, ground: string, pdk: Pdk, head: string[]): string {
  const { name, instances } = subckt;
  const wrap: Circuit = { format: "latchworks.circuit/0", name, ground, subcircuits: [subckt], instances: [], analyses: [] };
  const text = buildNetlist(wrap, pdk).split("\n");
  const from = text.findIndex((l) => l.startsWith(`.subckt ${name} `) || l === `.subckt ${name}`);
  const to = text.findIndex((l, i) => i > from && l.startsWith(`.ends ${name}`));
  // The netlister writes each transistor's measured LDE (`DeviceInstance.lde`) over its template's `sa=…`.
  const body = text.slice(from, to + 1);
  // The models the netlister writes beside it (a spiral inductor's, one per measured size): the
  // extraction's devices reference them, so they go with it.
  const models: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (i === from || !/^\.subckt\s/i.test(text[i])) continue;
    const end = text.findIndex((l, j) => j > i && /^\.ends\b/i.test(l));
    if (end < 0) break;
    models.push(...text.slice(i, end + 1));
    i = end;
  }
  const lines = [
    ...head,
    `* ${instances.filter((i) => "passive" in i && i.passive === "r").length} parasitic resistors, ${instances.filter((i) => "passive" in i && i.passive === "c").length} parasitic capacitors`,
    `${PEX_DEVICES_TAG} ${[...new Set(instances.filter((i): i is DeviceInstance => "device" in i).map((i) => i.device))].join(" ")}`,
  ];
  return [...lines, ...models, ...body].join("\n") + "\n";
}

// ---------- back-annotation ----------

export interface NetParasitic {
  /** The net's name in the layout (the schematic's, when LVS is clean). */
  net: string;
  /** Wire and via resistance (Ω). */
  r: number;
  /** Capacitance to ground (F). */
  c: number;
  /** Coupling capacitance to other nets (F), largest first. */
  couplings: { net: string; c: number }[];
  /** Total coupling capacitance (F). */
  cc: number;
  terminals: number;
}

/** Per-net parasitics of an extraction, by lower-case net name, for annotating the schematic. */
export function netParasitics(pex: Pick<PexResult, "nets" | "coupling">): Map<string, NetParasitic> {
  const out = new Map<string, NetParasitic>();
  for (const n of pex.nets) out.set(n.net.toLowerCase(), { net: n.net, r: n.r, c: n.c, couplings: [], cc: 0, terminals: n.terminals });
  for (const k of pex.coupling)
    for (const [a, b] of [[k.a, k.b], [k.b, k.a]]) {
      const e = out.get(a.toLowerCase());
      if (!e) continue;
      e.couplings.push({ net: b, c: k.c });
      e.cc += k.c;
    }
  for (const e of out.values()) e.couplings.sort((x, y) => y.c - x.c);
  return out;
}

/**
 * The extraction with the parasitics of `nets` only: the other nets' resistors become 1 mΩ
 * (so the netlist keeps its nodes) and their capacitors are left out; a coupling capacitor
 * stays when either of its nets is kept. Used to find which nets move a spec most.
 */
export function pexOnlyNets(pex: PexResult, pdk: Pdk, nets: string[]): PexResult {
  const keep = new Set(nets.map((n) => n.toLowerCase()));
  const kept = (id: string) => (pex.owners[id] ?? []).some((n) => keep.has(n.toLowerCase()));
  const instances: Subcircuit["instances"] = [];
  for (const i of pex.subckt.instances) {
    if (!("passive" in i) || !pex.owners[i.id] || kept(i.id)) instances.push(i);
    else if (i.passive === "r") instances.push({ ...i, value: 1e-3 });
  }
  const subckt: Subcircuit = { ...pex.subckt, instances };
  const spice = subcktSpice(subckt, "0", pdk, [`* Parasitics of ${nets.join(", ")} only`]);
  return { ...pex, subckt, spice, stats: parsePexStats(spice) };
}

/**
 * The extraction with one net's parasitics changed, for a finite-difference sensitivity
 * (core/pex-budget.ts): `addC` farads more to ground on the net's centre node, every resistor of
 * the net (and only of it) scaled by `scaleR`, and `couple` a capacitor of `c` farads between
 * the net and another net. Nothing else of the netlist changes.
 */
export function scaleNetParasitics(pex: PexResult, pdk: Pdk, change: { net: string; addC?: number; scaleR?: number; couple?: { net: string; c: number } }): PexResult {
  const lc = change.net.toLowerCase();
  const nodeOf = (net: string) => (net === "0" ? "0" : sanitize(net));
  const groundCap = pex.subckt.instances.find((i): i is PassiveInstance => "passive" in i && i.passive === "c" && i.id.startsWith("pexg"));
  const ground = (groundCap?.conn as Record<string, string> | undefined)?.n ?? "0";
  const instances: Subcircuit["instances"] = pex.subckt.instances.map((i) => {
    if (change.scaleR === undefined || !("passive" in i) || i.passive !== "r") return i;
    const own = pex.owners[i.id];
    if (!own || own.length !== 1 || own[0].toLowerCase() !== lc) return i;
    return { ...i, value: Math.max(1e-3, (i.value as number) * change.scaleR) } as PassiveInstance;
  });
  const owners = { ...pex.owners };
  if (change.addC && change.addC > 0) {
    owners.pexsensc = [change.net];
    instances.push({ id: "pexsensc", passive: "c", conn: { p: nodeOf(change.net), n: ground }, value: change.addC } as PassiveInstance);
  }
  if (change.couple && change.couple.c > 0) {
    owners.pexsensk = [change.net, change.couple.net];
    instances.push({ id: "pexsensk", passive: "c", conn: { p: nodeOf(change.net), n: nodeOf(change.couple.net) }, value: change.couple.c } as PassiveInstance);
  }
  const subckt: Subcircuit = { ...pex.subckt, instances };
  const spice = subcktSpice(subckt, "0", pdk, [`* Parasitics of ${change.net} changed for a sensitivity run`]);
  return { ...pex, subckt, spice, owners, stats: parsePexStats(spice) };
}

/**
 * The circuit simulated with its layout: the laid-out devices (and the blocks that the layout
 * places) are replaced by the extracted subcircuit on the same nets; sources, loads and other
 * test-bench parts stay. Throws when a port of the extraction has no net in the circuit.
 */
/**
 * The nets an extraction must bring out to be back-annotated into `circuit`: the cell's ports
 * and every net its laid-out devices share with the rest of the circuit (sources, loads), but
 * not ground or global nets, which reach inside by name.
 */
/**
 * A laid-out block's ideal R, C and L that no layout holds (the load its cell was tested into), on
 * the parent's nets: each on the block's ports, the rails, or nets only such parts use (an RC load's
 * middle, named `<block>_<net>`). One wired into the block's devices inside it is left out. The run
 * after layout keeps them, so a block is loaded as before layout; their nets are extraction ports.
 */
export function blockLoads(circuit: Circuit): Circuit["instances"] {
  const subs = new Map((circuit.subcircuits ?? []).map((sc) => [sc.name, sc]));
  const rails = new Set(["0", circuit.ground, ...(circuit.globals ?? [])]);
  const netsOf = (i: { conn?: Record<string, string>; nets?: string[] }) => (Array.isArray(i.nets) ? i.nets : i.conn ? Object.values(i.conn) : []);
  const out: Circuit["instances"] = [];
  for (const b of circuit.instances) {
    if (!("block" in b)) continue;
    const sub = subs.get(b.block);
    if (!sub) continue;
    const coupled = new Set((sub.couplings ?? []).flatMap((k) => [k.l1, k.l2]));
    const own = sub.instances.filter((i): i is Extract<typeof i, { passive: unknown }> => "passive" in i && !coupled.has(i.id));
    // Nets of what the layout draws (devices, blocks): a part on one of them that is no port is part of the design.
    const drawn = new Set(sub.instances.filter((i) => !own.includes(i as never)).flatMap((i) => netsOf(i as never)));
    const outer = (n: string): string | undefined => {
      const k = sub.ports.indexOf(n);
      if (k >= 0) return b.nets[k];
      if (rails.has(n)) return n;
      return drawn.has(n) ? undefined : `${b.id}_${n}`;
    };
    for (const i of own) {
      const conn = Object.fromEntries(Object.entries(i.conn).map(([pin, n]) => [pin, outer(n)]));
      if (Object.values(conn).every((n) => n !== undefined)) out.push({ ...i, id: `${b.id}_${i.id}`, conn: conn as typeof i.conn });
    }
  }
  return out;
}

/**
 * The nets a cell's measurements read, for `backAnnotatePorts`'s `observe`: a signal or reference
 * (`out`, `v(out)`, both of `v(p, n)`), and every voltage an '=' signal or an expression spec reads
 * (`=v(a)-v(b)`, `at(v(in), t_fall)`). A source's current is no net; a name that is no net of the
 * circuit (a spec's, a noise curve's) is passed over by `backAnnotatePorts`.
 */
export function observedNets(measurements: { signal?: string; reference?: string; expr?: string }[]): string[] {
  const out = new Set<string>();
  const voltage = (v: string) => {
    const m = /^\s*v\(([^()]*)\)\s*$/i.exec(v);
    if (m) for (const n of m[1].split(",")) if (n.trim()) out.add(n.trim());
  };
  for (const m of measurements) {
    for (const s of [m.signal, m.reference]) {
      if (!s?.trim()) continue;
      if (s.trim().startsWith("=")) for (const d of waveExprDeps(s.trim().slice(1))) voltage(d);
      else if (/^\s*v\(/i.test(s)) voltage(s);
      else if (!/[()]/.test(s)) out.add(s.trim());
    }
    if (m.expr?.trim()) for (const d of waveExprDeps(m.expr)) voltage(d);
  }
  return [...out];
}

export function backAnnotatePorts(circuit: Circuit, opts: { loopBreaks?: LoopBreak[]; observe?: string[]; start?: boolean; held?: string[] } = {}): string[] {
  // A loop probe is a wire on the chip: the layout has its two nets as one, except where a
  // loop-gain analysis breaks the loop at it (its other side is then a port of its own).
  const breaks = (opts.loopBreaks ?? loopBreaks(circuit)).filter((b) => b.terminals.length);
  circuit = joinProbeNets(circuit, { keep: new Set(breaks.map((b) => b.probe)) });
  const defined = new Set((circuit.subcircuits ?? []).map((s) => s.name));
  // A block the extraction holds (a placed macro, a standard cell placed in the cell: `held`) is laid out too.
  const held = new Set((opts.held ?? []).map((h) => h.toLowerCase()));
  const laid = (i: Circuit["instances"][number]) => "device" in i || ("block" in i && (defined.has(i.block) || held.has(i.id.toLowerCase())));
  const netsOf = (i: Circuit["instances"][number]) => ("nets" in i && Array.isArray(i.nets) ? i.nets : "conn" in i && i.conn ? Object.values(i.conn as Record<string, string>) : []);
  const inner = new Set(circuit.instances.filter(laid).flatMap(netsOf));
  const outer = new Set([...circuit.instances.filter((i) => !laid(i)), ...blockLoads(circuit)].flatMap(netsOf));
  const skip = new Set([circuit.ground, "0", ...(circuit.globals ?? [])].map((n) => n.toLowerCase()));
  const out: string[] = [];
  // A net the measurements read (a testbench's output nothing loads) is brought out too, so the run after layout still has it.
  // So are the nets the run starts from (.ic) or is guided by (.nodeset): inside the extraction
  // they would name no node, and an oscillator kicked by one would start differently after layout.
  // (`start: false` leaves them out: `backAnnotate` brings out a net an extraction keeps inside itself.)
  const start = opts.start === false ? [] : [...(circuit.ic ?? []), ...(circuit.nodeset ?? [])].map((x) => x.net);
  const observe = new Set([...(opts.observe ?? []), ...start].map((n) => n.toLowerCase()));
  for (const n of [...(circuit.ports ?? []), ...[...inner].filter((n) => outer.has(n) || observe.has(n.toLowerCase()))]) if (inner.has(n) && !skip.has(n.toLowerCase()) && !out.includes(n)) out.push(n);
  // A kept probe sits between the wiring's net and its side: both are brought out.
  for (const b of breaks) if (b.terminals.length) for (const n of [b.net, b.side]) if (!skip.has(n.toLowerCase()) && !out.includes(n)) out.push(n);
  return out;
}

/**
 * The loop probes of the cell itself (not inside a block) that a loop-gain analysis breaks the
 * loop at, each with the net the layout has, the side that becomes a port, and the device pins
 * on that side. A probe whose other side reaches no laid-out device needs no break.
 */
export function loopBreaks(circuit: Circuit): LoopBreak[] {
  const top = new Map(circuit.instances.filter((i) => "probe" in i).map((i) => [i.id, i as Extract<Circuit["instances"][number], { probe: unknown }>]));
  const ids = [...new Set(circuit.analyses.flatMap((a) => (a.type === "stb" && top.has(a.probe) ? [a.probe] : [])))];
  const out: LoopBreak[] = [];
  for (const id of ids) {
    const probe = top.get(id)!;
    // The name the layout keeps for the joined net; the other one becomes the port.
    const joined = joinProbeNets(circuit).instances.find((i) => i.id === id) as typeof probe;
    const net = joined.conn.p;
    const side = probe.conn.n !== net ? probe.conn.n : probe.conn.p;
    if (side === net || side === circuit.ground || side === "0") continue;
    const flat = flattenBlocks(joinProbeNets(circuit, { keep: new Set([id]) }));
    const terminals = flat.instances.flatMap((i) => ("device" in i ? Object.entries(i.conn).filter(([, n]) => n === side).map(([pin]) => ({ device: i.id, pin })) : []));
    out.push({ probe: id, net, side, terminals });
  }
  return out;
}

/** The standard cells placed in the cell itself (blocks on a raw `.subckt` of package devices) whose transistors the layout holds. */
function heldCellIds(circuit: Circuit, pdk: LayoutEnv["pdk"], matched: { schematic: string }[]): string[] {
  const readCells = rawDeviceSubckts(circuit, pdk);
  return circuit.instances.filter((i) => "block" in i && readCells.has(i.block.toLowerCase()) && matched.some((m) => m.schematic.startsWith(`${i.id}/`))).map((i) => i.id);
}

export function backAnnotate(circuit: Circuit, pex: Pick<PexResult, "name" | "ports" | "spice" | "macros" | "cells"> & { loopBreaks?: LoopBreak[]; subckt?: Subcircuit }): Circuit {
  // The layout draws a loop probe as a wire, so its two nets are one in the extraction too,
  // except a probe the extraction kept as a break (`PexResult.loopBreaks`): its loop-gain
  // analysis runs on the laid-out circuit, broken where the schematic breaks it.
  const kept = pex.loopBreaks ?? [];
  circuit = joinProbeNets(circuit, { keep: new Set(kept.map((b) => b.probe)) });
  const nets = new Set<string>([circuit.ground, ...(circuit.ports ?? []), ...(circuit.globals ?? [])]);
  for (const i of circuit.instances) {
    if ("conn" in i && i.conn) for (const n of Object.values(i.conn as Record<string, string>)) nets.add(n);
    if ("nets" in i && Array.isArray(i.nets)) for (const n of i.nets) nets.add(n);
  }
  const bySanitized = new Map([...nets].map((n) => [sanitize(n), n]));
  const portNets = pex.ports.map((p) => {
    const n = bySanitized.get(p) ?? [...nets].find((x) => sanitize(x).toLowerCase() === p.toLowerCase());
    if (!n) throw new Error(`The extracted cell has a port ${p} that the schematic does not have. Make the layout's pins match the schematic's ports (run LVS), then extract again.`);
    return n;
  });
  const missing = backAnnotatePorts(circuit, { loopBreaks: kept, start: false, held: [...(pex.macros ?? []), ...(pex.cells ?? [])] }).filter((n) => !pex.ports.some((p) => p.toLowerCase() === sanitize(n).toLowerCase()));
  if (missing.length) throw new Error(`The extraction does not bring out ${missing.join(", ")}, which the rest of the circuit drives or loads. Extract with those nets as ports (and pins on them in the layout), then run again.`);
  const defined = new Set((circuit.subcircuits ?? []).map((s) => s.name));
  // A probe now on one net is the wire it stands for (a source shorted on itself stops the
  // simulator), and a loop-gain analysis through it has no loop left to break.
  const shorted = new Set(circuit.instances.filter((i) => "probe" in i && i.conn.p === i.conn.n).map((i) => i.id));
  // A macro block, or a standard cell, the extraction holds (placed in the layout) is not kept beside it.
  const inPex = new Set([...(pex.macros ?? []), ...(pex.cells ?? [])].map((m) => m.toLowerCase()));
  const instances = circuit.instances.filter((i) => !("device" in i) && !("block" in i && (defined.has(i.block) || inPex.has(i.id.toLowerCase()))) && !shorted.has(i.id));
  const analyses = circuit.analyses.filter((a) => !(a.type === "stb" && shorted.has(a.probe)));
  const loads = blockLoads(circuit);
  // A schematic net the extraction keeps inside (Magic's brings out the layout's pins only) is
  // brought out as a port of its own, on the net of that name: a spec, a plot, an .ic or a
  // .nodeset on it reads the laid-out node as it read the schematic's. Nothing else connects
  // there, so the circuit is unchanged.
  const netsOf = (i: Circuit["instances"][number]) => ("nets" in i && Array.isArray(i.nets) ? i.nets : "conn" in i && i.conn ? Object.values(i.conn as Record<string, string>) : []);
  const top = new Set([circuit.ground, "0", ...(circuit.globals ?? []), ...portNets, ...[...instances, ...loads].flatMap(netsOf)].map((n) => n.toLowerCase()));
  const inner = innerNodes(pex.spice, pex.name);
  const taken = new Set(pex.ports.map((p) => p.toLowerCase()));
  const brought = [...nets].flatMap((n) => {
    const node = inner.get(sanitize(n).toLowerCase());
    if (!node || top.has(n.toLowerCase()) || taken.has(node.toLowerCase())) return [];
    taken.add(node.toLowerCase());
    return [{ net: n, node }];
  });
  let spice = pex.spice;
  if (brought.length) {
    // The header with its `+` lines as one line, the new ports after the others (before any parameters).
    const lines = spice.split("\n");
    const at = lines.findIndex((l) => {
      const w = l.trim().split(/\s+/);
      return w[0]?.toLowerCase() === ".subckt" && w[1]?.toLowerCase() === pex.name.toLowerCase();
    });
    let to = at + 1;
    while (to < lines.length && /^\s*\+/.test(lines[to])) to++;
    const w = lines.slice(at, to).map((l, i) => (i ? l.replace(/^\s*\+/, "") : l)).join(" ").trim().split(/\s+/);
    const p = w.findIndex((t, i) => i > 1 && (t.includes("=") || t.toLowerCase() === "params:"));
    const cut = p < 0 ? w.length : p;
    lines.splice(at, to - at, [...w.slice(0, cut), ...brought.map((b) => b.node), ...w.slice(cut)].join(" "));
    spice = lines.join("\n");
  }
  const instance = { id: "PEX", block: pex.name, nets: [...portNets, ...brought.map((b) => b.net)] };
  // The built-in extraction's own subcircuit, its parts readable (a phase-noise run draws each
  // transistor's and wire resistor's noise inside it); Magic's netlist, text only, as written.
  // The netlister writes the one as the other: `pex.spice` is that subcircuit as it writes it.
  if (pex.subckt && pex.subckt.name === pex.name && pex.subckt.ports.join(" ") === pex.ports.join(" ")) {
    const sub: Subcircuit = { ...pex.subckt, ports: [...pex.subckt.ports, ...brought.map((b) => b.node)], hideInner: true };
    // Only the blocks still placed (the laid-out ones are the extraction now): phase noise draws
    // noise in every subcircuit it is given, so a block left defined would count its devices twice.
    const defs = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
    const kept = new Set<string>();
    const reach = (list: Subcircuit["instances"] | Circuit["instances"]) => {
      for (const i of list) if ("block" in i && !kept.has(i.block) && defs.has(i.block)) {
        kept.add(i.block);
        reach(defs.get(i.block)!.instances);
      }
    };
    reach([...instances, ...loads, ...sub.instances]);
    return { ...circuit, analyses, subcircuits: [...(circuit.subcircuits ?? []).filter((s) => kept.has(s.name)), sub], instances: [...instances, ...loads, instance] };
  }
  return { ...circuit, analyses, rawSubckts: [...(circuit.rawSubckts ?? []), spice], instances: [...instances, ...loads, instance] };
}

/**
 * The nodes of subcircuit `name` in `spice`, by lower-case name (as written). A net Magic's
 * resistance pass split into `y.t0`, `y.n1`, … (no node `y` left) is also listed as `y`, on the
 * node of its network with the most connections: a few ohms of wire from any of them.
 */
function innerNodes(spice: string, name: string): Map<string, string> {
  const out = new Map<string, string>();
  const uses = new Map<string, number>();
  let inSub = false;
  // A device line continued on `+` lines: its nodes may be on any of them.
  const lines: string[] = [];
  for (const raw of spice.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*\+/.test(raw) && lines.length) lines[lines.length - 1] += " " + raw.replace(/^\s*\+/, "").trim();
    else lines.push(raw.trim());
  }
  for (const line of lines) {
    if (/^\.subckt\s/i.test(line)) {
      inSub = line.split(/\s+/)[1]?.toLowerCase() === name.toLowerCase();
      continue;
    }
    if (/^\.ends\b/i.test(line)) {
      inSub = false;
      continue;
    }
    if (!inSub || !line || line.startsWith("*") || line.startsWith(".")) continue;
    // The element's nodes: a subcircuit call's tokens up to its subcircuit name, a transistor's
    // four, a bipolar's three, any other element's two (never its value or model).
    const w = line.split(/\s+/);
    const pos = w.slice(1).filter((t) => !t.includes("="));
    const kind = w[0][0].toLowerCase();
    const nodes = kind === "x" ? pos.slice(0, -1) : pos.slice(0, kind === "m" ? 4 : kind === "q" ? 3 : 2);
    for (const t of nodes) {
      out.set(t.toLowerCase(), t);
      uses.set(t, (uses.get(t) ?? 0) + 1);
    }
  }
  const hubs = new Map<string, string>();
  for (const [node, n] of uses) {
    const base = /^(.+)\.[tn]\d+$/.exec(node)?.[1]?.toLowerCase();
    if (!base || out.has(base)) continue;
    const was = hubs.get(base);
    if (!was || n > uses.get(was)! || (n === uses.get(was)! && node < was)) hubs.set(base, node);
  }
  for (const [base, node] of hubs) out.set(base, node);
  return out;
}

export interface NetImpactRow extends NetParasitic {
  /** Each spec's value with only this net's parasitics, by measurement name. */
  values: Record<string, number>;
  /** Largest relative change of any spec from the extracted devices' run with no net's parasitics (0.1 = 10 %; of half the limit window when that is larger), and which. */
  worstPct: number;
  worstSpec: string | null;
}

/**
 * Ranks the nets by how much their parasitics alone move the specs: the schematic is measured
 * once, the extracted devices once with no net's parasitics (their drawn diffusion, stress and
 * well values move every run alike, `devices`), then once per net (largest capacitance first,
 * `limit` nets) with only that net's parasitics, each against the devices' run, so a net is
 * not credited with what the devices do. `measure` simulates a circuit and returns the specs by name.
 */
export async function rankParasiticNets(opts: {
  circuit: Circuit;
  pex: PexResult;
  pdk: Pdk;
  measure: (circuit: Circuit) => Promise<Record<string, number | null>>;
  limit?: number;
  concurrency?: number;
  cancelled?: () => boolean;
  onProgress?: (done: number, total: number) => void;
  /** Which way each measurement is better (`specDirections`): a change the better way does not rank a net. */
  higherIsBetter?: Record<string, boolean>;
  /**
   * The size a change is measured against, by measurement name (`specScales`): a spec held near
   * zero (an offset within ±20 mV) is ranked by how far a net moves it against its window, not
   * against its own tiny value.
   */
  scales?: Record<string, number>;
}): Promise<{ pre: Record<string, number>; devices: Pick<NetImpactRow, "values" | "worstPct" | "worstSpec">; rows: NetImpactRow[] }> {
  const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;
  const per = netParasitics(opts.pex);
  // The nets with the most capacitance, and those with the most resistance: a few ohms in an
  // emitter or source (degeneration) or a supply move specs as much as femtofarads elsewhere.
  const limit = opts.limit ?? 6;
  const byC = [...per.values()].sort((a, b) => b.c + b.cc - (a.c + a.cc) || b.r - a.r).slice(0, limit);
  const byR = [...per.values()].sort((a, b) => b.r - a.r).slice(0, Math.ceil(limit / 2));
  const candidates = [...byC, ...byR.filter((n) => !byC.includes(n))];
  const total = candidates.length + 2;
  const pre = clean(await opts.measure(opts.circuit));
  opts.onProgress?.(1, total);
  // How far `values` moved from `from`, worst spec first (a change the better way does not count).
  const worstOf = (values: Record<string, number>, from: Record<string, number>) => {
    let worstPct = 0, worstSpec: string | null = null;
    for (const [name, v] of Object.entries(values)) {
      const p = from[name];
      if (p === undefined) continue;
      const up = opts.higherIsBetter?.[name];
      if (up !== undefined && (up ? v >= p : v <= p)) continue;
      const d = Math.abs(v - p) / Math.max(Math.abs(p), opts.scales?.[name] ?? 0, 1e-30);
      if (d > worstPct) {
        worstPct = d;
        worstSpec = name;
      }
    }
    return { worstPct, worstSpec };
  };
  const devicesValues = clean(await opts.measure(backAnnotate(opts.circuit, pexOnlyNets(opts.pex, opts.pdk, []))));
  const devices = { values: devicesValues, ...worstOf(devicesValues, pre) };
  // A spec the devices' run did not measure is judged against the schematic.
  const base = { ...pre, ...devicesValues };
  opts.onProgress?.(2, total);
  const results: (NetImpactRow | undefined)[] = new Array(candidates.length);
  const workers = Math.max(1, Math.min(candidates.length || 1, Math.floor(opts.concurrency ?? 4)));
  let nextIdx = 0;
  let done = 2;
  const worker = async () => {
    while (true) {
      if (opts.cancelled?.()) break;
      const idx = nextIdx++;
      if (idx >= candidates.length) break;
      const n = candidates[idx];
      const values = clean(await opts.measure(backAnnotate(opts.circuit, pexOnlyNets(opts.pex, opts.pdk, [n.net]))));
      results[idx] = { ...n, values, ...worstOf(values, base) };
      opts.onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const rows = results.filter((r): r is NetImpactRow => r !== undefined);
  rows.sort((a, b) => b.worstPct - a.worstPct);
  return { pre, devices, rows };
}

const round = (v: number) => Math.round(v * 1e4) / 1e4;

/** Header comment listing the PDK device ids an extracted netlist uses (so their model sets can be loaded). */
export const PEX_DEVICES_TAG = "* latchworks-devices:";

/** PDK device ids named by a Latchworks PEX netlist's `* latchworks-devices:` header. */
export function pexDevices(spiceText: string): string[] {
  const line = spiceText.split(/\r?\n/).find((l) => l.startsWith(PEX_DEVICES_TAG));
  return line ? line.slice(PEX_DEVICES_TAG.length).trim().split(/\s+/).filter(Boolean) : [];
}

// ---------- reading any PEX netlist ----------

export interface PexStats {
  resistors: number;
  totalR: number;
  capacitors: number;
  totalC: number;
  groundCaps: number;
  couplingCaps: number;
  totalCouplingC: number;
  /** Pairs of nets joined by coupling capacitors. */
  coupledNets: [string, string][];
  devices: number;
  subckts: string[];
}

const SUFFIX: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, mil: 25.4e-6, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };

/** A SPICE number with an optional scale suffix (10k, 1.5meg, 3.2f, 4e-15, 2.0fF). */
export function parseSpiceNumber(tok: string): number | null {
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|mil|[tgkmunpfa])?/i.exec(tok.trim());
  if (!m) return null;
  const v = Number(m[1]);
  const s = m[2]?.toLowerCase();
  return s ? v * SUFFIX[s] : v;
}

const GROUNDS = new Set(["0", "gnd", "gnd!", "vss", "vgnd", "vssa", "vssd", "sub", "substrate", "vsub"]);

/** Statistics of an imported PEX netlist (Magic, KLayout, Calibre-style or Latchworks). */
export function parsePexStats(spiceText: string): PexStats {
  const lines: string[] = [];
  for (const raw of spiceText.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith("*") || t.startsWith("$")) continue;
    if (t.startsWith("+") && lines.length) lines[lines.length - 1] += " " + t.slice(1);
    else lines.push(t.replace(/\s*;.*$/, "").replace(/\s\$.*$/, ""));
  }
  const s: PexStats = { resistors: 0, totalR: 0, capacitors: 0, totalC: 0, groundCaps: 0, couplingCaps: 0, totalCouplingC: 0, coupledNets: [], devices: 0, subckts: [] };
  const pairs = new Set<string>();
  const value = (toks: string[]) => {
    for (const t of toks.slice(3)) {
      const kv = /^(?:r|c|value)=(.+)$/i.exec(t);
      const v = parseSpiceNumber(kv ? kv[1] : t);
      if (v !== null) return v;
    }
    return 0;
  };
  for (const l of lines) {
    const toks = l.split(/\s+/);
    const head = toks[0].toLowerCase();
    if (head === ".subckt") {
      s.subckts.push(toks[1]);
      continue;
    }
    if (head.startsWith(".")) continue;
    const c = head[0];
    if (c === "r") {
      s.resistors++;
      s.totalR += value(toks);
    } else if (c === "c") {
      const v = value(toks);
      s.capacitors++;
      s.totalC += v;
      const a = toks[1], b = toks[2];
      const ga = GROUNDS.has(a.toLowerCase()), gb = GROUNDS.has(b.toLowerCase());
      if (ga || gb) s.groundCaps++;
      else {
        s.couplingCaps++;
        s.totalCouplingC += v;
        const base = (n: string) => n.replace(/_(?:[A-Za-z]\w*?)_(?:drain|gate|source|bulk|plus|minus|anode|cathode|collector|base|emitter|substrate)$/, "").replace(/[.:#][^.:#]*$/, (m) => (/^[.:#]n?\d+$/.test(m) ? "" : m));
        const k = [base(a), base(b)].sort();
        const key = k.join("\u0000");
        if (!pairs.has(key)) {
          pairs.add(key);
          s.coupledNets.push([k[0], k[1]]);
        }
      }
    } else if (c === "x" || c === "m" || c === "q" || c === "d") s.devices++;
  }
  return s;
}

// ---------- pre vs post ----------

export interface PrePostRow {
  name: string;
  pre: number;
  post: number;
  delta: number;
  /** (post - pre) / max(|pre|, half the spec's window) * 100 */
  pct: number;
  /** True when the change makes the circuit worse. */
  worse: boolean;
  /** The measurement has neither limits nor a direction, so it is not judged (`worse` stays false). */
  unjudged?: boolean;
  unit?: string;
  /** With limits given: whether the value meets them before and after layout. */
  passPre?: boolean;
  passPost?: boolean;
}

export interface PrePostComparison {
  rows: PrePostRow[];
  /** Largest degradation in percent (0 when nothing got worse). */
  worstPct: number;
  worst: string | null;
  summary: string;
}

/** Measurements that are better when larger. */
const HIGHER_BETTER = /gain|bandwidth|\bbw\b|gbw|ugf|unity|phase.?margin|\bpm\b|swing|fmax|freq|slew|psrr|cmrr|snr|enob|margin/i;

type Metrics = Record<string, number | { value: number; unit?: string; higherIsBetter?: boolean }>;

// Every spec kind is in one of these or deliberately in neither (a level, a frequency, a point on a
// curve: judged by its limits alone); test/spec-kind-matrix.test.ts holds the list to the kinds.
const HIGHER_KINDS = new Set(["gain", "gain_at", "bandwidth", "ugf", "pm", "gm", "sp_k", "sp_mu", "sp_gmax", "sp_u", "sp_fmax", "sp_ft", "sp_rl", "hb_fund", "hb_power", "hb_oip3", "hb_iip3", "hb_iip3_v", "hb_conv", "rf_ip1db", "rf_op1db", "rf_pae", "snr", "sndr", "sfdr", "enob", "slew"]);
const LOWER_KINDS = new Set(["sp_nf", "sp_nfmin", "sp_nf50", "sp_rn", "sp_vswr", "noise", "noise_at", "thd", "hb_thd", "hb_imd3", "hb_pnoise", "power", "current", "delay", "rise", "fall", "settle", "overshoot", "peaking"]);

/** Each spec's limits by name, for `comparePrePost`. */
export function specLimits(specs: readonly { name: string; min?: number; max?: number }[] | undefined): Record<string, { min?: number; max?: number }> {
  return Object.fromEntries((specs ?? []).filter((s) => (s.min ?? null) !== null || (s.max ?? null) !== null).map((s) => [s.name, { ...(s.min !== undefined && s.min !== null ? { min: s.min } : {}), ...(s.max !== undefined && s.max !== null ? { max: s.max } : {}) }]));
}

/**
 * Which way each spec is better, by name, for `comparePrePost`: a spec with only a lower limit
 * is better higher, one with only an upper limit better lower; otherwise its kind decides (gain,
 * S21, K and IIP3 up; noise figure, distortion, power and delay down). Specs neither tells are left out.
 */
export function specDirections(specs: readonly { name: string; kind: string; min?: number; max?: number }[] | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const s of specs ?? []) {
    const hasMin = s.min !== undefined && s.min !== null;
    const hasMax = s.max !== undefined && s.max !== null;
    if (hasMin !== hasMax) out[s.name] = hasMin;
    else if (HIGHER_KINDS.has(s.kind)) out[s.name] = true;
    else if (LOWER_KINDS.has(s.kind)) out[s.name] = false;
  }
  return out;
}

/**
 * The size a change of each two-sided spec is measured against, by name: half its window (an
 * offset held within ±20 mV moves against 20 mV, not against its own value near zero).
 */
export function specScales(specs: readonly { name: string; min?: number; max?: number }[] | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of specs ?? []) if (s.min !== undefined && s.min !== null && s.max !== undefined && s.max !== null && s.max > s.min) out[s.name] = (s.max - s.min) / 2;
  return out;
}

/** Exact deltas and % degradation between pre-layout and post-layout measurements (a window's against half the window when the value sits nearer zero). */
export function comparePrePost(pre: Metrics, post: Metrics, opts: { higherIsBetter?: Record<string, boolean>; limits?: Record<string, { min?: number; max?: number }> } = {}): PrePostComparison {
  const rows: PrePostRow[] = [];
  const val = (m: Metrics[string]) => (typeof m === "number" ? m : m.value);
  for (const name of Object.keys(pre)) {
    if (!(name in post)) continue;
    const a = val(pre[name]), b = val(post[name]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const meta = typeof pre[name] === "object" ? (pre[name] as { unit?: string; higherIsBetter?: boolean }) : {};
    const delta = b - a;
    const lim = opts.limits?.[name];
    const half = lim && lim.min !== undefined && lim.min !== null && lim.max !== undefined && lim.max !== null && lim.max > lim.min ? (lim.max - lim.min) / 2 : 0;
    const base = Math.max(Math.abs(a), half);
    const pct = base === 0 ? (b === 0 ? 0 : Infinity) : (delta / base) * 100;
    const lo = lim?.min ?? undefined, hi = lim?.max ?? undefined;
    const meets = (v: number) => (lo === undefined || lo === null || v >= lo) && (hi === undefined || hi === null || v <= hi);
    const twoSided = lo !== undefined && lo !== null && hi !== undefined && hi !== null;
    const higher = opts.higherIsBetter?.[name] ?? meta.higherIsBetter ?? HIGHER_BETTER.test(name);
    // With the specs' directions and limits given, one that has neither (a value read out for
    // information) is not judged.
    const unjudged = !!opts.higherIsBetter && !!opts.limits && !(name in opts.higherIsBetter) && meta.higherIsBetter === undefined && !lim;
    // A window (offset within ±x) is worse farther from its middle; a spec that stops passing is worse whichever way it moved.
    let worse = unjudged ? false : twoSided ? Math.abs(b - (lo! + hi!) / 2) > Math.abs(a - (lo! + hi!) / 2) : higher ? delta < 0 : delta > 0;
    const passPre = lim ? meets(a) : undefined, passPost = lim ? meets(b) : undefined;
    if (passPre && passPost === false) worse = true;
    rows.push({ name, pre: a, post: b, delta, pct, worse, ...(unjudged ? { unjudged } : {}), ...(meta.unit ? { unit: meta.unit } : {}), ...(lim ? { passPre, passPost } : {}) });
  }
  let worstPct = 0, worst: string | null = null;
  for (const r of rows)
    if (r.worse && Math.abs(r.pct) > worstPct) {
      worstPct = Math.abs(r.pct);
      worst = r.name;
    }
  const broken = rows.filter((r) => r.passPre && r.passPost === false).map((r) => r.name);
  const fails = broken.length ? ` ${broken.length === 1 ? `${broken[0]} fails` : `${broken.length} specs fail`} after layout${broken.length > 1 ? ` (${broken.slice(0, 3).join(", ")}${broken.length > 3 ? ", ..." : ""})` : ""}.` : "";
  // A measurement with no limits and no direction is not judged, but one that moves more than
  // half its own value (a comparator's output that no longer goes low) is named, so it is not missed.
  const moved = rows.filter((r) => r.unjudged && Math.abs(r.pct) > 50).sort((x, y) => Math.abs(y.pct) - Math.abs(x.pct))[0];
  const unjudgedNote = moved ? ` ${moved.name}, which has no limits, moved ${Number.isFinite(moved.pct) ? `${moved.pct >= 0 ? "+" : ""}${moved.pct.toFixed(0)} %` : "from zero"}: check it, and give it limits to judge it.` : "";
  const summary = rows.length ? (worst ? `${rows.filter((r) => r.worse).length} of ${rows.length} measurements degrade after layout; worst is ${worst} (${worstPct.toFixed(1)} %).${fails}${unjudgedNote}` : `No measurement degrades after layout (${rows.length} compared).${unjudgedNote}`) : "Nothing to compare.";
  return { rows, worstPct, worst, summary };
}

/** "12.3 fF" style text for a capacitance or resistance in the UI. */
export function formatParasitic(v: number, unit: "F" | "Ω"): string {
  const scales: [number, string][] = unit === "F" ? [[1e-12, "p"], [1e-15, "f"], [1e-18, "a"]] : [[1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"]];
  for (const [s, p] of scales) if (Math.abs(v) >= s) return `${fmt(Math.round((v / s) * 100) / 100)} ${p}${unit}`;
  return `${fmt(v)} ${unit}`;
}
