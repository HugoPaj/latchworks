// The GF180MCU bandgap the dogfood tests build: a self-biased PNP core with a start-up circuit.

import assert from "node:assert/strict";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import type { Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";

const pdk = loadPdk("gf180mcu");

/** The bandgap: PMOS mirror, NMOS followers, PNPs 1:8, R1 for ΔVbe, R2 and Q3 for the output, MS1–MS3 the start-up. */
export const BANDGAP: PatchOp[] = [
  { op: "add_device", name: "MP1", device: "pfet_03v3", params: { w: 4, l: 2 }, connections: { d: "ng", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MP2", device: "pfet_03v3", params: { w: 4, l: 2 }, connections: { d: "pg", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MP3", device: "pfet_03v3", params: { w: 4, l: 2 }, connections: { d: "vref", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MN1", device: "nfet_03v3", params: { w: 4, l: 2 }, connections: { d: "ng", g: "ng", s: "e1", b: "0" } },
  { op: "add_device", name: "MN2", device: "nfet_03v3", params: { w: 4, l: 2 }, connections: { d: "pg", g: "ng", s: "r1", b: "0" } },
  { op: "add_device", name: "Q1", device: "pnp_05p00x05p00", connections: { e: "e1", b: "0", c: "0" } },
  { op: "add_device", name: "Q2", device: "pnp_05p00x05p00", params: { m: 8 }, connections: { e: "e2", b: "0", c: "0" } },
  { op: "add_device", name: "Q3", device: "pnp_05p00x05p00", connections: { e: "e3", b: "0", c: "0" } },
  { op: "add_device", name: "R1", device: "ppolyf_u_1k", value: "10.8k", connections: { p: "r1", n: "e2", b: "0" } },
  { op: "add_device", name: "R2", device: "ppolyf_u_1k", value: "100k", connections: { p: "vref", n: "e3", b: "0" } },
  { op: "add_device", name: "MS1", device: "nfet_03v3", params: { w: 1, l: 1 }, connections: { d: "pg", g: "sx", s: "e1", b: "0" } },
  { op: "add_device", name: "MS2", device: "nfet_03v3", params: { w: 2, l: 1 }, connections: { d: "sx", g: "ng", s: "0", b: "0" } },
  { op: "add_device", name: "MS3", device: "pfet_03v3", params: { w: 0.5, l: 20 }, connections: { d: "sx", g: "0", s: "vdd", b: "vdd" } },
  { op: "add_part", kind: "pin", name: "vref", props: { dir: "out" } },
];

export function bandgapProject(extra: PatchOp[] = []): Project {
  const empty: Project = { format: "latchworks.project/0", name: "bg", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, "top", [...BANDGAP, ...extra], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}
