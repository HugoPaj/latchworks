// The Design Navigator (Ctrl+K): one ranked list over the commands, the project's cells, the
// open cell's parts, nets and testbenches, and the recent projects. Also the pure helpers the
// properties panel uses to edit several selected parts at once (one undo step).
//
// Pure: no store, no DOM. The palette (ui/Modals.tsx) gathers the sources and runs the entries.

import type { Cell, Part } from "../../../core/model/types.ts";

export type PaletteKind = "command" | "cell" | "part" | "net" | "testbench" | "recent";

export interface PaletteEntry {
  kind: PaletteKind;
  /** Unique within the list, e.g. "part:p12". */
  key: string;
  /** What the entry acts on: a command id, cell id, part id, net name, testbench name or folder. */
  ref: string;
  label: string;
  /** The badge: a command's group, or the kind ("Cell", "Part", "Net", ...). */
  badge: string;
  /** One line after the label, e.g. a device and its size. */
  detail?: string;
  /** A shortcut shown at the right. */
  keys?: string;
  /** A command's short name (the ribbon's): typing exactly it ranks the command first. */
  short?: string;
  /** Lower-case text the query words are matched against. */
  text: string;
}

export interface PaletteSources {
  commands: readonly { id: string; group: string; label: string; short?: string; hint?: string; keys?: string }[];
  cells?: readonly { id: string; name: string }[];
  openCellId?: string;
  parts?: readonly { id: string; name: string; summary: string }[];
  nets?: readonly { name: string; plotted?: boolean }[];
  testbenches?: readonly { name: string; active: boolean }[];
  recents?: readonly { dir: string; name: string; pdk?: string }[];
  /** The open project's folder: its recent entry is left out. */
  currentDir?: string | null;
}

/** Commands the palette never lists (opening itself, closing a dialog). */
const HIDDEN_COMMANDS = new Set(["commands", "escape"]);

const KIND_BADGE: Record<Exclude<PaletteKind, "command">, string> = {
  cell: "Cell",
  part: "Part",
  net: "Net",
  testbench: "Testbench",
  recent: "Recent",
};

/** Tie-break order when two entries score the same. */
const KIND_ORDER: Record<PaletteKind, number> = { cell: 0, part: 1, net: 2, testbench: 3, command: 4, recent: 5 };

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase() === b.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();

export function buildPaletteEntries(src: PaletteSources): PaletteEntry[] {
  const out: PaletteEntry[] = [];
  for (const c of src.commands) {
    if (HIDDEN_COMMANDS.has(c.id)) continue;
    out.push({ kind: "command", key: `command:${c.id}`, ref: c.id, label: c.label, badge: c.group, ...(c.keys ? { keys: c.keys } : {}), ...(c.short ? { short: c.short.toLowerCase() } : {}), text: `${c.group} ${c.label} ${c.short ?? ""} ${c.hint ?? ""}`.toLowerCase() });
  }
  for (const c of src.cells ?? []) {
    const open = c.id === src.openCellId;
    out.push({ kind: "cell", key: `cell:${c.id}`, ref: c.id, label: c.name, badge: KIND_BADGE.cell, ...(open ? { detail: "Open now" } : {}), text: `cell schematic ${c.name}`.toLowerCase() });
  }
  for (const p of src.parts ?? []) {
    out.push({ kind: "part", key: `part:${p.id}`, ref: p.id, label: p.name, badge: KIND_BADGE.part, ...(p.summary ? { detail: p.summary } : {}), text: `part ${p.name} ${p.summary}`.toLowerCase() });
  }
  for (const n of src.nets ?? []) {
    out.push({ kind: "net", key: `net:${n.name}`, ref: n.name, label: n.name, badge: KIND_BADGE.net, detail: n.plotted ? "Plotted · Shift+Enter removes it from the plot" : "Shift+Enter to plot", text: `net ${n.name}`.toLowerCase() });
  }
  if ((src.testbenches?.length ?? 0) > 1) {
    for (const t of src.testbenches!) {
      out.push({ kind: "testbench", key: `testbench:${t.name}`, ref: t.name, label: t.name, badge: KIND_BADGE.testbench, ...(t.active ? { detail: "Active" } : {}), text: `testbench ${t.name}`.toLowerCase() });
    }
  }
  for (const r of src.recents ?? []) {
    if (src.currentDir && samePath(r.dir, src.currentDir)) continue;
    out.push({ kind: "recent", key: `recent:${r.dir}`, ref: r.dir, label: r.name, badge: KIND_BADGE.recent, detail: r.dir, text: `recent project open ${r.name} ${r.pdk ?? ""} ${r.dir}`.toLowerCase() });
  }
  return out;
}

