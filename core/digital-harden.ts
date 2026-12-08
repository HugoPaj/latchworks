// Hardening a digital block into an opaque macro (docs/digital-foundry-flow.md, "Routing" and
// "Storage"): the routed design's wiring as RC trees for sign-off timing (`extractRoutedNetRcs`),
// antenna diodes on the input ports (`insertPortAntennaDiodes`), the bounded post-route ECO loop
// (`runBoundedEcoLoop`: sign-off STA at SS / TT / FF on the extracted wiring and the router's
// antenna check, then delay cells and diodes in free sites, only the touched nets routed again, at
// most three passes, each one strictly better), the macro's files (`assembleHardenedMacro`: the
// layout with every standard cell a foundry structure kept for hierarchical LVS, its GDS, an
// abstract LEF with the N-well halo and port antenna areas, the powered CDL, an interface Liberty
// model, the SPEF and the manifest with its content hash), and the whole chain from Yosys JSON to
// a macro (`hardenDigitalBlock`).
//
// Pure: no Node or DOM imports, no PDK names; everything process-specific comes from
// `layout.stdCells` and the package's rules. Deterministic: integer nm, every order by name.

import type { Pdk, PdkIsolationConfig } from "./pdk.ts";
import { LAYER, METAL_STACK, deriveRules, type Box, type LayerName } from "./layout-types.ts";
import type { ExtraGdsShape, LayoutCell, LayoutPin, LayoutRect, LayoutRef } from "./layout-types.ts";
import { Builder } from "./layout-pcell.ts";
import { guardRingWidth, ringOf } from "./layout-mos.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { emitXspiceDigitalSubckt, type XspiceCosimOptions, type XspiceCosimResult } from "./digital-cosim.ts";
import { orientedRef, stdCellLayoutCell, type StdCellMaster } from "./digital-stdcell.ts";
import {
  buildPowerGrid,
  checkStructuralEquivalence,
  ecoInsertCells,
  emitPoweredCdl,
  insertFillersAndDecaps,
  parseYosysJsonNetlist,
  placeStandardCells,
  planFloorplan,
  removeFillersAndDecaps,
  repairPreRoute,
  synthesizeClockTree,
  type EcoCellRequest,
  type EquivalenceResult,
  type FloorplanOptions,
  type PnrContext,
  type PnrDesign,
  type PnrTiming,
  type RepairOptions,
  type YosysJson,
} from "./digital-pnr.ts";
import { emitSdf, emitSpef, parseSdc, runSta, type StaNetRc, type StaNetlist, type StaRcSegment, type StaResult } from "./digital-sta.ts";
import { fixedRouteGeometry, routeAntennaViolations, routeDesign, routedNetShapes, type RouteOptions, type RouteResult, type RouterVia } from "./digital-router.ts";
import { exportGds } from "./layout-gds.ts";
import { formatLef, parseLef, type LefMacro, type LefPin, type LefRect, type LibertyLibrary } from "./macro-char.ts";
import { computeMacroContentHash, MACRO_SCHEMA_VERSION, type MacroFiles, type MacroManifest, type MacroPort, type MacroToolchain } from "./digital-macro.ts";
import { cmp, metalIndex, r6 } from "./digital-util.ts";


// =====================================================================================
// Routed wiring as RC trees
// =====================================================================================

/** Per-layer wire and via parasitics the extraction uses (Ω/sq, aF/µm², aF/µm, Ω per cut). */
function parasiticsOf(pdk: Pdk, layer: LayerName): { sheetRes: number; areaCap: number; fringeCap: number; cutRes: number } {
  const p = pdk.layout?.parasitics?.layers?.[layer];
  const d = LAYER[layer];
  return { sheetRes: p?.sheetRes ?? d?.sheetRes ?? 0.2, areaCap: p?.areaCap ?? d?.areaCap ?? 40, fringeCap: p?.fringeCap ?? d?.fringeCap ?? 45, cutRes: p?.cutRes ?? d?.cutRes ?? 5 };
}

/** The design's FIXED routes the routing kept (a clashing one is left out and routed instead). */
export function liveFixedRoutes(design: PnrDesign, route: Pick<RouteResult, "droppedFixedRoutes">): PnrDesign["fixedRoutes"] {
  const dropped = new Set(route.droppedFixedRoutes ?? []);
  return design.fixedRoutes.filter((r) => !dropped.has(r.net));
}

/** Every STA node (`inst/pin` of the timing netlist, signal ports) per net, with its driver. */
function staNodes(netlist: StaNetlist, design: PnrDesign, context: PnrContext): Map<string, { driver: string | null; nodes: Set<string> }> {
  const masters = new Map(context.lib.cells.map((m) => [m.name, m]));
  const out = new Map<string, { driver: string | null; nodes: Set<string> }>();
  const at = (n: string) => out.get(n) ?? (out.set(n, { driver: null, nodes: new Set() }), out.get(n)!);
  for (const p of netlist.ports) {
    if (p.use === "power" || p.use === "ground") continue;
    if (!design.floorplan.pins.some((q) => q.name === p.name)) continue;
    const e = at(p.net ?? p.name);
    e.nodes.add(p.name);
    if (p.direction === "input") e.driver = p.name;
  }
  for (const inst of netlist.instances) {
    const m = masters.get(inst.cell);
    for (const [pin, net] of Object.entries(inst.pins)) {
      const mp = m?.pins.find((q) => q.name === pin);
      if (!mp || !mp.signal) continue;
      const e = at(net);
      e.nodes.add(`${inst.name}/${pin}`);
      if (mp.direction === "OUTPUT") e.driver = `${inst.name}/${pin}`;
    }
  }
  return out;
}

/**
 * The routed wiring of every net as an RC tree for the STA and the SPEF: vertices at segment ends,
 * vias and pins, each segment split where another vertex lies on it; a wire piece is
 * `sheetRes · L / W` (kΩ) with `(areaCap · W + 2 · fringeCap) · L` (pF) split half to each end, a
 * via its cut resistance, a pin joined to the wiring crossing its landing. The tree is grown from
 * the driver (breadth first, ties by vertex order); a loop's extra piece keeps only its
 * capacitance. Pins of the timing netlist and ports keep their STA names, every other vertex is
 * `<net>~<k>`. A clock net's FIXED trunks are part of its wiring.
 */
