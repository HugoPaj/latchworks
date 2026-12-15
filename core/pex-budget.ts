// Live spec risk while a layout is edited: "edit → live PEX → spec risk" in milliseconds.
//
// 1. A fast, geometry-only parasitic snapshot per net (R, C to ground, coupling), the same
//    formulas as core/pex.ts but without devices, LVS or a netlist, with an incremental update
//    that recomputes only the nets an edit touched (and the nets it lies over, under or beside).
// 2. A calibration: the post-layout specs are simulated once, then once per critical net with
//    its C, its R, or a coupling raised a little, giving each spec's first-order sensitivity
//    (dM/dC, dM/dR, dM/dCc) and each net's remaining budget before the tightest spec fails.
// 3. A linear predictor over the calibration: every spec's estimate for the snapshot now (and
//    for a wire being drawn), classified ok / tight / risk, with the nets that drove it.
// 4. Parasitic mismatch of differential pairs and symmetric devices (no simulation needed).
// 5. Supply IR drop and electromigration from cached operating-point currents.
//
// Everything process-specific comes from the layout's rules and the PDK package's parasitics.
// Pure: no DOM, Node or app imports; runs in the UI, a worker, the CLI and tests.

import { emCheck } from "./em-check.ts";
import { eng } from "./format.ts";
import { SpatialIndex } from "./layout-spatial.ts";
import { extractLayout, flattenLayout, rectilinearView, LAYER, METAL_STACK, ROUTING, type Box, type Extraction, type LayerName, type LayoutCell, type LayoutConstraint, type LayoutEnv } from "./layout.ts";
import type { Circuit } from "./netlist.ts";
import { type Dielectric, corridorOf, couplingReach, disjointPieces, edgeFringe, edgeFringeModel, overlapCapacitance, overWells, sidewallCoupling, subtractBoxes, unshieldedRun } from "./pex-overlap.ts";
import { backAnnotate, deviceAnchors, effectiveNetResistance, netParasitics, scaleNetParasitics, type ParasiticTech, type PexResult } from "./pex.ts";
import type { Pdk } from "./pdk.ts";

// ---------- fast per-net parasitics ----------

/** One net's parasitics in the snapshot: wire and via resistance (Ω), capacitance to ground (F), total coupling (F). */
export interface FastNetParasitic {
  r: number;
  c: number;
  cc: number;
}

interface FastPiece {
  id: string;
  shape: string;
  layer: LayerName;
  box: Box;
  net: string;
  channel?: boolean;
}

interface FastCut {
  shape: string;
  layer: LayerName;
  box: Box;
  net: string;
}

/** What an incremental update needs from the last snapshot (plain data, so it crosses a worker boundary). */
export interface FastPexState {
  pieces: FastPiece[];
  cuts: FastCut[];
  /** Shape id -> a signature of its layer, box, net and role, to find what an edit changed. */
  sigs: Record<string, string>;
  /** Shape id -> the net extraction gave it. */
  netOfShape: Record<string, string>;
  /** Drawn active diffusion (not taps or guard rings): poly over it is a gate. */
  active: Box[];
  /** MIM capacitor bodies over their bottom plate's layer (`Extraction.dielectrics`). */
  dielectrics?: Dielectric[];
  /** Device terminal, pin and label anchors per net for effective resistance. */
  anchors?: Record<string, { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box; group?: string }[]>;
  /** Minimum spacings side-by-side coupling reaches (the package's `couplingHalo`, or 3, when left out). */
  couplingRange?: number;
  overlapLevels: number;
  minCap: number;
}

export interface FastPexSnapshot {
  /** By net name as extraction gives it. */
  nets: Record<string, FastNetParasitic>;
  /** Coupling capacitance between two nets (F), keyed by `couplingKey(a, b)`. */
  coupling: Record<string, number>;
  /** Time the computation took (ms). */
  computedMs: number;
  /** "full": the whole layout extracted; "incremental": only `recomputed` nets. */
  mode: "full" | "incremental";
  /** The nets whose values were recomputed. */
  recomputed: string[];
  /** Why an incremental update fell back to a full computation. */
  fallback?: string;
  state?: FastPexState;
}

export interface FastPexOptions {
  /** A ready extraction of this layout (the app keeps one cached); extracted here when left out. */
  extraction?: Extraction;
  env?: LayoutEnv;
  /** Couple wires up to this many minimum spacings apart (default 3, as core/pex.ts). */
  couplingRange?: number;
  /** As `PexOptions.overlap` (default: every pair of layers, shielded by the layers between). */
  overlap?: boolean | number;
  /** Ignore coupling below this (F, default 1e-18). */
  minCap?: number;
  /** Leave the incremental state out of the result (smaller, when no update will follow). */
  stateless?: boolean;
}

/** Key of a pair of nets in `FastPexSnapshot.coupling` (order-independent). */
export const couplingKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
export const couplingNets = (key: string): [string, string] => {
  const i = key.indexOf("|");
  return [key.slice(0, i), key.slice(i + 1)];
};

const WIRES = new Set<LayerName>(ROUTING);
const METALS = new Set<LayerName>(METAL_STACK);
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function layerTech(tech: ParasiticTech | undefined, layer: LayerName) {
  const d = LAYER[layer];
  const o = tech?.layers?.[layer] ?? {};
  return { sheetRes: o.sheetRes ?? d.sheetRes ?? 0, areaCap: o.areaCap ?? d.areaCap ?? 0, fringeCap: o.fringeCap ?? d.fringeCap ?? 0, couplingCap: o.couplingCap ?? d.couplingCap ?? 0, cutRes: o.cutRes ?? d.cutRes ?? 0 };
}

const ovl = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const boxOf = (b: Box): Box => ({ x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 });

/** The layout as extraction sees it: flattened, without dummy fill and foundry keep-outs. */
function prepared(layout: LayoutCell): LayoutCell {
  const flat = rectilinearView(flattenLayout(layout));
  return flat.shapes.some((s) => s.role === "fill" || s.role === "keepout") ? { ...flat, shapes: flat.shapes.filter((s) => s.role !== "fill" && s.role !== "keepout") } : flat;
}

const sigOf = (s: LayoutCell["shapes"][number]) => `${s.layer}:${s.x1},${s.y1},${s.x2},${s.y2}:${s.net ?? ""}:${s.role ?? ""}:${s.device ?? ""}`;
const activeOf = (layout: LayoutCell) => layout.shapes.filter((s) => s.layer === "DIFF" && s.role !== "tap" && s.role !== "guard").map(boxOf);

interface ScopeResult {
  r: Map<string, number>;
  /** aF */
  c: Map<string, number>;
  /** aF, per pair key; only pairs with at least one net in scope. */
  coup: Map<string, number>;
  /** When set, `r` holds only these nets; the others keep their earlier resistance. */
  rOnly?: Set<string>;
}

/**
 * R, C and coupling of the nets in `scope` (every net when null), with the formulas of
 * `extractParasiticSubckt`: sheet resistance along each piece, clusters of cuts in parallel,
 * area and fringe capacitance less the gate poly and the area shielded by conductors below,
 * junction capacitance of drawn diffusion pads, side-by-side coupling (less the run a wire
 * between them shields) within `couplingRange`
 * minimum spacings, and overlap coupling between layers.
 */
