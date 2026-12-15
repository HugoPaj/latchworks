// What a shuttle's project repository takes for a core placed in its user area: the layout
// (GDSII, its top cell named as the shuttle asks), its abstract (LEF, with the frame's pin
// directions and the supply stripes as the supply pins), a Verilog black box of the frame's
// ports and the project description, all from the package's `layout.harnesses.<id>.submission`.
// `harnessSubmissionProblems` lists, before anything is written, what the shuttle's own precheck
// would reject that the layout already shows. Pure; nothing here names a PDK or a shuttle.

import { bboxOf, flattenLayout } from "./layout-spatial.ts";
import { exportGds } from "./layout-gds.ts";
import { layerLabel, METAL_STACK, type Box, type LayerName, type LayoutCell } from "./layout-types.ts";
import { generateLef, type LefDirection } from "./macro-char.ts";
import type { Circuit } from "./netlist.ts";
import { framePins } from "./harness.ts";
import type { Pdk, PdkHarness } from "./pdk.ts";

export interface SubmissionOptions {
  /** The top cell's (and top module's) name; the layout's own name when left out. */
  top?: string;
  title?: string;
  author?: string;
  description?: string;
  /** Frame pin -> what the design uses it for (the core net wired to it when left out). */
  pins?: Record<string, string>;
  howToTest?: string;
  externalHardware?: string;
  /**
   * The clock's frequency (Hz) for `{clockHz}` when the design wires the frame's clock pin; else
   * the periodic source `circuit` (the cell's, with its test bench) drives the wired net with.
   */
  clockHz?: number;
  circuit?: Pick<Circuit, "instances">;
  /**
   * The schematic netlist the shuttle's LVS compares the layout with, for `files.spice`: a `.subckt`
   * of the top cell whose ports are `harnessPorts` (the caller writes it from the cell's circuit,
   * `harnessNetlist` in core/tapeout.ts). Left out, the file is not written and a note says so.
   */
  netlist?: string;
}

/** The frequency (Hz) of the periodic source driving `net` in `circuit` (a pulse's 1 / period, a sine's), else undefined. */
export function clockFrequencyOf(circuit: Pick<Circuit, "instances">, net: string): number | undefined {
  for (const inst of circuit.instances) {
    if (!("source" in inst) || inst.source !== "voltage" || (inst.conn.p !== net && inst.conn.n !== net)) continue;
    if (inst.pulse && inst.pulse.period > 0) return 1 / inst.pulse.period;
    if (inst.sine && inst.sine.freq > 0) return inst.sine.freq;
  }
  return undefined;
}

export interface HarnessSubmission {
  top: string;
  /** Repository path -> contents. */
  files: Record<string, string | Uint8Array>;
  /** The paths of the layout, abstract and black box (the shuttle's precheck reads them side by side). */
  paths: { gds: string; lef: string; verilog: string; info?: string; doc?: string; spice?: string };
  /** What was left out, and what to do about it. */
  notes: string[];
}

export interface SubmissionProblem {
  id: "name" | "stripes" | "analog" | "layers" | "tie" | "cells" | "outline" | "format" | "pins";
  message: string;
}

const TOP_CHARS = /^[A-Za-z0-9_]+$/;
const CELL_CHARS = /^[A-Za-z0-9_$-]+$/;

function harnessOfLayout(layout: LayoutCell, pdk: Pdk): PdkHarness {
  const id = layout.harness?.id;
  const h = id ? pdk.layout?.harnesses?.[id] : undefined;
  if (!layout.harness) throw new Error(`${layout.name} is not placed in a shuttle harness. Place the core in the harness first (Layout → Chip → Harness, or "harness <project> --save"), then write the submission.`);
  if (!h) throw new Error(`The ${pdk.manifest.name} package has no harness "${id}". Place the core in one of its harnesses again.`);
  return h;
}

/** The analog pins a harnessed layout wires, by index (from the package's `analogPrefix`). */
function wiredAnalog(layout: LayoutCell, h: PdkHarness): number[] {
  const pre = h.analogPrefix;
  if (!pre) return [];
  const all = h.pins.filter((p) => p.name.startsWith(pre)).map((p) => p.name);
  return Object.keys(layout.harness!.connections).filter((p) => p.startsWith(pre)).map((p) => all.indexOf(p)).filter((i) => i >= 0).sort((a, b) => a - b);
}


