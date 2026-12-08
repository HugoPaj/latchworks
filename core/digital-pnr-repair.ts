// Place and route (digital-pnr.ts): pre-route repair
// (fanout, capacitance, slew, hold), setup gate sizing and the post-route ECO insertion.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import { allowedOrientations, type StdCellMaster } from "./digital-stdcell.ts";
import { insertBuffer, type StaNetlist, type StaResult } from "./digital-sta.ts";
import { lookupTable, type LibertyCell, type LibertyLibrary } from "./macro-char.ts";
import { cmp, r6 } from "./digital-util.ts";
import {
  prep,
  master,
  signalPins,
  bufferPins,
  cloneDesign,
  pinPoint,
  assignPinAccess,
  occupancy,
  ecoPlace,
  type PnrInstanceSource,
  type PnrInstance,
  type PnrDesign,
  type PnrContext,
  type Ctx,
} from "./digital-pnr-types.ts";
import { endpointSlacks, timeDesign, type PnrTiming } from "./digital-pnr-timing.ts";
import { insertFillersAndDecaps } from "./digital-pnr-place.ts";

// =====================================================================================
// Pre-route repair
// =====================================================================================

export interface RepairOptions {
  timing: PnrTiming;
  /** Most sinks per net (default 16). */
  maxFanout?: number;
  /** The package's hold margin, a flat derate on top of the clock skew bound (ns, default 0.05). */
  holdMargin?: number;
  /** The clock skew to allow for (ns); default the clock tree's skewBoundNs, else 0. */
  skewBound?: number;
  maxDrvRounds?: number;
  maxHoldRounds?: number;
  repairDrv?: boolean;
  repairHold?: boolean;
  /** Upsize gates on failing setup paths before hold repair (`sizeGatesForSetup`; default true). */
  sizeForSetup?: boolean;
  /** Sizing passes (default 10). */
  maxSizingIterations?: number;
}

export interface HoldRepairEndpoint {
  endpoint: string;
  slackBefore: number;
  slackAfter: number;
  cells: string[];
  /** Padding stopped where one more cell would break setup. */
  limitedBySetup: boolean;
}

export interface RepairResult {
  design: PnrDesign;
  drvBuffers: string[];
  /** Gates upsized for setup, in the order they were changed. */
  resized: GateResize[];
  holdCells: string[];
  /** The margin every hold endpoint was held to, ns. */
  holdMarginNs: number;
  holdEndpoints: HoldRepairEndpoint[];
  sta: StaResult;
  /** What is left: nets above the fanout limit, the STA's design-rule violations, endpoints still under the hold margin. */
  remaining: { fanout: string[]; capacitance: number; transition: number; hold: string[] };
  warnings: string[];
}

function netSinks(netlist: StaNetlist, ctx: Ctx): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const inst of netlist.instances) {
    const m = master(ctx, inst.cell);
    for (const [pin, net] of Object.entries(inst.pins)) {
      const mp = m.pins.find((p) => p.name === pin);
      if (!mp || !mp.signal || mp.direction === "OUTPUT") continue;
      const l = out.get(net) ?? [];
      l.push(`${inst.name}/${pin}`);
      out.set(net, l);
    }
  }
  for (const p of netlist.ports) if (p.direction === "output" && p.use !== "power" && p.use !== "ground") {
    const net = p.net ?? p.name;
    const l = out.get(net) ?? [];
    l.push(p.name);
    out.set(net, l);
  }
  for (const l of out.values()) l.sort(cmp);
  return out;
}

/** Removes an inserted buffer or delay cell: its loads go back to its input net. */
function removeInserted(design: PnrDesign, ctx: Ctx, name: string) {
  const inst = design.netlist.instances.find((i) => i.name === name);
  if (!inst) return;
  const bp = bufferPins(master(ctx, inst.cell));
  const from = inst.pins[bp.input], to = inst.pins[bp.output];
  design.netlist.instances = design.netlist.instances.filter((i) => i.name !== name);
  for (const i of design.netlist.instances) for (const [p, n] of Object.entries(i.pins)) if (n === to) i.pins[p] = from;
  for (const p of design.netlist.ports) if ((p.net ?? p.name) === to) p.net = from;
  design.instances = design.instances.filter((i) => i.name !== name);
}

