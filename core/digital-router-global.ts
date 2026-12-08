// Level 1 of the foundry digital flow's router (`core/digital-router.ts` is the entry): the die cut
// into GCells whose boundaries carry the free tracks of each direction (power straps, rails, cell
// obstructions and the clock tree's FIXED wires taken off), every net routed over them with
// negotiated congestion, and each net handed a corridor for the detailed router.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: every order by index, every heap tie
// broken by GCell index.

import { BIG, lowerBound, typedHeap } from "./digital-router-types.ts";

export interface GlobalRouteInput {
  nx: number;
  ny: number;
  nLayers: number;
  xs: Int32Array;
  ys: Int32Array;
  dir: Uint8Array;
  valid: Uint8Array;
  blockEdge: Int32Array;
  /** GCell side, nm. */
  gcell: number;
  /** Lower-left of the grid, nm. */
  x0: number;
  y0: number;
  nNets: number;
  route: Uint8Array;
  /** Per net, one node per terminal group: `termStart[n] .. termStart[n+1]` in `termNodes`. */
  termStart: Int32Array;
  termNodes: Int32Array;
  iterations?: number;
}

export interface GlobalRouteResult {
  gx: number;
  gy: number;
  gcell: number;
  /** Free tracks across each vertical GCell boundary ((gx-1) * gy, row-major) and horizontal one (gx * (gy-1)). */
  capH: Int32Array;
  capV: Int32Array;
  useH: Int32Array;
  useV: Int32Array;
  /** Tracks over capacity, summed over the edges. */
  overflow: number;
  /** Per net, node-index bounds of its corridor: ix1, iy1, ix2, iy2. */
  corridor: Int32Array;
}

/** The GCell grid: its size and the GCell of a coordinate. */
interface GcellGrid {
  gx: number;
  gy: number;
  gOfX: (x: number) => number;
  gOfY: (y: number) => number;
}

/** Free tracks across every GCell boundary: a track counts where its wire across the boundary is free. */
function gcellCapacities(inp: GlobalRouteInput, grid: GcellGrid): { capH: Int32Array; capV: Int32Array } {
  const { nx, ny, nLayers: nL, xs, ys, dir, valid, blockEdge, gcell: G } = inp;
  const { gx, gy, gOfX, gOfY } = grid;
  const plane = nx * ny;
  const capH = new Int32Array(Math.max(0, (gx - 1) * gy)), capV = new Int32Array(Math.max(0, gx * (gy - 1)));
  for (let l = 0; l < nL; l++) {
    if (dir[l] === 0) {
      for (let c = 0; c + 1 < gx; c++) {
        const xb = inp.x0 + (c + 1) * G;
        const ix = lowerBound(xs, xb + 1) - 1;
        if (ix < 0 || ix + 1 >= nx) continue;
        for (let iy = 0; iy < ny; iy++) {
          const n = l * plane + iy * nx + ix;
          if (valid[n] && valid[n + 1] && blockEdge[n] === -1) capH[gOfY(ys[iy]) * (gx - 1) + c]++;
        }
      }
    } else {
      for (let r = 0; r + 1 < gy; r++) {
        const yb = inp.y0 + (r + 1) * G;
        const iy = lowerBound(ys, yb + 1) - 1;
        if (iy < 0 || iy + 1 >= ny) continue;
        for (let ix = 0; ix < nx; ix++) {
          const n = l * plane + iy * nx + ix;
          if (valid[n] && valid[n + nx] && blockEdge[n] === -1) capV[r * gx + gOfX(xs[ix])]++;
        }
      }
    }
  }
  return { capH, capV };
}

/** Prim's tree over a net's terminal GCells (Manhattan, ties by index): the pairs to join. */
function primPairs(cells: number[], gx: number): [number, number][] {
  const inT = new Uint8Array(cells.length);
  inT[0] = 1;
  const pairs: [number, number][] = [];
  for (let k = 1; k < cells.length; k++) {
    let bi = -1, bj = -1, bd = BIG;
    for (let i = 0; i < cells.length; i++) {
      if (!inT[i]) continue;
      for (let j = 0; j < cells.length; j++) {
        if (inT[j]) continue;
        const d = Math.abs((cells[i] % gx) - (cells[j] % gx)) + Math.abs(Math.floor(cells[i] / gx) - Math.floor(cells[j] / gx));
        if (d < bd) {
          bd = d;
          bi = i;
          bj = j;
        }
      }
    }
    inT[bj] = 1;
    pairs.push([cells[bi], cells[bj]]);
  }
  return pairs;
}

