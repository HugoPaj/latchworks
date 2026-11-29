// AI-native editing core: semantic schematic patches, a token-efficient circuit digest with
// analog motif detection, and an in-memory experiment sandbox.
//
// An agent edits a schematic by naming devices, pins and nets — never pixel coordinates.
// Every patch is placed on a free spot of the sheet, wired with short stubs and net labels,
// beautified, and checked; by default a patch that introduces new design-check errors is
// rolled back and the original cell is returned untouched.

import { isMos, type Pdk, type PdkDevice } from "./pdk.ts";
import type { AnalogLintReport } from "./analog-lint.ts";
import type { OpValues } from "./oppoint.ts";
import { runChecks, type Issue } from "../app/src/model/checks.ts";
import { connectivity, type Connectivity } from "../app/src/model/connectivity.ts";
import { diffCells, type CellDiff } from "../app/src/model/diff.ts";
import { addPart, addWires } from "../app/src/model/edit.ts";
import { enabledAnalyses } from "../app/src/model/analyses.ts";
import { STARTER_TEMPLATES, createTemplateCell, freeCellName } from "../app/src/model/templates.ts";
import { cellPorts, localPins, partBox, partPins, supplyNetName, type Box, type Env } from "../app/src/model/symbols.ts";
import { beautifySchematic } from "../app/src/model/xschem.ts";
import { cleanNetName, defaultSim, uid, type Cell, type Part, type PartKind, type Project, type Volt, type Wave, type Wire } from "../app/src/model/types.ts";

export type { Issue };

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
  | { op: "add_device"; name?: string; device: string; params?: Record<string, number | string>; connections: PinNetMap; x?: number; y?: number }
  | {
      op: "add_part";
      kind: "res" | "cap" | "ind" | "vsource" | "isource" | "vdd" | "gnd" | "pin" | "label" | "iprobe" | "port" | "opamp" | "verilog" | "block";
      name?: string;
      props?: Record<string, unknown>;
      connections?: PinNetMap;
      x?: number;
      y?: number;
    }
  | { op: "remove_part"; name: string }
  | { op: "set_params"; name: string; params: Record<string, number | string | Record<string, unknown>> }
  | { op: "set_vars"; vars: Record<string, string | number>; scope?: "cell" | "project" }
  | { op: "connect"; net: string; pins: string[] }
  | { op: "rename_net"; from: string; to: string }
  | { op: "insert_template"; templateId: string; cellName?: string; mode?: "new_cell" | "replace" };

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

const stubDir = (part: Part, pin: { x: number; y: number }): [number, number] => {
  const dx = pin.x - part.x;
  const dy = pin.y - part.y;
  if (dx === 0 && dy === 0) return [0, 0];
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
}

const envWith = (d: Draft): Env => ({ ...d.env, project: { ...d.env.project, ...(d.projectParams ? { params: d.projectParams } : {}), cells: d.env.project.cells.map((c) => (c.id === d.cell.id ? d.cell : c)) } });

/** Wires a free pin of `part` to `net` with a short stub ending in a label, ground or supply symbol. */
function attachPin(d: Draft, partId: string, pinName: string, net: string) {
  const env = envWith(d);
  const part = d.cell.parts.find((p) => p.id === partId)!;
  const pin = partPins(part, env).find((p) => p.name === pinName);
  if (!pin) throw new PatchError(`${part.name} has no pin "${pinName}".`);
  const cleaned = isGroundNet(d.cell, net) ? "0" : cleanNetName(net);
  if (!cleaned) throw new PatchError(`"${net}" is not a usable net name.`);
  d.touchedNets.add(cleaned === "0" ? "0" : cleaned);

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
    retag(onPin[0], pin, stubDir(part, pin));
    return;
  }
  // Something else is already wired to the pin: name its net right at the pin.
  const others = d.cell.parts.filter((p) => p.id !== part.id && partPins(p, env).some((q) => q.x === pin.x && q.y === pin.y));
  if (stubs.length || others.length) {
    const r = addPart(d.cell, { kind: "label", name: cleaned === "0" ? "gnd" : cleaned, x: pin.x, y: pin.y, rot: 0, flip: false });
    if (cleaned === "0") {
      d.cell = addPart(d.cell, { kind: "gnd", x: pin.x, y: pin.y, rot: GND_ROT(stubDir(part, pin)), flip: false }).cell;
    } else d.cell = r.cell;
    return;
  }
  const dir = stubDir(part, pin);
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
}

const voltOf = (v: unknown, pdk: Pdk): Volt => {
  if (typeof v === "string" && /^(vdd|supply|default)$/i.test(v.trim())) return { supply: pdk.defaultSupply };
  if (typeof v === "string" && pdk.supplies[v.trim()]) return { supply: v.trim() };
  if (v && typeof v === "object" && "supply" in (v as Record<string, unknown>)) return { supply: String((v as { supply: unknown }).supply) };
  const n = parseQuantity(v);
  if (n === null) throw new PatchError(`"${String(v)}" is not a voltage or current.`);
  return n;
};

/** Source stimulus fields (dc / ac / pulse / sine / pwl / wave) as Part fields. */
function sourceFields(props: Record<string, unknown>, pdk: Pdk, prev?: Part): Partial<Part> {
  const out: Partial<Part> = {};
  const num = (v: unknown, fallback: number) => parseQuantity(v) ?? fallback;
  if (props.wave && typeof props.wave === "object") out.wave = props.wave as Wave;
  if (props.dc !== undefined) out.wave = { type: "dc", v: voltOf(props.dc, pdk) };
  if (props.pulse && typeof props.pulse === "object") {
    const p = props.pulse as Record<string, unknown>;
    const was = prev?.wave?.type === "pulse" ? prev.wave : undefined;
    const period = num(p.period, was?.period ?? 10e-9);
    out.wave = {
      type: "pulse",
      v1: p.v1 !== undefined ? voltOf(p.v1, pdk) : (was?.v1 ?? 0),
      v2: p.v2 !== undefined ? voltOf(p.v2, pdk) : (was?.v2 ?? { supply: pdk.defaultSupply }),
      delay: num(p.delay, was?.delay ?? 0),
      rise: num(p.rise, was?.rise ?? 100e-12),
      fall: num(p.fall, was?.fall ?? 100e-12),
      width: num(p.width, was?.width ?? period / 2),
      period,
    };
  }
  if (props.sine && typeof props.sine === "object") {
    const s = props.sine as Record<string, unknown>;
    out.wave = { type: "sine", offset: s.offset !== undefined ? voltOf(s.offset, pdk) : 0, amplitude: num(s.amplitude, 0.1), freq: num(s.freq, 1e6), delay: num(s.delay, 0), damping: num(s.damping, 0), phase: num(s.phase, 0) };
  }
  if (Array.isArray(props.pwl)) out.wave = { type: "pwl", points: (props.pwl as unknown[]).map((pt) => (Array.isArray(pt) ? [num(pt[0], 0), num(pt[1], 0)] : [0, 0])) as [number, number][] };
  if (props.ac !== undefined) {
    if (props.ac === null || props.ac === false || props.ac === 0) out.ac = undefined;
    else if (typeof props.ac === "object") out.ac = { mag: num((props.ac as Record<string, unknown>).mag, 1), phase: num((props.ac as Record<string, unknown>).phase, 0) };
    else out.ac = { mag: num(props.ac, 1), phase: 0 };
  }
  return out;
}

