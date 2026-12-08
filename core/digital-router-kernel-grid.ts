// The detailed-routing kernel's working state (`runDetailedRouteKernel` in
// `core/digital-router-kernel.ts`): every per-node buffer and stamp the searches share, the
// per-layer claim distances derived from the widths, landings, spacings and pitches, the grid's
// node arithmetic, and the claims a routed node or via makes on its neighbours.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every order by node index.
// Nothing here allocates per node: marks are integer stamps compared with the current one.

import { BIG, typedHeap, type RouteGridKernelInput } from "./digital-router-types.ts";

/** Everything the kernel's steps share. Typed arrays are never replaced; the stamps and counters change as the kernel runs. */
export interface KernelState {
  inp: RouteGridKernelInput;
  nx: number;
  ny: number;
  nL: number;
  plane: number;
  N: number;
  nNets: number;
  /** Per node: how many routed nodes of any net claim it (wire spacing), and claims on its landing. */
  claimAll: Int32Array;
  claimPad: Int32Array;
  /** Per node: hard claims of vias (landing notch zone, cut spacing). */
  claimVia: Int32Array;
  claimCut: Int32Array;
  /** The same claims of one net alone, for conflict counting. */
  scratchAll: Int32Array;
  scratchPad: Int32Array;
  history: Float64Array;
  gCost: Float64Array;
  seen: Int32Array;
  closed: Int32Array;
  parent: Int32Array;
  treeMark: Int32Array;
  targetMark: Int32Array;
  forbidMark: Int32Array;
  usedMark: Int32Array;
  edgeMark: Int32Array;
  padMark: Int32Array;
  groupMark: Int32Array;
  groupOf: Int32Array;
  selfMark: Int32Array;
  selfPad: Int32Array;
  stamp: number;
  tStamp: number;
  netStamp: number;
  selfStamp: number;
  padStamp: number;
  wallSeq: number;
  expansions: number;
  heap: ReturnType<typeof typedHeap>;
  /** The smallest pitch and layer cost: the A* heuristic's and the congestion cost's units. */
  unit: number;
  minCost: number;
  /** Per layer: same-track claim distance; wire-to-landing and landing-to-landing claim distance on the next track (0: the pitch is wide enough). */
  reach: Float64Array;
  wpReach: Float64Array;
  ppReach: Float64Array;
  /** Per net: its route (sorted nodes), or null. */
  rEdges: (Int32Array | null)[];
  rVias: (Int32Array | null)[];
  rNodes: (Int32Array | null)[];
  status: Uint8Array;
  antennaBreaks: Int32Array;
  patched: Int32Array;
  problemNode: Int32Array;
  /** Per net: nodes it is kept off, with their kind (0 a single node, else the antenna wall it belongs to), and run nodes an antenna cut may not use. */
  forbids: number[][];
  forbidKind: number[][];
  noCut: number[][];
}