export function extractRoutedNetRcs(design: PnrDesign, context: PnrContext, route: RouteResult): StaNetRc[] {
  const pdk = context.pdk;
  const sta = staNodes(design.netlist, design, context);
  const fixed = new Map(liveFixedRoutes(design, route).map((r) => [r.net, fixedRouteGeometry(r, route.cuts)]));
  const out: StaNetRc[] = [];
  for (const g of [...route.nets].sort((a, b) => cmp(a.net, b.net))) {
    const info = sta.get(g.net);
    if (!info || !info.driver || info.nodes.size < 2) continue;
    const segs = [...g.segments, ...(fixed.get(g.net)?.segments ?? [])].filter((s) => s.x1 !== s.x2 || s.y1 !== s.y2);
    const vias: RouterVia[] = [...g.vias, ...(fixed.get(g.net)?.vias ?? [])];
    // vertices
    const keyOf = (l: LayerName, x: number, y: number) => `${l}|${x}|${y}`;
    const verts = new Map<string, { layer: LayerName; x: number; y: number }>();
    const addV = (l: LayerName, x: number, y: number) => {
      const k = keyOf(l, x, y);
      if (!verts.has(k)) verts.set(k, { layer: l, x, y });
      return k;
    };
    for (const s of segs) {
      addV(s.layer, s.x1, s.y1);
      addV(s.layer, s.x2, s.y2);
    }
    for (const v of vias) {
      addV(v.lower, v.x, v.y);
      addV(v.upper, v.x, v.y);
    }
    // pins: a point on the wiring inside the landing
    const pinLinks: { node: string; key: string }[] = [];
    for (const p of g.pins) {
      let best: { k: string; d: number } | null = null;
      const consider = (l: LayerName, x: number, y: number) => {
        if (l !== p.layer || x < p.box.x1 || x > p.box.x2 || y < p.box.y1 || y > p.box.y2) return;
        const d = Math.abs(x - p.x) + Math.abs(y - p.y);
        const k = keyOf(l, x, y);
        if (!best || d < best.d || (d === best.d && k < best.k)) best = { k, d };
      };
      for (const s of segs) {
        if (s.layer !== p.layer) continue;
        const x = Math.min(Math.max(p.x, Math.min(s.x1, s.x2)), Math.max(s.x1, s.x2));
        const y = Math.min(Math.max(p.y, Math.min(s.y1, s.y2)), Math.max(s.y1, s.y2));
        consider(s.layer, x, y);
      }
      for (const v of vias) {
        consider(v.lower, v.x, v.y);
        consider(v.upper, v.x, v.y);
      }
      const b = best as { k: string; d: number } | null;
      if (!b) continue;
      const vv = b.k.split("|");
      pinLinks.push({ node: p.node, key: addV(vv[0] as LayerName, Number(vv[1]), Number(vv[2])) });
    }
    // edges
    type Edge = { a: string; b: string; res: number; cap: number };
    const edges: Edge[] = [];
    const byTrack = new Map<string, number[]>();
    for (const [k, v] of verts) {
      const tk = `${v.layer}|H|${v.y}`, tv = `${v.layer}|V|${v.x}`;
      (byTrack.get(tk) ?? byTrack.set(tk, []).get(tk)!).push(v.x);
      (byTrack.get(tv) ?? byTrack.set(tv, []).get(tv)!).push(v.y);
      void k;
    }
    for (const s of segs) {
      const par = parasiticsOf(pdk, s.layer);
      const wUm = s.width / 1000;
      const horiz = s.y1 === s.y2;
      const lo = horiz ? Math.min(s.x1, s.x2) : Math.min(s.y1, s.y2), hi = horiz ? Math.max(s.x1, s.x2) : Math.max(s.y1, s.y2);
      const stops = [...new Set((byTrack.get(horiz ? `${s.layer}|H|${s.y1}` : `${s.layer}|V|${s.x1}`) ?? []).filter((p) => p >= lo && p <= hi))].sort((a, b) => a - b);
      for (let i = 0; i + 1 < stops.length; i++) {
        const lUm = (stops[i + 1] - stops[i]) / 1000;
        const a = horiz ? keyOf(s.layer, stops[i], s.y1) : keyOf(s.layer, s.x1, stops[i]);
        const b = horiz ? keyOf(s.layer, stops[i + 1], s.y1) : keyOf(s.layer, s.x1, stops[i + 1]);
        edges.push({ a, b, res: (par.sheetRes * lUm) / wUm / 1000, cap: (par.areaCap * wUm + 2 * par.fringeCap) * lUm * 1e-6 });
      }
    }
    for (const v of vias) edges.push({ a: keyOf(v.lower, v.x, v.y), b: keyOf(v.upper, v.x, v.y), res: parasiticsOf(pdk, v.cut).cutRes / 1000, cap: 0 });
    // names
    const nameOf = new Map<string, string>();
    const keys = [...verts.keys()].sort(cmp);
    for (const l of pinLinks) if (info.nodes.has(l.node) && !nameOf.has(l.key)) nameOf.set(l.key, l.node);
    let k = 0;
    for (const key of keys) if (!nameOf.has(key)) nameOf.set(key, `${g.net}~${k++}`);
    // pins sharing a vertex with another pin: their own node behind a zero-length link
    const extra: Edge[] = [];
    for (const l of pinLinks) if (info.nodes.has(l.node) && nameOf.get(l.key) !== l.node) extra.push({ a: l.key, b: `pin|${l.node}`, res: 0, cap: 0 });
    for (const e of extra) nameOf.set(e.b, e.b.slice(4));
    const all = [...edges, ...extra];
    // tree from the driver
    const adj = new Map<string, number[]>();
    all.forEach((e, i) => {
      (adj.get(e.a) ?? adj.set(e.a, []).get(e.a)!).push(i);
      (adj.get(e.b) ?? adj.set(e.b, []).get(e.b)!).push(i);
    });
    const rootKey = [...nameOf.entries()].find(([, n]) => n === info.driver)?.[0];
    if (!rootKey) continue;
    const caps = new Map<string, number>();
    for (const e of all) {
      caps.set(e.a, (caps.get(e.a) ?? 0) + e.cap / 2);
      caps.set(e.b, (caps.get(e.b) ?? 0) + e.cap / 2);
    }
    const seen = new Set([rootKey]);
    const queue = [rootKey];
    const segments: StaRcSegment[] = [];
    while (queue.length) {
      const u = queue.shift()!;
      const list = (adj.get(u) ?? []).slice().sort((i, j) => cmp(all[i].a === u ? all[i].b : all[i].a, all[j].a === u ? all[j].b : all[j].a) || i - j);
      for (const i of list) {
        const e = all[i];
        const v = e.a === u ? e.b : e.a;
        if (seen.has(v)) continue;
        seen.add(v);
        queue.push(v);
        segments.push({ from: nameOf.get(u)!, to: nameOf.get(v)!, res: r6(e.res * 1e3) / 1e3 });
      }
    }
    const capRec: Record<string, number> = {};
    for (const key of [...seen].sort(cmp)) {
      const c = caps.get(key) ?? 0;
      if (c > 0) capRec[nameOf.get(key)!] = Number(c.toPrecision(9));
    }
    // a sink the wiring does not reach (unrouted): a lumped estimate keeps timing going
    for (const n of [...info.nodes].sort(cmp)) if (n !== info.driver && ![...seen].some((key) => nameOf.get(key) === n)) segments.push({ from: info.driver, to: n, res: 0 });
    out.push({ net: g.net, segments, caps: capRec });
  }
  return out;
}

// =====================================================================================
// Antenna diodes on the ports
// =====================================================================================

export interface PortDiodeResult {
  design: PnrDesign;
  diodes: string[];
  problems: string[];
}

/**
 * One antenna diode (`layout.stdCells.antennaDiodeCell`) on every signal input port, placed in the
 * free sites nearest the port's pin: a wire from another block landing on the port then always
 * sees a diffusion. Nothing happens when the package names no diode cell or `enabled` is false.
 */
export function insertPortAntennaDiodes(design: PnrDesign, context: PnrContext, opts: { enabled?: boolean } = {}): PortDiodeResult {
  const cell = context.lib.config.antennaDiodeCell;
  if (opts.enabled === false || !cell) return { design, diodes: [], problems: [] };
  const hadFill = design.instances.some((i) => i.source === "fill" || i.source === "decap");
  const base = hadFill ? removeFillersAndDecaps(design) : design;
  const requests: EcoCellRequest[] = [];
  for (const p of [...design.netlist.ports].sort((a, b) => cmp(a.name, b.name))) {
    if (p.direction !== "input" || p.use === "power" || p.use === "ground") continue;
    const io = design.floorplan.pins.find((q) => q.name === p.name);
    if (!io) continue;
    requests.push({ kind: "antenna", net: p.net ?? p.name, near: { x: io.x, y: io.y }, prefix: `ANTENNA_${p.name.replace(/[^A-Za-z0-9_]/g, "_")}` });
  }
  const r = ecoInsertCells(base, context, requests);
  return { design: hadFill ? insertFillersAndDecaps(r.design, context) : r.design, diodes: r.added, problems: r.problems };
}

// =====================================================================================
// Post-route timing and the bounded ECO loop
// =====================================================================================

/** Sign-off STA of the routed design at every corner on the extracted wiring. */
export function timeRoutedDesign(design: PnrDesign, context: PnrContext, route: RouteResult, timing: PnrTiming): { sta: StaResult; nets: StaNetRc[] } {
  const nets = extractRoutedNetRcs(design, context, route);
  const sta = runSta({
    netlist: design.netlist,
    corners: timing.corners,
    sdc: timing.sdc,
    nets,
    mode: "signoff",
    maxPaths: 1_000_000,
    ...(timing.asyncPorts ? { asyncPorts: timing.asyncPorts } : {}),
    ...(timing.clockArrivals ? { clockArrivals: timing.clockArrivals } : {}),
  });
  return { sta, nets };
}

function worstPerEndpoint(sta: StaResult, check: "setup" | "hold"): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of sta.corners) for (const p of c.checks[check].paths) m.set(p.endpoint, Math.min(m.get(p.endpoint) ?? Infinity, p.slack));
  return m;
}

export interface EcoPass {
  iteration: number;
  /** Endpoints under the hold margin, under zero setup slack; nets whose wiring breaks the antenna limit without a diode. */
  hold: string[];
  setup: string[];
  antenna: string[];
  /** Slew, capacitance, fanout and out-of-range lookups the sign-off STA flags (the ECO does not repair these). */
  other: string[];
  violations: number;
  /** What the pass inserted and routed again (empty for the last, clean or stopped, pass). */
  inserted: string[];
  rerouted: string[];
}

export interface EcoLoopOptions {
  timing: PnrTiming;
  /** Hold slack every endpoint keeps at every corner, ns (default 0). */
  holdMarginNs?: number;
  /** ECO passes at most (default 3). */
  maxIterations?: number;
  /** False: time and check only, never insert. */
  enableEco?: boolean;
  /** Most delay cells one pass puts in front of one endpoint (default 6). */
  maxDelayCellsPerEndpoint?: number;
  /** Route options for the touched nets (the antenna limit, iterations). */
  route?: Omit<RouteOptions, "onlyNets" | "previous">;
}

export interface EcoLoopResult {
  design: PnrDesign;
  route: RouteResult;
  sta: StaResult;
  nets: StaNetRc[];
  passes: EcoPass[];
  clean: boolean;
  /** Why the loop ended with violations left, and what to do. */
  stopped?: { reason: string; fix: string };
}

