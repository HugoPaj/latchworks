// RF probe pad frames: GSG (ground-signal-ground) or GSGSG pads for on-wafer RF probes on the
// West and East edges of a core, optional DC supply and bias pads on the North and South, a
// continuous ground ring under them tied to the core's ground, and 45° tapered launches from each
// signal pad to its core pin. Unlike the pad ring (core/pad-ring.ts) it needs no foundry I/O
// library: every pad is drawn on the package's top metal (thick and far from the substrate: little
// pad capacitance) from its rules, so it works on every PDK.
//
// Pure and PDK-agnostic. `generateRfProbeFrame` returns a new layout that places the core
// (`refs`) and draws the frame around it; `removeRfProbeFrame` gives the core back.

import type { Pdk } from "./pdk.ts";
import { LAYER, deriveRules, newShapeId, type Box, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef, type RfProbeFrameInfo, type RfProbePad } from "./layout-types.ts";
import { bboxOf, boxOfPoints, decomposeRectilinear, grow, isManhattan, refBoxOf } from "./layout-spatial.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { octOutline, type OctPoint } from "./layout-octo.ts";
import { rfMetalsTopDown } from "./rf-stackup.ts";
import { checkRfSizes, RF_SIZE_RANGES } from "./rf-sizes.ts";

export interface RfProbeFrameOptions {
  /** "GSG" (default) or "GSGSG" (two signals per side, a differential pair). */
  pattern?: "GSG" | "GSGSG";
  /** The edges with RF probes (default West and East). */
  sides?: ("W" | "E")[];
  /** Probe pitch, µm (default 100; 150 for wider probes). */
  pitchUm?: number;
  /** Pad size, µm (default 60). */
  padSizeUm?: number;
  /** The core nets on the signal pads, per side, in pad order bottom to top (default: ports named in/rfin on W, out/rfout on E). */
  signals?: { W?: string[]; E?: string[] };
  /** DC supply and bias pads on the North and South edges (core nets, left to right). */
  dc?: { N?: string[]; S?: string[] };
  /** The core's ground net (default: guessed from its ports). */
  ground?: string;
  /** Signal trace width, µm (default 10). */
  traceUm?: number;
  /** Ground ring width, µm (default 10). */
  ringUm?: number;
  /** Least distance from the core to the pads, µm. */
  gapUm?: number;
  name?: string;
}

export interface RfProbeFrameResult {
  layout: LayoutCell;
  notes: string[];
}

const snapTo = (v: number, g: number) => Math.round(v / g) * g || 0;

function groundOf(core: LayoutCell, given?: string): string | undefined {
  if (given) return given;
  const p = core.ports;
  return p.includes("0") ? "0" : p.find((x) => /^(vss|gnd|vssa|vssd|agnd|dgnd|vgnd|vssd\d?)$/i.test(x)) ?? p.find((x) => /^(v?ss|gnd)/i.test(x));
}

/** The core's pin for a net in the frame's coordinates (core placed at `ref`). */
function pinOf(core: LayoutCell, ref: LayoutRef, net: string): LayoutPin | undefined {
  const p = core.pins.find((q) => q.net === net || q.name === net);
  return p ? { ...p, ...refBoxOf(ref, p) } : undefined;
}

/**
 * Builds a GSG (or GSGSG) RF probe frame around `core` on the package's top metal: West and East
 * probe pads centred on the core, DC pads on North and South, a ground ring on the metal below
 * tied to every ground pad and to the core's ground pin, and a 45° taper from each signal pad
 * to a trace that reaches its core pin (with a via stack down to the pin's layer).
 */
