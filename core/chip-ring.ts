// The built-in check of a chip's pad ring (`core/pad-ring.ts`): the foundry's pad cells are
// fixed black boxes, so the built-in LVS compares the core with its schematic and this checks
// the ring around it: every pad pin that faces the core reaches the core pin of its net through
// the ring's wiring, and no piece of that wiring joins two nets. The foundry LVS deck compares
// the whole chip, pads included, with their own netlist. Pure, light: no layout generator.

import { refBoxOf } from "./layout-spatial.ts";
import { LAYER, type Box, type LayerName, type LayoutCell } from "./layout-types.ts";

export interface ChipRingProblem {
  kind: "open" | "short" | "missing";
  nets: string[];
  message: string;
}

interface Piece extends Box {
  layer: LayerName;
  /** The net a pin says it is (absent for wiring). */
  net?: string;
  what?: string;
}

const meets = (a: Box, b: Box) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "")} µm`;

/** Opens and shorts in the wiring between a chip's pads and its core. Empty for a layout without a pad ring. */
export function checkChipRing(layout: LayoutCell): ChipRingProblem[] {
  const chip = layout.chip;
  if (!chip) return [];
  const problems: ChipRingProblem[] = [];
  const coreRef = layout.refs?.find((r) => r.id === chip.core);
  const core = coreRef ? layout.library?.[coreRef.cell] : undefined;
  if (!coreRef || !core) return [{ kind: "missing", nets: [], message: `The chip has lost its core (${chip.core}). Remove the pad ring and generate it again from the core's layout.` }];
  // Wiring: the chip's own shapes (not inside a placed cell).
  const pieces: Piece[] = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout" && s.role !== "pin").map((s) => ({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
  // Core pins, where the ring lands.
  const firstPin = pieces.length;
  for (const p of core.pins) pieces.push({ ...refBoxOf(coreRef, p), layer: p.layer, net: p.net, what: `the core's ${p.net} pin` });
  // Pad pins on the core side (every pin of a pad cell that is not its bond pin), with the net the placement gives them.
  for (const pad of chip.pads) {
    const ref = layout.refs?.find((r) => r.id === pad.id);
    const cell = ref ? layout.library?.[ref.cell] : undefined;
    if (!ref || !cell) {
      problems.push({ kind: "missing", nets: [pad.bond], message: `Pad ${pad.id} is missing from the ring. Generate the pad ring again.` });
      continue;
    }
    // The bond pin sits toward the die edge; the pins the ring wires are the innermost ones of each
    // name, in the core-side half of the placed cell (whichever way up the library draws it).
    const reach = (bx: Box) => (pad.side === "S" ? { lo: bx.y1, hi: bx.y2 } : pad.side === "N" ? { lo: -bx.y2, hi: -bx.y1 } : pad.side === "W" ? { lo: bx.x1, hi: bx.x2 } : { lo: -bx.x2, hi: -bx.x1 });
    const pins = cell.pins.map((p) => ({ p, box: refBoxOf(ref, p), at: reach(refBoxOf(ref, p)) }));
    const whole = reach(refBoxOf(ref, cell.bbox));
    const mid = (whole.lo + whole.hi) / 2;
    const innermost = new Map<string, number>();
    for (const q of pins) innermost.set(q.p.name, Math.max(innermost.get(q.p.name) ?? -Infinity, q.at.hi));
    for (const q of pins) {
      if (q.at.hi < innermost.get(q.p.name)! - (q.at.hi - q.at.lo) || (q.at.lo + q.at.hi) / 2 < mid) continue;
      const net = ref.nets?.[q.p.name];
      if (!net || net.startsWith(`${pad.id}/`)) continue;
      pieces.push({ ...q.box, layer: q.p.layer, net, what: `${pad.id} ${q.p.name}` });
    }
  }
  // Join touching pieces of one layer, and a cut with the metals it overlaps.
  const parent = pieces.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const cut = (l: LayerName) => LAYER[l].kind === "cut";
  const sorted = pieces.map((p, i) => i).sort((a, b) => pieces[a].x1 - pieces[b].x1);
  for (let a = 0; a < sorted.length; a++) {
    const i = sorted[a], p = pieces[i];
    for (let b = a + 1; b < sorted.length; b++) {
      const j = sorted[b], q = pieces[j];
      if (q.x1 > p.x2) break;
      const joined = p.layer === q.layer ? meets(p, q) : (cut(p.layer) || cut(q.layer)) && overlaps(p, q) && adjacent(p.layer, q.layer);
      if (joined) parent[find(i)] = find(j);
    }
  }
  // Shorts: one piece of wiring holding pins of two nets.
  const netsOf = new Map<number, Map<string, string>>();
  pieces.forEach((p, i) => {
    if (!p.net) return;
    const m = netsOf.get(find(i)) ?? new Map<string, string>();
    if (!m.has(p.net)) m.set(p.net, p.what!);
    netsOf.set(find(i), m);
  });
  for (const m of netsOf.values()) {
    if (m.size < 2) continue;
    const nets = [...m.keys()];
    problems.push({ kind: "short", nets, message: `The pad ring's wiring joins ${nets.join(" and ")} (${[...m.values()].join(", ")}). Generate the pad ring again, or move the wire that joins them.` });
  }
  // Opens: a pad pin whose net's core pin is not on its piece of wiring.
  for (let i = firstPin + core.pins.length; i < pieces.length; i++) {
    const p = pieces[i];
    const corePins = pieces.slice(firstPin, firstPin + core.pins.length).map((c, k) => ({ c, k: firstPin + k })).filter((x) => x.c.net === p.net);
    if (!corePins.length) continue; // a net of the ring alone (the I/O supplies)
    if (corePins.some((x) => find(x.k) === find(i))) continue;
    problems.push({ kind: "open", nets: [p.net!], message: `${p.what} (net ${p.net}, near ${um(p.x1)}, ${um(p.y1)}) does not reach ${corePins[0].c.what}. Generate the pad ring again, or draw the missing wire.` });
  }
  return problems;
}

