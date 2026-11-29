// Sign-off: the PDK's own DRC and LVS decks, run by Magic, KLayout and Netgen.
// This module is pure. It turns a layout into a job (the files to write, the programs to
// run, the files to read back) and turns what came back into findings with a place and a
// fix, so they sit in the same list as the built-in checks. Running the job is the
// backend's part: `core/physical-tools.ts` in Node, `signoff.rs` in the desktop app.
// Which decks exist, and how each tool is started, comes from the PDK package
// (`layout.signoff`, docs/pdk-package-format.md); nothing here names a PDK.

import { chipCircuit } from "./chip-parts.ts";
import { exportGds, type Box, type LayoutCell } from "./layout.ts";
import { buildNetlist, type Circuit, type Subcircuit } from "./netlist.ts";
import type { Pdk, PdkSignoffTool } from "./pdk.ts";

export type SignoffTool = "magic" | "klayout" | "netgen";
export type SignoffCheck = "drc-magic" | "drc-klayout" | "lvs-netgen";

export const SIGNOFF_TOOLS: SignoffTool[] = ["magic", "klayout", "netgen"];

/** How each tool is named for people, and where to get it. */
export const SIGNOFF_TOOL_INFO: Record<SignoffTool, { label: string; env: string; home: string }> = {
  magic: { label: "Magic", env: "LATCHWORKS_MAGIC", home: "http://opencircuitdesign.com/magic/" },
  klayout: { label: "KLayout", env: "LATCHWORKS_KLAYOUT", home: "https://www.klayout.de/build.html" },
  netgen: { label: "Netgen", env: "LATCHWORKS_NETGEN", home: "http://opencircuitdesign.com/netgen/" },
};

export interface SignoffCheckInfo {
  check: SignoffCheck;
  kind: "drc" | "lvs";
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
  return out;
}

/**
 * The device types in a layout whose generated geometry the package does not mark as
 * proven against the foundry decks (`layout.devices.<id>.signoff`), with their titles.
 * Their cells still pass the built-in checks; the foundry deck may not recognise them.
 */
export function unprovenDevices(pdk: Pdk, layout: LayoutCell): string[] {
  const marked = pdk.layout?.devices ?? {};
  const ids = [...new Set(layout.devices.map((d) => d.device))].filter((id) => !marked[id]?.signoff);
  return ids.map((id) => pdk.devices.find((d) => d.id === id)?.label ?? id);
}

/** A sentence for the panel when a layout holds devices that are not foundry-proven; null when all are. */
export function signoffCoverageNote(pdk: Pdk, layout: LayoutCell): string | null {
  if (!pdk.layout) return `The ${pdk.manifest.name} package has no layout section, so this layout uses scalable rules and generic layer numbers. Add a "layout" section to its pdk.json (docs/pdk-package-format.md) before sending it to a foundry.`;
  const list = unprovenDevices(pdk, layout);
  if (!list.length) return null;
  return `${list.join(", ")}: the generated shape is a placeholder, not the foundry's device. Run the sign-off checks, and replace ${list.length > 1 ? "these devices" : "this device"} with the foundry's own cell before tapeout.`;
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
  /** Written into an empty run folder first. */
  files: SignoffFile[];
  /** Run in order, in the run folder; a failed step stops the job. */
  steps: SignoffStep[];
  /** Text files read back afterwards. */
  outputs: string[];
}

export interface SignoffStepResult {
  tool: SignoffTool;
  /** Exit code; null when the program could not be started or was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program is not installed. */
  missing?: boolean;
}

export interface SignoffRun {
  steps: SignoffStepResult[];
  outputs: Record<string, string>;
  /** The PDK's tech files are not installed. */
  techMissing?: boolean;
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
  fix: string;
}

export interface SignoffReport {
  check: SignoffCheck;
  title: string;
  /** "ran": the deck ran to the end; "missing": a program or the tech files are not installed; "failed": a program stopped with an error. */
  status: "ran" | "missing" | "failed";
  /** The deck ran and found nothing. */
  clean: boolean;
  findings: SignoffFinding[];
  /** One line for the status bar. */
  summary: string;
  /** What to do when the check could not run. */
  fix?: string;
  /** The tools' own output, for the details view. */
  log: string;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_") || "top";
const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
const toolEnv = (t: PdkSignoffTool) => ({ ...(t.env ?? {}) });

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
  return btoa(out);
}