function computeScope(pieces: FastPiece[], cuts: FastCut[], active: Box[], layout: Pick<LayoutCell, "rules" | "lambda">, tech: ParasiticTech | undefined, st: Pick<FastPexState, "couplingRange" | "overlapLevels" | "dielectrics">, scope: Set<string> | null, anchorsByNet?: Map<string, { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box; group?: string }[]>, rScope?: Set<string> | null): ScopeResult {
  const inScope = (n: string) => !scope || scope.has(n);
  const lam = layout.lambda;
  const r = new Map<string, number>();
  const c = new Map<string, number>();
  const coup = new Map<string, number>();
  const mine = scope ? pieces.filter((p) => scope.has(p.net)) : pieces;

  // Resistance: effective end-to-end resistance per net (matching core/pex.ts).
  const wireByNet = new Map<string, FastPiece[]>();
  for (const p of mine) {
    if (!WIRES.has(p.layer)) continue;
    const list = wireByNet.get(p.net);
    if (list) list.push(p);
    else wireByNet.set(p.net, [p]);
  }
  const cutsByNet = new Map<string, FastCut[]>();
  for (const k of cuts) {
    if (!inScope(k.net)) continue;
    const list = cutsByNet.get(k.net);
    if (list) list.push(k);
    else cutsByNet.set(k.net, [k]);
  }
  for (const net of new Set([...wireByNet.keys(), ...cutsByNet.keys()])) {
    // A net's resistance follows its own wiring alone.
    if (rScope && !rScope.has(net)) continue;
    const wp = wireByNet.get(net) ?? [];
    const nc = cutsByNet.get(net) ?? [];
    r.set(net, effectiveNetResistance(
      wp.map((p) => ({ shape: p.shape, layer: p.layer, box: p.box })),
      nc.map((k) => ({ layer: k.layer, box: k.box, shape: k.shape })),
      anchorsByNet?.get(net) ?? [],
      tech,
    ));
  }

  // The capacitances on the wiring with no area of a net counted twice (as core/pex.ts).
  const wires = disjointPieces(pieces.filter((p) => WIRES.has(p.layer)));
  const mineWires = scope ? wires.filter((p) => scope.has(p.net)) : wires;
  // Overlap between layers: on the scope's pieces and everything over or under them.
  let ctx = wires;
  if (scope) {
    const idx = new SpatialIndex(wires.map((p) => ({ ...p.box, p })));
    const set = new Set<(typeof wires)[number]>();
    for (const p of mineWires) {
      set.add(p);
      for (const q of idx.query(p.box)) if (ovl(q.p.box, p.box) > 0) set.add(q.p);
    }
    ctx = [...set];
  }
  const ov = st.overlapLevels > 0 ? overlapCapacitance(ctx, tech, { levels: st.overlapLevels, dielectrics: st.dielectrics }) : null;
  // Side overlap: the edges of the scope's pieces, and of every piece near enough to one to
  // reach it with its fringe.
  const efModel = st.overlapLevels > 0 ? edgeFringeModel(tech) : null;
  let ef: ReturnType<typeof edgeFringe> | null = null;
  if (efModel) {
    let sources = wires;
    if (scope) {
      const h = (efModel.halo ?? 0) + 1;
      const idx = new SpatialIndex(wires.map((p) => ({ ...p.box, p })));
      const set = new Set<(typeof wires)[number]>();
      for (const p of mineWires) {
        set.add(p);
        for (const q of idx.query({ x1: p.box.x1 - h, y1: p.box.y1 - h, x2: p.box.x2 + h, y2: p.box.y2 + h })) set.add(q.p);
      }
      sources = [...set];
    }
    ef = edgeFringe(wires, tech, { levels: st.overlapLevels, sources, dielectrics: st.dielectrics });
  }

  // Capacitance to ground.
  const wells = ef ? pieces.filter((p) => p.layer === "NWELL" && p.net !== "?" && p.net !== "0").map((p) => ({ box: p.box, net: p.net })) : [];
  const activeIdx = new SpatialIndex(active.map((b) => ({ ...b })));
  const channels = pieces.filter((p) => p.layer === "DIFF" && p.channel);
  const channelIdx = new SpatialIndex(channels.map((p) => ({ ...p.box, p })));
  const addC = (net: string, aF: number) => c.set(net, (c.get(net) ?? 0) + aF);
  for (const p of mineWires) {
    const t = layerTech(tech, p.layer);
    const wUm = (p.box.x2 - p.box.x1) / 1000, hUm = (p.box.y2 - p.box.y1) / 1000;
    // Where the net's boxes meet is inside the metal: the edge model drops it, else it goes here.
    let area = wUm * hUm, edge = 2 * (wUm + hUm) - (ef ? 0 : p.seam / 1000);
    if (p.layer === "POLY")
      for (const a of activeIdx.query(p.box)) {
        const o = { x1: Math.max(p.box.x1, a.x1), y1: Math.max(p.box.y1, a.y1), x2: Math.min(p.box.x2, a.x2), y2: Math.min(p.box.y2, a.y2) };
        if (o.x2 <= o.x1 || o.y2 <= o.y1) continue;
        area -= ((o.x2 - o.x1) * (o.y2 - o.y1)) / 1e6;
        edge -= ((o.x1 === p.box.x1 ? o.y2 - o.y1 : 0) + (o.x2 === p.box.x2 ? o.y2 - o.y1 : 0) + (o.y1 === p.box.y1 ? o.x2 - o.x1 : 0) + (o.y2 === p.box.y2 ? o.x2 - o.x1 : 0)) / 1000;
      }
    if (ov) area -= ov.shielded.get(p.id) ?? 0;
    const fringe = Math.max(0, Math.max(0, edge) * t.fringeCap - (ef?.substrate.get(p.id) ?? 0));
    let toGround = Math.max(0, area) * t.areaCap + fringe;
    // An N-well under the wire is a plate of the well's net (as core/pex.ts).
    if (wells.length) {
      const fullArea = wUm * hUm, fullEdge = 2 * (wUm + hUm);
      for (const w of overWells(p.box, wells)) {
        const aF = Math.max(0, area) * t.areaCap * (w.areaUm2 / fullArea) + fringe * (w.edgeUm / fullEdge);
        if (aF <= 0) continue;
        toGround -= aF;
        if (w.net === p.net) continue;
        const k = couplingKey(p.net, w.net);
        coup.set(k, (coup.get(k) ?? 0) + aF);
      }
    }
    addC(p.net, Math.max(0, toGround));
  }
  const cj = tech?.junctionCap ?? LAYER.DIFF.areaCap ?? 0;
  for (const p of mine) {
    if (p.layer !== "DIFF" || p.channel) continue;
    const ch = channelIdx.query(p.box).filter((q) => ovl(q.p.box, p.box) > 0);
    if (!ch.length) continue;
    const excess = ((p.box.x2 - p.box.x1) * (p.box.y2 - p.box.y1) - ch.reduce((a, q) => a + ovl(q.p.box, p.box), 0)) / 1e6;
    if (excess > 0) addC(p.net, excess * cj);
  }

  // Side-by-side coupling on each layer.
  const range = st.couplingRange;
  const byLayer = new Map<LayerName, FastPiece[]>();
  for (const p of wires) {
    const l = byLayer.get(p.layer);
    if (l) l.push(p);
    else byLayer.set(p.layer, [p]);
  }
  const order = new Map<FastPiece, number>();
  wires.forEach((p, i) => order.set(p, i));
  for (const [layer, list] of byLayer) {
    const sources = scope ? list.filter((p) => scope.has(p.net)) : list;
    if (!sources.length) continue;
    const t = layerTech(tech, layer);
    const smin = layout.rules.minSpacing[layer] ?? 3 * lam;
    const reach = couplingReach(tech, smin, range);
    const idx = new SpatialIndex(list.map((p) => ({ ...p.box, p })), Math.min(Math.max(2000, reach * 2), 4000));
    for (const a of sources) {
      // Every piece within reach; the gap between a and any of them lies inside this box too.
      const near = idx.query({ x1: a.box.x1 - reach, y1: a.box.y1 - reach, x2: a.box.x2 + reach, y2: a.box.y2 + reach });
      const nearBoxes = near.map((s) => s.p.box);
      for (const q of near) {
        const b = q.p;
        if (b === a || a.net === b.net) continue;
        // Each pair once: when both are sources, from the earlier piece.
        if (inScope(b.net) && order.get(b)! < order.get(a)!) continue;
        // Only the part of the run no wire of the layer shields (as core/pex.ts).
        const run = unshieldedRun(a.box, b.box, nearBoxes);
        if (!run || run.gap > reach || run.open <= 0) continue;
        const k = couplingKey(a.net, b.net);
        coup.set(k, (coup.get(k) ?? 0) + sidewallCoupling(t.couplingCap, tech?.layers?.[layer]?.couplingOffset, smin, run.gap, run.open));
      }
    }
  }
  for (const pairs of [ov?.pairs, ef?.pairs])
    for (const [k, aF] of pairs ?? []) {
      const i = k.indexOf("\u0000");
      const a = k.slice(0, i), b = k.slice(i + 1);
      if (!inScope(a) && !inScope(b)) continue;
      const key = couplingKey(a, b);
      coup.set(key, (coup.get(key) ?? 0) + aF);
    }
  return { r, c, coup };
}