const NUMERIC_FIELDS = ["gain", "gbw", "vt", "vh", "ron", "roff", "portNum", "z0", "td", "ratio"] as const;

function partProto(d: Draft, op: Extract<PatchOp, { op: "add_part" }>): Omit<Part, "id" | "name"> & { name?: string } {
  const props = { ...(op.props ?? {}) };
  const pdk = d.env.pdk;
  const base = { kind: op.kind as PartKind, x: 0, y: 0, rot: 0 as const, flip: false };
  const proto: Omit<Part, "id" | "name"> & { name?: string } = { ...base };
  if (op.name) proto.name = op.kind === "pin" || op.kind === "label" ? cleanNetName(op.name) : op.name;
  switch (op.kind) {
    case "res":
    case "cap":
    case "ind": {
      const v = props.value;
      const n = parseQuantity(v);
      if (n !== null) proto.value = n;
      else if (typeof v === "string" && v.trim()) proto.valueExpr = v.trim();
      break;
    }
    case "vsource":
    case "isource":
    case "port":
      Object.assign(proto, { wave: { type: "dc", v: 0 } as Wave }, sourceFields(props, pdk));
      if (op.kind === "port") {
        proto.portNum = parseQuantity(props.portNum ?? props.port) ?? d.cell.parts.filter((p) => p.kind === "port").length + 1;
        proto.z0 = parseQuantity(props.z0) ?? 50;
      }
      break;
    case "vdd":
      proto.supply = typeof props.supply === "string" && pdk.supplies[props.supply] ? props.supply : pdk.defaultSupply;
      break;
    case "pin":
      proto.dir = (["in", "out", "inout", "power", "ground"] as const).find((x) => x === props.dir) ?? "in";
      if (!proto.name && typeof props.name === "string") proto.name = cleanNetName(props.name);
      break;
    case "label":
      if (!proto.name && typeof props.name === "string") proto.name = cleanNetName(props.name);
      break;
    case "opamp":
      proto.gain = parseQuantity(props.gain) ?? 1e5;
      proto.gbw = parseQuantity(props.gbw) ?? 10e6;
      break;
    case "verilog":
      if (typeof props.verilog === "string") proto.verilog = props.verilog;
      proto.vdd = props.vdd !== undefined ? voltOf(props.vdd, pdk) : { supply: pdk.defaultSupply };
      break;
    case "block": {
      const ref = String(props.cell ?? "");
      const child = d.env.project.cells.find((c) => c.id === ref || c.name.toLowerCase() === ref.toLowerCase()) ?? d.createdCells.find((c) => c.name.toLowerCase() === ref.toLowerCase());
      if (!child) throw new PatchError(`add_part block needs props.cell naming an existing cell. Cells: ${d.env.project.cells.map((c) => c.name).join(", ")}.`);
      if (child.id === d.cell.id) throw new PatchError("A cell cannot contain itself.");
      if (!cellPorts(child).length) throw new PatchError(`Cell "${child.name}" has no pins, so it cannot be used as a block.`);
      proto.cell = child.id;
      if (props.params && typeof props.params === "object") proto.blockParams = Object.fromEntries(Object.entries(props.params as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      break;
    }
  }
  for (const f of NUMERIC_FIELDS) if (props[f] !== undefined && proto[f] === undefined) (proto as Record<string, unknown>)[f] = parseQuantity(props[f]) ?? undefined;
  if ((op.kind === "pin" || op.kind === "label") && !proto.name) throw new PatchError(`add_part ${op.kind} needs a name (the net it names).`);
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
    } catch {}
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

function removePart(d: Draft, name: string) {
  const env = envWith(d);
  const part = findPart(d.cell, name);
  const pins = partPins(part, env);
  const dropParts = new Set([part.id]);
  const dropWires = new Set<string>();
  for (const pin of pins) {
    for (const w of d.cell.wires) {
      const a = w.x1 === pin.x && w.y1 === pin.y;
      const b = w.x2 === pin.x && w.y2 === pin.y;
      if (!a && !b) continue;
      const far = a ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 };
      const wiresAtFar = d.cell.wires.filter((o) => o.id !== w.id && ((o.x1 === far.x && o.y1 === far.y) || (o.x2 === far.x && o.y2 === far.y)));
      const partsAtFar = d.cell.parts.filter((p) => p.id !== part.id && partPins(p, env).some((q) => q.x === far.x && q.y === far.y));
      if (wiresAtFar.length === 0 && partsAtFar.every((p) => p.kind === "label" || p.kind === "gnd" || p.kind === "vdd")) {
        dropWires.add(w.id);
        for (const p of partsAtFar) dropParts.add(p.id);
      }
    }
    // Tags sitting directly on the pin go too.
    for (const p of d.cell.parts) if (p.id !== part.id && (p.kind === "label" || p.kind === "gnd" || p.kind === "vdd") && p.x === pin.x && p.y === pin.y && !d.cell.wires.some((w) => (w.x1 === p.x && w.y1 === p.y) || (w.x2 === p.x && w.y2 === p.y))) dropParts.add(p.id);
  }
  d.cell = { ...d.cell, parts: d.cell.parts.filter((p) => !dropParts.has(p.id)), wires: d.cell.wires.filter((w) => !dropWires.has(w.id)) };
  // Settings that refer to the part (an AC input, a stability probe) would now be dangling.
  const lower = part.name.toLowerCase();
  const sim = { ...d.cell.sim };
  if (sim.ac?.on && sim.ac.input.toLowerCase() === lower) d.warnings.push(`AC analysis used ${part.name} as its input; pick another source with set_analyses.`);
  if (sim.stb?.on && sim.stb.probe.toLowerCase() === lower) d.warnings.push(`Stability analysis used ${part.name}; pick another probe with set_analyses.`);
}

function setParams(d: Draft, name: string, params: Record<string, unknown>) {
  const part = findPart(d.cell, name);
  const patch: Partial<Part> = {};
  const pdk = d.env.pdk;
  // offChip: testbench only (a load, an external part), for any part without a PDK device.
  if ("offChip" in params) {
    if (part.kind === "device" || part.kind === "block") d.warnings.push(`${part.name}: only parts with no layout (ideal R, C, L, sources, op-amps) can be off-chip; ${part.name} is laid out.`);
    else patch.offChip = params.offChip === true || params.offChip === "true" ? true : undefined;
    params = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "offChip"));
  }
  if (part.kind === "device") {
    const dev = pdk.devices.find((x) => x.id === part.device);
    const nums: Record<string, number> = { ...(part.params ?? {}) };
    const exprs: Record<string, string> = { ...(part.paramExprs ?? {}) };
    for (const [k, v] of Object.entries(params)) {
      if (k === "device") {
        const nd = resolveDevice(pdk, String(v));
        patch.device = nd.id;
        continue;
      }
      const def = dev?.params[k];
      if (!def) d.warnings.push(`${part.name}: ${dev?.label ?? part.device} has no parameter "${k}" (it has ${Object.keys(dev?.params ?? {}).join(", ")}).`);
      const n = typeof v === "number" ? v : typeof v === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(v) ? Number(v) : null;
      if (n !== null) {
        nums[k] = n;
        delete exprs[k];
        if (def && ((def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max))) d.warnings.push(`${part.name}.${k} = ${n} is outside ${def.min ?? "-∞"}…${def.max ?? "∞"} ${def.unit}.`);
        if (def?.choices?.length && !def.choices.includes(n)) d.warnings.push(`${part.name}.${k} must be one of ${def.choices.join(", ")}.`);
      } else if (typeof v === "string" && v.trim()) exprs[k] = v.trim();
    }
    patch.params = nums;
    patch.paramExprs = Object.keys(exprs).length ? exprs : undefined;
  } else if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    for (const [k, v] of Object.entries(params)) {
      if (["value", "r", "c", "l", "resistance", "capacitance", "inductance"].includes(k.toLowerCase())) {
        const n = parseQuantity(v);
        if (n !== null) Object.assign(patch, { value: n, valueExpr: undefined });
        else if (typeof v === "string") Object.assign(patch, { valueExpr: v.trim() });
      } else d.warnings.push(`${part.name}: ignored "${k}" (a ${part.kind} has only "value").`);
    }
  } else if (part.kind === "vsource" || part.kind === "isource" || part.kind === "port") {
    Object.assign(patch, sourceFields(params, pdk, part));
    for (const f of NUMERIC_FIELDS) if (params[f] !== undefined) (patch as Record<string, unknown>)[f] = parseQuantity(params[f]);
  } else if (part.kind === "block" || part.kind === "extsubckt") {
    patch.blockParams = { ...(part.blockParams ?? {}), ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) };
  } else if (part.kind === "vdd") {
    if (typeof params.supply === "string") patch.supply = params.supply;
  } else {
    for (const [k, v] of Object.entries(params)) {
      if ((NUMERIC_FIELDS as readonly string[]).includes(k)) (patch as Record<string, unknown>)[k] = parseQuantity(v);
      else if (k === "expr" || k === "verilog") (patch as Record<string, unknown>)[k] = String(v);
      else d.warnings.push(`${part.name}: ignored "${k}".`);
    }
  }
  d.cell = { ...d.cell, parts: d.cell.parts.map((p) => (p.id === part.id ? cleanUndefined({ ...p, ...patch }) : p)) };
  d.touchedParts.add(part.id);
}