/** The cell name a layout has in its GDS (and so in every tool). */
export const signoffCellName = (layout: LayoutCell) => layout.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top";

// ---------- Magic DRC ----------

const MAGIC_DRC_OUT = "drc.txt";

function magicDrcScript(cell: string, style: string | undefined): string {
  return [
    `gds read ${cell}.gds`,
    `load ${cell}`,
    "select top cell",
    "expand",
    // Check (and list) a margin around the cell: a width or spacing error at its edge is
    // marked just outside the cell's bounding box, and Magic only reports what the box covers.
    "box grow c 5um",
    "drc euclidean on",
    ...(style ? [`drc style ${style}`] : []),
    "drc check",
    "drc catchup",
    "set oscale [cif scale out]",
    `set f [open ${MAGIC_DRC_OUT} w]`,
    'puts $f "style\\t[drc list style]"',
    "foreach {why boxes} [drc listall why] {",
    "  foreach b $boxes {",
    '    puts $f "rule\\t$why\\t[expr {[lindex $b 0] * $oscale}]\\t[expr {[lindex $b 1] * $oscale}]\\t[expr {[lindex $b 2] * $oscale}]\\t[expr {[lindex $b 3] * $oscale}]"',
    "  }",
    "}",
    'puts $f "done"',
    "close $f",
    "quit -noprompt",
    "",
  ].join("\n");
}

const magicArgs = (t: PdkSignoffTool, script: string) => ["-dnull", "-noconsole", "-rcfile", `{tech}/${t.file}`, script];

// ---------- KLayout DRC ----------

const KLAYOUT_REPORT = "drc.lyrdb";

// ---------- LVS ----------

const LVS_LAYOUT = "layout.spice";
const LVS_SCHEMATIC = "schematic.spice";
const LVS_REPORT = "lvs.txt";

/**
 * The schematic as one `.subckt` whose ports are the layout's ports, in the layout's
 * order and with the layout's names (ground included), for a netlist comparison.
 */
export function lvsSchematicNetlist(circuit: Circuit, pdk: Pdk, cell: string, ports: string[]): string {
  const dut = chipCircuit(circuit).instances as Subcircuit["instances"];
  const sub: Subcircuit = { name: cell, ports: ports.filter((p) => p !== circuit.ground), instances: dut };
  const deck = buildNetlist({ ...circuit, name: cell, subcircuits: [...(circuit.subcircuits ?? []), sub], instances: [], analyses: [] }, pdk).split("\n");
  const first = deck.findIndex((l) => new RegExp(`^\\.subckt\\s+${cell}(\\s|$)`, "i").test(l));
  let last = -1;
  deck.forEach((l, i) => {
    if (i > first && last < 0 && /^\.ends\b/i.test(l)) last = i;
  });
  if (first < 0 || last < 0) return `.subckt ${cell} ${ports.join(" ")}\n.ends\n`;
  // Subcircuits the cell uses come first; the ground the simulator calls node 0 becomes a port.
  const before = deck.slice(0, first).filter((l) => /^\.subckt\b|^\.ends\b|^[a-z]/i.test(l) && !/^\.(include|lib|param|option|temp|global)\b/i.test(l));
  const body = deck.slice(first + 1, last);
  const head = `.subckt ${cell} ${ports.map((p) => (p === circuit.ground ? "0" : p)).join(" ")}`;
  return [`* ${cell}: schematic netlist for LVS (Latchworks, ${pdk.id} ${pdk.version})`, ...before, head, ...body, `.ends ${cell}`, ""].join("\n");
}

function magicExtractScript(cell: string): string {
  return [
    `gds read ${cell}.gds`,
    `load ${cell}`,
    "select top cell",
    "extract all",
    "ext2spice lvs",
    `ext2spice -o ${LVS_LAYOUT}`,
    "quit -noprompt",
    "",
  ].join("\n");
}

// ---------- jobs ----------

