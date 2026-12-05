// Layout workspace state: one LayoutCell per schematic cell, interactive editing tools
// (select, move, route, ruler, rect), undo/redo history, live DRC / LVS / PEX results,
// and Virtuoso XL cross-probing with the schematic and waveforms.

import { create } from "zustand";
import {
  addRouteSegment,
  addShielding,
  addSupplyPins,
  applyRouteSegments,
  assistRoute,
  markNet,
  mirrorRouteSegments,
  partnerNetOf,
  partnerNets,
  routeBus,
  routeDiffPair,
  symmetryAxisOf,
  type MarkedNet,
  type SymmetryConstraint,
  computeFlightlines,
  computeRatsnest,
  deleteLayoutShape,
  deleteNetRoutes as deleteNetRoutesCore,
  exportGds,
  exportOasis,
  extractLayout,
  flipLayoutInstance,
  generateLayoutFromCell,
  LAYERS,
  moveLayoutInstance,
  rotateLayoutInstance,
  runDrc,
  runLvs,
  routeOpenNets,
  routingStack,
  type Box,
  type DrcViolation,
  type Extraction,
  type Flightline,
  type GenerateOptions,
  type Wiring,
  type LayerName,
  type LayoutCell,
  type LayoutRef,
  type LvsReport,
  type RatsnestLine,
  type RouteSegmentOptions,
  supplyNets,
  type Floorplan,
} from "../../../core/layout.ts";
import {
  addBodyTaps as addBodyTapsCore,
  addTap as addTapCore,
  addPath as addPathCore,
  addPolygon as addPolygonCore,
  addLabel as addLabelCore,
  addPin as addPinCore,
  addRectangle,
  alignItems,
  chopShapes,
  copyShapes,
  defaultDuplicateOffset,
  deleteLabel as deleteLabelCore,
  deletePin as deletePinCore,
  duplicateItems,
  mergeShapes,
  pasteShapes,
  pinOrLabelAt,
  updateLabel as updateLabelCore,
  updatePin as updatePinCore,
  type LayoutClipboard,
  arrayItems,
  defaultArrayPitch,
  defaultPathWidth,
  distributeItems,
  gridNm,
  placeVia as placeViaCore,
  selectionItems,
  movePinOrLabel as movePinOrLabelCore,
  translateItems,
  shapesInside,
  stretchShapes,
  type AlignMode,
  type Edge,
  type EditResult,
  type LayoutItem,
} from "../../../core/layout-edit.ts";
import { arrayRef as arrayRefCore, defaultRefPitch, placementBeside, flipRef as flipRefCore, moveRef as moveRefCore, placeSubcell, refsInside, removeRef as removeRefCore, rotateRef as rotateRefCore, updateSubcell } from "../../../core/layout-hierarchy.ts";
import { hasLayoutWorker, NoWorker, runInWorker } from "./layout-worker.ts";
import type { LayoutAnalysis } from "./layout-worker-protocol.ts";
import { finishJob, patchJob, queueJobs, cancelJob, wasCancelled } from "../jobs-store.ts";
import { uid } from "../../../core/model/types.ts";
import { buildSignoffJob, lvsBlackBoxLef, readSignoffRun, signoffChecks, type SignoffCheck, type SignoffReport } from "../../../core/signoff.ts";
import { dieAround } from "../../../core/density.ts";
import { addFill as addFillCore, removeFill as removeFillCore } from "../../../core/fill.ts";
import { backAnnotate, backAnnotatePorts, comparePrePost, extractParasiticSubckt, parsePexStats, rankParasiticNets, type NetImpactRow, type PexOptions, type PexResult, type PexStats, type PrePostComparison } from "../../../core/pex.ts";
import type { Pdk } from "../../../core/pdk.ts";
import type { Circuit } from "../../../core/netlist.ts";
import { runAnalyses } from "./run.ts";
import { contextOf, measureAll, sourcesOf } from "./specs.ts";
import { backend } from "../bridge.ts";
import { foundryFileMismatch, missingFoundryFiles, pinnedTechFileSha256, provideFoundryGds } from "../../../core/foundry-cells.ts";
import { harnessCore, placeInHarness as placeInHarnessCore, type HarnessOptions } from "../../../core/harness.ts";
import { chipCore, padNetlistFile, generatePadRing as generatePadRingCore, removePadRing as removePadRingCore, generateRfProbeFrame as generateRfProbeFrameCore, removeRfProbeFrame as removeRfProbeFrameCore, type PadRingOptions, type RfProbeFrameOptions } from "../../../core/pad-ring.ts";
import { buildRfCell, type RfCellRequest } from "./rf-layout.ts";
import { foundryCellView } from "../../../core/gds-import.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, pdkOf, useApp } from "../store.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { clearHighlight, highlightNetAndDevice } from "./crossprobe.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { Cell, CellView, Project } from "../../../core/model/types.ts";

/** An extraction of one of the cell's layouts (layout-worker-protocol.ts), and which. */
export type LiveAnalysis = LayoutAnalysis & { cellId: string; layout: LayoutCell };

export type LayoutTool = "select" | "move" | "route" | "ruler" | "rect" | "polygon" | "path" | "via" | "tap" | "stretch" | "chop" | "pin" | "label" | "marknet" | "zoombox";

/** How the Route tool draws: by hand, with the A* router, or one of the analog modes. */
export type RouteMode = "manual" | "assisted" | "diffpair" | "symmetric" | "bus" | "shield";
export const ROUTE_MODES: [RouteMode, string, string][] = [
  ["manual", "Manual", "Click the corners; changing metal (1-7) adds a via"],
  ["assisted", "Assisted", "Click the start and the end: the A* router finds a DRC-clean way round the other nets"],
  ["diffpair", "Diff pair", "Click the pair's centre line: both nets are drawn as coupled tracks with the same vias"],
  ["symmetric", "Symmetric", "Route one side by hand; the mirror image is drawn on the partner net across the symmetry axis"],
  ["bus", "Bus", "Click the bus's centre line: the nets in the Bus field are drawn side by side at the legal pitch"],
  ["shield", "Shield", "Click a routed wire: shield wires of the shield net are drawn beside it at the minimum spacing"],
];

/** Snap targets for clicks: the grid, shape edges and corners, wire centre lines, and pins. */
export type SnapMode = "grid" | "edge" | "vertex" | "centerline" | "pin";

/** Quick layer sets for the palette. */
export type LayerPreset = "all" | "devices" | "routing" | "top";

/** Colours of marked nets, in the order nets are marked. */
export const MARK_COLORS = ["#ff3d7f", "#00c2ff", "#ffb000", "#7cff4f", "#b26bff", "#ff6b1a"];

/** Settings of the drawing tools and the Array dialog. */
export interface LayoutDrawOptions {
  /** Via tool: the two layers the stack joins. */
  viaFrom: LayerName;
  viaTo: LayerName;
  /** Path tool: width as a multiple of the layer's minimum width. */
  pathScale: number;
  /** Array dialog: open, rows, columns and pitch in nm (0: from the selection's size and spacing). */
  arrayOpen: boolean;
  rows: number;
  cols: number;
  pitchX: number;
  pitchY: number;
}
export type LayoutDrawer = "inspect" | "drc" | "lvs" | "pex" | "finish" | "export";

export interface LayoutPt {
  x: number;
  y: number;
}

export interface LayoutRuler {
  a: LayoutPt;
  b: LayoutPt;
}

export interface LayoutGenOptions {
  addDummies: boolean;
  matchPairs: false | "common-centroid" | "interdigitated";
  guardRings: boolean;
  /** Each transistor's own substrate or N-well tap; off draws them bare for hand placement. */
  bodyTies?: boolean;
  /** "schematic" keeps the schematic's device order; the default orders them for a short channel. */
  placement?: "optimized" | "schematic";
  route: boolean;
  /** Routing: "full" (the channel), "no-channel" (risers only) or "devices-only"; when unset, `route` decides. */
  wiring?: Wiring;
  /** Diffusion shared between fingers ("shared", default), or an island per transistor or per finger. */
  diffusion?: "shared" | "per-device" | "per-finger";
  /** How Generate places the devices: one row (default), PMOS over NMOS, or mirrored about a centre line. */
  floorplan?: Floorplan;
}

const MAX_HISTORY = 50;

export interface LayoutState {
  /** Layout of each schematic cell, by cell id. */
  layouts: Record<string, LayoutCell>;
  /** Undo history of manual edits, per cell (capped at 50). */
  past: Record<string, LayoutCell[]>;
  /** Redo history of undone edits, per cell (capped at 50). */
  future: Record<string, LayoutCell[]>;
  activeLayer: LayerName;
  visible: Record<LayerName, boolean>;
  tool: LayoutTool;
  /** Selected shape ids. */
  selected: string[];
  /** Selected device instance id (for Move / Rotate / Flip). */
  selectedInstance: string | null;
  /** Selected placed sub-cell (layout hierarchy), by instance name. */
  selectedRef: string | null;
  /**
   * Every placed sub-cell selected (Shift+click, or a box around several), `selectedRef` among
   * them. It counts only while `refsWith` is still the `selected` array it was made with, so
   * any other selection change drops it: read it through `selectedRefIds`.
   */
  selectedRefs: string[];
  refsWith: string[] | null;
  /** A foundry cell (bipolar, pad) opened read-only from one of its placements: its real geometry. */
  foundryPeek: { ref: string; cell: string; label: string; layout: LayoutCell } | null;
  /** The Place cell dialog is open. */
  placeOpen: boolean;
  /** The Pad Ring dialog is open. */
  padRingOpen: boolean;
  /** Which form the Pad Ring dialog opens on: the foundry's I/O ring or RF probe pads. */
  padRingMode: "io" | "rf" | "harness";
  /** The RF device dialog (inductor, transformer, line, MOM capacitor) is open. */
  rfOpen: boolean;
  drc: DrcViolation[];
  drcAt: string | null;
  liveDrc: boolean;
  /** A DRC run is on its way (it runs off the main thread); `drc` is the last finished one. */
  drcBusy: boolean;
  lvs: LvsReport | null;
  /** The built-in LVS is running (off the main thread). */
  lvsBusy: boolean;
  /**
   * The open layout's extraction with its flightlines and ratsnest, made off the main thread
   * after each edit (`requestAnalysis`). Until the one for the current layout arrives this is the
   * last one made for the cell, which the canvas keeps showing.
   */
  analysis: LiveAnalysis | null;
  /** Cross-probe: highlighted net / device, shared with the schematic selection. */
  highlightedNet: string | null;
  highlightedDevice: string | null;
  showRatsnest: boolean;
  /** Alias kept in sync with showRatsnest. */
  showFlightlines: boolean;
  /** Persistent measurement rulers in nm coordinates. */
  rulers: LayoutRuler[];
  gen: LayoutGenOptions;
  pex: PexResult | null;
  /** Statistics of an imported external PEX netlist. */
  pexImported: { name: string; stats: PexStats } | null;
  /** Nets ranked by how much their parasitics alone move the specs (and the cell they are for). */
  pexRank: { cellId: string; running: boolean; done: number; total: number; pre: Record<string, number>; rows: NetImpactRow[] } | null;
  /** A post-layout spec run in progress. */
  postLayoutBusy: boolean;
  /** Spec results captured before and after layout. */
  preMetrics: Record<string, number> | null;
  postMetrics: Record<string, number> | null;
  prePost: PrePostComparison | null;
  drawer: LayoutDrawer;
  drawerOpen: boolean;
  /** The Tcl console docked under the canvas. */
  consoleOpen: boolean;
  /** The layer palette on the left. */
  leftOpen: boolean;
  /** Side of the die (µm) that Fill and the density estimate treat the cell as; 0: the cell's own area. */
  dieUm: number;
  /** Bumped to ask the canvas to zoom to a box (or fit when absent). */
  zoomRequest: { n: number; box?: Box };
  hoverViolation: string | null;
  /** Results of the PDK's own decks (Magic, KLayout, Netgen), with the layout each ran on. */
  signoff: Partial<Record<SignoffCheck, SignoffResult>>;
  /** Checks running now. */
  signoffBusy: SignoffCheck[];
  draw: LayoutDrawOptions;
  /** Points clicked so far with the Polygon or Path tool. */
  draft: LayoutPt[];
  error: string | null;
  /** Layers whose shapes clicks and area selects may pick (a locked layer is still drawn). */
  selectable: Record<LayerName, boolean>;
  /** Show only the layers the open layout uses in the palette. */
  usedOnly: boolean;
  routeMode: RouteMode;
  /** Nets for the Bus mode, comma separated, in track order. */
  busNets: string;
  /** The net shield wires carry (Shield mode). */
  shieldNet: string;
  snap: Record<SnapMode, boolean>;
  /** Design-rule-driven halos and snap while routing and drawing. */
  drd: boolean;
  /** Nets marked with Mark Net, each in its own colour. */
  marked: { net: string; color: string }[];
  clipboard: LayoutClipboard | null;
  /** The pin or label selected with the Pin / Label tool. */
  selectedPin: { kind: "pin" | "label"; index: number } | null;
  /** Name (pin) or text (label) the Pin / Label tool places. */
  pinText: string;
  /** Edit in place: show the parent around a placed cell descended into. */
  eip: boolean;
  /** "auto": WebGL2 for large layouts when the browser has it, else Canvas2D. */
  renderer: "auto" | "canvas";
}

