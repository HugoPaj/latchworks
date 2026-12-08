// The foundry digital flow's multi-corner static timing engine (`core/digital-sta.ts` is the entry):
// it checks the design against the Phase 1 envelope, builds the timing graph over the mapped gate
// netlist and the foundry's Liberty, resolves generated clocks and the clock relations, times each
// corner (`timeCorner` in `core/digital-sta-corner.ts`) and gathers the result; and `insertBuffer`,
// the netlist edit the repair steps use.
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers;
// iteration follows the netlist's order.

import { r9 } from "./digital-util.ts";
import { parseSdc } from "./digital-sdc.ts";
import { timeCorner } from "./digital-sta-corner.ts";
import {
  CHECKS,
  generatedWaveform,
  isIcgCell,
  isIcgClockArc,
  isLaunchType,
  libCtx,
  propArc,
  relatedPins,
  tix,
  type CellRef,
  type ClockRelations,
  type TimingDesign,
  type Edge,
  type LibCtx,
  type NetInfo,
  type NodeInfo,
  type SdcClock,
  type SdcConstraints,
  type SdfCorner,
  type StaCheck,
  type StaInstance,
  type StaNetlist,
  type StaOptions,
  type StaPort,
  type StaRangeViolation,
  type StaResult,
  type Transition,
} from "./digital-sta-types.ts";

/** Runs multi-corner static timing. Never throws for design problems: they come back as `errors` (each with what to do). */
export function runSta(opts: StaOptions): StaResult {
  return timeDesign(opts);
}

function emptyResult(mode: StaResult["mode"]): StaResult {
  return {
    clean: false,
    mode,
    refused: false,
    errors: [],
    warnings: [],
    corners: [],
    worst: { setup: null, hold: null, recovery: null, removal: null, clock_gating_setup: null, clock_gating_hold: null },
    generatedClocks: [],
    slewViolations: [],
    capViolations: [],
    fanoutViolations: [],
    rangeViolations: [],
  };
}

/** Each corner's cells by name (the first library defining a cell wins); a library whose units are not understood is a problem. */
function loadCornerLibraries(opts: StaOptions, problems: string[]): Map<string, CellRef>[] {
  const cornerCells: Map<string, CellRef>[] = [];
  for (const corner of opts.corners) {
    const m = new Map<string, CellRef>();
    for (const lib of corner.libraries) {
      let ctx: LibCtx;
      try {
        ctx = libCtx(lib);
      } catch (e) {
        problems.push(`Corner ${corner.name}: ${(e as Error).message}`);
        continue;
      }
      for (const cell of lib.cells) if (!m.has(cell.name)) m.set(cell.name, { cell, ctx, pins: new Map(cell.pins.map((p) => [p.name, p])) });
    }
    cornerCells.push(m);
  }
  return cornerCells;
}

/** Every cell in every corner's libraries, and no latch (an integrated clock-gating cell aside). */
function checkCellEnvelope(opts: StaOptions, cornerCells: Map<string, CellRef>[], problems: string[]): void {
  const { netlist } = opts;
  const missing = new Set<string>();
  const latches = new Set<string>();
  netlist.instances.forEach((inst) => {
    cornerCells.forEach((m, k) => {
      const ref = m.get(inst.cell);
      if (!ref) missing.add(`${inst.cell} (corner ${opts.corners[k].name})`);
      else if (ref.cell.latch && !isIcgCell(ref.cell)) latches.add(`${inst.name} (${inst.cell})`);
    });
  });
  if (missing.size) problems.push(`Cells missing from the corner libraries: ${[...missing].join(", ")}. Map the netlist onto the package's library, or add the Liberty file that defines them to every corner.`);
  if (latches.size)
    problems.push(`Latches are outside the Phase 1 timing envelope (edge-triggered flops only): ${[...latches].join(", ")}. Rewrite the RTL with flip-flops (always @(posedge clk)), or keep the latch out of the synthesis library with dont_use.`);
}