/**
 * What the shuttle's own precheck would reject that the layout already shows: the top cell's
 * name, the supply stripes (layer, width, reach to both edges), the analog pins wired (from the
 * first, no more than the shuttle allows), forbidden layers, frame pins the shuttle wants tied
 * off, cell names and shapes outside the area. Each message says what to do. Empty when there is
 * nothing to fix, or when the package declares no submission for the harness.
 */
export function harnessSubmissionProblems(layout: LayoutCell, pdk: Pdk, top = layout.name): SubmissionProblem[] {
  if (!layout.harness) return [];
  const h = pdk.layout?.harnesses?.[layout.harness.id];
  if (!h) return [];
  const out: SubmissionProblem[] = [];
  const sub = h.submission;
  if (h.top && top !== h.top) {
    out.push({ id: "name", message: `The top cell is called "${top}"; the shuttle places the area by the name ${h.top}. Place the core in the harness again (it names the top cell), or export with --top ${h.top}.` });
  }
  if (sub?.topPrefix && (!top.startsWith(sub.topPrefix) || !TOP_CHARS.test(top) || top === sub.topPrefix)) {
    out.push({ id: "name", message: `The top cell is called "${top}"; the shuttle takes a name that starts with ${sub.topPrefix} and holds only letters, digits and "_". Give it one (export with --top ${sub.topPrefix}<name>, or rename the layout), then export again.` });
  }
  const die = layout.bbox;
  if (h.stripes) {
    const st = h.stripes;
    for (const p of h.power) {
      const own = layout.pins.filter((q) => q.name === p.net);
      const good = own.filter((q) => q.layer === st.layer && q.x2 - q.x1 >= st.minWidth && q.y1 - die.y1 <= st.reach && die.y2 - q.y2 <= st.reach && q.x1 >= die.x1 && q.x2 <= die.x2 && q.y1 >= die.y1 && q.y2 <= die.y2);
      if (!good.length) {
        const why = !own.length ? "has no pin" : own.some((q) => q.layer !== st.layer) ? `has pins on ${layerLabel(own[0].layer, pdk)}, not on ${layerLabel(st.layer, pdk)}` : "has no pin wide and long enough";
        out.push({ id: "stripes", message: `${p.net} ${why}: the shuttle takes power from vertical stripes on ${layerLabel(st.layer, pdk)} at least ${st.minWidth / 1000} µm wide, from within ${st.reach / 1000} µm of the bottom edge to within ${st.reach / 1000} µm of the top. Place the core in the harness again (it draws them), then export again.` });
      }
      const bad = own.filter((q) => !good.includes(q));
      if (good.length && bad.length) out.push({ id: "stripes", message: `${p.net} also has ${bad.length} pin${bad.length > 1 ? "s" : ""} that ${bad.length > 1 ? "are" : "is"} not a stripe the shuttle accepts (on ${layerLabel(bad[0].layer, pdk)} near ${(bad[0].x1 / 1000).toFixed(2)}, ${(bad[0].y1 / 1000).toFixed(2)} µm). Remove ${bad.length > 1 ? "them" : "it"}, then export again.` });
    }
  }
  // Pins the submission does not configure (a digital GPIO control needs a pad mode and drivers it does not write).
  if (sub?.wirable) {
    const other = Object.keys(layout.harness.connections).filter((p) => !sub.wirable!.some((pre) => p.startsWith(pre)));
    if (other.length) out.push({ id: "pins", message: `${other.join(", ")} ${other.length > 1 ? "are" : "is"} wired, but the submission sets up only ${sub.wirable.map((w) => w.replace(/\[$/, "")).join(", ")}: a digital pad pin needs a pad mode and drivers on its output and enable that it does not write. Wire the core to those pins instead, then place it in the harness again.` });
  }
  // Two pins of one pad wired to different nets: the pad joins them.
  for (const [pad, list] of Object.entries(sub?.gpio?.pads ?? {})) {
    const on = list.filter((p) => layout.harness!.connections[p]);
    const nets = new Set(on.map((p) => layout.harness!.connections[p]));
    if (nets.size > 1) out.push({ id: "pins", message: `${on.join(" and ")} reach the same pad (${pad}) but are wired to different nets (${[...nets].join(", ")}), which the pad would short. Wire one of them, then place the core in the harness again.` });
  }
  const wired = wiredAnalog(layout, h);
  const usable = h.analogUsable;
  // Only a shuttle that pads the first few analog pins asks for them in order; any other takes any of them.
  if (wired.length && usable !== undefined) {
    const gaps = wired.some((k, i) => k !== i);
    if (gaps) out.push({ id: "analog", message: `The analog pins wired are ${wired.map((k) => `${h.analogPrefix}${k}]`).join(", ")}; the shuttle connects them from ${h.analogPrefix}0] up, without gaps. Wire them in order, then place the core in the harness again.` });
    if (wired[wired.length - 1] >= usable) out.push({ id: "analog", message: `${h.analogPrefix}${wired[wired.length - 1]}] is wired, but the shuttle connects only the first ${usable} analog pins to pads. Use ${h.analogPrefix}0] to ${h.analogPrefix}${usable - 1}], then place the core in the harness again.` });
  }
  const flat = flattenLayout(layout);
  if (h.forbiddenLayers?.length) {
    const used = new Set([...flat.shapes.map((s) => s.layer), ...flat.pins.map((p) => p.layer)]);
    for (const l of h.forbiddenLayers) {
      if (!used.has(l as never)) continue;
      // A device drawn on the layer (a MIM capacitor's top plate) cannot be rerouted: name it and what to use instead.
      const devs = [...new Set(flat.shapes.filter((s) => s.layer === l && s.device).map((s) => s.device!))];
      const kinds = [...new Set(devs.map((id) => flat.devices.find((d) => d.id === id)?.device).filter((x): x is string => !!x))];
      // A hardened macro's hookups (its supply straps brought out one metal up, over the macro): the fix
      // is the macro's own top layer, not the core's wiring.
      const macroOf = (sh: (typeof flat.shapes)[number]) => {
        if (!sh.owner) return undefined;
        const placed = `${sh.id.slice(0, sh.id.lastIndexOf("/") + 1)}${sh.owner}`;
        return flat.opaque?.find((o) => o.foundry.macro && o.id === placed);
      };
      const hooked = [...new Set(flat.shapes.filter((sh) => sh.layer === l).map(macroOf).filter((o) => !!o).map((o) => o.foundry.cell))];
      const metals = METAL_STACK.filter((m) => pdk.layout?.layers?.[m]);
      const lower = metals[metals.indexOf(l as LayerName) - 2];
      out.push({
        id: "layers",
        message: devs.length
          ? forbiddenDeviceMessage(devs, kinds, l, h, pdk, "then place the core again")
          : hooked.length
            ? `The hookups of the hardened macro${hooked.length > 1 ? "s" : ""} ${hooked.join(", ")} are drawn on ${layerLabel(l, pdk)}, which the shuttle keeps for its own power grid: a supply strap inside a macro is brought out one metal above it. ${lower ? `Harden ${hooked.length > 1 ? "them" : "it"} with its wiring up to ${layerLabel(lower, pdk)} (cli harden --max-layer ${lower}, maxLayer for harden_digital_block)` : `Harden ${hooked.length > 1 ? "them" : "it"} with fewer metal layers`}, then generate the core and place it again.`
            : `The layout draws on ${layerLabel(l, pdk)}, which the shuttle keeps for its own power grid. Route that wiring on a lower layer (or generate the core with fewer metal layers), then place it again.`,
      });
    }
  }
  if (h.tie) {
    const tied = new Set(layout.harness.tied ?? []);
    const loose = h.pins.filter((p) => h.tie!.pins.some((pre) => p.name.startsWith(pre)) && !layout.harness!.connections[p.name] && !tied.has(p.name)).map((p) => p.name);
    if (loose.length) out.push({ id: "tie", message: `${loose.length} output pin${loose.length > 1 ? "s are" : " is"} left floating (${loose.slice(0, 4).join(", ")}${loose.length > 4 ? ", ..." : ""}); the shuttle asks for unused ones tied to ${h.tie.net}. Place the core in the harness again with tie-offs on, then export again.` });
  }
  const names = [top, ...Object.keys(layout.library ?? {})];
  const badNames = names.filter((n) => !CELL_CHARS.test(n));
  if (badNames.length) out.push({ id: "cells", message: `Cell name${badNames.length > 1 ? "s" : ""} ${badNames.join(", ")} hold characters the foundry does not take (only letters, digits, "_", "$" and "-"). Rename ${badNames.length > 1 ? "them" : "it"}, then export again.` });
  const d = h.die;
  // The area, with the frame's own pins where the template draws them past the outline.
  const area: Box = bboxOf([{ x1: d[0], y1: d[1], x2: d[2], y2: d[3] }, ...framePins(h).map((p) => p.metal)]);
  const drawn: Box[] = [...flat.shapes.filter((x) => x.layer !== "BOUNDARY"), ...flat.pins];
  const fb = drawn.length ? bboxOf(drawn) : flat.bbox;
  if (fb.x1 < area.x1 || fb.y1 < area.y1 || fb.x2 > area.x2 || fb.y2 > area.y2) out.push({ id: "outline", message: `Shapes reach outside the ${h.label} (${(fb.x1 / 1000).toFixed(2)}, ${(fb.y1 / 1000).toFixed(2)})–(${(fb.x2 / 1000).toFixed(2)}, ${(fb.y2 / 1000).toFixed(2)}) µm. Place the core in the harness again, then export again.` });
  return out;
}

