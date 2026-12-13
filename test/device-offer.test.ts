// What each package offers per device, and why not: values a package withholds (SKY130's ESD
// NMOS widths whose single finger breaks LU.2), a fixed foundry cell's one size (IHP's HBTs),
// and every device's sign-off standing with its note, as the properties panel, the device
// picker, the checks, the tapeout precheck, the CLI and the MCP server show them. Also the
// device cells Netgen compares as closed boxes written from the package's pins (IHP's HBTs and
// ESD diodes): the abstract, the schematic side and the report, from captured Netgen output.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deviceOrientationNote, deviceSignoff, paramChoices, signoffExceptionAt, signoffExceptions, paramValueProblem, withheldValueWarning } from "../core/device-offer.ts";
import { flipLayoutInstance, generateLayoutFromCell, rotateLayoutInstance, runDrc } from "../core/layout.ts";
import { flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { boxedDeviceCircuit, buildSignoffJob, cellLocalBox, foundryRecord, klayoutLvsDeviceDifferences, lvsDeviceRecord, lvsBlackBoxes, lvsBlackBoxLef, parseNetgenReport, pinAbstractLef, readSignoffRun, signoffCoverageNote, signoffFoundryCells, signoffRemarks, unprovenDeviceReasons, type SignoffJob } from "../core/signoff.ts";
import { runChecks } from "../core/model/checks.ts";
import { patchSchematic } from "../core/agent-ops.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { emptyCell, inverterCell } from "../app/src/model/examples.ts";
import { SHUTTLE_TEMPLATES, runTapeoutPrecheck } from "../core/digital-flow.ts";
import type { Project } from "../core/model/types.ts";
import type { Pdk } from "../core/pdk.ts";
import { provideStandIns } from "./fixtures/foundry-standin.ts";
import { foundryCellLayout } from "../core/foundry-cells.ts";
import type { LayoutCell } from "../core/layout.ts";

const sky = loadPdk("sky130");
const ihp = loadPdk("ihp-sg13g2");
// The foundry cells' GDS as stand-ins: this suite runs without an installed PDK.
provideStandIns([sky, ihp]);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/signoff/${name}`, import.meta.url), "utf8");
const ESD = "esd_nfet_g5v0d10v5";
/** A copy of a package with one device not signed off, and why (every device of the shipped packages is). */
const withUnready = (pdk: Pdk, id: string): Pdk => ({
  ...pdk,
  layout: { ...pdk.layout!, devices: { ...pdk.layout!.devices, [id]: { ...pdk.layout!.devices?.[id], signoff: false, signoffExcept: undefined, signoffNote: "Magic DRC flags it (a stand-in reason for this test). Draw it by hand." } } },
});
const one = (pdk: Pdk, device: string, conn: Record<string, string>, params: Record<string, number> = {}): Circuit => ({ format: "latchworks.circuit/0", name: "one", ground: "0", instances: [{ id: "X1", device, conn, params }], analyses: [] }) as Circuit;
const projectOf = (pdk: Pdk): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

// ---------- 1. widths a package withholds ----------

test("SKY130 ESD NMOS: only the five LU.2-clean widths are offered; the other three say why", () => {
  const w = sky.devices.find((d) => d.id === ESD)!.params.w;
  assert.deepEqual(paramChoices(sky, ESD, "w"), [17.5, 19.5, 21.5, 23.5, 26.5]);
  assert.equal(w.max, 26.5);
  assert.deepEqual(w.withheld?.values, [30.25, 40.31, 50.99]);
  assert.match(w.withheld!.reason, /LU\.2/);
  for (const v of [30.25, 40.31, 50.99]) {
    const why = paramValueProblem(sky, ESD, "w", v)!;
    assert.match(why, new RegExp(`Width ${v} µm is not offered for ESD NMOS 5 V: .*latch-up rule LU\\.2.*Choose one of 17\\.5, 19\\.5, 21\\.5, 23\\.5, 26\\.5 µm\\.$`));
  }
  for (const v of [17.5, 26.5]) assert.equal(paramValueProblem(sky, ESD, "w", v), null);
  // the ESD PMOS is clean at all eight of its widths (Magic DRC, KLayout DRC, Netgen LVS): nothing withheld
  const p = sky.devices.find((d) => d.id === "esd_pfet_g5v0d10v5")!.params.w;
  assert.equal(p.withheld, undefined);
  assert.equal(p.choices?.length, 8);
  // every package: a withheld value is never also offered, and says why in a sentence
  for (const pdk of listPdkIds().map(loadPdk))
    for (const d of pdk.devices)
      for (const [k, def] of Object.entries(d.params)) {
        if (!def.withheld) continue;
        assert.ok(def.withheld.reason.length > 40, `${d.id}.${k}: a reason`);
        assert.ok(def.withheld.values.every((v) => !def.choices?.includes(v)), `${d.id}.${k}: withheld values are not choices`);
      }
});

test("a withheld width: it simulates with a warning (checks, netlist); layout, sign-off and the tapeout precheck refuse it; an agent cannot set it", () => {
  const conn = { d: "a", g: "0", s: "0", b: "0" };
  // The netlist is written (the models have the width), with a comment that says why it cannot be laid out and which widths can.
  const net = buildNetlist(one(sky, ESD, conn, { w: 30.25, l: 0.55 }), sky);
  const warning = net.split("\n").find((l) => l.startsWith("* Warning: X1:"))!;
  assert.match(warning, /^\* Warning: X1: Width 30\.25 µm of ESD NMOS 5 V simulates \(the models have it\), but it cannot be laid out as drawn: .*LU\.2.* sign-off and the tapeout precheck refuse it\. To lay it out, choose one of 17\.5, 19\.5, 21\.5, 23\.5, 26\.5 µm\.$/);
  const devLine = net.split("\n").findIndex((l) => /^XX1 /i.test(l) || /^X1 /i.test(l) || /^MX1 /i.test(l));
  assert.ok(devLine > net.split("\n").indexOf(warning), "the device line follows its warning");
  assert.match(net, /w=30\.25/i, "the device is simulated at the saved width");
  assert.doesNotMatch(buildNetlist(one(sky, ESD, conn, { w: 26.5, l: 0.55 }), sky), /Warning/);
  assert.equal(withheldValueWarning(sky, ESD, "w", 26.5), null, "an offered width has no warning");
  // A width the models do not have at all is still refused, with the plain message.
  assert.throws(() => buildNetlist(one(sky, ESD, conn, { w: 18, l: 0.55 }), sky), /Width 18 um is not available for ESD NMOS 5 V; choose one of 17\.5, 19\.5, 21\.5, 23\.5, 26\.5 um/);

  // A saved project with the withheld width loads and simulates; the check is a warning that says why and what to pick.
  const project = projectOf(sky);
  const env = { pdk: sky, project };
  const added = patchSchematic(emptyCell("esd"), [{ op: "add_device", name: "M1", device: ESD, params: { w: 26.5 }, connections: { d: "pad", g: "0", s: "0", b: "0" } }], env);
  assert.ok(added.ok, added.errors.join("; "));
  const saved = { ...added.cell, parts: added.cell.parts.map((p) => (p.name === "M1" ? { ...p, params: { ...p.params, w: 30.25 } } : p)) };
  const issues = runChecks(saved, env);
  const issue = issues.find((i) => i.id.startsWith("param-") && i.title.includes("30.25"))!;
  assert.equal(issue.severity, "warning", "not an error: the project still simulates");
  assert.match(issue.title, /it simulates, but cannot be laid out as drawn/);
  assert.match(issue.fix, /simulates \(the models have it\), but it cannot be laid out as drawn: .*LU\.2.*choose one of 17\.5, 19\.5, 21\.5, 23\.5, 26\.5 µm/);
  assert.ok(!issues.some((i) => i.severity === "error" && i.parts?.includes(issue.parts![0])), "no error on the part");
  assert.doesNotThrow(() => buildNetlist(toCircuit(saved, env).circuit, sky));

  // An agent (MCP patch_schematic) is refused, with the widths on offer and why.
  const set = patchSchematic(added.cell, [{ op: "set_params", name: "M1", params: { w: 40.31 } }], env);
  assert.equal(set.ok, false);
  assert.match(set.errors.join(" "), /M1\.w: Width 40\.31 µm is not offered .*LU\.2.*Choose one of 17\.5, 19\.5, 21\.5, 23\.5, 26\.5 µm/);
  const add = patchSchematic(emptyCell("esd"), [{ op: "add_device", name: "M2", device: ESD, params: { w: 50.99 }, connections: { d: "pad", g: "0", s: "0", b: "0" } }], env);
  assert.equal(add.ok, false);
  assert.match(add.errors.join(" "), /M2\.w: Width 50\.99 µm is not offered/);
  assert.ok(patchSchematic(added.cell, [{ op: "set_params", name: "M1", params: { w: 21.5 } }], env).ok, "an offered width is set");

  // The generator still draws it (a saved project opens), but as a placeholder, and says why.
  const layout = generateLayoutFromCell(one(sky, ESD, conn, { w: 30.25, l: 0.55 }), { pdk: sky });
  assert.ok(layout.devices.some((d) => d.id === "X1" && d.placeholder), "drawn as a placeholder");
  assert.ok(layout.notes.some((n) => /^X1: Width 30\.25 µm is not offered .*LU\.2.*placeholder, not for tapeout/.test(n)), layout.notes.join("\n"));
  assert.ok(runDrc(layout).some((v) => v.rule === "tap-distance"), "the built-in DRC sees the latch-up distance");
  const clean = generateLayoutFromCell(one(sky, ESD, conn, { w: 26.5, l: 0.55 }), { pdk: sky });
  assert.ok(!clean.devices.some((d) => d.placeholder));
  assert.deepEqual(runDrc(clean), []);
  assert.match(signoffCoverageNote(sky, layout)!, /ESD NMOS 5 V: the generated shape is not proven on the foundry.s decks.*Why: ESD NMOS 5 V: Drawn as a placeholder at a size the package does not offer/);
  // ... and the tapeout precheck fails on it.
  const pre = runTapeoutPrecheck({ template: SHUTTLE_TEMPLATES[0], layout, pdk: sky });
  assert.equal(pre.pass, false);
  assert.equal(pre.items.find((i) => i.id === "devices")!.status, "fail");
  assert.equal(pre.items.find((i) => i.id === "drc")!.status, "fail", "the built-in DRC sees the latch-up distance");
});

// ---------- 3. fixed foundry cells: only the sizes that exist ----------

test("a fixed foundry cell offers its one size; another is refused for agents and kept, with a note, in a saved project", () => {
  // IHP's HBTs are drawn as the foundry's cells at Nx=1 (and le=1 µm): the only values on offer.
  assert.deepEqual(paramChoices(ihp, "npn13G2", "nx"), [1]);
  assert.deepEqual(paramChoices(ihp, "npn13G2l", "le"), [1]);
  assert.equal(paramChoices(ihp, "npn13G2", "m"), undefined, "the multiplier stays free");
  assert.match(paramValueProblem(ihp, "npn13G2l", "le", 2.5)!, /Emitter length 2\.5 µm is not available for .*: the foundry ships it only as its fixed cell npn13G2L, drawn with le = 1 µm\. Set le to 1 and use the multiplier m for more\./);
  assert.equal(paramValueProblem(ihp, "npn13G2l", "le", 2.5, { fixedCell: false }), null, "the models take it: it simulates");
  // Every package: each device laid out as a fixed cell offers exactly the cell's values.
  for (const pdk of listPdkIds().map(loadPdk))
    for (const [id, dl] of Object.entries(pdk.layout?.devices ?? {}))
      for (const [k, v] of Object.entries((dl.cell && pdk.layout?.cells?.[dl.cell]?.params) || {})) assert.deepEqual(paramChoices(pdk, id, k), [v], `${pdk.id} ${id}.${k}`);

  const project = projectOf(ihp);
  const env = { pdk: ihp, project };
  const added = patchSchematic(emptyCell("hbt"), [{ op: "add_device", name: "Q1", device: "npn13G2", connections: { c: "c", b: "b", e: "0", s: "0" } }], env);
  assert.ok(added.ok, added.errors.join("; "));
  const set = patchSchematic(added.cell, [{ op: "set_params", name: "Q1", params: { nx: 2 } }], env);
  assert.equal(set.ok, false);
  assert.match(set.errors.join(" "), /Q1\.nx: .* not available for .*fixed cell npn13G2, drawn with nx = 1\. Set nx to 1 and use the multiplier m for more\./);
  assert.ok(patchSchematic(added.cell, [{ op: "set_params", name: "Q1", params: { m: 3 } }], env).ok, "the multiplier is free");

  // A saved project with nx=2 still loads and simulates; the check warns how to fix it, and the layout is a placeholder with a note.
  const saved = { ...added.cell, parts: added.cell.parts.map((p) => (p.name === "Q1" ? { ...p, params: { ...p.params, nx: 2 } } : p)) };
  const issue = runChecks(saved, env).find((i) => i.id.startsWith("param-") && /Q1/.test(i.title))!;
  assert.equal(issue.severity, "warning", "not an error: the project still simulates");
  assert.match(issue.title, /only draw a placeholder/);
  assert.match(issue.fix, /Set nx to 1/);
  const circuit = toCircuit(saved, env).circuit;
  assert.doesNotThrow(() => buildNetlist(circuit, ihp));
  const layout = generateLayoutFromCell(circuit, { pdk: ihp });
  assert.ok(layout.devices.some((d) => d.placeholder));
  assert.ok(layout.notes.some((n) => /fixed cell of that size only, so this one is a placeholder/.test(n)));
  assert.match(unprovenDeviceReasons(ihp, layout)[0].reason, /size the package does not offer/);
});

// ---------- 4. sign-off notes ----------

test("every device's sign-off standing: not ready says why; ready foundry cells say how they are checked", () => {
  for (const pdk of listPdkIds().map(loadPdk))
    for (const d of pdk.devices) {
      const s = deviceSignoff(pdk, d.id);
      assert.equal(s.ready, !!pdk.layout?.devices?.[d.id]?.signoff, `${pdk.id} ${d.id}`);
      if (!s.ready) assert.equal(s.note, pdk.layout!.devices![d.id].signoffNote, `${pdk.id} ${d.id}: the package's own reason`);
    }
  // Every SKY130 device is signed off now; one marked unready in a copy of the package gives its own note.
  const unready = withUnready(sky, ESD);
  assert.equal(deviceSignoff(unready, ESD).ready, false);
  assert.equal(deviceSignoff(unready, ESD).note, unready.layout!.devices![ESD].signoffNote);
  assert.equal(deviceSignoff(sky, sky.defaultDevices.nmos).note, null, "a plain signed-off transistor needs no note");
  assert.match(deviceSignoff({ ...sky, layout: undefined }, ESD).note!, /no layout section/);
  // IHP's HBTs and ESD diodes: Netgen checks them as closed boxes; Magic's findings inside IHP's cell are counted.
  const hbt = deviceSignoff(ihp, "npn13G2");
  assert.equal(hbt.ready, true);
  assert.match(hbt.note!, /IHP Microelectronics' own cell npn13G2.*Netgen LVS checks it as a closed box.*Magic DRC reports 4 findings \("LU\.d, LU\.d1"\) inside IHP Microelectronics' own cell for each copy: they are IHP Microelectronics'/);
  assert.match(deviceSignoff(ihp, "npn13G2l").note!, /Magic DRC reports 5 findings \("LU\.d, LU\.d1", "No unrelated diffusion or well may exist in the NPN area"\)/);
  for (const id of ["diodevdd_2kv", "diodevdd_4kv", "diodevss_2kv", "diodevss_4kv"]) {
    const s = deviceSignoff(ihp, id);
    assert.equal(s.ready, true, id);
    assert.match(s.note!, /closed box.*Every deck is clean on it\./, id);
  }
  assert.equal(deviceSignoff(ihp, "pnpMPA").note, null, "a foundry cell opened up in LVS, clean everywhere: nothing to add");
});

