// AI-native editing core: semantic schematic patches, plus re-exports for the circuit
// digest / motif detector (core/agent-motifs.ts) and experiment sandbox (core/agent-experiments.ts).
//
// Architectural adapter note:
// `core/agent-ops.ts`, `core/agent-motifs.ts`, `core/agent-experiments.ts`, and `core/agent-svg.ts`
// work on the schematic document model (`core/model/*.ts`, shared with the app). They import
// only pure schematic model helpers (connectivity, checks, diff, edit, symbols, templates, xschem)
// and no DOM, React, or UI store modules, so the CLI, MCP server, and tests run headless.
//
// An agent edits a schematic by naming devices, pins and nets — never pixel coordinates.
// Every patch is placed on a free spot of the sheet, wired with short stubs and net labels,
// beautified, and checked; by default a patch that introduces new design-check errors is
// rolled back and the original cell is returned untouched.

import { FINGER_KEYS, fingerKey, isMos, type Pdk, type PdkDevice } from "./pdk.ts";
import { withEvaluatedLiterals } from "./model/expr-literals.ts";
import { parseTouchstone, portsFromFileName } from "./touchstone.ts";
import { fitsLvsOptions, offParamStep, paramChoices, paramValueProblem, sizePairProblem } from "./device-offer.ts";
import { findCell } from "./agent-experiments.ts";
import { defaultPassiveDevice, PassiveSizeError, passiveText, passiveValue, sizePassive, type PassiveSizeOptions, type PassiveSizing } from "./passive-size.ts";
import { runChecks, type Issue } from "./model/checks.ts";
import { connectivity, type Connectivity, type Net } from "./model/connectivity.ts";
import { addPart, addWires } from "./model/edit.ts";
import { STARTER_TEMPLATES, createTemplateCell, freeCellName } from "./model/templates.ts";
import { freeViewId, layoutGeometryHash, spicePorts, verilogPorts, viewPortSync } from "./model/cell-views.ts";
import { layoutCircuit } from "./model/circuit.ts";
import { extractParasiticSubckt } from "./pex.ts";
import { runLvs } from "./layout-lvs.ts";
import { layoutCore } from "./layout-core.ts";
import { parseSpiceSubckts } from "./subckt.ts";
import { renameSignalNet } from "./wavemath.ts";
import { cellPorts, localPins, partBox, partPins, supplyNetName, type Box, type Env } from "./model/symbols.ts";
import { beautifySchematic } from "./model/xschem.ts";
import { canBeOffChip, cleanNetName, defaultSim, uid, type Cell, type CellView, type Part, type PartKind, type PinDir, type Project, type SimSettings, type SpecSettings, type Volt, type Wire } from "./model/types.ts";

export type { Issue };
export {
  describeCircuit,
  detectAnalogMotifs,
  formatDigestText,
  type AnalogMotif,
  type CircuitDigest,
  type DigestDevice,
  type DigestOptions,
} from "./agent-motifs.ts";
export {
  ExperimentManager,
  findCell,
  summariseDiff,
  type Experiment,
  type ExperimentComparison,
  type MetricDelta,
} from "./agent-experiments.ts";

/** Design checks that never throw (a broken drawing reports one error instead). */
function checksOf(cell: Cell, env: Env): Issue[] {
  try {
    return runChecks(cell, env);
  } catch (e) {
    return [{ id: "check-crash", severity: "error", title: (e as Error).message, fix: "Undo the last change.", parts: [], wires: [], at: null }];
  }
}

// ---------- quantities ----------

const SI: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, "µ": 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };

/** "10k" -> 1e4, "2.2u" -> 2.2e-6, "1meg" -> 1e6, "5" -> 5; null when it is not a plain quantity. */
export function parseQuantity(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(meg|[tgkmuµnpfa])?[a-zA-ZΩ°%]*\s*$/i.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const s = m[2]?.toLowerCase();
  // Shift the exponent in decimal so "20f" is exactly 2e-14, not 20 × 1e-15.
  return s ? Number(`${n}e${Math.round(Math.log10(SI[s]))}`) : n;
}

// ---------- patch operations ----------

export type PinNetMap = Record<string, string>;

export type PatchOp =
  | {
      op: "add_device";
      name?: string;
      device: string;
      params?: Record<string, number | string>;
      /** A resistor's or capacitor's value ("2k", "1.5p"): the device is sized to it (core/passive-size.ts). */
      value?: string | number;
      /** Constraints on that sizing (w, aspect, maxL, m, maxSegments, tolerancePct). */
      sizing?: PassiveSizeOptions;
      connections: PinNetMap;
      x?: number;
      y?: number;
    }
  | {
      /** Replaces an ideal res or cap part with a package device sized to its value, on the same nets, at its place. */
      op: "realize";
      name: string;
      /** The package device (id, or "resistor"/"capacitor"); default: the one `defaultPassiveDevice` picks. */
      device?: string;
      /** A value other than the part's own. */
      value?: string | number;
      sizing?: PassiveSizeOptions;
      /** Nets of the device's other pins (a substrate pin defaults to ground). */
      connections?: PinNetMap;
    }
  | {
      op: "add_part";
      kind: Exclude<PartKind, "device" | "extsubckt">;
      name?: string;
      props?: Record<string, unknown>;
      connections?: PinNetMap;
      x?: number;
      y?: number;
    }
  | { op: "remove_part"; name: string }
  | { op: "set_params"; name: string; params?: Record<string, number | string | Record<string, unknown>>; /** A package resistor's or capacitor's value: resized to it in place. */ value?: number | string; /** Another package device of the same kind and pins (as `params.device`). */ device?: string }
  | { op: "set_vars"; vars: Record<string, string | number>; scope?: "cell" | "project" }
  | { op: "connect"; net: string; pins: string[] }
  | { op: "rename_net"; from: string; to: string }
  | { op: "insert_template"; templateId: string; cellName?: string; mode?: "new_cell" | "replace" }
  | {
      /** Adds a view to the cell, or replaces the one with this id: a SPICE .subckt, an extracted netlist or a Verilog module. */
      op: "set_view";
      id?: string;
      name?: string;
      kind: CellView["kind"];
      code: string;
      subckt?: string;
    }
  | { op: "remove_view"; id: string };

export interface PatchOptions {
  /** Roll back the whole patch when it introduces new check errors (default true). */
  atomic?: boolean;
  /** Keep the patch even when it introduces new check errors (default false). */
  allowErrors?: boolean;
  /**
   * Tidy what the patch drew (default true): only the nets and parts it added, moved or
   * connected, so untouched wires keep their exact form and order. "all" beautifies the whole
   * sheet (snap, merge colinear wires, align labels), which can rewrite every wire.
   */
  beautify?: boolean | "all";
}

export interface CompactIssue {
  id: string;
  severity: "error" | "warning";
  title: string;
  fix: string;
  parts?: string[];
}

export interface PatchResult {
  ok: boolean;
  /** The patched cell, or the untouched original when the patch was rejected. */
  cell: Cell;
  /** One line per applied operation. */
  applied: string[];
  /** Why the patch failed (operation errors or new check errors). */
  errors: string[];
  warnings: string[];
  /** Check errors introduced by this patch. */
  newIssues: CompactIssue[];
  /** All check issues of the resulting cell (or of the original on rollback). */
  issues: CompactIssue[];
  /** Part ids and net names the patch touched (for presence cursors and highlighting). */
  touched: { parts: string[]; nets: string[] };
  /** Project-wide design variables after `set_vars` with scope "project". */
  projectParams?: Record<string, string>;
  /** Cells created by `insert_template` (mode "new_cell"). */
  createdCells?: Cell[];
  /** Resistors and capacitors sized to a value (add_device with value, realize). */
  sized?: SizedPassive[];
}

/** A package resistor or capacitor an operation sized to a value: what was asked, what the size gives. */
export interface SizedPassive {
  /** The instances (more than one for segments in series). */
  parts: string[];
  device: string;
  target: number;
  achieved: number;
  errorPct: number;
  params: Record<string, number>;
  segments: number;
  model: string;
  notes: string[];
}

const GROUND_NAMES = new Set(["0", "gnd", "ground", "agnd"]);
const STUB = 20;
const SLOT = 200;

class PatchError extends Error {}

const compactIssue = (i: Issue, cell: Cell): CompactIssue => {
  const names = i.parts.map((id) => cell.parts.find((p) => p.id === id)?.name).filter((n): n is string => !!n);
  return { id: i.id, severity: i.severity, title: i.title, fix: i.fix, ...(names.length ? { parts: names } : {}) };
};
const issueKey = (i: Issue, cell: Cell) => `${i.id}|${i.title}|${i.parts.map((id) => cell.parts.find((p) => p.id === id)?.name ?? id).join(",")}`;

/** Resolves "nmos", "pmos", "nfet", a PDK device id or label to a PDK device. */
export function resolveDevice(pdk: Pdk, ref: string): PdkDevice {
  const r = ref.trim();
  const exact = pdk.devices.find((d) => d.id === r) ?? pdk.devices.find((d) => d.id.toLowerCase() === r.toLowerCase());
  if (exact) return exact;
  const lower = r.toLowerCase();
  const alias: Record<string, string> = { nfet: "nmos", pfet: "pmos", n: "nmos", p: "pmos", nch: "nmos", pch: "pmos" };
  const kind = alias[lower] ?? lower;
  const def = pdk.defaultDevices[kind];
  if (def) {
    const d = pdk.devices.find((x) => x.id === def);
    if (d) return d;
  }
  const byKind = pdk.devices.find((d) => d.kind === kind);
  if (byKind) return byKind;
  const byLabel = pdk.devices.find((d) => d.label.toLowerCase() === lower);
  if (byLabel) return byLabel;
  throw new PatchError(`${pdk.manifest.name} has no device "${ref}". Devices: ${pdk.devices.map((d) => d.id).join(", ")}.`);
}

const ROLE_ALIAS: Record<string, string> = {
  d: "drain", drain: "drain", g: "gate", gate: "gate", s: "source", source: "source", b: "bulk", bulk: "bulk", body: "bulk", sub: "substrate", substrate: "substrate",
  "+": "plus", plus: "plus", p: "plus", "-": "minus", minus: "minus", n: "minus", a: "anode", anode: "anode", k: "cathode", c: "cathode", cathode: "cathode",
  collector: "collector", base: "base", e: "emitter", emitter: "emitter",
};
const TWO_PIN_ALIAS: Record<string, string> = { "+": "p", plus: "p", "1": "p", pos: "p", top: "p", "-": "n", minus: "n", "2": "n", neg: "n", bottom: "n" };
const OPAMP_ALIAS: Record<string, string> = { "+": "inp", in_p: "inp", vinp: "inp", "-": "inn", in_n: "inn", vinn: "inn", o: "out", vout: "out", y: "out" };

/** The real pin name of `part` for a token such as "d", "drain", "gate", "+", "p" or "out". */
export function resolvePinName(part: Part, token: string, env: Env): string {
  const pins = localPins(part, env).map((p) => p.name);
  const t = token.trim();
  if (pins.includes(t)) return t;
  const lower = t.toLowerCase();
  const ci = pins.find((p) => p.toLowerCase() === lower);
  if (ci) return ci;
  if (part.kind === "device") {
    const dev = env.pdk.devices.find((d) => d.id === part.device);
    const role = ROLE_ALIAS[lower];
    const byRole = dev?.pins.find((p) => p.role === role);
    if (byRole) return byRole.name;
  }
  if (pins.length === 2 && pins.includes("p") && pins.includes("n") && TWO_PIN_ALIAS[lower]) return TWO_PIN_ALIAS[lower];
  if (part.kind === "opamp" && OPAMP_ALIAS[lower]) return OPAMP_ALIAS[lower];
  if (pins.length === 1 && (lower === "p" || lower === "pin" || lower === "1")) return pins[0];
  // A bus bit as the RTL names it ("dac[0]") on a block whose pins are the netlist's names (dac_0), and back.
  const bit = /^(.+)\[(\d+)\]$/.exec(t), flat = /^(.+)_(\d+)$/.exec(t);
  const other = bit ? `${bit[1]}_${bit[2]}` : flat ? `${flat[1]}[${flat[2]}]` : null;
  if (other) {
    const hit = pins.find((p) => p.toLowerCase() === other.toLowerCase());
    if (hit) return hit;
  }
  throw new PatchError(`${part.name} has no pin "${token}". Its pins: ${pins.join(", ")}.`);
}

function findPart(cell: Cell, name: string): Part {
  const p = cell.parts.find((x) => x.name === name) ?? cell.parts.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new PatchError(`No part named "${name}" in ${cell.name}. Parts: ${cell.parts.filter((x) => x.name).map((x) => x.name).slice(0, 40).join(", ")}.`);
  return p;
}

const isGroundNet = (cell: Cell, net: string) => {
  const n = net.trim().toLowerCase();
  if (GROUND_NAMES.has(n)) return true;
  if (n === "vss" || n === "avss") return !cell.parts.some((p) => p.kind === "pin" && p.name.toLowerCase() === n);
  return false;
};

function supplyKeyOf(pdk: Pdk, net: string): string | null {
  const n = net.trim().toLowerCase();
  for (const k of Object.keys(pdk.supplies)) if (supplyNetName(k, pdk) === n) return k;
  if (n === "vdd" || n === "vcc" || n === "avdd") return pdk.defaultSupply;
  return null;
}

/** Boxes taken by the drawing, used to find free spots for new parts. */
function occupied(cell: Cell, env: Env): Box[] {
  const out: Box[] = [];
  for (const p of cell.parts) {
    try {
      out.push(partBox(p, env));
    } catch {
      out.push({ x1: p.x - 30, y1: p.y - 30, x2: p.x + 30, y2: p.y + 30 });
    }
  }
  for (const w of cell.wires) out.push({ x1: Math.min(w.x1, w.x2), y1: Math.min(w.y1, w.y2), x2: Math.max(w.x1, w.x2), y2: Math.max(w.y1, w.y2) });
  return out;
}

const hits = (a: Box, b: Box) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1;

/** First free slot on a coarse grid that keeps a part, its stubs and labels clear of everything. */
export function freeSlot(cell: Cell, env: Env, half = { w: 100, h: 90 }): { x: number; y: number } {
  const taken = occupied(cell, env);
  for (let row = 0; row < 200; row++) {
    for (let col = 0; col < 8; col++) {
      const x = 200 + col * SLOT;
      const y = 200 + row * SLOT;
      const box = { x1: x - half.w, y1: y - half.h, x2: x + half.w, y2: y + half.h };
      if (!taken.some((b) => hits(b, box))) return { x, y };
    }
  }
  return { x: 200, y: 200 + 200 * SLOT };
}

/**
 * The way a stub leaves a pin: out of the side of the symbol the pin is on. A pin in the
 * outermost column of several pins (a block's inputs or outputs) leaves sideways and one in the
 * outermost row of several (its supplies) up or down, however far from the centre it lies (on a
 * tall block the end pins are further from it vertically than sideways). Any other pin leaves
 * along its larger offset from the part's origin.
 */
const stubDir = (part: Part, pin: { x: number; y: number }, pins: { x: number; y: number }[]): [number, number] => {
  const dx = pin.x - part.x;
  const dy = pin.y - part.y;
  if (dx === 0 && dy === 0) return [0, 0];
  const xs = pins.map((p) => p.x), ys = pins.map((p) => p.y);
  const outer = (v: number, vs: number[]) => Math.min(...vs) !== Math.max(...vs) && (v === Math.min(...vs) || v === Math.max(...vs)) && vs.filter((u) => u === v).length > 1;
  const inColumn = outer(pin.x, xs) && dx !== 0, inRow = outer(pin.y, ys) && dy !== 0;
  if (inColumn && !inRow) return [Math.sign(dx), 0];
  if (inRow && !inColumn) return [0, Math.sign(dy)];
  return Math.abs(dx) >= Math.abs(dy) ? [Math.sign(dx), 0] : [0, Math.sign(dy)];
};