/**
 * Slew, capacitance and fanout repair, then margin-driven hold repair, on the placed design with
 * wire RC from placement at every corner (`runSta` in repair mode). Nets above `maxFanout` are cut
 * by median bisection into groups, each behind a buffer at its centroid; nets the STA flags for
 * capacitance or transition get a buffer near their sinks. Hold: only endpoints whose worst hold
 * slack over the corners is under the margin (the clock skew bound plus `holdMargin`) get delay
 * cells, one per round in front of the endpoint, and a cell that would break setup at the
 * endpoint is taken out again. Fillers and decaps are taken out first and put back at the end.
 */
export function repairPreRoute(design: PnrDesign, context: PnrContext, opts: RepairOptions): RepairResult {
  const ctx = prep(context);
  const { cfg } = ctx;
  const out = cloneDesign(design);
  const hadFill = out.instances.some((i) => i.source === "fill" || i.source === "decap");
  out.instances = out.instances.filter((i) => i.source !== "fill" && i.source !== "decap");
  const F = opts.maxFanout ?? 16;
  const warnings: string[] = [];
  const clockNets = new Set(out.clockTree?.nets ?? []);
  const drvBuffers: string[] = [];
  const bufCell = cfg.bufferCells.find((c) => ctx.masters.has(c));
  const posOf = (node: string): { x: number; y: number } => {
    const io = out.floorplan.pins.find((p) => p.name === node);
    if (io) return { x: io.x, y: io.y };
    const [inst, pin] = [node.slice(0, node.lastIndexOf("/")), node.slice(node.lastIndexOf("/") + 1)];
    const pi = out.instances.find((i) => i.name === inst)!;
    return pinPoint(ctx, pi, pin);
  };
  const insert = (net: string, sinks: string[], cell: string, prefix: string, source: PnrInstanceSource, occ: [number, number][][], at?: { x: number; y: number }): string => {
    const m = master(ctx, cell);
    const bp = bufferPins(m);
    const before = new Set(out.netlist.instances.map((i) => i.name));
    out.netlist = insertBuffer(out.netlist, { net, sinks, cell, input: bp.input, output: bp.output, name: prefix });
    const added = out.netlist.instances.find((i) => !before.has(i.name))!;
    const pts = sinks.map(posOf);
    const tx = at?.x ?? pts.reduce((a, q) => a + q.x, 0) / pts.length, ty = at?.y ?? pts.reduce((a, q) => a + q.y, 0) / pts.length;
    const pi: PnrInstance = { name: added.name, cell, role: m.role, source, x: 0, y: 0, orientation: "N", row: -1, placed: false, fixed: false };
    out.instances.push(pi);
    ecoPlace(out, ctx, occ, pi, tx, ty);
    return added.name;
  };

  const driverOf = (net: string): string | undefined => {
    const p = out.netlist.ports.find((q) => q.direction === "input" && (q.net ?? q.name) === net);
    if (p) return p.name;
    for (const inst of out.netlist.instances) {
      const m = master(ctx, inst.cell);
      for (const [pin, n] of Object.entries(inst.pins)) if (n === net && m.pins.some((q) => q.name === pin && q.direction === "OUTPUT")) return `${inst.name}/${pin}`;
    }
    return undefined;
  };
  // ---- design rules ----
  let sta = timeDesign(out, ctx, opts.timing);
  if (opts.repairDrv !== false) {
    if (!bufCell) warnings.push("The package lists no buffer cell its library has: fanout, capacitance and slew were not repaired. Add one to layout.stdCells.bufferCells.");
    for (let round = 0; bufCell && round < (opts.maxDrvRounds ?? 4); round++) {
      const sinksOf = netSinks(out.netlist, ctx);
      const todo = new Map<string, "fanout" | "load">();
      for (const net of [...sinksOf.keys()].sort(cmp)) if (!clockNets.has(net) && sinksOf.get(net)!.length > F) todo.set(net, "fanout");
      const netOfPin = (pin: string): string | undefined => {
        if (!pin.includes("/")) {
          const p = out.netlist.ports.find((q) => q.name === pin);
          return p ? (p.net ?? p.name) : undefined;
        }
        const i = pin.lastIndexOf("/");
        return out.netlist.instances.find((x) => x.name === pin.slice(0, i))?.pins[pin.slice(i + 1)];
      };
      for (const v of [...sta.capViolations, ...sta.slewViolations, ...sta.fanoutViolations]) {
        const net = netOfPin(v.pin);
        if (net && !clockNets.has(net) && !todo.has(net)) todo.set(net, "load");
      }
      if (!todo.size) break;
      const occ = occupancy(out, ctx);
      for (const [net, why] of todo) {
        const sinks = sinksOf.get(net) ?? [];
        if (!sinks.length) continue;
        const k = why === "fanout" ? Math.ceil(sinks.length / F) : Math.max(1, Math.ceil(sinks.length / Math.max(2, Math.ceil(F / 2))));
        const groups = partitionNodes(sinks.map((s) => ({ node: s, ...posOf(s) })), Math.max(1, k));
        // one far sink: the buffer halfway along the wire, so each half drives part of it
        const driver = driverOf(net);
        const mid = sinks.length === 1 && driver ? { x: (posOf(driver).x + posOf(sinks[0]).x) / 2, y: (posOf(driver).y + posOf(sinks[0]).y) / 2 } : undefined;
        for (const g of groups) if (g.length) drvBuffers.push(insert(net, g.map((q) => q.node), bufCell, `drv_${net.replace(/[^A-Za-z0-9_]/g, "_")}`, "drv", occ, mid));
      }
      sta = timeDesign(out, ctx, opts.timing);
    }
  }

  // ---- setup: gate sizing (before hold, so the upsized paths are held too) ----
  const resized: GateResize[] = [];
  if (opts.sizeForSetup !== false) {
    const sz = sizeCore(out, ctx, opts.timing, opts.maxSizingIterations ?? 10, sta);
    sta = sz.sta;
    resized.push(...sz.resized);
    warnings.push(...sz.warnings);
  }

  // ---- hold ----
  const skew = opts.skewBound ?? out.clockTree?.skewBoundNs ?? 0;
  const margin = r6(skew + (opts.holdMargin ?? 0.05));
  const holdCells: string[] = [];
  const record = new Map<string, HoldRepairEndpoint>();
  const delayCell = cfg.delayCells.find((c) => ctx.masters.has(c)) ?? bufCell;
  if (opts.repairHold !== false) {
    if (!delayCell) warnings.push("The package lists no delay or buffer cell its library has: hold was not repaired. Add one to layout.stdCells.delayCells.");
    const blocked = new Set<string>();
    for (let round = 0; delayCell && round < (opts.maxHoldRounds ?? 8); round++) {
      const hold = endpointSlacks(sta, "hold");
      const setupBefore = endpointSlacks(sta, "setup");
      const viol = [...hold.entries()].filter(([ep, s]) => s < margin && ep.includes("/") && !blocked.has(ep)).sort((a, b) => cmp(a[0], b[0]));
      if (!viol.length) break;
      const occ = occupancy(out, ctx);
      const added: [string, string][] = [];
      for (const [ep, s] of viol) {
        const i = ep.lastIndexOf("/");
        const net = out.netlist.instances.find((x) => x.name === ep.slice(0, i))?.pins[ep.slice(i + 1)];
        if (!net) continue;
        const name = insert(net, [ep], delayCell, `hold_${ep.slice(0, i).replace(/[^A-Za-z0-9_]/g, "_")}`, "hold", occ);
        added.push([ep, name]);
        const r = record.get(ep) ?? { endpoint: ep, slackBefore: s, slackAfter: s, cells: [], limitedBySetup: false };
        r.cells.push(name);
        record.set(ep, r);
      }
      sta = timeDesign(out, ctx, opts.timing);
      const setupNow = endpointSlacks(sta, "setup");
      let reverted = false;
      for (const [ep, name] of added) {
        const before = setupBefore.get(ep) ?? Infinity, now = setupNow.get(ep) ?? Infinity;
        if (now < 0 && now < before) {
          removeInserted(out, ctx, name);
          const r = record.get(ep)!;
          r.cells = r.cells.filter((c) => c !== name);
          r.limitedBySetup = true;
          blocked.add(ep);
          reverted = true;
        }
      }
      if (reverted) sta = timeDesign(out, ctx, opts.timing);
    }
    const hold = endpointSlacks(sta, "hold");
    for (const r of record.values()) {
      r.slackAfter = r6(hold.get(r.endpoint) ?? r.slackAfter);
      holdCells.push(...r.cells);
    }
  }
  const finalHold = endpointSlacks(sta, "hold");
  const sinksOf = netSinks(out.netlist, ctx);
  const result = out;
  const pa = assignPinAccess(result, ctx);
  let final = pa.design;
  warnings.push(...pa.problems);
  if (hadFill) final = insertFillersAndDecaps(final, context);
  return {
    design: final,
    drvBuffers: drvBuffers.sort(cmp),
    resized,
    holdCells: holdCells.sort(cmp),
    holdMarginNs: margin,
    holdEndpoints: [...record.values()].sort((a, b) => cmp(a.endpoint, b.endpoint)),
    sta,
    remaining: {
      fanout: [...sinksOf.entries()].filter(([n, s]) => !clockNets.has(n) && s.length > F).map(([n]) => n).sort(cmp),
      capacitance: sta.capViolations.length,
      transition: sta.slewViolations.length,
      hold: [...finalHold.entries()].filter(([ep, s]) => s < margin && ep.includes("/")).map(([ep]) => ep).sort(cmp),
    },
    warnings,
  };
}