function assemble(nets: Iterable<string>, prevNets: Record<string, FastNetParasitic> | null, res: ScopeResult, prevCoupling: Record<string, number> | null, scope: Set<string> | null, minCap: number): Pick<FastPexSnapshot, "nets" | "coupling"> {
  const out: Record<string, FastNetParasitic> = {};
  for (const n of nets) {
    if (scope && !scope.has(n) && prevNets?.[n]) out[n] = { r: prevNets[n].r, c: prevNets[n].c, cc: 0 };
    else out[n] = { r: res.r.get(n) ?? (res.rOnly && prevNets?.[n] && !res.rOnly.has(n) ? prevNets[n].r : 0), c: (res.c.get(n) ?? 0) * 1e-18, cc: 0 };
  }
  const coupling: Record<string, number> = {};
  if (prevCoupling)
    for (const [k, v] of Object.entries(prevCoupling)) {
      const [a, b] = couplingNets(k);
      if (scope && (scope.has(a) || scope.has(b))) continue;
      if (out[a] && out[b]) coupling[k] = v;
    }
  for (const [k, aF] of res.coup) {
    const f = aF * 1e-18;
    if (f >= minCap) coupling[k] = f;
  }
  for (const [k, v] of Object.entries(coupling)) {
    const [a, b] = couplingNets(k);
    if (out[a]) out[a].cc += v;
    if (out[b]) out[b].cc += v;
  }
  return { nets: out, coupling };
}

/**
 * Per-net R, C and coupling of a layout from its geometry alone (no devices, no LVS, no
 * netlist): the same numbers as `extractParasiticSubckt`'s lumped `nets` and `coupling`.
 * `tech` is the PDK package's `layout.parasitics` (generic estimates when left out).
 */
export function computeFastNetParasitics(layout: LayoutCell, tech?: ParasiticTech, opts: FastPexOptions = {}): FastPexSnapshot {
  const t0 = now();
  const flat = prepared(layout);
  const ex = opts.extraction ?? extractLayout(layout, opts.env);
  const pieces: FastPiece[] = ex.pieces.map((p) => ({ id: p.id, shape: p.shape, layer: p.layer, box: p.box, net: p.net, ...(p.channel ? { channel: true } : {}) }));
  const cuts: FastCut[] = ex.cuts.map((k) => ({ shape: k.shape, layer: k.layer, box: boxOf(k.box), net: k.net }));
  const active = activeOf(flat);
  const st = { couplingRange: opts.couplingRange, overlapLevels: opts.overlap === false ? 0 : typeof opts.overlap === "number" ? opts.overlap : ROUTING.length, minCap: opts.minCap ?? 1e-18, ...(ex.dielectrics ? { dielectrics: ex.dielectrics } : {}) };
  const anchorsByNet = new Map<string, { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box; group?: string }[]>();
  const addAnchor = (net: string, pt: { x: number; y: number; layer?: LayerName; metal?: boolean; box?: Box; group?: string }) => {
    const list = anchorsByNet.get(net);
    if (list) list.push(pt);
    else anchorsByNet.set(net, [pt]);
  };
  for (const d of ex.devices)
    for (const [role, net] of Object.entries(d.terms))
      if (net && net !== "?") for (const pt of deviceAnchors(d, role)) addAnchor(net, pt);
  for (const p of flat.pins) addAnchor(p.net, { x: (p.x1 + p.x2) / 2, y: (p.y1 + p.y2) / 2, layer: p.layer });
  for (const l of flat.labels) addAnchor(l.text, { x: l.x, y: l.y, layer: l.layer });
  const res = computeScope(pieces, cuts, active, flat, tech, st, null, anchorsByNet);
  const netNames = new Set([...pieces.map((p) => p.net), ...cuts.map((k) => k.net)]);
  const { nets, coupling } = assemble(netNames, null, res, null, null, st.minCap);
  const snap: FastPexSnapshot = { nets, coupling, computedMs: 0, mode: "full", recomputed: [...netNames] };
  if (!opts.stateless) {
    const sigs: Record<string, string> = {};
    for (const s of flat.shapes) sigs[s.id] = sigOf(s);
    snap.state = { pieces, cuts, sigs, netOfShape: Object.fromEntries(ex.netOfShape), active, anchors: Object.fromEntries(anchorsByNet), ...st };
  }
  snap.computedMs = now() - t0;
  return snap;
}

const CUT_LAYERS = new Set<LayerName>(["VIA1", "VIA2", "VIA3", "VIA4", "TOPVIA1", "TOPVIA2"]);

/**
 * The snapshot after an edit, recomputing only `dirtyNets`, the nets of every shape the edit
 * added, moved, resized or removed, and the nets lying over, under or within coupling range of
 * them; the rest is carried over. Edits to metal and vias are updated in place (a new shape
 * takes the net of the shape it replaces, its own `net`, or the net of the metal it touches);
 * an edit to devices, diffusion or poly, or a shape whose net cannot be told, falls back to a
 * full computation (`fallback` says why). Joins and splits of nets show at the next full one.
 */
export function updateFastNetParasitics(prev: FastPexSnapshot | null | undefined, layout: LayoutCell, dirtyNets: Iterable<string> = [], tech?: ParasiticTech, opts: FastPexOptions = {}): FastPexSnapshot {
  const full = (why: string) => ({ ...computeFastNetParasitics(layout, tech, opts), fallback: why });
  const extraDirty = [...dirtyNets];
  const st = prev?.state;
  if (!prev || !st) return full("no earlier snapshot to update");
  const t0 = now();
  const flat = prepared(layout);
  const changed: LayoutCell["shapes"] = [];
  const present = new Set<string>();
  for (const s of flat.shapes) {
    present.add(s.id);
    if (st.sigs[s.id] !== sigOf(s)) changed.push(s);
  }
  const removed = Object.keys(st.sigs).filter((id) => !present.has(id));
  const gone = new Set([...removed, ...changed.map((s) => s.id)]);
  for (const s of changed) {
    if (s.layer === "MIM" || (!METALS.has(s.layer) && !CUT_LAYERS.has(s.layer) && LAYER[s.layer]?.kind !== "marker")) return full(`${LAYER[s.layer]?.label ?? s.layer} changed`);
    if (s.device && s.role !== "route" && s.role !== "via" && s.role !== "user") return full(`device ${s.device} changed`);
  }
  for (const id of removed) {
    // A MIM body is a marker, in no piece: its dielectric goes with it.
    if (st.sigs[id]?.startsWith("MIM:")) return full("MIM removed");
    const p = st.pieces.find((x) => x.shape === id) ?? st.cuts.find((x) => x.shape === id);
    if (p && !METALS.has(p.layer) && !CUT_LAYERS.has(p.layer)) return full(`${LAYER[p.layer].label} removed`);
  }
  if (!changed.length && !removed.length && !extraDirty.length) return { ...prev, computedMs: now() - t0, mode: "incremental", recomputed: [] };

  const keptPieces = st.pieces.filter((p) => !gone.has(p.shape));
  const keptCuts = st.cuts.filter((k) => !gone.has(k.shape));
  const metalIdx = new SpatialIndex(keptPieces.filter((p) => METALS.has(p.layer)).map((p) => ({ ...p.box, p })));
  const touching = (b: Box, layers: (l: LayerName) => boolean) => metalIdx.query(b).find((q) => layers(q.p.layer) && q.p.box.x1 <= b.x2 && b.x1 <= q.p.box.x2 && q.p.box.y1 <= b.y2 && b.y1 <= q.p.box.y2)?.p.net;
  const pieces = [...keptPieces];
  const cuts = [...keptCuts];
  const netOfShape = { ...st.netOfShape };
  const sigs = { ...st.sigs };
  for (const id of removed) {
    delete sigs[id];
    delete netOfShape[id];
  }
  const dirty = new Set<string>(extraDirty);
  const touched: { box: Box; layer: LayerName }[] = [];
  for (const id of gone) {
    const n = st.netOfShape[id];
    if (n) dirty.add(n);
    for (const p of st.pieces) if (p.shape === id) touched.push({ box: p.box, layer: p.layer });
    for (const k of st.cuts) if (k.shape === id) touched.push({ box: k.box, layer: k.layer });
  }
  let seq = 0;
  for (const s of changed) {
    sigs[s.id] = sigOf(s);
    if (LAYER[s.layer]?.kind === "marker") continue;
    const box = boxOf(s);
    const linked = (l: LayerName) => (METALS.has(s.layer) ? l === s.layer : true);
    const net = st.netOfShape[s.id] ?? s.net ?? touching(box, linked);
    if (!net) return full(`the net of the new ${LAYER[s.layer].label} shape ${s.id} is not known`);
    netOfShape[s.id] = net;
    dirty.add(net);
    touched.push({ box, layer: s.layer });
    if (METALS.has(s.layer)) pieces.push({ id: `u${seq++}:${s.id}`, shape: s.id, layer: s.layer, box, net });
    else cuts.push({ shape: s.id, layer: s.layer, box, net });
  }
  // Nets over or under what changed: the area shielded from the substrate moved, so their
  // capacitance to ground did. Side-by-side neighbours on the same layer too: a wire between
  // two others shields them from each other, so their coupling changes with it.
  const allIdx = new SpatialIndex(pieces.filter((p) => WIRES.has(p.layer)).map((p) => ({ ...p.box, p })));
  const scope = new Set(dirty);
  for (const { box: b, layer } of touched) {
    for (const q of allIdx.query(b)) if (ovl(q.p.box, b) > 0) scope.add(q.p.net);
    if (!WIRES.has(layer)) continue;
    const reach = couplingReach(tech, flat.rules.minSpacing[layer] ?? 3 * flat.lambda, st.couplingRange);
    for (const q of allIdx.query({ x1: b.x1 - reach, y1: b.y1 - reach, x2: b.x2 + reach, y2: b.y2 + reach })) if (q.p.layer === layer) scope.add(q.p.net);
    // The fringe of an edge reaches plates on the other layers (and the same layer's
    // neighbours shield it), as far as the package's halo.

  }
  // The fringe of an edge reaches plates on the other layers (and the same layer's neighbours
  // shield it) as far as the package's halo: the nets that far from what the edit added or took
  // away (a shape's old and new outline less the part they share).
  const fm = st.overlapLevels > 0 ? edgeFringeModel(tech) : null;
  if (fm) {
    const h = (fm.halo ?? 0) + 1;
    const now = new Map<string, Box>();
    for (const s of changed) if (METALS.has(s.layer)) now.set(s.id, boxOf(s));
    const regions: Box[] = [];
    for (const id of gone) {
      const after = now.get(id);
      for (const p of st.pieces) if (p.shape === id && WIRES.has(p.layer)) regions.push(...(after ? subtractBoxes(p.box, [after]) : [p.box]));
    }
    for (const [id, box] of now) regions.push(...subtractBoxes(box, st.pieces.filter((p) => p.shape === id).map((p) => p.box)));
    for (const b of regions) for (const q of allIdx.query({ x1: b.x1 - h, y1: b.y1 - h, x2: b.x2 + h, y2: b.y2 + h })) scope.add(q.p.net);
  }
  const anchorsByNet = st.anchors ? new Map(Object.entries(st.anchors)) : undefined;
  const netNames = new Set([...pieces.map((p) => p.net), ...cuts.map((k) => k.net)]);
  // An edit that reaches every net is a full computation, without the scope's bookkeeping.
  const every = [...netNames].every((n) => scope.has(n));
  // Resistance only for the nets whose own wiring changed (or that are new).
  const rScope = new Set([...dirty, ...[...netNames].filter((n) => !prev.nets[n])]);
  const res = computeScope(pieces, cuts, st.active, flat, tech, st, every ? null : scope, anchorsByNet, rScope);
  res.rOnly = rScope;
  const { nets, coupling } = assemble(netNames, prev.nets, res, every ? null : prev.coupling, every ? null : scope, st.minCap);
  const snap: FastPexSnapshot = { nets, coupling, computedMs: 0, mode: "incremental", recomputed: [...scope].filter((n) => netNames.has(n)), state: { ...st, pieces, cuts, sigs, netOfShape } };
  snap.computedMs = now() - t0;
  return snap;
}

