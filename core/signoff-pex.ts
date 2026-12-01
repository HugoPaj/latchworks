// Foundry parasitic extraction with Magic: the PDK's own extraction rules (the `magic` start-up
// file of `layout.signoff`, whose tech file holds the deck's resistance and capacitance
// tables) run on the layout, and the netlist Magic writes is read back as the cell's
// "extracted (sign-off)" view, to simulate in place of the schematic like the built-in
// extraction (core/pex.ts). The job is a SignoffJob like the DRC and LVS decks, so the same
// backends run it (`runSignoffJob` in core/physical-tools.ts, `signoff.rs` in the desktop app).
// Pure; nothing here names a PDK.

import { exportGds, type LayoutCell } from "./layout.ts";
import type { Pdk } from "./pdk.ts";
import { PEX_DEVICES_TAG, parsePexStats, type PexStats } from "./pex.ts";
import { MAGIC_PEX_OUT, signoffCellName, type SignoffJob, type SignoffReport, type SignoffRun } from "./signoff-checks.ts";
import { signoffFoundryCells } from "./signoff-job.ts";
import { readSignoffRun } from "./signoff-read.ts";

export { MAGIC_PEX_OUT };

/** The view id an adopted foundry extraction is stored under (`CellView.id`). */
export const SIGNOFF_PEX_VIEW = "extracted-signoff";

/** Whether the package can run Magic's extraction: it declares a Magic start-up file. */
export function magicPexAvailable(pdk: Pdk): boolean {
  return !!pdk.layout?.signoff?.magic;
}

/** Why the foundry extraction cannot run for this package, or null when it can. */
export function magicPexUnavailableReason(pdk: Pdk): string | null {
  if (magicPexAvailable(pdk)) return null;
  return `The ${pdk.manifest.name} package declares no Magic start-up file (layout.signoff.magic), so its foundry extraction deck cannot be run here. Use the built-in extraction (Extract), or import a PEX netlist from another tool (Import PEX SPICE…).`;
}

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
  return btoa(out);
}

/** Magic's script: read the GDS, extract with the tech file's parasitics, and write SPICE with every R and C. */
export function magicPexScript(cell: string): string {
  return [
    `gds read ${cell}.gds`,
    `load ${cell}`,
    "select top cell",
    "expand",
    "extract do local",
    "extract do capacitance",
    "extract do coupling",
    "extract do resistance",
    "extract do adjust",
    "extract all",
    "ext2spice lvs",
    "ext2spice format ngspice",
    "ext2spice cthresh 0",
    "ext2spice rthresh 0",
    `ext2spice -o ${MAGIC_PEX_OUT}`,
    "quit -noprompt",
    "",
  ].join("\n");
}

/** The job that runs the package's Magic extraction on a layout. Throws with what to do when it has none. */
export function buildMagicPexJob(input: { pdk: Pdk; layout: LayoutCell }): SignoffJob {
  const { pdk, layout } = input;
  const why = magicPexUnavailableReason(pdk);
  if (why) throw new Error(why);
  const t = pdk.layout!.signoff!.magic!;
  const cell = signoffCellName(layout);
  const cells = signoffFoundryCells(layout);
  return {
    check: "pex-magic",
    pdkId: pdk.id,
    title: "PEX with Magic",
    ...(cells.length ? { foundryCells: cells } : {}),
    files: [{ name: `${cell}.gds`, base64: toBase64(exportGds(layout, { pdk, flatten: true })) }, { name: "pex.tcl", text: magicPexScript(cell) }],
    steps: [{ tool: "magic", args: ["-dnull", "-noconsole", "-rcfile", `{tech}/${t.file}`, "pex.tcl"], env: { ...(t.env ?? {}) } }],
    outputs: [MAGIC_PEX_OUT],
  };
}

export interface SignoffPex {
  /** Subcircuit name (renamed from the layout's so it cannot clash with a schematic subcircuit). */
  name: string;
  ports: string[];
  /** The `.subckt … .ends` text, with the device list header so the right models are loaded. */
  spice: string;
  stats: PexStats;
  /** PDK device ids whose models the netlist calls. */
  devices: string[];
}

/** The model a device's SPICE template calls (the first word after its pins). */
function templateModel(template: string): string | null {
  const words = template.trim().split(/\s+/);
  const i = words.findIndex((w, k) => k > 0 && !/^\{pin\./.test(w));
  return i > 0 && !words[i].includes("=") && !words[i].includes("{") ? words[i] : null;
}

/**
 * Reads Magic's netlist into a subcircuit Latchworks can simulate: the top cell's `.subckt`
 * renamed `<cell>_signoff_pex`, and a header naming the PDK devices it uses. Null when the
 * text holds no subcircuit of the cell.
 */
export function readMagicPexNetlist(text: string, cell: string, pdk: Pdk): SignoffPex | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // Continuation lines joined, so the .subckt line has every port.
  const joined: string[] = [];
  for (const l of lines) {
    if (/^\+/.test(l) && joined.length) joined[joined.length - 1] += " " + l.slice(1).trim();
    else joined.push(l);
  }
  const esc = cell.replace(/[$]/g, "\\$");
  const headAt = joined.findIndex((l) => new RegExp(`^\\s*\\.subckt\\s+${esc}(\\s|$)`, "i").test(l));
  const anyAt = headAt >= 0 ? headAt : joined.findIndex((l) => /^\s*\.subckt\s/i.test(l));
  if (anyAt < 0) return null;
  const top = joined[anyAt].trim().split(/\s+/)[1];
  const name = `${top.replace(/[^A-Za-z0-9_]/g, "_")}_signoff_pex`;
  const ports = joined[anyAt].trim().split(/\s+/).slice(2).filter((p) => !p.includes("="));
  const body = joined.map((l) =>
    l
      .replace(new RegExp(`^(\\s*\\.subckt\\s+)${top.replace(/[$]/g, "\\$")}(\\s|$)`, "i"), `$1${name}$2`)
      .replace(new RegExp(`^(\\s*\\.ends\\s+)${top.replace(/[$]/g, "\\$")}\\s*$`, "i"), `$1${name}`),
  );
  const devices = pdk.devices.filter((d) => {
    const m = templateModel(d.spice);
    return m && new RegExp(`(^|\\s)${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "im").test(text);
  }).map((d) => d.id);
  const spice = [`* Foundry parasitic extraction of ${top} with Magic (${pdk.id} ${pdk.version})`, `${PEX_DEVICES_TAG} ${devices.join(" ")}`, ...body.filter((l) => !/^\s*\.end\s*$/i.test(l))].join("\n").trimEnd() + "\n";
  return { name, ports, spice, stats: parsePexStats(spice), devices };
}

/** A finished Magic extraction: the report for the panel and, when it ran, the netlist to adopt. */
export function readMagicPexRun(job: SignoffJob, run: SignoffRun, pdk: Pdk, cell: string): { report: SignoffReport; pex: SignoffPex | null } {
  const report = readSignoffRun(job, run);
  if (report.status !== "ran") return { report, pex: null };
  const pex = readMagicPexNetlist(run.outputs[MAGIC_PEX_OUT] ?? "", cell, pdk);
  if (!pex) return { report: { ...report, status: "failed", clean: false, summary: `${job.title}: Magic's netlist has no subcircuit for ${cell}.`, fix: "Open the tool output below to see why Magic extracted nothing; check that the layout's top cell is the one you meant, then run the extraction again." }, pex: null };
  return { report: { ...report, note: `Adopt it as the cell's "Extracted (sign-off)" view to simulate with the foundry's parasitics (${pex.stats.resistors} R, ${pex.stats.capacitors} C).` }, pex };
}
