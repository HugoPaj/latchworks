// Unit tests for the constraint-driven layout copilot on every PDK package: the deterministic
// DRC autofixer (off-grid, width, area, spacing, notch, via enclosure and antenna repaired without
// breaking LVS or touching transistor gates), the layout digest and cropped layout SVGs, the
// layout variant ranking, and the MCP copilot workflow in-process (constraints, generation with
// a 2D common-centroid modgen and a floorplan, atomic patch_layout with rollback, the digest
// and layout experiments). No simulator needed.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addRouteSegment, autofixLayoutDrc, extractLayout, generateLayoutFromCell, routeOpenNets, routingStack, runDrc, runLvs, withUpdatedBounds, type LayerName, type LayoutCell, type LayoutRect } from "../core/layout.ts";
import { describeLayoutDigest, digestFocus, floorplanSummary } from "../core/layout-digest.ts";
import { translateItems } from "../core/layout-edit.ts";
import { renderLayoutSvg } from "../core/agent-svg.ts";
import { rankLayoutVariants } from "../core/agent-experiments.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";
import { ota } from "./layout-fixtures.ts";
import { readProjectDir, writeProjectDir } from "../tools/cli.ts";
import { harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function inverter(pdk: Pdk) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }, { name: "inv" }) };
}

/** Device geometry the autofixer must never change: gates, channels, source/drain. */
const deviceCore = (l: LayoutCell) =>
  l.shapes
    .filter((s) => s.device && (s.role === "gate" || s.role === "channel" || s.role === "sd" || s.layer === "POLY" || s.layer === "DIFF"))
    .map((s) => `${s.id}:${s.layer}:${s.x1},${s.y1},${s.x2},${s.y2}`)
    .sort();

/** An inverter with one of each fixable violation drawn beside it, on isolated nets. */
function broken(pdk: Pdk) {
  const { circuit, layout: base } = inverter(pdk);
  const g = base.rules.grid ?? 5, lam = base.lambda, R = base.rules;
  const x0 = Math.round((base.bbox.x2 + 80 * lam) / g) * g, y0 = Math.round(base.bbox.y1 / g) * g;
  const add: LayoutRect[] = [];
  const r = (id: string, layer: LayerName, x1: number, y1: number, x2: number, y2: number, net: string, role: LayoutRect["role"] = "user") => add.push({ id, layer, x1, y1, x2, y2, net, role });
  const w2 = R.minWidth.MET2!, s2 = R.minSpacing.MET2!;
  r("og", "MET2", x0 + 1, y0, x0 + 20 * w2 + 1, y0 + 2 * w2, "a"); // off the grid by 1 nm
  r("nw", "MET2", x0, y0 + 10 * w2, x0 + 30 * w2, y0 + 10 * w2 + w2 - g, "b"); // a grid step too narrow
  r("sp1", "MET2", x0, y0 + 20 * w2, x0 + 30 * w2, y0 + 21 * w2, "c"); // two nets two grid steps too close
  r("sp2", "MET2", x0, y0 + 21 * w2 + s2 - 2 * g, x0 + 30 * w2, y0 + 22 * w2 + s2 - 2 * g, "d");
  r("n1", "MET2", x0 + 40 * w2, y0, x0 + 50 * w2, y0 + 2 * w2, "e"); // a same-net notch
  r("n2", "MET2", x0 + 40 * w2, y0 + 2 * w2 + s2 - 2 * g, x0 + 50 * w2, y0 + 4 * w2 + s2 - 2 * g, "e");
  // A metal island under its minimum area (a square of the minimum width, where that is too small).
  const areaLayer = routingStack(base).find((l) => (R.minArea[l] ?? 0) > 1.5 * R.minWidth[l]! ** 2);
  if (areaLayer) {
    const wa = Math.ceil(R.minWidth[areaLayer]! / g) * g;
    r("ar", areaLayer, x0 + 40 * w2, y0 + 20 * w2, x0 + 40 * w2 + wa, y0 + 20 * w2 + wa, "f");
  }
  // A via 1 cut with bare pads: no enclosure on metal 1 or metal 2.
  const c = R.cutSize?.VIA1 ?? R.minWidth.VIA1!;
  const vx = x0 + 60 * w2, vy = y0 + 30 * w2;
  r("v", "VIA1", vx, vy, vx + c, vy + c, "h", "via");
  r("m1", "MET1", vx - 10 * lam, vy, vx + c, vy + c, "h", "route");
  r("m2", "MET2", vx, vy, vx + c + 10 * lam, vy + c, "h", "route");
  return { circuit, base, layout: withUpdatedBounds(base, [...base.shapes, ...add]), areaLayer };
}

