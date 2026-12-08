// One corner of the foundry digital flow's static timing (`core/digital-sta.ts` is the entry;
// `core/digital-sta-engine.ts` prepares the design every corner shares): wire loads and Elmore
// delays, clock propagation (generated clocks from their master's arrival, the OCV clock derate),
// data launch from flops and constrained inputs, the setup / hold / recovery / removal and
// clock-gating checks with CRPR, the worst paths, design rules, power, and what the SDF writer
// collects.
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers;
// iteration follows the netlist's order.

import { lookupTableBounded } from "./macro-char.ts";
import type { LibertyPin, LibertyTable, LibertyTiming } from "./macro-char.ts";
import { detLn, r9 } from "./digital-util.ts";
import {
  CHECKS, LATE_CHECKS, TRS, arcOutputs, buildNetTree, clockTag, dataTag, elmore, flip, icgEdge,
  isConstraintType, isDataArcType, isGatingCheckType, isIcgCell, isIcgClockArc, isLaunchType, libCtx,
  mergeArr, nonEmpty, propArc, relatedPins, tix,
  type Arr, type ArrMap, type CellRef, type LibCtx, type NetTree, type Prev, type SdfCheck, type SdfCorner,
  type StaCheck, type StaCheckSummary, type StaCorner, type StaPath, type StaPower, type StaStage,
  type Transition, type StaInstance, type TimingDesign, type StaRangeViolation, type SdcClock,
} from "./digital-sta-types.ts";

/** One corner being timed. */
interface CornerTiming {
  d: TimingDesign;
  corner: StaCorner;
  ci: number;
  cells: Map<string, CellRef>;
  ctx0: LibCtx;
  /** Converts an Elmore delay to the slew it adds (ln of the slew thresholds). */
  slewK: number;
  /** Driver node -> total load, pF. */
  loadOf: Map<string, number>;
  /** Sink node -> Elmore wire delay, ns. */
  wire: Map<string, number>;
  clockArr: ArrMap;
  dataArr: ArrMap;
  clockLatency: Record<string, { min: number; max: number; gates?: string[] }>;
}

type Seed = { node: string; tag: string; tr: Transition; max: number; maxSlew: number; maxPrev: Prev | null; min: number; minSlew: number; minPrev: Prev | null };
type ClockAt = { clock: string; edge: Transition; tag: string; tr: Transition; min: number; max: number; slew: number };
/** The paths found per check and the endpoints checked. */
interface Found {
  found: Record<StaCheck, StaPath[]>;
  endpoints: Record<StaCheck, Set<string>>;
}

function pinOf(ct: CornerTiming, node: string): { ref: CellRef; pin: LibertyPin } | null {
  const info = ct.d.nodes.get(node);
  if (!info?.inst) return null;
  const ref = ct.cells.get(info.inst.cell)!;
  const pin = ref.pins.get(info.pin!);
  return pin ? { ref, pin } : null;
}

/** Loads and wire delays of every driven net; an RC tree that cannot be built is a problem. */
function cornerWires(ct: CornerTiming): void {
  const { nets, opts, sdc, problems } = ct.d;
  const { corner, loadOf, wire } = ct;
  const rS = corner.rcScale?.res ?? 1, cS = corner.rcScale?.cap ?? 1;
  const rcByNet = new Map((opts.nets ?? []).map((r) => [r.net, r]));
  for (const n of nets.values()) {
    if (!n.driver) continue;
    const pinCap = new Map<string, number>();
    for (const s of n.sinks) {
      const lp = pinOf(ct, s);
      const c = lp ? (lp.pin.capacitance ?? 0) * lp.ref.ctx.c : (sdc.loads[s] ?? 0);
      pinCap.set(s, c);
    }
    let tree: NetTree;
    try {
      tree = buildNetTree(n.name, n.driver, n.sinks, rcByNet.get(n.name), rS, cS);
    } catch (e) {
      problems.push((e as Error).message);
      continue;
    }
    const el = elmore(tree, pinCap);
    loadOf.set(n.driver, el.total);
    for (const s of n.sinks) wire.set(s, el.delay.get(s) ?? 0);
  }
}

/** A Liberty lookup in ns; a query above the table's range is recorded (worst per arc and table). */
function look(ct: CornerTiming, ref: CellRef, table: LibertyTable, x: number, y: number, kind: "delay" | "constraint", inst: string, arc: string, tname: string): number {
  const { corner } = ct;
  const { rangeKeys } = ct.d;
  const { ctx } = ref;
  const r = lookupTableBounded(table, x / ctx.t, kind === "delay" ? y / ctx.c : y / ctx.t);
  if (r.outOfRangeHigh) {
    const key = `${corner.name}|${inst}|${arc}|${tname}`;
    const yS = kind === "delay" ? ctx.c : ctx.t;
    const v: StaRangeViolation = {
      corner: corner.name, instance: inst, cell: ref.cell.name, arc, table: tname,
      x: r9(x), y: r9(y),
      xMax: r9((table.index1[table.index1.length - 1] ?? 0) * ctx.t), yMax: r9((table.index2[table.index2.length - 1] ?? 0) * yS),
    };
    const prev = rangeKeys.get(key);
    if (!prev) rangeKeys.set(key, v);
    else { prev.x = Math.max(prev.x, v.x); prev.y = Math.max(prev.y, v.y); }
  }
  return r.value * ctx.t;
}

