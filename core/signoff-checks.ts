// Sign-off's shared vocabulary: the checks and tools, which checks a package declares decks
// for, how much of a layout the foundry has proven, the job, run and report shapes the
// backends exchange, and the names of the files a job writes and reads back.
// Pure; nothing here names a PDK.

import type { ToolVersion } from "./version-pins.ts";
import type { Box, LayoutCell } from "./layout-types.ts";
import type { Pdk } from "./pdk.ts";
import { deviceSignoff } from "./device-offer.ts";

export type SignoffTool = "magic" | "klayout" | "netgen";
export type SignoffCheck = "drc-magic" | "drc-klayout" | "lvs-netgen" | "lvs-klayout" | "antenna-magic" | "antenna-klayout" | "density-klayout" | "pex-magic";

/** Every rule-deck check kind, in the order the UI lists them (the foundry extraction, "pex-magic", runs from the PEX drawer: core/signoff-pex.ts). */
export const SIGNOFF_CHECKS: SignoffCheck[] = ["drc-magic", "drc-klayout", "lvs-netgen", "lvs-klayout", "antenna-magic", "antenna-klayout", "density-klayout"];

export const SIGNOFF_TOOLS: SignoffTool[] = ["magic", "klayout", "netgen"];

/** How each tool is named for people, and where to get it. */
export const SIGNOFF_TOOL_INFO: Record<SignoffTool, { label: string; env: string; home: string }> = {
  magic: { label: "Magic", env: "LATCHWORKS_MAGIC", home: "http://opencircuitdesign.com/magic/" },
  klayout: { label: "KLayout", env: "LATCHWORKS_KLAYOUT", home: "https://www.klayout.de/build.html" },
  netgen: { label: "Netgen", env: "LATCHWORKS_NETGEN", home: "http://opencircuitdesign.com/netgen/" },
};

export interface SignoffCheckInfo {
  check: SignoffCheck;
  /** "antenna" and "density" are chip-level rule decks: a small cell is not expected to meet the density windows. */
  kind: "drc" | "lvs" | "antenna" | "density";
  /** The programs the check needs, in the order they run. */
  tools: SignoffTool[];
  /** "DRC with Magic". */
  title: string;
}

/** The sign-off checks a PDK package declares decks for. */
export function signoffChecks(pdk: Pdk): SignoffCheckInfo[] {
  const s = pdk.layout?.signoff;
  const out: SignoffCheckInfo[] = [];
  if (s?.magic) out.push({ check: "drc-magic", kind: "drc", tools: ["magic"], title: "DRC with Magic" });
  if (s?.klayout) out.push({ check: "drc-klayout", kind: "drc", tools: ["klayout"], title: "DRC with KLayout" });
  if (s?.magic && s.netgen) out.push({ check: "lvs-netgen", kind: "lvs", tools: ["magic", "netgen"], title: "LVS with Magic and Netgen" });
  if (s?.klayoutLvs) out.push({ check: "lvs-klayout", kind: "lvs", tools: ["klayout"], title: "LVS with KLayout" });
  if (s?.magic && s.magicAntenna) out.push({ check: "antenna-magic", kind: "antenna", tools: ["magic"], title: "Antenna with Magic" });
  if (s?.klayoutAntenna) out.push({ check: "antenna-klayout", kind: "antenna", tools: ["klayout"], title: "Antenna with KLayout" });
  if (s?.klayoutDensity) out.push({ check: "density-klayout", kind: "density", tools: ["klayout"], title: "Density with KLayout" });
  return out;
}

/**
 * The device types in a layout whose generated geometry the package does not mark as
 * proven against the foundry decks (`layout.devices.<id>.signoff`), with their titles.
 * Their cells still pass the built-in checks; the foundry deck may not recognise them.
 */
export function unprovenDevices(pdk: Pdk, layout: LayoutCell): string[] {
  return unprovenDeviceReasons(pdk, layout).map((d) => d.label);
}

/**
 * The same, each with why: the package's `signoffNote` for a device it does not sign off, or,
 * for one it does that is drawn as a placeholder here (a size its foundry cell does not have,
 * a withheld value), that and where the layout's notes say which instance.
 */
