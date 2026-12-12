// A resistor mesh of drawn conductors, shared by the static IR drop (core/ir-drop.ts), the
// electromigration check (core/em-check.ts) and the distributed RC extraction (core/pex.ts):
// each shape cut along its length into segments about as long as it is wide, touching shapes
// of a layer joined at the middle of their overlap, and each contact or via its cut
// resistance between every lower and upper segment it lands on. Sheet and cut resistances
// come from the PDK package's `layout.parasitics` (the generic layer table when it has none).
// The whole routing stack is meshed, top metals included. Pure: runs in the UI and in Node.

import { LAYER, type Box, type LayerName } from "./layout-types.ts";
import { SpatialIndex } from "./layout-spatial.ts";
import type { ParasiticTech } from "./pex.ts";

/** Layers a mesh is made of: diffusion, poly and every routing metal. */
export const MESH_LAYERS: LayerName[] = ["DIFF", "POLY", "MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];

/** Each cut layer: the layers below it and the layer above it. */
export const MESH_CUTS: Partial<Record<LayerName, [LayerName[], LayerName]>> = {
  CONT: [["DIFF", "POLY"], "MET1"],
  VIA1: [["MET1"], "MET2"],
  VIA2: [["MET2"], "MET3"],
  VIA3: [["MET3"], "MET4"],
  VIA4: [["MET4"], "MET5"],
  TOPVIA1: [["MET5"], "TOPMETAL1"],
  TOPVIA2: [["TOPMETAL1"], "TOPMETAL2"],
};

export interface MeshPiece {
  shape: string;
  layer: LayerName;
  box: Box;
}

export interface MeshCut {
  layer: LayerName;
  box: Box;
  shape?: string;
}

export interface MeshSeg {
  shape: string;
  layer: LayerName;
  box: Box;
  /** Number of nodes along the shape. */
  n: number;
  horizontal: boolean;
  /** Index of its first node. */
  first: number;
  /** Width across the current (nm). */
  width: number;
  /** Length of one segment (nm). */
  step: number;
}

export type MeshEdgeKind = "wire" | "join" | "cut";

export interface MeshEdge {
  a: number;
  b: number;
  /** Ohm. */
  r: number;
  /** "wire": along a shape; "join": between touching shapes of a layer; "cut": through a contact or via. */
  kind: MeshEdgeKind;
  layer: LayerName;
  /** The shape it runs along ("wire"). */
  shape?: string;
  /** Width the current flows through (nm), for "wire" and "join". */
  width?: number;
  /** Index into the mesh's cuts ("cut"). */
  cut?: number;
}

export interface RcMesh {
  segs: MeshSeg[];
  nodes: number;
  /** Node centres (nm). */
  x: number[];
  y: number[];
  /** Shape and layer of each node. */
  shape: string[];
  layer: LayerName[];
  edges: MeshEdge[];
  cuts: MeshCut[];
  /** The node of a segment nearest to a point. */
  nodeIn(s: MeshSeg, x: number, y: number): number;
}

export interface RcMeshOptions {
  /** Most nodes along one shape (default 256). */
  maxSegments?: number;
}

export const inBox = (b: Box, x: number, y: number) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2;
export const overlapsOpen = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

export const sheetResOf = (tech: ParasiticTech | undefined, l: LayerName) => tech?.layers?.[l]?.sheetRes ?? LAYER[l].sheetRes ?? 0;
export const cutResOf = (tech: ParasiticTech | undefined, l: LayerName) => tech?.layers?.[l]?.cutRes ?? LAYER[l].cutRes ?? 0;

/** Builds the resistor mesh of one net's pieces and cuts. */
export function buildRcMesh(pieces: MeshPiece[], cuts: MeshCut[], tech: ParasiticTech | undefined, opts: RcMeshOptions = {}): RcMesh {
  const maxSeg = Math.max(1, Math.floor(opts.maxSegments ?? 256));
  const segs: MeshSeg[] = [];
  const x: number[] = [], y: number[] = [], shape: string[] = [], layer: LayerName[] = [];
  let nodes = 0;
  for (const p of pieces) {
    const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
    const horizontal = w >= h;
    const len = Math.max(w, h), width = Math.max(1, Math.min(w, h));
    const n = Math.max(1, Math.min(maxSeg, Math.round(len / width)));
    const s: MeshSeg = { shape: p.shape, layer: p.layer, box: p.box, n, horizontal, first: nodes, width, step: Math.max(1, len) / n };
    for (let k = 0; k < n; k++) {
      const c = (horizontal ? p.box.x1 : p.box.y1) + (k + 0.5) * s.step;
      x.push(horizontal ? c : (p.box.x1 + p.box.x2) / 2);
      y.push(horizontal ? (p.box.y1 + p.box.y2) / 2 : c);
      shape.push(p.shape);
      layer.push(p.layer);
    }
    nodes += n;
    segs.push(s);
  }
  const nodeIn = (s: MeshSeg, px: number, py: number) => s.first + Math.max(0, Math.min(s.n - 1, Math.floor((s.horizontal ? px - s.box.x1 : py - s.box.y1) / s.step)));
  const edges: MeshEdge[] = [];
  // Along each shape.
  for (const s of segs)
    for (let k = 1; k < s.n; k++) edges.push({ a: s.first + k - 1, b: s.first + k, r: Math.max(1e-6, (sheetResOf(tech, s.layer) * s.step) / s.width), kind: "wire", layer: s.layer, shape: s.shape, width: s.width });
  // Between touching shapes of a layer: from each node to the middle of the overlap.
  for (const l of MESH_LAYERS) {
    const list = segs.filter((s) => s.layer === l).sort((a, b) => a.box.x1 - b.box.x1);
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length && list[j].box.x1 <= list[i].box.x2; j++) {
        const a = list[i], b = list[j];
        const o = { x1: Math.max(a.box.x1, b.box.x1), y1: Math.max(a.box.y1, b.box.y1), x2: Math.min(a.box.x2, b.box.x2), y2: Math.min(a.box.y2, b.box.y2) };
        if (o.x2 < o.x1 || o.y2 < o.y1) continue;
        const px = (o.x1 + o.x2) / 2, py = (o.y1 + o.y2) / 2;
        const na = nodeIn(a, px, py), nb = nodeIn(b, px, py);
        const r = sheetResOf(tech, l) * ((Math.abs(x[na] - px) + Math.abs(y[na] - py)) / a.width + (Math.abs(x[nb] - px) + Math.abs(y[nb] - py)) / b.width);
        edges.push({ a: na, b: nb, r: Math.max(1e-6, r), kind: "join", layer: l, width: Math.max(1, Math.min(a.width, b.width, Math.max(o.x2 - o.x1, o.y2 - o.y1))) });
      }
  }
  // Through contacts and vias: each cut connects all overlapping lower and upper segments.
  type SegItem = Box & { seg: MeshSeg };
  const segIdxByLayer = new Map<LayerName, SpatialIndex<SegItem>>();
  for (const l of MESH_LAYERS) {
    const items: SegItem[] = [];
    for (const s of segs) if (s.layer === l) items.push({ ...s.box, seg: s });
    if (items.length) segIdxByLayer.set(l, new SpatialIndex(items));
  }
  cuts.forEach((c, ci) => {
    const link = MESH_CUTS[c.layer];
    if (!link) return;
    const px = (c.box.x1 + c.box.x2) / 2, py = (c.box.y1 + c.box.y2) / 2;
    const lowers: MeshSeg[] = [];
    for (const ll of link[0]) {
      const idx = segIdxByLayer.get(ll);
      if (!idx) continue;
      for (const item of idx.query(c.box)) {
        if (inBox(item.seg.box, px, py) || overlapsOpen(item.seg.box, c.box)) lowers.push(item.seg);
      }
    }
    const upperIdx = segIdxByLayer.get(link[1]);
    if (!lowers.length || !upperIdx) return;
    const uppers: MeshSeg[] = [];
    for (const item of upperIdx.query(c.box)) {
      if (inBox(item.seg.box, px, py) || overlapsOpen(item.seg.box, c.box)) uppers.push(item.seg);
    }
    if (!uppers.length) return;
    // Shapes of one layer overlapping at the cut are one piece of metal there: join them, and
    // run the cut once between the two layers (one edge per pair would count it several times
    // over wherever the overlapping shapes are not otherwise joined).
    const nl = nodeIn(lowers[0], px, py), nu = nodeIn(uppers[0], px, py);
    for (const lower of lowers.slice(1)) edges.push({ a: nl, b: nodeIn(lower, px, py), r: 1e-6, kind: "join", layer: lower.layer });
    for (const upper of uppers.slice(1)) edges.push({ a: nu, b: nodeIn(upper, px, py), r: 1e-6, kind: "join", layer: upper.layer });
    edges.push({ a: nl, b: nu, r: Math.max(1e-6, cutResOf(tech, c.layer)), kind: "cut", layer: c.layer, cut: ci });
  });
  return { segs, nodes, x, y, shape, layer, edges, cuts, nodeIn };
}

/**
 * Solves G·x = load on a mesh with the `fixed` nodes held at 0 (conjugate gradient with a
 * Jacobi preconditioner). Nodes no fixed node reaches are left at 0.
 */
export function solveMesh(n: number, edges: { a: number; b: number; r: number }[], load: Float64Array, fixed: Set<number>, maxIterOverride?: number): { x: Float64Array; converged: boolean; iterations: number } {
  const adj: { to: number; g: number }[][] = Array.from({ length: n }, () => []);
  const diag = new Float64Array(n);
  for (const { a, b, r } of edges) {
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
  const mul = (v: Float64Array, out: Float64Array) => {
    for (let k = 0; k < n; k++) {
      if (!free[k]) {
        out[k] = 0;
        continue;
      }
      let s = diag[k] * v[k];
      for (const e of adj[k]) if (free[e.to]) s -= e.g * v[e.to];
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
