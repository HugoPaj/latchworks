// Layout workspace state: the store's shape (`LayoutState`), its types and constants, the
// initial state and the zustand store itself (`useLayout`, with `get` and `set` for the other
// modules of layout-store/). Import from model/layout-store.ts, never from this file.

import { create } from "zustand";
import { LAYERS, type Box, type DrcViolation, type Wiring, type LayerName, type LayoutCell, type LvsReport, type Floorplan } from "../../../../core/layout.ts";
import { type LayoutClipboard } from "../../../../core/layout-edit.ts";
import type { LayoutAnalysis } from "../layout-worker-protocol.ts";
import { type SignoffCheck, type SignoffReport } from "../../../../core/signoff.ts";
import { type NetImpactRow, type PexResult, type PexStats, type PrePostComparison } from "../../../../core/pex.ts";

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
  /** Draw the devices the package names a foundry PCell for with it (core/pcell.ts; through the backend), else Latchworks' own. */
  pcells?: boolean;
  /** How Generate places the devices: one row, PMOS over NMOS, or mirrored about a centre line; unset, mirrored when the cell has a vertical symmetry constraint, else one row. */
  floorplan?: Floorplan;
}

export interface LayoutState {
  /** Layout of each schematic cell, by cell id. */
  layouts: Record<string, LayoutCell>;
  /** Undo history of manual edits, per cell (bounded by layout-history.ts: 50 steps, and a shape budget across cells). */
  past: Record<string, LayoutCell[]>;
  /** Redo history of undone edits, per cell (bounded with `past`). */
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
  pexRank: { cellId: string; running: boolean; done: number; total: number; pre: Record<string, number>; devices?: Pick<NetImpactRow, "values" | "worstPct" | "worstSpec">; rows: NetImpactRow[] } | null;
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

export const initialLayoutState = (): LayoutState => ({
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

export const get = useLayout.getState;
export const set = useLayout.setState;

/**
 * Where the pointer is over the layout canvas, in nm (null when it is off the canvas). Kept
 * outside the store so moving the mouse does not re-render; Ctrl+V pastes there.
 */
export const layoutPointer: { at: LayoutPt | null } = { at: null };