// ---------- calibration: sensitivities and budgets ----------

export interface SpecDef {
  name: string;
  min?: number;
  max?: number;
  unit?: string;
}

export interface NetSensitivity {
  net: string;
  /** The net's parasitics at calibration (from the extraction). */
  base: FastNetParasitic;
  /** The perturbations used (F, Ω); 0 when that one was not run. */
  dC: number;
  dR: number;
  /** Spec change per farad of capacitance to ground, by spec name. */
  dM_dC: Record<string, number>;
  /** Spec change per ohm of the net's resistance, by spec name. */
  dM_dR: Record<string, number>;
  /** Extra capacitance the net can take before the tightest spec fails (F); null when no spec limits it. */
  capBudgetF: number | null;
  /** Extra resistance the net can take (Ω); null when no spec limits it. */
  resBudgetOhm: number | null;
  /** The spec that sets `capBudgetF` (or, failing that, `resBudgetOhm`). */
  limitingSpec: string | null;
  limitingSpecR: string | null;
}

export interface CouplingSensitivity {
  a: string;
  b: string;
  base: number;
  dCc: number;
  /** Spec change per farad of coupling between a and b. */
  dM_dCc: Record<string, number>;
}

export interface SpecBudgetCalibration {
  version: 1;
  /** The calibration holds until the schematic or the specs change. */
  schematicHash: string;
  specsHash: string;
  specs: SpecDef[];
  /** Post-layout specs at calibration, by name. */
  baseMetrics: Record<string, number>;
  /** Parasitics the deltas are taken from (the fast snapshot at calibration when given, else the extraction). */
  baseNets: Record<string, FastNetParasitic>;
  baseCoupling: Record<string, number>;
  /** The ground net's names: coupling to it is capacitance to ground in the netlist ("0" when left out). */
  ground?: string[];
  nets: NetSensitivity[];
  couplings: CouplingSensitivity[];
  /** Simulations run. */
  simulations: number;
  createdAt: number;
}