/** Pin nodes and nets with their one driver; power pins are left out. */
function buildConnectivity(netlist: StaNetlist, lib0: Map<string, CellRef>, signalPorts: StaPort[], problems: string[]): { nodes: Map<string, NodeInfo>; nets: Map<string, NetInfo> } {
  const pgNames = (ref: CellRef) => new Set((ref.cell.pgPins ?? []).map((p) => p.name));
  const nodes = new Map<string, NodeInfo>();
  const nets = new Map<string, NetInfo>();
  const netOf = (name: string) => {
    let n = nets.get(name);
    if (!n) nets.set(name, (n = { name, driver: null, sinks: [] }));
    return n;
  };
  const attach = (node: NodeInfo) => {
    nodes.set(node.name, node);
    if (!node.net) return;
    const n = netOf(node.net);
    if (node.drives) {
      if (n.driver) problems.push(`Net ${n.name} has two drivers, ${n.driver} and ${node.name}. Tristate and wired nets are outside Phase 1: give each net one driver.`);
      else n.driver = node.name;
    } else n.sinks.push(node.name);
  };
  for (const p of signalPorts) attach({ name: p.name, port: p, net: p.net ?? p.name, drives: p.direction === "input" });
  for (const inst of netlist.instances) {
    const ref = lib0.get(inst.cell)!;
    const pg = pgNames(ref);
    for (const [pin, net] of Object.entries(inst.pins)) {
      if (pg.has(pin)) continue;
      const lp = ref.pins.get(pin);
      if (!lp) {
        problems.push(`${inst.name} (${inst.cell}) connects pin ${pin}, which the Liberty cell does not have. Check the pin names against the library (power pins are ${[...pg].join(", ") || "not declared"}).`);
        continue;
      }
      if (lp.direction === "inout") {
        problems.push(`${inst.name} (${inst.cell}) pin ${pin} is bidirectional. Tristate and bidirectional pins are outside Phase 1: use a cell with a plain input or output.`);
        continue;
      }
      attach({ name: `${inst.name}/${pin}`, inst, pin, net, drives: lp.direction === "output" });
    }
  }
  for (const n of nets.values()) if (!n.driver && n.sinks.length) problems.push(`Net ${n.name} has no driver (it reaches ${n.sinks.slice(0, 3).join(", ")}). Tie it with the package's tie cell or connect it to an input port.`);
  return { nodes, nets };
}

interface PortDeclarations {
  asyncSet: Set<string>;
  fpFromPort: (p: string) => boolean;
  fpToPort: (p: string) => boolean;
}

