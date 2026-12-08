// The detailed-routing kernel's work on a routed net's runs (`runDetailedRouteKernel` in
// `core/digital-router-kernel.ts`): a net's used nodes grouped into same-track runs, same-net gaps
// below the spacing filled, the antenna walls that force a hop on another metal, islands below
// the minimum area lengthened, runs ending just short of the net's own fixed metal extended to it,
// and via landings that would leave a notch against the net's own metal.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every order by node index.

import type { KernelGeometry, KernelState } from "./digital-router-kernel-grid.ts";

export interface KernelRuns {
  /** Runs of a net: its used nodes per track, sorted along, split where the next node is not joined by a wire. Marks its landings in `padMark` at the current stamp. */
  runsOf: (net: number) => number[][];
  /** Half the extent of a node along its track: a landing's (as `runsOf` marked) or the wire's. */
  extOf: (v: number) => number;
  /** Wires every node from `from` to `to` (same track, from before to). */
  addEdgeTo: (net: number, from: number, to: number) => void;
  sameTrack: (a: number, b: number) => boolean;
}

export function kernelRuns(s: KernelState, g: KernelGeometry): KernelRuns {
  const { inp, nx, ny, plane, rEdges, rVias, rNodes, edgeMark, padMark } = s;
  const { dir } = inp;
  const { layerOf, ixOf, iyOf, stepAlong } = g;
  const trackKey = (n: number) => {
    const l = layerOf(n), ix = ixOf(n), iy = iyOf(n);
    return dir[l] === 0 ? (l * ny + iy) * nx + ix : (l * nx + ix) * ny + iy;
  };
  const sameTrack = (a: number, b: number) => layerOf(a) === layerOf(b) && (dir[layerOf(a)] === 0 ? iyOf(a) === iyOf(b) : ixOf(a) === ixOf(b));
  const runsOf = (net: number): number[][] => {
    const stamp = ++s.stamp;
    const es = rEdges[net]!, vs = rVias[net]!, ns = rNodes[net]!;
    for (let i = 0; i < es.length; i++) edgeMark[es[i]] = stamp;
    for (let i = 0; i < vs.length; i++) {
      padMark[vs[i]] = stamp;
      padMark[vs[i] + plane] = stamp;
    }
    const sorted = Array.from(ns).sort((a, b) => trackKey(a) - trackKey(b));
    const runs: number[][] = [];
    let cur: number[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const v = sorted[i];
      if (cur.length) {
        const p = cur[cur.length - 1];
        const next = stepAlong(p, 1);
        if (!(sameTrack(p, v) && next === v && edgeMark[p] === stamp)) {
          runs.push(cur);
          cur = [];
        }
      }
      cur.push(v);
    }
    if (cur.length) runs.push(cur);
    return runs;
  };
  const extOf = (v: number) => (padMark[v] === s.stamp ? inp.padAlongHalf[layerOf(v)] : inp.wireHalf[layerOf(v)]);
  const addEdgeTo = (net: number, from: number, to: number) => {
    const es = Array.from(rEdges[net]!), ns = Array.from(rNodes[net]!);
    const have = new Set(ns), wired = new Set(es);
    // Both ends join the net: a run lengthened backwards starts at a node it did not hold yet.
    if (!have.has(from)) {
      have.add(from);
      ns.push(from);
    }
    for (let v = from; v !== to; ) {
      const w = stepAlong(v, 1);
      if (!wired.has(v)) {
        wired.add(v);
        es.push(v);
      }
      if (!have.has(w)) {
        have.add(w);
        ns.push(w);
      }
      v = w;
    }
    rEdges[net] = Int32Array.from(es).sort();
    rNodes[net] = Int32Array.from(ns).sort();
  };
  return { runsOf, extOf, addEdgeTo, sameTrack };
}

export interface KernelRepairs {
  /** Same-net gaps below the spacing on a track are filled; returns false if one cannot be. */
  mergeGaps: (net: number) => boolean;
  /** Antenna walls: (node, wall id) pairs to forbid, the middle of every same-layer run above the limit and the wall across the layer there. */
  antennaCuts: (net: number) => number[];
  /** Lengthens islands below the minimum area; returns false when one cannot be. */
  patchMinArea: (net: number) => boolean;
  /** Extends runs ending just short of the net's own fixed metal; a node to forbid when one cannot be, else -1. */
  reachOwn: (net: number) => number;
  /** A via landing of the net beside its own wire or landing on the next track (a notch): a node to forbid, or -1. */
  selfNotch: (net: number) => number;
}

