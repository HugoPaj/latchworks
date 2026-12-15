// Every field of a cell and of a project through migration to another PDK: each is kept, migrated,
// cleared or checked, as `MIGRATED_CELL_FIELDS` / `MIGRATED_PROJECT_FIELDS` in core/pdk-migrate.ts say
// (typed over every key, so a new field fails the typecheck until it is decided there). The fixture
// fills every field, so a field the list names and the fixture leaves out fails here too.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { MIGRATED_CELL_FIELDS, MIGRATED_PROJECT_FIELDS, migrateProjectPdk } from "../core/pdk-migrate.ts";
import { templateProject } from "../core/model/templates.ts";
import type { Cell, Project } from "../core/model/types.ts";

const sky = loadPdk("sky130"), ihp = loadPdk("ihp-sg13g2");

function fixture(): Project {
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
    layout: { name: "amp", shapes: [] } as never,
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
    comments: [{ id: "cm1", text: "check the bias" } as never],
    digital: { files: [{ name: "ctr.v", text: "module ctr(); endmodule" }], top: "ctr" } as never,
    macros: { ctr: { manifest: { cellName: "ctr" } } as never },
  };
}

test("every field of a cell and a project is kept, migrated, cleared or checked when the project moves to another PDK", () => {
  const p0 = fixture();
  const cell0 = p0.cells[0];
  for (const k of Object.keys(MIGRATED_CELL_FIELDS)) assert.ok((cell0 as unknown as Record<string, unknown>)[k] !== undefined, `the fixture fills the cell's ${k}`);
  for (const k of Object.keys(MIGRATED_PROJECT_FIELDS)) assert.ok((p0 as unknown as Record<string, unknown>)[k] !== undefined, `the fixture fills the project's ${k}`);

  const { project, report } = migrateProjectPdk(structuredClone(p0), sky, ihp);
  const cell = project.cells[0];
  const flagged = (kind: string, part: string) => report.some((r) => r.kind === kind && r.part === part && r.severity === "warning");

  for (const [k, how] of Object.entries(MIGRATED_CELL_FIELDS)) {
    const was = (cell0 as unknown as Record<string, unknown>)[k], now = (cell as unknown as Record<string, unknown>)[k];
    if (how === "kept") assert.deepEqual(now, was, `cell ${k} kept`);
    if (how === "cleared") assert.equal(now, undefined, `cell ${k} cleared`);
  }
  for (const [k, how] of Object.entries(MIGRATED_PROJECT_FIELDS)) {
    const was = (p0 as unknown as Record<string, unknown>)[k], now = (project as unknown as Record<string, unknown>)[k];
    if (how === "kept") assert.deepEqual(now, was, `project ${k} kept`);
  }

  // Views: the extraction of the cleared layout goes, a SPICE view on the old models is flagged, a Verilog one kept.
  assert.deepEqual(cell.views!.map((v) => v.id), ["vs", "vb"]);
  assert.ok(flagged("view", "extracted") && flagged("view", "macromodel") && !flagged("view", "behavioural"));
  assert.match(report.find((r) => r.part === "macromodel")!.from, /sky130_fd_pr__pfet_01v8/);
  // No choice of the removed view is left: the cell's configuration, a testbench's, a block's.
  assert.deepEqual(cell.viewConfig, { "inst:X9": "vb" });
  assert.deepEqual(cell.testbenches!.find((t) => t.name === "dc")!.viewConfig, {});
  assert.equal((project.cells[1].parts[0] as { view?: string }).view, undefined);
  // In the parent too, read against the cell each choice names: amp's goes, buf's own "vx" stays.
  const top = project.cells[1];
  assert.equal((top.parts[1] as { view?: string }).view, "vx", "another cell's view of the same id is kept");
  assert.deepEqual(top.viewConfig, { "inst:X2": "vx" });
  assert.deepEqual(top.testbenches!.find((t) => t.name === "post")!.viewConfig, { "inst:X2": "vx" });
  assert.deepEqual(project.cells[2].views!.map((v) => v.id), ["vx"]);
  // Waivers name the old rules: they go from a cell with no layout as well.
  assert.equal(project.cells[2].drcWaivers, undefined);
  assert.ok(report.some((r) => r.cell === "buf" && r.part === "DRC waivers"));
  // Every testbench is migrated, not only the one being worked on.
  const dc = cell.testbenches!.find((t) => t.name === "dc")!;
  assert.equal(dc.sim.dc!.stop, 1.2, "the other testbench's supply sweep follows the supply");
  assert.ok(Math.abs(dc.specs!.measurements[0].max! - 1.2) < 1e-6, "its spec limits too");
  assert.ok(dc.specs!.matrix.corners!.every((c) => c in ihp.simulator.ngspice.corners), `its corners are the target's: ${dc.specs!.matrix.corners}`);
  assert.deepEqual(cell.testbenches!.find((t) => t.name === "default")!.sim, cell.sim, "the one being worked on matches the cell's");
  // The layout's waivers go with it; libraries and macros on the old package are flagged.
  assert.ok(report.some((r) => r.part === "DRC waivers" && r.severity === "warning"));
  assert.ok(flagged("library", "buf") && flagged("macro", "ctr"));
  for (const r of report) for (const t of [r.from, r.to, ...r.changes]) assert.doesNotMatch(String(t), /undefined|NaN|\[object/, `${r.cell}/${r.part}: ${t}`);
});