test("the coverage note and the tapeout precheck say why each placeholder is one; the remarks list the closed boxes", () => {
  const project = projectOf(sky);
  const cell = inverterCell(sky);
  const inv = toCircuit(cell, { pdk: sky, project: { ...project, cells: [cell] } }).circuit;
  const layout = generateLayoutFromCell(inv, { pdk: sky });
  // Every SKY130 device is signed off now: mark one unready in a copy of the package.
  const pkg = withUnready(sky, ESD);
  const other = pkg.devices.find((d) => d.id === ESD)!;
  const mixed = { ...layout, devices: [...layout.devices, { ...layout.devices[0], id: "X9", device: other.id }] };
  const reasons = unprovenDeviceReasons(pkg, mixed);
  assert.deepEqual(reasons.map((r) => r.id), [other.id]);
  assert.equal(reasons[0].reason, pkg.layout!.devices![other.id].signoffNote);
  assert.ok(signoffCoverageNote(pkg, mixed)!.endsWith(`Why: ${other.label}: ${pkg.layout!.devices![other.id].signoffNote}`));
  const pre = runTapeoutPrecheck({ template: SHUTTLE_TEMPLATES[0], layout: mixed, pdk: pkg });
  const item = pre.items.find((i) => i.id === "devices")!;
  assert.equal(item.status, "fail");
  assert.ok(item.detail.includes(pkg.layout!.devices![other.id].signoffNote!), item.detail);
  // a layout of IHP's closed-box cells: no placeholder, and the remarks say how each is checked
  const hbt = generateLayoutFromCell(one(ihp, "npn13G2", { c: "a", b: "b", e: "0", s: "0" }), { pdk: ihp });
  assert.equal(signoffCoverageNote(ihp, hbt), null);
  assert.deepEqual(signoffRemarks(ihp, hbt).map((r) => r.id), ["npn13G2"]);
  assert.match(signoffRemarks(ihp, hbt)[0].note, /closed box/);
});

