// Small test circuits for the load-pull and phase-noise suites, drawn as parts with a net
// label (or a ground symbol) on every pin, so they go through the same connectivity,
// circuit and netlist code as a drawing.

import { addPart } from "../core/model/edit.ts";
import { partPins, type Env } from "../core/model/symbols.ts";
import type { Cell, Part, Project, SimSettings } from "../core/model/types.ts";
import type { Pdk } from "../core/pdk.ts";

export type Proto = Omit<Part, "id" | "x" | "y" | "rot" | "flip">;

/** A cell of the given parts; `nets` maps each part's pin names to nets ("0" is ground). */
export function drawCell(pdk: Pdk, name: string, sim: SimSettings, parts: { proto: Proto; nets: Record<string, string> }[]): { cell: Cell; project: Project; env: Env } {
  let cell: Cell = { id: `c_${name}`, name, parts: [], wires: [], sim };
  const project = (): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] });
  let x = 100;
  for (const { proto, nets } of parts) {
    const r = addPart(cell, { ...proto, x, y: 200, rot: 0, flip: false } as Omit<Part, "id">);
    cell = r.cell;
    x += 200;
    for (const p of partPins(r.part, { pdk, project: project() })) {
      const net = nets[p.name];
      if (net === undefined) throw new Error(`${proto.name}: pin ${p.name} has no net`);
      cell = addPart(cell, { kind: net === "0" ? "gnd" : "label", name: net === "0" ? "" : net, x: p.x, y: p.y, rot: 0, flip: false }).cell;
    }
  }
  const proj = project();
  return { cell, project: proj, env: { pdk, project: proj } };
}

/**
 * An ideal parallel LC oscillator (Van der Pol): L ∥ C ∥ R with a noiseless cubic negative
 * conductance from a B-source, settling to about `amplitude` volts peak at 1/(2π√(LC)).
 */
export function vanDerPol(pdk: Pdk, o: { l: number; c: number; r: number; amplitude: number; sim: SimSettings }) {
  const g1 = 1.5 / o.r;
  const g3 = ((4 / 3) * (g1 - 1 / o.r)) / (o.amplitude * o.amplitude);
  return drawCell(pdk, "vdp", o.sim, [
    { proto: { kind: "ind", name: "L1", value: o.l }, nets: { p: "out", n: "0" } },
    { proto: { kind: "cap", name: "C1", value: o.c }, nets: { p: "out", n: "0" } },
    { proto: { kind: "res", name: "R1", value: o.r }, nets: { p: "out", n: "0" } },
    { proto: { kind: "bsource", name: "B1", behavKind: "current", expr: `-${g1}*V(out)+${g3}*V(out)^3` }, nets: { p: "out", n: "0" } },
  ]);
}

/** Two 50 Ω RF ports on one net: port 1 drives `powerDbm` at `freq`, port 2 is the load. */
export function throughPorts(pdk: Pdk, o: { powerDbm: number; freq: number; sim: SimSettings }) {
  return drawCell(pdk, "through", o.sim, [
    { proto: { kind: "port", name: "P1", portNum: 1, z0: 50, wave: { type: "dc", v: 0 }, powerDbm: o.powerDbm, freq: o.freq }, nets: { p: "a", n: "0" } },
    { proto: { kind: "port", name: "P2", portNum: 2, z0: 50, wave: { type: "dc", v: 0 } }, nets: { p: "a", n: "0" } },
  ]);
}

/** A deterministic normal random source (mulberry32 + Box–Muller). */
export function gaussian(seed = 1): () => number {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(u() + 1e-300)) * Math.cos(2 * Math.PI * u());
}
