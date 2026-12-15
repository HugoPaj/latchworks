// Correlation of the built-in DRC, LVS and PEX against the tools designers trust (Magic,
// KLayout, Netgen). Pure: the broken layouts the comparison injects, the Magic extraction
// script for the PEX reference, how a run is judged, and the Markdown table. Running the
// tools is tools/correlation.ts; nothing here names a PDK.

import type { Box, DrcViolation, LayerName, LayoutCell, LayoutRect } from "./layout.ts";
import type { Circuit } from "./netlist.ts";
import type { PexResult } from "./pex.ts";
import { joinProbeNets } from "./chip-parts.ts";
import { layoutCoreOrSelf } from "./layout-core.ts";

// ---------- broken layouts ----------

export type DrcFault = "spacing" | "width" | "enclosure";
export type LvsFault = "missing device" | "shorted net" | "resized device";

export interface InjectedDrc {
  layout: LayoutCell;
  /** The built-in rule the fault breaks. */
  rule: DrcViolation["rule"];
  layer: LayerName;
  /** Where the fault is, in nm. */
  where: Box;
}

const snap = (v: number, grid: number) => Math.round(v / grid) * grid;

/**
 * The layout with one design-rule error drawn above it, clear of everything else:
 * two metal-1 wires of different nets too close, a metal-1 wire too narrow, or a via whose
 * routing layer below or above does not enclose it as the rules ask.
 */
export function injectDrcFault(layout: LayoutCell, fault: DrcFault): InjectedDrc {
  const r = layout.rules;
  const grid = r.grid ?? 5;
  const lam = layout.lambda;
  const w1 = r.minWidth.MET1 ?? 3 * lam;
  const s1 = r.minSpacing.MET1 ?? 3 * lam;
  const x0 = snap(layout.bbox.x1, grid);
  const y0 = snap(layout.bbox.y2 + Math.max(20 * lam, 4 * s1, 2000), grid);
  const len = snap(Math.max(40 * lam, 4000), grid);
  const rect = (id: string, layer: LayerName, x1: number, y1: number, x2: number, y2: number, net: string): LayoutRect => ({ id, layer, x1, y1, x2, y2, net, role: "user" });
  let shapes: LayoutRect[];
  let where: Box;
  let rule: DrcViolation["rule"];
  let layer: LayerName = "MET1";
  if (fault === "spacing") {
    const h = snap(Math.max(2 * w1, 4 * lam), grid);
    const gap = Math.max(grid, snap(s1 / 3, grid));
    shapes = [rect("fault_a", "MET1", x0, y0, x0 + len, y0 + h, "fault_a"), rect("fault_b", "MET1", x0, y0 + h + gap, x0 + len, y0 + 2 * h + gap, "fault_b")];
    where = { x1: x0, y1: y0 + h, x2: x0 + len, y2: y0 + h + gap };
    rule = "spacing";
  } else if (fault === "width") {
    const narrow = Math.max(grid, snap(w1 / 2, grid));
    shapes = [rect("fault_w", "MET1", x0, y0, x0 + len, y0 + narrow, "fault_w")];
    where = { x1: x0, y1: y0, x2: x0 + len, y2: y0 + narrow };
    rule = "width";
  } else {
    // A via1 cut whose pad on the layer that must enclose it most is exactly as wide as the
    // cut (no enclosure on its sides) and short of the end enclosure above and below; the
    // other layer encloses it generously.
    const enc = r.minEnclosure.filter((e) => e.inner === "VIA1" && !e.only).sort((a, b) => Math.max(b.value, b.ends ?? 0) - Math.max(a.value, a.ends ?? 0))[0];
    const tight: LayerName = enc?.outer[0] ?? "MET1";
    const loose: LayerName = tight === "MET1" ? "MET2" : "MET1";
    const cut = r.cutSize?.VIA1 ?? r.minWidth.VIA1 ?? 2 * lam;
    const pad = snap(Math.max(4 * cut, 2000), grid);
    const cx = x0 + pad, cy = y0 + pad;
    const end = Math.max(0, snap((enc ? Math.max(enc.value, enc.ends ?? 0) : 0) / 2, grid));
    shapes = [
      rect("fault_v", "VIA1", cx, cy, cx + cut, cy + cut, "fault_v"),
      rect("fault_tight", tight, cx, cy - end, cx + cut, cy + cut + end, "fault_v"),
      rect("fault_loose", loose, cx - pad, cy - pad, cx + cut + pad, cy + cut + pad, "fault_v"),
    ];
    where = { x1: cx, y1: cy, x2: cx + cut, y2: cy + cut };
    rule = "enclosure";
    layer = "VIA1";
  }
  const all = [...layout.shapes, ...shapes];
  const bbox = { x1: Math.min(layout.bbox.x1, ...shapes.map((s) => s.x1)), y1: Math.min(layout.bbox.y1, ...shapes.map((s) => s.y1)), x2: Math.max(layout.bbox.x2, ...shapes.map((s) => s.x2)), y2: Math.max(layout.bbox.y2, ...shapes.map((s) => s.y2)) };
  return { layout: { ...layout, shapes: all, bbox }, rule, layer, where };
}