// =====================================================================================
// Setup gate sizing
// =====================================================================================

export interface GateResize {
  instance: string;
  from: string;
  to: string;
}

export interface SizingOptions {
  /** Most sizing passes (default 10). */
  maxIterations?: number;
}

export interface SizingResult {
  design: PnrDesign;
  resized: GateResize[];
  iterations: number;
  /** Worst setup slack over the corners before and after, ns (null: no setup endpoint). */
  wnsBefore: number | null;
  wnsAfter: number | null;
  sta: StaResult;
  /** Every row got a legal pin-access pattern after the resizes. */
  pinAccessOk: boolean;
  warnings: string[];
}

/** A Liberty output function with spaces, `*` / `+` spellings and redundant outer parentheses taken out. */
function normalizeFunction(f: string): string {
  let s = f.replace(/\s+/g, "").replace(/\*/g, "&").replace(/\+/g, "|");
  for (;;) {
    if (!(s.startsWith("(") && s.endsWith(")"))) return s;
    let depth = 0, wraps = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      if (depth === 0) {
        wraps = false;
        break;
      }
    }
    if (!wraps) return s;
    s = s.slice(1, -1);
  }
}

export function libertyCells(libs: LibertyLibrary[]): Map<string, LibertyCell> {
  const m = new Map<string, LibertyCell>();
  for (const lib of libs) for (const c of lib.cells) if (!m.has(c.name)) m.set(c.name, c);
  return m;
}

