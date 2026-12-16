// Reading a finished sign-off run: the Magic, KLayout and Netgen reports parsed into findings
// with a place and a fix (density, antenna and foundry-cell findings told apart), and the
// report the panels show. Pure; nothing here names a PDK.

import {
  KLAYOUT_LVS_REPORT,
  KLAYOUT_REPORT,
  LVS_LAYOUT,
  LVS_REPORT,
  MAGIC_ANTENNA_OUT,
  MAGIC_DRC_OUT,
  MAGIC_PEX_OUT,
  SIGNOFF_TOOL_INFO,
  type SignoffCheck,
  type SignoffFinding,
  type SignoffFoundryCell,
  type SignoffJob,
  type SignoffReport,
  type SignoffRun,
} from "./signoff-checks.ts";
import { parsePexStats } from "./pex.ts";
import type { Box } from "./layout-types.ts";

/** Reads the antenna script's file: one finding per violation, with its place. */
export function parseMagicAntenna(text: string, check: SignoffCheck = "antenna-magic"): { findings: SignoffFinding[]; done: boolean } {
  const findings: SignoffFinding[] = [];
  let done = false;
  for (const line of text.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f[0] === "done") done = true;
    if (f[0] !== "antenna" || f.length < 6) continue;
    const [x1, y1, x2, y2] = f.slice(2, 6).map(Number);
    const why = f[1].trim() || "This metal is too large for the gate it reaches before a diffusion does (antenna ratio over the limit in Magic's antennacheck).";
    findings.push({ id: `magic-antenna${findings.length + 1}`, check, tool: "magic", rule: "antenna", message: why, bbox: { x1: um(Math.min(x1, x2)), y1: um(Math.min(y1, y2)), x2: um(Math.max(x1, x2)), y2: um(Math.max(y1, y2)) }, fix: ANTENNA_FIX });
  }
  return { findings, done };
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

const ANTENNA_FIX = "Shorten the metal that reaches this gate before the upper layers connect it to a diffusion: jump to a higher metal near the gate, or add an antenna diode (the PDK's `dantenna`/diode) on the net; then run the check again.";

/** What to do about a density finding: too little metal is fixed by fill, too much by slotting or spreading. */
function densityFix(rule: string, message: string): string {
  const name = rule ? ` (${rule})` : "";
  if (/max|exceed|greater|>|too (high|dense)|above/i.test(message)) return `The layer is too dense in this window${name}: spread the wide metal out, slot it, or remove fill there; then run the check again.`;
  return `The layer is too sparse in this window${name}: run Fill to add dummy fill, or draw more metal there; then run the check again.`;
}