export interface SignoffInput {
  pdk: Pdk;
  layout: LayoutCell;
  /** Needed for LVS. */
  circuit?: Circuit;
}

/** The job for one check. Throws with a plain message when the PDK has no deck for it. */
export function buildSignoffJob(check: SignoffCheck, input: SignoffInput): SignoffJob {
  const { pdk, layout } = input;
  const so = pdk.layout?.signoff;
  const info = signoffChecks(pdk).find((c) => c.check === check);
  if (!so || !info) throw new Error(`The ${pdk.manifest.name} package has no deck for this check. Use the built-in check, or pick one of: ${signoffChecks(pdk).map((c) => c.title).join(", ") || "none"}.`);
  const cell = signoffCellName(layout);
  const gds: SignoffFile = { name: `${cell}.gds`, base64: toBase64(exportGds(layout, { pdk })) };
  const base = { check, pdkId: pdk.id, title: info.title };
  if (check === "drc-magic") {
    const t = so.magic!;
    return { ...base, files: [gds, { name: "drc.tcl", text: magicDrcScript(cell, t.style) }], steps: [{ tool: "magic", args: magicArgs(t, "drc.tcl"), env: toolEnv(t) }], outputs: [MAGIC_DRC_OUT] };
  }
  if (check === "drc-klayout") {
    const t = so.klayout!;
    const vars = { gds: `${cell}.gds`, report: KLAYOUT_REPORT, cell };
    const rd = Object.entries(t.variables ?? {}).flatMap(([k, v]) => ["-rd", `${k}=${fill(v, vars)}`]);
    return { ...base, files: [gds], steps: [{ tool: "klayout", args: ["-b", "-r", `{tech}/${t.file}`, ...rd], env: toolEnv(t) }], outputs: [KLAYOUT_REPORT] };
  }
  if (!input.circuit) throw new Error("LVS needs the schematic. Open the cell's schematic and run the check again.");
  const m = so.magic!, n = so.netgen!;
  return {
    ...base,
    files: [gds, { name: "extract.tcl", text: magicExtractScript(cell) }, { name: LVS_SCHEMATIC, text: lvsSchematicNetlist(input.circuit, pdk, cell, layout.ports) }],
    steps: [
      { tool: "magic", args: magicArgs(m, "extract.tcl"), env: toolEnv(m) },
      { tool: "netgen", args: ["-batch", "lvs", `${LVS_LAYOUT} ${cell}`, `${LVS_SCHEMATIC} ${cell}`, `{tech}/${n.file}`, LVS_REPORT], env: toolEnv(n) },
    ],
    outputs: [LVS_LAYOUT, LVS_REPORT],
  };
}

// ---------- reading results ----------

const um = (v: number) => Math.round(v * 1000);

/** What to do about a rule, from the words the deck uses for it. */
function fixFor(rule: string, text: string): string {
  const t = text.toLowerCase();
  const name = rule ? ` (${rule})` : "";
  if (/spac|separation|distance|notch/.test(t)) return `Move the two shapes apart, or merge them if they are the same net${name}; then run the check again.`;
  if (/width|narrow|length/.test(t)) return `Make the shape as wide as the rule asks${name}; then run the check again.`;
  if (/enclos|overlap|surround|extension|extend|cover/.test(t)) return `Extend the outer layer past the inner shape by the distance the rule gives${name}; then run the check again.`;
  if (/area|density/.test(t)) return `Enlarge the shape, or join it to a larger one on the same layer${name}; then run the check again.`;
  if (/grid/.test(t)) return `Put every corner of the shape on the manufacturing grid${name}; then run the check again.`;
  return `Change the layout at the marked place so it meets the rule${name}; then run the check again.`;
}