/** The layout without one device: its shapes are gone, its routes stay. */
export function removeDevice(layout: LayoutCell, device: string): LayoutCell {
  return {
    ...layout,
    shapes: layout.shapes.filter((s) => s.device !== device),
    devices: layout.devices.filter((d) => d.id !== device),
    terminals: layout.terminals.filter((t) => t.device !== device),
  };
}

/** The layout with a bridge between two pins of different nets, drawn on the pins' layer. */
export function shortNets(layout: LayoutCell): { layout: LayoutCell; nets: [string, string] } | null {
  const pins = layout.pins;
  for (let i = 0; i < pins.length; i++) {
    for (let j = i + 1; j < pins.length; j++) {
      const a = pins[i], b = pins[j];
      if (a.net === b.net || a.layer !== b.layer) continue;
      const layer = a.layer;
      const w = layout.rules.minWidth[layer] ?? 3 * layout.lambda;
      const ax = (a.x1 + a.x2) / 2, ay = (a.y1 + a.y2) / 2, bx = (b.x1 + b.x2) / 2, by = (b.y1 + b.y2) / 2;
      const grid = layout.rules.grid ?? 5;
      const h = { x1: snap(Math.min(ax, bx) - w / 2, grid), y1: snap(ay - w / 2, grid), x2: snap(Math.max(ax, bx) + w / 2, grid), y2: snap(ay + w / 2, grid) };
      const v = { x1: snap(bx - w / 2, grid), y1: snap(Math.min(ay, by) - w / 2, grid), x2: snap(bx + w / 2, grid), y2: snap(Math.max(ay, by) + w / 2, grid) };
      const bridge: LayoutRect[] = [
        { id: "short_h", layer, ...h, net: a.net, role: "user" },
        { id: "short_v", layer, ...v, net: b.net, role: "user" },
      ];
      return { layout: { ...layout, shapes: [...layout.shapes, ...bridge] }, nets: [a.net, b.net] };
    }
  }
  return null;
}

/** The schematic with one transistor's width scaled, the layout left as it was. */
export function resizeSchematicDevice(circuit: Circuit, device: string, factor = 1.5): Circuit {
  return {
    ...circuit,
    instances: circuit.instances.map((i) => {
      if (i.id !== device || !("device" in i)) return i;
      const w = i.params?.w;
      return { ...i, params: { ...(i.params ?? {}), w: w === undefined ? factor : Math.round(w * factor * 1000) / 1000 } };
    }),
  };
}

/**
 * The schematic restricted to what the layout contains: parts the generator does not lay out
 * (ideal R, C, L, current sources, behavioural models) are left out, so Netgen compares the
 * same devices the built-in LVS does. Current probes go too: the generator draws no wire for
 * them, so the nets on either side stay apart in the layout (Netgen would merge them).
 * Voltage sources and ports stay; the LVS netlister drops them.
 */