// ---------- 2. foundry device cells as closed boxes for Netgen ----------

test("IHP's HBTs and ESD diodes are boxed from their declared pins: the package says so, nothing in core names them", () => {
  const bb = ihp.layout!.lvsBlackBox!;
  assert.deepEqual(bb.fromPins, ["npn13G2", "npn13G2L", "npn13G2V", "diodevdd_2kv", "diodevdd_4kv", "diodevss_2kv", "diodevss_4kv"]);
  for (const id of bb.fromPins!) assert.ok(ihp.layout!.cells![id].device, `${id} is a device cell`);
  assert.equal(loadPdk("gf180mcu").layout?.lvsBlackBox, undefined);
  assert.equal(loadPdk("sky130").layout?.lvsBlackBox?.fromPins, undefined, "SKY130 boxes its pad library only");
  const lef = pinAbstractLef(ihp, ["npn13G2", "diodevdd_2kv"]);
  assert.match(lef, /^VERSION 5\.7 ;/);
  assert.match(lef, /MACRO npn13G2\n {4}CLASS BLOCK ;\n {4}ORIGIN 0\.000 0\.000 ;\n {4}FOREIGN npn13G2 0\.000 0\.000 ;\n {4}SIZE 6\.700 BY 7\.110 ;/);
  // the emitter on Metal2 in the structure's own coordinates (negative ones kept), the base and collector on Metal1
  assert.match(lef, /PIN e\n {4}DIRECTION INOUT ;\n {4}PORT\n {6}LAYER Metal2 ;\n {8}RECT -0\.745 -0\.780 0\.745 0\.770 ;/);
  assert.match(lef, /PIN b[\s\S]*?LAYER Metal1 ;\n {8}RECT -0\.965 -1\.260 -0\.675 -1\.020 ;/);
  assert.match(lef, /MACRO diodevdd_2kv[\s\S]*PIN vss[\s\S]*LAYER Metal1 ;[\s\S]*END diodevdd_2kv/);
  assert.doesNotMatch(lef, /\bOBS\b/);
  assert.throws(() => pinAbstractLef(ihp, ["nope"]), /lists "nope" under layout\.lvsBlackBox\.fromPins.*Add it under layout\.cells/);
});