function cleanUndefined<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

function renameNet(d: Draft, fromRaw: string, toRaw: string) {
  const from = cleanNetName(fromRaw);
  const to = isGroundNet(d.cell, toRaw) ? "0" : cleanNetName(toRaw);
  if (!from || !to) throw new PatchError("rename_net needs two net names.");
  if (isGroundNet(d.cell, from) || supplyKeyOf(d.env.pdk, from)) throw new PatchError(`"${fromRaw}" is ground or a supply; it cannot be renamed.`);
  const conn = connectivity(d.cell, envWith(d));
  if (!conn.byName.has(from)) throw new PatchError(`No net called "${fromRaw}". Nets: ${conn.nets.map((n) => n.name).slice(0, 40).join(", ")}.`);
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
  const sim = structuredClone(d.cell.sim);
  if (sim.noise && cleanNetName(sim.noise.output) === from) sim.noise.output = to;
  for (const list of [sim.ic, sim.nodeset]) for (const x of list ?? []) if (cleanNetName(x.net) === from) x.net = to;
  if (sim.probeNets) sim.probeNets = sim.probeNets.map((n) => (cleanNetName(n) === from ? to : n));
  const specs = d.cell.specs ? structuredClone(d.cell.specs) : undefined;
  const swap = (s: string | undefined) => (s === undefined ? s : cleanNetName(s) === from ? to : s.replace(new RegExp(`\\bv\\(${from}\\)`, "gi"), `v(${to})`));
  for (const m of specs?.measurements ?? []) {
    m.signal = swap(m.signal);
    m.reference = swap(m.reference);
  }
  d.cell = { ...d.cell, parts, sim, ...(specs ? { specs } : {}) };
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

function applyOp(d: Draft, op: PatchOp) {
  switch (op.op) {
    case "add_device": {
      const dev = resolveDevice(d.env.pdk, op.device);
      const nums: Record<string, number> = {};
      const exprs: Record<string, string> = {};
      for (const [k, v] of Object.entries(op.params ?? {})) {
        if (!dev.params[k]) d.warnings.push(`${dev.label} has no parameter "${k}" (it has ${Object.keys(dev.params).join(", ")}).`);
        const n = typeof v === "number" ? v : /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(String(v)) ? Number(v) : null;
        if (n !== null) nums[k] = n;
        else exprs[k] = String(v).trim();
      }
      for (const [k, def] of Object.entries(dev.params)) if (nums[k] === undefined && exprs[k] === undefined) nums[k] = def.default;
      const letters = dev.kind === "nmos" || dev.kind === "pmos" ? "M" : dev.kind === "resistor" ? "R" : dev.kind === "capacitor" ? "C" : dev.kind === "diode" ? "D" : "Q";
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
    case "remove_part":
      removePart(d, op.name);
      d.applied.push(`removed ${op.name}`);
      return;
    case "set_params":
      setParams(d, op.name, op.params as Record<string, unknown>);
      d.applied.push(`set ${op.name}: ${Object.entries(op.params).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ")}`);
      return;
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
        d.cell = { ...t, id: d.cell.id, name: d.cell.name };
        for (const p of d.cell.parts) d.touchedParts.add(p.id);
        d.applied.push(`replaced ${d.cell.name} with template ${op.templateId}`);
      } else {
        const project = { ...d.env.project, cells: [...d.env.project.cells, ...d.createdCells] };
        const name = freeCellName(project, op.cellName ?? op.templateId);
        const t = createTemplateCell(op.templateId, d.env.pdk, name);
        d.createdCells.push(t);
        d.applied.push(`created cell ${name} from template ${op.templateId}`);
      }
      return;
    }
    default:
      throw new PatchError(`Unknown operation "${(op as { op?: string }).op}". Use add_device, add_part, remove_part, set_params, set_vars, connect, rename_net or insert_template.`);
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
 * Applies semantic operations to a cell. Ops run in order on a draft; the draft is
 * beautified (only when that keeps every pin on its net) and checked. With `atomic`
 * (default) a patch that adds check errors — or whose operations fail — leaves the cell as it was.
 */
export function patchSchematic(cell: Cell, ops: PatchOp[], env: Env, options: PatchOptions = {}): PatchResult {
  const atomic = options.atomic ?? true;
  const allowErrors = options.allowErrors ?? false;
  const before = checksOf(cell, env);
  const beforeKeys = new Set(before.filter((i) => i.severity === "error").map((i) => issueKey(i, cell)));
  const d: Draft = { cell: structuredClone(cell), env, applied: [], warnings: [], touchedParts: new Set(), touchedNets: new Set(), createdCells: [] };
  d.cell.sim ??= defaultSim();
  const errors: string[] = [];
  for (const [i, op] of (ops ?? []).entries()) {
    try {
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
    } catch {}
  }
  const envNext: Env = { ...env2, project: { ...env2.project, cells: [...env2.project.cells.map((c) => (c.id === next.id ? next : c)), ...d.createdCells] } };
  const after = checksOf(next, envNext);
  const fresh = after.filter((i) => i.severity === "error" && !beforeKeys.has(issueKey(i, next)));
  const newIssues = fresh.map((i) => compactIssue(i, next));
  if (fresh.length && !allowErrors && atomic) {
    return rollback([`The patch adds ${fresh.length} design-check error${fresh.length === 1 ? "" : "s"}: ${fresh.map((i) => i.title).join("; ")}. Nothing was changed (pass allowErrors to keep it).`], before, newIssues);
  }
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
  };
}

/** Finds a cell by name (case-insensitive) or id. */
export function findCell(project: Project, name?: string): Cell | undefined {
  if (!name) return project.cells[0];
  return project.cells.find((c) => c.name === name || c.id === name) ?? project.cells.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

/**
 * Patches one cell of a project and returns the updated project (with created cells and
 * project variables applied). `createIfMissing` makes an empty cell of that name first.
 */
export function patchProject(project: Project, cellName: string | undefined, ops: PatchOp[], pdk: Pdk, options: PatchOptions & { createIfMissing?: boolean } = {}): PatchResult & { project: Project } {
  let proj = project;
  let cell = findCell(proj, cellName);
  if (!cell) {
    if (!(options.createIfMissing ?? true) || !cellName) throw new Error(`No cell called "${cellName}". Cells: ${proj.cells.map((c) => c.name).join(", ") || "(none)"}.`);
    cell = { id: uid("c"), name: cellName, parts: [], wires: [], sim: defaultSim() };
    proj = { ...proj, cells: [...proj.cells, cell] };
  }
  const res = patchSchematic(cell, ops, { pdk, project: proj }, options);
  if (!res.ok && res.cell === cell && res.applied.length === 0) return { ...res, project };
  const cells = proj.cells.map((c) => (c.id === cell!.id ? res.cell : c));
  return { ...res, project: { ...proj, ...(res.projectParams ? { params: res.projectParams } : {}), cells: [...cells, ...(res.createdCells ?? [])] } };
}

// ---------- circuit digest ----------

export interface DigestDevice {
  name: string;
  kind: string;
  device?: string;
  params?: Record<string, number | string>;
  value?: string;
  /** pin -> net */
  pins: Record<string, string>;
}

export interface AnalogMotif {
  type: "current_mirror" | "diff_pair" | "cascode" | "cmos_inverter" | "feedback" | "diode_connected" | "cross_coupled";
  devices: string[];
  nets: string[];
  note: string;
}

export interface CircuitDigest {
  cell: string;
  pdk: { id: string; name: string; node: string; supplies: Record<string, number>; corner: string };
  vars: Record<string, string>;
  ports: { name: string; dir: string }[];
  devices: DigestDevice[];
  nets: { count: number; named: string[] };
  motifs: AnalogMotif[];
  analyses: { enabled: string[]; engine: string; temperature?: number; details: Record<string, unknown> };
  specs: { name: string; kind: string; analysis: string; signal?: string; min?: number; max?: number; expr?: string }[];
  checks: { errors: number; warnings: number; issues: CompactIssue[] };
  op?: { device: string; region?: string; values: Record<string, number> }[];
  lint?: { errors: number; warnings: number; findings: { severity: string; rule: string; device?: string; message: string }[] };
  otherCells: string[];
}

export interface DigestOptions {
  /** Operating point (from a previous run) to fold in: OpValues[] or a Map by device path. */
  op?: OpValues[] | Map<string, OpValues> | null;
  lint?: AnalogLintReport | null;
  /** Largest number of issues / findings to list (default 8). */
  maxIssues?: number;
}

const sig = (n: number) => Number(n.toPrecision(4));

function engNum(v: number, unit = ""): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return `0${unit}`;
  const steps: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];
  for (const [s, p] of steps) if (a >= s * 0.9995) return `${sig(v / s)}${p}${unit}`;
  return `${v.toExponential(3)}${unit}`;
}