/** The logic a combinational cell computes, as a key: its signal pins and each output's normalised function (null: not a sizable gate). */
export function logicKey(m: StdCellMaster, lc: LibertyCell | undefined): string | null {
  if (!lc || lc.ff || lc.latch || lc.clockGatingIntegratedCell || lc.dontUse) return null;
  if (m.role !== "logic" && m.role !== "buffer") return null;
  const pins = signalPins(m).map((p) => `${p.name}:${p.direction}`).sort(cmp);
  const outs = lc.pins.filter((p) => p.direction === "output");
  if (!outs.length || !pins.some((p) => p.endsWith(":INPUT")) || outs.some((p) => !p.function)) return null;
  return `${m.role}|${pins.join(",")}|${outs.map((p) => `${p.name}=${normalizeFunction(p.function!)}`).sort(cmp).join(",")}`;
}

/** A drive measure: the mean cell_rise / cell_fall of the output arcs at the tables' middle slew and last load (smaller is stronger). */
function refDelay(lc: LibertyCell): number {
  let sum = 0, n = 0;
  for (const p of lc.pins)
    for (const t of p.timing)
      for (const tb of [t.cellRise, t.cellFall]) {
        if (!tb.values.length || !tb.values[0].length) continue;
        sum += lookupTable(tb, tb.index1[Math.floor((tb.index1.length - 1) / 2)] ?? 0, tb.index2[tb.index2.length - 1] ?? 0);
        n++;
      }
  return n ? sum / n : Infinity;
}