export interface SignoffResult {
  report: SignoffReport;
  cellId: string;
  /** The layout the deck ran on; a different object now means the result is out of date. */
  layout: LayoutCell;
}

const allVisible = Object.fromEntries(LAYERS.map((l) => [l.name, l.name !== "BOUNDARY"])) as Record<LayerName, boolean>;
const allSelectable = Object.fromEntries(LAYERS.map((l) => [l.name, l.kind !== "well" && l.kind !== "implant" && l.name !== "BOUNDARY"])) as Record<LayerName, boolean>;

const initialLayoutState = (): LayoutState => ({
  layouts: {},
  past: {},
  future: {},
  activeLayer: "MET1",
  visible: allVisible,
  tool: "select",
  selected: [],
  selectedInstance: null,
  selectedRef: null,
  selectedRefs: [],
  refsWith: null,
  foundryPeek: null,
  placeOpen: false,
  padRingOpen: false,
  padRingMode: "io",
  rfOpen: false,
  drc: [],
  drcAt: null,
  liveDrc: true,
  drcBusy: false,
  lvs: null,
  lvsBusy: false,
  analysis: null,
  highlightedNet: null,
  highlightedDevice: null,
  showRatsnest: true,
  showFlightlines: true,
  rulers: [],
  gen: { addDummies: false, matchPairs: "common-centroid", guardRings: false, route: true },
  pex: null,
  pexImported: null,
  pexRank: null,
  postLayoutBusy: false,
  preMetrics: null,
  postMetrics: null,
  prePost: null,
  drawer: "drc",
  drawerOpen: true,
  consoleOpen: false,
  leftOpen: true,
  dieUm: 0,
  zoomRequest: { n: 0 },
  hoverViolation: null,
  signoff: {},
  signoffBusy: [],
  draw: { viaFrom: "MET1", viaTo: "MET2", pathScale: 1, arrayOpen: false, rows: 1, cols: 2, pitchX: 0, pitchY: 0 },
  draft: [],
  error: null,
  selectable: allSelectable,
  usedOnly: false,
  routeMode: "manual",
  busNets: "",
  shieldNet: "",
  snap: { grid: true, edge: false, vertex: false, centerline: false, pin: true },
  drd: true,
  marked: [],
  clipboard: null,
  selectedPin: null,
  pinText: "",
  eip: true,
  renderer: "auto",
});

export const useLayout = create<LayoutState>(initialLayoutState);

const get = useLayout.getState;
const set = useLayout.setState;

/** Clears all layout, DRC, LVS, PEX, signoff, and selection state when closing or switching projects. */
/**
 * Where the pointer is over the layout canvas, in nm (null when it is off the canvas). Kept
 * outside the store so moving the mouse does not re-render; Ctrl+V pastes there.
 */
export const layoutPointer: { at: LayoutPt | null } = { at: null };

export function resetLayoutStore() {
  exCache = null;
  drcSeq++;
  drcPendingResolve?.();
  drcPendingResolve = null;
  drcQueued = null;
  analysisInFlight = null;
  analysisQueued = false;
  set(initialLayoutState());
}

const upgraded = new WeakMap<LayoutCell, LayoutCell>();

/**
 * A saved layout as the workspace shows it: one from before layouts carried supply pins gets
 * pins on the supply and ground rails its devices use (`addSupplyPins`: nothing is redrawn, so
 * hand edits stay). The project takes the pins with the cell's next layout edit.
 */
export function withSupplyPins(project: Project, cell: Cell, layout: LayoutCell): LayoutCell {
  // A chip or a harness is drawn around its core, whose own pins are what the decks see.
  if (layout.chip || layout.harness) return layout;
  const hit = upgraded.get(layout);
  if (hit) return hit;
  const pdk = pdkOf(project);
  if (!pdk || pdk.id !== layout.pdk) return layout;
  let out = layout;
  try {
    out = addSupplyPins(layout, supplyNets(toCircuit(cell, { pdk, project }).circuit)).layout;
  } catch {
    // A schematic that does not netlist yet: show the layout as saved.
  }
  upgraded.set(layout, out);
  return out;
}

/** Resets layout state and hydrates per-cell layouts saved inside `project`. */
export function hydrateLayouts(project: Project) {
  resetLayoutStore();
  const layouts: Record<string, LayoutCell> = {};
  for (const c of project.cells) {
    if (c.layout) layouts[c.id] = withSupplyPins(project, c, c.layout);
  }
  if (Object.keys(layouts).length) set({ layouts });
}

/** Updates `useLayout.layouts` from `project` after external reload, shared adoption, or crash recovery. */
export function syncLayoutsFromProject(project: Project) {
  const cur = get().layouts;
  let changed = false;
  const next: Record<string, LayoutCell> = {};
  for (const c of project.cells) {
    if (c.layout) {
      next[c.id] = withSupplyPins(project, c, c.layout);
      if (cur[c.id] !== next[c.id]) changed = true;
    }
  }
  if (!changed && Object.keys(cur).length === Object.keys(next).length) return;
  set({ layouts: next });
}

/** The layout of the cell open in the schematic editor. */
/**
 * Fetches the foundry GDS files (bipolars, pads) a layout places from the installed PDK, so
 * export, sign-off and tapeout can write the foundry's own structures.
 */
export async function loadFoundryCells(layout: LayoutCell, pdkId = layout.pdk, extra: string[] = []): Promise<void> {
  const missing = missingFoundryFiles(pdkId, layout, extra);
  if (!missing.length) return;
  const api = await backend();
  const pdk = derived()?.env.pdk;
  for (const f of missing) {
    const bytes = await api.readPdkCellFile(pdkId, f);
    // The backend unpacks a compressed copy; check what arrived against the package's pin.
    const want = pdk?.id === pdkId ? pinnedTechFileSha256(pdk, f) : null;
    if (want) {
      const got = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)), (x) => x.toString(16).padStart(2, "0")).join("");
      if (got !== want) throw new Error(foundryFileMismatch(pdkId, f, want, got));
    }
    provideFoundryGds(pdkId, f, bytes);
  }
}

export function currentLayout(s: LayoutState = get()): LayoutCell | null {
  const id = useApp.getState().cellId;
  return s.layouts[id] ?? null;
}

export function canUndo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.past[id]?.length ?? 0) > 0;
}

export function canRedo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.future[id]?.length ?? 0) > 0;
}

// Extraction, flightlines and ratsnest are cached on the layout object identity.
let exCache: { layout: LayoutCell; ex: Extraction; fl: Flightline[]; rn: RatsnestLine[] } | null = null;
/**
 * The extraction of `layout`, now: for a click that looks up a net. It is the worker's
 * (`requestAnalysis`) when that has arrived for this very layout, else made here.
 */
export function layoutExtraction(layout: LayoutCell): { ex: Extraction; flightlines: Flightline[]; ratsnest: RatsnestLine[] } {
  const a = get().analysis;
  if (a?.layout === layout && exCache?.layout !== layout) exCache = { layout, ex: a.ex, fl: a.flightlines, rn: a.ratsnest };
  if (!exCache || exCache.layout !== layout) {
    const ex = extractLayout(layout);
    exCache = {
      layout,
      ex,
      fl: computeFlightlines(layout, ex),
      rn: computeRatsnest(layout, ex),
    };
  }
  return { ex: exCache.ex, flightlines: exCache.fl, ratsnest: exCache.rn };
}

/**
 * The last extraction made for the open cell (see `LayoutState.analysis`): the canvas draws the
 * ratsnest, marked nets and DRD halos from it, and keeps the previous one while the worker
 * extracts the edited layout. Null before the first arrives.
 */
export function liveAnalysis(s: LayoutState = get()): LiveAnalysis | null {
  const a = s.analysis;
  return a && a.cellId === useApp.getState().cellId && s.layouts[a.cellId] ? a : null;
}

let analysisInFlight: LayoutCell | null = null;
let analysisQueued = false;

/**
 * Extracts the open layout in the worker (one at a time: an edit made meanwhile is extracted
 * when the running one ends), and puts the result in `analysis`. Never blocks: without a worker
 * in a browser it runs after the current frame; in Node (the unit tests) nothing asks for it.
 */
export function requestAnalysis() {
  const layout = currentLayout();
  if (!layout || get().analysis?.layout === layout || analysisInFlight === layout) return;
  if (analysisInFlight) {
    analysisQueued = true;
    return;
  }
  const cellId = useApp.getState().cellId;
  const accept = (r: LayoutAnalysis) => {
    if (!exCache || exCache.layout !== layout) exCache = { layout, ex: r.ex, fl: r.flightlines, rn: r.ratsnest };
    if (useApp.getState().cellId === cellId && get().layouts[cellId]) set({ analysis: { ...r, cellId, layout } });
  };
  const onMain = () => {
    if (typeof window === "undefined") return;
    setTimeout(() => {
      if (currentLayout() !== layout) return;
      try {
        const { ex, flightlines, ratsnest } = layoutExtraction(layout);
        accept({ ex, flightlines, ratsnest });
      } catch {
        // A layout that does not extract shows no ratsnest; the checks say why.
      }
    }, 0);
  };
  if (!hasLayoutWorker()) {
    onMain();
    return;
  }
  analysisInFlight = layout;
  runInWorker("extract", layout, {})
    .then(accept, (e) => {
      if (e instanceof NoWorker) onMain();
    })
    .finally(() => {
      if (analysisInFlight === layout) analysisInFlight = null;
      if (analysisQueued) {
        analysisQueued = false;
        requestAnalysis();
      }
    });
}

/** The PEX extraction of `layout`, in the worker when there is one (else here). */
export async function extractPex(circuit: Circuit, layout: LayoutCell, pdk: Pdk, opts: PexOptions): Promise<PexResult> {
  if (hasLayoutWorker()) {
    try {
      return await runInWorker("pex", layout, { circuit, pdk, opts });
    } catch (e) {
      if (!(e instanceof NoWorker)) throw e;
    }
  }
  return extractParasiticSubckt(circuit, layout, { pdk }, opts);
}

const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;

