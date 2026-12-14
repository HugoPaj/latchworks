// Building a sign-off job: the GDS, the Magic and KLayout scripts and the LVS netlists (the
// schematic as one subcircuit, the foundry cells compared as black boxes with their LEF
// abstracts), and the steps to run, for each check the package declares a deck for. Running
// it is the backend's part. Pure; nothing here names a PDK.

import { chipCircuit } from "./chip-parts.ts";
import { exportGds, extractLayout, flattenBlocks, gdsCellName, isShortedMos, schematicDevices, unplacedRawBlocks, type LayoutCell } from "./layout.ts";
import { buildNetlist, type Circuit, type DeviceInstance, type Subcircuit } from "./netlist.ts";
import { fingerKey, findDevice, lvsNaming } from "./pdk.ts";
import { chipCore, padRingCircuit } from "./pad-ring.ts";
import { harnessCircuit, harnessGroundName } from "./harness.ts";
import { flattenLayout, layoutLibrary, overlaps } from "./layout-spatial.ts";
import type { Box } from "./layout-types.ts";
import { foundryCellsOf, foundryGdsBytes, foundryStructures } from "./foundry-cells.ts";
import { macroPortName, placedMacros, rawSubcktPorts } from "./layout-macro.ts";
import type { Pdk, PdkSignoffTool } from "./pdk.ts";
import {
  KLAYOUT_CORE_REPORT,
  KLAYOUT_LVS_LAYOUT,
  KLAYOUT_LVS_REPORT,
  KLAYOUT_REPORT,
  LVS_LAYOUT,
  LVS_REPORT,
  LVS_SCHEMATIC,
  MAGIC_ANTENNA_OUT,
  MAGIC_DRC_OUT,
  fill,
  signoffCellName,
  signoffChecks,
  type SignoffCheck,
  type SignoffFile,
  type SignoffFoundryCell,
  type SignoffJob,
  type SignoffStep,
} from "./signoff-checks.ts";

const toolEnv = (t: PdkSignoffTool) => ({ ...(t.env ?? {}) });

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
  return btoa(out);
}

// ---------- Magic DRC ----------

const LVS_ABSTRACTS = "abstracts.lef";

