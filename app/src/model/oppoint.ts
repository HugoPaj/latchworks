// Device operating points in the editor: reading them from a run, finding the values of
// a part on the open sheet (also inside blocks), and the texts shown beside the devices,
// in the properties panel and in the table.
// What can be read from each device comes from the PDK package (see core/oppoint.ts).

import { opLabel, opPlan, opUnit, readOp, type OpKind, type OpValues, type Region } from "../../../core/oppoint.ts";
import type { PlotData } from "../bridge.ts";
import { eng } from "../../../core/format.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { configuredForRun } from "../../../core/model/view-config.ts";
import { plotKind, plotLookup } from "./results.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Part, Project } from "../../../core/model/types.ts";

/** What is written beside each device after an operating-point run. */
export type AnnotateMode = "off" | "region" | "key" | "all";

export const ANNOTATE_MODES: { id: AnnotateMode; label: string; hint: string }[] = [
  { id: "off", label: "Off", hint: "Nothing beside the devices" },
  { id: "region", label: "Region only", hint: "Saturation, triode, subthreshold or cutoff of each transistor" },
  { id: "key", label: "Key values", hint: "Region, current, bias voltages and gm" },
  { id: "all", label: "All values", hint: "Everything the models report" },
];

export const annotateMode = (project: Project | null): AnnotateMode => project?.annotate ?? "off";

export const REGION_LABEL: Record<Region, string> = { saturation: "saturation", triode: "triode", subthreshold: "subthreshold", cutoff: "cutoff" };

/** What each region means, for the legend. */
export const REGION_HINT: Record<Region, string> = {
  saturation: "Above threshold, and the drain voltage is past the saturation voltage",
  triode: "Above threshold, and the drain voltage is below the saturation voltage",
  subthreshold: "Below threshold, still conducting (1 nA or more)",
  cutoff: "Below threshold, carrying less than 1 nA",
};

export const REGIONS: Region[] = ["saturation", "triode", "subthreshold", "cutoff"];

/** CSS variable holding the colour of a region. */
export const regionVar = (r: Region) => `--region-${r}`;

/** The values of one run. */
export interface OpSnapshot {
  /** By path: "M1", or "X1/M1" for M1 inside block X1. */
  devices: Map<string, OpValues>;
  /** Net voltages; the key is `netKey(scope, net)`. */
  nets: Map<string, number>;
}

export const netKey = (scope: string, net: string) => `${scope}\n${net}`;

/**
 * Reads the device operating points and net voltages of `cell` from the plots of a run.
 * Null when the run has no operating point or kept nothing about the devices.
 */
export function opSnapshot(cell: Cell, env: Env, plots: PlotData[]): OpSnapshot | null {
  const plot = plots.find((p) => plotKind(p) === "op");
  if (!plot) return null;
  const run = configuredForRun(cell, env);
  const plan = opPlan(toCircuit(run.cell, run.env).circuit, env.pdk);
  const lookup = plotLookup(plot);
  const devices = new Map(readOp(plan.entries, lookup).map((o) => [o.path, o]));
  // A device read only through net voltages is not evidence that the run kept device values.
  const kept = plan.entries.some((e) => Object.values(e.vars).some((v) => v.startsWith("@") && (lookup(v) ?? lookup(`i(${v})`) ?? lookup(`v(${v})`)) !== undefined));
  if (!kept && plan.entries.some((e) => Object.values(e.vars).some((v) => v.startsWith("@")))) return null;
  const nets = new Map<string, number>();
  for (const n of plan.nets) {
    const v = lookup(n.vector);
    if (v !== undefined) nets.set(netKey(n.scope, n.net), v);
  }
  return { devices, nets };
}

/**
 * Where `target` is drawn inside `root`: "" when it is the root itself, otherwise one
 * prefix per place it is used as a block, such as "X1/" or "X1/X2/".
 */
export function instancePaths(root: Cell, target: Cell, project: Project, limit = 200): string[] {
  if (root.id === target.id) return [""];
  const out: string[] = [];
  const walk = (cell: Cell, prefix: string, trail: string[]) => {
    for (const part of cell.parts) {
      if (part.kind !== "block" || out.length >= limit) continue;
      const child = project.cells.find((c) => c.id === part.cell);
      if (!child || trail.includes(child.id)) continue;
      const path = `${prefix}${part.name}/`;
      if (child.id === target.id) out.push(path);
      else walk(child, path, [...trail, child.id]);
    }
  };
  walk(root, "", [root.id]);
  return out;
}

/** Kind of a part for the operating point, or null for parts that have none. */
export function opKindOf(part: Part, env: Env): OpKind | null {
  switch (part.kind) {
    case "device":
      return env.pdk.devices.find((d) => d.id === part.device)?.kind ?? null;
    case "res":
      return "resistor";
    case "cap":
      return "capacitor";
    case "ind":
      return "inductor";
    case "vsource":
      return "vsource";
    case "isource":
      return "isource";
    default:
      return null;
  }
}

/** The quantities shown in "key values" mode, in order. */
const KEY: Record<OpKind, string[]> = {
  nmos: ["id", "vgs", "vds", "gm"],
  pmos: ["id", "vgs", "vds", "gm"],
  npn: ["ic", "vbe", "vce"],
  pnp: ["ic", "vbe", "vce"],
  resistor: ["v", "i"],
  capacitor: ["v"],
  inductor: ["i"],
  diode: ["v", "i"],
  vsource: ["i"],
  isource: ["v"],
};

