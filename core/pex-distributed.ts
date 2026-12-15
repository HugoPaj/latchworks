// Distributed RC extraction of one net (core/pex.ts, `mode: "distributed"`): the net's drawn
// conductors become the resistor mesh of core/rc-mesh.ts (segments along each wire, joins
// between touching wires, contacts and vias as their cut resistance), each wire's capacitance
// is spread over its own nodes, and every device terminal lands on the node where the device
// touches the net. The mesh is then reduced so the netlist stays small, in two steps:
//  1. Exact: parallel resistors combined, internal nodes with one or two neighbours eliminated
//     (their capacitance shared out by conductance, the series resistance summed exactly).
//     Ports and terminals are never eliminated here.
//  2. Resolution: a resistor still below `minR` after that is folded away. A node with two
//     neighbours (a tap on a wire) slides onto its neighbour and its other resistor takes the
//     series sum, so the resistance end to end is kept and only the tap moves; a dangling stub
//     or a jumper between junctions is merged. Each merged group keeps its spread (the largest
//     resistance from its node to anything merged into it) below `minR`, so a long chain of
//     small segments keeps its whole resistance however finely it was meshed.
// Pure: runs in the UI and in Node.

import { ROUTING, type Box, type LayerName } from "./layout-types.ts";
import type { ParasiticTech } from "./pex.ts";
import { buildRcMesh, type MeshCut } from "./rc-mesh.ts";

export interface RcNetSpec {
  net: string;
  /** Name of the net's main node: its port, or "0" for ground. */
  portName: string;
  /** Prefix of internal node names. */
  nodePrefix: string;
  pieces: { id: string; shape: string; layer: LayerName; box: Box }[];
  cuts: MeshCut[];
  /** Pins of the net: the port node sits at the first that lands on it. */
  pins: { x: number; y: number; layer?: LayerName }[];
  /**
   * Device terminals on the net: the node name the device uses and the device's outline. A
   * transistor's terminal says where it meets the net (`at`): "gate" on the poly over each of its
   * `gates` (its fingers), "diffusion" on its own diffusion of the net; the fingers are in
   * parallel, so the terminal joins every finger and the current shares out over their contacts.
   */
  terminals: { name: string; box: Box; at?: "gate" | "diffusion" | "metal"; gates?: Box[]; parts?: Box[]; reach?: number }[];
  /** Capacitance to ground of each piece (aF). */
  pieceCap: Map<string, number>;
  tech?: ParasiticTech;
  /** Most mesh nodes along one wire before reduction (default 16). */
  maxSegments?: number;
  /** Resolution: resistors still below this after the exact reduction are folded away (Ω, default 0.5). */
  minR?: number;
  /** Eliminate series and dangling nodes (default true). */
  reduce?: boolean;
}

export interface RcNetResult {
  resistors: { a: string; b: string; r: number }[];
  /** Capacitance to ground at each node (aF). */
  caps: { node: string; aF: number }[];
  /** Terminal name -> the node it is joined to. */
  alias: Map<string, string>;
  /** The node a point of a piece ends up on (for coupling capacitors). */
  nodeAt(pieceId: string, x: number, y: number): string;
  /** Nodes before and after reduction. */
  meshNodes: number;
  nodes: number;
}

/** How far round a device a metal terminal looks for its net's metal when none is inside it (nm). */
const METAL_ANCHOR_REACH = 2000;
/** How far beyond a resistor's body its heads' metal lies on every package (0.3 µm at most), with room. */
export const RESISTOR_HEAD_REACH = 1000;
const touch = (a: Box, b: Box) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1;

