// What the Chip finishing dialog (PadRing.tsx) shows, as pure functions of the package, the core
// and the form: which form opens first, the pad plan's problems before Generate, the ring's
// preview geometry, and the rows of a harness's pin list. No React and no DOM: the dialog only
// draws what these return, and app/test/pad-ring-view.test.ts holds them.

import { harnessesOf, type HarnessInfo } from "../../../core/harness.ts";
import { dieSizeProblem, type Box, type LayoutCell } from "../../../core/layout-types.ts";
import { PAD_SIDES, PAD_SIDE_NAMES, chipFinishing, coreSupplies, domainPadKind, padRingCoreBox, padRingDieProblem, padRingSizing, spreadOnSide, type PadRequest, type PadRingSizing, type PadSide } from "../../../core/pad-ring.ts";
import type { Pdk, PdkPadKind } from "../../../core/pdk.ts";

export type ChipMode = "io" | "rf" | "harness";
export type PadRole = PdkPadKind["role"];

/**
 * The form the dialog opens on: the one the layout already is (a harness, an RF probe frame, a
 * pad ring), else the I/O pad ring, or the shuttle harness on a package that declares harnesses
 * and no pad library.
 */
export function defaultChipMode(layout: Pick<LayoutCell, "chip" | "harness" | "rfProbe"> | null | undefined, pdk: Pdk | null | undefined): ChipMode {
  const harnesses = pdk ? harnessesOf(pdk).length : 0;
  if (layout?.harness && harnesses) return "harness";
  if (layout?.rfProbe) return "rf";
  if (layout?.chip) return "io";
  if (pdk && harnesses && !chipFinishing(pdk).padRing) return "harness";
  return "io";
}

/** The mode shown for a stored one: a package without harnesses has no harness form. */
export function shownChipMode(mode: ChipMode, pdk: Pdk): ChipMode {
  return mode === "harness" && !harnessesOf(pdk).length ? "io" : mode;
}