/** A value in a double-quoted YAML string (and safe in Markdown). */
const yamlText = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ");

/** A port of the frame's black box: a supply, a single pin or a bus (`width` bits, the highest first). */
export interface HarnessPort {
  name: string;
  direction: "input" | "output" | "inout";
  /** Bits of a bus; 0 for a single pin. */
  width: number;
  supply?: "power" | "ground";
}

/**
 * The frame's ports in the shuttle's order: the submission's `ports` when it lists them (any it
 * leaves out follow), else the supplies (grounds first), then each bus or single pin in the frame's
 * order with the dedicated pins of Tiny Tapeout's stub first.
 */
export function harnessPorts(h: PdkHarness): HarnessPort[] {
  const supply = new Map(h.power.map((p) => [p.net, p.use]));
  const order: string[] = [];
  const buses = new Map<string, HarnessPort>();
  for (const p of h.power) if (!buses.has(p.net)) { order.push(p.net); buses.set(p.net, { name: p.net, direction: h.submission?.supplyDirection ?? "inout", width: 0, supply: p.use }); }
  for (const p of h.pins) {
    const m = /^(.+)\[(\d+)\]$/.exec(p.name);
    const base = m ? m[1] : p.name;
    if (supply.has(base)) continue;
    const prev = buses.get(base);
    if (!prev) order.push(base);
    buses.set(base, { name: base, direction: p.direction, width: Math.max(prev?.width ?? 0, m ? Number(m[2]) + 1 : 0) });
  }
  const listed = h.submission?.ports;
  const rank = (n: string): number => {
    if (listed) { const i = listed.indexOf(n); return i < 0 ? listed.length + order.indexOf(n) : i; }
    if (supply.has(n)) return supply.get(n) === "ground" ? -2 : -1;
    // The shuttle's stub lists the dedicated pins in this order; any other frame pin follows.
    const i = ["ui_in", "uo_out", "uio_in", "uio_out", "uio_oe", "ua", "ena", "clk", "rst_n"].indexOf(n);
    return i < 0 ? 99 : i;
  };
  return order.map((n, i) => ({ n, i })).sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i).map(({ n }) => buses.get(n)!);
}

