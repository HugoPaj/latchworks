// Core layout data model, layer definitions, design rules, and rule derivation.
// Pure: PDK-agnostic, shared by geometry, extraction, DRC, LVS, GDS, and UI.

import type { GdsCell } from "./gds.ts";
import type { DeviceInstance } from "./netlist.ts";
import type { DeviceKind, Pdk, PdkDevice, PinRole } from "./pdk.ts";

// ---------- layers ----------

export type LayerName =
  | "NWELL"
  | "DIFF"
  | "POLY"
  | "NIMP"
  | "PIMP"
  | "CONT"
  | "MET1"
  | "VIA1"
  | "MET2"
  | "VIA2"
  | "MET3"
  | "VIA3"
  | "MET4"
  | "VIA4"
  | "MET5"
  | "TOPVIA1"
  | "TOPMETAL1"
  | "TOPVIA2"
  | "TOPMETAL2"
  | "MIM"
  | "RES"
  | "GUARD"
  | "DIODE"
  | "BJT"
  | "IND"
  | "BOUNDARY";

export type LayerKind = "well" | "diff" | "poly" | "implant" | "cut" | "metal" | "marker";

export interface LayerDef {
  name: LayerName;
  label: string;
  kind: LayerKind;
  /** GDS layer / datatype of drawn shapes. */
  gds: { layer: number; datatype: number };
  /** Datatype of pin shapes and texttype of labels on this layer. */
  pinDatatype: number;
  textType: number;
  /** Display colour (CSS). */
  color: string;
  /** Typical parasitics: sheet resistance (ohm/sq), area cap (aF/um^2), fringe cap (aF/um), coupling cap (aF/um at min spacing). */
  sheetRes?: number;
  areaCap?: number;
  fringeCap?: number;
  couplingCap?: number;
  /** Cut layers: resistance per cut (ohm). */
  cutRes?: number;
}

/**
 * The layout layers. The GDS numbers here are placeholders for a PDK package without a
 * `layout` section; with one, `maskLayer` gives the real mask layer of every shape.
 */
