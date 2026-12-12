// Place and route (digital-pnr.ts): the fixed-outline placer (barycentre attraction, bin-capped
// spreading, Abacus legalisation, pin access per row), its checks, and filler and decap cells.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import { allowedOrientations, type RowOrientation, type StdCellMaster } from "./digital-stdcell.ts";
import { cmp, r6 } from "./digital-util.ts";
import {
  createRng,
  prep,
  master,
  isPhysical,
  cloneDesign,
  netPins,
  assignPinAccess,
  occupancy,
  type PnrRow,
  type PnrDesign,
  type PnrContext,
  type Ctx,
} from "./digital-pnr-types.ts";


/** Half-perimeter wire length over every net, µm. */
export function totalHpwlUm(design: PnrDesign, context: PnrContext): number {
  const ctx = prep(context);
  let sum = 0;
  const nets = netPins(design, ctx);
  for (const n of [...nets.keys()].sort(cmp)) {
    const ns = nets.get(n)!.nodes;
    if (ns.length < 2) continue;
    let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
    for (const p of ns) {
      x1 = Math.min(x1, p.x);
      x2 = Math.max(x2, p.x);
      y1 = Math.min(y1, p.y);
      y2 = Math.max(y2, p.y);
    }
    sum += x2 - x1 + (y2 - y1);
  }
  return r6(sum / 1000);
}

// =====================================================================================
// Placement
// =====================================================================================

export interface PlaceOptions {
  /** The most any density bin may be filled by the placed logic (default 0.75), so ECO cells find room near their endpoints. */
  maxBinDensity?: number;
  /** Bin width in sites (default: wide enough for twice the widest cell at the density cap, at least four rows' height). */
  binWidthSites?: number;
  seed?: number;
  /** Attraction / spreading rounds (default 6) and barycentre sweeps per round (default 12). */
  rounds?: number;
  sweeps?: number;
}

export interface BinDensity {
  row: number;
  col: number;
  x1: number;
  x2: number;
  /** Placed logic width / the bin's free row length (fixed cells left out). */
  density: number;
}

export interface PlacementResult {
  design: PnrDesign;
  hpwlUm: number;
  /** The fullest bin after legalisation. */
  maxBinDensity: number;
  spacers: string[];
  flips: string[];
  /** Every row has a pin-access pattern per cell (true without a table: nothing to check). */
  pinAccessOk: boolean;
  problems: string[];
}

interface Seg {
  row: number;
  /** The density bin (row * columns + column) whose capacity this segment shares. */
  bin: number;
  x1: number;
  x2: number;
  used: number;
  /** Cells in the order they were added (nondecreasing target x). */
  cells: { idx: number; w: number; xt: number }[];
  clusters: Cluster[];
}
interface Cluster {
  x: number;
  w: number;
  e: number;
  q: number;
  n: number;
}

