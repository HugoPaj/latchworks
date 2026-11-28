// One list of commands drives the keyboard, the shortcut sheet and the command palette.

import type { Pdk } from "../../core/pdk.ts";
import { backend } from "./bridge.ts";
import { buildNetlist } from "../../core/netlist.ts";
import { toCircuit } from "./model/circuit.ts";
import { exportXschem } from "./model/xschem.ts";
import type { Part } from "./model/types.ts";
import { actions, derived, pdkOf, useApp, type Tool } from "./store.ts";

export interface Command {
  id: string;
  group: "Place" | "Edit" | "View" | "Simulate" | "File";
  label: string;
  /** Shown to the user, e.g. "Ctrl+Z". */
  keys?: string;
  /** Matches a KeyboardEvent. */
  match?: (e: KeyboardEvent) => boolean;
  run: () => void;
}

type Proto = Extract<Tool, { type: "place" }>["proto"];

export function protoFor(kind: "nmos" | "pmos" | "dc" | "pulse" | "gnd" | "vdd" | "in" | "out" | "label", pdk: Pdk): Proto {
  const base = { rot: 0 as const, flip: false };
  switch (kind) {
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
    actions.toast(`xschem files written to export/xschem in the project folder (${Object.keys(files).length} files).`);
  } catch (e) {
    actions.toast(`Could not export: ${(e as Error).message}`);
  }
}

export const commands: Command[] = [
  { id: "nmos", group: "Place", label: "NMOS transistor", keys: "N", match: plain("n"), run: () => placeKind("nmos") },
  { id: "pmos", group: "Place", label: "PMOS transistor", keys: "P", match: plain("p"), run: () => placeKind("pmos") },
  { id: "wire", group: "Place", label: "Wire", keys: "W", match: plain("w"), run: () => actions.setTool({ type: "wire" }) },
  { id: "gnd", group: "Place", label: "Ground", keys: "G", match: plain("g"), run: () => placeKind("gnd") },
  { id: "vdd", group: "Place", label: "Supply (VDD)", keys: "D", match: plain("d"), run: () => placeKind("vdd") },
  { id: "pulse", group: "Place", label: "Pulse source", keys: "U", match: plain("u"), run: () => placeKind("pulse") },
  { id: "dc", group: "Place", label: "DC voltage source", keys: "V", match: plain("v"), run: () => placeKind("dc") },
  { id: "in", group: "Place", label: "Input pin", keys: "I", match: plain("i"), run: () => placeKind("in") },
  { id: "out", group: "Place", label: "Output pin", keys: "O", match: plain("o"), run: () => placeKind("out") },
  { id: "label", group: "Place", label: "Net label", keys: "L", match: plain("l"), run: () => placeKind("label") },

  { id: "undo", group: "Edit", label: "Undo", keys: "Ctrl+Z", match: ctrl("z"), run: actions.undo },
  { id: "redo", group: "Edit", label: "Redo", keys: "Ctrl+Shift+Z", match: (e) => ctrl("z", true)(e) || ctrl("y")(e), run: actions.redo },
  {
    id: "rotate",
    group: "Edit",
    label: "Rotate",
    keys: "R",
    match: plain("r"),
    run: () => {
      const t = useApp.getState().tool;
      if (t.type === "place") actions.setTool({ type: "place", proto: { ...t.proto, rot: ((t.proto.rot + 1) % 4) as Part["rot"] } });
      else actions.transform("rotate");
    },
  },
  {
    id: "flip",
    group: "Edit",
    label: "Mirror left/right",
    keys: "M",
    match: plain("m"),
    run: () => {
      const t = useApp.getState().tool;
      if (t.type === "place") actions.setTool({ type: "place", proto: { ...t.proto, flip: !t.proto.flip } });
      else actions.transform("flip");
    },
  },
  { id: "delete", group: "Edit", label: "Delete", keys: "Del", match: (e) => e.key === "Delete" || e.key === "Backspace", run: actions.deleteSelection },
  { id: "copy", group: "Edit", label: "Copy", keys: "Ctrl+C", match: ctrl("c"), run: actions.copy },
  { id: "paste", group: "Edit", label: "Paste", keys: "Ctrl+V", match: ctrl("v"), run: () => actions.paste() },
  { id: "duplicate", group: "Edit", label: "Duplicate", keys: "Ctrl+D", match: ctrl("d"), run: actions.duplicate },
  { id: "all", group: "Edit", label: "Select all", keys: "Ctrl+A", match: ctrl("a"), run: actions.selectAll },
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
      else actions.select([], []);
    },
  },

  { id: "simulate", group: "Simulate", label: "Simulate", keys: "F5", match: (e) => e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key === "Enter"), run: () => void actions.simulate() },
  { id: "probe", group: "Simulate", label: "Probe: click nets to plot them", keys: "T", match: plain("t"), run: () => actions.setTool({ type: "probe" }) },
  { id: "autorun", group: "Simulate", label: "Re-run after every change (on/off)", run: () => useApp.setState((s) => ({ autoRun: !s.autoRun })) },

  { id: "fit", group: "View", label: "Zoom to fit", keys: "F", match: plain("f"), run: () => actions.zoomTo() },
  { id: "theme", group: "View", label: "Switch light / dark theme", run: () => actions.setTheme(useApp.getState().theme === "dark" ? "light" : "dark") },
  { id: "bottom", group: "View", label: "Show / hide the bottom panel", keys: "B", match: plain("b"), run: () => useApp.setState((s) => ({ bottomOpen: !s.bottomOpen })) },
  { id: "shortcuts", group: "View", label: "Keyboard shortcuts", keys: "?", match: (e) => e.key === "?", run: () => useApp.setState({ modal: "shortcuts" }) },
  { id: "commands", group: "View", label: "Find a command", keys: "Ctrl+K", match: ctrl("k"), run: () => useApp.setState({ modal: "commands" }) },

  { id: "save", group: "File", label: "Save (changes are saved automatically)", keys: "Ctrl+S", match: ctrl("s"), run: () => actions.toast("Saved. Latchworks saves every change automatically.") },
  { id: "new-cell", group: "File", label: "New schematic", run: () => useApp.setState({ modal: "new-cell" }) },
  { id: "export-spice", group: "File", label: "Export SPICE netlist", run: () => void exportSpice() },
  { id: "export-xschem", group: "File", label: "Export for xschem (.sch / .sym)", run: () => void exportXschemFiles() },
  { id: "close", group: "File", label: "Close project", run: actions.closeProject },
  { id: "about", group: "File", label: "About Latchworks and licences", run: () => useApp.setState({ modal: "about" }) },
];

export function installShortcuts(): () => void {
  const onKey = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
    const s = useApp.getState();
    if (!s.project) return;
    for (const cmd of commands) {
      if (!cmd.match?.(e)) continue;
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