/** Clocks on input ports (generated ones on connected nodes), every signal port synchronous or asynchronous, driving cells every corner has. */
function checkPortEnvelope(opts: StaOptions, sdc: SdcConstraints, cornerCells: Map<string, CellRef>[], nodes: Map<string, NodeInfo>, signalPorts: StaPort[], relaxPorts: boolean, problems: string[]): PortDeclarations {
  const { netlist } = opts;
  const clockPorts = new Set(sdc.clocks.flatMap((c) => c.sources));
  for (const c of sdc.clocks) {
    if (c.generated) {
      for (const [what, n] of [["is generated on", c.sources[0]], ["has its -source on", c.generated.source]] as const)
        if (!nodes.has(n)) problems.push(`Generated clock ${c.name} ${what} ${n}, which is not a connected port or pin of ${netlist.name}. Name a port, or a pin as inst/pin.`);
      continue;
    }
    for (const s of c.sources) if (!signalPorts.some((p) => p.name === s && p.direction === "input")) problems.push(`Clock ${c.name} is defined on ${s}, which is not an input port of ${netlist.name}. Define it on the port that brings the clock in.`);
  }
  const asyncSet = new Set(opts.asyncPorts ?? []);
  const fpFromPort = (p: string) => sdc.falsePaths.some((f) => f.setup && f.hold && f.to.length === 0 && f.from.includes(`port:${p}`));
  const fpToPort = (p: string) => sdc.falsePaths.some((f) => f.setup && f.hold && f.from.length === 0 && f.to.includes(`port:${p}`));
  const undeclared: string[] = [];
  for (const p of signalPorts) {
    if (clockPorts.has(p.name)) continue;
    const sync = p.direction === "input" ? sdc.inputDelays.some((d) => d.port === p.name) : sdc.outputDelays.some((d) => d.port === p.name);
    const asyn = asyncSet.has(p.name) || (p.direction === "input" ? fpFromPort(p.name) : fpToPort(p.name));
    if (!sync && !asyn) undeclared.push(`${p.name} (${p.direction})`);
  }
  if (undeclared.length && !relaxPorts)
    problems.push(
      `Ports neither synchronous nor declared asynchronous: ${undeclared.join(", ")}. Give each a set_input_delay / set_output_delay against its clock, or declare it asynchronous with set_false_path -from (input) / -to (output) or the asyncPorts option.`,
    );
  for (const [port, dc] of Object.entries(sdc.drivingCells)) if (!cornerCells.every((m) => m.has(dc.cell))) problems.push(`set_driving_cell on ${port} names ${dc.cell}, which a corner's library lacks. Name a cell every corner defines.`);
  return { asyncSet, fpFromPort, fpToPort };
}

/** Wire and cell-arc edges, the flops, and a topological order; `loop` names nodes of a combinational loop instead. */
function buildTimingGraph(netlist: StaNetlist, lib0: Map<string, CellRef>, nodes: Map<string, NodeInfo>, nets: Map<string, NetInfo>): { out: Map<string, Edge[]>; order: string[]; flops: StaInstance[]; loop?: string[] } {
  const out = new Map<string, Edge[]>();
  const indeg = new Map<string, number>();
  for (const n of nodes.keys()) {
    out.set(n, []);
    indeg.set(n, 0);
  }
  const addEdge = (from: string, e: Edge) => {
    out.get(from)!.push(e);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  };
  for (const n of nets.values()) if (n.driver) for (const s of n.sinks) addEdge(n.driver, { kind: "wire", to: s, net: n.name });
  const flops: StaInstance[] = [];
  for (const inst of netlist.instances) {
    const ref = lib0.get(inst.cell)!;
    let isFlop = !!ref.cell.ff;
    for (const lp of ref.cell.pins) {
      const outNode = `${inst.name}/${lp.name}`;
      if (lp.direction !== "output" || !nodes.has(outNode)) {
        if (lp.timing.some((t) => isLaunchType(t.timingType))) isFlop = true;
        continue;
      }
      const seen = new Set<string>();
      for (const t of lp.timing) {
        if (isLaunchType(t.timingType) && !isIcgClockArc(ref.cell, lp, t)) isFlop = true;
        if (!propArc(ref.cell, lp, t)) continue;
        for (const rp of relatedPins(t)) {
          const from = `${inst.name}/${rp}`;
          if (!nodes.has(from) || seen.has(rp)) continue;
          seen.add(rp);
          addEdge(from, { kind: "cell", to: outNode, inst, outPin: lp.name, related: rp });
        }
      }
    }
    if (isFlop) flops.push(inst);
  }
  const order: string[] = [];
  {
    const deg = new Map(indeg);
    const queue = [...nodes.keys()].filter((n) => deg.get(n) === 0);
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i];
      order.push(n);
      for (const e of out.get(n)!) {
        deg.set(e.to, deg.get(e.to)! - 1);
        if (deg.get(e.to) === 0) queue.push(e.to);
      }
    }
    if (order.length !== nodes.size) return { out, order, flops, loop: [...nodes.keys()].filter((n) => deg.get(n)! > 0).slice(0, 6) };
  }
  return { out, order, flops };
}