/** A short, stable hash of any JSON value (FNV-1a over its JSON text). */
export function stableHash(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** What a calibration depends on in the schematic: its parts, blocks and analyses. */
export const schematicHashOf = (circuit: Circuit) => stableHash({ instances: circuit.instances, subcircuits: circuit.subcircuits ?? [], analyses: circuit.analyses });

export const specsHashOf = (specs: SpecDef[]) => stableHash(specs.map((s) => [s.name, s.min ?? null, s.max ?? null]));

const finite = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;
const lcKey = (s: string) => s.toLowerCase();

/** How far `value` can move in the direction `slope` (per unit) before the spec fails: units of the parameter; Infinity when it never does. */
function headroom(spec: SpecDef, value: number, slope: number): number {
  if (!slope || !Number.isFinite(slope)) return Infinity;
  if (slope > 0 && spec.max !== undefined) return (spec.max - value) / slope;
  if (slope < 0 && spec.min !== undefined) return (value - spec.min) / -slope;
  return Infinity;
}

/** The tightest budget over the specs for one parameter, given each spec's value now. */
function budgetOf(specs: SpecDef[], values: Record<string, number>, slopes: Record<string, number>): { budget: number | null; spec: string | null } {
  let best = Infinity, which: string | null = null;
  for (const s of specs) {
    const v = values[s.name];
    if (v === undefined) continue;
    const h = headroom(s, v, slopes[s.name] ?? 0);
    if (h < best) {
      best = h;
      which = s.name;
    }
  }
  return Number.isFinite(best) ? { budget: Math.max(0, best), spec: which } : { budget: null, spec: null };
}

/**
 * Measures how each spec moves with the parasitics of the critical nets. The post-layout
 * circuit is simulated once, then once per perturbation: a net's C raised by max(10 fF, 25 %),
 * its R by max(10 Ω, 25 %), and the largest couplings between critical nets by max(10 fF, 25 %).
 * `measure` simulates a circuit and returns the specs by name (as `rankParasiticNets`).
 */
export async function calibrateParasiticBudget(opts: {
  circuit: Circuit;
  pex: PexResult;
  pdk: Pdk;
  specs: SpecDef[];
  measure: (circuit: Circuit) => Promise<Record<string, number | null>>;
  /** Nets to calibrate (default 8): constrained nets first, then the largest C and R. */
  limit?: number;
  /** Coupling pairs to calibrate (default 3). */
  couplingLimit?: number;
  /** Nets to put first (diff pairs, nets with constraints). */
  criticalNets?: string[];
  /** The fast snapshot of the same layout: deltas are taken from it, so its own bias cancels. */
  fast?: FastPexSnapshot;
  schematicHash?: string;
  concurrency?: number;
  cancelled?: () => boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<SpecBudgetCalibration> {
  const { circuit, pex, pdk, specs } = opts;
  const skip = new Set([circuit.ground, "0", ...(circuit.globals ?? [])].map(lcKey));
  const per = netParasitics(pex);
  const critical = new Set((opts.criticalNets ?? []).map(lcKey));
  const candidates = [...per.values()]
    .filter((n) => !skip.has(lcKey(n.net)))
    .sort((a, b) => Number(critical.has(lcKey(b.net))) - Number(critical.has(lcKey(a.net))) || b.c + b.cc - (a.c + a.cc) || b.r - a.r)
    .slice(0, opts.limit ?? 8);
  const chosen = new Set(candidates.map((n) => lcKey(n.net)));
  const pairs = pex.coupling
    .filter((k) => chosen.has(lcKey(k.a)) && chosen.has(lcKey(k.b)))
    .sort((x, y) => y.c - x.c)
    .slice(0, opts.couplingLimit ?? 3);

  type Task = { kind: "C" | "R" | "Cc"; idx: number; delta: number; pex: PexResult };
  const tasks: Task[] = [];
  candidates.forEach((n, idx) => {
    const dC = Math.max(10e-15, 0.25 * n.c);
    tasks.push({ kind: "C", idx, delta: dC, pex: scaleNetParasitics(pex, pdk, { net: n.net, addC: dC }) });
    if (n.r > 0.01) {
      const dR = Math.max(10, 0.25 * n.r);
      tasks.push({ kind: "R", idx, delta: dR, pex: scaleNetParasitics(pex, pdk, { net: n.net, scaleR: (n.r + dR) / n.r }) });
    }
  });
  pairs.forEach((k, idx) => {
    const d = Math.max(10e-15, 0.25 * k.c);
    tasks.push({ kind: "Cc", idx, delta: d, pex: scaleNetParasitics(pex, pdk, { net: k.a, couple: { net: k.b, c: d } }) });
  });
  const total = tasks.length + 1;
  const base = finite(await opts.measure(backAnnotate(circuit, pex)));
  opts.onProgress?.(1, total);
  const results: (Record<string, number> | undefined)[] = new Array(tasks.length);
  let next = 0, done = 1;
  const worker = async () => {
    while (!opts.cancelled?.()) {
      const i = next++;
      if (i >= tasks.length) break;
      results[i] = finite(await opts.measure(backAnnotate(circuit, tasks[i].pex)));
      opts.onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(tasks.length || 1, Math.floor(opts.concurrency ?? 4))) }, () => worker()));
  if (opts.cancelled?.()) throw new Error("Calibration stopped. Press Calibrate again to measure the specs' sensitivities.");

  const slope = (m: Record<string, number> | undefined, d: number) => {
    const out: Record<string, number> = {};
    if (!m) return out;
    for (const s of specs) if (m[s.name] !== undefined && base[s.name] !== undefined) out[s.name] = (m[s.name] - base[s.name]) / d;
    return out;
  };
  const nets: NetSensitivity[] = candidates.map((n) => ({ net: n.net, base: { r: n.r, c: n.c, cc: n.cc }, dC: 0, dR: 0, dM_dC: {}, dM_dR: {}, capBudgetF: null, resBudgetOhm: null, limitingSpec: null, limitingSpecR: null }));
  const couplings: CouplingSensitivity[] = pairs.map((k) => ({ a: k.a, b: k.b, base: k.c, dCc: 0, dM_dCc: {} }));
  tasks.forEach((t, i) => {
    if (t.kind === "C") Object.assign(nets[t.idx], { dC: t.delta, dM_dC: slope(results[i], t.delta) });
    else if (t.kind === "R") Object.assign(nets[t.idx], { dR: t.delta, dM_dR: slope(results[i], t.delta) });
    else Object.assign(couplings[t.idx], { dCc: t.delta, dM_dCc: slope(results[i], t.delta) });
  });
  for (const n of nets) {
    const bc = budgetOf(specs, base, n.dM_dC), br = budgetOf(specs, base, n.dM_dR);
    n.capBudgetF = bc.budget;
    n.limitingSpec = bc.spec;
    n.resBudgetOhm = br.budget;
    n.limitingSpecR = br.spec;
  }
  let baseNets: Record<string, FastNetParasitic>, baseCoupling: Record<string, number>;
  if (opts.fast) {
    baseNets = opts.fast.nets;
    baseCoupling = opts.fast.coupling;
  } else {
    baseNets = Object.fromEntries([...per.values()].map((n) => [n.net, { r: n.r, c: n.c, cc: n.cc }]));
    baseCoupling = {};
    for (const k of pex.coupling) baseCoupling[couplingKey(k.a, k.b)] = (baseCoupling[couplingKey(k.a, k.b)] ?? 0) + k.c;
  }
  return {
    version: 1,
    schematicHash: opts.schematicHash ?? schematicHashOf(circuit),
    specsHash: specsHashOf(specs),
    specs,
    baseMetrics: base,
    baseNets: { ...baseNets },
    baseCoupling: { ...baseCoupling },
    ground: [...new Set(["0", circuit.ground ?? "0"])],
    nets,
    couplings,
    simulations: total,
    createdAt: Date.now(),
  };
}

/** Whether a calibration still holds for this schematic and these specs. */
export function calibrationValid(cal: SpecBudgetCalibration | null | undefined, schematicHash: string, specs: SpecDef[]): boolean {
  return !!cal && cal.schematicHash === schematicHash && cal.specsHash === specsHashOf(specs);
}

/**
 * Moves the calibration's anchor to a verified run: the specs measured by SPICE on the layout as
 * it is now, and that layout's snapshot. The sensitivities are kept.
 */
export function reanchorCalibration(cal: SpecBudgetCalibration, metrics: Record<string, number | null>, snapshot: FastPexSnapshot): SpecBudgetCalibration {
  const baseMetrics = { ...cal.baseMetrics, ...finite(metrics) };
  const nets = cal.nets.map((n) => {
    const bc = budgetOf(cal.specs, baseMetrics, n.dM_dC), br = budgetOf(cal.specs, baseMetrics, n.dM_dR);
    return { ...n, capBudgetF: bc.budget, limitingSpec: bc.spec, resBudgetOhm: br.budget, limitingSpecR: br.spec };
  });
  return { ...cal, baseMetrics, baseNets: { ...snapshot.nets }, baseCoupling: { ...snapshot.coupling }, nets, createdAt: Date.now() };
}

// ---------- the live predictor ----------

/** A change not yet in the snapshot: the wire being drawn or dragged. */
export interface PreviewDelta {
  net: string;
  deltaC_F?: number;
  deltaR_Ohm?: number;
}

export type RiskStatus = "ok" | "tight" | "risk";

export interface SpecDriver {
  net: string;
  kind: "C" | "R" | "Cc";
  /** The other net of a coupling. */
  other?: string;
  /** Change of the parasitic since calibration (F or Ω). */
  delta: number;
  /** What it moved the spec by. */
  shift: number;
}

export interface SpecRisk {
  name: string;
  unit?: string;
  min?: number;
  max?: number;
  /** At calibration (or the last verified run). */
  base: number;
  predicted: number;
  status: RiskStatus;
  /** Distance to the nearest limit (negative: violated), in the spec's unit; null without limits. */
  margin: number | null;
  /** `margin` as a share of the spec's scale (its window, or its limit). */
  marginPct: number | null;
  topDrivers: SpecDriver[];
  /** False: a linear estimate; true: the last SPICE run. */
  verified: boolean;
}

export interface SpecRiskReport {
  specs: SpecRisk[];
  /** Tightest first. */
  worst: SpecRisk | null;
  status: RiskStatus;
  /** One line for the cursor HUD when a preview threatens a spec. */
  previewWarning?: string;
  computedMs: number;
}

/** Status, margin and share of a spec's value against its limits. */
export function classifySpec(spec: SpecDef, value: number, tightFraction = 0.15): { status: RiskStatus; margin: number | null; marginPct: number | null } {
  const { min, max } = spec;
  if (min === undefined && max === undefined) return { status: "ok", margin: null, marginPct: null };
  const margin = Math.min(min !== undefined ? value - min : Infinity, max !== undefined ? max - value : Infinity);
  const scale = min !== undefined && max !== undefined ? Math.abs(max - min) : Math.abs((min ?? max)!) || Math.abs(value) || 1;
  const marginPct = margin / (scale || 1);
  return { status: margin < 0 ? "risk" : marginPct < tightFraction ? "tight" : "ok", margin, marginPct };
}

const RANK: Record<RiskStatus, number> = { ok: 0, tight: 1, risk: 2 };

/** A spec value with its unit: "61.8°", "12.3 MHz". */
export function formatSpecValue(v: number, unit?: string): string {
  if (unit && /^(°|%|dB|deg)$/.test(unit)) return `${Number(v.toPrecision(3))}${unit === "deg" ? "°" : unit}`;
  return eng(v, unit ?? "", 3);
}

function signedEng(v: number, unit: string) {
  return `${v >= 0 ? "+" : "−"}${eng(Math.abs(v), unit, 3)}`;
}

/**
 * Every spec's estimate for the snapshot now (and the preview, a wire being drawn):
 * `base + Σ dM/dC·ΔC + Σ dM/dR·ΔR + Σ dM/dCc·ΔCc`, the deltas taken from the calibration's
 * parasitics. Sub-millisecond: no extraction and no simulation.
 */
export function predictSpecRisk(cal: SpecBudgetCalibration, snapshot: Pick<FastPexSnapshot, "nets" | "coupling"> | null, opts: { preview?: PreviewDelta | PreviewDelta[] | null; tightFraction?: number; verified?: Record<string, number> | null } = {}): SpecRiskReport {
  const t0 = now();
  const tf = opts.tightFraction ?? 0.15;
  const previews = opts.preview ? (Array.isArray(opts.preview) ? opts.preview : [opts.preview]) : [];
  const snapNets = new Map(Object.entries(snapshot?.nets ?? {}).map(([k, v]) => [lcKey(k), v]));
  const baseNets = new Map(Object.entries(cal.baseNets).map(([k, v]) => [lcKey(k), v]));
  const snapCoup = new Map(Object.entries(snapshot?.coupling ?? {}).map(([k, v]) => [lcKey(k), v]));
  const baseCoup = new Map(Object.entries(cal.baseCoupling).map(([k, v]) => [lcKey(k), v]));
  // Coupling to the ground net is capacitance to ground in the netlist, so it moves C too.
  const grounds = (cal.ground ?? ["0"]).map(lcKey);
  const delta = (n: string, kind: "c" | "r") => {
    const s = snapNets.get(lcKey(n)), b = baseNets.get(lcKey(n));
    if (!snapshot || !s || !b) return 0;
    let d = s[kind] - b[kind];
    if (kind === "c" && !grounds.includes(lcKey(n)))
      for (const g of grounds) {
        const key = lcKey(couplingKey(n, g));
        d += (snapCoup.get(key) ?? 0) - (baseCoup.get(key) ?? 0);
      }
    return d;
  };
  // Per driver: the change since calibration, without and with the preview.
  type Drv = { net: string; kind: "C" | "R" | "Cc"; other?: string; d: number; dp: number; slopes: Record<string, number> };
  const drivers: Drv[] = [];
  for (const n of cal.nets) {
    const pc = previews.filter((p) => lcKey(p.net) === lcKey(n.net)).reduce((a, p) => a + (p.deltaC_F ?? 0), 0);
    const pr = previews.filter((p) => lcKey(p.net) === lcKey(n.net)).reduce((a, p) => a + (p.deltaR_Ohm ?? 0), 0);
    const dc = delta(n.net, "c"), dr = delta(n.net, "r");
    drivers.push({ net: n.net, kind: "C", d: dc, dp: dc + pc, slopes: n.dM_dC });
    drivers.push({ net: n.net, kind: "R", d: dr, dp: dr + pr, slopes: n.dM_dR });
  }
  for (const k of cal.couplings) {
    const key = lcKey(couplingKey(k.a, k.b));
    const d = snapshot ? (snapCoup.get(key) ?? 0) - (baseCoup.get(key) ?? 0) : 0;
    drivers.push({ net: k.a, other: k.b, kind: "Cc", d, dp: d, slopes: k.dM_dCc });
  }
  const specs: SpecRisk[] = [];
  const noPreview: Record<string, number> = {};
  for (const s of cal.specs) {
    const base = cal.baseMetrics[s.name];
    if (base === undefined) continue;
    let pred = base, predP = base;
    const shifts: SpecDriver[] = [];
    for (const d of drivers) {
      const k = d.slopes[s.name];
      if (!k) continue;
      pred += k * d.d;
      predP += k * d.dp;
      if (d.dp) shifts.push({ net: d.net, kind: d.kind, ...(d.other ? { other: d.other } : {}), delta: d.dp, shift: k * d.dp });
    }
    noPreview[s.name] = pred;
    const verified = opts.verified?.[s.name];
    const value = verified !== undefined && !previews.length ? verified : predP;
    shifts.sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift));
    const cls = classifySpec(s, value, tf);
    specs.push({ name: s.name, ...(s.unit ? { unit: s.unit } : {}), ...(s.min !== undefined ? { min: s.min } : {}), ...(s.max !== undefined ? { max: s.max } : {}), base, predicted: value, ...cls, topDrivers: shifts.slice(0, 3), verified: verified !== undefined && !previews.length });
  }
  const sorted = [...specs].sort((a, b) => RANK[b.status] - RANK[a.status] || (a.marginPct ?? Infinity) - (b.marginPct ?? Infinity));
  const worst = sorted[0] ?? null;
  let previewWarning: string | undefined;
  if (previews.length) {
    // The spec the preview pushes furthest toward (or past) a limit, when it ends tight or failing.
    let best: { s: SpecRisk; before: number; push: number } | null = null;
    for (const s of specs) {
      if (s.status === "ok") continue;
      const before = noPreview[s.name];
      const scale = s.min !== undefined && s.max !== undefined ? Math.abs(s.max - s.min) : Math.abs((s.min ?? s.max) ?? 1) || 1;
      const push = ((s.min !== undefined && s.predicted < before ? before - s.predicted : 0) + (s.max !== undefined && s.predicted > before ? s.predicted - before : 0)) / scale;
      if (push > 0 && (!best || RANK[s.status] > RANK[best.s.status] || (s.status === best.s.status && push > best.push))) best = { s, before, push };
    }
    if (best) {
      const p = previews.find((x) => x.deltaC_F) ?? previews[0];
      const what = p.deltaC_F ? signedEng(p.deltaC_F, "F") : signedEng(p.deltaR_Ohm ?? 0, "Ω");
      const s = best.s;
      const limit = s.min !== undefined && s.predicted < (s.min + (s.max ?? Infinity)) / 2 ? `below ${formatSpecValue(s.min, s.unit)}` : s.max !== undefined ? `above ${formatSpecValue(s.max, s.unit)}` : "";
      const tail = s.status === "risk" ? ` (${limit})` : ` (${Math.max(0, (s.marginPct ?? 0) * 100).toFixed(0)}% margin left)`;
      previewWarning = `${p.net}: ${what} → est. ${s.name} ${formatSpecValue(best.before, s.unit)} → ${formatSpecValue(s.predicted, s.unit)}${tail}`;
    }
  }
  return { specs: sorted, worst, status: worst?.status ?? "ok", ...(previewWarning ? { previewWarning } : {}), computedMs: now() - t0 };
}