export const LAYERS: LayerDef[] = [
  { name: "NWELL", label: "N-well", kind: "well", gds: { layer: 1, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#8fb3d9" },
  { name: "DIFF", label: "Diffusion", kind: "diff", gds: { layer: 2, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#3fae5a", sheetRes: 8, areaCap: 1000 },
  { name: "POLY", label: "Poly", kind: "poly", gds: { layer: 3, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#d6453d", sheetRes: 8, areaCap: 100, fringeCap: 40, couplingCap: 60 },
  { name: "NIMP", label: "N+ implant", kind: "implant", gds: { layer: 4, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#b9d47a" },
  { name: "PIMP", label: "P+ implant", kind: "implant", gds: { layer: 5, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#e2b26b" },
  { name: "CONT", label: "Contact", kind: "cut", gds: { layer: 6, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#1c1c1c", cutRes: 15 },
  { name: "MET1", label: "Metal 1", kind: "metal", gds: { layer: 7, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#4f7bd5", sheetRes: 0.125, areaCap: 30, fringeCap: 40, couplingCap: 80 },
  { name: "VIA1", label: "Via 1", kind: "cut", gds: { layer: 8, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#6b2fa0", cutRes: 5 },
  { name: "MET2", label: "Metal 2", kind: "metal", gds: { layer: 9, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#c34fd5", sheetRes: 0.125, areaCap: 17, fringeCap: 35, couplingCap: 80 },
  { name: "VIA2", label: "Via 2", kind: "cut", gds: { layer: 10, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#2f6ba0", cutRes: 4 },
  { name: "MET3", label: "Metal 3", kind: "metal", gds: { layer: 11, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#25a5a8", sheetRes: 0.05, areaCap: 12, fringeCap: 30, couplingCap: 80 },
  { name: "VIA3", label: "Via 3", kind: "cut", gds: { layer: 17, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#3d85c6", cutRes: 4 },
  { name: "MET4", label: "Metal 4", kind: "metal", gds: { layer: 18, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#5e9e4f", sheetRes: 0.05, areaCap: 10, fringeCap: 28, couplingCap: 75 },
  { name: "VIA4", label: "Via 4", kind: "cut", gds: { layer: 19, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#76a5af", cutRes: 3 },
  { name: "MET5", label: "Metal 5", kind: "metal", gds: { layer: 20, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#d99438", sheetRes: 0.04, areaCap: 9, fringeCap: 25, couplingCap: 70 },
  { name: "TOPVIA1", label: "Top Via 1", kind: "cut", gds: { layer: 21, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#8e7cc3", cutRes: 2 },
  { name: "TOPMETAL1", label: "Top Metal 1", kind: "metal", gds: { layer: 22, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#e06666", sheetRes: 0.025, areaCap: 8, fringeCap: 24, couplingCap: 65 },
  { name: "TOPVIA2", label: "Top Via 2", kind: "cut", gds: { layer: 23, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#674ea7", cutRes: 1.5 },
  { name: "TOPMETAL2", label: "Top Metal 2", kind: "metal", gds: { layer: 24, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#f6b26b", sheetRes: 0.015, areaCap: 7, fringeCap: 22, couplingCap: 60 },
  { name: "MIM", label: "MIM cap", kind: "marker", gds: { layer: 12, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#e07fb0" },
  { name: "RES", label: "Resistor marker", kind: "marker", gds: { layer: 13, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#f0d24a" },
  { name: "GUARD", label: "Guard ring marker", kind: "marker", gds: { layer: 14, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#9aa0a6" },
  { name: "DIODE", label: "Diode marker", kind: "marker", gds: { layer: 15, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#ff8f40" },
  { name: "BJT", label: "Bipolar marker", kind: "marker", gds: { layer: 16, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#a07850" },
  { name: "IND", label: "Inductor marker", kind: "marker", gds: { layer: 25, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#c9a0dc" },
  { name: "BOUNDARY", label: "Cell boundary", kind: "marker", gds: { layer: 235, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#777777" },
];

/** The largest die side taken, in µm: a reticle field is at most 26 × 33 mm. */
export const MAX_DIE_UM = 30_000;

/** Why a die (nm) cannot be a chip's, with what to give instead; null when it can. */
export function dieSizeProblem(widthNm: number, heightNm: number = widthNm): string | null {
  const ok = (v: number) => Number.isFinite(v) && v > 0 && v <= MAX_DIE_UM * 1000;
  if (ok(widthNm) && ok(heightNm)) return null;
  const um = (v: number) => `${v / 1000}`;
  const size = !Number.isFinite(widthNm) || !Number.isFinite(heightNm) ? "That" : `A ${widthNm === heightNm ? `${um(widthNm)} µm` : `${um(widthNm)} × ${um(heightNm)} µm`}`;
  return `${size} die is not one a chip can have: give each side above 0 and at most ${MAX_DIE_UM} µm (a reticle field is at most 26 × 33 mm).`;
}

/** Why a drawn area (a core, a chip's boundary) is larger than any die, with what to do; null when it is not. */
export function oversizeProblem(name: string, b: Box): string | null {
  const w = b.x2 - b.x1, h = b.y2 - b.y1, lim = MAX_DIE_UM * 1000;
  if (Number.isFinite(w) && Number.isFinite(h) && w <= lim && h <= lim) return null;
  const um = (v: number) => (Number.isFinite(v) ? `${Math.round(v / 1000)} µm` : "endless");
  return `${name} is ${um(w)} × ${um(h)}, larger than any die (at most ${MAX_DIE_UM} µm a side): remove the oversized BOUNDARY or shape from its layout, then try again.`;
}

/** The most cuts one via array or cut-filled rectangle draws (a 20 µm strap crossing takes a few thousand). */
export const MAX_CUTS = 250_000;

/** Why an array of nx × ny cuts is not drawn (more than MAX_CUTS, or a side with no end), with what to do; null when it is. */
export function cutCountProblem(nx: number, ny: number): string | null {
  if (nx * ny <= MAX_CUTS) return null;
  const n = Number.isFinite(nx * ny) ? Math.round(nx * ny).toLocaleString("en-US") : "endless";
  return `That would be ${n} cuts in one array (at most ${MAX_CUTS.toLocaleString("en-US")}): draw a smaller cut area or a narrower wire.`;
}

/** Why a point (nm) is not on any chip: past `MAX_DIE_UM` from the origin, or not a number; null when it is. */
export function pointExtentProblem(name: string, p: { x: number; y: number }): string | null {
  const lim = MAX_DIE_UM * 1000;
  if ([p.x, p.y].every((v) => Number.isFinite(v) && Math.abs(v) <= lim)) return null;
  const um = (v: number) => (Number.isFinite(v) ? `${Math.round(v / 1000)}` : String(v));
  return `${name} (${um(p.x)}, ${um(p.y)}) µm is past any die (at most ${MAX_DIE_UM} µm from the origin): give a point on the chip.`;
}

/** Why an edited layout cannot be kept: drawn past any die (a move or a point of 1e300 µm), with what to do; null when it can. */
export function layoutExtentProblem(layout: { bbox: Box; labels?: { x: number; y: number }[]; pins?: Box[] }): string | null {
  const lim = MAX_DIE_UM * 1000;
  const on = (v: number) => Number.isFinite(v) && Math.abs(v) <= lim;
  // Labels and pins too: neither moves the bbox, and the DRC and extraction step over them alike.
  const far = layout.labels?.find((l) => !on(l.x) || !on(l.y));
  const farPin = layout.pins?.find((p) => ![p.x1, p.y1, p.x2, p.y2].every(on));
  const b = far ? { x1: far.x, y1: far.y, x2: far.x, y2: far.y } : farPin ?? layout.bbox;
  if ([b.x1, b.y1, b.x2, b.y2].every(on)) return null;
  const um = (v: number) => (Number.isFinite(v) ? `${Math.round(v / 1000)}` : String(v));
  return `That would put the layout at (${um(b.x1)}, ${um(b.y1)}) to (${um(b.x2)}, ${um(b.y2)}) µm, past any die (at most ${MAX_DIE_UM} µm from the origin): give a smaller move or points nearer the cell.`;
}

export const LAYER: Record<LayerName, LayerDef> = Object.fromEntries(LAYERS.map((l) => [l.name, l])) as Record<LayerName, LayerDef>;

export const CONDUCTORS: LayerName[] = [
  "NWELL",
  "DIFF",
  "POLY",
  "MET1",
  "MET2",
  "MET3",
  "MET4",
  "MET5",
  "TOPMETAL1",
  "TOPMETAL2",
];

export const METAL_STACK: LayerName[] = [
  "MET1",
  "MET2",
  "MET3",
  "MET4",
  "MET5",
  "TOPMETAL1",
  "TOPMETAL2",
];

export const ROUTING: LayerName[] = ["POLY", ...METAL_STACK];

export const ROUTING_LAYERS = ROUTING;

export const CUT_LINKS: [LayerName, LayerName[]][] = [
  ["CONT", ["MET1", "DIFF", "POLY"]],
  ["VIA1", ["MET1", "MET2"]],
  ["VIA2", ["MET2", "MET3"]],
  ["VIA3", ["MET3", "MET4"]],
  ["VIA4", ["MET4", "MET5"]],
  ["TOPVIA1", ["MET5", "TOPMETAL1"]],
  ["TOPVIA2", ["TOPMETAL1", "TOPMETAL2"]],
];

export const isLayer = (name: string): name is LayerName => name in LAYER;

// ---------- data model ----------

/** Coordinates are integer nanometres (1 database unit = 1 nm). */
export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface LayoutRect extends Box {
  id: string;
  layer: LayerName;
  /** The net the generator meant this shape to carry (used for display, DRC and flightlines). */
  net?: string;
  /** The schematic device this shape belongs to. */
  device?: string;
  /**
   * The placement (`LayoutRef.id`) whose access wiring this is (a hardened macro's pin hookups,
   * `hookUpMacro`): drawn again when the placement moves, turns or is renamed, removed with it.
   */
  owner?: string;
  /**
   * "keepout": the region of a fixed foundry cell (`LayoutCell.foundry`) on this layer that other
   * shapes stay out of; not a conductor, never exported. "pin": where a foundry cell's terminal
   * can be reached (a piece of the foundry's own metal); a conductor for extraction, never exported.
   */
  role?: "channel" | "sd" | "gate" | "bar" | "contact" | "strap" | "rail" | "bus" | "riser" | "tap" | "implant" | "well" | "guard" | "dummy" | "body" | "head" | "plate" | "route" | "via" | "marker" | "user" | "cell" | "fill" | "keepout" | "pin";
  /**
   * A non-Manhattan polygon (45° or any angle): its ordered vertices in integer nm, not closed
   * (the last vertex joins the first). `x1..y2` stay its exact bounding box, so indexing,
   * hit-testing and every box-based pass keep working; GDS/OASIS write the true polygon, and
   * DRC and extraction see it as the rectangles inscribed in it (`rectilinearView`).
   */
  points?: [number, number][];
}

/** Shapes that stand in for a fixed foundry cell's geometry (its keep-out and pins): not drawn by us, never exported. */
export const isOpaqueShape = (s: Pick<LayoutRect, "role">) => s.role === "keepout" || s.role === "pin";

/**
 * A fixed ("opaque") foundry cell: its geometry is the foundry's own GDS structure, written
 * out unchanged; this library cell holds only its outline, keep-out and pins (from the PDK
 * package's `layout.cells`). The built-in checks treat it as a black box.
 */
export interface LayoutFoundry {
  /** Key of the package's `layout.cells`. */
  cell: string;
  /** The GDS file below the PDK's installed `tech` folder, and the structure in it. */
  file: string;
  structure: string;
  /** The PDK device it is (LVS sees one device of this model), when it is a device. */
  device?: string;
  kind?: DeviceKind;
  /** Pin name -> terminal role, for the device. */
  roles?: Record<string, PinRole>;
  /** Pins that are the substrate itself (a vertical PNP's collector): extraction joins them to it. */
  substratePins?: string[];
  /** What it is, for the panels ("SKY130 NPN 1 x 1 um, foundry cell"). */
  label?: string;
  /** Why the cell may only be placed upright, upside down or mirrored, never turned a quarter (`layout.cells.<id>.upright`). */
  upright?: string;
  /**
   * A cell drawn from the package's rules rather than read from a foundry file (a bond pad, a
   * seal ring): its geometry, on the foundry's mask layers. `file` is then empty.
   */
  drawn?: GdsCell;
  /** A foundry standard cell or hardened macro the LVS decks compare hierarchically, at transistor level (kept whole, never boxed). */
  hierarchicalLvs?: boolean;
  /**
   * A hardened digital macro of the project (`core/layout-macro.ts`): its content hash (the files
   * handed to the exporter must match it), the file key of its powered CDL for the LVS decks, and
   * its one supply and ground, and its signal pins' directions from the LEF (a pad plan gives a
   * port on a macro input a digital input pad).
   */
  macro?: { contentHash: string; cdl: string; powerNet: string; groundNet: string; pinDirections?: Record<string, "input" | "output" | "inout"> };
  /**
   * A cell a foundry PCell drew for this placement (`core/pcell.ts`): `file` is then the
   * project's `pcells/<device>-<key>.gds`. `params` are the device's own parameters it was drawn
   * at (w, l in µm), which extraction gives the device.
   */
  pcell?: { library: string; cell: string; key: string; libraryVersion: string };
  params?: Record<string, number>;
}

/** One box on a GDS layer the layout model does not draw (see `LayoutCell.extraGds`). */
export interface ExtraGdsShape extends Box {
  /** What it is ("DNWELL"), for the messages. */
  name: string;
  gds: [number, number];
  net?: string;
  /** A text, not a box (the box is its point): a device's recognition text read from a GDS (`deviceTextAt`). */
  text?: string;
}

/** One pad of a pad ring, as placed (`core/pad-ring.ts`). */
export interface ChipPad {
  /** Placement id of the pad cell ("PAD_S1"). */
  id: string;
  /** The package's pad kind ("analog", "vdd", ...). */
  kind: string;
  side: "S" | "E" | "N" | "W";
  /** The pad cell's pins and the chip's nets on them (rails, the core nets, the bond pad's net). */
  nets: Record<string, string>;
  /** The chip's terminal: the net on the bond pad. */
  bond: string;
}

/**
 * Set on a chip made by `generatePadRing`: the die, the core it was made around, the pads and
 * whether a seal ring was drawn. Density, fill, tapeout and LVS read it.
 */
/** A core placed in a shuttle's user area (`core/harness.ts`). */
export interface HarnessPlacement {
  /** Key of the package's `layout.harnesses`. */
  id: string;
  label: string;
  die: Box;
  /** Placement id of the core. */
  core: string;
  /** Harness pin -> the core net wired to it. */
  connections: Record<string, string>;
  /** Harness supply or ground net -> the core net brought out under that name. */
  power: Record<string, string>;
  /** The supply stripes drawn (the package's `stripes`): net and rectangle. */
  stripes?: { net: string; layer: LayerName; box: Box }[];
  /** Frame pins tied to a supply because the design leaves them unwired (the package's `tie`). */
  tied?: string[];
}

export interface ChipRing {
  die: Box;
  /** Placement id of the core. */
  core: string;
  /** The pad library (`layout.padRing.library`), when the chip has a pad ring. */
  library?: string;
  pads: ChipPad[];
  sealRing: boolean;
  /** The core's supply and ground nets the ring's core rails carry. */
  supply?: string;
  ground?: string;
  /** The net each of the ring's rails carries (rail name, as in `layout.padRing.rails` -> net). */
  rails?: Record<string, string>;
  /**
   * A core with more than one supply or ground domain: each domain, whether the ring's core
   * rail carries it, and the pads (placement ids) that bring it in.
   */
  domains?: { net: string; role: "supply" | "ground"; rail: boolean; pads: string[] }[];
}

/** A foundry cell as placed in a flattened layout (`flattenLayout` lists them in `LayoutCell.opaque`). */
export interface OpaqueInstance {
  /** Placement path: `Q1`, or `X1/Q1` inside a placed block. */
  id: string;
  /** The schematic device it realises (`LayoutRef.device`, path-prefixed like `id`). */
  tag: string;
  /** The placement names no schematic device (`tag` is its own id): one read from a GDS. */
  untagged?: true;
  foundry: LayoutFoundry;
  /** The composed placement (as a LayoutRef: mirror, then rotate, then move). */
  x: number;
  y: number;
  rot: RefRotation;
  mirror?: boolean;
  bbox: Box;
  pins: { name: string; net: string; layer: LayerName; box: Box }[];
}

export interface LayoutLabel {
  text: string;
  layer: LayerName;
  x: number;
  y: number;
}

export interface LayoutPin extends Box {
  name: string;
  net: string;
  layer: LayerName;
}

/** Where a device terminal can be reached (the top of its riser). */
export interface LayoutTerminal {
  device: string;
  pin: string;
  net: string;
  x: number;
  y: number;
  layer: LayerName;
}

/** A foundry device-flavor / marker layer box (such as thick-oxide or LVT/HVT) recovered from GDS/OASIS or layout. */
export interface LayoutMarker extends Box {
  name: string;
  gds?: [number, number];
}

export interface LayoutDevice {
  id: string;
  kind: DeviceKind;
  /** PDK device id. */
  device: string;
  /** Total width and length in micrometres (resistor/cap/diode: body size). */
  w: number;
  l: number;
  fingers: number;
  m: number;
  /** Device pin name -> net. */
  nets: Record<string, string>;
  bbox: Box;
  /** Common-centroid / interdigitated partner. */
  matchedWith?: string;
  dummies?: boolean;
  guardRing?: boolean;
  /**
   * Drawn as a placeholder although the package signs this device off: the instance's
   * parameters are not the ones its foundry cell was drawn with (`layout.cells.<id>.params`),
   * or one is a value the package withholds (`params.<name>.withheld`).
   */
  placeholder?: boolean;
  /** The modgen (matched group) this device is laid out in: its constraint id. Moves, turns and mirrors take the whole group. */
  modgen?: string;
  /**
   * Drawn as two mirrored halves either side of the symmetry's axis (`splitModgen`), its record's
   * box spanning both: an update in place cannot redraw it, only regenerating the cell.
   */
  split?: boolean;
  /** Rows (MOS) or legs (resistor) the device is folded into, when more than one. */
  folds?: number;
  /** Orientation the generator drew it in, when not R0. */
  orientation?: DeviceOrientation;
  /** RF MOS: gate contacts at both ends of the fingers (`doubleGateContact`). */
  doubleGateContact?: boolean;
}

// ---------- layout constraints (core/layout-constraints.ts checks them) ----------

/** How a matched group's units are arranged. */
export type ModgenPattern = "common-centroid-1d" | "common-centroid-2d" | "interdigitated";
export type DeviceOrientation = "R0" | "R90" | "R180" | "R270" | "MX" | "MY";

/** Devices laid out together as one modgen: interleaved fingers (MOS) or units (resistors, capacitors). */
export interface MatchedGroupConstraint {
  id: string;
  kind: "matched-group";
  devices: string[];
  pattern: ModgenPattern;
  dummies?: boolean;
  guardRing?: boolean;
}

/** Devices placed mirror-symmetrically about one axis (pairs either side, self-symmetric ones on it). */
export interface SymmetryConstraint {
  id: string;
  kind: "symmetry";
  axis: "vertical" | "horizontal";
  pairs: [string, string][];
  selfSymmetric?: string[];
}

/** Routing intent for one net. */
export interface NetConstraint {
  id: string;
  kind: "net";
  net: string;
  role?: "diff-pair" | "shielded" | "supply" | "clock";
  /** The other net of a differential pair. */
  partnerNet?: string;
  /**
   * Every routed wire of the net at least this wide (nm): the generator draws its channel track,
   * risers and cut arrays at this width, and the assisted router (`route_open`, `assist_route`)
   * routes it at this width, tapering where it leaves a narrower terminal. The check allows that
   * taper (`pinAccess`: at most twice this width long, or 2 µm).
   */
  minWidthNm?: number;
  /** The net its shield wires carry (usually ground). */
  shieldNet?: string;
}

/** Per-instance PCell overrides. */
export interface DeviceConstraint {
  id: string;
  kind: "device";
  device: string;
  dummies?: boolean;
  guardRing?: boolean;
  /** A well of its own (PMOS: never shared with a neighbour). */
  isolatedWell?: boolean;
  orientation?: DeviceOrientation;
  /** Rows (MOS: the fingers split over rows) or legs (resistor: a serpentine). The finger count stays. */
  folds?: number;
  /** RF MOS: gate contacts and a metal strap at both ends of the fingers (top and bottom), about a quarter of the gate resistance. */
  doubleGateContact?: boolean;
}

export type LayoutConstraint = MatchedGroupConstraint | SymmetryConstraint | NetConstraint | DeviceConstraint;

export interface LayoutCell {
  name: string;
  pdk: string;
  /** Scalable rule unit in nm. */
  lambda: number;
  shapes: LayoutRect[];
  labels: LayoutLabel[];
  pins: LayoutPin[];
  devices: LayoutDevice[];
  terminals: LayoutTerminal[];
  ports: string[];
  bbox: Box;
  rules: DrcRules;
  /** Things the generator could not lay out (ideal sources, behavioural models). */
  notes: string[];
  /** Device flavor marker regions (thick-oxide, LVT, HVT, dual-gate) when imported or annotated. */
  markers?: LayoutMarker[];
  /** Placed sub-cells (layout hierarchy); their definitions are in `library`. */
  refs?: LayoutRef[];
  /** Sub-cell definitions by name, for `refs`. Each is a whole layout cell (and may place others). */
  library?: Record<string, LayoutCell>;
  /** Set on a fixed foundry cell: its real geometry is the foundry's GDS structure (read-only). */
  foundry?: LayoutFoundry;
  /** Filled in by `flattenLayout`: every foundry cell placed anywhere below, with its placement. */
  opaque?: OpaqueInstance[];
  /** The whole chip around a core: its die, pad ring and seal ring (`core/pad-ring.ts`). */
  chip?: ChipRing;
  /** The constraints the layout was generated with (`core/layout-constraints.ts`). */
  layoutConstraints?: LayoutConstraint[];
  /** Set on a layout made by `generateRfProbeFrame` (`core/pad-ring-rf.ts`): the RF probe pads around a placed core. */
  rfProbe?: RfProbeFrameInfo;
  /** Set on a layout made by `placeInHarness` (`core/harness.ts`): the core placed in a shuttle's user area. */
  harness?: HarnessPlacement;
  /**
   * Set when the geometry only stands in for the real thing (the digital flow's abstract standard
   * cells): what it is. The tapeout precheck never passes such a layout.
   */
  abstract?: string;
  /**
   * Set on a standard cell or a hardened digital macro: the foundry LVS decks compare it
   * hierarchically at transistor level, its structure kept whole in their GDS (never flattened
   * into the parent, never a black box; `hierarchicalLvsStructures` in `core/signoff-job.ts`).
   */
  hierarchicalLvs?: boolean;
  /**
   * Mask shapes on layers the layout model has no name for, written as they are on their GDS layer
   * and datatype (a digital macro's deep N-well and isolated P-well marker); flattening carries them up.
   */
  extraGds?: ExtraGdsShape[];
}

/** One pad of an RF probe frame. */
export interface RfProbePad {
  side: "W" | "E" | "N" | "S";
  /** "G" ground, "S" RF signal, "DC" a DC supply or bias pad. */
  kind: "G" | "S" | "DC";
  net: string;
  box: Box;
}

/** The RF probe frame of a layout (GSG / GSGSG on West and East, DC pads on North and South). */
export interface RfProbeFrameInfo {
  /** Placement id of the core. */
  core: string;
  pattern: "GSG" | "GSGSG";
  pitch: number;
  padSize: number;
  ground: string;
  pads: RfProbePad[];
  /** Signal trace and ground ring widths, nm (left out by frames made before they were kept: the defaults). */
  trace?: number;
  ring?: number;
  /** The least core-to-pad distance asked for, nm (`gapUm`), when one was. */
  gap?: number;
}

/** Rotation of a placed sub-cell, degrees counter-clockwise (as GDS writes it). */
export type RefRotation = 0 | 90 | 180 | 270;

/**
 * A placed sub-cell. Its geometry is the library cell's, mirrored about the x axis when `mirror`
 * is set, then rotated by `rot`, then moved to (x, y): the order GDS uses for an SREF.
 */
export interface LayoutRef {
  /** Instance name; the schematic block instance it stands for (e.g. "X1") when generated from one. */
  id: string;
  /** Name of the cell in `library`. */
  cell: string;
  x: number;
  y: number;
  rot: RefRotation;
  mirror?: boolean;
  /**
   * The sub-cell's nets as the parent calls them (its ports, supplies and ground). A port left
   * out takes its name from what the parent connects to it; any other net of the sub-cell is
   * private and is called `<id>/<net>`.
   */
  nets?: Record<string, string>;
  /** The app's id of the project cell this sub-cell was made from (for descending into it). */
  source?: string;
  /** A placed foundry cell: the schematic device instance it realises (e.g. "Q1"); LVS names the device after it. */
  device?: string;
}

// ---------- design rules ----------

export interface EnclosureRule {
  inner: LayerName;
  /** The inner shape must be enclosed by the union of these layers by `value`. */
  outer: LayerName[];
  value: number;
  /** Needed on two opposite sides (a cut's larger "end" enclosure), when the PDK asks for one. */
  ends?: number;
  /** Only check inner shapes of this kind ("pmos": diffusion of a PMOS gate; "tap": well and substrate ties). */
  only?: "pmos" | "tap";
  /** Skip inner shapes of this kind ("tap": a contact on a tie, which a tie rule of its own checks). */
  except?: "tap";
  /** Only check inner shapes that overlap this layer (a contact on poly, a contact on diffusion). */
  where?: LayerName;
  /** Exempt an inner shape inside this marker layer that none of the outer layers touch (the foundry's own exception: an unimplanted Schottky anode). */
  bareIn?: LayerName;
  note: string;
}

export interface DrcRules {
  /** Routing unit in nm: generated cells put wires, pads and gaps on multiples of it. */
  lambda: number;
  minWidth: Partial<Record<LayerName, number>>;
  minSpacing: Partial<Record<LayerName, number>>;
  minEnclosure: EnclosureRule[];
  /** nm^2 */
  minArea: Partial<Record<LayerName, number>>;
  /** Cut layers whose cuts must be exactly this size (nm). */
  cutSize?: Partial<Record<LayerName, number>>;
  /** Slot cuts a device of the package may also draw on a cut layer: [width, length] in nm, either way round (a resistor head's `contactSlot`). */
  cutSlots?: Partial<Record<LayerName, [number, number][]>>;
  /** Manufacturing grid in nm (5 when absent). */
  grid?: number;
  /** "pdk": the PDK package's own rules; "scalable": lambda rules for a package without them. */
  source?: "pdk" | "scalable";
  /** PDK device id -> N-well enclosure of its diffusion, for devices that need more than the rule (nm). */
  deviceWell?: Record<string, number>;
  /** PDK device id -> spacing from its N-well to any other N-well, for devices that need more than the rule (nm). */
  deviceWellSpacing?: Record<string, number>;
  /**
   * PDK device id -> the mask layers the exporter draws around it (a thick-oxide or native
   * marker): how far each grows past the device and its own spacing (nm). A neighbour without
   * the layer must stay outside it.
   */
  deviceMarkers?: Record<string, { layer: string; grow: number; spacing: number; inside?: boolean }[]>;
  /** PDK device id -> how far its tie must stay from its diffusion (a marker's grow plus `clear`), drawn as a guard ring (nm). */
  deviceRingClear?: Record<string, number>;
  /** Latch-up: the farthest transistor diffusion may be from a tie (see PdkTapDistanceRule). */
  tapDistance?: TapDistanceRule[];
  /** Spacing between two layers (see PdkLayerSpacingRule). */
  layerSpacing?: LayerSpacingRule[];
  /** Spacing to wide wires (see PdkWideSpacingRule). */
  wideSpacing?: WideSpacingRule[];
  /** Process antenna limits (see PdkAntennaRule); the built-in check uses DEFAULT_ANTENNA when absent. */
  antenna?: AntennaRule[];
}

export interface LayerSpacingRule {
  a: LayerName;
  b: LayerName;
  value: number;
  aOn?: LayerName;
  bType?: "n" | "p";
  bOutside?: LayerName;
  note: string;
}

export interface WideSpacingRule {
  layer: LayerName;
  width: number;
  value: number;
  /** The rule applies only where the two shapes run side by side for more than this (nm). */
  runLength?: number;
  note: string;
}

/**
 * The widest a wire on `layer` can be without a wide-wire spacing rule applying to it (the
 * narrowest `wideSpacing` threshold of the layer), on the grid; undefined without such a rule.
 */
export function wideWireThreshold(rules: Pick<DrcRules, "wideSpacing" | "grid">, layer: LayerName): number | undefined {
  const ws = (rules.wideSpacing ?? []).filter((r) => r.layer === layer).map((r) => r.width);
  if (!ws.length) return undefined;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  return Math.floor(Math.min(...ws) / g) * g;
}

/**
 * The spacing two shapes of a layer need: the layer's minimum, or a wide-wire spacing
 * (`wideSpacing`) when either of them is wider than its threshold both ways. With `parallelRun`,
 * a rule with a `runLength` applies only where the two run side by side for more than it, as the
 * built-in DRC checks it (otherwise every wide-wire rule applies, the safe side for a halo).
 */
export function spacingBetween(rules: Pick<DrcRules, "minSpacing" | "wideSpacing">, layer: LayerName, a: Box, b: Box, opts: { parallelRun?: boolean } = {}): number {
  let v = rules.minSpacing[layer] ?? 0;
  const wide = (x: Box, w: number) => x.x2 - x.x1 > w && x.y2 - x.y1 > w;
  const run = Math.max(Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  for (const r of rules.wideSpacing ?? []) {
    if (r.layer !== layer || !(wide(a, r.width) || wide(b, r.width))) continue;
    if (opts.parallelRun && r.runLength && run <= r.runLength) continue;
    v = Math.max(v, r.value);
  }
  return v;
}

/** The spacing a group of shapes of a layer needs around it: the minimum, or a wide-wire spacing when one of them is wide. */
export function clearanceOf(rules: Pick<DrcRules, "minSpacing" | "wideSpacing">, layer: LayerName, boxes: Box[]): number {
  const none = { x1: 0, y1: 0, x2: 0, y2: 0 };
  return Math.max(rules.minSpacing[layer] ?? 0, ...boxes.map((b) => spacingBetween(rules, layer, b, none)));
}

export interface AntennaRule {
  layer: LayerName;
  ratio: number;
  mode: "area" | "sidewall";
  /** nm; for "sidewall". */
  thickness?: number;
  cumulative?: boolean;
  note: string;
}

/** The antenna limit the built-in check uses when the PDK declares none: drawn metal area 400 times the gate area, per metal layer. */
export const DEFAULT_ANTENNA_RATIO = 400;

export interface TapDistanceRule {
  tie: "well" | "substrate";
  /** nm, measured from the tie's contacts as a square reach. */
  value: number;
  /** Only these PDK device ids; a rule without it covers the others. */
  devices?: string[];
  note: string;
}

/** The tap-distance rule for a device (its own, else the general one); undefined when the PDK has none. */
export function tapDistanceFor(rules: DrcRules, tie: TapDistanceRule["tie"], device?: string): TapDistanceRule | undefined {
  const list = (rules.tapDistance ?? []).filter((r) => r.tie === tie);
  return (device ? list.find((r) => r.devices?.includes(device)) : undefined) ?? list.find((r) => !r.devices);
}

/** Smallest drawn gate length of the PDK's MOS devices, in nm. */
function minGateLength(pdk: Pdk): number {
  let best = Infinity;
  for (const d of pdk.devices) {
    if (d.kind !== "nmos" && d.kind !== "pmos") continue;
    const p = d.params.l;
    if (!p) continue;
    best = Math.min(best, (p.min ?? p.default) * 1000);
  }
  return Number.isFinite(best) ? best : 180;
}

/**
 * A layer as the user knows it: its label with the package's own mask-layer name beside it
 * when that differs ("Metal 5 (met4)" on SKY130, whose fifth metal is called met4).
 */
export function layerLabel(layer: string, pdk?: Pick<Pdk, "layout"> | null): string {
  const def = (LAYER as Record<string, LayerDef | undefined>)[layer];
  const own = pdk?.layout?.layers?.[layer as LayerName]?.name;
  const label = def?.label ?? layer;
  return own && own.toLowerCase() !== label.toLowerCase() ? `${label} (${own})` : label;
}

/**
 * The design rules a layout is drawn and checked with: the PDK package's own (`layout.rules`)
 * or, for a package without them, scalable rules from the smallest gate length (lambda = Lmin / 2).
 */
export function deriveRules(pdk: Pdk): DrcRules {
  const pl = pdk.layout;
  if (pl) {
    const pick = (o: Record<string, number> | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => isLayer(k))) as Partial<Record<LayerName, number>>;
    const cutSize = pick(pl.rules.cut);
    return {
      lambda: pl.unit,
      grid: pl.grid,
      source: "pdk",
      minWidth: { ...pick(pl.rules.width), ...cutSize },
      minSpacing: pick(pl.rules.spacing),
      minEnclosure: pl.rules.enclosure
        .filter((r) => isLayer(r.inner) && r.outer.every(isLayer))
        .map((r) => ({ inner: r.inner as LayerName, outer: r.outer as LayerName[], value: r.value, ...(r.ends !== undefined ? { ends: r.ends } : {}), ...(r.only ? { only: r.only } : {}), ...(r.except === "tap" ? { except: r.except } : {}), ...(r.where && isLayer(r.where) ? { where: r.where } : {}), ...(r.bareIn && isLayer(r.bareIn) ? { bareIn: r.bareIn } : {}), note: r.note })),
      minArea: pick(pl.rules.area),
      cutSize,
      ...(Object.values(pl.devices ?? {}).some((d) => d.contactSlot && isLayer(d.contactSlot.layer))
        ? {
            cutSlots: Object.values(pl.devices ?? {}).reduce<Partial<Record<LayerName, [number, number][]>>>((acc, d) => {
              const s = d.contactSlot;
              if (s && isLayer(s.layer) && !(acc[s.layer] ?? []).some(([w, l]) => w === s.width && l === s.length)) acc[s.layer] = [...(acc[s.layer] ?? []), [s.width, s.length]];
              return acc;
            }, {}),
          }
        : {}),
      deviceWell: Object.fromEntries(Object.entries(pl.devices ?? {}).filter(([, d]) => d.well !== undefined).map(([id, d]) => [id, d.well!])),
      deviceWellSpacing: Object.fromEntries(Object.entries(pl.devices ?? {}).filter(([, d]) => d.wellSpacing !== undefined).map(([id, d]) => [id, d.wellSpacing!])),
      deviceMarkers: Object.fromEntries(
        Object.entries(pl.devices ?? {})
          .map(([id, d]) => [id, (d.layers ?? []).filter((l) => l.grow > 0).map((l) => ({ layer: l.name, grow: l.grow, spacing: l.merge ?? 0, ...(l.clear !== undefined ? { inside: true } : {}) }))] as const)
          .filter(([, ls]) => ls.length),
      ),
      deviceRingClear: Object.fromEntries(
        Object.entries(pl.devices ?? {})
          .map(([id, d]) => [id, Math.max(0, ...(d.layers ?? []).filter((l) => l.clear !== undefined).map((l) => l.grow + l.clear!))] as const)
          .filter(([, v]) => v > 0),
      ),
      ...(pl.rules.tapDistance?.length ? { tapDistance: pl.rules.tapDistance.map((r) => ({ tie: r.tie, value: r.value, ...(r.devices ? { devices: [...r.devices] } : {}), note: r.note })) } : {}),
      ...(pl.rules.layerSpacing?.length
        ? {
            layerSpacing: pl.rules.layerSpacing
              .filter((r) => isLayer(r.a) && isLayer(r.b) && (!r.aOn || isLayer(r.aOn)) && (!r.bOutside || isLayer(r.bOutside)))
              .map((r) => ({ a: r.a as LayerName, b: r.b as LayerName, value: r.value, ...(r.aOn ? { aOn: r.aOn as LayerName } : {}), ...(r.bType ? { bType: r.bType } : {}), ...(r.bOutside ? { bOutside: r.bOutside as LayerName } : {}), note: r.note })),
          }
        : {}),
      ...(pl.rules.wideSpacing?.length ? { wideSpacing: pl.rules.wideSpacing.filter((r) => isLayer(r.layer)).map((r) => ({ layer: r.layer as LayerName, width: r.width, value: r.value, ...(r.runLength ? { runLength: r.runLength } : {}), note: r.note })) } : {}),
      ...(pl.rules.antenna?.length
        ? {
            antenna: pl.rules.antenna
              .filter((r) => isLayer(r.layer))
              .map((r) => {
                const t = r.thicknessUm ?? pl.stackup?.layers?.[r.layer]?.thicknessUm;
                return { layer: r.layer as LayerName, ratio: r.ratio, mode: r.mode ?? "area", ...(t !== undefined ? { thickness: Math.round(t * 1000) } : {}), ...(r.cumulative ? { cumulative: true } : {}), note: r.note };
              }),
          }
        : {}),
    };
  }
  const lam = Math.max(5, Math.floor(minGateLength(pdk) / 2 / 5) * 5);
  const L = (n: number) => n * lam;
  return {
    lambda: lam,
    source: "scalable",
    minWidth: {
      NWELL: L(10), DIFF: L(3), POLY: L(2), NIMP: L(2), PIMP: L(2), CONT: L(2),
      MET1: L(3), VIA1: L(2), MET2: L(3), VIA2: L(2), MET3: L(3), VIA3: L(2), MET4: L(3), VIA4: L(2), MET5: L(4),
      TOPVIA1: L(4), TOPMETAL1: L(8), TOPVIA2: L(6), TOPMETAL2: L(12), MIM: L(4), RES: L(2),
    },
    minSpacing: {
      NWELL: L(9), DIFF: L(3), POLY: L(3), CONT: L(2),
      MET1: L(3), VIA1: L(3), MET2: L(4), VIA2: L(3), MET3: L(3), VIA3: L(3), MET4: L(4), VIA4: L(3), MET5: L(4),
      TOPVIA1: L(6), TOPMETAL1: L(8), TOPVIA2: L(8), TOPMETAL2: L(12), MIM: L(4),
    },
    minEnclosure: [
      { inner: "CONT", outer: ["MET1"], value: L(1), note: "Metal 1 must cover every contact" },
      { inner: "CONT", outer: ["DIFF", "POLY"], value: L(1), note: "A contact must land on diffusion or poly" },
      { inner: "VIA1", outer: ["MET1"], value: L(1), note: "Metal 1 must cover every via 1" },
      { inner: "VIA1", outer: ["MET2"], value: L(1), note: "Metal 2 must cover every via 1" },
      { inner: "VIA2", outer: ["MET2"], value: L(1), note: "Metal 2 must cover every via 2" },
      { inner: "VIA2", outer: ["MET3"], value: L(1), note: "Metal 3 must cover every via 2" },
      { inner: "VIA3", outer: ["MET3"], value: L(1), note: "Metal 3 must cover every via 3" },
      { inner: "VIA3", outer: ["MET4"], value: L(1), note: "Metal 4 must cover every via 3" },
      { inner: "VIA4", outer: ["MET4"], value: L(1), note: "Metal 4 must cover every via 4" },
      { inner: "VIA4", outer: ["MET5"], value: L(1), note: "Metal 5 must cover every via 4" },
      { inner: "TOPVIA1", outer: ["MET5"], value: L(1), note: "Metal 5 must cover every top via 1" },
      { inner: "TOPVIA1", outer: ["TOPMETAL1"], value: L(2), note: "Top metal 1 must cover every top via 1" },
      { inner: "TOPVIA2", outer: ["TOPMETAL1"], value: L(2), note: "Top metal 1 must cover every top via 2" },
      { inner: "TOPVIA2", outer: ["TOPMETAL2"], value: L(3), note: "Top metal 2 must cover every top via 2" },
      { inner: "DIFF", outer: ["NIMP", "PIMP"], value: L(2), note: "Diffusion needs an implant around it" },
      { inner: "DIFF", outer: ["NWELL"], value: L(5), only: "pmos", note: "PMOS diffusion must sit inside an N-well" },
      { inner: "MIM", outer: ["MET2"], value: L(2), note: "The bottom plate must extend past the MIM cap" },
    ],
    minArea: {
      MET1: L(1) * L(12), MET2: L(1) * L(12), MET3: L(1) * L(12),
      MET4: L(1) * L(12), MET5: L(2) * L(12), TOPMETAL1: L(4) * L(16), TOPMETAL2: L(8) * L(16),
    },
  };
}

/** A cut is drawn at the PDK's exact size, centred in the slot a cell reserved for it; other layers are unchanged. */
export function cutBox(rules: DrcRules, layer: LayerName, b: Box): Box {
  const exact = rules.cutSize?.[layer];
  if (!exact) return b;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const mx = Math.round((b.x1 + b.x2) / 2 / g) * g;
  const my = Math.round((b.y1 + b.y2) / 2 / g) * g;
  const lo = Math.floor(exact / 2 / g) * g;
  return { x1: mx - lo, y1: my - lo, x2: mx - lo + exact, y2: my - lo + exact };
}

let shapeCounter = 0;
export const newShapeId = (prefix = "s") => `${prefix}${(++shapeCounter).toString(36)}`;

/** Total drawn area of the cell boundary in µm². */
export function layoutArea(layout: LayoutCell): number {
  return ((layout.bbox.x2 - layout.bbox.x1) / 1000) * ((layout.bbox.y2 - layout.bbox.y1) / 1000);
}

/** Resolved numeric parameter map for a device instance (PDK defaults overridden by instance params). */
export function paramsOf(dev: PdkDevice, inst: DeviceInstance): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, p] of Object.entries(dev.params)) out[k] = p.default;
  return { ...out, ...(inst.params ?? {}) };
}

/** Parameter key carrying the finger count on a PDK device, if any. */
export { fingerKey } from "./pdk.ts";

/** First pin name with the given electrical role on a PDK device. */
export const pinOfRole = (dev: PdkDevice, role: PinRole) => dev.pins.find((p) => p.role === role)?.name;

/** What the layout generator and extraction/LVS passes need from the environment: just the PDK. */
export interface LayoutEnv {
  pdk: Pdk;
}
