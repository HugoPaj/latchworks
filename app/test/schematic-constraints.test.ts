// Layout intent set from the schematic: the selection matched, made symmetric (paired by where
// the devices are drawn), a net's rule, the refusals, the canvas badges, one undo step per change
// through the store, the Layout Inspector's actions on the same list, and the list carried in
// the saved files and the live-session document.
//   node --test test/schematic-constraints.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { loadPdk } from "../../core/pdk-node.ts";
import { templateProject } from "../../core/model/templates.ts";
import { connectivity } from "../../core/model/connectivity.ts";
import { layoutCircuit } from "../../core/model/circuit.ts";
import type { Cell, Part, Project } from "../../core/model/types.ts";
import type { LayoutConstraint, MatchedGroupConstraint, NetConstraint, SymmetryConstraint } from "../../core/layout-constraints.ts";
import {
  badgeAt,
  constraintBadges,
  constraintNet,
  constraintsOfPart,
  dropDevices,
  editGroup,
  layoutBadges,
  layoutIdsOf,
  matchSelection,
  pairOf,
  patternsFor,
  setNetRule,
  symmetrizeSelection,
  withConstraints,
  type EditResult,
} from "../src/model/schematic-constraints.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { fromFiles, toFiles } from "../src/model/files.ts";

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

const pdk = loadPdk("sky130");
// The StrongARM latch: M1/M2, M3/M4, M5/M6, M7/M8, M9/M10 drawn mirrored about M0; CN, CP ideal.
const project = templateProject("strongarm", pdk);
const cell = project.cells[0];
const env = { pdk, project };
const circuit = layoutCircuit(cell, env).circuit;
const conn = connectivity(cell, env);
const ids = (...names: string[]) => names.map((n) => cell.parts.find((p) => p.name === n)!.id);
function ok(r: EditResult): Extract<EditResult, { list: unknown }> {
  if ("error" in r) assert.fail(r.error);
  return r;
}
const err = (r: EditResult) => ("error" in r ? r.error : assert.fail("expected a refusal"));

test("layout ids: a device or block by its name, an iterated part per copy, nothing for pins", () => {
  const m = cell.parts.find((p) => p.name === "M1")!;
  assert.deepEqual(layoutIdsOf(m), ["M1"]);
  assert.deepEqual(layoutIdsOf({ ...m, name: "MB<1:0>" }), ["MB_1", "MB_0"]);
  assert.deepEqual(layoutIdsOf({ ...m, kind: "pin", name: "inp" } as Part), []);
});

test("match: a group with a supported pattern; the same selection keeps its id; a device leaves its old group", () => {
  const a = ok(matchSelection(undefined, cell, env, ids("M1", "M2"), undefined, circuit));
  assert.equal(a.id, "MG1");
  assert.deepEqual(a.list, [{ id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }]);
  const b = ok(matchSelection(a.list, cell, env, ids("M2", "M1"), "common-centroid-2d", circuit));
  assert.equal(b.id, "MG1", "the same devices: the group's pattern changes, not a new group");
  assert.equal((b.list[0] as MatchedGroupConstraint).pattern, "common-centroid-2d");
  const c = ok(matchSelection(b.list, cell, env, ids("M1", "M3"), undefined, circuit));
  assert.deepEqual(c.list.map((x) => [x.id, (x as MatchedGroupConstraint).devices]), [["MG2", ["M1", "M3"]]], "MG1 lost M1 and, left with one device, went");
  const g = ok(editGroup(c.list, cell, env, "MG2", { pattern: "interdigitated", dummies: true, guardRing: true }));
  assert.deepEqual(g.list[0], { id: "MG2", kind: "matched-group", devices: ["M1", "M3"], pattern: "interdigitated", dummies: true, guardRing: true });
  const h = ok(editGroup(g.list, cell, env, "MG2", { dummies: false }));
  assert.equal("dummies" in h.list[0], false, "an option switched off is left out");
});