test("a layout with a boxed device cell: Netgen gets the pin abstract, the schematic gets one box per copy, no foundry LEF needed", () => {
  const circuit = one(ihp, "npn13G2", { c: "a", b: "b", e: "0", s: "0" }, { m: 2 });
  const layout = generateLayoutFromCell(circuit, { pdk: ihp });
  assert.deepEqual(lvsBlackBoxes(ihp, layout), ["npn13G2"]);
  assert.equal(lvsBlackBoxLef(ihp, layout), null, "the abstract comes from the package, not the foundry's LEF");
  const job = buildSignoffJob("lvs-netgen", { pdk: ihp, layout, circuit });
  assert.deepEqual(job.blackBoxes, ["npn13G2"]);
  assert.deepEqual(job.blackBoxDevices, ["npn13G2"]);
  const file = (n: string) => job.files.find((f) => f.name === n)!.text!;
  assert.match(file("abstracts.lef"), /MACRO npn13G2/);
  const tcl = file("extract.tcl");
  assert.ok(tcl.indexOf("lef read abstracts.lef") < tcl.indexOf("gds noduplicates true"), tcl);
  assert.match(tcl, /ext2spice blackbox on/);
  // the schematic: the box is empty, has the cell's pins (no substrate: the box has no such pin), and m=2 is two boxes
  const sch = file("schematic.spice");
  assert.match(sch, /^\.subckt npn13G2 e b c\n\.ends npn13G2$/m);
  assert.match(sch, /^XX1_m1 0 b a npn13G2$/m);
  assert.match(sch, /^XX1_m2 0 b a npn13G2$/m);
  assert.doesNotMatch(sch, /Nx=|le=/, "a closed box has no parameters");
  assert.ok(job.steps[1].args.includes("-blackbox"));
  // the GDS has the structure empty (only placed)
  assert.ok(job.files.some((f) => f.name.endsWith(".gds")));
  // Magic DRC and KLayout keep the full foundry cell (it is not boxed there)
  for (const c of ["drc-magic", "drc-klayout", "lvs-klayout"] as const) assert.equal(buildSignoffJob(c, { pdk: ihp, layout, circuit }).blackBoxes, undefined, c);
  // a schematic device of another boxed kind becomes its own box, so a wrong kind shows as a count difference
  const swapped = boxedDeviceCircuit({ ...circuit, instances: [{ ...(circuit.instances[0] as object), device: "npn13G2v" }] } as Circuit, ihp);
  assert.deepEqual(swapped.instances.map((i) => ("block" in i ? i.block : "")), ["npn13G2V", "npn13G2V"]);
  // and a layout without boxed cells keeps the ordinary comparison
  const cell = inverterCell(ihp);
  const inv = toCircuit(cell, { pdk: ihp, project: { ...projectOf(ihp), cells: [cell] } }).circuit;
  assert.equal(buildSignoffJob("lvs-netgen", { pdk: ihp, layout: generateLayoutFromCell(inv, { pdk: ihp }), circuit: inv }).blackBoxes, undefined);
});