/** Every port bit of the frame in `harnessPorts` order, as the netlist names them (`gpio_analog[17]` … `gpio_analog[0]`). */
export function harnessPortBits(h: PdkHarness): string[] {
  return harnessPorts(h).flatMap((p) => (p.width ? Array.from({ length: p.width }, (_, i) => `${p.name}[${p.width - 1 - i}]`) : [p.name]));
}

/** The Verilog black box of the frame: each supply, bus or single pin in `harnessPorts` order, with its direction. */
export function harnessVerilogStub(h: PdkHarness, top: string): string {
  const guard = h.submission?.powerGuard;
  const ports = harnessPorts(h);
  const lines = ports.map((b, i) => {
    const dir = b.direction === "input" ? "input " : b.direction === "output" ? "output" : "inout ";
    const comma = i < ports.length - 1 ? "," : "";
    return { supply: !!b.supply, text: `    ${dir} wire ${b.width ? `[${b.width - 1}:0]`.padEnd(5) : "     "} ${b.name}${comma}` };
  });
  // Under the guard the supplies come first, as the shuttle's wrapper lists them.
  const body: string[] = [];
  if (guard && lines.some((l) => l.supply) && lines.some((l) => !l.supply)) {
    const plain = lines.filter((l) => !l.supply).map((l) => l.text);
    const supplies = lines.filter((l) => l.supply).map((l) => (l.text.endsWith(",") ? l.text : `${l.text},`));
    plain[plain.length - 1] = plain[plain.length - 1].replace(/,$/, "");
    body.push(`\`ifdef ${guard}`, ...supplies, "`endif", ...plain);
  } else body.push(...lines.map((l) => l.text));
  return [
    "/*",
    ` * ${top}: black box of the layout (written by Latchworks).`,
    " * The shuttle wires the design by these ports; the layout is the GDS beside it.",
    " */",
    "",
    "`default_nettype none",
    "",
    `module ${top} (`,
    ...body,
    ");",
    "",
    "endmodule",
    "",
  ].join("\n");
}

