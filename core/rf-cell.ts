// RF devices as layouts: which generator in core/layout-rf.ts a request means, and the one-line
// readout (L, Q, k, Z0, C). Shared by the layout workspace's RF dialog (app/src/model/rf-layout.ts),
// the MCP `rf_layout` tool and the CLI's `rf` command. Also puts an EM model of a cell into a
// schematic as an S-parameter block (`emModelIntoCell`). Pure.

import {
  cpwLineCell,
  momCapCell,
  spiralInductorCell,
  transformerBalunCell,
  type LineOptions,
  type MomCapOptions,
  type SpiralInductorOptions,
  type TransformerOptions,
} from "./layout-rf.ts";
import type { LayoutCell } from "./layout-types.ts";
import type { Pdk } from "./pdk.ts";
import type { EmCellModel } from "./em-extract.ts";
import { addPart, updatePart } from "./model/edit.ts";
import { uid, type Cell, type ExternalSubckt, type Project } from "./model/types.ts";

export type RfCellKind = "inductor" | "transformer" | "line" | "momcap";

export const RF_CELL_KINDS: { id: RfCellKind; label: string; note: string }[] = [
  { id: "inductor", label: "Spiral inductor", note: "Octagonal spiral on the top metal, single-ended or symmetric with a centre tap; optional patterned ground shield and guard ring." },
  { id: "transformer", label: "Transformer / balun", note: "Interleaved or stacked windings with optional centre taps." },
  { id: "line", label: "CPW / microstrip line", note: "Coplanar waveguide with an optional via fence, or microstrip over a ground plane; an optional 45° chamfered bend." },
  { id: "momcap", label: "MOM capacitor", note: "Interdigitated fingers on stacked metals." },
];

export interface RfCellRequest {
  kind: RfCellKind;
  inductor?: SpiralInductorOptions;
  transformer?: TransformerOptions;
  line?: LineOptions;
  momcap?: MomCapOptions;
}

export interface BuiltRfCell {
  layout: LayoutCell;
  title: string;
  /** The device's first-order numbers in one line. */
  readout: string;
  notes: string[];
}

const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "–");

/** Draws the requested RF device and says what it is. Throws with what to change when it cannot. */
export function buildRfCell(pdk: Pdk, req: RfCellRequest): BuiltRfCell {
  if (req.kind === "inductor") {
    const r = spiralInductorCell(pdk, req.inductor ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `${req.inductor?.topology === "symmetric" ? "Symmetric inductor" : "Spiral inductor"} ${r.layout.name}`,
      readout: `L ≈ ${f(e.lNh, 3)} nH, R(dc) ${f(e.rDcOhm)} Ω, Q ≈ ${f(e.qEst, 1)} at ${e.fGhz} GHz, SRF ≈ ${f(e.srfGhz, 1)} GHz, ${f(e.outerDiameterUm, 0)} µm across`,
      notes: r.layout.notes ?? [],
    };
  }
  if (req.kind === "transformer") {
    const r = transformerBalunCell(pdk, req.transformer ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `Transformer ${r.layout.name}`,
      readout: `Lp ≈ ${f(e.lpNh, 3)} nH, Ls ≈ ${f(e.lsNh, 3)} nH, k ≈ ${f(e.kEst)}, ${f(e.outerDiameterUm, 0)} µm across`,
      notes: r.layout.notes ?? [],
    };
  }
  if (req.kind === "line") {
    const r = cpwLineCell(pdk, req.line ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `${req.line?.kind === "microstrip" ? "Microstrip" : "CPW"} line ${r.layout.name}`,
      readout: `Z0 ≈ ${f(e.z0Ohm, 1)} Ω, εeff ${f(e.epsEff)}, ${f(e.delayPs)} ps over ${f(e.lengthUm, 0)} µm, ${f(e.lossDbPerMm, 3)} dB/mm at ${e.fGhz} GHz`,
      notes: r.layout.notes ?? [],
    };
  }
  const r = momCapCell(pdk, req.momcap ?? {});
  return { layout: r.layout, title: `MOM capacitor ${r.layout.name}`, readout: `C ≈ ${f(r.estimate.cFf, 1)} fF on ${f(r.estimate.areaUm2, 0)} µm²`, notes: r.layout.notes ?? [] };
}

/**
 * Puts an EM model into a cell's schematic as an S-parameter block, or refreshes the block that
 * already holds a model of the same name there (its wiring kept). Each port is referred to ground.
 */
