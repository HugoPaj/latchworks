// The correlation proof's comparison logic (core/correlation.ts): injected faults, the PEX
// reference parser, how rows are judged and when the run fails. No tools needed; the real
// run is `node tools/correlation.ts` (CI job "correlation").

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { loadPdk } from "../core/pdk-node.ts";
import {
  builtinNetCaps,
  compareCaps,
  correlationFailures,
  injectDrcFault,
  judgeRow,
  laidOutCircuit,
  locatesFault,
  parseMagicCaps,
  removeDevice,
  renderCorrelationMarkdown,
  resizeSchematicDevice,
  shortNets,
  type CorrelationRow,
  type KnownDifference,
} from "../core/correlation.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { createTemplateCell } from "../app/src/model/templates.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import type { Cell, Project } from "../app/src/model/types.ts";

const pdk = loadPdk("sky130");
const circuitOf = (cell: Cell) => {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return toCircuit(cell, { pdk, project }).circuit;
};
const circuit = circuitOf(inverterCell(pdk));
const layout = generateLayoutFromCell(circuit, { pdk });

test("each injected DRC fault breaks the built-in rule it names, where it says", () => {
  assert.deepEqual(runDrc(layout), []);
  for (const fault of ["spacing", "width", "enclosure"] as const) {
    const inj = injectDrcFault(layout, fault);
    const hits = runDrc(inj.layout).filter((v) => v.rule === inj.rule);
    assert.ok(hits.length > 0, `${fault}: the built-in DRC sees it`);
    assert.ok(locatesFault(hits, inj.where), `${fault}: at the place it was drawn`);
    assert.ok(inj.where.y1 > layout.bbox.y2, `${fault}: clear of the cell`);
  }
});

test("each injected LVS fault makes the built-in LVS report a mismatch", () => {
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  const mos = layout.devices[0].id;
  assert.equal(runLvs(circuit, removeDevice(layout, mos), { pdk }).clean, false, "missing device");
  const short = shortNets(layout);
  assert.ok(short && short.nets[0] !== short.nets[1]);
  assert.equal(runLvs(circuit, short!.layout, { pdk }).clean, false, "shorted net");
  assert.equal(runLvs(resizeSchematicDevice(circuit, mos), layout, { pdk }).clean, false, "resized device");
});

test("the laid-out circuit leaves out parts with no layout; the built-in LVS says the whole schematic is not laid out", () => {
  const opamp = circuitOf(createTemplateCell("miller_opamp", pdk));
  const l = generateLayoutFromCell(opamp, { pdk });
  const laid = laidOutCircuit(opamp, l);
  const ids = new Set(laid.instances.map((i) => i.id));
  for (const d of l.devices) assert.ok(ids.has(d.id), `${d.id} kept`);
  assert.ok(!laid.instances.some((i) => "passive" in i || "probe" in i), "ideal passives and probes left out");
  const onLaid = runLvs(laid, l, { pdk }), whole = runLvs(opamp, l, { pdk });
  assert.equal(onLaid.verdict, "clean");
  assert.equal(whole.devicesMatch, true, "the laid-out devices match either way");
  assert.equal(whole.verdict, "incomplete", "the compensation network has no layout");
  assert.equal(whole.clean, false);
  assert.deepEqual(whole.unlaid.chip.map((p) => p.id), ["CC", "RZ"]);
});

test("Magic's capacitors become totals per net, ground excluded, in farads", () => {
  const spice = ["X0 out in 0 0 sky130_fd_pr__nfet_01v8 w=1 l=0.15", "C0 vdd in 0.61492f", "C1 vdd out 0.54728f", "C2 in out 531.13a", "C3 out 0 1.14497f", "C4 in VSUBS 1.04781f", "* C5 x y 1f"].join("\n");
  const caps = parseMagicCaps(spice);
  assert.deepEqual([...caps.keys()].sort(), ["in", "out", "vdd"]);
  assert.ok(Math.abs(caps.get("in")! - (0.61492 + 0.53113 + 1.04781) * 1e-15) < 1e-21);
  assert.ok(Math.abs(caps.get("vdd")! - (0.61492 + 0.54728) * 1e-15) < 1e-21);
});

test("built-in totals add coupling to ground capacitance; ratios are judged against the tolerance", () => {
  const ours = builtinNetCaps({ nets: [{ net: "a", r: 0, c: 1e-15, terminals: 1 }, { net: "0", r: 0, c: 5e-15, terminals: 1 }], coupling: [{ a: "a", b: "b", c: 1e-15 }, { a: "0", b: "a", c: 1e-15 }] });
  assert.equal(ours.has("0"), false);
  assert.ok(Math.abs(ours.get("a")! - 3e-15) < 1e-24);
  const rows = compareCaps(new Map([["a", 3e-15], ["b", 1e-15], ["only_ours", 1e-15]]), new Map([["a", 2e-15], ["b", 0.4e-15], ["only_theirs", 1e-15]]), { lo: 0.5, hi: 2 });
  assert.deepEqual(rows.map((r) => [r.net, Number(r.ratio!.toFixed(2)), r.within]), [["a", 1.5, true], ["b", 2.5, false]]);
});

