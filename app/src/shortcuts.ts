// One list of commands drives the keyboard, the shortcut sheet and the command palette.

import type { Pdk, PdkDevice } from "../../core/pdk.ts";
import { DEFAULT_VERILOG, DEVICE_LETTER } from "../../core/model/symbols.ts";
import { backend } from "./bridge.ts";
import { buildNetlist } from "../../core/netlist.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import { exportXschem, xschemAnalyses, xschemSkipped } from "../../core/model/xschem.ts";
import { setupOpen, type SetupTab } from "../../core/model/analyses.ts";
import type { Part } from "../../core/model/types.ts";
import type { IconName } from "./ui/Icon.tsx";
import { actions, derived, pdkOf, useApp, type Tool } from "./store.ts";
import { keepVersionNow } from "./versions.ts";
import { opActions } from "./opstate.ts";
import { runAll as runSpecs, useSpecs } from "./specs-run.ts";
import { layoutActions, useLayout } from "./model/layout-store.ts";
import { layoutXlActions } from "./model/layout-xl-store.ts";
import { pexTools } from "./model/pex-tools.ts";
import { toggleSplitLayout } from "./model/crossprobe.ts";
import { useDigitalFlow } from "./ui/digital-bridge.ts";
import { panelActions, usePanels } from "./ui/panels.ts";
import { pickGdsFile } from "./ui/GdsImport.tsx";
import { reviewProposal, startComment, toggleDock, useDock } from "./ui/ReviewDock.tsx";
import { review, useCollab } from "./collab/session.ts";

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
    const netlist = buildNetlist(toCircuit(d.cell, d.env).circuit, d.env.pdk, { corner: s.project.corner });
    const note = `* Exported by Latchworks. "{models}" stands for the folder holding the ${d.env.pdk.manifest.name} model files.\n`;
    if (await (await backend()).saveFile(`${d.cell.name}.spice`, note + netlist, s.dir ?? undefined)) actions.toast("SPICE netlist exported.");
  } catch (e) {
    actions.toast(`Could not export: ${(e as Error).message}`);
  }
}

