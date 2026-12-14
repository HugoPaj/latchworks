// The SKY130 current reference the dogfood tests build: a beta multiplier (low-Vt PMOS mirror, NMOS
// 1:4 with RS) with a start-up circuit, an output mirror into a 0.9 V load source.

import assert from "node:assert/strict";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import type { LayoutConstraint } from "../core/layout-constraints.ts";
import type { Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";

const pdk = loadPdk("sky130");

export const BETA_MULTIPLIER: PatchOp[] = [
  { op: "add_device", name: "MN1", device: "nfet_01v8", params: { w: 2, l: 1 }, connections: { d: "n1", g: "n1", s: "0", b: "0" } },
  { op: "add_device", name: "MN2", device: "nfet_01v8", params: { w: 2, l: 1, m: 4 }, connections: { d: "p1", g: "n1", s: "rs", b: "0" } },
  { op: "add_device", name: "MP1", device: "pfet_01v8_lvt", params: { w: 8, l: 1 }, connections: { d: "n1", g: "p1", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MP2", device: "pfet_01v8_lvt", params: { w: 8, l: 1 }, connections: { d: "p1", g: "p1", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MP3", device: "pfet_01v8_lvt", params: { w: 8, l: 1 }, connections: { d: "iout", g: "p1", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "RS", device: "res_high_po", value: "10k", connections: { p: "rs", n: "0", b: "0" } },
  { op: "add_device", name: "MS1", device: "nfet_01v8", params: { w: 1, l: 0.5 }, connections: { d: "p1", g: "sx", s: "n1", b: "0" } },
  { op: "add_device", name: "MS2", device: "nfet_01v8", params: { w: 2, l: 0.5 }, connections: { d: "sx", g: "n1", s: "0", b: "0" } },
  { op: "add_device", name: "MS3", device: "pfet_01v8", params: { w: 0.42, l: 20 }, connections: { d: "sx", g: "0", s: "vdd", b: "vdd" } },
  { op: "add_part", kind: "vsource", name: "VL", props: { dc: 0.9 }, connections: { p: "iout", n: "0" } },
  { op: "add_part", kind: "pin", name: "iout", props: { dir: "out" } },
];

/** The mirrors matched, each with dummies: the NMOS dummies have every terminal on ground. */
export const MATCHED: LayoutConstraint[] = [
  { id: "MG1", kind: "matched-group", devices: ["MP1", "MP2", "MP3"], pattern: "interdigitated", dummies: true },
  { id: "MG2", kind: "matched-group", devices: ["MN1", "MN2"], pattern: "common-centroid-1d", dummies: true },
];

export function betaMultiplierProject(extra: PatchOp[] = []): Project {
  const empty: Project = { format: "latchworks.project/0", name: "bm", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, "top", [...BETA_MULTIPLIER, ...extra], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}
