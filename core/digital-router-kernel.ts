// The detailed router's kernel (`core/digital-router.ts` is the entry): it speaks only flat typed
// buffers (`Int32Array`, `Uint8Array`, `Float64Array`), so a WebAssembly port of it is a drop-in
// swap. Every net is routed as a Steiner tree by multi-source A* over a binary heap held in typed
// arrays (no object per expansion), shorts and spacing are negotiated with PathFinder (present and
// history costs, rip-up and reroute), and each routed net's runs are repaired
// (`core/digital-router-kernel-runs.ts`): same-net gaps merged, antenna runs broken by a hop on the
// next metal, islands below the minimum area lengthened. The working state and the claims are in
// `core/digital-router-kernel-grid.ts`.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every order by node
// index, every heap tie broken by node index.

import { BIG, intList, type RouteGridKernelInput, type RouteGridKernelOutput } from "./digital-router-types.ts";
import { kernelClaims, kernelGeometry, kernelState, type KernelClaims, type KernelGeometry, type KernelState } from "./digital-router-kernel-grid.ts";
import { kernelRepairs, kernelRuns, type KernelRepairs } from "./digital-router-kernel-runs.ts";

/** One A* search from the tree to any node marked as a target (at `s.tStamp`); returns the target reached, or -1. */
type Search = (net: number, tree: number[], box: Int32Array | null, tb: Float64Array, pres: number) => number;

function kernelSearch(s: KernelState, g: KernelGeometry): Search {
  const { inp, nL, plane, history, claimAll, claimPad, claimVia, claimCut, gCost, seen, closed, parent, targetMark, forbidMark, heap, unit, minCost } = s;
  const { xs, ys, valid, blockWire, blockEdge, blockVia } = inp;
  const { layerOf, ixOf, iyOf, posOf, stepAlong, ownerOk } = g;
  return (net, tree, box, tb, pres) => {
    const stamp = ++s.stamp;
    const tStamp = s.tStamp, netStamp = s.netStamp;
    heap.clear();
    const hOf = (v: number) => {
      const x = xs[ixOf(v)], y = ys[iyOf(v)];
      const dx = x < tb[0] ? tb[0] - x : x > tb[2] ? x - tb[2] : 0;
      const dy = y < tb[1] ? tb[1] - y : y > tb[3] ? y - tb[3] : 0;
      return (dx + dy) * minCost;
    };
    const inBox = (n: number) => {
      if (!box) return true;
      const ix = ixOf(n), iy = iyOf(n);
      return ix >= box[0] && ix <= box[2] && iy >= box[1] && iy <= box[3];
    };
    for (const t of tree) {
      gCost[t] = 0;
      seen[t] = stamp;
      parent[t] = -1;
      heap.push(hOf(t), t);
    }
    const relax = (u: number, v: number, c: number) => {
      const ng = gCost[u] + c;
      if (seen[v] === stamp && ng >= gCost[v]) return;
      seen[v] = stamp;
      gCost[v] = ng;
      parent[v] = u;
      heap.push(ng + hOf(v), v);
    };
    const nodeCost = (v: number) => unit * (history[v] + pres * claimAll[v]);
    while (heap.size) {
      const u = heap.pop();
      if (closed[u] === stamp) continue;
      closed[u] = stamp;
      s.expansions++;
      if (targetMark[u] === tStamp) return u;
      const l = layerOf(u);
      // along the track
      for (let sg = 1; sg >= -1; sg -= 2) {
        const v = stepAlong(u, sg);
        if (v < 0 || !valid[v] || closed[v] === stamp || !inBox(v)) continue;
        if (!ownerOk(blockWire[v], net) || forbidMark[v] === netStamp) continue;
        if (!ownerOk(blockEdge[sg > 0 ? u : v], net)) continue;
        relax(u, v, Math.abs(posOf(v) - posOf(u)) * inp.layerCost[l] + nodeCost(v));
      }
      // vias
      for (let sg = 1; sg >= -1; sg -= 2) {
        const ll = l + sg;
        if (ll < 0 || ll >= nL) continue;
        const v = u + sg * plane;
        if (!valid[v] || closed[v] === stamp) continue;
        if (!ownerOk(blockWire[v], net) || forbidMark[v] === netStamp) continue;
        const lower = sg > 0 ? u : v;
        if (!ownerOk(blockVia[lower], net)) continue;
        if (claimCut[lower] || claimVia[lower] || claimVia[lower + plane]) continue;
        relax(u, v, inp.viaCost + nodeCost(v) + unit * pres * (claimPad[lower] + claimPad[lower + plane]));
      }
    }
    return -1;
  };
}