function cellArc(ct: CornerTiming, inst: StaInstance, ref: CellRef, t: LibertyTiming, outPin: string, related: string, outTr: Transition, slew: number, load: number): { delay: number; slew: number } {
  const arc = `${related}->${outPin}${t.when ? ` when ${t.when}` : ""}`;
  const dT = outTr === "rise" ? t.cellRise : t.cellFall, sT = outTr === "rise" ? t.riseTransition : t.fallTransition;
  const delay = look(ct, ref, dT, slew, load, "delay", inst.name, arc, outTr === "rise" ? "cell_rise" : "cell_fall");
  const oslew = nonEmpty(sT) ? look(ct, ref, sT, slew, load, "delay", inst.name, arc, outTr === "rise" ? "rise_transition" : "fall_transition") : slew;
  return { delay, slew: oslew };
}

/** Propagates arrivals in topological order. On the clock network (`clk`) delays take the OCV derate and a generated clock's target passes on only its own clocks. */
function propagate(ct: CornerTiming, arr: ArrMap, clk = false): void {
  const { derate, order, genAt, out } = ct.d;
  const { cells, loadOf, wire, slewK } = ct;
  const dl = clk ? derate.late : 1, de = clk ? derate.early : 1;
  for (const node of order) {
    const tags = arr.get(node);
    if (!tags) continue;
    const only = clk ? genAt.get(node) : undefined;
    for (const e of out.get(node)!) {
      for (const [tag, pair] of tags) {
        if (only && !only.has(clockTag(tag).clock)) continue;
        for (const tr of TRS) {
          const a = pair[tix(tr)];
          if (!a) continue;
          if (e.kind === "wire") {
            const w = wire.get(e.to) ?? 0;
            const deg = (s: number) => Math.sqrt(s * s + (slewK * w) * (slewK * w));
            const prev = (d: number): Prev => ({ node, tr, tag, clock: clk, kind: "wire", delay: d, net: e.net });
            mergeArr(arr, e.to, tag, tr, a.max + w * dl, deg(a.maxSlew), prev(w * dl), a.min + w * de, deg(a.minSlew), prev(w * de));
          } else {
            const ref = cells.get(e.inst.cell)!;
            const lp = ref.pins.get(e.outPin)!;
            const load = loadOf.get(e.to) ?? 0;
            for (const t of lp.timing) {
              if (!propArc(ref.cell, lp, t) || !relatedPins(t).includes(e.related)) continue;
              for (const o of arcOutputs(t, tr)) {
                const mx = cellArc(ct, e.inst, ref, t, e.outPin, e.related, o, a.maxSlew, load);
                const mn = cellArc(ct, e.inst, ref, t, e.outPin, e.related, o, a.minSlew, load);
                const prev = (d: number): Prev => ({ node, tr, tag, clock: clk, kind: "cell", delay: d, cell: e.inst.cell });
                mergeArr(arr, e.to, tag, o, a.max + mx.delay * dl, mx.slew, prev(mx.delay * dl), a.min + mn.delay * de, mn.slew, prev(mn.delay * de));
              }
            }
          }
        }
      }
    }
  }
}

/** A generated clock's seeds at its target from its master's arrivals in `arr`. */
function generatedSeeds(ct: CornerTiming, g: SdcClock, arr: ArrMap): Seed[] {
  const { nodes, derate } = ct.d;
  const { cells, loadOf } = ct;
  const gen = g.generated!, src = gen.source, tgt = g.sources[0];
  const masterAt = (node: string, tr: Transition | null) => {
    let best: { max: number; min: number; maxSlew: number; minSlew: number; maxKey: [string, Transition]; minKey: [string, Transition]; maxA: Arr; minA: Arr } | null = null;
    for (const [tag, pair] of arr.get(node) ?? []) {
      if (clockTag(tag).clock !== gen.master) continue;
      for (const t of tr ? [tr] : TRS) {
        const a = pair[tix(t)];
        if (!a) continue;
        if (!best) best = { max: a.max, min: a.min, maxSlew: a.maxSlew, minSlew: a.minSlew, maxKey: [tag, t], minKey: [tag, t], maxA: a, minA: a };
        else {
          if (a.max > best.max) { best.max = a.max; best.maxKey = [tag, t]; best.maxA = a; }
          if (a.min < best.min) { best.min = a.min; best.minKey = [tag, t]; best.minA = a; }
          best.maxSlew = Math.max(best.maxSlew, a.maxSlew);
          best.minSlew = Math.min(best.minSlew, a.minSlew);
        }
      }
    }
    return best;
  };
  const seeds: Seed[] = [];
  const ti = nodes.get(tgt);
  // A divider flop: the target is the output of a cell whose launch arc starts at a clock pin the
  // master reaches (the -source itself, or the flop's clock pin when -source is upstream of it).
  const ref = ti?.inst ? cells.get(ti.inst.cell) : undefined;
  let launch: LibertyTiming | undefined, ck = "", m: ReturnType<typeof masterAt> = null;
  for (const t of ref?.pins.get(ti!.pin!)?.timing ?? []) {
    if (!isLaunchType(t.timingType)) continue;
    const node = `${ti!.inst!.name}/${t.relatedPin}`;
    const at = masterAt(node, t.timingType === "rising_edge" ? "rise" : "fall");
    if (at && (!launch || node === src)) [launch, ck, m] = [t, node, at];
  }
  if (ref && launch && m) {
    const srcPin = ck.slice(ck.lastIndexOf("/") + 1);
    const load = loadOf.get(tgt) ?? 0;
    for (const e of TRS) {
      const o = gen.invert ? flip(e) : e;
      if (!nonEmpty(o === "rise" ? launch.cellRise : launch.cellFall)) continue;
      const mx = cellArc(ct, ti!.inst!, ref, launch, ti!.pin!, srcPin, o, m.maxSlew, load);
      const mn = cellArc(ct, ti!.inst!, ref, launch, ti!.pin!, srcPin, o, m.minSlew, load);
      const prev = (k: [string, Transition], d: number): Prev => ({ node: ck, tag: k[0], tr: k[1], clock: true, kind: "clock", delay: d, cell: ti!.inst!.cell });
      seeds.push({ node: tgt, tag: `@${g.name}:${e}`, tr: e, max: m.max + mx.delay * derate.late, maxSlew: mx.slew, maxPrev: prev(m.maxKey, mx.delay * derate.late), min: m.min + mn.delay * derate.early, minSlew: mn.slew, minPrev: prev(m.minKey, mn.delay * derate.early) });
    }
    return seeds;
  }
  // Otherwise the master's own arrival at the target (through buffers, inverters or gating), else at the source.
  for (const e of TRS) {
    const atT = masterAt(tgt, e);
    if (atT) {
      seeds.push({ node: tgt, tag: `@${g.name}:${e}`, tr: e, max: atT.max, maxSlew: atT.maxSlew, maxPrev: atT.maxA.maxPrev, min: atT.min, minSlew: atT.minSlew, minPrev: atT.minA.minPrev });
      continue;
    }
    const atS = masterAt(src, null);
    if (!atS) continue;
    const prev = (k: [string, Transition]): Prev => ({ node: src, tag: k[0], tr: k[1], clock: true, kind: "clock", delay: 0 });
    seeds.push({ node: tgt, tag: `@${g.name}:${e}`, tr: e, max: atS.max, maxSlew: atS.maxSlew, maxPrev: prev(atS.maxKey), min: atS.min, minSlew: atS.minSlew, minPrev: prev(atS.minKey) });
  }
  return seeds;
}

