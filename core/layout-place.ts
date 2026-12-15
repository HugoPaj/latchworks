// Placement for Generate: the order and orientation of the units in a row (or in the two rows of
// the PMOS-over-NMOS floorplan) that keeps the routing channel low and its wires short. The
// channel router gives each multi-column net one metal-3 track and packs the tracks left edge
// first, so the channel takes as many tracks as the most nets that overlap at one x; the
// placement decides those spans. Deterministic (no randomness): a connectivity-driven start,
// then moves, swaps and mirrors kept while the estimate improves. Pure.

import type { DrcRules } from "./layout-types.ts";
import { bboxOf, ceil5 } from "./layout-spatial.ts";
import type { Unit } from "./layout-pcell.ts";

export interface PlaceOptions {
  /** The PMOS-over-NMOS floorplan: PMOS-only units go in a row of their own above the channel. */
  twoRows: boolean;
  /** Units the placer must not mirror (an orientation the designer set). */
  fixedOrientation: (u: Unit) => boolean;
  /** The channel's track pitch and the gap two tracks' ends need on one line (nm). */
  pitch: number;
  endGap: number;
  /** Nets with a pin on the cell's W or E edge: their track runs to that edge. */
  edges?: Record<string, string>;
  /** The well gap two neighbouring units need (`wellGapBetween`); `merged` when their wells join into one. */
  wellGap: (a: Unit, b: Unit | undefined, merged?: boolean) => number;
  /** Whether a unit's well must stay its own (not merged with a neighbour's in the PMOS row). */
  ownWell: (u: Unit) => boolean;
  /** Above this many movable groups the order is left as it is (default 400). */
  maxGroups?: number;
}

export interface PlaceResult {
  units: Unit[];
  /** The estimate for the order given and the one chosen. */
  before: PlaceScore;
  after: PlaceScore;
  /** The order was left alone (too many groups). */
  skipped?: boolean;
}

export interface PlaceScore {
  tracks: number;
  /** Total length of the channel tracks (nm). */
  wire: number;
  /** Width of the widest row (nm). */
  width: number;
  cost: number;
}

/** What the estimate needs of one unit in one orientation. */
interface Shape {
  unit: Unit;
  x1: number;
  w: number;
  height: number;
  /** Column centres relative to the unit's left edge, with their nets. */
  cols: { net: string; x: number }[];
  well?: string;
  hasWell: boolean;
  own: boolean;
  pmosOnly: boolean;
}

interface Group {
  /** Each orientation of the group: [as drawn, mirrored] (one when it may not be mirrored). */
  forms: Shape[][];
  nets: Set<string>;
}

const onlyPmos = (u: Unit) => !u.ref && u.devices.length > 0 && u.devices.every((d) => d.kind === "pmos");

/**
 * Orders (and mirrors) the units to shorten the channel. Units that belong together stay
 * together in their order: the copies of one device (its multiplier), one matched group's units
 * and the dummies beside them.
 */