/** Free row intervals (between fixed cells), cut at the bin boundaries. */
function freeSegments(design: PnrDesign, ctx: Ctx, binW: number): Seg[] {
  const fp = design.floorplan;
  const segs: Seg[] = [];
  const cols = Math.ceil((fp.core.x2 - fp.core.x1) / binW);
  for (const row of fp.rows) {
    const blocked = design.instances
      .filter((i) => i.fixed && i.placed && i.row === row.index)
      .map((i) => [i.x, i.x + master(ctx, i.cell).width] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    let x = fp.core.x1;
    const free: [number, number][] = [];
    for (const [a, b] of blocked) {
      if (a > x) free.push([x, a]);
      x = Math.max(x, b);
    }
    if (x < fp.core.x2) free.push([x, fp.core.x2]);
    for (const [a, b] of free) {
      let s = a;
      while (s < b) {
        const col = Math.floor((s - fp.core.x1) / binW);
        const e = Math.min(b, fp.core.x1 + (col + 1) * binW);
        segs.push({ row: row.index, bin: row.index * cols + col, x1: s, x2: e, used: 0, cells: [], clusters: [] });
        s = e;
      }
    }
  }
  return segs;
}

function binWidthOf(design: PnrDesign, ctx: Ctx, cap: number, sites?: number): number {
  if (sites !== undefined) return Math.max(1, Math.round(sites)) * ctx.siteW;
  let widest = ctx.siteW;
  for (const i of design.instances) if (!isPhysical(i)) widest = Math.max(widest, master(ctx, i.cell).width);
  const w = Math.max((2 * widest) / cap, 4 * ctx.rowH);
  return Math.ceil(w / ctx.siteW) * ctx.siteW;
}

/** Abacus: place a cluster at its optimum, snapped to sites and inside the segment, merging with its left neighbour while they overlap. */
function collapse(clusters: Cluster[], seg: Seg, siteW: number) {
  for (;;) {
    const c = clusters[clusters.length - 1];
    let x = c.q / c.e;
    x = Math.min(Math.max(x, seg.x1), seg.x2 - c.w);
    x = seg.x1 + Math.round((x - seg.x1) / siteW) * siteW;
    x = Math.min(Math.max(x, seg.x1), seg.x2 - c.w);
    c.x = x;
    const p = clusters.length > 1 ? clusters[clusters.length - 2] : null;
    if (!p || p.x + p.w <= c.x) return;
    p.q += c.q - c.e * p.w;
    p.e += c.e;
    p.w += c.w;
    p.n += c.n;
    clusters.pop();
  }
}

/** The new cell's x if it were appended to the segment (Abacus trial; nothing changes). */
function trialX(seg: Seg, xt: number, w: number, siteW: number): number {
  const cl = seg.clusters.map((c) => ({ ...c }));
  const last = cl[cl.length - 1];
  if (!last || last.x + last.w <= xt) cl.push({ x: xt, w, e: 1, q: xt, n: 1 });
  else {
    last.q += xt - last.w;
    last.e += 1;
    last.w += w;
    last.n += 1;
  }
  collapse(cl, seg, siteW);
  const c = cl[cl.length - 1];
  return c.x + c.w - w;
}

function commitCell(seg: Seg, idx: number, xt: number, w: number, siteW: number) {
  seg.cells.push({ idx, w, xt });
  seg.used += w;
  const last = seg.clusters[seg.clusters.length - 1];
  if (!last || last.x + last.w <= xt) seg.clusters.push({ x: xt, w, e: 1, q: xt, n: 1 });
  else {
    last.q += xt - last.w;
    last.e += 1;
    last.w += w;
    last.n += 1;
  }
  collapse(seg.clusters, seg, siteW);
}

/**
 * Global placement on a fixed outline, then legalisation. Global: barycentre sweeps pull every
 * cell toward the centroids of its nets and the fixed I/O pins (nets above 64 pins, the clock's
 * among them, are left out), each round anchored to the last spreading; spreading cuts the core
 * recursively by capacity (bins one row high, at most `maxBinDensity` of each bin's free length).
 * Legalisation is Abacus per row segment, every segment kept under the same cap, cells on site
 * boundaries in the row's orientation. With a pin-access table, every row's patterns are chosen
 * (`selectRowPinPatterns`), flipping a cell or opening a one-site spacer where two clash.
 */
export function placeStandardCells(design: PnrDesign, context: PnrContext, opts: PlaceOptions = {}): PlacementResult {
  const ctx = prep(context);
  const cap = opts.maxBinDensity ?? 0.75;
  if (!(cap > 0 && cap <= 1)) throw new Error(`maxBinDensity ${cap} is outside (0, 1]. Give the most a bin may be filled, such as 0.75.`);
  const out = cloneDesign(design);
  out.instances = out.instances.filter((i) => i.source !== "fill" && i.source !== "decap" && i.source !== "spacer");
  const fp = out.floorplan;
  const { siteW, rowH } = ctx;
  const binW = binWidthOf(out, ctx, cap, opts.binWidthSites);
  const segs = freeSegments(out, ctx, binW);
  const movable = out.instances.map((inst, i) => ({ inst, i })).filter(({ inst }) => !inst.fixed && !isPhysical(inst));
  const widths = movable.map(({ inst }) => master(ctx, inst.cell).width);
  const total = widths.reduce((a, b) => a + b, 0);
  const n = movable.length;
  const cols = Math.ceil((fp.core.x2 - fp.core.x1) / binW);
  const nRows = fp.rows.length;
  // each bin holds at most `cap` of its free row length, shared by its segments
  const binCap: number[] = new Array(cols * nRows).fill(0);
  {
    const free: number[] = new Array(cols * nRows).fill(0);
    for (const s of segs) free[s.bin] += s.x2 - s.x1;
    for (let b = 0; b < free.length; b++) binCap[b] = Math.floor((cap * free[b]) / siteW + 1e-9) * siteW;
  }
  const binUsed: number[] = new Array(cols * nRows).fill(0);
  const capacity = binCap.reduce((a, b) => a + b, 0);
  if (total > capacity)
    throw new Error(
      `The cells need ${r6(total / 1000)} µm of row length but the rows hold ${r6(capacity / 1000)} µm at a bin density of ${cap}. Enlarge the outline, lower the utilization, or raise maxBinDensity.`,
    );
  // ---- nets for attraction ----
  const idxOf = new Map(movable.map(({ inst }, k) => [inst.name, k]));
  const ioAt = new Map(fp.pins.map((p) => [p.name, p]));
  const gpNets: { cells: number[]; fx: number; fy: number; nf: number }[] = [];
  {
    const byNet = new Map<string, { cells: Set<number>; fx: number; fy: number; nf: number }>();
    const at = (net: string) => {
      let e = byNet.get(net);
      if (!e) byNet.set(net, (e = { cells: new Set(), fx: 0, fy: 0, nf: 0 }));
      return e;
    };
    for (const inst of out.netlist.instances) {
      const k = idxOf.get(inst.name);
      if (k === undefined) continue;
      const m = master(ctx, inst.cell);
      for (const [pin, net] of Object.entries(inst.pins)) if (m.pins.some((p) => p.name === pin && p.signal)) at(net).cells.add(k);
    }
    for (const p of out.netlist.ports) {
      const io = ioAt.get(p.name);
      if (!io) continue;
      const e = at(p.net ?? p.name);
      e.fx += io.x;
      e.fy += io.y;
      e.nf += 1;
    }
    for (const net of [...byNet.keys()].sort(cmp)) {
      const e = byNet.get(net)!;
      const deg = e.cells.size + e.nf;
      if (deg < 2 || deg > 64 || !e.cells.size) continue;
      gpNets.push({ cells: [...e.cells].sort((a, b) => a - b), fx: e.fx, fy: e.fy, nf: e.nf });
    }
  }
  const cellNets: number[][] = Array.from({ length: n }, () => []);
  gpNets.forEach((e, k) => e.cells.forEach((c) => cellNets[c].push(k)));

  // ---- global placement ----
  const rng = createRng(opts.seed ?? 1);
  const cx0 = (fp.core.x1 + fp.core.x2) / 2, cy0 = (fp.core.y1 + fp.core.y2) / 2;
  const cw = fp.core.x2 - fp.core.x1, ch = fp.core.y2 - fp.core.y1;
  const px = new Float64Array(n), py = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    px[k] = cx0 + (rng() - 0.5) * cw * 0.5;
    py[k] = cy0 + (rng() - 0.5) * ch * 0.5;
  }
  const ax = new Float64Array(n), ay = new Float64Array(n);
  let anchored = false;

  const spread = () => {
    const order = Array.from({ length: n }, (_, k) => k);
    const regionCap = (c0: number, c1: number, r0: number, r1: number) => {
      let s = 0;
      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) s += binCap[r * cols + c];
      return s;
    };
    const rec = (cells: number[], c0: number, c1: number, r0: number, r1: number) => {
      if (!cells.length) return;
      if (c1 - c0 === 1 && r1 - r0 === 1) {
        cells.sort((a, b) => px[a] - px[b] || a - b);
        const x1 = fp.core.x1 + c0 * binW, x2 = Math.min(fp.core.x2, x1 + binW);
        const sum = cells.reduce((a, k) => a + widths[k], 0);
        const slack = Math.max(0, x2 - x1 - sum) / (cells.length + 1);
        let x = x1 + slack;
        for (const k of cells) {
          ax[k] = x + widths[k] / 2;
          ay[k] = fp.core.y1 + (r0 + 0.5) * rowH;
          x += widths[k] + slack;
        }
        return;
      }
      const vertical = r1 - r0 === 1 || (c1 - c0 > 1 && (c1 - c0) * binW >= (r1 - r0) * rowH);
      let capA: number, capB: number, mid: number;
      if (vertical) {
        mid = (c0 + c1) >> 1;
        capA = regionCap(c0, mid, r0, r1);
        capB = regionCap(mid, c1, r0, r1);
        cells.sort((a, b) => px[a] - px[b] || py[a] - py[b] || a - b);
      } else {
        mid = (r0 + r1) >> 1;
        capA = regionCap(c0, c1, r0, mid);
        capB = regionCap(c0, c1, mid, r1);
        cells.sort((a, b) => py[a] - py[b] || px[a] - px[b] || a - b);
      }
      const sum = cells.reduce((a, k) => a + widths[k], 0);
      const target = capA + capB > 0 ? (sum * capA) / (capA + capB) : sum / 2;
      let best = 0, bestCost = Infinity, acc = 0;
      for (let k = 0; k <= cells.length; k++) {
        const over = Math.max(0, acc - capA) + Math.max(0, sum - acc - capB);
        const cost = over * 1e6 + Math.abs(acc - target);
        if (cost < bestCost) {
          bestCost = cost;
          best = k;
        }
        if (k < cells.length) acc += widths[cells[k]];
      }
      const A = cells.slice(0, best), B = cells.slice(best);
      if (vertical) {
        rec(A, c0, mid, r0, r1);
        rec(B, mid, c1, r0, r1);
      } else {
        rec(A, c0, c1, r0, mid);
        rec(B, c0, c1, mid, r1);
      }
    };
    rec(order, 0, cols, 0, nRows);
    anchored = true;
  };

  const rounds = opts.rounds ?? 6, sweeps = opts.sweeps ?? 12;
  const sx = new Float64Array(gpNets.length), sy = new Float64Array(gpNets.length);
  for (let round = 0; round < rounds; round++) {
    const aw = anchored ? 0.02 * 3 ** round : 0;
    for (let s = 0; s < sweeps; s++) {
      for (let e = 0; e < gpNets.length; e++) {
        let x = gpNets[e].fx, y = gpNets[e].fy;
        for (const c of gpNets[e].cells) {
          x += px[c];
          y += py[c];
        }
        sx[e] = x;
        sy[e] = y;
      }
      const nx = new Float64Array(n), ny = new Float64Array(n);
      for (let c = 0; c < n; c++) {
        let wx = 0, wy = 0, w = 0;
        for (const e of cellNets[c]) {
          const deg = gpNets[e].cells.length + gpNets[e].nf;
          wx += (sx[e] - px[c]) / (deg - 1);
          wy += (sy[e] - py[c]) / (deg - 1);
          w += 1;
        }
        if (anchored) {
          const a = aw * Math.max(1, w);
          wx += a * ax[c];
          wy += a * ay[c];
          w += a;
        }
        nx[c] = w > 0 ? wx / w : px[c];
        ny[c] = w > 0 ? wy / w : py[c];
      }
      px.set(nx);
      py.set(ny);
    }
    spread();
    if (round === rounds - 1) break;
  }
  if (!anchored) spread();

  // ---- legalisation (Abacus, every segment under the cap) ----
  const byRow: Seg[][] = fp.rows.map(() => []);
  for (const s of segs) byRow[s.row].push(s);
  const rowOk = (m: StdCellMaster, r: PnrRow) => allowedOrientations(m).includes(r.orientation);
  const order = Array.from({ length: n }, (_, k) => k).sort((a, b) => ax[a] - widths[a] / 2 - (ax[b] - widths[b] / 2) || a - b);
  let overflow: string[] = [];
  // The nearest segment with room for cell k, under the bin cap if any has room (null when none).
  // `trial` prices a segment by the Abacus trial (cells come in x order); otherwise by the cell's
  // target clamped into the segment.
  const nearestSeg = (k: number, trial: boolean): Seg | null => {
    const m = master(ctx, movable[k].inst.cell);
    const w = widths[k];
    const xt = ax[k] - w / 2, yt = ay[k] - rowH / 2;
    const rowsByDist = fp.rows.filter((r) => rowOk(m, r)).sort((a, b) => Math.abs(a.y - yt) - Math.abs(b.y - yt) || a.index - b.index);
    let best: Seg | null = null, bestCost = Infinity;
    for (let relax = 0; relax < 2 && !best; relax++)
    for (const r of rowsByDist) {
      const dy = Math.abs(r.y - yt);
      if (dy >= bestCost) break;
      for (const s of byRow[r.index]) {
        if (s.used + w > s.x2 - s.x1 || (relax === 0 && binUsed[s.bin] + w > binCap[s.bin])) continue;
        const lower = Math.max(0, s.x1 - xt - w, xt - s.x2);
        if (dy + lower >= bestCost) continue;
        const x = trial ? trialX(s, xt, w, siteW) : Math.min(Math.max(xt, s.x1), s.x2 - w);
        const cost = Math.abs(x - xt) + dy;
        if (cost < bestCost) {
          bestCost = cost;
          best = s;
        }
      }
    }
    return best;
  };
  const take = (s: Seg, k: number) => {
    if (binUsed[s.bin] + widths[k] > binCap[s.bin]) overflow.push(movable[k].inst.name);
    binUsed[s.bin] += widths[k];
  };
  const reset = () => {
    for (const s of segs) {
      s.used = 0;
      s.cells = [];
      s.clusters = [];
    }
    binUsed.fill(0);
    overflow = [];
  };
  // Abacus in x order. Taps cut rows into short segments, and small cells taken early can leave
  // no segment a wide cell (a flip-flop) fits in: then every cell is given a segment widest first
  // and each segment is legalised in x order.
  let stuck = -1;
  for (const k of order) {
    const best = nearestSeg(k, true);
    if (!best) {
      stuck = k;
      break;
    }
    take(best, k);
    commitCell(best, k, ax[k] - widths[k] / 2, widths[k], siteW);
  }
  if (stuck >= 0) {
    reset();
    const segOf: (Seg | null)[] = new Array(n).fill(null);
    const rank = new Array<number>(n);
    order.forEach((k, i) => (rank[k] = i));
    const wideFirst = [...order].sort((a, b) => widths[b] - widths[a] || rank[a] - rank[b]);
    for (const k of wideFirst) {
      const best = nearestSeg(k, false);
      if (!best) {
        const m = master(ctx, movable[k].inst.cell);
        throw new Error(`No row has room for ${movable[k].inst.name} (${m.name}, ${widths[k] / siteW} sites). Enlarge the outline or lower the utilization.`);
      }
      take(best, k);
      best.used += widths[k];
      segOf[k] = best;
    }
    for (const s of segs) s.used = 0;
    for (const k of order) commitCell(segOf[k]!, k, ax[k] - widths[k] / 2, widths[k], siteW);
  }
  for (const s of segs) {
    let i = 0;
    for (const c of s.clusters) {
      let x = c.x;
      for (let j = 0; j < c.n; j++, i++) {
        const cell = s.cells[i];
        const inst = movable[cell.idx].inst;
        const row = fp.rows[s.row];
        inst.x = x;
        inst.y = row.y;
        inst.row = row.index;
        inst.orientation = row.orientation;
        inst.placed = true;
        x += cell.w;
      }
    }
  }
  out.bins = { width: binW, maxDensity: cap };
  if (overflow.length)
    out.warnings.push(`${overflow.length} cell${overflow.length > 1 ? "s" : ""} (${overflow.slice(0, 4).join(", ")}) did not fit under the bin density ${cap} where they belong and went over it. Enlarge the outline or lower the utilization.`);
  const pa = assignPinAccess(out, ctx);
  const dens = measureBinDensity(pa.design, context);
  return {
    design: pa.design,
    hpwlUm: totalHpwlUm(pa.design, context),
    maxBinDensity: dens.reduce((a, b) => Math.max(a, b.density), 0),
    spacers: pa.spacers,
    flips: pa.flips,
    pinAccessOk: pa.ok,
    problems: pa.problems,
  };
}