function parseMagicDrc(text: string, check: SignoffCheck): { findings: SignoffFinding[]; done: boolean } {
  const findings: SignoffFinding[] = [];
  let done = false;
  for (const line of text.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f[0] === "done") done = true;
    if (f[0] !== "rule" || f.length < 6) continue;
    const why = f[1].trim();
    const code = /\(([^()]+)\)\s*$/.exec(why)?.[1] ?? "";
    const [x1, y1, x2, y2] = f.slice(2, 6).map(Number);
    findings.push({ id: `magic${findings.length + 1}`, check, tool: "magic", rule: code || why, message: why, bbox: { x1: um(Math.min(x1, x2)), y1: um(Math.min(y1, y2)), x2: um(Math.max(x1, x2)), y2: um(Math.max(y1, y2)) }, fix: fixFor(code, why) });
  }
  return { findings, done };
}

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Reads a KLayout report database (.lyrdb): one finding per item, with the rule's description. */
export function parseKlayoutReport(xml: string, check: SignoffCheck = "drc-klayout"): SignoffFinding[] {
  const describe = new Map<string, string>();
  for (const m of xml.matchAll(/<category>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>/g)) describe.set(unxml(m[1]).trim(), unxml(m[2]).trim());
  const findings: SignoffFinding[] = [];
  const items = /<items>([\s\S]*)<\/items>/.exec(xml)?.[1] ?? "";
  for (const m of items.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const rule = unxml(/<category>([\s\S]*?)<\/category>/.exec(m[1])?.[1] ?? "").trim().replace(/^'|'$/g, "");
    const xs: number[] = [], ys: number[] = [];
    for (const v of m[1].matchAll(/<value>([\s\S]*?)<\/value>/g)) {
      for (const p of v[1].matchAll(/(-?\d+(?:\.\d+)?(?:e-?\d+)?),(-?\d+(?:\.\d+)?(?:e-?\d+)?)/gi)) {
        xs.push(Number(p[1]));
        ys.push(Number(p[2]));
      }
    }
    const text = describe.get(rule) ?? rule;
    const message = text.replace(new RegExp(`^${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*`), "");
    findings.push({
      id: `klayout${findings.length + 1}`,
      check,
      tool: "klayout",
      rule,
      message: message ? `${message} (${rule})` : rule,
      ...(xs.length ? { bbox: { x1: um(Math.min(...xs)), y1: um(Math.min(...ys)), x2: um(Math.max(...xs)), y2: um(Math.max(...ys)) } } : {}),
      fix: fixFor(rule, text),
    });
  }
  return findings;
}

/** Reads a Netgen comparison report: clean, or one finding per difference it lists. */
export function parseNetgenReport(text: string, check: SignoffCheck = "lvs-netgen"): { clean: boolean; done: boolean; findings: SignoffFinding[] } {
  const lines = text.split(/\r?\n/);
  const finals = lines.filter((l) => /^Final result:/.test(l));
  const final = finals[finals.length - 1] ?? "";
  const done = finals.length > 0;
  const clean = /Circuits match uniquely\.?\s*$/.test(final) && !/property errors/i.test(text);
  const findings: SignoffFinding[] = [];
  const add = (message: string, fix: string) => findings.push({ id: `netgen${findings.length + 1}`, check, tool: "netgen", rule: "lvs", message, fix });
  if (done && !clean) {
    const count = /Circuit 1 contains (\d+) devices?, Circuit 2 contains (\d+) devices?/.exec(text);
    if (count && count[1] !== count[2]) add(`The layout has ${count[1]} devices and the schematic has ${count[2]}.`, "Find the device that is missing or extra (compare the device lists in the report), then draw or remove it and run LVS again.");
    const nets = /Circuit 1 contains (\d+) nets?,\s+Circuit 2 contains (\d+) nets?/.exec(text);
    if (nets && nets[1] !== nets[2]) add(`The layout has ${nets[1]} nets and the schematic has ${nets[2]}.`, nets[1] < nets[2] ? "Two nets are shorted in the layout: look for wires of different nets that touch, separate them and run LVS again." : "A net is open in the layout: connect its unrouted pieces (the ratsnest shows them) and run LVS again.");
    // Property differences: "<device> vs. <device>:" then " w circuit1: 1 circuit2: 2 (delta=...)".
    for (let i = 0; i < lines.length; i++) {
      const p = /^\s*(\S+)\s+circuit1:\s*(\S+)\s+circuit2:\s*(\S+)/.exec(lines[i]);
      if (!p) continue;
      let dev = "";
      for (let k = i - 1; k >= 0 && k > i - 6; k--) {
        const h = /^(.+?) vs\. (.+?):\s*$/.exec(lines[k]);
        if (h) {
          dev = h[2].trim();
          break;
        }
      }
      add(`${dev ? `${dev}: ` : ""}${p[1]} is ${p[2]} in the layout and ${p[3]} in the schematic.`, `Make ${p[1]} the same on both sides: regenerate the layout from the schematic, or change the schematic value, then run LVS again.`);
    }
    if (/failed pin matching/i.test(text)) add("The cell's pins do not match between layout and schematic.", "Give every layout pin the name of its schematic net (labels on the pin shapes), then run LVS again.");
    if (!findings.length) add(final.replace(/^Final result:\s*/, "").trim() || "The netlists do not match.", "Open the report to see which devices and nets differ, fix the layout there and run LVS again.");
  }
  return { clean, done, findings };
}

