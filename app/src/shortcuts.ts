// One list of commands drives the keyboard, the shortcut sheet and the command palette.

import type { Pdk, PdkDevice } from "../../core/pdk.ts";
import { DEFAULT_VERILOG, DEVICE_LETTER } from "../../core/model/symbols.ts";
import { backend } from "./bridge.ts";
import { buildNetlist } from "../../core/netlist.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import { configuredForRun } from "../../core/model/view-config.ts";
import { exportXschem, xschemLeftOut } from "../../core/model/xschem.ts";
import { schematicPrintHtml, schematicSvgFile } from "./model/schematic-export.ts";
import { setupOpen, type SetupTab } from "../../core/model/analyses.ts";
import type { Part } from "../../core/model/types.ts";
import type { IconName } from "./ui/Icon.tsx";
import { actions, derived, pdkOf, useApp, type Tool } from "./store.ts";
import { keepVersionNow } from "./versions.ts";
import { opActions } from "./opstate.ts";
import { runAll as runSpecs, useSpecs } from "./specs-run.ts";
import { layoutActions, layoutPointer, useLayout } from "./model/layout-store.ts";
import { runScriptFromFile } from "./ui/tcl-console-run.ts";
import { togglePanel } from "./ui/PanelToggles.tsx";
import { layoutXlActions } from "./model/layout-xl-store.ts";
import { constraintActions } from "./model/schematic-constraints-actions.ts";
import { pexTools, usePexTools } from "./model/pex-tools.ts";
import { tuneActions } from "./tuning-store.ts";
import { toggleSplitLayout } from "./model/crossprobe.ts";
import { useDigitalFlow } from "./ui/digital-bridge.ts";
import { panelActions, usePanels } from "./ui/panels.ts";
import { resetDockLayout } from "./ui/dock/dock-commands.ts";
import { projectTabs } from "./store.ts";
import { pickGdsFile } from "./ui/gds-import-pick.ts";
import { reviewProposal, startComment, toggleDock, useDock } from "./ui/ReviewDock.tsx";
import { review, useCollab } from "./collab/session.ts";
export { formatShortcut } from "./model/palette-search.ts";
import { registerMenuCommands } from "./ui/context-menu-logic.ts";

export interface Command {
  id: string;
  group: "Place" | "Edit" | "View" | "Simulate" | "File" | "Help" | "Layout" | "Digital";
  label: string;
  /** Short name under the ribbon button. */
  short?: string;
  icon?: IconName;
  /** One line shown when the pointer rests on the ribbon button. */
  hint?: string;
  /** Shown to the user, e.g. "Ctrl+Z". */
  keys?: string;
  /** Matches a KeyboardEvent. */
  match?: (e: KeyboardEvent) => boolean;
  run: () => void;
}

type Proto = Extract<Tool, { type: "place" }>["proto"];

export type PlaceKind =
  | "nmos"
  | "pmos"
  | "dc"
  | "pulse"
  | "sine"
  | "pwl"
  | "idc"
  | "ipulse"
  | "isine"
  | "ipwl"
  | "res"
  | "cap"
  | "ind"
  | "vcvs"
  | "vccs"
  | "ccvs"
  | "cccs"
  | "bsource"
  | "vswitch"
  | "iprobe"
  | "port"
  | "opamp"
  | "tline"
  | "balun"
  | "sparam"
  | "mutual"
  | "verilog"
  | "gnd"
  | "vdd"
  | "in"
  | "out"
  | "inout"
  | "pwrpin"
  | "gndpin"
  | "noconn"
  | "label";

/** A PDK device ready to place, named by its kind (M1, R1, C1, D1, Q1). */
export function deviceProto(dev: PdkDevice): Proto {
  return { rot: 0, flip: false, kind: "device", device: dev.id, name: `${DEVICE_LETTER[dev.kind]}?` };
}

export function protoFor(kind: PlaceKind, pdk: Pdk): Proto {
  const base = { rot: 0 as const, flip: false };
  const nominal = pdk.supplies[pdk.defaultSupply].nominal;
  switch (kind) {
    case "sine":
      return { ...base, kind: "vsource", wave: { type: "sine", offset: nominal / 2, amplitude: nominal / 2, freq: 100e6, delay: 0, damping: 0, phase: 0 } };
    case "pwl":
      return { ...base, kind: "vsource", wave: { type: "pwl", points: [[0, 0], [1e-9, 0], [2e-9, nominal], [6e-9, nominal], [7e-9, 0]] } };
    case "idc":
      return { ...base, kind: "isource", wave: { type: "dc", v: 10e-6 } };
    case "ipulse":
      return { ...base, kind: "isource", wave: { type: "pulse", v1: 0, v2: 10e-6, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } };
    case "isine":
      return { ...base, kind: "isource", wave: { type: "sine", offset: 5e-6, amplitude: 5e-6, freq: 100e6, delay: 0, damping: 0, phase: 0 } };
    case "ipwl":
      return { ...base, kind: "isource", wave: { type: "pwl", points: [[0, 0], [1e-9, 0], [2e-9, 10e-6], [6e-9, 10e-6], [7e-9, 0]] } };
    case "res":
      return { ...base, kind: "res", value: 1e3 };
    case "cap":
      return { ...base, kind: "cap", value: 1e-12 };
    case "ind":
      return { ...base, kind: "ind", value: 1e-9 };
    case "vcvs":
      return { ...base, kind: "vcvs", gain: 1 };
    case "vccs":
      return { ...base, kind: "vccs", gain: 1e-3 };
    case "ccvs":
      return { ...base, kind: "ccvs", gain: 1e3 };
    case "cccs":
      return { ...base, kind: "cccs", gain: 1 };
    case "bsource":
      return { ...base, kind: "bsource", behavKind: "voltage", expr: "v(in)" };
    case "vswitch":
      return { ...base, kind: "vswitch", vt: nominal / 2, vh: 0.05, ron: 10, roff: 1e9 };
    case "iprobe":
      return { ...base, kind: "iprobe" };
    case "port": {
      const existing = derived()?.cell.parts.filter((p) => p.kind === "port").map((p) => p.portNum ?? 1) ?? [];
      let next = 1;
      while (existing.includes(next)) next++;
      return { ...base, kind: "port", portNum: next, z0: 50, wave: { type: "dc", v: 0 } };
    }
    case "opamp":
      return { ...base, kind: "opamp", gain: 1e5, gbw: 100e6 };
    case "tline":
      return { ...base, kind: "tline", z0: 50, td: 1e-9 };
    case "balun":
      return { ...base, kind: "balun", ratio: 1 };
    case "sparam":
      return { ...base, kind: "sparam", ports: 2, enforcePassivity: true };
    case "mutual": {
      // Couples the first two inductors of the cell; the properties panel picks others.
      const inds = derived()?.cell.parts.filter((p) => p.kind === "ind").map((p) => p.name) ?? [];
      return { ...base, kind: "mutual", l1: inds[0] ?? "", l2: inds[1] ?? "", k: 0.7 };
    }
    case "verilog":
      return { ...base, kind: "verilog", verilog: DEFAULT_VERILOG };
    case "nmos":
    case "pmos":
      return { ...base, kind: "device", device: pdk.defaultDevices[kind] };
    case "dc":
      return { ...base, kind: "vsource", wave: { type: "dc", v: { supply: "default" } } };
    case "pulse":
      return { ...base, kind: "vsource", wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } };
    case "gnd":
      return { ...base, kind: "gnd" };
    case "vdd":
      return { ...base, kind: "vdd", supply: pdk.defaultSupply };
    case "in":
      return { ...base, kind: "pin", dir: "in" };
    case "out":
      return { ...base, kind: "pin", dir: "out" };
    case "inout":
      return { ...base, kind: "pin", dir: "inout" };
    case "pwrpin":
      return { ...base, kind: "pin", dir: "power" };
    case "gndpin":
      return { ...base, kind: "pin", dir: "ground" };
    case "noconn":
      return { ...base, kind: "noconn" };
    case "label":
      return { ...base, kind: "label" };
  }
}

export function startPlacing(proto: Proto) {
  actions.setTool({ type: "place", proto });
}

/**
 * Makes a new schematic (`<cell>_tb`, numbered if taken), opens it and starts placing the cell
 * there as a block: the way to use a cell's symbol when no other schematic can hold it.
 */
export function placeInNewSchematic(cellId: string) {
  const project = useApp.getState().project;
  const cell = project?.cells.find((c) => c.id === cellId);
  if (!project || !cell) return;
  const taken = new Set(project.cells.map((c) => c.name.toLowerCase()));
  let name = `${cell.name}_tb`;
  for (let k = 2; taken.has(name.toLowerCase()); k++) name = `${cell.name}_tb${k}`;
  actions.addCell(name);
  actions.setWorkspace("schematic");
  startPlacing({ kind: "block", cell: cellId, rot: 0, flip: false });
}