/** Pass 1: clocks from their ports, then each generated clock from its master's arrival at its source. */
function propagateClocks(ct: CornerTiming): void {
  const { generatedClocks, primaryClocks, sdc } = ct.d;
  const genSeeds = new Map<string, Seed[]>();
  let clockArr: ArrMap = new Map();
  for (let round = 0; round <= generatedClocks.length; round++) {
    clockArr = new Map();
    for (const c of primaryClocks)
      for (const s of c.sources) {
        const slew = sdc.inputTransitions[s] ?? 0;
        mergeArr(clockArr, s, `@${c.name}:rise`, "rise", 0, slew, null, 0, slew, null);
        mergeArr(clockArr, s, `@${c.name}:fall`, "fall", 0, slew, null, 0, slew, null);
      }
    for (const seeds of genSeeds.values()) for (const q of seeds) mergeArr(clockArr, q.node, q.tag, q.tr, q.max, q.maxSlew, q.maxPrev, q.min, q.minSlew, q.minPrev);
    propagate(ct, clockArr, true);
    const ready = generatedClocks.filter((g) => !genSeeds.has(g.name) && (primaryClocks.some((c) => c.name === g.generated!.master) || genSeeds.has(g.generated!.master)));
    if (!ready.length) break;
    for (const g of ready) genSeeds.set(g.name, generatedSeeds(ct, g, clockArr));
  }
  ct.clockArr = clockArr;
}

function clocksAt(ct: CornerTiming, node: string, tr: Transition): ClockAt[] {
  const { clockArr } = ct;
  const { extraClock } = ct.d;
  const res: ClockAt[] = [];
  const x = extraClock(node);
  for (const [tag, pair] of clockArr.get(node) ?? []) {
    const a = pair[tix(tr)];
    if (!a) continue;
    const { clock, edge } = clockTag(tag);
    res.push({ clock, edge, tag, tr, min: a.min + x.min, max: a.max + x.max, slew: a.maxSlew });
  }
  return res;
}

/** The clock-network nodes behind (node, tag, tr), the node first: late (max) or early (min) chain. */
function clockChain(ct: CornerTiming, node: string, tag: string, tr: Transition, which: "max" | "min"): string[] {
  const { clockArr } = ct;
  const keys: string[] = [];
  let cur: { node: string; tag: string; tr: Transition } | null = { node, tag, tr };
  for (let guard = 0; cur && guard < 100000; guard++) {
    const a: Arr | null | undefined = clockArr.get(cur.node)?.get(cur.tag)?.[tix(cur.tr)];
    if (!a) break;
    keys.push(`${cur.node}\u0001${cur.tag}\u0001${cur.tr}`);
    const p: Prev | null = which === "max" ? a.maxPrev : a.minPrev;
    cur = p ? { node: p.node, tag: p.tag, tr: p.tr } : null;
  }
  return keys;
}

/** CRPR: late minus early arrival at the deepest node the launch (late or early) and capture (the other) clock paths share. */
function crprCredit(ct: CornerTiming, launch: { node: string; tag: string; tr: Transition }, capture: { node: string; tag: string; tr: Transition }, late: boolean): { credit: number; node: string | null } {
  const { clockArr } = ct;
  const lset = new Set(clockChain(ct, launch.node, launch.tag, launch.tr, late ? "max" : "min"));
  for (const k of clockChain(ct, capture.node, capture.tag, capture.tr, late ? "min" : "max")) {
    if (!lset.has(k)) continue;
    const [node, tag, tr] = k.split("\u0001") as [string, string, Transition];
    const a = clockArr.get(node)!.get(tag)![tix(tr)]!;
    return { credit: Math.max(0, a.max - a.min), node };
  }
  return { credit: 0, node: null };
}