const GND_ROT = (d: [number, number]): Part["rot"] => (d[1] > 0 ? 0 : d[1] < 0 ? 2 : d[0] > 0 ? 3 : 1);
const VDD_ROT = (d: [number, number]): Part["rot"] => (d[1] < 0 ? 0 : d[1] > 0 ? 2 : d[0] > 0 ? 1 : 3);

/** The single-pin "net name" part to put at a point for `net`: ground, a supply symbol, or a label. */
function netTag(cell: Cell, env: Env, net: string, at: { x: number; y: number }, dir: [number, number]): Omit<Part, "id" | "name"> & { name?: string } {
  if (isGroundNet(cell, net)) return { kind: "gnd", x: at.x, y: at.y, rot: GND_ROT(dir), flip: false };
  const supply = supplyKeyOf(env.pdk, net);
  if (supply && !cell.parts.some((p) => p.kind === "pin" && p.name.toLowerCase() === net.toLowerCase())) return { kind: "vdd", supply, x: at.x, y: at.y, rot: VDD_ROT(dir), flip: false };
  return { kind: "label", name: cleanNetName(net), x: at.x, y: at.y, rot: 0, flip: false };
}

interface Draft {
  cell: Cell;
  env: Env;
  applied: string[];
  warnings: string[];
  touchedParts: Set<string>;
  touchedNets: Set<string>;
  projectParams?: Record<string, string>;
  createdCells: Cell[];
  sized: SizedPassive[];
  /** The parts the cell had before the patch: a pin moved off a net is reported for these only. */
  startParts: Set<string>;
  /**
   * The nets shown by an automatic name (n3) before the patch, with their pins and wires: any edit
   * renumbers those names, so an op that names one means the net the agent saw (`startName`).
   */
  startAuto: Map<string, { pins: string[]; wires: string[]; on: string }>;
}

function automaticNets(cell: Cell, env: Env): Draft["startAuto"] {
  const out: Draft["startAuto"] = new Map();
  for (const n of connectivity(cell, env).nets)
    if (!n.named && /^n\d+$/.test(n.name)) out.set(n.name, { pins: n.pins.map((p) => `${p.part.id}.${p.pin}`), wires: n.wires, on: n.pins.slice(0, 3).map((p) => `${p.part.name}.${p.pin}`).join(", ") });
  return out;
}

/** The net, now, that an automatic name (n3) named before the patch; null when it is gone. */
function startNet(conn: Connectivity, was: { pins: string[]; wires: string[] }) {
  return was.pins.map((k) => conn.byPin.get(k)).find((n) => n) ?? was.wires.map((w) => conn.byWire.get(w)).find((n) => n) ?? null;
}

/**
 * The name, now, of the net an op names: an automatic name (n3) is the net it named before the
 * patch, wherever earlier ops of the patch have renumbered it; a net an earlier op named so is
 * that net, and one an earlier op renamed is refused with its new name. Any other name as given.
 */
function startName(d: Draft, name: string): string {
  const clean = cleanNetName(name);
  const was = d.startAuto.get(clean);
  if (!was) return name;
  const conn = connectivity(d.cell, envWith(d));
  if (conn.byName.get(clean)?.named) return name;
  const now = startNet(conn, was);
  if (!now) throw new PatchError(`${name} (the net on ${was.on || "a wire"} before this patch) is no longer in the schematic.`);
  if (now.named) throw new PatchError(`${name} (the net on ${was.on || "a wire"} before this patch) is named ${now.name} now. Use that name.`);
  return now.name;
}

const envWith = (d: Draft): Env => ({ ...d.env, project: { ...d.env.project, ...(d.projectParams ? { params: d.projectParams } : {}), cells: d.env.project.cells.map((c) => (c.id === d.cell.id ? d.cell : c)) } });

/**
 * Takes a pin off the named net it is wired to when it is to go on another one: the wires that
 * end on it and a tag on it go, the wiring left hanging is cut back, and any part of the old net
 * that the cut left without its name gets it back, so only this pin moves. A pin on a wire's
 * middle, or touching another part's pin, cannot be cut free and is refused.
 */
function detachFromOtherNet(d: Draft, part: Part, pin: { name: string; x: number; y: number }, target: string) {
  const env = envWith(d);
  const conn = connectivity(d.cell, env);
  const cur = conn.byPin.get(`${part.id}.${pin.name}`);
  if (!cur || !cur.named) return;
  const supply = supplyKeyOf(d.env.pdk, target);
  if (target === "0" ? cur.isGround : cur.name.toLowerCase() === target.toLowerCase() || (supply !== null && cur.supply === supply)) return;
  const isTag = (p: Part) => p.kind === "label" || p.kind === "gnd" || p.kind === "vdd";
  const atPin = (w: Wire) => (w.x1 === pin.x && w.y1 === pin.y) || (w.x2 === pin.x && w.y2 === pin.y);
  if (d.cell.wires.some((w) => !atPin(w) && onWire(w, pin.x, pin.y))) throw new PatchError(`${part.name}.${pin.name} sits on a wire of net ${cur.name}; move the part or redraw that wire before connecting it to ${target}.`);
  const touching = d.cell.parts.filter((p) => p.id !== part.id && !isTag(p) && partPins(p, env).some((q) => q.x === pin.x && q.y === pin.y));
  if (touching.length) throw new PatchError(`${part.name}.${pin.name} touches ${touching[0].name} on net ${cur.name}; move one of them before connecting it to ${target}.`);
  const rest = cur.pins.filter((p) => !isTag(p.part) && !(p.part.id === part.id && p.pin === pin.name));
  const before = d.cell;
  const cut = d.cell.wires.filter(atPin);
  const wires = d.cell.wires.filter((w) => !atPin(w));
  // A tag left at the far end of a cut wire, touching nothing else, goes too.
  const orphan = (p: Part) =>
    isTag(p) &&
    partPins(p, env).every(
      (q) =>
        (q.x === pin.x && q.y === pin.y) ||
        (cut.some((w) => (w.x1 === q.x && w.y1 === q.y) || (w.x2 === q.x && w.y2 === q.y)) &&
          !wires.some((w) => onWire(w, q.x, q.y)) &&
          !d.cell.parts.some((o) => o.id !== p.id && partPins(o, env).some((r) => r.x === q.x && r.y === q.y))),
    );
  d.cell = { ...d.cell, wires, parts: d.cell.parts.filter((p) => !orphan(p)) };
  d.cell = pruneNewDanglingWires(before, d.cell, env);
  const after = connectivity(d.cell, envWith(d));
  const renamed = new Set<Net>();
  for (const r of rest) {
    const n = after.byPin.get(`${r.part.id}.${r.pin}`);
    if (!n || n.named || renamed.has(n)) continue;
    renamed.add(n);
    attachPin(d, r.part.id, r.pin, cur.isGround ? "0" : cur.name);
  }
  if (d.startParts.has(part.id)) d.warnings.push(`${part.name}.${pin.name} moved from net ${cur.name} to ${target}.`);
}

/** Wires a free pin of `part` to `net` with a short stub ending in a label, ground or supply symbol. */
function attachPin(d: Draft, partId: string, pinName: string, net: string) {
  const env = envWith(d);
  const part = d.cell.parts.find((p) => p.id === partId)!;
  const pin = partPins(part, env).find((p) => p.name === pinName);
  if (!pin) throw new PatchError(`${part.name} has no pin "${pinName}".`);
  const cleaned = isGroundNet(d.cell, net) ? "0" : cleanNetName(net);
  if (!cleaned) throw new PatchError(`"${net}" is not a usable net name.`);
  d.touchedNets.add(cleaned === "0" ? "0" : cleaned);
  // A part that is itself the name of that net (a supply symbol on vdd, a pin called out, a
  // ground) is already on it: a stub and a second tag would only write the name twice.
  const own = part.kind === "gnd" ? "0" : part.kind === "vdd" ? supplyNetName(part.supply, env.pdk) : part.kind === "pin" || part.kind === "label" ? cleanNetName(part.name) : null;
  detachFromOtherNet(d, part, pin, cleaned);
  if (own !== null && own.toLowerCase() === cleaned.toLowerCase()) return;
  // A supply symbol given its supply by another name (`avdd` for the default supply).
  if (part.kind === "vdd" && supplyKeyOf(env.pdk, cleaned) === (part.supply ?? env.pdk.defaultSupply)) return;

  // A stub this tool drew earlier (pin -> wire -> lone tag): retarget the tag.
  const atPin = (w: { x1: number; y1: number; x2: number; y2: number }) => (w.x1 === pin.x && w.y1 === pin.y) || (w.x2 === pin.x && w.y2 === pin.y);
  const stubs = d.cell.wires.filter(atPin);
  const singlePin = (p: Part) => p.kind === "label" || p.kind === "gnd" || p.kind === "vdd";
  const retag = (tag: Part, at: { x: number; y: number }, dir: [number, number]) => {
    const proto = netTag(d.cell, env, net, at, dir);
    const parts = d.cell.parts.filter((p) => p.id !== tag.id);
    const r = addPart({ ...d.cell, parts }, proto);
    d.cell = r.cell;
    d.touchedParts.add(r.part.id);
  };
  for (const w of stubs) {
    const far = w.x1 === pin.x && w.y1 === pin.y ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 };
    const othersAtFar = d.cell.wires.filter((o) => o.id !== w.id && ((o.x1 === far.x && o.y1 === far.y) || (o.x2 === far.x && o.y2 === far.y))).length;
    const partsAtFar = d.cell.parts.filter((p) => p.id !== part.id && partPins(p, env).some((q) => q.x === far.x && q.y === far.y));
    if (othersAtFar === 0 && partsAtFar.length === 1 && singlePin(partsAtFar[0])) {
      if (stubs.length === 1) {
        retag(partsAtFar[0], far, [Math.sign(far.x - pin.x), Math.sign(far.y - pin.y)]);
        return;
      }
    }
  }
  // A tag sitting right on the pin.
  const onPin = d.cell.parts.filter((p) => p.id !== part.id && singlePin(p) && p.x === pin.x && p.y === pin.y);
  if (onPin.length === 1 && stubs.length === 0) {
    retag(onPin[0], pin, stubDir(part, pin, partPins(part, env)));
    return;
  }
  // Something else is already wired to the pin: name its net right at the pin.
  const others = d.cell.parts.filter((p) => p.id !== part.id && partPins(p, env).some((q) => q.x === pin.x && q.y === pin.y));
  if (stubs.length || others.length) {
    const r = addPart(d.cell, { kind: "label", name: cleaned === "0" ? "gnd" : cleaned, x: pin.x, y: pin.y, rot: 0, flip: false });
    if (cleaned === "0") {
      d.cell = addPart(d.cell, { kind: "gnd", x: pin.x, y: pin.y, rot: GND_ROT(stubDir(part, pin, partPins(part, env))), flip: false }).cell;
    } else d.cell = r.cell;
    return;
  }
  const dir = stubDir(part, pin, partPins(part, env));
  const end = dir[0] === 0 && dir[1] === 0 ? { x: pin.x, y: pin.y } : { x: pin.x + dir[0] * STUB, y: pin.y + dir[1] * STUB };
  if (end.x !== pin.x || end.y !== pin.y) d.cell = addWires(d.cell, [{ x1: pin.x, y1: pin.y, x2: end.x, y2: end.y }]);
  const r = addPart(d.cell, netTag(d.cell, env, net, end, dir));
  d.cell = r.cell;
}

function connectAll(d: Draft, partId: string, connections: PinNetMap | undefined) {
  if (!connections) return;
  const part = d.cell.parts.find((p) => p.id === partId)!;
  const env = envWith(d);
  const seen = new Set<string>();
  for (const [token, net] of Object.entries(connections)) {
    const pin = resolvePinName(part, token, env);
    if (seen.has(pin)) throw new PatchError(`${part.name}.${pin} is connected twice in one operation.`);
    seen.add(pin);
    attachPin(d, partId, pin, String(net));
  }
  // Each pin must end on the net it was asked for: a stub that runs into another pin or tag
  // would join two nets the patch keeps apart, which the checks only warn about.
  const conn = connectivity(d.cell, envWith(d));
  const placed = d.cell.parts.find((p) => p.id === partId)!;
  for (const [token, net] of Object.entries(connections)) {
    const pin = resolvePinName(placed, token, env);
    const got = conn.byPin.get(`${partId}.${pin}`);
    if (!got) continue;
    const want = isGroundNet(d.cell, String(net)) ? "0" : cleanNetName(String(net));
    // A supply's other names (avdd, vcc) become its supply symbol, whose net takes the supply's name.
    const supply = supplyKeyOf(d.env.pdk, String(net));
    const ok = want === "0" ? got.isGround : got.name.toLowerCase() === want.toLowerCase() || (supply !== null && got.supply === supply);
    if (!ok) throw new PatchError(`${placed.name}.${pin} ended on net ${got.name}, not ${want}: its stub touches another pin or wire there. Place the part elsewhere or connect that pin with a connect op.`);
  }
}

const voltOf = (v: unknown, pdk: Pdk): Volt => {
  if (typeof v === "string" && /^(vdd|supply|default)$/i.test(v.trim())) return { supply: pdk.defaultSupply };
  if (typeof v === "string" && pdk.supplies[v.trim()]) return { supply: v.trim() };
  if (v && typeof v === "object" && "supply" in (v as Record<string, unknown>)) {
    const key = String((v as { supply: unknown }).supply);
    if (!pdk.supplies[key]) throw new PatchError(`{supply: "${key}"} is not a supply of ${pdk.manifest.name}: give ${Object.keys(pdk.supplies).join(", ")}.`);
    return { supply: key };
  }
  const n = parseQuantity(v);
  if (n === null) throw new PatchError(`"${String(v)}" is not a voltage or current: a source level is a number (SI suffixes such as 900m are fine), a supply name (${Object.keys(pdk.supplies).join(", ")}) or, for dc, an expression of design variables such as "vcm" (define it with set_vars first).`);
  return n;
};

/**
 * A source's DC level written as a design-variable expression, or null for a number or a supply
 * name. An expression names at least one variable ("vcm", "vdd_nom/2", "{vcm}"); a word that is
 * neither a number nor a supply nor an expression stays an error (voltOf says why).
 */
function dcExpression(v: unknown, pdk: Pdk): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || parseQuantity(t) !== null || pdk.supplies[t] || /^(vdd|supply|default)$/i.test(t)) return null;
  const body = (/^\{([^{}]*)\}$/.exec(t) ?? /^'([^']*)'$/.exec(t))?.[1]?.trim() ?? t;
  if (!/[A-Za-z_]/.test(body) || !/^[A-Za-z0-9_.+\-*/()\s,^]+$/.test(body)) return null;
  return t;
}

/** A waveform's fields under Latchworks' names or SPICE's ("td", "pw", "per"); any other key is refused, naming the ones taken. */
const WAVE_FIELDS: Record<"pulse" | "sine", Record<string, string>> = {
  pulse: { v1: "v1", v2: "v2", delay: "delay", td: "delay", rise: "rise", tr: "rise", fall: "fall", tf: "fall", width: "width", pw: "width", period: "period", per: "period" },
  sine: { offset: "offset", vo: "offset", amplitude: "amplitude", va: "amplitude", vamp: "amplitude", freq: "freq", fr: "freq", delay: "delay", td: "delay", damping: "damping", theta: "damping", phase: "phase", phi: "phase" },
};

function waveFields(kind: "pulse" | "sine", raw: Record<string, unknown>): Record<string, unknown> {
  const names = WAVE_FIELDS[kind];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const to = names[k.toLowerCase()];
    if (!to) {
      const own = [...new Set(Object.values(names))];
      throw new Error(`${kind} has no field "${k}": give ${own.join(", ")} (or SPICE's ${Object.keys(names).filter((n) => !own.includes(n)).join(", ")}).`);
    }
    if (to in out) throw new Error(`${kind} gives ${to} twice ("${k}" and another name for it): give it once.`);
    out[to] = v;
  }
  return out;
}