export function laidOutCircuit(circuit: Circuit, layout: LayoutCell): Circuit {
  // The core of a chip or harness; its devices and the blocks it places as cells.
  const core = layoutCoreOrSelf(layout);
  const laid = new Set([...core.devices.map((d) => d.id), ...(core.refs ?? []).map((r) => r.id)]);
  // A loop probe is a wire in the layout: its two nets are one there, so they are one here too.
  const joined = joinProbeNets(circuit);
  return { ...joined, instances: joined.instances.filter((i) => laid.has(i.id) || "source" in i || "port" in i) };
}

// ---------- PEX reference ----------

export const MAGIC_PEX_OUT = "pex.spice";

/** Magic script: extract the layout with every capacitance kept, as SPICE. */
export function magicPexScript(cell: string): string {
  return [`gds read ${cell}.gds`, `load ${cell}`, "select top cell", "extract all", "ext2spice cthresh 0", "ext2spice rthresh infinite", `ext2spice -o ${MAGIC_PEX_OUT}`, "quit -noprompt", ""].join("\n");
}

const SPICE_SCALE: Record<string, number> = { f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, a: 1e-18, m: 1e-3 };

function spiceValue(tok: string): number | null {
  const m = /^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)([a-z]*)$/i.exec(tok.trim());
  if (!m) return null;
  const unit = m[2].toLowerCase();
  const scale = unit.startsWith("meg") ? 1e6 : (SPICE_SCALE[unit[0] ?? ""] ?? 1);
  return Number(m[1]) * scale;
}

/** Ground names: the reference every other net's capacitance is measured against. */
const isGround = (net: string, ground: string) => net === ground || net === "0" || /^(vsubs|sub|substrate|gnd!?)$/i.test(net);

/** Total capacitance on each net (to ground and to every other net), in F, from Magic's ext2spice output. */
export function parseMagicCaps(spice: string, ground = "0"): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of spice.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (!/^C/i.test(f[0] ?? "") || f.length < 4) continue;
    const c = spiceValue(f[3]);
    if (c === null) continue;
    for (const net of [f[1], f[2]]) if (!isGround(net, ground)) out.set(net, (out.get(net) ?? 0) + c);
  }
  return out;
}

/** The same total from the built-in extraction: capacitance to ground plus every coupling capacitor on the net. */
export function builtinNetCaps(pex: Pick<PexResult, "nets" | "coupling">, ground = "0"): Map<string, number> {
  const out = new Map<string, number>();
  for (const n of pex.nets) if (!isGround(n.net, ground)) out.set(n.net, (out.get(n.net) ?? 0) + n.c);
  for (const c of pex.coupling) for (const net of [c.a, c.b]) if (!isGround(net, ground)) out.set(net, (out.get(net) ?? 0) + c.c);
  return out;
}

const pairKey = (a: string, b: string) => (a < b ? `${a} / ${b}` : `${b} / ${a}`);

/** Coupling between every two nets (neither of them ground), in F, from Magic's ext2spice output; keyed "a / b", sorted. */
export function parseMagicCoupling(spice: string, ground = "0"): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of spice.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (!/^C/i.test(f[0] ?? "") || f.length < 4 || f[1] === f[2] || isGround(f[1], ground) || isGround(f[2], ground)) continue;
    const c = spiceValue(f[3]);
    if (c === null) continue;
    const k = pairKey(f[1], f[2]);
    out.set(k, (out.get(k) ?? 0) + c);
  }
  return out;
}

/** The same from the built-in extraction's coupling capacitors. */
export function builtinCoupling(pex: Pick<PexResult, "coupling">, ground = "0"): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of pex.coupling) {
    if (c.a === c.b || isGround(c.a, ground) || isGround(c.b, ground)) continue;
    const k = pairKey(c.a, c.b);
    out.set(k, (out.get(k) ?? 0) + c.c);
  }
  return out;
}

/**
 * Built-in vs reference coupling for every pair of nets the reference couples by at least
 * `minF` (smaller couplings are left out: a few aF either way say nothing), with the ratio.
 */