test("match refuses what the generator cannot draw, with a short fix", () => {
  assert.match(err(matchSelection(undefined, cell, env, ids("M1", "M5"))), /M1 is an NMOS and M5 a PMOS\. Match devices of one kind\./);
  assert.match(err(matchSelection(undefined, cell, env, ids("CN", "CP"))), /CN, CP have no layout\. Select PDK devices only\./);
  assert.match(err(matchSelection(undefined, cell, env, ids("M1"))), /two or more devices/);
  const res = pdk.devices.find((d) => d.kind === "resistor")!;
  const withRes: Cell = { ...cell, parts: [...cell.parts, part("r1", "R1", res.id, 0), part("r2", "R2", res.id, 60)] };
  assert.deepEqual(patternsFor("resistor"), ["common-centroid-1d", "interdigitated"]);
  assert.match(err(matchSelection(undefined, withRes, { pdk, project }, ["r1", "r2"], "common-centroid-2d")), /transistors and MIM capacitors only/);
  ok(matchSelection(undefined, withRes, { pdk, project }, ["r1", "r2"], "interdigitated"));
  const lvt = pdk.devices.find((d) => d.kind === "nmos" && d.id !== "nfet_01v8")!;
  const mixed: Cell = { ...cell, parts: cell.parts.map((p) => (p.name === "M2" ? { ...p, device: lvt.id } : p)) };
  assert.match(err(matchSelection(undefined, mixed, { pdk, project }, ids("M1", "M2"))), new RegExp(`M1 is nfet_01v8 and M2 is ${lvt.id}\\. Use the same device for both\\.`));
});

function part(id: string, name: string, device: string, x: number): Part {
  return { id, kind: "device", name, device, x, y: 600, rot: 0, flip: false, params: {} } as Part;
}