/** Generated clocks: their masters (the one clock that reaches a pin source) and waveforms. Returns the clocks with them resolved. */
function resolveGeneratedClocks(sdc: SdcConstraints, out: Map<string, Edge[]>, genAt: Map<string, Set<string>>, problems: string[]): SdcClock[] {
  const reachCache = new Map<string, Set<string>>();
  /** Nodes a clock reaches structurally, stopping at another generated clock's target. */
  const reach = (c: SdcClock): Set<string> => {
    let r = reachCache.get(c.name);
    if (r) return r;
    r = new Set(c.sources);
    const stack = [...c.sources];
    while (stack.length) {
      const n = stack.pop()!;
      const own = genAt.get(n);
      if (own && !own.has(c.name)) continue;
      for (const e of out.get(n) ?? []) if (!r.has(e.to)) { r.add(e.to); stack.push(e.to); }
    }
    reachCache.set(c.name, r);
    return r;
  };
  const clocks = sdc.clocks.map((c) => (c.generated ? { ...c, generated: { ...c.generated } } : c));
  const byName = new Map(clocks.map((c) => [c.name, c]));
  const done = new Set(clocks.filter((c) => !c.generated).map((c) => c.name));
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of clocks) {
      if (!c.generated || done.has(c.name)) continue;
      const g = c.generated;
      if (g.master) {
        const m = byName.get(g.master);
        if (!m) {
          problems.push(`Generated clock ${c.name}: its master ${g.master} is not defined. Define it with create_clock.`);
          done.add(c.name);
          continue;
        }
        if (!done.has(m.name)) continue;
        if (!reach(m).has(g.source)) problems.push(`Generated clock ${c.name}: its master ${m.name} does not reach the -source ${g.source}. Give the master's port or a pin on its clock tree as -source.`);
      } else {
        const on = clocks.filter((m) => m.name !== c.name && reach(m).has(g.source));
        if (on.some((m) => !done.has(m.name))) continue;
        if (on.length === 0) {
          problems.push(`Generated clock ${c.name}: no clock reaches its -source ${g.source}. Define the master with create_clock on the port that drives it, or give -master_clock.`);
          done.add(c.name);
          continue;
        }
        if (on.length > 1) {
          problems.push(`Generated clock ${c.name}: clocks ${on.map((m) => m.name).join(", ")} all reach its -source ${g.source}. Name the master with -master_clock.`);
          done.add(c.name);
          continue;
        }
        g.master = on[0].name;
      }
      const w = generatedWaveform(byName.get(g.master)!, g);
      c.period = w.period;
      c.waveform = w.waveform;
      done.add(c.name);
      changed = true;
    }
  }
  for (const c of clocks) if (c.generated && !done.has(c.name)) problems.push(`Generated clock ${c.name}: its master chain loops back on itself. Give each generated clock a master defined before it.`);
  return clocks;
}