/** Source stimulus fields (dc / ac / pulse / sine / pwl / wave) as Part fields. */
function sourceFields(props: Record<string, unknown>, pdk: Pdk, prev?: Part): Partial<Part> {
  const out: Partial<Part> = {};
  // A field left out takes its default; one given that is not a number is refused, never replaced.
  const num = (v: unknown, fallback: number, field?: string) => {
    if (v === undefined || v === null) return fallback;
    const n = parseQuantity(v);
    if (n === null) throw new PatchError(`${field ?? "A source field"} is a number (SI suffixes such as 10n or 1.5 are fine), not ${JSON.stringify(v)}.`);
    return n;
  };
  const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  for (const k of ["pulse", "sine", "wave"] as const)
    if (props[k] !== undefined && props[k] !== null && !isObj(props[k]))
      throw new PatchError(k === "wave" ? `props.wave is a waveform object ({type: "dc", v} and the like), not ${JSON.stringify(props.wave)}: or give dc, pulse, sine or pwl.` : `props.${k} is an object of its fields (${k === "pulse" ? "v1, v2, delay, rise, fall, width, period" : "offset, amplitude, freq, delay, damping, phase"}), not ${JSON.stringify(props[k])}.`);
  // A source has one waveform: a DC level given beside a pulse, sine or PWL would be dropped.
  const given = (["wave", "dc", "pulse", "sine", "pwl"] as const).filter((k) => props[k] !== undefined && props[k] !== null && (k !== "wave" || typeof props.wave === "object"));
  if (given.length > 1)
    throw new Error(`A source has one waveform, and this gives ${given.join(" and ")}. The operating point and the AC analysis read a pulse at its v1, a sine at its offset and a PWL at its first point: put the DC level there and leave out ${given.includes("dc") ? "dc" : given[0]}.`);
  // props.wave is the stored form ({type, ...its fields}): read as the prop of its type, so it is
  // checked as dc, pulse, sine and pwl are (a wave of no known type, or a field of another, refused).
  if (isObj(props.wave)) {
    const { type, ...rest } = props.wave as Record<string, unknown>;
    const only = (keys: string[]) => {
      const extra = Object.keys(rest).filter((k) => !keys.includes(k));
      if (extra.length) throw new PatchError(`props.wave of type ${String(type)} does not take ${extra.join(", ")}: it takes ${keys.join(", ")}.`);
    };
    let as: Record<string, unknown>;
    if (type === "dc") {
      only(["v"]);
      if (rest.v === undefined || rest.v === null) throw new PatchError('props.wave {type: "dc"} needs v, its level.');
      as = { dc: rest.v };
    } else if (type === "pulse" || type === "sine") as = { [type]: rest };
    else if (type === "pwl") {
      only(["points"]);
      as = { pwl: rest.points ?? [] };
    } else throw new PatchError(`props.wave's type is dc, pulse, sine or pwl, not ${JSON.stringify(type)}.`);
    props = { ac: props.ac, ...as };
  }
  if (props.dc !== undefined) {
    const expr = dcExpression(props.dc, pdk);
    if (expr) {
      // A design-variable expression ("vcm", "{vdd_nom/2}"): the netlist evaluates it, and the wave
      // keeps the number it gives (expr-literals.ts brings that up to date on every edit and save).
      const was = prev?.wave?.type === "dc" && typeof prev.wave.v === "number" ? prev.wave.v : 0;
      out.wave = { type: "dc", v: was };
      out.dcExpr = expr;
    } else out.wave = { type: "dc", v: voltOf(props.dc, pdk) };
  }
  if (props.pulse && typeof props.pulse === "object") {
    const p = waveFields("pulse", props.pulse as Record<string, unknown>);
    const was = prev?.wave?.type === "pulse" ? prev.wave : undefined;
    const period = num(p.period, was?.period ?? 10e-9, "pulse.period");
    out.wave = {
      type: "pulse",
      v1: p.v1 !== undefined ? voltOf(p.v1, pdk) : (was?.v1 ?? 0),
      v2: p.v2 !== undefined ? voltOf(p.v2, pdk) : (was?.v2 ?? { supply: pdk.defaultSupply }),
      delay: num(p.delay, was?.delay ?? 0, "pulse.delay"),
      rise: num(p.rise, was?.rise ?? 100e-12, "pulse.rise"),
      fall: num(p.fall, was?.fall ?? 100e-12, "pulse.fall"),
      width: num(p.width, was?.width ?? period / 2, "pulse.width"),
      period,
    };
  }
  if (props.sine && typeof props.sine === "object") {
    const s = waveFields("sine", props.sine as Record<string, unknown>);
    out.wave = { type: "sine", offset: s.offset !== undefined ? voltOf(s.offset, pdk) : 0, amplitude: num(s.amplitude, 0.1, "sine.amplitude"), freq: num(s.freq, 1e6, "sine.freq"), delay: num(s.delay, 0, "sine.delay"), damping: num(s.damping, 0, "sine.damping"), phase: num(s.phase, 0, "sine.phase") };
  }
  if (props.pwl !== undefined && props.pwl !== null) {
    const pts = props.pwl;
    const pair = (pt: unknown) => Array.isArray(pt) && pt.length === 2 && parseQuantity(pt[0]) !== null && parseQuantity(pt[1]) !== null;
    if (!Array.isArray(pts) || !pts.length || !pts.every(pair)) throw new PatchError(`props.pwl is a list of [time, value] points, such as [[0, 0], ["1n", 1.8]], not ${JSON.stringify(pts).slice(0, 80)}.`);
    const points = (pts as unknown[][]).map((pt) => [parseQuantity(pt[0])!, parseQuantity(pt[1])!] as [number, number]);
    if (points.some((pt, i) => i > 0 && pt[0] < points[i - 1][0])) throw new PatchError("props.pwl's times go forward: give the points in time order.");
    out.wave = { type: "pwl", points };
  }
  if (props.ac !== undefined) {
    if (props.ac === null || props.ac === false || props.ac === 0) out.ac = undefined;
    else if (isObj(props.ac)) {
      const ac = props.ac as Record<string, unknown>;
      const extra = Object.keys(ac).filter((k) => k !== "mag" && k !== "phase");
      if (extra.length) throw new PatchError(`props.ac is {mag, phase} (phase in degrees), not ${extra.join(", ")}.`);
      out.ac = { mag: num(ac.mag, 1, "ac.mag"), phase: num(ac.phase, 0, "ac.phase") };
    } else out.ac = { mag: num(props.ac, 1, "props.ac"), phase: 0 };
  }
  // A number, a supply or another waveform replaces the expression.
  if (out.wave && !out.dcExpr && prev?.dcExpr) out.dcExpr = undefined;
  return out;
}

/**
 * The props each part kind takes, in add_part's `props` and set_params' `params` alike (aliases
 * beside their field). `kindFields` reads exactly these; any other key is refused by both ops, so a
 * prop is never dropped. The MCP schema's description and `test/part-props.test.ts` read this table.
 */
export const PART_PROPS: Partial<Record<PartKind, readonly string[]>> = {
  res: ["value", "r", "resistance"],
  cap: ["value", "c", "capacitance"],
  ind: ["value", "l", "inductance"],
  vsource: ["dc", "ac", "pulse", "sine", "pwl", "wave"],
  isource: ["dc", "ac", "pulse", "sine", "pwl", "wave"],
  port: ["dc", "ac", "pulse", "sine", "pwl", "wave", "portNum", "port", "z0", "x0", "gamma", "powerDbm", "freq", "phase", "power2Dbm", "freq2"],
  vcvs: ["gain"],
  vccs: ["gain"],
  ccvs: ["gain"],
  cccs: ["gain"],
  bsource: ["expr", "behavKind", "type"],
  vswitch: ["vt", "vh", "ron", "roff"],
  opamp: ["gain", "gbw", "vhigh", "vlow"],
  tline: ["z0", "td"],
  balun: ["ratio"],
  sparam: ["touchstone", "touchstoneName", "ports", "sparamFitOrder", "enforcePassivity"],
  mutual: ["l1", "l2", "k"],
  verilog: ["verilog", "vdd"],
  vdd: ["supply", "value", "localSupply"],
  pin: ["dir", "name"],
  label: ["name"],
  block: ["cell", "view", "params"],
  gnd: [],
  iprobe: [],
  noconn: [],
};

/** Part fields that hold one number, so an optimizer or tuning knob can move them. */
const NUMERIC_PART_FIELDS = new Set(["value", "gain", "gbw", "vhigh", "vlow", "vt", "vh", "ron", "roff", "z0", "td", "ratio", "k", "x0", "powerDbm", "freq", "phase", "power2Dbm", "freq2"]);

/** The keys a knob may move on a part of this kind ("R1.value", "V1.dc", "E1.gain"); a device's are its parameters, a block's its cell's variables. */
export function tunablePartKeys(kind: PartKind): string[] {
  const own = (PART_PROPS[kind] ?? []).filter((k) => NUMERIC_PART_FIELDS.has(k));
  return [...(kind === "vsource" || kind === "isource" || kind === "port" ? ["dc"] : []), ...own];
}

/** Props only add_part reads: a placed pin's or label's net is renamed with rename_net, a block's cell swapped by a new block. */
const ADD_ONLY_PROPS: Partial<Record<PartKind, readonly string[]>> = { pin: ["name"], label: ["name"], block: ["cell", "params"] };

/** Touchstone props of an `sparam` part: the file text, its name, and the port count from the name or the data. */
function sparamFields(props: Record<string, unknown>, into: Partial<Part>, prev?: Part) {
  if (props.touchstone !== undefined) into.touchstone = textProp(props, "touchstone", "the .sNp file's text");
  if (props.touchstoneName !== undefined) into.touchstoneName = textProp(props, "touchstoneName", "the file name, e.g. filter.s2p");
  if (props.enforcePassivity !== undefined) into.enforcePassivity = boolProp(props, "enforcePassivity");
  if (into.ports === undefined && props.ports === undefined && into.touchstone) {
    // New data under the part's name kept (set_params with touchstone alone): that name still counts.
    const name = into.touchstoneName ?? prev?.touchstoneName;
    const fromName = name ? portsFromFileName(name) : null;
    let n = fromName;
    if (n === null) {
      try {
        n = parseTouchstone(into.touchstone).ports;
      } catch {
        n = null;
      }
    }
    if (n !== null) into.ports = n;
  }
}

/** A numeric prop: a number or a quantity ("10k", "1.5p"); anything else is refused, never dropped. */
function numProp(props: Record<string, unknown>, k: string): number {
  const n = parseQuantity(props[k]);
  if (n === null) throw new PatchError(`props.${k} is a number (SI suffixes such as 10k or 1.5p are fine), not ${JSON.stringify(props[k])}.`);
  return n;
}
function textProp(props: Record<string, unknown>, k: string, what: string): string {
  const v = props[k];
  if (typeof v !== "string" || !v.trim()) throw new PatchError(`props.${k} is ${what}, as text.`);
  return v;
}
function boolProp(props: Record<string, unknown>, k: string): boolean {
  const v = props[k];
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw new PatchError(`props.${k} is true or false, not ${JSON.stringify(v)}.`);
}

/** Wraps props so every key the reader looks at is noted; `unreadProps` then names the rest. */
function readTracked(raw: Record<string, unknown>): { props: Record<string, unknown>; read: Set<string> } {
  const read = new Set<string>();
  const props = new Proxy(raw, {
    get: (t, k) => (typeof k === "string" && read.add(k), Reflect.get(t, k)),
    has: (t, k) => (typeof k === "string" && read.add(k), Reflect.has(t, k)),
  });
  return { props, read };
}

/** Refuses the props a part kind never read (`acPhase`, a typo), naming the field meant. */
function refuseUnread(raw: Record<string, unknown>, read: Set<string>, kind: PartKind, what: string) {
  const unread = Object.keys(raw).filter((k) => !read.has(k) && raw[k] !== undefined);
  if (!unread.length) return;
  // What set_params takes leaves out what only add_part reads (a pin's or label's name).
  const own = [...(PART_PROPS[kind] ?? []).filter((k) => !(what.startsWith("set_params") && ADD_ONLY_PROPS[kind]?.includes(k))), ...(canBeOffChip(kind) ? ["offChip"] : [])];
  const hint = (k: string) => {
    if ((/^ac./i.test(k) || /^phase$/i.test(k)) && (kind === "vsource" || kind === "isource" || "ac" in raw)) return " (an AC phase is ac: {mag, phase})";
    if (k === "name" && what.startsWith("set_params")) return " (rename_net renames a net; a part keeps its name)";
    const near = own.filter((r) => r !== k && (r.toLowerCase() === k.toLowerCase() || (Math.min(r.length, k.length) >= 3 && editDistance(r.toLowerCase(), k.toLowerCase()) <= 1)));
    return near.length ? ` (did you mean ${near.join(" or ")}?)` : "";
  };
  const pre = what.startsWith("set_params") ? "params." : "props.";
  const has = own.length ? `A ${kind} takes ${own.join(", ")}` : `A ${kind} takes no props`;
  throw new PatchError(`${what} does not take ${unread.map((k) => `${pre}${k}${hint(k)}`).join(", ")}. ${has}; nothing was changed.`);
}

/** Edit distance with two swapped letters as one edit, for a prop name one slip from a real one (`dri`). */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

/** A part's fields when add_part makes it, before its props: the levels a new part of each kind starts at. */
function kindDefaults(d: Draft, kind: PartKind): Partial<Part> {
  const pdk = d.env.pdk;
  switch (kind) {
    case "vsource":
    case "isource":
      return { wave: { type: "dc", v: 0 } };
    case "port":
      return { wave: { type: "dc", v: 0 }, portNum: d.cell.parts.filter((p) => p.kind === "port").length + 1, z0: 50 };
    case "vdd":
      return { supply: pdk.defaultSupply };
    case "pin":
      return { dir: "in" };
    case "opamp":
      return { gain: 1e5, gbw: 10e6 };
    case "tline":
      return { z0: 50, td: 1e-9 };
    case "balun":
      return { ratio: 1 };
    case "mutual":
      return { k: 0.7 };
    case "verilog":
      return { vdd: { supply: pdk.defaultSupply } };
    default:
      return {};
  }
}

/**
 * The fields the given props set on a part of this kind (`prev` when set_params edits one): the
 * one reader of PART_PROPS for add_part and set_params. Only the props given; `kindDefaults` fills
 * a new part's others. Device and block parameters are set_params' own (setParams).
 */