export function compareCoupling(builtin: Map<string, number>, reference: Map<string, number>, tolerance: { lo: number; hi: number }, minF: number): CapRatio[] {
  const pairs = [...reference.keys()].filter((k) => reference.get(k)! >= minF).sort();
  return pairs.map((net) => {
    const b = builtin.get(net) ?? 0, r = reference.get(net)!;
    const ratio = b / r;
    return { net, builtin: b, reference: r, ratio, within: ratio >= tolerance.lo && ratio <= tolerance.hi };
  });
}

export interface CapRatio {
  net: string;
  builtin: number;
  reference: number;
  /** built-in / reference; null when the reference has no capacitance on the net. */
  ratio: number | null;
  within: boolean;
}

/** Built-in vs reference capacitance on every net both know, with the ratio and whether it is within [lo, hi]. */
export function compareCaps(builtin: Map<string, number>, reference: Map<string, number>, tolerance: { lo: number; hi: number }): CapRatio[] {
  const nets = [...builtin.keys()].filter((n) => reference.has(n)).sort();
  return nets.map((net) => {
    const b = builtin.get(net)!, r = reference.get(net)!;
    const ratio = r > 0 ? b / r : null;
    return { net, builtin: b, reference: r, ratio, within: ratio !== null && ratio >= tolerance.lo && ratio <= tolerance.hi };
  });
}

// ---------- judging ----------

export interface DeckOutcome {
  /** "Magic DRC", "KLayout DRC", "Netgen LVS", "Magic PEX". */
  name: string;
  /** "ran"; "missing": the program or deck is not installed; "failed": it stopped with an error; "none": the PDK has no deck for it. */
  status: "ran" | "missing" | "failed" | "none";
  clean?: boolean;
  count?: number;
  /** For an injected DRC fault: a finding overlaps it. */
  located?: boolean;
  detail?: string;
  /**
   * The built-in verdict this reference is compared with, when it is not the row's own: Netgen
   * against the whole chip schematic is compared with the built-in LVS's whole verdict (which
   * counts the schematic parts that have no layout), not with its laid-out-devices match.
   */
  against?: { clean: boolean; count?: number };
}

const touches = (a: Box, b: Box, margin: number) => a.x1 <= b.x2 + margin && b.x1 <= a.x2 + margin && a.y1 <= b.y2 + margin && b.y1 <= a.y2 + margin;

/** Whether any finding's box overlaps the injected fault (within `margin` nm). */
export function locatesFault(findings: { bbox?: Box }[], where: Box, margin = 200): boolean {
  return findings.some((f) => !!f.bbox && touches(f.bbox, where, margin));
}

export type Outcome = "agree" | "differs" | "expected difference" | "known difference" | "no reference";

export interface CorrelationRow {
  pdk: string;
  circuit: string;
  check: "DRC" | "LVS" | "PEX";
  /** "as generated", or the fault injected. */
  variant: string;
  /** Devices in the layout whose generated shape is a placeholder, not foundry-proven. */
  placeholders: string[];
  builtin: { clean?: boolean; count?: number; located?: boolean; detail?: string; /** LVS: schematic parts inside the cell with no layout. */ unlaid?: number };
  references: DeckOutcome[];
  /** PEX only: per-net ratios against the reference. */
  caps?: CapRatio[];
  /** PEX only: per pair of nets, the coupling ratio against the reference (`CapRatio.net` is "a / b"). */
  coupling?: CapRatio[];
  outcome: Outcome;
  note?: string;
}

/** A disagreement understood and accepted for now, keyed by pdk/circuit/check/variant/reference. */
export interface KnownDifference {
  pdk: string;
  circuit: string;
  check: CorrelationRow["check"];
  variant: string;
  reference: string;
  why: string;
}

const knownKey = (k: { pdk: string; circuit: string; check: string; variant: string; reference: string }) => `${k.pdk}|${k.circuit}|${k.check}|${k.variant}|${k.reference}`;