/** Edge relations between clocks, asynchronous groups, clock false paths and uncertainty. */
function clockRelations(sdc: SdcConstraints): ClockRelations {
  const clockByName = new Map(sdc.clocks.map((c) => [c.name, c]));
  const relCache = new Map<string, { setup: number; hold: number } | null>();
  const relation = (lc: string, le: Transition, cc: string, ce: Transition) => {
    const key = `${lc}|${le}|${cc}|${ce}`;
    if (relCache.has(key)) return relCache.get(key)!;
    const L = clockByName.get(lc)!, C = clockByName.get(cc)!;
    let k = 1;
    while (k <= 1000 && Math.abs((k * L.period) / C.period - Math.round((k * L.period) / C.period)) > 1e-6) k++;
    let r: { setup: number; hold: number } | null = null;
    if (k <= 1000) {
      const tl0 = L.waveform[tix(le)], tc0 = C.waveform[tix(ce)];
      let setup = Infinity, hold = -Infinity;
      for (let i = 0; i < k; i++) {
        const tl = tl0 + i * L.period;
        const next = tc0 + Math.ceil(r9((tl - tc0) / C.period) + 1e-9) * C.period;
        const prev = tc0 + Math.floor(r9((tl - tc0) / C.period)) * C.period;
        setup = Math.min(setup, r9(next - tl <= 1e-9 ? next + C.period - tl : next - tl));
        hold = Math.max(hold, r9(prev - tl));
      }
      r = { setup, hold };
    }
    relCache.set(key, r);
    return r;
  };
  const asyncClocks = (a: string, b: string) =>
    a !== b && sdc.clockGroups.some((groups) => { const ga = groups.findIndex((g) => g.includes(a)), gb = groups.findIndex((g) => g.includes(b)); return ga >= 0 && gb >= 0 && ga !== gb; });
  const clockFalse = (lc: string, cc: string, check: "setup" | "hold") =>
    sdc.falsePaths.some((f) => {
      const objs = [...f.from, ...f.to];
      if (!f[check] || objs.length === 0 || !objs.every((o) => o.startsWith("clock:"))) return false;
      return (f.from.length === 0 || f.from.includes(`clock:${lc}`)) && (f.to.length === 0 || f.to.includes(`clock:${cc}`));
    });
  const uncertainty = (clock: string, check: "setup" | "hold") => {
    let v = 0;
    for (const u of sdc.uncertainty) if (u[check] !== undefined && u.clock === null) v = u[check]!;
    for (const u of sdc.uncertainty) if (u[check] !== undefined && u.clock === clock) v = u[check]!;
    return v;
  };
  return { relation, asyncClocks, clockFalse, uncertainty };
}

/** The design-level findings once every corner is timed: unrelated clocks, unclocked flops, failing checks, design rules. */
function finishResult(d: TimingDesign): StaResult {
  const { result, rangeKeys, unrelated, unclocked } = d;
  const mode = result.mode;
  result.rangeViolations = [...rangeKeys.values()];
  if (unrelated.size) result.errors.push(`Clocks ${[...unrelated].join("; ")} have no common period within 1000 cycles, so paths between them cannot be timed. Declare them asynchronous with set_clock_groups -asynchronous, or make their periods related.`);
  if (unclocked.size) {
    const msg = `Flops whose clock pin no clock reaches: ${[...unclocked].join(", ")}. Define the clock on the input port that drives them with create_clock (or a generated clock on the divider's output with create_generated_clock), and drive the clock pin through buffers, inverters and integrated clock-gating cells only.`;
    if (mode === "signoff") result.errors.push(msg);
    else result.warnings.push(msg);
  }
  for (const k of CHECKS) {
    const w = result.worst[k];
    if (w && w.slack < 0) result.errors.push(`${k} fails: worst slack ${w.slack} ns at ${w.endpoint} (corner ${w.corner}). ${FIX[k]}`);
  }
  const drv: string[] = [];
  if (result.slewViolations.length) drv.push(`${result.slewViolations.length} slew (max_transition) violation(s), first ${result.slewViolations[0].pin} ${result.slewViolations[0].slew} ns > ${result.slewViolations[0].limit} ns at ${result.slewViolations[0].corner}: buffer the net or upsize its driver.`);
  if (result.capViolations.length) drv.push(`${result.capViolations.length} capacitance (max_capacitance) violation(s), first ${result.capViolations[0].pin} ${result.capViolations[0].load} pF > ${result.capViolations[0].limit} pF at ${result.capViolations[0].corner}: split the load with buffers or upsize the driver.`);
  if (result.fanoutViolations.length) drv.push(`${result.fanoutViolations.length} fanout violation(s), first ${result.fanoutViolations[0].pin} drives ${result.fanoutViolations[0].fanout} > ${result.fanoutViolations[0].limit}: buffer the net into a tree.`);
  if (result.rangeViolations.length) {
    const r = result.rangeViolations[0];
    drv.push(`${result.rangeViolations.length} Liberty lookup(s) above the characterised range, first ${r.instance} (${r.cell}) ${r.arc} ${r.table} at ${r.x} / ${r.y} (table ends at ${r.xMax} / ${r.yMax}) at ${r.corner}: the timer clamps rather than extrapolates, so the value is not sign-off quality. Reduce the slew or load with buffering or a stronger cell.`);
  }
  if (mode === "signoff") result.errors.push(...drv);
  else result.warnings.push(...drv);
  result.clean = result.errors.length === 0;
  return result;
}