function kindFields(d: Draft, kind: PartKind, props: Record<string, unknown>, prev?: Part): Partial<Part> {
  const pdk = d.env.pdk;
  const out: Partial<Part> = {};
  const given = (k: string) => props[k] !== undefined;
  const nums = (...ks: (keyof Part & string)[]) => {
    for (const k of ks) if (given(k)) (out as Record<string, unknown>)[k] = numProp(props, k);
  };
  // Off chip only where it means something (canBeOffChip); elsewhere refuseUnread names it.
  if (canBeOffChip(kind) && given("offChip")) out.offChip = boolProp(props, "offChip") || undefined;
  switch (kind) {
    case "res":
    case "cap":
    case "ind": {
      // value, or the element's own letter or quantity (r, resistance; c, capacitance; l, inductance).
      const alias = kind === "res" ? ["r", "resistance"] : kind === "cap" ? ["c", "capacitance"] : ["l", "inductance"];
      const named = ["value", ...alias].filter(given);
      if (named.length > 1) throw new PatchError(`A ${kind} gives its value twice (${named.join(" and ")}): give value once.`);
      if (named.length) {
        const v = props[named[0]];
        const n = parseQuantity(v);
        if (n !== null) Object.assign(out, { value: n, valueExpr: undefined });
        else if (typeof v === "string" && v.trim()) out.valueExpr = v.trim();
        else throw new PatchError(`A ${kind}'s value is a number ("2k", "1.5p") or an expression of design variables, not ${JSON.stringify(v)}.`);
      }
      break;
    }
    case "vsource":
    case "isource":
    case "port":
      Object.assign(out, sourceFields(props, pdk, prev));
      if (kind === "port") {
        if (given("portNum") && given("port")) throw new PatchError("A port gives its number twice (portNum and port): give portNum once.");
        if (given("portNum") || given("port")) out.portNum = numProp(props, given("portNum") ? "portNum" : "port");
        nums("z0", "powerDbm", "freq", "phase", "power2Dbm", "freq2");
        // The port's load is z0 + j·x0 or a reflection coefficient against z0, not both: setting one drops the other.
        if (given("x0") && given("gamma") && props.gamma !== null) throw new PatchError("A port's load is z0 + j·x0 or gamma (a reflection against z0), not both: give one.");
        if (given("x0")) Object.assign(out, { x0: numProp(props, "x0"), gamma: undefined });
        if (given("gamma")) {
          const g = props.gamma as Record<string, unknown> | null;
          const bad = "props.gamma is the port's reflection coefficient against z0: {mag (0 to below 1), angleDeg}, or null to drop it.";
          if (g === null) out.gamma = undefined;
          else {
            if (typeof g !== "object" || Array.isArray(g) || Object.keys(g).some((k) => k !== "mag" && k !== "angleDeg")) throw new PatchError(bad);
            const mag = parseQuantity(g.mag);
            const angleDeg = parseQuantity(g.angleDeg ?? 0);
            if (mag === null || angleDeg === null || mag < 0 || mag >= 1) throw new PatchError(bad);
            Object.assign(out, { gamma: { mag, angleDeg }, x0: undefined });
          }
        }
      }
      break;
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs":
      nums("gain");
      break;
    case "vswitch":
      nums("vt", "vh", "ron", "roff");
      break;
    case "opamp":
      nums("gain", "gbw");
      if (given("vhigh")) out.vhigh = voltOf(props.vhigh, pdk);
      if (given("vlow")) out.vlow = voltOf(props.vlow, pdk);
      break;
    case "tline":
      nums("z0", "td");
      break;
    case "balun":
      nums("ratio");
      break;
    case "sparam":
      nums("ports", "sparamFitOrder");
      sparamFields(props, out, prev);
      break;
    case "mutual":
      if (given("l1")) out.l1 = textProp(props, "l1", "the reference name of an inductor of the cell (L1)").trim();
      if (given("l2")) out.l2 = textProp(props, "l2", "the reference name of an inductor of the cell (L2)").trim();
      nums("k");
      if (out.k !== undefined && (out.k < -1 || out.k > 1)) throw new PatchError(`props.k is a coupling coefficient from -1 to 1, not ${out.k}.`);
      break;
    case "verilog":
      if (given("verilog")) out.verilog = textProp(props, "verilog", "the Verilog module's source");
      if (given("vdd")) out.vdd = voltOf(props.vdd, pdk);
      break;
    case "bsource": {
      if (given("expr")) out.expr = textProp(props, "expr", "the SPICE expression it gives (V(a)-V(b), I(VL)*1e3)").trim();
      if (given("behavKind") && given("type")) throw new PatchError("A bsource gives its kind twice (behavKind and type): give behavKind once.");
      const behav = props.behavKind ?? props.type;
      if (behav !== undefined) {
        if (behav !== "voltage" && behav !== "current") throw new PatchError(`A bsource's behavKind is "voltage" or "current", not ${JSON.stringify(behav)}.`);
        out.behavKind = behav;
      }
      break;
    }
    case "vdd": {
      // The supply by its key (core) or its net (vdd, vddio), as supply or value.
      if (given("supply") && given("value")) throw new PatchError("A vdd gives its supply twice (supply and value): give supply once.");
      const want = props.supply ?? props.value;
      if (want !== undefined) {
        if (want === null || want === "") out.supply = pdk.defaultSupply;
        else {
          const key = typeof want === "string" ? (pdk.supplies[want] ? want : supplyKeyOf(pdk, want)) : null;
          if (!key) throw new PatchError(`"${String(want)}" is not a supply of ${pdk.manifest.name}: give supply ${Object.keys(pdk.supplies).map((k) => `"${k}" (net ${supplyNetName(k, pdk)})`).join(" or ")}.`);
          out.supply = key;
        }
      }
      if (given("localSupply")) out.localSupply = boolProp(props, "localSupply") || undefined;
      break;
    }
    case "pin":
    case "label": {
      if (kind === "pin" && given("dir")) {
        const dirs = ["in", "out", "inout", "power", "ground"] as const;
        const dir = dirs.find((x) => x === props.dir);
        if (!dir) throw new PatchError(`"${String(props.dir)}" is not a pin direction. Use ${dirs.join(", ")}.`);
        out.dir = dir;
      }
      // The net it names: add_part's name, else props.name (a placed pin's net is renamed with rename_net).
      if (!prev && given("name")) out.name = cleanNetName(textProp(props, "name", "the net it names"));
      break;
    }
    case "block": {
      if (prev) break;
      const ref = String(props.cell ?? "");
      const child = d.env.project.cells.find((c) => c.id === ref || c.name.toLowerCase() === ref.toLowerCase()) ?? d.createdCells.find((c) => c.name.toLowerCase() === ref.toLowerCase());
      if (!child) throw new PatchError(`add_part block needs props.cell naming an existing cell. Cells: ${d.env.project.cells.map((c) => c.name).join(", ")}.`);
      if (child.id === d.cell.id) throw new PatchError("A cell cannot contain itself.");
      if (!cellPorts(child).length) throw new PatchError(`Cell "${child.name}" has no pins, so it cannot be used as a block.`);
      out.cell = child.id;
      if (given("view")) out.view = blockViewId(child, String(props.view));
      if (given("params")) {
        if (!props.params || typeof props.params !== "object" || Array.isArray(props.params)) throw new PatchError("props.params is the block's variables to override, as {name: value}.");
        checkBlockParams(d, child.id, props.params as Record<string, unknown>, "the block");
      }
      if (props.params && typeof props.params === "object") out.blockParams = Object.fromEntries(Object.entries(props.params as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      break;
    }
  }
  return out;
}

/**
 * A block's parameters override its cell's design variables (or the project's it uses); one the cell
 * does not have would change nothing, so it is refused, naming those it has.
 */
function checkBlockParams(d: Draft, cellId: string | undefined, params: Record<string, unknown>, who: string) {
  const child = d.env.project.cells.find((c) => c.id === cellId) ?? d.createdCells.find((c) => c.id === cellId);
  if (!child) return;
  const vars = new Set([...Object.keys(child.params ?? {}), ...Object.keys(d.projectParams ?? d.env.project.params ?? {})]);
  const lower = new Map([...vars].map((v) => [v.toLowerCase(), v]));
  const bad = Object.keys(params).filter((k) => !vars.has(k));
  if (!bad.length) return;
  const named = bad.map((k) => (lower.get(k.toLowerCase()) ? `${k} (did you mean ${lower.get(k.toLowerCase())}?)` : k)).join(", ");
  throw new PatchError(
    vars.size
      ? `${who} sets ${named}, which ${child.name} has no variable of: a block's params override its cell's variables (${[...vars].join(", ")}). Nothing was changed.`
      : `${who} sets ${named}, but ${child.name} has no variables to override: give the cell variables with set_vars first, or set the sizes inside ${child.name}. Nothing was changed.`,
  );
}

function partProto(d: Draft, op: Extract<PatchOp, { op: "add_part" }>): Omit<Part, "id" | "name"> & { name?: string } {
  const kind = op.kind as PartKind;
  if (!PART_PROPS[kind]) throw new PatchError(`add_part has no kind "${String(op.kind)}". Kinds: ${Object.keys(PART_PROPS).join(", ")}; a PDK device is add_device.`);
  const raw: Record<string, unknown> = { ...(op.props ?? {}) };
  // Every prop the part reads is noted, so one it never reads (`acPhase`) is refused, not dropped.
  const { props, read } = readTracked(raw);
  const fields = kindFields(d, kind, props);
  refuseUnread(raw, read, kind, `add_part ${kind}`);
  const proto: Omit<Part, "id" | "name"> & { name?: string } = { kind, x: 0, y: 0, rot: 0, flip: false, ...kindDefaults(d, kind), ...fields };
  if (kind === "pin" || kind === "label") {
    // A pin or label is the net it names: its name, props.name and the net its one connection
    // gives must agree (an agent naming the part PIN_IN and the net in would otherwise get a pin on
    // net pin_in and a refusal that blamed a stub), and any one of them names it.
    const conns = Object.values(op.connections ?? {});
    // Only a source that gives a usable name counts (a blank name, a connection of null or of
    // nothing but punctuation names no net).
    const named = ([
      ["name", typeof op.name === "string" ? cleanNetName(op.name) : ""],
      ["props.name", typeof fields.name === "string" ? fields.name : ""],
      ["the net in connections", conns.length === 1 && typeof conns[0] === "string" ? cleanNetName(conns[0]) : ""],
    ] as [string, string][]).filter(([, n]) => n);
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase() || (supplyKeyOf(d.env.pdk, a) !== null && supplyKeyOf(d.env.pdk, a) === supplyKeyOf(d.env.pdk, b)) || (GROUND_NAMES.has(a.toLowerCase()) && GROUND_NAMES.has(b.toLowerCase()));
    const odd = named.find(([, n]) => !same(n, named[0][1]));
    if (odd) {
      // The net the connection names is most often the one meant (the name was a part label), unless it is ground.
      const net = named.find(([w, n]) => w !== "name" && !GROUND_NAMES.has(n.toLowerCase()))?.[1] ?? named[0][1];
      throw new PatchError(
        `add_part ${kind}: ${named.map(([w, n]) => `${w} says ${n}`).join(", ")}. A ${kind} is the net it names, so give that net once (name: "${net}"; props.name and connections may be left out). Nothing was changed.`,
      );
    }
    if (named.length) proto.name = named[0][1];
    else delete proto.name;
  } else if (op.name) proto.name = op.name;
  else delete proto.name;
  if ((kind === "pin" || kind === "label") && !proto.name) throw new PatchError(`add_part ${kind} needs a name (the net it names).`);
  if (kind === "mutual" && (!proto.l1 || !proto.l2)) throw new PatchError("add_part mutual needs props.l1 and props.l2 naming two inductors of the cell (e.g. L1, L2).");
  return proto;
}

function placeNew(d: Draft, proto: Omit<Part, "id" | "name"> & { name?: string }, x?: number, y?: number): Part {
  const env = envWith(d);
  let at: { x: number; y: number };
  if (typeof x === "number" && typeof y === "number") at = { x: Math.round(x / 10) * 10, y: Math.round(y / 10) * 10 };
  else {
    // Size of the free spot from the symbol itself (blocks and Verilog parts are larger).
    const probe: Part = { ...proto, id: "probe", name: proto.name ?? "X", x: 0, y: 0, rot: proto.rot ?? 0, flip: false } as Part;
    let half = { w: 100, h: 90 };
    try {
      const b = partBox(probe, env);
      half = { w: Math.max(100, Math.max(-b.x1, b.x2) + 70), h: Math.max(90, Math.max(-b.y1, b.y2) + 60) };
    } catch (e) {
      d.warnings.push(`Could not measure symbol box for ${probe.name}; using default slot spacing (${(e as Error).message}).`);
    }
    at = freeSlot(d.cell, env, half);
  }
  if (proto.name && d.cell.parts.some((p) => p.name.toLowerCase() === proto.name!.toLowerCase() && p.kind !== "label" && p.kind !== "gnd" && p.kind !== "vdd" && p.kind !== "pin")) {
    throw new PatchError(`A part named "${proto.name}" already exists.`);
  }
  const r = addPart(d.cell, { ...proto, x: at.x, y: at.y });
  d.cell = r.cell;
  d.touchedParts.add(r.part.id);
  return r.part;
}

/** The view id a block of `child` is to netlist, by id or name; "schematic" is the drawing. Throws listing the views when it has none of that name. */
function blockViewId(child: Cell, want: string): string | undefined {
  if (want.toLowerCase() === "schematic") {
    if (!child.parts.length && !child.wires.length) throw new PatchError(`${child.name} has no schematic. Its views: ${(child.views ?? []).map((v) => v.id).join(", ") || "none"}.`);
    return undefined;
  }
  const v = child.views?.find((x) => x.id === want) ?? child.views?.find((x) => x.name.toLowerCase() === want.toLowerCase());
  if (!v) throw new PatchError(`${child.name} has no view "${want}". Its views: ${["schematic", ...(child.views ?? []).map((x) => x.id)].join(", ")}. Add one with set_view on ${child.name}.`);
  return v.id;
}

/** Adds or replaces a view of the cell after reading its code: a SPICE view must hold the .subckt it names, a behavioural one a Verilog module. */
function setView(d: Draft, op: Extract<PatchOp, { op: "set_view" }>) {
  const kinds: CellView["kind"][] = ["spice", "extracted", "behavioral"];
  if (!kinds.includes(op.kind)) throw new PatchError(`set_view: kind "${op.kind}" is not a view kind. Use spice (a .subckt), extracted (a post-layout netlist) or behavioral (Verilog).`);
  if (op.kind === "extracted" && !String(op.code ?? "").trim()) return extractView(d, op);
  const code = String(op.code ?? "");
  if (!code.trim()) throw new PatchError("set_view needs code: the .subckt text or the Verilog module (an extracted view without code is extracted from the cell's saved layout).");
  let subckt = op.subckt;
  if (op.kind === "behavioral") {
    try {
      if (!verilogPorts(code).length) throw new Error("it declares no ports");
    } catch (e) {
      throw new PatchError(`set_view: the Verilog does not read as a module with ports (${(e as Error).message}).`);
    }
  } else {
    const subs = parseSpiceSubckts(code);
    if (!subs.length) throw new PatchError("set_view: the code holds no complete .subckt … .ends. Give the subcircuit's text.");
    const chosen = subckt ? subs.find((x) => x.name.toLowerCase() === subckt!.toLowerCase()) : (subs.find((x) => x.name.toLowerCase() === d.cell.name.toLowerCase()) ?? subs[subs.length - 1]);
    if (!chosen) throw new PatchError(`set_view: no .subckt ${subckt} in the code. It defines ${subs.map((x) => x.name).join(", ")}.`);
    // The cell's subcircuit is the one named, else the cell's own, else the last (a model's helpers come first).
    subckt = chosen.name;
    if (!spicePorts(code, subckt).length) throw new PatchError(`set_view: .subckt ${subckt} has no ports.`);
  }
  const views = d.cell.views ?? [];
  const id = op.id ?? (op.name ? views.find((v) => v.name.toLowerCase() === op.name!.toLowerCase())?.id : undefined) ?? freeViewId(d.cell, op.name ?? op.kind);
  const had = views.some((v) => v.id === id);
  const view: CellView = { id, name: op.name ?? views.find((v) => v.id === id)?.name ?? id, kind: op.kind, code, ...(subckt ? { subckt } : {}) };
  d.cell = { ...d.cell, views: had ? views.map((v) => (v.id === id ? view : v)) : [...views, view] };
  // Ports the cell's pins have and the view lacks (or adds): a block would netlist them wrong.
  const pins = d.cell.parts.filter((p) => p.kind === "pin" && p.name).map((p) => p.name);
  if (pins.length) {
    const sync = viewPortSync(view, pins);
    if (sync.missing.length || sync.extra.length) d.warnings.push(`${d.cell.name}: view ${id} ${[sync.missing.length ? `lacks the cell's pins ${sync.missing.join(", ")}` : "", sync.extra.length ? `has ports the cell has no pin for: ${sync.extra.join(", ")}` : ""].filter(Boolean).join(" and ")}. A block netlists the view's ports in the cell's pin order, so make them agree.`);
  }
  d.applied.push(`${had ? "replaced" : "added"} view ${id} (${op.kind}${subckt ? `, .subckt ${subckt}` : ""}, ${spiceOrVerilogPortCount(view)} ports) on ${d.cell.name}`);
}

/**
 * The cell's saved layout extracted (built-in PEX) into its "extracted" view, recording the layout
 * it was taken from (`layoutHash`), as the app's Extract PEX does: a block on the view then follows
 * a regenerated layout, and the stale-view check knows when it no longer does.
 */
function extractView(d: Draft, op: Extract<PatchOp, { op: "set_view" }>) {
  const saved = d.cell.layout;
  if (!saved) throw new PatchError(`${d.cell.name} has no saved layout to extract. Generate it (generate_and_verify_layout save=true, or the app's Layout), then add the view.`);
  // The core of a chip with a pad ring, a harnessed layout or an RF probe frame is extracted (the
  // ring, the shuttle's frame and the probe pads are not the cell's circuit); the hash is of the
  // saved layout, which the stale-view check reads.
  const layout = layoutCore(saved);
  const circuit = layoutCircuit(d.cell, d.env).circuit;
  const ports = cellPorts(d.cell).map((p) => p.name);
  const name = `${d.cell.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;
  let pex: ReturnType<typeof extractParasiticSubckt>;
  try {
    pex = extractParasiticSubckt(circuit, layout, { pdk: d.env.pdk }, { ...(ports.length ? { ports } : {}), name, mode: "distributed" });
  } catch (e) {
    throw new PatchError(`${d.cell.name}: its layout could not be extracted (${(e as Error).message}).`);
  }
  const lvs = runLvs(circuit, layout, { pdk: d.env.pdk });
  if (!lvs.clean) d.warnings.push(`${d.cell.name}: LVS is not clean (${lvs.summary}), so the extracted view is of a circuit that differs from the schematic. Fix LVS and extract again.`);
  const views = d.cell.views ?? [];
  const id = op.id ?? "extracted";
  const had = views.some((v) => v.id === id);
  const view: CellView = { id, name: op.name ?? views.find((v) => v.id === id)?.name ?? "Extracted (PEX)", kind: "extracted", code: pex.spice, subckt: pex.name, layoutHash: layoutGeometryHash(saved) };
  d.cell = { ...d.cell, views: had ? views.map((v) => (v.id === id ? view : v)) : [...views, view] };
  d.applied.push(`${had ? "replaced" : "added"} view ${id} on ${d.cell.name}: its saved layout extracted (${pex.stats.resistors} R, ${pex.stats.capacitors} C)`);
}

const spiceOrVerilogPortCount = (v: CellView) => (v.kind === "behavioral" ? verilogPorts(v.code) : spicePorts(v.code, v.subckt)).length;

function removeView(d: Draft, id: string) {
  const views = d.cell.views ?? [];
  const v = views.find((x) => x.id === id) ?? views.find((x) => x.name.toLowerCase() === String(id).toLowerCase());
  if (!v) throw new PatchError(`${d.cell.name} has no view "${id}". Its views: ${views.map((x) => x.id).join(", ") || "none"}.`);
  d.cell = { ...d.cell, views: views.filter((x) => x !== v) };
  const users = d.env.project.cells.flatMap((c) => c.parts.filter((p) => p.kind === "block" && p.cell === d.cell.id && p.view === v.id).map((p) => `${c.name}/${p.name}`));
  if (users.length) d.warnings.push(`${users.join(", ")} named view ${v.id}; they now netlist ${d.cell.name}'s ${d.cell.parts.length ? "schematic" : "default view"}. Pick another with set_params {view}.`);
  d.applied.push(`removed view ${v.id} from ${d.cell.name}`);
}

const onWire = (w: Wire, x: number, y: number) =>
  (x - w.x1) * (w.y2 - w.y1) === (y - w.y1) * (w.x2 - w.x1) && x >= Math.min(w.x1, w.x2) && x <= Math.max(w.x1, w.x2) && y >= Math.min(w.y1, w.y2) && y <= Math.max(w.y1, w.y2);

/**
 * Removes the wiring a deleted part leaves hanging: a wire with an end that touches nothing now
 * (and touched something before) is cut back to the nearest wire end or pin on it, or goes when
 * there is none, and so on back to the first junction, with any label or supply tag left alone at
 * its far end. A wire end that was already open stays, so a stub the user is still drawing is
 * never taken.
 */
function pruneNewDanglingWires(before: Cell, cell: Cell, env: Env): Cell {
  const openBefore = new Set(connectivity(before, env).dangling.map((o) => `${o.x},${o.y}`));
  const isTag = (p: Part) => p.kind === "label" || p.kind === "gnd" || p.kind === "vdd";
  for (let pass = 0; pass < 200; pass++) {
    const open = connectivity(cell, env).dangling.filter((o) => !openBefore.has(`${o.x},${o.y}`));
    const pins = cell.parts.flatMap((p) => partPins(p, env).map((q) => ({ part: p, x: q.x, y: q.y })));
    const drop = new Set<string>();
    const trimmed = new Map<string, Wire>();
    for (const o of open) {
      const w = cell.wires.find((x) => x.id === o.wire)!;
      const far = w.x1 === o.x && w.y1 === o.y ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 };
      // Where anything else lands on it: a wire end or a pin. None: it goes; else it is cut back
      // to the landing nearest its open end.
      const lands = [...cell.wires.filter((x) => x.id !== w.id).flatMap((x) => [{ x: x.x1, y: x.y1 }, { x: x.x2, y: x.y2 }]), ...pins]
        .filter((q) => onWire(w, q.x, q.y) && !(q.x === o.x && q.y === o.y));
      if (!lands.length) {
        drop.add(w.id);
        continue;
      }
      const near = lands.reduce((a, b) => (Math.hypot(b.x - o.x, b.y - o.y) < Math.hypot(a.x - o.x, a.y - o.y) ? b : a));
      if (near.x === far.x && near.y === far.y) drop.add(w.id);
      else trimmed.set(w.id, { ...w, x1: near.x, y1: near.y, x2: far.x, y2: far.y });
    }
    if (!drop.size && !trimmed.size) return cell;
    const wires = cell.wires.filter((w) => !drop.has(w.id)).map((w) => trimmed.get(w.id) ?? w);
    const ends = new Set(wires.flatMap((w) => [`${w.x1},${w.y1}`, `${w.x2},${w.y2}`]));
    const removed = cell.wires.filter((w) => drop.has(w.id));
    // A tag that sat on a removed wire's end and now touches no wire, and no other part's pin, goes with it.
    const orphan = (p: Part) =>
      isTag(p) &&
      partPins(p, env).every((q) => removed.some((w) => onWire(w, q.x, q.y)) && !ends.has(`${q.x},${q.y}`) && !wires.some((w) => onWire(w, q.x, q.y)) && !pins.some((o) => o.part.id !== p.id && o.x === q.x && o.y === q.y));
    cell = { ...cell, wires, parts: cell.parts.filter((p) => !orphan(p)) };
  }
  return cell;
}

function removePart(d: Draft, name: string) {
  const env = envWith(d);
  const part = findPart(d.cell, name);
  const pins = partPins(part, env);
  const dropParts = new Set([part.id]);
  // Tags sitting directly on a pin go with it; the wiring it leaves hanging is cut back below.
  for (const pin of pins) for (const p of d.cell.parts) if (p.id !== part.id && (p.kind === "label" || p.kind === "gnd" || p.kind === "vdd") && p.x === pin.x && p.y === pin.y && !d.cell.wires.some((w) => (w.x1 === p.x && w.y1 === p.y) || (w.x2 === p.x && w.y2 === p.y))) dropParts.add(p.id);
  const before = d.cell;
  d.cell = { ...d.cell, parts: d.cell.parts.filter((p) => !dropParts.has(p.id)) };
  d.cell = pruneNewDanglingWires(before, d.cell, env);
  // Settings that refer to the part (an AC input, a stability probe) would now be dangling.
  const lower = part.name.toLowerCase();
  const sim = { ...d.cell.sim };
  if (sim.ac?.on && sim.ac.input.toLowerCase() === lower) d.warnings.push(`AC analysis used ${part.name} as its input; pick another source with set_analyses.`);
  if (sim.stb?.on && sim.stb.probe.toLowerCase() === lower) d.warnings.push(`Stability analysis used ${part.name}; pick another probe with set_analyses.`);
}

/** Throws, listing the values on offer and why, when a device parameter is set to one the package does not offer (see core/device-offer.ts). */
function refuseUnoffered(pdk: Pdk, deviceId: string, partName: string, name: string, value: number) {
  const choices = paramChoices(pdk, deviceId, name);
  if (!choices || choices.some((c) => Math.abs(c - value) <= 1e-9 * Math.max(1, Math.abs(c)))) return;
  throw new Error(`${partName}.${name}: ${paramValueProblem(pdk, deviceId, name, value) ?? `choose one of ${choices.join(", ")}.`}`);
}

/**
 * set_params with a value on a package resistor or capacitor: the device resized to it in place
 * (its w and m kept as constraints unless given), the size reported as add_device's is.
 */
function resizePassive(d: Draft, part: Part, params: Record<string, unknown>): string {
  const pdk = d.env.pdk;
  const dev = pdk.devices.find((x) => x.id === part.device);
  if (!dev || (dev.kind !== "resistor" && dev.kind !== "capacitor")) throw new PatchError(`${part.name}: only resistors and capacitors take a value. Give its parameters instead.`);
  const value = parseQuantity(params.value);
  if (value === null) throw new PatchError(`"${String(params.value)}" is not a value: write it as a number with an SI suffix, for example "2k" or "1.5p".`);
  if (params.l !== undefined) throw new PatchError(`${part.name}: give value or l, not both.`);
  const num = (k: string) => (params[k] === undefined ? undefined : (parseQuantity(params[k]) ?? undefined));
  const w = num("w") ?? part.params?.w;
  const m = num("m") ?? part.params?.m;
  const s = sizeOrRefuse(pdk, dev, value, { ...(w !== undefined ? { w } : {}), ...(m !== undefined ? { m } : {}) }, part.name, params.value);
  if (s.segments > 1) throw new PatchError(`${part.name}: ${passiveText(s.kind, value)} needs ${s.segments} ${dev.label}s in series. Use realize {name: "${part.name}", value: "${String(params.value)}"} to split it into segments.`);
  for (const k of Object.keys(params)) if (k !== "value" && k !== "w" && k !== "m") d.warnings.push(`${part.name}: ignored "${k}" (sized to the value; only w and m are taken as constraints).`);
  const params2 = { ...(part.params ?? {}), ...s.params };
  const paramExprs = part.paramExprs ? Object.fromEntries(Object.entries(part.paramExprs).filter(([k]) => !(k in s.params))) : undefined;
  d.cell = { ...d.cell, parts: d.cell.parts.map((p) => (p.id === part.id ? { ...p, params: params2, paramExprs: paramExprs && Object.keys(paramExprs).length ? paramExprs : undefined } : p)) };
  d.sized.push({ parts: [part.name], device: dev.id, target: s.target, achieved: s.achieved, errorPct: s.errorPct, params: s.params, segments: 1, model: s.model, notes: s.notes });
  for (const n of s.notes) d.warnings.push(`${part.name}: ${n}`);
  return `resized ${part.name} (${dev.id}) ${sizeText({ ...s, segments: 1 })}`;
}

function setParams(d: Draft, name: string, params: Record<string, unknown>): string | undefined {
  const part = findPart(d.cell, name);
  const patch: Partial<Part> = {};
  const pdk = d.env.pdk;
  // offChip: testbench only (a load, a driver, a package model). The other kinds read it in kindFields.
  if (params.offChip !== undefined && (part.kind === "device" || part.kind === "block" || part.kind === "extsubckt")) {
    if (part.kind === "device") throw new PatchError(`${part.name} is a PDK device, which is the chip itself; offChip marks ideal parts, sources and blocks that stand outside it (a load, a driver, a package model). Nothing was changed.`);
    patch.offChip = boolProp(params, "offChip") || undefined;
    params = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "offChip"));
  }
  if (part.kind === "device" && params.value !== undefined && params.value !== null && params.value !== "") {
    return resizePassive(d, part, params);
  }
  if (part.kind === "device") {
    const was = pdk.devices.find((x) => x.id === part.device);
    let dev = was;
    if (params.device !== undefined && params.device !== null && params.device !== "") {
      // Another device of the same kind and pins, keeping the nets (a low-Vt for a standard PMOS).
      const nd = resolveDevice(pdk, String(params.device));
      const pinsOf = (x: PdkDevice | undefined) => (x?.pins ?? []).map((q) => q.name).sort().join(",");
      if (was && (nd.kind !== was.kind || pinsOf(nd) !== pinsOf(was))) throw new PatchError(`${part.name} is a ${was.kind} (${was.id}); ${nd.id} is a ${nd.kind}${nd.kind === was.kind ? " with other pins" : ""}. Swap to a ${was.kind} with the same pins, or remove ${part.name} and add_device the new one.`);
      patch.device = nd.id;
      dev = nd;
    }
    const nums: Record<string, number> = { ...(part.params ?? {}) };
    const exprs: Record<string, string> = { ...(part.paramExprs ?? {}) };
    for (const [given, v] of Object.entries(params)) {
      if (given === "device") continue;
      const k = dev ? fingerAlias(dev, given, part.name, d.warnings) : given;
      const def = dev?.params[k];
      // A parameter the device lacks would be written and never read by the model: refused, as a part's unknown prop is.
      if (dev && !def) {
        const near = Object.keys(dev.params).find((q) => q.toLowerCase() === k.toLowerCase());
        throw new PatchError(`${part.name}: ${dev.label ?? dev.id} has no parameter "${k}"${near ? ` (did you mean ${near}?)` : ""}; it has ${Object.keys(dev.params).join(", ")}. Nothing was changed.`);
      }
      const n = typeof v === "number" ? v : typeof v === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(v) ? Number(v) : null;
      if (n !== null) {
        const snapped = offParamStep(def, n);
        if (snapped !== null) d.warnings.push(`${part.name}.${k} = ${n} is off the ${def!.step} ${def!.unit} step of ${dev?.label ?? part.device}; set to ${snapped}.`);
        nums[k] = snapped ?? n;
        delete exprs[k];
        if (def && ((def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max))) d.warnings.push(`${part.name}.${k} = ${n} is outside ${def.min ?? "-∞"}…${def.max ?? "∞"} ${def.unit}.`);
        // Only the values the package offers (the models' choices, a fixed foundry cell's one size): another one is refused with the list and why.
        if (dev && def) refuseUnoffered(pdk, dev.id, part.name, k, n);
      } else if (typeof v === "string" && v.trim()) exprs[k] = v.trim();
    }
    if (dev && dev !== was) {
      // The sizes kept across a swap: ones the new device has no parameter for go, the rest must be offered.
      for (const k of Object.keys(exprs)) if (!dev.params[k] && !(k in nums)) {
        delete exprs[k];
        d.warnings.push(`${part.name}: ${dev.id} has no parameter "${k}"; its expression was dropped.`);
      }
      for (const k of Object.keys(nums)) {
        const def = dev.params[k];
        if (!def) {
          delete nums[k];
          delete exprs[k];
          d.warnings.push(`${part.name}: ${dev.id} has no parameter "${k}"; it was dropped.`);
        } else if (params[k] === undefined) {
          if ((def.min !== undefined && nums[k] < def.min) || (def.max !== undefined && nums[k] > def.max)) d.warnings.push(`${part.name}.${k} = ${nums[k]} is outside ${def.min ?? "-∞"}…${def.max ?? "∞"} ${def.unit} of ${dev.id}: give ${k} in the same set_params.`);
          refuseUnoffered(pdk, dev.id, part.name, k, nums[k]);
        }
      }
    }
    patch.params = nums;
    patch.paramExprs = Object.keys(exprs).length ? exprs : undefined;
    // Sizes the models exist at only in some combinations: say which ones go together.
    const pairOff = dev ? sizePairProblem(pdk, patch.device ?? dev.id, nums) : null;
    if (pairOff) d.warnings.push(`${part.name}: ${pairOff}`);
  } else if (part.kind === "block" || part.kind === "extsubckt") {
    if (part.kind === "block" && "view" in params) {
      const child = d.env.project.cells.find((c) => c.id === part.cell) ?? d.createdCells.find((c) => c.id === part.cell);
      if (child) patch.view = params.view === "schematic" || params.view === "" || params.view === null ? undefined : blockViewId(child, String(params.view));
      params = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "view"));
    }
    if (part.kind === "block") checkBlockParams(d, part.cell, params, part.name);
    if (Object.keys(params).length) patch.blockParams = { ...(part.blockParams ?? {}), ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) };
  } else {
    // The kind's own props, read as add_part reads them (PART_PROPS); any other is refused, not dropped.
    const { props, read } = readTracked(params);
    Object.assign(patch, kindFields(d, part.kind, props, part));
    refuseUnread(params, read, part.kind, `set_params ${part.name} (${part.kind})`);
  }
  d.cell = { ...d.cell, parts: d.cell.parts.map((p) => (p.id === part.id ? cleanUndefined({ ...p, ...patch }) : p)) };
  d.touchedParts.add(part.id);
}

