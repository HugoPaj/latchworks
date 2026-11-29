// The document: what gets saved in the project folder.

/** A voltage: a number, or "the PDK's supply" (so a circuit survives a PDK change). */
export type Volt = number | { supply: string };

export type Wave =
  | { type: "dc"; v: Volt }
  | { type: "pulse"; v1: Volt; v2: Volt; delay: number; rise: number; fall: number; width: number; period: number }
  /** offset + amplitude * sin(2 pi freq (t - delay) + phase), decaying by `damping` per second; phase in degrees. */
  | { type: "sine"; offset: Volt; amplitude: number; freq: number; delay: number; damping: number; phase: number }
  /** Piecewise linear: [time, value] points in rising time order. */
  | { type: "pwl"; points: [number, number][] };

export type PartKind = "device" | "vsource" | "isource" | "res" | "cap" | "ind" | "gnd" | "vdd" | "pin" | "label" | "block";

/** Parts that end up in the netlist (everything except ground, supply, pins and labels). */
export const isElectrical = (kind: PartKind): boolean => kind === "device" || kind === "vsource" || kind === "isource" || kind === "res" || kind === "cap" || kind === "ind" || kind === "block";
export const isSource = (kind: PartKind): boolean => kind === "vsource" || kind === "isource";
export const isPassive = (kind: PartKind): boolean => kind === "res" || kind === "cap" || kind === "ind";

export interface Part {
  id: string;
  kind: PartKind;
  /** Position of the symbol origin, in grid pixels. */
  x: number;
  y: number;
  rot: 0 | 1 | 2 | 3;
  flip: boolean;
  /** Reference name (M1, V1, X1) or, for pins and labels, the net name. */
  name: string;
  /** device: PDK device id. */
  device?: string;
  params?: Record<string, number>;
  /** vsource, isource (for a current source the levels are amperes) */
  wave?: Wave;
  /** vsource, isource: small-signal stimulus for AC analysis; phase in degrees. */
  ac?: { mag: number; phase: number };
  /** res (ohm), cap (farad), ind (henry) */
  value?: number;
  /** vdd: key of the PDK supply. */
  supply?: string;
  /** pin */
  dir?: "in" | "out";
  /** block: id of the cell it instantiates. */
  cell?: string;
}

export interface Wire {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** A frequency range: `points` per decade or octave, or in total for "lin". */
export interface FrequencyRange {
  scale: "dec" | "oct" | "lin";
  points: number;
  start: number;
  stop: number;
}

/** What a DC sweep steps: the name of a source ("V1", or "supply_<key>" for a supply), or "temp". */
export interface DcRange {
  source: string;
  start: number;
  stop: number;
  step: number;
}

/** Simulator settings; a missing entry keeps the simulator's default. */
export interface SimOptionSettings {
  reltol?: number;
  abstol?: number;
  vntol?: number;
  gmin?: number;
  method?: "trap" | "gear";
  /** Largest time step of the transient analysis, in seconds. */
  maxStep?: number;
}

export interface SimSettings {
  tran: boolean;
  stop: number;
  step: number;
  op: boolean;
  /** DC sweep of a source or of temperature, optionally nested in a second sweep. */
  dc?: { on: boolean; second?: { on: boolean } & DcRange } & DcRange;
  /** Small-signal frequency response; `input` is the source that gets the 1 V stimulus. */
  ac?: { on: boolean; input: string } & FrequencyRange;
  /** Noise at net `output`, referred to source `input`. */
  noise?: { on: boolean; output: string; input: string } & FrequencyRange;
  /**
   * Repeats every analysis while stepping one quantity: "temp", a source name (its DC
   * value) or "<part>.<parameter>" for a device parameter.
   */
  sweep?: { on: boolean; target: string; start: number; stop: number; count: number; scale: "lin" | "log" };
  /** Repeats every analysis with random manufacturing variation. */
  mc?: { on: boolean; runs: number; seed: number };
  /** Temperature in °C; the PDK's default when left out. */
  temperature?: number;
  options?: SimOptionSettings;
}

export interface Cell {
  id: string;
  name: string;
  parts: Part[];
  wires: Wire[];
  sim: SimSettings;
}

export interface Project {
  format: "latchworks.project/0";
  name: string;
  pdk: { id: string; version: string };
  corner: string;
  /** What is written beside the devices after an operating-point run; nothing when left out. */
  annotate?: "off" | "region" | "key" | "all";
  cells: Cell[];
}

export const GRID = 10;
export const snap = (v: number) => Math.round(v / GRID) * GRID;

export const defaultSim = (): SimSettings => ({ tran: true, stop: 40e-9, step: 10e-12, op: false });

let counter = 0;
export function uid(prefix: string): string {
  counter++;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** Net names are lower-case identifiers so they survive SPICE unchanged. */
export function cleanName(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}