function deviceDigest(part: Part, conn: Connectivity, env: Env): DigestDevice {
  const pins: Record<string, string> = {};
  for (const pin of localPins(part, env)) pins[pin.name] = conn.byPin.get(`${part.id}.${pin.name}`)?.name ?? "?";
  const out: DigestDevice = { name: part.name, kind: part.kind, pins };
  if (part.kind === "device") {
    const dev = env.pdk.devices.find((d) => d.id === part.device);
    out.kind = dev?.kind ?? "device";
    out.device = part.device;
    const params: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(part.params ?? {})) params[k] = sig(v);
    for (const [k, v] of Object.entries(part.paramExprs ?? {})) params[k] = v;
    out.params = params;
  } else if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    const unit = { res: "Ω", cap: "F", ind: "H" }[part.kind];
    out.value = part.valueExpr ?? (part.value !== undefined ? engNum(part.value, unit) : "default");
  } else if (part.kind === "vsource" || part.kind === "isource" || part.kind === "port") {
    const u = part.kind === "isource" ? "A" : "V";
    const lv = (v: Volt) => (typeof v === "number" ? engNum(v, u) : `supply(${v.supply})`);
    const w = part.wave;
    out.value = !w ? "" : w.type === "dc" ? `dc ${lv(w.v)}` : w.type === "pulse" ? `pulse ${lv(w.v1)}→${lv(w.v2)} per ${engNum(w.period, "s")}` : w.type === "sine" ? `sine ${engNum(w.amplitude, u)} @ ${engNum(w.freq, "Hz")}` : `pwl ${w.points.length} pts`;
    if (part.ac) out.value += ` ac ${part.ac.mag}`;
  } else if (part.kind === "block") {
    out.device = env.project.cells.find((c) => c.id === part.cell)?.name;
    if (part.blockParams) out.params = { ...part.blockParams };
  } else if (part.kind === "opamp") out.value = `A=${engNum(part.gain ?? 0)} GBW=${engNum(part.gbw ?? 0, "Hz")}`;
  return out;
}