export function generateRfProbeFrame(core: LayoutCell, pdk: Pdk, opts: RfProbeFrameOptions = {}): RfProbeFrameResult {
  if (core.rfProbe) throw new Error(`${core.name} already has an RF probe frame. Remove it first (Pad Ring → Remove RF frame), then generate again.`);
  if (core.chip) throw new Error(`${core.name} has an I/O pad ring. Remove it first (Pad Ring → Remove), then put the RF probe frame around the core.`);
  if (core.harness) throw new Error(`${core.name} is placed in the ${core.harness.label}. Take the core out first (Shuttle Harness → Remove), then put the RF probe frame around it.`);
  if (core.pdk !== pdk.id) throw new Error(`${core.name} is drawn for ${core.pdk}, not ${pdk.id}. Open it with its own PDK.`);
  checkRfSizes("RF probe frame", opts, RF_SIZE_RANGES.probeFrame);
  const metals = rfMetalsTopDown(pdk);
  if (metals.length < 2) throw new Error(`An RF probe frame needs two metals and ${pdk.id} declares ${metals.length}. Add the metals to the package's layout.layers.`);
  const [T, B] = metals;
  const rules = deriveRules(pdk);
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const pattern = opts.pattern ?? "GSG";
  const sides = opts.sides?.length ? [...new Set(opts.sides)] : (["W", "E"] as ("W" | "E")[]);
  const pad = Math.max(snapTo((opts.padSizeUm ?? 60) * 1000, 2 * g), rules.minWidth[T] ?? 0);
  const pitch = Math.max(snapTo((opts.pitchUm ?? 100) * 1000, g), pad + 2 * (rules.minSpacing[T] ?? 0));
  const sp = Math.max(Math.ceil((rules.minSpacing[T] ?? 0) / g) * g, Math.ceil((rules.minSpacing[B] ?? 0) / g) * g, 2000);
  const ws = Math.max(Math.round(((opts.traceUm ?? 10) * 1000) / (2 * g)) * 2 * g, Math.ceil((rules.minWidth[T] ?? 0) / (2 * g)) * 2 * g);
  const rw = Math.max(Math.round(((opts.ringUm ?? 10) * 1000) / (2 * g)) * 2 * g, Math.ceil((rules.minWidth[B] ?? 0) / (2 * g)) * 2 * g);
  const notes: string[] = [];
  const ground = groundOf(core, opts.ground);
  const gnd = ground ?? "gnd";
  if (!ground) notes.push(`The core has no ground port: the ground pads and ring carry "${gnd}" and are not tied to the core. Give the core a ground pin, or name its ground net, then generate again.`);
  const perSide = pattern === "GSG" ? 1 : 2;
  const portIs = (re: RegExp) => core.ports.filter((p) => re.test(p));
  const defaults: Record<"W" | "E", string[]> = {
    W: portIs(/^(rf_?)?in(p|n|_p|_n|put)?$/i),
    E: portIs(/^(rf_?)?out(p|n|_p|_n|put)?$/i),
  };
  const signals: Record<"W" | "E", string[]> = { W: [], E: [] };
  for (const s of sides) {
    const want = (opts.signals?.[s] ?? defaults[s]).slice(0, perSide);
    for (const n of want) if (!core.ports.includes(n)) throw new Error(`The core has no port "${n}" for the ${s} probe. Pick one of its ports (${core.ports.join(", ")}).`);
    if (want.length < perSide) notes.push(`${s} side: ${perSide - want.length} signal pad${perSide - want.length > 1 ? "s are" : " is"} left unconnected (no core net named for it). Name the nets with signals.${s}.`);
    signals[s] = want;
  }
  const dc = { N: opts.dc?.N ?? [], S: opts.dc?.S ?? [] };
  for (const [s, list] of Object.entries(dc)) for (const n of list) if (!core.ports.includes(n)) throw new Error(`The core has no port "${n}" for a DC pad on the ${s} side. Pick one of its ports (${core.ports.join(", ")}).`);

  // The core at the origin.
  const ref: LayoutRef = { id: "CORE", cell: core.name, x: -core.bbox.x1, y: -core.bbox.y1, rot: 0, nets: Object.fromEntries(core.ports.map((p) => [p, p])) };
  const W = core.bbox.x2 - core.bbox.x1, H = core.bbox.y2 - core.bbox.y1;
  const xc = snapTo(W / 2, g), yc = snapTo(H / 2, g);
  const shapes: LayoutRect[] = [];
  const pins: LayoutPin[] = [];
  const labels: LayoutLabel[] = [];
  const pads: RfProbePad[] = [];
  const add = (layer: LayerName, b: Box, net: string, role: LayoutRect["role"] = "route") => shapes.push({ id: newShapeId("rp"), layer, x1: Math.min(b.x1, b.x2), y1: Math.min(b.y1, b.y2), x2: Math.max(b.x1, b.x2), y2: Math.max(b.y1, b.y2), net, role });
  const stroke = (layer: LayerName, pts: OctPoint[], w: number, net: string) => {
    const ring = octOutline(pts, w, { grid: g });
    if (isManhattan(ring)) for (const b of decomposeRectilinear(ring.map(([x, y]) => ({ x, y })))) add(layer, b, net);
    else shapes.push({ id: newShapeId("rp"), layer, ...boxOfPoints(ring), points: ring, net, role: "route" });
  };
  const polygon = (layer: LayerName, pts: OctPoint[], net: string) => shapes.push({ id: newShapeId("rp"), layer, ...boxOfPoints(pts), points: pts, net, role: "route" });
  const via = (at: OctPoint, from: LayerName, to: LayerName, net: string, w = 0) => pushViaStack(shapes, at[0], at[1], from, to, net, rules, g, w ? { width: w, height: w } : {});
  const padAt = (side: RfProbePad["side"], kind: RfProbePad["kind"], net: string, b: Box) => {
    add(T, b, net, "plate");
    pins.push({ name: net, net, layer: T, ...b });
    labels.push({ text: net, layer: T, x: snapTo((b.x1 + b.x2) / 2, g), y: snapTo((b.y1 + b.y2) / 2, g) });
    pads.push({ side, kind, net, box: b });
  };

  // Hook-ups: every core pin the frame reaches gets a row of its own above (or below) the core,
  // nearer edge first. A stub on the pin's own layer runs out to its row, a single-cut via stack
  // climbs to the frame's metal there, and the frame's trace arrives along the row. Rows are a
  // trace width apart, so the wide traces never come near the core's closely spaced pins.
  const kinds: ("G" | "S")[] = pattern === "GSG" ? ["G", "S", "G"] : ["G", "S", "G", "S", "G"];
  const step = ws + sp;
  const clear = sp + ws;
  type Hook = { net: string; pin: LayoutPin; top: boolean; row: number };
  const rows = { top: 0, bottom: 0 };
  const hookOf = (net: string): Hook | null => {
    const p = pinOf(core, ref, net);
    if (!p) return null;
    const top = (p.y1 + p.y2) / 2 >= H / 2;
    const row = top ? rows.top++ : rows.bottom++;
    return { net, pin: p, top, row };
  };
  const rowY = (h: Hook) => (h.top ? H + clear + h.row * step : -(clear + h.row * step));
  const gHook = ground ? hookOf(ground) : null;
  if (ground && !gHook) notes.push(`The core has no pin on its ground "${ground}": the ring is not tied to it. Add a ground pin to the core, then generate again.`);
  // RF signals: per side, in pad order (the lower pad takes the inner jog column and the lower row).
  const sigHooks = new Map<string, Hook | null>();
  for (const side of sides) for (const net of signals[side]) sigHooks.set(`${side}:${net}`, hookOf(net));
  // DC pads: the pad farthest from its pin takes the row nearest the core.
  const dcOrder = (side: "N" | "S") => dc[side].map((net, i) => ({ net, i, x: xc + (i - (dc[side].length - 1) / 2) * pitch }));
  const dcHooks = new Map<string, Hook | null>();
  for (const side of ["N", "S"] as const) {
    const list = dcOrder(side).map((d) => ({ ...d, p: pinOf(core, ref, d.net) }));
    list.sort((a, b) => Math.abs(b.x - (b.p ? (b.p.x1 + b.p.x2) / 2 : b.x)) - Math.abs(a.x - (a.p ? (a.p.x1 + a.p.x2) / 2 : a.x)));
    for (const d of list) {
      const top = d.p ? (d.p.y1 + d.p.y2) / 2 >= H / 2 : side === "N";
      if (d.p && top !== (side === "N")) {
        notes.push(`DC pad ${d.net} (${side}): its core pin is nearer the ${side === "N" ? "bottom" : "top"} edge; put the pad on the ${side === "N" ? "S" : "N"} side, or wire it by hand.`);
        dcHooks.set(`${side}:${d.net}`, null);
        continue;
      }
      dcHooks.set(`${side}:${d.net}`, hookOf(d.net));
    }
  }
  // Distances out from the core: rows and jog columns, the ring, the taper, the pads.
  const J = Math.max(1, perSide) * step;
  const dW = J + sp + rw / 2;
  const dN = clear + rows.top * step + sp + rw / 2;
  const dS = clear + rows.bottom * step + sp + rw / 2;
  const taper = Math.max(0, (pad - ws) / 2);
  const dPad = Math.max(snapTo((opts.gapUm ?? 0) * 1000, g), Math.ceil((dW + rw / 2 + Math.max(taper + sp, 20000)) / g) * g);
  // The ring reaches up and down past the outer ground pads so each one's strap lands on it.
  const gReach = sides.length ? ((kinds.length - 1) / 2) * pitch : 0;
  const ringBox: Box = { x1: -dW, y1: Math.min(-dS, snapTo(yc - gReach, g)), x2: W + dW, y2: Math.max(H + dN, snapTo(yc + gReach, g)) };
  // The ground ring (metal below the pads), four sides.
  add(B, { x1: ringBox.x1 - rw / 2, y1: ringBox.y1 - rw / 2, x2: ringBox.x2 + rw / 2, y2: ringBox.y1 + rw / 2 }, gnd);
  add(B, { x1: ringBox.x1 - rw / 2, y1: ringBox.y2 - rw / 2, x2: ringBox.x2 + rw / 2, y2: ringBox.y2 + rw / 2 }, gnd);
  add(B, { x1: ringBox.x1 - rw / 2, y1: ringBox.y1 - rw / 2, x2: ringBox.x1 + rw / 2, y2: ringBox.y2 + rw / 2 }, gnd);
  add(B, { x1: ringBox.x2 - rw / 2, y1: ringBox.y1 - rw / 2, x2: ringBox.x2 + rw / 2, y2: ringBox.y2 + rw / 2 }, gnd);
  /** The stub from a pin out to its row and the via stack up to `to`; returns the stack's point. */
  const landing = (h: Hook, to: LayerName): OctPoint => {
    const px = snapTo((h.pin.x1 + h.pin.x2) / 2, g), py = snapTo((h.pin.y1 + h.pin.y2) / 2, g);
    const y = snapTo(rowY(h), g);
    const pw = Math.max(Math.ceil((rules.minWidth[h.pin.layer] ?? 2 * g) / (2 * g)) * 2 * g, Math.floor(Math.min(h.pin.x2 - h.pin.x1, h.pin.y2 - h.pin.y1) / (2 * g)) * 2 * g);
    stroke(h.pin.layer, [[px, py], [px, y]], pw, h.net);
    if (h.pin.layer !== to) via([px, y], h.pin.layer, to, h.net);
    return [px, y];
  };
  if (gHook) {
    const at = landing(gHook, B);
    const toRing = at[0] - ringBox.x1 <= ringBox.x2 - at[0] ? ringBox.x1 : ringBox.x2;
    stroke(B, [at, [toRing, at[1]]], ws, gnd);
  }

  const half = Math.floor(ws / 2 / g) * g;
  for (const side of sides) {
    const dir = side === "W" ? -1 : 1;
    const xEdge = side === "W" ? -dPad : W + dPad;
    const xOuter = xEdge + dir * pad;
    const xRing = side === "W" ? ringBox.x1 : ringBox.x2;
    let si = 0;
    kinds.forEach((k, i) => {
      const y = yc + (i - (kinds.length - 1) / 2) * pitch;
      const b: Box = { x1: Math.min(xEdge, xOuter), y1: snapTo(y - pad / 2, g), x2: Math.max(xEdge, xOuter), y2: snapTo(y - pad / 2, g) + pad };
      const ym = snapTo(y, g);
      if (k === "G") {
        padAt(side, "G", gnd, b);
        // Strap to the ring, then a via array down onto it.
        const sw = Math.min(pad, Math.max(rw, 4 * ws));
        stroke(T, [[xEdge, ym], [xRing, ym]], sw, gnd);
        via([xRing, ym], B, T, gnd, rw);
        return;
      }
      const net = signals[side][si];
      const jog = si;
      si++;
      padAt(side, "S", net ?? `${side.toLowerCase()}_rf${si}`, b);
      // 45° taper from the pad edge down to the trace width.
      const xt = xEdge - dir * taper;
      polygon(T, side === "W"
        ? [[xEdge, b.y1], [xt, ym - half], [xt, ym - half + ws], [xEdge, b.y2]]
        : [[xEdge, b.y2], [xt, ym - half + ws], [xt, ym - half], [xEdge, b.y1]], net ?? `${side.toLowerCase()}_rf${si}`);
      const h = net ? sigHooks.get(`${side}:${net}`) : null;
      const xj = side === "W" ? -(sp + ws / 2) - jog * step : W + sp + ws / 2 + jog * step;
      if (!net || !h) {
        if (net) notes.push(`The core has no pin for "${net}": the ${side} probe's trace stops inside the ring. Give the core a pin on ${net}, then generate again.`);
        stroke(T, [[xt, ym], [xj, ym]], ws, net ?? `${side.toLowerCase()}_rf${si}`);
        return;
      }
      const at = landing(h, T);
      stroke(T, [[xt, ym], [xj, ym], [xj, at[1]], at], ws, net);
    });
  }
  // DC pads on North and South.
  // W/E pads reach this far up and down from the core's centre; the N/S pads sit beyond them.
  const reach = sides.length ? ((kinds.length - 1) / 2) * pitch + Math.max(pad / 2, rw) + 20000 : 0;
  for (const side of ["N", "S"] as const) {
    if (!dc[side].length) continue;
    const dir = side === "S" ? -1 : 1;
    const yEdge = side === "S" ? Math.min(ringBox.y1 - rw / 2 - 20000, snapTo(yc - reach, g)) : Math.max(ringBox.y2 + rw / 2 + 20000, snapTo(yc + reach, g));
    const yOuter = yEdge + dir * pad;
    for (const d of dcOrder(side)) {
      const xm = snapTo(d.x, g);
      const b: Box = { x1: snapTo(d.x - pad / 2, g), y1: Math.min(yEdge, yOuter), x2: snapTo(d.x - pad / 2, g) + pad, y2: Math.max(yEdge, yOuter) };
      padAt(side, "DC", d.net, b);
      const h = dcHooks.get(`${side}:${d.net}`);
      if (!h) {
        if (h === undefined || !pinOf(core, ref, d.net)) notes.push(`The core has no pin for "${d.net}": its DC pad is not wired. Give the core a pin on ${d.net}, then generate again.`);
        continue;
      }
      const at = landing(h, T);
      stroke(T, [[xm, yEdge], [xm, at[1]], at], ws, d.net);
    }
  }

  const solid: Box[] = [...shapes, refBoxOf(ref, core.bbox)];
  const raw = grow(bboxOf(solid), 2 * rules.lambda);
  const bbox: Box = { x1: snapTo(raw.x1, g), y1: snapTo(raw.y1, g), x2: snapTo(raw.x2, g), y2: snapTo(raw.y2, g) };
  shapes.push({ id: newShapeId("b"), layer: "BOUNDARY", ...bbox, role: "cell" });
  const ports = [...new Set(pads.map((p) => p.net))];
  notes.push(`${pattern} probe frame: ${pads.filter((p) => p.kind !== "DC").length} RF pads (${sides.join(", ")}), ${pads.filter((p) => p.kind === "DC").length} DC pads, ${(pitch / 1000).toFixed(0)} µm pitch, ${(pad / 1000).toFixed(0)} µm pads on ${LAYER[T].label}, ground ring on ${LAYER[B].label}.`);
  const layout: LayoutCell = {
    name: (opts.name ?? `${core.name}_rf`).replace(/[^A-Za-z0-9_]/g, "_"),
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels,
    pins,
    devices: [],
    terminals: [],
    ports,
    bbox,
    rules,
    notes,
    refs: [ref],
    library: { [core.name]: core },
    rfProbe: { core: ref.id, pattern, pitch, padSize: pad, ground: gnd, pads, trace: ws, ring: rw, ...(opts.gapUm !== undefined ? { gap: snapTo(opts.gapUm * 1000, g) } : {}) },
  };
  return { layout, notes };
}