/** The fastest delay of a cell over the corners' libraries (ns), from its smallest table entry. */
function fastestDelay(libs: LibertyLibrary[], cell: string): number {
  let best = Infinity;
  for (const lib of libs) {
    const c = lib.cells.find((x) => x.name === cell);
    for (const p of c?.pins ?? [])
      for (const t of p.timing ?? [])
        for (const tab of [t.cellRise, t.cellFall]) {
          const v = tab?.values?.[0]?.[0];
          if (typeof v === "number" && v > 0) best = Math.min(best, v);
        }
  }
  return best;
}

/**
 * Times the routed design (sign-off STA at every corner on the extracted wiring) and checks the
 * router's antenna limit, then, while anything is left and `enableEco` is not false: takes the
 * fillers and decaps out, puts a chain of delay cells in front of every endpoint under the hold
 * margin (as many as its deficit needs at the fastest corner, at most `maxDelayCellsPerEndpoint`)
 * and a diode beside the sink of every net over the antenna limit, routes only the nets those
 * cells touched (`onlyNets`; every other net keeps its wires), puts the fillers back and times
 * again. At most `maxIterations` passes, and each must leave strictly fewer violations than the one
 * before; otherwise the loop stops on the better design with what to do.
 */
export function runBoundedEcoLoop(design: PnrDesign, context: PnrContext, route: RouteResult, opts: EcoLoopOptions): EcoLoopResult {
  const margin = opts.holdMarginNs ?? 0;
  const maxIt = opts.maxIterations ?? 3;
  const cap = opts.maxDelayCellsPerEndpoint ?? 6;
  const cfg = context.lib.config;
  const delayCell = cfg.delayCells.find((c) => context.lib.cells.some((m) => m.name === c)) ?? cfg.bufferCells.find((c) => context.lib.cells.some((m) => m.name === c));
  const libs = opts.timing.corners.flatMap((c) => c.libraries);
  const dEst = delayCell ? fastestDelay(libs, delayCell) : Infinity;
  const passes: EcoPass[] = [];
  const measure = (d: PnrDesign, r: RouteResult, iteration: number) => {
    const t = timeRoutedDesign(d, context, r, opts.timing);
    const hold = [...worstPerEndpoint(t.sta, "hold").entries()].filter(([ep, s]) => s < margin && ep.includes("/")).sort((a, b) => cmp(a[0], b[0]));
    const setup = [...worstPerEndpoint(t.sta, "setup").entries()].filter(([, s]) => s < 0).map(([ep]) => ep).sort(cmp);
    const protectedNets = new Set(d.instances.filter((i) => i.source === "antenna" && i.pins).flatMap((i) => Object.values(i.pins!)));
    const antenna = [...new Set(routeAntennaViolations(r).map((v) => v.net))].filter((n) => !protectedNets.has(n)).sort(cmp);
    const other = [
      ...t.sta.slewViolations.map((v) => `slew ${v.pin}`),
      ...t.sta.capViolations.map((v) => `capacitance ${v.pin}`),
      ...t.sta.fanoutViolations.map((v) => `fanout ${v.pin}`),
      ...t.sta.rangeViolations.map((v) => `range ${v.instance} (${v.cell} ${v.arc})`),
      // Asynchronous set/reset and clock-gating checks: the ECO cannot repair them, but a block
      // that fails them is not clean (constrain the port, e.g. set_false_path -from a reset).
      ...t.sta.corners.flatMap((c) => (["recovery", "removal", "clock_gating_setup", "clock_gating_hold"] as const)
        .flatMap((k) => (c.checks[k]?.paths ?? []).filter((p) => p.slack < 0).map((p) => `${k} ${p.endpoint}`))),
    ];
    const pass: EcoPass = { iteration, hold: hold.map(([ep]) => ep), setup, antenna, other: [...new Set(other)].sort(cmp), violations: 0, inserted: [], rerouted: [] };
    pass.violations = pass.hold.length + pass.setup.length + pass.antenna.length + pass.other.length;
    return { ...t, holdSlack: new Map(hold), pass };
  };
  let cur = { design, route, ...measure(design, route, 0) };
  passes.push(cur.pass);
  const done = (stopped?: EcoLoopResult["stopped"]): EcoLoopResult => ({ design: cur.design, route: cur.route, sta: cur.sta, nets: cur.nets, passes, clean: cur.pass.violations === 0, ...(stopped ? { stopped } : {}) });
  for (let it = 1; ; it++) {
    if (cur.pass.violations === 0) return done();
    const what = `${cur.pass.hold.length} hold, ${cur.pass.setup.length} setup, ${cur.pass.antenna.length} antenna and ${cur.pass.other.length} other violation${cur.pass.violations === 1 ? "" : "s"}`;
    if (opts.enableEco === false) return done({ reason: `${what} after routing; the ECO is turned off.`, fix: "Turn the ECO on (enableEco), or raise the hold margin in placement (holdMargin) and harden again." });
    if (it > maxIt) return done({ reason: `${what} left after ${maxIt} ECO passes.`, fix: "Lower the utilization so the delay cells and diodes find room near their pins, or relax the constraints, then harden again." });
    if (!cur.pass.hold.length && !cur.pass.antenna.length)
      return done(
        cur.pass.setup.length
          ? { reason: `${what}: setup is not repaired after routing.`, fix: "Relax the clock period or the I/O delays, or lower the utilization so wires get shorter, then harden again." }
          : cur.pass.other.every((o) => /^(recovery|removal|clock_gating_)/.test(o))
            ? { reason: `The sign-off STA flags ${cur.pass.other.slice(0, 4).join(", ")}${cur.pass.other.length > 4 ? ", …" : ""}: asynchronous set/reset or clock-gating timing the post-route ECO does not repair.`, fix: "Constrain the asynchronous input (a later set_input_delay, or set_false_path -from the reset port when a synchronizer releases it), or relax the clock, then harden again." }
            : { reason: `The sign-off STA flags ${cur.pass.other.slice(0, 4).join(", ")}${cur.pass.other.length > 4 ? ", …" : ""}: design rules the post-route ECO does not repair.`, fix: "Lower maxFanout in the repair step or the utilization, or give Liberty tables that cover the loads, then harden again." },
      );
    // ---- the ECO ----
    const open = removeFillersAndDecaps(cur.design);
    const requests: EcoCellRequest[] = [];
    if (delayCell)
      for (const ep of cur.pass.hold) {
        const i = ep.lastIndexOf("/");
        const net = open.netlist.instances.find((x) => x.name === ep.slice(0, i))?.pins[ep.slice(i + 1)];
        if (!net) continue;
        const deficit = margin - (cur.holdSlack.get(ep) ?? 0);
        const count = Math.min(cap, Math.max(1, Math.ceil(deficit / (dEst > 0 && dEst < Infinity ? dEst : 0.1))));
        requests.push({ kind: "delay", net, sinks: [ep], count, cell: delayCell, prefix: `eco${it}_${ep.slice(0, i).replace(/[^A-Za-z0-9_]/g, "_")}` });
      }
    for (const net of cur.pass.antenna) {
      const g = cur.route.nets.find((n) => n.net === net);
      const sink = g?.pins.filter((p) => p.node.includes("/")).sort((a, b) => cmp(a.node, b.node))[0];
      requests.push({ kind: "antenna", net, ...(sink ? { near: { x: sink.x, y: sink.y } } : {}), prefix: `ANTENNA_eco${it}` });
    }
    const eco = ecoInsertCells(open, context, requests);
    const touched = eco.nets.filter((n) => n !== eco.design.powerGrid?.supply && n !== eco.design.powerGrid?.ground);
    const filled = insertFillersAndDecaps(eco.design, context);
    const rerouted = routeDesign(filled, context, { ...(opts.route ?? {}), onlyNets: touched, previous: cur.route });
    const next = measure(filled, rerouted, it);
    next.pass.inserted = eco.added;
    next.pass.rerouted = [...rerouted.routedNets];
    passes[passes.length - 1].inserted = eco.added;
    passes[passes.length - 1].rerouted = [...rerouted.routedNets];
    passes.push(next.pass);
    if (!rerouted.complete || next.pass.violations >= cur.pass.violations) {
      const why = !rerouted.complete
        ? `routing the touched nets failed (${rerouted.unrouted.map((u) => u.net).slice(0, 4).join(", ")})`
        : `ECO pass ${it} left ${next.pass.violations} violation${next.pass.violations === 1 ? "" : "s"}, not fewer than ${cur.pass.violations}`;
      return done({
        reason: `${why}; the loop stops on the design before it with ${what}.${eco.problems.length ? ` ${eco.problems.join(" ")}` : ""}`,
        fix: cur.pass.hold.length
          ? "The skew at those endpoints is more than delay cells can cover in one pass: balance the clock (a lower clock-tree maxFanout), raise maxDelayCellsPerEndpoint, or lower the utilization, then harden again."
          : "Lower the utilization so the diodes find room near their pins, or raise maxRouteLayer, then harden again.",
      });
    }
    cur = { design: filled, route: rerouted, ...next };
  }
}