/** Does this reference agree with the built-in check on this row? null when it did not run. */
export function referenceAgrees(row: Pick<CorrelationRow, "check" | "variant" | "builtin" | "caps" | "coupling">, ref: DeckOutcome): boolean | null {
  if (ref.status !== "ran") return null;
  if (row.check === "PEX") return !!row.caps?.length && row.caps.every((c) => c.within) && (row.coupling ?? []).every((c) => c.within);
  if (ref.clean !== (ref.against ?? row.builtin).clean) return false;
  // An injected DRC fault: both must point at it.
  if (row.check === "DRC" && row.variant !== "as generated") return !!ref.located && !!row.builtin.located;
  return true;
}

/** Decides each row's outcome: agreement, an expected difference (placeholder devices), a listed known difference, or a new disagreement. */
export function judgeRow(row: Omit<CorrelationRow, "outcome" | "note">, known: KnownDifference[] = []): CorrelationRow {
  const ran = row.references.filter((r) => r.status === "ran");
  if (!ran.length) return { ...row, outcome: "no reference", note: row.references.map((r) => `${r.name}: ${r.detail ?? r.status}`).join("; ") || "No reference tool for this check on this PDK." };
  const differing = ran.filter((r) => referenceAgrees(row, r) === false);
  if (!differing.length) return { ...row, outcome: "agree" };
  if (row.placeholders.length) return { ...row, outcome: "expected difference", note: `Placeholder geometry (${row.placeholders.join(", ")}) is not the foundry's device, so the decks are expected to differ.` };
  const keys = new Set(known.map(knownKey));
  const listed = differing.filter((r) => keys.has(knownKey({ ...row, reference: r.name })));
  if (listed.length === differing.length) {
    const why = [...new Set(listed.map((r) => known.find((k) => knownKey(k) === knownKey({ ...row, reference: r.name }))!.why))];
    return { ...row, outcome: "known difference", note: why.join(" ") };
  }
  return { ...row, outcome: "differs", note: `Disagrees with ${differing.filter((r) => !listed.includes(r)).map((r) => r.name).join(", ")}.` };
}

/** Why the run should fail: every new disagreement, and every known difference that no longer happens. */
export function correlationFailures(rows: CorrelationRow[], known: KnownDifference[] = []): string[] {
  const out: string[] = [];
  for (const r of rows) if (r.outcome === "differs") out.push(`${r.pdk} ${r.circuit} ${r.check} (${r.variant}): ${r.note} Fix the built-in check, or list the difference with its reason in KNOWN_DIFFERENCES (tools/correlation.ts).`);
  for (const k of known) {
    const row = rows.find((r) => r.pdk === k.pdk && r.circuit === k.circuit && r.check === k.check && r.variant === k.variant);
    if (!row) continue;
    const ref = row.references.find((x) => x.name === k.reference);
    if (ref && ref.status === "ran" && referenceAgrees(row, ref)) out.push(`${k.pdk} ${k.circuit} ${k.check} (${k.variant}): ${k.reference} now agrees; remove it from KNOWN_DIFFERENCES (tools/correlation.ts).`);
  }
  return out;
}

// ---------- the table ----------

export interface CorrelationReport {
  date: string;
  tools: { name: string; version: string | null }[];
  pdks: { id: string; version: string }[];
  tolerance: { lo: number; hi: number };
  /** Per-pair coupling: the tolerance, and the smallest reference coupling compared (F). */
  coupling?: { lo: number; hi: number; minF: number };
  rows: CorrelationRow[];
  /** Tools that were not installed, so their columns could not be filled. */
  missing: string[];
}

const fF = (c: number) => `${(c * 1e15).toFixed(2)}`;