/**
 * Routes one net as a tree; leaves its route in rEdges / rVias / rNodes, its hard via claims
 * applied. Returns false when a group cannot be reached.
 */
type BuildTree = (net: number, pres: number) => boolean;

function kernelTreeBuilder(s: KernelState, g: KernelGeometry, claims: KernelClaims, search: Search): BuildTree {
  const { inp, rEdges, rVias, rNodes, problemNode, forbids, forbidMark, treeMark, targetMark, usedMark, groupMark, groupOf, parent } = s;
  const { xs, ys } = inp;
  const { layerOf, ixOf, iyOf } = g;
  const { claimViaAt } = claims;
  return (net, pres) => {
    const g0 = inp.groupStart[net], g1 = inp.groupStart[net + 1];
    const netStamp = ++s.netStamp;
    for (const f of forbids[net]) forbidMark[f] = netStamp;
    const edges = intList(), vias = intList(), used = intList();
    const tree: number[] = [];
    const connected = new Uint8Array(g1 - g0);
    const addTreeNode = (v: number) => {
      if (treeMark[v] === netStamp) return;
      treeMark[v] = netStamp;
      tree.push(v);
    };
    for (let gr = g0; gr < g1; gr++)
      for (let k = inp.nodeStart[gr]; k < inp.nodeStart[gr + 1]; k++) {
        groupMark[inp.groupNodes[k]] = netStamp;
        groupOf[inp.groupNodes[k]] = gr - g0;
      }
    for (let k = inp.nodeStart[g0]; k < inp.nodeStart[g0 + 1]; k++) addTreeNode(inp.groupNodes[k]);
    connected[0] = 1;
    const box = new Int32Array(4);
    box.set(inp.corridor.subarray(4 * net, 4 * net + 4));
    const tb = new Float64Array(4);
    let left = g1 - g0 - 1;
    // a group already touching the tree joins at once
    const absorb = () => {
      let changed = true;
      while (changed) {
        changed = false;
        for (let gr = g0 + 1; gr < g1; gr++) {
          if (connected[gr - g0]) continue;
          let touch = false;
          for (let k = inp.nodeStart[gr]; k < inp.nodeStart[gr + 1] && !touch; k++) if (treeMark[inp.groupNodes[k]] === netStamp) touch = true;
          if (!touch) continue;
          connected[gr - g0] = 1;
          left--;
          changed = true;
          for (let k = inp.nodeStart[gr]; k < inp.nodeStart[gr + 1]; k++) addTreeNode(inp.groupNodes[k]);
        }
      }
    };
    /** Marks every unconnected group's nodes as targets and boxes them in `tb`. */
    const markTargets = () => {
      const tStamp = ++s.tStamp;
      tb[0] = tb[1] = BIG;
      tb[2] = tb[3] = -BIG;
      for (let gr = g0 + 1; gr < g1; gr++) {
        if (connected[gr - g0]) continue;
        for (let k = inp.nodeStart[gr]; k < inp.nodeStart[gr + 1]; k++) {
          const v = inp.groupNodes[k];
          targetMark[v] = tStamp;
          const x = xs[ixOf(v)], y = ys[iyOf(v)];
          if (x < tb[0]) tb[0] = x;
          if (y < tb[1]) tb[1] = y;
          if (x > tb[2]) tb[2] = x;
          if (y > tb[3]) tb[3] = y;
        }
      }
    };
    const store = () => {
      rEdges[net] = edges.toSorted();
      rVias[net] = vias.toSorted();
      rNodes[net] = used.toSorted();
    };
    absorb();
    while (left > 0) {
      markTargets();
      let hit = search(net, tree, box, tb, pres);
      if (hit < 0) hit = search(net, tree, null, tb, pres);
      if (hit < 0) {
        store();
        for (let gr = g0 + 1; gr < g1; gr++) if (!connected[gr - g0]) problemNode[net] = inp.groupNodes[inp.nodeStart[gr]];
        // Nothing joined the first terminal: it is the one walled in, not the last one tried.
        if (left === g1 - g0 - 1) problemNode[net] = inp.groupNodes[inp.nodeStart[g0]];
        return false;
      }
      // the path back to the tree
      const path: number[] = [];
      for (let v = hit; v >= 0; v = parent[v]) {
        path.push(v);
        if (treeMark[v] === netStamp) break;
      }
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i], b = path[i + 1];
        if (layerOf(a) === layerOf(b)) edges.push(a < b ? a : b);
        else {
          const lo = a < b ? a : b;
          vias.push(lo);
          claimViaAt(lo, 1);
        }
      }
      for (const v of path) {
        if (usedMark[v] !== netStamp) {
          usedMark[v] = netStamp;
          used.push(v);
        }
        addTreeNode(v);
      }
      const gr = groupOf[hit] + g0;
      if (!connected[gr - g0]) {
        connected[gr - g0] = 1;
        left--;
        for (let k = inp.nodeStart[gr]; k < inp.nodeStart[gr + 1]; k++) addTreeNode(inp.groupNodes[k]);
      }
      absorb();
    }
    store();
    return true;
  };
}