// =====================================================================================
// The macro
// =====================================================================================

/**
 * The routed design as a layout cell: every placed standard cell a reference to its foundry cell
 * (`stdCellLayoutCell`, marked `hierarchicalLvs`), the rails, straps and their via stacks, the
 * pin-access cuts and landings, the routed and FIXED wiring, and the I/O pins with the supply and
 * ground pins on the straps.
 */
export function buildHardenedLayout(design: PnrDesign, context: PnrContext, route: RouteResult, opts: { name?: string; isolateGround?: IsolateGroundOption } = {}): LayoutCell {
  const iso = opts.isolateGround ? resolveIsolation(context, design, opts.isolateGround) : null;
  if (iso && "error" in iso) throw new Error(`${iso.error} ${iso.fix}`);
  const pdk = context.pdk;
  const rules = deriveRules(pdk);
  const cfg = context.lib.config;
  const pg = cfg.powerGrid;
  const supply = design.powerGrid?.supply ?? pg.vddName, ground = design.powerGrid?.ground ?? pg.vssName;
  const masters = new Map(context.lib.cells.map((m) => [m.name, m]));
  const shapes: LayoutRect[] = [];
  let sid = 0;
  // A port's net goes by the port's name (a constant output's tie net, as the powered CDL writes it), so the pin's label names it.
  const alias = new Map<string, string>();
  for (const p of design.netlist.ports) if (p.use !== "power" && p.use !== "ground" && p.net && p.net !== p.name && !alias.has(p.net)) alias.set(p.net, p.name);
  const nn = (n: string) => alias.get(n) ?? n;
  const add = (layer: LayerName, b: Box, net: string | undefined, role: LayoutRect["role"]) => {
    shapes.push({ id: `s${sid++}`, layer, x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, ...(net ? { net: nn(net) } : {}), role });
  };
  // standard cells
  const library: Record<string, LayoutCell> = {};
  const refs: LayoutRef[] = [];
  const pinsOf = new Map<string, Record<string, string>>();
  for (const i of design.netlist.instances) pinsOf.set(i.name, i.pins);
  for (const i of design.instances) if (i.pins) pinsOf.set(i.name, i.pins);
  for (const inst of [...design.instances].sort((a, b) => cmp(a.name, b.name))) {
    if (!inst.placed) continue;
    const m: StdCellMaster | undefined = masters.get(inst.cell);
    if (!m) throw new Error(`${inst.name} uses ${inst.cell}, which the library does not have. Place the design with the package's library.`);
    if (!library[m.name]) library[m.name] = stdCellLayoutCell(m, context.lib, pdk, rules);
    const nets: Record<string, string> = {};
    const conn = pinsOf.get(inst.name) ?? {};
    for (const p of m.pins) {
      if (p.use === "POWER" || p.name === pg.vddName || p.name === pg.bulkVddName) nets[p.name] = supply;
      else if (p.use === "GROUND" || p.name === pg.vssName || p.name === pg.bulkVssName) nets[p.name] = ground;
      else nets[p.name] = nn(conn[p.name] ?? `${inst.name}_${p.name}_nc`);
    }
    refs.push({ id: inst.name, cell: m.name, ...orientedRef(inst.orientation, inst.x, inst.y, m.width, m.height), nets });
  }
  // power
  const grid = design.powerGrid;
  if (grid) {
    for (const r of grid.rails) add(r.layer, r, r.net, "rail");
    for (const s of grid.straps) add(s.layer, s, s.net, "strap");
    const defs = new Map(grid.viaDefs.map((d) => [d.name, d]));
    for (const v of grid.vias) {
      const d = defs.get(v.via);
      if (!d) continue;
      for (const r of d.rects) add(r.layer, { x1: r.x1 + v.x, y1: r.y1 + v.y, x2: r.x2 + v.x, y2: r.y2 + v.y }, v.net, LAYER[r.layer]?.kind === "cut" ? "via" : "route");
    }
  }
  // pin access
  const table = context.pinAccess;
  const rowY = new Map(design.floorplan.rows.map((r) => [r.index, r.y]));
  (design.pinAccess ?? []).forEach((row, ri) => {
    const y0 = rowY.get(ri) ?? 0;
    for (const ch of row ?? []) {
      const conn = pinsOf.get(ch.instName) ?? {};
      for (const pt of ch.points) {
        const net = conn[pt.pin];
        if (!net) continue;
        if (!pt.direct) add(table?.accessViaLayer ?? cfg.accessViaLayer, { x1: pt.cut.x1, y1: pt.cut.y1 + y0, x2: pt.cut.x2, y2: pt.cut.y2 + y0 }, net, "via");
        add(table?.firstRouteLayer ?? cfg.firstRouteLayer, { x1: pt.pad.x1, y1: pt.pad.y1 + y0, x2: pt.pad.x2, y2: pt.pad.y2 + y0 }, net, "route");
      }
    }
  });
  // wiring: routed nets, then the FIXED trunks
  const wiring = new Map<string, { segments: RouteResult["nets"][number]["segments"]; vias: RouterVia[] }>();
  for (const g of route.nets) wiring.set(g.net, { segments: [...g.segments], vias: [...g.vias] });
  for (const f of liveFixedRoutes(design, route)) {
    const fg = fixedRouteGeometry(f, route.cuts);
    const w = wiring.get(f.net) ?? (wiring.set(f.net, { segments: [], vias: [] }), wiring.get(f.net)!);
    w.segments.push(...fg.segments);
    w.vias.push(...fg.vias);
  }
  for (const net of [...wiring.keys()].sort(cmp)) for (const s of routedNetShapes(wiring.get(net)!, route.layers, route.cuts)) add(s.layer, s.box, net, s.kind === "cut" ? "via" : "route");
  // pins
  const pins: LayoutPin[] = [];
  const signalPorts = design.netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  for (const io of [...design.floorplan.pins].sort((a, b) => cmp(a.name, b.name))) {
    add(io.layer, io.box, io.net, "route");
    pins.push({ name: io.name, net: nn(io.net), layer: io.layer, ...io.box });
  }
  for (const net of [supply, ground]) {
    const strap = grid?.straps.filter((s) => s.net === net).sort((a, b) => metalIndex(b.layer) - metalIndex(a.layer) || a.x1 - b.x1 || a.y1 - b.y1)[0] ?? grid?.rails.find((r) => r.net === net);
    if (strap) pins.push({ name: net, net, layer: strap.layer, x1: strap.x1, y1: strap.y1, x2: strap.x2, y2: strap.y2 });
  }
  const die = design.floorplan.die;
  const ports = [...signalPorts.map((p) => p.name), supply, ground];
  const notes = [`Hardened digital block: ${refs.length} standard cells, ${route.nets.length} routed nets.`];
  let frame: Box = { x1: die.x1, y1: die.y1, x2: die.x2, y2: die.y2 };
  let extraGds: ExtraGdsShape[] | undefined;
  if (iso) {
    const ring = drawIsolationRing(design, context, iso, rules);
    for (const r of ring.shapes) add(r.layer, r, r.net, r.role);
    pins.push(...ring.pins);
    for (const p of ring.pins) if (!ports.includes(p.net)) ports.push(p.net);
    extraGds = ring.extraGds;
    frame = ring.frame;
    notes.push(`Ground ${ground} isolated in deep N-well, sealed by an N-well ring on ${iso.tieNet}${iso.subRing ? ` and a substrate ring on ${iso.parentGroundNet}` : ""}.`);
  }
  add("BOUNDARY" as LayerName, frame, undefined, "cell");
  return {
    name: opts.name ?? design.name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports,
    bbox: frame,
    rules,
    notes,
    refs,
    library,
    ...(extraGds ? { extraGds } : {}),
  };
}

// =====================================================================================
// Deep-N-well isolated ground
// =====================================================================================

/** `true`, or the nets: the N-well ring's tie (default the supply) and the parent's ground (for the substrate ring). */
export type IsolateGroundOption = boolean | { dnwellTieNet?: string; parentGroundNet?: string };

export interface ResolvedIsolation {
  config: PdkIsolationConfig;
  tieNet: string;
  parentGroundNet?: string;
  /** Whether the substrate ring is drawn (the package gives its width and the parent's ground is known). */
  subRing: boolean;
}