/** The clock's frequency when the design wires the frame's clock pin: the one given, else its net's source's. */
function clockHzOf(layout: LayoutCell, pin: string | undefined, opts: SubmissionOptions): number | undefined {
  const net = pin ? layout.harness!.connections[pin] : undefined;
  if (!net) return undefined;
  return opts.clockHz ?? (opts.circuit ? clockFrequencyOf(opts.circuit, net) : undefined);
}

/**
 * Why pin descriptions given for the shuttle's pin table cannot be used, or null: the layout is in
 * no harness, or a pin named is not one the design wires (a description would be dropped).
 */
export function pinUsesProblem(layout: LayoutCell, uses: Record<string, string>): string | null {
  const named = Object.keys(uses);
  if (!named.length) return null;
  if (!layout.harness) return `Pin descriptions (${named.join(", ")}) are for a shuttle harness's pin table, and ${layout.name} is in no harness: place it with the harness tool first, or leave them out.`;
  const wired = Object.keys(layout.harness.connections);
  const bad = named.filter((p) => !wired.includes(p));
  return bad.length ? `${bad.join(", ")} ${bad.length > 1 ? "are" : "is"} not wired in the harness, so ${bad.length > 1 ? "their descriptions" : "its description"} would go nowhere. Describe the wired pins: ${wired.join(", ") || "none"}.` : null;
}

/** The pins a design wires and what for: frame pin -> description. */
function pinUses(layout: LayoutCell, opts: SubmissionOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [pin, net] of Object.entries(layout.harness!.connections)) out[pin] = opts.pins?.[pin] ?? net;
  for (const [pin, d] of Object.entries(opts.pins ?? {})) if (d && layout.harness!.connections[pin]) out[pin] = d;
  return out;
}

function fill(lines: string[], vars: Record<string, string>, uses: Record<string, string>): string {
  return lines
    .join("\n")
    .replace(/\{pin:([^}]+)\}/g, (_, list: string) => yamlText(list.split("|").map((p) => uses[p]).find((v) => v) ?? ""))
    .replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m)) + "\n";
}

/**
 * The files of the shuttle's project repository for a harnessed layout, at the paths the
 * package's `submission` names: the GDSII (top cell renamed to `top`), the LEF (frame pins with
 * the frame's directions, the stripes as supply pins), the Verilog black box, and the project
 * description and documentation from the package's templates. Throws with what to do when the
 * layout is not harnessed, the package declares no submission, or `harnessSubmissionProblems`
 * finds something the shuttle would reject.
 */