/**
 * Drive-strength families: cells of the library that compute the same function on the same pins
 * (same signal pins, same normalised Liberty output functions, combinational, not dont_use, with
 * pin-access entries when the context has a table), each family ordered weakest first (larger
 * delay at the reference point, then smaller area, then name). Returns cell -> its family.
 */
export function driveStrengthFamilies(context: PnrContext, libs: LibertyLibrary[]): Map<string, string[]> {
  const ctx = prep(context);
  const lcs = libertyCells(libs);
  const withAccess = ctx.pinAccess ? new Set(ctx.pinAccess.entries.map((e) => e.cell)) : null;
  const groups = new Map<string, string[]>();
  for (const m of ctx.lib.cells) {
    if (withAccess && !withAccess.has(m.name)) continue;
    const key = logicKey(m, lcs.get(m.name));
    if (key) groups.set(key, [...(groups.get(key) ?? []), m.name]);
  }
  const out = new Map<string, string[]>();
  for (const cellsOf of groups.values()) {
    if (cellsOf.length < 2) continue;
    const fam = cellsOf
      .map((c) => ({ c, d: refDelay(lcs.get(c)!), a: lcs.get(c)!.area }))
      .sort((x, y) => y.d - x.d || x.a - y.a || cmp(x.c, y.c))
      .map((x) => x.c);
    for (const c of fam) out.set(c, fam);
  }
  return out;
}

/** Changes a placed instance's cell and puts it back on legal sites: in its own gap when the wider cell fits there, else the nearest free sites. Returns the undo. */
function resizeInstance(design: PnrDesign, ctx: Ctx, name: string, cell: string): () => void {
  const ni = design.netlist.instances.find((i) => i.name === name)!;
  const pi = design.instances.find((i) => i.name === name)!;
  const was = { cell: pi.cell, role: pi.role, x: pi.x, y: pi.y, row: pi.row, orientation: pi.orientation, placed: pi.placed };
  const oldW = master(ctx, pi.cell).width;
  const m = master(ctx, cell);
  ni.cell = cell;
  pi.cell = cell;
  pi.role = m.role;
  pi.placed = false;
  const occ = occupancy(design, ctx);
  const row = design.floorplan.rows.find((r) => r.index === was.row);
  let done = false;
  if (row && was.placed) {
    let start = design.floorplan.core.x1, end = design.floorplan.core.x2;
    for (const [a, b] of occ[row.index]) {
      if (b <= was.x) start = Math.max(start, b);
      else if (a >= was.x + oldW) {
        end = Math.min(end, a);
        break;
      }
    }
    const snapDown = (x: number) => row.x + Math.floor((x - row.x) / ctx.siteW) * ctx.siteW;
    const snapUp = (x: number) => row.x + Math.ceil((x - row.x) / ctx.siteW) * ctx.siteW;
    const lo = snapUp(start), hi = snapDown(end - m.width);
    const o = allowedOrientations(m).includes(was.orientation) ? was.orientation : allowedOrientations(m).includes(row.orientation) ? row.orientation : null;
    if (o && lo <= hi) {
      pi.x = Math.min(Math.max(row.x + Math.round((was.x - (m.width - oldW) / 2 - row.x) / ctx.siteW) * ctx.siteW, lo), hi);
      pi.orientation = o;
      pi.placed = true;
      done = true;
    }
  }
  if (!done) ecoPlace(design, ctx, occ, pi, was.x + oldW / 2, was.y + ctx.rowH / 2);
  return () => {
    ni.cell = was.cell;
    Object.assign(pi, was);
  };
}