interface KernelNetRouter {
  /** Routes a net (with retries around antenna walls, notches and stuck islands) and commits its soft claims. */
  routeNet: (net: number, pres: number) => void;
  /** Takes a routed net out: its via claims and soft claims released, its route cleared. */
  ripUp: (n: number) => void;
}

function kernelNetRouter(s: KernelState, claims: KernelClaims, buildTree: BuildTree, repairs: KernelRepairs): KernelNetRouter {
  const { plane, rEdges, rVias, rNodes, status, antennaBreaks, problemNode, forbids, forbidKind, noCut, groupMark, padMark, claimAll, claimPad } = s;
  const { claimNode, claimViaAt } = claims;
  const { mergeGaps, antennaCuts, patchMinArea, reachOwn, selfNotch } = repairs;

  /** Claims (sign 1) or releases (-1) the spacing of every node of a routed net. */
  const commitSoft = (net: number, sign: number) => {
    const ns = rNodes[net]!, vs = rVias[net]!;
    const stamp = ++s.stamp;
    for (let i = 0; i < vs.length; i++) {
      padMark[vs[i]] = stamp;
      padMark[vs[i] + plane] = stamp;
    }
    for (let i = 0; i < ns.length; i++) claimNode(ns[i], padMark[ns[i]] === stamp, sign, claimAll, claimPad);
  };
  const ripUp = (n: number) => {
    const nodes = rNodes[n], vias = rVias[n];
    if (vias) for (let i = 0; i < vias.length; i++) claimViaAt(vias[i], -1);
    if (nodes) {
      const stamp = ++s.stamp;
      if (vias) for (let i = 0; i < vias.length; i++) {
        padMark[vias[i]] = stamp;
        padMark[vias[i] + plane] = stamp;
      }
      for (let i = 0; i < nodes.length; i++) claimNode(nodes[i], padMark[nodes[i]] === stamp, -1, claimAll, claimPad);
    }
    rEdges[n] = rVias[n] = rNodes[n] = null;
  };
  const dropTree = (net: number) => {
    const vs = rVias[net]!;
    for (let i = 0; i < vs.length; i++) claimViaAt(vs[i], -1);
    rEdges[net] = rVias[net] = rNodes[net] = null;
  };
  /**
   * A tree that could not be built: the last node the net was kept off closed its only way, so it
   * is let back in (an antenna wall lifted whole, or replaced by a one-node jog). Returns whether
   * anything was lifted; `giveUp` says the antenna cuts should stop.
   */
  const liftLastForbid = (net: number): { lifted: boolean; giveUp: boolean } => {
    if (!forbids[net].length) return { lifted: false, giveUp: false };
    let giveUp = false;
    const kind = forbidKind[net][forbids[net].length - 1];
    if (kind > 0) {
      // an antenna wall: lift it whole and cut that run somewhere else next time
      let head = -1, size = 0;
      while (forbids[net].length && forbidKind[net][forbids[net].length - 1] === kind) {
        head = forbids[net].pop()!;
        forbidKind[net].pop();
        size++;
      }
      if (size > 1) {
        // no other metal of the run's direction to cross on: a jog to the next track splits it instead
        forbids[net].push(head);
        forbidKind[net].push(++s.wallSeq);
      } else {
        noCut[net].push(head);
        antennaBreaks[net]--;
        if (noCut[net].length > 16) giveUp = true;
      }
    } else {
      forbids[net].pop();
      forbidKind[net].pop();
    }
    return { lifted: true, giveUp };
  };
  const forbid = (net: number, node: number, kind: number) => {
    forbids[net].push(node);
    forbidKind[net].push(kind);
  };
  const routeNet = (net: number, pres: number) => {
    problemNode[net] = -1;
    // Enough tries for a net that must break antenna runs between the clock tree's fixed trunks:
    // a net that routes sooner is unaffected.
    const attempts = 48;
    let antennaGiveUp = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const last = attempt === attempts - 1;
      if (!buildTree(net, pres)) {
        dropTree(net);
        if (!last) {
          const lift = liftLastForbid(net);
          if (lift.giveUp) antennaGiveUp = true;
          if (lift.lifted) continue;
        }
        status[net] = 1;
        return;
      }
      mergeGaps(net);
      const own = last ? -1 : reachOwn(net);
      const notch = last || own >= 0 ? -1 : selfNotch(net);
      if (own >= 0 || notch >= 0) {
        forbid(net, own >= 0 ? own : notch, 0);
        dropTree(net);
        continue;
      }
      let leftover = -1;
      if (last) {
        leftover = reachOwn(net);
        if (leftover < 0) leftover = selfNotch(net);
        if (leftover >= 0) problemNode[net] = leftover;
      }
      const cuts = antennaGiveUp || attempt >= attempts - 2 ? [] : antennaCuts(net);
      if (cuts.length) {
        for (let k = 0; k < cuts.length; k += 2) {
          if (k === 0 || cuts[k + 1] !== cuts[k - 1]) antennaBreaks[net]++;
          forbid(net, cuts[k], cuts[k + 1]);
        }
        dropTree(net);
        continue;
      }
      const areaOk = patchMinArea(net);
      if (!areaOk && !last && problemNode[net] >= 0 && groupMark[problemNode[net]] !== s.netStamp) {
        // an island with no room to grow (a via stack between crowded tracks): route around it
        forbid(net, problemNode[net], 0);
        problemNode[net] = -1;
        dropTree(net);
        continue;
      }
      status[net] = leftover >= 0 ? 5 : areaOk ? 0 : 3;
      commitSoft(net, 1);
      return;
    }
  };
  return { routeNet, ripUp };
}