export interface NetBudgetRow {
  net: string;
  /** Extra C and R the net can take now before the tightest spec fails (null: no spec limits it). */
  capBudgetF: number | null;
  resBudgetOhm: number | null;
  limitingSpec: string | null;
  limitingSpecR: string | null;
  /** Change since calibration. */
  deltaC: number;
  deltaR: number;
}

/** Each calibrated net's remaining C and R budget against the specs' current estimates. */
export function netBudgets(cal: SpecBudgetCalibration, report: SpecRiskReport | null, snapshot?: Pick<FastPexSnapshot, "nets"> | null): NetBudgetRow[] {
  const values: Record<string, number> = { ...cal.baseMetrics };
  for (const s of report?.specs ?? []) values[s.name] = s.predicted;
  const snapNets = new Map(Object.entries(snapshot?.nets ?? {}).map(([k, v]) => [lcKey(k), v]));
  const baseNets = new Map(Object.entries(cal.baseNets).map(([k, v]) => [lcKey(k), v]));
  return cal.nets.map((n) => {
    const bc = budgetOf(cal.specs, values, n.dM_dC), br = budgetOf(cal.specs, values, n.dM_dR);
    const s = snapNets.get(lcKey(n.net)), b = baseNets.get(lcKey(n.net));
    return { net: n.net, capBudgetF: bc.budget, resBudgetOhm: br.budget, limitingSpec: bc.spec, limitingSpecR: br.spec, deltaC: s && b ? s.c - b.c : 0, deltaR: s && b ? s.r - b.r : 0 };
  });
}

// ---------- differential pairs and symmetry ----------

export interface MismatchPair {
  a: string;
  b: string;
  source: "diff-pair" | "symmetry" | "block";
  /** The placed block whose symmetry pairs the nets (`source` "block"). */
  block?: string;
  /** Total capacitance of each net (to ground and coupling, F) and their difference. */
  cA: number;
  cB: number;
  dC: number;
  dCPct: number;
  rA: number;
  rB: number;
  dR: number;
  dRPct: number;
  capFlagged: boolean;
  resFlagged: boolean;
  /**
   * The worst difference in coupling to one other net (its mirror image for a net of a pair):
   * a clock wire that runs by one net of the pair only kicks it back alone, though the totals match.
   */
  coupling?: { net: string; partner: string; cA: number; cB: number };
  couplingFlagged?: boolean;
  flagged: boolean;
  message: string;
  fix?: string;
}

export interface MismatchReport {
  pairs: MismatchPair[];
  alerts: MismatchPair[];
  /** One line for the cursor HUD when the preview unbalances a pair. */
  previewWarning?: string;
  /** Pairs left out because a loop probe joins one side to another net (`MismatchOptions.joined`), each saying so. */
  notCompared?: string[];
}