interface MosView {
  name: string;
  kind: "nmos" | "pmos";
  d: string;
  g: string;
  s: string;
  w?: number;
  l?: number;
}

/**
 * Finds classic analog structures from device connectivity: current mirrors (shared gate,
 * one diode-connected), differential pairs (shared tail), cascode stacks, CMOS inverters,
 * cross-coupled pairs and feedback paths.
 */
export function detectAnalogMotifs(devices: DigestDevice[], rails: { ground: string[]; supplies: string[] } = { ground: ["0"], supplies: ["vdd"] }): AnalogMotif[] {
  const motifs: AnalogMotif[] = [];
  const railSet = new Set([...rails.ground, ...rails.supplies].map((n) => n.toLowerCase()));
  const isRail = (n: string) => railSet.has(n.toLowerCase());
  const isGnd = (n: string) => rails.ground.map((x) => x.toLowerCase()).includes(n.toLowerCase());
  const mos: MosView[] = [];
  for (const dv of devices) {
    if (dv.kind !== "nmos" && dv.kind !== "pmos") continue;
    const p = dv.pins;
    const pick = (...ks: string[]) => ks.map((k) => p[k]).find((x) => x !== undefined) ?? "?";
    mos.push({ name: dv.name, kind: dv.kind, d: pick("d", "drain", "D"), g: pick("g", "gate", "G"), s: pick("s", "source", "S"), w: typeof dv.params?.w === "number" ? dv.params.w : undefined, l: typeof dv.params?.l === "number" ? dv.params.l : undefined });
  }

  // Diode-connected devices and current mirrors.
  const diode = mos.filter((m) => m.d === m.g);
  const byGate = new Map<string, MosView[]>();
  for (const m of mos) {
    const k = `${m.kind}|${m.g}|${m.s}`;
    byGate.set(k, [...(byGate.get(k) ?? []), m]);
  }
  const inMirror = new Set<string>();
  for (const group of byGate.values()) {
    if (group.length < 2) continue;
    const ref = group.find((m) => m.d === m.g);
    if (!ref) continue;
    const outs = group.filter((m) => m !== ref);
    const ratio = outs.map((o) => (o.w && ref.w ? `${o.name}:${sig(o.w / ref.w)}x` : o.name)).join(", ");
    motifs.push({ type: "current_mirror", devices: [ref.name, ...outs.map((o) => o.name)], nets: [ref.g, ...outs.map((o) => o.d)], note: `${ref.kind.toUpperCase()} mirror: ${ref.name} (diode, gate ${ref.g}) → ${ratio}` });
    for (const m of group) inMirror.add(m.name);
  }
  for (const m of diode) if (!inMirror.has(m.name)) motifs.push({ type: "diode_connected", devices: [m.name], nets: [m.d], note: `${m.name} is diode-connected (gate = drain = ${m.d})` });

  // Differential pairs: same kind, same non-rail source, different gates and drains.
  const seenPair = new Set<string>();
  for (let i = 0; i < mos.length; i++)
    for (let j = i + 1; j < mos.length; j++) {
      const a = mos[i], b = mos[j];
      if (a.kind !== b.kind || a.s !== b.s || isRail(a.s) || a.g === b.g || a.d === b.d) continue;
      if (a.d === a.g || b.d === b.g) continue;
      const key = [a.name, b.name].sort().join("|");
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      const tail = mos.find((t) => t.d === a.s && t !== a && t !== b);
      const matched = a.w !== undefined && a.w === b.w && a.l === b.l;
      motifs.push({ type: "diff_pair", devices: [a.name, b.name, ...(tail ? [tail.name] : [])], nets: [a.g, b.g, a.d, b.d, a.s], note: `${a.kind.toUpperCase()} differential pair ${a.name}/${b.name}: inputs ${a.g}/${b.g}, outputs ${a.d}/${b.d}, tail ${a.s}${tail ? ` (tail ${tail.name})` : ""}${matched ? "" : " — sizes differ (offset!)"}` });
    }

  // Cascodes: drain of one device is the source of another of the same kind, and nothing else uses that node's gate.
  for (const a of mos)
    for (const b of mos) {
      if (a === b || a.kind !== b.kind || a.d !== b.s || isRail(a.d)) continue;
      if (b.g === a.d) continue;
      const onNode = devices.filter((dv) => Object.values(dv.pins).includes(a.d)).length;
      if (onNode > 3) continue;
      motifs.push({ type: "cascode", devices: [a.name, b.name], nets: [a.d, b.d], note: `${a.kind.toUpperCase()} cascode: ${b.name} (gate ${b.g}) stacked on ${a.name} via ${a.d}, output ${b.d}` });
    }

  // CMOS inverters: complementary pair sharing gate and drain.
  for (const n of mos.filter((m) => m.kind === "nmos"))
    for (const p of mos.filter((m) => m.kind === "pmos")) {
      if (n.g !== p.g || n.d !== p.d || n.g === n.d) continue;
      const rails2 = isGnd(n.s) && rails.supplies.map((x) => x.toLowerCase()).includes(p.s.toLowerCase());
      motifs.push({ type: "cmos_inverter", devices: [n.name, p.name], nets: [n.g, n.d], note: `CMOS inverter ${n.name}/${p.name}: ${n.g} → ${n.d}${rails2 ? "" : " (stacked / not rail-to-rail)"}` });
    }

  // Gain graph: gate -> drain (MOS), base -> collector, opamp inputs -> output. Rails excluded.
  const edges = new Map<string, Set<string>>();
  const via = new Map<string, string>();
  const edge = (a: string, b: string, dev: string) => {
    if (isRail(a) || isRail(b) || a === b || a === "?" || b === "?") return;
    if (!edges.has(a)) edges.set(a, new Set());
    edges.get(a)!.add(b);
    via.set(`${a}>${b}`, dev);
  };
  for (const m of mos) edge(m.g, m.d, m.name);
  for (const dv of devices) {
    if (dv.kind === "npn" || dv.kind === "pnp") edge(dv.pins.b ?? "?", dv.pins.c ?? "?", dv.name);
    if (dv.kind === "opamp") {
      edge(dv.pins.inp ?? "?", dv.pins.out ?? "?", dv.name);
      edge(dv.pins.inn ?? "?", dv.pins.out ?? "?", dv.name);
    }
  }
  const reach = (from: string, to: string): string[] | null => {
    const prev = new Map<string, string>();
    const q = [from];
    const seen = new Set([from]);
    while (q.length) {
      const n = q.shift()!;
      for (const m of edges.get(n) ?? []) {
        if (seen.has(m)) continue;
        seen.add(m);
        prev.set(m, n);
        if (m === to) {
          const path = [to];
          let c = to;
          while (prev.has(c)) path.unshift((c = prev.get(c)!));
          return path;
        }
        q.push(m);
      }
    }
    return null;
  };
  // Cross-coupled pairs and active loops (gate-drain cycles of two or more stages).
  const loops = new Set<string>();
  for (const a of mos)
    for (const b of mos) {
      if (a === b || a.d === a.g || b.d === b.g) continue;
      if (a.g === b.d && b.g === a.d) {
        const key = [a.name, b.name].sort().join("|");
        if (loops.has(key)) continue;
        loops.add(key);
        motifs.push({ type: "cross_coupled", devices: [a.name, b.name], nets: [a.d, b.d], note: `Cross-coupled ${a.kind === b.kind ? a.kind.toUpperCase() : "CMOS"} pair ${a.name}/${b.name} (positive feedback: latch / negative resistance)` });
      }
    }
  for (const start of edges.keys()) {
    for (const nxt of edges.get(start)!) {
      const back = reach(nxt, start);
      if (!back || back.length < 3) continue;
      const cyc = [start, ...back];
      const key = [...new Set(cyc)].sort().join("|");
      if (loops.has(key)) continue;
      loops.add(key);
      const devs = cyc.slice(0, -1).map((n, i) => via.get(`${n}>${cyc[i + 1]}`) ?? "?");
      if (devs.length === 2 && motifs.some((m) => m.type === "cross_coupled" && m.devices.every((x) => devs.includes(x)))) continue;
      motifs.push({ type: "feedback", devices: devs, nets: cyc.slice(0, -1), note: `Active loop ${cyc.join(" → ")} through ${devs.join(", ")} (${devs.length % 2 ? "odd stage count: likely oscillator / negative feedback" : "even stage count: latch / positive feedback"})` });
    }
  }
  // Passive feedback: a resistor or capacitor from a stage output back to its input.
  for (const dv of devices) {
    if (!["res", "cap", "ind", "resistor", "capacitor"].includes(dv.kind)) continue;
    const ends = Object.values(dv.pins);
    if (ends.length < 2) continue;
    const [a, b] = ends;
    if (isRail(a) || isRail(b) || a === b) continue;
    const ab = reach(a, b);
    const ba = reach(b, a);
    const path = ab ?? ba;
    if (!path) continue;
    const out = ab ? b : a;
    const inp = ab ? a : b;
    const isCap = dv.kind === "cap" || dv.kind === "capacitor";
    motifs.push({ type: "feedback", devices: [dv.name], nets: [out, inp], note: `${dv.name} feeds ${out} back to ${inp} (${isCap ? (path.length === 2 ? "Miller compensation / capacitive feedback" : "capacitive feedback") : "resistive feedback"})` });
  }
  return motifs;
}