test("Netgen's reports on boxed device cells (captured): a match, a wrong kind and a wrong net", () => {
  const job = { check: "lvs-netgen", pdkId: "ihp-sg13g2", title: "LVS with Magic and Netgen", files: [], steps: [{ tool: "magic", args: [] }, { tool: "netgen", args: [] }], outputs: ["layout.spice", "lvs.txt"], blackBoxes: ["npn13G2"], blackBoxDevices: ["npn13G2"] } as unknown as SignoffJob;
  const run = (report: string) => readSignoffRun(job, { steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })), outputs: { "layout.spice": "x", "lvs.txt": report } });
  const ok = run(fixture("netgen-devicebox-match.txt"));
  assert.equal(ok.clean, true);
  assert.equal(ok.summary, "LVS with Magic and Netgen: the layout matches the schematic (foundry device cells compared as closed boxes).");
  assert.match(ok.note!, /device cells \(npn13G2\) were compared as closed boxes with their terminals as pins: each copy must be present, of the right kind and wired to the right nets/);
  // A wrong kind: Netgen merges the parallel copies ("(2->1)"); the count before merging is reported.
  const kind = parseNetgenReport(fixture("netgen-devicebox-wrong-kind.txt"));
  assert.equal(kind.clean, false);
  assert.ok(kind.findings.some((f) => f.message === "npn13G2: 2 in the layout, none in the schematic."), JSON.stringify(kind.findings));
  assert.ok(kind.findings.some((f) => f.message === "npn13G2V: none in the layout, 2 in the schematic."), JSON.stringify(kind.findings));
  // A wrong net: the mismatch fragments pair a net of one name with another ("Net: out |Net: in").
  const net = parseNetgenReport(fixture("netgen-devicebox-wrong-net.txt"));
  assert.equal(net.clean, false);
  assert.ok(net.findings.some((f) => /^These nets connect differently in the layout and the schematic: .*\bin\b.*\bout\b|.*\bout\b.*\bin\b/.test(f.message)), JSON.stringify(net.findings));
  const bad = run(fixture("netgen-devicebox-wrong-net.txt"));
  assert.match(bad.summary, /\(foundry device cells compared as closed boxes\)$/);
});