/** The isolation the package and the option give, or why it cannot be drawn. */
export function resolveIsolation(context: PnrContext, design: Pick<PnrDesign, "powerGrid">, opt: IsolateGroundOption): ResolvedIsolation | { error: string; fix: string } {
  const cfg = context.lib.config;
  const iso = cfg.isolation;
  if (!iso)
    return {
      error: `${context.pdk.id} declares no deep-N-well isolation rules (layout.stdCells.isolation), so a macro's ground cannot be kept apart from the parent's.`,
      fix: "Harden without isolateGround and name the macro's ground as the parent's, or add layout.stdCells.isolation (dnwellGds, dnwellEnclosureNm, nwellRingWidthNm, nwellRingOverlapNm) to the package.",
    };
  if (!(iso.dnwellEnclosureNm >= 0) || !(iso.nwellRingWidthNm > 0) || !(iso.nwellRingOverlapNm >= 0) || iso.nwellRingOverlapNm >= iso.nwellRingWidthNm)
    return { error: `The package's isolation rules are inconsistent: the N-well ring (${iso.nwellRingWidthNm} nm) must be wider than its overlap of the deep N-well (${iso.nwellRingOverlapNm} nm), and the enclosure (${iso.dnwellEnclosureNm} nm) not negative.`, fix: "Correct layout.stdCells.isolation in the package's pdk.json." };
  const o = typeof opt === "object" ? opt : {};
  const supply = design.powerGrid?.supply ?? cfg.powerGrid.vddName;
  const ground = design.powerGrid?.ground ?? cfg.powerGrid.vssName;
  const tieNet = o.dnwellTieNet ?? iso.tieNet ?? supply;
  if (tieNet === ground) return { error: `The N-well ring cannot be tied to ${ground}, the macro's own ground: the deep N-well would be forward biased.`, fix: `Tie it to the supply (${supply}) or leave dnwellTieNet out.` };
  const parentGroundNet = o.parentGroundNet;
  if (parentGroundNet && (parentGroundNet === supply || parentGroundNet === tieNet)) return { error: `The parent's ground ${parentGroundNet} is also the macro's supply or the ring's tie.`, fix: "Give the parent's ground net, which differs from the macro's supply." };
  return { config: iso, tieNet, ...(parentGroundNet ? { parentGroundNet } : {}), subRing: !!(iso.outerSubRingWidthNm && parentGroundNet && parentGroundNet !== ground) };
}

/**
 * The isolation around the die: the deep N-well (the die grown by `dnwellEnclosureNm`, on the
 * package's GDS layer), the isolated P-well marker over the die, an N-well ring straddling the deep
 * N-well's edge with an N+ tap ring, contacts and metal 1 in it on the tie net (joined to the supply
 * strap by a via stack when the tie is the supply, else a pin of its own), and an optional P+
 * substrate ring outside on the parent's ground (a pin). Returns the shapes, the pins, the GDS-only
 * shapes and the new outline.
 */
function drawIsolationRing(design: PnrDesign, context: PnrContext, iso: ResolvedIsolation, rules: ReturnType<typeof deriveRules>): { shapes: LayoutRect[]; pins: LayoutPin[]; extraGds: ExtraGdsShape[]; frame: Box } {
  const cfg = context.lib.config;
  const c = iso.config;
  const die = design.floorplan.die;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const up = (v: number) => Math.ceil(v / grid) * grid;
  const grow = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });
  const g = new Builder(rules);
  const lam = rules.lambda;
  const w = guardRingWidth(rules);
  const wellEnc = g.enc("DIFF", "NWELL", lam, "tap");
  const dnw = grow(die, up(c.dnwellEnclosureNm));
  const nwIn = grow(dnw, -up(c.nwellRingOverlapNm));
  const ringW = up(Math.max(c.nwellRingWidthNm, w + 2 * wellEnc, rules.minWidth.NWELL ?? 0));
  const nwOut = grow(nwIn, ringW);
  const tieNet = iso.tieNet;
  for (const s of [
    { x1: nwOut.x1, y1: nwOut.y1, x2: nwOut.x2, y2: nwIn.y1 },
    { x1: nwOut.x1, y1: nwIn.y2, x2: nwOut.x2, y2: nwOut.y2 },
    { x1: nwOut.x1, y1: nwIn.y1, x2: nwIn.x1, y2: nwIn.y2 },
    { x1: nwIn.x2, y1: nwIn.y1, x2: nwOut.x2, y2: nwIn.y2 },
  ]) g.r("NWELL", s.x1, s.y1, s.x2, s.y2, tieNet, "well");
  const tapIn = grow(nwIn, up((ringW - w) / 2));
  ringOf(g, tapIn, w, "NIMP", tieNet);
  let frame = nwOut;
  const pins: LayoutPin[] = [];
  const ringPin = (net: string, inner: Box) => {
    // the ring's left side, on metal 1
    pins.push({ name: net, net, layer: "MET1", x1: inner.x1 - w, y1: inner.y1, x2: inner.x1, y2: inner.y2 });
  };
  const supply = design.powerGrid?.supply ?? cfg.powerGrid.vddName;
  const added: LayoutRect[] = [];
  if (tieNet === supply) {
    // join the ring to the supply: its top strap (or rail) carried out to the ring, a via stack down to metal 1
    const grid0 = design.powerGrid;
    const straps = (grid0?.straps ?? []).filter((s) => s.net === supply).sort((a, b) => metalIndex(b.layer) - metalIndex(a.layer) || a.x1 - b.x1 || a.y1 - b.y1);
    const s = straps[0] ?? grid0?.rails.find((r) => r.net === supply);
    if (s) {
      const vertical = s.y2 - s.y1 >= s.x2 - s.x1;
      const stackW = Math.min(vertical ? s.x2 - s.x1 : s.y2 - s.y1, w);
      if (vertical) {
        const cx = Math.round((s.x1 + s.x2) / 2 / grid) * grid, cy = Math.round((tapIn.y1 - w / 2) / grid) * grid;
        g.r(s.layer, s.x1, tapIn.y1 - w, s.x2, s.y2, supply, "strap");
        pushViaStack(added, cx, cy, "MET1", s.layer, supply, rules, grid, { width: stackW });
      } else {
        const cx = Math.round((tapIn.x1 - w / 2) / grid) * grid, cy = Math.round((s.y1 + s.y2) / 2 / grid) * grid;
        g.r(s.layer, tapIn.x1 - w, s.y1, s.x2, s.y2, supply, "strap");
        pushViaStack(added, cx, cy, "MET1", s.layer, supply, rules, grid, { width: stackW });
      }
    } else ringPin(tieNet, tapIn);
  } else ringPin(tieNet, tapIn);
  if (iso.subRing && iso.parentGroundNet) {
    const ie = g.enc("DIFF", "PIMP", 2 * lam, "tap");
    const gap = up(Math.max(wellEnc, rules.minSpacing.NWELL ?? 0, 4 * lam, ie));
    const subIn = grow(nwOut, gap);
    const sw = up(Math.max(c.outerSubRingWidthNm ?? 0, w));
    ringOf(g, subIn, sw, "PIMP", iso.parentGroundNet);
    ringPin(iso.parentGroundNet, { ...subIn, x1: subIn.x1 - sw + w });
    frame = grow(subIn, sw + ie);
  }
  const shapes = [...g.shapes, ...added].map(({ device: _d, ...r }) => r);
  const all = [frame, ...shapes];
  frame = { x1: Math.min(...all.map((b) => b.x1)), y1: Math.min(...all.map((b) => b.y1)), x2: Math.max(...all.map((b) => b.x2)), y2: Math.max(...all.map((b) => b.y2)) };
  const extraGds: ExtraGdsShape[] = [{ name: "DNWELL", gds: [c.dnwellGds[0], c.dnwellGds[1]], ...dnw, net: tieNet }];
  if (c.pwellGds) extraGds.push({ name: "PWELL", gds: [c.pwellGds[0], c.pwellGds[1]], ...nwIn });
  return { shapes, pins, extraGds, frame };
}

/** ANTENNAGATEAREA / ANTENNADIFFAREA per cell and pin of a standard-cell LEF (µm², summed). */
export function lefPinAntennaAreas(lefText: string): Map<string, Map<string, { gate?: number; diff?: number }>> {
  const out = new Map<string, Map<string, { gate?: number; diff?: number }>>();
  let cell: string | null = null, pin: string | null = null;
  for (const raw of lefText.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    let m: RegExpExecArray | null;
    if ((m = /^MACRO\s+(\S+)/.exec(line))) {
      cell = m[1];
      pin = null;
    } else if ((m = /^PIN\s+(\S+)/.exec(line))) pin = m[1];
    else if (cell && pin && (m = /^END\s+(\S+)/.exec(line)) && m[1] === pin) pin = null;
    else if (cell && pin && (m = /^ANTENNA(GATE|DIFF)AREA\s+([0-9.eE+-]+)/.exec(line))) {
      let per = out.get(cell);
      if (!per) out.set(cell, (per = new Map<string, { gate?: number; diff?: number }>()));
      let e = per.get(pin);
      if (!e) per.set(pin, (e = {}));
      const v = Number(m[2]);
      if (m[1] === "GATE") e.gate = r6((e.gate ?? 0) + v);
      else e.diff = r6((e.diff ?? 0) + v);
    }
  }
  return out;
}