/** Times the design; `sdfOut` collects each corner's delays for the SDF writer, `relaxPorts` lets undeclared ports through. */
export function timeDesign(opts: StaOptions, sdfOut?: SdfCorner[], relaxPorts = false): StaResult {
  const mode = opts.mode ?? "signoff";
  const result = emptyResult(mode);
  const refuse = (msgs: string[]) => {
    result.refused = true;
    result.errors.push(...msgs);
    return result;
  };
  const { netlist } = opts;
  if (opts.corners.length === 0) return refuse(["No corner to time. Pass the package's SS, TT and FF corners, each with its Liberty files."]);

  const signalPorts = netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  let sdc: SdcConstraints;
  try {
    sdc =
      typeof opts.sdc === "string"
        ? parseSdc(opts.sdc, { ports: netlist.ports, design: netlist.name, pins: netlist.instances.flatMap((i) => Object.keys(i.pins).map((p) => `${i.name}/${p}`)) })
        : opts.sdc;
  } catch (e) {
    return refuse([(e as Error).message]);
  }

  const problems: string[] = [];
  const cornerCells = loadCornerLibraries(opts, problems);
  if (problems.length) return refuse(problems);
  checkCellEnvelope(opts, cornerCells, problems);
  if (problems.length) return refuse(problems);

  const lib0 = cornerCells[0];
  const { nodes, nets } = buildConnectivity(netlist, lib0, signalPorts, problems);
  const { asyncSet, fpFromPort, fpToPort } = checkPortEnvelope(opts, sdc, cornerCells, nodes, signalPorts, relaxPorts, problems);
  if (problems.length) return refuse(problems);

  const { out, order, flops, loop } = buildTimingGraph(netlist, lib0, nodes, nets);
  if (loop) return refuse([`Combinational loop through ${loop.join(", ")}. Break it with a flip-flop in the RTL; Phase 1 times loop-free logic only.`]);

  const genAt = new Map<string, Set<string>>();
  for (const c of sdc.clocks) if (c.generated) genAt.set(c.sources[0], new Set([...(genAt.get(c.sources[0]) ?? []), c.name]));
  const clocks = resolveGeneratedClocks(sdc, out, genAt, problems);
  if (problems.length) return refuse(problems);
  sdc = { ...sdc, clocks };
  result.generatedClocks = clocks.filter((c) => c.generated).map((c) => ({ name: c.name, master: c.generated!.master, source: c.generated!.source, target: c.sources[0], period: c.period, waveform: c.waveform }));
  const derate = opts.clockDerate ?? { early: 1, late: 1 };
  if (!(derate.early > 0 && derate.late > 0 && derate.early <= derate.late)) return refuse([`clockDerate ${derate.early} / ${derate.late}: give positive factors with early <= late, as in { early: 0.92, late: 1.08 }.`]);

  const extraClock = (node: string): { min: number; max: number } => {
    const v = opts.clockArrivals?.[node];
    if (v === undefined) return { min: 0, max: 0 };
    return typeof v === "number" ? { min: v, max: v } : v;
  };
  for (const k of Object.keys(opts.clockArrivals ?? {})) if (!nodes.has(k)) result.warnings.push(`clockArrivals names ${k}, which is not a connected pin; it is ignored. Name the flop's clock pin as inst/pin.`);

  const d: TimingDesign = {
    opts,
    result,
    problems,
    sdc,
    cornerCells,
    nodes,
    nets,
    out,
    order,
    flops,
    genAt,
    primaryClocks: sdc.clocks.filter((c) => !c.generated),
    generatedClocks: sdc.clocks.filter((c) => c.generated),
    derate,
    crprOn: opts.crpr ?? opts.clockDerate !== undefined,
    clockByName: new Map(sdc.clocks.map((c) => [c.name, c])),
    clocks: clockRelations(sdc),
    asyncSet,
    fpFromPort,
    fpToPort,
    extraClock,
    unrelated: new Set<string>(),
    unclocked: new Set<string>(),
    activity: opts.activity ?? 0.1,
    maxPaths: opts.maxPaths ?? 5,
    rangeKeys: new Map<string, StaRangeViolation>(),
  };
  opts.corners.forEach((corner, ci) => timeCorner(d, corner, ci, sdfOut));
  if (problems.length) return refuse(problems);
  return finishResult(d);
}