export function kernelState(inp: RouteGridKernelInput): KernelState {
  const { nx, ny, nLayers: nL } = inp;
  const plane = nx * ny;
  const N = plane * nL;
  const nNets = inp.nNets;
  const history = new Float64Array(N);
  if (inp.history && inp.history.length === N) history.set(inp.history);

  // per-layer derived constants
  let unit = BIG, minCost = BIG;
  const reach = new Float64Array(nL); // same-track claim distance
  const wpReach = new Float64Array(nL); // wire-to-landing claim distance on the next track (0: pitch is wide enough)
  const ppReach = new Float64Array(nL); // landing-to-landing on the next track
  for (let l = 0; l < nL; l++) {
    const ext = Math.max(inp.wireHalf[l], inp.padAlongHalf[l]);
    reach[l] = 2 * ext + inp.space[l];
    if (inp.pitch[l] - inp.padAcrossHalf[l] - inp.wireHalf[l] < inp.space[l]) wpReach[l] = inp.padAlongHalf[l] + inp.wireHalf[l] + inp.space[l];
    if (inp.pitch[l] - 2 * inp.padAcrossHalf[l] < inp.space[l]) ppReach[l] = 2 * inp.padAlongHalf[l] + inp.space[l];
    unit = Math.min(unit, inp.pitch[l]);
    minCost = Math.min(minCost, inp.layerCost[l]);
  }
  if (!(unit < BIG)) unit = 1;
  if (!(minCost < BIG)) minCost = 1;

  const forbids: number[][] = [], forbidKind: number[][] = [], noCut: number[][] = [];
  for (let n = 0; n < nNets; n++) {
    forbids.push([]);
    forbidKind.push([]);
    noCut.push([]);
  }
  return {
    inp,
    nx,
    ny,
    nL,
    plane,
    N,
    nNets,
    claimAll: new Int32Array(N),
    claimPad: new Int32Array(N),
    claimVia: new Int32Array(N),
    claimCut: new Int32Array(N),
    scratchAll: new Int32Array(N),
    scratchPad: new Int32Array(N),
    history,
    gCost: new Float64Array(N),
    seen: new Int32Array(N),
    closed: new Int32Array(N),
    parent: new Int32Array(N),
    treeMark: new Int32Array(N),
    targetMark: new Int32Array(N),
    forbidMark: new Int32Array(N),
    usedMark: new Int32Array(N),
    edgeMark: new Int32Array(N),
    padMark: new Int32Array(N),
    groupMark: new Int32Array(N),
    groupOf: new Int32Array(N),
    selfMark: new Int32Array(N),
    selfPad: new Int32Array(N),
    stamp: 0,
    tStamp: 0,
    netStamp: 0,
    selfStamp: 0,
    padStamp: 0,
    wallSeq: 0,
    expansions: 0,
    heap: typedHeap(),
    unit,
    minCost,
    reach,
    wpReach,
    ppReach,
    rEdges: new Array(nNets).fill(null),
    rVias: new Array(nNets).fill(null),
    rNodes: new Array(nNets).fill(null),
    status: new Uint8Array(nNets).fill(4),
    antennaBreaks: new Int32Array(nNets),
    patched: new Int32Array(nNets),
    problemNode: new Int32Array(nNets).fill(-1),
    forbids,
    forbidKind,
    noCut,
  };
}

/** Node arithmetic on the lattice. */
export interface KernelGeometry {
  layerOf: (n: number) => number;
  ixOf: (n: number) => number;
  iyOf: (n: number) => number;
  /** The node's coordinate along its layer's direction, nm. */
  posOf: (n: number) => number;
  /** Step along the layer: +1 / -1 node, or -1 at the grid's edge. */
  stepAlong: (n: number, s: number) => number;
  /** The nearest node on the next track of the layer (s = +1 / -1) at the same column or row, or -1. */
  stepAcross: (n: number, s: number) => number;
  /** Calls `f` on the nodes v of n's track with lo <= |pos(v) - pos(n)| < d. */
  forTrack: (n: number, d: number, lo: number, f: (v: number) => void) => void;
  /** An ownership mask value lets `net` through. */
  ownerOk: (o: number, net: number) => boolean;
}

export function kernelGeometry(s: KernelState): KernelGeometry {
  const { nx, ny, plane } = s;
  const { xs, ys, dir, valid } = s.inp;
  const layerOf = (n: number) => Math.floor(n / plane);
  const ixOf = (n: number) => (n % plane) % nx;
  const iyOf = (n: number) => Math.floor((n % plane) / nx);
  const posOf = (n: number) => (dir[layerOf(n)] === 0 ? xs[ixOf(n)] : ys[iyOf(n)]);
  const stepAlong = (n: number, s: number): number => {
    const l = layerOf(n);
    if (dir[l] === 0) {
      const ix = ixOf(n) + s;
      return ix < 0 || ix >= nx ? -1 : n + s;
    }
    const iy = iyOf(n) + s;
    return iy < 0 || iy >= ny ? -1 : n + s * nx;
  };
  const stepAcross = (n: number, s: number): number => {
    const l = layerOf(n);
    let m = n;
    for (;;) {
      if (dir[l] === 0) {
        const iy = iyOf(m) + s;
        if (iy < 0 || iy >= ny) return -1;
        m += s * nx;
      } else {
        const ix = ixOf(m) + s;
        if (ix < 0 || ix >= nx) return -1;
        m += s;
      }
      if (valid[m]) return m;
    }
  };
  const forTrack = (n: number, d: number, lo: number, f: (v: number) => void) => {
    const p0 = posOf(n);
    if (lo <= 0) f(n);
    for (let s = 1; s >= -1; s -= 2) {
      let v = stepAlong(n, s);
      while (v >= 0) {
        const dd = Math.abs(posOf(v) - p0);
        if (dd >= d) break;
        if (valid[v] && dd > lo) f(v);
        v = stepAlong(v, s);
      }
    }
  };
  const ownerOk = (o: number, net: number) => o === -1 || o === net;
  return { layerOf, ixOf, iyOf, posOf, stepAlong, stepAcross, forTrack, ownerOk };
}