function sizeCore(out: PnrDesign, ctx: Ctx, timing: PnrTiming, maxIterations: number, sta0?: StaResult): { sta: StaResult; resized: GateResize[]; iterations: number; wnsBefore: number | null; warnings: string[] } {
  const libs = timing.corners.flatMap((c) => c.libraries);
  const fam = driveStrengthFamilies(ctx, libs);
  let sta = sta0 ?? timeDesign(out, ctx, timing);
  const wns = (s: StaResult) => s.worst.setup?.slack ?? Infinity;
  const wnsBefore = sta.worst.setup ? sta.worst.setup.slack : null;
  const resized: GateResize[] = [];
  const warnings: string[] = [];
  let it = 0;
  if (!fam.size) return { sta, resized, iterations: 0, wnsBefore, warnings };
  const stronger = (cell: string): string | null => {
    const f = fam.get(cell);
    if (!f) return null;
    const i = f.indexOf(cell);
    return i >= 0 && i + 1 < f.length ? f[i + 1] : null;
  };
  for (; it < maxIterations && wns(sta) < 0; it++) {
    const w = sta.worst.setup!;
    const path = sta.corners.find((c) => c.corner === w.corner)?.checks.setup.paths.find((p) => p.endpoint === w.endpoint);
    if (!path) break;
    const cands: { inst: string; to: string; delay: number }[] = [];
    for (const st of path.stages) {
      if (st.kind !== "cell") continue;
      const inst = st.pin.slice(0, st.pin.lastIndexOf("/"));
      const ni = out.netlist.instances.find((i) => i.name === inst);
      const to = ni ? stronger(ni.cell) : null;
      if (ni && to && !cands.some((c) => c.inst === inst)) cands.push({ inst, to, delay: st.delay });
    }
    if (!cands.length) {
      warnings.push(`Setup still fails at ${w.endpoint} (corner ${w.corner}, slack ${w.slack} ns) and no gate on its path has a stronger equivalent cell. Restructure the logic, pipeline the path or relax the clock period.`);
      break;
    }
    const apply = (list: typeof cands) => {
      const undo = list.map((c) => ({ c, from: out.netlist.instances.find((i) => i.name === c.inst)!.cell, undo: resizeInstance(out, ctx, c.inst, c.to) }));
      return undo;
    };
    const base = wns(sta);
    const all = apply(cands);
    const tAll = timeDesign(out, ctx, timing);
    if (wns(tAll) > base + 1e-9) {
      sta = tAll;
      for (const u of all) resized.push({ instance: u.c.inst, from: u.from, to: u.c.to });
      continue;
    }
    for (const u of [...all].reverse()) u.undo();
    let best: { c: (typeof cands)[number]; from: string; sta: StaResult } | null = null;
    for (const c of [...cands].sort((a, b) => b.delay - a.delay || cmp(a.inst, b.inst)).slice(0, 8)) {
      const [u] = apply([c]);
      const t = timeDesign(out, ctx, timing);
      if (wns(t) > base + 1e-9 && (!best || wns(t) > wns(best.sta))) best = { c, from: u.from, sta: t };
      u.undo();
    }
    if (!best) {
      warnings.push(`Upsizing the gates on the path to ${w.endpoint} does not improve setup (slack ${w.slack} ns at ${w.corner}): the path is limited by wire or by the stronger cells' input load. Buffer the long wires, restructure the logic or relax the clock period.`);
      break;
    }
    apply([best.c]);
    sta = best.sta;
    resized.push({ instance: best.c.inst, from: best.from, to: best.c.to });
  }
  return { sta, resized, iterations: it, wnsBefore, warnings };
}

/**
 * Setup repair by gate sizing on the placed design: while the worst setup slack over the corners
 * is negative (at most `maxIterations` passes), the gates on that worst path that have a stronger
 * cell in their drive-strength family (`driveStrengthFamilies`) are upsized one step, all of them
 * if that improves the worst slack, else the single one that improves it most; each resized cell
 * goes back on legal sites (in its own gap when it fits, else the nearest free sites), the wire RC
 * is estimated again and the design re-timed. It stops at a non-negative slack or when no upsize
 * helps. Fillers and decaps are taken out first and put back; pin access is assigned again.
 */
export function sizeGatesForSetup(design: PnrDesign, context: PnrContext, timing: PnrTiming, opts: SizingOptions = {}): SizingResult {
  const ctx = prep(context);
  const out = cloneDesign(design);
  const hadFill = out.instances.some((i) => i.source === "fill" || i.source === "decap");
  out.instances = out.instances.filter((i) => i.source !== "fill" && i.source !== "decap");
  const r = sizeCore(out, ctx, timing, opts.maxIterations ?? 10);
  const pa = assignPinAccess(out, ctx);
  let final = pa.design;
  if (hadFill) final = insertFillersAndDecaps(final, context);
  return {
    design: final,
    resized: r.resized,
    iterations: r.iterations,
    wnsBefore: r.wnsBefore,
    wnsAfter: r.sta.worst.setup ? r.sta.worst.setup.slack : null,
    sta: r.sta,
    pinAccessOk: pa.ok,
    warnings: [...r.warnings, ...pa.problems],
  };
}

