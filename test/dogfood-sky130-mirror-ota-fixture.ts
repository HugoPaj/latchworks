// The current-mirror OTA of test/dogfood-sky130-mirror-ota.test.ts: an NMOS pair loaded by PMOS
// diodes, each mirrored 2:1 to the output (one through an NMOS mirror), a 20 µA reference, its
// loop closed through the probe IP1 at unity gain, sized from gm/ID with each mirror's copy built
// from its diode's finger (wFinger).

import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import type { Project } from "../core/model/types.ts";
import type { Pdk } from "../core/pdk.ts";

/**
 * The OTA's parts. inp is the inverting input (a rise there pulls out down through M1, M5, M8), so
 * the probe ties out to inp; `wrong` ties it to inn instead, the loop of positive feedback that
 * latches at a rail.
 */
export function mirrorOtaOps(pdk: Pdk, o: { wrong?: boolean } = {}): (PatchOp & { name: string; connections?: Record<string, string> })[] {
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const [fb, cm] = o.wrong ? ["inn", "inp"] : ["inp", "inn"];
  const dev = (name: string, device: "nmos" | "pmos", params: Record<string, number>, d: string, g: string, s: string) =>
    ({ op: "add_device", name, device, params, connections: { d, g, s, b: device === "nmos" ? "0" : "vdd" } }) as never;
  const pair = { w: 3.44, l: 0.5, nf: 1 };
  const diode = { w: 8.58, l: 1, nf: 2 };
  const copy = { w: 17.16, l: 1, nf: 4 };
  const sink = { w: 4.45, l: 1, nf: 1 };
  return [
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    dev("M1", "nmos", pair, "x1", "inp", "tail"),
    dev("M2", "nmos", pair, "x2", "inn", "tail"),
    dev("M3", "pmos", diode, "x1", "x1", "vdd"),
    dev("M4", "pmos", diode, "x2", "x2", "vdd"),
    dev("M5", "pmos", copy, "y", "x1", "vdd"),
    dev("M6", "pmos", copy, "out", "x2", "vdd"),
    dev("M7", "nmos", sink, "y", "y", "0"),
    dev("M8", "nmos", sink, "out", "y", "0"),
    dev("M9", "nmos", sink, "tail", "nb", "0"),
    dev("M10", "nmos", sink, "nb", "nb", "0"),
    { op: "add_part", kind: "isource", name: "IB", props: { dc: 20e-6 }, connections: { p: "vdd", n: "nb" } },
    { op: "add_part", kind: "vsource", name: "VCM", props: { dc: Number((0.55 * vdd).toFixed(3)), ac: 1 }, connections: { p: cm, n: "0" } },
    { op: "add_part", kind: "iprobe", name: "IP1", connections: { p: "out", n: fb } },
    { op: "add_part", kind: "cap", name: "CL", props: { value: 1e-12, offChip: true }, connections: { p: "out", n: "0" } },
  ] as never;
}

/** A project with the OTA as cell "ota" (or the ops given). */
export function otaProject(pdk: Pdk, ops: PatchOp[] = mirrorOtaOps(pdk)): Project {
  const empty: Project = { format: "latchworks.project/0", name: "mirror-ota", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] } as never;
  const r = patchProject(empty, "ota", ops, pdk, { allowErrors: true, createIfMissing: true });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.project;
}
