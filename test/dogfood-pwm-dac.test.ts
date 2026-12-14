// Fixes from taking a mixed-signal PWM DAC on SKY130 through the digital flow and MCP: an 8-bit PWM
// hardened into a macro (its XSPICE model as the cell's view), placed beside an RC filter, laid out,
// signed off and simulated after layout. The model's ports had no directions, so the cell made from
// it guessed them from their names; the digest did not show a cell's views (and offered a template
// for a cell that has one); a duty-cycle spec given as a fraction failed against its value in per
// cent with no word why. The router's notch fill, the extraction's ports for nets only the macro
// uses, and Magic's extraction of a placed macro are tested in layout-router, layout-macro and
// pex-advanced.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { describeCircuit, formatDigestText } from "../core/agent-motifs.ts";
import type { Measurement, Project } from "../core/model/types.ts";
import { cellPorts } from "../core/model/symbols.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { measurementNote, percentScaleNote } from "../app/src/model/specs.ts";

const pdk = loadPdk("sky130");

const MODEL = [".subckt pwm clk rst_n load duty_in_0 pwm_out VPWR VGND", "*.PININFO clk:I rst_n:I load:I duty_in_0:I pwm_out:O VPWR:P VGND:G", "* stand-in body", ".ends pwm", ""].join("\n");

test("a cell made only of a macro's XSPICE view: its pins take the model's directions, the digest lists the view and offers no template", () => {
  const empty: Project = { format: "latchworks.project/0", name: "pwm", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, "pwm", [], pdk, { allowErrors: true });
  const cell = { ...r.cell, views: [{ id: "xspice", name: "XSPICE", kind: "spice" as const, code: MODEL, subckt: "pwm" }] };
  const project = { ...r.project, cells: [cell] };
  assert.deepEqual(cellPorts(cell).map((p) => `${p.name}:${p.dir}`), ["clk:in", "rst_n:in", "load:in", "duty_in_0:in", "pwm_out:out", "VPWR:power", "VGND:ground"]);
  const d = describeCircuit(project, cell, { pdk, project });
  assert.deepEqual(d.views, [{ id: "xspice", kind: "spice", subckt: "pwm", default: true }]);
  assert.match(formatDigestText(d), /^Views: xspice \(spice, \.subckt pwm\): a block of this cell netlists it, the cell having no schematic$/m);
});

test("a per-cent spec given as a fraction says so and what to give; one that fails for real gets no such note", () => {
  const duty: Measurement = { id: "d", name: "Duty", analysis: "tran", kind: "duty", signal: "pw", from: 2e-5, to: 4e-5, min: 0.24, max: 0.26 };
  assert.match(percentScaleNote(duty, 25) ?? "", /^Duty cycle is in per cent.*Give min 24 and max 26\.$/);
  assert.equal(measurementNote(duty, 25), percentScaleNote(duty, 25));
  // A lone upper bound under 1 % is a real limit: 5 % overshoot fails a 0.5 % spec with no such note.
  assert.equal(percentScaleNote({ ...duty, kind: "overshoot", min: undefined, max: 0.5 }, 5), null);
  assert.equal(percentScaleNote({ ...duty, kind: "hb_thd", analysis: "hb", min: undefined, max: 0.5 }, 5), null);
  assert.equal(percentScaleNote(duty, 40), null, "40 % fails 24 … 26 % too");
  assert.equal(percentScaleNote({ ...duty, min: 24, max: 26 }, 25), null, "passes");
  assert.equal(percentScaleNote({ ...duty, min: 24, max: 26 }, 30), null, "limits in per cent already");
  assert.equal(percentScaleNote({ ...duty, kind: "mean", unit: undefined }, 25), null, "a measurement in volts");
});