/** How well `label` matches the query; 0 when a word is missing from the entry's text. */
export function paletteScore(entry: PaletteEntry, words: readonly string[]): number {
  if (!words.length) return 1;
  if (!words.every((w) => entry.text.includes(w))) return 0;
  const label = entry.label.toLowerCase();
  const q = words.join(" ");
  let score = 10;
  if (label === q || entry.short === q) score += 100;
  else if (label.startsWith(q)) score += 70;
  else if (new RegExp(`(^|[^a-z0-9])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(label)) score += 50;
  else if (label.includes(q)) score += 35;
  else if (words.every((w) => label.includes(w))) score += 20;
  // Short design names (M1, out) matched exactly or as a prefix are what the user means.
  if (entry.kind !== "command" && entry.kind !== "recent" && score >= 80) score += 15;
  return score;
}

/**
 * The entries matching `query`, best first. An empty query lists the commands, cells,
 * testbenches and recent projects (not every part and net) in their own order.
 */
export function searchPalette(entries: readonly PaletteEntry[], query: string, limit = 80): PaletteEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    const order: PaletteKind[] = ["command", "cell", "testbench", "recent"];
    return order.flatMap((k) => entries.filter((e) => e.kind === k)).slice(0, limit);
  }
  return entries
    .map((e, i) => ({ e, i, s: paletteScore(e, words) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || KIND_ORDER[a.e.kind] - KIND_ORDER[b.e.kind] || a.e.label.length - b.e.label.length || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.e);
}

/** What the palette shows about a part: its device or kind, and the main sizes. */
export function describePart(part: Part, device?: { label: string; params: Record<string, { label?: string; unit?: string; default?: number }> }): string {
  if (part.kind === "device") {
    if (!device) return part.device ?? "Device";
    const sizes = ["w", "l", "nf", "m"]
      .filter((k) => device.params[k] && part.params?.[k] !== undefined)
      .map((k) => `${k.toUpperCase()} ${part.params![k]}${device.params[k].unit === "um" ? " µm" : device.params[k].unit ? ` ${device.params[k].unit}` : ""}`);
    return [device.label, ...sizes].join(" · ");
  }
  return PART_NOUN[part.kind]?.[0] ?? part.kind;
}

// ---------- editing several parts at once ----------

/** Singular and plural nouns of each part kind, for the selection's heading. */
const PART_NOUN: Partial<Record<Part["kind"], [string, string]>> = {
  res: ["Resistor", "resistors"],
  cap: ["Capacitor", "capacitors"],
  ind: ["Inductor", "inductors"],
  vsource: ["Voltage source", "voltage sources"],
  isource: ["Current source", "current sources"],
  vcvs: ["VCVS", "VCVSs"],
  vccs: ["VCCS", "VCCSs"],
  ccvs: ["CCVS", "CCVSs"],
  cccs: ["CCCS", "CCCSs"],
  bsource: ["Behavioral source", "behavioral sources"],
  vswitch: ["Switch", "switches"],
  iprobe: ["Loop probe", "loop probes"],
  port: ["RF port", "RF ports"],
  opamp: ["Op-amp", "op-amps"],
  tline: ["Transmission line", "transmission lines"],
  balun: ["Balun", "baluns"],
  sparam: ["S-parameter block", "S-parameter blocks"],
  mutual: ["Coupling", "couplings"],
  verilog: ["Verilog block", "Verilog blocks"],
  block: ["Block", "blocks"],
  extsubckt: ["Subcircuit", "subcircuits"],
  pin: ["Pin", "pins"],
  label: ["Label", "labels"],
  gnd: ["Ground", "grounds"],
  vdd: ["Supply", "supplies"],
  noconn: ["No-connect", "no-connects"],
};

/** Marks a field whose selected parts hold different values. */
export const MIXED = Symbol("mixed");
export type Shared<T> = T | typeof MIXED;

/** The one value every item has, or MIXED. An empty list is MIXED. */
export function sharedValue<T>(values: readonly T[], same: (a: T, b: T) => boolean = (a, b) => a === b): Shared<T> {
  if (!values.length) return MIXED;
  return values.every((v) => same(v, values[0])) ? values[0] : MIXED;
}

/** "4 NMOS 1.8 V selected", "3 resistors selected", "5 items selected". */
export function selectionTitle(parts: readonly Part[], wires: number, deviceLabel: (id: string) => string | undefined): string {
  const n = parts.length + wires;
  if (!wires && parts.length > 1) {
    const dev = sharedValue(parts.map((p) => (p.kind === "device" ? p.device ?? "" : `kind:${p.kind}`)));
    if (dev !== MIXED && !dev.startsWith("kind:")) {
      const label = deviceLabel(dev);
      if (label) return `${parts.length} ${label} selected`;
    }
    if (dev !== MIXED && dev.startsWith("kind:")) {
      const noun = PART_NOUN[dev.slice(5) as Part["kind"]];
      if (noun) return `${parts.length} ${noun[1]} selected`;
    }
    if (parts.every((p) => p.kind === "device")) return `${parts.length} devices selected`;
  }
  return `${n} items selected`;
}

/** Whether the part may be marked as testbench only (an ideal part, not a device, block or coupling). */
export function supportsOffChip(part: Pick<Part, "kind">, isElectrical: (kind: Part["kind"]) => boolean): boolean {
  return isElectrical(part.kind) && part.kind !== "device" && part.kind !== "block" && part.kind !== "extsubckt" && part.kind !== "mutual";
}

/** The parameter keys every one of the devices defines, in the first device's order. */
export function sharedParamKeys(defs: readonly Record<string, unknown>[]): string[] {
  if (!defs.length) return [];
  return Object.keys(defs[0]).filter((k) => defs.every((d) => k in d));
}

/** The values offered by every one of the lists (each list a device's choices), in the first list's order. */
export function sharedChoices(lists: readonly (readonly number[])[]): number[] {
  if (!lists.length) return [];
  return lists[0].filter((v) => lists.every((l) => l.some((x) => Math.abs(x - v) < 1e-9)));
}

/** The tightest limits of several parameter definitions: the largest minimum and smallest maximum. */
export function sharedLimits(defs: readonly { min?: number; max?: number; step?: number; integer?: boolean }[]): { min?: number; max?: number; step?: number; integer?: boolean } {
  const mins = defs.map((d) => d.min).filter((v): v is number => v !== undefined);
  const maxs = defs.map((d) => d.max).filter((v): v is number => v !== undefined);
  const steps = defs.map((d) => d.step).filter((v): v is number => v !== undefined);
  return {
    ...(mins.length ? { min: Math.max(...mins) } : {}),
    ...(maxs.length ? { max: Math.min(...maxs) } : {}),
    ...(steps.length ? { step: Math.min(...steps) } : {}),
    ...(defs.some((d) => d.integer) ? { integer: true } : {}),
  };
}

/** The cell with `patch(part)` merged into each of the parts named in `ids` (one edit, so one undo step). */
export function patchParts(cell: Cell, ids: readonly string[], patch: (part: Part) => Partial<Part> | null): Cell {
  const want = new Set(ids);
  let changed = false;
  const parts = cell.parts.map((p) => {
    if (!want.has(p.id)) return p;
    const d = patch(p);
    if (!d) return p;
    changed = true;
    return { ...p, ...d };
  });
  return changed ? { ...cell, parts } : cell;
}

/** A device parameter set to a number on every part: the number replaces any expression for it. */
export function withParam(part: Part, key: string, value: number): Partial<Part> {
  const exprs = { ...(part.paramExprs ?? {}) };
  delete exprs[key];
  return { params: { ...(part.params ?? {}), [key]: value }, paramExprs: Object.keys(exprs).length ? exprs : undefined };
}

// ---------- shortcut labels ----------

/** Whether this window runs on macOS; false outside a browser (Node, tests). */
export function detectMac(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad/i.test(platform);
}

const MAC_MODIFIER: Record<string, string> = { ctrl: "⌘", cmd: "⌘", meta: "⌘", alt: "⌥", option: "⌥", shift: "⇧" };
/** The order macOS writes modifiers in: Control, Option, Shift, Command. */
const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];

/**
 * A shortcut as the platform writes it: "Ctrl+Shift+Z" stays on Windows and Linux and becomes
 * "⇧⌘Z" on macOS (Ctrl is Command there, as the key handlers accept either). Text without
 * modifiers ("Double-click it", "F5") is returned unchanged.
 */
export function formatShortcut(keys: string, isMac: boolean = detectMac()): string {
  if (!isMac || !keys) return keys;
  return keys.replace(/\b(?:(?:Ctrl|Cmd|Meta|Alt|Option|Shift)\+)+[^\s/][^\s+/,]*/gi, (combo) => {
    const parts = combo.split("+");
    const key = parts.pop()!;
    const mods = [...new Set(parts.map((m) => MAC_MODIFIER[m.toLowerCase()]))].sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
    return `${mods.join("")}${key}`;
  });
}