// =====================================================================================
// ECO insertion after routing
// =====================================================================================

/** One cell (or chain) the post-route ECO adds: delay cells in front of `sinks`, or an antenna diode on `net`. */
export interface EcoCellRequest {
  kind: "delay" | "antenna";
  net: string;
  /** Delay: the sink nodes (`inst/pin`) moved behind the chain. */
  sinks?: string[];
  /** Delay: how many cells in a chain (default 1). */
  count?: number;
  /** The cell (default the package's first delay cell, or its antenna diode cell). */
  cell?: string;
  /** Where to place it, nm (default the sinks' centre). */
  near?: { x: number; y: number };
  /** Instance name prefix. */
  prefix?: string;
}

export interface EcoInsertResult {
  design: PnrDesign;
  /** The new instances, in insertion order. */
  added: string[];
  /** Nets whose pins were added to or moved (the router re-routes these). */
  nets: string[];
  /** Instances whose pin-access pattern or position changed while making room (their nets also need routing again). */
  moved: string[];
  problems: string[];
}

/**
 * Adds cells to a placed (and routed) design without moving any other cell: delay chains in front
 * of hold-critical endpoints (`insertBuffer`, timing netlist) and antenna diodes (a physical cell
 * with `pins`, outside the timing netlist), each in the free sites nearest its target. Fill and
 * decap cells must have been taken out (`removeFillersAndDecaps`). The pin-access patterns are
 * chosen again; cells flipped or nudged for them come back in `moved`.
 */