const FIX: Record<StaCheck, string> = {
  setup: "Shorten the path (upsize, buffer long wires, restructure logic) or relax the clock period.",
  hold: "Add delay cells on the data path to the endpoint (hold repair at FF) or reduce the clock skew at the capturing flop.",
  recovery: "Synchronise the reset release to the clock (a reset synchroniser) or shorten the reset path.",
  removal: "Delay the reset release at the flop (delay cells on the reset path) or reduce the clock skew at that flop.",
  clock_gating_setup: "Make the gating enable arrive earlier: shorten the enable logic, register the enable closer to the clock-gating cell, or relax the clock period.",
  clock_gating_hold: "Delay the gating enable (delay cells in front of the clock-gating cell's enable) or reduce the clock skew at the clock-gating cell.",
};

// =====================================================================================
// Netlist edits for repair
// =====================================================================================

/**
 * Puts a buffer (or delay cell) between a net's driver and some of its sinks: the sinks move to a
 * new net driven by the buffer's output. Returns a new netlist; the input is not changed.
 */
export function insertBuffer(netlist: StaNetlist, opts: { net: string; sinks: string[]; cell: string; input: string; output: string; name?: string; newNet?: string }): StaNetlist {
  const taken = new Set(netlist.instances.map((i) => i.name));
  let name = opts.name ?? `${opts.net}_buf`;
  for (let k = 1; taken.has(name); k++) name = `${opts.name ?? `${opts.net}_buf`}_${k}`;
  const nets = new Set([...netlist.instances.flatMap((i) => Object.values(i.pins)), ...netlist.ports.map((p) => p.net ?? p.name)]);
  let newNet = opts.newNet ?? `${name}_out`;
  for (let k = 1; nets.has(newNet); k++) newNet = `${opts.newNet ?? `${name}_out`}_${k}`;
  const moved = new Set(opts.sinks);
  const instances = netlist.instances.map((inst) => {
    const pins = { ...inst.pins };
    let changed = false;
    for (const [pin, net] of Object.entries(pins))
      if (net === opts.net && moved.has(`${inst.name}/${pin}`)) {
        pins[pin] = newNet;
        changed = true;
        moved.delete(`${inst.name}/${pin}`);
      }
    return changed ? { ...inst, pins } : inst;
  });
  const ports = netlist.ports.map((p) => {
    if ((p.net ?? p.name) === opts.net && p.direction === "output" && moved.has(p.name)) {
      moved.delete(p.name);
      return { ...p, net: newNet };
    }
    return p;
  });
  if (moved.size) throw new Error(`insertBuffer: ${[...moved].join(", ")} ${moved.size === 1 ? "is not a sink" : "are not sinks"} of net ${opts.net}. Name the sinks as inst/pin (or an output port).`);
  instances.push({ name, cell: opts.cell, pins: { [opts.input]: opts.net, [opts.output]: newNet } });
  return { ...netlist, ports, instances };
}