export function kernelRepairs(s: KernelState, g: KernelGeometry, r: KernelRuns): KernelRepairs {
  const { inp, nx, ny, plane, rVias, rNodes, wpReach, ppReach, claimAll, forbidMark, groupMark, padMark, selfMark, selfPad, problemNode, patched, noCut } = s;
  const { xs, ys, dir, valid, blockWire, blockEdge } = inp;
  const { layerOf, posOf, stepAlong, stepAcross, forTrack, ownerOk } = g;
  const { runsOf, extOf, addEdgeTo, sameTrack } = r;

  const mergeGaps = (net: number): boolean => {
    let ok = true;
    for (let pass = 0; pass < 4; pass++) {
      const runs = runsOf(net);
      let changed = false;
      for (let i = 0; i + 1 < runs.length; i++) {
        const a = runs[i][runs[i].length - 1], b = runs[i + 1][0];
        if (!sameTrack(a, b)) continue;
        const l = layerOf(a);
        const gap = posOf(b) - posOf(a) - extOf(a) - extOf(b);
        if (gap >= inp.space[l]) continue;
        let free = true;
        for (let v = a; v !== b && free; ) {
          const w = stepAlong(v, 1);
          if (!ownerOk(blockEdge[v], net) || !ownerOk(blockWire[w], net) || !valid[w]) free = false;
          v = w;
        }
        if (!free) {
          ok = false;
          problemNode[net] = a;
          continue;
        }
        addEdgeTo(net, a, b);
        changed = true;
        break;
      }
      if (!changed) break;
    }
    return ok;
  };

  /** The wall across every track of layer l at `best`'s position, as (node, wall) pairs. */
  const antennaWall = (out: number[], l: number, best: number, wall: number) => {
    const netStamp = s.netStamp, stamp = s.stamp;
    // as wide as two landing pads and their spacing, so the hop's pads stay apart
    const reach = 2 * inp.padAlongHalf[l] + inp.space[l];
    const at = posOf(best);
    if (dir[l] === 0) {
      for (let ix = 0; ix < nx; ix++) {
        if (Math.abs(xs[ix] - at) > reach / 2) continue;
        for (let iy = 0; iy < ny; iy++) {
          const v = (l * ny + iy) * nx + ix;
          if (v !== best && groupMark[v] !== netStamp && padMark[v] !== stamp) out.push(v, wall);
        }
      }
    } else {
      for (let iy = 0; iy < ny; iy++) {
        if (Math.abs(ys[iy] - at) > reach / 2) continue;
        for (let ix = 0; ix < nx; ix++) {
          const v = (l * ny + iy) * nx + ix;
          if (v !== best && groupMark[v] !== netStamp && padMark[v] !== stamp) out.push(v, wall);
        }
      }
    }
  };

  const antennaCuts = (net: number): number[] => {
    const out: number[] = [];
    for (const r of runsOf(net)) {
      const l = layerOf(r[0]);
      const lim = inp.antennaMax[l];
      if (!(lim > 0)) continue;
      const len = posOf(r[r.length - 1]) - posOf(r[0]);
      if (len <= lim) continue;
      let best = -1;
      const mid = (posOf(r[0]) + posOf(r[r.length - 1])) / 2;
      for (const v of r) {
        if (groupMark[v] === s.netStamp || padMark[v] === s.stamp || noCut[net].includes(v)) continue;
        if (best < 0 || Math.abs(posOf(v) - mid) < Math.abs(posOf(best) - mid)) best = v;
      }
      if (best < 0) continue;
      // a wall across every track of the layer at that point: one node alone only moves the run a track over
      const wall = ++s.wallSeq;
      out.push(best, wall);
      antennaWall(out, l, best, wall);
    }
    return out;
  };

  const patchMinArea = (net: number): boolean => {
    if (!inp.minAreaPatch) return true;
    let ok = true;
    for (let guard = 0; guard < 64; guard++) {
      const runs = runsOf(net);
      let changed = false;
      for (const r of runs) {
        const l = layerOf(r[0]);
        const need = inp.minArea[l];
        if (!(need > 0)) continue;
        if (r.some((v) => groupMark[v] === s.netStamp)) continue;
        const a = r[0], b = r[r.length - 1];
        const area = r.length === 1 && padMark[a] === s.stamp
          ? 4 * inp.padAlongHalf[l] * inp.padAcrossHalf[l]
          : (posOf(b) - posOf(a) + extOf(a) + extOf(b)) * 2 * inp.wireHalf[l];
        if (area >= need) continue;
        const tryExt = (end: number, sg: number): boolean => {
          const v = stepAlong(end, sg);
          if (v < 0 || !valid[v] || !ownerOk(blockWire[v], net) || claimAll[v] > 0 || forbidMark[v] === s.netStamp) return false;
          if (!ownerOk(blockEdge[sg > 0 ? end : v], net)) return false;
          if (sg > 0) addEdgeTo(net, end, v);
          else addEdgeTo(net, v, end);
          patched[net]++;
          return true;
        };
        // grow toward the side with more room first (fewer claims), right side on ties
        if (tryExt(b, 1) || tryExt(a, -1)) {
          changed = true;
          break;
        }
        ok = false;
        problemNode[net] = a;
      }
      if (!changed) break;
    }
    return ok;
  };

  /** Walks a run's end outward until the wire touches the net's own metal; the last node reached, or -1 when it cannot. */
  const walkToOwn = (net: number, e: number, sgn: number, near: Int32Array): number => {
    let v = e;
    for (let k = 0; k < 8; k++) {
      const w = stepAlong(v, sgn);
      if (w < 0 || !valid[w] || !ownerOk(blockWire[w], net) || !ownerOk(blockEdge[sgn > 0 ? v : w], net) || forbidMark[w] === s.netStamp) break;
      v = w;
      if (blockWire[w] === net && near[w] !== net) return v;
    }
    return -1;
  };

  const reachOwn = (net: number): number => {
    const near = inp.nearAlong;
    if (!near) return -1;
    for (let guard = 0; guard < 32; guard++) {
      const runs = runsOf(net);
      let changed = false;
      for (const r of runs) {
        // a run already on the net's metal is one piece with it
        if (r.some((v) => blockWire[v] === net && near[v] !== net)) continue;
        const ends: [number, number][] = r.length === 1 ? [[r[0], 1], [r[0], -1]] : [[r[r.length - 1], 1], [r[0], -1]];
        for (const [e, sgn] of ends) {
          if (near[e] !== net) continue;
          const v = walkToOwn(net, e, sgn, near);
          if (v >= 0) {
            if (sgn > 0) addEdgeTo(net, e, v);
            else addEdgeTo(net, v, e);
            changed = true;
            break;
          }
          if (r.length === 1 && sgn > 0) continue;
          if (groupMark[e] !== s.netStamp) return e;
        }
        if (changed) break;
      }
      if (!changed) return -1;
    }
    return -1;
  };

  const selfNotch = (net: number): number => {
    const ns = rNodes[net]!, vs = rVias[net]!;
    const selfStamp = ++s.selfStamp;
    for (let i = 0; i < ns.length; i++) selfMark[ns[i]] = selfStamp;
    const pads: number[] = [];
    for (let i = 0; i < vs.length; i++) pads.push(vs[i], vs[i] + plane);
    const padStamp = ++s.padStamp;
    for (const p of pads) selfPad[p] = padStamp;
    for (const p of pads) {
      const l = layerOf(p);
      if (!(wpReach[l] > 0) && !(ppReach[l] > 0)) continue;
      for (const sg of [1, -1]) {
        const a = stepAcross(p, sg);
        if (a < 0) continue;
        let hit = -1;
        forTrack(a, Math.max(wpReach[l], ppReach[l]), 0, (w) => {
          if (hit >= 0 || selfMark[w] !== selfStamp) return;
          const d = Math.abs(posOf(w) - posOf(p));
          if (d < (selfPad[w] === padStamp ? ppReach[l] : wpReach[l])) hit = w;
        });
        if (hit < 0) continue;
        // forbid a node that is not a terminal: the wire beside the landing first
        for (const c of [hit, p]) if (groupMark[c] !== s.netStamp && selfPad[c] !== padStamp) return c;
        for (const c of [hit, p]) if (groupMark[c] !== s.netStamp) return c;
      }
    }
    return -1;
  };

  return { mergeGaps, antennaCuts, patchMinArea, reachOwn, selfNotch };
}