function placeKind(kind: Parameters<typeof protoFor>[0]) {
  const pdk = pdkOf(useApp.getState().project);
  if (pdk) startPlacing(protoFor(kind, pdk));
}

/** Opens the simulation settings on one tab. */
function openSetup(tab: SetupTab) {
  setupOpen.tab = tab;
  useApp.setState({ modal: "sim-setup" });
}
const plain = (key: string) => (e: KeyboardEvent) => !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === key;
const ctrl = (key: string, shift = false) => (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && e.shiftKey === shift && e.key.toLowerCase() === key;

export async function exportSpice() {
  const s = useApp.getState();
  const d = derived(s);
  if (!d || !s.project) return;
  try {
    const run = configuredForRun(d.cell, d.env);
    const netlist = buildNetlist(toCircuit(run.cell, run.env).circuit, d.env.pdk, { corner: s.project.corner });
    const note = `* Exported by Latchworks. "{models}" stands for the folder holding the ${d.env.pdk.manifest.name} model files.\n`;
    if (await (await backend()).saveFile(`${d.cell.name}.spice`, note + netlist, s.dir ?? undefined)) actions.toast("SPICE netlist exported.");
  } catch (e) {
    actions.toast(`Could not export: ${(e as Error).message}`);
  }
}

/** Saves the open schematic as an SVG picture. */
export async function exportSchematicSvg() {
  const s = useApp.getState();
  const d = derived(s);
  if (!d) return;
  try {
    if (await (await backend()).saveFile(`${d.cell.name}.svg`, schematicSvgFile(d.cell, d.env), s.dir ?? undefined)) actions.toast("Schematic saved as SVG.");
  } catch (e) {
    actions.toast(`Could not export the schematic: ${(e as Error).message}`);
  }
}

/** Opens the print dialog on the open schematic (black on white, one landscape page; "Save as PDF" there makes a PDF). */
export function printSchematic() {
  const s = useApp.getState();
  const d = derived(s);
  if (!d) return;
  let html: string;
  try {
    html = schematicPrintHtml(d.cell, d.env);
  } catch (e) {
    actions.toast(`Could not draw the schematic for printing: ${(e as Error).message}`);
    return;
  }
  // A hidden frame prints the page alone, without the app around it, and works where pop-ups are blocked.
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(frame);
  const done = () => setTimeout(() => frame.remove(), 1000);
  frame.onload = () => {
    const w = frame.contentWindow;
    if (!w) return done();
    w.addEventListener("afterprint", done);
    try {
      w.focus();
      w.print();
    } catch {
      actions.toast("This window cannot print. Use Export SVG and print the file instead.");
      done();
    }
  };
  frame.srcdoc = html;
}

export async function exportXschemFiles() {
  const s = useApp.getState();
  const d = derived(s);
  if (!d || !s.dir) return;
  try {
    const files = exportXschem(d.cell, d.env);
    const prefixed = Object.fromEntries(Object.entries(files).map(([k, v]) => [`export/xschem/${k}`, v]));
    await (await backend()).writeProject(s.dir, prefixed);
    const left = xschemLeftOut(d.cell, d.env);
    actions.toast(left ? `xschem files written, ${left}.` : `xschem files written to export/xschem in the project folder (${Object.keys(files).length} files).`);
  } catch (e) {
    actions.toast(`Could not export: ${(e as Error).message}`);
  }
}

/** Asks the waveform viewer (when it is showing results) to export what it shows. */
function exportWaves(kind: "png" | "csv") {
  useApp.setState({ bottomTab: "waves", bottomOpen: true });
  setTimeout(() => {
    const handled = !window.dispatchEvent(new CustomEvent("latchworks:export-waves", { detail: kind, cancelable: true }));
    if (!handled) actions.toast("Simulate first: there are no waveforms to export yet.");
  }, 60);
}

const rotate = () => {
  const t = useApp.getState().tool;
  if (t.type === "place") actions.setTool({ type: "place", proto: { ...t.proto, rot: ((t.proto.rot + 1) % 4) as Part["rot"] } });
  else if (t.type === "paste") actions.transformClip("rotate");
  else actions.transform("rotate");
};
const mirror = () => {
  const t = useApp.getState().tool;
  if (t.type === "place") actions.setTool({ type: "place", proto: { ...t.proto, flip: !t.proto.flip } });
  else if (t.type === "paste") actions.transformClip("flip");
  else actions.transform("flip");
};

/** Runs a workspace command, switching to that workspace first (for the command palette). */
const inLayout = (run: () => void) => {
  if (useApp.getState().workspace !== "layout") actions.setWorkspace("layout");
  run();
};
const inDigital = (run: () => void) => {
  if (useApp.getState().workspace !== "digital") actions.setWorkspace("digital");
  // The workspace registers its flow when it mounts.
  setTimeout(run, 0);
};

export const commands: Command[] = [
  { id: "nmos", group: "Place", label: "NMOS transistor", short: "NMOS", icon: "nmos", hint: "Place the standard n-channel transistor", keys: "N", match: plain("n"), run: () => placeKind("nmos") },
  { id: "pmos", group: "Place", label: "PMOS transistor", short: "PMOS", icon: "pmos", hint: "Place the standard p-channel transistor", keys: "P", match: plain("p"), run: () => placeKind("pmos") },
  { id: "pulse", group: "Place", label: "Pulse source", short: "Pulse", icon: "pulse", hint: "A square-wave voltage source", keys: "U", match: plain("u"), run: () => placeKind("pulse") },
  { id: "dc", group: "Place", label: "DC voltage source", short: "DC", icon: "dc", hint: "A constant voltage source", keys: "V", match: plain("v"), run: () => placeKind("dc") },
  { id: "sine", group: "Place", label: "Sine voltage source", short: "Sine", icon: "sine", hint: "A sine-wave voltage source", run: () => placeKind("sine") },
  { id: "pwl", group: "Place", label: "Piecewise-linear voltage source", short: "PWL", icon: "pwl", hint: "A voltage that follows a list of time and value points", run: () => placeKind("pwl") },
  { id: "idc", group: "Place", label: "DC current source", short: "Current", icon: "isource", hint: "A constant current source, for biasing", run: () => placeKind("idc") },
  { id: "ipulse", group: "Place", label: "Pulse current source", short: "I pulse", icon: "isource", hint: "A square-wave current source", run: () => placeKind("ipulse") },
  { id: "isine", group: "Place", label: "Sine current source", short: "I sine", icon: "isource", hint: "A sine-wave current source", run: () => placeKind("isine") },
  { id: "ipwl", group: "Place", label: "Piecewise-linear current source", short: "I PWL", icon: "isource", hint: "A current that follows a list of time and value points", run: () => placeKind("ipwl") },
  { id: "res", group: "Place", label: "Resistor (ideal)", short: "Resistor", icon: "res", hint: "An ideal resistor; process resistors are under All Devices", run: () => placeKind("res") },
  { id: "cap", group: "Place", label: "Capacitor (ideal)", short: "Capacitor", icon: "cap", hint: "An ideal capacitor, for example a load", keys: "C", match: plain("c"), run: () => placeKind("cap") },
  { id: "ind", group: "Place", label: "Inductor (ideal)", short: "Inductor", icon: "ind", hint: "An ideal inductor", run: () => placeKind("ind") },
  { id: "vcvs", group: "Place", label: "Voltage-controlled voltage source (E)", short: "VCVS", icon: "controlled", hint: "Ideal voltage amplifier: Vout = gain · Vin", run: () => placeKind("vcvs") },
  { id: "vccs", group: "Place", label: "Voltage-controlled current source (G)", short: "VCCS", icon: "controlled", hint: "Ideal transconductor: Iout = gm · Vin", run: () => placeKind("vccs") },
  { id: "ccvs", group: "Place", label: "Current-controlled voltage source (H)", short: "CCVS", icon: "controlled", hint: "Ideal transresistance amplifier: Vout = rm · Iin", run: () => placeKind("ccvs") },
  { id: "cccs", group: "Place", label: "Current-controlled current source (F)", short: "CCCS", icon: "controlled", hint: "Ideal current amplifier: Iout = gain · Iin", run: () => placeKind("cccs") },
  { id: "bsource", group: "Place", label: "Behavioral source (B)", short: "Behavioral", icon: "bsource", hint: "Arbitrary SPICE math expression for voltage or current", run: () => placeKind("bsource") },
  { id: "vswitch", group: "Place", label: "Voltage-controlled switch (S)", short: "Switch", icon: "vswitch", hint: "Ideal switch controlled by a differential voltage", run: () => placeKind("vswitch") },
  { id: "iprobe", group: "Place", label: "Loop stability probe (iprobe)", short: "Loop probe", icon: "iprobe", hint: "Insert in a feedback loop for Tian-Middlebrook stability analysis", run: () => placeKind("iprobe") },
  { id: "port", group: "Place", label: "RF port (50 Ω)", short: "RF port", icon: "port", hint: "Matched port for S-parameter (.sp) and RF noise analysis", run: () => placeKind("port") },
  { id: "opamp", group: "Place", label: "Ideal op-amp", short: "Op-Amp", icon: "opamp", hint: "Single-pole ideal op-amp with configurable DC gain and GBW", run: () => placeKind("opamp") },
  { id: "tline", group: "Place", label: "Transmission line (T)", short: "T-Line", icon: "tline", hint: "Ideal lossless transmission line (Z0 and delay)", run: () => placeKind("tline") },
  { id: "balun", group: "Place", label: "Ideal balun / transformer", short: "Balun", icon: "balun", hint: "Broadband single-ended to differential transformer", run: () => placeKind("balun") },
  { id: "sparam", group: "Place", label: "S-parameter block (Touchstone .sNp)", short: "S-Param", icon: "sparam", hint: "N-port block from a measured or EM-extracted Touchstone file (package, board, inductor, pad)", run: () => placeKind("sparam") },
  { id: "mutual", group: "Place", label: "Inductor coupling (K)", short: "Coupling K", icon: "mutual", hint: "Mutual inductance between two inductors: transformers, coupled coils", run: () => placeKind("mutual") },
  { id: "verilog", group: "Place", label: "Verilog digital block (RTL co-sim)", short: "Verilog", icon: "verilog", hint: "Co-simulate Verilog RTL directly alongside analog transistors", run: () => placeKind("verilog") },
  { id: "vdd", group: "Place", label: "Supply (VDD)", short: "Supply", icon: "vdd", hint: "The supply net; its voltage is provided automatically", keys: "D", match: plain("d"), run: () => placeKind("vdd") },
  { id: "gnd", group: "Place", label: "Ground", short: "Ground", icon: "gnd", hint: "The 0 V reference", keys: "G", match: plain("g"), run: () => placeKind("gnd") },
  { id: "wire", group: "Place", label: "Wire", short: "Wire", icon: "wire", hint: "Click pin to pin; click to add corners", keys: "W", match: plain("w"), run: () => actions.setTool({ type: "wire" }) },
  { id: "label", group: "Place", label: "Net label", short: "Label", icon: "label", hint: "Name a net; equal names are connected", keys: "L", match: plain("l"), run: () => placeKind("label") },
  { id: "in", group: "Place", label: "Input pin", short: "Input", icon: "pinIn", hint: "An input of this schematic", keys: "I", match: plain("i"), run: () => placeKind("in") },
  { id: "out", group: "Place", label: "Output pin", short: "Output", icon: "pinOut", hint: "An output of this schematic", keys: "O", match: plain("o"), run: () => placeKind("out") },
  { id: "inout", group: "Place", label: "Bidirectional pin (inout)", short: "Inout", icon: "pinOut", hint: "A bidirectional port of this schematic", run: () => placeKind("inout") },
  { id: "pwrpin", group: "Place", label: "Power pin (explicit supply)", short: "Power pin", icon: "vdd", hint: "An explicit supply port for multi-domain blocks (AVDD/DVDD)", run: () => placeKind("pwrpin") },
  { id: "gndpin", group: "Place", label: "Ground pin (explicit return)", short: "Ground pin", icon: "gnd", hint: "An explicit ground port for isolated blocks (AVSS/DVSS)", run: () => placeKind("gndpin") },
  { id: "noconn", group: "Place", label: "No-connect marker (×)", short: "No-Conn", icon: "trash", hint: "Mark an unused pin as intentionally open", run: () => placeKind("noconn") },
  { id: "edit-symbol", group: "Place", label: "Edit block symbol", short: "Symbol", icon: "block", hint: "Customize the schematic symbol of this cell: preset, pin sides and positions", run: () => useApp.setState({ modal: "symbol" }) },
  { id: "cell-views", group: "Place", label: "Edit cell views", short: "Views", icon: "verilog", hint: "Behavioural Verilog, SPICE .subckt and extracted PEX views of this cell", run: () => useApp.setState({ modal: "cell-view", viewEditor: null }) },
  { id: "templates", group: "Place", label: "Starter circuit library", short: "Templates", icon: "schematic", hint: "Insert a ready-to-simulate op-amp, VCO, comparator, LDO, bandgap or LNA", run: () => useApp.setState({ modal: "templates" }) },
  { id: "new-cell", group: "Place", label: "New cell", short: "New cell", icon: "sheet", hint: "Add a cell to this project: a schematic, a layout, a Verilog model or a SPICE .subckt", run: () => useApp.setState({ modal: "new-cell" }) },

  { id: "select", group: "Edit", label: "Select and move", short: "Select", icon: "select", hint: "Click to select, drag to move; drag right to select inside, left to select touching; Ctrl+click a net, Alt+click to plot", run: () => actions.setTool({ type: "select" }) },
  { id: "undo", group: "Edit", label: "Undo", short: "Undo", icon: "undoBig", hint: "Undo the last change", keys: "Ctrl+Z", match: ctrl("z"), run: actions.undo },
  { id: "redo", group: "Edit", label: "Redo", short: "Redo", icon: "redoBig", hint: "Re-apply the last undone change", keys: "Ctrl+Shift+Z", match: (e) => ctrl("z", true)(e) || ctrl("y")(e), run: actions.redo },
  { id: "rotate", group: "Edit", label: "Rotate", short: "Rotate", icon: "rotate", hint: "Rotate the selection, or the part being placed", keys: "R", match: plain("r"), run: rotate },
  { id: "flip", group: "Edit", label: "Mirror left/right", short: "Mirror", icon: "mirror", hint: "Flip the selection or part horizontally", keys: "M", match: plain("m"), run: mirror },
  { id: "delete", group: "Edit", label: "Delete", short: "Delete", icon: "trash", hint: "Remove the selected parts and wires", keys: "Del", match: (e) => e.key === "Delete" || e.key === "Backspace", run: actions.deleteSelection },
  {
    id: "properties",
    group: "Edit",
    label: "Properties inspector",
    short: "Properties",
    hint: "Toggle the properties inspector panel",
    keys: "Q",
    match: plain("q"),
    run: () => panelActions.showProps(!usePanels.getState().props),
  },
  { id: "copy", group: "Edit", label: "Copy", short: "Copy", icon: "copy", hint: "Copy the selected parts and wires to the clipboard", keys: "Ctrl+C", match: ctrl("c"), run: actions.copy },
  { id: "cut", group: "Edit", label: "Cut", short: "Cut", icon: "copy", hint: "Copy the selected parts and wires to the clipboard and remove them", keys: "Ctrl+X", match: ctrl("x"), run: () => actions.cut() },
  { id: "paste", group: "Edit", label: "Paste", short: "Paste", icon: "paste", hint: "Paste copied parts and wires at the pointer", keys: "Ctrl+V", match: ctrl("v"), run: () => actions.startPaste() },
  { id: "duplicate", group: "Edit", label: "Duplicate", short: "Duplicate", icon: "duplicate", hint: "Clone the selected parts and wires in place", keys: "Ctrl+D", match: ctrl("d"), run: actions.duplicate },
  { id: "all", group: "Edit", label: "Select all", short: "Select all", icon: "selectAll", hint: "Select every part and wire on this sheet", keys: "Ctrl+A", match: ctrl("a"), run: actions.selectAll },
  { id: "con-match", group: "Edit", label: "Match selected devices", short: "Match", icon: "matchGroup", hint: "Lay the selected devices out as one matched group; set the pattern in Properties", run: () => constraintActions.match() },
  { id: "con-symmetric", group: "Edit", label: "Make selected devices symmetric", short: "Symmetric", icon: "symmetry", hint: "Mirror the selected devices about one axis in the layout, paired as drawn", run: () => constraintActions.symmetric() },
  { id: "con-net-rule", group: "Edit", label: "Net rule of the selected wire", short: "Net rule", icon: "netRule", hint: "Minimum width, shield and differential partner of the selected wire's net, in Properties", run: () => constraintActions.netRule() },
  { id: "comment-add", group: "Edit", label: "Add review comment", short: "Comment", icon: "plus", hint: "Pin a review comment to the selected part, net, or layout shape", keys: "Ctrl+Alt+M", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "m", run: startComment },
  { id: "comments", group: "Edit", label: "Show review comments", short: "Comments", icon: "people", hint: "View comments pinned to devices, nets, and layout shapes", keys: "Ctrl+Alt+C", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "c", run: () => toggleDock("comments") },
  { id: "compare", group: "Edit", label: "Compare versions", short: "Compare", icon: "compare", hint: "Diff against a kept version, git history, or another file", run: () => useApp.setState({ modal: "compare" }) },
  { id: "keep-version", group: "Edit", label: "Keep this version", short: "Keep version", icon: "keepVersion", hint: "Save a snapshot of the current schematic for comparison", run: () => void keepVersionNow() },
  {
    id: "escape",
    group: "Edit",
    label: "Cancel / back to select",
    keys: "Esc",
    match: (e) => e.key === "Escape",
    run: () => {
      const s = useApp.getState();
      if (s.modal) useApp.setState({ modal: null });
      else if (s.tool.type !== "select") actions.setTool({ type: "select" });
      else if (usePanels.getState().props) panelActions.showProps(false);
      else actions.select([], []);
    },
  },

  {
    id: "simulate",
    group: "Simulate",
    label: "Simulate",
    short: "Simulate",
    icon: "run",
    hint: "Run the analyses and plot the results",
    keys: "F5",
    match: (e) => e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key === "Enter"),
    run: () => {
      if (useApp.getState().workspace === "digital") useDigitalFlow.getState().run?.();
      else void actions.simulate();
    },
  },
  { id: "stop-simulation", group: "Simulate", label: "Stop simulation", short: "Stop", icon: "halt", hint: "Stop the running simulation", run: () => actions.stopSimulation() },
  { id: "autorun", group: "Simulate", label: "Live simulation (on/off)", short: "Live", icon: "live", hint: "Re-run simulation automatically after each edit", run: () => useApp.setState((s) => ({ autoRun: !s.autoRun })) },
  { id: "sim-setup", group: "Simulate", label: "Simulation analyses", short: "Analyses", icon: "setup", hint: "Choose and configure analyses to run", run: () => useApp.setState({ modal: "sim-setup" }) },
  { id: "sim-dc", group: "Simulate", label: "DC sweep", short: "DC sweep", icon: "simDc", hint: "Step a source or temperature and plot the result", run: () => openSetup("dc") },
  { id: "sim-ac", group: "Simulate", label: "AC analysis", short: "AC", icon: "simAc", hint: "Gain and phase vs. frequency", run: () => openSetup("ac") },
  { id: "sim-noise", group: "Simulate", label: "Noise analysis", short: "Noise", icon: "simNoise", hint: "Output noise density vs. frequency", run: () => openSetup("noise") },
  { id: "sim-stb", group: "Simulate", label: "Stability analysis (Tian)", short: "Stability", icon: "simStb", hint: "Loop gain and phase margin around an iprobe", run: () => openSetup("stb") },
  { id: "sim-sp", group: "Simulate", label: "S-parameters (RF)", short: "S-Params", icon: "simSp", hint: "S11, S21, Smith chart, Rollett K, and noise figure", run: () => openSetup("sp") },
  { id: "sim-hb", group: "Simulate", label: "Harmonic balance (Xyce)", short: "Harm. bal.", icon: "simAc", hint: "Periodic steady state, spectrum, THD, and conversion gain", run: () => openSetup("hb") },
  { id: "sim-pz", group: "Simulate", label: "Pole-zero analysis", short: "Pole-zero", icon: "simStb", hint: "Transfer poles, zeros, Q, and stability (ngspice)", run: () => openSetup("pz") },
  { id: "sim-sweep", group: "Simulate", label: "Parameter sweep", short: "Sweep", icon: "simSweep", hint: "Repeat analyses while stepping a parameter, source, or temperature", run: () => openSetup("sweep") },
  { id: "sim-mc", group: "Simulate", label: "Monte Carlo analysis", short: "Monte Carlo", icon: "simMc", hint: "Repeat analyses with random process variation", run: () => openSetup("mc") },
  { id: "sim-vars", group: "Simulate", label: "Design variables (.param)", short: "Variables", icon: "variables", hint: "Define project and sheet variables for device sizes and expressions", run: () => openSetup("vars") },
  { id: "sim-tune", group: "Simulate", label: "Tune values", short: "Tune", icon: "tune", hint: "Drag design variables, device sizes and passive values and watch the results follow; Apply writes them into the design", run: () => tuneActions.open() },
  { id: "sim-options", group: "Simulate", label: "Simulator options", short: "Options", icon: "simOptions", hint: "Tolerances, integration method, and time step limit", run: () => openSetup("options") },
  { id: "probe", group: "Simulate", label: "Probe net", short: "Probe", icon: "probe", hint: "Click wires to plot them", keys: "T", match: plain("t"), run: () => actions.setTool({ type: "probe" }) },
  { id: "checks", group: "Simulate", label: "Show design checks", short: "Checks", icon: "checks", hint: "List design check warnings and fixes", run: () => useApp.setState({ bottomTab: "checks", bottomOpen: true }) },
  { id: "waves", group: "Simulate", label: "Show waveforms", short: "Waveforms", icon: "waves", hint: "Open the waveform and plot viewer panel", run: () => useApp.setState({ bottomTab: "waves", bottomOpen: true }) },
  { id: "op-run", group: "Simulate", label: "Compute operating point", short: "Op point", icon: "opPoint", hint: "Annotate DC region, currents, voltages, and gm beside devices", keys: "F6", match: (e) => e.key === "F6", run: opActions.compute },
  { id: "op-table", group: "Simulate", label: "Operating point table", short: "OP table", icon: "table", hint: "Sort and export every device's DC operating point", run: opActions.showTable },
  { id: "specs-run", group: "Simulate", label: "Run all specs", short: "Run specs", icon: "run", hint: "Run saved measurements across corners, temperature, and supply", run: () => void runSpecs() },
  { id: "specs", group: "Simulate", label: "Show specs table", short: "Specs", icon: "table", hint: "View saved measurements, limits, and corner results", run: () => useApp.setState({ bottomTab: "specs", bottomOpen: true }) },
  { id: "jobs", group: "Simulate", label: "Job queue", short: "Jobs", icon: "table", hint: "View running, queued, and finished jobs with logs", keys: "Ctrl+Alt+J", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "j", run: () => toggleDock("jobs") },
  { id: "run-history", group: "Simulate", label: "Run history", short: "Runs", icon: "waves", hint: "Overlay earlier runs or compare spec tables", keys: "Ctrl+Shift+H", match: ctrl("h", true), run: () => useApp.setState({ modal: "runs" }) },
  { id: "specs-add", group: "Simulate", label: "Add spec measurement", short: "Add measurement", icon: "plus", run: () => { useApp.setState({ bottomTab: "specs", bottomOpen: true }); useSpecs.setState({ editing: "new" }); } },
  { id: "gmid", group: "Simulate", label: "gm/ID sizing assistant", short: "gm/ID", icon: "opPoint", hint: "Size MOSFET width from target gm/ID, ID, or gm", run: () => useApp.setState({ modal: "gmid" }) },
  { id: "rf-sizing", group: "Simulate", label: "RF transistor sizing (fT, fmax, NFmin)", short: "RF size", icon: "opPoint", hint: "Size a MOSFET or HBT for peak fT, fmax, or minimum noise figure", run: () => useApp.setState({ modal: "rf-sizing" }) },
  { id: "rf-match", group: "Simulate", label: "Impedance matching network", short: "Match", icon: "opPoint", hint: "Synthesize an L, Pi, T, or stub matching network", run: () => useApp.setState({ modal: "rf-match" }) },
  { id: "verification", group: "Simulate", label: "Analog verification (Optimizer & SOA Lint)", short: "Optimize / Lint", icon: "checks", hint: "Circuit optimizer, sensitivity/noise tornado, and SOA/EM linter", run: () => useApp.setState({ modal: "verification" }) },
  { id: "tapeout", group: "File", label: "Tapeout bundle, macro .lib/LEF & Touchstone (.s2p)", short: "Tapeout", icon: "export", hint: "Export a shuttle tapeout .zip bundle, generate LEF/Liberty abstracts, or import/export Touchstone .s2p", run: () => useApp.setState({ modal: "tapeout" }) },
  { id: "pdk-tools", group: "File", label: "Migrate PDK / Custom PDK", short: "PDK tools", icon: "chip", hint: "Migrate this project to another PDK or validate a custom pdk.json", run: () => useApp.setState({ modal: "pdk-tools" }) },
  { id: "workspace-schematic", group: "View", label: "Workspace: Schematic & simulation", short: "Schematic", icon: "schematic", keys: "Ctrl+1", match: ctrl("1"), run: () => actions.setWorkspace("schematic") },
  { id: "workspace-layout", group: "View", label: "Workspace: Layout", short: "Layout", icon: "grid", keys: "Ctrl+2", hint: "Schematic-driven PCells, live DRC, visual LVS, PEX & GDSII export", match: ctrl("2"), run: () => actions.setWorkspace("layout") },
  { id: "workspace-digital", group: "View", label: "Workspace: Digital flow (RTL → GDS)", short: "Digital flow", icon: "verilog", keys: "Ctrl+3", hint: "Synthesize Verilog RTL to standard-cell GDSII & run shuttle prechecks", match: ctrl("3"), run: () => actions.setWorkspace("digital") },
  { id: "netlist", group: "Simulate", label: "View the SPICE netlist and simulator log", short: "Netlist", icon: "netlist", hint: "See exactly what is sent to the simulator", run: () => useApp.setState({ modal: "netlist" }) },

  { id: "fit", group: "View", label: "Zoom to fit", short: "Fit", icon: "fit", hint: "Frame the entire schematic in the viewport", keys: "F", match: plain("f"), run: () => actions.zoomTo() },
  { id: "zoom-box", group: "View", label: "Zoom to box", short: "Zoom box", icon: "zoomBox", keys: "Z", hint: "Drag a box to fill the view with it (or Alt+Shift+drag with any tool)", match: plain("z"), run: () => actions.setTool({ type: "zoombox" }) },
  { id: "zoom-in", group: "View", label: "Zoom in", short: "Zoom in", icon: "zoomIn", hint: "Magnify the schematic canvas", keys: "+", match: (e) => !e.ctrlKey && !e.metaKey && (e.key === "+" || e.key === "="), run: () => actions.zoomBy(1.25) },
  { id: "zoom-out", group: "View", label: "Zoom out", short: "Zoom out", icon: "zoomOut", hint: "Zoom out to see more of the schematic", keys: "-", match: (e) => !e.ctrlKey && !e.metaKey && e.key === "-", run: () => actions.zoomBy(0.8) },
  { id: "grid", group: "View", label: "Show / hide the grid", short: "Grid", icon: "grid", hint: "Toggle the background snap grid on the sheet", run: () => useApp.setState((s) => ({ grid: !s.grid })) },
  { id: "panel-left", group: "View", label: "Show / hide the left panel", short: "Left panel", icon: "panelLeft", hint: "Browser in the schematic, layers in the layout, files in the digital workspace", keys: "Ctrl+B", match: (e) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b", run: () => togglePanel("left") },
  { id: "panel-bottom", group: "View", label: "Show / hide the bottom panel", short: "Bottom panel", icon: "panelBottom", hint: "Results in the schematic and the digital workspace, the Tcl console in the layout", keys: "Ctrl+J", match: (e) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j", run: () => togglePanel("bottom") },
  { id: "panel-right", group: "View", label: "Show / hide the right panel", short: "Right panel", icon: "panelRight", hint: "Properties in the schematic, Inspect, Verify, PEX and Export in the layout, the silicon layout in the digital workspace", keys: "Ctrl+Shift+B", match: (e) => (e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && e.key.toLowerCase() === "b", run: () => togglePanel("right") },
  { id: "reset-layout", group: "View", label: "Reset layout", short: "Reset layout", icon: "restore", hint: "Put this workspace's panels back where they started and dock every popped-out panel", run: resetDockLayout },
  { id: "next-project", group: "View", label: "Next project tab", keys: "Ctrl+PageDown", match: (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === "PageDown", run: () => void projectTabs.cycle(1) },
  { id: "prev-project", group: "View", label: "Previous project tab", keys: "Ctrl+PageUp", match: (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === "PageUp", run: () => void projectTabs.cycle(-1) },
  { id: "new-project-tab", group: "File", label: "Open another project in a new tab", run: () => actions.showBackstage("start") },
  { id: "project-new-window", group: "File", label: "Move this project to a new window", hint: "Open the project in a window of its own (also: drag its tab down out of the tab strip)", run: () => void projectTabs.detachActive() },
  { id: "theme", group: "View", label: "Switch light / dark theme", short: "Theme", icon: "theme", hint: "Toggle between light and dark appearance", run: () => actions.setTheme(useApp.getState().theme === "dark" ? "light" : "dark") },
  { id: "annotate-off", group: "View", label: "Operating point beside devices: off", icon: "opPoint", run: () => opActions.setMode("off") },
  { id: "annotate-region", group: "View", label: "Operating point beside devices: region only", icon: "opPoint", run: () => opActions.setMode("region") },
  { id: "annotate-key", group: "View", label: "Operating point beside devices: key values", icon: "opPoint", run: () => opActions.setMode("key") },
  { id: "annotate-all", group: "View", label: "Operating point beside devices: all values", icon: "opPoint", run: () => opActions.setMode("all") },
  { id: "commands", group: "View", label: "Search commands", keys: "Ctrl+K", match: ctrl("k"), run: () => useApp.setState({ modal: "commands" }) },

  { id: "save", group: "File", label: "Save (changes are saved automatically)", keys: "Ctrl+S", match: ctrl("s"), run: () => actions.toast("Saved. Latchworks saves every change automatically.") },
  { id: "export-spice", group: "File", label: "Export SPICE netlist", short: "SPICE", icon: "export", hint: "Save the netlist of this schematic", run: () => void exportSpice() },
  { id: "export-xschem", group: "File", label: "Export for xschem (.sch / .sym)", short: "Export xschem", icon: "schematic", hint: "Write .sch and .sym files into the project folder", run: () => void exportXschemFiles() },
  { id: "export-svg", group: "File", label: "Export schematic as SVG picture", short: "SVG", icon: "image", hint: "Save the schematic as a crisp vector drawing for documents and slides", run: () => void exportSchematicSvg() },
  { id: "print-schematic", group: "File", label: "Print schematic / save as PDF", short: "Print / PDF", icon: "print", keys: "Ctrl+P", hint: "Print the schematic on one landscape page; choose Save as PDF in the print dialog for a PDF", match: (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p", run: () => printSchematic() },
  { id: "import-xschem", group: "File", label: "Import xschem schematics (.sch / .sym)", short: "Import xschem", icon: "schematic", hint: "Bring existing xschem schematics into this project", run: () => useApp.setState({ modal: "import-xschem" }) },
  { id: "import-subckt", group: "File", label: "Import SPICE .subckt library", short: "Import .subckt", icon: "block", hint: "Import standard cells, third-party models or PEX subcircuits", run: () => useApp.setState({ modal: "import-subckt" }) },
  { id: "export-png", group: "File", label: "Export waveforms as PNG image", short: "Plot PNG", icon: "image", hint: "Save the current waveform plot as a PNG image", run: () => exportWaves("png") },
  { id: "export-csv", group: "File", label: "Export waveforms as CSV data", short: "Plot CSV", icon: "table", hint: "Export plotted waveform samples as comma-separated values", run: () => exportWaves("csv") },
  { id: "review-mode", group: "File", label: "Review AI edits before they apply (on/off)", short: "Review AI", icon: "eye", hint: "On: an AI agent's edits wait as a proposal you accept or reject. Off: they apply at once and Ctrl+Z undoes them", keys: "Ctrl+Alt+R", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "r", run: () => review.set(!useCollab.getState().review) },
  { id: "proposals", group: "File", label: "AI proposals waiting for review", short: "Proposals", icon: "compare", hint: "What AI agents propose to change, to accept, reject or open in Compare", keys: "Ctrl+Alt+P", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "p", run: () => ((useCollab.getState().proposal || useCollab.getState().remote.length) && useDock.getState().tab === "proposals" ? reviewProposal() : toggleDock("proposals")) },
  { id: "agent", group: "File", label: "Connect an AI agent", short: "AI agent", icon: "people", hint: "Let an AI agent work on this design through MCP, live in your session or on the project folder, or copy a context brief for it", run: () => useApp.setState({ modal: "agent" }) },
  { id: "share", group: "File", label: "Share: edit together live", short: "Share", icon: "share", hint: "Invite others to edit this project with you, live", run: () => useApp.setState({ modal: "share" }) },
  { id: "home", group: "File", label: "Home: start page", short: "Home", icon: "home", hint: "Recent projects, new project, starter circuits", run: () => actions.showBackstage("start") },
  { id: "new-project", group: "File", label: "New project", keys: "Ctrl+N", match: ctrl("n"), run: () => actions.showBackstage("new") },
  { id: "open-project", group: "File", label: "Open project", keys: "Ctrl+O", match: ctrl("o"), run: () => void openProjectDialog() },
  { id: "preferences", group: "File", label: "Preferences", keys: "Ctrl+,", match: (e) => (e.ctrlKey || e.metaKey) && e.key === ",", run: () => actions.showBackstage("prefs") },
  { id: "close", group: "File", label: "Close project", run: actions.closeProject },

  // Layout workspace. Keys are listed for reference; the layout canvas handles them itself.
  { id: "lay-generate", group: "Layout", label: "Generate layout from schematic", short: "Generate", icon: "generate", hint: "Place devices with dummies, matching, and guard rings, then route", run: () => inLayout(() => layoutActions.generateFromSchematic()) },
  { id: "lay-eco", group: "Layout", label: "Update layout from schematic (ECO)", short: "Update", icon: "restore", hint: "Sync added, removed, and resized devices in place while keeping hand edits", run: () => inLayout(() => layoutXlActions.updateFromSource()) },
  { id: "lay-inspector", group: "Layout", label: "Layout inspector", short: "Inspector", icon: "table", keys: "Q", hint: "Toggle inspector for selected shape, device, placed cell, or constraints", run: () => inLayout(() => layoutXlActions.toggleInspector()) },
  { id: "lay-select", group: "Layout", label: "Select tool", short: "Select", icon: "select", keys: "V", hint: "Click to select shapes or devices, drag to move, Shift/Alt+click net to plot", run: () => inLayout(() => layoutActions.setTool("select")) },
  { id: "lay-move", group: "Layout", label: "Move instances", short: "Move", icon: "move", keys: "M", hint: "Drag instances on the grid with a live ratsnest", run: () => inLayout(() => layoutActions.setTool("move")) },
  { id: "lay-route", group: "Layout", label: "Route metal", short: "Route", icon: "wire", keys: "W", hint: "Click-to-route Manhattan metal; pick manual, A*, diff-pair, bus or shield in the bar below", run: () => inLayout(() => layoutActions.setTool("route")) },
  { id: "lay-ruler", group: "Layout", label: "Measure with ruler", short: "Ruler", icon: "ruler", keys: "K", hint: "Measure Δx, Δy, and distance in µm", run: () => inLayout(() => layoutActions.setTool("ruler")) },
  { id: "lay-m1", group: "Layout", label: "Route on Metal 1", short: "Metal 1", icon: "layers", keys: "1", run: () => inLayout(() => layoutActions.setActiveLayer("MET1")) },
  { id: "lay-m2", group: "Layout", label: "Route on Metal 2", short: "Metal 2", icon: "layers", keys: "2", run: () => inLayout(() => layoutActions.setActiveLayer("MET2")) },
  { id: "lay-m3", group: "Layout", label: "Route on Metal 3", short: "Metal 3", icon: "layers", keys: "3", run: () => inLayout(() => layoutActions.setActiveLayer("MET3")) },
  { id: "lay-m4", group: "Layout", label: "Route on Metal 4", short: "Metal 4", icon: "layers", keys: "4", hint: "4th routing metal in the PDK stack", run: () => inLayout(() => layoutActions.setStackMetal(3)) },
  { id: "lay-m5", group: "Layout", label: "Route on Metal 5", short: "Metal 5", icon: "layers", keys: "5", hint: "5th routing metal in the PDK stack", run: () => inLayout(() => layoutActions.setStackMetal(4)) },
  { id: "lay-m6", group: "Layout", label: "Route on Metal 6", short: "Metal 6", icon: "layers", keys: "6", hint: "6th routing metal in the PDK stack", run: () => inLayout(() => layoutActions.setStackMetal(5)) },
  { id: "lay-m7", group: "Layout", label: "Route on Metal 7", short: "Metal 7", icon: "layers", keys: "7", hint: "7th routing metal in the PDK stack", run: () => inLayout(() => layoutActions.setStackMetal(6)) },
  { id: "lay-route-mode", group: "Layout", label: "Cycle routing mode", short: "Route mode", icon: "wire", hint: "Switch between manual, assisted (A*), diff pair, symmetric, bus, and shield", run: () => inLayout(() => layoutActions.cycleRouteMode()) },
  { id: "lay-copy", group: "Layout", label: "Copy shapes", short: "Copy", icon: "copy", keys: "Ctrl+C", hint: "Copy selected shapes to the clipboard", run: () => inLayout(() => layoutActions.copySelection()) },
  { id: "lay-paste", group: "Layout", label: "Paste shapes", short: "Paste", icon: "paste", keys: "Ctrl+V", hint: "Paste copied shapes at the cursor", run: () => inLayout(() => layoutActions.paste(layoutPointer.at ?? undefined)) },
  { id: "lay-duplicate", group: "Layout", label: "Duplicate shapes", short: "Duplicate", icon: "duplicate", keys: "Ctrl+D", hint: "Clone the selected shapes with a small offset", run: () => inLayout(() => layoutActions.duplicateSelection()) },
  { id: "lay-merge", group: "Layout", label: "Merge shapes", short: "Merge", icon: "merge", keys: "Shift+M", hint: "Merge overlapping shapes on the same net and layer", run: () => inLayout(() => layoutActions.mergeSelection()) },
  { id: "lay-chop", group: "Layout", label: "Chop shapes", short: "Chop", icon: "chop", keys: "Shift+C", hint: "Drag a box to cut out a region from selected shapes", run: () => inLayout(() => layoutActions.setTool("chop")) },
  { id: "lay-pin", group: "Layout", label: "Add pin", short: "Pin", icon: "pinIn", keys: "Shift+L", hint: "Drag a pin box on metal; click a pin to edit in Inspector", run: () => inLayout(() => layoutActions.setTool("pin")) },
  { id: "lay-label", group: "Layout", label: "Add net label", short: "Label", icon: "label", keys: "L", hint: "Click on metal to attach a net name label", run: () => inLayout(() => layoutActions.setTool("label")) },
  { id: "lay-marknet", group: "Layout", label: "Mark net", short: "Mark net", icon: "probe", keys: "N", hint: "Highlight a net through vias and sub-cells; Shift+click marks another", run: () => inLayout(() => layoutActions.setTool("marknet")) },
  { id: "lay-clear-marks", group: "Layout", label: "Clear marked nets", short: "Clear marks", icon: "clear", keys: "Shift+N", hint: "Remove all highlighted net markers", run: () => inLayout(() => layoutActions.clearMarkedNets()) },
  { id: "lay-place-cell", group: "Layout", label: "Place sub-cell", short: "Place cell", icon: "block", keys: "I", hint: "Instantiate another cell's layout hierarchically", run: () => inLayout(() => layoutActions.setPlaceOpen(true)) },
  { id: "lay-descend", group: "Layout", label: "Descend into sub-cell", short: "Descend", icon: "down", keys: "X", hint: "Edit the selected sub-cell in place", run: () => inLayout(() => layoutActions.descend()) },
  { id: "lay-return", group: "Layout", label: "Return to parent cell", short: "Return", icon: "up", keys: "Shift+X", hint: "Step back up to the cell that instantiates this one", run: () => inLayout(() => layoutActions.returnUp()) },
  { id: "lay-update-placed", group: "Layout", label: "Update placed sub-cells", short: "Update placed", icon: "restore", hint: "Refresh placed sub-cells from their source layouts", run: () => inLayout(() => layoutActions.updatePlaced()) },
  { id: "lay-rotate", group: "Layout", label: "Rotate 90°", short: "Rotate", icon: "rotate", keys: "R", hint: "Rotate the selected device or placed cell by 90°", run: () => inLayout(() => layoutActions.rotateInstance()) },
  { id: "lay-flip", group: "Layout", label: "Flip horizontal / vertical", short: "Flip", icon: "mirror", keys: "H", hint: "Flip horizontally (Shift+H for vertical)", run: () => inLayout(() => layoutActions.flipInstance(undefined, "x")) },
  { id: "lay-rect", group: "Layout", label: "Draw rectangle", short: "Rectangle", icon: "rect", keys: "B", hint: "Drag a rectangle on the active layer (cut layers auto-array)", run: () => inLayout(() => layoutActions.setTool("rect")) },
  { id: "lay-polygon", group: "Layout", label: "Draw polygon", short: "Polygon", icon: "polygon", keys: "Shift+P", hint: "Click corners, Enter or double-click to close", run: () => inLayout(() => layoutActions.setTool("polygon")) },
  { id: "lay-path", group: "Layout", label: "Draw path", short: "Path", icon: "path", keys: "P", hint: "Click points, Enter or double-click to finish", run: () => inLayout(() => layoutActions.setTool("path")) },
  { id: "lay-via", group: "Layout", label: "Place via stack", short: "Via", icon: "via", keys: "O", hint: "Place a via stack between the layers chosen in the bar below", run: () => inLayout(() => layoutActions.setTool("via")) },
  { id: "lay-tap", group: "Layout", label: "Place substrate or well tap", short: "Tap", icon: "tap", keys: "T", hint: "Click for one tap, drag for a row; substrate outside an N-well, well tap inside one", run: () => inLayout(() => layoutActions.setTool("tap")) },
  { id: "lay-body-taps", group: "Layout", label: "Add body taps", short: "Body taps", icon: "tap", hint: "Place a tap beside every transistor with no tie in reach, on its bulk net", run: () => inLayout(() => layoutActions.addBodyTaps()) },
  { id: "lay-route-open", group: "Layout", label: "Route open nets", short: "Route open", icon: "ratsnest", hint: "Route every open ratsnest connection with the assisted router", run: () => inLayout(() => layoutActions.routeOpen()) },
  { id: "lay-stretch", group: "Layout", label: "Stretch edge", short: "Stretch", icon: "stretch", keys: "S", hint: "Drag an edge of the selected shapes", run: () => inLayout(() => layoutActions.setTool("stretch")) },
  { id: "lay-align-left", group: "Layout", label: "Align left", short: "Left", icon: "alignLeft", run: () => inLayout(() => layoutActions.align("left")) },
  { id: "lay-align-hcenter", group: "Layout", label: "Align center (horizontal)", short: "Centre", icon: "alignHCenter", run: () => inLayout(() => layoutActions.align("hcenter")) },
  { id: "lay-align-right", group: "Layout", label: "Align right", short: "Right", icon: "alignRight", run: () => inLayout(() => layoutActions.align("right")) },
  { id: "lay-align-top", group: "Layout", label: "Align top", short: "Top", icon: "alignTop", run: () => inLayout(() => layoutActions.align("top")) },
  { id: "lay-align-vcenter", group: "Layout", label: "Align middle (vertical)", short: "Middle", icon: "alignVCenter", run: () => inLayout(() => layoutActions.align("vcenter")) },
  { id: "lay-align-bottom", group: "Layout", label: "Align bottom", short: "Bottom", icon: "alignBottom", run: () => inLayout(() => layoutActions.align("bottom")) },
  { id: "lay-distribute-x", group: "Layout", label: "Distribute horizontally", short: "Space H", icon: "distributeX", run: () => inLayout(() => layoutActions.distribute("x")) },
  { id: "lay-distribute-y", group: "Layout", label: "Distribute vertically", short: "Space V", icon: "distributeY", run: () => inLayout(() => layoutActions.distribute("y")) },
  { id: "lay-array", group: "Layout", label: "Array selection (rows × cols)", short: "Array", icon: "array", hint: "Copy the selected shapes, or the selected placed cell, into a pitched row/column array", run: () => inLayout(() => layoutActions.openArray()) },
  { id: "lay-delete", group: "Layout", label: "Delete selection", short: "Delete", icon: "trash", keys: "Del", hint: "Delete the selected shapes or placed sub-cell", run: () => inLayout(() => layoutActions.deleteSelected()) },
  { id: "lay-undo", group: "Layout", label: "Undo (layout)", short: "Undo", icon: "undoBig", hint: "Undo the last layout edit", run: () => inLayout(() => layoutActions.undo()) },
  { id: "lay-redo", group: "Layout", label: "Redo (layout)", short: "Redo", icon: "redoBig", hint: "Re-apply the last undone layout edit", run: () => inLayout(() => layoutActions.redo()) },
  { id: "lay-zoombox", group: "Layout", label: "Zoom layout to a box", short: "Zoom box", icon: "zoomBox", keys: "Z", hint: "Drag a box to fill the view with it (or Alt+Shift+drag with any tool)", run: () => inLayout(() => layoutActions.setTool("zoombox")) },
  { id: "lay-fit", group: "Layout", label: "Zoom layout to fit", short: "Fit", icon: "fit", keys: "F", hint: "Frame the entire layout in the viewport", run: () => inLayout(() => layoutActions.zoomTo()) },
  { id: "lay-ratsnest", group: "Layout", label: "Toggle ratsnest", short: "Ratsnest", icon: "ratsnest", hint: "Show or hide unrouted net connection flylines", run: () => inLayout(() => layoutActions.setShowRatsnest(!useLayout.getState().showRatsnest)) },
  { id: "lay-clear-rulers", group: "Layout", label: "Clear rulers", short: "Clear rulers", icon: "clear", hint: "Remove all measurement rulers from the canvas", run: () => inLayout(() => layoutActions.clearRulers()) },
  { id: "lay-drc", group: "Layout", label: "Run DRC", short: "Run DRC", icon: "drc", hint: "Check layout spacing, width, enclosure, and tap design rules", run: () => inLayout(() => (layoutActions.runDrcNow(), layoutActions.openDrawer("drc"))) },
  { id: "lay-signoff", group: "Layout", label: "Run sign-off checks", short: "Sign-off", icon: "signoff", hint: "Run foundry DRC, LVS, and antenna decks (Magic, KLayout, Netgen)", run: () => inLayout(() => void layoutActions.runSignoff("all")) },
  { id: "lay-signoff-drc", group: "Layout", label: "Foundry sign-off DRC", short: "Foundry DRC", icon: "signoff", run: () => inLayout(() => void layoutActions.runSignoff("drc")) },
  { id: "lay-signoff-lvs", group: "Layout", label: "Foundry sign-off LVS", short: "Foundry LVS", icon: "compare", run: () => inLayout(() => void layoutActions.runSignoff("lvs")) },
  { id: "lay-density", group: "Layout", label: "Layer density & fill", short: "Density", icon: "density", hint: "Check layer density limits, add dummy fill, and run antenna/density decks", run: () => inLayout(() => layoutActions.openDrawer("finish")) },
  { id: "lay-padring", group: "Layout", label: "Pad ring & seal ring", short: "Pad ring", icon: "padring", hint: "Place foundry I/O pads, corners, fillers, and seal ring around the core", run: () => inLayout(() => layoutActions.setPadRingOpen(true)) },
  { id: "lay-harness", group: "Layout", label: "Place in shuttle harness", short: "Harness", icon: "harness", hint: "Place the core in a shuttle's user area (an analog tile) with its pin frame, and wire its pins", run: () => inLayout(() => layoutActions.setPadRingOpen(true, "harness")) },
  { id: "lay-rf-device", group: "Layout", label: "Place RF passive", short: "RF device", icon: "ind", hint: "Generate an inductor, balun, CPW/microstrip line, or MOM capacitor", run: () => inLayout(() => layoutActions.setRfOpen(true)) },
  { id: "lay-rf-probe", group: "Layout", label: "Place RF probe pads", short: "RF probe frame", icon: "padring", hint: "Add GSG or GSGSG on-wafer probe pads on top metal", run: () => inLayout(() => layoutActions.setPadRingOpen(true, "rf")) },
  { id: "lay-rf-em", group: "Layout", label: "RF / EM extraction", short: "RF / EM", icon: "pex", run: () => inLayout(() => (pexTools.setPexTab("rf"), layoutActions.openDrawer("pex"))) },
  { id: "lay-padring-remove", group: "Layout", label: "Remove pad ring & seal ring", short: "Remove ring", icon: "trash", hint: "Strip the pad ring or shuttle harness and restore the core layout", run: () => inLayout(() => layoutActions.removePadRing()) },
  { id: "lay-fill", group: "Layout", label: "Add dummy fill", short: "Fill", icon: "fill", hint: "Insert dummy fill on foundry fill layers to meet density limits", run: () => inLayout(() => layoutActions.addFill(useLayout.getState().dieUm || undefined)) },
  { id: "lay-unfill", group: "Layout", label: "Remove dummy fill", short: "Remove fill", icon: "unfill", hint: "Delete all generated dummy fill shapes from this layout", run: () => inLayout(() => layoutActions.removeFill()) },
  { id: "lay-signoff-finish", group: "Layout", label: "Antenna & density sign-off", short: "Antenna & Density", icon: "antenna", run: () => inLayout(() => void layoutActions.runSignoff("finish")) },
  { id: "lay-lvs", group: "Layout", label: "Run LVS", short: "Run LVS", icon: "compare", hint: "Compare extracted layout connectivity and device sizes against the schematic", run: () => inLayout(() => (layoutActions.runLvsNow(), layoutActions.openDrawer("lvs"))) },
  { id: "lay-pex", group: "Layout", label: "Extract parasitics (PEX)", short: "Extract PEX", icon: "pex", hint: "Extract parasitic wire resistance and capacitance into a post-layout view", run: () => inLayout(() => (pexTools.setPexTab("extract"), void pexTools.extract(), layoutActions.openDrawer("pex"))) },
  { id: "lay-pex-import", group: "Layout", label: "Import PEX SPICE netlist", short: "Import PEX", icon: "netlist", run: () => inLayout(() => (pexTools.setPexTab("extract"), void layoutActions.importPexSpice(), layoutActions.openDrawer("pex"))) },
  { id: "lay-pre", group: "Layout", label: "Capture pre-layout metrics", short: "Pre-layout", icon: "table", run: () => inLayout(() => (pexTools.setPexTab("impact"), layoutActions.captureMetrics("pre"), layoutActions.openDrawer("pex"))) },
  { id: "lay-post", group: "Layout", label: "Capture post-layout metrics", short: "Post-layout", icon: "table", run: () => inLayout(() => (pexTools.setPexTab("impact"), layoutActions.captureMetrics("post"), layoutActions.openDrawer("pex"))) },
  { id: "lay-post-specs", group: "Layout", label: "Run post-layout specs", short: "Post-layout specs", icon: "play", hint: "Re-run saved spec measurements with extracted layout parasitics", run: () => inLayout(() => (pexTools.setPexTab("impact"), layoutActions.openDrawer("pex"), void layoutActions.runSpecsPostLayout(usePexTools.getState().mode))) },
  { id: "lay-pex-signoff", group: "Layout", label: "Sign-off PEX (Magic)", short: "Sign-off PEX", icon: "pex", run: () => inLayout(() => (pexTools.setPexTab("extract"), layoutActions.openDrawer("pex"), void pexTools.runSignoffPex())) },
  { id: "lay-heatmaps", group: "Layout", label: "IR-drop & EM heatmaps", short: "IR / EM", icon: "heatmap", hint: "Compute supply voltage drop and electromigration current-density overlays", run: () => inLayout(() => (pexTools.setPexTab("power"), layoutActions.openDrawer("pex"), void pexTools.computeHeatmaps())) },
  { id: "lay-post-corners", group: "Layout", label: "Pre vs. post-layout corners", short: "Pre vs post corners", icon: "table", run: () => inLayout(() => (pexTools.setPexTab("impact"), layoutActions.openDrawer("pex"), pexTools.setAllCorners(true), void pexTools.runSpecsPostLayoutCorners())) },
  { id: "lay-rank-nets", group: "Layout", label: "Rank parasitic nets", short: "Rank nets", icon: "table", run: () => inLayout(() => (pexTools.setPexTab("impact"), layoutActions.openDrawer("pex"), void layoutActions.rankPexNets())) },
  { id: "lay-gds", group: "Layout", label: "Export GDSII", short: "GDSII", icon: "export", hint: "Write this layout to a foundry-ready .gds mask file", run: () => inLayout(() => void layoutActions.downloadGds()) },
  { id: "lay-script", group: "Layout", label: "Run Tcl script", short: "Run script", icon: "netlist", hint: "Run a Tcl script with Magic's layout commands on this cell", run: () => inLayout(() => runScriptFromFile()) },
  { id: "lay-import-gds", group: "Layout", label: "Import GDSII or OASIS", short: "Import GDS", icon: "folderOpen", keys: "Ctrl+Shift+G", hint: "Import a GDSII or OASIS cell onto PDK layers", match: ctrl("g", true), run: () => inLayout(() => pickGdsFile()) },
  { id: "lay-oasis", group: "Layout", label: "Export OASIS", short: "OASIS", icon: "export", hint: "Write this layout to a compact .oas mask file", run: () => inLayout(() => void layoutActions.downloadOasis()) },
  { id: "lay-split", group: "Layout", label: "Split view (schematic & layout)", short: "Split view", icon: "split", hint: "View schematic and layout side by side with live cross-probing", run: () => (toggleSplitLayout(true), actions.setWorkspace("schematic")) },
  { id: "to-schematic", group: "View", label: "Back to schematic", short: "Schematic", icon: "schematic", hint: "Return to the Schematic & simulation workspace", run: () => actions.setWorkspace("schematic") },

  // Digital workspace (the flow itself lives in DigitalWorkspace; see ui/digital-bridge.ts).
  { id: "dig-run", group: "Digital", label: "Run Instant Preview (estimate only)", short: "Preview", icon: "run", keys: "F5", hint: "Synthesize the RTL onto Latchworks' generic cells, place and route it, and estimate area, timing and power; not foundry silicon", run: () => inDigital(() => useDigitalFlow.getState().run?.()) },
  { id: "dig-gds", group: "Digital", label: "Download the GDSII", short: "GDSII", icon: "export", hint: "Save the layout on the canvas as a .gds file: the hardened macro's foundry GDS, or the Instant Preview's", run: () => inDigital(() => useDigitalFlow.getState().download?.()) },
  { id: "dig-netlist", group: "Digital", label: "Download the gate-level netlist", short: "Gate netlist", icon: "netlist", hint: "Save the synthesized standard-cell Verilog netlist", run: () => inDigital(() => useDigitalFlow.getState().netlist?.()) },
  { id: "dig-librelane", group: "Digital", label: "Export a LibreLane design", short: "LibreLane", icon: "export", hint: "Save the RTL as a LibreLane design folder (config.json, the sources, the SDC and the pin order) to harden it with LibreLane", run: () => inDigital(() => useDigitalFlow.getState().librelane?.()) },
  { id: "dig-foundry", group: "Digital", label: "Foundry mode status", short: "Foundry", icon: "chip", hint: "Whether this PDK can harden the RTL onto its own standard cells, and whether the Yosys add-on is installed", run: () => inDigital(() => useDigitalFlow.getState().showFoundry?.()) },
  { id: "dig-harden", group: "Digital", label: "Harden onto foundry cells", short: "Harden", icon: "chip", hint: "Synthesize, place and route the RTL on the PDK's own standard cells into macros/<top>/ and record it in the project", run: () => inDigital(() => useDigitalFlow.getState().harden?.()) },
  { id: "dig-import-macro", group: "Digital", label: "Import a hardened macro", short: "Import macro", icon: "folderOpen", hint: "Check a macro hardened elsewhere (GDS, LEF, CDL, Liberty) against the PDK and copy it into macros/<cell>/", run: () => inDigital(() => useDigitalFlow.getState().importMacro?.()) },
  { id: "dig-macro", group: "Digital", label: "Inspect a hardened macro", short: "Macro", icon: "folder", hint: "Open a macro's macro.json (macros/<cell>/) and inspect its hash, cells, sign-off and timing, read-only", run: () => inDigital(() => useDigitalFlow.getState().inspectMacro?.()) },

  { id: "tutorial", group: "Help", label: "Guided tour: build and simulate an inverter", short: "Guided tour", icon: "tutorial", hint: "A five-minute walk through the editor", run: () => useApp.setState((s) => ({ tutorial: !s.tutorial })) },
  { id: "shortcuts", group: "Help", label: "Keyboard shortcuts", short: "Shortcuts", icon: "keyboard", hint: "View every keyboard shortcut in Schematic and Layout", keys: "?", match: (e) => e.key === "?", run: () => useApp.setState({ modal: "shortcuts" }) },
  { id: "plugins", group: "Help", label: "Plug-ins: PDKs, tools and add-ons", short: "Plug-ins", icon: "down", hint: "Install, update or remove plug-ins (PDKs, symbols, tools, agent skills, scripts) from marketplaces, and the openEMS, Xyce and Yosys add-ons", run: () => useApp.setState({ modal: "plugins" }) },
  { id: "updates", group: "Help", label: "Updates: channel and checks", short: "Updates", icon: "down", hint: "Check for a new version of Latchworks now, choose the stable or latest channel, or turn the daily check off", run: () => useApp.setState({ modal: "updates" }) },
  { id: "about", group: "Help", label: "About Latchworks and licences", short: "About", icon: "about", hint: "Version, bundled PDKs, and open-source licences", run: () => useApp.setState({ modal: "about" }) },
];

export const command = (id: string): Command => {
  const c = commands.find((x) => x.id === id);
  if (!c) throw new Error(`No command "${id}"`);
  return c;
};

/** Pick a project folder and open it; problems show as a toast. */
export async function openProjectDialog() {
  const dir = await (await backend()).pickFolder("Open a Latchworks project folder");
  if (!dir) return;
  try {
    await actions.openProject(dir);
  } catch (e) {
    actions.toast((e as Error).message);
  }
}

/** Keys that work in the layout workspace too (the rest belong to the schematic editor). */
const LAYOUT_GLOBAL_KEYS = new Set([
  "panel-left",
  "panel-bottom",
  "panel-right",
  "commands",
  "save",
  "shortcuts",
  "new-project",
  "open-project",
  "preferences",
  "simulate",
  "lay-import-gds",
  "escape",
  "workspace-schematic",
  "workspace-layout",
  "workspace-digital",
]);

/** Modals that block canvas shortcuts; floating tool windows allow working on the canvas behind them. */
const BLOCKING_MODALS = new Set(["commands", "new-cell", "templates", "about", "share", "agent", "import-xschem", "import-subckt", "gds-import", "compare"]);

export function installShortcuts(): () => void {
  const onKey = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
    const s = useApp.getState();
    if (!s.project || s.backstage) return;
    // The layout workspace (or the layout pane of the split view, when it has focus) handles its
    // own keys; schematic keys there would edit the hidden schematic (Ctrl+Z undoing a wire).
    const inLayout = s.workspace === "layout" || !!(document.activeElement as HTMLElement | null)?.closest?.('[data-layout="workspace"]');
    for (const cmd of commands) {
      if (!cmd.match?.(e)) continue;
      if (inLayout && !LAYOUT_GLOBAL_KEYS.has(cmd.id)) continue;
      if (inLayout && cmd.id === "escape" && !s.modal) continue;
      // While typing, only Escape and Ctrl-combos that are not text editing keys apply.
      if (typing && !(cmd.id === "escape" || cmd.id === "simulate" || cmd.id === "commands" || cmd.id === "save" || cmd.id.startsWith("workspace-") || cmd.id.startsWith("panel-"))) return;
      if (s.modal && BLOCKING_MODALS.has(s.modal) && cmd.id !== "escape") return;
      e.preventDefault();
      cmd.run();
      return;
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

// Context menus read a command's keys and run it by id (ui/context-menu-logic.ts).
registerMenuCommands((id) => commands.find((c) => c.id === id));