export function optimizePlacement(rules: DrcRules, units: Unit[], opts: PlaceOptions, mirror: (u: Unit) => Unit): PlaceResult {
  const lam = rules.lambda;
  const shapeOf = (u: Unit): Shape => {
    const bb = u.extent ?? bboxOf(u.shapes.length ? u.shapes : [{ x1: 0, y1: 0, x2: 0, y2: 0 }]);
    const sb = u.shapes.length ? bboxOf(u.shapes) : bb;
    const wells = u.shapes.filter((s) => s.layer === "NWELL");
    return {
      unit: u,
      x1: bb.x1,
      w: bb.x2 - bb.x1,
      height: Math.max(0, u.yMax - sb.y1),
      cols: u.columns.map((c) => ({ net: c.net, x: (c.x1 + c.x2) / 2 - bb.x1 })),
      ...(wells[0]?.net ? { well: wells[0].net } : {}),
      hasWell: wells.length > 0,
      own: opts.ownWell(u),
      pmosOnly: onlyPmos(u),
    };
  };

  // Groups: consecutive units that share a device or a modgen, with dummies (no device) joined to their neighbour.
  const keysOf = (u: Unit) => new Set([...u.devices.map((d) => `d:${d.id}`), ...u.devices.filter((d) => d.modgen).map((d) => `g:${d.modgen}`), ...(u.ref ? [`r:${u.ref.id}`] : [])]);
  const runs: Unit[][] = [];
  let lastKeys = new Set<string>();
  for (const u of units) {
    const keys = keysOf(u);
    const dummy = !keys.size;
    const joins = runs.length && (dummy || [...keys].some((k) => lastKeys.has(k)) || (runs[runs.length - 1].every((x) => !keysOf(x).size)));
    if (joins) runs[runs.length - 1].push(u);
    else runs.push([u]);
    if (!dummy) lastKeys = keys;
  }
  const maxGroups = opts.maxGroups ?? 400;
  const score0 = () => evaluate(runs.map((r) => r.map(shapeOf)));
  if (runs.length < 2 || runs.length > maxGroups) {
    const s = score0();
    return { units, before: s, after: s, skipped: runs.length > maxGroups };
  }
  const groups: Group[] = runs.map((r) => {
    const asIs = r.map(shapeOf);
    // One device alone: a pair's or modgen's finger pattern is what the designer asked for, as drawn.
    const canMirror = r.length === 1 && r[0].devices.length === 1 && !r[0].devices[0].modgen && !r[0].ref && !r[0].library && !opts.fixedOrientation(r[0]);
    return { forms: canMirror ? [asIs, [shapeOf(mirror(r[0]))]] : [asIs], nets: new Set(r.flatMap((u) => u.columns.map((c) => c.net))) };
  });

  // The estimate: place the rows as `placeRow` / `placeTwoRows` would, then pack the tracks.
  function gapAfter(a: Shape, b: Shape | undefined, upper: boolean): number {
    if (!b) return 0;
    const merged = upper && a.hasWell && b.hasWell && !a.own && !b.own && a.well === b.well;
    return Math.max(10 * lam, ceil5(opts.wellGap(a.unit, b.unit, merged)));
  }
  function evaluate(seq: Shape[][]): PlaceScore {
    const rows: Shape[][] = opts.twoRows ? [[], []] : [[]];
    for (const g of seq) for (const s of g) rows[opts.twoRows && s.pmosOnly ? 1 : 0].push(s);
    const lo = new Map<string, number>(), hi = new Map<string, number>(), n = new Map<string, number>();
    let width = 0, height = 0;
    rows.forEach((row, ri) => {
      let cursor = 0, h = 0;
      row.forEach((s, i) => {
        for (const c of s.cols) {
          const x = cursor + c.x;
          lo.set(c.net, Math.min(lo.get(c.net) ?? Infinity, x));
          hi.set(c.net, Math.max(hi.get(c.net) ?? -Infinity, x));
          n.set(c.net, (n.get(c.net) ?? 0) + 1);
        }
        h = Math.max(h, s.height);
        cursor += s.w + gapAfter(s, row[i + 1], ri === 1);
      });
      width = Math.max(width, cursor);
      height += h;
    });
    const spans: [number, number][] = [];
    let wire = 0;
    for (const [net, k] of n) {
      const e = opts.edges?.[net];
      if (k < 2 && e !== "E" && e !== "W") continue;
      const a = e === "W" ? 0 : lo.get(net)!, b = e === "E" ? width : hi.get(net)!;
      spans.push([a, b]);
      wire += b - a;
    }
    spans.sort((p, q) => p[0] - q[0]);
    const ends: number[] = [];
    for (const [a, b] of spans) {
      const t = ends.findIndex((end) => end + opts.endGap <= a);
      if (t < 0) ends.push(b);
      else ends[t] = b;
    }
    const tracks = ends.length;
    // Area of the cell (rows and channel) plus the channel's metal, weighted so a shorter wire
    // wins between two placements of the same size.
    const cost = width * (height + tracks * opts.pitch) + 2 * opts.pitch * wire;
    return { tracks, wire, width, cost };
  }

  type State = { order: number[]; form: number[] };
  const seqOf = (s: State) => s.order.map((g) => groups[g].forms[s.form[g]]);
  const costOf = (s: State) => evaluate(seqOf(s)).cost;

  const given: State = { order: groups.map((_, i) => i), form: groups.map(() => 0) };
  const before = evaluate(seqOf(given));

  // A connectivity-driven start: begin with the group most connected to the rest, then keep
  // appending the one sharing most nets with what is placed (ties: the given order).
  const shared = (a: Set<string>, b: Map<string, number>) => {
    let k = 0;
    for (const x of a) k += b.get(x) ?? 0;
    return k;
  };
  const netCount = new Map<string, number>();
  for (const g of groups) for (const x of g.nets) netCount.set(x, (netCount.get(x) ?? 0) + 1);
  // Nets on nearly every group (supplies, bodies) say nothing about who goes next to whom.
  const common = new Set([...netCount].filter(([, k]) => k > Math.max(2, groups.length * 0.6)).map(([x]) => x));
  const greedy: number[] = [];
  const placedNets = new Map<string, number>();
  const left = new Set(groups.map((_, i) => i));
  const degree = (i: number) => [...groups[i].nets].filter((x) => !common.has(x)).reduce((a, x) => a + (netCount.get(x) ?? 1) - 1, 0);
  let first = 0;
  for (const i of left) if (degree(i) > degree(first)) first = i;
  while (left.size) {
    let best = -1, bestK = -1;
    if (!greedy.length) best = first;
    else for (const i of left) {
      const k = shared(new Set([...groups[i].nets].filter((x) => !common.has(x))), placedNets);
      if (k > bestK) [best, bestK] = [i, k];
    }
    greedy.push(best);
    left.delete(best);
    for (const x of groups[best].nets) if (!common.has(x)) placedNets.set(x, (placedNets.get(x) ?? 0) + 1);
  }
  const starts: State[] = [given, { order: greedy, form: groups.map(() => 0) }];

  const n = groups.length;
  const window = n <= 40 ? n : 8;
  const budget = 60_000;
  let evals = 0;
  function improve(start: State): { s: State; c: number } {
    let s = { order: [...start.order], form: [...start.form] };
    let c = costOf(s);
    for (let pass = 0; pass < 30 && evals < budget; pass++) {
      let better = false;
      const tryState = (t: State) => {
        evals++;
        const tc = costOf(t);
        if (tc < c - 1e-6) {
          s = t;
          c = tc;
          better = true;
          return true;
        }
        return false;
      };
      for (let i = 0; i < n && evals < budget; i++) {
        const g = s.order[i];
        if (groups[g].forms.length > 1) {
          const form = [...s.form];
          form[g] = 1 - form[g];
          tryState({ order: s.order, form });
        }
        for (let j = Math.max(0, i - window); j < Math.min(n, i + window + 1); j++) {
          if (j === i) continue;
          // Move i to j.
          const moved = [...s.order];
          const [x] = moved.splice(i, 1);
          moved.splice(j, 0, x);
          if (tryState({ order: moved, form: s.form })) break;
          if (j > i) {
            const swapped = [...s.order];
            [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
            if (tryState({ order: swapped, form: s.form })) break;
          }
        }
      }
      if (!better) break;
    }
    return { s, c };
  }
  let best = improve(starts[0]);
  for (const st of starts.slice(1)) {
    const r = improve(st);
    if (r.c < best.c) best = r;
  }
  const chosen = best.s.order.flatMap((g) => groups[g].forms[best.s.form[g]].map((x) => x.unit));
  return { units: chosen, before, after: evaluate(seqOf(best.s)) };
}