const umText = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "")} µm`;

/** The die typed into the form (µm), in nm: a width alone is a square die; nothing or zero is "smallest". */
export function parseDie(width: string, height: string): { width: number; height: number } | undefined {
  const w = Number(width), h = Number(height);
  if (!width.trim() || !(w > 0)) return undefined;
  return { width: Math.round(w * 1000), height: Math.round((height.trim() && h > 0 ? h : w) * 1000) };
}

// ---------- the pad plan's problems ----------

export interface PadIssue {
  /** Stable per kind of problem ("required:vdd", "pad-net:3", "side:N", "die", "no-supply", ...). */
  id: string;
  /** "error": Generate would refuse; "warn": it would generate, with something left undone. */
  level: "error" | "warn";
  /** What is wrong and what to do. */
  text: string;
  /** The pad (its index in the plan) the problem is on. */
  pad?: number;
  side?: PadSide;
  /** A pad kind whose addition settles it. */
  addKind?: string;
}

export interface PadPlanInput {
  core: LayoutCell;
  pdk: Pdk;
  pads: PadRequest[];
  supply?: string;
  ground?: string;
  /** The chosen die in nm; the smallest when left out. */
  die?: { width: number; height: number };
  /** `pinApproaches(core, sizing.trackW)`; the reachability check is skipped without it. */
  approaches?: Map<string, PadSide[]>;
}

export interface PadPlan {
  issues: PadIssue[];
  /** The plan's sizes, or null when the package's ring cells cannot be sized (an issue says why). */
  sizing: PadRingSizing | null;
  preview: RingPreview | null;
}

const OPPOSITE: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };

/** The plan as the generator sizes it: a supply pad serving another domain than the rail is that domain's own pad. */
function generatorPads(pdk: Pdk, pads: PadRequest[], supply: string | undefined, ground: string | undefined): PadRequest[] {
  const kinds = pdk.layout?.padRing?.kinds ?? {};
  let domainKind: string | undefined;
  try {
    domainKind = domainPadKind(pdk);
  } catch {
    domainKind = undefined;
  }
  return pads.map((p) => {
    const k = kinds[p.kind];
    if (!k || (k.role !== "core-supply" && k.role !== "core-ground") || !p.net) return p;
    const rail = k.role === "core-supply" ? supply : ground;
    if (p.net === rail || !domainKind) {
      const { net: _n, ...rest } = p;
      return rest;
    }
    return { kind: domainKind, side: p.side, net: p.net };
  });
}

/**
 * The pad plan checked before Generate: every problem the generator would refuse (and what it
 * would leave undone), each with what to do, and the ring's preview. Never throws.
 */
export function padPlan(input: PadPlanInput): PadPlan {
  const { core, pdk, pads, approaches } = input;
  const info = chipFinishing(pdk);
  const pr = pdk.layout?.padRing;
  if (!pr) return { issues: [{ id: "no-pads", level: "error", text: info.padRingNote ?? "This package declares no pad library." }], sizing: null, preview: null };
  const issues: PadIssue[] = [];
  const domains = coreSupplies(core, { ...(input.supply ? { supply: input.supply } : {}), ...(input.ground ? { ground: input.ground } : {}) });
  const supply = input.supply || undefined, ground = input.ground || undefined;
  const ports = new Set(core.ports);
  const n = (i: number) => `Pad ${i + 1}`;

  if (!pads.length) issues.push({ id: "empty", level: "error", text: "The plan has no pads. Use Suggest for a pad per core port, or Add pad." });
  for (const req of info.required) {
    if (!pr.kinds[req] || pads.some((p) => p.kind === req)) continue;
    issues.push({ id: `required:${req}`, level: "error", text: `The ring needs at least one ${pr.kinds[req].label} pad. Add one on any side.`, addKind: req });
  }
  const needs = (role: PadRole) => pads.findIndex((p) => pr.kinds[p.kind]?.role === role);
  const wantSupply = !supply && needs("core-supply") >= 0, wantGround = !ground && needs("core-ground") >= 0;
  if (!supply || !ground) {
    const what = !supply && !ground ? "supply or ground" : !supply ? "supply" : "ground";
    issues.push({ id: "no-supply", level: wantSupply || wantGround ? "error" : "warn", text: `No core ${what} is chosen. Pick it under ${!supply && !ground ? "Core supply and Core ground" : !supply ? "Core supply" : "Core ground"}, or add supply pins in the schematic and generate the layout again.` });
  }

  const plan = generatorPads(pdk, pads, supply, ground);
  const reached = new Set<string>();
  const unreachable = (i: number, net: string, side: PadSide, what: string) => {
    if (!approaches) return;
    const sides = approaches.get(net) ?? [];
    if (sides.some((s) => s !== OPPOSITE[side])) return;
    issues.push({
      id: `reach:${i}:${net}`,
      level: "error",
      pad: i,
      text: sides.length
        ? `${n(i)} (${what}) is on the ${PAD_SIDE_NAMES[side]} side, and the core's ${net} pin can only be reached from the ${PAD_SIDE_NAMES[sides[0]]} side. Put the pad on the ${PAD_SIDE_NAMES[sides[0]]} side or a side next to it.`
        : `${n(i)} (${what}): the core's ${net} pin cannot be reached from outside the core. Move the pin to the core's edge, or clear a way out on its layer.`,
    });
  };
  plan.forEach((p, i) => {
    const k = pr.kinds[p.kind];
    if (!k) {
      issues.push({ id: `pad-kind:${i}`, level: "error", pad: i, text: `${n(i)}: the ${pr.library} library has no pad kind "${p.kind}". Pick one of its kinds in the Pad column.` });
      return;
    }
    const shown = pr.kinds[pads[i].kind] ?? k;
    const asked = pads[i];
    if ((shown.role === "core-supply" || shown.role === "core-ground") && asked.net && asked.net !== (shown.role === "core-supply" ? supply : ground)) {
      const list = shown.role === "core-supply" ? domains.supplies : domains.grounds;
      const word = shown.role === "core-supply" ? "supply" : "ground";
      if (!list.includes(asked.net)) issues.push({ id: `pad-domain:${i}`, level: "error", pad: i, text: `${n(i)} (${shown.label}) serves ${asked.net}, which is not one of the core's ${word} domains (${list.join(", ") || "none"}). Pick one of them for this pad.` });
      else if (k === shown) issues.push({ id: `pad-domain:${i}`, level: "error", pad: i, text: `${n(i)} (${shown.label}) serves ${asked.net}, and the ${pr.library} library has no pad that brings a second ${word} domain in. Use the ring's rail net for this pad.` });
    }
    (k.core ?? []).forEach((pin, j) => {
      const net = j === 0 ? p.nets?.[pin] ?? p.net : p.nets?.[pin];
      if (!net) {
        issues.push({ id: `pad-net:${i}:${pin}`, level: "error", pad: i, text: j === 0 ? `${n(i)} (${k.label}) carries no core net. Pick its net in the Core net column, or remove the pad.` : `${n(i)} (${k.label}) needs a core net on its pin ${pin}. Use a pad kind without that pin, or generate from the command line with nets.${pin}.` });
        return;
      }
      if (!ports.has(net)) {
        issues.push({ id: `pad-port:${i}:${pin}`, level: "error", pad: i, text: `${n(i)} (${k.label}): the core has no port ${net}. Pick one of its ports, or add a pin for ${net} to the core.` });
        return;
      }
      reached.add(net);
      if (!core.pins.some((q) => q.net === net)) {
        issues.push({ id: `pad-pin:${i}:${pin}`, level: "error", pad: i, text: `${n(i)} (${k.label}): the core has no pin for its net ${net}. Give ${net} a pin in the core's layout.` });
        return;
      }
      unreachable(i, net, p.side, k.label);
    });
    if (k.tie && (k.role === "core-supply" || k.role === "core-ground")) {
      const rail = k.role === "core-supply" ? supply : ground;
      if (!rail) return;
      if (!core.pins.some((q) => q.net === rail)) issues.push({ id: `pad-tie:${i}`, level: "warn", pad: i, text: `${n(i)} (${k.label}) cannot be tied to ${rail}: the core has no pin on it. Give ${rail} a pin in the core's layout.` });
      else unreachable(i, rail, p.side, k.label);
    }
  });
  for (const port of core.ports) {
    if (port === supply || port === ground || reached.has(port)) continue;
    const domain = domains.supplies.includes(port) ? "supply" : domains.grounds.includes(port) ? "ground" : null;
    if (domain) issues.push({ id: `domain:${port}`, level: "warn", text: `The core's ${domain} domain ${port} has no pad. Add a core ${domain} pad and pick ${port} for it.` });
  }

  let sizing: PadRingSizing | null = null;
  if (plan.every((p) => pr.kinds[p.kind])) {
    try {
      sizing = padRingSizing(core, pdk, plan, { ...(domains.supply ? { supply: domains.supply } : {}), ...(domains.ground ? { ground: domains.ground } : {}), ...(approaches ? { approaches } : {}) });
    } catch (e) {
      issues.push({ id: "package", level: "error", text: e instanceof Error ? e.message : String(e) });
    }
  }
  // A die no chip can have (0, past a reticle) is said first, and the preview drawn without it.
  const dieTooLarge = input.die ? dieSizeProblem(input.die.width, input.die.height) : null;
  if (dieTooLarge) {
    issues.push({ id: "die", level: "error", text: dieTooLarge });
    const { die: _refused, ...rest } = input;
    input = rest;
  }
  if (sizing && input.die) {
    const die = input.die;
    let sideOver = false;
    for (const side of PAD_SIDES) {
      const along = side === "S" || side === "N";
      const room = (along ? die.width : die.height) - sizing.frame;
      const need = sizing.need[side];
      if (need <= room) continue;
      sideOver = true;
      const count = plan.filter((p) => p.side === side).length;
      issues.push({ id: `side:${side}`, level: "error", side, text: `The ${PAD_SIDE_NAMES[side]} side of a ${umText(along ? die.width : die.height)} die has ${umText(Math.max(0, room))} for pads, and its ${count} pad${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} ${umText(need)}. Move pads to another side, or make the die ${along ? "width" : "height"} at least ${umText(need + sizing.frame)}.` });
    }
    const problem = sideOver ? null : padRingDieProblem(pdk, sizing, die);
    if (problem) issues.push({ id: "die", level: "error", text: problem.replace(/,? then generate again\.$/, ".") });
  }
  return { issues, sizing, preview: sizing ? ringPreview({ ...input, pads: plan }, sizing, issues, pads) : null };
}

