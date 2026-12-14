// Foundry parasitic extraction with Magic: the PDK's own extraction rules (the `magic` start-up
// file of `layout.signoff`, whose tech file holds the deck's resistance and capacitance
// tables) run on the layout, and the netlist Magic writes is read back as the cell's
// "extracted (sign-off)" view, to simulate in place of the schematic like the built-in
// extraction (core/pex.ts). The job is a SignoffJob like the DRC and LVS decks, so the same
// backends run it (`runSignoffJob` in core/physical-tools.ts, `signoff.rs` in the desktop app).
// Pure; nothing here names a PDK.

import { exportGds, type LayoutCell } from "./layout.ts";
import { deviceLineWords, deviceModelNames } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import { PEX_DEVICES_TAG, parsePexStats, type PexStats } from "./pex.ts";
import { MAGIC_PEX_OUT, signoffCellName, type SignoffJob, type SignoffReport, type SignoffRun } from "./signoff-checks.ts";
import { foundryCellsOf } from "./foundry-cells.ts";
import { lvsBlackBoxDecls, signoffFoundryCells } from "./signoff-job.ts";
import { readSignoffRun } from "./signoff-read.ts";

export { MAGIC_PEX_OUT };

/** The capacitance-only netlist the job writes first, kept for when the resistance pass fails. */
export const MAGIC_PEX_CAP_OUT = "pex-c.spice";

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

/**
 * The foundry device cells on a layout that Magic's extraction does not give back whole: those the
 * package compares as closed boxes in Netgen for that reason (`lvsBlackBox.fromPins`, IHP's HBTs
 * and ESD diodes). A netlist from it would hold such a device with a terminal left open.
 */
export function magicPexUnextracted(pdk: Pdk, layout: LayoutCell): string[] {
  const decls = lvsBlackBoxDecls(pdk);
  return [...new Set(foundryCellsOf(layout).filter((f) => f.device && decls.get(f.structure)?.fromPins).map((f) => f.structure))];
}

/**
 * Magic's script: read the GDS, extract with the tech file's parasitics, and write SPICE with every
 * R and C (`resistance: false`: the capacitances only, into `out`). Foundry device cells (`rename`)
 * get another name first, so the subcircuit Magic writes for one does not take the name of the
 * device model inside it.
 */
export function magicPexScript(cell: string, rename: string[] = [], opts: { resistance?: boolean; out?: string } = {}): string {
  const resistance = opts.resistance !== false;
  return [
    `gds read ${cell}.gds`,
    ...rename.map((s) => `cellname rename ${s} ${s}_foundry`),
    `load ${cell}`,
    "select top cell",
    "expand",
    "extract do local",
    "extract do capacitance",
    "extract do coupling",
    "extract do adjust",
    "extract all",
    // The wire resistance is a network `extresist` builds over the extraction (from the `.sim`
    // file ext2sim writes), which ext2spice then writes in place of each net's node; `extract do
    // resistance` alone gives only a lumped value per net, which ext2spice leaves out.
    ...(resistance ? ["ext2sim labels on", "ext2sim", "extresist tolerance 10", "extresist"] : []),
    "ext2spice lvs",
    "ext2spice format ngspice",
    "ext2spice cthresh 0",
    "ext2spice rthresh 0",
    ...(resistance ? ["ext2spice extresist on"] : []),
    `ext2spice -o ${opts.out ?? MAGIC_PEX_OUT}`,
    "quit -noprompt",
    "",
  ].join("\n");
}

/**
 * The job that runs the package's Magic extraction on a layout. Throws with what to do when it has
 * none. It runs Magic twice: the capacitances alone first, then with the resistance network, since
 * Magic 8.3's resistance extraction crashes on some layouts (one with a foundry bipolar cell beside
 * resistors and a MIM capacitor), and the first netlist is then still a result.
 */