/** The integrated clock-gating cells on the late clock path to a pin, root first. */
function gatesTo(ct: CornerTiming, node: string, tag: string, tr: Transition): string[] {
  const { nodes } = ct.d;
  const { cells } = ct;
  const gates: string[] = [];
  for (const k of clockChain(ct, node, tag, tr, "max")) {
    const n = k.split("\u0001")[0];
    const info = nodes.get(n);
    if (info?.inst && !info.drives) continue;
    if (info?.inst && isIcgCell(cells.get(info.inst.cell)!.cell) && !gates.includes(info.inst.name)) gates.push(info.inst.name);
  }
  return gates.reverse();
}

function noteLatency(ct: CornerTiming, ckNode: string, c: { min: number; max: number; tag: string; tr: Transition }): void {
  const { clockLatency } = ct;
  const lat = clockLatency[ckNode];
  clockLatency[ckNode] = lat ? { ...lat, min: Math.min(lat.min, r9(c.min)), max: Math.max(lat.max, r9(c.max)) } : { min: r9(c.min), max: r9(c.max) };
  const gates = gatesTo(ct, ckNode, c.tag, c.tr);
  if (gates.length) clockLatency[ckNode].gates = [...new Set([...(clockLatency[ckNode].gates ?? []), ...gates])];
}

/** Pass 2, flops: data launched at every clocked flop output (with CRPR, tagged with its clock-tree leaf). */
function launchFromFlops(ct: CornerTiming): void {
  const { flops, nodes, nets, unclocked, crprOn } = ct.d;
  const { cells, loadOf, dataArr } = ct;
  for (const inst of flops) {
    const ref = cells.get(inst.cell)!;
    for (const lp of ref.cell.pins) {
      const qNode = `${inst.name}/${lp.name}`;
      for (const t of lp.timing) {
        if (!isLaunchType(t.timingType)) continue;
        const ckNode = `${inst.name}/${t.relatedPin}`;
        if (!nodes.has(ckNode)) continue;
        const caps = clocksAt(ct, ckNode, t.timingType === "rising_edge" ? "rise" : "fall");
        if (caps.length === 0) {
          unclocked.add(`${inst.name} (${ckNode})`);
          continue;
        }
        for (const c of caps) noteLatency(ct, ckNode, c);
        if (!nodes.has(qNode)) continue;
        const load = loadOf.get(qNode) ?? 0;
        // With CRPR the launch is tagged with the clock net's driver (the leaf of the clock tree), so each check finds the clock path its launch took.
        const leaf = crprOn ? `\u0000${nets.get(nodes.get(ckNode)!.net!)?.driver ?? ckNode}\u0000${t.timingType === "rising_edge" ? "rise" : "fall"}` : "";
        for (const c of caps)
          for (const o of TRS) {
            if (!nonEmpty(o === "rise" ? t.cellRise : t.cellFall)) continue;
            const d = cellArc(ct, inst, ref, t, lp.name, t.relatedPin, o, c.slew, load);
            const prev = (): Prev => ({ node: ckNode, tr: t.timingType === "rising_edge" ? "rise" : "fall", tag: c.tag, clock: true, kind: "launch", delay: d.delay, cell: inst.cell });
            mergeArr(dataArr, qNode, `${c.clock}:${c.edge}${leaf}`, o, c.max + d.delay, d.slew, prev(), c.min + d.delay, d.slew, prev());
          }
      }
    }
  }
}

/** Pass 2, inputs: data at each constrained input port, through its driving cell when one is set. */
function launchFromInputs(ct: CornerTiming): void {
  const { sdc, nodes, asyncSet, fpFromPort, problems } = ct.d;
  const { cells, loadOf, dataArr } = ct;
  for (const d of sdc.inputDelays) {
    if (asyncSet.has(d.port) || fpFromPort(d.port) || !nodes.has(d.port)) continue;
    const tag = `${d.clock}:${d.clockFall ? "fall" : "rise"}`;
    const max = d.max ?? d.min ?? 0, min = d.min ?? d.max ?? 0;
    const dc = sdc.drivingCells[d.port];
    if (dc) {
      const ref = cells.get(dc.cell)!;
      const opin = ref.cell.pins.find((p) => p.direction === "output" && (!dc.pin || p.name === dc.pin));
      const t = opin?.timing.find((x) => isDataArcType(x.timingType) && (!dc.fromPin || relatedPins(x).includes(dc.fromPin)));
      if (!opin || !t) {
        problems.push(`set_driving_cell on ${d.port}: ${dc.cell} has no timing arc${dc.pin ? ` to ${dc.pin}` : ""}${dc.fromPin ? ` from ${dc.fromPin}` : ""}. Name a buffer or inverter and its pins.`);
        continue;
      }
      const load = loadOf.get(d.port) ?? 0;
      for (const inTr of TRS)
        for (const o of arcOutputs(t, inTr)) {
          const r = cellArc(ct, { name: `<driver of ${d.port}>`, cell: dc.cell, pins: {} }, ref, t, opin.name, relatedPins(t)[0], o, dc.inputTransition[inTr], load);
          mergeArr(dataArr, d.port, tag, o, max + r.delay, r.slew, null, min + r.delay, r.slew, null);
        }
    } else {
      const slew = sdc.inputTransitions[d.port] ?? 0;
      for (const tr of TRS) mergeArr(dataArr, d.port, tag, tr, max, slew, null, min, slew, null);
    }
  }
}