export interface MismatchOptions {
  /** C mismatch flagged above both (default 5 % and 0.5 fF). */
  capPct?: number;
  capAbsF?: number;
  /** R mismatch flagged above both (default 5 % and 1 Ω). */
  resPct?: number;
  resAbsOhm?: number;
  /** For symmetry pairs: the layout's devices and their nets, and the blocks it places. */
  layout?: Pick<LayoutCell, "devices" | "refs" | "library">;
  /** Nets never compared (supplies, ground). */
  exclude?: string[];
  /**
   * The nets a loop probe joins (`probeJoinedNets`): a pair one side of which is such a net and the
   * other not (a unity-gain buffer's input pair, one gate on the output) is two different nets on the
   * chip, so it is listed in `notCompared` instead of compared.
   */
  joined?: ReadonlyMap<string, { nets: string[]; probes: string[] }>;
  preview?: PreviewDelta | PreviewDelta[] | null;
}

/**
 * The net pairs a layout's constraints say should match: diff pairs, the nets symmetric devices
 * connect to, and (`block`) the parent's nets on a placed block's pins that the block's own
 * symmetry pairs (a comparator's outputs into its latch: the parent's wiring loads them too).
 */
export function matchedNetPairs(constraints: LayoutConstraint[] | undefined, layout?: Pick<LayoutCell, "devices" | "refs" | "library">, exclude: string[] = []): { a: string; b: string; source: "diff-pair" | "symmetry" | "block"; block?: string }[] {
  const out: { a: string; b: string; source: "diff-pair" | "symmetry" | "block"; block?: string }[] = [];
  const seen = new Set<string>();
  const skip = new Set(exclude.map(lcKey));
  for (const c of constraints ?? []) if (c.kind === "net" && c.role === "supply") skip.add(lcKey(c.net));
  const add = (a: string, b: string, source: "diff-pair" | "symmetry" | "block", block?: string) => {
    if (!a || !b || lcKey(a) === lcKey(b) || skip.has(lcKey(a)) || skip.has(lcKey(b))) return;
    const k = couplingKey(lcKey(a), lcKey(b));
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ a, b, source, ...(block ? { block } : {}) });
  };
  for (const c of constraints ?? []) if (c.kind === "net" && c.role === "diff-pair" && c.partnerNet) add(c.net, c.partnerNet, "diff-pair");
  const devs = new Map((layout?.devices ?? []).map((d) => [lcKey(d.id), d]));
  for (const c of constraints ?? []) {
    if (c.kind !== "symmetry") continue;
    for (const [x, y] of c.pairs) {
      const da = devs.get(lcKey(x)), db = devs.get(lcKey(y));
      if (!da || !db) continue;
      for (const [pin, na] of Object.entries(da.nets)) {
        const nb = db.nets[pin];
        // A net both devices share (a tail, a supply) is balanced by construction.
        if (nb && Object.values(db.nets).every((n) => lcKey(n) !== lcKey(na)) && Object.values(da.nets).every((n) => lcKey(n) !== lcKey(nb))) add(na, nb, "symmetry");
      }
    }
  }
  // A placed block's pairs, under the parent's names: its pins' nets, and its inner nets as the
  // flattened layout names them (`X1/n1`), which the parent's wires over the block load too.
  for (const r of layout?.refs ?? []) {
    const child = layout?.library?.[r.cell];
    if (!child) continue;
    const nets = new Map(Object.entries(r.nets ?? {}).map(([k, v]) => [lcKey(k), v]));
    const named = (n: string) => nets.get(lcKey(n)) ?? `${r.id}/${n}`;
    // Only the pairs its symmetry mirrors (its pins mirror images): a diff-pair rule of the child's
    // on the same nets must not hide them, as it would when listed first.
    const mirrored = child.layoutConstraints?.filter((c) => !(c.kind === "net" && c.role === "diff-pair"));
    for (const p of matchedNetPairs(mirrored, child)) add(named(p.a), named(p.b), "block", r.id);
  }
  return out;
}

/**
 * The nets a layout's symmetry maps onto themselves: those both devices of a pair share (a
 * StrongARM's clock on its two resets) and those of its self-symmetric devices (the tail), with a
 * placed block's under the parent's names. A pair's nets should couple to them alike. A
 * transistor's bulk net (the supply, ground) is left out: it is coupled to everything, and its
 * share is in the totals.
 */
export function selfMirroredNets(constraints: LayoutConstraint[] | undefined, layout?: Pick<LayoutCell, "devices" | "refs" | "library">): Set<string> {
  const out = new Set<string>();
  const devs = new Map((layout?.devices ?? []).map((d) => [lcKey(d.id), d]));
  const bulk = new Set((layout?.devices ?? []).flatMap((d) => (d.nets.b !== undefined ? [lcKey(d.nets.b)] : [])));
  for (const c of constraints ?? []) {
    if (c.kind !== "symmetry") continue;
    for (const [x, y] of c.pairs) {
      const da = devs.get(lcKey(x)), db = devs.get(lcKey(y));
      if (!da || !db) continue;
      for (const [pin, n] of Object.entries(da.nets)) if (db.nets[pin] !== undefined && lcKey(db.nets[pin]) === lcKey(n)) out.add(lcKey(n));
    }
    for (const id of c.selfSymmetric ?? []) for (const n of Object.values(devs.get(lcKey(id))?.nets ?? {})) out.add(lcKey(n));
  }
  for (const r of layout?.refs ?? []) {
    const child = layout?.library?.[r.cell];
    if (!child) continue;
    const nets = new Map(Object.entries(r.nets ?? {}).map(([k, v]) => [lcKey(k), v]));
    for (const n of selfMirroredNets(child.layoutConstraints, child)) out.add(lcKey(nets.get(n) ?? `${r.id}/${n}`));
    for (const d of child.devices) if (d.nets.b !== undefined) bulk.add(lcKey(nets.get(lcKey(d.nets.b)) ?? `${r.id}/${d.nets.b}`));
  }
  for (const n of bulk) out.delete(n);
  return out;
}

/**
 * Parasitic mismatch of the nets that should match (differential pairs and the nets of
 * symmetric devices), straight from the snapshot: no simulation needed.
 */