export function buildMagicPexJob(input: { pdk: Pdk; layout: LayoutCell }): SignoffJob {
  const { pdk, layout } = input;
  const why = magicPexUnavailableReason(pdk);
  if (why) throw new Error(why);
  const t = pdk.layout!.signoff!.magic!;
  const cell = signoffCellName(layout);
  const unextracted = magicPexUnextracted(pdk, layout);
  if (unextracted.length)
    throw new Error(`Magic's extraction of the ${pdk.manifest.name} package leaves a terminal of ${unextracted.join(", ")} unconnected inside the foundry's cell (its sign-off compares ${unextracted.length === 1 ? "it" : "them"} as closed boxes), so a netlist from it would not simulate ${unextracted.length === 1 ? "that device" : "those devices"}. Use the built-in extraction for this cell (leave out --pex), or extract the blocks without it with Magic.`);
  const rename = [...new Set(foundryCellsOf(layout).filter((f) => !f.drawn && f.device).map((f) => f.structure))];
  const cells = signoffFoundryCells(layout);
  return {
    check: "pex-magic",
    pdkId: pdk.id,
    title: "PEX with Magic",
    ...(cells.length ? { foundryCells: cells } : {}),
    files: [
      { name: `${cell}.gds`, base64: toBase64(exportGds(layout, { pdk, flatten: true, modified: new Date(2000, 0, 1) })) },
      { name: "pex-c.tcl", text: magicPexScript(cell, rename, { resistance: false, out: MAGIC_PEX_CAP_OUT }) },
      { name: "pex.tcl", text: magicPexScript(cell, rename) },
    ],
    steps: ["pex-c.tcl", "pex.tcl"].map((script) => ({ tool: "magic" as const, args: ["-dnull", "-noconsole", "-rcfile", `{tech}/${t.file}`, script], env: { ...(t.env ?? {}) } })),
    outputs: [MAGIC_PEX_OUT, MAGIC_PEX_CAP_OUT],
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
  const words = deviceLineWords(text);
  const devices = pdk.devices.filter((d) => deviceModelNames(d).some((m) => words.some((w) => m.test(w)))).map((d) => d.id);
  const spice = [`* Foundry parasitic extraction of ${top} with Magic (${pdk.id} ${pdk.version})`, `${PEX_DEVICES_TAG} ${devices.join(" ")}`, ...body.filter((l) => !/^\s*\.end\s*$/i.test(l))].join("\n").trimEnd() + "\n";
  return { name, ports, spice, stats: parsePexStats(spice), devices };
}

/**
 * Magic's resistance pass (`extresist`, then `ext2spice extresist on`) writes a terminal it cannot
 * name as the node `error`: every device's substrate terminal (an NMOS bulk, a resistor's
 * substrate), which would float in the simulation. The capacitance-only netlist Magic writes
 * first has the same devices under the same names with those terminals on their nets, so each
 * `error` is given the node there. `lost` names the devices it could not repair that way.
 */
export function withLostTerminals(full: string, capOnly: string): { text: string; lost: string[] } {
  const joinLines = (t: string) => {
    const out: string[] = [];
    for (const l of t.replace(/\r\n?/g, "\n").split("\n")) {
      if (/^\+/.test(l) && out.length) out[out.length - 1] += " " + l.slice(1).trim();
      else out.push(l);
    }
    return out;
  };
  const lines = joinLines(full);
  if (!lines.some((l) => /\serror(\s|$)/i.test(l))) return { text: full, lost: [] };
  // Devices by subcircuit and name: two subcircuits may each have an `X0` or `M1000`.
  const capDevices = new Map<string, string[]>();
  let sub = "";
  const scope = (w: string[]) => {
    const d = w[0]?.toLowerCase() ?? "";
    if (d === ".subckt") sub = w[1]?.toLowerCase() ?? "";
    else if (d === ".ends") sub = "";
    return /^[a-z]/i.test(w[0] ?? "") && !/^[rc]\d/i.test(w[0]) ? `${sub}\0${d}` : null;
  };
  for (const l of joinLines(capOnly)) {
    const w = l.trim().split(/\s+/);
    const key = scope(w);
    if (key) capDevices.set(key, w);
  }
  sub = "";
  const lost: string[] = [];
  const text = lines
    .map((l) => {
      const w = l.trim().split(/\s+/);
      const key = scope(w);
      // Device lines only: a comment or a directive that mentions `error` is left as it is.
      if (!key || !w.slice(1).some((t) => t.toLowerCase() === "error")) return l;
      const was = capDevices.get(key);
      if (!was || was.length !== w.length || w.some((t, i) => i > 0 && t.toLowerCase() === "error" && was[i].toLowerCase() === "error")) {
        lost.push(w[0]);
        return l;
      }
      return w.map((t, i) => (i > 0 && t.toLowerCase() === "error" && !t.includes("=") ? was[i] : t)).join(" ");
    })
    .join("\n");
  return { text, lost };
}

/** A finished Magic extraction: the report for the panel and, when it ran, the netlist to adopt. */
export function readMagicPexRun(job: SignoffJob, run: SignoffRun, pdk: Pdk, cell: string): { report: SignoffReport; pex: SignoffPex | null } {
  const report = readSignoffRun(job, run);
  if (report.status !== "ran") {
    // The resistance pass stopped with an error after the capacitance pass finished: that netlist, said so.
    const [capPass, fullPass] = run.steps;
    const crashed = job.steps.length > 1 && !run.cancelled && capPass?.code === 0 && !!fullPass && fullPass.code !== 0 && fullPass.timedOutMin === undefined && !fullPass.missing;
    const pex = crashed ? readMagicPexNetlist(run.outputs[MAGIC_PEX_CAP_OUT] ?? "", cell, pdk) : null;
    if (!pex) return { report, pex: null };
    const { fix: _fix, ...rest } = report;
    return {
      report: {
        ...rest,
        status: "ran",
        clean: true,
        summary: `${job.title}: ${pex.stats.devices} devices, ${pex.stats.capacitors} capacitors (${pex.stats.couplingCaps} coupling); no wire resistance.`,
        note: `Magic's resistance extraction ${fullPass.code === null ? "crashed on this layout (a fault in Magic, not in the layout)" : `stopped with exit code ${fullPass.code} (its output, given with this result, says why)`}, so this netlist has the wiring capacitance only. Use the built-in extraction (leave out --pex) for the wire resistance, or adopt this one as the cell's "Extracted (sign-off)" view.`,
      },
      pex,
    };
  }
  const { text, lost } = withLostTerminals(run.outputs[MAGIC_PEX_OUT] ?? "", run.outputs[MAGIC_PEX_CAP_OUT] ?? "");
  const pex = readMagicPexNetlist(text, cell, pdk);
  if (pex && lost.length)
    return {
      report: { ...report, clean: false, summary: `${job.title}: ${lost.join(", ")} ${lost.length === 1 ? "has" : "have"} a terminal Magic's resistance pass left unconnected.`, fix: "Use the built-in extraction for this cell (leave out --pex), or adopt the capacitance-only netlist Magic wrote first." },
      pex: null,
    };
  if (!pex) return { report: { ...report, status: "failed", clean: false, summary: `${job.title}: Magic's netlist has no subcircuit for ${cell}.`, fix: "Magic's output, given with this result, says why it extracted nothing; check that the layout's top cell is the one you meant, then run the extraction again." }, pex: null };
  return { report: { ...report, note: `Adopt it as the cell's "Extracted (sign-off)" view to simulate with the foundry's parasitics (${pex.stats.resistors} R, ${pex.stats.capacitors} C).` }, pex };
}