/** Each net's corridor: the box of its GCells grown by one GCell, as node-index bounds (the whole grid for a net with none). */
function corridorsOf(inp: GlobalRouteInput, grid: GcellGrid, netCells: Int32Array[]): Int32Array {
  const { nx, ny, xs, ys, gcell: G, nNets } = inp;
  const { gx, gy } = grid;
  const corridor = new Int32Array(4 * nNets);
  for (let n = 0; n < nNets; n++) {
    let c1 = gx, r1 = gy, c2 = -1, r2 = -1;
    for (const c of netCells[n]) {
      const cx = c % gx, cy = Math.floor(c / gx);
      c1 = Math.min(c1, cx);
      c2 = Math.max(c2, cx);
      r1 = Math.min(r1, cy);
      r2 = Math.max(r2, cy);
    }
    if (c2 < 0) {
      corridor.set([0, 0, nx - 1, ny - 1], 4 * n);
      continue;
    }
    c1 = Math.max(0, c1 - 1);
    r1 = Math.max(0, r1 - 1);
    c2 = Math.min(gx - 1, c2 + 1);
    r2 = Math.min(gy - 1, r2 + 1);
    const ix1 = lowerBound(xs, inp.x0 + c1 * G), iy1 = lowerBound(ys, inp.y0 + r1 * G);
    const ix2 = Math.max(ix1, lowerBound(xs, inp.x0 + (c2 + 1) * G) - 1), iy2 = Math.max(iy1, lowerBound(ys, inp.y0 + (r2 + 1) * G) - 1);
    corridor.set([ix1, iy1, Math.min(nx - 1, ix2), Math.min(ny - 1, iy2)], 4 * n);
  }
  return corridor;
}

/**
 * Level 1: the die cut into GCells of `gcell` nm. Each GCell boundary's capacity is the number of
 * tracks crossing it whose wire there is free (rails, straps, obstructions and FIXED wires
 * taken off). Every net's terminals are joined by a minimum spanning tree over their GCells
 * (Manhattan, ties by index), each edge routed by A* over the GCells, and nets crossing a full
 * boundary are ripped up and routed again with growing present and history costs. A net's
 * corridor is the box of its GCells grown by one GCell.
 */