/** A value with its unit: "125.5 µA", "3.79 1/V", "35.8". */
export function opValueText(key: string, value: number, units?: Record<string, string>, digits = 4): string {
  const unit = opUnit(key, units);
  // Smaller than the simulator can resolve: what is left of solving the circuit, not a value.
  const floor = unit === "V" ? 1e-12 : unit === "A" ? 1e-18 : unit === "W" ? 1e-21 : 0;
  return eng(Math.abs(value) < floor ? 0 : value, unit, digits);
}

export interface AnnotationLine {
  text: string;
  /** Set on the line naming the region, which is drawn in the region's colour. */
  region?: Region;
}

/** The lines written beside a device. */
export function annotationLines(op: OpValues, mode: AnnotateMode): AnnotationLine[] {
  if (mode === "off") return [];
  const lines: AnnotationLine[] = [];
  if (op.region) lines.push({ text: REGION_LABEL[op.region], region: op.region });
  if (mode === "region") return lines;
  const keys = mode === "key" ? KEY[op.kind] : op.values.map(([k]) => k);
  for (const k of keys) {
    const v = op.values.find(([key]) => key === k);
    if (v) lines.push({ text: `${opLabel(k, op.kind)} ${opValueText(k, v[1], op.units, mode === "all" ? 4 : 3)}` });
  }
  return lines;
}

/** Every value of a device as rows of name and value, the region first. */
export function opRows(op: OpValues): [string, string][] {
  const rows: [string, string][] = [];
  if (op.region) rows.push(["region", REGION_LABEL[op.region]]);
  for (const [k, v] of op.values) rows.push([opLabel(k, op.kind), opValueText(k, v, op.units)]);
  return rows;
}

/** A device's operating point as plain text, for the clipboard. */
export function opText(name: string, op: OpValues, where: string): string {
  const rows = opRows(op);
  const width = Math.max(...rows.map(([k]) => k.length));
  return [`${name}${op.device ? ` (${op.device})` : ""}  ${where}`, ...rows.map(([k, v]) => `${k.padEnd(width)}  ${v}`)].join("\n") + "\n";
}

// ---------- the table of all devices ----------

export type OpGroup = "mos" | "bjt" | "other";
export const OP_GROUP_LABEL: Record<OpGroup, string> = { mos: "Transistors (MOS)", bjt: "Bipolar transistors", other: "Passives, diodes and sources" };
export const opGroup = (kind: OpKind): OpGroup => (kind === "nmos" || kind === "pmos" ? "mos" : kind === "npn" || kind === "pnp" ? "bjt" : "other");

const KIND_LABEL: Record<OpKind, string> = { nmos: "NMOS", pmos: "PMOS", npn: "NPN", pnp: "PNP", resistor: "resistor", capacitor: "capacitor", inductor: "inductor", diode: "diode", vsource: "voltage source", isource: "current source" };
export const opKindLabel = (kind: OpKind) => KIND_LABEL[kind];

/** Quantities of the devices of a group, in the order they are first met. */
export function opColumns(rows: OpValues[]): string[] {
  const out: string[] = [];
  for (const r of rows) for (const [k] of r.values) if (!out.includes(k)) out.push(k);
  return out;
}

export type OpSort = { column: string; down: boolean };

/** Sorts by a quantity, by "name", "kind" or "region"; devices without the quantity go last. */
export function sortOps(rows: OpValues[], sort: OpSort): OpValues[] {
  const text = (r: OpValues) => (sort.column === "name" ? r.path : sort.column === "kind" ? `${r.kind} ${r.device ?? ""}` : r.region ?? "");
  const num = (r: OpValues) => r.values.find(([k]) => k === sort.column)?.[1];
  const textual = sort.column === "name" || sort.column === "kind" || sort.column === "region";
  return [...rows].sort((a, b) => {
    if (textual) return (sort.down ? -1 : 1) * text(a).localeCompare(text(b), undefined, { numeric: true });
    const x = num(a);
    const y = num(b);
    if (x === undefined || y === undefined) return x === y ? a.path.localeCompare(b.path, undefined, { numeric: true }) : x === undefined ? 1 : -1;
    return sort.down ? y - x : x - y;
  });
}

/** The table as CSV: plain numbers in base units, one column per quantity. */
export function opCsv(rows: OpValues[]): string {
  const columns = opColumns(rows);
  const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const head = ["device", "kind", "type", "region", ...columns.map((k) => `${k}${unitSuffix(k, rows)}`)];
  const lines = rows.map((r) => [r.path, r.kind, r.device ?? "", r.region ?? "", ...columns.map((k) => String(r.values.find(([key]) => key === k)?.[1] ?? ""))].map(cell).join(","));
  return [head.map(cell).join(","), ...lines].join("\n") + "\n";
}

function unitSuffix(key: string, rows: OpValues[]): string {
  const unit = opUnit(key, rows.find((r) => r.values.some(([k]) => k === key))?.units);
  return unit ? ` (${unit})` : "";
}