/** How many of the issues stop Generate, and how many only warn. */
export function issueCounts(issues: PadIssue[]): { errors: number; warnings: number } {
  const errors = issues.filter((i) => i.level === "error").length;
  return { errors, warnings: issues.length - errors };
}

/** The worst problem on each pad, by its index. */
export function padLevels(issues: PadIssue[]): Map<number, { level: PadIssue["level"]; text: string }> {
  const out = new Map<number, { level: PadIssue["level"]; text: string }>();
  for (const i of issues) {
    if (i.pad === undefined) continue;
    const now = out.get(i.pad);
    if (!now) out.set(i.pad, { level: i.level, text: i.text });
    else out.set(i.pad, { level: now.level === "error" || i.level === "error" ? "error" : "warn", text: `${now.text} ${i.text}` });
  }
  return out;
}

// ---------- the ring's preview ----------

export interface PreviewPad {
  /** The pad's index in the plan (its row); -1 for a cell the ring adds itself. */
  index: number;
  side: PadSide;
  box: Box;
  role: PadRole | "link";
  /** What the pad is, for its tooltip. */
  title: string;
  net?: string;
  level?: PadIssue["level"];
  /** From the pad's core edge to the core pin of its net (die coordinates). */
  wire?: { x1: number; y1: number; x2: number; y2: number };
}