/** The path behind (node, tag, tr), launch first. */
function trace(ct: CornerTiming, node: string, tag: string, tr: Transition, which: "max" | "min"): StaStage[] {
  const { nodes } = ct.d;
  const { clockArr, dataArr } = ct;
  const stages: StaStage[] = [];
  let cur: { node: string; tag: string; tr: Transition; clock: boolean } | null = { node, tag, tr, clock: false };
  let guard = 0;
  while (cur && guard++ < 100000) {
    const map: ArrMap = cur.clock ? clockArr : dataArr;
    const a: Arr | null | undefined = map.get(cur.node)?.get(cur.tag)?.[tix(cur.tr)];
    if (!a) break;
    const p: Prev | null = which === "max" ? a.maxPrev : a.minPrev;
    const info = nodes.get(cur.node);
    stages.push({
      pin: cur.node,
      kind: cur.clock ? "clock" : p ? p.kind : "input",
      ...(p?.cell ? { cell: p.cell } : info?.inst && !p ? { cell: info.inst.cell } : {}),
      ...(p?.net ? { net: p.net } : {}),
      transition: cur.tr,
      delay: r9(p ? p.delay : which === "max" ? a.max : a.min),
      slew: r9(which === "max" ? a.maxSlew : a.minSlew),
      arrival: r9(which === "max" ? a.max : a.min),
    });
    cur = p ? { node: p.node, tag: p.tag, tr: p.tr, clock: cur.clock || p.clock } : null;
  }
  return stages.reverse();
}

function record(ct: CornerTiming, f: Found, check: StaCheck, endpoint: string, tag: string, tr: Transition, lc: string, cc: string, arrival: number, required: number, margin: number, crpr?: { credit: number; node: string | null }): void {
  const { corner } = ct;
  const { found, endpoints } = f;
  const late = LATE_CHECKS.includes(check);
  const req = crpr ? (late ? required + crpr.credit : required - crpr.credit) : required;
  const slack = r9(late ? req - arrival : arrival - req);
  endpoints[check].add(endpoint);
  const stages = trace(ct, endpoint, tag, tr, late ? "max" : "min");
  found[check].push({
    check, corner: corner.name, slack, startpoint: stages[0]?.pin ?? endpoint, endpoint, launchClock: lc, captureClock: cc, arrival: r9(arrival), required: r9(req), margin: r9(margin),
    ...(crpr ? { crpr: r9(crpr.credit), ...(crpr.node ? { crprNode: crpr.node } : {}) } : {}),
    stages,
  });
}

/** Setup, hold, recovery, removal and clock-gating checks at every constrained pin. */
function flopChecks(ct: CornerTiming, f: Found): void {
  const { opts, nodes, unrelated, crprOn } = ct.d;
  const { relation, asyncClocks, clockFalse, uncertainty } = ct.d.clocks;
  const { netlist } = opts;
  const { cells, dataArr } = ct;
  for (const inst of netlist.instances) {
    const ref = cells.get(inst.cell)!;
    for (const lp of ref.cell.pins) {
      const dNode = `${inst.name}/${lp.name}`;
      if (!nodes.has(dNode)) continue;
      for (const t of lp.timing) {
        let kind: StaCheck, edge: "rising" | "falling";
        if (isGatingCheckType(t.timingType)) {
          kind = t.timingType as StaCheck;
          edge = icgEdge(ref.cell);
        } else if (isConstraintType(t.timingType)) {
          const [k, e] = t.timingType!.split("_") as ["setup" | "hold" | "recovery" | "removal", "rising" | "falling"];
          kind = isIcgCell(ref.cell) && lp.clockGateEnablePin && (k === "setup" || k === "hold") ? `clock_gating_${k}` : k;
          edge = e;
        } else continue;
        const ckNode = `${inst.name}/${t.relatedPin}`;
        const caps = clocksAt(ct, ckNode, edge === "rising" ? "rise" : "fall");
        if (isIcgCell(ref.cell)) for (const c of caps) noteLatency(ct, ckNode, c);
        const late = LATE_CHECKS.includes(kind);
        for (const [tag, pair] of dataArr.get(dNode) ?? []) {
          const { clock: lc, edge: le, leaf } = dataTag(tag);
          for (const tr of TRS) {
            const a = pair[tix(tr)];
            const table = tr === "rise" ? t.riseConstraint : t.fallConstraint;
            if (!a || !nonEmpty(table)) continue;
            for (const c of caps) {
              if (asyncClocks(lc, c.clock) || clockFalse(lc, c.clock, late ? "setup" : "hold")) continue;
              const rel = relation(lc, le, c.clock, c.edge);
              if (!rel) {
                unrelated.add(`${lc} and ${c.clock}`);
                continue;
              }
              const arc = `${t.relatedPin}->${lp.name}${t.when ? ` when ${t.when}` : ""}`;
              const tname = `${t.timingType} ${tr}_constraint`;
              const credit = crprOn ? (leaf ? crprCredit(ct, { node: leaf.node, tag: `@${lc}:${le}`, tr: leaf.tr }, { node: ckNode, tag: c.tag, tr: c.tr }, late) : { credit: 0, node: null }) : undefined;
              if (late) {
                const margin = look(ct, ref, table!, a.maxSlew, c.slew, "constraint", inst.name, arc, tname);
                record(ct, f, kind, dNode, tag, tr, lc, c.clock, a.max, rel.setup + c.min - margin - uncertainty(c.clock, "setup"), margin, credit);
              } else {
                const margin = look(ct, ref, table!, a.minSlew, c.slew, "constraint", inst.name, arc, tname);
                record(ct, f, kind, dNode, tag, tr, lc, c.clock, a.min, rel.hold + c.max + margin + uncertainty(c.clock, "hold"), margin, credit);
              }
            }
          }
        }
      }
    }
  }
}