const ANALYSIS_DETAIL = (sim: Cell["sim"]): Record<string, unknown> => {
  const d: Record<string, unknown> = {};
  if (sim.tran) d.tran = { stop: sim.stop, step: sim.step };
  if (sim.dc?.on) d.dc = { source: sim.dc.source, start: sim.dc.start, stop: sim.dc.stop, step: sim.dc.step };
  if (sim.ac?.on) d.ac = { input: sim.ac.input, start: sim.ac.start, stop: sim.ac.stop, points: sim.ac.points };
  if (sim.noise?.on) d.noise = { output: sim.noise.output, input: sim.noise.input, start: sim.noise.start, stop: sim.noise.stop };
  if (sim.stb?.on) d.stb = { probe: sim.stb.probe };
  if (sim.sp?.on) d.sp = { start: sim.sp.start, stop: sim.sp.stop };
  if (sim.sweep?.on) d.sweep = { target: sim.sweep.target, start: sim.sweep.start, stop: sim.sweep.stop, count: sim.sweep.count };
  if (sim.mc?.on) d.mc = { runs: sim.mc.runs, seed: sim.mc.seed };
  return d;
};

const OP_KEEP = ["id", "ids", "ic", "vgs", "vds", "vdsat", "vth", "vov", "gm", "gds", "gmid", "gm_id", "region", "cgg", "ft", "vbe", "vce", "i", "v"];

