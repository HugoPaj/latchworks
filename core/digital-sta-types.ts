// Shared model of the foundry digital flow's static timing (`core/digital-sta.ts` is the entry):
// the netlist, parasitics and corner types, the parsed SDC, the timer's options and results, the
// Liberty unit context and arc predicates, the RC tree with its Elmore delays, and the arrival
// records the engine propagates, and the design as the engine prepares it for every corner.
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers.

import type { LibertyCell, LibertyLibrary, LibertyPin, LibertyTable, LibertyTiming } from "./macro-char.ts";
import { r9 } from "./digital-util.ts";

export type Transition = "rise" | "fall";
export const TRS: Transition[] = ["rise", "fall"];
export const tix = (t: Transition) => (t === "rise" ? 0 : 1);
export const flip = (t: Transition): Transition => (t === "rise" ? "fall" : "rise");

// =====================================================================================
// Netlist and parasitics
// =====================================================================================

export interface StaPort {
  name: string;
  direction: "input" | "output";
  /** The net the port connects to (default: the port's name). */
  net?: string;
  /** Power and ground ports are not timed. */
  use?: "signal" | "power" | "ground";
}

export interface StaInstance {
  name: string;
  /** Liberty cell name. */
  cell: string;
  /** Pin -> net. */
  pins: Record<string, string>;
}

/** A flat netlist mapped onto a Liberty library. Nodes are named `inst/pin` and ports by name. */
export interface StaNetlist {
  name: string;
  ports: StaPort[];
  instances: StaInstance[];
}

/** A resistor of an RC tree, between two nodes (pin nodes `inst/pin`, port names, or any other name for an internal node). */
export interface StaRcSegment {
  from: string;
  to: string;
  /** kΩ */
  res: number;
  /** Wire capacitance at `to`, pF. */
  cap?: number;
}

/**
 * A net's wiring. With `segments` it is an RC tree rooted at the driver (no loops). Otherwise it
 * is lumped: `res` (kΩ) and `cap` (pF) drawn as a star from the driver, half the wire capacitance
 * at the driver and half shared among the sinks, each sink behind `res`.
 */
export interface StaNetRc {
  net: string;
  res?: number;
  cap?: number;
  segments?: StaRcSegment[];
  /** Extra wire capacitance at nodes, pF. */
  caps?: Record<string, number>;
}

export interface StaCorner {
  /** "ss", "tt", "ff", or the package's name for the corner. */
  name: string;
  libraries: LibertyLibrary[];
  /** Scales the wire R and C at this corner (default 1). */
  rcScale?: { res?: number; cap?: number };
}

// =====================================================================================
// SDC
// =====================================================================================

/** How a `create_generated_clock` derives its waveform from its master. */
export interface SdcGeneratedClock {
  /** The master clock; empty until the timer finds the one clock that reaches `source`. */
  master: string;
  /** `-source`: a port or `inst/pin` on the master's network. */
  source: string;
  divideBy?: number;
  multiplyBy?: number;
  invert?: boolean;
  /** Percent. */
  dutyCycle?: number;
}

export interface SdcClock {
  name: string;
  /** ns (0 for a generated clock whose master is found only when timing). */
  period: number;
  /** Rise and fall edge times within the period, ns. */
  waveform: [number, number];
  /** Source ports (empty: a virtual clock); for a generated clock its one target, a port or `inst/pin`. */
  sources: string[];
  generated?: SdcGeneratedClock;
}

/** A generated clock's period and edges from its master's (SDC: `-divide_by` takes master edges 1, N+1, 2N+1). */
export function generatedWaveform(master: Pick<SdcClock, "period" | "waveform">, g: Pick<SdcGeneratedClock, "divideBy" | "multiplyBy" | "invert" | "dutyCycle">): { period: number; waveform: [number, number] } {
  const P = master.period, [r, f] = master.waveform;
  let period: number, rise: number, fall: number;
  if (g.multiplyBy !== undefined) {
    period = P / g.multiplyBy;
    rise = r / g.multiplyBy;
    fall = g.dutyCycle !== undefined ? rise + (period * g.dutyCycle) / 100 : rise + (f - r) / g.multiplyBy;
  } else {
    const n = g.divideBy ?? 1;
    period = P * n;
    // master edge k (1-based): odd k a rise, even k a fall
    const edge = (k: number) => (k % 2 === 1 ? r + ((k - 1) / 2) * P : f + ((k - 2) / 2) * P);
    rise = edge(1);
    fall = g.dutyCycle !== undefined ? rise + (period * g.dutyCycle) / 100 : edge(n + 1);
  }
  if (g.invert) [rise, fall] = [fall, rise + period];
  const shift = Math.floor(r9(rise / period)) * period;
  return { period: r9(period), waveform: [r9(rise - shift), r9(fall - shift)] };
}

