// A project with every field of a cell and of a project filled (several testbenches, views and a view
// configuration choosing them, layout intent, waivers, libraries, comments, RTL, a hardened macro),
// shared by the tests that hold every field to what a consumer does with it: migration
// (project-field-matrix.test.ts) and every store a project is written to and read back from
// (round-trip-matrix.test.ts).

import { loadPdk } from "../core/pdk-node.ts";
import { templateProject } from "../core/model/templates.ts";
import type { Cell, Project } from "../core/model/types.ts";

const sky = loadPdk("sky130");

export function fixture(): Project {
  const base = templateProject("miller_opamp", sky);
  const amp = base.cells[0];
  const tb2 = {
    name: "dc",
    sim: { ...structuredClone(amp.sim), dc: { on: true, source: "supply_core", start: 0, stop: 1.8, step: 0.1 } },
    specs: { measurements: [{ id: "s1", name: "Peak", analysis: "dc" as const, kind: "max", signal: "out", max: 1.8 }], matrix: { corners: ["tt"] } },
    viewConfig: { [`cell:${"amp-id"}`]: "vx" },
  };
  const cell: Cell = {
    ...amp,
    id: "amp-id",
    params: { vcm: "0.9" },
    symbol: { preset: "opamp", halfW: 40, halfH: 40, pins: [], shapes: [] },
    views: [
      { id: "vx", name: "extracted", kind: "extracted", code: ".subckt amp in out vdd vss\nXM1 out in vss vss sky130_fd_pr__nfet_01v8 w=1 l=0.15\n.ends", layoutHash: "h1" },
      { id: "vs", name: "macromodel", kind: "spice", code: ".subckt amp in out vdd vss\n* a model\nXM2 out in vdd vdd sky130_fd_pr__pfet_01v8 w=2 l=0.15\nR1 out vss 1k\n.ends" },
      { id: "vb", name: "behavioural", kind: "behavioral", code: "module amp(input in, output out); assign out = in; endmodule" },
    ],
    testbench: "default",
    testbenches: [{ name: "default", sim: amp.sim, ...(amp.specs ? { specs: amp.specs } : {}) }, tb2],
    viewConfig: { [`cell:amp-id`]: "vx", [`inst:X9`]: "vb" },
    layout: { name: "amp", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [] } as never,
    layoutConstraints: [{ id: "c1", kind: "matched", devices: ["M1", "M2"] }] as never,
    drcWaivers: [{ key: "k1", rule: "met1.2", message: "spacing" }],
  };
  // A cell whose own view has the same id as amp's extraction, but is kept (written by hand, no layout).
  const buf: Cell = { id: "buf-id", name: "buf", parts: [], wires: [], sim: structuredClone(amp.sim), views: [{ id: "vx", name: "model", kind: "spice", code: ".subckt buf a y\nR1 a y 1k\n.ends" }], drcWaivers: [{ key: "k2", rule: "met1.1", message: "width" }] };
  // The parent chooses amp's extraction by cell and by instance, in its own configuration and a testbench's.
  const choose = { "cell:amp-id": "vx", "inst:X1": "vx", "inst:X2": "vx" };
  const top: Cell = {
    id: "top-id", name: "top", wires: [], sim: structuredClone(amp.sim), viewConfig: { ...choose },
    testbenches: [{ name: "default", sim: structuredClone(amp.sim) }, { name: "post", sim: structuredClone(amp.sim), viewConfig: { ...choose } }],
    parts: [{ id: "b1", kind: "block", name: "X1", cell: "amp-id", view: "vx", x: 0, y: 0, rot: 0 } as never, { id: "b2", kind: "block", name: "X2", cell: "buf-id", view: "vx", x: 0, y: 0, rot: 0 } as never],
  };
  return {
    ...base,
    annotate: "region",
    params: { vref: "0.6" },
    libraries: [{ id: "l1", name: "buf", ports: ["a", "y"], raw: ".subckt buf a y\nXP y a vdd vdd sky130_fd_pr__pfet_01v8 w=1 l=0.15\n.ends" }],
    cells: [cell, top, buf],
    comments: [{ id: "cm1", anchor: { kind: "net", cell: "amp-id", net: "tail" }, author: "Ada", text: "check the bias", at: "2026-12-16T00:00:00.000Z" }],
    digital: { files: { "ctr.v": "module ctr(); endmodule\n" }, top: "ctr" } as never,
    macros: { ctr: { manifest: { schemaVersion: 1, cellName: "ctr", contentHash: "0123abcd" } } as never },
    pins: { app: ">=0.3.23 <0.4.0", simulators: { ngspice: "47" }, tools: { magic: "8.3.709", klayout: "0.30.14" }, frozenAt: "2026-12-16T00:00:00.000Z" },
  };
}