function cleanUndefined<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

/** `sim` (a copy) with net `isFrom` renamed `to` in every setting that names a net (sources, probes and ports are parts, kept). */
function renameInSim(sim: SimSettings, isFrom: (n: string) => boolean, to: string): SimSettings {
  const renamed = <T extends string | undefined>(n: T): T => (n !== undefined && isFrom(n) ? to : n) as T;
  if (sim.noise) sim.noise = { ...sim.noise, output: renamed(sim.noise.output), ...(sim.noise.reference !== undefined ? { reference: renamed(sim.noise.reference) } : {}) };
  if (sim.pz) {
    const pz = sim.pz;
    sim.pz = { ...pz, input: renamed(pz.input), output: renamed(pz.output), ...(pz.inputRef !== undefined ? { inputRef: renamed(pz.inputRef) } : {}), ...(pz.outputRef !== undefined ? { outputRef: renamed(pz.outputRef) } : {}) };
  }
  if (sim.pnoise) sim.pnoise = { ...sim.pnoise, output: renamed(sim.pnoise.output), ...(sim.pnoise.ref !== undefined ? { ref: renamed(sim.pnoise.ref) } : {}) };
  if (sim.hb?.oscNode !== undefined) sim.hb = { ...sim.hb, oscNode: renamed(sim.hb.oscNode) };
  if (sim.hb?.noise) sim.hb = { ...sim.hb, noise: { ...sim.hb.noise, output: renamed(sim.hb.noise.output) } };
  for (const list of [sim.ic, sim.nodeset]) for (const x of list ?? []) if (isFrom(x.net)) x.net = to;
  if (sim.probeNets) sim.probeNets = sim.probeNets.map((n) => renamed(n));
  return sim;
}