export function unprovenDeviceReasons(pdk: Pdk, layout: LayoutCell): { id: string; label: string; reason: string }[] {
  const marked = pdk.layout?.devices ?? {};
  const ids = [...new Set(layout.devices.filter((d) => d.placeholder || !marked[d.device]?.signoff).map((d) => d.device))];
  return ids.map((id) => {
    const label = pdk.devices.find((d) => d.id === id)?.label ?? id;
    const s = deviceSignoff(pdk, id);
    const except = s.ready && pdk.layout?.devices?.[id]?.signoffExcept ? s.note : null;
    const reason = !s.ready && s.note ? s.note : except ? `${except} The layout's notes say which instance.` : "Drawn as a placeholder at a size the package does not offer for it; the layout's notes say which instance and the value to use.";
    return { id, label, reason };
  });
}

/** The sign-off notes of the devices a layout places that are ready but checked in a particular way (the foundry's closed cells), one per device type. */
export function signoffRemarks(pdk: Pdk, layout: LayoutCell): { id: string; label: string; note: string }[] {
  const ids = [...new Set(layout.devices.map((d) => d.device))];
  return ids.flatMap((id) => {
    const s = deviceSignoff(pdk, id);
    return s.ready && s.note ? [{ id, label: pdk.devices.find((d) => d.id === id)?.label ?? id, note: s.note }] : [];
  });
}

/** A sentence for the panel when a layout holds devices that are not foundry-proven, with why for each; null when all are. */
export function signoffCoverageNote(pdk: Pdk, layout: LayoutCell): string | null {
  if (!pdk.layout) return `The ${pdk.manifest.name} package has no layout section, so this layout uses scalable rules and generic layer numbers. Add a "layout" section to its pdk.json (docs/pdk-package-format.md) before sending it to a foundry.`;
  const list = unprovenDeviceReasons(pdk, layout);
  if (!list.length) return null;
  const why = list.map((d) => `${d.label}: ${d.reason}`).join(" ");
  return `${list.map((d) => d.label).join(", ")}: the generated shape is not proven on the foundry's decks (a placeholder, or a size a deck still flags). Run the sign-off checks, and replace ${list.length > 1 ? "these devices" : "this device"} with the foundry's own cell before tapeout. Why: ${why}`;
}

export interface SignoffFile {
  name: string;
  text?: string;
  /** Binary files (the GDS), base64. */
  base64?: string;
}

export interface SignoffStep {
  tool: SignoffTool;
  /** "{tech}" is the PDK's installed tech folder. */
  args: string[];
  env?: Record<string, string>;
}