/** The ring drawn to scale: nm, the origin at the die's lower-left corner, y up. */
export interface RingPreview {
  die: { width: number; height: number };
  /** True when the die is the smallest that holds the plan (none chosen). */
  smallest: boolean;
  minDie: { width: number; height: number };
  core: Box;
  corners: Box[];
  pads: PreviewPad[];
  sides: Record<PadSide, { count: number; need: number; room: number; over: boolean }>;
}

function ringPreview(input: PadPlanInput, sizing: PadRingSizing, issues: PadIssue[], asked: PadRequest[]): RingPreview {
  const { core, pdk, pads } = input;
  const pr = pdk.layout!.padRing!;
  const cells = pdk.layout?.cells ?? {};
  const heightOf = (cell: string) => {
    const b = cells[cell]?.bbox;
    return b ? Math.abs(b[3] - b[1]) : pr.depth;
  };
  const widthOf = (cell: string) => {
    const b = cells[cell]?.bbox;
    return b ? Math.abs(b[2] - b[0]) : pr.site;
  };
  // A chosen die is drawn as chosen (pads that do not fit run over it); it is at least a frame with one site.
  const floor = sizing.frame + sizing.site;
  const die = input.die ? { width: Math.max(input.die.width, floor), height: Math.max(input.die.height, floor) } : { ...sizing.minDie };
  const edge = pr.edge, lo = sizing.lo;
  const cb = core.bbox;
  // Where the generator puts it: each side keeps its routing channel, the rest is shared evenly.
  const coreBox: Box = padRingCoreBox(sizing, die, cb);
  // The corner cell's width lies along the side that starts at it, its height along the side that ends at it.
  const cw = lo.S, ch = lo.N;
  const corners: Box[] = [
    { x1: edge, y1: edge, x2: edge + cw, y2: edge + ch },
    { x1: die.width - edge - ch, y1: edge, x2: die.width - edge, y2: edge + cw },
    { x1: die.width - edge - cw, y1: die.height - edge - ch, x2: die.width - edge, y2: die.height - edge },
    { x1: edge, y1: die.height - edge - cw, x2: edge + ch, y2: die.height - edge },
  ];
  const levels = padLevels(issues);
  const sides = {} as RingPreview["sides"];
  const out: PreviewPad[] = [];
  for (const side of PAD_SIDES) {
    const along = side === "S" || side === "N";
    const room = (along ? die.width : die.height) - sizing.frame;
    const list: { index: number; w: number; h: number; link?: string }[] = [
      ...pads.map((p, index) => ({ p, index })).filter((x) => x.p.side === side).map((x) => ({ index: x.index, w: sizing.padW[x.index], h: heightOf(pr.kinds[x.p.kind].cell) })),
      ...(side === sizing.linkSide ? sizing.links.map((id) => ({ index: -1, w: widthOf(id), h: heightOf(id), link: id })) : []),
    ];
    const need = sizing.need[side];
    const over = need > room;
    sides[side] = { count: list.filter((x) => x.index >= 0).length, need, room, over };
    // Pads that do not fit are still drawn, evenly, so the side shows as crowded.
    const starts = over ? list.map((x, j) => (room * (j + 0.5)) / list.length - x.w / 2) : spreadOnSide(room, list.map((x) => x.w), sizing.gap, sizing.site);
    list.forEach((x, j) => {
      const s = edge + lo[side] + starts[j];
      const box: Box =
        side === "S" ? { x1: s, x2: s + x.w, y1: edge, y2: edge + x.h }
        : side === "N" ? { x1: s, x2: s + x.w, y1: die.height - edge - x.h, y2: die.height - edge }
        : side === "W" ? { y1: s, y2: s + x.w, x1: edge, x2: edge + x.h }
        : { y1: s, y2: s + x.w, x1: die.width - edge - x.h, x2: die.width - edge };
      if (x.link) {
        out.push({ index: -1, side, box, role: "link", title: `${cells[x.link]?.structure ?? x.link}: joins the ring's rails (placed by the generator)` });
        return;
      }
      const p = pads[x.index];
      const k = pr.kinds[p.kind];
      const shown = pr.kinds[asked[x.index]?.kind] ?? k;
      const net = p.net ?? (shown.role === "core-supply" ? input.supply : shown.role === "core-ground" ? input.ground : undefined) ?? undefined;
      const level = levels.get(x.index);
      const pin = net ? core.pins.find((q) => q.net === net) : undefined;
      const mid = { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 };
      const from = side === "S" ? { x: mid.x, y: box.y2 } : side === "N" ? { x: mid.x, y: box.y1 } : side === "W" ? { x: box.x2, y: mid.y } : { x: box.x1, y: mid.y };
      out.push({
        index: x.index,
        side,
        box,
        role: shown.role,
        title: `Pad ${x.index + 1} · ${shown.label}${net ? ` · ${net}` : ""} · ${PAD_SIDE_NAMES[side]}${level ? `\n${level.text}` : ""}`,
        ...(net ? { net } : {}),
        ...(level ? { level: level.level } : {}),
        ...(pin ? { wire: { x1: from.x, y1: from.y, x2: coreBox.x1 + (pin.x1 + pin.x2) / 2 - cb.x1, y2: coreBox.y1 + (pin.y1 + pin.y2) / 2 - cb.y1 } } : {}),
      });
    });
  }
  return { die, smallest: !input.die, minDie: { ...sizing.minDie }, core: coreBox, corners, pads: out, sides };
}