function cellFor(row: CorrelationRow, ref: DeckOutcome | undefined): string {
  if (!ref) return "–";
  if (ref.status === "none") return "no reference";
  if (ref.status !== "ran") return ref.status === "missing" ? "not installed" : "failed";
  if (row.check === "PEX") {
    const ratios = (row.caps ?? []).map((c) => c.ratio).filter((x): x is number => x !== null);
    if (!ratios.length) return "no common nets";
    const pairs = (row.coupling ?? []).map((c) => c.ratio).filter((x): x is number => x !== null);
    return `${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)}${pairs.length ? `; coupling ${Math.min(...pairs).toFixed(2)}–${Math.max(...pairs).toFixed(2)} (${pairs.length} pair${pairs.length > 1 ? "s" : ""})` : ""}`;
  }
  if (row.check === "LVS") return ref.clean ? "match" : `mismatch${ref.count ? ` (${ref.count})` : ""}`;
  const base = ref.clean ? "clean" : `${ref.count ?? "?"} found`;
  return row.variant === "as generated" ? base : `${base}, ${ref.located ? "at the fault" : "not at the fault"}`;
}

function builtinCell(row: CorrelationRow): string {
  const b = row.builtin;
  if (row.check === "PEX") return b.detail ?? "";
  if (row.check === "LVS") return `${b.clean ? "match" : `mismatch${b.count ? ` (${b.count})` : ""}`}${b.unlaid ? `; ${b.unlaid} part${b.unlaid > 1 ? "s" : ""} without layout` : ""}`;
  const base = b.clean ? "clean" : `${b.count ?? "?"} found`;
  return row.variant === "as generated" ? base : `${base}, ${b.located ? "at the fault" : "not at the fault"}`;
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  agree: "agree",
  differs: "**DIFFERS**",
  "expected difference": "expected difference",
  "known difference": "known difference",
  "no reference": "no reference",
};

function table(rows: CorrelationRow[], refs: string[], head: string): string[] {
  const out = [`| PDK | Circuit | Variant | Built-in | ${refs.join(" | ")} | Outcome | Note |`, `|${" --- |".repeat(refs.length + 6)}`];
  for (const r of rows) {
    const cells = refs.map((name) => cellFor(r, r.references.find((x) => x.name === name)));
    out.push(`| ${r.pdk} | ${r.circuit}${r.placeholders.length ? " †" : ""} | ${r.variant} | ${builtinCell(r)} | ${cells.join(" | ")} | ${OUTCOME_TEXT[r.outcome]} | ${(r.note ?? "").replace(/\|/g, "/")} |`);
  }
  return [`### ${head}`, "", ...out, ""];
}

