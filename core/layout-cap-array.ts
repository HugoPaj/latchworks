// A matched array of MIM capacitors in two dimensions (a binary-weighted DAC, a ratioed pair):
// every unit capacitor alike, placed on a grid in a weighted common-centroid order so each
// capacitor's units are centred on the array's middle, and drawn as one unit per grid column for
// the row placer in layout-generate.ts. In a column the units stand one above the other; each
// unit's bottom plate goes down to metal 2 on a riser track of its own (the lowest unit's furthest
// out, so a riser never passes another unit's way down), and the top plates join on their own
// layer along a spine beside the column, which goes down once. The channel router joins the
// columns as it joins any other unit. Pure; names no PDK.

import type { PdkDevice, PdkDeviceLayout } from "./pdk.ts";
import { cutCountProblem, pinOfRole, spacingBetween, type DrcRules, type LayerName, type LayoutDevice, type LayoutRect } from "./layout-types.ts";
import { bboxOf, ceilGrid, snapGrid } from "./layout-spatial.ts";
import { Builder, type Unit } from "./layout-pcell.ts";
import { pushViaStack } from "./layout-via-stack.ts";

export interface CapArrayGrid {
  rows: number;
  cols: number;
  /** cells[col][row]: the index of the capacitor the unit belongs to, or -1 for an empty place. */
  cells: number[][];
}

/**
 * The rows and columns of an array of `total` units: as square as it divides, at most `maxRows`
 * tall (a taller column needs more riser tracks beside it).
 */
export function capArrayShape(total: number, maxRows = 8): { rows: number; cols: number } {
  const root = Math.sqrt(total);
  let best = { rows: Math.min(maxRows, Math.max(1, Math.round(root))), cols: 0, waste: Infinity, skew: Infinity };
  for (let rows = 1; rows <= Math.min(maxRows, total); rows++) {
    const cols = Math.ceil(total / rows);
    const waste = rows * cols - total;
    const skew = Math.abs(Math.log(cols / rows));
    // An exact fill first, then the squarer one.
    if (waste < best.waste || (waste === best.waste && skew < best.skew)) best = { rows, cols, waste, skew };
  }
  return { rows: best.rows, cols: Math.ceil(total / best.rows) };
}

/**
 * Weighted common centroid on a grid: places are taken in point-symmetric pairs from the middle
 * out, and each pair goes to the capacitor furthest behind its share, so every capacitor's units
 * spread over the whole array with their centroid on its middle. A capacitor with an odd count
 * puts its odd unit in the middle place (when the grid has one) or beside another capacitor's odd
 * unit in a symmetric pair, which leaves both centroids off the middle by half a pair's spread.
 */
export function capArrayOrder(counts: number[], rows: number, cols: number): CapArrayGrid {
  if (counts.some((c) => c < 1 || !Number.isInteger(c))) throw new Error("Every capacitor of a matched array needs at least one unit.");
  const total = counts.reduce((a, b) => a + b, 0);
  if (total > rows * cols) throw new Error(`${total} units do not fit ${rows} × ${cols} places.`);
  const cells = Array.from({ length: cols }, () => Array<number>(rows).fill(-1));
  const cx = (cols - 1) / 2, cy = (rows - 1) / 2;
  const pairs: [number, number][][] = [];
  const seen = new Set<string>();
  for (let c = 0; c < cols; c++)
    for (let r = 0; r < rows; r++) {
      const k = `${c},${r}`;
      if (seen.has(k)) continue;
      const m: [number, number] = [cols - 1 - c, rows - 1 - r];
      seen.add(k);
      seen.add(`${m[0]},${m[1]}`);
      pairs.push(m[0] === c && m[1] === r ? [[c, r]] : [[c, r], m]);
    }
  // From the middle out; ties by angle, so the order is the same on every run.
  const dist = (p: [number, number][]) => Math.hypot(p[0][0] - cx, p[0][1] - cy);
  const ang = (p: [number, number][]) => Math.atan2(p[0][1] - cy, p[0][0] - cx);
  pairs.sort((a, b) => dist(a) - dist(b) || ang(a) - ang(b));
  const left = [...counts];
  const put = (at: [number, number], i: number) => {
    cells[at[0]][at[1]] = i;
    left[i]--;
  };
  // The odd units first: the middle place, then symmetric pairs of two capacitors' odd units.
  const odd = counts.flatMap((c, i) => (c % 2 ? [i] : []));
  let next = 0;
  if (odd.length && pairs[0]?.length === 1) put(pairs[next++][0], odd.shift()!);
  while (odd.length) {
    const p = pairs[next++];
    put(p[0], odd.shift()!);
    if (odd.length) put(p[1], odd.shift()!);
  }
  for (; next < pairs.length; next++) {
    const p = pairs[next];
    if (p.length === 1) continue;
    let pick = -1;
    for (let i = 0; i < counts.length; i++) if (left[i] >= 2 && (pick < 0 || left[i] / counts[i] > left[pick] / counts[pick])) pick = i;
    if (pick < 0) break;
    put(p[0], pick);
    put(p[1], pick);
  }
  return { rows, cols, cells };
}