test("no new copilot module names a PDK", () => {
  for (const f of ["core/layout-autofix.ts", "core/layout-digest.ts", "core/agent-experiments.ts", "core/agent-svg.ts", "tools/mcp-tools-copilot.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sky130|gf180|ihp|sg13|skywater|globalfoundries/i, `${f} names a PDK`);
  }
});

test("layout variants rank LVS, routing and DRC before area and parasitics", () => {
  const base = { lvsClean: true, lvsVerdict: "clean", constraintsPassing: 2, constraintsTotal: 2, unrouted: 0, drc: 0 };
  const r = rankLayoutVariants([
    { name: "live", areaUm2: 100, couplingC_F: 2e-15, ...base },
    { name: "small_but_dirty", areaUm2: 50, couplingC_F: 1e-15, ...base, lvsClean: false, lvsVerdict: "mismatch" },
    { name: "compact", areaUm2: 80, couplingC_F: 2e-15, ...base },
    { name: "open", areaUm2: 60, ...base, unrouted: 1 },
  ]);
  assert.equal(r.winner, "compact");
  assert.deepEqual(r.ranked.map((x) => x.name), ["compact", "live", "open", "small_but_dirty"]);
  assert.equal(r.deltas.compact.areaUm2, -20);
  assert.match(r.verdict, /compact wins/);
  assert.equal(rankLayoutVariants([]).winner, null);
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] the autofixer repairs off-grid, width, area, spacing, notch and enclosure without touching devices`, () => {
    const { circuit, base, layout, areaLayer } = broken(pdk);
    assert.deepEqual(runDrc(base), [], "the inverter itself is clean");
    const before = runDrc(layout);
    const rules = new Set(before.map((v) => v.rule));
    for (const r of ["off-grid", "width", "spacing", "notch", "enclosure"]) assert.ok(rules.has(r as never), `the broken layout has a ${r} violation`);
    if (areaLayer) assert.ok(rules.has("area"), "and an area violation");
    assert.ok(runLvs(circuit, layout, { pdk }).clean, "LVS is clean before");
    const res = autofixLayoutDrc(layout, { circuit, env: { pdk } });
    assert.deepEqual(runDrc(res.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], res.summary);
    assert.equal(res.remaining, 0);
    assert.equal(res.before, before.length);
    assert.equal(res.fixed, before.length);
    assert.deepEqual(res.skipped, []);
    assert.ok(res.lvs?.clean, "LVS still clean");
    assert.ok(runLvs(circuit, res.layout, { pdk }).clean);
    assert.deepEqual(deviceCore(res.layout), deviceCore(layout), "no gate, channel or diffusion changed");
    // Every action strictly reduced the count, and is accounted for.
    for (const a of res.applied) assert.ok(a.after < a.before, `${a.kind} ${a.rule}: ${a.before} -> ${a.after}`);
    const kinds = new Set(res.applied.map((a) => a.kind));
    for (const k of ["snap", "widen", "bridge", "enclose"]) assert.ok(kinds.has(k as never), `a ${k} fix`);
    assert.ok(kinds.has("nudge") || kinds.has("trim"), "the spacing fix moved or trimmed a wire");
    if (areaLayer) assert.ok(kinds.has("extend"), "the area fix extended the island");
    // Deterministic: the same input gives the same edits.
    const again = autofixLayoutDrc(layout, { circuit, env: { pdk } });
    assert.deepEqual(again.applied.map((a) => `${a.kind}:${a.rule}:${a.shapes.join(",")}`), res.applied.map((a) => `${a.kind}:${a.rule}:${a.shapes.join(",")}`));
  });

  test(`[${pdk.id}] the autofixer leaves device geometry alone, honours rules and region, and maps foundry findings`, () => {
    const { circuit, layout } = broken(pdk);
    // Only off-grid: the rest is reported as not asked for.
    const og = autofixLayoutDrc(layout, { rules: ["off-grid"] });
    assert.ok(og.applied.every((a) => a.rule === "off-grid"));
    assert.ok(og.skipped.some((s) => s.rule === "width" && /not asked/.test(s.reason)));
    // A gate made too narrow is device geometry: skipped with why, never edited.
    const { layout: inv } = inverter(pdk);
    const gate = inv.shapes.find((s) => s.role === "gate" && s.layer === "POLY")!;
    const g = inv.rules.grid ?? 5;
    const narrow = { ...inv, shapes: inv.shapes.map((s) => (s.id === gate.id ? { ...s, x1: s.x1 + g } : s)) };
    const d = runDrc(narrow);
    if (d.length) {
      const r = autofixLayoutDrc(narrow);
      assert.equal(r.layout.shapes.find((s) => s.id === gate.id)!.x1, gate.x1 + g, "the gate is not touched");
      assert.ok(r.skipped.length > 0 && r.skipped.every((s) => s.reason.length > 10 && s.fix.length > 10), "skips say why and what to do");
    }
    // A foundry finding at a built-in violation is repaired and tagged; one the built-in DRC cannot see is reported.
    const before = runDrc(layout);
    const notch = before.find((v) => v.rule === "notch")!;
    const res = autofixLayoutDrc(layout, { circuit, env: { pdk }, foundry: [{ rule: "M2.notch", layer: "MET2", bbox: notch.bbox }, { rule: "X.99", layer: "MET5", bbox: { x1: -9e6, y1: -9e6, x2: -9e6 + 100, y2: -9e6 + 100 }, message: "Mystery rule." }] });
    assert.ok(res.applied.some((a) => a.foundry === "M2.notch" && a.rule === "notch"), "the foundry notch is fixed as a notch");
    assert.ok(res.skipped.some((s) => s.foundry === "X.99" && /does not reproduce/.test(s.reason) && /Mystery rule/.test(s.fix)));
    // Region: only the violations in it.
    const reg = autofixLayoutDrc(layout, { region: notch.bbox });
    assert.ok(reg.applied.length >= 1 && reg.applied.every((a) => a.rule === "notch"), reg.applied.map((a) => a.rule).join(","));
  });

  test(`[${pdk.id}] the autofixer breaks a long run that trips the antenna rule and jumps it on the next metal`, () => {
    const { circuit, layout: base } = inverter(pdk);
    const ex = extractLayout(base);
    const m1 = base.shapes.find((s) => s.layer === "MET1" && ex.netOfShape.get(s.id) === "in")!;
    const g = base.rules.grid ?? 5;
    const at = (v: number) => Math.round(v / g) * g;
    const x = at((m1.x1 + m1.x2) / 2), top = at(base.bbox.y2 + 20 * base.lambda);
    // A 2 mm metal 2 run on the input, which reaches only gates.
    const layout = addRouteSegment(base, { net: "in", layer: "MET2", points: [{ x, y: at((m1.y1 + m1.y2) / 2) }, { x, y: top }, { x: x + 2_000_000, y: top }], startLayer: "MET1" });
    const before = runDrc(layout);
    assert.deepEqual(before.map((v) => v.rule), ["antenna"], "the run trips the antenna rule and nothing else");
    const res = autofixLayoutDrc(layout, { circuit, env: { pdk } });
    assert.deepEqual(deviceCore(res.layout), deviceCore(layout), "no gate, channel or diffusion changed");
    assert.ok(runLvs(circuit, res.layout, { pdk }).clean, "LVS still clean");
    if (/no diffusion on the net/.test(before[0].message)) {
      // A cumulative rule counts every metal: no jump helps a net that never reaches a diffusion.
      assert.equal(res.applied.length, 0);
      assert.equal(res.remaining, 1);
      const skip = res.skipped.find((s) => s.rule === "antenna")!;
      assert.match(skip.reason, /No local fix kept/);
      assert.match(skip.fix, /antenna diode/);
    } else {
      assert.deepEqual(runDrc(res.layout), [], res.summary);
      assert.equal(res.remaining, 0);
      assert.deepEqual(res.applied.map((a) => a.kind), ["jump"]);
      assert.ok(res.applied[0].after < res.applied[0].before);
      assert.match(res.applied[0].message, /jumped the gap on/);
    }
    // Only asked for other rules: the antenna finding is left, with why.
    const other = autofixLayoutDrc(layout, { rules: ["width"] });
    assert.ok(other.skipped.some((s) => s.rule === "antenna" && /not asked/.test(s.reason)));
  });

  test(`[${pdk.id}] the layout digest is compact and structured, and cropped SVGs focus on a spot`, () => {
    const c = ota(pdk);
    const layout = generateLayoutFromCell(c, { pdk }, { name: "ota", matchPairs: "common-centroid", floorplan: "2d-rows", layoutConstraints: [{ id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M3", "M4"]] }] });
    const dig = describeLayoutDigest(c, layout, { pdk }, { pex: "lumped" });
    assert.equal(dig.cell.devices, 5);
    assert.ok(dig.cell.widthUm > 0 && dig.cell.areaUm2 > 0);
    assert.match(dig.cell.floorplan, /row/);
    assert.equal(dig.devices.length, 5);
    for (const d of dig.devices) assert.equal(d.bboxUm.length, 4);
    assert.equal(dig.lvs.clean, true, dig.lvs.summary);
    assert.equal(dig.drc.clean, true);
    assert.equal(dig.connectivity.openEdges, 0);
    assert.ok(dig.parasitics && dig.parasitics.topC.length > 0 && dig.parasitics.totalC_F > 0);
    assert.ok(dig.next.length >= 1);
    const json = JSON.stringify(dig);
    assert.ok(json.length < layout.shapes.length * 120, `the digest (${json.length} chars) is far smaller than the shapes`);
    assert.doesNotMatch(json, /"shapes":\[\{/, "never the raw shapes");

    // A broken layout: DRC clustered by rule and layer, with what to do next.
    const { layout: bad, circuit } = broken(pdk);
    const d2 = describeLayoutDigest(circuit, bad, { pdk });
    assert.ok(d2.drc.clusters.length >= 5);
    for (const k of d2.drc.clusters) assert.ok(k.count >= 1 && k.bboxUm.length === 4 && k.fix && k.indexes.length >= 1);
    assert.ok(d2.next.some((n) => /fix_drc/.test(n)));

    // Cropped SVG around one violation: a window much smaller than the cell, the marker numbered.
    const drc = runDrc(bad);
    const v = drc.findIndex((x) => x.rule === "notch");
    const focus = digestFocus(bad, { violation: drc[v] })!;
    const svg = renderLayoutSvg(bad, { drc, focusBox: focus, marginUm: 1 });
    assert.match(svg, /^<svg [^>]*viewBox="/);
    assert.ok(svg.trim().endsWith("</svg>"));
    const vb = /viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(svg)!.slice(1).map(Number);
    assert.ok(vb[2] < bad.bbox.x2 - bad.bbox.x1, "cropped");
    assert.match(svg, new RegExp(`data-callout="${v}"[^>]*>#${v} notch`));
    assert.ok((svg.match(/<rect /g) ?? []).length < (renderLayoutSvg(bad, { drc }).match(/<rect /g) ?? []).length, "shapes outside the window are left out");
    // A viewport and a highlighted net.
    const net = layout.shapes.find((s) => s.net === "out")!;
    const hl = renderLayoutSvg(layout, { viewportUm: [layout.bbox.x1 / 1000, layout.bbox.y1 / 1000, (layout.bbox.x1 + layout.bbox.x2) / 2000, (layout.bbox.y1 + layout.bbox.y2) / 2000], highlightNets: [net.net!] });
    assert.match(hl, /data-highlight="1"/);
    assert.match(hl, /clip-path/);
  });
}