export function checkParasiticMismatch(constraints: LayoutConstraint[] | undefined, snapshot: (Pick<FastPexSnapshot, "nets"> & Partial<Pick<FastPexSnapshot, "coupling">>) | null, opts: MismatchOptions = {}): MismatchReport {
  const capPct = opts.capPct ?? 0.05, capAbs = opts.capAbsF ?? 0.5e-15, resPct = opts.resPct ?? 0.05, resAbs = opts.resAbsOhm ?? 1;
  const nets = new Map(Object.entries(snapshot?.nets ?? {}).map(([k, v]) => [lcKey(k), v]));
  const joined = new Map([...(opts.joined ?? [])].map(([k, v]) => [lcKey(k), { net: k, ...v }]));
  const notCompared: string[] = [];
  const matched = matchedNetPairs(constraints, opts.layout, opts.exclude).filter((p) => {
    const ja = joined.get(lcKey(p.a)), jb = joined.get(lcKey(p.b));
    if (!ja === !jb) return true;
    const j = (ja ?? jb)!;
    notCompared.push(`${p.a} and ${p.b} are not compared: ${j.probes.join(", ")} joins ${j.nets.join(", ")} to ${j.net} on the chip, so the pair's two sides are different nets.`);
    return false;
  });
  // Coupling by net, and each paired net's mirror image, for the per-neighbour comparison.
  const couple = new Map<string, Map<string, number>>();
  for (const [k, c] of Object.entries(snapshot?.coupling ?? {})) {
    const [x, y] = k.split("|").map(lcKey);
    if (!x || !y) continue;
    for (const [p, q] of [[x, y], [y, x]]) {
      const m = couple.get(p) ?? new Map<string, number>();
      m.set(q, (m.get(q) ?? 0) + c);
      couple.set(p, m);
    }
  }
  const selfNets = selfMirroredNets(constraints, opts.layout);
  // Nets never compared (`exclude`: the supplies); a bulk net is already left out of `selfNets`.
  const skip = new Set((opts.exclude ?? []).map(lcKey));
  const mirrorOf = new Map<string, string>();
  for (const p of matched) {
    mirrorOf.set(lcKey(p.a), lcKey(p.b));
    mirrorOf.set(lcKey(p.b), lcKey(p.a));
  }
  const worstCoupling = (a: string, b: string): MismatchPair["coupling"] => {
    const ca = couple.get(lcKey(a)), cb = couple.get(lcKey(b));
    if (!ca && !cb) return undefined;
    let worst: MismatchPair["coupling"];
    for (const x of new Set([...(ca?.keys() ?? []), ...[...(cb?.keys() ?? [])].map((y) => mirrorOf.get(y) ?? y)])) {
      if (x === lcKey(a) || x === lcKey(b) || !selfNets.has(x) || skip.has(x)) continue;
      const px = mirrorOf.get(x) ?? x;
      const va = ca?.get(x) ?? 0, vb = cb?.get(px) ?? 0;
      if (!worst || Math.abs(va - vb) > Math.abs(worst.cA - worst.cB)) worst = { net: x, partner: px, cA: va, cB: vb };
    }
    return worst;
  };
  const previews = opts.preview ? (Array.isArray(opts.preview) ? opts.preview : [opts.preview]) : [];
  const valueOf = (n: string, withPreview: boolean) => {
    const v = nets.get(lcKey(n));
    let c = v ? v.c + v.cc : 0, r = v?.r ?? 0;
    if (withPreview)
      for (const p of previews)
        if (lcKey(p.net) === lcKey(n)) {
          c += p.deltaC_F ?? 0;
          r += p.deltaR_Ohm ?? 0;
        }
    return { c, r, known: !!v };
  };
  const measure = (a: string, b: string, source: "diff-pair" | "symmetry" | "block", withPreview: boolean, block?: string): MismatchPair | null => {
    const va = valueOf(a, withPreview), vb = valueOf(b, withPreview);
    if (!va.known && !vb.known) return null;
    const dC = Math.abs(va.c - vb.c), dR = Math.abs(va.r - vb.r);
    const dCPct = dC / Math.max(va.c, vb.c, 1e-30), dRPct = dR / Math.max(va.r, vb.r, 1e-30);
    const capFlagged = dCPct > capPct && dC > capAbs, resFlagged = dRPct > resPct && dR > resAbs;
    const heavier = va.c > vb.c ? a : b, longer = va.r > vb.r ? a : b;
    // A neighbour coupled to one net of the pair well over the other (by 0.2 fF and a third): a
    // clock's kickback reaches one side only, which moves a comparator's offset more than its load.
    const cw = worstCoupling(a, b);
    const cd = cw ? Math.abs(cw.cA - cw.cB) : 0;
    const couplingFlagged = !!cw && cd > 0.4 * capAbs && cd > Math.max(cw.cA, cw.cB) / 3;
    const parts = [
      capFlagged ? `ΔC ${eng(dC, "F", 2)} (${(dCPct * 100).toFixed(0)}%)` : "",
      resFlagged ? `ΔR ${eng(dR, "Ω", 2)} (${(dRPct * 100).toFixed(0)}%)` : "",
      couplingFlagged && cw ? `${a} couples ${eng(cw.cA, "F", 2)} to ${cw.net}, ${b} ${eng(cw.cB, "F", 2)} to ${cw.partner}` : "",
    ].filter(Boolean);
    const flagged = capFlagged || resFlagged || couplingFlagged;
    const fixOf = () => {
      const near = couplingFlagged && cw ? (cw.cA > cw.cB ? a : b) : "";
      const which = capFlagged ? `${heavier} carries more wire or ${source === "block" ? "load" : "neighbours"}` : resFlagged ? `${longer} has the longer or narrower wiring` : `a wire of ${cw!.net === cw!.partner ? cw!.net : `${cw!.net} or ${cw!.partner}`} runs by ${near} more than by its partner (over ${source === "block" ? block : "the pair"} off its axis): route it on the axis or around`;
      return source === "block" ? `Load ${a} and ${b} alike outside ${block}: the same wire lengths and load pins, and no other net routed over ${block} beside one of them (place what they drive centred under ${block}; bring a pin that must leave the other way out on ${block}'s side edge, pinEdges E or W); ${which}.` : `Route ${a} and ${b} alike: the same layers, lengths and vias (Route → Diff pair or Symmetric mode); ${which}.`;
    };
    return {
      a,
      b,
      source,
      cA: va.c,
      cB: vb.c,
      dC,
      dCPct,
      rA: va.r,
      rB: vb.r,
      dR,
      dRPct,
      capFlagged,
      resFlagged,
      ...(cw ? { coupling: cw, couplingFlagged } : {}),
      flagged,
      ...(block ? { block } : {}),
      message: flagged ? `${a} and ${b} (${source === "diff-pair" ? "differential pair" : source === "block" ? `${block}'s mirrored pins` : "symmetric devices"}) are unbalanced: ${parts.join(", ")}.` : `${a} and ${b} are balanced (ΔC ${eng(dC, "F", 2)}, ΔR ${eng(dR, "Ω", 2)}).`,
      ...(flagged ? { fix: fixOf() } : {}),
    };
  };
  const pairs: MismatchPair[] = [];
  let previewWarning: string | undefined;
  for (const p of matched) {
    const m = measure(p.a, p.b, p.source, true, p.block);
    if (!m) continue;
    pairs.push(m);
    if (previews.length && m.flagged && previews.some((x) => lcKey(x.net) === lcKey(p.a) || lcKey(x.net) === lcKey(p.b))) {
      const before = measure(p.a, p.b, p.source, false, p.block);
      if (!before || m.dC > before.dC || m.dR > before.dR) {
        const mine = previews.find((x) => lcKey(x.net) === lcKey(p.a)) ? p.a : p.b;
        const other = mine === p.a ? p.b : p.a;
        const w = m.capFlagged ? `ΔC ${eng(m.dC, "F", 2)}` : `ΔR ${eng(m.dR, "Ω", 2)}`;
        previewWarning ??= `${w} vs ${other} (${mine})`;
      }
    }
  }
  return { pairs, alerts: pairs.filter((p) => p.flagged), ...(previewWarning ? { previewWarning } : {}), ...(notCompared.length ? { notCompared } : {}) };
}

// ---------- supply IR drop and electromigration ----------

export interface SupplyRisk {
  status: RiskStatus;
  /** Worst IR drop: the net, the drop (V), its limit (V) and drop/limit. */
  worstIr: { net: string; drop: number; limit: number; utilization: number } | null;
  /** Worst electromigration hotspot: utilization of its limit. */
  worstEm: { net: string; layer: LayerName; utilization: number; kind: "wire" | "via"; id: string } | null;
  /** A short label for a badge. */
  label: string;
  message: string;
  computedMs: number;
}

/**
 * Worst supply IR drop and electromigration of the layout as it is now, with the devices
 * drawing the operating-point currents from the last simulation: moving or widening a rail
 * updates them without simulating again. Null without currents.
 */
export function estimateSupplyRisk(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, cachedDeviceCurrents: Record<string, number> | null | undefined, opts: { tech?: ParasiticTech; limitFraction?: number; tightAt?: number } = {}): SupplyRisk | null {
  if (!cachedDeviceCurrents || !Object.keys(cachedDeviceCurrents).length) return null;
  const t0 = now();
  const r = emCheck(circuit, layout, env, { deviceCurrents: cachedDeviceCurrents, ...(opts.tech ? { tech: opts.tech } : {}), ...(opts.limitFraction !== undefined ? { limitFraction: opts.limitFraction } : {}) });
  const tightAt = opts.tightAt ?? 0.8;
  const ir = [...r.ir.nets].map((n) => ({ net: n.net, drop: n.worstDrop, limit: n.limit, utilization: n.limit > 0 ? n.worstDrop / n.limit : 0 })).sort((a, b) => b.utilization - a.utilization)[0] ?? null;
  const em = r.worst ? { net: r.worst.net, layer: r.worst.layer, utilization: r.worst.utilization, kind: r.worst.kind, id: r.worst.id } : null;
  const u = Math.max(ir?.utilization ?? 0, em?.utilization ?? 0);
  const status: RiskStatus = u > 1 ? "risk" : u > tightAt ? "tight" : "ok";
  const parts = [ir ? `IR ${eng(ir.drop, "V", 2)} on ${ir.net} (${Math.round(ir.utilization * 100)}% of limit)` : "", em ? `EM ${Math.round(em.utilization * 100)}% on ${em.net}` : ""].filter(Boolean);
  return {
    status,
    worstIr: ir,
    worstEm: em,
    label: ir ? `IR ${eng(ir.drop, "V", 2)}` + (em ? ` · EM ${Math.round(em.utilization * 100)}%` : "") : em ? `EM ${Math.round(em.utilization * 100)}%` : "IR —",
    message: parts.length ? `${parts.join("; ")}.${status !== "ok" ? " Widen the rail or add straps and vias where the drop is worst (PEX drawer, IR drop overlay)." : ""}` : "No supply nets to check.",
    computedMs: now() - t0,
  };
}