function parseMagicDrc(text: string, check: SignoffCheck): { findings: SignoffFinding[]; done: boolean } {
  const findings: SignoffFinding[] = [];
  let done = false;
  for (const line of text.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f[0] === "done") done = true;
    if (f[0] !== "rule" || f.length < 6) continue;
    // Magic writes an empty "()" after a rule its tech file gives no name.
    const why = f[1].trim().replace(/\s*\(\)$/, "");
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
  // A hierarchical deck reports a finding in the cell it lies in, in that cell's own coordinates.
  const top = unxml(/<top-cell>([\s\S]*?)<\/top-cell>/.exec(xml)?.[1] ?? "").trim();
  for (const m of items.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const rule = unxml(/<category>([\s\S]*?)<\/category>/.exec(m[1])?.[1] ?? "").trim().replace(/^'|'$/g, "");
    const xs: number[] = [], ys: number[] = [];
    for (const v of m[1].matchAll(/<value>([\s\S]*?)<\/value>/g)) {
      for (const p of v[1].matchAll(/(-?\d+(?:\.\d+)?(?:e-?\d+)?),(-?\d+(?:\.\d+)?(?:e-?\d+)?)/gi)) {
        xs.push(Number(p[1]));
        ys.push(Number(p[2]));
      }
    }
    const inCell = unxml(/<cell>([\s\S]*?)<\/cell>/.exec(m[1])?.[1] ?? "").trim().replace(/:.*$/, "");
    const text = describe.get(rule) ?? rule;
    // The rule's name leads its description, after a section number in some decks ("5.6. AFil.g: …").
    const message = text.replace(new RegExp(`^(?:\\d+(?:\\.\\d+)*\\.?\\s+)?${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*`), "");
    findings.push({
      id: `klayout${findings.length + 1}`,
      check,
      tool: "klayout",
      rule,
      message: message ? `${message} (${rule})` : rule,
      ...(xs.length ? { bbox: { x1: um(Math.min(...xs)), y1: um(Math.min(...ys)), x2: um(Math.max(...xs)), y2: um(Math.max(...ys)) } } : {}),
      ...(top && inCell && inCell !== top ? { inCell } : {}),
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
    // Subcircuit (and black-box) counts per kind: "name (n)   |name (m) **Mismatch**" or "|(no matching element)".
    const kinds = new Map<string, { text: string; merged: boolean }>();
    for (const l of lines) {
      // Netgen writes a count it merged parallel copies in as "(2->1)": the count before merging is the number of copies.
      // Netgen cuts each column at 43 characters, so a long name leaves only part of the marker ("**M").
      const none = /^\(no matching element\)\s*\|(\S+) \((\d+)(?:->\d+)?\)/.exec(l);
      if (none) {
        kinds.set(none[1], { text: `${none[1]}: none in the layout, ${none[2]} in the schematic.`, merged: false });
        continue;
      }
      const k = /^(\S+) \((\d+)(?:->(\d+))?\)(?: \*+\w*\**)?\s*\|(?:(\S+) \((\d+)(?:->(\d+))?\) \*+\w*\**|\(no matching element\))/.exec(l);
      if (!k) continue;
      const [, name, lay, layMerged, , sch, schMerged] = k;
      // As many on each side, merged into a different number of parallel groups: the copies sit on other nets
      // (a supply split into islands in the layout leaves the decaps on it in as many groups).
      if (sch !== undefined && lay === sch && (layMerged ?? lay) !== (schMerged ?? sch))
        kinds.set(name, { text: `${name}: ${lay} on each side, but merged into ${layMerged ?? lay} parallel group${(layMerged ?? lay) === "1" ? "" : "s"} in the layout and ${schMerged ?? sch} in the schematic: the copies are wired to other nets.`, merged: true });
      else kinds.set(name, { text: `${name}: ${lay} in the layout, ${sch ?? "none"} in the schematic.`, merged: false });
    }
    for (const m of kinds.values())
      add(
        m.text,
        m.merged
          ? "Look at the nets that connect differently (often a supply or bulk net in pieces in the layout): join them, then run LVS again."
          : "Place, remove or swap that kind of cell so both sides have the same number (a pad of the wrong kind shows as one too many of one kind and one too few of another), then run LVS again.",
      );
    // Nets that connect differently: "(no matching net) |Net: out" (schematic) and "Net: in |(no matching net)" (layout).
    const sch = new Set<string>(), lay = new Set<string>();
    for (const l of lines) {
      const a = /^\(no matching net\)\s*\|Net: (\S+)/.exec(l), b = /^Net: (\S+)\s*\|\(no matching net\)/.exec(l);
      if (a) sch.add(a[1]);
      if (b) lay.add(b[1]);
    }
    // A net paired with another in the mismatch fragments ("Net: out |Net: in"): a terminal on the wrong net. Netgen
    // 1.5.336 pairs nets of one name and lists what each side reaches beneath ("  cell/pin = n"): the net connects
    // differently when those lists differ. Nets that only stand beside them in a fragment list the same on both sides.
    const netPart = text.slice(Math.max(0, text.search(/^NET mismatches/m)), text.search(/^DEVICE mismatches/m) > 0 ? text.search(/^DEVICE mismatches/m) : undefined);
    if (/^NET mismatches/m.test(text)) {
      const rows = netPart.split(/\r?\n/);
      for (let i = 0; i < rows.length; i++) {
        const pair = /^Net: (\S+)\s*\|Net: (\S+)\s*$/.exec(rows[i]);
        if (!pair) continue;
        const left: string[] = [], right: string[] = [];
        // Netgen's columns are 43 characters, then "|"; a pin may hold a "|" itself ("(1|3)").
        for (let j = i + 1; j < rows.length && /^\s/.test(rows[j]); j++) {
          const l = rows[j].slice(0, 43), r = rows[j].slice(44);
          if (l.trim()) left.push(l.trim());
          if (r.trim()) right.push(r.trim());
        }
        if (pair[1] !== pair[2] || left.sort().join("\n") !== right.sort().join("\n")) {
          lay.add(pair[1]);
          sch.add(pair[2]);
        }
      }
    }
    if (sch.size || lay.size) add(`These nets connect differently in the layout and the schematic: ${[...new Set([...lay, ...sch])].join(", ")}.`, "Check what each of these nets reaches in the layout (the report lists the pins on each side): a wire to the wrong pad or pin, an open or a short. Fix it and run LVS again.");
    if (/failed pin matching/i.test(text)) {
      // The top cell's pin table is the last one: "name |(no matching pin)" is a layout pin the
      // schematic does not have, "(no matching pin) |name" the other way round.
      const table = text.slice(text.lastIndexOf("Subcircuit pins:"));
      const onlyLayout = new Set<string>(), onlySchematic = new Set<string>();
      for (const l of table.split(/\r?\n/)) {
        const a = /^(\S+)\s*\|\(no matching pin\)/.exec(l), b = /^\(no matching pin\)\s*\|(\S+)/.exec(l);
        if (a) onlyLayout.add(a[1]);
        if (b) onlySchematic.add(b[1]);
      }
      if (onlyLayout.size) add(`The layout has pins the schematic does not: ${[...onlyLayout].join(", ")}.`, "Make them pins in the schematic too, or take the pin shapes off them in the layout (a label alone names a net without making it a pin), then run LVS again.");
      if (onlySchematic.size) add(`The schematic has pins the layout does not: ${[...onlySchematic].join(", ")}.`, "Add a pin for each on its metal in the layout, with a label of its net, then run LVS again.");
      if (!onlyLayout.size && !onlySchematic.size) add("The cell's pins do not match between layout and schematic.", "Give every layout pin the name of its schematic net (labels on the pin shapes), then run LVS again.");
    }
    if (!findings.length) add(final.replace(/^Final result:\s*/, "").trim() || "The netlists do not match.", "Open the report to see which devices and nets differ, fix the layout there and run LVS again.");
  }
  return { clean, done, findings };
}

/**
 * Reads a KLayout LVS database (.lvsdb): the comparison ran when it has a cross-reference
 * section (`Z(`); it is clean when every circuit there matched (status 1) and no error
 * message was written. Unpaired devices and nets, and paired devices whose sizes differ
 * (status W or X), are counted.
 */
export function parseKlayoutLvsReport(text: string, check: SignoffCheck = "lvs-klayout", portTexts: string[] = []): { clean: boolean; done: boolean; findings: SignoffFinding[]; portsNamedByDevices?: string[] } {
  const at = text.search(/^Z\(/m);
  const findings: SignoffFinding[] = [];
  if (at < 0) return { clean: false, done: false, findings };
  const xref = text.slice(at);
  const add = (message: string, fix: string) => findings.push({ id: `klayout-lvs${findings.length + 1}`, check, tool: "klayout", rule: "lvs", message, fix });
  // A circuit's line ("X(cell CELL 1", its body below); a subcircuit pair inside one ("X(23 1 1)", a
  // deep-mode run's placed cells) closes on its line and is not a circuit's status.
  const statuses = [...xref.matchAll(/^\s*X\(([^\s()]+)\s+([^\s()]+)\s+([^\s()]+)\s*$/gm)].map((m) => ({ layout: m[1], schematic: m[2], status: m[3] }));
  const matched = statuses.length > 0 && statuses.every((x) => x.status === "1");
  const all = [...xref.matchAll(/M\(E\s+B\('((?:[^'\\]|\\.)*)'\)\)/g)].map((m) => m[1].replace(/\\(.)/g, "$1"));
  // A top-level port whose layout net is named by the schematic's name and by a device's port text
  // (an inductor's LA, which the deck connects to the net it lies on) was paired by the comparison:
  // only the names differ, by that text.
  const aliases = new Set(portTexts.map((t) => t.toLowerCase()));
  const named: string[] = [];
  const errors = all.filter((e) => {
    const m = /^Port mismatch '([^']*)' vs\. '([^']*)'$/.exec(e);
    if (!m || !aliases.size) return true;
    const names = m[1].split(",").map((n) => n.trim().toLowerCase());
    const own = m[2].trim().toLowerCase();
    if (!names.includes(own) || !names.every((n) => n === own || aliases.has(n))) return true;
    named.push(m[2]);
    return false;
  });
  // KLayout names a net by its labels, so two layout nets may carry one name (a net in pieces, each
  // piece labelled): each is its own difference, told apart by its place among them.
  const netName = (e: string) => /^Net (\S+) is not matching/.exec(e)?.[1];
  const sameName = new Map<string, number>();
  for (const e of errors) if (netName(e)) sameName.set(netName(e)!, (sameName.get(netName(e)!) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const e of errors) {
    const net = netName(e);
    if (!net) {
      add(e, "Open the tool output to see which devices and nets differ, fix the layout there and run LVS again.");
      continue;
    }
    const of = sameName.get(net)!;
    const k = (seen.get(net) ?? 0) + 1;
    seen.set(net, k);
    if (of === 1) add(`Net ${net} of the layout matches no net of the schematic.`, `Check what is connected to ${net} in the layout against the schematic (a missing or extra device, an open or a short), fix it and run LVS again.`);
    else add(`Net ${net} of the layout (${k} of ${of} layout nets of that name) matches no net of the schematic.`, `${of} separate nets of the layout carry the name ${net}: it is most likely in pieces (an open). Join the pieces, or check what is connected to each against the schematic, then run LVS again.`);
  }
  const unpaired = (tag: string) => {
    let layoutOnly = 0, schematicOnly = 0;
    for (const m of xref.matchAll(new RegExp(`^\\s*${tag}\\((\\S+)\\s+(\\S+)\\s`, "gm"))) {
      if (m[1] === "()") schematicOnly++;
      else if (m[2] === "()") layoutOnly++;
    }
    return { layoutOnly, schematicOnly };
  };
  if (!matched) {
    const d = unpaired("D"), n = unpaired("N");
    const resized = [...xref.matchAll(/^\s*D\((\d+)\s+(\d+)\s+([WX])\)/gm)].length;
    if (resized) add(`${resized} device${resized === 1 ? " is" : "s are"} connected as in the schematic but of another size (W, L or value).`, "Make the sizes the same on both sides: regenerate the layout from the schematic, or change the schematic value, then run LVS again.");
    if (d.layoutOnly || d.schematicOnly) add(`${d.layoutOnly} layout device${d.layoutOnly === 1 ? "" : "s"} and ${d.schematicOnly} schematic device${d.schematicOnly === 1 ? "" : "s"} have no partner.`, "Find the device that is missing, extra or of another size (the layout's extracted netlist lists them), draw or change it and run LVS again.");
    // A deep-mode run pairs the placed cells too ("X(23 1 0)": layout and schematic instance, status).
    const cells = [...xref.matchAll(/^\s*X\(([^\s()]+|\(\))\s+([^\s()]+|\(\))\s+([^\s()]+)\)/gm)];
    const rewired = cells.filter((m) => m[1] !== "()" && m[2] !== "()" && m[3] !== "1").length;
    const lone = cells.filter((m) => m[1] === "()" || m[2] === "()").length;
    if (rewired) add(`${rewired} placed cell${rewired === 1 ? " is" : "s are"} wired differently from the schematic's.`, "Compare the nets on those cells' pins in the layout with the schematic's (a route to the wrong pin, an open or a short), fix it and run LVS again.");
    if (lone) add(`${lone} placed cell${lone === 1 ? " has" : "s have"} no partner on the other side.`, "Place the missing cell or remove the extra one so the layout has the schematic's cells, then run LVS again.");
    if (n.layoutOnly || n.schematicOnly) add(`${n.layoutOnly} layout net${n.layoutOnly === 1 ? "" : "s"} and ${n.schematicOnly} schematic net${n.schematicOnly === 1 ? "" : "s"} have no partner.`, "Look for a short (two nets joined) or an open (one net in pieces) in the layout, fix it and run LVS again.");
    if (!findings.length) add("The netlists do not match.", "Open the tool output to see which devices and nets differ, fix the layout there and run LVS again.");
  }
  return { clean: matched && !errors.length, done: true, findings, ...(named.length ? { portsNamedByDevices: named } : {}) };
}

/**
 * Why a Magic step that ran checked nothing, or null: its log says it found no part of the
 * tech file it includes (so no DRC, GDS or extraction rules), or could not read the layout, or
 * the DRC ran with another style than the job asked for. Magic still exits 0 and reports no
 * errors then, so without this the run would read as clean.
 */
export function magicLoadProblem(job: SignoffJob, run: SignoffRun): string | null {
  if (!run.steps.some((s) => s.tool === "magic")) return null;
  const logs = run.steps.filter((s) => s.tool === "magic").map((s) => `${s.stdout}\n${s.stderr}`).join("\n");
  const why: string[] = [];
  const parts = [...new Set([...logs.matchAll(/Couldn't find include file (\S+)/g)].map((m) => m[1]))];
  const sections = [...new Set([...logs.matchAll(/Section "([^"]+)" was missing from/g)].map((m) => m[1]))];
  if (parts.length) why.push(`it found no ${parts.join(", ")} next to the PDK's tech file, so it loaded no ${sections.length ? `${sections.join(", ")} rules` : "rules from them"}`);
  else if (sections.length) why.push(`the PDK's tech file has no ${sections.join(", ")} section`);
  if (/Don't know how to read GDS-II|^Cell \S+ couldn't be read/m.test(logs)) why.push("it could not read the layout");
  const unknown = /"([^"]+)" is not one of the DRC styles/.exec(logs)?.[1];
  const wanted = /^drc style (\S+)/m.exec(job.files.find((f) => f.name === "drc.tcl")?.text ?? "")?.[1];
  const used = /^style\t(.*)$/m.exec(run.outputs[MAGIC_DRC_OUT] ?? "")?.[1]?.trim();
  if (unknown) why.push(`it does not know the DRC style "${unknown}"`);
  else if (wanted && used !== undefined && used !== wanted) why.push(`it checked with the DRC style "${used}" instead of "${wanted}"`);
  return why.length ? why.join("; ") : null;
}

/** Turns a finished run into a report: findings with a place and a fix, or why the check could not run. */
export function readSignoffRun(job: SignoffJob, run: SignoffRun): SignoffReport {
  const read = readJobRun(job, run);
  // The programs that made it (core/version-pins.ts), carried into the report.
  const report = run.tools ? { ...read, tools: run.tools } : read;
  return run.reused ? { ...report, reused: run.reused, summary: `${report.summary.replace(/\.$/, "")} (not run again: same inputs as the run of ${runTime(run.reused.at)}).` } : report;
}

/** An ISO time as "2026-12-14 09:30" in local time. */
function runTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function readJobRun(job: SignoffJob, run: SignoffRun): SignoffReport {
  const res = readRun(job, run);
  const u = job.unplacedBlocks ?? [];
  if (!u.length || res.status !== "ran") return res;
  // The schematic holds blocks the decks cannot read and the layout does not place: whatever
  // the deck says, the layout lacks them.
  const tool = job.steps[job.steps.length - 1]?.tool ?? "netgen";
  const findings: SignoffFinding[] = u.map((b) => ({ id: `unplaced-${b.id}`, check: job.check, tool, rule: "lvs", message: `${b.id} (${b.block}) is in the schematic but not in the layout; its netlist is a SPICE view the deck cannot read, so the deck did not compare it.`, fix: b.fix }));
  const ids = u.map((b) => b.id).join(", ");
  return {
    ...res,
    clean: false,
    findings: [...findings, ...res.findings],
    summary: `${job.title}: ${ids} ${u.length > 1 ? "are" : "is"} missing from the layout (${res.clean ? "the rest matches" : res.summary.replace(/\.$/, "")}).`,
    fix: u[0].fix,
  };
}

function readRun(job: SignoffJob, run: SignoffRun): SignoffReport {
  const log = run.steps.map((s) => [`$ ${s.tool}`, s.stdout.trim(), s.stderr.trim()].filter(Boolean).join("\n")).join("\n\n");
  const base = { check: job.check, title: job.title, findings: [] as SignoffFinding[], log };
  if (run.cancelled) {
    return { ...base, status: "cancelled", clean: false, summary: `${job.title}: cancelled before it finished.`, fix: "Nothing was checked. Run the check again when you want its result (Verify, the deck's Run button)." };
  }
  if (run.techMissing) {
    return { ...base, status: "missing", clean: false, summary: `${job.title}: the PDK's tech files are not installed.`, fix: "Run `npm run setup` (or reinstall Latchworks) to install the PDK's rule decks, then run the check again." };
  }
  const missing = run.steps.find((s) => s.missing);
  if (missing) {
    const t = SIGNOFF_TOOL_INFO[missing.tool];
    // The installers ship KLayout, Magic and Netgen; this is a build without them (or a source checkout before setup).
    return { ...base, status: "missing", clean: false, summary: `${job.title}: ${t.label} was not found; this copy of Latchworks does not include it.`, fix: `Reinstall Latchworks from its download page (the installers include KLayout, Magic and Netgen), or in a source checkout run \`npm run setup\`. You can also install ${t.label} yourself (${t.home}) so that \`${missing.tool}\` is on your PATH, or set ${t.env} to the program's path. Then run the check again. The built-in check needs no installation.` };
  }
  // Magic exits 0 and reports nothing when it loaded no rules or no layout: that is not a clean run.
  const notLoaded = magicLoadProblem(job, run);
  if (notLoaded)
    return {
      ...base,
      status: "failed",
      clean: false,
      summary: `${job.title}: Magic checked nothing: ${notLoaded}.`,
      fix: `This run is not a result. Reinstall Latchworks (in a source checkout, run \`npm run setup ${job.pdkId}\`) so the PDK's tech files are complete, then run the check again; the tool output below names the files Magic could not find.`,
    };
  const failedStep = (why: string): SignoffReport => {
    const s = run.steps.find((x) => x.code !== 0) ?? run.steps[run.steps.length - 1];
    const t = s ? SIGNOFF_TOOL_INFO[s.tool].label : "The tool";
    // Killed by a signal (no exit code, not the time limit): the program crashed.
    if (s && s.code === null && s.timedOutMin === undefined && !s.missing)
      return { ...base, status: "failed", clean: false, summary: `${job.title}: ${t} crashed.`, fix: "The program crashed on this layout (a fault in the tool, not a finding); its output, given with this result, shows how far it got. Run the check again, and if it crashes again, report it with the layout's GDS." };
    return { ...base, status: "failed", clean: false, summary: `${job.title}: ${t} ${why}.`, fix: "The tool's output, given with this result, says why; a version too old for the PDK's deck is the usual cause, so update the tool and run the check again." };
  };
  // Stopped at the time limit: a big layout, not a broken tool.
  const late = run.steps.find((s) => s.timedOutMin !== undefined);
  if (late) {
    const t = SIGNOFF_TOOL_INFO[late.tool].label, m = late.timedOutMin!;
    const limit = m >= 1 ? `${Math.round(m)}-minute` : `${Math.round(m * 600) / 10}-second`;
    return { ...base, status: "failed", clean: false, summary: `${job.title}: ${t} did not finish within the ${limit} limit, so there is no result.`, fix: `Run the check again with more time (the command line's \`signoff --timeout <minutes>\`); a whole chip with fill can take an hour in Magic.` };
  }
  // A deck that stopped part-way can leave a report behind; it is not a result.
  if (run.steps.length < job.steps.length || run.steps.some((s) => s.code !== 0)) return failedStep("stopped with an error");
  // Findings inside a device's marker of a rule the package exempts there (`markerExempt`) are
  // listed apart and do not count.
  // `mine`: findings on the layout's own shapes that lie inside a foundry cell's box (a wire landing on a pad read as its abstract view): yours, not the cell's.
  const drcReport = (all: SignoffFinding[], mine?: Set<SignoffFinding>): SignoffReport => {
    const areas = job.exemptAreas ?? [];
    const exemptOf = (f: SignoffFinding) => (f.bbox ? areas.find((a) => a.rules.includes(f.rule) && f.bbox!.x1 >= a.box.x1 && f.bbox!.x2 <= a.box.x2 && f.bbox!.y1 >= a.box.y1 && f.bbox!.y2 <= a.box.y2) : undefined);
    const exempt = all.flatMap((f) => {
      const a = exemptOf(f);
      return a ? [{ ...f, exempt: a.why, fix: `Nothing to do: ${a.why}` }] : [];
    });
    if (!exempt.length) return drcCounted(all, mine);
    const r = drcCounted(all.filter((f) => !exemptOf(f)), mine);
    const k = exempt.length, rules = [...new Set(exempt.map((f) => f.rule))].join(", ");
    const said = `${k} finding${k === 1 ? "" : "s"} of ${rules} inside ${[...new Set(exempt.map((f) => areas.find((a) => a.why === f.exempt)?.device))].join(", ")}'s marker${k === 1 ? "" : "s"} ${k === 1 ? "is" : "are"} not counted: ${exempt[0].exempt}`;
    return { ...r, findings: [...r.findings, ...exempt], summary: `${r.summary.replace(/\.$/, "")} (${k} exempt inside device markers).`, note: r.note ? `${r.note} ${said}` : said };
  };
  const drcCounted = (findings: SignoffFinding[], mine?: Set<SignoffFinding>): SignoffReport => {
    const placed = inFoundryCells(findings, job.foundryCells).map((p, i) => (mine?.has(findings[i]) ? findings[i] : p));
    const theirs = placed.filter((f) => f.foundryCell), ours = placed.length - theirs.length;
    const n = (k: number) => `${k} violation${k === 1 ? "" : "s"}`;
    const record = foundryRecord(placed, job.foundryCells ?? []);
    // Findings in a structure inside the foundry's cells (no placement of the layout's own): never recorded.
    const loose = new Map<string, SignoffFinding[]>();
    for (const f of theirs) if (!f.foundryPlacement) loose.set(f.foundryCell!, [...(loose.get(f.foundryCell!) ?? []), f]);
    for (const [structure, fs] of loose) record.differences.push(`${structure} (a structure inside the foundry's cells): the package records none, the run found ${fs.length} finding${fs.length === 1 ? "" : "s"} (${[...new Set(fs.map((f) => `"${f.rule}"`))].sort().join(", ")})`);
    if (!theirs.length && !record.differences.length) return { ...base, status: "ran", clean: !placed.length, findings: placed, summary: placed.length ? `${job.title}: ${n(placed.length)}.` : `${job.title}: clean.` };
    const kinds = [...new Set(theirs.map((f) => f.foundryCell!))].join(", ");
    const inside = `${theirs.length} finding${theirs.length === 1 ? "" : "s"} inside the foundry's cells`;
    const differ = `the findings inside the foundry's own cells are not what the package records (${record.differences.join("; ")}). Either the foundry's cell or the deck differs from what the package was checked with, or the package does not record these findings yet: reinstall the PDK (\`npm run setup ${job.pdkId}\`) and run the check again, and if they stay, review them and, when they are the foundry's own, record them in the package (\`layout.devices.<id>.foundryFindings\`, or \`layout.cells.<id>.foundryFindings\` with each finding's box; docs/pdk-package-format.md)`;
    if (ours)
      return {
        ...base,
        status: "ran",
        clean: false,
        findings: placed,
        summary: theirs.length ? `${job.title}: ${n(ours)} in your own layout; ${theirs.length} inside the foundry's cells.` : `${job.title}: ${n(ours)}.`,
        note: `${n(ours)} ${ours === 1 ? "is" : "are"} in your own layout: fix ${ours === 1 ? "it" : "those"} first. ${record.differences.length ? `Also, ${differ}.` : `The ${inside} (${kinds}) are what the package records for them, the foundry's own as it delivers the cells.`}`,
      };
    if (!record.differences.length)
      return {
        ...base,
        status: "ran",
        clean: true,
        findings: placed.map((f) => (f.foundryCell ? { ...f, foundryRecorded: true, fix: `Nothing to do: the package records this finding inside the foundry's cell ${f.foundryCell} as delivered, and the run matched that record. Keep your own shapes out of the cell.` } : f)),
        summary: `${job.title}: clean; ${inside}, as the package records.`,
        note: `Nothing in your own layout was flagged. The ${inside} (${record.matched.join("; ")}) are exactly what the package records for those cells: they are the foundry's own, in its cells as it delivers them, so the check passes. A run that finds more, fewer or other ones inside them fails.`,
      };
    return {
      ...base,
      status: "ran",
      clean: false,
      findings: placed,
      summary: `${job.title}: nothing in your own layout; ${theirs.length} inside the foundry's cells, not what the package records.`,
      note: `Nothing in your own layout was flagged, but ${differ}. Until then the check does not pass.`,
    };
  };
  if (job.check === "drc-magic") {
    const { findings, done } = parseMagicDrc(run.outputs[MAGIC_DRC_OUT] ?? "", job.check);
    if (!done) return failedStep("stopped before the check finished");
    const touches = (ours: Box[]) => (f: SignoffFinding) => !!f.bbox && ours.some((b) => b.x1 <= f.bbox!.x2 && f.bbox!.x1 <= b.x2 && b.y1 <= f.bbox!.y2 && f.bbox!.y1 <= b.y2);
    if (job.flattenedCells?.structures.length) {
      // The cells were read flat, so a finding inside one is the foundry's (held to the record)
      // unless it touches a shape of yours there, which makes it yours.
      const flat = new Set(job.flattenedCells.structures);
      const where = inFoundryCells(findings, job.foundryCells);
      const mine = touches(job.flattenedCells.ours ?? []);
      const report = drcReport(findings, new Set(findings.filter((f, i) => flat.has(where[i].foundryCell ?? "") && mine(f))));
      if (report.status !== "ran") return report;
      const said = `The foundry's ring cells (${job.flattenedCells.structures.join(", ")}) were flattened into the top cell as Magic read them, so this run checked their real geometry together with yours. ${job.flattenedCells.why}`;
      return { ...report, summary: `${report.summary.replace(/\.$/, "")} (foundry ring cells read flat).`, note: report.note ? `${report.note} ${said}` : said };
    }
    if (!job.abstractCells?.structures.length) return drcReport(findings);
    // A finding wholly inside a cell read as its abstract view is of the view's own pins (an
    // abstract leaves out the metal that joins them: IHP's corner rails meet only at a point),
    // unless it touches a shape of yours there (a wire landing on a pad's pin), which stays. Left out, and said.
    const abstract = new Set(job.abstractCells.structures);
    const ours = job.abstractCells.ours ?? [];
    const where = inFoundryCells(findings, job.foundryCells);
    const mine = touches(ours);
    const inAbstract = findings.map((_, i) => abstract.has(where[i].foundryCell ?? ""));
    const yours = new Set(findings.filter((f, i) => inAbstract[i] && mine(f)));
    const kept = findings.filter((f, i) => !inAbstract[i] || yours.has(f));
    const left = findings.length - kept.length;
    const report = drcReport(kept, yours);
    if (report.status !== "ran") return report;
    // The foundry's ring cells were read as abstract views: say what that covers.
    const leftOut = left ? ` ${left} finding${left === 1 ? "" : "s"} wholly inside them (${[...new Set(where.filter((f, i) => inAbstract[i] && !yours.has(findings[i])).map((f) => f.foundryCell!))].join(", ")}) ${left === 1 ? "is" : "are"} of the abstract views' own pins, which leave out the metal joining them, and ${left === 1 ? "was" : "were"} left out.` : "";
    const said = `The foundry's ring cells (${job.abstractCells.structures.join(", ")}) were read as abstract views, their pins only, so this run checked your own wiring and the core against the cells' pins.${leftOut} ${job.abstractCells.why}`;
    return { ...report, summary: `${report.summary.replace(/\.$/, "")} (foundry ring cells as abstract views${left ? `; ${left} inside them left out` : ""}).`, note: report.note ? `${report.note} ${said}` : said };
  }
  if (job.check === "antenna-magic") {
    const { findings, done } = parseMagicAntenna(run.outputs[MAGIC_ANTENNA_OUT] ?? "", job.check);
    if (!done) return failedStep("stopped before the check finished");
    const opaque = new Set(job.opaqueCells?.structures ?? []);
    if (!opaque.size) return drcReport(findings);
    // What Magic reports inside cells its rules do not describe is left out; your own wiring is checked with the cells' diodes counted.
    const where = inFoundryCells(findings, job.foundryCells);
    const kept = findings.filter((_, i) => !opaque.has(where[i].foundryCell ?? ""));
    const report = drcReport(kept);
    const left = findings.length - kept.length;
    const said = `${left ? `${left} finding${left === 1 ? "" : "s"} inside the foundry's ring cells (${[...new Set(where.map((f) => f.foundryCell).filter((s): s is string => !!s && opaque.has(s)))].join(", ")}) ${left === 1 ? "was" : "were"} left out` : "Nothing was reported inside the foundry's ring cells, which would have been left out"}: this run checked your own wiring, with the pads' own diodes counted. ${job.opaqueCells!.why}`;
    return { ...report, summary: left ? `${report.summary.replace(/\.$/, "")} (${left} inside the foundry's ring cells left out).` : report.summary, note: report.note ? `${report.note} ${said}` : said };
  }
  if (job.check === "drc-klayout" || job.check === "antenna-klayout" || job.check === "density-klayout") {
    const xml = run.outputs[KLAYOUT_REPORT];
    if (!xml || !/<report-database>/.test(xml)) return failedStep("wrote no report");
    const findings = parseKlayoutReport(xml, job.check).map((f) => (job.check === "antenna-klayout" ? { ...f, fix: ANTENNA_FIX } : job.check === "density-klayout" ? { ...f, fix: densityFix(f.rule, f.message) } : f));
    // Density is measured in windows across the chip, not in cells: no finding there is the foundry cell's own.
    return job.check === "density-klayout" ? { ...base, status: "ran", clean: !findings.length, findings, summary: findings.length ? `${job.title}: ${findings.length} violation${findings.length > 1 ? "s" : ""}.` : `${job.title}: clean.` } : drcReport(findings);
  }
  if (job.check === "lvs-klayout") {
    const text = run.outputs[KLAYOUT_LVS_REPORT] ?? "";
    const r = parseKlayoutLvsReport(text, job.check, job.portTexts);
    if (!r.done) return failedStep("stopped before the comparison finished");
    const differences = `${r.findings.length} difference${r.findings.length > 1 ? "s" : ""}`;
    const aliased = r.portsNamedByDevices?.length ? { note: `The deck names the net on each inductor port after the port's text (${(job.portTexts ?? []).join(", ")}) as well as your label, so it reported ${r.portsNamedByDevices.join(", ")} as port mismatches; the comparison paired those ports, and only the extra name differs, so they are not counted.` } : {};
    if (!job.coreReport) return { ...base, status: "ran", clean: r.clean, findings: r.findings, summary: r.clean ? `${job.title}: the layout matches the schematic.` : `${job.title}: ${differences}.`, ...aliased };
    const core = parseKlayoutLvsReport(run.outputs[job.coreReport] ?? "", job.check, job.portTexts);
    const coreWords = !core.done ? "The core alone could not be compared (see the tool output)" : core.clean ? "The core alone matches its schematic" : `The core alone does not match its schematic (${core.findings.length} difference${core.findings.length > 1 ? "s" : ""}: ${core.findings.map((f) => f.message).join(" ")})`;
    const ring = "The ring's wiring (each pad, corner and filler present, of the right kind and on the right nets) is compared by LVS with Magic and Netgen, which checks those cells as closed boxes.";
    if (r.clean) return { ...base, status: "ran", clean: true, findings: r.findings, summary: `${job.title}: the chip matches the schematic.`, note: `${coreWords}, and so does the full chip, the foundry's pad cells included.` };
    // The package may record the device differences the foundry's own cells give in the full chip
    // (substrate ties that merge where ring cells abut): when the core matches and every device
    // difference is exactly a recorded one, the chip passes.
    const recorded = (job.foundryCells ?? []).some((c) => c.expected?.devices?.length) || !!job.mergedTies?.length;
    const devs = recorded ? klayoutLvsDeviceDifferences(text) : null;
    const rec = devs ? lvsDeviceRecord(devs, job.foundryCells ?? [], job.mergedTies ?? []) : null;
    const unexplained = devs ? klayoutLvsUnexplainedNets(text, Math.max(0, devs.schematic.length - 1)) : 0;
    if (rec && core.done && core.clean && devs!.layout.length && !rec.differences.length && unexplained === 0)
      return {
        ...base,
        status: "ran",
        clean: true,
        findings: r.findings.map((f) => ({ ...f, foundryRecorded: true, fix: "Nothing to do: this difference follows from device differences the package records inside the foundry's pad cells, and the run matched that record exactly." })),
        summary: `${job.title}: the chip matches the schematic, apart from ${devs!.layout.length} device difference${devs!.layout.length === 1 ? "" : "s"} inside the foundry's cells that the package records${rec.merged ? " or that are the ring's merged substrate ties" : ""}.`,
        note: `${coreWords}. In the full chip the foundry's pad cells give exactly the device differences the package records${rec.merged ? ", or ties merged where the ring cells abut (each with the area of a schematic tie of its class, within 1 %; only how the deck measures a merged tie's perimeter differs)" : ""} (${rec.matched.join("; ")}): the foundry's own, from its cells as they abut, so the check passes. KLayout pairs nets by their devices, so the net differences it also lists (${r.findings.filter((f) => !/devices? (are|is) connected/.test(f.message)).length}) follow from those devices and are not held to a record one by one. ${ring} A run with any other device difference fails.`,
      };
    const recordNote = rec && rec.differences.length ? ` The device differences are not what the package records for the foundry's cells (${rec.differences.join("; ")}).` : unexplained > 0 ? ` The chip has ${unexplained} net difference${unexplained === 1 ? "" : "s"} not explained by the recorded foundry-cell device differences (an open or short in the pad ring).` : "";
    const where = klayoutLvsDifferencesInFoundryCells(text, job.foundryCells ?? []);
    const placed = where ? `${where.devices} device difference${where.devices === 1 ? "" : "s"} ${where.inside === where.devices ? `${where.devices === 1 ? "lies" : "all lie"} inside the foundry's cells (${where.cells.join(", ")})` : `(${where.inside} inside the foundry's cells, ${where.devices - where.inside} in your own layout)`}` : "";
    const differs = core.clean && where && where.devices > 0 && where.inside === where.devices && !where.unplaced;
    return {
      ...base,
      status: "ran",
      clean: false,
      findings: r.findings,
      summary: `${job.title}: ${core.clean ? "the core matches; " : ""}the full chip has ${differences}${differs ? `, its ${where.devices} device difference${where.devices === 1 ? "" : "s"} inside the foundry's pad cells` : ""}.`,
      note: `${coreWords}. The full chip, with the foundry's pad cells extracted from their layout, has ${differences}${placed ? `; its ${placed}` : ""}${where?.unplaced ? `; ${where.unplaced} schematic device${where.unplaced === 1 ? "" : "s"} could not be placed` : ""}. ${differs ? "The check is not clean, and the difference comes from inside the foundry's cells, not from your layout. " : ""}${recordNote ? `${recordNote.trim()} ` : ""}${ring}`,
    };
  }
  if (job.check === "pex-magic") {
    const text = run.outputs[MAGIC_PEX_OUT] ?? "";
    if (!/^\s*\.subckt\s/im.test(text)) return failedStep("wrote no extracted netlist");
    const st = parsePexStats(text);
    return { ...base, status: "ran", clean: true, summary: `${job.title}: ${st.devices} devices, ${st.resistors} resistors, ${st.capacitors} capacitors (${st.couplingCaps} coupling).` };
  }
  if (!run.outputs[LVS_LAYOUT]) return failedStep("could not extract a netlist from the layout");
  const r = parseNetgenReport(run.outputs[LVS_REPORT] ?? "", job.check);
  if (!r.done) return failedStep("stopped before the comparison finished");
  const summary = r.clean ? `${job.title}: the layout matches the schematic.` : `${job.title}: ${r.findings.length} difference${r.findings.length > 1 ? "s" : ""}.`;
  if (!job.blackBoxes?.length) return withUncompared(job, { ...base, status: "ran", clean: r.clean, findings: r.findings, summary }, run);
  const devices = new Set(job.blackBoxDevices ?? []);
  const ring = job.blackBoxes.filter((s) => !devices.has(s));
  if (!ring.length) {
    // Only device cells (bipolars, ESD diodes) boxed: the rest of the layout is compared device for device.
    const what = `The foundry's device cells (${[...devices].join(", ")}) were compared as closed boxes with their terminals as pins: each copy must be present, of the right kind and wired to the right nets; what is inside them is the foundry's own, taken as delivered.`;
    const blindDev = "This comparison does not look inside those cells, and it does not see a wire of yours drawn through one; the built-in DRC flags such a wire (each cell's keep-out), so run it too.";
    return withUncompared(job, {
      ...base,
      status: "ran",
      clean: r.clean,
      findings: r.findings,
      summary: r.clean ? `${job.title}: the layout matches the schematic (foundry device cells compared as closed boxes).` : `${summary} (foundry device cells compared as closed boxes)`,
      note: r.clean ? `${what} They are, and the rest of the layout matches its schematic device for device. ${blindDev}` : `${what} The differences below are in the wiring of those cells or in the rest of the layout. ${blindDev}`,
    }, run);
  }
  const boxes = `The foundry's ring cells (${ring.join(", ")}) were compared as closed boxes: each must be present, of the right kind and wired to the right nets; what is inside them is the foundry's own, taken as delivered.${devices.size ? ` So were its device cells (${[...devices].join(", ")}), with their terminals as pins.` : ""}`;
  const blind = "This comparison does not look inside those cells: it does not check the foundry's circuits there, and it does not see a wire of yours drawn through a pad, corner or filler. The built-in DRC flags such a wire (each cell's keep-out), so run it too.";
  return withUncompared(job, {
    ...base,
    status: "ran",
    clean: r.clean,
    findings: r.findings,
    summary: r.clean ? `${job.title}: the core and the ring's wiring match the schematic (pad cells compared as closed boxes).` : `${summary} (pad cells compared as closed boxes)`,
    note: r.clean ? `${boxes} They are, and your core matches its schematic device for device. ${blind}` : `${boxes} The differences below are in your core or in the ring's wiring. ${blind}`,
  }, run);
}

/** A check that left devices out (`job.uncompared`) says so, and why, in its summary and note. */
function withUncompared(job: SignoffJob, res: SignoffReport, run?: SignoffRun): SignoffReport {
  const u = job.uncompared ?? [];
  if (!u.length || res.status !== "ran") return res;
  const names = [...new Set(u.map((d) => d.label))].join(", ");
  const why = u.map((d) => `${d.label}: ${d.why}`).join(" ");
  // Netgen refuses a cell with no devices on either side ("has no elements and/or nodes. Not checked"):
  // only accept that when the extracted layout netlist actually contains the uncompared device(s)
  // (e.g. N-lines for Verilog-A) and no unexpected devices or shorted/missing subcircuit ports.
  if (!res.clean && res.findings.length > 0 && res.findings.every((f) => /no elements and\/or nodes/.test(f.message))) {
    const laySpice = run?.outputs[LVS_LAYOUT] ?? "";
    const schSpice = job.files.find((f) => f.name.endsWith(".spice") || f.name.endsWith(".cdl"))?.text ?? "";
    // A cut coil (`coilsCut`) leaves nothing of the inductor in the extraction.
    const hasUncompared = /^\s*N\S+/im.test(laySpice) || !!job.coilsCut;
    const hasOther = /^\s*[MQRCDLX]\S+/im.test(laySpice.replace(/^\s*\..*$/gm, ""));
    const layPorts = /^\s*\.subckt\s+\S+(.*)$/im.exec(laySpice)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
    const schPorts = /^\s*\.subckt\s+\S+(.*)$/im.exec(schSpice)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (!hasUncompared || hasOther || (schPorts.length > 0 && layPorts.length < schPorts.length)) {
      return {
        ...res,
        clean: false,
        summary: `${res.title}: nothing compared, and the extracted layout does not match the expected uncompared device(s).`,
        note: `Netgen could not compare ${names} (${why}), and the extracted layout ${!hasUncompared ? "contains no uncompared device" : hasOther ? "contains unexpected devices" : `has ${layPorts.length} port(s) instead of ${schPorts.length}`}.`,
      };
    }
    return {
      ...res,
      clean: true,
      findings: [],
      summary: `${res.title}: nothing to compare (${names} not compared by this check).`,
      note: `Every device of this layout is one this check cannot compare (${names}): ${why} Run the package's other LVS check to compare ${u.length === 1 ? "it" : "them"}.`,
    };
  }
  return {
    ...res,
    summary: `${res.summary.replace(/\.$/, "")} (${names} not compared by this check).`,
    note: `${res.note ? `${res.note} ` : ""}This check does not compare ${names}: ${why} It compares everything else; run the other LVS check of this package to compare ${u.length === 1 ? "that device" : "those devices"}.`,
  };
}

/** A box of the top cell in a placed foundry cell's own coordinates (the inverse of its placement). */
export function cellLocalBox(place: NonNullable<SignoffFoundryCell["place"]>, b: { x1: number; y1: number; x2: number; y2: number }) {
  const inv = (x: number, y: number) => {
    const qx = x - place.x, qy = y - place.y;
    const [ux, uy] = place.rot === 90 ? [qy, -qx] : place.rot === 180 ? [-qx, -qy] : place.rot === 270 ? [-qy, qx] : [qx, qy];
    return { x: ux + 0, y: (place.mirror ? -uy : uy) + 0 };
  };
  const a = inv(b.x1, b.y1), c = inv(b.x2, b.y2);
  return { x1: Math.min(a.x, c.x), y1: Math.min(a.y, c.y), x2: Math.max(a.x, c.x), y2: Math.max(a.y, c.y) };
}

/** A box in a placed foundry cell's own coordinates, in the top cell's (the inverse of `cellLocalBox`). */
export function cellTopBox(place: NonNullable<SignoffFoundryCell["place"]>, b: { x1: number; y1: number; x2: number; y2: number }) {
  const fwd = (x: number, y: number) => {
    const my = place.mirror ? -y : y;
    const [ux, uy] = place.rot === 90 ? [-my, x] : place.rot === 180 ? [-x, -my] : place.rot === 270 ? [my, -x] : [x, my];
    return { x: ux + place.x, y: uy + place.y };
  };
  const a = fwd(b.x1, b.y1), c = fwd(b.x2, b.y2);
  return { x1: Math.min(a.x, c.x), y1: Math.min(a.y, c.y), x2: Math.max(a.x, c.x), y2: Math.max(a.y, c.y) };
}

const boxWords = (b: { x1: number; y1: number; x2: number; y2: number }) => `(${[b.x1, b.y1, b.x2, b.y2].map((v) => (v / 1000).toFixed(3).replace(/\.?0+$/, "")).join(", ")}) µm`;

/**
 * Holds the findings inside each foundry placement to what the package records for it
 * (`SignoffFoundryCell.expected`; none when absent): the same count and, when the package names
 * them, the same rules. When the record gives each finding's box (`expected.findings`), every
 * finding must lie exactly at a recorded box in the cell's own coordinates, each recorded one
 * found once, so a new finding of the same rule elsewhere in the cell still fails. `differences`
 * says, per placement that differs, what was expected and what was found; `matched` describes
 * each placement that has recorded findings and matched.
 */
export function foundryRecord(findings: SignoffFinding[], cells: SignoffFoundryCell[]): { differences: string[]; matched: string[] } {
  const differences: string[] = [], same = new Map<string, string[]>();
  const words = (count: number, rules: string[]) => (count ? `${count} finding${count === 1 ? "" : "s"}${rules.length ? ` (${rules.map((r) => `"${r}"`).join(", ")})` : ""}` : "none");
  for (const c of cells) {
    const got = findings.filter((f) => f.foundryPlacement === c.id);
    // LVS device records are matched by the LVS reader, not here.
    const want = c.expected && !c.expected.devices ? c.expected : { count: 0, rules: [] };
    const gotRules = [...new Set(got.map((f) => f.rule))].sort();
    const wantRules = [...new Set(want.rules)].sort();
    const rulesMatch = !wantRules.length || (gotRules.length === wantRules.length && gotRules.every((r, i) => r === wantRules[i]));
    let placesMatch = true;
    if (want.count && "findings" in want && want.findings && c.place) {
      const left = [...want.findings];
      const extra: string[] = [];
      for (const f of got) {
        const local = f.bbox ? cellLocalBox(c.place, f.bbox) : null;
        const k = local ? left.findIndex((w) => w.rule === f.rule && w.box.x1 === local.x1 && w.box.y1 === local.y1 && w.box.x2 === local.x2 && w.box.y2 === local.y2) : -1;
        if (k >= 0) left.splice(k, 1);
        else extra.push(`"${f.rule}" at ${local ? boxWords(local) : "no place"}`);
      }
      if (left.length || extra.length) {
        placesMatch = false;
        differences.push(`${c.id} (${c.structure}): ${extra.length ? `found ${extra.join(", ")}, which the package does not record there` : ""}${extra.length && left.length ? "; " : ""}${left.length ? `the package records ${left.map((w) => `"${w.rule}" at ${boxWords(w.box)}`).join(", ")}, which the run did not find` : ""} (in the cell's own coordinates)`);
        continue;
      }
    }
    if (got.length === want.count && rulesMatch && placesMatch) {
      const key = `${words(want.count, wantRules)} in ${c.structure}`;
      if (want.count) same.set(key, [...(same.get(key) ?? []), c.id]);
      continue;
    }
    differences.push(`${c.id} (${c.structure}): the package records ${words(want.count, wantRules)}, the run found ${words(got.length, gotRules)}`);
  }
  const matched = [...same].map(([what, ids]) => `${what} (${ids.length > 1 ? "each of " : ""}${ids.join(", ")})`);
  return { differences, matched };
}

/** Marks the findings that lie wholly inside a foundry cell the layout places. */
function inFoundryCells(findings: SignoffFinding[], cells: SignoffFoundryCell[] | undefined): SignoffFinding[] {
  if (!cells?.length) return findings.map(({ inCell: _c, ...f }) => f);
  return findings.map(({ inCell, ...f }) => {
    // Reported inside a structure (a hierarchical deck), in its own coordinates: a foundry cell
    // the layout places is shown at its first placement; a structure inside one has no place here.
    if (inCell) {
      const of = cells.filter((c) => c.structure === inCell);
      const at = of.find((c) => c.place);
      const where = f.bbox ? ` at ${boxWords(f.bbox)} in the cell's own coordinates` : "";
      const fix = `This is in the foundry's own cell as it delivers it, or where two of its cells overlap. If none of your shapes reach into the cell there, leave it unchanged and confirm with the foundry (or its other DRC deck) that this is expected; if yours do, move them out of the cell and run the check again.`;
      if (!at) {
        const { bbox: _b, ...rest } = f;
        return { ...rest, foundryCell: inCell, message: `Inside the foundry's structure ${inCell}${where}: ${f.message}`, fix };
      }
      return {
        ...f,
        ...(f.bbox ? { bbox: cellTopBox(at.place!, f.bbox) } : {}),
        foundryCell: inCell,
        foundryPlacement: at.id,
        message: `Inside the foundry's cell ${inCell} (${of.length > 1 ? `each of its ${of.length} placements; shown in ${at.id}` : at.id}): ${f.message}`,
        fix,
      };
    }
    const b = f.bbox;
    const c = b && cells.find((c) => b.x1 >= c.box.x1 && b.x2 <= c.box.x2 && b.y1 >= c.box.y1 && b.y2 <= c.box.y2);
    if (!c) return f;
    return {
      ...f,
      foundryCell: c.structure,
      foundryPlacement: c.id,
      message: `Inside the foundry's cell ${c.structure} (${c.id}): ${f.message}`,
      fix: `This is in the foundry's own cell as it delivers it. If none of your shapes reach into ${c.id} here, leave the cell unchanged and confirm with the foundry (or its other DRC deck) that this is expected; if yours do, move them out of the cell and run the check again.`,
    };
  });
}

/**
 * The devices KLayout LVS could not pair exactly (another size, or no partner), on each side:
 * the layout's with their class, compared values and place, the schematic's with class and
 * values. The two lists are kept apart: the database's cross-reference does not always pair a
 * differing layout device with its like-for-like schematic device.
 */
export interface KlayoutDeviceDifferences {
  /** `parts`: where the devices KLayout combined into this one lie (a tie merged along the ring), when it combined any. */
  layout: { device: string; values: Record<string, number>; at: { x: number; y: number } | null; parts?: { x: number; y: number }[] }[];
  schematic: { device: string; values: Record<string, number> }[];
}

/** The device differences of a KLayout LVS database. Null when the database has no comparison. */
export function klayoutLvsDeviceDifferences(text: string): KlayoutDeviceDifferences | null {
  const at = text.search(/^Z\(/m), layoutEnd = text.search(/^H\(/m);
  if (at < 0 || layoutEnd < 0) return null;
  const unit = Number(/^\s*U\(([\d.eE+-]+)\)/m.exec(text)?.[1] ?? "0.001") * 1000;
  type Dev = { device: string; values: Record<string, number>; at: { x: number; y: number } | null; parts?: { x: number; y: number }[] };
  const devices = (part: string, placed: boolean) => {
    const out = new Map<string, Dev>();
    let open: Dev | null = null;
    // The combined devices' offsets from the device's own position, which follows them.
    let offsets: { x: number; y: number }[] = [];
    // A combined device line in another form than read here: its parts are unknown, so none are given.
    let unread = false;
    for (const line of part.split(/\r?\n/)) {
      const d = /^  D\((\d+) (\S+)/.exec(line);
      if (d) {
        open = { device: d[2].replace(/^D\$/, "").replace(/\$\d+$/, "").toLowerCase(), values: {}, at: null };
        out.set(d[1], open);
        offsets = [];
        unread = false;
        continue;
      }
      if (!open) continue;
      if (/^  \)/.test(line)) {
        const at = open.at;
        if (at && offsets.length && !unread) open.parts = offsets.map((o) => ({ x: at.x + o.x, y: at.y + o.y }));
        open = null;
        continue;
      }
      const sub = placed && /^   D\(\S+ Y\((?:[rm]\d+ )?(?:\*[\d.]+ )?(-?\d+) (-?\d+)\)\)/.exec(line);
      if (sub) offsets.push({ x: Number(sub[1]) * unit, y: Number(sub[2]) * unit });
      else if (placed && /^   D\(/.test(line)) unread = true;
      const y = placed && /^   Y\((-?\d+) (-?\d+)\)/.exec(line);
      if (y) open.at = { x: Number(y[1]) * unit, y: Number(y[2]) * unit };
      const e = /^   E\((\w+) ([-\d.eE+]+)\)/.exec(line);
      if (e) open.values[e[1]] = Number(e[2]);
    }
    return out;
  };
  const lay = devices(text.slice(0, layoutEnd), true), sch = devices(text.slice(layoutEnd, at), false);
  const out: KlayoutDeviceDifferences = { layout: [], schematic: [] };
  for (const m of text.slice(at).matchAll(/^\s*D\((\S+)\s+(\S+)\s+(\S+)\)/gm)) {
    const [, l, s, st] = m;
    if (!(l === "()" || s === "()" || st === "W" || st === "X")) continue;
    const L = l === "()" ? undefined : lay.get(l), S = s === "()" ? undefined : sch.get(s);
    if (L) out.layout.push(L);
    if (S) out.schematic.push({ device: S.device, values: S.values });
  }
  return out;
}

/**
 * Counts net and pin differences in a KLayout LVS database that are not explained by the recorded
 * foundry-cell device differences: any unpaired layout net (`N(l () ...)`), any pin mismatch
 * (`P(l s 0|X)`), plus any unpaired schematic nets (`N(() s ...)`) beyond `allowedSchOnly`.
 */
export function klayoutLvsUnexplainedNets(text: string, allowedSchOnly = 0): number {
  const at = text.search(/^Z\(/m);
  if (at < 0) return 0;
  const xref = text.slice(at);
  let layOnly = 0, schOnly = 0, pinBad = 0;
  for (const m of xref.matchAll(/^\s*N\((\S+)\s+(\S+)\s+(\S+)\)/gm)) {
    const [, l, s] = m;
    if (l !== "()" && s === "()") layOnly++;
    else if (l === "()" && s !== "()") schOnly++;
  }
  for (const m of xref.matchAll(/^\s*P\((\S+)\s+(\S+)\s+(\S+)\)/gm)) {
    const [, , , st] = m;
    if (st !== "1") pinBad++;
  }
  return layOnly + pinBad + Math.max(0, schOnly - allowedSchOnly);
}

/**
 * Holds a chip's KLayout LVS device differences to what the package records inside the foundry
 * cells (`SignoffFoundryCell.expected.devices`): each differing layout device must lie in a
 * placement whose record has a device of that class with exactly those values, each recorded
 * one found once, and the differing schematic devices must be exactly the recorded schematic
 * sides. A tie device of `mergedTies` (the package's `klayoutLvs.mergedTies`) inside a foundry
 * cell that no record matches pairs instead with a schematic tie of its class whose area is
 * within 1 % (`merged` counts them): the ring's substrate tie, merged where its cells abut.
 * `differences` says what does not match.
 */
export function lvsDeviceRecord(found: KlayoutDeviceDifferences, cells: SignoffFoundryCell[], mergedTies: string[] = []): { differences: string[]; matched: string[]; merged: number } {
  const differences: string[] = [], matched: string[] = [];
  let merged = 0;
  const left = new Map(cells.filter((c) => c.expected?.devices?.length).map((c) => [c.id, [...c.expected!.devices!]]));
  const same = (want: Record<string, number>, got: Record<string, number>) => Object.entries(want).every(([k, v]) => got[k] !== undefined && Math.abs(got[k] - v) <= 1e-9 * Math.max(1, Math.abs(v)));
  const vals = (p: Record<string, number>) => Object.entries(p).map(([k, v]) => `${k}=${v}`).join(" ") || "none";
  const schematic = [...found.schematic];
  const cellAt = (p: { x: number; y: number }) => cells.find((c) => p.x >= c.box.x1 && p.x <= c.box.x2 && p.y >= c.box.y1 && p.y <= c.box.y2);
  for (const d of found.layout) {
    let c = d.at && cellAt(d.at);
    // A tie merged along a side of the ring sits, for KLayout, at the merged shape's centre (inside
    // the ring on a large die): it is in the ring when every tie it merged is, and counts as the first's.
    if (!c && mergedTies.includes(d.device) && d.parts?.length) {
      const in_ = d.parts.map(cellAt);
      if (in_.every(Boolean)) c = in_[0];
    }
    if (!c) {
      differences.push(`a ${d.device} device (${vals(d.values)}) ${d.at ? `at (${(d.at.x / 1000).toFixed(3)}, ${(d.at.y / 1000).toFixed(3)}) µm, outside the foundry's cells` : "with no place"}`);
      continue;
    }
    const list = left.get(c.id) ?? [];
    const k = list.findIndex((w) => w.device === d.device && same(w.layout, d.values));
    // A tie of the ring merged across abutting cells: it pairs with a schematic tie of its class
    // whose area is within 1 % of its own (its perimeter is measured over the merged shape).
    const area = (v: Record<string, number>) => v.A ?? v.a;
    const tie = k < 0 && mergedTies.includes(d.device) && area(d.values) !== undefined
      ? schematic.findIndex((x) => x.device === d.device && area(x.values) !== undefined && (x.values.m ?? 1) === (d.values.m ?? 1) && Math.abs(area(x.values)! - area(d.values)!) <= 0.01 * Math.max(Math.abs(area(x.values)!), Math.abs(area(d.values)!)))
      : -1;
    if (tie >= 0) {
      const x = schematic.splice(tie, 1)[0];
      merged++;
      matched.push(`${c.id} (${c.structure}): ${d.device} merged across abutting ring cells, layout ${vals(d.values)} against schematic ${vals(x.values)}`);
      continue;
    }
    if (k < 0) {
      differences.push(`${c.id} (${c.structure}): a ${d.device} device with ${vals(d.values)}, which the package does not record there`);
      continue;
    }
    const w = list.splice(k, 1)[0];
    const j = schematic.findIndex((x) => x.device === w.device && same(w.schematic, x.values));
    if (j < 0) {
      differences.push(`${c.id} (${c.structure}): the ${d.device} device's schematic side is not the recorded ${vals(w.schematic)}`);
      continue;
    }
    schematic.splice(j, 1);
    matched.push(`${c.id} (${c.structure}): ${d.device}, layout ${vals(w.layout)} against schematic ${vals(w.schematic)}`);
  }
  for (const x of schematic) differences.push(`a schematic ${x.device} device (${vals(x.values)}) that no recorded difference accounts for`);
  for (const [id, list] of left) {
    const c = cells.find((x) => x.id === id)!;
    for (const w of list) differences.push(`${id} (${c.structure}): the package records a ${w.device} device with layout ${vals(w.layout)} against schematic ${vals(w.schematic)}, which the run did not find`);
  }
  return { differences, matched, merged };
}

/**
 * Where a KLayout LVS database places the layout devices that differ (another size, or no
 * partner): how many lie inside the given foundry cells, and which cells. Schematic devices
 * with no partner have no place (`unplaced`). Null when the database has no layout section.
 */
export function klayoutLvsDifferencesInFoundryCells(text: string, cells: SignoffFoundryCell[]): { devices: number; inside: number; cells: string[]; unplaced: number } | null {
  const at = text.search(/^Z\(/m), layoutEnd = text.search(/^H\(/m);
  if (at < 0 || layoutEnd < 0) return null;
  const unit = Number(/^\s*U\(([\d.eE+-]+)\)/m.exec(text)?.[1] ?? "0.001") * 1000; // nm per database unit
  // The layout's devices and where they are: "  D(<id> <class>" then its own "   Y(<x> <y>)".
  const spot = new Map<string, { x: number; y: number }>();
  let open: string | null = null;
  for (const line of text.slice(0, layoutEnd).split(/\r?\n/)) {
    const d = /^  D\((\d+) /.exec(line);
    if (d) {
      open = d[1];
      continue;
    }
    const y = open && /^   Y\((-?\d+) (-?\d+)\)/.exec(line);
    if (y && open) {
      spot.set(open, { x: Number(y[1]) * unit, y: Number(y[2]) * unit });
      open = null;
    }
  }
  const differing: string[] = [];
  let unplaced = 0;
  for (const m of text.slice(at).matchAll(/^\s*D\((\S+)\s+(\S+)\s+(\S+)\)/gm)) {
    const [, l, s, st] = m;
    if (l === "()") unplaced++;
    else if (s === "()" || st === "W" || st === "X") differing.push(l);
  }
  const hit = new Set<string>();
  let inside = 0;
  for (const id of differing) {
    const p = spot.get(id);
    const c = p && cells.find((c) => p.x >= c.box.x1 && p.x <= c.box.x2 && p.y >= c.box.y1 && p.y <= c.box.y2);
    if (c) {
      inside++;
      hit.add(c.structure);
    } else if (!p) unplaced++;
  }
  return { devices: differing.length, inside, cells: [...hit], unplaced };
}