export interface SdcPortDelay {
  port: string;
  clock: string;
  clockFall: boolean;
  max?: number;
  min?: number;
}

/** Objects as `port:<name>`, `clock:<name>` or `pin:<inst>/<pin>`. */
export interface SdcFalsePath {
  from: string[];
  to: string[];
  setup: boolean;
  hold: boolean;
}

export interface SdcDrivingCell {
  cell: string;
  pin?: string;
  fromPin?: string;
  inputTransition: { rise: number; fall: number };
}

export interface SdcConstraints {
  clocks: SdcClock[];
  /** In order; a later entry wins. `clock: null` applies to every clock. */
  uncertainty: { clock: string | null; setup?: number; hold?: number }[];
  /** Each `set_clock_groups`: its groups of clock names, none of which is timed against another group. */
  clockGroups: string[][][];
  inputDelays: SdcPortDelay[];
  outputDelays: SdcPortDelay[];
  falsePaths: SdcFalsePath[];
  drivingCells: Record<string, SdcDrivingCell>;
  inputTransitions: Record<string, number>;
  /** Port -> external load, pF. */
  loads: Record<string, number>;
  maxFanout?: number;
  /** pF */
  maxCapacitance?: number;
  /** ns */
  maxTransition?: number;
}

export function emptySdc(): SdcConstraints {
  return { clocks: [], uncertainty: [], clockGroups: [], inputDelays: [], outputDelays: [], falsePaths: [], drivingCells: {}, inputTransitions: {}, loads: {} };
}

// =====================================================================================
// Timing
// =====================================================================================

/** `clock_gating_setup` / `clock_gating_hold`: the enable of an integrated clock-gating cell against its clock pin. */
export type StaCheck = "setup" | "hold" | "recovery" | "removal" | "clock_gating_setup" | "clock_gating_hold";
export const CHECKS: StaCheck[] = ["setup", "hold", "recovery", "removal", "clock_gating_setup", "clock_gating_hold"];
export const LATE_CHECKS: StaCheck[] = ["setup", "recovery", "clock_gating_setup"];

export interface StaStage {
  /** Pin node (`inst/pin`) or port. */
  pin: string;
  kind: "clock" | "input" | "launch" | "cell" | "wire";
  cell?: string;
  net?: string;
  transition: Transition;
  /** Delay of this stage (cell or wire), ns. */
  delay: number;
  /** Slew at the pin, ns. */
  slew: number;
  /** Arrival at the pin, ns from the launching edge. */
  arrival: number;
}

export interface StaPath {
  check: StaCheck;
  corner: string;
  slack: number;
  startpoint: string;
  endpoint: string;
  launchClock: string;
  captureClock: string;
  /** Data arrival, ns after the launch edge. */
  arrival: number;
  /** Required time, ns after the launch edge. */
  required: number;
  /** The check's own margin (setup, hold, recovery or removal time, or the output delay), ns. */
  margin: number;
  /**
   * Clock reconvergence pessimism removed, ns (set when CRPR is on): the late minus the early
   * arrival at the deepest clock-tree node the launch and capture clock paths share. Already in
   * `required` (added for setup-like checks, taken off for hold-like ones).
   */
  crpr?: number;
  /** The clock-tree node the launch and capture clocks share last (CRPR on and a common node found). */
  crprNode?: string;
  stages: StaStage[];
}

export interface StaCheckSummary {
  /** Worst slack (null: nothing of this kind is checked). */
  wns: number | null;
  /** Sum of negative slacks. */
  tns: number;
  endpoints: number;
  violations: number;
  /** The worst paths, worst first. */
  paths: StaPath[];
}

export interface StaPower {
  /** µW */
  switching: number;
  internal: number;
  leakage: number;
  total: number;
}