/** Setup and hold against each output delay. */
function outputChecks(ct: CornerTiming, f: Found): void {
  const { sdc, nodes, asyncSet, fpToPort, unrelated, crprOn } = ct.d;
  const { relation, asyncClocks, clockFalse, uncertainty } = ct.d.clocks;
  const { dataArr } = ct;
  for (const od of sdc.outputDelays) {
    if (asyncSet.has(od.port) || fpToPort(od.port) || !nodes.has(od.port)) continue;
    const ce: Transition = od.clockFall ? "fall" : "rise";
    for (const [tag, pair] of dataArr.get(od.port) ?? []) {
      const { clock: lc, edge: le } = dataTag(tag);
      if (lc.startsWith("@")) continue;
      for (const tr of TRS) {
        const a = pair[tix(tr)];
        if (!a || asyncClocks(lc, od.clock)) continue;
        const rel = relation(lc, le, od.clock, ce);
        if (!rel) {
          unrelated.add(`${lc} and ${od.clock}`);
          continue;
        }
        const none = crprOn ? { credit: 0, node: null } : undefined;
        if (od.max !== undefined && !clockFalse(lc, od.clock, "setup")) record(ct, f, "setup", od.port, tag, tr, lc, od.clock, a.max, rel.setup - od.max - uncertainty(od.clock, "setup"), od.max, none);
        if (od.min !== undefined && !clockFalse(lc, od.clock, "hold")) record(ct, f, "hold", od.port, tag, tr, lc, od.clock, a.min, rel.hold - od.min + uncertainty(od.clock, "hold"), od.min, none);
      }
    }
  }
}

/** Every timing check of the corner. */
function evaluateEndpointChecks(ct: CornerTiming): Found {
  const f: Found = {
    found: Object.fromEntries(CHECKS.map((k) => [k, [] as StaPath[]])) as Record<StaCheck, StaPath[]>,
    endpoints: Object.fromEntries(CHECKS.map((k) => [k, new Set<string>()])) as Record<StaCheck, Set<string>>,
  };
  flopChecks(ct, f);
  outputChecks(ct, f);
  return f;
}

/** Keeps the worst check per endpoint, then the worst endpoints; updates the design's worst slack per check. */
function summarizeChecks(ct: CornerTiming, f: Found): Record<StaCheck, StaCheckSummary> {
  const { maxPaths, result } = ct.d;
  const { corner } = ct;
  const { found, endpoints } = f;
  const checks = {} as Record<StaCheck, StaCheckSummary>;
  for (const k of CHECKS) {
    const best = new Map<string, StaPath>();
    for (const p of found[k]) {
      const cur = best.get(p.endpoint);
      if (!cur || p.slack < cur.slack) best.set(p.endpoint, p);
    }
    const worst = [...best.values()].sort((a, b) => a.slack - b.slack || (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0));
    const neg = worst.filter((p) => p.slack < 0);
    checks[k] = {
      wns: worst.length ? worst[0].slack : null,
      tns: r9(neg.reduce((s, p) => s + p.slack, 0)),
      endpoints: endpoints[k].size,
      violations: neg.length,
      paths: worst.slice(0, maxPaths),
    };
    if (worst.length) {
      const w = result.worst[k];
      if (!w || worst[0].slack < w.slack) result.worst[k] = { slack: worst[0].slack, corner: corner.name, endpoint: worst[0].endpoint };
    }
  }
  return checks;
}

const limitOf = (vals: (number | undefined)[]) => {
  const v = vals.filter((x): x is number => x !== undefined && Number.isFinite(x) && x > 0);
  return v.length ? Math.min(...v) : undefined;
};

