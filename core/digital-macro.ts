// Opaque hardened digital macros: the frozen `macros/<cell>/` contract (manifest, canonical
// content hash), the import of a macro hardened elsewhere (M0.5), whether it can simulate
// behaviourally, the live-session distribution rule (which peer may regenerate, what blocks
// sign-off), and the lightweight placement record a parent layout keeps instead of the macro's
// geometry. See docs/digital-foundry-flow.md.
//
// Pure: no Node, no DOM, no package names. `core/digital-macro-node.ts` reads and writes the folder.

import { GDS_RECORD, readGds, validateGds } from "./gds.ts";
import { parseLef, parseLiberty, type LefDirection, type LefMacro, type LefUse } from "./macro-char.ts";
import { parseVerilog, type ParsedVerilog } from "./verilog.ts";
import { sha256Hex, sha256HexText } from "./sha256.ts";
import type { Box } from "./layout-types.ts";
import { isPinnedYosys } from "./addons.ts";

export { sha256Hex, sha256HexText };

/** The manifest format's version; a reader refuses a newer one. */
export const MACRO_SCHEMA_VERSION = 1;

/** What a macro was made with: two peers regenerate the same bytes only when all of it matches. */
export interface MacroToolchain {
  appVersion: string;
  /**
   * The Yosys it was synthesised with: a WebAssembly Yosys's content hash (`wasmContentSha256`:
   * the same for the add-on and the bundled copy of one release), `native:<version>` for a native
   * Yosys, null for a macro hardened elsewhere. Only a content hash lets another computer regenerate it.
   */
  yosysAddonSha256: string | null;
  /** Hash of the package's standard-cell library (GDS, LEF, CDL, Liberty) it was mapped onto. */
  cellLibraryHash: string | null;
  /** Hash of the package's pin-access templates the router used. */
  pinAccessTableHash: string | null;
}

export interface MacroPort {
  name: string;
  direction: LefDirection;
  use: LefUse;
  /** µm², from the LEF's ANTENNAGATEAREA / ANTENNADIFFAREA (summed over its statements). */
  antennaGateArea?: number;
  antennaDiffArea?: number;
}

export interface MacroSignoffSummary {
  /** False when the macro uses cells outside the package's qualified list: LVS then runs without per-cell foundry-finding records. */
  usePerCellSignoffRecords: boolean;
  drc: "unchecked" | "clean" | "failed";
  lvs: "unchecked" | "clean" | "failed";
  note?: string;
}

/** `macros/<cell>/macro.json`. */
export interface MacroManifest {
  schemaVersion: number;
  cellName: string;
  pdkId: string;
  origin: "hardened" | "imported";
  /** `computeMacroContentHash` of the folder's GDS, LEF, CDL and Liberty. */
  contentHash: string;
  toolchain: MacroToolchain;
  /** [x1, y1, x2, y2] in µm, the LEF's frame. */
  bboxUm: [number, number, number, number];
  /** How far the macro's N-well may reach past its outline, µm: the parent keeps other wells that far away. */
  nwellHaloUm: number;
  powerNet: string;
  groundNet: string;
  ports: MacroPort[];
  /** Standard-cell masters and how many of each the macro instantiates. */
  cellCounts: Record<string, number>;
  /** Masters outside the package's qualified list. */
  unqualifiedCells: string[];
  warnings: string[];
  signoff: MacroSignoffSummary;
  /** `<cell>.v`, when the macro brings Verilog `core/verilog.ts` accepts for behavioural simulation. */
  behavioralVerilogFile?: string;
  /** Worst setup and hold slack per corner (ns) of the hardener's sign-off timing; absent for an imported macro. */
  timing?: { corner: string; setupWnsNs: number | null; holdWnsNs: number | null }[];
  /** How the routed netlist was checked against the design: Yosys' formal proof against the RTL, or the structural match with the synthesised netlist; absent when not checked here (imported). */
  equivalence?: "yosys" | "structural";
  /**
   * Set when the macro's ground sits in its own P-well pocket over deep N-well, sealed by an N-well
   * ring (`hardenDigitalBlock` with `isolateGround`): its ground may then differ from the parent's.
   */
  isolatedGround?: MacroIsolatedGround;
  /** `<cell>.xspice.cir`, when the macro brings an event-driven XSPICE model (`emitXspiceDigitalSubckt`) for fast co-simulation. */
  xspiceModelFile?: string;
}

/** A macro's deep-N-well isolated ground. */
export interface MacroIsolatedGround {
  /** The net the N-well ring and the deep N-well are tied to. */
  dnwellTieNet: string;
  /** The parent's ground the substrate ring is tied to, when the macro draws one. */
  parentGroundNet?: string;
  /** How far the isolation rings reach past the core's outline, µm (already inside `bboxUm`). */
  ringHaloUm: number;
}

/** The files of `macros/<cell>/` besides the manifest. */
export interface MacroFiles {
  gds: Uint8Array;
  lef: string;
  cdl: string;
  lib: string;
  verilog?: string;
  /** The XSPICE co-simulation subcircuit (`MacroManifest.xspiceModelFile`); not part of the content hash. */
  xspice?: string;
}

// ---------- canonical hash ----------

/**
 * The GDS with its modification and access dates (BGNLIB, BGNSTR) set to zero and any padding
 * after ENDLIB dropped, so two exports of the same layout at different times hash alike. Every
 * other record, the geometry included, is copied unchanged. Throws on a broken stream.
 */
export function canonicalizeGdsForHash(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes);
  let at = 0;
  while (at + 4 <= out.length) {
    const len = (out[at] << 8) | out[at + 1];
    if (len === 0 && out.subarray(at).every((b) => b === 0)) return out.slice(0, at);
    if (len < 4 || len % 2 || at + len > out.length) throw new Error(`The GDS file is broken at byte ${at} (a record of length ${len}). Export it again from the tool that made it.`);
    const type = out[at + 2];
    if (type === GDS_RECORD.BGNLIB || type === GDS_RECORD.BGNSTR) out.fill(0, at + 4, at + len);
    at += len;
    if (type === GDS_RECORD.ENDLIB) return out.slice(0, at);
  }
  throw new Error("The GDS file ends without ENDLIB: it was cut short. Export it again from the tool that made it.");
}