/** A compact, high-signal engineering summary of one cell (~400–800 tokens as text). */
export function describeCircuit(project: Project, cell: Cell, env: Env, opts: DigestOptions = {}): CircuitDigest {
  const conn = connectivity(cell, env);
  const electrical = cell.parts.filter((p) => !["gnd", "vdd", "pin", "label", "noconn"].includes(p.kind));
  const devices = electrical.map((p) => deviceDigest(p, conn, env));
  const supplies = Object.keys(env.pdk.supplies).map((k) => supplyNetName(k, env.pdk));
  const pinRails = cell.parts.filter((p) => p.kind === "pin" && (p.dir === "power" || p.dir === "ground")).map((p) => ({ name: cleanNetName(p.name), ground: p.dir === "ground" }));
  const motifs = detectAnalogMotifs(devices, { ground: ["0", ...pinRails.filter((p) => p.ground).map((p) => p.name)], supplies: [...supplies, ...pinRails.filter((p) => !p.ground).map((p) => p.name)] });
  const issues = checksOf(cell, env);
  const max = opts.maxIssues ?? 8;
  const digest: CircuitDigest = {
    cell: cell.name,
    pdk: { id: env.pdk.id, name: env.pdk.manifest.name, node: env.pdk.manifest.node, supplies: Object.fromEntries(Object.entries(env.pdk.supplies).map(([k, s]) => [k, s.nominal])), corner: project.corner },
    vars: { ...(project.params ?? {}), ...(cell.params ?? {}) },
    ports: cellPorts(cell).map((p) => ({ name: p.name, dir: p.dir })),
    devices,
    nets: { count: conn.nets.length, named: conn.nets.filter((n) => n.named).map((n) => n.name) },
    motifs,
    analyses: { enabled: enabledAnalyses(cell.sim), engine: cell.sim.engine ?? "ngspice", ...(cell.sim.temperature !== undefined ? { temperature: cell.sim.temperature } : {}), details: ANALYSIS_DETAIL(cell.sim) },
    specs: (cell.specs?.measurements ?? []).map((m) => ({ name: m.name, kind: m.kind, analysis: m.analysis, ...(m.signal ? { signal: m.signal } : {}), ...(m.min !== undefined ? { min: m.min } : {}), ...(m.max !== undefined ? { max: m.max } : {}), ...(m.expr ? { expr: m.expr } : {}) })),
    checks: { errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length, issues: issues.slice(0, max).map((i) => compactIssue(i, cell)) },
    otherCells: project.cells.filter((c) => c.id !== cell.id).map((c) => c.name),
  };
  const ops = opts.op ? (opts.op instanceof Map ? [...opts.op.values()] : opts.op) : null;
  if (ops?.length) {
    digest.op = ops.map((o) => {
      const values: Record<string, number> = {};
      for (const [k, v] of o.values) if (OP_KEEP.includes(k.toLowerCase()) || ops.length <= 4) values[k] = sig(v);
      return { device: o.path, ...(o.region ? { region: o.region } : {}), values };
    });
  }
  if (opts.lint) {
    digest.lint = {
      errors: opts.lint.summary.errors,
      warnings: opts.lint.summary.warnings,
      findings: opts.lint.findings.filter((f) => f.severity !== "info").slice(0, max).map((f) => ({ severity: f.severity, rule: f.rule, ...(f.device ? { device: f.device } : {}), message: f.message })),
    };
  }
  return digest;
}

const fmtParam = (v: number | string) => (typeof v === "number" ? String(v) : `{${v}}`);

/** The digest as compact Markdown. */
export function formatDigestText(d: CircuitDigest): string {
  const L: string[] = [];
  L.push(`# ${d.cell} — ${d.pdk.name} (${d.pdk.node}), corner ${d.pdk.corner}`);
  L.push(`Supplies: ${Object.entries(d.pdk.supplies).map(([k, v]) => `${k}=${v} V`).join(", ")}${d.otherCells.length ? ` · other cells: ${d.otherCells.join(", ")}` : ""}`);
  if (Object.keys(d.vars).length) L.push(`Vars: ${Object.entries(d.vars).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (d.ports.length) L.push(`Ports: ${d.ports.map((p) => `${p.name}(${p.dir})`).join(", ")}`);
  L.push(`## Devices (${d.devices.length}) · ${d.nets.count} nets`);
  for (const dv of d.devices) {
    const params = dv.params ? Object.entries(dv.params).filter(([k]) => ["w", "l", "nf", "m"].includes(k) || dv.kind === "block").map(([k, v]) => `${k}=${fmtParam(v)}`).join(" ") : "";
    const pins = Object.entries(dv.pins).map(([k, v]) => `${k}:${v}`).join(" ");
    L.push(`- ${dv.name} ${dv.device ?? dv.kind}${params ? ` ${params}` : ""}${dv.value ? ` ${dv.value}` : ""} [${pins}]`);
  }
  if (d.motifs.length) {
    L.push(`## Motifs`);
    for (const m of d.motifs) L.push(`- ${m.type}: ${m.note}`);
  }
  L.push(`## Analyses: ${d.analyses.enabled.join(", ") || "none"} (${d.analyses.engine}${d.analyses.temperature !== undefined ? `, ${d.analyses.temperature} °C` : ""})`);
  for (const [k, v] of Object.entries(d.analyses.details)) L.push(`- ${k}: ${Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a}=${typeof b === "number" ? engNum(b) : b}`).join(" ")}`);
  if (d.specs.length) {
    L.push(`## Specs`);
    for (const s of d.specs) L.push(`- ${s.name}: ${s.kind}${s.signal ? `(${s.signal})` : ""}${s.expr ? ` = ${s.expr}` : ""} [${s.analysis}]${s.min !== undefined ? ` ≥ ${engNum(s.min)}` : ""}${s.max !== undefined ? ` ≤ ${engNum(s.max)}` : ""}`);
  }
  L.push(`## Checks: ${d.checks.errors} errors, ${d.checks.warnings} warnings`);
  for (const i of d.checks.issues) L.push(`- ${i.severity === "error" ? "ERROR" : "warn"} ${i.title}${i.parts ? ` (${i.parts.join(", ")})` : ""} — ${i.fix}`);
  if (d.op?.length) {
    L.push(`## Operating point`);
    for (const o of d.op) L.push(`- ${o.device}${o.region ? ` [${o.region}]` : ""} ${Object.entries(o.values).map(([k, v]) => `${k}=${engNum(v)}`).join(" ")}`);
  }
  if (d.lint) {
    L.push(`## Analog lint: ${d.lint.errors} errors, ${d.lint.warnings} warnings`);
    for (const f of d.lint.findings) L.push(`- ${f.severity} ${f.rule}${f.device ? ` ${f.device}` : ""}: ${f.message}`);
  }
  return L.join("\n");
}

// ---------- experiment sandbox ----------

export interface Experiment {
  name: string;
  note?: string;
  created: string;
  /** Experiment it was forked from, or "live". */
  parent: string;
  project: Project;
  /** Last metrics recorded for it (by measurement name). */
  metrics?: Record<string, number | null>;
}