export interface StaSlewViolation { corner: string; pin: string; slew: number; limit: number }
export interface StaCapViolation { corner: string; pin: string; load: number; limit: number }
export interface StaFanoutViolation { corner: string; pin: string; fanout: number; limit: number }
export interface StaRangeViolation {
  corner: string;
  instance: string;
  cell: string;
  arc: string;
  table: string;
  /** Query (index1 quantity, index2 quantity) in ns / pF. */
  x: number;
  y: number;
  /** The table's last index on each axis, ns / pF. */
  xMax: number;
  yMax: number;
}

export interface StaCornerReport {
  corner: string;
  checks: Record<StaCheck, StaCheckSummary>;
  power: StaPower;
  /**
   * Clock arrival (latency) at every flop and clock-gating clock pin: min / max over the edges, ns;
   * `gates` lists the integrated clock-gating cells on the late clock path, root first.
   */
  clockLatency: Record<string, { min: number; max: number; gates?: string[] }>;
}

export interface StaWorst {
  slack: number;
  corner: string;
  endpoint: string;
}

export interface StaResult {
  /** No negative slack; in "signoff" mode also no design-rule or out-of-range lookup left. */
  clean: boolean;
  mode: "repair" | "signoff";
  /** Set when the design is outside the Phase 1 envelope; nothing was timed. */
  refused: boolean;
  /** Each says what to do. */
  errors: string[];
  warnings: string[];
  corners: StaCornerReport[];
  worst: Record<StaCheck, StaWorst | null>;
  /** Generated clocks as timed: master, period and edges. */
  generatedClocks: { name: string; master: string; source: string; target: string; period: number; waveform: [number, number] }[];
  slewViolations: StaSlewViolation[];
  capViolations: StaCapViolation[];
  fanoutViolations: StaFanoutViolation[];
  /** Liberty lookups above a table's characterised range (clamped, never extrapolated). */
  rangeViolations: StaRangeViolation[];
}

export interface StaOptions {
  netlist: StaNetlist;
  /** One per corner; the flow passes SS, TT and FF. */
  corners: StaCorner[];
  /** SDC text or parsed constraints. */
  sdc: string | SdcConstraints;
  nets?: StaNetRc[];
  /** "repair" lists design-rule and range problems for the repair steps; "signoff" (default) fails on them. */
  mode?: "repair" | "signoff";
  /** Ports declared asynchronous (not timed), besides set_false_path. */
  asyncPorts?: string[];
  /** Extra clock arrival at a flop's clock pin (`inst/pin`), ns: a skew the clock tree is known to add. */
  clockArrivals?: Record<string, number | { min: number; max: number }>;
  /** Fraction of clock cycles in which a data net toggles (default 0.1). */
  activity?: number;
  /** Worst paths kept per check and corner (default 5). */
  maxPaths?: number;
  /**
   * On-chip variation on the clock network: every clock cell and wire delay is scaled by `late`
   * on late arrivals and `early` on early ones (e.g. 1.08 / 0.92).
   */
  clockDerate?: { early: number; late: number };
  /** Clock reconvergence pessimism removal (default on when `clockDerate` is given, else off). */
  crpr?: boolean;
}

export interface LibCtx {
  lib: LibertyLibrary;
  /** ns per library time unit */
  t: number;
  /** pF per library capacitance unit */
  c: number;
  /** µW per library leakage unit */
  leak: number;
}

export interface CellRef {
  cell: LibertyCell;
  ctx: LibCtx;
  pins: Map<string, LibertyPin>;
}

export function unitScale(s: string, table: Record<string, number>, what: string): number {
  const m = /^\s*([0-9.eE+-]*)\s*([a-zA-Z]+)\s*$/.exec(s);
  const unit = m?.[2].toLowerCase();
  if (!m || !unit || table[unit] === undefined) throw new Error(`Liberty ${what} unit "${s}" is not understood. Give a unit such as ${Object.keys(table).slice(0, 3).join(", ")}.`);
  return (m[1] ? Number(m[1]) : 1) * table[unit];
}

