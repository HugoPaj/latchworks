// What the schematic shows under the pointer: which cursor, which pill and what it says, and what
// a Probe click there would plot. Pure, so the canvas, its click handler and the tests share it.
//   node --test test/schematic-hover.test.ts   (in app/)

import type { Issue } from "../../../core/model/checks.ts";
import type { Net } from "../../../core/model/connectivity.ts";
import type { Part, PartKind, Wire } from "../../../core/model/types.ts";

/** Screen pixels between the pointer and a pill, and between a pill and the sheet's edge. */
export const PILL_OFFSET = 12;
export const PILL_MARGIN = 6;
/** Screen radius around a wire's end in which the pointer is "on the end". */
export const WIRE_END_RADIUS = 7;
/** Screen radius around an issue marker in which it is hovered. */
export const ISSUE_RADIUS = 8;

// ---------- placement ----------

/**
 * Where a pill of `pw` x `ph` goes beside the pointer (`mx`, `my`) on a `vw` x `vh` sheet: below
 * and right of it, flipped above or left near the bottom or right edge, and never off the sheet.
 */
export function placeHoverPill(mx: number, my: number, pw: number, ph: number, vw: number, vh: number, offset = PILL_OFFSET, margin = PILL_MARGIN): { x: number; y: number } {
  let x = mx + offset;
  let y = my + offset;
  if (x + pw > vw - margin) x = mx - offset - pw;
  if (y + ph > vh - margin) y = my - offset - ph;
  x = Math.max(margin, Math.min(vw - pw - margin, x));
  y = Math.max(margin, Math.min(vh - ph - margin, y));
  // A pill wider or taller than the sheet keeps its start on screen.
  return { x: Math.max(margin, x), y: Math.max(margin, y) };
}

// ---------- cursor ----------

export type HoverCursor = "grabbing" | "grab" | "zoom-in" | "crosshair" | "cell" | "default" | "ns-resize" | "ew-resize" | "move";

export interface CursorInput {
  mode: "idle" | "pan" | "box" | "drag" | "wire";
  tool: string;
  spaceDown: boolean;
  /** A pin is under the pointer. */
  overPin: boolean;
  /** A part's body is under the pointer (and would be picked by a click). */
  overPart: boolean;
  /** The wire segment under the pointer, when no part is. */
  wire: Pick<Wire, "x1" | "y1" | "x2" | "y2"> | null;
  /** A wire-end handle (within `WIRE_END_RADIUS`) is under the pointer. */
  overWireEnd?: boolean;
  /** The pointer, in sheet coordinates. */
  at: { x: number; y: number };
  zoom: number;
}

/** True when `at` is within `WIRE_END_RADIUS` screen pixels of either end of the wire. */
export function nearWireEnd(wire: Pick<Wire, "x1" | "y1" | "x2" | "y2">, at: { x: number; y: number }, zoom: number): boolean {
  const r = WIRE_END_RADIUS / zoom;
  return Math.hypot(at.x - wire.x1, at.y - wire.y1) <= r || Math.hypot(at.x - wire.x2, at.y - wire.y2) <= r;
}

/** The sheet's cursor for what is under the pointer and what is going on. */
export function hoverCursor(c: CursorInput): HoverCursor {
  if (c.mode === "pan") return "grabbing";
  if (c.spaceDown) return "grab";
  if (c.tool === "zoombox") return "zoom-in";
  if (c.tool === "place" || c.tool === "paste" || c.tool === "wire" || c.mode === "wire" || c.overPin) return "crosshair";
  if (c.tool === "probe") return "cell";
  if (c.tool !== "select") return "default";
  if (c.mode === "drag") return "grabbing";
  if (c.mode !== "idle") return "default";
  if (c.overWireEnd) return "grab";
  if (c.overPart) return "grab";
  if (c.wire) {
    if (nearWireEnd(c.wire, c.at, c.zoom)) return "grab";
    if (c.wire.y1 === c.wire.y2) return "ns-resize";
    if (c.wire.x1 === c.wire.x2) return "ew-resize";
    return "move";
  }
  return "default";
}

// ---------- pills ----------

/** One run of text in a pill; `tone` picks its colour, `dot` puts a coloured dot before it. */
export interface PillSegment {
  text: string;
  tone: "ink" | "dim" | "warn" | "error" | "good";
}

export interface Pill {
  segments: PillSegment[];
  /** A dot drawn first: a trace's index (its colour), or a severity. */
  dot: { trace: number } | { tone: "error" | "warn" | "accent" } | null;
}

/** Joins pill segments with a middle dot between them. */
export function pillText(p: Pill): string {
  return p.segments.map((s) => s.text).join(" · ");
}

/** A net's display name: "ground", else upper case. */
export function netLabel(net: Pick<Net, "name" | "isGround">): string {
  return net.isGround ? "ground" : net.name.toUpperCase();
}

/** The pill of the net under the pointer: its name, the trace it is plotted as, bus width, DC voltage and a clash. */
export function netPill(net: Pick<Net, "name" | "isGround" | "width" | "clashes">, traces: readonly string[], volts?: number): Pill {
  const segments: PillSegment[] = [{ text: netLabel(net), tone: "ink" }];
  if (net.width > 1) segments.push({ text: `${net.width}b`, tone: "dim" });
  if (volts !== undefined && Number.isFinite(volts) && !net.isGround) segments.push({ text: `${volts.toFixed(3)} V`, tone: "good" });
  if (net.clashes.length > 0) segments.push({ text: "clash", tone: "warn" });
  const trace = traces.indexOf(net.name);
  return { segments, dot: trace >= 0 ? { trace } : net.clashes.length > 0 ? { tone: "warn" } : null };
}