export interface MetricDelta {
  name: string;
  a: number | null;
  b: number | null;
  delta: number | null;
  pct: number | null;
  /** Spec limits from the experiment's cell, when known. */
  min?: number;
  max?: number;
  passA?: boolean | null;
  passB?: boolean | null;
}

export interface ExperimentComparison {
  experiment: string;
  cell: string;
  diff: { summary: string; identical: boolean; connectivityChanged: boolean; parts: { name: string; status: string; tags: string[]; fields: string[] }[]; settings: string[] };
  metrics: MetricDelta[];
  /** Specs passing in base vs experiment, when limits are known. */
  score: { base: number; experiment: number; total: number } | null;
  verdict: string;
}

const passOf = (v: number | null | undefined, min?: number, max?: number): boolean | null => (v === null || v === undefined ? null : (min === undefined || v >= min) && (max === undefined || v <= max));

/** Named in-memory project branches an agent can try ideas on before promoting the winner. */
export class ExperimentManager {
  private items = new Map<string, Experiment>();
  private pdkFor: (id: string) => Pdk;

  constructor(pdkFor: (id: string) => Pdk) {
    this.pdkFor = pdkFor;
  }

  fork(name: string, project: Project, note?: string, parent = "live"): Experiment {
    const key = name.trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error("Experiment names use letters, digits, '.', '_' or '-' (up to 64).");
    if (this.items.has(key)) throw new Error(`Experiment "${key}" already exists; drop it first or choose another name.`);
    const e: Experiment = { name: key, ...(note ? { note } : {}), created: new Date().toISOString(), parent, project: structuredClone(project) };
    this.items.set(key, e);
    return e;
  }

  get(name: string): Experiment {
    const e = this.items.get(name.trim());
    if (!e) throw new Error(`No experiment "${name}". Experiments: ${[...this.items.keys()].join(", ") || "(none)"}.`);
    return e;
  }

  has(name: string): boolean {
    return this.items.has(name.trim());
  }

  update(name: string, project: Project): Experiment {
    const e = this.get(name);
    e.project = project;
    return e;
  }

  setMetrics(name: string, metrics: Record<string, number | null>) {
    this.get(name).metrics = metrics;
  }

  list(): { name: string; note?: string; created: string; parent: string; cells: string[]; pdk: string; metrics?: Record<string, number | null> }[] {
    return [...this.items.values()].map((e) => ({ name: e.name, ...(e.note ? { note: e.note } : {}), created: e.created, parent: e.parent, cells: e.project.cells.map((c) => c.name), pdk: e.project.pdk.id, ...(e.metrics ? { metrics: e.metrics } : {}) }));
  }

  drop(name: string): boolean {
    return this.items.delete(name.trim());
  }

  /** Structural diff of one cell (base -> experiment) plus metric deltas (A = base, B = experiment). */
  compare(baseProject: Project, expName: string, cellName: string | undefined, metricsA?: Record<string, number | null>, metricsB?: Record<string, number | null>): ExperimentComparison {
    const e = this.get(expName);
    const before = findCell(baseProject, cellName);
    const after = findCell(e.project, cellName ?? before?.name);
    if (!before || !after) throw new Error(`Cell "${cellName ?? "(first)"}" is not in both the base and experiment "${expName}".`);
    const envA: Env = { pdk: this.pdkFor(baseProject.pdk.id), project: baseProject };
    const envB: Env = { pdk: this.pdkFor(e.project.pdk.id), project: e.project };
    const diff = summariseDiff(diffCells(before, after, envA, envB), before, after);
    const limits = new Map((after.specs?.measurements ?? before.specs?.measurements ?? []).map((m) => [m.name, m]));
    const names = [...new Set([...Object.keys(metricsA ?? {}), ...Object.keys(metricsB ?? e.metrics ?? {})])];
    const mb = metricsB ?? e.metrics ?? {};
    const metrics: MetricDelta[] = names.map((n) => {
      const a = metricsA?.[n] ?? null;
      const b = mb[n] ?? null;
      const lim = limits.get(n);
      return {
        name: n,
        a,
        b,
        delta: a !== null && b !== null ? b - a : null,
        pct: a !== null && b !== null && a !== 0 ? (100 * (b - a)) / Math.abs(a) : null,
        ...(lim?.min !== undefined ? { min: lim.min } : {}),
        ...(lim?.max !== undefined ? { max: lim.max } : {}),
        ...(lim && (lim.min !== undefined || lim.max !== undefined) ? { passA: passOf(a, lim.min, lim.max), passB: passOf(b, lim.min, lim.max) } : {}),
      };
    });
    const limited = metrics.filter((m) => m.passA !== undefined);
    const score = limited.length ? { base: limited.filter((m) => m.passA).length, experiment: limited.filter((m) => m.passB).length, total: limited.length } : null;
    const verdict = !score
      ? diff.identical
        ? "No structural differences."
        : `${diff.summary}. No spec limits to rank by.`
      : score.experiment > score.base
        ? `Experiment "${expName}" is better: ${score.experiment}/${score.total} specs pass vs ${score.base}/${score.total}.`
        : score.experiment < score.base
          ? `Experiment "${expName}" is worse: ${score.experiment}/${score.total} specs pass vs ${score.base}/${score.total}.`
          : `Tie on specs (${score.base}/${score.total}); compare margins in the metric deltas.`;
    return { experiment: expName, cell: after.name, diff, metrics, score, verdict };
  }

  /** Returns the winning project snapshot (to write to disk or the live session). */
  promote(expName: string): Project {
    return structuredClone(this.get(expName).project);
  }
}

/** Compact, name-based summary of a cell diff (ids replaced by part names). */
export function summariseDiff(diff: CellDiff, before: Cell, after: Cell): ExperimentComparison["diff"] {
  const nameOf = (id: string) => after.parts.find((p) => p.id === id)?.name || before.parts.find((p) => p.id === id)?.name || id;
  return {
    summary: diff.summary,
    identical: diff.identical,
    connectivityChanged: diff.connectivityChanged,
    parts: diff.parts
      .filter((p) => {
        const part = p.after ?? p.before;
        return part && !["label", "gnd", "vdd"].includes(part.kind);
      })
      .map((p) => ({ name: nameOf(p.id), status: p.status, tags: p.tags, fields: p.fields.filter((f) => !/^(x|y|rot|flip)$/.test(f.field)).map((f) => `${f.field}: ${f.from} → ${f.to}`) })),
    settings: diff.settings.map((f) => `${f.field}: ${f.from} → ${f.to}`),
  };
}