function magicDrcScript(cell: string, style: string | undefined, abstracts = false, flatten: string[] = []): string {
  return [
    // Magic checks in the background as cells are read and painted; here every check is explicit.
    "drc off",
    "drc euclidean on",
    ...(style ? [`drc style ${style}`] : []),
    // Nothing is marked for checking as the GDS is read: only what is named below is checked.
    "gds drccheck no",
    // Masks Magic rebuilds from its own layers (a high-resistance poly's implant around its body) are checked
    // as drawn in the file, as Tiny Tapeout's and Efabless' prechecks read them.
    "gds maskhints yes",
    // Foundry cells read as abstract views: the same-named (empty) structures of the GDS are not read over them.
    ...(abstracts ? [`lef read ${LVS_ABSTRACTS}`, "gds noduplicates true"] : []),
    // Structures flattened into the cell that places them as the GDS is read.
    ...flatten.map((s) => `gds flatglob {${s}}`),
    `gds read ${cell}.gds`,
    // "drc listall why" runs the rules over the top cell and its interactions itself, and takes
    // the errors inside each placed cell from that cell's own check (Magic's DRCWhyAll reads no
    // error the top cell's own check would leave). So the placed cells are checked first, and the
    // chip once: the same findings as checking the whole chip and then naming its errors, which
    // ran the rules over it twice.
    `foreach c [cellname list children ${cell}] {`,
    "  load $c",
    "  select top cell",
    "  drc check",
    "}",
    "drc catchup",
    `load ${cell}`,
    "select top cell",
    "expand",
    // Check (and list) a margin around the cell: a width or spacing error at its edge is
    // marked just outside the cell's bounding box, and Magic only reports what the box covers.
    "box grow c 5um",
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

/**
 * Extraction for connectivity and devices only: LVS netlists (`ext2spice lvs`) and the antenna
 * check use no parasitics, and extracting them is most of the time on a pad ring (one package's
 * antenna run: 216 s to 48 s). Background DRC is off too: nothing reads it here.
 */
const MAGIC_EXTRACT_DEVICES_ONLY = ["drc off", "extract no capacitance", "extract no coupling", "extract no resistance", "extract no adjust", "extract no length"];

/**
 * Magic's antenna check: extract the layout (in the run folder), run `antennacheck`, and write
 * one line per violation it marks (as feedback: the place and Magic's own sentence).
 */
function magicAntennaScript(cell: string): string {
  return [
    `gds read ${cell}.gds`,
    `load ${cell}`,
    "select top cell",
    "extract do local",
    ...MAGIC_EXTRACT_DEVICES_ONLY,
    "extract all",
    // Extraction leaves its own feedback (a dummy transistor whose source and drain are one
    // node is "missing 1 terminal"): cleared, so only the antenna check's marks are read.
    "feedback clear",
    "antennacheck",
    "set oscale [cif scale out]",
    `set f [open ${MAGIC_ANTENNA_OUT} w]`,
    "set n [feedback count]",
    "for {set i 1} {$i <= $n} {incr i} {",
    "  feedback find $i",
    "  set b [box values]",
    '  set why [string map {"\\n" " " "\\t" " "} [feedback why]]',
    '  puts $f "antenna\\t$why\\t[expr {[lindex $b 0] * $oscale}]\\t[expr {[lindex $b 1] * $oscale}]\\t[expr {[lindex $b 2] * $oscale}]\\t[expr {[lindex $b 3] * $oscale}]"',
    "}",
    'puts $f "done"',
    "close $f",
    "quit -noprompt",
    "",
  ].join("\n");
}

const magicArgs = (t: PdkSignoffTool, script: string) => ["-dnull", "-noconsole", "-rcfile", `{tech}/${t.file}`, script];

// ---------- LVS ----------

/**
 * The schematic as one `.subckt` whose ports are the layout's ports, in the layout's
 * order and with the layout's names (ground included), for a netlist comparison.
 */
export function lvsSchematicNetlist(circuit: Circuit, pdk: Pdk, cell: string, ports: string[], omit?: Set<string>): string {
  // Blocks are opened up (their private nets X1_n1), as the layout the decks get is flat.
  circuit = flattenBlocks(chipCircuit(circuit), "_");
  // Devices the check cannot compare (`uncompared`) are left out.
  if (omit?.size) circuit = { ...circuit, instances: circuit.instances.filter((i) => !("device" in i && omit.has(i.device))) };
  const dut = circuit.instances as Subcircuit["instances"];
  const sub: Subcircuit = { name: cell, ports: ports.filter((p) => p !== circuit.ground), instances: dut };
  // A device with an `lvs` line is written the way the PDK's extraction writes it.
  const deck = buildNetlist({ ...circuit, name: cell, subcircuits: [...(circuit.subcircuits ?? []), sub], instances: [], analyses: [] }, lvsNaming(pdk)).split("\n");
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

/** The marked areas of the layout's devices where the package exempts rules of this check (`layout.devices.<id>.markerExempt`). */
export function markerExemptAreas(pdk: Pdk, layout: LayoutCell, check: string): NonNullable<SignoffJob["exemptAreas"]> {
  const pl = pdk.layout?.devices;
  if (!pl || !Object.values(pl).some((d) => d.markerExempt?.[check])) return [];
  const flat = flattenLayout(layout);
  const kind = new Map(flat.devices.map((d) => [d.id, d.device]));
  const out: NonNullable<SignoffJob["exemptAreas"]> = [];
  for (const s of flat.shapes) {
    if (s.role === "keepout" || !s.device) continue;
    const device = kind.get(s.device);
    const ex = device ? pl[device]?.markerExempt?.[check] : undefined;
    if (ex && s.layer === (ex.layer ?? "IND")) out.push({ device: s.device, box: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, rules: [...ex.rules], why: ex.why });
  }
  return out;
}

/** The port texts of the layout's inductors (`layout.devices.<id>.spiral.ports`), which name the nets they lie on in a KLayout LVS run. */
export function devicePortTexts(pdk: Pdk, layout: LayoutCell): string[] {
  const devices = [layout, ...layoutLibrary(layout)].flatMap((c) => c.devices);
  return [...new Set(devices.flatMap((d) => Object.values(pdk.layout?.devices?.[d.device]?.spiral?.ports ?? {})))].sort();
}

/** The devices of a layout a check cannot compare (`layout.devices.<id>.uncompared`), with why. */
export function uncomparedDevices(pdk: Pdk, layout: LayoutCell, check: string): { device: string; label: string; why: string }[] {
  const used = new Set(flattenLayout(layout).devices.map((d) => d.device));
  return [...used].flatMap((id) => {
    const why = pdk.layout?.devices?.[id]?.uncompared?.[check];
    return why ? [{ device: id, label: pdk.devices.find((d) => d.id === id)?.label ?? id, why }] : [];
  });
}

/** The model name a device's SPICE template calls (the first word after its pins). */
function templateModel(template: string): string | null {
  const words = template.trim().split(/\s+/);
  const i = words.findIndex((w, k) => k > 0 && !/^\{pin\./.test(w));
  return i > 0 && !words[i].includes("=") && !words[i].includes("{") ? words[i] : null;
}

/**
 * The schematic netlist for a KLayout LVS deck: as for Netgen, with each PDK device's
 * subcircuit call ("X") turned into the element the deck's reader expects
 * (`layout.signoff.klayoutLvs.elements`, e.g. "M" for transistors).
 */
export function klayoutLvsSchematicNetlist(circuit: Circuit, pdk: Pdk, cell: string, ports: string[]): string {
  return klayoutElementNetlist(lvsSchematicNetlist(circuit, pdk, cell, ports), pdk, cell);
}

/**
 * A netlist with each PDK device's subcircuit call ("X") turned into the element the package's
 * KLayout LVS reader expects (`layout.signoff.klayoutLvs.elements`): the CDL form the foundry's
 * deck reads. Wrappers it needs go before the subcircuit `before` (default: the first one).
 */
export function klayoutElementNetlist(text: string, pdk: Pdk, before?: string): string {
  const elements = pdk.layout?.signoff?.klayoutLvs?.elements ?? {};
  const letter = new Map<string, string>();
  for (const d of pdk.devices) {
    const e = elements[d.kind];
    // The model the simulation line calls, and the one an `lvs` line calls (IHP's ESD diodes are wrapped for simulation).
    for (const template of e ? [d.spice, d.lvs ?? ""] : []) {
      const model = templateModel(template);
      if (model) letter.set(model.toLowerCase(), e!);
    }
  }
  for (const [model, e] of Object.entries(pdk.layout?.signoff?.klayoutLvs?.models ?? {})) letter.set(model.toLowerCase(), e);
  // KLayout's reader takes at most three nets of an R, C or L element before its value (an L,
  // two), so a further net named like a number ("0") is read as the value: such a device (a
  // capacitor with a bulk and a substrate terminal, an inductor with a substrate terminal) is
  // written inside a subcircuit of its own whose nets have names, which the deck's alignment
  // flattens away again.
  const wrappers = new Map<string, string>();
  const wrap = (e: string, words: string[], modelAt: number): string | null => {
    const nets = words.slice(1, modelAt);
    const most = { C: 3, L: 2 }[e.toUpperCase()];
    if (!most || nets.length <= most || !nets.some((n) => /^[-+.\d]/.test(n))) return null;
    const body = `${words[0]} ${nets.map((_, i) => `t${i + 1}`).join(" ")} ${words.slice(modelAt).join(" ")}`;
    let name = wrappers.get(body);
    if (!name) {
      name = `lw_${words[modelAt].toLowerCase().replace(/[^a-z0-9_]/g, "_")}_${wrappers.size + 1}`;
      wrappers.set(body, name);
    }
    return `X${words[0]} ${nets.join(" ")} ${name}`;
  };
  // A device netlisted as parallel copies (`multiplierCopies`: "XC1 …" and "XC1__2 …", each m=1)
  // goes back to one element with m: the deck does not combine parallel varactors after flattening
  // the wrappers below, but reads m. Bipolars stay copies (the deck combines those).
  const modelOf = (words: string[]) => {
    const k = words.findIndex((w) => w.includes("="));
    return (k < 0 ? words[words.length - 1] : words[k - 1])?.toLowerCase();
  };
  const source = text.split("\n");
  const copies = new Map<string, { at: number; n: number }>();
  const kept: string[] = [];
  for (const line of source) {
    const words = line.trim().split(/\s+/);
    const e = /^x/i.test(line) ? letter.get(modelOf(words) ?? "") : undefined;
    const copy = e && e.toUpperCase() !== "Q" ? /^(.+)__(\d+)$/.exec(words[0]) : null;
    const key = (name: string) => [name, ...words.slice(1)].join(" ");
    const first = copy ? copies.get(key(copy[1])) : undefined;
    if (first) {
      first.n++;
      continue;
    }
    if (e && e.toUpperCase() !== "Q" && words.some((w) => /^m=1$/i.test(w))) copies.set(key(words[0]), { at: kept.length, n: 1 });
    kept.push(line);
  }
  for (const { at, n } of copies.values()) if (n > 1) kept[at] = kept[at].replace(/(^|\s)m=1(?=\s|$)/i, `$1m=${n}`);
  const lines = kept
    .map((line) => {
      // An ideal R, C or L ("R1 a b 2k") gets a model name of its own, so a reader that keys
      // device classes by model does not put a resistor and a capacitor in one class.
      const ideal = /^([RCL])\S*\s+\S+\s+\S+\s+\S+\s*$/i.exec(line);
      if (ideal) return `${line.trimEnd()} ideal_${ideal[1].toLowerCase()}`;
      // A behavioural element (G, E, B, V, I ...) has no layout and the deck cannot read it: it
      // stays in the comparison as a two-terminal stand-in, so the result is never a false match.
      const other = /^([A-WYZ])(\S*)\s+(\S+)\s+(\S+)/i.exec(line);
      if (other && !/^[RCLMQDX]/i.test(line)) return `* no layout, kept as a stand-in: ${line}\nR${other[1]}${other[2]}_unlaid ${other[3]} ${other[4]} 1 unlaid_${other[1].toLowerCase()}`;
      if (!/^x/i.test(line)) return line;
      const words = line.trim().split(/\s+/);
      const k = words.findIndex((w) => w.includes("="));
      const model = (k < 0 ? words[words.length - 1] : words[k - 1])?.toLowerCase();
      const e = model ? letter.get(model) : undefined;
      if (!e) return line;
      // A bipolar with a multiplier is written as that many parallel copies: the deck combines
      // parallel bipolars on both sides, so m=2 compares like two placed cells.
      const mult = e.toUpperCase() === "Q" ? words.findIndex((w) => /^m=\d+$/i.test(w)) : -1;
      const n = mult > 0 ? Number(words[mult].slice(2)) : 1;
      if (n > 1) {
        const rest = words.filter((_, i) => i !== mult);
        return Array.from({ length: n }, (_, k) => `${e}${rest[0].slice(1)}_m${k + 1} ${rest.slice(1).join(" ")}`).join("\n");
      }
      const wrapped = wrap(e, [e + words[0].slice(1), ...words.slice(1)], k < 0 ? words.length - 1 : k - 1);
      return wrapped ?? e + line.slice(1);
    });
  if (!wrappers.size) return lines.join("\n");
  // The wrappers go before the cell's own subcircuit.
  const at = lines.findIndex((l) => (before ? new RegExp(`^\\.subckt\\s+${before}(\\s|$)`, "i") : /^\.subckt\b/i).test(l));
  const head = at < 0 ? 0 : at;
  const defs = [...wrappers].flatMap(([body, name]) => {
    const n = body.split(/\s+/).filter((w) => /^t\d+$/.test(w)).length;
    return [`.subckt ${name} ${Array.from({ length: n }, (_, i) => `t${i + 1}`).join(" ")}`, body, `.ends ${name}`];
  });
  return [...lines.slice(0, head), ...defs, ...lines.slice(head)].join("\n");
}

/**
 * A netlist with each element line ("M", "Q", "D", "R", "C") whose model the package calls as a
 * subcircuit (its device's SPICE or `lvs` line starts with "X") turned into that subcircuit call,
 * the form Magic's extraction writes and Netgen compares: a foundry CDL (a standard-cell
 * library's) may write its transistors as elements. A turned line keeps only the parameters the package's own
 * line for that model writes (a CDL diode's area and perimeter go: the extraction gives w and l).
 * Lines already in that form are kept.
 */
export function subcircuitDeviceNetlist(text: string, pdk: Pdk): string {
  const called = new Map<string, Set<string>>();
  for (const d of pdk.devices) {
    for (const template of [d.spice, d.lvs ?? ""]) {
      if (!/^\s*x/i.test(template)) continue;
      const model = templateModel(template)?.toLowerCase();
      if (!model) continue;
      const keys = called.get(model) ?? new Set<string>();
      for (const w of template.split(/\s+/)) if (w.includes("=")) keys.add(w.slice(0, w.indexOf("=")).toLowerCase());
      called.set(model, keys);
    }
  }
  if (!called.size) return text;
  return text
    .split("\n")
    .map((line) => {
      if (!/^[MQDRC]/i.test(line)) return line;
      const words = line.trim().split(/\s+/);
      const k = words.findIndex((w) => w.includes("="));
      const model = (k < 0 ? words[words.length - 1] : words[k - 1])?.toLowerCase();
      const keys = model ? called.get(model) : undefined;
      if (!keys) return line;
      return `X${words.filter((w) => !w.includes("=") || keys.has(w.slice(0, w.indexOf("=")).toLowerCase())).join(" ")}`;
    })
    .join("\n");
}

/**
 * The foundry cells the package has Magic/Netgen LVS compare as closed boxes, by structure:
 * the cell's id (a key of `layout.cells`) and whether its abstract is written from the pins the
 * package declares (`lvsBlackBox.fromPins`) rather than read from the foundry's LEF.
 */
export function lvsBlackBoxDecls(pdk: Pdk): Map<string, { id: string; fromPins: boolean }> {
  const bb = pdk.layout?.lvsBlackBox;
  const cellsOf = pdk.layout?.cells ?? {};
  const out = new Map<string, { id: string; fromPins: boolean }>();
  if (!bb) return out;
  for (const [ids, fromPins] of [[bb.cells, false], [bb.fromPins ?? [], true]] as const)
    for (const id of ids) if (cellsOf[id]) out.set(cellsOf[id].structure, { id, fromPins });
  return out;
}

/**
 * The structures of the foundry cells a layout places that the package has Magic/Netgen LVS
 * compare as closed boxes (`layout.lvsBlackBox`); empty when it places none, and the
 * comparison is the ordinary one.
 */
export function lvsBlackBoxes(pdk: Pdk, layout: LayoutCell): string[] {
  const want = lvsBlackBoxDecls(pdk);
  if (!want.size) return [];
  const cellsOf = pdk.layout?.cells ?? {};
  // What the layout places, and what the chip's pad plan asks for (a pad missing from the layout is still compared as a box).
  const placed = foundryCellsOf(layout).filter((f) => !f.drawn).map((f) => f.structure);
  const planned = (layout.chip?.pads ?? []).map((p) => cellsOf[pdk.layout?.padRing?.kinds[p.kind]?.cell ?? ""]?.structure).filter((x): x is string => !!x);
  return [...new Set([...placed, ...planned])].filter((s) => want.has(s));
}

/** The foundry LEF file black-box LVS of this layout needs (null when every box it places is written from the package's pins). */
export function lvsBlackBoxLef(pdk: Pdk, layout: LayoutCell): string | null {
  const decls = lvsBlackBoxDecls(pdk);
  return lvsBlackBoxes(pdk, layout).some((s) => !decls.get(s)?.fromPins) ? (pdk.layout?.lvsBlackBox?.lef ?? null) : null;
}

/**
 * The foundry cells of a layout that Magic DRC reads as the LEF's abstract views
 * (`lvsBlackBox.magicOpaque`): those of `lvsBlackBox.cells` the layout places. Empty when
 * the package does not ask for it.
 */
export function magicDrcAbstracts(pdk: Pdk, layout: LayoutCell): string[] {
  const bb = pdk.layout?.lvsBlackBox;
  if (!bb?.magicOpaque || !bb.lef) return [];
  const decls = lvsBlackBoxDecls(pdk);
  return lvsBlackBoxes(pdk, layout).filter((s) => !decls.get(s)?.fromPins);
}

/**
 * The foundry cells of a layout that Magic DRC reads flattened into the top cell
 * (`lvsBlackBox.magicFlatten`): those of `lvsBlackBox.cells` the layout places. Empty when the
 * package does not ask for it, or reads them as abstract views (`magicOpaque`).
 */
export function magicDrcFlattened(pdk: Pdk, layout: LayoutCell): string[] {
  const bb = pdk.layout?.lvsBlackBox;
  if (!bb?.magicFlatten || bb.magicOpaque) return [];
  const want = new Set(bb.cells.map((id) => pdk.layout?.cells?.[id]?.structure).filter((s): s is string => !!s));
  return [...new Set(foundryCellsOf(layout).filter((f) => !f.drawn && want.has(f.structure)).map((f) => f.structure))];
}

/** The structures Magic flattens for `magicDrcFlattened`: each of those cells and every structure under it, from the foundry's GDS. */
function magicFlatStructures(pdk: Pdk, layout: LayoutCell, cells: string[]): string[] {
  const want = new Set(cells), out = new Set<string>();
  for (const f of foundryCellsOf(layout)) if (!f.drawn && want.has(f.structure)) for (const c of foundryStructures(pdk.id, f)) out.add(c.name);
  return [...out];
}

/** The foundry LEF the given checks of this layout need: black-box LVS, and Magic DRC of cells it reads as abstract views. */
export function signoffAbstractLef(pdk: Pdk, layout: LayoutCell, checks: SignoffCheck[]): string | null {
  if (checks.includes("lvs-netgen") && lvsBlackBoxLef(pdk, layout)) return lvsBlackBoxLef(pdk, layout);
  return checks.includes("drc-magic") && magicDrcAbstracts(pdk, layout).length ? (pdk.layout?.lvsBlackBox?.lef ?? null) : null;
}

const lefNumber = (nm: number) => (nm / 1000).toFixed(3);

/**
 * LEF abstract views of foundry cells written from the pins the package declares for them
 * (`layout.cells.<id>.pins`), in the structure's own coordinates: one PIN per terminal name,
 * one PORT per declared rectangle, on the mask layer's name (which the foundry's LEF and
 * Magic's tech file use). No obstructions: as with the foundry's own LEF, the pins alone are
 * what the parent connects to, and the built-in DRC keeps other shapes out of the cell.
 */
export function pinAbstractLef(pdk: Pdk, ids: string[]): string {
  const out: string[] = ["VERSION 5.7 ;", ""];
  for (const id of ids) {
    const c = pdk.layout?.cells?.[id];
    if (!c) throw new Error(`The ${pdk.manifest.name} package lists "${id}" under layout.lvsBlackBox.fromPins, but declares no such cell. Add it under layout.cells, or remove it from the list.`);
    const [x1, y1, x2, y2] = c.bbox;
    out.push(`MACRO ${c.structure}`, "    CLASS BLOCK ;", "    ORIGIN 0.000 0.000 ;", `    FOREIGN ${c.structure} 0.000 0.000 ;`, `    SIZE ${lefNumber(Math.abs(x2 - x1))} BY ${lefNumber(Math.abs(y2 - y1))} ;`);
    for (const name of [...new Set(c.pins.map((p) => p.name))]) {
      out.push(`  PIN ${name}`, "    DIRECTION INOUT ;");
      for (const p of c.pins.filter((q) => q.name === name)) {
        const layer = pdk.layout?.layers[p.layer]?.name;
        if (!layer) throw new Error(`Foundry cell ${id}: pin ${name} is on ${p.layer}, which the ${pdk.manifest.name} package maps to no mask layer. Fix layout.cells.${id}.pins in its pdk.json.`);
        const [a, b, c2, d] = p.box;
        out.push("    PORT", `      LAYER ${layer} ;`, `        RECT ${lefNumber(Math.min(a, c2))} ${lefNumber(Math.min(b, d))} ${lefNumber(Math.max(a, c2))} ${lefNumber(Math.max(b, d))} ;`, "    END");
      }
      out.push(`  END ${name}`);
    }
    out.push(`END ${c.structure}`, "");
  }
  return out.join("\n");
}

/**
 * The schematic with every device laid out as a closed-box foundry cell (`lvsBlackBox.fromPins`)
 * turned into instances of that box (whether or not the layout places it: a device of the wrong
 * kind then shows as one box too few of its kind): one per multiplier copy,
 * on the nets of the cell's declared pins (a terminal the cell has no pin for, the substrate
 * reached beside it, is left out, as the box has no such pin), and the box itself as an empty
 * subcircuit. Netgen then checks each copy is there, of that kind and on those nets.
 */
export function boxedDeviceCircuit(circuit: Circuit, pdk: Pdk): Circuit {
  const want = new Set([...lvsBlackBoxDecls(pdk)].filter(([, d]) => d.fromPins).map(([s]) => s));
  if (!want.size) return circuit;
  const flat = flattenBlocks(chipCircuit(circuit), "_");
  const used = new Map<string, string[]>();
  const instances = flat.instances.flatMap((inst): Circuit["instances"] => {
    if (!("device" in inst) || !("conn" in inst)) return [inst];
    const cellId = pdk.layout?.devices?.[inst.device]?.cell;
    const decl = cellId ? pdk.layout?.cells?.[cellId] : undefined;
    if (!decl || !want.has(decl.structure)) return [inst];
    const pins = [...new Set(decl.pins.map((p) => p.name))];
    used.set(decl.structure, pins);
    const m = Math.max(1, Math.round(Number(inst.params?.m ?? 1)));
    const nets = pins.map((p) => inst.conn[p] ?? `${inst.id}_${p}`);
    return Array.from({ length: m }, (_, k) => ({ id: m > 1 ? `${inst.id}_m${k + 1}` : inst.id, block: decl.structure, nets }));
  });
  const boxes = [...used].map(([name, pins]) => `.subckt ${name} ${pins.join(" ")}\n.ends ${name}`);
  return { ...flat, instances, rawSubckts: [...(flat.rawSubckts ?? []), ...boxes] };
}

/**
 * Where the layout places the foundry's own cells (top-level placements of foundry structures it
 * does not draw itself). Given the package and a check, each placement of a device cell also
 * carries the findings the package records for that check inside it
 * (`layout.devices.<id>.foundryFindings`), which `readSignoffRun` holds the run to.
 */
export function signoffFoundryCells(layout: LayoutCell, declared?: { pdk: Pdk; check: SignoffCheck }): SignoffFoundryCell[] {
  const out: SignoffFoundryCell[] = [];
  // Every placement, also one inside a placed block (a bipolar of a block in a chip's core: `CORE/XHBT/Q1`).
  for (const o of flattenLayout(layout).opaque ?? []) {
    const def = { foundry: o.foundry };
    if (def.foundry.drawn) continue;
    const dev = def.foundry.device;
    const byDevice = declared && dev ? declared.pdk.layout?.devices?.[dev]?.foundryFindings?.[declared.check] : undefined;
    const byCell = declared ? declared.pdk.layout?.cells?.[def.foundry.cell]?.foundryFindings?.[declared.check] : undefined;
    const expected: SignoffFoundryCell["expected"] = byCell
      ? {
          count: (byCell.findings?.length ?? 0) + (byCell.devices?.length ?? 0),
          rules: [...new Set([...(byCell.findings ?? []).map((f) => f.rule), ...(byCell.devices ?? []).map((d) => d.device)])],
          ...(byCell.findings ? { findings: byCell.findings.map((f) => ({ rule: f.rule, box: { x1: f.box[0], y1: f.box[1], x2: f.box[2], y2: f.box[3] } })) } : {}),
          ...(byCell.devices ? { devices: byCell.devices.map((d) => ({ device: d.device, layout: { ...d.layout }, schematic: { ...d.schematic } })) } : {}),
          note: byCell.note,
        }
      : byDevice
        ? { count: byDevice.count, rules: [...byDevice.rules] }
        : undefined;
    out.push({ id: o.id, structure: def.foundry.structure, box: o.bbox, place: { x: o.x, y: o.y, ...(o.rot ? { rot: o.rot } : {}), ...(o.mirror ? { mirror: true } : {}) }, ...(expected ? { expected } : {}) });
  }
  return out;
}

/**
 * The foundry's LEF as abstract views for extraction: without its OBS sections. Magic paints an
 * obstruction over the pins it covers (IHP's pads cover their whole TopMetal1/2 area), which
 * would cut the pin shapes off the wires that land on them; the pins alone are what the parent
 * connects to. Obstructions only restrict routing, so leaving them out changes no connection.
 */
export function abstractLef(text: string): string {
  const out: string[] = [];
  let obs = false;
  for (const line of text.split(/\r?\n/)) {
    if (!obs && /^\s*OBS\b/.test(line)) {
      obs = true;
      continue;
    }
    if (obs) {
      if (/^\s*END\s*$/.test(line)) obs = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}



/** Extraction with the black-box cells as the LEF's abstract views (their GDS structures ignored), written as empty subcircuits. */
function magicBlackBoxExtractScript(cell: string, rename: string[] = []): string {
  return [
    `lef read ${LVS_ABSTRACTS}`,
    // Keep the abstract views: the same-named structures of the GDS are not read over them.
    "gds noduplicates true",
    `gds read ${cell}.gds`,
    ...rename.map((s) => `cellname rename ${s} ${s}${FOUNDRY_RENAME}`),
    `load ${cell}`,
    "select top cell",
    ...MAGIC_EXTRACT_DEVICES_ONLY,
    "extract all",
    "ext2spice lvs",
    "ext2spice blackbox on",
    `ext2spice -o ${LVS_LAYOUT}`,
    "quit -noprompt",
    "",
  ].join("\n");
}

/** The suffix a foundry device cell gets in Magic before extraction (see `magicExtractScript`). */
const FOUNDRY_RENAME = "_foundry";

/**
 * Extraction for Netgen. The foundry's device cells (`rename`, their structure names) are
 * renamed first: IHP's `pnpMPA` cell holds a device of the model `pnpMPA`, and a subcircuit of
 * the model's own name would stand for the device in Netgen's eyes. Renamed, the cell is a
 * subcircuit Netgen opens up like any other, and Magic extracts each placement on its own.
 */
function magicExtractScript(cell: string, rename: string[] = []): string {
  return [
    `gds read ${cell}.gds`,
    ...rename.map((s) => `cellname rename ${s} ${s}${FOUNDRY_RENAME}`),
    `load ${cell}`,
    "select top cell",
    ...MAGIC_EXTRACT_DEVICES_ONLY,
    "extract all",
    "ext2spice lvs",
    `ext2spice -o ${LVS_LAYOUT}`,
    "quit -noprompt",
    "",
  ].join("\n");
}

// ---------- dummies ----------

/**
 * The layout's dummy transistors (gate, source, drain and bulk on one net) as schematic devices
 * on that net: the PDK model the dummy was drawn for (the package's default transistor of its
 * kind for one drawn by hand), its total width, length and finger count. A dummy on the
 * substrate is on the circuit's ground; one on a net with no name is left out (the deck reports
 * it, as it should). Dummies of a model and net the schematic already has (the designer drew
 * them) are not added again.
 */
export function layoutDummyDevices(circuit: Circuit, layout: LayoutCell, pdk: Pdk): DeviceInstance[] {
  const ex = extractLayout(layout.chip ? chipCore(layout) : layout, pdk);
  if (!ex.devices.some((d) => d.dummy)) return [];
  const drawn = new Set(schematicDevices(circuit, pdk).filter(isShortedMos).map((d) => `${d.device}|${d.terms.gate}`));
  // In a harness the ground is the harness's own (VGND, ...): `harnessCircuit` renames the
  // ground's wires and keeps `circuit.ground` as the simulator's node 0 only for the netlister.
  const ground = harnessGroundName(circuit, layout);
  const out: DeviceInstance[] = [];
  for (const d of ex.devices) {
    if (!d.dummy || (d.kind !== "nmos" && d.kind !== "pmos")) continue;
    const raw = d.terms.gate!;
    if (raw !== ex.substrate && /^net\d+$/.test(raw)) continue;
    const net = raw === ex.substrate && d.kind === "nmos" ? ground : raw.replace(/\//g, "_");
    const id = d.device && pdk.devices.some((x) => x.id === d.device) ? d.device : pdk.defaultDevices[d.kind];
    if (!id || drawn.has(`${id}|${net}`)) continue;
    const dev = findDevice(pdk, id);
    const conn: Record<string, string> = {};
    for (const p of dev.pins) if (p.role === "gate" || p.role === "source" || p.role === "drain" || p.role === "bulk") conn[p.name] = net;
    const fk = fingerKey(dev);
    // Dummies merged into one wider than the device allows (two end fingers of a wide unit) are
    // written as equal copies in parallel, which the decks add back up.
    const fingers = Math.max(1, Math.round(d.fingers ?? 1));
    const wMax = dev.params.w?.max;
    let copies = 1;
    if (wMax !== undefined && d.w > wMax + 1e-9) copies = Array.from({ length: fingers }, (_, k) => k + 1).find((k) => fingers % k === 0 && d.w / k <= wMax + 1e-9) ?? Math.ceil(d.w / wMax);
    const each = fingers % copies === 0 ? fingers / copies : 1;
    for (let k = 0; k < copies; k++) out.push({ id: `LWDUMMY${out.length + 1}`, device: id, conn, params: { w: Number((d.w / copies).toFixed(4)), l: Number(d.l.toFixed(4)), ...(fk ? { [fk]: each } : {}) } });
  }
  return out;
}

const withDummies = (circuit: Circuit, dummies: DeviceInstance[]): Circuit => (dummies.length ? { ...circuit, instances: [...circuit.instances, ...dummies] } : circuit);

// ---------- hardened macros in a layout ----------

/**
 * The schematic side of the hardened macros a layout places (`core/layout-macro.ts`): the circuit
 * without the macros' models (an XSPICE subcircuit of the same name, for simulation), and the text
 * the LVS decks compare them with instead: the package's standard-cell netlist and each macro's
 * powered CDL, whose subcircuit has the model's ports in the model's order. `flat` are the standard
 * cells the package compares flat (`flatLvsCells`), opened up in the schematic. Null without macros.
 */
export function macroLvsSchematic(pdk: Pdk, layout: LayoutCell, circuit: Circuit): { circuit: Circuit; text: string; flat: string[]; cells: string[] } | null {
  const macros = placedMacros(layout);
  if (!macros.length) return null;
  const names = new Set(macros.map((f) => f.structure.toLowerCase()));
  const rawSubckts = (circuit.rawSubckts ?? []).filter((t) => {
    const m = /^\s*\.subckt\s+(\S+)/im.exec(t);
    return !(m && names.has(m[1].toLowerCase()));
  });
  const cfg = pdk.layout?.stdCells;
  const lib = cfg ? foundryGdsBytes(pdk.id, cfg.cdl) : null;
  if (!lib) throw new Error(`The layout places a hardened macro, and LVS compares its standard cells with the ${pdk.manifest.name} package's standard-cell netlist${cfg ? ` (${cfg.cdl})` : ""}, which is not installed. Run \`npm run setup ${pdk.id}\`, then run LVS again.`);
  const dec = new TextDecoder();
  const cdls = macros.map((f) => {
    const b = foundryGdsBytes(pdk.id, f.macro!.cdl);
    if (!b) throw new Error(`The layout places the macro ${f.cell}, whose netlist was not read from the project. Run the check from the project (the app, CLI signoff, MCP), which reads macros/${f.cell}/.`);
    return dec.decode(b);
  });
  // The block's model may list its ports in another order than the macro's CDL: each instance's
  // nets are put in the CDL's order, matched by name (`dac[3]` in the CDL is `dac_3` in the model).
  const order = new Map<string, number[]>();
  macros.forEach((f, i) => {
    const model = rawSubcktPorts(circuit.rawSubckts ?? [], f.structure);
    const cdl = rawSubcktPorts([cdls[i]], f.structure);
    if (!model || !cdl) return;
    const at = new Map(model.map((p, k) => [macroPortName(p).toLowerCase(), k]));
    const idx = cdl.map((p) => at.get(macroPortName(p).toLowerCase()) ?? -1);
    const missing = cdl.filter((_, k) => idx[k] < 0);
    if (missing.length || model.length !== cdl.length) throw new Error(`The block ${f.structure} lists the ports ${model.join(" ")}, and the macro's netlist ${cdl.join(" ")}${missing.length ? ` (${missing.map(macroPortName).join(", ")} missing from the block)` : ""}. Give the cell's view the macro's ports (\`set_view\` with \`macro\` takes its XSPICE model), then run LVS again.`);
    if (idx.some((k, j) => k !== j)) order.set(f.structure.toLowerCase(), idx);
  });
  const reorder = <T extends { block?: string; nets?: string[] }>(inst: T): T => {
    const idx = inst.block ? order.get(inst.block.toLowerCase()) : undefined;
    return idx && inst.nets ? { ...inst, nets: idx.map((k) => inst.nets![k]) } : inst;
  };
  const instances = order.size ? circuit.instances.map((x) => reorder(x as { block?: string; nets?: string[] }) as typeof x) : circuit.instances;
  const subcircuits = order.size ? circuit.subcircuits?.map((sc) => ({ ...sc, instances: sc.instances.map((x) => reorder(x as { block?: string; nets?: string[] }) as typeof x) })) : circuit.subcircuits;
  const flatNames = new Set(cfg?.flatLvsCells ?? []);
  const flat = [...new Set(macros.flatMap((f) => foundryStructures(pdk.id, f).map((c) => c.name)).filter((n) => flatNames.has(n)))];
  return { circuit: { ...circuit, instances, subcircuits, rawSubckts }, text: [dec.decode(lib), ...cdls].join("\n"), flat, cells: macros.map((f) => f.cell) };
}

/**
 * A netlist without the instances of its empty subcircuits (a standard-cell filler):
 * Netgen in black-box mode (a chip with a pad ring) keeps an empty subcircuit as a box to match,
 * while Magic's extraction has nothing of such a cell, so every filler would be one too many.
 */
export function withoutEmptyCellInstances(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const empty = new Set<string>();
  let cur: string | null = null, body = false;
  for (const l of lines) {
    const m = /^\s*\.subckt\s+(\S+)/i.exec(l);
    if (m) [cur, body] = [m[1].toLowerCase(), false];
    else if (/^\s*\.ends\b/i.test(l)) {
      if (cur && !body) empty.add(cur);
      cur = null;
    } else if (cur && l.trim() && !/^\s*[*+]/.test(l)) body = true;
  }
  if (!empty.size) return text;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let j = i;
    while (j + 1 < lines.length && /^\s*\+/.test(lines[j + 1])) j++;
    const words = lines.slice(i, j + 1).join(" ").replace(/^\s*\+/gm, " ").split(/\s+/).filter((w) => w && w !== "/" && w !== "+" && !w.includes("="));
    const drop = /^x/i.test(words[0] ?? "") && words.length > 1 && empty.has(words[words.length - 1].toLowerCase());
    if (!drop) out.push(...lines.slice(i, j + 1));
    i = j;
  }
  return out.join("\n");
}

/** A schematic netlist with the macros' netlists (in the deck's form) before the cell's own subcircuit, the flat cells opened up. */
function withMacroNetlists(schematic: string, macro: NonNullable<ReturnType<typeof macroLvsSchematic>>, pdk: Pdk, cell: string, deck: "netgen" | "klayout"): string {
  const conv = deck === "klayout" ? klayoutElementNetlist(macro.text, pdk) : withoutEmptyCellInstances(subcircuitDeviceNetlist(macro.text, pdk));
  const lines = schematic.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\.subckt\\s+${cell.replace(/[$]/g, "\\$")}(\\s|$)`, "i").test(l));
  const out = [...lines.slice(0, Math.max(0, at)), `* hardened macros (${macro.cells.join(", ")}): the standard-cell netlist and each macro's powered CDL`, conv, ...lines.slice(Math.max(0, at))].join("\n");
  return macro.flat.length ? inlineSubcktInstances(out, macro.flat) : out;
}

// ---------- jobs ----------

export interface SignoffInput {
  pdk: Pdk;
  layout: LayoutCell;
  /** Needed for LVS. */
  circuit?: Circuit;
  /**
   * Hierarchical transistor-level LVS of standard cells and hardened macros: `true` keeps every
   * marked cell (`hierarchicalLvs`) and every foundry cell that is neither a device nor a declared
   * black box whole in the LVS GDS; a list names the structures; `false` flattens as before.
   * Left out, the cells the layout marks `hierarchicalLvs` are kept (none: the flat behaviour).
   */
  hierarchicalStdCells?: boolean | string[];
  /**
   * LVS against a ready schematic netlist instead of netlisting `circuit`: SPICE holding a
   * `.subckt` named as the layout's top cell, with the subcircuits it places (a hardened digital
   * block's powered CDL after the standard-cell library's own netlist). Not with a pad ring.
   */
  schematicNetlist?: string;
  /**
   * A GDS written elsewhere, checked exactly as it is instead of exporting `layout` (which then
   * only names the top cell): a saved hardened macro (`macroSignoffInput` in
   * core/digital-macro-node.ts). `kept` are the structures LVS compares hierarchically (its
   * standard cells), `flat` those of them it compares flat (a package's `flatLvsCells`).
   */
  gds?: { bytes: Uint8Array; kept: string[]; flat?: string[] };
  /**
   * GDS already exported for other decks of the same run, by export options (`buildSignoffJobs`,
   * or `signoffGdsShare()` passed to each `buildSignoffJob` of one layout): a pad ring's 35 MB GDS
   * is written once, not once per deck. Only for one `layout` and `pdk`.
   */
  share?: SignoffGdsShare;
}

/** The GDS of one layout, exported once per set of export options and shared by the decks of a run. */
export interface SignoffGdsShare {
  layout?: LayoutCell;
  gds: Map<string, string>;
}

/**
 * The date written into every sign-off GDS, so the same layout always gives the same bytes: the
 * decks of one run share one export, and a rerun of unchanged inputs is reused (`signoff-cache.ts`).
 */
export const SIGNOFF_GDS_DATE = new Date(2000, 0, 1);

/** An empty share for the decks of one run (see `SignoffInput.share`). */
export const signoffGdsShare = (): SignoffGdsShare => ({ gds: new Map() });

/** The layout's GDS, base64, exported with `opts` once per share (a share serves one layout only). */
function sharedGds(share: SignoffGdsShare | undefined, layout: LayoutCell, opts: Parameters<typeof exportGds>[1]): string {
  const write = () => toBase64(exportGds(layout, { ...opts, modified: SIGNOFF_GDS_DATE }));
  if (!share) return write();
  if (share.layout && share.layout !== layout) throw new Error("A sign-off GDS share serves one layout. Make a new share (signoffGdsShare) for each layout.");
  share.layout = layout;
  const { pdk: _pdk, ...rest } = opts ?? {};
  const key = JSON.stringify(rest);
  let b64 = share.gds.get(key);
  if (b64 === undefined) share.gds.set(key, (b64 = write()));
  return b64;
}

/**
 * The structures LVS keeps whole in its GDS (`GdsExportOptions.preserveStructures`): standard
 * cells and hardened digital macros, compared hierarchically at transistor level, so a route
 * shorted to a cell's internal metal is caught and the extraction keeps one subcircuit per
 * instance. Black boxes stay what the package declares in `layout.lvsBlackBox` (pads, ring
 * cells); a structure named in both is kept whole.
 */
export function hierarchicalLvsStructures(pdk: Pdk, layout: LayoutCell, opt?: boolean | string[]): string[] {
  if (opt === false) return [];
  if (Array.isArray(opt)) return [...new Set(opt)];
  const declaredBoxes = lvsBlackBoxDecls(pdk);
  const out = new Set<string>();
  for (const c of [...layoutLibrary(layout)]) {
    if (c.foundry) {
      const f = c.foundry;
      // A cell marked `hierarchicalLvs: false` (a package's `flatLvsCells`) is always opened up.
      if (f.drawn || f.hierarchicalLvs === false) continue;
      if (f.hierarchicalLvs || (opt === true && !f.device && !declaredBoxes.has(f.structure))) out.add(f.structure);
    } else if (c.hierarchicalLvs) out.add(gdsCellName(c));
  }
  return [...out];
}

/**
 * The KLayout LVS variables the layout's devices ask for (`layout.devices.<id>.lvsVariables`).
 * Throws, saying what to do, when two devices ask for different values of one variable: the
 * deck extracts one value of such a process option per run.
 */
export function deviceLvsVariables(pdk: Pdk, layout: LayoutCell): Record<string, string> {
  const out: Record<string, string> = {};
  const by: Record<string, string> = {};
  const devices = [layout, ...layoutLibrary(layout)].flatMap((c) => c.devices);
  for (const d of devices) {
    for (const [k, v] of Object.entries(pdk.layout?.devices?.[d.device]?.lvsVariables ?? {})) {
      if (out[k] !== undefined && out[k] !== v) {
        const a = pdk.devices.find((x) => x.id === by[k])?.label ?? by[k], b = pdk.devices.find((x) => x.id === d.device)?.label ?? d.device;
        throw new Error(`${a} and ${b} are options of one process step (${k} ${out[k]} and ${v}), and the KLayout LVS deck compares one of them per run. Use one of them throughout the cell, or check the two in separate cells.`);
      }
      out[k] = v;
      by[k] = d.device;
    }
  }
  return out;
}

/**
 * The foundry cells a layout places that LVS compares flat (`hierarchicalLvs: false`: a package's
 * `layout.stdCells.flatLvsCells`), by structure. Their structures stay in the decks' GDS, but a
 * hierarchical extraction puts their devices (well diodes) in the parent, so the schematic opens
 * them up as well (`inlineSubcktInstances`) and the decks flatten the layout's empty cell to match.
 */
export function flatLvsStructures(layout: LayoutCell): string[] {
  const out = new Set<string>();
  for (const c of layoutLibrary(layout)) if (c.foundry && !c.foundry.drawn && c.foundry.hierarchicalLvs === false) out.add(c.foundry.structure);
  return [...out].sort();
}

/**
 * A SPICE netlist with every call ("X") of the named subcircuits replaced by the subcircuit's own
 * lines: its pins mapped to the call's nets, its other nets and its elements named after the call
 * (`<element>_<call>`, `<call>_<net>`; ground and `.global` nets keep theirs). The definitions go, so a deck that pairs circuits by name
 * flattens the layout's cell of that name too. Continuation lines are joined first.
 */
export function inlineSubcktInstances(text: string, names: string[]): string {
  const want = new Set(names.map((n) => n.toLowerCase()));
  const lines = text.replace(/\r?\n\+/g, " ").split(/\r?\n/);
  const defs = new Map<string, { pins: string[]; body: string[] }>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\.subckt\s+(\S+)\s*(.*)$/i.exec(lines[i]);
    if (!m || !want.has(m[1].toLowerCase())) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !/^\s*\.ends\b/i.test(lines[j]); j++) if (lines[j].trim() && !/^\s*\*/.test(lines[j])) body.push(lines[j].trim());
    defs.set(m[1].toLowerCase(), { pins: m[2].split(/\s+/).filter((w) => w && !w.includes("=")), body });
  }
  if (!defs.size) return text;
  // Ground and the .global nets are the same net inside a subcircuit: they keep their names.
  const globals = new Set(["0", ...lines.flatMap((l) => (/^\s*\.global\s/i.test(l) ? l.trim().split(/\s+/).slice(1).map((n) => n.toLowerCase()) : []))]);
  let inDef = false;
  return lines
    .filter((line) => {
      const m = /^\s*\.subckt\s+(\S+)/i.exec(line);
      if (m && defs.has(m[1].toLowerCase())) inDef = true;
      else if (inDef && /^\s*\.ends\b/i.test(line)) return (inDef = false);
      return !inDef;
    })
    .flatMap((line) => {
      if (!/^\s*x/i.test(line)) return [line];
      const words = line.trim().split(/\s+/);
      const k = words.findIndex((w) => w.includes("="));
      const nodes = k < 0 ? words.slice(1) : words.slice(1, k);
      const def = defs.get((nodes[nodes.length - 1] ?? "").toLowerCase());
      if (!def) return [line];
      const nets = nodes.slice(0, -1);
      if (nets.length !== def.pins.length) return [line];
      const call = words[0];
      const map = new Map(def.pins.map((p, i) => [p.toLowerCase(), nets[i]]));
      return [
        `* ${call}: ${nodes[nodes.length - 1]} opened up for LVS`,
        ...def.body.map((b) => {
          const w = b.split(/\s+/);
          // The nets: an M, Q or X line's words up to its model (the last word before the
          // parameters), any other element's first two.
          const end = w.findIndex((x, i) => i > 0 && x.includes("="));
          const model = (end < 0 ? w.length : end) - 1;
          const count = /^[mqx]/i.test(w[0]) ? model - 1 : 2;
          return [`${w[0]}_${call}`, ...w.slice(1).map((x, i) => (i < count ? (map.get(x.toLowerCase()) ?? (globals.has(x.toLowerCase()) ? x : `${call}_${x}`)) : x))].join(" ");
        }),
      ];
    })
    .join("\n");
}

/** The job for one check. Throws with a plain message when the PDK has no deck for it. */
/** The boxes of a layout's own shapes (not a placed foundry cell's stand-in, no keep-out) that overlap one of `boxes`. */
function ownShapesIn(layout: LayoutCell, boxes: Box[]): Box[] {
  if (!boxes.length) return [];
  const flat = flattenLayout(layout);
  const foundry = (flat.opaque ?? []).map((o) => `${o.id}/`);
  return flat.shapes
    .filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout" && !foundry.some((p) => s.id.startsWith(p)) && boxes.some((b) => overlaps(s, b)))
    .map((s) => ({ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
}

/** The jobs for several checks of one layout, its GDS exported once per set of export options (`SignoffInput.share`). */
export function buildSignoffJobs(checks: SignoffCheck[], input: SignoffInput): SignoffJob[] {
  const share = input.share ?? signoffGdsShare();
  return checks.map((check) => buildSignoffJob(check, { ...input, share }));
}

export function buildSignoffJob(check: SignoffCheck, input: SignoffInput): SignoffJob {
  const job = buildJob(check, input);
  const lvs = signoffChecks(input.pdk).find((c) => c.check === check)?.kind === "lvs";
  const unplaced = lvs && input.circuit ? unplacedRawBlocks(input.circuit, input.layout) : [];
  return unplaced.length ? { ...job, unplacedBlocks: unplaced.map((u) => ({ id: u.id, block: u.what.replace(/ block .*$/, ""), fix: u.fix })) } : job;
}

function buildJob(check: SignoffCheck, input: SignoffInput): SignoffJob {
  // A core in a shuttle harness: the decks compare the top cell, whose nets take the harness's pin names.
  if (input.layout.harness && input.circuit) input = { ...input, circuit: harnessCircuit(input.circuit, input.layout) };
  const { pdk, layout } = input;
  const so = pdk.layout?.signoff;
  const info = signoffChecks(pdk).find((c) => c.check === check);
  if (!so || !info) throw new Error(`The ${pdk.manifest.name} package has no deck for this check. Use the built-in check, or pick one of: ${signoffChecks(pdk).map((c) => c.title).join(", ") || "none"}.`);
  const cell = signoffCellName(layout);
  // Placed sub-cells are flattened into the one cell the decks check and compare.
  // Black-box LVS takes the boxed cells from the LEF: their structures go in empty (only the references to them).
  // Standard cells and hardened macros stay whole for LVS (hierarchical, transistor level); a black box is only what the package declares.
  const kept = check === "lvs-netgen" || check === "lvs-klayout" ? (input.gds ? input.gds.kept : hierarchicalLvsStructures(pdk, layout, input.hierarchicalStdCells)) : [];
  // Magic DRC reads a library its rules do not describe from the inside as abstract views too (the package says so).
  const drcBoxed = check === "drc-magic" ? magicDrcAbstracts(pdk, layout) : [];
  const boxed = check === "lvs-netgen" ? lvsBlackBoxes(pdk, layout).filter((s) => !kept.includes(s)) : drcBoxed;
  const keep = kept.length ? { preserveStructures: kept } : {};
  // An inductor this check cannot compare goes without its coil (Magic reads one as a wire joining its ports).
  const cutCoils = check === "lvs-netgen" && uncomparedDevices(pdk, layout, check).some((u) => pdk.layout?.devices?.[u.device]?.spiral);
  const gds: SignoffFile = { name: `${cell}.gds`, base64: input.gds ? toBase64(input.gds.bytes) : sharedGds(input.share, layout, { pdk, flatten: true, ...keep, ...(boxed.length ? { abstracts: boxed } : {}), ...(cutCoils ? { cutCoils } : {}) }) };
  // A cell read as its abstract view shows nothing of its inside: what the package records there is not expected.
  const cells = signoffFoundryCells(layout, { pdk, check }).map((c) => (drcBoxed.includes(c.structure) && c.expected ? (({ expected: _, ...rest }) => rest)(c) : c));
  const texts = check === "lvs-klayout" ? devicePortTexts(pdk, layout) : [];
  const exempt = markerExemptAreas(pdk, layout, check);
  const base = { check, pdkId: pdk.id, title: info.title, ...(cells.length ? { foundryCells: cells } : {}), ...(kept.length ? { hierarchical: kept } : {}), ...(cutCoils ? { coilsCut: true } : {}), ...(texts.length ? { portTexts: texts } : {}), ...(exempt.length ? { exemptAreas: exempt } : {}) };
  if (check === "drc-magic") {
    const t = so.magic!;
    if (drcBoxed.length) {
      const lefFile = pdk.layout!.lvsBlackBox!.lef!;
      const lef = foundryGdsBytes(pdk.id, lefFile);
      if (!lef) throw new Error(`The foundry cells' LEF (${lefFile}) of the ${pdk.id} package is not installed, and Magic DRC reads the pad, corner and filler cells from it. Run \`npm run setup ${pdk.id}\` (or reinstall the PDK in the app), then run the check again.`);
      return {
        ...base,
        abstractCells: { structures: drcBoxed, why: pdk.layout!.lvsBlackBox!.magicOpaque!, ours: ownShapesIn(layout, cells.filter((c) => drcBoxed.includes(c.structure)).map((c) => c.box)) },
        files: [gds, { name: LVS_ABSTRACTS, text: abstractLef(new TextDecoder().decode(lef)) }, { name: "drc.tcl", text: magicDrcScript(cell, t.style, true) }],
        steps: [{ tool: "magic", args: magicArgs(t, "drc.tcl"), env: toolEnv(t) }],
        outputs: [MAGIC_DRC_OUT],
      };
    }
    // Cells whose hierarchy Magic misreads are flattened into the top cell as it reads them (the package says so); what it finds inside them is held to the record.
    const flat = magicDrcFlattened(pdk, layout);
    const flattenedCells = flat.length ? { flattenedCells: { structures: flat, why: pdk.layout!.lvsBlackBox!.magicFlatten!, ours: ownShapesIn(layout, cells.filter((c) => flat.includes(c.structure)).map((c) => c.box)) } } : {};
    return { ...base, ...flattenedCells, files: [gds, { name: "drc.tcl", text: magicDrcScript(cell, t.style, false, flat.length ? magicFlatStructures(pdk, layout, flat) : []) }], steps: [{ tool: "magic", args: magicArgs(t, "drc.tcl"), env: toolEnv(t) }], outputs: [MAGIC_DRC_OUT] };
  }
  if (check === "antenna-magic") {
    const t = so.magic!;
    // Cells Magic's rules do not describe from the inside stay in full here (the check needs their diodes); what it reports inside them is left out.
    const opaque = magicDrcAbstracts(pdk, layout);
    return { ...base, ...(opaque.length ? { opaqueCells: { structures: opaque, why: pdk.layout!.lvsBlackBox!.magicOpaque! } } : {}), files: [gds, { name: "antenna.tcl", text: magicAntennaScript(cell) }], steps: [{ tool: "magic", args: magicArgs(t, "antenna.tcl"), env: { ...toolEnv(t), ...(so.magicAntenna?.env ?? {}) } }], outputs: [MAGIC_ANTENNA_OUT] };
  }
  if (check === "drc-klayout" || check === "antenna-klayout" || check === "density-klayout") {
    const t = check === "drc-klayout" ? so.klayout! : check === "antenna-klayout" ? so.klayoutAntenna! : so.klayoutDensity!;
    const vars = { gds: `${cell}.gds`, report: KLAYOUT_REPORT, cell };
    const rd = Object.entries(t.variables ?? {}).flatMap(([k, v]) => ["-rd", `${k}=${fill(v, vars)}`]);
    return { ...base, files: [gds], steps: [{ tool: "klayout", args: ["-b", "-r", `{tech}/${t.file}`, ...rd], env: toolEnv(t) }], outputs: [KLAYOUT_REPORT] };
  }
  if (input.schematicNetlist !== undefined) {
    if (layout.chip?.pads.length || boxed.length) throw new Error("A ready schematic netlist is compared only with a cell without a pad ring or black boxes. Compare the core alone, or give the schematic as a circuit.");
    const given = input.schematicNetlist;
    if (!new RegExp(`^\\s*\\.subckt\\s+${cell.replace(/[$]/g, "\\$")}(\\s|$)`, "im").test(given)) throw new Error(`The schematic netlist has no .subckt ${cell}, the layout's top cell. Name the schematic's top subcircuit as the layout's cell.`);
    // Cells compared flat (a package's `flatLvsCells`) are opened up in the schematic too.
    const flat = input.gds?.flat ?? flatLvsStructures(layout);
    const opened = flat.length ? inlineSubcktInstances(given, flat) : given;
    // Each deck gets the devices in the form it compares: elements for KLayout, subcircuit calls for Netgen.
    const text = check === "lvs-klayout" ? klayoutElementNetlist(opened, pdk, cell) : subcircuitDeviceNetlist(opened, pdk);
    if (check === "lvs-klayout") {
      const t = so.klayoutLvs!;
      const vars = { gds: `${cell}.gds`, report: KLAYOUT_LVS_REPORT, cell, schematic: LVS_SCHEMATIC, netlist: KLAYOUT_LVS_LAYOUT };
      const rd = Object.entries({ ...(t.variables ?? {}), ...(kept.length ? (t.hierarchicalVariables ?? {}) : {}), ...deviceLvsVariables(pdk, layout) }).flatMap(([k, v]) => ["-rd", `${k}=${fill(v, vars)}`]);
      return { ...base, files: [gds, { name: LVS_SCHEMATIC, text }], steps: [{ tool: "klayout", args: ["-b", "-r", `{tech}/${t.file}`, ...rd], env: toolEnv(t) }], outputs: [KLAYOUT_LVS_REPORT, KLAYOUT_LVS_LAYOUT] };
    }
    const m = so.magic!, n = so.netgen!;
    const rename = [...new Set(foundryCellsOf(layout).filter((f) => !f.drawn && f.device).map((f) => f.structure))];
    return {
      ...base,
      files: [gds, { name: "extract.tcl", text: magicExtractScript(cell, rename) }, { name: LVS_SCHEMATIC, text }],
      steps: [
        { tool: "magic", args: magicArgs(m, "extract.tcl"), env: toolEnv(m) },
        { tool: "netgen", args: ["-batch", "lvs", `${LVS_LAYOUT} ${cell}`, `${LVS_SCHEMATIC} ${cell}`, `{tech}/${n.file}`, LVS_REPORT], env: toolEnv(n) },
      ],
      outputs: [LVS_LAYOUT, LVS_REPORT],
    };
  }
  if (!input.circuit) throw new Error("LVS needs the schematic. Open the cell's schematic and run the check again.");
  // A hardened macro is compared at transistor level: its powered CDL replaces its model.
  const macro = macroLvsSchematic(pdk, layout, input.circuit);
  const schematic: Circuit = macro ? macro.circuit : input.circuit;
  const mac = (text: string, c: string, deck: "netgen" | "klayout") => (macro ? withMacroNetlists(text, macro, pdk, c, deck) : text);
  const macroInfo = macro ? { macros: macro.cells } : {};
  // The layout's dummy transistors go into the schematic the deck compares (see `layoutDummyDevices`).
  const dummies = layoutDummyDevices(schematic, layout, pdk);
  const dummyInfo = dummies.length ? { dummyDevices: dummies.length } : {};
  // A chip with a pad ring is compared with its pads: each one an instance of the foundry's own pad subcircuit.
  const circuit = withDummies(padRingCircuit(schematic, layout, pdk), dummies);
  if (check === "lvs-klayout") {
    const t = so.klayoutLvs!;
    const vars = { gds: `${cell}.gds`, report: KLAYOUT_LVS_REPORT, cell, schematic: LVS_SCHEMATIC, netlist: KLAYOUT_LVS_LAYOUT };
    const chipVars = layout.chip?.pads.length ? pdk.layout?.padRing?.lvsVariables : undefined;
    // A chip's full run keeps the deck's own mode even with standard cells or macros kept whole:
    // hierarchically, the foundry's pad cells do not compare cell by cell (their CDL's `sub!` inside
    // each sub-cell, ties merged where the cells abut). Its core step below runs hierarchically.
    const hier = kept.length && !layout.chip?.pads.length ? (t.hierarchicalVariables ?? {}) : {};
    const rd = Object.entries({ ...(t.variables ?? {}), ...hier, ...deviceLvsVariables(pdk, layout), ...(chipVars ?? {}) }).flatMap(([k, v]) => ["-rd", `${k}=${fill(v, vars)}`]);
    const chip = { ...base, ...dummyInfo, ...macroInfo, files: [gds, { name: LVS_SCHEMATIC, text: mac(klayoutLvsSchematicNetlist(circuit, pdk, cell, layout.ports), cell, "klayout") }], outputs: [KLAYOUT_LVS_REPORT, KLAYOUT_LVS_LAYOUT] };
    const step: SignoffStep = { tool: "klayout", args: ["-b", "-r", `{tech}/${t.file}`, ...rd], env: toolEnv(t) };
    if (!layout.chip?.pads.length) return { ...chip, steps: [step] };
    // A chip: its core alone first, with the deck's own settings, so the report can tell the
    // core's result from the full chip's (which includes the foundry's pad cells).
    const core = chipCore(layout), coreCell = signoffCellName(core);
    const coreVars = { gds: `core_${coreCell}.gds`, report: KLAYOUT_CORE_REPORT, cell: coreCell, schematic: `core_${LVS_SCHEMATIC}`, netlist: `core_${KLAYOUT_LVS_LAYOUT}` };
    // The core's own devices ask for the same process options as in the full run (a poly resistor's, a MIM cap's).
    const coreRd = Object.entries({ ...(t.variables ?? {}), ...(kept.length ? (t.hierarchicalVariables ?? {}) : {}), ...deviceLvsVariables(pdk, core) }).flatMap(([k, v]) => ["-rd", `${k}=${fill(v, coreVars)}`]);
    return {
      ...chip,
      coreReport: KLAYOUT_CORE_REPORT,
      ...(t.mergedTies?.length ? { mergedTies: [...t.mergedTies] } : {}),
      files: [...chip.files, { name: coreVars.gds, base64: toBase64(exportGds(core, { pdk, flatten: true, ...keep, modified: SIGNOFF_GDS_DATE })) }, { name: coreVars.schematic, text: mac(klayoutLvsSchematicNetlist(withDummies(schematic, dummies), pdk, coreCell, core.ports), coreCell, "klayout") }],
      steps: [{ tool: "klayout", args: ["-b", "-r", `{tech}/${t.file}`, ...coreRd], env: toolEnv(t) }, step],
      outputs: [...chip.outputs, KLAYOUT_CORE_REPORT],
    };
  }
  const m = so.magic!, n = so.netgen!;
  // Devices Netgen cannot compare (the package says why) are left out of its schematic, and the report says so.
  const uncompared = uncomparedDevices(pdk, layout, check);
  const omit = new Set(uncompared.map((u) => u.device));
  const unc = uncompared.length ? { uncompared } : {};
  // Foundry device cells opened up in the comparison (not boxed) are renamed before extraction (see `magicExtractScript`).
  const rename = [...new Set(foundryCellsOf(layout).filter((f) => !f.drawn && f.device && !boxed.includes(f.structure)).map((f) => f.structure))];
  if (boxed.length) {
    const decls = lvsBlackBoxDecls(pdk);
    const lefFile = lvsBlackBoxLef(pdk, layout);
    const lef = lefFile ? foundryGdsBytes(pdk.id, lefFile) : null;
    if (lefFile && !lef) throw new Error(`The foundry cells' LEF (${lefFile}) of the ${pdk.id} package is not installed, and LVS needs it to compare the pad, corner and filler cells. Run \`npm run setup ${pdk.id}\` (or reinstall the PDK in the app), then run LVS again.`);
    const fromPins = boxed.filter((s) => decls.get(s)?.fromPins).map((s) => decls.get(s)!.id);
    const abstracts = [lef ? abstractLef(new TextDecoder().decode(lef)) : "", fromPins.length ? pinAbstractLef(pdk, fromPins) : ""].filter(Boolean).join("\n");
    const boxedCircuit = boxedDeviceCircuit(withDummies(padRingCircuit(schematic, layout, pdk, { blackBox: boxed }), dummies), pdk);
    return {
      ...base,
      ...dummyInfo,
      blackBoxes: boxed,
      ...(fromPins.length ? { blackBoxDevices: boxed.filter((s) => decls.get(s)?.fromPins) } : {}),
      ...unc,
      ...macroInfo,
      files: [gds, { name: LVS_ABSTRACTS, text: abstracts }, { name: "extract.tcl", text: magicBlackBoxExtractScript(cell, rename) }, { name: LVS_SCHEMATIC, text: mac(lvsSchematicNetlist(boxedCircuit, pdk, cell, layout.ports, omit), cell, "netgen") }],
      steps: [
        { tool: "magic", args: magicArgs(m, "extract.tcl"), env: toolEnv(m) },
        // -blackbox: an empty subcircuit is a closed box, compared by its pins.
        { tool: "netgen", args: ["-batch", "lvs", `${LVS_LAYOUT} ${cell}`, `${LVS_SCHEMATIC} ${cell}`, `{tech}/${n.file}`, LVS_REPORT, "-blackbox"], env: toolEnv(n) },
      ],
      outputs: [LVS_LAYOUT, LVS_REPORT],
    };
  }
  return {
    ...base,
    ...dummyInfo,
    ...unc,
    ...macroInfo,
    files: [gds, { name: "extract.tcl", text: magicExtractScript(cell, rename) }, { name: LVS_SCHEMATIC, text: mac(lvsSchematicNetlist(circuit, pdk, cell, layout.ports, omit), cell, "netgen") }],
    steps: [
      { tool: "magic", args: magicArgs(m, "extract.tcl"), env: toolEnv(m) },
      { tool: "netgen", args: ["-batch", "lvs", `${LVS_LAYOUT} ${cell}`, `${LVS_SCHEMATIC} ${cell}`, `{tech}/${n.file}`, LVS_REPORT], env: toolEnv(n) },
    ],
    outputs: [LVS_LAYOUT, LVS_REPORT],
  };
}