/**
 * `specs` (a copy) with net `isFrom` renamed `to` wherever a spec reads it as a net, as the evaluator
 * does: `out`, `v(out)`, both of `v(p, n)`, each net of an '=' expression, and in an `expr` each
 * `v(…)` and a signal call's signal. A source's current or power names the source, a noise spec its
 * noise curve, and a PAE's reference its supply source.
 */
function renameInSpecs(specs: SpecSettings, isFrom: (n: string) => boolean, to: string): SpecSettings {
  for (const m of specs.measurements ?? []) {
    if (m.signal !== undefined && !SOURCE_SIGNAL_KINDS.includes(m.kind)) m.signal = renameSignalNet(m.signal, isFrom, to);
    if (m.reference !== undefined && !SOURCE_REFERENCE_KINDS.includes(m.kind)) m.reference = renameSignalNet(m.reference, isFrom, to);
    if (m.expr !== undefined) m.expr = renameSignalNet(m.expr, isFrom, to, "expr");
  }
  return specs;
}

/** Spec kinds whose `signal` is not a net: a source (current, power) or a noise curve (`KINDS` in app/src/model/specs.ts). */
export const SOURCE_SIGNAL_KINDS: readonly string[] = ["current", "power", "noise", "noise_at"];
/** Spec kinds whose `reference` is a source, not a net (`refSource`). */
export const SOURCE_REFERENCE_KINDS: readonly string[] = ["rf_pae"];

function renameNet(d: Draft, fromRaw: string, toRaw: string) {
  const from = cleanNetName(startName(d, fromRaw));
  const to = isGroundNet(d.cell, toRaw) ? "0" : cleanNetName(toRaw);
  if (!from || !to) throw new PatchError("rename_net needs two net names.");
  if (isGroundNet(d.cell, from) || supplyKeyOf(d.env.pdk, from)) throw new PatchError(`"${fromRaw}" is ground or a supply; it cannot be renamed.`);
  const conn = connectivity(d.cell, envWith(d));
  const net = conn.byName.get(from);
  if (!net) throw new PatchError(`No net called "${fromRaw}". Nets: ${conn.nets.map((n) => n.name).slice(0, 40).join(", ")}.`);
  if (!net.named) {
    // An automatic name: a label at one of the net's wire ends or pins names it in place.
    const w = net.wires.map((id) => d.cell.wires.find((x) => x.id === id)).find((x) => x);
    const at = w ? { x: w.x1, y: w.y1 } : net.pins[0] ? { x: net.pins[0].x, y: net.pins[0].y } : null;
    if (!at) throw new PatchError(`Net "${fromRaw}" has no wire or pin to label. Name it with connect.`);
    d.cell = addPart(d.cell, { kind: "label", name: from, x: at.x, y: at.y, rot: 0, flip: false }).cell;
  }
  let count = 0;
  const parts: Part[] = [];
  for (const p of d.cell.parts) {
    if ((p.kind === "label" || p.kind === "pin") && cleanNetName(p.name) === from) {
      count++;
      if (to === "0" && p.kind === "label") parts.push({ ...p, kind: "gnd", name: "" });
      else parts.push({ ...p, name: to === "0" ? "gnd" : to });
      d.touchedParts.add(p.id);
    } else parts.push(p);
  }
  if (!count) throw new PatchError(`Net "${fromRaw}" has an automatic name; name it first with connect.`);
  // A name the settings or a spec give is this net when it is the net's name as written (case and
  // `<>` aside): `x1.mid` or `v1#branch`, which cleanNetName would fold into `x1_mid` and
  // `v1_branch`, are inside a block or a source's current, not this net.
  const isFrom = (n: string) => n.trim().toLowerCase().replace(/</g, "[").replace(/>/g, "]") === from;
  const sim = renameInSim(structuredClone(d.cell.sim), isFrom, to);
  const specs = d.cell.specs ? renameInSpecs(structuredClone(d.cell.specs), isFrom, to) : undefined;
  // Every testbench of the cell, not only the one shown (its entry is refreshed from sim and specs).
  const testbenches = d.cell.testbenches?.map((tb) => ({
    ...tb,
    sim: renameInSim(structuredClone(tb.sim), isFrom, to),
    ...(tb.specs ? { specs: renameInSpecs(structuredClone(tb.specs), isFrom, to) } : {}),
  }));
  d.cell = { ...d.cell, parts, sim, ...(specs ? { specs } : {}), ...(testbenches ? { testbenches } : {}) };
  d.touchedNets.add(to);
}

function connectOp(d: Draft, net: string, pins: string[]) {
  for (const ref of pins) {
    const dot = ref.lastIndexOf(".");
    if (dot > 0) {
      const part = findPart(d.cell, ref.slice(0, dot));
      const pin = resolvePinName(part, ref.slice(dot + 1), envWith(d));
      attachPin(d, part.id, pin, net);
      d.touchedParts.add(part.id);
      continue;
    }
    // A bare name: a pin/label part (renamed onto the net), or the net itself.
    const bare = d.cell.parts.find((p) => p.name.toLowerCase() === ref.toLowerCase());
    if (bare && (bare.kind === "pin" || bare.kind === "label")) {
      if (cleanNetName(bare.name) !== cleanNetName(net)) {
        d.cell = { ...d.cell, parts: d.cell.parts.map((p) => (p.id === bare.id ? { ...p, name: cleanNetName(net) } : p)) };
        d.warnings.push(`${bare.kind} "${bare.name}" now names net "${cleanNetName(net)}".`);
      }
      d.touchedParts.add(bare.id);
    } else if (bare) {
      const pins2 = localPins(bare, envWith(d));
      if (pins2.length !== 1) throw new PatchError(`"${ref}" has several pins; write it as ${bare.name}.<pin> (${pins2.map((p) => p.name).join(", ")}).`);
      attachPin(d, bare.id, pins2[0].name, net);
    } else if (cleanNetName(ref) !== cleanNetName(net)) {
      throw new PatchError(`"${ref}" is neither a part nor the net "${net}". Use "Part.pin", e.g. "M1.d".`);
    }
  }
  d.touchedNets.add(cleanNetName(net));
}

// ---------- package resistors and capacitors sized to a value ----------

const PASSIVE_WORDS: Record<string, "resistor" | "capacitor"> = { resistor: "resistor", res: "resistor", r: "resistor", capacitor: "capacitor", cap: "capacitor", c: "capacitor" };

/** The device to size to a value: the one named, or for a kind word ("resistor", "cap") the package's choice for that value. */
function passiveDeviceFor(d: Draft, ref: string | undefined, kind: "resistor" | "capacitor" | undefined, value: number): PdkDevice {
  const pdk = d.env.pdk;
  const word = ref ? PASSIVE_WORDS[ref.trim().toLowerCase()] : kind;
  if (word && (!ref || !pdk.devices.some((x) => x.id === ref.trim()))) {
    // The process options (a poly resistor's sheet, a MIM capacitor's) the project already uses: the
    // KLayout LVS deck compares one of each per run, so a new part keeps to them when it can.
    const taken: Record<string, string> = {};
    const cells = [d.cell, ...d.createdCells, ...d.env.project.cells.filter((c) => c.id !== d.cell.id)];
    for (const c of cells) for (const p of c.parts) if (p.kind === "device") for (const [k, v] of Object.entries(pdk.layout?.devices?.[p.device]?.lvsVariables ?? {})) taken[k] ??= v;
    const dev = defaultPassiveDevice(pdk, word, value, { fits: (id) => fitsLvsOptions(pdk, id, taken) });
    if (!dev) throw new PatchError(`${pdk.manifest.name} has no ${word} with a measured ${word === "resistor" ? "sheet resistance" : "capacitance"} to size to a value. Name one with device and give w and l (get_pdk_devices kind ${word}).`);
    return dev;
  }
  return resolveDevice(pdk, ref ?? kind ?? "");
}

function sizeOrRefuse(pdk: Pdk, dev: PdkDevice, value: number, sizing: PassiveSizeOptions | undefined, who: string, raw?: unknown, held = ""): PassiveSizing {
  try {
    return sizePassive(pdk, dev.id, value, sizing ?? {});
  } catch (e) {
    if (e instanceof PassiveSizeError) {
      // "2M" read the SPICE way is 2 milli, which is rarely what a resistor value means.
      const milli = typeof raw === "string" ? /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*m\s*(?:Ω|ohms?|F)?\s*$/i.exec(raw) : null;
      const hint = milli ? ` "${raw.trim()}" is ${passiveText(dev.kind === "capacitor" ? "capacitor" : "resistor", value)}: M and m mean milli, as in SPICE. Write "${milli[1]}Meg" for mega.` : "";
      throw new PatchError(`${who}: ${e.message}${/cannot reach/.test(e.message) ? held : ""}${hint}`);
    }
    throw e;
  }
}

/** A net name not in the cell yet, from `base`. */
function freshNet(d: Draft, base: string): string {
  const taken = new Set(connectivity(d.cell, envWith(d)).nets.map((n) => n.name.toLowerCase()));
  const b = cleanNetName(base) || "n";
  if (!taken.has(b.toLowerCase())) return b;
  for (let k = 2; ; k++) if (!taken.has(`${b}_${k}`.toLowerCase())) return `${b}_${k}`;
}

/**
 * Draws a sized resistor or capacitor: one instance, or `segments` in series with nets of their
 * own between them. `pinNets` gives the net of each device pin (by pin name) as if it were one
 * instance; a substrate pin left out goes to ground (with a warning), any other pin left out is
 * refused. `at` places the first instance there (else on a free spot). Returns the part names.
 */
function placeSized(d: Draft, dev: PdkDevice, s: PassiveSizing, name: string | undefined, pinNets: Record<string, string>, at?: { x: number; y: number; rot: Part["rot"]; flip: boolean }): string[] {
  const plus = dev.pins.find((p) => p.role === "plus")?.name;
  const minus = dev.pins.find((p) => p.role === "minus")?.name;
  const nets = { ...pinNets };
  for (const pin of dev.pins) {
    if (nets[pin.name] !== undefined) continue;
    if (pin.role === "substrate") {
      nets[pin.name] = "0";
      d.warnings.push(`${name ?? dev.label}: ${pin.name} (substrate) tied to ground (give connections.${pin.name} to choose).`);
    } else if (pin.role !== "plus" && pin.role !== "minus") throw new PatchError(`${dev.label} has a ${pin.role} pin "${pin.name}": give its net in connections.${pin.name}.`);
  }
  const letters = dev.kind === "resistor" ? "R" : "C";
  const base = name ?? undefined;
  const between = Array.from({ length: s.segments - 1 }, (_, k) => freshNet(d, `${(base ?? letters).toLowerCase()}_s${k + 1}`));
  const names: string[] = [];
  for (let k = 0; k < s.segments; k++) {
    const segNets = { ...nets };
    if (plus && k > 0) segNets[plus] = between[k - 1];
    if (minus && k < s.segments - 1) segNets[minus] = between[k];
    const partName = base ? (k ? `${base}_${k + 1}` : base) : `${letters}?`;
    const proto = { kind: "device" as const, device: dev.id, params: { ...s.params }, rot: (k === 0 && at ? at.rot : 0) as Part["rot"], flip: k === 0 && at ? at.flip : false, x: 0, y: 0, name: partName };
    const wire = (partId: string) => {
      for (const [pin, net] of Object.entries(segNets)) if (net !== undefined && net !== "") attachPin(d, partId, pin, net);
    };
    if (k === 0 && at) {
      // At the old part's place when the pins land clear (each on its own net), else a step aside, else a free spot.
      const offsets = [[0, 0], [80, 0], [-80, 0], [0, 80], [0, -80], [160, 0], [-160, 0]];
      let placed: Part | null = null;
      for (const [dx, dy] of offsets) {
        const snapshot = d.cell;
        const warned = d.warnings.length;
        try {
          const part = placeNew(d, proto, at.x + dx, at.y + dy);
          wire(part.id);
          const conn = connectivity(d.cell, envWith(d));
          const clean = Object.entries(segNets).every(([pin, net]) => {
            const got = conn.byPin.get(`${part.id}.${pin}`);
            return !!got && !got.clashes.length && (net === "0" ? got.isGround : got.name.toLowerCase() === cleanNetName(net).toLowerCase() || (!!got.supply && supplyKeyOf(d.env.pdk, net) === got.supply));
          });
          if (clean) {
            placed = part;
            break;
          }
        } catch (e) {
          if (!(e instanceof PatchError)) throw e;
        }
        d.cell = snapshot;
        d.warnings.length = warned;
      }
      if (!placed) {
        placed = placeNew(d, { ...proto, rot: 0, flip: false });
        wire(placed.id);
        d.warnings.push(`${placed.name}: placed on a free spot, since its pins would have touched other nets at the old place.`);
      }
      names.push(placed.name);
    } else {
      const part = placeNew(d, proto);
      wire(part.id);
      names.push(part.name);
    }
  }
  const sized: SizedPassive = { parts: names, device: dev.id, target: s.target, achieved: s.achieved, errorPct: s.errorPct, params: s.params, segments: s.segments, model: s.model, notes: s.notes };
  d.sized.push(sized);
  for (const n of s.notes) d.warnings.push(`${names[0]}: ${n}`);
  return names;
}