export interface MacroAssemblyOptions {
  name?: string;
  timing: PnrTiming;
  /** The package's standard-cell CDL (pin order for the powered CDL). */
  cdl?: string;
  /** The standard-cell LEF text, for the cells' pin antenna areas. */
  cellLef?: string;
  /** The wiring the STA used (else extracted again). */
  nets?: StaNetRc[];
  toolchain?: Partial<MacroToolchain>;
  warnings?: string[];
  signoff?: Partial<MacroManifest["signoff"]>;
  /** Isolate the macro's ground in deep N-well (the package's `layout.stdCells.isolation`). */
  isolateGround?: IsolateGroundOption;
  /**
   * Write the fast event-driven XSPICE model of the block (`emitXspiceDigitalSubckt`) beside the
   * behavioural files: `true`, or its options (the Liberty defaults to the TT corner's first library).
   */
  xspice?: boolean | XspiceCosimOptions;
}

export interface HardenedMacro {
  layout: LayoutCell;
  files: MacroFiles;
  spef: string;
  manifest: MacroManifest;
  lefMacro: LefMacro;
  /** The XSPICE co-simulation model, when asked for (also `files.xspice`). */
  xspice?: XspiceCosimResult;
}

const libNum = (v: number) => Number(v.toPrecision(6)).toString();

/** The package's cells with no logic (taps, end caps, fillers, decaps, the antenna diode): the XSPICE model leaves them out. */
function physicalCellsOf(cfg: PnrContext["lib"]["config"]): string[] {
  return [cfg.tapCell, cfg.endcapLeft, cfg.endcapRight, cfg.antennaDiodeCell, ...cfg.fillCells, ...cfg.decapCells].filter((c): c is string => !!c);
}

/**
 * The macro's files from the routed design: the layout (`buildHardenedLayout`), its GDS with every
 * standard cell kept as the foundry's structure, an abstract LEF (CLASS BLOCK: the outline, every
 * port with its metal and its antenna gate and diffusion areas, the supply and ground on the
 * straps, the routing metals obstructed, the N-well halo noted), the powered CDL, an interface
 * Liberty model (pin directions and capacitances at each corner's typical library, the clock, the
 * supply and ground as pg_pins), the SPEF at TT, and the manifest with the content hash.
 */