const normText = (t: string) => t.replace(/\r\n?/g, "\n");

/**
 * The macro's content hash: SHA-256 over the hashes of its date-free GDS, LEF, powered CDL and
 * Liberty (line endings made LF), in that fixed order under a format tag.
 */
export function computeMacroContentHash(f: Pick<MacroFiles, "gds" | "lef" | "cdl" | "lib">): string {
  const parts = [
    `gds ${sha256Hex(canonicalizeGdsForHash(f.gds))}`,
    `lef ${sha256HexText(normText(f.lef))}`,
    `cdl ${sha256HexText(normText(f.cdl))}`,
    `lib ${sha256HexText(normText(f.lib))}`,
  ];
  return sha256HexText(`latchworks.macro/${MACRO_SCHEMA_VERSION}\n${parts.join("\n")}\n`);
}

// ---------- CDL ----------

export interface CdlSubckt {
  name: string;
  pins: string[];
  /** Subcircuit instances (X lines): instance name and master. */
  instances: { name: string; master: string }[];
}

/** The subcircuits of a CDL/SPICE netlist (continuation lines joined, comments dropped). */
export function parseCdlSubckts(text: string): CdlSubckt[] {
  const lines: string[] = [];
  for (const raw of normText(text).split("\n")) {
    const l = raw.replace(/\s\$.*$/, "").trimEnd();
    if (!l.trim() || /^\s*\*/.test(l)) continue;
    if (/^\s*\+/.test(l) && lines.length) lines[lines.length - 1] += " " + l.replace(/^\s*\+/, "");
    else lines.push(l.trim());
  }
  const out: CdlSubckt[] = [];
  let cur: CdlSubckt | null = null;
  for (const l of lines) {
    const tok = l.split(/\s+/);
    const head = tok[0].toLowerCase();
    if (head === ".subckt") {
      cur = { name: tok[1] ?? "", pins: tok.slice(2).filter((t) => !t.includes("=")), instances: [] };
      out.push(cur);
    } else if (head === ".ends") cur = null;
    else if (cur && /^x/i.test(tok[0])) {
      const rest = tok.slice(1).filter((t) => t !== "/" && !t.includes("="));
      const master = rest[rest.length - 1];
      if (master) cur.instances.push({ name: tok[0], master: master.replace(/^\//, "") });
    }
  }
  return out;
}

/** How many of each leaf master (a subcircuit the netlist does not define itself) `top` places, through its own sub-blocks. */
function leafCellCounts(subckts: CdlSubckt[], top: string): Record<string, number> {
  const by = new Map(subckts.map((s) => [s.name.toLowerCase(), s]));
  const counts = new Map<string, number>();
  const visit = (s: CdlSubckt, k: number, trail: string[]) => {
    if (trail.includes(s.name)) throw new Error(`The CDL subcircuit ${s.name} places itself (${[...trail, s.name].join(" > ")}). Fix the netlist and import again.`);
    for (const i of s.instances) {
      const def = by.get(i.master.toLowerCase());
      if (def) visit(def, k, [...trail, s.name]);
      else counts.set(i.master, (counts.get(i.master) ?? 0) + k);
    }
  };
  visit(by.get(top.toLowerCase())!, 1, []);
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// ---------- LEF antenna areas ----------

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** ANTENNAGATEAREA / ANTENNADIFFAREA per pin of one LEF macro (parseLef skips them). */
function lefAntennaAreas(text: string, macro: string): Map<string, { gate?: number; diff?: number }> {
  const out = new Map<string, { gate?: number; diff?: number }>();
  const clean = normText(text).replace(/#[^\n]*/g, "");
  const m = new RegExp(`\\bMACRO\\s+${reEscape(macro)}\\s([\\s\\S]*?)\\bEND\\s+${reEscape(macro)}(?=\\s|$)`).exec(clean);
  if (!m) return out;
  const pinRe = /\bPIN\s+(\S+)\s([\s\S]*?)\bEND\s+\1(?=\s|$)/g;
  for (let p = pinRe.exec(m[1]); p; p = pinRe.exec(m[1])) {
    const sum = (kw: string) => {
      let s = 0, any = false;
      for (const a of p![2].matchAll(new RegExp(`\\b${kw}\\s+([-+0-9.eE]+)`, "g"))) {
        s += Number(a[1]);
        any = true;
      }
      return any ? Number(s.toPrecision(9)) : undefined;
    };
    const gate = sum("ANTENNAGATEAREA"), diff = sum("ANTENNADIFFAREA");
    if (gate !== undefined || diff !== undefined) out.set(p[1], { ...(gate !== undefined ? { gate } : {}), ...(diff !== undefined ? { diff } : {}) });
  }
  return out;
}

// ---------- behavioural simulation ----------

export type MacroBehavioralCheck = { ok: true; module: ParsedVerilog } | { ok: false; reason: string; fix: string };

const baseName = (n: string) => n.replace(/\[\d+\]$/, "");

/**
 * Whether a macro can simulate behaviourally: only with Verilog that `core/verilog.ts` accepts,
 * whose module is named after the cell and has every signal pin of the macro as a port.
 */
export function checkMacroBehavioralSim(verilog: string | undefined, opts: { cellName: string; signalPorts?: string[]; xspiceModel?: string }): MacroBehavioralCheck {
  if (!verilog?.trim()) {
    const xs = opts.xspiceModel !== undefined ? checkMacroXspiceModel(opts.xspiceModel, { cellName: opts.cellName, signalPorts: opts.signalPorts }) : null;
    if (xs?.ok) return { ok: false, reason: `${opts.cellName} brings no behavioural Verilog; it simulates through its event-driven XSPICE model (${opts.cellName}.xspice.cir) in ngspice instead.`, fix: `Add ${opts.cellName}.v (a module of assign and always blocks) to the macro and import it again to simulate it behaviourally too.` };
    return { ok: false, reason: `${opts.cellName} brings no behavioural Verilog, so it can only be simulated at transistor level.`, fix: `Add ${opts.cellName}.v (a module of assign and always blocks) to the macro and import it again, or simulate it from its transistor netlist.` };
  }
  let mod: ParsedVerilog;
  try {
    mod = parseVerilog(verilog);
  } catch (e) {
    return { ok: false, reason: `The behavioural Verilog of ${opts.cellName} is not one the simulator reads: ${(e as Error).message}`, fix: "Rewrite it as a single module of continuous assigns and always @(posedge/negedge) blocks, then import the macro again." };
  }
  if (mod.name !== opts.cellName) return { ok: false, reason: `The behavioural Verilog defines module ${mod.name}, not ${opts.cellName}.`, fix: `Rename the module to ${opts.cellName}, then import the macro again.` };
  const have = new Set(mod.ports.map((p) => p.name));
  const missing = [...new Set((opts.signalPorts ?? []).map(baseName))].filter((p) => !have.has(p));
  if (missing.length) return { ok: false, reason: `The behavioural Verilog of ${opts.cellName} has no port ${missing.join(", ")}, which the macro's LEF has.`, fix: `Add ${missing.length > 1 ? "those ports" : "that port"} to the module, then import the macro again.` };
  return { ok: true, module: mod };
}

export type MacroXspiceCheck = { ok: true; pins: string[] } | { ok: false; reason: string; fix: string };

/**
 * Whether a macro's XSPICE model can stand in for it: one `.SUBCKT <cell>` (`.ENDS` closing it)
 * whose pins include every signal pin of the macro (bus bits as `name_<i>`), built only of XSPICE
 * `A` instances, bridges and the supply-tracking sources `emitXspiceDigitalSubckt` writes.
 */
export function checkMacroXspiceModel(text: string | undefined, opts: { cellName: string; signalPorts?: string[] }): MacroXspiceCheck {
  const fix = `Write it again with emitXspiceDigitalSubckt (or harden with xspice: true), its subcircuit named ${opts.cellName}.`;
  if (!text?.trim()) return { ok: false, reason: `${opts.cellName} brings no XSPICE model.`, fix };
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("*"));
  const joined: string[] = [];
  for (const l of lines) if (l.startsWith("+") && joined.length) joined[joined.length - 1] += " " + l.slice(1).trim();
  else joined.push(l);
  const heads = joined.filter((l) => /^\.subckt\s/i.test(l));
  if (heads.length !== 1) return { ok: false, reason: `The XSPICE model of ${opts.cellName} has ${heads.length} subcircuits; it needs exactly one.`, fix };
  const [, name, ...pins] = heads[0].split(/\s+/);
  if (name.toLowerCase() !== opts.cellName.toLowerCase()) return { ok: false, reason: `The XSPICE model defines ${name}, not ${opts.cellName}.`, fix };
  if (!joined.some((l) => /^\.ends\b/i.test(l))) return { ok: false, reason: `The XSPICE model of ${opts.cellName} has no .ENDS.`, fix };
  if (!joined.some((l) => /^a\S*\s/i.test(l))) return { ok: false, reason: `The XSPICE model of ${opts.cellName} has no XSPICE instance (no A line).`, fix };
  const have = new Set(pins.map((p) => p.toLowerCase()));
  const want = (opts.signalPorts ?? []).map((p) => p.replace(/\[(\d+)\]$/, "_$1").toLowerCase());
  const missing = want.filter((p) => !have.has(p));
  if (missing.length) return { ok: false, reason: `The XSPICE model of ${opts.cellName} has no pin ${missing.slice(0, 8).join(", ")}, which the macro's LEF has.`, fix };
  return { ok: true, pins };
}

// ---------- import (M0.5) ----------

export interface MacroImportInput {
  cellName: string;
  pdkId: string;
  gds: Uint8Array;
  lef: string;
  /** The macro's powered CDL: its subcircuit with supply and ground pins, standard cells as X instances. */
  cdl: string;
  lib: string;
  behavioralVerilog?: string;
  /** The package's qualified standard cells (signed off with per-cell foundry-finding records). */
  qualifiedCells?: string[];
  /** Every subcircuit of the package's full CDL library: each master the macro places must be one. */
  availableCdlSubckts?: string[];
  /** The ground net of the layout the macro goes into. */
  parentGroundNet?: string;
  nwellHaloUm?: number;
  /** The macro sits in deep N-well with a sealing N-well ring: its ground may differ from the parent's. */
  isolatedGround?: MacroIsolatedGround;
  /** The package offers deep-N-well isolation (`layout.stdCells.isolation`): a refused second ground then says how to get one. */
  isolationAvailable?: boolean;
  /** The macro's XSPICE co-simulation model (`<cell>.xspice.cir`). */
  xspiceModel?: string;
  toolchain?: Partial<MacroToolchain>;
}

export type MacroImportResult =
  | { ok: true; manifest: MacroManifest; lef: LefMacro; files: MacroFiles; warnings: string[]; usePerCellSignoffRecords: boolean; behavioral: MacroBehavioralCheck }
  | { ok: false; error: string; fix: string };

const fail = (error: string, fix: string): MacroImportResult => ({ ok: false, error, fix });
const lc = (s: string) => s.toLowerCase();

/**
 * The ground domain rule, as an error and fix (null when the macro may go in): a macro shares the
 * parent's ground unless it declares a deep-N-well isolated ground (`isolatedGround` with its ring
 * halo), whose P-well pocket keeps its ground off the substrate. A substrate ring the macro ties to
 * another ground than the parent's is refused.
 */
export function macroGroundDomainProblem(
  cellName: string,
  macroGround: string,
  parentGround: string | undefined,
  opts: { isolatedGround?: MacroIsolatedGround; isolationAvailable?: boolean } = {},
): { error: string; fix: string } | null {
  if (!parentGround || parentGround === macroGround) return null;
  const iso = opts.isolatedGround;
  if (iso && iso.ringHaloUm > 0 && iso.dnwellTieNet) {
    if (iso.parentGroundNet && iso.parentGroundNet !== parentGround)
      return {
        error: `${cellName} is isolated in deep N-well, but its substrate ring is tied to ${iso.parentGroundNet} and the layout it goes into is grounded on ${parentGround}.`,
        fix: `Harden the macro again with isolateGround.parentGroundNet set to ${parentGround}, then import it again.`,
      };
    return null;
  }
  return {
    error: `${cellName} is grounded on ${macroGround}, but the layout it goes into is grounded on ${parentGround}. Both sit on one p-substrate: the macro's substrate taps short ${macroGround} to ${parentGround} through it, so two grounds cannot be kept apart without a deep-N-well isolated ground.`,
    fix: opts.isolationAvailable
      ? `Harden the macro with isolateGround: true (a deep N-well under it, sealed by an N-well ring) so ${macroGround} may differ from ${parentGround}, or use one ground: name the macro's ground ${parentGround}, then import it again.`
      : `Use one ground: harden or export the macro with its ground named ${parentGround} (or rename the parent's ground to ${macroGround}), then import it again. This package declares no deep-N-well isolation (layout.stdCells.isolation), so the grounds cannot be kept apart here.`,
  };
}

/**
 * Imports a macro hardened by another tool: checks the GDS, LEF, Liberty and powered CDL agree on
 * the cell, takes its single supply and ground, lists its standard cells against the package's
 * qualified ones (unqualified cells warn and turn off per-cell sign-off records; a master missing
 * from the package's CDL refuses), refuses a second ground domain, and writes the manifest.
 */
export function importHardenedMacro(input: MacroImportInput): MacroImportResult {
  const { cellName } = input;
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(cellName)) return fail(`"${cellName}" is not a cell name the GDS, LEF and CDL can all carry.`, "Use letters, digits and underscores only, starting with a letter, and export the macro under that name.");
  const warnings: string[] = [];
  // GDS
  const v = validateGds(input.gds);
  if (!v.ok) return fail(`The macro's GDS is not readable: ${v.error ?? "unknown error"}.`, "Export the GDS again from the tool that hardened the macro, then import it again.");
  const structures = readGds(input.gds).cells.map((c) => c.name);
  if (!structures.includes(cellName)) return fail(`The GDS has no structure named ${cellName} (it has ${structures.slice(0, 8).join(", ")}${structures.length > 8 ? ", …" : ""}).`, `Export the GDS with its top cell named ${cellName}, or import it under the name of its top cell.`);
  // LEF
  let lef: LefMacro | undefined;
  try {
    lef = parseLef(input.lef).find((m) => m.name === cellName);
  } catch (e) {
    return fail(`The macro's LEF is not readable: ${(e as Error).message}`, "Write the LEF again from the tool that hardened the macro, then import it again.");
  }
  if (!lef) return fail(`The LEF has no MACRO ${cellName}.`, `Give the LEF of the macro itself (MACRO ${cellName} … END ${cellName}), not the technology or cell-library LEF.`);
  if (!(lef.size.width > 0 && lef.size.height > 0)) return fail(`MACRO ${cellName} in the LEF has no SIZE.`, "Write the LEF again with the macro's SIZE, then import it again.");
  if (lef.origin.x || lef.origin.y) warnings.push(`The LEF's ORIGIN is ${lef.origin.x} ${lef.origin.y}, not 0 0: the macro is placed by its lower-left corner, so check its outline lines up with the GDS.`);
  // Liberty
  let libCell;
  try {
    libCell = parseLiberty(input.lib).cells.find((c) => c.name === cellName);
  } catch (e) {
    return fail(`The macro's Liberty file is not readable: ${(e as Error).message}`, "Write the macro's .lib again from the tool that hardened it, then import it again.");
  }
  if (!libCell) return fail(`The Liberty file has no cell ${cellName}.`, `Give the timing model of the macro itself (cell (${cellName}) { … }), not the standard-cell library.`);
  // Supply and ground: exactly one of each (Phase 1).
  // An isolated macro's ring pins (the N-well ring's tie when not the supply, the substrate ring's ground) are not its domain's.
  const ringPins = new Set(input.isolatedGround ? [input.isolatedGround.dnwellTieNet, input.isolatedGround.parentGroundNet].filter((n): n is string => !!n) : []);
  const powersAll = lef.pins.filter((p) => p.use === "POWER").map((p) => p.name);
  const powers = powersAll.length > 1 ? powersAll.filter((n) => !ringPins.has(n)) : powersAll;
  const grounds = lef.pins.filter((p) => p.use === "GROUND" && !ringPins.has(p.name)).map((p) => p.name);
  const pg = libCell.pgPins ?? [];
  if (!powers.length) powers.push(...pg.filter((p) => p.pgType === "primary_power").map((p) => p.name));
  if (!grounds.length) grounds.push(...pg.filter((p) => p.pgType === "primary_ground").map((p) => p.name));
  if (powers.length !== 1 || grounds.length !== 1)
    return fail(
      `${cellName} has ${powers.length} supply pin${powers.length === 1 ? "" : "s"} (${powers.join(", ") || "none"}) and ${grounds.length} ground pin${grounds.length === 1 ? "" : "s"} (${grounds.join(", ") || "none"}); a macro has exactly one of each in Phase 1 (more domains, level shifters and power gating come later).`,
      "Mark the supply pin USE POWER and the ground pin USE GROUND in the LEF (one each), joining any others inside the macro, then import it again.",
    );
  const powerNet = powers[0], groundNet = grounds[0];
  const ground = macroGroundDomainProblem(cellName, groundNet, input.parentGroundNet, { ...(input.isolatedGround ? { isolatedGround: input.isolatedGround } : {}), ...(input.isolationAvailable ? { isolationAvailable: true } : {}) });
  if (ground) return fail(ground.error, ground.fix);
  // Powered CDL
  let subckts: CdlSubckt[];
  try {
    subckts = parseCdlSubckts(input.cdl);
  } catch (e) {
    return fail(`The macro's CDL is not readable: ${(e as Error).message}`, "Write the CDL again from the tool that hardened the macro, then import it again.");
  }
  const top = subckts.find((s) => lc(s.name) === lc(cellName));
  if (!top) return fail(`The CDL has no .SUBCKT ${cellName}.`, `Give the macro's powered netlist (.SUBCKT ${cellName} with its pins, supply and ground included).`);
  const cdlPins = new Set(top.pins.map(lc));
  const unpowered = [powerNet, groundNet].filter((n) => !cdlPins.has(lc(n)));
  if (unpowered.length) return fail(`The CDL's .SUBCKT ${cellName} has no pin ${unpowered.join(" or ")}: it is not a powered netlist, and LVS would leave the cells' supplies floating.`, `Write the netlist with power pins (in OpenLane/OpenROAD, a powered Verilog or CDL) so ${powerNet} and ${groundNet} are pins of ${cellName}, then import it again.`);
  const lefOnly = lef.pins.map((p) => p.name).filter((n) => !cdlPins.has(lc(n)));
  if (lefOnly.length) return fail(`The LEF has pin${lefOnly.length > 1 ? "s" : ""} ${lefOnly.slice(0, 8).join(", ")} that the CDL's .SUBCKT ${cellName} does not.`, "Export the LEF and the CDL from the same hardened run, so they list the same pins, then import again.");
  const lefPins = new Set(lef.pins.map((p) => lc(p.name)));
  const cdlOnly = top.pins.filter((n) => !lefPins.has(lc(n)));
  if (cdlOnly.length) warnings.push(`The CDL's ${cellName} has pin${cdlOnly.length > 1 ? "s" : ""} ${cdlOnly.slice(0, 8).join(", ")} with no LEF pin: nothing in the parent can connect to ${cdlOnly.length > 1 ? "them" : "it"}.`);
  let cellCounts: Record<string, number>;
  try {
    cellCounts = leafCellCounts(subckts, top.name);
  } catch (e) {
    return fail((e as Error).message, "Fix the netlist so no subcircuit places itself, then import again.");
  }
  const masters = Object.keys(cellCounts);
  if (input.availableCdlSubckts) {
    const known = new Set(input.availableCdlSubckts.map(lc));
    const missing = masters.filter((m) => !known.has(lc(m)));
    if (missing.length)
      return fail(
        `${cellName} places ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` and ${missing.length - 8} more` : ""}, which the package's standard-cell CDL does not define, so LVS could not expand ${missing.length > 1 ? "them" : "it"} to transistors.`,
        "Harden the macro with the package's own standard-cell library (or install the package's full CDL with `npm run setup`), then import it again.",
      );
  }
  const unqualifiedCells = input.qualifiedCells ? masters.filter((m) => !new Set(input.qualifiedCells!.map(lc)).has(lc(m))) : [];
  const usePerCellSignoffRecords = unqualifiedCells.length === 0;
  if (unqualifiedCells.length)
    warnings.push(
      `${cellName} uses ${unqualifiedCells.length} standard cell${unqualifiedCells.length > 1 ? "s" : ""} the package has not qualified (${unqualifiedCells.slice(0, 8).join(", ")}${unqualifiedCells.length > 8 ? ", …" : ""}). The import goes ahead, but LVS runs without per-cell foundry-finding records, so any finding inside those cells is reported as the macro's. Re-harden with qualified cells only (mark the others dont_use) to get the records back.`,
    );
  // Behavioural Verilog
  const signalPorts = lef.pins.filter((p) => p.use !== "POWER" && p.use !== "GROUND").map((p) => p.name);
  const behavioral = checkMacroBehavioralSim(input.behavioralVerilog, { cellName, signalPorts, ...(input.xspiceModel !== undefined ? { xspiceModel: input.xspiceModel } : {}) });
  if (!behavioral.ok && input.behavioralVerilog?.trim()) warnings.push(`${behavioral.reason} ${behavioral.fix}`);
  const xspice = input.xspiceModel !== undefined ? checkMacroXspiceModel(input.xspiceModel, { cellName, signalPorts }) : null;
  if (xspice && !xspice.ok) warnings.push(`${xspice.reason} ${xspice.fix}`);
  const antenna = lefAntennaAreas(input.lef, cellName);
  const ports: MacroPort[] = lef.pins.map((p) => {
    const a = antenna.get(p.name);
    return { name: p.name, direction: p.direction, use: p.use, ...(a?.gate !== undefined ? { antennaGateArea: a.gate } : {}), ...(a?.diff !== undefined ? { antennaDiffArea: a.diff } : {}) };
  });
  const files: MacroFiles = { gds: input.gds, lef: input.lef, cdl: input.cdl, lib: input.lib, ...(behavioral.ok ? { verilog: input.behavioralVerilog } : {}), ...(xspice?.ok ? { xspice: input.xspiceModel } : {}) };
  const manifest: MacroManifest = {
    schemaVersion: MACRO_SCHEMA_VERSION,
    cellName,
    pdkId: input.pdkId,
    origin: "imported",
    contentHash: computeMacroContentHash(files),
    toolchain: { appVersion: input.toolchain?.appVersion ?? "imported", yosysAddonSha256: input.toolchain?.yosysAddonSha256 ?? null, cellLibraryHash: input.toolchain?.cellLibraryHash ?? null, pinAccessTableHash: input.toolchain?.pinAccessTableHash ?? null },
    bboxUm: [0, 0, lef.size.width, lef.size.height],
    nwellHaloUm: input.nwellHaloUm ?? 0,
    powerNet,
    groundNet,
    ports,
    cellCounts,
    unqualifiedCells,
    warnings,
    signoff: {
      usePerCellSignoffRecords,
      drc: "unchecked",
      lvs: "unchecked",
      note: usePerCellSignoffRecords ? "Run the package's DRC and LVS decks on the macro in its parent." : "Unqualified cells: LVS runs without per-cell foundry-finding records.",
    },
    ...(behavioral.ok ? { behavioralVerilogFile: `${cellName}.v` } : {}),
    ...(input.isolatedGround ? { isolatedGround: input.isolatedGround } : {}),
    ...(xspice?.ok ? { xspiceModelFile: `${cellName}.xspice.cir` } : {}),
  };
  return { ok: true, manifest, lef, files, warnings, usePerCellSignoffRecords, behavioral };
}

/** Refuses a manifest this version cannot read, or one that is not a manifest; null when it is fine. */
export function macroManifestProblem(m: unknown): string | null {
  const x = m as Partial<MacroManifest> | null;
  if (!x || typeof x !== "object" || typeof x.cellName !== "string" || typeof x.contentHash !== "string" || typeof x.schemaVersion !== "number")
    return "macro.json is not a macro manifest (it needs schemaVersion, cellName and contentHash). Import the macro again.";
  if (x.schemaVersion > MACRO_SCHEMA_VERSION) return `macro.json of ${x.cellName} is format ${x.schemaVersion}, newer than this version of Latchworks reads (${MACRO_SCHEMA_VERSION}). Update Latchworks, then open the project again.`;
  return null;
}

// ---------- live sessions ----------

export type MacroSyncState = "ready" | "can_regenerate" | "missing_local" | "hash_mismatch" | "toolchain_mismatch";

export interface MacroSyncStatus {
  cellName: string;
  state: MacroSyncState;
  /** Foundry sign-off and the tapeout precheck wait until this peer has the shared macro's exact bytes. */
  blocksSignoff: boolean;
  message: string;
  fix: string;
}

/**
 * Two toolchains give the same bytes only when everything matches and the Yosys is a pinned
 * WebAssembly build (`isPinnedYosys`): a null or `native:…` Yosys is never the same as another,
 * since nothing says two native builds (or two unknown ones) synthesise alike.
 */
export const sameToolchain = (a: MacroToolchain, b: MacroToolchain) =>
  isPinnedYosys(a.yosysAddonSha256) && a.appVersion === b.appVersion && a.yosysAddonSha256 === b.yosysAddonSha256 && a.cellLibraryHash === b.cellLibraryHash && a.pinAccessTableHash === b.pinAccessTableHash;

const toolchainDiff = (a: MacroToolchain, b: MacroToolchain) => {
  const diff: string[] = (["appVersion", "yosysAddonSha256", "cellLibraryHash", "pinAccessTableHash"] as const).filter((k) => a[k] !== b[k]);
  if (!diff.includes("yosysAddonSha256") && !isPinnedYosys(a.yosysAddonSha256)) diff.push(`yosysAddonSha256 (${a.yosysAddonSha256 ?? "none"}: not a pinned WebAssembly Yosys)`);
  return diff.join(", ");
};

/**
 * What a peer of a live session can do with a macro the shared document names. The document
 * carries only the manifest; the files come from the project folder or the host. A peer may
 * regenerate the macro only with the exact toolchain it was made with (then the same inputs give
 * the same bytes); otherwise it fetches them. Until its local copy has the shared hash, foundry
 * sign-off and the tapeout precheck are blocked on that peer.
 */
export function evaluateMacroSyncState(
  shared: Pick<MacroManifest, "cellName" | "contentHash" | "toolchain"> & { origin?: MacroManifest["origin"] },
  local: { localContentHash?: string | null; localToolchain?: MacroToolchain | null },
): MacroSyncStatus {
  const { cellName } = shared;
  const have = local.localContentHash ?? null;
  if (have === shared.contentHash) return { cellName, state: "ready", blocksSignoff: false, message: `${cellName} matches the shared macro (${shared.contentHash.slice(0, 12)}…).`, fix: "" };
  const sameTools = !!local.localToolchain && sameToolchain(shared.toolchain, local.localToolchain);
  const short = shared.contentHash.slice(0, 12);
  if (!have) {
    if (sameTools && shared.origin !== "imported")
      return { cellName, state: "can_regenerate", blocksSignoff: true, message: `${cellName} is not on this computer yet; its toolchain matches, so it can be hardened again here to the same bytes.`, fix: `Regenerate ${cellName} (its hash must come out ${short}…), or fetch its files from the host; sign-off waits until then.` };
    return {
      cellName,
      state: "missing_local",
      blocksSignoff: true,
      message: `${cellName} is not on this computer${shared.origin === "imported" ? " (an imported macro cannot be regenerated)" : local.localToolchain ? ` and this computer's toolchain differs (${toolchainDiff(shared.toolchain, local.localToolchain)})` : ""}.`,
      fix: `Fetch macros/${cellName}/ from the host or the project folder (hash ${short}…); sign-off and the tapeout precheck wait until it is here.`,
    };
  }
  if (sameTools || !local.localToolchain)
    return { cellName, state: "hash_mismatch", blocksSignoff: true, message: `The local ${cellName} (${have.slice(0, 12)}…) is not the shared macro (${short}…): one of them is stale.`, fix: `Fetch the shared macros/${cellName}/ from the host, or harden it again if the RTL changed and share the result; sign-off waits until the hashes match.` };
  return {
    cellName,
    state: "toolchain_mismatch",
    blocksSignoff: true,
    message: `The local ${cellName} (${have.slice(0, 12)}…) was made with another toolchain than the shared one (${toolchainDiff(shared.toolchain, local.localToolchain)}), so it cannot be regenerated to the shared bytes here.`,
    fix: `Fetch the shared macros/${cellName}/ (hash ${short}…) from the host instead of regenerating it; sign-off waits until the hashes match.`,
  };
}

// ---------- placement ----------

/**
 * What a parent layout keeps of a placed macro: its outline, pins and obstructions from the LEF
 * (nm, the macro's frame) and its N-well halo, never its routing. The GDS comes from
 * `macros/<cell>/` at export, by the manifest's hash.
 */
export interface MacroPlacementAbstract {
  cellName: string;
  /** The GDS structure the export places. */
  structure: string;
  contentHash: string;
  bbox: Box;
  /** The outline grown by the N-well halo: other wells keep out of it. */
  halo: Box;
  powerNet: string;
  groundNet: string;
  pins: { name: string; direction: LefDirection; use: LefUse; layer: string; box: Box }[];
  obs: { layer: string; box: Box }[];
  /** The foundry LVS decks compare it hierarchically at transistor level (kept whole, never a black box). */
  hierarchicalLvs: true;
}

const nm = (um: number) => Math.round(um * 1000);

/** The placement record of a macro from its manifest and LEF macro. */
export function macroAbstractToFoundry(manifest: MacroManifest, lefMacro: LefMacro): MacroPlacementAbstract {
  if (lefMacro.name !== manifest.cellName) throw new Error(`The LEF macro is ${lefMacro.name}, but the manifest is for ${manifest.cellName}. Give the LEF from macros/${manifest.cellName}/.`);
  const [x1, y1, x2, y2] = manifest.bboxUm;
  const bbox = { x1: nm(x1), y1: nm(y1), x2: nm(x2), y2: nm(y2) };
  const h = nm(manifest.nwellHaloUm);
  const box = (r: { x1: number; y1: number; x2: number; y2: number }): Box => ({ x1: nm(r.x1), y1: nm(r.y1), x2: nm(r.x2), y2: nm(r.y2) });
  return {
    cellName: manifest.cellName,
    structure: manifest.cellName,
    contentHash: manifest.contentHash,
    bbox,
    halo: { x1: bbox.x1 - h, y1: bbox.y1 - h, x2: bbox.x2 + h, y2: bbox.y2 + h },
    powerNet: manifest.powerNet,
    groundNet: manifest.groundNet,
    pins: lefMacro.pins.flatMap((p) => p.ports.map((r) => ({ name: p.name, direction: p.direction, use: p.use, layer: r.layer, box: box(r) }))),
    obs: lefMacro.obs.map((r) => ({ layer: r.layer, box: box(r) })),
    hierarchicalLvs: true,
  };
}

/** A placed macro as the tapeout precheck sees it: its sync state, its ground against the parent's, and its own sign-off. */
export interface MacroPrecheck extends MacroSyncStatus {
  groundNet?: string;
  parentGroundNet?: string;
  isolatedGround?: MacroIsolatedGround;
  /** The macro's own foundry sign-off (`macros/<cell>/signoff.json`); not checked when left out. */
  signoff?: MacroSignoffStatus;
}

// ---------- the macro's own sign-off ----------

/** A macro's sign-off record, `macros/<cell>/signoff.json`: valid while the macro keeps `contentHash`. */
export interface MacroSignoffRecord {
  contentHash: string;
  pdk: string;
  at: string;
  checks: { check: string; title: string; status: string; clean: boolean; findings: number; summary: string }[];
}

export type MacroSignoffState = "signed-off" | "missing" | "stale" | "incomplete" | "unclean";

export interface MacroSignoffStatus {
  state: MacroSignoffState;
  /** The decks the record shows clean for this hash. */
  clean: string[];
  message: string;
  fix: string;
}

/**
 * Whether a macro is signed off as it is now: a record for `contentHash` with every one of `decks`
 * (the package's DRC and LVS decks) run and clean. A record of other files is stale.
 */
export function macroSignoffStatus(cellName: string, contentHash: string, record: MacroSignoffRecord | null | undefined, decks: string[]): MacroSignoffStatus {
  const run = `Sign it off (Foundry tab, or \`latchworks signoff --macro ${cellName}\`).`;
  if (!record) return { state: "missing", clean: [], message: `${cellName} is not signed off.`, fix: run };
  if (record.contentHash !== contentHash) return { state: "stale", clean: [], message: `${cellName} changed since its sign-off.`, fix: run };
  const clean = record.checks.filter((c) => c.status === "ran" && c.clean).map((c) => c.check);
  const bad = record.checks.filter((c) => decks.includes(c.check) && !(c.status === "ran" && c.clean));
  if (bad.length) return { state: "unclean", clean, message: `${cellName} failed ${bad.map((c) => c.check).join(", ")}.`, fix: `Fix the macro, then ${run[0].toLowerCase()}${run.slice(1)}` };
  const lacking = decks.filter((d) => !clean.includes(d));
  if (lacking.length) return { state: "incomplete", clean, message: `${cellName} has not run ${lacking.join(", ")}.`, fix: `Run \`latchworks signoff --macro ${cellName} --check ${lacking.join(",")}\`.` };
  return { state: "signed-off", clean, message: `${cellName} is signed off.`, fix: "" };
}

// ---------- the project's record of its macros ----------

/** A macro as the project and a live session hold it: the manifest and the placement abstract, never the files. */
export interface ProjectMacroRecord {
  manifest: MacroManifest;
  abstract?: MacroPlacementAbstract;
}

/** The project's record of a macro from its manifest and (when given) its LEF, whose macro of the same name gives the abstract. */
export function projectMacroEntry(manifest: MacroManifest, lef?: string | LefMacro | null): ProjectMacroRecord {
  let lefMacro: LefMacro | undefined;
  if (typeof lef === "string") {
    try {
      lefMacro = parseLef(lef).find((m) => m.name === manifest.cellName);
    } catch {
      lefMacro = undefined;
    }
  } else if (lef) lefMacro = lef;
  return lefMacro && lefMacro.name === manifest.cellName ? { manifest, abstract: macroAbstractToFoundry(manifest, lefMacro) } : { manifest };
}

/** The `macros` of a project.json: entries whose manifest this version reads and whose key is its cell; undefined when none. */
export function readProjectMacros(raw: unknown): Record<string, ProjectMacroRecord> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ProjectMacroRecord> = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = v as Partial<ProjectMacroRecord> | null;
    if (!e || typeof e !== "object" || macroManifestProblem(e.manifest) || e.manifest!.cellName !== name) continue;
    out[name] = e.abstract && typeof e.abstract === "object" ? { manifest: e.manifest!, abstract: e.abstract } : { manifest: e.manifest! };
  }
  return Object.keys(out).length ? out : undefined;
}

/** A macro folder found on this computer (`list_macros` / `listMacros`): its manifest and the hash of its files as they are. */
export interface LocalMacroInfo {
  cellName: string;
  /** The folder, as the backend gave it. */
  dir: string;
  /** Null when macro.json is missing or unreadable (`problem` says why). */
  manifest: MacroManifest | null;
  /** The GDS, LEF, CDL and Liberty are all there. */
  filesPresent: boolean;
  /** The files hash to the manifest's contentHash. */
  hashOk: boolean;
  /** The hash of the files as they are on disk; null when a file is missing. */
  localContentHash: string | null;
  /** Its sign-off record (`signoff.json`), null when it has none or it does not read; left out by older backends. */
  signoff?: MacroSignoffRecord | null;
  problem?: string;
}

/** One macro of the Foundry tab: the project's record, the local copy, and what this computer can do with it. */
export interface MacroSyncRow {
  cellName: string;
  shared: ProjectMacroRecord | null;
  local: LocalMacroInfo | null;
  /** In the project (and so in a live session's document). */
  inProject: boolean;
  status: MacroSyncStatus;
}

/**
 * The toolchain this computer last hardened with: a local hardened macro of the package whose
 * files are intact and which was made by this app version with this Yosys add-on. Null when none
 * shows it, so a peer never claims to regenerate the shared bytes on a guess.
 */
export function inferLocalToolchain(local: LocalMacroInfo[], opts: { pdkId: string; appVersion: string; yosysAddonSha256: string | null }): MacroToolchain | null {
  if (!isPinnedYosys(opts.yosysAddonSha256)) return null;
  for (const m of local) {
    const t = m.manifest?.toolchain;
    if (!m.manifest || !t || !m.hashOk || m.manifest.origin !== "hardened" || m.manifest.pdkId !== opts.pdkId) continue;
    if (t.appVersion === opts.appVersion && t.yosysAddonSha256 === opts.yosysAddonSha256) return t;
  }
  return null;
}

/**
 * The macros of the project and of this computer side by side, each with its sync state
 * (`evaluateMacroSyncState`): a project macro against the local folder's hash; a local folder the
 * project does not list yet against its own manifest.
 */
export function macroSyncRows(shared: Record<string, ProjectMacroRecord> | undefined, local: LocalMacroInfo[], opts: { localToolchain?: MacroToolchain | null } = {}): MacroSyncRow[] {
  const byName = new Map(local.map((m) => [m.cellName, m]));
  const rows: MacroSyncRow[] = [];
  for (const [name, entry] of Object.entries(shared ?? {})) {
    const l = byName.get(name) ?? null;
    // An incomplete local copy says nothing about what this computer can regenerate.
    const localToolchain = (l?.filesPresent ? l.manifest?.toolchain : null) ?? opts.localToolchain ?? null;
    rows.push({ cellName: name, shared: entry, local: l, inProject: true, status: evaluateMacroSyncState(entry.manifest, { localContentHash: l?.filesPresent ? l.localContentHash : null, localToolchain }) });
  }
  for (const l of local) {
    if (shared?.[l.cellName]) continue;
    const status: MacroSyncStatus = l.manifest
      ? evaluateMacroSyncState(l.manifest, { localContentHash: l.filesPresent ? l.localContentHash : null, localToolchain: l.manifest.toolchain })
      : { cellName: l.cellName, state: "missing_local", blocksSignoff: true, message: l.problem ?? `macros/${l.cellName}/ has no readable macro.json.`, fix: "Import or harden the macro again." };
    rows.push({ cellName: l.cellName, shared: null, local: l, inProject: false, status });
  }
  return rows.sort((a, b) => (a.cellName < b.cellName ? -1 : a.cellName > b.cellName ? 1 : 0));
}

// ---------- a macro folder's files ----------

/** The file names of a macro in a folder: `<cell>.<ext>` first, else the only file of that kind. */
export interface MacroFolderPick {
  cell: string;
  gds: string;
  lef: string;
  cdl: string;
  lib: string;
  verilog: string | null;
}

const extOf = (f: string) => {
  const i = f.lastIndexOf(".");
  return i > 0 ? f.slice(i).toLowerCase() : "";
};
const stemOf = (f: string) => {
  const i = f.lastIndexOf(".");
  return i > 0 ? f.slice(0, i) : f;
};

/** Picks a macro's GDS, LEF, CDL, Liberty and optional Verilog among a folder's file names; throws, saying what to do, when one is missing or ambiguous. */
export function pickMacroFolderFiles(names: string[], cell?: string, where = "The folder"): MacroFolderPick {
  const ofKind = (exts: string[]) => names.filter((f) => exts.includes(extOf(f)));
  let name = cell;
  if (!name) {
    const gds = ofKind([".gds"]);
    if (gds.length !== 1) throw new Error(`${where} has ${gds.length} GDS files (${gds.join(", ") || "none"}). Name the macro with --cell, matching its <cell>.gds.`);
    name = stemOf(gds[0]);
  }
  const pick = (kind: string, exts: string[], required: boolean) => {
    const own = names.find((f) => exts.includes(extOf(f)) && stemOf(f) === name);
    if (own) return own;
    const some = ofKind(exts);
    if (some.length === 1) return some[0];
    if (!required) return null;
    throw new Error(`${where} has ${some.length ? `${some.length} ${kind} files (${some.join(", ")}) and none named ${name}` : `no ${kind} file`} (${exts.join(", ")}). Put ${name}${exts[0]} in the folder, then import again.`);
  };
  return { cell: name, gds: pick("GDS", [".gds"], true)!, lef: pick("LEF", [".lef"], true)!, cdl: pick("CDL", [".cdl", ".spice", ".sp"], true)!, lib: pick("Liberty", [".lib"], true)!, verilog: pick("Verilog", [".v"], false) };
}

/** The extensions a macro folder's files may have (`pickMacroFolderFiles`). */
export const MACRO_SOURCE_EXTENSIONS = [".gds", ".lef", ".cdl", ".spice", ".sp", ".lib", ".v"];