/**
 * The options that make `info`'s frame again (around another core, `rewrapCore`): its pattern, pitch,
 * pad size, trace and ring, the signal pads' nets per side bottom to top, the DC pads' left to
 * right, and the ground when it was the core's.
 */
export function rfProbeFrameOptions(info: RfProbeFrameInfo, core: LayoutCell, name?: string): RfProbeFrameOptions {
  const at = (side: RfProbePad["side"], kind: RfProbePad["kind"], key: "x1" | "y1") =>
    info.pads.filter((p) => p.side === side && p.kind === kind && core.ports.includes(p.net)).sort((a, b) => a.box[key] - b.box[key]).map((p) => p.net);
  const sides = (["W", "E"] as const).filter((s) => info.pads.some((p) => p.side === s && p.kind !== "DC"));
  return {
    pattern: info.pattern,
    sides: [...sides],
    pitchUm: info.pitch / 1000,
    padSizeUm: info.padSize / 1000,
    signals: { W: at("W", "S", "y1"), E: at("E", "S", "y1") },
    dc: { N: at("N", "DC", "x1"), S: at("S", "DC", "x1") },
    ...(core.ports.includes(info.ground) ? { ground: info.ground } : {}),
    ...(info.trace !== undefined ? { traceUm: info.trace / 1000 } : {}),
    ...(info.ring !== undefined ? { ringUm: info.ring / 1000 } : {}),
    ...(info.gap !== undefined ? { gapUm: info.gap / 1000 } : {}),
    ...(name ? { name } : {}),
  };
}

/** The core an RF probe frame was made around. */
export function removeRfProbeFrame(layout: LayoutCell): LayoutCell {
  if (!layout.rfProbe) throw new Error(`${layout.name} has no RF probe frame to remove.`);
  const ref = layout.refs?.find((r) => r.id === layout.rfProbe!.core);
  const def = ref ? layout.library?.[ref.cell] : undefined;
  if (!def) throw new Error(`The RF frame ${layout.name} has lost its core placement. Generate the frame again from the core's layout.`);
  return def;
}