/** The reduced RC network of one net. */
export function distributedNet(spec: RcNetSpec): RcNetResult {
  // Diffusion carries no wire resistance here: the MOS models count their source and drain.
  const tech: ParasiticTech = { ...spec.tech, layers: { ...spec.tech?.layers, DIFF: { ...spec.tech?.layers?.DIFF, sheetRes: 0 } } };
  const mesh = buildRcMesh(spec.pieces, spec.cuts, tech, { maxSegments: spec.maxSegments ?? 16 });
  const n = mesh.nodes;
  const minR = spec.minR ?? 0.5;
  const pieceIdx = new Map(spec.pieces.map((p, i) => [p.id, i]));
  // Capacitance spread along each wire.
  const cap = new Float64Array(n);
  spec.pieces.forEach((p, i) => {
    const c = spec.pieceCap.get(p.id) ?? 0;
    const s = mesh.segs[i];
    for (let k = 0; k < s.n; k++) cap[s.first + k] += c / s.n;
  });
  // Merge nodes joined by no resistance at all (diffusion here); every other resistor stays
  // until the exact reduction has summed the chains it is part of.
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const e of mesh.edges) if (!(e.r > 1e-9)) parent[find(e.b)] = find(e.a);
  // Port node: the first pin that lands on the net.
  const nearest = (x: number, y: number, pick: (k: number) => boolean) => {
    let best = -1, bd = Infinity;
    for (let k = 0; k < n; k++) {
      if (!pick(k)) continue;
      const d = Math.abs(mesh.x[k] - x) + Math.abs(mesh.y[k] - y);
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    return best;
  };
  let port = -1;
  for (const p of spec.pins) {
    const seg = mesh.segs.find((s) => (!p.layer || s.layer === p.layer) && p.x >= s.box.x1 && p.x <= s.box.x2 && p.y >= s.box.y1 && p.y <= s.box.y2) ?? mesh.segs.find((s) => p.x >= s.box.x1 && p.x <= s.box.x2 && p.y >= s.box.y1 && p.y <= s.box.y2);
    if (seg) {
      port = mesh.nodeIn(seg, p.x, p.y);
      break;
    }
  }
  // Terminals. A transistor's: every node of its own diffusion of the net, or the poly node of
  // each gate finger, joined as one (its fingers in parallel); a diode-connected transistor's drain
  // stays on its diffusion and its gate on its poly. Any other device's: the net's diffusion or poly
  // at the device, else any of its wires there; in each case the nearest node when nothing is there.
  const termNode = new Map<string, number>();
  const nodesOf = (segs: typeof mesh.segs) => segs.flatMap((s) => Array.from({ length: s.n }, (_, k) => s.first + k));
  const grow = (b: Box, d: number) => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });
  for (const t of spec.terminals) {
    if (!n) break;
    const box = grow(t.box, 1);
    let join: number[] = [];
    if (t.at === "gate") {
      for (const g of t.gates?.length ? t.gates : [t.box]) {
        const segs = mesh.segs.filter((s) => s.layer === "POLY" && touch(s.box, grow(g, 1)));
        if (!segs.length) continue;
        const inside = nodesOf(segs).filter((k) => mesh.x[k] >= g.x1 && mesh.x[k] <= g.x2 && mesh.y[k] >= g.y1 && mesh.y[k] <= g.y2);
        if (inside.length) join.push(...inside);
        else {
          const set = new Set(nodesOf(segs));
          join.push(nearest((g.x1 + g.x2) / 2, (g.y1 + g.y2) / 2, (q) => set.has(q)));
        }
      }
    } else if (t.at === "diffusion") join = nodesOf(mesh.segs.filter((s) => s.layer === "DIFF" && touch(s.box, box)));
    else if (t.at === "metal") {
      // A resistor, capacitor, diode or bipolar meets the net on metal, at its contacts: the lowest
      // metal of the net inside each copy, nearest its middle, as the lumped extraction anchors it
      // (deviceAnchors). Its head's poly and its diffusion are the model's own resistance (a
      // resistor's end resistance includes its head), so they are not wiring in series with it.
      // A resistor's outline is its body, whose heads lie beside it (within 0.3 µm on every
      // package): `reach` takes them in, so a head's metal 1 wins over a metal 2 route that
      // passes over the body.
      const inBox = (k: number, b: Box) => mesh.x[k] >= b.x1 && mesh.x[k] <= b.x2 && mesh.y[k] >= b.y1 && mesh.y[k] <= b.y2;
      for (const part of t.parts?.length ? t.parts : [t.box]) {
        let pick = -1, pickLevel = Infinity, pickD = Infinity;
        const mx = (part.x1 + part.x2) / 2, my = (part.y1 + part.y2) / 2;
        const area = grow(part, t.reach ?? 0);
        for (const sg of mesh.segs) {
          if (sg.layer === "POLY" || sg.layer === "DIFF" || !touch(sg.box, area)) continue;
          const lv = ROUTING.indexOf(sg.layer);
          for (let k = sg.first; k < sg.first + sg.n; k++) {
            if (!inBox(k, area)) continue;
            const d = Math.hypot(mesh.x[k] - mx, mesh.y[k] - my);
            if (lv < pickLevel || (lv === pickLevel && d < pickD)) [pick, pickLevel, pickD] = [k, lv, d];
          }
        }
        // Nothing there: the nearest metal node a little further out (a head drawn wider apart),
        // never one across the layout; past that the device is left to the poly and diffusion
        // anchor below.
        if (pick < 0) {
          const near = grow(part, Math.max(t.reach ?? 0, METAL_ANCHOR_REACH));
          for (const sg of mesh.segs) {
            if (sg.layer === "POLY" || sg.layer === "DIFF" || !touch(sg.box, near)) continue;
            for (let k = sg.first; k < sg.first + sg.n; k++) {
              if (!inBox(k, near)) continue;
              const d = Math.hypot(mesh.x[k] - mx, mesh.y[k] - my);
              if (d < pickD) [pick, pickD] = [k, d];
            }
          }
        }
        if (pick >= 0) join.push(pick);
      }
    }
    // Else the node nearest the middle of each copy drawn apart (`parts`), or of the device.
    if (!join.length) {
      for (const part of t.parts?.length && (!t.at || t.at === "metal") ? t.parts : [t.box]) {
        const pb = part === t.box ? box : grow(part, 1);
        const segsAt = mesh.segs.filter((s) => (t.at === "gate" ? s.layer === "POLY" : t.at === "diffusion" ? s.layer === "DIFF" : s.layer === "DIFF" || s.layer === "POLY") && touch(s.box, pb));
        const any = segsAt.length ? segsAt : mesh.segs.filter((s) => touch(s.box, pb));
        const inSegs = new Set(nodesOf(any));
        join.push(nearest((part.x1 + part.x2) / 2, (part.y1 + part.y2) / 2, inSegs.size ? (q) => inSegs.has(q) : () => true));
      }
    }
    join = join.filter((k) => k >= 0);
    if (!join.length) continue;
    for (const k of join.slice(1)) parent[find(k)] = find(join[0]);
    termNode.set(t.name, join[0]);
  }
  if (port < 0) port = termNode.size ? [...termNode.values()][0] : 0;

  // The merged graph: conductances between representatives.
  const adj = new Map<number, Map<number, number>>();
  const link = (a: number, b: number, g: number) => {
    if (a === b || !(g > 0)) return;
    const ma = adj.get(a) ?? new Map<number, number>(), mb = adj.get(b) ?? new Map<number, number>();
    ma.set(b, (ma.get(b) ?? 0) + g);
    mb.set(a, (mb.get(a) ?? 0) + g);
    adj.set(a, ma);
    adj.set(b, mb);
  };
  const capOf = new Map<number, number>();
  for (let k = 0; k < n; k++) {
    const r = find(k);
    capOf.set(r, (capOf.get(r) ?? 0) + cap[k]);
    if (!adj.has(r)) adj.set(r, new Map());
  }
  for (const e of mesh.edges) if (e.r > 1e-9) link(find(e.a), find(e.b), 1 / e.r);
  const alias = new Map<number, number>();
  const resolve = (k: number): number => {
    let r = find(k);
    while (alias.has(r)) r = alias.get(r)!;
    return r;
  };
  const keep = new Set<number>([find(port), ...[...termNode.values()].map(find)]);
  // Parts of the net the mesh does not join (a connection made some other way): tied to the port.
  if (n) {
    const seen = new Set<number>();
    const walk = (s: number) => {
      const stack = [s];
      seen.add(s);
      while (stack.length) {
        const k = stack.pop()!;
        for (const m of adj.get(k)!.keys())
          if (!seen.has(m)) {
            seen.add(m);
            stack.push(m);
          }
      }
    };
    walk(find(port));
    for (const r of adj.keys())
      if (!seen.has(r)) {
        link(find(port), r, 1e3);
        walk(r);
      }
  }
  /** Exact reduction: dangling and series internal nodes eliminated. */
  const eliminate = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [x, nb] of [...adj]) {
        if (keep.has(x) || !adj.has(x)) continue;
        if (nb.size > 2) continue;
        const c = capOf.get(x) ?? 0;
        const entries = [...nb];
        if (entries.length === 1) {
          const [a] = entries[0];
          capOf.set(a, (capOf.get(a) ?? 0) + c);
          adj.get(a)!.delete(x);
          alias.set(x, a);
        } else if (entries.length === 2) {
          const [[a, g1], [b, g2]] = entries;
          capOf.set(a, (capOf.get(a) ?? 0) + (c * g1) / (g1 + g2));
          capOf.set(b, (capOf.get(b) ?? 0) + (c * g2) / (g1 + g2));
          adj.get(a)!.delete(x);
          adj.get(b)!.delete(x);
          link(a, b, (g1 * g2) / (g1 + g2));
          alias.set(x, g1 >= g2 ? a : b);
        } else {
          alias.set(x, resolve(port));
          capOf.set(resolve(port), (capOf.get(resolve(port)) ?? 0) + c);
        }
        adj.delete(x);
        capOf.delete(x);
        changed = true;
      }
    }
  };
  /**
   * Resolution: fold away resistors still below `minR`. `spread` is, per surviving node, the
   * largest resistance from it to any node merged into it; a merge is made only while the
   * merged group's spread stays below `minR`.
   */
  const spread = new Map<number, number>();
  const fold = () => {
    const small: [number, number, number][] = [];
    for (const [a, nb] of adj) for (const [b, g] of nb) if (a < b && 1 / g < minR) small.push([a, b, 1 / g]);
    small.sort((p, q) => p[2] - q[2]);
    const portRep = () => resolve(port);
    let changed = false;
    for (const [a0, b0] of small) {
      const ga = adj.get(a0)?.get(b0);
      if (ga === undefined) continue;
      const r = 1 / ga;
      if (r >= minR) continue;
      const da = spread.get(a0) ?? 0, db = spread.get(b0) ?? 0;
      if (da + r + db >= minR) continue;
      // The node that moves: the one with fewer neighbours, never the port when it can be helped.
      const degA = adj.get(a0)!.size, degB = adj.get(b0)!.size;
      let x = b0, y = a0;
      if (degA < degB || (degA === degB && b0 === portRep())) [x, y] = [a0, b0];
      const nx = adj.get(x)!;
      const ny = adj.get(y)!;
      if (nx.size === 2) {
        // A tap on a wire: it slides onto y, and its other resistor takes the series sum.
        const [c, g2] = [...nx].find(([m]) => m !== y)!;
        adj.get(c)!.delete(x);
        ny.delete(x);
        link(y, c, 1 / (r + 1 / g2));
      } else {
        // A dangling stub (one neighbour) or a jumper between junctions.
        for (const [m, g] of nx) {
          adj.get(m)!.delete(x);
          if (m !== y) link(y, m, g);
        }
        ny.delete(x);
      }
      capOf.set(y, (capOf.get(y) ?? 0) + (capOf.get(x) ?? 0));
      capOf.delete(x);
      adj.delete(x);
      alias.set(x, y);
      if (keep.has(x)) keep.add(y);
      spread.set(y, Math.max(spread.get(y) ?? 0, (spread.get(x) ?? 0) + r));
      changed = true;
    }
    return changed;
  };
  if (spec.reduce !== false) {
    eliminate();
    while (fold()) eliminate();
  }
  // Names: the port's, a terminal's, or an internal one.
  const name = new Map<number, string>();
  name.set(resolve(port), spec.portName);
  let internal = 0;
  const termAlias = new Map<string, string>();
  for (const [t, k] of termNode) {
    const r = resolve(k);
    if (!name.has(r)) name.set(r, t);
    termAlias.set(t, name.get(r)!);
  }
  for (const r of adj.keys()) if (!name.has(r)) name.set(r, `${spec.nodePrefix}_n${++internal}`);
  const resistors: RcNetResult["resistors"] = [];
  for (const [a, nb] of adj)
    for (const [b, g] of nb) if (a < b) resistors.push({ a: name.get(a)!, b: name.get(b)!, r: 1 / g });
  const caps: RcNetResult["caps"] = [];
  for (const [k, c] of capOf) if (c > 0 && adj.has(k)) caps.push({ node: name.get(k)!, aF: c });
  // Terminals the mesh does not reach sit on the port node.
  for (const t of spec.terminals) if (!termAlias.has(t.name)) termAlias.set(t.name, spec.portName);
  return {
    resistors,
    caps,
    alias: termAlias,
    nodeAt(pieceId, x, y) {
      const i = pieceIdx.get(pieceId);
      if (i === undefined || !n) return spec.portName;
      return name.get(resolve(mesh.nodeIn(mesh.segs[i], x, y))) ?? spec.portName;
    },
    meshNodes: n,
    nodes: adj.size,
  };
}