// ---------- MCP copilot workflow ----------

let nextId = 1;
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as { result?: any; error?: unknown };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: any; isError?: boolean };
}

function otaProject(pdk: Pdk): Project {
  const fk = ["nf", "ng", "fingers", "nfing"].find((k) => k in pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!.params);
  const two = fk ? { [fk]: 2 } : {};
  const ops: PatchOp[] = [
    { op: "add_device", name: "M1", device: "nmos", params: { w: 2, ...two }, connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: "nmos", params: { w: 2, ...two }, connections: { d: "out", g: "inn", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: "pmos", params: { w: 2 }, connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M4", device: "pmos", params: { w: 2 }, connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M5", device: "nmos", params: { w: 2 }, connections: { d: "tail", g: "bias", s: "0", b: "0" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "bias", props: { dir: "in" } },
  ];
  const r = patchProject({ format: "latchworks.project/0", name: "copilot", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "ota", ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] MCP copilot: constraints, 2D common-centroid modgen, atomic patch_layout, digest and layout experiments`, async () => {
    const server = await createMcpServer({ project: otaProject(pdk), log: () => {} });
    const names = ((await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/list" })) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    for (const n of ["get_layout_constraints", "set_layout_constraints", "patch_layout", "inspect_layout_digest", "layout_experiment"]) assert.ok(names.includes(n), n);
    const prompts = ((await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "prompts/list" })) as { result: { prompts: { name: string }[] } }).result.prompts;
    assert.ok(prompts.some((p) => p.name === "layout-analog-block"));
    const prompt = ((await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "prompts/get", params: { name: "layout-analog-block", arguments: { cell: "ota" } } })) as { result: { messages: { content: { text: string } }[] } }).result;
    assert.match(prompt.messages[0].content.text, /set_layout_constraints[\s\S]*patch_layout[\s\S]*fix_drc[\s\S]*pex/);

    // 1. Constraints: a 2D common-centroid quad for the input pair, symmetry for the load, net intent.
    const refused = await call(server, "set_layout_constraints", { cell: "ota", action: "add", constraints: [{ kind: "matched-group", devices: ["M1", "MX"], pattern: "interdigitated" }] });
    assert.equal(refused.isError, true, "an unknown device is refused");
    const set = (await call(server, "set_layout_constraints", {
      cell: "ota",
      action: "add",
      constraints: [
        { kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-2d", dummies: true },
        { kind: "symmetry", axis: "vertical", pairs: [["M3", "M4"]] },
        { kind: "net", net: "inp", role: "diff-pair", partnerNet: "inn" },
      ],
    })).structuredContent;
    assert.equal(set.valid, true);
    assert.deepEqual(set.constraints.map((c: { id: string }) => c.id), ["MG1", "SYM1", "NET1"]);
    assert.equal(server.store.read().cells[0].layoutConstraints?.length, 3, "persisted on the cell");
    const upd = (await call(server, "set_layout_constraints", { cell: "ota", action: "update", constraints: [{ id: "NET1", minWidthUm: 0.5 }] })).structuredContent;
    assert.equal(upd.constraints.find((c: { id: string }) => c.id === "NET1").minWidthNm, 500);
    await call(server, "set_layout_constraints", { cell: "ota", action: "remove", ids: ["NET1"] });

    // 2. Generate with the 2D modgen and a floorplan; constraints honoured, DRC and LVS clean.
    const gen = (await call(server, "generate_and_verify_layout", { cell: "ota", floorplan: "2d-rows", pexMode: "distributed", includeLde: true, save: true })).structuredContent;
    assert.equal(gen.layout.floorplan, "2d-rows");
    assert.equal(gen.drc.clean, true, JSON.stringify(gen.drc.first));
    assert.equal(gen.lvs.clean, true, gen.lvs.summary);
    assert.equal(gen.constraints.passing, gen.constraints.total, JSON.stringify(gen.constraints.findings));
    assert.equal(gen.pex.mode, "distributed");
    const got = (await call(server, "get_layout_constraints", { cell: "ota" })).structuredContent;
    assert.equal(got.layout.checked, true);
    assert.equal(got.layout.passing, 2);
    const live = () => server.runtime.get("live:ota")!.layout!;
    const L0 = live();
    assert.ok(L0.devices.find((d) => d.id === "M1")!.modgen, "M1 and M2 drawn as one modgen");

    // 3. One atomic patch: a coupled pair, a bus, a mirrored route, a shield, an assisted route and an abutment.
    const X = L0.bbox.x2 / 1000 + 5, Y = L0.bbox.y1 / 1000, top = L0.bbox.y2 / 1000 + 5;
    const axis = (() => {
      const a = L0.devices.find((d) => d.id === "M3")!.bbox, b = L0.devices.find((d) => d.id === "M4")!.bbox;
      return (a.x1 + a.x2 + b.x1 + b.x2) / 4000;
    })();
    const patch = (await call(server, "patch_layout", {
      cell: "ota",
      ops: [
        { op: "route_diff_pair", netA: "dpa", netB: "dpb", layer: "MET2", points: [{ x: X, y: Y }, { x: X + 10, y: Y }, { x: X + 10, y: Y + 6 }] },
        { op: "route_bus", nets: ["b0", "b1", "b2"], layer: "MET3", points: [{ x: X, y: Y + 15 }, { x: X + 12, y: Y + 15 }] },
        { op: "mirror_route", net: "ma", partnerNet: "mb", layer: "MET2", points: [{ x: axis + 3, y: top }, { x: axis + 9, y: top }] },
        { op: "shield_net", net: "dpa", shieldNet: "dpg" },
        { op: "assist_route", net: "aux", fromUm: { x: X, y: Y + 25 }, toUm: { x: X + 14, y: Y + 30 }, startLayer: "MET2", endLayer: "MET2" },
        { op: "abut", a: "M3", b: "M4" },
      ],
    })).structuredContent;
    assert.equal(patch.committed, true, JSON.stringify(patch));
    assert.equal(patch.ok, true, JSON.stringify(patch.ops));
    assert.equal(patch.ops.length, 6);
    assert.equal(patch.after.drc, 0, JSON.stringify(patch.drc));
    assert.equal(patch.after.lvsClean, true);
    const L1 = live();
    for (const n of ["dpa", "dpb", "b0", "b2", "ma", "mb", "aux", "dpg"]) assert.ok(L1.shapes.some((s) => s.net === n), `${n} was drawn`);
    const ma = L1.shapes.filter((s) => s.net === "ma" && s.role === "route"), mb = L1.shapes.filter((s) => s.net === "mb" && s.role === "route");
    assert.ok(ma.length && mb.length && Math.abs((ma[0].x1 + mb[0].x2) / 2000 - axis) < 0.02, "mb mirrors ma about the symmetry axis");

    // A bad op rolls the whole patch back.
    const bad = (await call(server, "patch_layout", { cell: "ota", ops: [{ op: "move", device: "M5", dx: 1 }, { op: "abut", a: "M1", b: "nope" }] })).structuredContent;
    assert.equal(bad.rolledBack, true);
    assert.equal(bad.failedOp, 1);
    assert.match(bad.error, /nope/);
    assert.equal(live(), L1, "nothing changed");
    // An LVS regression rolls back too (a metal-1 sheet over everything shorts it).
    const b = L1.bbox;
    const short = (await call(server, "patch_layout", { cell: "ota", ops: [{ op: "add_rect", layer: "MET1", bboxUm: [b.x1 / 1000, b.y1 / 1000, b.x2 / 1000, b.y2 / 1000], net: "junk" }] })).structuredContent;
    assert.equal(short.rolledBack, true);
    assert.match(short.regressions.join(" "), /LVS got worse/);
    assert.equal(live(), L1);
    // A DRC increase is refused, then allowed on purpose and repaired by fix_drc.
    const x0 = b.x2 / 1000 + 3;
    const thin = { op: "add_rect", layer: "MET2", bboxUm: [x0, 0, x0 + 3, (L1.rules.minWidth.MET2! - (L1.rules.grid ?? 5)) / 1000], net: "q" };
    const refusedDrc = (await call(server, "patch_layout", { cell: "ota", ops: [thin] })).structuredContent;
    assert.equal(refusedDrc.rolledBack, true);
    assert.match(refusedDrc.regressions.join(" "), /DRC violations rose/);
    const kept = (await call(server, "patch_layout", { cell: "ota", allowDrcIncrease: true, ops: [thin] })).structuredContent;
    assert.equal(kept.committed, true);
    assert.equal(kept.after.drc, 1);

    // 4. The digest finds it, and a crop around it shows it numbered.
    const dig = await call(server, "inspect_layout_digest", { cell: "ota", violationIndex: 0, pex: "lumped" });
    assert.equal(dig.structuredContent.drc.violations, 1);
    assert.ok(dig.structuredContent.next.some((n: string) => /fix_drc/.test(n)));
    assert.ok(dig.structuredContent.parasitics.topC.length > 0);
    const img = dig.content.find((c) => c.type === "image")!;
    assert.equal(img.mimeType, "image/svg+xml");
    assert.match(Buffer.from(img.data!, "base64").toString(), /data-callout="0"/);
    const fixed = (await call(server, "patch_layout", { cell: "ota", ops: [{ op: "fix_drc" }], save: true })).structuredContent;
    assert.equal(fixed.committed, true);
    assert.equal(fixed.after.drc, 0, JSON.stringify(fixed.ops));
    assert.equal(fixed.after.lvsClean, true);
    assert.ok(server.store.read().cells[0].layout, "saved");

    // update_from_schematic after a schematic change (the saved layout is the starting point).
    await call(server, "patch_schematic", { cell: "ota", ops: [{ op: "set_params", name: "M5", params: { w: 3 } }] });
    const eco = (await call(server, "patch_layout", { cell: "ota", ops: [{ op: "update_from_schematic" }, { op: "regenerate_device", device: "M5", guardRing: true }] })).structuredContent;
    assert.equal(eco.committed, true, JSON.stringify(eco));
    assert.equal(eco.before.lvsClean, false, "the layout was stale");
    assert.equal(eco.after.lvsClean, true);
    assert.ok(live().devices.find((d) => d.id === "M5")!.guardRing, "the override was applied");
    assert.ok(server.store.read().cells[0].layoutConstraints!.some((c) => c.kind === "device" && c.device === "M5" && c.guardRing), "and saved as the device's override");

    // 5. Layout experiments: fork floorplans, compare, promote.
    const fork = (await call(server, "layout_experiment", { cell: "ota", action: "fork", name: "rows", floorplan: "row" })).structuredContent;
    assert.equal(fork.generated, true);
    assert.equal(fork.drc, 0);
    await call(server, "layout_experiment", { cell: "ota", action: "fork", name: "sym", floorplan: "symmetric" });
    const cmp = (await call(server, "layout_experiment", { cell: "ota", action: "compare" })).structuredContent;
    assert.deepEqual(cmp.ranked.map((r: { name: string }) => r.name).sort(), ["live", "rows", "sym"]);
    assert.ok(cmp.winner);
    for (const r of cmp.ranked) assert.ok(r.areaUm2 > 0 && r.totalC_F > 0 && typeof r.why === "string");
    assert.ok(cmp.deltas.rows && cmp.deltas.sym);
    const prom = (await call(server, "layout_experiment", { cell: "ota", action: "promote", name: "sym" })).structuredContent;
    assert.equal(prom.lvs.clean, true, prom.lvs.summary);
    assert.equal(live(), server.store.read().cells[0].layout, "the variant's layout is live and saved");
    assert.equal((await call(server, "layout_experiment", { cell: "ota", action: "drop", name: "rows" })).structuredContent.dropped, true);
    await server.close();
  });
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] MCP patch_layout: add_body_taps and route_open tie a bare inverter clean; add_tap places a tap or a row`, async () => {
    const cell = inverterCell(pdk);
    const project: Project = { format: "latchworks.project/0", name: "taps", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    const server = await createMcpServer({ project, log: () => {} });
    const gen = (await call(server, "generate_and_verify_layout", { cell: cell.name, bodyTies: false })).structuredContent;
    assert.equal(gen.lvs.clean, false, "bare, the bulks are open");
    const live = () => server.runtime.get(`live:${cell.name}`)!.layout!;
    const L0 = live();
    const lam = L0.lambda;
    const spot = { x: (L0.bbox.x2 + 40 * lam) / 1000, y: (L0.bbox.y2 + 40 * lam) / 1000 };

    // add_tap: a single tap and a row out in the open; kind and net follow from where they are.
    const taps = (await call(server, "patch_layout", { cell: cell.name, allowLvsRegression: true, allowDrcIncrease: true, ops: [{ op: "add_tap", at: spot }, { op: "add_tap", at: { x: spot.x, y: spot.y + 5 }, toUm: { x: spot.x + 6, y: spot.y + 5 }, kind: "well" }] })).structuredContent;
    assert.equal(taps.ok, true, JSON.stringify(taps));
    assert.equal(taps.ops[0].kind, "substrate");
    assert.equal(taps.ops[0].net, "0");
    assert.equal(taps.ops[1].kind, "well");
    assert.equal(taps.ops[1].wellAdded, true);
    // Errors roll back and say what to do.
    const well = L0.shapes.find((s) => s.layer === "NWELL")!;
    const bad = (await call(server, "patch_layout", { cell: cell.name, ops: [{ op: "add_tap", at: { x: (well.x1 + well.x2) / 2000, y: (well.y1 + well.y2) / 2000 }, kind: "substrate" }] })).structuredContent;
    assert.equal(bad.rolledBack, true);
    assert.match(bad.error, /add_tap: .*Place it outside the well/);
    const noAt = (await call(server, "patch_layout", { cell: cell.name, ops: [{ op: "add_tap" }] })).structuredContent;
    assert.match(noAt.error, /add_tap needs at/);
    const noDev = (await call(server, "patch_layout", { cell: cell.name, ops: [{ op: "add_body_taps", devices: ["M9"] }] })).structuredContent;
    assert.match(noDev.error, /"M9" is not a device/);

    // Back to the bare layout: add_body_taps then route_open, DRC and LVS clean.
    await call(server, "generate_and_verify_layout", { cell: cell.name, bodyTies: false });
    const fixed = (await call(server, "patch_layout", { cell: cell.name, ops: [{ op: "add_body_taps" }, { op: "route_open" }] })).structuredContent;
    assert.equal(fixed.committed, true, JSON.stringify(fixed));
    assert.deepEqual(fixed.ops[0].placed.map((p: { device: string }) => p.device).sort(), ["M1", "M2"]);
    assert.equal(fixed.after.drc, 0, JSON.stringify(fixed.drc));
    assert.equal(fixed.after.lvsClean, true);
    const again = (await call(server, "patch_layout", { cell: cell.name, ops: [{ op: "add_body_taps" }] })).structuredContent;
    assert.match(again.error, /already has a tie/);
    await server.close();
  });
}

test("MCP generate_and_verify_layout refuses a cell with nothing inside the chip, saving nothing", async () => {
  // Pins and a test bench's source only: the CLI's layout commands refuse such a cell; the tool used to
  // save a 0.36 µm stand-in over whatever layout the cell had.
  const pdk = loadPdk("sky130");
  const empty = patchProject({ format: "latchworks.project/0", name: "bare", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "top", [
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.9, offChip: true }, connections: { p: "in", n: "0" } },
  ] as PatchOp[], pdk);
  assert.equal(empty.ok, true, empty.errors.join("; "));
  const server = await createMcpServer({ project: empty.project, log: () => {} });
  const r = await call(server, "generate_and_verify_layout", { cell: "top", save: true });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text!, /^Error: top has nothing to lay out: its schematic has no devices or blocks inside the chip\. Add them with patch_schematic.*then generate again\.$/);
});

test("MCP: a saved layout changed outside the session (a harness the CLI drew) is not undone by the session's older copy", async () => {
  // The server keeps the layouts it generates or edits as its session layouts. When the CLI then placed
  // the saved core in Tiny Tapeout's tile, a regeneration here rewrapped the session's copy (no harness)
  // and saved over the file: the harness was gone. The session's copy now gives way to the file.
  const pdk = loadPdk("sky130");
  const made = patchProject({ format: "latchworks.project/0", name: "inv", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "top", [
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_device", name: "MN", device: "nmos", params: { w: 1 }, connections: { d: "out", g: "in", s: "0", b: "0" } },
    { op: "add_device", name: "MP", device: "pmos", params: { w: 2 }, connections: { d: "out", g: "in", s: "vdd", b: "vdd" } },
  ] as PatchOp[], pdk);
  assert.equal(made.ok, true, made.errors.join("; "));
  const dir = mkdtempSync(join(tmpdir(), "lw-stale-"));
  try {
    writeProjectDir(dir, made.project);
    const server = await createMcpServer({ projectDir: dir, appLink: false, log: () => {} });
    const first = await call(server, "generate_and_verify_layout", { cell: "top", save: true, pex: false });
    assert.ok(!first.isError, first.content[0].text);
    // An unsaved session edit survives the server's own saves of other cells and later reads.
    const moved = await call(server, "patch_layout", { cell: "top", ops: [{ op: "add_label", text: "mine", at: [0, 0], layer: "MET1" }] });
    assert.equal(moved.structuredContent.committed, true, moved.content[0].text);
    const kept = await call(server, "inspect_layout_digest", { cell: "top" });
    assert.ok(!kept.content.some((c) => /changed outside this session/.test(c.text ?? "")), "nothing changed outside: no notice");
    // Outside the session: the CLI places the saved core in the tile.
    const onDisk = readProjectDir(dir);
    const cell = onDisk.cells.find((c) => c.name === "top")!;
    const [info] = harnessesOf(pdk);
    const placed = placeInHarness(cell.layout!, pdk, { harness: info.id, ...suggestHarnessConnections(cell.layout!, pdk, info.id) });
    writeProjectDir(dir, { ...onDisk, cells: onDisk.cells.map((c) => (c === cell ? { ...c, layout: placed.layout } : c)) });
    const again = await call(server, "generate_and_verify_layout", { cell: "top", save: true, pex: false });
    assert.ok(!again.isError, again.content[0].text);
    assert.match(again.structuredContent.layout.placedIn, /placed in the Tiny Tapeout analog tile/, "the new core goes back in the harness the CLI drew");
    assert.ok(again.content.some((c) => /The saved layout of top changed outside this session .* set aside/.test(c.text ?? "")), "the reply says the session's copy was set aside");
    assert.ok(readProjectDir(dir).cells.find((c) => c.name === "top")!.layout!.harness, "the saved layout keeps its harness");
    // Said once.
    const later = await call(server, "inspect_layout_digest", { cell: "top" });
    assert.ok(!later.content.some((c) => /changed outside this session/.test(c.text ?? "")));
    // A cell removed outside and another made under its name (no layout either way) is another
    // cell: the session's copy of the old one is not taken for it.
    const edited = await call(server, "patch_layout", { cell: "top", ops: [{ op: "add_label", text: "mine2", at: [0, 0], layer: "MET1" }] });
    assert.equal(edited.structuredContent.committed, true, edited.content[0].text);
    const disk = readProjectDir(dir);
    writeProjectDir(dir, { ...disk, cells: disk.cells.map((c) => (c.name === "top" ? { ...c, id: `${c.id}x` } : c)) });
    const other = await call(server, "inspect_layout_digest", { cell: "top" });
    assert.ok(other.content.some((c) => /The saved layout of top changed outside this session/.test(c.text ?? "")), "a new cell under the name sets the old session copy aside");
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP patch_layout refuses a field its op does not read, and route_open with nothing open is no failure", async () => {
  const pdk = loadPdk("sky130");
  const server = await createMcpServer({ project: otaProject(pdk), log: () => {} });
  await call(server, "generate_and_verify_layout", { cell: "ota", pex: false });
  const dev = "M1";
  // An op given another op's field (set_placement's rot) used to report success without applying it.
  const turned = await call(server, "patch_layout", { cell: "ota", ops: [{ op: "move", device: dev, dx: 0, dy: 0, rot: 180 }] });
  assert.equal(turned.structuredContent.committed, false);
  assert.match(turned.structuredContent.error, /^move did not use rot \(use rotate \{ref, turns\}\), so the op was not applied: leave it out, or give it to the op that takes it/);
  const none = await call(server, "patch_layout", { cell: "ota", ops: [{ op: "route_open" }] });
  assert.equal(none.structuredContent.committed, true, none.content[0].text);
  assert.match(none.structuredContent.ops[0].message, /^Nothing to route: the layout has no open connections\.$/);
  const typo = await call(server, "patch_layout", { cell: "ota", ops: [{ op: "route_open", nets: ["otu"] }] });
  assert.equal(typo.structuredContent.committed, false);
  assert.match(typo.structuredContent.error, /^route_open: the layout has no net otu\. Its nets: /);
  // A typo beside a real net is refused too, whatever the real one routes.
  const mixed = await call(server, "patch_layout", { cell: "ota", ops: [{ op: "route_open", nets: ["out", "otu"] }] });
  assert.equal(mixed.structuredContent.committed, false);
  assert.match(mixed.structuredContent.error, /^route_open: the layout has no net otu\./);
  // A field the op lists but reads only on some paths (taper without a width) is not refused.
  const taper = await call(server, "patch_layout", { cell: "ota", ops: [{ op: "assist_route", net: "out", fromUm: [0, 0], toUm: [1, 0], taper: false }] });
  assert.doesNotMatch(String(taper.structuredContent.error ?? ""), /did not use/);
  // set_specs' list verb on set_layout_constraints names this tool's own shape, not set_specs.
  const verb = await call(server, "set_layout_constraints", { cell: "ota", upsert: [] });
  assert.equal(verb.isError, true);
  assert.match(verb.content[0].text!, /set_layout_constraints takes action \("add", "update", "replace", "remove" or "clear"\) and constraints: \[\.\.\.\]/);
  assert.doesNotMatch(verb.content[0].text!, /set_specs takes upsert/);
});

test("a cell with no specs is judged by the bench that places it as drawn, and is told why when none does", async () => {
  const { specBenchOf } = await import("../tools/mcp-core.ts");
  const base = { parts: [], wires: [], sim: {} };
  const amp = { ...base, id: "amp", name: "amp", specs: undefined, views: [{ id: "vx", name: "amp_parax", kind: "extracted", code: ".subckt amp_parax in out\n.ends\n" }] } as unknown as Project["cells"][number];
  const spec = { measurements: [{ name: "Gain", kind: "gain", signal: "v(out)", min: 1 }] };
  const block = (extra: Record<string, unknown> = {}) => ({ id: "b1", kind: "block", name: "X1", cell: "amp", x: 0, y: 0, rot: 0, flip: false, ...extra });
  const bench = (name: string, extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({ ...base, id: name, name, parts: [block(extra)], wires: [], specs: spec, ...more }) as unknown as Project["cells"][number];
  const project = (...cells: Project["cells"]) => ({ format: "latchworks.project/0", name: "t", pdk: { id: "sky130", version: "1" }, corner: "tt", cells: [amp, ...cells] }) as Project;
  assert.equal(specBenchOf(project(bench("tb")), amp).bench?.name, "tb");
  assert.match(specBenchOf(project(bench("tb", {}, { layout: { shapes: [] } })), amp).none!, /tb, which places it, has a layout of its own/);
  assert.match(specBenchOf(project(bench("tb", { blockParams: { w: "4" } })), amp).none!, /tb places it with other parameters or on another view/);
  assert.match(specBenchOf(project(bench("tb", { view: "vx" })), amp).none!, /place it as drawn in a bench/);
  assert.equal(specBenchOf(project(bench("tb", { view: "vx" }), bench("tb2")), amp).bench?.name, "tb2", "the next bench that places it as drawn");
  assert.match(specBenchOf(project(), amp).none!, /amp has no specs: give it specs \(set_specs\), or a test bench that places it some\./);
  assert.deepEqual(specBenchOf(project(), { ...amp, specs: spec } as Project["cells"][number]), {}, "a cell with specs judges itself");
});

test("the digest's floorplan line counts a short resistor beside tall transistors as one row, and 2d-rows as two", () => {
  // The generator lines a row up at its top: a 2 µm resistor beside 12 µm transistors was called a
  // row of its own ("3 devices in 2 rows" for floorplan row).
  for (const pdk of PDKS) {
    const n = pdk.devices.find((d) => d.kind === "nmos")!.id, p = pdk.devices.find((d) => d.kind === "pmos")!.id, r = pdk.devices.find((d) => d.kind === "resistor")!.id;
    const c = { format: "latchworks.circuit/0", name: "t", ground: "0", globals: ["vdd"], instances: [
      { id: "MN", device: n, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 8, nf: 2 } },
      { id: "MP", device: p, conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: { w: 8, nf: 2 } },
      { id: "RF", device: r, conn: { p: "in", n: "out", b: "0" } },
    ] } as never;
    assert.equal(floorplanSummary(generateLayoutFromCell(c, { pdk }, { floorplan: "row" })), "3 devices in 1 row", pdk.id);
    assert.equal(floorplanSummary(generateLayoutFromCell(c, { pdk }, { floorplan: "2d-rows" })), "3 devices in 2 rows; PMOS over NMOS (2d-rows)", pdk.id);
  }
  // In any order: a tall device that joins two rows that did not join each other makes them one,
  // never a row nested inside another.
  const dev = (id: string, y1: number, y2: number) => ({ id, kind: "nmos", bbox: { x1: 0, y1, x2: 1000, y2 } });
  const spans = [dev("D0", 0, 4000), dev("D1", 4000, 6000), dev("D2", 0, 10000), dev("D3", 1000, 10000)];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [2, 1, 0], [0, 1, 3], [1, 3, 0]]) {
    const layout = { name: "t", lambda: 50, shapes: [], devices: order.map((i) => spans[i]) } as never;
    assert.equal(floorplanSummary(layout), "3 devices in 1 row", order.join());
  }
  // Rows grown by merging need more overlap, so merging greedily still depended on the order.
  const typed = (id: string, kind: string, y1: number, y2: number) => ({ ...dev(id, y1, y2), kind });
  for (const set of [
    [typed("A", "nmos", 4500, 6600), typed("B", "nmos", 3500, 10000), typed("C", "nmos", 0, 5400)],
    [typed("A", "nmos", 4500, 5500), typed("B", "pmos", 5000, 10000), typed("C", "nmos", 0, 5000)],
  ]) {
    const seen = new Set([[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((o) =>
      floorplanSummary({ name: "t", lambda: 50, shapes: [], devices: o.map((i) => set[i]) } as never)));
    assert.equal(seen.size, 1, [...seen].join(" | "));
  }
});

test("route_open gives the router's own advice once when a failure already says what to do", () => {
  // A resistor moved into the transistor beside it closes in the ends of two nets: the router's
  // message ends with "... or route the crowded end by hand.", and the composer added its own
  // "Move the blocks apart or route out by hand, then run the router again." after it.
  const pdk = PDKS.find((p) => p.id === "gf180mcu")!;
  const c = { format: "latchworks.circuit/0", name: "t", ground: "0", globals: ["vdd"], instances: [
    { id: "MN", device: "nfet_03v3", conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 18.61, l: 0.28, nf: 2 } },
    { id: "MP", device: "pfet_03v3", conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: { w: 16.71, l: 0.28, nf: 2 } },
    { id: "RF", device: "ppolyf_u_1k", conn: { p: "in", n: "out", b: "0" }, params: { w: 1.41, l: 21.62 } },
  ] } as never;
  const moved = translateItems(generateLayoutFromCell(c, { pdk }), [{ kind: "instance", id: "RF" }], 3000, 0);
  const r = routeOpenNets(moved);
  assert.ok(r.failed.length > 0, "the moved resistor leaves something open");
  for (const f of r.failed) assert.equal((f.why.match(/by hand/g) ?? []).length, 1, f.why);
});