/** What a post-layout spec run needs: the cell, its circuit, the extraction and a measuring run. */
export async function postLayoutPrep() {
  const layout = currentLayout();
  if (!layout) {
    actions.toast("Generate or draw this cell's layout first (Layout, Generate), then run the specs with its parasitics.");
    return null;
  }
  let prep;
  try {
    prep = schematicCircuit();
  } catch (e) {
    fail(e);
    return null;
  }
  const { cell, env, circuit } = prep;
  const ms = cell.specs?.measurements ?? [];
  if (!ms.length) {
    actions.toast("This cell has no specs to measure. Add measurements in the Specs panel, then run them with the parasitics.");
    return null;
  }
  // Extracted afresh: the layout may have been edited since the last extraction.
  let pex: PexResult;
  try {
    // The cell's ports and every net the test bench drives or loads.
    pex = await extractPex(circuit, layout, env.pdk, { ports: backAnnotatePorts(circuit), name: pexName(cell) });
    useLayout.setState({ pex });
  } catch (e) {
    fail(e);
    return null;
  }
  const measure = async (c: Circuit | null): Promise<Record<string, number | null>> => {
    const out = await runAnalyses(cell, env, { corner: env.project.corner, ...(c ? { transform: () => c } : {}) });
    if (!out.ok) throw new Error(out.message);
    const m = measureAll(ms, contextOf(out.plots, cell.sim, sourcesOf(cell, env)));
    return Object.fromEntries(ms.map((x) => [x.name, m[x.id]?.value ?? null]));
  };
  return { cell, env, circuit, pex, measure };
}