/** The centroid of each capacitor's units on the grid, relative to the array's middle, in places. */
export function capArrayCentroids(g: CapArrayGrid, n: number): { x: number; y: number }[] {
  const sum = Array.from({ length: n }, () => ({ x: 0, y: 0, k: 0 }));
  for (let c = 0; c < g.cols; c++)
    for (let r = 0; r < g.rows; r++) {
      const i = g.cells[c][r];
      if (i >= 0) (sum[i].x += c - (g.cols - 1) / 2), (sum[i].y += r - (g.rows - 1) / 2), sum[i].k++;
    }
  return sum.map((s) => ({ x: s.k ? s.x / s.k : 0, y: s.k ? s.y / s.k : 0 }));
}

/** One capacitor of the array: its instance, nets, multiplier and units. */
export interface CapArrayMember {
  id: string;
  nets: Record<string, string>;
  m: number;
  units: number;
}

/** Why these capacitors cannot be one 2D MIM array, or null when they can. */
export function capArrayProblem(devices: LayoutDevice[], mim: boolean, plusPin: string): string | null {
  if (!mim) return "a 2D capacitor array is drawn for MIM capacitors only";
  const a = devices[0];
  for (const d of devices.slice(1)) {
    if (d.device !== a.device) return `${a.id} is ${a.device} and ${d.id} is ${d.device}: an array holds one device type`;
    if (Math.abs(d.w - a.w) > 1e-9 || Math.abs(d.l - a.l) > 1e-9) return `${a.id} and ${d.id} have different unit sizes (${a.w} × ${a.l} and ${d.w} × ${d.l} µm): an array's units are alike, so set the same w and l and give each its multiplier`;
  }
  const tops = [...new Set(devices.map((d) => d.nets[plusPin]))];
  if (tops.length > 1) return `the top plates are on ${tops.join(", ")}: a 2D array joins every top plate, so they must share one net (as in a DAC)`;
  return null;
}

/**
 * The columns of a MIM capacitor array as units for the row placer, left to right. `members`
 * are the capacitors, `grid` where each unit stands. Every capacitor's top plate (its plus pin)
 * must be on one net, as in a DAC or a ratioed pair; otherwise use the 1D pattern.
 */
