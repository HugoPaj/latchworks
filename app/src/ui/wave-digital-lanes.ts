// Logic and bus lanes of the result viewer (Waveforms.tsx): which plotted signals are read as
// logic and which are grouped as buses (kept per view slot, `WaveViewState.digital`), the lanes
// that replace their analog ones, and the edits the menus make. The logic itself (levels, bus
// values, bit order) is core/wave-digital.ts; drawing is wave-digital-draw.ts.
// Pure: no DOM, no React.

import { busName, decodeBus, defaultLogicLevels, orderBusBits, toLogic, type BusSegment, type LogicSegment, type Radix } from "../../../core/wave-digital.ts";
import type { ResultSet } from "../model/results.ts";
import type { Curve, Lane } from "./waveview.ts";

/** A threshold and hysteresis set by hand; either left out follows the default. */
export interface LogicLevels {
  threshold?: number;
  hysteresis?: number;
}

export interface WaveBus extends LogicLevels {
  id: string;
  name: string;
  /** The bits' variable names (`v(d_3)`), most significant first. */
  bits: string[];
  radix: Radix;
}

/** What the viewer reads as digital in one slot. */
export interface WaveDigital {
  /** Signals drawn as logic, by variable name. */
  logic: Record<string, LogicLevels>;
  buses: WaveBus[];
}

export const NO_DIGITAL: WaveDigital = { logic: {}, buses: [] };

/** A logic or bus lane: what `Lane.digital` holds. The lane itself has no curves. */
export interface DigitalLane {
  kind: "logic" | "bus";
  /** The variable (logic) or the bus id. */
  id: string;
  name: string;
  /** Variables of the bits, most significant first (one for a logic lane). */
  bits: string[];
  /** Each bit's curve (its first run), null for a bit not in the result. */
  curves: (Curve | null)[];
  /** Each bit as logic segments, in plot coordinates (as the curves' `x`). */
  logic: LogicSegment[][];
  /** The bus's values (bus lanes only). */
  bus: BusSegment[] | null;
  radix: Radix;
  threshold: number;
  hysteresis: number;
  /** Where the threshold comes from: set by hand, the run's supply, or the trace's own range. */
  from: "set" | "supply" | "trace";
  /** Several runs are shown: the lane reads the first. */
  firstRunOnly: boolean;
}

/** The analyses whose x axis logic can be read along. */
export const digitalKinds = (kind: string | undefined) => kind === "tran" || kind === "dc" || kind === "op";

export const hasDigital = (d: WaveDigital | undefined) => !!d && (d.buses.length > 0 || Object.keys(d.logic).length > 0);

/** The supply net whose midpoint is the default threshold. */
export const SUPPLY_VARIABLE = "v(vdd)";

/** The run's supply, when the result holds it: its values, or "pending" while a large result has not sent them. */
export function supplyOf(set: ResultSet | null): Float64Array | "pending" | null {
  const fam = set?.families[0];
  if (!fam) return null;
  const col = fam.columns.get(SUPPLY_VARIABLE);
  if (col) return col.re;
  return fam.pending?.includes(SUPPLY_VARIABLE) ? "pending" : null;
}

/** The bus a variable belongs to, if any. */
export const busOf = (d: WaveDigital, variable: string) => d.buses.find((b) => b.bits.includes(variable)) ?? null;

/**
 * The lanes with every signal read as logic, and every bus, in a lane of its own where the
 * signal (or the bus's first bit) was: in the stacked view in place of its lane, in the overlay
 * view after the lane it shared. `varOf` names a curve's variable.
 */
export function withDigitalLanes(lanes: Lane[], digital: WaveDigital, varOf: (c: Curve) => string | undefined, supply: ArrayLike<number> | null): Lane[] {
  if (!hasDigital(digital)) return lanes;
  // The first run of each digital signal.
  const firstCurve = new Map<string, Curve>();
  const runs = new Map<string, Set<number>>();
  const keyOf = (v: string | undefined) => {
    if (!v) return null;
    const bus = busOf(digital, v);
    if (bus) return `bus:${bus.id}`;
    return digital.logic[v] ? `logic:${v}` : null;
  };
  for (const lane of lanes) {
    for (const c of lane.curves) {
      const v = varOf(c);
      if (!v || !keyOf(v)) continue;
      const had = firstCurve.get(v);
      if (!had || c.family < had.family) firstCurve.set(v, c);
      runs.set(v, (runs.get(v) ?? new Set()).add(c.family));
    }
  }
  const built = new Map<string, Lane | null>();
  const build = (key: string): Lane | null => {
    if (built.has(key)) return built.get(key)!;
    let lane: Lane | null = null;
    if (key.startsWith("bus:")) {
      const bus = digital.buses.find((b) => `bus:${b.id}` === key)!;
      const curves = bus.bits.map((b) => firstCurve.get(b) ?? null);
      if (curves.some(Boolean)) lane = digitalLane("bus", bus.id, bus.name, bus.bits, curves, bus, bus.radix, supply, bus.bits.some((b) => (runs.get(b)?.size ?? 0) > 1));
    } else {
      const v = key.slice("logic:".length);
      const c = firstCurve.get(v);
      if (c) lane = digitalLane("logic", v, c.label, [v], [c], digital.logic[v], "binary", supply, (runs.get(v)?.size ?? 0) > 1);
    }
    built.set(key, lane);
    return lane;
  };
  const out: Lane[] = [];
  const emitted = new Set<string>();
  for (const lane of lanes) {
    const kept: Curve[] = [];
    const keys: string[] = [];
    for (const c of lane.curves) {
      const k = keyOf(varOf(c));
      if (!k) kept.push(c);
      else if (!keys.includes(k)) keys.push(k);
    }
    if (kept.length) out.push(kept.length === lane.curves.length ? lane : { ...lane, curves: kept });
    for (const k of keys) {
      if (emitted.has(k)) continue;
      emitted.add(k);
      const l = build(k);
      if (l) out.push(l);
    }
  }
  return out;
}