test("symmetric: pairs read from the drawing about the selection's middle, merged into the cell's one vertical symmetry", () => {
  const a = ok(symmetrizeSelection(undefined, cell, env, ids("M0", "M2", "M1", "M4", "M3"), circuit));
  const sym = a.list[0] as SymmetryConstraint;
  assert.deepEqual(sym, { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M0"] });
  assert.equal(a.message, "Mirrored M1 and M2, M3 and M4; M0 on the axis (SYM1).");
  const b = ok(symmetrizeSelection(a.list, cell, env, ids("M5", "M6", "M7", "M8"), circuit));
  assert.equal(b.list.length, 1, "added to SYM1: the generator mirrors the first vertical symmetry only");
  assert.deepEqual((b.list[0] as SymmetryConstraint).pairs, [["M1", "M2"], ["M3", "M4"], ["M7", "M8"], ["M5", "M6"]]);
  // Pairing a device again replaces its old pair.
  const c = ok(symmetrizeSelection(b.list, cell, env, ids("M1", "M4"), circuit));
  assert.deepEqual((c.list[0] as SymmetryConstraint).pairs, [["M7", "M8"], ["M5", "M6"], ["M1", "M4"]]);
  // Two parts are a pair wherever they are drawn, when they are alike.
  assert.match(err(symmetrizeSelection(undefined, cell, env, ids("M1", "M5"))), /M1 and M5 are not the same device/);
  assert.match(err(symmetrizeSelection(undefined, cell, env, ids("M1", "M2", "M5"))), /M5 has no mirror image in the selection/);
  assert.match(err(symmetrizeSelection(undefined, cell, env, ids("M1", "CN"))), /CN has no layout/);
});

test("removing: a device out of its group and pair; a pair left whole is kept", () => {
  const list: LayoutConstraint[] = [
    { id: "MG1", kind: "matched-group", devices: ["M1", "M2", "M0"], pattern: "common-centroid-1d" },
    { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M0"] },
  ];
  const out = dropDevices(list, ["M1", "M0"]);
  assert.deepEqual(out, [{ id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M3", "M4"]] }], "MG1 left with one device goes; M0 leaves the axis");
  assert.deepEqual(dropDevices(list, ["M3"])[0], list[0]);
  const m1 = cell.parts.find((p) => p.name === "M1")!;
  const of = constraintsOfPart(list, m1);
  assert.deepEqual([of.groups.map((g) => g.id), of.pairs.map((p) => p.partner)], [["MG1"], ["M2"]]);
});

test("net rules: width, shield, differential partner, one role per net, and an empty rule goes", () => {
  const outp = conn.nets.find((n) => n.name === "outp")!;
  const name = constraintNet(outp);
  assert.deepEqual(name, { net: "outp" });
  let list = ok(setNetRule(undefined, "outp", { minWidthNm: 2000 }, circuit)).list;
  assert.deepEqual(list, [{ id: "NET1", kind: "net", net: "outp", minWidthNm: 2000 }]);
  list = ok(setNetRule(list, "outp", { shieldNet: "0" }, circuit)).list;
  assert.deepEqual(list[0], { id: "NET1", kind: "net", net: "outp", minWidthNm: 2000, role: "shielded", shieldNet: "0" });
  assert.match(err(setNetRule(list, "outp", { partnerNet: "outn" })), /outp is shielded; a net takes one role\. Remove that first\./);
  assert.match(err(setNetRule(list, "outp", { shieldNet: "outp" })), /cannot shield itself/);
  list = ok(setNetRule(list, "outp", { shieldNet: null, partnerNet: "outn" }, circuit)).list;
  assert.deepEqual(list[0], { id: "NET1", kind: "net", net: "outp", minWidthNm: 2000, role: "diff-pair", partnerNet: "outn" });
  assert.equal(pairOf(list, "outn")?.partner, "outp", "read from either side");
  // Pairing outn with another net from its own side takes it out of outp's pair.
  list = ok(setNetRule(list, "outn", { partnerNet: "n1" }, circuit)).list;
  assert.deepEqual(list.map((c) => [(c as NetConstraint).net, (c as NetConstraint).partnerNet]), [["outp", undefined], ["outn", "n1"]]);
  list = ok(setNetRule(list, "outp", { minWidthNm: null }, circuit)).list;
  assert.deepEqual(list.map((c) => (c as NetConstraint).net), ["outn"], "outp's rule was left empty and went");
  // A net the layout does not have is refused through the core validation.
  assert.match(err(setNetRule(undefined, "nowhere", { minWidthNm: 1000 }, circuit)), /net nowhere is not in the schematic/);
  const bus = { ...outp, width: 4, name: "d[3:0]" };
  assert.match((constraintNet(bus) as { error: string }).error, /is a bus/);
  const gnd = conn.nets.find((n) => n.isGround)!;
  assert.deepEqual(constraintNet(gnd), { net: "0" });
});

test("badges: a tag per constrained device and net, dots zoomed out, none far out; a click selects the whole group", () => {
  const list: LayoutConstraint[] = [
    { id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" },
    { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M3", "M4"]], selfSymmetric: ["M0"] },
    { id: "NET1", kind: "net", net: "outp", minWidthNm: 2000, role: "shielded", shieldNet: "0" },
    { id: "DEV1", kind: "device", device: "M5", dummies: true },
  ];
  const c = withConstraints(cell, list);
  const badges = constraintBadges(c, env, conn);
  const by = (k: string) => badges.find((b) => b.key === k)!;
  const [m1, m2, m3, m4] = ids("M1", "M2", "M3", "M4");
  assert.deepEqual([by(`${m1}:MG1`).label, by(`${m1}:MG1`).tone, by(`${m2}:MG1`).tone], ["MG1", "a", "b"]);
  assert.deepEqual(by(`${m1}:MG1`).parts.sort(), [m1, m2].sort(), "the group's parts");
  assert.deepEqual([by(`${m3}:SYM1:M3`).label, by(`${m3}:SYM1:M3`).tone], ["M4", "mirror"]);
  assert.deepEqual(by(`${m3}:SYM1:M3`).parts.sort(), [m3, m4].sort(), "a pair selects the pair");
  assert.equal(badges.find((b) => b.label === "axis")?.constraint, "SYM1");
  const net = by("net:NET1");
  assert.equal(net.label, "2 µm · shield gnd");
  assert.deepEqual(net.wires.sort(), conn.nets.find((n) => n.name === "outp")!.wires.sort());
  assert.equal(badges.some((b) => b.constraint === "DEV1"), false, "per-device overrides are the layout's business");

  const measure = (t: string) => t.length * 6;
  const full = layoutBadges(badges, 1.6, measure);
  assert.equal(full.length, badges.length);
  assert.ok(full.every((r) => !r.dot));
  const r = full.find((x) => x.badge.key === `${m1}:MG1`)!;
  assert.ok(r.y2 <= r.badge.at.y, "above the device");
  assert.ok(Math.abs((r.y2 - r.y1) * 1.6 - 15) < 1e-9, "15 px tall on screen at any zoom");
  assert.equal(badgeAt(full, { x: (r.x1 + r.x2) / 2, y: (r.y1 + r.y2) / 2 }, 1.6)?.badge.key, r.badge.key);
  assert.equal(badgeAt(full, { x: r.x1 - 50, y: r.y1 - 50 }, 1.6), null);
  // Two badges on one device sit side by side.
  const both = layoutBadges(constraintBadges(withConstraints(cell, [...list, { id: "MG2", kind: "matched-group", devices: ["M3", "M4"], pattern: "interdigitated" }]), env, conn), 1.6, measure).filter((x) => x.badge.owner === m3);
  assert.equal(both.length, 2);
  assert.ok(both[1].x1 > both[0].x2, "the second right of the first");
  const dots = layoutBadges(badges, 0.6, measure);
  assert.ok(dots.every((x) => x.dot));
  assert.equal(dots.length, new Set(badges.map((b) => b.owner)).size, "one dot per device or net");
  assert.deepEqual(layoutBadges(badges, 0.3, measure), []);
});

test("store: Match and a net rule are one undo step each; the Layout Inspector's actions edit the same list", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { constraintActions } = await import("../src/model/schematic-constraints-actions.ts");
  const fresh = templateProject("strongarm", pdk);
  useApp.setState({ project: fresh, pdks: [{ pdk } as never], dir: null, cellId: fresh.cells[0].id, hierarchyStack: [], past: [], future: [], workspace: "schematic", modal: null, selection: { parts: [], wires: [] } });
  const now = () => useApp.getState().project!.cells[0];
  const sel = (...names: string[]) => names.map((n) => now().parts.find((p) => p.name === n)!.id);

  actions.select(sel("M1", "M2"));
  constraintActions.match();
  assert.deepEqual(now().layoutConstraints, [{ id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }]);
  assert.equal(useApp.getState().past.length, 1, "one undo step");
  constraintActions.editGroup("MG1", { pattern: "common-centroid-2d" });
  assert.equal(useApp.getState().past.length, 2);
  // A refused edit changes nothing and says why.
  actions.select(sel("M1", "M5"));
  constraintActions.match();
  assert.equal(useApp.getState().past.length, 2);
  assert.match(useApp.getState().toast ?? "", /Match devices of one kind/);

  const outp = connectivity(now(), { pdk, project: useApp.getState().project! }).nets.find((n) => n.name === "outp")!;
  constraintActions.setNetRule("outp", { minWidthNm: 1500 });
  assert.equal((now().layoutConstraints!.find((c) => c.kind === "net") as NetConstraint).minWidthNm, 1500);
  assert.equal(useApp.getState().past.length, 3);
  actions.undo();
  assert.equal(now().layoutConstraints!.some((c) => c.kind === "net"), false, "undo takes the rule back");
  actions.undo();
  assert.equal((now().layoutConstraints![0] as MatchedGroupConstraint).pattern, "common-centroid-1d");
  actions.undo();
  assert.equal(now().layoutConstraints, undefined);
  assert.ok(outp.wires.length > 0);

  // The Layout Inspector adds and removes on the same list the schematic's badges draw.
  const { layoutXlActions } = await import("../src/model/layout-xl-store.ts");
  layoutXlActions.upsertConstraint({ id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"]] });
  const seen = constraintBadges(now(), { pdk, project: useApp.getState().project! }, connectivity(now(), { pdk, project: useApp.getState().project! }));
  assert.deepEqual(seen.map((b) => b.label).sort(), ["M1", "M2"]);
  actions.select(sel("M1", "M2"));
  constraintActions.clearSelection();
  assert.equal(now().layoutConstraints, undefined, "taken out from the schematic, gone for the Inspector too");
});

test("saved in the cell's file and carried in the live-session document both ways", () => {
  const list: LayoutConstraint[] = [
    { id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-2d", dummies: true },
    { id: "NET1", kind: "net", net: "outp", minWidthNm: 2000 },
  ];
  const p: Project = { ...project, cells: [withConstraints(cell, list)] };
  assert.deepEqual(fromFiles(toFiles(p)).cells[0].layoutConstraints, list);
  const a = new Y.Doc();
  const b = new Y.Doc();
  const sa = new SharedProject(a);
  const sb = new SharedProject(b);
  a.transact(() => writeProject(a, null, p));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  assert.deepEqual(sb.read().cells[0].layoutConstraints, list);
  // The other side adds a symmetry; this side sees it.
  const before = sb.read();
  const next = ok(symmetrizeSelection(before.cells[0].layoutConstraints, before.cells[0], { pdk, project: before }, ids("M3", "M4"))).list;
  b.transact(() => writeProject(b, before, { ...before, cells: [withConstraints(before.cells[0], next)] }));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  assert.deepEqual(sa.read().cells[0].layoutConstraints?.map((c) => c.id), ["MG1", "NET1", "SYM1"]);
});