/** "1000 × 900 µm" for a die in nm. */
export function dieText(die: { width: number; height: number }): string {
  const v = (nm: number) => (nm / 1000).toFixed(3).replace(/\.?0+$/, "");
  return `${v(die.width)} × ${v(die.height)} µm`;
}

export const PAD_ROLE_LABELS: Record<PadRole, string> = { signal: "Signal", "core-supply": "Core supply", "core-ground": "Core ground", "io-supply": "I/O supply", "io-ground": "I/O ground" };

/** The roles the plan uses, in legend order, with how many pads each has. */
export function roleLegend(pads: PreviewPad[]): { role: PadRole; label: string; count: number }[] {
  return (Object.keys(PAD_ROLE_LABELS) as PadRole[]).map((role) => ({ role, label: PAD_ROLE_LABELS[role], count: pads.filter((p) => p.role === role).length })).filter((x) => x.count > 0);
}

// ---------- a harness's pin list ----------

export type HarnessPinView = "analog" | "connected" | "all";

export interface HarnessPinList {
  /** The pins to list, in the frame's order: the view's, narrowed by the search. */
  rows: string[];
  /** How many pins each view holds (before the search). */
  counts: Record<HarnessPinView, number>;
  /** The views worth offering: "analog" only when the frame has analog pins beside others. */
  views: HarnessPinView[];
}

/**
 * The pins of a harness to list: analog pins, wired pins or all of them, narrowed to those whose
 * name or core net contains every word of `query` (case ignored).
 */
export function harnessPinList(info: Pick<HarnessInfo, "analogPins" | "otherPins">, connections: Record<string, string>, view: HarnessPinView, query = ""): HarnessPinList {
  const all = [...info.analogPins, ...info.otherPins];
  const connected = all.filter((p) => !!connections[p]);
  const counts = { analog: info.analogPins.length, connected: connected.length, all: all.length };
  const views: HarnessPinView[] = info.analogPins.length && info.otherPins.length ? ["analog", "connected", "all"] : ["connected", "all"];
  const base = view === "analog" && views.includes("analog") ? info.analogPins : view === "connected" ? connected : all;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = words.length ? base.filter((p) => words.every((w) => p.toLowerCase().includes(w) || (connections[p] ?? "").toLowerCase().includes(w))) : base;
  return { rows, counts, views };
}

/** The view a harness's pin list opens on: the analog pins, unless a pin outside them is wired (then the wired ones). */
export function defaultHarnessPinView(info: Pick<HarnessInfo, "analogPins" | "otherPins">, connections: Record<string, string>): HarnessPinView {
  if (!info.analogPins.length || !info.otherPins.length) return "all";
  return Object.keys(connections).some((p) => connections[p] && !info.analogPins.includes(p)) ? "connected" : "analog";
}

export const HARNESS_VIEW_LABELS: Record<HarnessPinView, string> = { analog: "Analog", connected: "Connected", all: "All" };

// ---------- editing the plan ----------

/** The pad next to pad `i` on its own side (`d` -1 earlier, 1 later), or -1 at the side's end. */
export function sideNeighbour(pads: PadRequest[], i: number, d: -1 | 1): number {
  for (let j = i + d; j >= 0 && j < pads.length; j += d) if (pads[j].side === pads[i].side) return j;
  return -1;
}

/** Pad `i` one place earlier or later along its side: it changes places with its neighbour on that side. */
export function movePadOnSide(pads: PadRequest[], i: number, d: -1 | 1): PadRequest[] {
  const j = pads[i] ? sideNeighbour(pads, i, d) : -1;
  if (j < 0) return pads;
  const next = [...pads];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}
