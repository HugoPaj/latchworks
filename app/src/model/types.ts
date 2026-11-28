// The document: what gets saved in the project folder.

/** A voltage: a number, or "the PDK's supply" (so a circuit survives a PDK change). */
export type Volt = number | { supply: string };

export type Wave =
  | { type: "dc"; v: Volt }
  | { type: "pulse"; v1: Volt; v2: Volt; delay: number; rise: number; fall: number; width: number; period: number };

export type PartKind = "device" | "vsource" | "gnd" | "vdd" | "pin" | "label" | "block";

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
  /** vsource */
  wave?: Wave;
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

export interface SimSettings {
  tran: boolean;
  stop: number;
  step: number;
  op: boolean;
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