export function assembleHardenedMacro(design: PnrDesign, context: PnrContext, route: RouteResult, opts: MacroAssemblyOptions): HardenedMacro {
  const pdk = context.pdk;
  const cfg = context.lib.config;
  const name = opts.name ?? design.name;
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) throw new Error(`"${name}" is not a cell name the GDS, LEF and CDL can all carry. Use letters, digits and underscores, starting with a letter.`);
  const iso = opts.isolateGround ? resolveIsolation(context, design, opts.isolateGround) : null;
  if (iso && "error" in iso) throw new Error(`${iso.error} ${iso.fix}`);
  const layout = buildHardenedLayout(design, context, route, { name, ...(opts.isolateGround ? { isolateGround: opts.isolateGround } : {}) });
  const supply = design.powerGrid?.supply ?? cfg.powerGrid.vddName, ground = design.powerGrid?.ground ?? cfg.powerGrid.vssName;
  // GDS: hierarchy kept, every standard cell the foundry's own structure
  const gds = exportGds(layout, { pdk, libName: name });
  // LEF
  const die = design.floorplan.die;
  // the macro's outline: the die, or the isolation rings around it
  const frame = layout.bbox;
  const lefLayer = (l: LayerName) => pdk.layout?.layers?.[l]?.name ?? l;
  const rect = (l: LayerName, b: Box): LefRect => ({ layer: lefLayer(l), x1: (b.x1 - frame.x1) / 1000, y1: (b.y1 - frame.y1) / 1000, x2: (b.x2 - frame.x1) / 1000, y2: (b.y2 - frame.y1) / 1000 });
  const ports = design.netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  const clockPorts = new Set<string>();
  {
    const sdc = typeof opts.timing.sdc === "string" ? parseSdc(opts.timing.sdc, { ports: design.netlist.ports, design: design.netlist.name }) : opts.timing.sdc;
    for (const c of sdc.clocks) for (const s of c.sources) clockPorts.add(s);
  }
  const lefPins: LefPin[] = [];
  for (const p of [...ports].sort((a, b) => cmp(a.name, b.name))) {
    const io = design.floorplan.pins.find((q) => q.name === p.name);
    if (!io) continue;
    lefPins.push({ name: p.name, direction: p.direction === "input" ? "INPUT" : p.direction === "output" ? "OUTPUT" : "INOUT", use: clockPorts.has(p.name) ? "CLOCK" : "SIGNAL", ports: [rect(io.layer, io.box)] });
  }
  for (const [net, use] of [[supply, "POWER"], [ground, "GROUND"]] as const) {
    const straps = (design.powerGrid?.straps ?? []).filter((s) => s.net === net);
    const top = straps.length ? Math.max(...straps.map((s) => metalIndex(s.layer))) : -1;
    const list = top >= 0 ? straps.filter((s) => metalIndex(s.layer) === top) : (design.powerGrid?.rails ?? []).filter((r) => r.net === net);
    lefPins.push({ name: net, direction: "INOUT", use, shape: "ABUTMENT", ports: list.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1).map((s) => rect(s.layer, s)) });
  }
  // the isolation rings' own pins: the N-well ring's tie (when not the supply), the substrate ring's ground
  const extraPins = layout.pins.filter((p) => p.net !== supply && p.net !== ground && !ports.some((q) => q.name === p.name));
  for (const p of extraPins) lefPins.push({ name: p.net, direction: "INOUT", use: iso && !("error" in iso) && p.net === iso.parentGroundNet ? "GROUND" : "POWER", ports: [rect(p.layer, p)] });
  const obsLayers = METAL_STACK.filter((l) => metalIndex(l) >= metalIndex(cfg.pinAccessLayer) && metalIndex(l) <= metalIndex(design.floorplan.maxRouteLayer));
  const lefMacro: LefMacro = {
    name,
    cellClass: "BLOCK",
    foreign: name,
    origin: { x: 0, y: 0 },
    size: { width: (frame.x2 - frame.x1) / 1000, height: (frame.y2 - frame.y1) / 1000 },
    symmetry: ["X", "Y"],
    pins: lefPins,
    obs: obsLayers.map((l) => rect(l, frame)),
  };
  // antenna areas per port: the gates the port's net reaches inside, the diodes on it
  const cellAnt = opts.cellLef ? lefPinAntennaAreas(opts.cellLef) : new Map<string, Map<string, { gate?: number; diff?: number }>>();
  const antenna = new Map<string, { gate: number; diff: number }>();
  const pinsOf: { cell: string; pins: Record<string, string> }[] = [...design.netlist.instances.map((i) => ({ cell: i.cell, pins: i.pins })), ...design.instances.filter((i) => i.pins).map((i) => ({ cell: i.cell, pins: i.pins! }))];
  for (const p of ports) {
    const net = p.net ?? p.name;
    let gate = 0, diff = 0;
    for (const i of pinsOf)
      for (const [pin, n] of Object.entries(i.pins)) {
        if (n !== net) continue;
        const a = cellAnt.get(i.cell)?.get(pin);
        gate += a?.gate ?? 0;
        diff += a?.diff ?? 0;
      }
    antenna.set(p.name, { gate: r6(gate), diff: r6(diff) });
  }
  let lef = formatLef([lefMacro]);
  lef = lef.replace(/^( {2}PIN (\S+)\n {4}DIRECTION [A-Z]+ ;\n {4}USE [A-Z]+ ;\n)/gm, (all: string, _h: string, pin: string) => {
    const a = antenna.get(pin);
    if (!a) return all;
    const extra = [...(a.gate > 0 ? [`    ANTENNAGATEAREA ${a.gate} ;`] : []), ...(a.diff > 0 ? [`    ANTENNADIFFAREA ${a.diff} ;`] : [])];
    return all + (extra.length ? extra.join("\n") + "\n" : "");
  });
  const isolated = iso && !("error" in iso) ? iso : null;
  // the deep N-well's own spacing to other wells, past what the rings already add to the outline
  const ringNm = Math.min(die.x1 - frame.x1, die.y1 - frame.y1, frame.x2 - die.x2, frame.y2 - die.y2);
  const dnwToFrameNm = isolated ? ringNm - isolated.config.dnwellEnclosureNm : 0;
  const haloNm = Math.max(cfg.nwellHaloNm, isolated ? (isolated.config.dnwellSpacingNm ?? 0) - dnwToFrameNm : 0);
  const haloUm = haloNm / 1000;
  lef = lef.replace(
    `MACRO ${name}\n`,
    `# N-well halo ${haloUm} um: another block's N-well keeps that far from this outline (macro.json nwellHaloUm).\n` +
      (isolated ? `# Isolated ground: ${ground} in deep N-well, ring tied to ${isolated.tieNet}${isolated.parentGroundNet ? `, parent ground ${isolated.parentGroundNet}` : ""}, ring halo ${ringNm / 1000} um (macro.json isolatedGround).\n` : "") +
      `MACRO ${name}\n`,
  );
  // powered CDL (the isolation rings' pins added to the subcircuit: nets with no device of their own)
  let cdl = emitPoweredCdl(design, context, { ...(opts.cdl ? { cdl: opts.cdl } : {}), name });
  if (extraPins.length) cdl = cdl.replace(new RegExp(`^(\\.SUBCKT ${name} [^\\n]*)`, "m"), (l: string) => `${l} ${extraPins.map((p) => p.net).join(" ")}`);
  // Liberty: the interface at each corner's first library (capacitance of the pins a port drives inside)
  const tt = opts.timing.corners.find((c) => /tt|typ/i.test(c.name)) ?? opts.timing.corners[0];
  const libCells = new Map<string, LibertyLibrary["cells"][number]>();
  for (const l of tt?.libraries ?? []) for (const c of l.cells) if (!libCells.has(c.name)) libCells.set(c.name, c);
  const nets = opts.nets ?? extractRoutedNetRcs(design, context, route);
  const wireCap = new Map(nets.map((n) => [n.net, Object.values(n.caps ?? {}).reduce((a, c) => a + c, 0) + (n.segments ?? []).reduce((a, s) => a + (s.cap ?? 0), 0)]));
  const area = r6(((die.x2 - die.x1) * (die.y2 - die.y1)) / 1e6);
  const libLines = [
    `library (${name}_lib) {`,
    `  delay_model : table_lookup;`,
    `  time_unit : "1ns";`,
    `  voltage_unit : "1V";`,
    `  current_unit : "1mA";`,
    `  capacitive_load_unit (1, pf);`,
    `  pulling_resistance_unit : "1kohm";`,
    `  leakage_power_unit : "1nW";`,
    `  cell (${name}) {`,
    `    area : ${area};`,
    `    interface_timing : true;`,
    `    pg_pin (${supply}) { pg_type : primary_power; voltage_name : ${supply}; }`,
    `    pg_pin (${ground}) { pg_type : primary_ground; voltage_name : ${ground}; }`,
    ...extraPins.map((p) => (p.net === isolated?.parentGroundNet ? `    pg_pin (${p.net}) { pg_type : primary_ground; voltage_name : ${p.net}; }` : `    pg_pin (${p.net}) { pg_type : nwell; voltage_name : ${p.net}; }`)),
  ];
  for (const p of [...ports].sort((a, b) => cmp(a.name, b.name))) {
    const net = p.net ?? p.name;
    if (p.direction === "input") {
      let c = wireCap.get(net) ?? 0;
      for (const i of design.netlist.instances)
        for (const [pin, n] of Object.entries(i.pins)) if (n === net) c += libCells.get(i.cell)?.pins.find((q) => q.name === pin && q.direction === "input")?.capacitance ?? 0;
      libLines.push(`    pin (${p.name}) { direction : input; capacitance : ${libNum(c)};${clockPorts.has(p.name) ? " clock : true;" : ""} }`);
    } else {
      let drv: string | undefined;
      for (const i of design.netlist.instances)
        for (const [pin, n] of Object.entries(i.pins)) if (n === net && libCells.get(i.cell)?.pins.find((q) => q.name === pin)?.direction === "output") drv = i.cell;
      const maxCap = drv ? libCells.get(drv)?.pins.find((q) => q.direction === "output")?.maxCapacitance : undefined;
      libLines.push(`    pin (${p.name}) { direction : output;${maxCap !== undefined ? ` max_capacitance : ${libNum(maxCap)};` : ""} }`);
    }
  }
  libLines.push("  }", "}", "");
  const lib = libLines.join("\n");
  // SPEF at the typical corner
  const spef = emitSpef({ netlist: design.netlist, libraries: tt?.libraries ?? [], nets, ...(tt?.rcScale ? { rcScale: tt.rcScale } : {}) });
  const files: MacroFiles = { gds, lef, cdl, lib };
  let xspice: XspiceCosimResult | undefined;
  if (opts.xspice) {
    const xo = typeof opts.xspice === "object" ? opts.xspice : {};
    const liberty = xo.liberty ?? tt?.libraries ?? [];
    xspice = emitXspiceDigitalSubckt(design.netlist, liberty, {
      ...xo,
      name: xo.name ?? name,
      supplyPorts: xo.supplyPorts ?? { power: supply, ground },
      extraPorts: xo.extraPorts ?? extraPins.map((p) => p.net),
      physicalCells: [...new Set([...(xo.physicalCells ?? []), ...physicalCellsOf(cfg)])],
    });
    files.xspice = xspice.subckt;
  }
  const cellCounts: Record<string, number> = {};
  for (const i of [...design.instances].sort((a, b) => cmp(a.name, b.name))) if (i.placed) cellCounts[i.cell] = (cellCounts[i.cell] ?? 0) + 1;
  const qualified = new Set(cfg.qualifiedCells);
  const unqualifiedCells = Object.keys(cellCounts).filter((c) => !qualified.has(c)).sort(cmp);
  const warnings = [...(opts.warnings ?? [])];
  if (unqualifiedCells.length) warnings.push(`${name} uses ${unqualifiedCells.length} standard cell${unqualifiedCells.length > 1 ? "s" : ""} the package has not qualified (${unqualifiedCells.slice(0, 8).join(", ")}${unqualifiedCells.length > 8 ? ", …" : ""}): LVS runs without per-cell foundry-finding records. Qualify them (Phase 0) or mark them dont_use.`);
  const macroPorts: MacroPort[] = parseLef(lef)
    .find((m) => m.name === name)!
    .pins.map((p) => {
      const a = antenna.get(p.name);
      return { name: p.name, direction: p.direction, use: p.use, ...(a && a.gate > 0 ? { antennaGateArea: a.gate } : {}), ...(a && a.diff > 0 ? { antennaDiffArea: a.diff } : {}) };
    });
  const manifest: MacroManifest = {
    schemaVersion: MACRO_SCHEMA_VERSION,
    cellName: name,
    pdkId: pdk.id,
    origin: "hardened",
    contentHash: computeMacroContentHash(files),
    toolchain: {
      appVersion: opts.toolchain?.appVersion ?? "dev",
      yosysAddonSha256: opts.toolchain?.yosysAddonSha256 ?? null,
      cellLibraryHash: opts.toolchain?.cellLibraryHash ?? context.lib.cellLibraryHash ?? null,
      pinAccessTableHash: opts.toolchain?.pinAccessTableHash ?? context.pinAccess?.hash ?? null,
    },
    bboxUm: [0, 0, (frame.x2 - frame.x1) / 1000, (frame.y2 - frame.y1) / 1000],
    nwellHaloUm: haloUm,
    powerNet: supply,
    groundNet: ground,
    ports: macroPorts,
    cellCounts,
    unqualifiedCells,
    warnings,
    signoff: {
      usePerCellSignoffRecords: unqualifiedCells.length === 0,
      drc: opts.signoff?.drc ?? "unchecked",
      lvs: opts.signoff?.lvs ?? "unchecked",
      note: opts.signoff?.note ?? "Run the package's DRC and LVS decks on the macro (hierarchical, every standard cell kept as the foundry's structure).",
    },
    ...(isolated ? { isolatedGround: { dnwellTieNet: isolated.tieNet, ...(isolated.parentGroundNet ? { parentGroundNet: isolated.parentGroundNet } : {}), ringHaloUm: ringNm / 1000 } } : {}),
    ...(xspice ? { xspiceModelFile: `${name}.xspice.cir` } : {}),
  };
  return { layout, files, spef, manifest, lefMacro, ...(xspice ? { xspice } : {}) };
}

// =====================================================================================
// The whole chain
// =====================================================================================

export interface HardenOptions {
  /** The block: Yosys `write_json` output, or an already mapped netlist. */
  netlist: string | YosysJson | StaNetlist;
  context: PnrContext;
  timing: PnrTiming;
  /** Macro and top cell name (default the netlist's). */
  name?: string;
  floorplan?: FloorplanOptions;
  maxBinDensity?: number;
  clock?: { clockPort?: string; maxFanout?: number };
  repair?: Omit<RepairOptions, "timing">;
  route?: Omit<RouteOptions, "onlyNets" | "previous">;
  /** Antenna diodes on every input port (default true when the package names a diode cell). */
  portAntennaDiodes?: boolean;
  /** The post-route ECO (default true). */
  enableEco?: boolean;
  eco?: Omit<EcoLoopOptions, "timing" | "enableEco" | "route">;
  /** Stop after placement, clock tree and pre-route repair (the M1a flow): no routing, no files. */
  m1aMode?: boolean;
  /** The package's standard-cell CDL and LEF (pin order, antenna areas). */
  cdl?: string;
  cellLef?: string;
  /** Liberty for the equivalence check's function test (default the TT corner's first library). */
  liberty?: LibertyLibrary;
  toolchain?: Partial<MacroToolchain>;
  /**
   * Keep the macro's ground apart from the parent's: a deep N-well under the block sealed by an
   * N-well ring (and a substrate ring on the parent's ground when the package gives its width).
   * Refused on a package without `layout.stdCells.isolation`.
   */
  isolateGround?: IsolateGroundOption;
  /** Also write the block's event-driven XSPICE model (`files.xspice`, manifest `xspiceModelFile`). */
  xspice?: boolean | XspiceCosimOptions;
}