/** Turns a finished run into a report: findings with a place and a fix, or why the check could not run. */
export function readSignoffRun(job: SignoffJob, run: SignoffRun): SignoffReport {
  const log = run.steps.map((s) => [`$ ${s.tool}`, s.stdout.trim(), s.stderr.trim()].filter(Boolean).join("\n")).join("\n\n");
  const base = { check: job.check, title: job.title, findings: [] as SignoffFinding[], log };
  if (run.techMissing) {
    return { ...base, status: "missing", clean: false, summary: `${job.title}: the PDK's tech files are not installed.`, fix: "Run `npm run setup` (or reinstall Latchworks) to install the PDK's rule decks, then run the check again." };
  }
  const missing = run.steps.find((s) => s.missing);
  if (missing) {
    const t = SIGNOFF_TOOL_INFO[missing.tool];
    return { ...base, status: "missing", clean: false, summary: `${job.title}: ${t.label} is not installed.`, fix: `Install ${t.label} (${t.home}) so that \`${missing.tool}\` is on your PATH, or set ${t.env} to the program's path, then run the check again. The built-in check needs no installation.` };
  }
  const failedStep = (why: string): SignoffReport => {
    const s = run.steps.find((x) => x.code !== 0) ?? run.steps[run.steps.length - 1];
    const t = s ? SIGNOFF_TOOL_INFO[s.tool].label : "The tool";
    return { ...base, status: "failed", clean: false, summary: `${job.title}: ${t} ${why}.`, fix: "Open the tool output below to see why; a version too old for the PDK's deck is the usual cause, so update the tool and run the check again." };
  };
  // A deck that stopped part-way can leave a report behind; it is not a result.
  if (run.steps.length < job.steps.length || run.steps.some((s) => s.code !== 0)) return failedStep("stopped with an error");
  if (job.check === "drc-magic") {
    const { findings, done } = parseMagicDrc(run.outputs[MAGIC_DRC_OUT] ?? "", job.check);
    if (!done) return failedStep("stopped before the check finished");
    return { ...base, status: "ran", clean: !findings.length, findings, summary: findings.length ? `${job.title}: ${findings.length} violation${findings.length > 1 ? "s" : ""}.` : `${job.title}: clean.` };
  }
  if (job.check === "drc-klayout") {
    const xml = run.outputs[KLAYOUT_REPORT];
    if (!xml || !/<report-database>/.test(xml)) return failedStep("wrote no report");
    const findings = parseKlayoutReport(xml, job.check);
    return { ...base, status: "ran", clean: !findings.length, findings, summary: findings.length ? `${job.title}: ${findings.length} violation${findings.length > 1 ? "s" : ""}.` : `${job.title}: clean.` };
  }
  if (!run.outputs[LVS_LAYOUT]) return failedStep("could not extract a netlist from the layout");
  const r = parseNetgenReport(run.outputs[LVS_REPORT] ?? "", job.check);
  if (!r.done) return failedStep("stopped before the comparison finished");
  return { ...base, status: "ran", clean: r.clean, findings: r.findings, summary: r.clean ? `${job.title}: the layout matches the schematic.` : `${job.title}: ${r.findings.length} difference${r.findings.length > 1 ? "s" : ""}.` };
}