export function emModelIntoCell(cell: Cell, model: EmCellModel): { cell: Cell; name: string; refreshed: boolean } {
  const fields = { touchstone: model.touchstone, touchstoneName: model.touchstoneName, ports: model.ports, sparamFitOrder: model.part.sparamFitOrder, enforcePassivity: model.part.enforcePassivity };
  const old = cell.parts.find((q) => q.kind === "sparam" && q.touchstoneName === model.touchstoneName);
  if (old) return { cell: updatePart(cell, old.id, fields), name: old.name, refreshed: true };
  const x = Math.round((Math.max(0, ...cell.parts.map((q) => q.x)) + 200) / 20) * 20;
  const r = addPart(cell, { kind: "sparam", x, y: 0, rot: 0, flip: false, ...fields });
  return { cell: r.cell, name: r.part.name, refreshed: false };
}

/**
 * Puts a physical (R, L, C, K) model of an EM-extracted layout into a cell's schematic: the
 * subcircuit goes into the project's library of imported subcircuits (replacing one of the same
 * name) and an `extsubckt` block refers to it (the existing block is kept, with its wiring, when
 * the cell already has one). Unlike the S-parameter block its resistors make thermal noise.
 */
export function rfModelIntoProject(project: Project, cellId: string, model: { subcktName: string; subckt: string; ports: string[] }, source = "Latchworks EM extraction"): { project: Project; name: string; refreshed: boolean } {
  const cell = project.cells.find((c) => c.id === cellId);
  if (!cell) throw new Error(`No cell with id ${cellId}.`);
  const existing = project.libraries ?? [];
  const old = existing.find((l) => l.name.toLowerCase() === model.subcktName.toLowerCase());
  const lib: ExternalSubckt = { id: old?.id ?? uid("lib"), name: model.subcktName, ports: model.ports, raw: model.subckt.trim(), source };
  const libraries = [...existing.filter((l) => l !== old), lib];
  const block = cell.parts.find((q) => q.kind === "extsubckt" && q.subcktId === lib.id);
  let next: Cell, name: string;
  if (block) {
    next = cell;
    name = block.name;
  } else {
    const x = Math.round((Math.max(0, ...cell.parts.map((q) => q.x)) + 200) / 20) * 20;
    const r = addPart(cell, { kind: "extsubckt", x, y: 0, rot: 0, flip: false, subcktId: lib.id });
    next = r.cell;
    name = r.part.name;
  }
  return { project: { ...project, libraries, cells: project.cells.map((c) => (c.id === cellId ? next : c)) }, name, refreshed: !!block };
}

/**
 * An RF device request from flat arguments (the MCP `rf_layout` tool's, the CLI's `rf` flags):
 * `kind` and each option by its own name (`lineKind` for a line's cpw or microstrip). `num`
 * reads a number (engineering suffixes allowed by the caller's reader).
 */
export function rfRequestFromArgs(a: Record<string, any>, num: (v: unknown, name: string) => number | undefined): RfCellRequest {
  const kind = (a.kind ?? "inductor") as RfCellKind;
  if (!RF_CELL_KINDS.some((k) => k.id === kind)) throw new Error(`kind takes ${RF_CELL_KINDS.map((k) => k.id).join(", ")} (got "${a.kind}").`);
  const n = (k: string) => num(a[k], k);
  const flag = (k: string) => (a[k] === undefined ? undefined : a[k] === true || a[k] === "true" ? true : a[k] === false || a[k] === "false" ? false : !!a[k]);
  const pick = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const common = { freqGhz: n("freqGhz"), name: a.name, keepoutUm: n("keepoutUm"), ...(a.nets ? { nets: a.nets } : {}) };
  if (kind === "inductor")
    return { kind, inductor: pick({ ...common, turns: n("turns"), innerDiameterUm: n("innerDiameterUm"), widthUm: n("widthUm"), spacingUm: n("spacingUm"), topology: a.topology, pgs: flag("pgs"), guardRing: flag("guardRing") }) };
  if (kind === "transformer")
    return { kind, transformer: pick({ ...common, topology: a.topology, turnsPrimary: n("turnsPrimary"), turnsSecondary: n("turnsSecondary"), innerDiameterUm: n("innerDiameterUm"), widthUm: n("widthUm"), spacingUm: n("spacingUm"), ctP: flag("ctP"), ctS: flag("ctS") }) };
  if (kind === "line")
    return { kind, line: pick({ ...common, kind: a.lineKind, lengthUm: n("lengthUm"), widthUm: n("widthUm"), gapUm: n("gapUm"), groundWidthUm: n("groundWidthUm"), viaFence: flag("viaFence"), viaPitchUm: n("viaPitchUm"), bend: flag("bend") }) };
  return { kind, momcap: pick({ name: a.name, ...(a.nets ? { nets: a.nets } : {}), fingers: n("fingers"), lengthUm: n("lengthUm"), widthUm: n("widthUm"), spacingUm: n("spacingUm"), ...(a.layers ? { layers: a.layers } : {}) }) };
}