export function libCtx(lib: LibertyLibrary): LibCtx {
  const capUnit = lib.capacitiveLoadUnit[1].toLowerCase();
  const capTable: Record<string, number> = { pf: 1, ff: 1e-3, nf: 1e3 };
  if (capTable[capUnit] === undefined) throw new Error(`Liberty capacitive_load_unit "${lib.capacitiveLoadUnit[1]}" is not understood. Use pf or ff.`);
  return {
    lib,
    t: unitScale(lib.timeUnit, { ns: 1, ps: 1e-3, us: 1e3, fs: 1e-6 }, "time"),
    c: lib.capacitiveLoadUnit[0] * capTable[capUnit],
    leak: unitScale(lib.leakagePowerUnit, { uw: 1, nw: 1e-3, pw: 1e-6, mw: 1e3, w: 1e6, fw: 1e-9 }, "leakage power"),
  };
}

export const isIcgCell = (c: LibertyCell) => c.clockGatingIntegratedCell !== undefined && c.clockGatingIntegratedCell !== "";
/** The edge an integrated clock-gating cell's enable is checked against: a negative-edge latch type gates on the falling edge. */
export const icgEdge = (c: LibertyCell): "rising" | "falling" => (/negedge|_neg/i.test(c.clockGatingIntegratedCell ?? "") ? "falling" : "rising");
export const isConstraintType = (t?: string) => !!t && /^(setup|hold|recovery|removal)_(rising|falling)$/.test(t);
export const isLaunchType = (t?: string) => t === "rising_edge" || t === "falling_edge";
export const isDataArcType = (t?: string) => t === undefined || t === "combinational" || t === "combinational_rise" || t === "combinational_fall" || t === "clear" || t === "preset";
export const isGatingCheckType = (t?: string) => t === "clock_gating_setup" || t === "clock_gating_hold";
/** An integrated clock-gating cell's clock pin to gated-clock output arc, whatever its timing type (the clock passes through it). */
export const isIcgClockArc = (cell: LibertyCell, out: LibertyPin, t: LibertyTiming) =>
  isIcgCell(cell) && !isConstraintType(t.timingType) && !isGatingCheckType(t.timingType) && (out.clockGateOutPin ?? true) &&
  t.relatedPin.split(/\s+/).some((rp) => cell.pins.find((p) => p.name === rp)?.clockGateClockPin === true);
/** `@clock:edge` on the clock network. */
export const clockTag = (tag: string): { clock: string; edge: Transition } => {
  const i = tag.lastIndexOf(":");
  return { clock: tag.slice(1, i), edge: tag.slice(i + 1) as Transition };
};
/** `clock:edge`, with CRPR also the launch's clock-tree leaf and its transition (`\u0000leaf\u0000tr`). */
export const dataTag = (tag: string): { clock: string; edge: Transition; leaf: { node: string; tr: Transition } | null } => {
  const parts = tag.split("\u0000");
  const i = parts[0].lastIndexOf(":");
  return { clock: parts[0].slice(0, i), edge: parts[0].slice(i + 1) as Transition, leaf: parts.length === 3 ? { node: parts[1], tr: parts[2] as Transition } : null };
};
/** Arcs signals (data and clocks) propagate through. */
export const propArc = (cell: LibertyCell, out: LibertyPin, t: LibertyTiming) => isDataArcType(t.timingType) || isIcgClockArc(cell, out, t);
export const relatedPins = (t: LibertyTiming) => t.relatedPin.split(/\s+/).filter(Boolean);
export const nonEmpty = (t?: LibertyTable) => !!t && t.values.length > 0 && t.values[0].length > 0;

export function arcOutputs(t: LibertyTiming, inTr: Transition): Transition[] {
  let outs: Transition[] = t.timingSense === "positive_unate" ? [inTr] : t.timingSense === "negative_unate" ? [flip(inTr)] : ["rise", "fall"];
  if (t.timingType === "combinational_rise") outs = outs.filter((o) => o === "rise");
  if (t.timingType === "combinational_fall") outs = outs.filter((o) => o === "fall");
  return outs.filter((o) => nonEmpty(o === "rise" ? t.cellRise : t.cellFall));
}

/** An RC tree in absolute units: parent of each node, resistance to it, wire cap at it. */
export interface NetTree {
  root: string;
  order: string[];
  parent: Map<string, string>;
  res: Map<string, number>;
  cap: Map<string, number>;
}