export function ecoInsertCells(design: PnrDesign, context: PnrContext, requests: EcoCellRequest[]): EcoInsertResult {
  const ctx = prep(context);
  const { cfg } = ctx;
  const out = cloneDesign(design);
  if (out.instances.some((i) => i.source === "fill" || i.source === "decap")) throw new Error("Take the fill and decap cells out (removeFillersAndDecaps) before an ECO insertion, and put them back after it.");
  const before = new Map(out.instances.map((i) => [i.name, `${i.x},${i.y},${i.orientation}`]));
  const beforeAccess = new Map<string, string>();
  (out.pinAccess ?? []).forEach((row) => (row ?? []).forEach((c) => beforeAccess.set(c.instName, JSON.stringify(c.points))));
  const occ = occupancy(out, ctx);
  const added: string[] = [], nets = new Set<string>(), problems: string[] = [];
  const names = new Set([...out.instances.map((i) => i.name), ...out.netlist.instances.map((i) => i.name)]);
  const fresh = (prefix: string) => {
    let n = prefix;
    for (let k = 1; names.has(n); k++) n = `${prefix}_${k}`;
    names.add(n);
    return n;
  };
  const posOf = (node: string): { x: number; y: number } | null => {
    const io = out.floorplan.pins.find((p) => p.name === node);
    if (io) return { x: io.x, y: io.y };
    const k = node.lastIndexOf("/");
    const pi = out.instances.find((i) => i.name === node.slice(0, k));
    return pi ? pinPoint(ctx, pi, node.slice(k + 1)) : null;
  };
  for (const r of requests) {
    if (r.kind === "delay") {
      const cell = r.cell ?? cfg.delayCells.find((c) => ctx.masters.has(c)) ?? cfg.bufferCells.find((c) => ctx.masters.has(c));
      if (!cell) {
        problems.push("The package lists no delay or buffer cell its library has. Add one to layout.stdCells.delayCells.");
        continue;
      }
      const sinks = r.sinks ?? [];
      if (!sinks.length) {
        problems.push(`A delay request on ${r.net} names no sink. Name the endpoint the delay goes in front of.`);
        continue;
      }
      const m = master(ctx, cell);
      const bp = bufferPins(m);
      const pts = sinks.map(posOf).filter((p): p is { x: number; y: number } => !!p);
      const at = r.near ?? (pts.length ? { x: pts.reduce((a, q) => a + q.x, 0) / pts.length, y: pts.reduce((a, q) => a + q.y, 0) / pts.length } : { x: out.floorplan.core.x1, y: out.floorplan.core.y1 });
      let net = r.net;
      nets.add(net);
      for (let k = 0; k < Math.max(1, r.count ?? 1); k++) {
        const name = fresh(`${r.prefix ?? "eco_hold"}_${k}`);
        const newNet = fresh(`${name}_n`);
        out.netlist = insertBuffer(out.netlist, { net, sinks, cell, input: bp.input, output: bp.output, name, newNet });
        const pi: PnrInstance = { name, cell, role: m.role, source: "hold", x: 0, y: 0, orientation: "N", row: -1, placed: false, fixed: false };
        out.instances.push(pi);
        try {
          ecoPlace(out, ctx, occ, pi, at.x, at.y);
        } catch (e) {
          problems.push((e as Error).message);
          removeInserted(out, ctx, name);
          break;
        }
        added.push(name);
        net = out.netlist.instances.find((i) => i.name === name)!.pins[bp.output];
        nets.add(net);
      }
    } else {
      const cell = r.cell ?? cfg.antennaDiodeCell;
      if (!cell || !ctx.masters.has(cell)) {
        problems.push(`The package names no antenna diode cell its library has${cell ? ` (${cell})` : ""}. Set layout.stdCells.antennaDiodeCell.`);
        continue;
      }
      const m = master(ctx, cell);
      const pin = signalPins(m).find((p) => p.direction !== "OUTPUT")?.name;
      if (!pin) {
        problems.push(`${cell} has no input pin to tie to ${r.net}. Check its LEF.`);
        continue;
      }
      const at = r.near ?? { x: out.floorplan.core.x1, y: out.floorplan.core.y1 };
      const name = fresh(`${r.prefix ?? "ANTENNA"}_${r.net.replace(/[^A-Za-z0-9_]/g, "_")}`);
      const pi: PnrInstance = { name, cell, role: m.role, source: "antenna", x: 0, y: 0, orientation: "N", row: -1, placed: false, fixed: false, pins: { [pin]: r.net } };
      out.instances.push(pi);
      try {
        ecoPlace(out, ctx, occ, pi, at.x, at.y);
      } catch (e) {
        problems.push((e as Error).message);
        out.instances = out.instances.filter((i) => i.name !== name);
        continue;
      }
      added.push(name);
      nets.add(r.net);
    }
  }
  const pa = assignPinAccess(out, ctx);
  problems.push(...pa.problems);
  const moved: string[] = [];
  const nowAccess = new Map<string, string>();
  (pa.design.pinAccess ?? []).forEach((row) => (row ?? []).forEach((c) => nowAccess.set(c.instName, JSON.stringify(c.points))));
  for (const i of pa.design.instances) {
    const was = before.get(i.name);
    if (was === undefined) continue;
    if (was !== `${i.x},${i.y},${i.orientation}` || (beforeAccess.has(i.name) && beforeAccess.get(i.name) !== nowAccess.get(i.name))) moved.push(i.name);
  }
  const pinsOf = new Map<string, Record<string, string>>();
  for (const i of pa.design.netlist.instances) pinsOf.set(i.name, i.pins);
  for (const i of pa.design.instances) if (i.pins) pinsOf.set(i.name, i.pins);
  for (const n of moved) for (const net of Object.values(pinsOf.get(n) ?? {})) nets.add(net);
  return { design: pa.design, added, nets: [...nets].sort(cmp), moved: moved.sort(cmp), problems };
}

function partitionNodes(pts: { node: string; x: number; y: number }[], k: number): { node: string; x: number; y: number }[][] {
  if (k <= 1 || pts.length <= 1) return [pts];
  let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
  for (const q of pts) {
    x1 = Math.min(x1, q.x);
    x2 = Math.max(x2, q.x);
    y1 = Math.min(y1, q.y);
    y2 = Math.max(y2, q.y);
  }
  const byX = x2 - x1 >= y2 - y1;
  const s = [...pts].sort((a, b) => (byX ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x) || cmp(a.node, b.node));
  const kA = Math.ceil(k / 2);
  const nA = Math.round((s.length * kA) / k);
  return [...partitionNodes(s.slice(0, nA), kA), ...partitionNodes(s.slice(nA), k - kA)];
}