/** The density of every bin (one row high, the placer's bin width): placed logic over the free row length. */
export function measureBinDensity(design: PnrDesign, context: PnrContext): BinDensity[] {
  const ctx = prep(context);
  const fp = design.floorplan;
  const binW = design.bins?.width ?? binWidthOf(design, ctx, 0.75);
  const cols = Math.ceil((fp.core.x2 - fp.core.x1) / binW);
  const out: BinDensity[] = [];
  for (const row of fp.rows) {
    const inRow = design.instances.filter((i) => i.placed && i.row === row.index);
    for (let c = 0; c < cols; c++) {
      const x1 = fp.core.x1 + c * binW, x2 = Math.min(fp.core.x2, x1 + binW);
      let fixed = 0, logic = 0;
      for (const i of inRow) {
        const w = master(ctx, i.cell).width;
        const ov = Math.max(0, Math.min(x2, i.x + w) - Math.max(x1, i.x));
        if (!ov) continue;
        if (i.fixed) fixed += ov;
        else if (!isPhysical(i)) logic += ov;
      }
      const free = x2 - x1 - fixed;
      out.push({ row: row.index, col: c, x1, x2, density: free > 0 ? r6(logic / free) : logic > 0 ? Infinity : 0 });
    }
  }
  return out;
}

