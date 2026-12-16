// Lets the ribbon drive the Digital workspace, and keeps the last flow run while the workspace is
// closed: switching Digital -> Schematic -> Digital shows the same layout, precheck and log. The
// RTL files, shuttle and clock are saved in the project (`Project.digital`, the files in rtl/).
// Which panels are open (Files left, Results dock bottom, Layout right) is kept here too, so the
// panel toggles (ui/PanelToggles.tsx) and the workspace share it.

import { create } from "zustand";
import type { DigitalFlowResult, PrecheckResult } from "../../../core/digital-flow.ts";
import type { LocalMacroInfo, MacroManifest } from "../../../core/digital-macro.ts";
import type { LayoutCell } from "../../../core/layout.ts";

export interface DigitalTemplateChoice {
  id: string;
  name: string;
  die: string;
  offered: boolean;
  notes: string;
}

export const useDigitalFlow = create<{
  busy: boolean;
  hasResult: boolean;
  /** A GDS to download: the foundry macro's or the Instant Preview's, whichever the canvas shows. */
  hasGds: boolean;
  /** The PDK declares `layout.stdCells`, so Harden is the primary action and Preview the quick estimate. */
  canHarden: boolean;
  templateId: string;
  templateName: string;
  templateShortName: string;
  dieText: string;
  clockMHz: number;
  templates: DigitalTemplateChoice[];
  /** Files and macros (Ctrl+B). */
  leftOpen: boolean;
  /** The silicon layout (Ctrl+Shift+B). */
  rightOpen: boolean;
  /** The results dock: Summary, Precheck, Foundry, Macro (Ctrl+J). */
  bottomOpen: boolean;
  run: (() => void) | null;
  /** Stops the run in flight. */
  cancel: (() => void) | null;
  download: (() => void) | null;
  netlist: (() => void) | null;
  /** Saves the RTL as a LibreLane design folder (`<top>-librelane.zip`). */
  librelane: (() => void) | null;
  pickTemplate: ((id: string) => void) | null;
  setClockMHz: ((mhz: number) => void) | null;
  setLeftOpen: ((open: boolean) => void) | null;
  setRightOpen: ((open: boolean) => void) | null;
  setBottomOpen: ((open: boolean) => void) | null;
  /** Opens the results dock on its Foundry tab. */
  showFoundry: (() => void) | null;
  /** Picks a macro.json and opens it in the Macro tab. */
  inspectMacro: (() => void) | null;
  /** Hardens the RTL onto the package's standard cells into macros/<top>/. */
  harden: (() => void) | null;
  /** Stops the harden in flight. */
  cancelHarden: (() => void) | null;
  /** Imports a macro hardened elsewhere from a folder into macros/<cell>/. */
  importMacro: (() => void) | null;
}>((set) => ({
  busy: false,
  hasResult: false,
  hasGds: false,
  canHarden: false,
  templateId: "",
  templateName: "Shuttle",
  templateShortName: "Shuttle",
  dieText: "",
  clockMHz: 50,
  templates: [],
  leftOpen: true,
  rightOpen: true,
  bottomOpen: true,
  run: null,
  cancel: null,
  download: null,
  netlist: null,
  librelane: null,
  pickTemplate: null,
  setClockMHz: null,
  setLeftOpen: (leftOpen) => set({ leftOpen }),
  setRightOpen: (rightOpen) => set({ rightOpen }),
  setBottomOpen: (bottomOpen) => set({ bottomOpen }),
  showFoundry: null,
  inspectMacro: null,
  harden: null,
  cancelHarden: null,
  importMacro: null,
}));

export type DigitalCanvasView = "foundry" | "preview";

export type DigitalDockTab = "summary" | "precheck" | "foundry" | "macro";

/** The last run of the digital flow and how its results are shown; not saved. */
export interface DigitalRunState {
  result: DigitalFlowResult | null;
  precheck: PrecheckResult | null;
  error: string | null;
  /** The results dock's open tab. */
  dockTab: DigitalDockTab;
  /** A hardened or imported macro's manifest opened in the read-only Macro tab. */
  macro: MacroManifest | null;
  /** The project folder's macros/<cell>/ as last listed (null until listed, or with no folder). */
  localMacros: LocalMacroInfo[] | null;
  /** Bumped to list the folder again. */
  macrosRev: number;
  /** Hardening, importing or signing a macro off in flight. */
  macroBusy: "harden" | "import" | "signoff" | null;
  /** The macro being signed off and its decks' ids in the Jobs tab (Cancel stops them). */
  signoffRun: { cellName: string; jobs: string[] } | null;
  /** The running harden's job name, which Cancel stops. */
  hardenJob: string | null;
  /** Why the last harden or import did not finish, and what to do. */
  macroProblem: { error: string; fix: string } | null;
  /** The hardened macro's real foundry GDS, read onto the layout layers for the Layout panel. */
  macroLayout: LayoutCell | null;
  /** That GDS as it is in macros/<cell>/<cell>.gds, for download. */
  macroGds: Uint8Array | null;
  /** The macro whose layout `macroLayout` is. */
  macroLayoutCell: string | null;
  /** The macro whose GDS is being read. */
  macroLayoutLoading: string | null;
  /** Why a macro's GDS could not be shown, and what to do (shown in its Macro tab). */
  macroLayoutProblem: { cellName: string; error: string } | null;
  /** The project's ready macro was already offered to the canvas once (so closing it sticks). */
  macroAutoLoaded: boolean;
  /** Which layout the Layout panel shows when both exist. */
  canvasView: DigitalCanvasView;
}

const emptyRun = (): DigitalRunState => ({ result: null, precheck: null, error: null, dockTab: "summary", macro: null, localMacros: null, macrosRev: 0, macroBusy: null, signoffRun: null, hardenJob: null, macroProblem: null, macroLayout: null, macroGds: null, macroLayoutCell: null, macroLayoutLoading: null, macroLayoutProblem: null, macroAutoLoaded: false, canvasView: "preview" });

export const useDigitalRun = create<DigitalRunState>(emptyRun);

/** Forgets the last run; called when a project closes. */
export function resetDigitalState() {
  useDigitalRun.setState(emptyRun(), true);
}