/** Slew, capacitance and fanout limits. */
function checkDesignRules(ct: CornerTiming): void {
  const { order, nets, sdc, result } = ct.d;
  const { corner, clockArr, dataArr, loadOf } = ct;
  for (const node of order) {
    let worstSlew = -1;
    for (const map of [clockArr, dataArr]) for (const pair of map.get(node)?.values() ?? []) for (const a of pair) if (a) worstSlew = Math.max(worstSlew, a.maxSlew);
    if (worstSlew < 0) continue;
    const lp = pinOf(ct, node);
    const lim = limitOf([lp?.pin.maxTransition !== undefined ? lp.pin.maxTransition * lp.ref.ctx.t : undefined, lp?.ref.ctx.lib.defaultMaxTransition !== undefined ? lp.ref.ctx.lib.defaultMaxTransition * lp.ref.ctx.t : undefined, sdc.maxTransition]);
    if (lim !== undefined && worstSlew > lim + 1e-12) result.slewViolations.push({ corner: corner.name, pin: node, slew: r9(worstSlew), limit: r9(lim) });
  }
  for (const n of nets.values()) {
    if (!n.driver) continue;
    const lp = pinOf(ct, n.driver);
    const load = loadOf.get(n.driver) ?? 0;
    const capLim = limitOf([lp?.pin.maxCapacitance !== undefined ? lp.pin.maxCapacitance * lp.ref.ctx.c : undefined, lp?.ref.ctx.lib.defaultMaxCapacitance !== undefined ? lp.ref.ctx.lib.defaultMaxCapacitance * lp.ref.ctx.c : undefined, sdc.maxCapacitance]);
    if (capLim !== undefined && load > capLim + 1e-12) result.capViolations.push({ corner: corner.name, pin: n.driver, load: r9(load), limit: r9(capLim) });
    const foLim = limitOf([lp?.pin.maxFanout, lp?.ref.ctx.lib.defaultMaxFanout, sdc.maxFanout]);
    if (foLim !== undefined && n.sinks.length > foLim) result.fanoutViolations.push({ corner: corner.name, pin: n.driver, fanout: n.sinks.length, limit: foLim });
  }
}

/** Switching, internal and leakage power, µW. */
function computePower(ct: CornerTiming): StaPower {
  const { sdc, nets, nodes, clockByName, activity, opts } = ct.d;
  const { netlist } = opts;
  const { cells, ctx0, clockArr, dataArr, loadOf } = ct;
  const realClocks = sdc.clocks.filter((c) => c.sources.length > 0);
  const fastest = Math.min(...(realClocks.length ? realClocks : sdc.clocks).map((c) => c.period));
  const rate = new Map<string, number>();
  for (const n of nets.values()) {
    if (!n.driver) continue;
    let r = Number.isFinite(fastest) ? activity / fastest : 0;
    for (const tag of clockArr.get(n.driver)?.keys() ?? []) {
      const c = clockByName.get(tag.slice(1).split(":")[0])!;
      r = Math.max(r, 2 / c.period);
    }
    rate.set(n.name, r);
  }
  const vdd = ctx0.lib.nomVoltage;
  let switching = 0, internal = 0, leakage = 0;
  for (const n of nets.values()) if (n.driver) switching += 0.5 * (loadOf.get(n.driver) ?? 0) * vdd * vdd * (rate.get(n.name) ?? 0) * 1000;
  const slewAt = (node: string) => {
    let s = 0;
    for (const map of [clockArr, dataArr]) for (const pair of map.get(node)?.values() ?? []) for (const a of pair) if (a) s = Math.max(s, a.maxSlew);
    return s;
  };
  for (const inst of netlist.instances) {
    const ref = cells.get(inst.cell)!;
    leakage += ref.cell.leakagePower * ref.ctx.leak;
    for (const lp of ref.cell.pins) {
      const node = `${inst.name}/${lp.name}`;
      const info = nodes.get(node);
      if (!info?.net || lp.internalPower.length === 0) continue;
      const tr = rate.get(info.net) ?? 0;
      let e = 0;
      for (const ip of lp.internalPower) {
        const inSlew = lp.direction === "output" ? (ip.relatedPin ? slewAt(`${inst.name}/${ip.relatedPin.split(/\s+/)[0]}`) : 0) : slewAt(node);
        const load = lp.direction === "output" ? (loadOf.get(node) ?? 0) : 0;
        const q = (t: LibertyTable) => (nonEmpty(t) ? lookupTableBounded(t, inSlew / ref.ctx.t, load / ref.ctx.c).value * ref.ctx.c : 0);
        e += (q(ip.risePower) + q(ip.fallPower)) / 2;
      }
      // Energy per transition (pJ: the library's capacitance unit times V²) times transitions per ns = mW.
      internal += (e / lp.internalPower.length) * tr * 1000;
    }
  }
  return { switching: r9(switching), internal: r9(internal), leakage: r9(leakage), total: r9(switching + internal + leakage) };
}

/** The slews the timing saw at a pin, min and max (the port's input transition where no timed signal reaches). */
function slewRange(ct: CornerTiming, node: string): { min: number; max: number } {
  const { sdc } = ct.d;
  const { clockArr, dataArr } = ct;
  let mx = -1, mn = Infinity;
  for (const map of [clockArr, dataArr]) for (const pair of map.get(node)?.values() ?? []) for (const a of pair) if (a) { mx = Math.max(mx, a.maxSlew); mn = Math.min(mn, a.minSlew); }
  return mx < 0 ? { min: sdc.inputTransitions[node] ?? 0, max: sdc.inputTransitions[node] ?? 0 } : { min: mn, max: mx };
}