/** Overlaps, cells off the rows or the site grid, wrong orientations: an empty list for a legal placement. */
export function checkPlacementLegal(design: PnrDesign, context: PnrContext): string[] {
  const ctx = prep(context);
  const fp = design.floorplan;
  const problems: string[] = [];
  for (const row of fp.rows) {
    const inRow = design.instances
      .filter((i) => i.placed && i.row === row.index)
      .map((i) => ({ i, w: master(ctx, i.cell).width }))
      .sort((a, b) => a.i.x - b.i.x || cmp(a.i.name, b.i.name));
    let end = fp.core.x1;
    let prev = "";
    for (const { i, w } of inRow) {
      if (i.y !== row.y) problems.push(`${i.name} is at y ${i.y}, not on row ${row.name} (y ${row.y}).`);
      if ((i.x - row.x) % ctx.siteW !== 0) problems.push(`${i.name} is at x ${i.x}, off the site grid of ${row.name}.`);
      if (i.x < fp.core.x1 || i.x + w > fp.core.x2) problems.push(`${i.name} sticks out of the core.`);
      if (i.x < end) problems.push(`${i.name} overlaps ${prev}.`);
      const allowed = row.orientation === "N" ? ["N", "FN"] : ["FS", "S"];
      if (!allowed.includes(i.orientation)) problems.push(`${i.name} is placed ${i.orientation} in a ${row.orientation} row.`);
      end = Math.max(end, i.x + w);
      prev = i.name;
    }
  }
  for (const i of design.instances) if (!i.placed) problems.push(`${i.name} is not placed.`);
  return problems;
}