export function harnessSubmission(layout: LayoutCell, pdk: Pdk, opts: SubmissionOptions = {}): HarnessSubmission {
  const h = harnessOfLayout(layout, pdk);
  const sub = h.submission;
  if (!sub) throw new Error(`The ${h.label} declares no submission format in the ${pdk.manifest.name} package. Export the GDS and LEF (export --format gds / lef) and write the shuttle's other files by hand.`);
  const top = opts.top ?? layout.name;
  const problems = harnessSubmissionProblems(layout, pdk, top);
  if (problems.length) throw new Error(`The submission would be rejected: ${problems.map((p) => p.message).join(" ")}`);
  const L: LayoutCell = { ...layout, name: top };
  const paths = Object.fromEntries(Object.entries(sub.files).map(([k, v]) => [k, v.replace(/\{top\}/g, top)])) as HarnessSubmission["paths"];
  const files: Record<string, string | Uint8Array> = {};
  files[paths.gds] = exportGds(L, { pdk });
  const directions: Record<string, LefDirection> = {};
  for (const p of h.pins) directions[p.name] = p.direction === "input" ? "INPUT" : p.direction === "output" ? "OUTPUT" : "INOUT";
  for (const p of h.power) directions[p.net] = "INOUT";
  const powerNets = h.power.filter((p) => p.use === "power").map((p) => p.net);
  const groundNets = h.power.filter((p) => p.use === "ground").map((p) => p.net);
  files[paths.lef] = generateLef(L, { pdk, pinDirections: directions, powerNets, groundNets, cellClass: "BLOCK" });
  files[paths.verilog] = harnessVerilogStub(h, top);
  const uses = pinUses(layout, opts);
  const analog = wiredAnalog(layout, h);
  const pinTable = Object.keys(uses).length ? ["| Pin | Use |", "|---|---|", ...Object.entries(uses).map(([p, u]) => `| ${p} | ${u.replace(/\|/g, "\\|")} |`)].join("\n") : "No pins are wired.";
  const vars: Record<string, string> = {
    top,
    title: yamlText(opts.title ?? top),
    author: yamlText(opts.author ?? ""),
    description: yamlText(opts.description ?? `${layout.harness!.label}: ${top}`),
    analogPins: String(analog.length ? analog[analog.length - 1] + 1 : 0),
    clockHz: String(Math.round(clockHzOf(layout, sub.clockPin, opts) ?? 0)),
    pinTable,
    howToTest: opts.howToTest ?? "Power the tile, then measure the analog pins listed above.",
    externalHardware: opts.externalHardware ?? "None beyond the measurement instruments.",
  };
  if (paths.info && sub.info) files[paths.info] = fill(sub.info, vars, uses);
  if (paths.doc && sub.doc) files[paths.doc] = fill(sub.doc, { ...vars, description: opts.description ?? vars.description }, uses);
  const notes: string[] = [];
  if (paths.spice) {
    if (opts.netlist) files[paths.spice] = opts.netlist;
    else notes.push(`${paths.spice} was not written: the shuttle's LVS compares the layout with it. Export from the project (export --format tapeout) so the cell's schematic is written there.`);
  }
  // Each pad's mode: the wired one when the design wires a pin of that pad.
  const gpio = (n: string): string => {
    const g = sub.gpio;
    if (!g) return `{gpio:${n}}`;
    return (g.pads[n] ?? []).some((p) => layout.harness!.connections[p]) ? g.wired : g.unwired;
  };
  for (const [path, lines] of Object.entries(sub.text ?? {})) files[path.replace(/\{top\}/g, top)] = fill(lines, vars, uses).replace(/\{gpio:(\w+)\}/g, (_, n: string) => gpio(n));
  return { top, files, paths, notes };
}

/** Whether a package device's layout (its `layout.devices` entry: a MIM capacitor's plates, a coil's metals) is drawn on `layer`. */
export function deviceDrawsOn(pdk: Pdk, device: string, layer: string): boolean {
  const walk = (v: unknown): boolean => (typeof v === "string" ? v === layer : Array.isArray(v) ? v.some(walk) : !!v && typeof v === "object" && Object.values(v).some(walk));
  const devices = pdk.layout?.devices;
  return !!devices && Object.hasOwn(devices, device) && walk(devices[device]);
}