/** Nets whose nodes another net claims; marks the conflict nodes' history. */
function findConflicts(s: KernelState, claims: KernelClaims, order: Int32Array): number[] {
  const { inp, plane, rNodes, rVias, padMark, claimAll, claimPad, scratchAll, scratchPad, history, problemNode } = s;
  const { claimNode } = claims;
  const bad: number[] = [];
  for (let i = 0; i < order.length; i++) {
    const net = order[i];
    if (!rNodes[net]) continue;
    const ns = rNodes[net]!, vs = rVias[net]!;
    const stamp = ++s.stamp;
    for (let k = 0; k < vs.length; k++) {
      padMark[vs[k]] = stamp;
      padMark[vs[k] + plane] = stamp;
    }
    for (let k = 0; k < ns.length; k++) claimNode(ns[k], padMark[ns[k]] === stamp, 1, scratchAll, scratchPad);
    let conflict = false;
    for (let k = 0; k < ns.length; k++) {
      const v = ns[k];
      const others = claimAll[v] - scratchAll[v];
      const padOthers = padMark[v] === stamp ? claimPad[v] - scratchPad[v] : 0;
      if (others > 0 || padOthers > 0) {
        conflict = true;
        history[v] += inp.historyFactor;
        problemNode[net] = v;
      }
    }
    for (let k = 0; k < ns.length; k++) claimNode(ns[k], padMark[ns[k]] === stamp, -1, scratchAll, scratchPad);
    if (conflict) bad.push(net);
  }
  return bad;
}