/** An output arc's delay range at the slews seen at its input pins. */
function sdfArc(ct: CornerTiming, sc: SdfCorner, inst: StaInstance, ref: CellRef, lp: LibertyPin, t: LibertyTiming, node: string): void {
  const { nodes } = ct.d;
  const { loadOf } = ct;
  const launch = isLaunchType(t.timingType) && !isIcgClockArc(ref.cell, lp, t);
  if (lp.direction === "output" && (launch || propArc(ref.cell, lp, t))) {
    const load = loadOf.get(node) ?? 0;
    for (const rp of relatedPins(t)) {
      if (!nodes.has(`${inst.name}/${rp}`)) continue;
      const sl = slewRange(ct, `${inst.name}/${rp}`);
      const edge = launch ? (t.timingType === "rising_edge" ? "posedge" : "negedge") : "";
      const key = `${inst.name}\u0000${rp}\u0000${lp.name}\u0000${edge}`;
      const arcRec = sc.arcs.get(key) ?? { inst: inst.name, cell: inst.cell, from: rp, to: lp.name, edge };
      for (const o of TRS) {
        if (!nonEmpty(o === "rise" ? t.cellRise : t.cellFall)) continue;
        const a = cellArc(ct, inst, ref, t, lp.name, rp, o, sl.max, load).delay, b = cellArc(ct, inst, ref, t, lp.name, rp, o, sl.min, load).delay;
        const v = { min: Math.min(a, b), max: Math.max(a, b) };
        const cur = o === "rise" ? arcRec.rise : arcRec.fall;
        const merged = cur ? { min: Math.min(cur.min, v.min), max: Math.max(cur.max, v.max) } : v;
        if (o === "rise") arcRec.rise = merged;
        else arcRec.fall = merged;
      }
      sc.arcs.set(key, arcRec);
    }
  }
}

/** A timing check's worst value at the slews seen at its pins. */
function sdfCheck(ct: CornerTiming, sc: SdfCorner, inst: StaInstance, ref: CellRef, lp: LibertyPin, t: LibertyTiming, node: string): void {
  const { nodes } = ct.d;
  let kind: SdfCheck["kind"] | null = null, edge: "rising" | "falling" = "rising";
  if (isGatingCheckType(t.timingType)) {
    kind = t.timingType === "clock_gating_setup" ? "SETUP" : "HOLD";
    edge = icgEdge(ref.cell);
  } else if (isConstraintType(t.timingType)) {
    const [k, e] = t.timingType!.split("_");
    kind = k.toUpperCase() as SdfCheck["kind"];
    edge = e as "rising" | "falling";
  }
  if (!kind || !nodes.has(`${inst.name}/${t.relatedPin}`)) return;
  const ds = slewRange(ct, node).max, cs = slewRange(ct, `${inst.name}/${t.relatedPin}`).max;
  let v = -Infinity;
  for (const table of [t.riseConstraint, t.fallConstraint]) if (nonEmpty(table)) v = Math.max(v, look(ct, ref, table!, ds, cs, "constraint", inst.name, `${t.relatedPin}->${lp.name}`, `${t.timingType}`));
  if (v === -Infinity) return;
  const ce = edge === "rising" ? "posedge" : "negedge";
  const key = `${inst.name}\u0000${kind}\u0000${lp.name}\u0000${t.relatedPin}\u0000${ce}`;
  const prev = sc.checks.get(key);
  sc.checks.set(key, { inst: inst.name, cell: inst.cell, kind, pin: lp.name, clock: t.relatedPin, edge: ce, value: prev ? Math.max(prev.value, v) : v });
}

/** SDF: every wire, every cell arc at the slews the timing saw at its input (0 where no timed signal reaches), every check. */
function collectSdf(ct: CornerTiming): SdfCorner {
  const { nets, nodes, opts } = ct.d;
  const { netlist } = opts;
  const { corner, cells, wire } = ct;
  const sc: SdfCorner = { corner: corner.name, wires: new Map(), arcs: new Map(), checks: new Map() };
  for (const n of nets.values()) if (n.driver) for (const k of n.sinks) sc.wires.set(k, { driver: n.driver, delay: wire.get(k) ?? 0 });
  for (const inst of netlist.instances) {
    const ref = cells.get(inst.cell)!;
    for (const lp of ref.cell.pins) {
      const node = `${inst.name}/${lp.name}`;
      if (!nodes.has(node)) continue;
      for (const t of lp.timing) {
        sdfArc(ct, sc, inst, ref, lp, t, node);
        sdfCheck(ct, sc, inst, ref, lp, t, node);
      }
    }
  }
  return sc;
}

/** Times one corner: adds its report to `d.result` (and its SDF values to `sdfOut`), or leaves problems in `d.problems`. */
export function timeCorner(d: TimingDesign, corner: StaCorner, ci: number, sdfOut?: SdfCorner[]): void {
  const { opts, nets, result, problems } = d;
  const { netlist } = opts;
  const cells = d.cornerCells[ci];
  const ctx0 = cells.get(netlist.instances[0]?.cell ?? "")?.ctx ?? libCtx(corner.libraries[0]);
  const th = ctx0.lib.thresholds;
  const slewK = detLn((1 - th.slewLowerRise / 100) / (1 - th.slewUpperRise / 100));
  const ct: CornerTiming = { d, corner, ci, cells, ctx0, slewK, loadOf: new Map(), wire: new Map(), clockArr: new Map(), dataArr: new Map(), clockLatency: {} };
  cornerWires(ct);
  if (problems.length) return;
  for (const n of opts.nets ?? []) if (!nets.has(n.net) && ci === 0) result.warnings.push(`Parasitics are given for net ${n.net}, which the netlist does not have; they are ignored.`);
  propagateClocks(ct);
  launchFromFlops(ct);
  launchFromInputs(ct);
  if (problems.length) return;
  propagate(ct, ct.dataArr);
  const checks = summarizeChecks(ct, evaluateEndpointChecks(ct));
  checkDesignRules(ct);
  const power = computePower(ct);
  result.corners.push({ corner: corner.name, checks, power, clockLatency: ct.clockLatency });
  if (sdfOut) sdfOut.push(collectSdf(ct));
}