export interface SignoffJob {
  check: SignoffCheck;
  pdkId: string;
  title: string;
  /** Names the run so a backend's `cancel([job])` can stop it while it is going (the run then says `cancelled`). */
  job?: string;
  /** Written into an empty run folder first. */
  files: SignoffFile[];
  /** Run in order, in the run folder; a failed step stops the job. */
  steps: SignoffStep[];
  /** Text files read back afterwards. */
  outputs: string[];
  /** LVS: the foundry cells (structures) compared as closed boxes, when the layout places any (`lvsBlackBoxes`). */
  blackBoxes?: string[];
  /**
   * Magic DRC: the foundry cells (structures) read as abstract views, pins only, and the package's
   * reason (`lvsBlackBox.magicOpaque`). `ours`: the boxes of the layout's own shapes that reach into
   * one of those cells (a ring wire landing on a pad's pin); a finding there is kept.
   */
  abstractCells?: { structures: string[]; why: string; ours?: Box[] };
  /**
   * Magic DRC: the foundry cells (structures) flattened into the top cell as Magic reads the GDS,
   * each with every structure under it (`lvsBlackBox.magicFlatten`), and the package's reason.
   * What Magic finds inside them is held to the package's record; `ours`: the boxes of the
   * layout's own shapes that reach into one of them, where a finding is the user's.
   */
  flattenedCells?: { structures: string[]; why: string; ours?: Box[] };
  /** Magic antenna: the foundry cells (structures) whose inside Magic's rules do not describe; findings inside them are left out, with the package's reason. */
  opaqueCells?: { structures: string[]; why: string };
  /**
   * LVS: schematic blocks netlisted from a raw `.subckt` (a SPICE view, a hardened macro's
   * behavioural model) that nothing in the layout places (`unplacedRawBlocks`). The decks cannot
   * read such a netlist (Netgen drops a cell of behavioural lines as empty), so a run of a layout
   * that leaves one out would match; `readSignoffRun` fails it with each one and what to do.
   */
  unplacedBlocks?: { id: string; block: string; fix: string }[];
  /** LVS: devices of the layout this check cannot compare (`layout.devices.<id>.uncompared`), left out of its schematic, with why. */
  uncompared?: { device: string; label: string; why: string }[];
  /**
   * LVS with Magic and Netgen: the inductors' coil metal (inside each `IND` marker) was left out
   * of the GDS, since Magic reads a coil as a wire joining its ports; the inductors are among
   * `uncompared`, and the extraction holds nothing of them.
   */
  coilsCut?: boolean;
  /** DRC: the devices' marked areas where the package exempts rules (`layout.devices.<id>.markerExempt`), in the top cell's coordinates. */
  exemptAreas?: { device: string; box: { x1: number; y1: number; x2: number; y2: number }; rules: string[]; why: string }[];
  /**
   * KLayout LVS: the texts the package's devices are recognised by that also name the nets they
   * lie on (an inductor's port texts, `layout.devices.<id>.spiral.ports`). A top-level port whose
   * layout net carries such a name besides the schematic's own is not a port mismatch.
   */
  portTexts?: string[];
  /** Those of `blackBoxes` that are device cells (bipolars, ESD diodes) boxed from the package's declared pins (`lvsBlackBox.fromPins`). */
  blackBoxDevices?: string[];
  /** Where the layout places the foundry's own cells (pads, corners, fillers, bipolars), so findings inside them are told apart from the user's. */
  foundryCells?: SignoffFoundryCell[];
  /** KLayout LVS of a chip: the core alone is compared first, into this report file, so the result can say whether the core matches. */
  coreReport?: string;
  /** KLayout LVS of a chip: the ring cells' tie devices that may differ by how they merge (`klayoutLvs.mergedTies`). */
  mergedTies?: string[];
  /**
   * LVS: the layout's dummy transistors (gate, source, drain and bulk on one net) written into the
   * schematic netlist the deck compares, as the dummies a designer puts in a schematic. None of
   * the decks leaves a shorted device out on its own, so without them each would be an extra
   * device; with them the deck still checks that every dummy is tied off (a dummy with a terminal
   * on another net shows as a difference).
   */
  dummyDevices?: number;
  /**
   * LVS: the standard cells and hardened macros kept whole as structures in the GDS the deck
   * reads (hierarchical, transistor-level comparison; `hierarchicalLvsStructures`).
   */
  hierarchical?: string[];
  /** Hardened macros the layout places, compared at transistor level against their powered CDL (`macroLvsSchematic`). */
  macros?: string[];
}

/** A foundry cell the layout places, and where (nm, the top cell's coordinates). */
export interface SignoffFoundryCell {
  /** Placement id ("PAD_S1", "CORNER_SW"). */
  id: string;
  /** The foundry's structure name. */
  structure: string;
  box: Box;
  /** How the cell is placed (nm, quarter turns), to read a finding in the cell's own coordinates. */
  place?: { x: number; y: number; rot?: 0 | 90 | 180 | 270; mirror?: boolean };
  /**
   * The findings the package records for this check inside each placement of the cell
   * (`layout.devices.<id>.foundryFindings`, or `layout.cells.<id>.foundryFindings` with each
   * finding's box): exactly this many, with these rule names. With `findings`, each one at its
   * box in the cell's own coordinates; with `devices`, the KLayout LVS device differences in the
   * cell, by class and values. Absent: the package records none, so any finding inside the cell
   * is unexpected.
   */
  expected?: { count: number; rules: string[]; findings?: { rule: string; box: Box }[]; devices?: SignoffRecordedDevice[]; note?: string };
}

/** A KLayout LVS device difference the package records inside a foundry cell: the device class and the compared values on each side. */
export interface SignoffRecordedDevice {
  device: string;
  layout: Record<string, number>;
  schematic: Record<string, number>;
}