const sizeText = (s: PassiveSizing) =>
  `${Object.entries(s.params).map(([k, v]) => `${k}=${v}`).join(" ")}${s.segments > 1 ? ` ×${s.segments} in series` : ""}: ${passiveText(s.kind, s.achieved)} (target ${passiveText(s.kind, s.target)}, ${s.errorPct >= 0 ? "+" : ""}${s.errorPct.toFixed(2)} %)`;

/** realize: an ideal res/cap replaced by a sized package device on the same nets, at its place. */
function realizePart(d: Draft, op: Extract<PatchOp, { op: "realize" }>) {
  const old = findPart(d.cell, op.name);
  const pdk = d.env.pdk;
  // A package resistor or capacitor is sized again: to a new value, another device, or split into
  // segments in series (sizing.maxL), keeping its nets.
  const oldDev = old.kind === "device" ? pdk.devices.find((x) => x.id === old.device) : undefined;
  const pkg = oldDev && (oldDev.kind === "resistor" || oldDev.kind === "capacitor") ? oldDev : undefined;
  if (old.kind !== "res" && old.kind !== "cap" && !pkg) throw new PatchError(`${old.name} is ${old.kind === "device" ? `a ${oldDev?.kind ?? "package device"}` : `a ${old.kind}`}: realize sizes a resistor or capacitor (ideal or from the package).`);
  const kind = pkg ? (pkg.kind as "resistor" | "capacitor") : old.kind === "res" ? "resistor" : "capacitor";
  const given = op.value !== undefined ? parseQuantity(op.value) : null;
  if (op.value !== undefined && given === null) throw new PatchError(`"${String(op.value)}" is not a value: write it as a number with an SI suffix, for example "2k" or "1.5p".`);
  const present = pkg ? passiveValue(pdk, pkg.id, old.params ?? {}) : old.value;
  if (pkg && given === null && present === null) throw new PatchError(`${old.name}: ${pkg.label} has no measured ${kind === "resistor" ? "sheet resistance" : "capacitance"} to size from. Give value, or set w and l with set_params.`);
  if (pkg && given === null && op.device === undefined && !op.sizing) throw new PatchError(`${old.name} is already a ${pkg.label}: give value, device or sizing (for example sizing {maxL: 50} to split it into segments in series).`);
  const value = given ?? present;
  if (value === undefined || value === null) throw new PatchError(`${old.name} has no value${old.valueExpr ? ` (it is the expression "${old.valueExpr}")` : ""}: give value, for example ${kind === "resistor" ? '"2k"' : '"1.5p"'}.`);
  if (old.valueExpr && given === null) d.warnings.push(`${old.name}: its value is the expression "${old.valueExpr}"; the device is sized to its present value ${passiveText(kind, value)} and will not follow the expression.`);
  if (pkg && old.paramExprs && Object.keys(old.paramExprs).length && given === null) d.warnings.push(`${old.name}: its ${Object.keys(old.paramExprs).join(", ")} ${Object.keys(old.paramExprs).length > 1 ? "were expressions" : "was an expression"}; the new size is fixed at the present value ${passiveText(kind, value)}.`);
  const dev = op.device === undefined && pkg ? pkg : passiveDeviceFor(d, op.device, kind, value);
  if (dev.kind !== kind) throw new PatchError(`${dev.label} is a ${dev.kind}, and ${old.name} is a ${kind}. Name a ${kind} (get_pdk_devices kind ${kind}).`);
  // The same device keeps its width (and multiplier) unless sizing names another.
  const keep = pkg && dev.id === pkg.id ? { ...(old.params?.w !== undefined ? { w: old.params.w } : {}), ...(old.params?.m !== undefined && kind === "resistor" ? { m: old.params.m } : {}) } : {};
  const heldKeys = Object.keys(keep).filter((k) => (op.sizing as Record<string, unknown> | undefined)?.[k] === undefined);
  const sizing = sizeOrRefuse(pdk, dev, value, { ...keep, ...(op.sizing ?? {}) }, old.name, op.value, heldKeys.length ? ` (${heldKeys.join(" and ")} kept from ${old.name}: give sizing {${heldKeys.map((k) => `${k}: …`).join(", ")}} to change ${heldKeys.length > 1 ? "them" : "it"}.)` : "");
  // The nets of the old part's two pins: named ones keep their names, unnamed ones get one.
  const env = envWith(d);
  const conn = connectivity(d.cell, env);
  const oldPins = partPins(old, env);
  const netOf: Record<string, string> = {};
  for (const pin of oldPins) {
    const net = conn.byPin.get(`${old.id}.${pin.name}`);
    netOf[pin.name] = !net ? freshNet(d, `${old.name}_${pin.name}`) : net.isGround ? "0" : net.supply ? supplyNetName(net.supply, pdk) : net.named ? net.name : freshNet(d, `${old.name}_${pin.name}`);
  }
  // Only the part goes: every wire stays (removing its stubs could cut a wire that tees off them).
  d.cell = { ...d.cell, parts: d.cell.parts.filter((p) => p.id !== old.id) };
  // Name what is left at each old pin (a wire, another part's pin), so it stays on its net.
  for (const pin of oldPins) {
    const env2 = envWith(d);
    const wireHere = d.cell.wires.some((w) => (w.x1 === pin.x && w.y1 === pin.y) || (w.x2 === pin.x && w.y2 === pin.y));
    const partHere = d.cell.parts.some((p) => partPins(p, env2).some((q) => q.x === pin.x && q.y === pin.y));
    if (!wireHere && !partHere) continue;
    const dir: [number, number] = [Math.sign(pin.x - old.x), Math.sign(pin.y - old.y)];
    const r = addPart(d.cell, netTag(d.cell, env2, netOf[pin.name], { x: pin.x, y: pin.y }, dir));
    d.cell = r.cell;
    d.touchedParts.add(r.part.id);
  }
  // The new device's pins: plus and minus on the old p and n, the rest as given.
  const plus = dev.pins.find((p) => p.role === "plus")!.name;
  const minus = dev.pins.find((p) => p.role === "minus")!.name;
  const oldRole = (role: string) => pkg?.pins.find((p) => p.role === role)?.name;
  const pinNets: Record<string, string> = { [plus]: netOf[oldRole("plus") ?? "p"] ?? Object.values(netOf)[0], [minus]: netOf[oldRole("minus") ?? "n"] ?? Object.values(netOf)[1] };
  // A package device's other pins (a substrate) keep their nets on a device with the same role.
  for (const pin of pkg?.pins ?? []) {
    if (pin.role === "plus" || pin.role === "minus" || netOf[pin.name] === undefined) continue;
    const to = dev.pins.find((p) => p.role === pin.role)?.name;
    if (to) pinNets[to] = netOf[pin.name];
  }
  if (op.connections) {
    const probe = { kind: "device", device: dev.id, id: "probe", name: old.name, x: 0, y: 0, rot: 0, flip: false } as Part;
    for (const [token, net] of Object.entries(op.connections)) pinNets[resolvePinName(probe, token, envWith(d))] = String(net);
  }
  const names = placeSized(d, dev, sizing, old.name, pinNets, { x: old.x, y: old.y, rot: old.rot, flip: old.flip });
  // One tag per net and point (the old pin's tag and the new pin's can land together).
  const seen = new Set<string>();
  d.cell = {
    ...d.cell,
    parts: d.cell.parts.filter((p) => {
      if (p.kind !== "label" && p.kind !== "gnd" && p.kind !== "vdd") return true;
      const key = `${p.kind}|${p.name}|${p.supply ?? ""}|${p.x},${p.y}`;
      return seen.has(key) ? false : (seen.add(key), true);
    }),
  };
  for (const n of Object.values(pinNets)) d.touchedNets.add(n === "0" ? "0" : cleanNetName(n));
  d.applied.push(`realized ${old.name} (${pkg ? pkg.id : "ideal"} ${passiveText(kind, value)}) as ${names.join(", ")} (${dev.id}) ${sizeText(sizing)}`);
}

/** What each operation cannot do without, and in what shape: checked before it runs, so a missing field is named instead of failing inside. */
const OP_NEEDS: Record<string, [field: string, shape: "text" | "list" | "map", what: string][]> = {
  add_part: [["kind", "text", "the part's kind"]],
  add_device: [["device", "text", "the package device's id (get_pdk_devices lists them), or \"resistor\" or \"capacitor\" with a value such as \"2k\""]],
  realize: [["name", "text", "the ideal resistor's or capacitor's name"]],
  remove_part: [["name", "text", "the part's name"]],
  set_params: [["name", "text", "the part's name"]],
  set_vars: [["vars", "map", "the variables as {name: value}"]],
  connect: [["net", "text", "the net"], ["pins", "list", "the pins, as [\"M1.g\", ...]"]],
  rename_net: [["from", "text", "the net to rename"], ["to", "text", "its new name"]],
  insert_template: [["templateId", "text", "the template's id"]],
  set_view: [["kind", "text", "spice, extracted or behavioral"]],
  remove_view: [["id", "text", "the view's id"]],
};

function checkOpFields(op: PatchOp) {
  const o = op as unknown as Record<string, unknown>;
  for (const [field, shape, what] of OP_NEEDS[op.op] ?? []) {
    const v = o[field];
    const ok = shape === "text" ? typeof v === "string" && v.trim() !== "" : shape === "list" ? Array.isArray(v) && v.length > 0 : !!v && typeof v === "object" && !Array.isArray(v);
    if (!ok) throw new PatchError(`${op.op} needs ${field}: ${what}.`);
  }
}