/** The published table: summary, then one section per check, then every per-net PEX ratio. */
export function renderCorrelationMarkdown(rep: CorrelationReport): string {
  const count = (o: Outcome) => rep.rows.filter((r) => r.outcome === o).length;
  const drc = rep.rows.filter((r) => r.check === "DRC");
  const lvs = rep.rows.filter((r) => r.check === "LVS");
  const pex = rep.rows.filter((r) => r.check === "PEX");
  const refsOf = (rows: CorrelationRow[]) => [...new Set(rows.flatMap((r) => r.references.map((x) => x.name)))];
  const lines = [
    "# Correlation: built-in checks vs Magic, KLayout and Netgen",
    "",
    "<!-- Generated by `node tools/correlation.ts`; do not edit by hand. -->",
    "",
    `Generated ${rep.date} by \`node tools/correlation.ts\` on ${rep.pdks.map((p) => `${p.id} ${p.version}`).join(", ")}.`,
    `Reference tools: ${rep.tools.map((t) => `${t.name} ${t.version ?? "(not installed)"}`).join(", ")}.`,
    "",
    "Every starter circuit is laid out by the built-in generator and checked twice: by the built-in",
    "DRC, LVS and PEX, and by the PDK's own decks in the tools foundries and designers use. Deliberately",
    "broken layouts (spacing, width, enclosure, a missing device, a shorted net, a resized device)",
    "check that both sides catch the same faults, in the same place.",
    "",
    `**Summary:** ${count("agree")} agree, ${count("differs")} differ, ${count("known difference")} known differences, ${count("expected difference")} expected differences (placeholder devices), ${count("no reference")} without a reference tool.`,
    ...(rep.missing.length ? ["", `**Not installed when this ran:** ${rep.missing.join(", ")}; their columns say so.`] : []),
    "",
    "How to read it:",
    "",
    "- **DRC**: number of violations each checker reports. For an injected fault, whether a finding lies on it.",
    "- **LVS**: *Netgen LVS* (Magic extraction, Netgen comparison) and *KLayout LVS* (the PDK's KLayout LVS deck) compare",
    "  the extracted layout with the schematic restricted to the devices the generator lays out, against the built-in device",
    "  match. *…, schematic as drawn* compares it with the whole chip schematic (the testbench left out: sources, probes, and",
    "  loads marked off-chip), against the built-in LVS's whole verdict, which is not a match while a part inside the cell",
    "  (an ideal R, C, L or op-amp) has no layout. Every column is counted.",
    "- Injected faults are drawn on the first routing layers (`MET1` is local interconnect on SKY130, metal 1 elsewhere).",
    `- **PEX**: built-in total capacitance per net (to ground plus coupling) divided by Magic's extraction`,
    `  (\`extract all; ext2spice cthresh 0\`), min–max over the nets. Tolerance: ${rep.tolerance.lo}–${rep.tolerance.hi}. Magic reports diffusion`,
    "  junction capacitance as device parameters, not capacitors, so only wiring capacitance is in its totals.",
    ...(rep.coupling
      ? [
          `  After the totals, the coupling between each pair of nets Magic couples by at least ${(rep.coupling.minF * 1e15).toFixed(1)} fF, built-in / Magic`,
          `  (tolerance ${rep.coupling.lo}–${rep.coupling.hi}): sidewall, overlap and side-overlap (fringe) capacitance between nets.`,
        ]
      : []),
    "  Wire resistance (`ext2spice rthresh infinite`) is not correlated against Magic or KLayout here.",
    "- **†**: the layout holds devices whose generated shape is a placeholder, not the foundry's cell",
    "  (the devices a package does not mark `signoff: true`; its `signoffNote` says why for each), so differences there are expected.",
    "- **known difference**: understood and listed with its reason in `KNOWN_DIFFERENCES` (tools/correlation.ts); the run fails if one goes away, so the list stays true.",
    "- **no reference**: the PDK ships no deck for that tool (GF180MCU has KLayout DRC and LVS decks only, so no Magic DRC or Netgen LVS; SKY130 declares no KLayout LVS deck).",
    "",
    "The run exits non-zero when a verdict differs or a capacitance ratio leaves the tolerance on a foundry-proven layout",
    "and the difference is not listed.",
    "",
    ...table(drc, refsOf(drc), "DRC"),
    ...table(lvs, refsOf(lvs), "LVS"),
    ...table(pex, refsOf(pex), "PEX (ratio built-in / Magic)"),
    "### PEX per net",
    "",
    "| PDK | Circuit | Net | Built-in (fF) | Magic (fF) | Ratio |",
    "| --- | --- | --- | --- | --- | --- |",
    ...pex.flatMap((r) => (r.caps ?? []).map((c) => `| ${r.pdk} | ${r.circuit}${r.placeholders.length ? " †" : ""} | ${c.net} | ${fF(c.builtin)} | ${fF(c.reference)} | ${c.ratio === null ? "n/a" : c.ratio.toFixed(2)}${c.within ? "" : " **out of tolerance**"} |`)),
    "",
    ...(pex.some((r) => r.coupling?.length)
      ? [
          "### PEX coupling per pair of nets",
          "",
          "| PDK | Circuit | Nets | Built-in (fF) | Magic (fF) | Ratio |",
          "| --- | --- | --- | --- | --- | --- |",
          ...pex.flatMap((r) => (r.coupling ?? []).map((c) => `| ${r.pdk} | ${r.circuit}${r.placeholders.length ? " †" : ""} | ${c.net} | ${fF(c.builtin)} | ${fF(c.reference)} | ${c.ratio === null ? "n/a" : c.ratio.toFixed(2)}${c.within ? "" : " **out of tolerance**"} |`)),
          "",
        ]
      : []),
  ];
  return lines.join("\n");
}