export interface SignoffStepResult {
  tool: SignoffTool;
  /** Exit code; null when the program could not be started or was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program is not installed. */
  missing?: boolean;
  /** The program was stopped at the run's time limit (minutes), before it finished. */
  timedOutMin?: number;
}

export interface SignoffRun {
  steps: SignoffStepResult[];
  outputs: Record<string, string>;
  /** The PDK's tech files are not installed. */
  techMissing?: boolean;
  /** The run was stopped on request (`cancel`) before it finished: it is no result. */
  cancelled?: boolean;
  /** Not run: the result of an earlier run (at `at`, ISO time) with exactly the same inputs (core/signoff-cache.ts). */
  reused?: { at: string };
  /** Each step's program with its version and where it was found (the cache key hashes the same), for the record. */
  tools?: ToolVersion[];
}

export interface SignoffFinding {
  id: string;
  check: SignoffCheck;
  tool: SignoffTool;
  /** The deck's rule name ("poly.4", "M1.2a"); "lvs" for LVS differences. */
  rule: string;
  message: string;
  /** Where, in nm; absent for findings without a place (LVS). */
  bbox?: Box;
  /** The deck reported it inside this structure, with `bbox` in that structure's own coordinates (a hierarchical deck), until the reader places it. */
  inCell?: string;
  fix: string;
  /** The finding lies inside a foundry cell the layout places as the foundry delivers it (its structure name), not in the user's own shapes. */
  foundryCell?: string;
  /** The placement it lies in ("X1", "PAD_S1"), with `foundryCell`. */
  foundryPlacement?: string;
  /** It lies inside a device's marker where the package exempts its rule (`layout.devices.<id>.markerExempt`), and why; it does not count. */
  exempt?: string;
  /** It is one of the findings the package records inside that cell, and the run matched the record exactly (the check passed). */
  foundryRecorded?: boolean;
}

/** A finding as one line: its rule, its message as a sentence (no second full stop) and its fix. */
export function signoffFindingLine(f: Pick<SignoffFinding, "rule" | "message" | "fix">): string {
  const msg = f.message.trim();
  return `${f.rule}: ${msg}${/[.!?:]$/.test(msg) ? "" : "."} ${f.fix}`;
}

export interface SignoffReport {
  check: SignoffCheck;
  title: string;
  /** "ran": the deck ran to the end; "missing": a program or the tech files are not installed; "failed": a program stopped with an error; "cancelled": it was stopped on request. */
  status: "ran" | "missing" | "failed" | "cancelled";
  /** The deck ran and found nothing. */
  clean: boolean;
  findings: SignoffFinding[];
  /** One line for the status bar. */
  summary: string;
  /** What to do when the check could not run. */
  fix?: string;
  /** What the result means in plain words, when it needs more than the summary (black-box LVS, findings inside the foundry's cells). */
  note?: string;
  /** The tools' own output, for the details view. */
  log: string;
  /** The deck was not run again: its inputs (layout, schematic, decks, program) are those of the run at `at` (ISO time), whose result this is. */
  reused?: { at: string };
  /** The programs that produced it and their versions (`SignoffRun.tools`). */
  tools?: ToolVersion[];
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_") || "top";
export const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** The cell name a layout has in its GDS (and so in every tool). */
export const signoffCellName = (layout: LayoutCell) => layout.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top";

// The files a job writes and reads back.

export const MAGIC_DRC_OUT = "drc.txt";

export const MAGIC_ANTENNA_OUT = "antenna.txt";

/** Magic's parasitic extraction (core/signoff-pex.ts): the netlist it writes. */
export const MAGIC_PEX_OUT = "pex.spice";

export const KLAYOUT_REPORT = "drc.lyrdb";

export const LVS_LAYOUT = "layout.spice";
export const LVS_SCHEMATIC = "schematic.spice";
export const LVS_REPORT = "lvs.txt";
export const KLAYOUT_LVS_REPORT = "lvs.lvsdb";
export const KLAYOUT_LVS_LAYOUT = "layout.cir";
export const KLAYOUT_CORE_REPORT = "core_lvs.lvsdb";