export function buildNetTree(net: string, driver: string, sinks: string[], rc: StaNetRc | undefined, rScale = 1, cScale = 1): NetTree {
  const tree: NetTree = { root: driver, order: [driver], parent: new Map(), res: new Map(), cap: new Map([[driver, 0]]) };
  const addCap = (n: string, c: number) => tree.cap.set(n, (tree.cap.get(n) ?? 0) + c * cScale);
  if (!rc || !rc.segments || rc.segments.length === 0) {
    const r = (rc?.res ?? 0) * rScale, c = rc?.cap ?? 0;
    if (r <= 0 || sinks.length === 0) addCap(driver, c);
    else {
      addCap(driver, c / 2);
      for (const s of sinks) {
        tree.order.push(s);
        tree.parent.set(s, driver);
        tree.res.set(s, r);
        tree.cap.set(s, 0);
        addCap(s, c / 2 / sinks.length);
      }
    }
    for (const s of sinks) if (!tree.cap.has(s)) tree.cap.set(s, 0);
  } else {
    const adj = new Map<string, { other: string; res: number; seg: number }[]>();
    const parentSeg = new Map<string, number>();
    rc.segments.forEach((s, k) => {
      if (!(s.res >= 0)) throw new Error(`Net ${net}: segment ${s.from} - ${s.to} has resistance ${s.res}. Give every segment a resistance of 0 or more, in kOhm.`);
      for (const [a, b] of [[s.from, s.to], [s.to, s.from]]) {
        const l = adj.get(a) ?? [];
        l.push({ other: b, res: s.res, seg: k });
        adj.set(a, l);
      }
    });
    if (!adj.has(driver)) throw new Error(`Net ${net}: no RC segment touches the driver ${driver}. Start the tree at the driving pin.`);
    const seen = new Set([driver]);
    const stack: string[] = [driver];
    while (stack.length) {
      const n = stack.pop()!;
      for (const e of adj.get(n) ?? []) {
        if (parentSeg.get(n) === e.seg) continue;
        if (seen.has(e.other)) {
          throw new Error(`Net ${net}: the RC segments form a loop at ${e.other}. Give the net as a tree (no meshes) rooted at ${driver}.`);
        }
        seen.add(e.other);
        tree.parent.set(e.other, n);
        parentSeg.set(e.other, e.seg);
        tree.res.set(e.other, e.res * rScale);
        tree.order.push(e.other);
        if (!tree.cap.has(e.other)) tree.cap.set(e.other, 0);
        stack.push(e.other);
      }
    }
    if (seen.size !== adj.size) {
      const lost = [...adj.keys()].filter((k) => !seen.has(k));
      throw new Error(`Net ${net}: RC nodes ${lost.join(", ")} are not connected to the driver ${driver}. Join them to the tree or remove them.`);
    }
    for (const s of rc.segments) if (s.cap) addCap(s.to, s.cap);
    for (const s of sinks) if (!seen.has(s)) throw new Error(`Net ${net}: the sink ${s} is not on the RC tree. Add a segment that reaches it.`);
  }
  for (const [n, c] of Object.entries(rc?.caps ?? {})) {
    if (!tree.cap.has(n)) throw new Error(`Net ${net}: a capacitance is given at ${n}, which is not on the net's tree. Put it on a node of the tree.`);
    addCap(n, c);
  }
  return tree;
}

/** Downstream capacitance and Elmore delay of every node, with `pinCap` added at the pins. */
export function elmore(tree: NetTree, pinCap: Map<string, number>): { delay: Map<string, number>; total: number } {
  const down = new Map<string, number>();
  for (const n of tree.order) down.set(n, (tree.cap.get(n) ?? 0) + (pinCap.get(n) ?? 0));
  for (let i = tree.order.length - 1; i > 0; i--) {
    const n = tree.order[i];
    const p = tree.parent.get(n)!;
    down.set(p, down.get(p)! + down.get(n)!);
  }
  const delay = new Map<string, number>([[tree.root, 0]]);
  for (let i = 1; i < tree.order.length; i++) {
    const n = tree.order[i];
    delay.set(n, delay.get(tree.parent.get(n)!)! + tree.res.get(n)! * down.get(n)!);
  }
  return { delay, total: down.get(tree.root)! };
}

// =====================================================================================
// Arrivals and the timing graph
// =====================================================================================

export interface Prev {
  node: string;
  tr: Transition;
  tag: string;
  /** The previous node's arrival is in the clock map. */
  clock: boolean;
  kind: StaStage["kind"];
  delay: number;
  cell?: string;
  net?: string;
}