export function mimArrayUnits(rules: DrcRules, dev: PdkDevice, rec: NonNullable<PdkDeviceLayout["mim"]>, wNm: number, lNm: number, members: CapArrayMember[], grid: CapArrayGrid, group: string): Unit[] {
  const lam = rules.lambda;
  const gridNm = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!;
  const top = members[0].nets[plus];
  const B = rec.bottom as LayerName, T = rec.top as LayerName, V = rec.via as LayerName;
  const side = ceilGrid(Math.max(rec.minSide ?? 0, rules.minWidth.MIM ?? 0), gridNm);
  const W = ceilGrid(Math.max(wNm, side), gridNm), H = ceilGrid(Math.max(lNm, side), gridNm);
  const be = ceilGrid(rec.bottomEnclosure, gridNm);
  const ve0 = ceilGrid(Math.max(rec.viaEnclosure, rec.bottomEnclosure), gridNm);
  // A via stack's pads, measured once: half the lower pads' width, the bottom plate's pad, the widest.
  const probe: LayoutRect[] = [];
  pushViaStack(probe, 0, 0, T, "MET2", "", rules, gridNm);
  const bh = Math.max(0, ...probe.filter((s) => s.layer !== T).map((s) => s.x2));
  const reach = Math.max(0, ...probe.filter((s) => s.layer === B).map((s) => s.x2));
  const half = Math.max(0, ...probe.map((s) => s.x2));
  const padLayers = [...new Set(probe.map((s) => s.layer))];
  // Riser tracks: a stack's widest pad plus the widest spacing of the layers it has pads on.
  const trackPitch = ceilGrid(2 * Math.max(bh, 2 * lam) + Math.max(...padLayers.map((l) => rules.minSpacing[l] ?? 0)), gridNm);
  const bx = -ceilGrid(be + ve0 + bh, gridNm);
  // Cuts on the top plate, `viaEnclosure` inside its edge.
  const cut = rules.cutSize?.[V] ?? rules.minWidth[V] ?? 2 * lam;
  const vpitch = ceilGrid(rec.viaPitch ?? cut + (rules.minSpacing[V] ?? 2 * lam), gridNm);
  const ve = ceilGrid(rec.viaEnclosure, gridNm);
  const fit = (span: number) => {
    const n = Math.max(1, Math.floor((span - 2 * ve - cut) / vpitch) + 1);
    const start = snapGrid((span - (n - 1) * vpitch - cut) / 2, gridNm);
    return Array.from({ length: n }, (_, i) => start + i * vpitch);
  };
  // A plate of millions of cuts (a value kept with allowErrors) is refused before one is laid.
  const cutsAlong = (span: number) => Math.max(1, Math.floor((span - 2 * ve - cut) / vpitch) + 1);
  const many = cutCountProblem(cutsAlong(W), cutsAlong(H));
  if (many) throw new Error(many);
  const xs = fit(W), ys = fit(H);
  const te = new Builder(rules).enc(V, T, 0);
  const tplate = { x1: xs[0] - te, y1: ys[0] - te, x2: xs[xs.length - 1] + cut + te, y2: ys[ys.length - 1] + cut + te };
  const plate = { x1: bx - bh, y1: -be, x2: W + be, y2: H + be };
  // Rows far enough apart for the bottom plates (wide metal, and the device's own clearance: the
  // foundries keep a MIM body and its plate well clear of another capacitor's bottom plate), the
  // MIM bodies and the top plates.
  const plateGap = Math.max(spacingBetween(rules, B, plate, plate), ceilGrid(rec.clearance, gridNm));
  const rowPitch = ceilGrid(
    Math.max(plate.y2 - plate.y1 + plateGap, H + (rules.minSpacing.MIM ?? 0), tplate.y2 - tplate.y1 + spacingBetween(rules, T, tplate, tplate)),
    gridNm,
  );
  // The spine stands clear of the bottom plates (the stack's pad on their layer) and of the top
  // plates by their layer's spacing (wide metal), or the gap beside each strap is a notch.
  const sx = ceilGrid(Math.max(plate.x2 + ceilGrid(rec.clearance, gridNm) + reach, tplate.x2 + spacingBetween(rules, T, tplate, tplate) + half), gridNm);
  const tw = Math.max(tplate.y2 - tplate.y1 >= 2 * half ? 2 * half : tplate.y2 - tplate.y1, rules.minWidth[T] ?? 0);
  const sy = snapGrid(H / 2, gridNm);
  const byMember = new Map(members.map((m, i) => [i, m]));

  const out: Unit[] = [];
  for (let c = 0; c < grid.cols; c++) {
    const g = new Builder(rules);
    const devices: LayoutDevice[] = [];
    const rowsUsed = grid.cells[c].map((i, r) => ({ i, r })).filter((x) => x.i >= 0);
    if (!rowsUsed.length) continue;
    let spineLo = Infinity, spineHi = -Infinity;
    for (const { i, r } of rowsUsed) {
      const mem = byMember.get(i)!;
      const id = mem.id;
      const y0 = r * rowPitch;
      const net = mem.nets[minus];
      const shapes0 = g.shapes.length;
      g.r("MIM", 0, y0, W, y0 + H, undefined, "body", id);
      g.r(B, plate.x1, y0 + plate.y1, plate.x2, y0 + plate.y2, net, "plate", id);
      for (const x of xs) for (const y of ys) g.r(V, x, y0 + y, x + cut, y0 + y + cut, top, "via", id);
      g.r(T, tplate.x1, y0 + tplate.y1, tplate.x2, y0 + tplate.y2, top, "plate", id);
      // The top plate's strap out to the spine.
      g.r(T, tplate.x2 - tw, y0 + sy - snapGrid(tw / 2, gridNm), sx + half, y0 + sy - snapGrid(tw / 2, gridNm) + ceilGrid(tw, gridNm), top, "route", id);
      spineLo = Math.min(spineLo, y0 + sy - snapGrid(tw / 2, gridNm));
      spineHi = Math.max(spineHi, y0 + sy - snapGrid(tw / 2, gridNm) + ceilGrid(tw, gridNm));
      // The bottom plate's way down: a strap on the plate's layer out to this row's track (the
      // top row's is the plate's own tab), a via stack to metal 2, and its riser.
      const tx = bx - (grid.rows - 1 - r) * trackPitch;
      if (tx < bx) g.r(B, tx - bh, y0 + sy - bh, bx, y0 + sy + bh, net, "route", id);
      const added: LayoutRect[] = [];
      pushViaStack(added, tx, y0 + sy, B, "MET2", net, rules, gridNm);
      for (const s of added) g.shapes.push({ ...s, device: id });
      g.column(net, tx - 2 * lam, y0 + sy - 2 * lam, [{ device: id, pin: minus }]);
      devices.push({ id, kind: "capacitor", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: mem.m, nets: mem.nets, bbox: bboxOf(g.shapes.slice(shapes0)), modgen: group } as LayoutDevice);
    }
    // The spine joins the column's top plates on their layer and goes down once, at the top.
    const first = byMember.get(rowsUsed[rowsUsed.length - 1].i)!.id;
    g.r(T, sx - half, spineLo, sx + half, spineHi, top, "route", first);
    const ys0 = rowsUsed[rowsUsed.length - 1].r * rowPitch + sy;
    const added: LayoutRect[] = [];
    pushViaStack(added, sx, ys0, T, "MET2", top, rules, gridNm);
    for (const s of added) g.shapes.push({ ...s, device: first });
    g.column(top, sx - 2 * lam, ys0 - 2 * lam, rowsUsed.map(({ i }) => ({ device: byMember.get(i)!.id, pin: plus })));
    // The access edge keeps the device's clearance above the plates (see mimUnit).
    out.push(g.finish(devices, Math.max(4 * lam, ceilGrid(rec.clearance, gridNm))));
  }
  return out;
}