/** Parts whose only pin is the net itself: hovering one shows the net, not the pin. */
export const isNetOnlyPart = (kind: PartKind): boolean => kind === "gnd" || kind === "vdd" || kind === "label" || kind === "pin" || kind === "noconn";

/** A pin's name as it is written in the netlist's terms: M1.G, X1.vout. */
export function pinName(part: Pick<Part, "name" | "kind">, pin: string): string {
  return `${part.name || part.kind}.${pin}`;
}

/**
 * The pill of a pin under the pointer: `M1.G · OUT`, or `Open pin: M1.G` when nothing else is on
 * its net. Null for parts that are only a net name (the net's pill says it).
 */
export function pinPill(part: Pick<Part, "name" | "kind">, pin: string, net: Pick<Net, "name" | "isGround" | "pins"> | undefined): Pill | null {
  if (isNetOnlyPart(part.kind)) return null;
  const name = pinName(part, pin);
  if (!net || net.pins.length <= 1) return { segments: [{ text: `Open pin: ${name}`, tone: "ink" }], dot: { tone: "error" } };
  return { segments: [{ text: name, tone: "ink" }, { text: netLabel(net), tone: "dim" }], dot: null };
}

/** The pill of an issue marker: its title, with a dot of its severity. */
export function issuePill(issue: Pick<Issue, "title" | "severity">): Pill {
  return { segments: [{ text: issue.title, tone: "ink" }], dot: { tone: issue.severity === "error" ? "error" : "warn" } };
}

/** The issue marker within `tol` (sheet units) of `at`; the markers the sheet draws only (open pins have their own square). */
export function hitIssueMarker<I extends Pick<Issue, "id" | "at">>(issues: readonly I[], at: { x: number; y: number }, tol: number): I | null {
  let best: I | null = null;
  let bd = tol;
  for (const issue of issues) {
    if (!issue.at || issue.id.startsWith("float-")) continue;
    const d = Math.hypot(issue.at.x - at.x, issue.at.y - at.y);
    if (d <= bd) {
      bd = d;
      best = issue;
    }
  }
  return best;
}

// ---------- probe ----------

/**
 * The saved current through one pin of a part, if the run has it: a source's or port's branch
 * current, a passive's `@r1[i]`, or a PDK device's pin current `i(xm1:2)`.
 */
export function pinCurrentSignal(part: Pick<Part, "kind" | "name">, pin: string, vars: ReadonlySet<string>, devicePins: readonly string[] | undefined): string | null {
  const name = part.name.toLowerCase();
  if (part.kind === "vsource" || part.kind === "iprobe" || part.kind === "port") {
    const v = `i(v${name})`;
    return vars.has(v) ? v : null;
  }
  if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    const letter = part.kind === "res" ? "r" : part.kind === "cap" ? "c" : "l";
    const a = `i(@${letter}${name}[i])`;
    const b = `@${letter}${name}[i]`;
    return vars.has(a) ? a : vars.has(b) ? b : null;
  }
  if (part.kind === "device" && devicePins) {
    const idx = devicePins.indexOf(pin);
    if (idx < 0) return null;
    const v = `i(x${name}:${idx + 1})`;
    return vars.has(v) ? v : null;
  }
  return null;
}

export type ProbeAction =
  /** Plot the pin's terminal current. */
  | { kind: "current"; signal: string; device: string; pill: Pill }
  /** Plot the net's voltage, or take it off when it is plotted. `hint` says how pin currents could be had. */
  | { kind: "net"; net: string; plotted: boolean; hint: string | null; pill: Pill }
  | { kind: "none" };

export interface ProbeContext {
  /** A finished run of this schematic. */
  simDone: boolean;
  /** Every vector name the run saved. */
  vars: ReadonlySet<string>;
  /** "Save device pin currents" is on for this schematic. */
  pinCurrents: boolean;
  traces: readonly string[];
}

/** What a Probe click on a net does. */
export function probeNetAction(net: Pick<Net, "name" | "isGround"> | undefined, traces: readonly string[]): ProbeAction {
  if (!net || net.isGround) return { kind: "none" };
  const trace = traces.indexOf(net.name);
  const plotted = trace >= 0;
  const text = `${plotted ? "Remove" : "Plot"} V(${net.name.toUpperCase()})`;
  return { kind: "net", net: net.name, plotted, hint: null, pill: { segments: [{ text, tone: "ink" }], dot: plotted ? { trace } : null } };
}

/**
 * What a Probe click on a pin does: its terminal current when the run saved it, else its net's
 * voltage (with a hint when the run has no pin currents). The hover pill and the click both use it.
 */
export function probePinAction(part: Pick<Part, "kind" | "name">, pin: string, net: Pick<Net, "name" | "isGround"> | undefined, devicePins: readonly string[] | undefined, ctx: ProbeContext): ProbeAction {
  const label = `I(${pinName(part, pin).toUpperCase()})`;
  if (ctx.simDone) {
    const signal = pinCurrentSignal(part, pin, ctx.vars, devicePins);
    if (signal) return { kind: "current", signal, device: part.name, pill: { segments: [{ text: `→ ${label}`, tone: "ink" }], dot: { tone: "accent" } } };
  }
  const onNet = probeNetAction(net, ctx.traces);
  const canHaveCurrent = part.kind === "device" && !!devicePins?.length;
  const hint = ctx.simDone && canHaveCurrent && !ctx.pinCurrents ? `${label} — enable pin currents in Options` : null;
  if (onNet.kind === "net") return hint ? { ...onNet, hint, pill: { ...onNet.pill, segments: [...onNet.pill.segments, { text: hint, tone: "dim" }] } } : onNet;
  return onNet;
}