const pexName = (cell: Cell) => `${cell.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;

export function schematicCircuit() {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  return { ...toCircuit(d.cell, d.env), cell: d.cell, env: d.env };
}

function putLayout(layout: LayoutCell, record = true, id = useApp.getState().cellId) {
  const s = get();
  const prev = s.layouts[id];
  if (prev === layout) return;
  set({
    layouts: { ...s.layouts, [id]: layout },
    past: record && prev ? { ...s.past, [id]: [...(s.past[id] ?? []).slice(-(MAX_HISTORY - 1)), prev] } : s.past,
    future: record ? { ...s.future, [id]: [] } : s.future,
  });
  actions.setCellLayout(id, layout);
}

/** The job (jobs-store.ts) of each foundry deck running or waiting, for its Cancel button. */
const signoffJobs = new Map<SignoffCheck, string>();

let drcSeq = 0;
/** Resolves the promise of the DRC run on its way, which a newer run replaces. */
let drcPendingResolve: (() => void) | null = null;
/** A DRC run is in the worker, and the run to start when it ends (the latest asked for meanwhile). */
let drcInFlight = false;
let drcQueued: (() => void) | null = null;

export function fail(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  set({ error: message });
  actions.toast(message);
}

const boxOf = (ids: string[], layout: LayoutCell): Box | null => {
  const shapes = layout.shapes.filter((s) => ids.includes(s.id));
  if (!shapes.length) return null;
  return {
    x1: Math.min(...shapes.map((s) => s.x1)),
    y1: Math.min(...shapes.map((s) => s.y1)),
    x2: Math.max(...shapes.map((s) => s.x2)),
    y2: Math.max(...shapes.map((s) => s.y2)),
  };
};

/**
 * Runs one editing operation on the open layout as a single undoable step: records history,
 * selects what it made (or keeps the selection), clears the stale LVS result and re-runs live DRC.
 * An operation that throws shows its message (which says what to do) instead.
 */
export function applyEdit(
  fn: (layout: LayoutCell) => LayoutCell | EditResult,
  opts: {
    select?: "added" | "keep";
    /** Says nothing when there is no layout, and leaves the last error shown (moving, turning or mirroring a device, routing). */
    quiet?: boolean;
    /** How a refused edit is reported: `fail` (the error line and a toast, the default) or a toast alone. */
    onError?: "fail" | "toast";
  } = {},
): boolean {
  const layout = currentLayout();
  if (!layout) {
    if (!opts.quiet) actions.toast("Generate the layout first (Layout tab, Generate), then edit it.");
    return false;
  }
  try {
    const out = fn(layout);
    const next = "layout" in out && "added" in out ? out.layout : (out as LayoutCell);
    if (next === layout) return false;
    putLayout(next);
    const added = "added" in out ? (out as EditResult).added : null;
    set({ lvs: null, ...(opts.quiet ? {} : { error: null }), ...(opts.select !== "keep" && added?.length ? { selected: added, selectedInstance: null } : {}) });
    if (get().liveDrc) layoutActions.runDrcNow();
    return true;
  } catch (e) {
    if (opts.onError === "toast") actions.toast((e as Error).message);
    else fail(e);
    return false;
  }
}

/** The net already on `layer` at a point (a generated name like net3 counts as none). */
function netAt(layout: LayoutCell, p: LayoutPt, layers: LayerName[]): string | undefined {
  const { ex } = layoutExtraction(layout);
  const hit = ex.pieces.find((q) => layers.includes(q.layer) && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2);
  return hit && !/^net\d+$/.test(hit.net) ? hit.net : undefined;
}

/** The topmost routing conductor at a point (a terminal's own layer first), and its named net. */
export function layerAndNetAt(layout: LayoutCell, p: LayoutPt, layers?: LayerName[]): { layer?: LayerName; net?: string } {
  const term = layout.terminals.find((t) => Math.abs(t.x - p.x) <= layout.lambda && Math.abs(t.y - p.y) <= layout.lambda && (!layers || layers.includes(t.layer)));
  if (term) return { layer: term.layer, net: term.net };
  const { ex } = layoutExtraction(layout);
  const order = LAYERS.map((l) => l.name);
  const hit = ex.pieces
    .filter((q) => (layers ? layers.includes(q.layer) : q.layer !== "NWELL" && q.layer !== "DIFF") && !q.channel && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2)
    .sort((a, b) => order.indexOf(b.layer) - order.indexOf(a.layer))[0];
  if (!hit) return {};
  const net = /^net\d+$/.test(hit.net) ? undefined : hit.net.replace(/#\d+$/, "");
  return { layer: hit.layer, ...(net ? { net } : {}) };
}

/** The marked nets traced through the open layout (Mark Net), each with its colour. */
export function markedNets(layout: LayoutCell | null, marked: { net: string; color: string }[], extraction?: Extraction): (MarkedNet & { color: string })[] {
  if (!layout || !marked.length) return [];
  const ex = extraction ?? layoutExtraction(layout).ex;
  return marked.flatMap((m) => {
    const r = markNet(layout, m.net, ex);
    return r ? [{ ...r, color: m.color }] : [];
  });
}

/** The placed sub-cells selected: all of a multiple selection while it stands, else the one selected. */
export function selectedRefIds(s: Pick<LayoutState, "selected" | "selectedRef" | "selectedRefs" | "refsWith"> = get()): string[] {
  if (s.refsWith === s.selected && s.selectedRefs.length && (!s.selectedRef || s.selectedRefs.includes(s.selectedRef))) return s.selectedRefs;
  return s.selectedRef ? [s.selectedRef] : [];
}

/** What the selection stands for: drawn shapes, whole devices for any device shape selected, and placed sub-cells. */
export function selectedItems(s: LayoutState = get()): LayoutItem[] {
  const layout = currentLayout(s);
  if (!layout) return [];
  const refs = selectedRefIds(s).filter((id) => layout.refs?.some((r) => r.id === id));
  return [...selectionItems(layout, s.selected, s.selectedInstance && !s.selected.length ? [s.selectedInstance] : []), ...refs.map((id) => ({ kind: "ref" as const, id }))];
}

/**
 * The project cell a placed sub-cell stands for: the one it was placed from, else the
 * schematic block of the same instance name (X1, or X_0 of an iterated X<3:0>).
 */
export function placedCellId(cell: Cell | null | undefined, ref: LayoutRef): string | null {
  if (ref.source) return ref.source;
  const part = cell?.parts.find((p) => p.kind === "block" && (p.name === ref.id || ref.id.startsWith(`${p.name.replace(/<.*$/, "")}_`)));
  return part?.cell ?? null;
}

/** The generator's options for a cell: the workspace's settings, the cell's ports and its layout constraints. */
export function generateOptionsFor(cell: Cell, extraPorts: string[] = []): GenerateOptions {
  const g = get().gen;
  const ports = [...new Set([...cellPorts(cell).map((p) => p.name), ...extraPorts])];
  const wiring = g.wiring ?? (g.route ? "full" : "no-channel");
  return { addDummies: g.addDummies, guardRings: g.guardRings, route: wiring === "full", ...(wiring !== "full" ? { wiring } : {}), ...(g.diffusion && g.diffusion !== "shared" ? { diffusion: g.diffusion } : {}), ...(g.bodyTies === false ? { bodyTies: false } : {}), ...(g.placement === "schematic" ? { placement: "schematic" as const } : {}), matchPairs: g.matchPairs || false, name: cell.name, ...(ports.length ? { ports } : {}), ...(g.floorplan && g.floorplan !== "row" ? { floorplan: g.floorplan } : {}), ...(cell.layoutConstraints?.length ? { layoutConstraints: cell.layoutConstraints } : {}) };
}

/** The layout of a cell generated from its own schematic (with the workspace's options). */
function generateFor(cell: Cell, extraPorts: string[] = []): LayoutCell {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  const opts = generateOptionsFor(cell, extraPorts);
  const layout = generateLayoutFromCell(toCircuit(cell, d.env).circuit, { pdk: d.env.pdk }, opts);
  // Placed blocks remember the cell they came from, for descending into them.
  return layout.refs ? { ...layout, refs: layout.refs.map((r) => { const src = placedCellId(cell, r); return src ? { ...r, source: src } : r; }) } : layout;
}

/** The parent with every placement of `childId` showing the child's current layout. */
function withPlacedUpdated(parent: LayoutCell, parentCell: Cell | null | undefined, childId: string, child: LayoutCell): LayoutCell {
  let next = parent;
  for (const name of new Set((parent.refs ?? []).filter((r) => placedCellId(parentCell, r) === childId).map((r) => r.cell))) next = updateSubcell(next, { ...child, name });
  return next;
}

/** Nominal spec results of the current cell, by measurement name. */
function specMetrics(): Record<string, number> | null {
  const cell = currentCell();
  const sp = useSpecs.getState();
  if (!cell || sp.cellId !== cell.id) return null;
  const run = sp.runs.find((r) => r.nominal && r.status === "ok") ?? sp.runs.find((r) => r.status === "ok");
  if (!run) return null;
  const out: Record<string, number> = {};
  for (const m of cell.specs?.measurements ?? []) {
    const v = run.values[m.id];
    if (typeof v === "number" && Number.isFinite(v)) out[m.name] = v;
  }
  return Object.keys(out).length ? out : null;
}

export const layoutActions = {
  setGen(patch: Partial<LayoutGenOptions>) {
    set({ gen: { ...get().gen, ...patch } });
  },

  /** Generates the layout of the open schematic cell from its devices and nets. */
  generateFromSchematic() {
    try {
      const { cell } = schematicCircuit();
      // The generator always brings the supply and ground nets the devices use out as pins.
      const layout = generateFor(cell);
      const blocks = layout.refs?.length ?? 0;
      if (!layout.devices.length && !blocks) throw new Error("This schematic has no PDK devices to lay out (ideal sources and behavioural parts have no layout). Place PDK transistors, resistors or blocks made of them.");
      putLayout(layout);
      set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      layoutActions.runDrcNow();
      actions.toast(`Generated ${layout.devices.length} device${layout.devices.length === 1 ? "" : "s"}${blocks ? ` and ${blocks} placed block${blocks > 1 ? "s" : ""}` : ""} (${layout.shapes.length} shapes).`);
    } catch (e) {
      fail(e);
    }
  },

  setTool(tool: LayoutTool) {
    set({ tool, draft: [] });
  },

  /** Adds a corner to the polygon or path being drawn; each step is kept horizontal or vertical. */
  addDraftPoint(p: LayoutPt) {
    const d = get().draft;
    const last = d[d.length - 1];
    const q = last ? (Math.abs(p.x - last.x) >= Math.abs(p.y - last.y) ? { x: p.x, y: last.y } : { x: last.x, y: p.y }) : p;
    if (last && last.x === q.x && last.y === q.y) return;
    set({ draft: [...d, q] });
  },

  undoDraftPoint() {
    set({ draft: get().draft.slice(0, -1) });
  },

  cancelDraft() {
    if (get().draft.length) set({ draft: [] });
  },

  /** Finishes the polygon (closing it) or path being drawn. */
  finishDraft() {
    const { draft, tool } = get();
    if (!draft.length) return;
    set({ draft: [] });
    if (tool === "polygon") layoutActions.addPolygon(draft);
    else if (tool === "path") layoutActions.addPath(draft);
  },
  setActiveLayer(layer: LayerName) {
    set({ activeLayer: layer, visible: { ...get().visible, [layer]: true } });
  },
  setLayerVisible(layer: LayerName, on: boolean) {
    set({ visible: { ...get().visible, [layer]: on } });
  },
  setAllLayersVisible(on: boolean) {
    set({ visible: Object.fromEntries(LAYERS.map((l) => [l.name, on])) as Record<LayerName, boolean> });
  },
  setShowRatsnest(on: boolean) {
    set({ showRatsnest: on, showFlightlines: on });
  },
  toggleFlightlines() {
    const next = !get().showRatsnest;
    set({ showRatsnest: next, showFlightlines: next });
  },
  setLiveDrc(on: boolean) {
    set({ liveDrc: on });
    if (on) layoutActions.runDrcNow();
  },
  openDrawer(tab: LayoutDrawer) {
    set({ drawer: tab, drawerOpen: true });
  },
  setConsoleOpen(open: boolean) {
    set({ consoleOpen: open });
  },
  setLeftOpen(open: boolean) {
    set({ leftOpen: open });
  },
  toggleDrawer() {
    set({ drawerOpen: !get().drawerOpen });
  },
  zoomTo(box?: Box) {
    set({ zoomRequest: { n: get().zoomRequest.n + 1, ...(box ? { box } : {}) } });
  },
  hoverViolation(id: string | null) {
    if (get().hoverViolation !== id) set({ hoverViolation: id });
  },

  // ---------- interactive editing ----------

  /** Moves a device instance by `(dx, dy)` nm snapped to grid, recording undo and re-running live DRC. */
  moveInstance(instId: string, dx: number, dy: number) {
    if (applyEdit((l) => moveLayoutInstance(l, instId, dx, dy, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true })) set({ selectedInstance: instId });
  },

  /** Rotates a device instance 90° clockwise around its grid-snapped center. */
  rotateInstance(instId?: string) {
    const ref = !instId ? get().selectedRef : null;
    if (ref) {
      applyEdit((l) => rotateRefCore(l, ref), { select: "keep" });
      return;
    }
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!currentLayout() || !target) return;
    // A foundry cell a deck reads by orientation cannot be turned a quarter: the toast says why and what to do.
    if (applyEdit((l) => rotateLayoutInstance(l, target, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true, onError: "toast" })) set({ selectedInstance: target });
  },

  /** Mirrors a device instance across its center axis (`"x"` or `"y"`). */
  flipInstance(instId?: string, axis: "x" | "y" = "x") {
    const ref = !instId ? get().selectedRef : null;
    if (ref) {
      applyEdit((l) => flipRefCore(l, ref, axis), { select: "keep" });
      return;
    }
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!currentLayout() || !target) return;
    if (applyEdit((l) => flipLayoutInstance(l, target, axis, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true })) set({ selectedInstance: target });
  },

  /** Commits one or more Manhattan route segments (with automatic PDK via stacks) in a single undoable step. */
  commitRoute(segments: RouteSegmentOptions | RouteSegmentOptions[]) {
    const list = Array.isArray(segments) ? segments : [segments];
    applyEdit((layout) => {
      let next = layout;
      for (const seg of list) next = addRouteSegment(next, { gridUm: gridNm(layout) / 1000, ...seg });
      return next;
    }, { select: "keep", quiet: true });
  },

  /** Deletes all route/via shapes for a given net without removing device PCells. */
  deleteNetRoutes(net: string) {
    applyEdit((layout) => deleteNetRoutesCore(layout, net), { select: "keep", quiet: true });
  },

  /** Draws a rectangle on the active layer (manual layout editing). */
  addRect(box: Box, layer: LayerName = get().activeLayer, net?: string) {
    applyEdit((l) => addRectangle(l, layer, box, { net }));
  },

  /** Draws a rectilinear polygon on the active layer (stored as the rectangles that cover it). */
  addPolygon(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    applyEdit((l) => addPolygonCore(l, layer, points, { net: netAt(l, points[0], [layer]) }));
  },

  /** Draws a path (the layer's minimum width times the set factor) through the points on the active layer. */
  addPath(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    const k = get().draw.pathScale;
    applyEdit((l) => addPathCore(l, layer, points, { width: defaultPathWidth(l, layer) * k, net: points.length ? netAt(l, points[0], [layer]) ?? netAt(l, points[points.length - 1], [layer]) : undefined }));
  },

  /** Places a via stack between the Via tool's two layers at a point; it takes the net found there. */
  placeVia(at: LayoutPt) {
    const { viaFrom, viaTo } = get().draw;
    applyEdit((l) => placeViaCore(l, at, viaFrom, viaTo, { net: netAt(l, at, [viaFrom, viaTo]) }));
  },

  /**
   * The Tap tool: a substrate or N-well tap at a point (a row of them to `to`), its kind from
   * whether the point is in an N-well and its net from the well or the NMOS bulk. One undo step.
   */
  placeTap(at: LayoutPt, to?: LayoutPt) {
    let done: { kind: string; net: string; wellAdded: boolean } | null = null;
    const ok = applyEdit((l) => {
      const r = addTapCore(l, { at, ...(to ? { to } : {}) });
      done = r;
      return r;
    });
    const d = done as { kind: string; net: string; wellAdded: boolean } | null;
    if (ok && d) actions.toast(`Placed ${to ? "a row of " : "a "}${d.kind === "well" ? "N-well" : "substrate"} tap${to ? "s" : ""} on ${d.net}${d.wellAdded ? " with an N-well around it" : ""}. Route it to ${d.net} (the ratsnest shows where).`);
  },

  /** Places a tap beside every transistor with no tie in reach (one undo step), and says what it could not place. */
  addBodyTaps() {
    let res: ReturnType<typeof addBodyTapsCore> | null = null;
    const layout = currentLayout();
    if (layout && !layout.devices.some((d) => d.kind === "nmos" || d.kind === "pmos")) {
      actions.toast("This layout has no transistors to tie. Generate the layout first, or place taps by hand with the Tap tool (T).");
      return;
    }
    const ok = applyEdit((l) => {
      res = addBodyTapsCore(l);
      return res.layout;
    }, { select: "keep" });
    const r = res as ReturnType<typeof addBodyTapsCore> | null;
    if (!r) return;
    if (!r.placed.length && !r.skipped.length) {
      actions.toast("Every transistor already has a tie within the tap distance.");
      return;
    }
    const placed = `Placed ${r.placed.length} body tap${r.placed.length === 1 ? "" : "s"}.`;
    const left = r.skipped.length ? ` ${r.skipped.map((x) => x.why).join(" ")}` : "";
    actions.toast(`${ok ? placed : "No tap could be placed."}${left}${ok ? " Route them to their nets: Insert → Route open nets, or by hand along the ratsnest." : ""}`);
  },

  /** Routes every open ratsnest connection with the assisted router (one undo step), and says what stayed open. */
  routeOpen() {
    let res: ReturnType<typeof routeOpenNets> | null = null;
    const ok = applyEdit((l) => {
      res = routeOpenNets(l);
      return res.layout;
    }, { select: "keep" });
    const r = res as ReturnType<typeof routeOpenNets> | null;
    if (!r) return;
    if (!r.routed.length && !r.failed.length) {
      actions.toast("Nothing is open: every net is connected.");
      return;
    }
    const nets = [...new Set(r.failed.map((f) => f.net))];
    actions.toast(`${ok ? `Routed ${r.routed.length} open connection${r.routed.length === 1 ? "" : "s"}.` : "No open connection could be routed."}${nets.length ? ` Still open: ${nets.join(", ")}. Move what blocks them, or route them by hand (W).` : ""}`);
  },

  setDraw(patch: Partial<LayoutDrawOptions>) {
    set({ draw: { ...get().draw, ...patch } });
  },

  /** Moves one edge of the given shapes (or the selection) by `delta` nm. */
  stretch(ids: string[], edge: Edge, delta: number) {
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = stretchShapes(l, ids, edge, delta);
      skipped = r.skipped.length;
      if (!r.stretched.length && r.skipped.length) throw new Error("Cuts keep the PDK's exact size, so they cannot be stretched. Stretch the metal around them, or place more cuts with the Via tool.");
      return r.layout;
    }, { select: "keep" });
    if (ok && skipped) actions.toast(`${skipped} cut${skipped > 1 ? "s were" : " was"} left at the exact size; the other shapes were stretched.`);
  },

  /** Selects every visible shape entirely inside a box (Shift adds to the selection). */
  selectArea(box: Box, add = false) {
    const layout = currentLayout();
    if (!layout) return;
    const { visible, selectable } = get();
    const pickable = Object.fromEntries(LAYERS.map((l) => [l.name, visible[l.name] && selectable[l.name] !== false])) as Record<LayerName, boolean>;
    const ids = shapesInside(layout, box, pickable);
    const next = add ? [...new Set([...get().selected, ...ids])] : ids;
    const items = selectionItems(layout, next);
    const inst = items.find((i) => i.kind === "instance")?.id ?? null;
    // Placed sub-cells inside the box are selected with the shapes, so align, distribute and move take them along.
    const inside = refsInside(layout, box);
    const refs = add ? [...new Set([...selectedRefIds(), ...inside])] : inside;
    const ref = !next.length && !inst ? refs[0] ?? null : null;
    set({ selected: next, selectedInstance: inst, selectedRef: ref, selectedRefs: refs, refsWith: next });
  },

  /**
   * Moves the selection (free shapes, wires, vias and polygons, and whole devices for any
   * device shape in it) by (dx, dy) nm on the grid as one undo step; a pin or label selected
   * alone moves by itself.
   */
  moveSelection(dx: number, dy: number) {
    const pin = get().selectedPin;
    if (pin && !get().selected.length) {
      applyEdit((l) => movePinOrLabelCore(l, pin, dx, dy), { select: "keep" });
      return;
    }
    const items = selectedItems();
    if (!items.length) return;
    applyEdit((l) => translateItems(l, items, dx, dy), { select: "keep" });
  },

  /** Aligns the selected shapes and instances. */
  align(mode: AlignMode) {
    const items = selectedItems();
    applyEdit((l) => alignItems(l, items, mode), { select: "keep" });
  },

  /** Spreads the selected shapes and instances with equal gaps along x or y. */
  distribute(axis: "x" | "y") {
    const items = selectedItems();
    applyEdit((l) => distributeItems(l, items, axis), { select: "keep" });
  },

  /**
   * Dummy fill on the open layout until each layer meets the package's density limits, as one
   * undoable step; `dieUm` fills a square die of that side around the cell (the chip area).
   */
  addFill(dieUm?: number) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return;
    }
    let message = "";
    applyEdit((l) => {
      const r = addFillCore(l, pdk, dieUm && dieUm > 0 ? { area: dieAround(l, Math.round(dieUm * 1000)) } : {});
      message = [r.summary, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    set({ drawer: "finish", drawerOpen: true });
    if (message) actions.toast(message);
  },

  setDieUm(dieUm: number) {
    set({ dieUm: Number.isFinite(dieUm) && dieUm > 0 ? dieUm : 0 });
  },

  /** Removes the dummy fill (one undoable step). */
  removeFill() {
    const layout = currentLayout();
    const n = layout?.shapes.filter((s) => s.role === "fill").length ?? 0;
    if (!n) {
      actions.toast("This layout has no dummy fill. Use Fill to add it.");
      return;
    }
    if (applyEdit((l) => removeFillCore(l), { select: "keep" })) actions.toast(`Removed ${n} dummy fill shape${n === 1 ? "" : "s"}. Run Fill again before checking the density.`);
  },

  /** Opens the Array dialog with a pitch from the selection's size and spacing. */
  openArray() {
    const layout = currentLayout();
    const items = selectedItems();
    const ref = layout && !items.some((i) => i.kind === "shape") ? get().selectedRef : null;
    if (layout && ref && layout.refs?.some((r) => r.id === ref)) {
      const p = defaultRefPitch(layout, ref);
      set({ draw: { ...get().draw, arrayOpen: true, pitchX: p.x, pitchY: p.y } });
      return;
    }
    if (!layout || !items.some((i) => i.kind === "shape")) {
      actions.toast("Select drawn shapes or a placed cell to array first (drag a box around a via or wire, or click a placed cell's outline). Device instances come from the schematic: raise their m or fingers there.");
      return;
    }
    const p = defaultArrayPitch(layout, items);
    set({ draw: { ...get().draw, arrayOpen: true, pitchX: p.x, pitchY: p.y } });
  },

  /** Copies the selected shapes into rows x columns at the Array dialog's pitch. */
  arraySelection(rows = get().draw.rows, cols = get().draw.cols, pitchX = get().draw.pitchX, pitchY = get().draw.pitchY) {
    const items = selectedItems();
    const ref = !items.some((i) => i.kind === "shape") ? get().selectedRef : null;
    if (ref) {
      let copies = 0;
      const done = applyEdit((l) => {
        const r = arrayRefCore(l, ref, rows, cols, pitchX, pitchY);
        copies = r.added.length;
        return r.layout;
      }, { select: "keep" });
      if (done) {
        set({ draw: { ...get().draw, rows, cols, pitchX, pitchY, arrayOpen: false } });
        actions.toast(`Arrayed ${ref} into ${rows} x ${cols} (${copies} cop${copies === 1 ? "y" : "ies"} added). LVS counts every copy: the schematic needs as many instances of the cell.`);
      }
      return;
    }
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = arrayItems(l, items, rows, cols, pitchX, pitchY);
      skipped = r.skippedInstances.length;
      return r;
    }, { select: "keep" });
    if (ok) {
      set({ draw: { ...get().draw, rows, cols, pitchX, pitchY, arrayOpen: false } });
      actions.toast(`Arrayed ${rows} x ${cols}.${skipped ? ` ${skipped} device instance${skipped > 1 ? "s were" : " was"} not copied: add devices in the schematic (or raise m) and regenerate.` : ""}`);
    }
  },

  grid(): number {
    const layout = currentLayout();
    return layout ? gridNm(layout) : 5;
  },

  /** A wire of the active layer's routing width from a to b (horizontal or vertical). */
  addWire(a: LayoutPt, b: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const { ex } = layoutExtraction(layout);
    const start = ex.pieces.find((p) => p.layer === layer && a.x >= p.box.x1 && a.x <= p.box.x2 && a.y >= p.box.y1 && a.y <= p.box.y2);
    const net = start && !/^net\d+$/.test(start.net) ? start.net : "";
    layoutActions.commitRoute({ net, layer, points: [a, b] });
  },

  deleteSelected() {
    const pin = get().selectedPin;
    if (pin && !get().selected.length) {
      if (applyEdit((l) => (pin.kind === "pin" ? deletePinCore(l, pin.index) : deleteLabelCore(l, pin.index)), { select: "keep" })) set({ selectedPin: null });
      return;
    }
    const refs = selectedRefIds();
    if (refs.length && !get().selected.length) {
      if (applyEdit((l) => refs.reduce((cur, id) => (cur.refs?.some((r) => r.id === id) ? removeRefCore(cur, id) : cur), l), { select: "keep" })) set({ selectedRef: null, selectedRefs: [], refsWith: null });
      return;
    }
    const layout = currentLayout();
    const sel = get().selected;
    if (!layout || !sel.length) return;
    const region = boxOf(sel, layout);
    let next = layout;
    for (const id of sel) next = deleteLayoutShape(next, id);
    if (next === layout) return;
    putLayout(next);
    set({ selected: [], lvs: null });
    if (get().liveDrc && region) layoutActions.runDrcNow(region);
  },

  addRuler(a: LayoutPt, b: LayoutPt) {
    if (a.x === b.x && a.y === b.y) return;
    set({ rulers: [...get().rulers, { a, b }] });
  },

  clearRulers() {
    if (get().rulers.length) set({ rulers: [] });
  },

  undo() {
    const id = useApp.getState().cellId;
    const s = get();
    const stack = s.past[id] ?? [];
    if (!stack.length) return;
    const cur = s.layouts[id];
    const prev = stack[stack.length - 1];
    set({
      layouts: { ...s.layouts, [id]: prev },
      past: { ...s.past, [id]: stack.slice(0, -1) },
      future: cur ? { ...s.future, [id]: [cur, ...(s.future[id] ?? [])].slice(0, MAX_HISTORY) } : s.future,
      selected: [],
      lvs: null,
    });
    actions.setCellLayout(id, prev);
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  redo() {
    const id = useApp.getState().cellId;
    const s = get();
    const stack = s.future[id] ?? [];
    if (!stack.length) return;
    const cur = s.layouts[id];
    const next = stack[0];
    set({
      layouts: { ...s.layouts, [id]: next },
      past: cur ? { ...s.past, [id]: [...(s.past[id] ?? []).slice(-(MAX_HISTORY - 1)), cur] } : s.past,
      future: { ...s.future, [id]: stack.slice(1) },
      selected: [],
      lvs: null,
    });
    actions.setCellLayout(id, next);
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Select shapes (and optional device instance), and cross-probe their net / device to the schematic. */
  select(ids: string[], instanceId?: string | null) {
    const layout = currentLayout();
    const shape = layout?.shapes.find((s) => s.id === ids[0]);
    const inst = instanceId !== undefined
      ? instanceId
      : shape?.device ?? (shape && layout ? layout.devices.find((d) => shape.x1 >= d.bbox.x1 && shape.x2 <= d.bbox.x2 && shape.y1 >= d.bbox.y1 && shape.y2 <= d.bbox.y2)?.id ?? null : null);
    set({ selected: ids, selectedInstance: inst, selectedRef: null });
    if (!layout || (!shape && !inst)) {
      set({ highlightedNet: null, highlightedDevice: null });
      clearHighlight();
      return;
    }
    const { ex } = layoutExtraction(layout);
    const rawNet = shape ? (ex.netOfShape.get(shape.id) ?? shape.net ?? null) : null;
    const net = rawNet && !/^net\d+$/.test(rawNet) ? rawNet : shape?.net ?? null;
    layoutActions.probe(net, inst ?? shape?.device ?? null);
  },

  /** Highlight a net and/or device here, broadcast via crossprobe, and select matching part in schematic. */
  probe(net: string | null, device: string | null) {
    set({ highlightedNet: net, highlightedDevice: device, ...(device ? { selectedInstance: device } : {}) });
    if (net || device) highlightNetAndDevice(net, device);
    else clearHighlight();
    if (device) {
      const cell = currentCell();
      const part = cell?.parts.find((p) => p.name === device);
      if (part) useApp.setState({ selection: { parts: [part.id], wires: [] } });
    }
  },

  /** Follow the schematic: when a device is selected there, highlight it here. */
  syncFromSchematic() {
    const app = useApp.getState();
    const cell = currentCell(app);
    const id = app.selection.parts[0];
    const part = id ? cell?.parts.find((p) => p.id === id) : undefined;
    if (part && part.name !== get().highlightedDevice) {
      set({ highlightedDevice: part.name, selectedInstance: part.name });
      highlightNetAndDevice(null, part.name);
    }
  },

  /** DRC of the whole layout, or only around `region` (incremental). Uses a Web Worker when available. */
  runDrcNow(region?: Box): Promise<void> {
    const layout = currentLayout();
    if (!layout) return Promise.resolve();
    const reqId = ++drcSeq;
    // The run this one replaces never reports, so this one checks the whole layout, not only its own region.
    if (drcPendingResolve) region = undefined;
    drcPendingResolve?.();
    drcPendingResolve = null;
    const apply = (fresh: DrcViolation[], target: LayoutCell) => {
      if (!region) {
        set({ drc: fresh, drcAt: new Date().toISOString() });
        return;
      }
      const near = (b: Box) => b.x1 <= region.x2 + 20 * target.lambda && b.x2 >= region.x1 - 20 * target.lambda && b.y1 <= region.y2 + 20 * target.lambda && b.y2 >= region.y1 - 20 * target.lambda;
      const keep = get().drc.filter((v) => !near(v.bbox) && v.shapes.every((id) => target.shapes.some((s) => s.id === id)));
      const seen = new Set(keep.map((v) => `${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`));
      set({ drc: [...keep, ...fresh.filter((v) => !seen.has(`${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`))], drcAt: new Date().toISOString() });
    };
    const onMain = () => {
      try {
        const fresh = region ? runDrc(layout, layout.rules, { region }) : runDrc(layout);
        apply(fresh, layout);
      } catch (e) {
        fail(e);
      }
    };
    if (!hasLayoutWorker()) {
      onMain();
      return Promise.resolve();
    }
    // The extraction goes first: the canvas wants it sooner, and it carries the layout to the
    // worker, which this DRC then names without sending it again.
    requestAnalysis();
    set({ drcBusy: true });
    return new Promise<void>((resolve) => {
      drcPendingResolve = resolve;
      const start = () => {
        // Replaced while it waited (a newer edit, or the project closed): nothing to check.
        if (reqId !== drcSeq) return resolve();
        drcInFlight = true;
        runInWorker("layout-drc", layout, region ? { region } : {})
        .then(
          (fresh) => {
            if (reqId === drcSeq && currentLayout() === layout) apply(fresh, layout);
          },
          (e) => {
            if (reqId !== drcSeq || currentLayout() !== layout) return;
            if (e instanceof NoWorker) onMain();
            else fail(e);
          },
        )
        .finally(() => {
          drcInFlight = false;
          if (reqId === drcSeq) {
            drcPendingResolve = null;
            set({ drcBusy: false });
          }
          resolve();
          const next = drcQueued;
          drcQueued = null;
          next?.();
        });
      };
      // One run in the worker at a time: of the edits made while it runs only the last is checked,
      // so quick edits on a large layout do not queue a run each behind the extraction.
      if (drcInFlight) drcQueued = start;
      else start();
    });
  },

  /** The built-in LVS of the open layout, in the worker when there is one (resolves when the result is in `lvs`). */
  async runLvsNow(): Promise<void> {
    const layout = currentLayout();
    if (!layout) return;
    let prep: ReturnType<typeof schematicCircuit>;
    try {
      prep = schematicCircuit();
    } catch (e) {
      fail(e);
      return;
    }
    const { circuit, env } = prep;
    const show = (lvs: LvsReport) => {
      set({ lvs, drawer: "lvs", drawerOpen: true });
      actions.toast(lvs.summary);
    };
    const onMain = () => {
      try {
        show(runLvs(circuit, layout, { pdk: env.pdk }));
      } catch (e) {
        fail(e);
      }
    };
    if (!hasLayoutWorker()) {
      onMain();
      return;
    }
    set({ lvsBusy: true });
    try {
      const lvs = await runInWorker("lvs", layout, { circuit, pdk: env.pdk });
      // An edit made meanwhile cleared the result: this one is for a layout no longer shown.
      if (currentLayout() === layout) show(lvs);
    } catch (e) {
      if (e instanceof NoWorker) onMain();
      else fail(e);
    } finally {
      set({ lvsBusy: false });
    }
  },

  /**
   * Runs the PDK's own decks on the layout: one check, every DRC deck ("drc"), every LVS deck ("lvs"), or all of
   * them. Results join the built-in DRC list; LVS results show in the LVS panel.
   */
  async runSignoff(which: SignoffCheck | "drc" | "lvs" | "finish" | "all" = "all") {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate the layout first (Layout tab, Generate), then run the sign-off checks.");
      return;
    }
    let job: { circuit: ReturnType<typeof schematicCircuit>["circuit"]; pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"] };
    try {
      const { circuit, env } = schematicCircuit();
      job = { circuit, pdk: env.pdk };
    } catch (e) {
      fail(e);
      return;
    }
    const all = signoffChecks(job.pdk);
    // "all" leaves out density: its limits are the whole chip's, so a cell alone always fails it (Density drawer, after Fill).
    const checks = all.filter((c) => (which === "all" ? c.kind !== "density" : false) || (which === "drc" || which === "lvs" ? c.kind === which : which === "finish" ? c.kind === "antenna" || c.kind === "density" : c.check === which));
    if (!checks.length) {
      actions.toast(
        all.length
          ? `The ${job.pdk.manifest.name} package has no deck for that check. Its sign-off checks are: ${all.map((c) => c.title).join(", ")}.`
          : `The ${job.pdk.manifest.name} package declares no sign-off decks. Use the built-in DRC and LVS, or add a "layout.signoff" section to its pdk.json.`,
      );
      return;
    }
    const cellId = useApp.getState().cellId;
    set({ drawer: checks.every((c) => c.kind === "lvs") ? "lvs" : checks.every((c) => c.kind === "antenna" || c.kind === "density") ? "finish" : "drc", drawerOpen: true });
    const api = await backend();
    try {
      // A chip's foundry LVS also needs the pad cells' netlist from the package.
      // and Netgen's black-box LVS the pad library's abstract views (LEF).
      const lvs = checks.some((c) => c.kind === "lvs");
      const netlist = lvs ? padNetlistFile(job.pdk, layout) : null;
      const lef = lvs ? lvsBlackBoxLef(job.pdk, layout) : null;
      await loadFoundryCells(layout, job.pdk.id, [netlist, lef].filter((f): f is string => !!f));
    } catch (e) {
      fail(e);
      return;
    }
    // One job per deck in the Jobs tab, run one after another (each in its own folder; the
    // decks are heavy, so they do not compete for the machine). Cancel stops the one running
    // (the backend kills its program) or takes a waiting one off the queue.
    const todo = checks.filter((c) => !get().signoffBusy.includes(c.check));
    if (!todo.length) return;
    set({ signoffBusy: [...get().signoffBusy, ...todo.map((c) => c.check)] });
    const runs = todo.map((c) => ({ c, name: uid("signoff") }));
    const jobIds = queueJobs(runs.map(({ c, name }) => ({ kind: "signoff" as const, label: `${c.title} ${layout.name}`, cellId, cancel: () => void api.cancel([name]) })));
    runs.forEach(({ c }, i) => signoffJobs.set(c.check, jobIds[i]));
    for (const [i, { c, name }] of runs.entries()) {
      const jobId = jobIds[i];
      try {
        if (wasCancelled(jobId)) {
          actions.toast(`${c.title}: cancelled before it ran. Run it again from Verify when you want its result.`);
          continue;
        }
        patchJob(jobId, { status: "running" });
        const built = { ...buildSignoffJob(c.check, { pdk: job.pdk, layout, circuit: job.circuit }), job: name };
        const report = readSignoffRun(built, await api.runSignoff(built));
        set({ signoff: { ...get().signoff, [c.check]: { report, cellId, layout } } });
        const message = report.fix ? `${report.summary} ${report.fix}` : report.summary;
        finishJob(jobId, report.status === "cancelled" ? "cancelled" : report.status === "ran" ? "done" : "failed", { log: report.log, message });
        actions.toast(message);
      } catch (e) {
        finishJob(jobId, "failed", { message: `${e instanceof Error ? e.message : String(e)} Run the check again; if it fails again, export the GDS and run the deck by hand.` });
        fail(e);
      } finally {
        if (signoffJobs.get(c.check) === jobId) signoffJobs.delete(c.check);
        set({ signoffBusy: get().signoffBusy.filter((x) => x !== c.check) });
      }
    }
  },

  /** Stops a foundry deck that is running or waiting (its job in the Jobs tab, the same). */
  cancelSignoff(check: SignoffCheck) {
    const id = signoffJobs.get(check);
    if (id) cancelJob(id);
  },

  clearSignoff() {
    set({ signoff: {} });
  },

  /** Extracts parasitics and stores the result as the cell's "extracted" view. */
  async extractPexToCellView(): Promise<void> {
    const layout = currentLayout();
    if (!layout) return;
    try {
      const { circuit, cell, env } = schematicCircuit();
      const ports = cellPorts(cell).map((p) => p.name);
      const pex = await extractPex(circuit, layout, env.pdk, { ports: ports.length ? ports : undefined, name: pexName(cell) });
      if (useApp.getState().cellId !== cell.id) return;
      const view: CellView = { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: pex.spice, subckt: pex.name };
      const views = [...(cell.views ?? []).filter((v) => v.id !== "extracted"), view];
      actions.setCellViews(views);
      set({ pex, drawer: "pex", drawerOpen: true });
      actions.toast(`Extracted ${pex.stats.resistors} R and ${pex.stats.capacitors} C into the "${view.name}" view.`);
    } catch (e) {
      fail(e);
    }
  },

  /**
   * Runs the cell's specs on the schematic and again with the extracted layout in place of its
   * devices (back-annotated), and shows the two side by side.
   */
  async runSpecsPostLayout() {
    const prep = await postLayoutPrep();
    if (!prep) return;
    set({ postLayoutBusy: true });
    try {
      const pre = clean(await prep.measure(null));
      const post = clean(await prep.measure(backAnnotate(prep.circuit, prep.pex)));
      layoutActions.setMetrics(pre, post);
      set({ drawer: "pex", drawerOpen: true });
      actions.toast(get().prePost?.summary ?? "Post-layout specs measured.");
    } catch (e) {
      fail(e);
    } finally {
      set({ postLayoutBusy: false });
    }
  },

  /** Ranks the nets by how much their parasitics alone move the specs (one run per net). */
  async rankPexNets(limit = 6) {
    const prep = await postLayoutPrep();
    if (!prep) return;
    const cellId = prep.cell.id;
    set({ pexRank: { cellId, running: true, done: 0, total: Math.min(limit, prep.pex.nets.length) + 1, pre: {}, rows: [] } });
    try {
      const r = await rankParasiticNets({
        circuit: prep.circuit,
        pex: prep.pex,
        pdk: prep.env.pdk,
        limit,
        measure: (c) => prep.measure(c),
        cancelled: () => get().pexRank?.cellId !== cellId || !get().pexRank?.running,
        onProgress: (done, total) => set((s) => ({ pexRank: s.pexRank && s.pexRank.cellId === cellId ? { ...s.pexRank, done, total } : s.pexRank })),
      });
      set({ pexRank: { cellId, running: false, done: r.rows.length + 1, total: r.rows.length + 1, pre: r.pre, rows: r.rows } });
    } catch (e) {
      set({ pexRank: null });
      fail(e);
    }
  },

  stopPexRank() {
    const r = get().pexRank;
    if (r?.running) set({ pexRank: { ...r, running: false } });
  },

  /** Reads an external PEX SPICE file (Magic, KLayout, ...) and reports its parasitics. */
  async importPexSpice() {
    const s = useApp.getState();
    const file = await (await backend()).pickTextFile("Import a post-layout SPICE netlist", s.dir ?? undefined);
    if (!file) return;
    set({ pexImported: { name: file.name, stats: parsePexStats(file.text) }, drawer: "pex", drawerOpen: true });
  },

  /** Store the current spec results (nominal run) as the pre- or post-layout figures. */
  captureMetrics(which: "pre" | "post") {
    const m = specMetrics();
    if (!m) {
      actions.toast("Run the specs first: the nominal run's measurements are used.");
      return;
    }
    set(which === "pre" ? { preMetrics: m } : { postMetrics: m });
    const s = get();
    if (s.preMetrics && s.postMetrics) set({ prePost: comparePrePost(s.preMetrics, s.postMetrics) });
  },

  setMetrics(pre: Record<string, number> | null, post: Record<string, number> | null) {
    set({ preMetrics: pre, postMetrics: post, prePost: pre && post ? comparePrePost(pre, post) : null });
  },

  exportGdsBytes(): Uint8Array | null {
    const layout = currentLayout();
    // The PDK's real mask layers and datatypes; generic numbers only when the package has no layer map.
    return layout ? exportGds(layout, { pdk: derived()?.env.pdk }) : null;
  },

  async downloadGds() {
    const layout = currentLayout();
    if (!layout) return;
    let bytes: Uint8Array | null;
    try {
      await loadFoundryCells(layout, derived()?.env.pdk.id);
      bytes = layoutActions.exportGdsBytes();
    } catch (e) {
      actions.toast(`${(e as Error).message}`);
      return;
    }
    if (!bytes) return;
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${layout.name}.gds`, bytes, s.dir ?? undefined)) actions.toast(`Saved ${layout.name}.gds (${(bytes.length / 1024).toFixed(1)} KiB).`);
  },

  /** The layout as OASIS: the same cells, mask layers and placements as the GDSII, smaller. */
  async downloadOasis() {
    const layout = currentLayout();
    if (!layout) return;
    let bytes: Uint8Array;
    try {
      await loadFoundryCells(layout, derived()?.env.pdk.id);
      bytes = exportOasis(layout, { pdk: derived()?.env.pdk });
    } catch (e) {
      actions.toast(`${(e as Error).message}`);
      return;
    }
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${layout.name}.oas`, bytes, s.dir ?? undefined)) actions.toast(`Saved ${layout.name}.oas (${(bytes.length / 1024).toFixed(1)} KiB).`);
  },

  /** Puts an imported layout (core/gds-import.ts) in place of the open cell's, as one undoable step, and checks it. */
  importLayout(layout: LayoutCell) {
    putLayout(layout);
    set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    layoutActions.runDrcNow();
  },

  clearError() {
    set({ error: null });
  },

  // ---------- hierarchy ----------

  /** Selects a placed sub-cell (null clears it); `add` (Shift+click) adds it to the selection, or takes it out. */
  selectRef(id: string | null, add = false) {
    if (id && add) {
      const now = selectedRefIds();
      const refs = now.includes(id) ? now.filter((x) => x !== id) : [...now, id];
      const selected = get().selected;
      set({ selectedRef: refs.includes(id) ? id : refs[refs.length - 1] ?? null, selectedRefs: refs, refsWith: selected });
      return;
    }
    const selected: string[] = id ? [] : get().selected;
    set({ selectedRef: id, selectedRefs: id ? [id] : [], refsWith: selected, ...(id ? { selected, selectedInstance: null } : {}) });
  },

  setPadRingOpen(open: boolean, mode?: "io" | "rf" | "harness") {
    if (open && !currentLayout()) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then put the pad ring around it.");
      return;
    }
    const l = currentLayout();
    set({ padRingOpen: open, ...(open ? { padRingMode: mode ?? (l?.rfProbe ? "rf" : l?.harness ? "harness" : "io") } : {}) });
  },

  /**
   * Puts the package's I/O pad ring (and seal ring) around this cell's core layout as one
   * undoable step: the chip becomes the cell's layout. Again on a chip regenerates it around its core.
   */
  generatePadRing(opts: PadRingOptions) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      const r = generatePadRingCore(l.rfProbe ? removeRfProbeFrameCore(l) : chipCore(l), pdk, opts);
      const d = r.die;
      message = [`Pad ring: ${(d.x2 - d.x1) / 1000} × ${(d.y2 - d.y1) / 1000} µm die, ${r.layout.chip?.pads.length ?? 0} pads${r.layout.chip?.sealRing ? " and a seal ring" : ""}. Run DRC and LVS (Verify), then the foundry decks.`, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Removes the pad ring and seal ring: the core is the cell's layout again (undoable). */
  removePadRing() {
    const l = currentLayout();
    if (!l?.chip) {
      actions.toast("This layout has no pad ring. Use Pad Ring to add one.");
      return;
    }
    if (applyEdit((x) => removePadRingCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Removed the pad ring and seal ring; the core is this cell's layout again. Undo puts them back.");
    }
  },

  /**
   * Places this cell's core in a shuttle's user area the package declares (core/harness.ts) as
   * one undoable step: the area with its pin frame, the wiring and the core becomes the cell's
   * layout. Again on a harnessed layout places its core afresh.
   */
  placeInHarness(opts: HarnessOptions) {
    let circuit: ReturnType<typeof schematicCircuit>["circuit"];
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      ({ circuit, env: { pdk } } = schematicCircuit());
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      if (l.chip) throw new Error("This layout has a pad ring, and the shuttle provides the pads. Remove the pad ring first (Pad Ring, Remove), then place the core in the harness.");
      const core = addSupplyPins(harnessCore(l.rfProbe ? removeRfProbeFrameCore(l) : l), supplyNets(circuit)).layout;
      const r = placeInHarnessCore(core, pdk, opts);
      const h = r.layout.harness!;
      const n = Object.keys(h.connections).length;
      // The notes (the template, unwired pins, the shuttle's own rules) are long; the toast keeps what to do next.
      message = `${h.label}: ${n} pin${n === 1 ? "" : "s"} wired to the core, supplies brought out as ${h.stripes?.length ? `${h.stripes.map((s) => s.net).join(" and ")} stripes` : Object.keys(h.power).join(" and ") || "nothing (choose them in the form)"}${h.tied?.length ? `, ${h.tied.length} unused outputs tied off` : ""}. ${h.stripes?.length ? "" : "Draw the power stripes the shuttle asks for, then "}Run DRC and LVS (Verify) and the foundry decks, then export the tapeout bundle and run the shuttle's own precheck on it.`;
      void r.notes;
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Takes the core out of its harness: the core is the cell's layout again (undoable). */
  removeHarness() {
    const l = currentLayout();
    if (!l?.harness) {
      actions.toast("This layout is not placed in a harness. Use Pad Ring, Shuttle Harness to place it.");
      return;
    }
    if (applyEdit((x) => harnessCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Took the core out of the harness; it is this cell's layout again. Undo puts it back.");
    }
  },

  /**
   * Puts RF probe pads (GSG or GSGSG) around this cell's core layout as one undoable step: the
   * frame with the core placed in it becomes the cell's layout. Again on a frame redraws it.
   */
  generateRfProbeFrame(opts: RfProbeFrameOptions) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      if (l.chip) throw new Error("This layout has an I/O pad ring. Remove it first (Pad Ring, Remove), then put the RF probe frame around the core.");
      if (l.harness) throw new Error(`This layout is placed in the ${l.harness.label}. Take the core out first (Pad Ring, Shuttle Harness, Remove), then put the RF probe frame around it.`);
      const r = generateRfProbeFrameCore(l.rfProbe ? removeRfProbeFrameCore(l) : l, pdk, opts);
      const f = r.layout.rfProbe!;
      message = [`RF probe frame: ${f.pattern}, ${f.pads.length} pads at ${f.pitch / 1000} µm pitch. Run DRC and LVS (Verify).`, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Removes the RF probe frame: the core is the cell's layout again (undoable). */
  removeRfProbeFrame() {
    const l = currentLayout();
    if (!l?.rfProbe) {
      actions.toast("This layout has no RF probe frame. Use Pad Ring → RF Probe Frame to add one.");
      return;
    }
    if (applyEdit((x) => removeRfProbeFrameCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Removed the RF probe frame; the core is this cell's layout again. Undo puts it back.");
    }
  },

  setRfOpen(open: boolean) {
    set({ rfOpen: open });
  },

  /**
   * Draws an RF device (spiral or symmetric inductor, transformer balun, CPW or microstrip line,
   * MOM capacitor) and places it in this cell's layout to the right of what is there, as one
   * undoable step; in a cell with no layout yet, the device becomes its layout.
   */
  insertRfCell(req: RfCellRequest) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let built: ReturnType<typeof buildRfCell>;
    try {
      built = buildRfCell(pdk, req);
    } catch (e) {
      fail(e);
      return false;
    }
    const cell = currentCell();
    const here = currentLayout();
    if (!here || (!here.shapes.length && !here.refs?.length && !here.devices.length)) {
      if (!cell) return false;
      putLayout({ ...built.layout, name: cell.name });
      set({ rfOpen: false, selected: [], selectedInstance: null, selectedRef: null, lvs: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      if (get().liveDrc) layoutActions.runDrcNow();
      actions.toast(`${built.title} is this cell's layout: ${built.readout}. Its pins are ${built.layout.ports.join(", ")}.`);
      return true;
    }
    let placed = "";
    const ok = applyEdit((l) => {
      const taken = new Set([...(l.refs ?? []).map((r) => r.cell), ...Object.keys(l.library ?? {})]);
      let name = built.layout.name;
      for (let i = 2; taken.has(name) && JSON.stringify(l.library?.[name]) !== JSON.stringify(built.layout); i++) name = `${built.layout.name}_${i}`;
      const r = placeSubcell(l, { ...built.layout, name }, placementBeside(l, built.layout, 20 * l.lambda));
      placed = r.id;
      return r.layout;
    });
    if (!ok) return false;
    set({ rfOpen: false, selectedRef: placed, selected: [], selectedInstance: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(`Placed ${built.title} as ${placed}: ${built.readout}. Its pins join the nets of the same name; rename them in the placement (Inspector) and route to them.`);
    return true;
  },

  setPlaceOpen(open: boolean) {
    if (open && !currentLayout()) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then place other cells in it.");
      return;
    }
    set({ placeOpen: open });
  },

  /**
   * Places another cell's layout in this one, to the right of what is there (its own layout
   * when it has one here, else one generated from its schematic). Its pins join the nets of
   * the same name: draw the wires to them, and LVS checks it.
   */
  placeCell(cellId: string) {
    const app = useApp.getState();
    const child = app.project?.cells.find((c) => c.id === cellId);
    if (!child) return;
    if (cellId === app.cellId) {
      actions.toast("A cell cannot be placed inside itself. Pick another cell.");
      return;
    }
    let def = get().layouts[cellId];
    try {
      if (!def) {
        def = generateFor(child);
        set({ layouts: { ...get().layouts, [cellId]: def } });
        actions.setCellLayout(cellId, def);
      }
    } catch (e) {
      fail(new Error(`${child.name} has no layout yet and none could be generated: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    let placed = "";
    const ok = applyEdit((l) => {
      // A cell placed here already: another copy of the same version (Update placed cells brings in a newer one).
      const same = (l.refs ?? []).find((r) => placedCellId(currentCell(), r) === cellId);
      const use = same && l.library?.[same.cell] ? l.library[same.cell] : def!;
      const r = placeSubcell(l, use, placementBeside(l, use, 10 * l.lambda), { source: cellId });
      placed = r.id;
      return r.layout;
    });
    if (ok) {
      set({ selectedRef: placed, selected: [], selectedInstance: null, placeOpen: false, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast(`Placed ${child.name} as ${placed}. Its pins join the nets of the same name: route to them, then run LVS.`);
    }
  },

  /** Moves a placed sub-cell by (dx, dy) nm on the grid. */
  moveRef(id: string, dx: number, dy: number) {
    if (applyEdit((l) => moveRefCore(l, id, dx, dy), { select: "keep" })) set({ selectedRef: id });
  },

  /** Opens the selected placed sub-cell's own layout for editing; Return brings the edits back. */
  descend() {
    const layout = currentLayout();
    const id = get().selectedRef;
    const ref = id ? layout?.refs?.find((r) => r.id === id) : undefined;
    if (!layout || !ref) {
      actions.toast("Select a placed cell first (click its outline), then descend into it.");
      return;
    }
    const def = layout.library?.[ref.cell];
    if (def?.foundry) {
      const pdk = derived()?.env.pdk;
      if (!pdk) return;
      const f = def.foundry;
      // The foundry drew it: open its real geometry to look at, not to edit.
      void loadFoundryCells(layout, pdk.id)
        .then(() => {
          set({ foundryPeek: { ref: ref.id, cell: f.structure, label: f.label ?? f.structure, layout: foundryCellView(pdk, f) }, zoomRequest: { n: get().zoomRequest.n + 1 } });
          actions.toast(`${f.label ?? f.structure} is a fixed foundry cell: shown read-only. Move, turn or mirror ${ref.id} in the cell above; Return (Shift+X) goes back.`);
        })
        .catch(fail);
      return;
    }
    const target = placedCellId(currentCell(), ref);
    if (!target || !def || !useApp.getState().project?.cells.some((c) => c.id === target)) {
      actions.toast(`${ref.id} was not placed from a cell of this project, so there is no cell to open. Its layout can still be moved, turned and checked here.`);
      return;
    }
    // Edit the copy that is placed here; a layout of the cell made on its own is kept in its undo history.
    const own = get().layouts[target];
    if (!own || own.name !== def.name) putLayout(def, true, target);
    actions.descendBlock(target, ref.id);
    set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Goes back up to the cell this one was descended from, putting this cell's edited layout into every placement of it there. */
  returnUp() {
    if (get().foundryPeek) {
      set({ selectedRef: get().foundryPeek!.ref, foundryPeek: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      return;
    }
    const app = useApp.getState();
    const frame = app.hierarchyStack[app.hierarchyStack.length - 1];
    if (!frame) {
      actions.toast("This is the top cell: there is nothing to return to. Descend into a placed cell first (select it, then X).");
      return;
    }
    const child = get().layouts[app.cellId];
    const parent = get().layouts[frame.cellId];
    const parentCell = app.project?.cells.find((c) => c.id === frame.cellId);
    try {
      if (parent && child) {
        const next = withPlacedUpdated(parent, parentCell, app.cellId, child);
        if (next !== parent) putLayout(next, true, frame.cellId);
      }
    } catch (e) {
      fail(e);
      return;
    }
    actions.ascendHierarchy();
    set({ selected: [], selectedInstance: null, selectedRef: frame.instanceName, lvs: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Puts the current layout of every placed cell (as edited on its own) into this layout. */
  updatePlaced() {
    const layout = currentLayout();
    if (!layout?.refs?.length) {
      actions.toast("This layout places no other cells. Place one first (Layout, Place cell).");
      return;
    }
    const cell = currentCell();
    let changed = 0;
    applyEdit((l) => {
      let next = l;
      for (const id of new Set(l.refs!.map((r) => placedCellId(cell, r)).filter((x): x is string => !!x))) {
        const own = get().layouts[id];
        if (!own) continue;
        const after = withPlacedUpdated(next, cell, id, own);
        if (after !== next) changed++;
        next = after;
      }
      return next;
    }, { select: "keep" });
    actions.toast(changed ? `Updated ${changed} placed cell${changed > 1 ? "s" : ""}. Run LVS to check the connections.` : "Every placed cell already shows its current layout.");
  },

  // ---------- layer palette ----------

  /** Makes a layer's shapes pickable by clicks and area selects (or not: a locked layer is still drawn). */
  setLayerSelectable(layer: LayerName, on: boolean) {
    set({ selectable: { ...get().selectable, [layer]: on } });
  },

  /**
   * Shows a set of layers: every layer, the device layers (wells to contacts and metal 1), the
   * lower routing metals and their vias, or the top metals. `present` limits it to the layers
   * the PDK package has.
   */
  applyLayerPreset(preset: LayerPreset, present?: LayerName[]) {
    const has = (l: LayerName) => !present || present.includes(l);
    const devices = new Set<string>(["NWELL", "DIFF", "POLY", "NIMP", "PIMP", "CONT", "MET1", "RES", "DIODE", "BJT", "MIM", "GUARD"]);
    const routing = new Set<string>(["MET1", "VIA1", "MET2", "VIA2", "MET3"]);
    const top = new Set<string>(["MET4", "VIA4", "MET5", "TOPVIA1", "TOPMETAL1", "TOPVIA2", "TOPMETAL2", "VIA3", "MIM"]);
    const on = (l: LayerName) => (preset === "all" ? l !== "BOUNDARY" : preset === "devices" ? devices.has(l) : preset === "routing" ? routing.has(l) : top.has(l)) && has(l);
    const visible = Object.fromEntries(LAYERS.map((l) => [l.name, on(l.name)])) as Record<LayerName, boolean>;
    const metals = (["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"] as LayerName[]).filter((l) => visible[l]);
    const active = visible[get().activeLayer] ? get().activeLayer : metals[0] ?? get().activeLayer;
    set({ visible, activeLayer: active });
  },

  setUsedOnly(on: boolean) {
    set({ usedOnly: on });
  },

  // ---------- routing modes, snapping ----------

  setRouteMode(mode: RouteMode) {
    set({ routeMode: mode, tool: "route", draft: [] });
  },
  /** The next routing mode, round the list (ribbon). */
  cycleRouteMode() {
    const i = ROUTE_MODES.findIndex(([m]) => m === get().routeMode);
    layoutActions.setRouteMode(ROUTE_MODES[(i + 1) % ROUTE_MODES.length][0]);
  },
  /** Routes on the `index`-th metal of the package's stack (0 = metal 1), as keys 1–7 do. */
  setStackMetal(index: number) {
    const layout = currentLayout();
    const stack = layout ? routingStack(layout) : [];
    const layer = stack[index];
    if (!layer) {
      set({ error: `This PDK has ${stack.length || "no"} routing metal${stack.length === 1 ? "" : "s"}; pick one of metal 1 to ${stack.length || 1}.` });
      return;
    }
    layoutActions.setActiveLayer(layer);
  },
  setBusNets(text: string) {
    set({ busNets: text });
  },
  setShieldNet(net: string) {
    set({ shieldNet: net.trim() });
  },
  toggleSnap(mode: SnapMode) {
    set({ snap: { ...get().snap, [mode]: !get().snap[mode] } });
  },
  setDrd(on: boolean) {
    set({ drd: on });
  },
  setEip(on: boolean) {
    set({ eip: on });
  },
  setRenderer(r: "auto" | "canvas") {
    set({ renderer: r });
  },

  /** Routes `net` from `from` to `to` with the A* router and commits it as one undo step, or says why it cannot. */
  assistedRoute(from: LayoutPt, to: LayoutPt, net?: string): boolean {
    const layout = currentLayout();
    if (!layout) return false;
    const start = layerAndNetAt(layout, from), end = layerAndNetAt(layout, to);
    const name = net || start.net || end.net || "";
    const r = assistRoute(layout, { net: name, from, to, startLayer: start.layer ?? get().activeLayer, endLayer: end.layer ?? get().activeLayer });
    if (!r.ok) {
      fail(new Error(r.message));
      return false;
    }
    applyEdit((l) => applyRouteSegments(l, r.segments), { select: "keep" });
    actions.toast(r.message);
    return true;
  },

  /**
   * Draws the analog route modes along a centre line: a differential pair (the net at the start
   * and its partner from the constraints), a bus (the Bus field's nets), or a route with its
   * mirror image on the partner net (Symmetric). One undo step.
   */
  routeAlong(points: LayoutPt[], layer: LayerName = get().activeLayer, startNet = "", startLayer?: LayerName) {
    const layout = currentLayout();
    if (!layout || points.length < 2) return;
    const mode = get().routeMode;
    try {
      if (mode === "diffpair") {
        const net = startNet || layerAndNetAt(layout, points[0]).net || "";
        const partner = net ? partnerNetOf(layout, net) : undefined;
        if (!net || !partner) throw new Error(`Start the pair on a wire of one of its nets${net ? ` (${net} has no partner)` : ""}: give it a net constraint with the diff-pair role and its partner net (Inspector, Constraints).`);
        const dp = routeDiffPair(layout, { netA: net, netB: partner, points, layer, ...(startLayer && startLayer !== layer ? { startLayer } : {}) });
        applyEdit((l) => applyRouteSegments(l, dp.segments), { select: "keep" });
        actions.toast(`Routed ${net} / ${partner} as a pair, ${(dp.pitch / 1000).toFixed(3)} µm apart${dp.mismatchNm ? `; ${(dp.mismatchNm / 1000).toFixed(3)} µm length mismatch from the turns` : ", lengths matched"}.`);
      } else if (mode === "bus") {
        const nets = get().busNets.split(/[\s,]+/).filter(Boolean);
        const bus = routeBus(layout, { nets, points, layer });
        applyEdit((l) => applyRouteSegments(l, bus.segments), { select: "keep" });
        actions.toast(`Routed a ${nets.length}-net bus at a ${(bus.pitch / 1000).toFixed(3)} µm pitch.`);
      }
    } catch (e) {
      fail(e);
    }
  },

  /** Commits a hand-drawn route and, in Symmetric mode, its mirror image on the partner net. */
  commitSymmetric(segments: RouteSegmentOptions[]) {
    const layout = currentLayout();
    if (!layout || !segments.length) return;
    const sym = (layout.layoutConstraints ?? []).find((c): c is SymmetryConstraint => c.kind === "symmetry");
    if (!sym) {
      fail(new Error("Symmetric routing mirrors across a symmetry constraint's axis. Add one (Inspector, Constraints, Symmetry) with the device pairs, then route one side."));
      return;
    }
    try {
      const axis = symmetryAxisOf(layout, sym);
      const mirrored = mirrorRouteSegments(segments, axis, partnerNets(layout, sym));
      applyEdit((l) => applyRouteSegments(l, [...segments, ...mirrored]), { select: "keep" });
      actions.toast(`Routed ${segments[0].net || "the net"} and its mirror image ${mirrored[0].net || ""} across the ${sym.axis} axis.`);
    } catch (e) {
      fail(e);
    }
  },

  /** Shields the net of the wire under a point with the shield net (Shield mode). */
  shieldAt(p: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const { net } = layerAndNetAt(layout, p);
    const nc = (layout.layoutConstraints ?? []).find((c) => c.kind === "net" && c.net === net);
    const shieldNet = (nc && nc.kind === "net" ? nc.shieldNet : undefined) || get().shieldNet;
    let message = "";
    const ok = applyEdit((l) => {
      const r = addShielding(l, { net: net ?? "", shieldNet, coaxial: false });
      message = r.message;
      return r;
    });
    if (ok) actions.toast(message);
  },

  // ---------- copy, paste, merge, chop ----------

  copySelection() {
    const layout = currentLayout();
    if (!layout) return;
    try {
      const clip = copyShapes(layout, get().selected);
      set({ clipboard: clip });
      actions.toast(`Copied ${clip.shapes.length} shape${clip.shapes.length === 1 ? "" : "s"}. Ctrl+V pastes them at the cursor.`);
    } catch (e) {
      fail(e);
    }
  },

  /** Pastes the copied shapes with their lower-left corner at `at` (or beside the originals). */
  paste(at?: LayoutPt) {
    const clip = get().clipboard;
    if (!clip) {
      actions.toast("Nothing to paste. Select shapes and copy them (Ctrl+C) first.");
      return;
    }
    const layout = currentLayout();
    if (!layout) return;
    const p = at ?? { x: layout.bbox.x2 + 10 * layout.lambda, y: layout.bbox.y1 };
    applyEdit((l) => pasteShapes(l, clip, p));
  },

  /** Copies the selected shapes beside themselves (Ctrl+D). */
  duplicateSelection() {
    const ids = get().selected;
    applyEdit((l) => {
      const off = defaultDuplicateOffset(l, ids);
      return duplicateItems(l, ids, off.dx, off.dy);
    });
  },

  /** Merges the selected overlapping or touching shapes of each layer into clean rectangles. */
  mergeSelection() {
    let n = 0;
    if (applyEdit((l) => {
      const r = mergeShapes(l, get().selected);
      n = r.merged;
      return r;
    })) actions.toast(`Merged ${n} shapes.`);
  },

  /** Cuts a box out of the selected shapes (Chop). */
  chop(box: Box) {
    applyEdit((l) => chopShapes(l, get().selected, box));
  },

  // ---------- pins and labels ----------

  setPinText(text: string) {
    set({ pinText: text });
  },

  /** Places a pin over a dragged box on the active layer, named from the Pin / Label field or the net under it. */
  addPinBox(box: Box) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const name = get().pinText.trim() || layerAndNetAt(layout, { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 }, [layer]).net || "";
    if (!name) {
      actions.toast("Type the pin's name in the Pin / Label field (toolbar), then drag its box over the metal.");
      return;
    }
    if (applyEdit((l) => addPinCore(l, { name, layer, ...box }), { select: "keep" })) set({ selectedPin: { kind: "pin", index: (currentLayout()?.pins.length ?? 1) - 1 } });
  },

  /** Places a net label at a point on the active layer (a click with the Pin / Label tool). */
  addLabelAt(p: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const hit = pinOrLabelAt(layout, p, 3 * layout.lambda);
    if (hit) {
      set({ selectedPin: hit, selected: [], selectedInstance: null, selectedRef: null });
      return;
    }
    const text = get().pinText.trim();
    if (!text) {
      actions.toast("Type the label's text in the Pin / Label field (toolbar), then click on the metal it names. Drag to place a pin instead.");
      return;
    }
    if (applyEdit((l) => addLabelCore(l, { text, layer: get().activeLayer, x: p.x, y: p.y }), { select: "keep" })) set({ selectedPin: { kind: "label", index: (currentLayout()?.labels.length ?? 1) - 1 } });
  },

  selectPin(sel: { kind: "pin" | "label"; index: number } | null) {
    set({ selectedPin: sel, ...(sel ? { selected: [], selectedInstance: null, selectedRef: null } : {}) });
  },

  updatePin(index: number, patch: Parameters<typeof updatePinCore>[2]) {
    applyEdit((l) => updatePinCore(l, index, patch), { select: "keep" });
  },
  updateLabel(index: number, patch: Parameters<typeof updateLabelCore>[2]) {
    applyEdit((l) => updateLabelCore(l, index, patch), { select: "keep" });
  },
  deletePin(index: number) {
    if (applyEdit((l) => deletePinCore(l, index), { select: "keep" })) set({ selectedPin: null });
  },
  deleteLabel(index: number) {
    if (applyEdit((l) => deleteLabelCore(l, index), { select: "keep" })) set({ selectedPin: null });
  },

  // ---------- mark net ----------

  /** Marks the net under a point (Shift keeps the others marked); clicking a marked net unmarks it. */
  markNetAt(p: LayoutPt, add = false) {
    const layout = currentLayout();
    if (!layout) return;
    const m = markNet(layout, p, layoutExtraction(layout).ex);
    if (!m) {
      if (!add) set({ marked: [] });
      return;
    }
    layoutActions.markNetByName(m.net, add);
    if (m.open) actions.toast(`${m.net} is open: ${m.islands.length} separate pieces carry its name (dashed). Connect them.`);
    else if (m.shortedWith.length) actions.toast(`${m.net} is shorted to ${m.shortedWith.join(", ")}: the marked geometry joins them.`);
  },

  markNetByName(net: string, add = false) {
    const cur = get().marked;
    if (cur.some((m) => m.net === net)) {
      set({ marked: cur.filter((m) => m.net !== net) });
      return;
    }
    const keep = add ? cur : [];
    const used = new Set(keep.map((m) => m.color));
    const color = MARK_COLORS.find((c) => !used.has(c)) ?? MARK_COLORS[keep.length % MARK_COLORS.length];
    set({ marked: [...keep, { net, color }] });
  },

  clearMarkedNets() {
    if (get().marked.length) set({ marked: [] });
  },
};