export interface HardenStep {
  step: string;
  detail: string;
}

export interface HardenResult {
  ok: boolean;
  /** What failed and what to do (ok false). */
  error?: { step: string; reason: string; fix: string };
  design: PnrDesign;
  pre: StaNetlist;
  route?: RouteResult;
  eco?: EcoLoopResult;
  equivalence?: EquivalenceResult;
  /** Pre-route timing (M1a) or sign-off timing on the routed wiring. */
  sta: StaResult;
  macro?: HardenedMacro;
  /** IEEE 1497 SDF 3.0 of the routed wiring (FF:TT:SS triplets), written beside the macro's SPEF. */
  sdf?: string;
  steps: HardenStep[];
  warnings: string[];
}

/**
 * Hardens a block from Yosys JSON to a macro: floorplan, power grid, placement, clock tree,
 * pre-route repair, port antenna diodes, fillers, routing, the bounded ECO loop, the structural
 * equivalence of the routed netlist against the synthesised one, and the macro's files. A step
 * that cannot finish ends the run with `ok: false` and what to do; `m1aMode` stops before routing.
 */
export function hardenDigitalBlock(opts: HardenOptions): HardenResult {
  const ctx = opts.context;
  const steps: HardenStep[] = [];
  const warnings: string[] = [];
  const pre: StaNetlist = typeof opts.netlist === "object" && "instances" in opts.netlist ? opts.netlist : parseYosysJsonNetlist(opts.netlist as string | YosysJson, ctx.lib);
  steps.push({ step: "netlist", detail: `${pre.instances.length} cells, ${pre.ports.length} ports` });
  const fp = planFloorplan(pre, ctx, opts.floorplan ?? {});
  steps.push({ step: "floorplan", detail: `${(fp.floorplan.die.x2 - fp.floorplan.die.x1) / 1000} x ${(fp.floorplan.die.y2 - fp.floorplan.die.y1) / 1000} um, ${fp.floorplan.rows.length} rows, up to ${fp.floorplan.maxRouteLayer}` });
  const pg = buildPowerGrid(fp, ctx);
  const placed = placeStandardCells(pg, ctx, { maxBinDensity: opts.maxBinDensity ?? 0.75 });
  steps.push({ step: "placement", detail: `${placed.design.instances.filter((i) => i.placed).length} instances` });
  const cts = synthesizeClockTree(placed.design, ctx, { ...(opts.clock ?? {}), timing: opts.timing });
  steps.push({ step: "clock tree", detail: `${cts.buffers.length} buffers, depth ${cts.depth}, skew ${cts.skewBoundNs} ns` });
  const rep = repairPreRoute(cts.design, ctx, { ...(opts.repair ?? {}), timing: opts.timing });
  warnings.push(...rep.warnings);
  steps.push({ step: "repair", detail: `${rep.drvBuffers.length} buffers, ${rep.holdCells.length} hold cells` });
  if (opts.isolateGround) {
    const iso = resolveIsolation(ctx, rep.design, opts.isolateGround);
    if ("error" in iso) return { ok: false, error: { step: "isolation", reason: iso.error, fix: iso.fix }, design: rep.design, pre, sta: rep.sta, steps, warnings };
    if (iso.config.outerSubRingWidthNm && !iso.parentGroundNet) warnings.push("The package draws a substrate ring around an isolated macro on the parent's ground, but no parentGroundNet was given: it is left out. Give isolateGround.parentGroundNet to draw it.");
  }
  if (opts.m1aMode) return { ok: true, design: insertFillersAndDecaps(rep.design, ctx), pre, sta: rep.sta, steps, warnings };
  const diodes = insertPortAntennaDiodes(rep.design, ctx, { enabled: opts.portAntennaDiodes !== false });
  warnings.push(...diodes.problems);
  if (diodes.diodes.length) steps.push({ step: "port diodes", detail: diodes.diodes.join(", ") });
  const filled = insertFillersAndDecaps(diodes.design, ctx);
  const fail = (design: PnrDesign, step: string, reason: string, fix: string, extra: Partial<HardenResult> = {}): HardenResult => ({ ok: false, error: { step, reason, fix }, design, pre, sta: rep.sta, steps, warnings, ...extra });
  const route = routeDesign(filled, ctx, opts.route ?? {});
  warnings.push(...route.warnings);
  steps.push({ step: "routing", detail: `${route.routedNets.length} nets, ${route.iterations} iterations, ${route.stats.antennaBreaks} antenna hops, ${route.stats.minAreaPatches} min-area patches` });
  if (!route.complete) return fail(filled, "routing", route.unrouted.map((u) => u.reason).join(" "), route.unrouted[0]?.fix ?? "Lower the utilization, then harden again.", { route });
  const eco = runBoundedEcoLoop(filled, ctx, route, { ...(opts.eco ?? {}), timing: opts.timing, ...(opts.enableEco === false ? { enableEco: false } : {}), ...(opts.route ? { route: opts.route } : {}) });
  steps.push({ step: "eco", detail: eco.passes.map((p) => `pass ${p.iteration}: ${p.violations}`).join(", ") });
  if (!eco.clean) return fail(eco.design, "eco", eco.stopped?.reason ?? "Violations are left after routing.", eco.stopped?.fix ?? "Lower the utilization, then harden again.", { route: eco.route, eco, sta: eco.sta });
  const tt = opts.timing.corners.find((c) => /tt|typ/i.test(c.name)) ?? opts.timing.corners[0];
  const liberty = opts.liberty ?? tt?.libraries[0];
  const equivalence = checkStructuralEquivalence(pre, eco.design, ctx.lib, liberty ? { liberty } : {});
  steps.push({ step: "equivalence", detail: equivalence.equivalent ? `${equivalence.matchedInstances} cells, ${equivalence.matchedNets} nets match` : `${equivalence.errors.length} differences` });
  if (!equivalence.equivalent) return fail(eco.design, "equivalence", equivalence.errors.slice(0, 4).join(" "), "Report this: the flow changed the logic. Harden again with the ECO off to find the step.", { route: eco.route, eco, sta: eco.sta, equivalence });
  const macro = assembleHardenedMacro(eco.design, ctx, eco.route, {
    name: opts.name ?? pre.name,
    timing: opts.timing,
    nets: eco.nets,
    ...(opts.cdl ? { cdl: opts.cdl } : {}),
    ...(opts.cellLef ? { cellLef: opts.cellLef } : {}),
    ...(opts.toolchain ? { toolchain: opts.toolchain } : {}),
    ...(opts.isolateGround ? { isolateGround: opts.isolateGround } : {}),
    ...(opts.xspice ? { xspice: typeof opts.xspice === "object" ? { ...opts.xspice, ...(opts.xspice.liberty || !liberty ? {} : { liberty }) } : liberty ? { liberty } : true } : {}),
    warnings,
  });
  macro.manifest.timing = eco.sta.corners.map((c) => ({ corner: c.corner, setupWnsNs: c.checks.setup.wns, holdWnsNs: c.checks.hold.wns }));
  macro.manifest.equivalence = "structural";
  if (macro.manifest.isolatedGround) steps.push({ step: "isolation", detail: `deep N-well, ring on ${macro.manifest.isolatedGround.dnwellTieNet}, halo ${macro.manifest.isolatedGround.ringHaloUm} um` });
  if (macro.xspice) steps.push({ step: "xspice", detail: `${macro.xspice.counts.instances} cells, ${macro.xspice.counts.skipped} physical cells left out` });
  steps.push({ step: "macro", detail: `${macro.manifest.cellName} ${macro.manifest.contentHash.slice(0, 12)}` });
  let sdf: string | undefined;
  try {
    sdf = emitSdf(eco.design.netlist, opts.timing.corners, eco.nets, {
      sdc: opts.timing.sdc,
      ...(opts.timing.asyncPorts ? { asyncPorts: opts.timing.asyncPorts } : {}),
      ...(opts.timing.clockArrivals ? { clockArrivals: opts.timing.clockArrivals } : {}),
    });
  } catch (e) {
    warnings.push(`The SDF was not written: ${(e as Error).message}`);
  }
  return { ok: true, design: eco.design, pre, route: eco.route, eco, equivalence, sta: eco.sta, macro, ...(sdf !== undefined ? { sdf } : {}), steps, warnings };
}