/** A cut layer and a conductor it joins (the layer right above or below it in the stack). */
function adjacent(a: LayerName, b: LayerName): boolean {
  const order = STACK.indexOf(a), other = STACK.indexOf(b);
  return order >= 0 && other >= 0 && Math.abs(order - other) === 1;
}

const STACK: LayerName[] = ["POLY", "CONT", "MET1", "VIA1", "MET2", "VIA2", "MET3", "VIA3", "MET4", "VIA4", "MET5", "TOPVIA1", "TOPMETAL1", "TOPVIA2", "TOPMETAL2"];

/**
 * Opens and shorts in the wiring between a harness's pins and the core placed in it
 * (`core/harness.ts`): every connected pin reaches the core pin of its net, and no piece of the
 * wiring joins two nets. Empty for a layout not placed in a harness.
 */
export function checkHarnessWiring(layout: LayoutCell): ChipRingProblem[] {
  const hp = layout.harness;
  if (!hp) return [];
  const coreRef = layout.refs?.find((r) => r.id === hp.core);
  const core = coreRef ? layout.library?.[coreRef.cell] : undefined;
  if (!coreRef || !core) return [{ kind: "missing", nets: [], message: `The layout has lost its core (${hp.core}). Place the core's layout in the harness again.` }];
  const top = (n: string) => coreRef.nets?.[n] ?? n;
  const pieces: Piece[] = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout" && s.role !== "pin").map((s) => ({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
  const firstCore = pieces.length;
  for (const p of core.pins) pieces.push({ ...refBoxOf(coreRef, p), layer: p.layer, net: top(p.net), what: `the core's ${p.net} pin` });
  const firstPin = pieces.length;
  // The wired pins, the supply stripes (which must reach the core's supply pins) and the frame pins tied to a supply.
  const striped = new Set((hp.stripes ?? []).map((s) => s.net));
  const tied = new Set(hp.tied ?? []);
  // A supply wired to a pin of the frame (no stripe; the pin is not one of the core's own, brought out under the supply's name).
  const corePinAt = (p: Box) => core.pins.some((c) => { const b = refBoxOf(coreRef, c); return b.x1 === p.x1 && b.y1 === p.y1 && b.x2 === p.x2 && b.y2 === p.y2; });
  const framed = new Set(layout.pins.filter((p) => hp.power[p.name] && !striped.has(p.name) && !corePinAt(p)).map((p) => p.name));
  const wired = new Set([...Object.keys(hp.connections), ...striped, ...framed, ...layout.pins.filter((p) => tied.has(p.name)).map((p) => p.net)]);
  const pinNames: string[] = [];
  for (const p of layout.pins) if (hp.connections[p.name] || striped.has(p.name) || framed.has(p.name) || tied.has(p.name)) pinNames.push(p.name), pieces.push({ x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, layer: p.layer, net: p.net, what: striped.has(p.name) ? `the ${p.name} stripe` : `pin ${p.name}` });
  const parent = pieces.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const cut = (l: LayerName) => LAYER[l].kind === "cut";
  const sorted = pieces.map((_, i) => i).sort((a, b) => pieces[a].x1 - pieces[b].x1);
  for (let a = 0; a < sorted.length; a++) {
    const i = sorted[a], p = pieces[i];
    for (let b = a + 1; b < sorted.length; b++) {
      const j = sorted[b], q = pieces[j];
      if (q.x1 > p.x2) break;
      const joined = p.layer === q.layer ? meets(p, q) : (cut(p.layer) || cut(q.layer)) && overlaps(p, q) && adjacent(p.layer, q.layer);
      if (joined) parent[find(i)] = find(j);
    }
  }
  const problems: ChipRingProblem[] = [];
  const netsOf = new Map<number, Map<string, string>>();
  pieces.forEach((p, i) => {
    // Core pins of nets the harness does not wire stay inside the core.
    if (!p.net || (i >= firstCore && i < firstPin && !wired.has(p.net))) return;
    const m = netsOf.get(find(i)) ?? new Map<string, string>();
    if (!m.has(p.net)) m.set(p.net, p.what!);
    netsOf.set(find(i), m);
  });
  for (const m of netsOf.values()) {
    if (m.size < 2) continue;
    const nets = [...m.keys()];
    problems.push({ kind: "short", nets, message: `The harness wiring joins ${nets.join(" and ")} (${[...m.values()].join(", ")}). Place the core in the harness again, or move the wire that joins them.` });
  }
  // A pin the frame draws at several places is one pin: the shuttle joins the places, so one that reaches the core is enough.
  const reached = new Set<string>();
  for (let i = firstPin; i < pieces.length; i++) {
    const p = pieces[i];
    if (pieces.slice(firstCore, firstPin).some((c, k) => c.net === p.net && find(firstCore + k) === find(i))) reached.add(pinNames[i - firstPin]);
  }
  const reported = new Set<string>();
  for (let i = firstPin; i < pieces.length; i++) {
    const p = pieces[i];
    const name = pinNames[i - firstPin];
    if (reached.has(name) || reported.has(name)) continue;
    reported.add(name);
    const corePins = pieces.slice(firstCore, firstPin).map((c, k) => ({ c, k: firstCore + k })).filter((x) => x.c.net === p.net);
    if (!corePins.length) {
      problems.push({ kind: "missing", nets: [p.net!], message: `${p.what} is wired to a core net the core has no pin for. Place the core in the harness again.` });
      continue;
    }
    if (corePins.some((x) => find(x.k) === find(i))) continue;
    problems.push({ kind: "open", nets: [p.net!], message: `${p.what} (near ${um(p.x1)}, ${um(p.y1)}) does not reach ${corePins[0].c.what}. Place the core in the harness again, or draw the missing wire.` });
  }
  return problems;
}