export function globalRouteCorridors(inp: GlobalRouteInput): GlobalRouteResult {
  const { nx, ny, xs, ys, gcell: G } = inp;
  const plane = nx * ny;
  const xMax = xs[nx - 1], yMax = ys[ny - 1];
  const gx = Math.max(1, Math.floor((xMax - inp.x0) / G) + 1), gy = Math.max(1, Math.floor((yMax - inp.y0) / G) + 1);
  const gOfX = (x: number) => Math.min(gx - 1, Math.max(0, Math.floor((x - inp.x0) / G)));
  const gOfY = (y: number) => Math.min(gy - 1, Math.max(0, Math.floor((y - inp.y0) / G)));
  const grid: GcellGrid = { gx, gy, gOfX, gOfY };
  const { capH, capV } = gcellCapacities(inp, grid);
  const useH = new Int32Array(capH.length), useV = new Int32Array(capV.length);
  const histH = new Float64Array(capH.length), histV = new Float64Array(capV.length);
  const G2 = gx * gy;
  const gcost = new Float64Array(G2), gseen = new Int32Array(G2), gclosed = new Int32Array(G2), gpar = new Int32Array(G2);
  let gstamp = 0;
  const heap = typedHeap();
  const netH: Int32Array[] = [], netV: Int32Array[] = [], netCells: Int32Array[] = [];
  const nNets = inp.nNets;
  for (let n = 0; n < nNets; n++) {
    netH.push(new Int32Array(0));
    netV.push(new Int32Array(0));
    netCells.push(new Int32Array(0));
  }
  const termCells = (n: number): number[] => {
    const out: number[] = [];
    for (let k = inp.termStart[n]; k < inp.termStart[n + 1]; k++) {
      const v = inp.termNodes[k] % plane;
      const c = gOfY(ys[Math.floor(v / nx)]) * gx + gOfX(xs[v % nx]);
      if (!out.includes(c)) out.push(c);
    }
    return out.sort((a, b) => a - b);
  };
  const edgeCost = (cap: number, use: number, hist: number, pres: number) => 1 + hist + pres * Math.max(0, use + 1 - cap) + (cap === 0 ? 4 : 0);
  /** A* from GCell a to b; the boundaries the path crosses go into usedH / usedV, its GCells into allCells. */
  const routePair = (a: number, b: number, pres: number, usedH: Set<number>, usedV: Set<number>, allCells: number[]) => {
    gstamp++;
    heap.clear();
    const bx = b % gx, by = Math.floor(b / gx);
    const h = (c: number) => Math.abs((c % gx) - bx) + Math.abs(Math.floor(c / gx) - by);
    gcost[a] = 0;
    gseen[a] = gstamp;
    gpar[a] = -1;
    heap.push(h(a), a);
    while (heap.size) {
      const u = heap.pop();
      if (gclosed[u] === gstamp) continue;
      gclosed[u] = gstamp;
      if (u === b) break;
      const cx = u % gx, cy = Math.floor(u / gx);
      const relax = (v: number, c: number) => {
        const ng = gcost[u] + c;
        if (gseen[v] === gstamp && ng >= gcost[v]) return;
        gseen[v] = gstamp;
        gcost[v] = ng;
        gpar[v] = u;
        heap.push(ng + h(v), v);
      };
      if (cx + 1 < gx) { const e = cy * (gx - 1) + cx; relax(u + 1, edgeCost(capH[e], useH[e], histH[e], pres)); }
      if (cx > 0) { const e = cy * (gx - 1) + cx - 1; relax(u - 1, edgeCost(capH[e], useH[e], histH[e], pres)); }
      if (cy + 1 < gy) { const e = cy * gx + cx; relax(u + gx, edgeCost(capV[e], useV[e], histV[e], pres)); }
      if (cy > 0) { const e = (cy - 1) * gx + cx; relax(u - gx, edgeCost(capV[e], useV[e], histV[e], pres)); }
    }
    for (let v = b; v >= 0 && gpar[v] >= 0 && gseen[v] === gstamp; v = gpar[v]) {
      const u = gpar[v];
      if (!allCells.includes(v)) allCells.push(v);
      if (!allCells.includes(u)) allCells.push(u);
      if (Math.floor(u / gx) === Math.floor(v / gx)) usedH.add(Math.floor(u / gx) * (gx - 1) + Math.min(u % gx, v % gx));
      else usedV.add(Math.min(Math.floor(u / gx), Math.floor(v / gx)) * gx + (u % gx));
    }
  };
  const routeNet = (n: number, pres: number) => {
    const cells = termCells(n);
    const hUsed: number[] = [], vUsed: number[] = [], allCells: number[] = [...cells];
    if (cells.length > 1) {
      // Prim over the terminals' GCells, then each tree edge by A*
      const usedH = new Set<number>(), usedV = new Set<number>();
      for (const [a, b] of primPairs(cells, gx)) routePair(a, b, pres, usedH, usedV, allCells);
      hUsed.push(...[...usedH].sort((a, b) => a - b));
      vUsed.push(...[...usedV].sort((a, b) => a - b));
    }
    for (const e of hUsed) useH[e]++;
    for (const e of vUsed) useV[e]++;
    netH[n] = Int32Array.from(hUsed);
    netV[n] = Int32Array.from(vUsed);
    netCells[n] = Int32Array.from(allCells.sort((a, b) => a - b));
  };
  const ripUp = (n: number) => {
    for (const e of netH[n]) useH[e]--;
    for (const e of netV[n]) useV[e]--;
  };
  let pres = 0.5;
  for (let n = 0; n < nNets; n++) if (inp.route[n]) routeNet(n, pres);
  const overflowOf = () => {
    let o = 0;
    for (let e = 0; e < capH.length; e++) o += Math.max(0, useH[e] - capH[e]);
    for (let e = 0; e < capV.length; e++) o += Math.max(0, useV[e] - capV[e]);
    return o;
  };
  for (let it = 0; it < (inp.iterations ?? 6) && overflowOf() > 0; it++) {
    pres *= 2;
    for (let e = 0; e < capH.length; e++) if (useH[e] > capH[e]) histH[e] += 1;
    for (let e = 0; e < capV.length; e++) if (useV[e] > capV[e]) histV[e] += 1;
    for (let n = 0; n < nNets; n++) {
      if (!inp.route[n]) continue;
      let over = false;
      for (const e of netH[n]) if (useH[e] > capH[e]) over = true;
      for (const e of netV[n]) if (useV[e] > capV[e]) over = true;
      if (!over) continue;
      ripUp(n);
      routeNet(n, pres);
    }
  }
  const corridor = corridorsOf(inp, grid, netCells);
  return { gx, gy, gcell: G, capH, capV, useH, useV, overflow: overflowOf(), corridor };
}