/** Packs per-net lists into start offsets and one flat array. */
function pack(nNets: number, lists: (Int32Array | null)[]): { start: Int32Array; flat: Int32Array } {
  const start = new Int32Array(nNets + 1);
  for (let n = 0; n < nNets; n++) start[n + 1] = start[n] + (lists[n]?.length ?? 0);
  const flat = new Int32Array(start[nNets]);
  for (let n = 0; n < nNets; n++) if (lists[n]) flat.set(lists[n]!, start[n]);
  return { start, flat };
}

/**
 * The detailed router's kernel. Every net of `netOrder` is routed as a tree: from its first
 * terminal group, multi-source A* (inside the net's corridor first, then the whole grid) reaches
 * the nearest unconnected group, the path joins the tree, until every group is in. Moves follow
 * each layer's direction; vias join a node to the one above. Different nets may share nothing
 * within spacing: a node used by a net claims every node of its track within two half-extents and
 * the spacing (and, where the pitch is too tight for two landings, the neighbouring tracks'), and
 * PathFinder negotiates those claims (present cost growing each iteration, history on every
 * conflict) until none is left. Vias also claim their cut spacing and the landing notch zone for
 * every net, the net's own included, as hard limits. After a net is routed: same-net gaps on a
 * track below the spacing are filled, a run above the antenna limit is cut by forbidding its
 * middle node (the net is routed again, hopping over it on another metal), and an island below
 * the minimum area is lengthened along its track into free nodes.
 */
export function runDetailedRouteKernel(inp: RouteGridKernelInput): RouteGridKernelOutput {
  const s = kernelState(inp);
  const g = kernelGeometry(s);
  const claims = kernelClaims(s, g);
  const buildTree = kernelTreeBuilder(s, g, claims, kernelSearch(s, g));
  const { routeNet, ripUp } = kernelNetRouter(s, claims, buildTree, kernelRepairs(s, g, kernelRuns(s, g)));
  const { nNets, status } = s;

  let pres = inp.presentFactor;
  const order = inp.netOrder;
  for (let i = 0; i < order.length; i++) if (inp.route[order[i]]) routeNet(order[i], pres);
  let iterations = 1, conflicts = 0;
  const routedOrder = Int32Array.from(Array.from(order).filter((n) => inp.route[n]));
  for (; iterations <= inp.maxIterations; iterations++) {
    const bad = findConflicts(s, claims, routedOrder);
    conflicts = bad.length;
    if (!bad.length) break;
    if (iterations === inp.maxIterations) {
      for (const n of bad) status[n] = 2;
      break;
    }
    pres *= inp.presentGrowth;
    for (const n of bad) {
      ripUp(n);
      routeNet(n, pres);
    }
  }
  // a net routed clean in an early iteration keeps status 0; conflicted ones were marked above
  const e = pack(nNets, s.rEdges), v = pack(nNets, s.rVias), nd = pack(nNets, s.rNodes);
  return {
    status,
    edgeStart: e.start,
    edges: e.flat,
    viaStart: v.start,
    vias: v.flat,
    nodeStart: nd.start,
    nodes: nd.flat,
    antennaBreaks: s.antennaBreaks,
    patched: s.patched,
    problemNode: s.problemNode,
    iterations: Math.min(iterations, inp.maxIterations),
    conflicts,
    expansions: s.expansions,
    history: s.history,
  };
}