function digitalLane(kind: "logic" | "bus", id: string, name: string, bits: string[], curves: (Curve | null)[], set: LogicLevels | undefined, radix: Radix, supply: ArrayLike<number> | null, firstRunOnly: boolean): Lane {
  const present = curves.filter((c): c is Curve => !!c);
  const auto = defaultLogicLevels(supply, present.map((c) => c.ry));
  const threshold = set?.threshold ?? auto.threshold;
  const hysteresis = set?.hysteresis ?? auto.hysteresis;
  const logic = curves.map((c) => (c ? toLogic(c.x, c.ry, threshold, hysteresis) : []));
  const unit = present[0]?.unit ?? "V";
  const digital: DigitalLane = {
    kind,
    id,
    name,
    bits,
    curves,
    logic,
    bus: kind === "bus" ? decodeBus(logic, radix) : null,
    radix,
    threshold,
    hysteresis,
    from: set?.threshold !== undefined ? "set" : auto.from,
    firstRunOnly,
  };
  return { title: name, unit, log: false, curves: [], digital };
}

// ---------- edits ----------

let busCounter = 0;
const newBusId = () => `bus${Date.now().toString(36)}${(busCounter++).toString(36)}`;

/**
 * Groups variables as a new bus (taking them out of any other bus and out of logic), in bus order
 * inferred from their names, named after them (labels give the case the viewer shows).
 */
export function groupAsBus(d: WaveDigital, variables: string[], label: (v: string) => string): { digital: WaveDigital; bus: WaveBus } {
  const bits = orderBusBits([...new Set(variables)]);
  const bus: WaveBus = { id: newBusId(), name: busName(bits.map(label)), bits, radix: "hex" };
  const buses = d.buses.map((b) => ({ ...b, bits: b.bits.filter((x) => !bits.includes(x)) })).filter((b) => b.bits.length > 0);
  const logic = { ...d.logic };
  for (const v of bits) delete logic[v];
  return { digital: { logic, buses: [...buses, bus] }, bus };
}

export function ungroupBus(d: WaveDigital, id: string): WaveDigital {
  return { ...d, buses: d.buses.filter((b) => b.id !== id) };
}

export function updateBus(d: WaveDigital, id: string, patch: Partial<Omit<WaveBus, "id">>): WaveDigital {
  return { ...d, buses: d.buses.map((b) => (b.id === id ? tidy({ ...b, ...patch }) : b)) };
}

/** Turns logic on or off for a signal (off also takes it out of its bus). */
export function setLogic(d: WaveDigital, variable: string, on: boolean): WaveDigital {
  const logic = { ...d.logic };
  if (on) logic[variable] = logic[variable] ?? {};
  else delete logic[variable];
  const buses = on ? d.buses : d.buses.map((b) => ({ ...b, bits: b.bits.filter((x) => x !== variable) })).filter((b) => b.bits.length > 0);
  return { logic, buses };
}

/** Sets (or, with undefined, returns to the default) a logic signal's threshold and hysteresis. */
export function setLogicLevels(d: WaveDigital, variable: string, levels: LogicLevels): WaveDigital {
  return { ...d, logic: { ...d.logic, [variable]: tidy({ ...d.logic[variable], ...levels }) } };
}

/** Moves bit `i` of a bus by `step` places (−1 towards the MSB). */
export function moveBit(bits: string[], i: number, step: number): string[] {
  const j = i + step;
  if (i < 0 || i >= bits.length || j < 0 || j >= bits.length) return bits;
  const next = [...bits];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** Drops fields set to undefined, so a value returned to its default is not kept. */
function tidy<T extends object>(o: T): T {
  const out = { ...o };
  for (const k of Object.keys(out) as (keyof T)[]) if (out[k] === undefined) delete out[k];
  return out;
}