export interface KernelClaims {
  /** A routed node (a landing when `isPad`) claims, or with sign -1 releases, its spacing neighbourhood in `all` / `pad`. */
  claimNode: (n: number, isPad: boolean, sign: number, all: Int32Array, pad: Int32Array) => void;
  /** A via (by its lower node) claims, or releases, its landings' notch zones and its cut spacing. */
  claimViaAt: (lower: number, sign: number) => void;
}

export function kernelClaims(s: KernelState, g: KernelGeometry): KernelClaims {
  const { inp, nx, ny, plane, reach, wpReach, ppReach, claimVia, claimCut } = s;
  const { xs, ys } = inp;
  const { layerOf, ixOf, iyOf, stepAcross, forTrack } = g;
  const claimNode = (n: number, isPad: boolean, sign: number, all: Int32Array, pad: Int32Array) => {
    const l = layerOf(n);
    forTrack(n, reach[l], 0, (v) => (all[v] += sign));
    if (wpReach[l] > 0)
      for (let s = 1; s >= -1; s -= 2) {
        const a = stepAcross(n, s);
        if (a < 0) continue;
        if (isPad) forTrack(a, wpReach[l], 0, (v) => (all[v] += sign));
        forTrack(a, wpReach[l], 0, (v) => (pad[v] += sign));
      }
  };
  /** Claims the cut spacing of a via at (x0, y0) on rows iy (going down from iy0 when `down`, else up from iy0 + 1). */
  const claimCutRows = (l: number, lower: number, sign: number, down: boolean) => {
    const ch2 = 2 * inp.cutHalf[l], cs = inp.cutSpace[l];
    const x0 = xs[ixOf(lower)], y0 = ys[iyOf(lower)];
    const ix0 = ixOf(lower), iy0 = iyOf(lower);
    for (let iy = down ? iy0 : iy0 + 1; down ? iy >= 0 && iy0 - iy <= ny : iy < ny; iy += down ? -1 : 1) {
      const dy = Math.max(0, Math.abs(ys[iy] - y0) - ch2);
      if (dy >= cs) break;
      for (let sx = 0; sx <= 1; sx++) {
        for (let ix = sx ? ix0 + 1 : ix0; ix >= 0 && ix < nx; ix += sx ? 1 : -1) {
          const dx = Math.max(0, Math.abs(xs[ix] - x0) - ch2);
          if (dx >= cs) break;
          if (dx * dx + dy * dy >= cs * cs) continue;
          const v = l * plane + iy * nx + ix;
          if (!down || v !== lower) claimCut[v] += sign;
        }
      }
    }
  };
  const claimViaAt = (lower: number, sign: number) => {
    const l = layerOf(lower);
    for (let k = 0; k < 2; k++) {
      const p = k === 0 ? lower : lower + plane;
      const m = layerOf(p);
      const pa = 2 * inp.padAlongHalf[m];
      forTrack(p, pa + inp.space[m], pa, (v) => (claimVia[v] += sign));
      if (ppReach[m] > 0)
        for (let s = 1; s >= -1; s -= 2) {
          const a = stepAcross(p, s);
          if (a >= 0) forTrack(a, ppReach[m], 0, (v) => (claimVia[v] += sign));
        }
    }
    // cut spacing on this cut level (every node of layer l whose cut would come too close)
    claimCutRows(l, lower, sign, true);
    claimCutRows(l, lower, sign, false);
  };
  return { claimNode, claimViaAt };
}