export async function exportXschemFiles() {
  const s = useApp.getState();
  const d = derived(s);
  if (!d || !s.dir) return;
  try {
    const files = exportXschem(d.cell, d.env);
    const prefixed = Object.fromEntries(Object.entries(files).map(([k, v]) => [`export/xschem/${k}`, v]));
    await (await backend()).writeProject(s.dir, prefixed);
    const skipped = xschemSkipped(d.cell, d.env);
    const notExported = xschemAnalyses(d.cell, d.env).notExported;
    actions.toast(
      skipped.length
        ? `xschem files written, but ${d.env.pdk.manifest.name}'s xschem library has no symbol for ${skipped.join(", ")}; ${skipped.length === 1 ? "it was" : "they were"} left out.`
        : notExported.length
          ? `xschem files written, without ${notExported.join(" and ")}. The other analyses are in the file.`
          : `xschem files written to export/xschem in the project folder (${Object.keys(files).length} files).`,
    );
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
  else actions.transform("rotate");
};
const mirror = () => {
  const t = useApp.getState().tool;
  if (t.type === "place") actions.setTool({ type: "place", proto: { ...t.proto, flip: !t.proto.flip } });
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
  { id: "ipulse", group: "Place", label: "Pulse current source", short: "I Pulse", icon: "isource", hint: "A square-wave current source", run: () => placeKind("ipulse") },
  { id: "isine", group: "Place", label: "Sine current source", short: "I Sine", icon: "isource", hint: "A sine-wave current source", run: () => placeKind("isine") },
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
  { id: "iprobe", group: "Place", label: "Loop stability probe (iprobe)", short: "Loop Probe", icon: "iprobe", hint: "Insert in a feedback loop for Tian-Middlebrook stability analysis", run: () => placeKind("iprobe") },
  { id: "port", group: "Place", label: "RF port (50 Ω)", short: "RF Port", icon: "port", hint: "Matched port for S-parameter (.sp) and RF noise analysis", run: () => placeKind("port") },
  { id: "opamp", group: "Place", label: "Ideal op-amp", short: "Op-Amp", icon: "opamp", hint: "Single-pole ideal op-amp with configurable DC gain and GBW", run: () => placeKind("opamp") },
  { id: "tline", group: "Place", label: "Transmission line (T)", short: "T-Line", icon: "tline", hint: "Ideal lossless transmission line (Z0 and delay)", run: () => placeKind("tline") },
  { id: "balun", group: "Place", label: "Ideal balun / transformer", short: "Balun", icon: "balun", hint: "Broadband single-ended to differential transformer", run: () => placeKind("balun") },
  { id: "verilog", group: "Place", label: "Verilog digital block (RTL co-sim)", short: "Verilog", icon: "verilog", hint: "Co-simulate Verilog RTL directly alongside analog transistors", run: () => placeKind("verilog") },
  { id: "vdd", group: "Place", label: "Supply (VDD)", short: "Supply", icon: "vdd", hint: "The supply net; its voltage is provided automatically", keys: "D", match: plain("d"), run: () => placeKind("vdd") },
  { id: "gnd", group: "Place", label: "Ground", short: "Ground", icon: "gnd", hint: "The 0 V reference", keys: "G", match: plain("g"), run: () => placeKind("gnd") },
  { id: "wire", group: "Place", label: "Wire", short: "Wire", icon: "wire", hint: "Click pin to pin; click to add corners", keys: "W", match: plain("w"), run: () => actions.setTool({ type: "wire" }) },
  { id: "label", group: "Place", label: "Net label", short: "Label", icon: "label", hint: "Name a net; equal names are connected", keys: "L", match: plain("l"), run: () => placeKind("label") },
  { id: "in", group: "Place", label: "Input pin", short: "Input", icon: "pinIn", hint: "An input of this schematic", keys: "I", match: plain("i"), run: () => placeKind("in") },
  { id: "out", group: "Place", label: "Output pin", short: "Output", icon: "pinOut", hint: "An output of this schematic", keys: "O", match: plain("o"), run: () => placeKind("out") },
  { id: "inout", group: "Place", label: "Bidirectional pin (inout)", short: "Inout", icon: "pinOut", hint: "A bidirectional port of this schematic", run: () => placeKind("inout") },
  { id: "pwrpin", group: "Place", label: "Power pin (explicit supply)", short: "Power Pin", icon: "vdd", hint: "An explicit supply port for multi-domain blocks (AVDD/DVDD)", run: () => placeKind("pwrpin") },
  { id: "gndpin", group: "Place", label: "Ground pin (explicit return)", short: "Ground Pin", icon: "gnd", hint: "An explicit ground port for isolated blocks (AVSS/DVSS)", run: () => placeKind("gndpin") },
  { id: "noconn", group: "Place", label: "No-connect marker (×)", short: "No-Conn", icon: "trash", hint: "Mark an unused pin as intentionally open", run: () => placeKind("noconn") },
  { id: "edit-symbol", group: "Place", label: "Edit block symbol / views", short: "Symbol", icon: "block", hint: "Customize the schematic symbol and behavioral / PEX views for this cell", run: () => useApp.setState({ modal: "symbol" }) },
  { id: "templates", group: "Place", label: "Starter circuit library", short: "Templates", icon: "schematic", hint: "Insert a ready-to-simulate op-amp, VCO, comparator, LDO, bandgap or LNA", run: () => useApp.setState({ modal: "templates" }) },
  { id: "new-cell", group: "Place", label: "New schematic", short: "New Sheet", icon: "sheet", hint: "Add a schematic to this project", run: () => useApp.setState({ modal: "new-cell" }) },

  { id: "select", group: "Edit", label: "Select and move", short: "Select", icon: "select", hint: "Click to select, drag to move, drag on empty space to box-select", run: () => actions.setTool({ type: "select" }) },
  { id: "undo", group: "Edit", label: "Undo", short: "Undo", icon: "undoBig", keys: "Ctrl+Z", match: ctrl("z"), run: actions.undo },
  { id: "redo", group: "Edit", label: "Redo", short: "Redo", icon: "redoBig", keys: "Ctrl+Shift+Z", match: (e) => ctrl("z", true)(e) || ctrl("y")(e), run: actions.redo },
  { id: "rotate", group: "Edit", label: "Rotate", short: "Rotate", icon: "rotate", hint: "Rotate the selection, or the part being placed", keys: "R", match: plain("r"), run: rotate },
  { id: "flip", group: "Edit", label: "Mirror left/right", short: "Mirror", icon: "mirror", keys: "M", match: plain("m"), run: mirror },
  { id: "delete", group: "Edit", label: "Delete", short: "Delete", icon: "trash", keys: "Del", match: (e) => e.key === "Delete" || e.key === "Backspace", run: actions.deleteSelection },
  {
    id: "properties",
    group: "Edit",
    label: "Properties of the selection",
    short: "Properties",
    hint: "Show or hide the properties of what is selected; double-clicking a part opens them too",
    keys: "Q",
    match: plain("q"),
    run: () => {
      const { selection } = useApp.getState();
      if (usePanels.getState().props) panelActions.showProps(false);
      else if (selection.parts.length + selection.wires.length > 0) panelActions.showProps(true);
      else actions.toast("Nothing is selected. Click a part or a wire, then press Q to see its properties.");
    },
  },
  { id: "copy", group: "Edit", label: "Copy", short: "Copy", icon: "copy", keys: "Ctrl+C", match: ctrl("c"), run: actions.copy },
  { id: "paste", group: "Edit", label: "Paste", short: "Paste", icon: "paste", keys: "Ctrl+V", match: ctrl("v"), run: () => actions.paste() },
  { id: "duplicate", group: "Edit", label: "Duplicate", short: "Duplicate", icon: "duplicate", keys: "Ctrl+D", match: ctrl("d"), run: actions.duplicate },
  { id: "all", group: "Edit", label: "Select all", short: "Select All", icon: "selectAll", keys: "Ctrl+A", match: ctrl("a"), run: actions.selectAll },
  { id: "comment-add", group: "Edit", label: "Comment on the selection (part, net or layout shape)", short: "Comment", icon: "plus", hint: "Pin a review comment to the selected part, the net of the selected wire, or the selected layout shapes; everyone in the project sees it", keys: "Ctrl+Alt+M", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "m", run: startComment },
  { id: "comments", group: "Edit", label: "Show review comments", short: "Comments", icon: "people", hint: "Comments pinned to devices, nets and layout places, with replies; saved with the project", keys: "Ctrl+Alt+C", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "c", run: () => toggleDock("comments") },
  { id: "compare", group: "Edit", label: "Compare with an earlier version", short: "Compare", icon: "compare", hint: "See what changed against a kept version, the git history or another file", run: () => useApp.setState({ modal: "compare" }) },
  { id: "keep-version", group: "Edit", label: "Keep this version (to compare with later)", short: "Keep Version", icon: "keepVersion", hint: "Record the schematic as it is now; versions are also kept automatically", run: () => void keepVersionNow() },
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

  { id: "simulate", group: "Simulate", label: "Simulate", short: "Simulate", icon: "run", hint: "Run the analyses and plot the results", keys: "F5", match: (e) => e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key === "Enter"), run: () => void actions.simulate() },
  { id: "stop-simulation", group: "Simulate", label: "Stop the running simulation", short: "Stop", icon: "halt", hint: "Stop the simulator; a transient run keeps what it had calculated", run: () => actions.stopSimulation() },
  { id: "autorun", group: "Simulate", label: "Live: re-run after every change (on/off)", short: "Live", icon: "live", hint: "Simulate again after every change", run: () => useApp.setState((s) => ({ autoRun: !s.autoRun })) },
  { id: "sim-setup", group: "Simulate", label: "Analyses: choose what to simulate", short: "Analyses", icon: "setup", hint: "Choose the analyses to run and set each one up", run: () => useApp.setState({ modal: "sim-setup" }) },
  { id: "sim-dc", group: "Simulate", label: "DC sweep: step a source or the temperature", short: "DC sweep", icon: "simDc", hint: "Step a source or the temperature and plot the result", run: () => openSetup("dc") },
  { id: "sim-ac", group: "Simulate", label: "AC: gain and phase against frequency", short: "AC", icon: "simAc", hint: "Gain and phase against frequency", run: () => openSetup("ac") },
  { id: "sim-noise", group: "Simulate", label: "Noise: noise density against frequency", short: "Noise", icon: "simNoise", hint: "Noise at an output against frequency", run: () => openSetup("noise") },
  { id: "sim-stb", group: "Simulate", label: "Stability: loop gain and phase margin (Tian)", short: "Stability", icon: "simStb", hint: "Open-loop gain and phase margin around an iprobe without breaking DC bias", run: () => openSetup("stb") },
  { id: "sim-sp", group: "Simulate", label: "S-parameters: RF S-matrix, Smith chart and stability K", short: "S-Params", icon: "simSp", hint: "S11, S21, Smith chart, Rollett K and noise figure", run: () => openSetup("sp") },
  { id: "sim-hb", group: "Simulate", label: "Harmonic balance: periodic steady state, spectrum and THD (Xyce)", short: "Harm. bal.", icon: "simAc", hint: "Spectrum, fundamental, THD and conversion gain; needs an engine with harmonic balance", run: () => openSetup("hb") },
  { id: "sim-pz", group: "Simulate", label: "Pole-zero: poles and zeros of a transfer, with Q", short: "Pole-zero", icon: "simStb", hint: "Poles, zeros, their frequency and Q, and whether any pole is unstable (ngspice)", run: () => openSetup("pz") },
  { id: "sim-sweep", group: "Simulate", label: "Parameter sweep: repeat the analyses over a range", short: "Sweep", icon: "simSweep", hint: "Repeat the analyses while stepping a device size, a source or the temperature", run: () => openSetup("sweep") },
  { id: "sim-mc", group: "Simulate", label: "Monte Carlo: repeat with random process variation", short: "Monte Carlo", icon: "simMc", hint: "Repeat the analyses with random process variation", run: () => openSetup("mc") },
  { id: "sim-vars", group: "Simulate", label: "Design variables (.param)", short: "Variables", icon: "setup", hint: "Define project and sheet variables usable in device sizes and expressions", run: () => openSetup("vars") },
  { id: "sim-options", group: "Simulate", label: "Simulator options: tolerances and integration method", short: "Options", icon: "simOptions", hint: "Tolerances, integration method and time step limit", run: () => openSetup("options") },
  { id: "probe", group: "Simulate", label: "Probe: click nets to plot them", short: "Probe", icon: "probe", hint: "Click wires to add them to the plot", keys: "T", match: plain("t"), run: () => actions.setTool({ type: "probe" }) },
  { id: "checks", group: "Simulate", label: "Show design checks", short: "Checks", icon: "checks", hint: "List what is wrong and how to fix it", run: () => useApp.setState({ bottomTab: "checks", bottomOpen: true }) },
  { id: "waves", group: "Simulate", label: "Show waveforms", short: "Waveforms", icon: "waves", run: () => useApp.setState({ bottomTab: "waves", bottomOpen: true }) },
  { id: "op-run", group: "Simulate", label: "Operating point: compute and write the values beside the devices", short: "Op Point", icon: "opPoint", hint: "Region, currents, voltages and gm of every device at DC", keys: "F6", match: (e) => e.key === "F6", run: opActions.compute },
  { id: "op-table", group: "Simulate", label: "Operating point: table of all devices", short: "OP Table", icon: "table", hint: "Sort and export every device's operating point", run: opActions.showTable },
  { id: "specs-run", group: "Simulate", label: "Run specs: every measurement at every corner, temperature and supply", short: "Run Specs", icon: "run", hint: "Runs all the saved measurements across the chosen conditions and checks them against their limits", run: () => void runSpecs() },
  { id: "specs", group: "Simulate", label: "Show specs: saved measurements and pass / fail across corners", short: "Specs", icon: "table", hint: "Saved measurements, their limits, and the results across corners", run: () => useApp.setState({ bottomTab: "specs", bottomOpen: true }) },
  { id: "jobs", group: "Simulate", label: "Job queue: what is running and waiting, with progress, cancel and each run's log", short: "Jobs", icon: "table", hint: "Every simulation and spec run: running, waiting and finished, with Cancel and the simulator log", keys: "Ctrl+Alt+J", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "j", run: () => toggleDock("jobs") },
  { id: "run-history", group: "Simulate", label: "Run history: overlay an earlier run, compare spec tables, pin and name runs", short: "Runs", icon: "waves", hint: "Earlier simulations and spec tables of this schematic: overlay one on the waveforms or see what a change did to the specs", keys: "Ctrl+Shift+H", match: ctrl("h", true), run: () => useApp.setState({ modal: "runs" }) },
  { id: "specs-add", group: "Simulate", label: "Add a measurement to the specs", short: "Add Measurement", icon: "plus", run: () => { useApp.setState({ bottomTab: "specs", bottomOpen: true }); useSpecs.setState({ editing: "new" }); } },
  { id: "gmid", group: "Simulate", label: "gm/ID transistor sizing assistant", short: "gm/ID", icon: "opPoint", hint: "Size MOSFET width from target gm/ID, drain current or transconductance", run: () => useApp.setState({ modal: "gmid" }) },
  { id: "verification", group: "Simulate", label: "Analog verification: optimizer, sensitivity/noise tornado & SOA lint", short: "Optimize / Lint", icon: "checks", hint: "Automated circuit sizing optimizer, sensitivity tornado, per-device noise and SOA/EM analog linter", run: () => useApp.setState({ modal: "verification" }) },
  { id: "tapeout", group: "File", label: "Tapeout bundle, macro .lib/LEF & Touchstone (.s2p)", short: "Tapeout", icon: "export", hint: "Export a shuttle tapeout .zip bundle, generate LEF/Liberty abstracts, or import/export Touchstone .s2p", run: () => useApp.setState({ modal: "tapeout" }) },
  { id: "pdk-tools", group: "File", label: "Migrate PDK / Custom PDK", short: "PDK Tools", icon: "chip", hint: "Migrate this project to another PDK or validate a custom pdk.json", run: () => useApp.setState({ modal: "pdk-tools" }) },
  { id: "workspace-schematic", group: "View", label: "Workspace: Schematic & simulation", short: "Schematic", icon: "schematic", run: () => actions.setWorkspace("schematic") },
  { id: "workspace-layout", group: "View", label: "Workspace: Layout (GDSII · DRC · LVS · PEX)", short: "Layout", icon: "grid", hint: "Schematic-driven PCells, live DRC, visual LVS, PEX & GDSII export", run: () => actions.setWorkspace("layout") },
  { id: "workspace-digital", group: "View", label: "Workspace: Digital flow (RTL → GDS)", short: "Digital Flow", icon: "verilog", hint: "Synthesize Verilog RTL to standard-cell GDSII & run shuttle prechecks", run: () => actions.setWorkspace("digital") },
  { id: "netlist", group: "Simulate", label: "View the SPICE netlist and simulator log", short: "Netlist", icon: "netlist", hint: "See exactly what is sent to the simulator", run: () => useApp.setState({ modal: "netlist" }) },

  { id: "fit", group: "View", label: "Zoom to fit", short: "Fit", icon: "fit", keys: "F", match: plain("f"), run: () => actions.zoomTo() },
  { id: "zoom-in", group: "View", label: "Zoom in", short: "Zoom In", icon: "zoomIn", keys: "+", match: (e) => !e.ctrlKey && !e.metaKey && (e.key === "+" || e.key === "="), run: () => actions.zoomBy(1.25) },
  { id: "zoom-out", group: "View", label: "Zoom out", short: "Zoom Out", icon: "zoomOut", keys: "-", match: (e) => !e.ctrlKey && !e.metaKey && e.key === "-", run: () => actions.zoomBy(0.8) },
  { id: "grid", group: "View", label: "Show / hide the grid", short: "Grid", icon: "grid", run: () => useApp.setState((s) => ({ grid: !s.grid })) },
  { id: "browser", group: "View", label: "Show / hide the browser", short: "Browser", icon: "panelLeft", run: () => useApp.setState((s) => ({ browserOpen: !s.browserOpen })) },
  { id: "bottom", group: "View", label: "Show / hide the results panel", short: "Results", icon: "panelBottom", keys: "B", match: plain("b"), run: () => useApp.setState((s) => ({ bottomOpen: !s.bottomOpen })) },
  { id: "theme", group: "View", label: "Switch light / dark theme", short: "Theme", icon: "theme", run: () => actions.setTheme(useApp.getState().theme === "dark" ? "light" : "dark") },
  { id: "annotate-off", group: "View", label: "Operating point beside devices: off", icon: "opPoint", run: () => opActions.setMode("off") },
  { id: "annotate-region", group: "View", label: "Operating point beside devices: region only", icon: "opPoint", run: () => opActions.setMode("region") },
  { id: "annotate-key", group: "View", label: "Operating point beside devices: key values", icon: "opPoint", run: () => opActions.setMode("key") },
  { id: "annotate-all", group: "View", label: "Operating point beside devices: all values", icon: "opPoint", run: () => opActions.setMode("all") },
  { id: "commands", group: "View", label: "Search commands", keys: "Ctrl+K", match: ctrl("k"), run: () => useApp.setState({ modal: "commands" }) },

  { id: "save", group: "File", label: "Save (changes are saved automatically)", keys: "Ctrl+S", match: ctrl("s"), run: () => actions.toast("Saved. Latchworks saves every change automatically.") },
  { id: "export-spice", group: "File", label: "Export SPICE netlist", short: "SPICE", icon: "export", hint: "Save the netlist of this schematic", run: () => void exportSpice() },
  { id: "export-xschem", group: "File", label: "Export for xschem (.sch / .sym)", short: "Export xschem", icon: "schematic", hint: "Write .sch and .sym files into the project folder", run: () => void exportXschemFiles() },
  { id: "import-xschem", group: "File", label: "Import xschem schematics (.sch / .sym)", short: "Import xschem", icon: "schematic", hint: "Bring existing xschem schematics into this project", run: () => useApp.setState({ modal: "import-xschem" }) },
  { id: "import-subckt", group: "File", label: "Import SPICE .subckt library", short: "Import .subckt", icon: "block", hint: "Import standard cells, third-party models or PEX subcircuits", run: () => useApp.setState({ modal: "import-subckt" }) },
  { id: "export-png", group: "File", label: "Export waveforms as PNG image", short: "Plot PNG", icon: "image", run: () => exportWaves("png") },
  { id: "export-csv", group: "File", label: "Export waveforms as CSV data", short: "Plot CSV", icon: "table", run: () => exportWaves("csv") },
  { id: "review-mode", group: "File", label: "Review AI edits before they apply (on/off)", short: "Review AI", icon: "eye", hint: "On: an AI agent's edits wait as a proposal you accept or reject. Off: they apply at once and Ctrl+Z undoes them", keys: "Ctrl+Alt+R", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "r", run: () => review.set(!useCollab.getState().review) },
  { id: "proposals", group: "File", label: "AI proposals waiting for review", short: "Proposals", icon: "compare", hint: "What AI agents propose to change, to accept, reject or open in Compare", keys: "Ctrl+Alt+P", match: (e) => (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "p", run: () => (useCollab.getState().proposal && useDock.getState().tab === "proposals" ? reviewProposal() : toggleDock("proposals")) },
  { id: "agent", group: "File", label: "Connect AI Agent (MCP)", short: "AI Agent", icon: "people", hint: "Let an AI agent work on this design through MCP, live in your session or on the project folder, or copy a context brief for it", run: () => useApp.setState({ modal: "agent" }) },
  { id: "share", group: "File", label: "Share: edit together live", short: "Share", icon: "share", hint: "Invite others to edit this project with you, live", run: () => useApp.setState({ modal: "share" }) },
  { id: "home", group: "File", label: "Home: start page", short: "Home", icon: "home", hint: "Recent projects, new project, starter circuits", run: () => actions.showBackstage("start") },
  { id: "new-project", group: "File", label: "New project", keys: "Ctrl+N", match: ctrl("n"), run: () => actions.showBackstage("new") },
  { id: "open-project", group: "File", label: "Open project", keys: "Ctrl+O", match: ctrl("o"), run: () => void openProjectDialog() },
  { id: "preferences", group: "File", label: "Preferences", keys: "Ctrl+,", match: (e) => (e.ctrlKey || e.metaKey) && e.key === ",", run: () => actions.showBackstage("prefs") },
  { id: "close", group: "File", label: "Close project", run: actions.closeProject },

  // Layout workspace. Keys are listed for reference; the layout canvas handles them itself.
  { id: "lay-generate", group: "Layout", label: "Generate layout from the schematic", short: "Generate", icon: "generate", hint: "Place every device with dummies, matching and guard rings as set in the options, and route it", run: () => inLayout(() => layoutActions.generateFromSchematic()) },
  { id: "lay-eco", group: "Layout", label: "Update the layout from the schematic (ECO)", short: "Update", icon: "restore", hint: "Add, remove, resize and rewire devices and blocks in place; placement and hand edits stay", run: () => inLayout(() => layoutXlActions.updateFromSource()) },
  { id: "lay-inspector", group: "Layout", label: "Show the layout inspector", short: "Inspector", icon: "table", keys: "Q", hint: "Properties of the selected shape, device or placed cell, per-device overrides, constraints", run: () => inLayout(() => layoutXlActions.toggleInspector()) },
  { id: "lay-select", group: "Layout", label: "Select tool (layout)", short: "Select", icon: "select", keys: "V", run: () => inLayout(() => layoutActions.setTool("select")) },
  { id: "lay-move", group: "Layout", label: "Move instances", short: "Move", icon: "move", keys: "M", hint: "Drag instances on the grid with a live ratsnest", run: () => inLayout(() => layoutActions.setTool("move")) },
  { id: "lay-route", group: "Layout", label: "Route metal", short: "Route", icon: "wire", keys: "R", hint: "Click to route Manhattan metal; vias are added when you change layer", run: () => inLayout(() => layoutActions.setTool("route")) },
  { id: "lay-ruler", group: "Layout", label: "Measure with a ruler", short: "Ruler", icon: "ruler", keys: "K", hint: "Measure Δx, Δy and distance in µm", run: () => inLayout(() => layoutActions.setTool("ruler")) },
  { id: "lay-m1", group: "Layout", label: "Route on metal 1", short: "Metal 1", icon: "layers", keys: "1", run: () => inLayout(() => layoutActions.setActiveLayer("MET1")) },
  { id: "lay-m2", group: "Layout", label: "Route on metal 2", short: "Metal 2", icon: "layers", keys: "2", run: () => inLayout(() => layoutActions.setActiveLayer("MET2")) },
  { id: "lay-m3", group: "Layout", label: "Route on metal 3", short: "Metal 3", icon: "layers", keys: "3", run: () => inLayout(() => layoutActions.setActiveLayer("MET3")) },
  { id: "lay-m4", group: "Layout", label: "Route on the 4th metal of the stack", short: "Metal 4", icon: "layers", keys: "4", hint: "The 4th routing metal this PDK has", run: () => inLayout(() => layoutActions.setStackMetal(3)) },
  { id: "lay-m5", group: "Layout", label: "Route on the 5th metal of the stack", short: "Metal 5", icon: "layers", keys: "5", hint: "The 5th routing metal this PDK has", run: () => inLayout(() => layoutActions.setStackMetal(4)) },
  { id: "lay-m6", group: "Layout", label: "Route on the 6th metal of the stack (top metal 1 where the PDK has one)", short: "Metal 6", icon: "layers", keys: "6", hint: "The 6th routing metal this PDK has", run: () => inLayout(() => layoutActions.setStackMetal(5)) },
  { id: "lay-m7", group: "Layout", label: "Route on the 7th metal of the stack (top metal 2 where the PDK has one)", short: "Metal 7", icon: "layers", keys: "7", hint: "The 7th routing metal this PDK has", run: () => inLayout(() => layoutActions.setStackMetal(6)) },
  { id: "lay-route-mode", group: "Layout", label: "Cycle the routing mode (manual, assisted, diff pair, symmetric, bus, shield)", short: "Route Mode", icon: "wire", hint: "Assisted routes round the other nets with A*; diff pair, bus and symmetric draw several nets at once; shield adds shield wires", run: () => inLayout(() => layoutActions.cycleRouteMode()) },
  { id: "lay-copy", group: "Layout", label: "Copy the selected shapes", short: "Copy", icon: "copy", keys: "Ctrl+C", run: () => inLayout(() => layoutActions.copySelection()) },
  { id: "lay-paste", group: "Layout", label: "Paste the copied shapes", short: "Paste", icon: "paste", keys: "Ctrl+V", run: () => inLayout(() => layoutActions.paste()) },
  { id: "lay-duplicate", group: "Layout", label: "Duplicate the selected shapes", short: "Duplicate", icon: "duplicate", keys: "Ctrl+D", run: () => inLayout(() => layoutActions.duplicateSelection()) },
  { id: "lay-merge", group: "Layout", label: "Merge the selected shapes of one net and layer", short: "Merge", icon: "rect", keys: "Shift+M", hint: "Overlapping and touching rectangles become the fewest rectangles that cover them", run: () => inLayout(() => layoutActions.mergeSelection()) },
  { id: "lay-chop", group: "Layout", label: "Chop a box out of the selected shapes", short: "Chop", icon: "stretch", keys: "Shift+C", run: () => inLayout(() => layoutActions.setTool("chop")) },
  { id: "lay-pin", group: "Layout", label: "Add a pin (drag its box on the metal)", short: "Pin", icon: "pinIn", keys: "Shift+L", hint: "Named from the Pin / Label field, else the net under it; a click selects a pin to edit it in the Inspector", run: () => inLayout(() => layoutActions.setTool("pin")) },
  { id: "lay-label", group: "Layout", label: "Add a net label on the metal", short: "Label", icon: "label", keys: "L", run: () => inLayout(() => layoutActions.setTool("label")) },
  { id: "lay-marknet", group: "Layout", label: "Mark a net through vias and placed cells", short: "Mark Net", icon: "probe", keys: "N", hint: "Each net in its own colour; Shift+click marks another; opens and shorts are shown", run: () => inLayout(() => layoutActions.setTool("marknet")) },
  { id: "lay-clear-marks", group: "Layout", label: "Clear the marked nets", short: "Clear Marks", icon: "trash", keys: "Shift+N", run: () => inLayout(() => layoutActions.clearMarkedNets()) },
  { id: "lay-place-cell", group: "Layout", label: "Place another cell's layout here (sub-cell)", short: "Place Cell", icon: "block", keys: "I", hint: "Put a cell of this project in this layout as a placed cell; DRC, LVS and PEX see through it", run: () => inLayout(() => layoutActions.setPlaceOpen(true)) },
  { id: "lay-descend", group: "Layout", label: "Descend into the selected placed cell", short: "Descend", icon: "down", keys: "X", hint: "Open the placed cell's layout to edit it; Return brings the edits back to every placement", run: () => inLayout(() => layoutActions.descend()) },
  { id: "lay-return", group: "Layout", label: "Return to the cell above (layout hierarchy)", short: "Return", icon: "up", keys: "Shift+X", run: () => inLayout(() => layoutActions.returnUp()) },
  { id: "lay-update-placed", group: "Layout", label: "Update placed cells to their current layouts", short: "Update Placed", icon: "restore", hint: "Put each placed cell's own layout, as edited on its own, into this layout", run: () => inLayout(() => layoutActions.updatePlaced()) },
  { id: "lay-rotate", group: "Layout", label: "Rotate the selected instance 90°", short: "Rotate", icon: "rotate", keys: "T", run: () => inLayout(() => layoutActions.rotateInstance()) },
  { id: "lay-flip", group: "Layout", label: "Flip the selected instance", short: "Flip", icon: "mirror", keys: "F", run: () => inLayout(() => layoutActions.flipInstance(undefined, "x")) },
  { id: "lay-rect", group: "Layout", label: "Draw a rectangle on the active layer", short: "Rectangle", icon: "rect", keys: "B", hint: "Drag a box; on a cut layer it is filled with exact-size cuts at the minimum spacing", run: () => inLayout(() => layoutActions.setTool("rect")) },
  { id: "lay-polygon", group: "Layout", label: "Draw a rectilinear polygon on the active layer", short: "Polygon", icon: "polygon", keys: "Shift+P", hint: "Click the corners, Enter or double-click closes it. Stored as the rectangles that cover it", run: () => inLayout(() => layoutActions.setTool("polygon")) },
  { id: "lay-path", group: "Layout", label: "Draw a path on the active layer", short: "Path", icon: "path", keys: "P", hint: "Click the points, Enter or double-click ends it. One rectangle per segment, at the width set in Via & Path options", run: () => inLayout(() => layoutActions.setTool("path")) },
  { id: "lay-via", group: "Layout", label: "Place a via stack between two layers", short: "Via", icon: "via", keys: "O", hint: "Click to place exact-size cuts with the PDK's enclosures between the layers set in Via & Path options", run: () => inLayout(() => layoutActions.setTool("via")) },
  { id: "lay-stretch", group: "Layout", label: "Stretch an edge of the selected shapes", short: "Stretch", icon: "stretch", keys: "S", hint: "Drag an edge; every selected shape moves the same edge. Cuts keep their exact size", run: () => inLayout(() => layoutActions.setTool("stretch")) },
  { id: "lay-align-left", group: "Layout", label: "Align the selection on the left", short: "Left", icon: "alignLeft", run: () => inLayout(() => layoutActions.align("left")) },
  { id: "lay-align-hcenter", group: "Layout", label: "Align the selection on a vertical centre line", short: "Centre", icon: "alignHCenter", run: () => inLayout(() => layoutActions.align("hcenter")) },
  { id: "lay-align-right", group: "Layout", label: "Align the selection on the right", short: "Right", icon: "alignRight", run: () => inLayout(() => layoutActions.align("right")) },
  { id: "lay-align-top", group: "Layout", label: "Align the selection at the top", short: "Top", icon: "alignTop", run: () => inLayout(() => layoutActions.align("top")) },
  { id: "lay-align-vcenter", group: "Layout", label: "Align the selection on a horizontal centre line", short: "Middle", icon: "alignVCenter", run: () => inLayout(() => layoutActions.align("vcenter")) },
  { id: "lay-align-bottom", group: "Layout", label: "Align the selection at the bottom", short: "Bottom", icon: "alignBottom", run: () => inLayout(() => layoutActions.align("bottom")) },
  { id: "lay-distribute-x", group: "Layout", label: "Distribute the selection with equal horizontal gaps", short: "Space H", icon: "distributeX", run: () => inLayout(() => layoutActions.distribute("x")) },
  { id: "lay-distribute-y", group: "Layout", label: "Distribute the selection with equal vertical gaps", short: "Space V", icon: "distributeY", run: () => inLayout(() => layoutActions.distribute("y")) },
  { id: "lay-array", group: "Layout", label: "Array the selected shapes (rows x columns)", short: "Array", icon: "array", hint: "Copy the selected wires, vias and rectangles into rows and columns at a pitch", run: () => inLayout(() => layoutActions.openArray()) },
  { id: "lay-delete", group: "Layout", label: "Delete the selected shapes", short: "Delete", icon: "trash", keys: "Del", run: () => inLayout(() => layoutActions.deleteSelected()) },
  { id: "lay-undo", group: "Layout", label: "Undo (layout)", short: "Undo", icon: "undoBig", run: () => inLayout(() => layoutActions.undo()) },
  { id: "lay-redo", group: "Layout", label: "Redo (layout)", short: "Redo", icon: "redoBig", run: () => inLayout(() => layoutActions.redo()) },
  { id: "lay-fit", group: "Layout", label: "Zoom the layout to fit", short: "Fit", icon: "fit", run: () => inLayout(() => layoutActions.zoomTo()) },
  { id: "lay-ratsnest", group: "Layout", label: "Show unrouted connections (ratsnest)", short: "Ratsnest", icon: "ratsnest", run: () => inLayout(() => layoutActions.setShowRatsnest(!useLayout.getState().showRatsnest)) },
  { id: "lay-clear-rulers", group: "Layout", label: "Clear measurement rulers", short: "Clear Rulers", icon: "trash", run: () => inLayout(() => layoutActions.clearRulers()) },
  { id: "lay-drc", group: "Layout", label: "Run design rule check (DRC)", short: "Run DRC", icon: "drc", run: () => inLayout(() => (layoutActions.runDrcNow(), layoutActions.openDrawer("drc"))) },
  { id: "lay-signoff", group: "Layout", label: "Run the sign-off checks (DRC, LVS, antenna) with the PDK's own decks (Magic, KLayout, Netgen); density runs from the Density panel on the filled die", short: "Sign-off", icon: "drc", run: () => inLayout(() => void layoutActions.runSignoff("all")) },
  { id: "lay-signoff-drc", group: "Layout", label: "Sign-off DRC: the foundry rule decks in Magic and KLayout", short: "Foundry DRC", icon: "drc", run: () => inLayout(() => void layoutActions.runSignoff("drc")) },
  { id: "lay-signoff-lvs", group: "Layout", label: "Sign-off LVS: the PDK's LVS deck (Magic and Netgen, or KLayout)", short: "Foundry LVS", icon: "compare", run: () => inLayout(() => void layoutActions.runSignoff("lvs")) },
  { id: "lay-density", group: "Layout", label: "Layer density against the PDK's limits, dummy fill, antenna and density decks", short: "Density", icon: "density", run: () => inLayout(() => layoutActions.openDrawer("finish")) },
  { id: "lay-padring", group: "Layout", label: "Pad ring and seal ring around this cell (chip finishing)", short: "Pad Ring", icon: "chip", hint: "Put the foundry's I/O pads, corners, fillers and the seal ring around the core, wire the core's pins to the pads; Remove takes them away", run: () => inLayout(() => layoutActions.setPadRingOpen(true)) },
  { id: "lay-padring-remove", group: "Layout", label: "Remove the pad ring and seal ring (the core is the layout again)", short: "Remove Ring", icon: "trash", run: () => inLayout(() => layoutActions.removePadRing()) },
  { id: "lay-fill", group: "Layout", label: "Add dummy fill until every layer meets its density limits", short: "Fill", icon: "fill", hint: "Squares on the foundry's fill layers, kept clear of the drawn shapes; LVS and extraction ignore them. Undo removes them", run: () => inLayout(() => layoutActions.addFill(useLayout.getState().dieUm || undefined)) },
  { id: "lay-unfill", group: "Layout", label: "Remove the dummy fill", short: "Remove Fill", icon: "unfill", run: () => inLayout(() => layoutActions.removeFill()) },
  { id: "lay-signoff-finish", group: "Layout", label: "Antenna and density with the PDK's own decks (KLayout or Magic)", short: "Antenna & Density", icon: "antenna", run: () => inLayout(() => void layoutActions.runSignoff("finish")) },
  { id: "lay-lvs", group: "Layout", label: "Run layout versus schematic (LVS)", short: "Run LVS", icon: "compare", run: () => inLayout(() => (layoutActions.runLvsNow(), layoutActions.openDrawer("lvs"))) },
  { id: "lay-pex", group: "Layout", label: "Extract parasitics to an \u201cextracted\u201d view", short: "Extract PEX", icon: "pex", run: () => inLayout(() => (layoutActions.extractPexToCellView(), layoutActions.openDrawer("pex"))) },
  { id: "lay-pex-import", group: "Layout", label: "Import a PEX SPICE netlist", short: "Import PEX", icon: "netlist", run: () => inLayout(() => (void layoutActions.importPexSpice(), layoutActions.openDrawer("pex"))) },
  { id: "lay-pre", group: "Layout", label: "Capture pre-layout measurements", short: "Pre-layout", icon: "table", run: () => inLayout(() => (layoutActions.captureMetrics("pre"), layoutActions.openDrawer("pex"))) },
  { id: "lay-post", group: "Layout", label: "Capture post-layout measurements", short: "Post-layout", icon: "table", run: () => inLayout(() => (layoutActions.captureMetrics("post"), layoutActions.openDrawer("pex"))) },
  { id: "lay-post-specs", group: "Layout", label: "Run the specs with the layout's parasitics (back-annotated)", short: "Specs with parasitics", icon: "play", run: () => inLayout(() => (layoutActions.openDrawer("pex"), void layoutActions.runSpecsPostLayout())) },
  { id: "lay-pex-signoff", group: "Layout", label: "Extract parasitics with the PDK's own Magic deck (sign-off PEX)", short: "Sign-off PEX", icon: "pex", run: () => inLayout(() => (layoutActions.openDrawer("pex"), void pexTools.runSignoffPex())) },
  { id: "lay-heatmaps", group: "Layout", label: "Compute the IR-drop and electromigration heatmaps from the operating point", short: "IR / EM heatmaps", icon: "pex", run: () => inLayout(() => (layoutActions.openDrawer("pex"), void pexTools.computeHeatmaps())) },
  { id: "lay-post-corners", group: "Layout", label: "Run the specs pre- and post-layout on every corner and compare", short: "Pre vs post corners", icon: "table", run: () => inLayout(() => (layoutActions.openDrawer("pex"), pexTools.setAllCorners(true), void pexTools.runSpecsPostLayoutCorners())) },
  { id: "lay-rank-nets", group: "Layout", label: "Rank nets by how much their parasitics move the specs", short: "Rank nets", icon: "table", run: () => inLayout(() => (layoutActions.openDrawer("pex"), void layoutActions.rankPexNets())) },
  { id: "lay-panel", group: "Layout", label: "Show or hide the checks panel", short: "Checks Panel", icon: "panelBottom", run: () => inLayout(() => layoutActions.toggleDrawer()) },
  { id: "lay-gds", group: "Layout", label: "Export the layout as GDSII", short: "GDSII", icon: "export", run: () => inLayout(() => void layoutActions.downloadGds()) },
  { id: "lay-import-gds", group: "Layout", label: "Import a GDSII or OASIS file as this cell's layout", short: "Import GDS", icon: "folderOpen", keys: "Ctrl+Shift+G", hint: "Read a cell's shapes on the PDK's layers into the editor, with the layers it cannot map and the DRC result", match: ctrl("g", true), run: () => inLayout(() => pickGdsFile()) },
  { id: "lay-oasis", group: "Layout", label: "Export the layout as OASIS", short: "OASIS", icon: "export", run: () => inLayout(() => void layoutActions.downloadOasis()) },
  { id: "lay-split", group: "Layout", label: "Split view: schematic and layout side by side", short: "Split View", icon: "split", run: () => (toggleSplitLayout(true), actions.setWorkspace("schematic")) },
  { id: "to-schematic", group: "View", label: "Back to the schematic", short: "Schematic", icon: "schematic", run: () => actions.setWorkspace("schematic") },

  // Digital workspace (the flow itself lives in DigitalWorkspace; see ui/digital-bridge.ts).
  { id: "dig-run", group: "Digital", label: "Run the RTL to GDS flow", short: "Run Flow", icon: "run", hint: "Synthesize the RTL onto standard cells, place them in rows, route them and write GDSII", run: () => inDigital(() => useDigitalFlow.getState().run?.()) },
  { id: "dig-gds", group: "Digital", label: "Download the flow's GDSII", short: "GDSII", icon: "export", run: () => inDigital(() => useDigitalFlow.getState().download?.()) },
  { id: "dig-netlist", group: "Digital", label: "Download the gate-level netlist", short: "Gate Netlist", icon: "netlist", run: () => inDigital(() => useDigitalFlow.getState().netlist?.()) },

  { id: "tutorial", group: "Help", label: "Guided tour: build and simulate an inverter", short: "Guided Tour", icon: "tutorial", hint: "A five-minute walk through the editor", run: () => useApp.setState((s) => ({ tutorial: !s.tutorial })) },
  { id: "shortcuts", group: "Help", label: "Keyboard shortcuts", short: "Shortcuts", icon: "keyboard", keys: "?", match: (e) => e.key === "?", run: () => useApp.setState({ modal: "shortcuts" }) },
  { id: "about", group: "Help", label: "About Latchworks and licences", short: "About", icon: "about", run: () => useApp.setState({ modal: "about" }) },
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
const LAYOUT_GLOBAL_KEYS = new Set(["commands", "save", "shortcuts", "new-project", "open-project", "preferences", "simulate", "lay-import-gds", "escape"]);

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
      if (typing && !(cmd.id === "escape" || cmd.id === "simulate" || cmd.id === "commands" || cmd.id === "save")) return;
      if (s.modal && cmd.id !== "escape") return;
      e.preventDefault();
      cmd.run();
      return;
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}