export interface Arr {
  max: number;
  min: number;
  maxSlew: number;
  minSlew: number;
  maxPrev: Prev | null;
  minPrev: Prev | null;
}

export type ArrMap = Map<string, Map<string, [Arr | null, Arr | null]>>;

export function mergeArr(map: ArrMap, node: string, tag: string, tr: Transition, max: number, maxSlew: number, maxPrev: Prev | null, min: number, minSlew: number, minPrev: Prev | null) {
  let tags = map.get(node);
  if (!tags) map.set(node, (tags = new Map()));
  let pair = tags.get(tag);
  if (!pair) tags.set(tag, (pair = [null, null]));
  const cur = pair[tix(tr)];
  if (!cur) {
    pair[tix(tr)] = { max, min, maxSlew, minSlew, maxPrev, minPrev };
    return;
  }
  if (max > cur.max) {
    cur.max = max;
    cur.maxPrev = maxPrev;
  }
  if (min < cur.min) {
    cur.min = min;
    cur.minPrev = minPrev;
  }
  cur.maxSlew = Math.max(cur.maxSlew, maxSlew);
  cur.minSlew = Math.min(cur.minSlew, minSlew);
}

export interface NodeInfo {
  name: string;
  inst?: StaInstance;
  pin?: string;
  port?: StaPort;
  net?: string;
  /** Drives its net (instance output, input port) or is driven (instance input, output port). */
  drives: boolean;
}

export interface NetInfo {
  name: string;
  driver: string | null;
  sinks: string[];
}

export type Edge = { kind: "wire"; to: string; net: string } | { kind: "cell"; to: string; inst: StaInstance; outPin: string; related: string };

/** What `emitSdf` collects per corner: wire delays, cell arc delays and timing-check values. */
export interface SdfCorner {
  corner: string;
  /** sink node -> driver node and Elmore delay */
  wires: Map<string, { driver: string; delay: number }>;
  arcs: Map<string, SdfArc>;
  checks: Map<string, SdfCheck>;
}
export interface SdfArc {
  inst: string;
  cell: string;
  from: string;
  to: string;
  edge: "" | "posedge" | "negedge";
  rise?: { min: number; max: number };
  fall?: { min: number; max: number };
}
export interface SdfCheck {
  inst: string;
  cell: string;
  kind: "SETUP" | "HOLD" | "RECOVERY" | "REMOVAL";
  pin: string;
  clock: string;
  edge: "posedge" | "negedge";
  value: number;
}

// =====================================================================================
// The design as the engine prepares it for every corner
// =====================================================================================

/** How two clocks' edges relate, and the SDC exceptions between them. */
export interface ClockRelations {
  /** The tightest setup and hold edge separation within the clocks' common period (null: none within 1000 cycles). */
  relation: (lc: string, le: Transition, cc: string, ce: Transition) => { setup: number; hold: number } | null;
  asyncClocks: (a: string, b: string) => boolean;
  clockFalse: (lc: string, cc: string, check: "setup" | "hold") => boolean;
  uncertainty: (clock: string, check: "setup" | "hold") => number;
}

/** The design as prepared for timing: what every corner shares. Corners add to `result`, `problems` and the sets. */
export interface TimingDesign {
  opts: StaOptions;
  result: StaResult;
  problems: string[];
  /** The constraints with every generated clock's master, period and edges resolved. */
  sdc: SdcConstraints;
  cornerCells: Map<string, CellRef>[];
  nodes: Map<string, NodeInfo>;
  nets: Map<string, NetInfo>;
  out: Map<string, Edge[]>;
  /** Every node in topological order. */
  order: string[];
  flops: StaInstance[];
  /** A generated clock's target -> the generated clocks defined on it. */
  genAt: Map<string, Set<string>>;
  primaryClocks: SdcClock[];
  generatedClocks: SdcClock[];
  derate: { early: number; late: number };
  crprOn: boolean;
  clockByName: Map<string, SdcClock>;
  clocks: ClockRelations;
  asyncSet: Set<string>;
  fpFromPort: (p: string) => boolean;
  fpToPort: (p: string) => boolean;
  extraClock: (node: string) => { min: number; max: number };
  unrelated: Set<string>;
  unclocked: Set<string>;
  activity: number;
  maxPaths: number;
  rangeKeys: Map<string, StaRangeViolation>;
}