test("a foundry cell a deck reads by orientation (IHP's HBTs) is never turned a quarter; a half turn and mirrors are fine", () => {
  for (const id of ["npn13G2", "npn13G2l", "npn13G2v"]) {
    const layout = generateLayoutFromCell(one(ihp, id, { c: "a", b: "b", e: "en", s: "0" }), { pdk: ihp });
    assert.throws(() => rotateLayoutInstance(layout, "X1", { turns: 1 }), /X1 is the foundry's cell npn13G2[LV]?, which cannot be turned a quarter: IHP's KLayout LVS deck measures the emitter's length .* Mirror it instead \(mirrored both ways it is turned a half\)\./);
    assert.throws(() => rotateLayoutInstance(layout, "X1", { turns: 3 }), /cannot be turned a quarter/);
    const half = rotateLayoutInstance(layout, "X1", { turns: 2 });
    assert.equal(half.refs!.find((r) => r.device === "X1")!.rot, 180);
    assert.deepEqual(runDrc(half), []);
    assert.doesNotThrow(() => flipLayoutInstance(layout, "X1", "x"));
    const ref = layout.refs!.find((r) => r.device === "X1")!.id;
    assert.throws(() => rotateRef(layout, ref), /cannot be turned a quarter/);
    // mirrored both ways: turned a half, allowed
    const both = flipRef(flipRef(layout, ref, "x"), ref, "y");
    assert.equal(both.refs!.find((r) => r.id === ref)!.rot, 180);
  }
  // a cell without the declaration still turns a quarter
  const pnp = generateLayoutFromCell(one(ihp, "pnpMPA", { c: "0", b: "b", e: "a" }), { pdk: ihp });
  assert.doesNotThrow(() => rotateLayoutInstance(pnp, "X1", { turns: 1 }));
});

test("an upright foundry cell says before a turn that it cannot be turned 90°, why, and that a mirror or a half turn works", () => {
  for (const id of ["npn13G2", "npn13G2l", "npn13G2v"]) {
    const note = deviceOrientationNote(ihp, id)!;
    assert.match(note, /^Cannot be turned 90° in the layout: it is IHP Microelectronics' own cell npn13G2[LV]?\. IHP's KLayout LVS deck measures the emitter's length along the cell's own vertical axis, .* Mirror it, or turn it 180°, instead: both are allowed\.$/, id);
    assert.ok(note.includes(ihp.layout!.cells![ihp.layout!.devices![id].cell!].upright!), `${id}: the package's own reason`);
  }
  // a foundry cell without `upright`, a drawn device, and every device of the other packages: nothing to say
  assert.equal(deviceOrientationNote(ihp, "pnpMPA"), null);
  assert.equal(deviceOrientationNote(ihp, ihp.defaultDevices.nmos), null);
  for (const pdk of [sky, loadPdk("gf180mcu")]) for (const d of pdk.devices) assert.equal(deviceOrientationNote(pdk, d.id), null, `${pdk.id} ${d.id}`);
});

// ---------- 5. a deck's findings inside a foundry cell, held to what the package records ----------

test("Magic DRC with findings inside the foundry's cells (captured, two npn13G2L): an exact match passes; more, fewer, another rule or one of ours fails", () => {
  const circuit = one(ihp, "npn13G2l", { c: "a", b: "b", e: "0", s: "0" }, { m: 2 });
  const layout = generateLayoutFromCell(circuit, { pdk: ihp });
  const cells = signoffFoundryCells(layout, { pdk: ihp, check: "drc-magic" });
  assert.deepEqual(cells.map((c) => [c.id, c.structure, c.expected?.count]), [["X1", "npn13G2L", 5], ["X1_2", "npn13G2L", 5]]);
  assert.deepEqual(signoffFoundryCells(layout, { pdk: ihp, check: "drc-klayout" }).map((c) => c.expected), [undefined, undefined], "KLayout DRC: none recorded");
  const job = { check: "drc-magic", pdkId: "ihp-sg13g2", title: "DRC with Magic", files: [], steps: [{ tool: "magic", args: [] }], outputs: ["drc.txt"], foundryCells: cells } as unknown as SignoffJob;
  const lines = fixture("magic-hbt-foundry.txt").trimEnd().split("\n");
  const read = (ls: string[]) => readSignoffRun(job, { steps: [{ tool: "magic", code: 0, stdout: "", stderr: "" }], outputs: { "drc.txt": ls.join("\n") + "\n" } });

  // exactly what the package records, in each copy: the check passes, and says how many are the foundry's
  const ok = read(lines);
  assert.equal(ok.status, "ran");
  assert.equal(ok.clean, true, ok.note);
  assert.equal(ok.summary, "DRC with Magic: clean; 10 findings inside the foundry's cells, as the package records.");
  assert.match(ok.note!, /^Nothing in your own layout was flagged\. The 10 findings inside the foundry's cells \(5 findings \("LU\.d, LU\.d1", "No unrelated diffusion or well may exist in the NPN area"\) in npn13G2L \(each of X1, X1_2\)\) are exactly what the package records .* so the check passes\./);
  assert.ok(ok.findings.every((f) => f.foundryCell === "npn13G2L" && f.foundryRecorded && /^Nothing to do/.test(f.fix)));
  assert.equal(ok.findings.find((f) => /NPN area/.test(f.rule))!.rule, "No unrelated diffusion or well may exist in the NPN area", "Magic's empty \"()\" is not part of the rule");

  const failsWith = (ls: string[], what: RegExp) => {
    const r = read(ls);
    assert.equal(r.clean, false, r.summary);
    assert.equal(r.summary, "DRC with Magic: nothing in your own layout; " + r.findings.length + " inside the foundry's cells, not what the package records.");
    assert.match(r.note!, what);
    assert.match(r.note!, /reinstall the PDK \(`npm run setup ihp-sg13g2`\) and run the check again, and if they stay, review them and, when they are the foundry's own, record them in the package \(`layout\.devices\.<id>\.foundryFindings`/);
    assert.ok(r.findings.every((f) => !f.foundryRecorded));
    return r;
  };
  const body = lines.filter((l) => l.startsWith("rule\t"));
  const head = lines.filter((l) => !l.startsWith("rule\t") && l !== "done");
  // one more inside X1
  failsWith([...head, ...body, body[2], "done"], /X1 \(npn13G2L\): the package records 5 findings \("LU\.d, LU\.d1", "No unrelated .*"\), the run found 6 findings/);
  // one fewer inside X1_2
  const fewer = failsWith([...head, ...body.filter((l) => l !== body[9]), "done"], /X1_2 \(npn13G2L\): the package records 5 findings .*, the run found 4 findings/);
  assert.doesNotMatch(fewer.note!, /X1 \(npn13G2L\)/, "the copy that matches is not listed");
  // none at all, where the package records five per copy
  failsWith([...head, "done"], /X1 \(npn13G2L\): the package records 5 findings .*, the run found none; X1_2 /);
  // the same count, another rule
  const other = body.map((l, i) => (i === 3 ? l.replace("(LU.d, LU.d1)", "(LU.c)") : l));
  failsWith([...head, ...other, "done"], /X1 \(npn13G2L\): the package records 5 findings \("LU\.d, LU\.d1", "No unrelated diffusion or well may exist in the NPN area"\), the run found 5 findings \("LU\.c", "LU\.d, LU\.d1", "No unrelated/);
  // one of ours, outside the cells: fails as before, whatever the cells hold
  const outside = ["rule", "Metal1 spacing < 0.18um (M1.b)", "30", "0", "30.1", "0.1"].join("\t");
  const ours = read([...head, ...body, outside, "done"]);
  assert.equal(ours.clean, false);
  assert.equal(ours.summary, "DRC with Magic: 1 violation in your own layout; 10 inside the foundry's cells.");
  assert.match(ours.note!, /^1 violation is in your own layout: fix it first\. The 10 findings inside the foundry's cells \(npn13G2L\) are what the package records/);
  assert.deepEqual(ours.findings.filter((f) => !f.foundryCell).map((f) => f.rule), ["M1.b"]);
  // the device's note says the same rule
  assert.match(deviceSignoff(ihp, "npn13G2l").note!, /passes when it finds exactly those in each copy and nothing outside the cell \(any other count or rule fails\)/);
});

test("a device signed off except at some sizes (signoffExcept): ready, the note names the sizes, and those sizes are drawn and reported as unproven", () => {
  // A stand-in exception on a size the package offers (no package device has one now).
  const id = "res_high_po";
  const pdk: Pdk = { ...sky, layout: { ...sky.layout!, devices: { ...sky.layout!.devices, [id]: { ...sky.layout!.devices![id], signoffExcept: { w: { values: [2.85], note: "Magic DRC flags rpm.1 at this width (a stand-in reason for this test)." } } } } } };
  const s = deviceSignoff(pdk, id);
  assert.equal(s.ready, true);
  assert.match(s.note!, /^Sign-off ready except at /);
  assert.deepEqual(signoffExceptions(pdk, id).map((e) => [e.param, e.values]), [["w", [2.85]]]);
  assert.match(signoffExceptionAt(pdk, id, { w: 2.85, l: 5 })!, /rpm\.1/);
  assert.equal(signoffExceptionAt(pdk, id, { w: 1.41, l: 5 }), null);
  const narrow = generateLayoutFromCell(one(pdk, id, { p: "a", n: "0", b: "0" }, { w: 2.85, l: 5 }), { pdk });
  assert.ok(narrow.devices.every((d) => d.placeholder), "a width a deck still flags is marked unproven");
  assert.match(unprovenDeviceReasons(pdk, narrow)[0].reason, /rpm\.1.*The layout's notes say which instance\./);
  const wide = generateLayoutFromCell(one(pdk, id, { p: "a", n: "0", b: "0" }, { w: 1.41, l: 5 }), { pdk });
  assert.deepEqual(unprovenDeviceReasons(pdk, wide), []);
});

test("SKY130's high-resistance poly withholds the widths Magic flags rpm.1 on: it simulates with a warning, the layout and the checks refuse it, and the default is offered", () => {
  for (const id of ["res_high_po", "res_xhigh_po"]) {
    const dev = sky.devices.find((d) => d.id === id)!;
    assert.deepEqual(paramChoices(sky, id, "w"), [1.41, 2.85, 5.73]);
    assert.equal(dev.params.w.default, 1.41, "the default width is one the decks pass");
    for (const w of [0.35, 0.69]) {
      assert.match(paramValueProblem(sky, id, "w", w)!, /not offered.*rpm\.1.*Choose one of 1\.41/);
      assert.match(withheldValueWarning(sky, id, "w", w)!, /simulates.*cannot be laid out as drawn.*rpm\.1/);
    }
    assert.equal(paramValueProblem(sky, id, "w", 1.41), null);
    assert.equal(withheldValueWarning(sky, id, "w", 1.41), null);
    assert.deepEqual(signoffExceptions(sky, id), [], "no width is left signed off with an exception");
    assert.equal(deviceSignoff(sky, id).note, null);
    // Drawn at a withheld width, the generator leaves a placeholder that says why.
    const narrow = generateLayoutFromCell(one(sky, id, { p: "a", n: "0", b: "0" }, { w: 0.35, l: 5 }), { pdk: sky });
    assert.ok(narrow.devices.every((d) => d.placeholder));
  }
});

test("findings recorded with their box in a foundry cell: matched exactly in the cell's own coordinates, whatever the placement's turn; one elsewhere in the cell fails", () => {
  const rule = "Can't overlap those layers";
  const cell = (place: { x: number; y: number; rot?: 0 | 90 | 180 | 270 }, box: { x1: number; y1: number; x2: number; y2: number }) => ({
    id: "PAD_W1", structure: "pad", box, place,
    expected: { count: 2, rules: [rule], findings: [{ rule, box: { x1: 0, y1: 65000, x2: 340, y2: 87330 } }, { rule, box: { x1: 79665, y1: 65000, x2: 80000, y2: 87330 } }] },
  });
  // A pad 80 × 180 µm turned 270° (the west side of a ring), as IHP's IOPadVdd in the test ring.
  const c = cell({ x: 125000, y: 385000, rot: 270 }, { x1: 125000, y1: 305000, x2: 305000, y2: 385000 });
  assert.deepEqual(cellLocalBox(c.place, { x1: 190000, y1: 384660, x2: 212330, y2: 385000 }), { x1: 0, y1: 65000, x2: 340, y2: 87330 });
  const f = (bbox: { x1: number; y1: number; x2: number; y2: number }) => ({ id: "f", check: "drc-magic" as const, tool: "magic" as const, rule, message: rule, fix: "", bbox, foundryCell: "pad", foundryPlacement: "PAD_W1" });
  const both = [f({ x1: 190000, y1: 384660, x2: 212330, y2: 385000 }), f({ x1: 190000, y1: 305000, x2: 212330, y2: 305335 })];
  const ok = foundryRecord(both, [c]);
  assert.deepEqual(ok.differences, []);
  assert.equal(ok.matched.length, 1);
  // the same rule and count, one of them elsewhere in the cell: fails, saying where
  const moved = foundryRecord([both[0], f({ x1: 200000, y1: 305000, x2: 222330, y2: 305335 })], [c]);
  assert.equal(moved.differences.length, 1);
  assert.match(moved.differences[0], /^PAD_W1 \(pad\): found "Can't overlap those layers" at \(79\.665, 75, 80, 97\.33\) µm, which the package does not record there; the package records "Can't overlap those layers" at \(79\.665, 65, 80, 87\.33\) µm, which the run did not find \(in the cell's own coordinates\)$/);
  // one missing
  assert.match(foundryRecord([both[0]], [c]).differences[0], /which the run did not find/);
});

test("KLayout LVS device differences recorded inside foundry cells: read from the database, matched by class and exact values, anything else fails", () => {
  const db = (layoutA: number, schematicA: number, x = 150) => [
    "#%lvsdb-klayout", "J(", " X(top", `  D(7 D$ptap1$5`, `   D(D$ptap1$6 Y(1 2))`, `   Y(${x} 200)`, `   E(A ${layoutA})`, "   T(TIE 1)", "  )", " )", ")",
    "H(", " K(PTAP1 RES 1", "  E(A 1 0)", " )", " X(TOP", "  D(3 PTAP1", "   I(PAD.R1)", `   E(A ${schematicA})`, "  )", " )", ")",
    "Z(", " X(top TOP X", "  Z(", "   D(7 3 W)", "  )", " )", ")",
  ].join("\n");
  const found = klayoutLvsDeviceDifferences(db(243.2736, 242.835))!;
  assert.deepEqual(found, { layout: [{ device: "ptap1", values: { A: 243.2736 }, at: { x: 150, y: 200 }, parts: [{ x: 151, y: 202 }] }], schematic: [{ device: "ptap1", values: { A: 242.835 } }] });
  const cells = [{ id: "PAD_W1", structure: "pad", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, expected: { count: 1, rules: ["ptap1"], devices: [{ device: "ptap1", layout: { A: 243.2736 }, schematic: { A: 242.835 } }] } }];
  const ok = lvsDeviceRecord(found, cells);
  assert.deepEqual(ok.differences, []);
  assert.deepEqual(ok.matched, ["PAD_W1 (pad): ptap1, layout A=243.2736 against schematic A=242.835"]);
  // another merged area (another neighbour), another schematic value, or the device outside the cell: each fails
  assert.match(lvsDeviceRecord(klayoutLvsDeviceDifferences(db(219.2736, 242.835))!, cells).differences.join(" "), /a ptap1 device with A=219\.2736, which the package does not record there/);
  assert.match(lvsDeviceRecord(klayoutLvsDeviceDifferences(db(243.2736, 240))!, cells).differences.join(" "), /schematic side is not the recorded A=242\.835/);
  assert.match(lvsDeviceRecord(klayoutLvsDeviceDifferences(db(243.2736, 242.835, 5000))!, cells).differences.join(" "), /outside the foundry's cells/);
  // nothing found where the package records one
  assert.match(lvsDeviceRecord({ layout: [], schematic: [] }, cells).differences[0], /which the run did not find/);
});

test("a foundry cell inside a placed block is a placement of the chip for sign-off: its findings are held to the package's record", () => {
  const npn = foundryCellLayout(ihp, "npn13G2");
  const box = { x1: -10_000, y1: -10_000, x2: 10_000, y2: 10_000 };
  const cell = (name: string, refs: LayoutCell["refs"], library: LayoutCell["library"]): LayoutCell => ({ ...npn, name, foundry: undefined, shapes: [{ id: `b${name}`, layer: "BOUNDARY", ...box, role: "cell" }], pins: [], ports: [], refs, library, bbox: box });
  const block = cell("blk", [{ id: "Q1", cell: npn.name, x: 1000, y: 0, rot: 0 }], { [npn.name]: npn });
  const top = cell("top", [{ id: "X1", cell: "blk", x: 50_000, y: 20_000, rot: 90 }], { blk: block, [npn.name]: npn });
  const cells = signoffFoundryCells(top, { pdk: ihp, check: "drc-magic" });
  assert.equal(cells.length, 1);
  assert.equal(cells[0].id, "X1/Q1");
  assert.deepEqual(cells[0].expected, { count: 4, rules: ["LU.d, LU.d1"] }, "the package's record for npn13G2");
  // its box is where the block puts it: turned a quarter with the block
  const [x1, y1, x2, y2] = ihp.layout!.cells!.npn13G2.bbox;
  assert.deepEqual(cells[0].box, { x1: 50_000 - y2, y1: 20_000 + 1000 + x1, x2: 50_000 - y1, y2: 20_000 + 1000 + x2 });
});

test("KLayout LVS ring ties merged across abutting cells: paired with a schematic tie of their class by area within 1 %, on any ring", () => {
  const found = (layoutA: number, schematicA: number, x = 150, device = "ptap1") => ({ layout: [{ device, values: { A: layoutA, P: 900 }, at: { x, y: 200 } }], schematic: [{ device, values: { A: schematicA, P: 120 } }] });
  // no record for this ring's cells: the tie pairs by its area (the perimeter of the merged shape differs)
  const cells = [{ id: "PAD_W1", structure: "pad", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 } }];
  const ok = lvsDeviceRecord(found(243.2736, 242.835), cells, ["ptap1", "ntap1"]);
  assert.deepEqual(ok.differences, []);
  assert.equal(ok.merged, 1);
  assert.match(ok.matched[0], /^PAD_W1 \(pad\): ptap1 merged across abutting ring cells, layout A=243\.2736 P=900 against schematic A=242\.835 P=120$/);
  // without the package naming the class, more than 1 % apart, another class, or outside the cells: each fails
  assert.match(lvsDeviceRecord(found(243.2736, 242.835), cells).differences.join(" "), /which the package does not record there/);
  assert.match(lvsDeviceRecord(found(250, 242.835), cells, ["ptap1"]).differences.join(" "), /which the package does not record there/);
  assert.match(lvsDeviceRecord(found(243.2736, 242.835, 150, "dantenna"), cells, ["ptap1"]).differences.join(" "), /a dantenna device/);
  assert.match(lvsDeviceRecord(found(243.2736, 242.835, 5000), cells, ["ptap1"]).differences.join(" "), /outside the foundry's cells/);
  // a tie merged along a side of a large ring: KLayout puts it at the merged shape's centre, inside
  // the ring; every tie it merged lies in the ring's cells, so it is the ring's (and only then)
  const side = [cells[0], { id: "FILL_S2", structure: "filler", box: { x1: 1000, y1: 0, x2: 2000, y2: 1000 } }];
  const spread = (parts: { x: number; y: number }[]) => ({ layout: [{ device: "ptap1", values: { A: 243.2736, P: 900 }, at: { x: 5000, y: 5000 }, parts }], schematic: [{ device: "ptap1", values: { A: 242.835, P: 120 } }] });
  const along = lvsDeviceRecord(spread([{ x: 500, y: 500 }, { x: 1500, y: 500 }]), side, ["ptap1"]);
  assert.deepEqual(along.differences, []);
  assert.match(along.matched[0], /^PAD_W1 \(pad\): ptap1 merged across abutting ring cells/);
  assert.match(lvsDeviceRecord(spread([{ x: 500, y: 500 }, { x: 3000, y: 500 }]), side, ["ptap1"]).differences.join(" "), /outside the foundry's cells/);
  assert.match(lvsDeviceRecord(spread([{ x: 500, y: 500 }]), side).differences.join(" "), /outside the foundry's cells/, "only a class the package names merges");
  // a recorded difference still matches its record first
  const recorded = [{ ...cells[0], expected: { count: 1, rules: ["ptap1"], devices: [{ device: "ptap1", layout: { A: 243.2736, P: 900 }, schematic: { A: 242.835, P: 120 } }] } }];
  const r = lvsDeviceRecord(found(243.2736, 242.835), recorded, ["ptap1"]);
  assert.deepEqual([r.differences, r.merged], [[], 0]);
});