// =====================================================================================
// Fillers and decaps
// =====================================================================================

/** Takes out every filler and decap (pin-access spacers stay), so ECO steps find the room again. */
export function removeFillersAndDecaps(design: PnrDesign): PnrDesign {
  const out = cloneDesign(design);
  out.instances = out.instances.filter((i) => i.source !== "fill" && i.source !== "decap");
  return out;
}

/**
 * Closes every gap of every row: decap cells (widest first) where the rest of the gap can still be
 * filled exactly, then filler cells (fewest cells). The last step of placement; removable with
 * `removeFillersAndDecaps` and put back after an ECO.
 */
export function insertFillersAndDecaps(design: PnrDesign, context: PnrContext, opts: { decaps?: boolean } = {}): PnrDesign {
  const ctx = prep(context);
  const out = removeFillersAndDecaps(design);
  const fp = out.floorplan;
  const fills = ctx.cfg.fillCells.map((c) => ctx.masters.get(c)).filter((m): m is StdCellMaster => !!m).sort((a, b) => b.sites - a.sites || cmp(a.name, b.name));
  const decaps = opts.decaps === false ? [] : ctx.cfg.decapCells.map((c) => ctx.masters.get(c)).filter((m): m is StdCellMaster => !!m).sort((a, b) => b.sites - a.sites || cmp(a.name, b.name));
  if (!fills.length) throw new Error("The package lists no fill cell its library has. Add the fill cells to layout.stdCells.fillCells.");
  const occ = occupancy(out, ctx);
  const maxGap = fp.rows.length ? fp.rows[0].sites : 0;
  // fewest fill cells per gap width (in sites); -1 where no combination fits exactly
  const best = new Int32Array(maxGap + 1).fill(-1);
  const pick = new Int32Array(maxGap + 1).fill(-1);
  best[0] = 0;
  for (let n = 1; n <= maxGap; n++)
    fills.forEach((f, k) => {
      if (f.sites <= n && best[n - f.sites] >= 0 && (best[n] < 0 || best[n - f.sites] + 1 < best[n])) {
        best[n] = best[n - f.sites] + 1;
        pick[n] = k;
      }
    });
  const names = new Set(out.instances.map((i) => i.name));
  const add = (m: StdCellMaster, row: PnrRow, x: number, source: "fill" | "decap") => {
    let name = `${source === "fill" ? "FILLER" : "DECAP"}_${row.index}_${(x - row.x) / ctx.siteW}`;
    for (let k = 1; names.has(name); k++) name = `${source === "fill" ? "FILLER" : "DECAP"}_${row.index}_${(x - row.x) / ctx.siteW}_${k}`;
    names.add(name);
    const o: RowOrientation = allowedOrientations(m).includes(row.orientation) ? row.orientation : "N";
    out.instances.push({ name, cell: m.name, role: m.role, source, x, y: row.y, orientation: o, row: row.index, placed: true, fixed: false });
  };
  for (const row of fp.rows) {
    let start = fp.core.x1;
    const list = occ[row.index];
    for (let k = 0; k <= list.length; k++) {
      const end = k < list.length ? list[k][0] : fp.core.x2;
      if (end > start) {
        let n = Math.round((end - start) / ctx.siteW);
        let x = start;
        for (const d of decaps)
          while (d.sites <= n && best[n - d.sites] >= 0) {
            add(d, row, x, "decap");
            x += d.width;
            n -= d.sites;
          }
        if (best[n] < 0) throw new Error(`A gap of ${n} sites in ${row.name} at x ${x / 1000} µm cannot be filled exactly with ${fills.map((f) => f.name).join(", ")}. Add a one-site fill cell to layout.stdCells.fillCells.`);
        while (n > 0) {
          const f = fills[pick[n]];
          add(f, row, x, "fill");
          x += f.width;
          n -= f.sites;
        }
      }
      if (k < list.length) start = Math.max(start, list[k][1]);
    }
  }
  return out;
}