function applyOp(d: Draft, op: PatchOp) {
  checkOpFields(op);
  switch (op.op) {
    case "add_device": {
      // A resistor or capacitor asked for by value ("2k", "1.5p"): sized to it, and the size reported.
      const valueRaw = op.value ?? (op.params as Record<string, unknown> | undefined)?.value;
      if (valueRaw !== undefined && valueRaw !== null && valueRaw !== "") {
        const value = parseQuantity(valueRaw);
        if (value === null) throw new PatchError(`"${String(valueRaw)}" is not a value: write it as a number with an SI suffix, for example "2k" or "1.5p".`);
        const dev = passiveDeviceFor(d, op.device, undefined, value);
        if (dev.kind !== "resistor" && dev.kind !== "capacitor") throw new PatchError(`${dev.label} is a ${dev.kind}: only resistors and capacitors take a value. Give its parameters instead.`);
        const params = Object.fromEntries(Object.entries(op.params ?? {}).filter(([k]) => k !== "value"));
        if (params.l !== undefined) throw new PatchError(`${op.name ?? dev.label}: give value or l, not both (the length is what sizing solves for; set w, m or sizing.maxL instead).`);
        const num = (k: string) => (params[k] === undefined ? undefined : (parseQuantity(params[k]) ?? undefined));
        const sizing: PassiveSizeOptions = { ...(num("w") !== undefined ? { w: num("w") } : {}), ...(num("m") !== undefined ? { m: num("m") } : {}), ...(op.sizing ?? {}) };
        for (const k of Object.keys(params)) if (k !== "w" && k !== "m") d.warnings.push(`${op.name ?? dev.label}: ignored "${k}" (sized to the value; only w and m are taken as constraints).`);
        const s = sizeOrRefuse(d.env.pdk, dev, value, sizing, op.name ?? dev.label, valueRaw);
        const probe = { kind: "device", device: dev.id, id: "probe", name: op.name ?? "X", x: 0, y: 0, rot: 0, flip: false } as Part;
        const pinNets: Record<string, string> = {};
        for (const [token, net] of Object.entries(op.connections ?? {})) {
          const pin = resolvePinName(probe, token, envWith(d));
          if (pinNets[pin] !== undefined) throw new PatchError(`${op.name ?? dev.label}.${pin} is connected twice in one operation.`);
          pinNets[pin] = String(net);
        }
        if (typeof op.x === "number" && typeof op.y === "number") d.warnings.push(`${op.name ?? dev.label}: x and y are ignored when sizing to a value; it is placed on a free spot.`);
        const names = placeSized(d, dev, s, op.name, pinNets);
        d.applied.push(`added ${names.join(", ")} (${dev.id}) ${sizeText(s)} ${Object.entries(op.connections ?? {}).map(([k, v]) => `${k}=${v}`).join(" ")}`.trim());
        return;
      }
      const dev = resolveDevice(d.env.pdk, op.device);
      const nums: Record<string, number> = {};
      const exprs: Record<string, string> = {};
      for (const [given, v] of Object.entries(op.params ?? {})) {
        const k = fingerAlias(dev, given, op.name ?? dev.label, d.warnings);
        if (!dev.params[k]) {
          const near = Object.keys(dev.params).find((q) => q.toLowerCase() === k.toLowerCase());
          throw new PatchError(`${op.name ?? dev.label}: ${dev.label} has no parameter "${k}"${near ? ` (did you mean ${near}?)` : ""}; it has ${Object.keys(dev.params).join(", ")}. Nothing was changed.`);
        }
        const n = typeof v === "number" ? v : /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(String(v)) ? Number(v) : null;
        if (n !== null) {
          if (dev.params[k]) refuseUnoffered(d.env.pdk, dev.id, op.name ?? dev.label, k, n);
          nums[k] = n;
        } else exprs[k] = String(v).trim();
      }
      for (const [k, def] of Object.entries(dev.params)) if (nums[k] === undefined && exprs[k] === undefined) nums[k] = def.default;
      const letters = dev.kind === "nmos" || dev.kind === "pmos" ? "M" : dev.kind === "resistor" ? "R" : dev.kind === "capacitor" ? "C" : dev.kind === "inductor" ? "L" : dev.kind === "diode" ? "D" : "Q";
      const part = placeNew(d, { kind: "device", device: dev.id, params: nums, ...(Object.keys(exprs).length ? { paramExprs: exprs } : {}), rot: 0, flip: false, x: 0, y: 0, name: op.name ?? `${letters}?` }, op.x, op.y);
      connectAll(d, part.id, op.connections);
      if (isMos(dev)) {
        const bulk = dev.pins.find((p) => p.role === "bulk");
        const given = Object.keys(op.connections ?? {}).some((k) => resolvePinName(d.cell.parts.find((p) => p.id === part.id)!, k, envWith(d)) === bulk?.name);
        if (bulk && !given) {
          // An unconnected body is never what was meant: tie it to the usual rail.
          const rail = dev.kind === "pmos" ? supplyNetName(dev.supply, d.env.pdk) : "0";
          attachPin(d, part.id, bulk.name, rail);
          d.warnings.push(`${part.name}: body tied to ${rail === "0" ? "ground" : rail} (give connections.b to choose).`);
        }
      }
      d.applied.push(`added ${part.name} (${dev.id}) ${Object.entries(op.connections ?? {}).map(([k, v]) => `${k}=${v}`).join(" ")}`.trim());
      return;
    }
    case "add_part": {
      const proto = partProto(d, op);
      const part = placeNew(d, proto, op.x, op.y);
      connectAll(d, part.id, op.connections);
      d.applied.push(`added ${part.name || part.kind} (${part.kind})${op.connections ? ` ${Object.entries(op.connections).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`);
      if (part.kind === "pin" || part.kind === "label") d.touchedNets.add(part.name);
      return;
    }
    case "realize":
      if (!op.name) throw new PatchError("realize needs name: the ideal res or cap part to replace.");
      realizePart(d, op);
      return;
    case "remove_part":
      removePart(d, op.name);
      d.applied.push(`removed ${op.name}`);
      return;
    case "set_params": {
      // A value or device given beside params (as add_device takes them) is that parameter.
      const { value, device } = op as { value?: unknown; device?: unknown };
      const params = { ...((op.params ?? {}) as Record<string, unknown>), ...(value !== undefined ? { value } : {}), ...(device !== undefined ? { device } : {}) };
      if (!op.name) throw new PatchError("set_params needs name: the part to change.");
      if (!Object.keys(params).length) throw new PatchError(`set_params on ${op.name} has nothing to set. Give params, for example {"w": 2}.`);
      const resized = setParams(d, op.name, params);
      d.applied.push(resized ?? `set ${op.name}: ${Object.entries(params).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ")}`);
      return;
    }
    case "set_vars": {
      const vars = Object.fromEntries(Object.entries(op.vars).map(([k, v]) => [k.trim(), String(v)]));
      if (op.scope === "project") d.projectParams = { ...(d.projectParams ?? d.env.project.params ?? {}), ...vars };
      else d.cell = { ...d.cell, params: { ...(d.cell.params ?? {}), ...vars } };
      for (const [k, v] of Object.entries(vars)) if (v === "" || v === "null") {
        if (op.scope === "project" && d.projectParams) delete d.projectParams[k];
        else if (d.cell.params) delete d.cell.params[k];
      }
      d.applied.push(`set ${op.scope ?? "cell"} variables: ${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(", ")}`);
      return;
    }
    case "connect":
      if (!op.pins?.length) throw new PatchError("connect needs at least one pin.");
      connectOp(d, op.net, op.pins);
      d.applied.push(`connected ${op.pins.join(", ")} to ${op.net}`);
      return;
    case "rename_net":
      renameNet(d, op.from, op.to);
      d.applied.push(`renamed net ${op.from} -> ${op.to}`);
      return;
    case "insert_template": {
      if (!STARTER_TEMPLATES.some((t) => t.id === op.templateId)) throw new PatchError(`No template "${op.templateId}". Templates: ${STARTER_TEMPLATES.map((t) => t.id).join(", ")}.`);
      if (op.mode === "replace") {
        const t = createTemplateCell(op.templateId, d.env.pdk, d.cell.name);
        const wasEmpty = !d.cell.parts.length && !d.cell.wires.length;
        d.cell = { ...t, id: d.cell.id, name: d.cell.name };
        for (const p of d.cell.parts) d.touchedParts.add(p.id);
        d.applied.push(wasEmpty ? `created cell ${d.cell.name} from template ${op.templateId}` : `replaced ${d.cell.name} with template ${op.templateId}`);
      } else {
        const project = { ...d.env.project, cells: [...d.env.project.cells, ...d.createdCells] };
        const name = freeCellName(project, op.cellName ?? op.templateId);
        const t = createTemplateCell(op.templateId, d.env.pdk, name);
        d.createdCells.push(t);
        d.applied.push(`created cell ${name} from template ${op.templateId}`);
      }
      return;
    }
    case "set_view":
      setView(d, op);
      return;
    case "remove_view":
      removeView(d, op.id);
      return;
    default:
      throw new PatchError(`Unknown operation "${(op as { op?: string }).op}". Use add_device, add_part, realize, remove_part, set_params, set_vars, connect, rename_net, insert_template, set_view or remove_view.`);
  }
}

/** pin -> net of every part, to verify the beautifier did not change connectivity. */
function netSignature(cell: Cell, env: Env): string {
  const conn = connectivity(cell, env);
  const rows: string[] = [];
  for (const p of cell.parts) for (const pin of localPins(p, env)) rows.push(`${p.id}.${pin.name}=${conn.byPin.get(`${p.id}.${pin.name}`)?.name ?? "?"}`);
  return rows.sort().join("\n");
}

const wireKey = (w: Wire) => `${w.x1},${w.y1},${w.x2},${w.y2}`;
const partKey = (p: Part) => `${p.x},${p.y},${p.rot},${p.flip}`;

/**
 * Beautifies only what a patch drew. Wires and parts the patch did not add, move or connect
 * to stay byte-for-byte as they were and keep their order, so a one-value edit is a one-value
 * diff in a git-tracked project (and in a live session). Nets the patch touched are tidied:
 * their wires are snapped and merged, and labels the patch placed are aligned. A patch that
 * changed no geometry at all (set_params, set_vars) is returned unchanged.
 */
export function beautifyChanged(before: Cell, next: Cell, touchedParts: Set<string>, env: Env, opts: { all?: boolean } = {}): Cell {
  if (opts.all) {
    const pretty = beautifySchematic(next, { env });
    return netSignature(pretty, env) === netSignature(next, env) ? pretty : next;
  }
  const oldWires = new Map(before.wires.map((w) => [w.id, wireKey(w)]));
  const oldParts = new Map(before.parts.map((p) => [p.id, partKey(p)]));
  const newWires = next.wires.filter((w) => oldWires.get(w.id) !== wireKey(w));
  const movedParts = next.parts.filter((p) => oldParts.get(p.id) !== partKey(p));
  const removedWires = before.wires.some((w) => !next.wires.some((x) => x.id === w.id));
  if (!newWires.length && !movedParts.length && !removedWires) return next;

  // The nets the patch drew on: those of new or changed wires, and of every pin of a part it
  // added, moved or connected.
  const conn = connectivity(next, env);
  const nets = new Set<unknown>();
  for (const w of newWires) nets.add(conn.byWire.get(w.id));
  const changedParts = new Set([...movedParts.map((p) => p.id), ...[...touchedParts].filter((id) => !oldParts.has(id) || movedParts.some((p) => p.id === id))]);
  for (const p of next.parts) if (changedParts.has(p.id)) for (const pin of localPins(p, env)) nets.add(conn.byPin.get(`${p.id}.${pin.name}`));
  nets.delete(undefined);
  const affected = (w: Wire) => nets.has(conn.byWire.get(w.id));

  // Tidy a sheet holding only the affected wires, then put the untouched ones back as they were.
  const sub: Cell = { ...next, wires: next.wires.filter(affected) };
  const pretty = beautifySchematic(sub, { env });
  const prettyParts = new Map(pretty.parts.map((p) => [p.id, p]));
  const prettyWires = new Map(pretty.wires.map((w) => [w.id, w]));
  const wires: Wire[] = [];
  for (const w of next.wires) {
    if (!affected(w)) wires.push(w);
    else if (prettyWires.has(w.id)) {
      // Keep a wire the beautifier left in place as it was written (direction included).
      const p = prettyWires.get(w.id)!;
      const same = (p.x1 === w.x1 && p.y1 === w.y1 && p.x2 === w.x2 && p.y2 === w.y2) || (p.x1 === w.x2 && p.y1 === w.y2 && p.x2 === w.x1 && p.y2 === w.y1);
      wires.push(same ? w : p);
      prettyWires.delete(w.id);
    }
  }
  wires.push(...prettyWires.values());
  const parts = next.parts.map((p) => (changedParts.has(p.id) ? (prettyParts.get(p.id) ?? p) : p));
  const out: Cell = { ...next, parts, wires };
  return netSignature(out, env) === netSignature(next, env) ? out : next;
}

/**
 * A net shown by an automatic name (n3) is renumbered by any edit, and agents pick names like n1
 * for nets of their own, so a patch that wires to an automatic name is refused with how to name
 * the net first (rename_net labels it in place).
 */
function refuseAutomaticNames(d: Draft, op: PatchOp) {
  const o = op as { op?: string; connections?: Record<string, unknown>; net?: unknown };
  const names = [...Object.values(o.connections ?? {}), ...(o.op === "connect" ? [o.net] : [])].filter((n): n is string => typeof n === "string" && !!cleanNetName(n)).map(cleanNetName);
  // Automatic names are n1, n2, ... (core/model/connectivity.ts).
  if (!names.some((n) => /^n\d+$/.test(n))) return;
  const conn = connectivity(d.cell, envWith(d));
  for (const name of names) {
    const net = conn.byName.get(name);
    if (net?.named || isGroundNet(d.cell, name) || supplyKeyOf(d.env.pdk, name)) continue;
    // Where the agent saw it: the net of that name before the patch, wherever the patch has
    // renumbered it, if it had one.
    const was = d.startAuto.get(name);
    if (was) {
      const now = startNet(conn, was);
      if (!now) throw new PatchError(`${name} (the net on ${was.on || "a wire"} before this patch) is no longer in the schematic.`);
      if (now.named) throw new PatchError(`${name} (the net on ${was.on || "a wire"} before this patch) is named ${now.name} now. Use that name.`);
    } else if (!net) continue;
    const on = was?.on ?? net!.pins.slice(0, 3).map((p) => `${p.part.name}.${p.pin}`).join(", ");
    throw new PatchError(`${name} is the automatic name of the net on ${on || "a wire"}; it changes with any edit. To wire to that net, name it first: {op: "rename_net", from: "${name}", to: "<name>"}. For a new net, use another name.`);
  }
}

/**
 * Applies semantic operations to a cell. Ops run in order on a draft; the draft is
 * beautified (only when that keeps every pin on its net) and checked. With `atomic`
 * (default) a patch that adds check errors — or whose operations fail — leaves the cell as it was.
 */
export function patchSchematic(cell: Cell, ops: PatchOp[], env: Env, options: PatchOptions = {}): PatchResult {
  const atomic = options.atomic ?? true;
  const allowErrors = options.allowErrors ?? false;
  const before = checksOf(cell, env);
  const beforeKeys = new Set(before.filter((i) => i.severity === "error").map((i) => issueKey(i, cell)));
  const d: Draft = { cell: structuredClone(cell), env, applied: [], warnings: [], touchedParts: new Set(), touchedNets: new Set(), createdCells: [], sized: [], startParts: new Set(cell.parts.map((p) => p.id)), startAuto: automaticNets(cell, env) };
  d.cell.sim ??= defaultSim();
  const errors: string[] = [];
  for (const [i, op] of (ops ?? []).entries()) {
    try {
      refuseAutomaticNames(d, op);
      applyOp(d, op);
    } catch (e) {
      errors.push(`op ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ${(e as Error).message}`);
      if (atomic) break;
    }
  }
  const rollback = (why: string[], issues: Issue[], newIssues: CompactIssue[]): PatchResult => ({
    ok: false,
    cell,
    applied: [],
    errors: why,
    warnings: d.warnings,
    newIssues,
    issues: issues.map((i) => compactIssue(i, cell)),
    touched: { parts: [], nets: [] },
  });
  if (errors.length && atomic) return rollback(errors, before, []);

  let next = d.cell;
  const env2 = envWith(d);
  if (options.beautify ?? true) {
    try {
      next = beautifyChanged(cell, next, d.touchedParts, env2, { all: options.beautify === "all" });
    } catch (e) {
      d.warnings.push(`Beautify skipped (${(e as Error).message}); schematic connections were preserved.`);
    }
  }
  const envNext: Env = { ...env2, project: { ...env2.project, cells: [...env2.project.cells.map((c) => (c.id === next.id ? next : c)), ...d.createdCells] } };
  const after = checksOf(next, envNext);
  const fresh = after.filter((i) => i.severity === "error" && !beforeKeys.has(issueKey(i, next)));
  const newIssues = fresh.map((i) => compactIssue(i, next));
  if (fresh.length && !allowErrors && atomic) {
    return rollback([`The patch adds ${fresh.length} design-check error${fresh.length === 1 ? "" : "s"}: ${fresh.map((i) => i.title).join("; ")}. Nothing was changed (pass allowErrors to keep it).`], before, newIssues);
  }
  d.warnings.push(...orphanedSpecNets(cell, next, env, envNext));
  // Ids of parts that beautify kept (it never changes part ids).
  return {
    ok: errors.length === 0,
    cell: next,
    applied: d.applied,
    errors,
    warnings: d.warnings,
    newIssues,
    issues: after.map((i) => compactIssue(i, next)),
    touched: { parts: [...d.touchedParts].filter((id) => next.parts.some((p) => p.id === id)), nets: [...d.touchedNets] },
    ...(d.projectParams ? { projectParams: d.projectParams } : {}),
    ...(d.createdCells.length ? { createdCells: d.createdCells } : {}),
    ...(d.sized.length ? { sized: d.sized } : {}),
  };
}

/** Nets a spec reads: "cm", "v(cm)", or each v(…) of an expression ("=v(outp)-v(outn)"). */
function specNets(signal: string | undefined): string[] {
  if (!signal) return [];
  const t = signal.trim();
  if (t.startsWith("=")) return [...t.matchAll(/\bv\(\s*([^),\s]+)\s*(?:,\s*([^)\s]+)\s*)?\)/gi)].flatMap((m) => [m[1], m[2]]).filter((n): n is string => !!n);
  const m = /^v\(\s*([^)\s]+)\s*\)$/i.exec(t);
  return [m ? m[1] : t];
}

/** A warning per spec that measures a net the patch took away, so the spec is not left reading nothing. */
function orphanedSpecNets(before: Cell, after: Cell, envBefore: Env, envAfter: Env): string[] {
  const specs = after.specs?.measurements ?? [];
  if (!specs.length) return [];
  let was: Set<string>;
  let now: Set<string>;
  try {
    was = new Set(connectivity(before, envBefore).nets.map((n) => n.name.toLowerCase()));
    now = new Set(connectivity(after, envAfter).nets.map((n) => n.name.toLowerCase()));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const m of specs) {
    const gone = [...new Set([m.signal, m.reference].flatMap(specNets).map((n) => n.toLowerCase()))].filter((n) => was.has(n) && !now.has(n));
    if (gone.length) out.push(`Spec ${m.name} measures ${gone.map((n) => `net ${n}`).join(" and ")}, which this patch removed: point it at another net with set_specs, or remove the spec.`);
  }
  return out;
}

/**
 * Patches one cell of a project and returns the updated project (with created cells and
 * project variables applied). `createIfMissing` makes an empty cell of that name first.
 */
/**
 * A finger count under another package's name (`nf` on IHP's `ng` device, or the other way round)
 * is that device's finger count: the same thing, so it is taken, with a warning naming the key.
 */
function fingerAlias(dev: PdkDevice, k: string, who: string, warnings: string[]): string {
  if (dev.params[k] || !FINGER_KEYS.includes(k)) return k;
  const fk = fingerKey(dev);
  if (!fk) return k;
  warnings.push(`${who}: ${dev.label ?? dev.id} counts fingers as ${fk}; ${k} was read as ${fk}.`);
  return fk;
}
export function patchProject(project: Project, cellName: string | undefined, ops: PatchOp[], pdk: Pdk, options: PatchOptions & { createIfMissing?: boolean } = {}): PatchResult & { project: Project } {
  let proj = project;
  let cell = findCell(proj, cellName);
  if (!cell) {
    if (!(options.createIfMissing ?? true) || !cellName) throw new Error(`No cell called "${cellName}". Cells: ${proj.cells.map((c) => c.name).join(", ") || "(none)"}.`);
    cell = { id: uid("c"), name: cellName, parts: [], wires: [], sim: defaultSim() };
    proj = { ...proj, cells: [...proj.cells, cell] };
    // A template asked into a cell that does not exist yet is that cell, not an empty one beside
    // a copy under another name.
    const first = ops?.[0];
    if (first?.op === "insert_template" && first.mode !== "replace" && (!first.cellName || first.cellName.toLowerCase() === cellName.toLowerCase())) {
      ops = [{ ...first, mode: "replace" }, ...ops.slice(1)];
    }
  }
  const res = patchSchematic(cell, ops, { pdk, project: proj }, options);
  if (!res.ok && res.cell === cell && res.applied.length === 0) return { ...res, project };
  const cells = proj.cells.map((c) => (c.id === cell!.id ? res.cell : c));
  // The number beside each design-variable expression follows it (model/expr-literals.ts).
  return { ...res, project: withEvaluatedLiterals({ ...proj, ...(res.projectParams ? { params: res.projectParams } : {}), cells: [...cells, ...(res.createdCells ?? [])] }) };
}