/**
 * What to use instead of devices drawn on a layer the shuttle keeps: the package's devices of the
 * same kind drawn clear of every forbidden layer, else for a capacitor a MOS capacitor (the default
 * NMOS's gate, its density from the measured oxide capacitance), else keeping it off chip.
 */
function forbiddenDeviceMessage(ids: string[], kinds: string[], layer: string, h: PdkHarness, pdk: Pdk, then: string): string {
  const named = `${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ` and ${ids.length - 3} more` : ""} (${kinds.join(", ")}) ${ids.length > 1 ? "are" : "is"} drawn on ${layerLabel(layer as never, pdk)}, which the shuttle keeps for its own power grid.`;
  const forbidden = h.forbiddenLayers ?? [];
  const clear = (id: string) => !forbidden.some((f) => deviceDrawsOn(pdk, id, f));
  const fixes: string[] = [];
  for (const kind of new Set(kinds.map((k) => pdk.devices.find((d) => d.id === k)?.kind).filter((k) => !!k))) {
    const others = pdk.devices.filter((d) => d.kind === kind && !kinds.includes(d.id) && clear(d.id)).map((d) => d.id);
    if (others.length) {
      fixes.push(`use ${others.slice(0, 3).join(" or ")} instead`);
      continue;
    }
    const nmos = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos);
    const cox = nmos?.noise?.kind === "mos" ? nmos.noise.cox : undefined;
    if (kind === "capacitor" && nmos && clear(nmos.id)) {
      const density = cox ? `, about ${(cox * 1e15).toPrecision(2)} fF/µm² of gate` : "";
      fixes.push(`no capacitor of the package avoids it: use a MOS capacitor (${nmos.id} with drain, source and bulk on one net, its gate biased past threshold${density}) or keep it off chip`);
    } else {
      fixes.push(`no ${kind} of the package avoids it: keep it off chip`);
    }
  }
  return `${named} ${fixes.length ? `${fixes.join("; ")[0].toUpperCase()}${fixes.join("; ").slice(1)}` : "Use a device without it"}, ${then}.`;
}

/**
 * The cell's own devices that would draw on a layer the harness keeps (`forbiddenLayers`), said
 * before anything is placed: the same message the submission check gives after placement.
 */
export function harnessDeviceProblems(circuit: Pick<Circuit, "instances" | "subcircuits" | "offChip">, pdk: Pdk, harness: string): SubmissionProblem[] {
  const h = pdk.layout?.harnesses?.[harness];
  if (!h?.forbiddenLayers?.length) return [];
  const out: SubmissionProblem[] = [];
  for (const l of h.forbiddenLayers) {
    const hits = onChipDevices(circuit).map((i) => ({ id: i.id, device: Object.hasOwn(pdk.defaultDevices, i.device) ? pdk.defaultDevices[i.device] : i.device })).filter((i) => deviceDrawsOn(pdk, i.device, l));
    if (!hits.length) continue;
    out.push({ id: "layers", message: forbiddenDeviceMessage(hits.map((x) => x.id), [...new Set(hits.map((x) => x.device))], l, h, pdk, "then generate the core and place it") });
  }
  return out;
}

/**
 * The devices drawn on the chip: the cell's own and, through every block placed on the chip, its
 * block's (named by instance path, `X1/C1`); off-chip parts (a test bench's) and their blocks are left out.
 */
function onChipDevices(circuit: Pick<Circuit, "instances" | "subcircuits" | "offChip">): { id: string; device: string }[] {
  const subs = new Map((circuit.subcircuits ?? []).map((b) => [b.name, b]));
  const out: { id: string; device: string }[] = [];
  const walk = (instances: Circuit["instances"], off: string[] | undefined, path: string, seen: Set<string>) => {
    for (const i of instances) {
      if (off?.includes(i.id)) continue;
      if ("device" in i) out.push({ id: path + i.id, device: i.device });
      else if ("block" in i) {
        const b = subs.get(i.block);
        if (b && !seen.has(b.name)) walk(b.instances, b.offChip, `${path}${i.id}/`, new Set([...seen, b.name]));
      }
    }
  };
  walk(circuit.instances, circuit.offChip, "", new Set());
  return out;
}