const row = (over: Partial<CorrelationRow>): Omit<CorrelationRow, "outcome" | "note"> => ({
  pdk: "p",
  circuit: "c",
  check: "DRC",
  variant: "as generated",
  placeholders: [],
  builtin: { clean: true, count: 0 },
  references: [{ name: "Magic DRC", status: "ran", clean: true, count: 0 }],
  ...over,
});

test("rows agree, differ, are expected or known, or have no reference", () => {
  assert.equal(judgeRow(row({})).outcome, "agree");
  const dirty = row({ references: [{ name: "Magic DRC", status: "ran", clean: false, count: 3 }] });
  assert.equal(judgeRow(dirty).outcome, "differs");
  assert.equal(judgeRow({ ...dirty, placeholders: ["PNP"] }).outcome, "expected difference");
  const known: KnownDifference[] = [{ pdk: "p", circuit: "c", check: "DRC", variant: "as generated", reference: "Magic DRC", why: "Because." }];
  const k = judgeRow(dirty, known);
  assert.equal(k.outcome, "known difference");
  assert.equal(k.note, "Because.");
  assert.equal(judgeRow(row({ references: [{ name: "Magic DRC", status: "none" }] })).outcome, "no reference");
  // A reference compared with another built-in verdict: Netgen against the whole chip schematic
  // agrees with the built-in LVS's whole verdict (parts without layout counted), not with its device match.
  const lvsRow = row({ check: "LVS", builtin: { clean: true, count: 0, unlaid: 2 } });
  const asDrawn = { name: "Netgen, as drawn", status: "ran" as const, clean: false };
  assert.equal(judgeRow({ ...lvsRow, references: [{ name: "Netgen LVS", status: "ran", clean: true }, { ...asDrawn, against: { clean: false, count: 2 } }] }).outcome, "agree");
  assert.equal(judgeRow({ ...lvsRow, references: [{ name: "Netgen LVS", status: "ran", clean: true }, { ...asDrawn, against: { clean: true, count: 0 } }] }).outcome, "differs", "a whole-schematic mismatch the built-in calls clean is a disagreement");
  assert.equal(judgeRow({ ...lvsRow, references: [asDrawn] }).outcome, "differs", "without its own verdict it is compared with the device match");
});

test("an injected fault agrees only when both sides find it at the place it was drawn", () => {
  const base = row({ variant: "spacing", builtin: { clean: false, count: 1, located: true } });
  assert.equal(judgeRow({ ...base, references: [{ name: "Magic DRC", status: "ran", clean: false, count: 2, located: true }] }).outcome, "agree");
  assert.equal(judgeRow({ ...base, references: [{ name: "Magic DRC", status: "ran", clean: false, count: 2, located: false }] }).outcome, "differs");
  assert.equal(judgeRow({ ...base, builtin: { clean: false, count: 1, located: false }, references: [{ name: "Magic DRC", status: "ran", clean: false, count: 2, located: true }] }).outcome, "differs");
});

test("PEX rows agree only when every net is within the tolerance", () => {
  const pex = (ratio: number) => row({ check: "PEX", builtin: { detail: "x" }, references: [{ name: "Magic PEX", status: "ran" }], caps: [{ net: "a", builtin: ratio, reference: 1, ratio, within: ratio >= 0.5 && ratio <= 2 }] });
  assert.equal(judgeRow(pex(1.2)).outcome, "agree");
  assert.equal(judgeRow(pex(2.4)).outcome, "differs");
});

test("the run fails on a new disagreement and on a known difference that went away", () => {
  const known: KnownDifference[] = [{ pdk: "p", circuit: "c", check: "DRC", variant: "as generated", reference: "Magic DRC", why: "Because." }];
  const agreeing = judgeRow(row({}), known);
  assert.match(correlationFailures([agreeing], known).join(), /now agrees; remove it/);
  const differing = judgeRow(row({ circuit: "d", references: [{ name: "Magic DRC", status: "ran", clean: false, count: 1 }] }), known);
  assert.match(correlationFailures([differing], known).join(), /d DRC \(as generated\): Disagrees with Magic DRC/);
  assert.deepEqual(correlationFailures([judgeRow(row({ references: [{ name: "Magic DRC", status: "ran", clean: false, count: 1 }] }), known)], known), []);
});

test("the table lists every row, marks placeholders and flags ratios out of tolerance", () => {
  const rows = [
    judgeRow(row({})),
    judgeRow(row({ circuit: "bg", placeholders: ["PNP"], references: [{ name: "Magic DRC", status: "ran", clean: false, count: 9 }] })),
    judgeRow(row({ check: "PEX", builtin: { detail: "1 fF on 1 net" }, references: [{ name: "Magic PEX", status: "ran" }], caps: [{ net: "a", builtin: 3e-15, reference: 1e-15, ratio: 3, within: false }] })),
  ];
  const md = renderCorrelationMarkdown({ date: "2026-01-01", tools: [{ name: "Magic", version: "8.3" }], pdks: [{ id: "p", version: "1" }], tolerance: { lo: 0.5, hi: 2 }, rows, missing: [] });
  assert.match(md, /Magic 8\.3/);
  assert.match(md, /\| p \| bg † \| as generated \| clean \| 9 found \| expected difference \|/);
  assert.match(md, /\| a \| 3\.00 \| 1\.00 \| 3\.00 \*\*out of tolerance\*\* \|/);
  assert.match(md, /1 agree, 1 differ/);
});
