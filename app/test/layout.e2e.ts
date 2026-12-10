// Drives the layout workspace through the real UI in headless Chromium, with the mouse, the
// keyboard and the ribbon: draws the tutorial inverter, generates its layout, selects and moves
// a device (undo / redo), routes with an automatic via, draws a rectangle, a polygon and a
// path, places a via stack, area-selects and arrays it, aligns, distributes and stretches
// shapes, makes a DRC error and zooms to it from the DRC list, then runs LVS, extracts
// parasitics and exports GDSII (read back and checked against the PDK's layer map). Then the
// Tap tool places a tap and a tap row, and on a layout generated without body ties, Add body
// taps and Route open nets make it DRC- and LVS-clean.
// Needs `npm run dev` and `npm run backend`.
//
//   PDK_CARD="GF180MCU" node test/layout.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { readGds, validateGds } from "../../core/gds.ts";
import { LAYER, maskLayer, type LayerName } from "../../core/layout.ts";
import { loadPdk } from "../../core/pdk-node.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `layout-${name}.png`) });

// ---------- schematic helpers (as in the other browser tests) ----------

async function at(page: Page, x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
async function click(x: number, y: number) {
  const p = await at(page, x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}
async function place(key: string, x: number, y: number) {
  await page.keyboard.press(key);
  await click(x, y);
  await page.keyboard.press("Escape");
}
async function wire(...pts: [number, number][]) {
  for (const [x, y] of pts) await click(x, y);
  // Still drawing: Enter keeps what was placed (Esc would throw it away); else Esc leaves the tool.
  await page.keyboard.press((await page.evaluate("window.latchworksWiring?.()")) ? "Enter" : "Escape");
}

// ---------- layout helpers ----------

type Rect = { id: string; layer: LayerName; x1: number; y1: number; x2: number; y2: number; role?: string; net?: string; device?: string };
type Lay = { shapes: Rect[]; devices: { id: string; bbox: Rect }[]; terminals: { device: string; pin: string; net: string; x: number; y: number; layer: LayerName }[]; bbox: Rect; lambda: number; rules: { grid?: number; cutSize?: Record<string, number>; minWidth: Record<string, number>; minSpacing: Record<string, number> } };
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const layout = () => S<Lay>("(s, l) => l");
const drcCount = async () => { await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy"); return S<number>("(s) => s.drc.length"); };
const drcList = async () => { await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy"); return S<string[]>("(s) => s.drc.map((v) => v.message)"); };
const history = () => S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length");

/** Screen position of a layout point (nm). */
async function L(x: number, y: number) {
  const v = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number; ox: number; oy: number; left: number; top: number };
  return { x: v.left + x * v.scale + v.ox, y: v.top + v.oy - y * v.scale };
}
async function lclick(x: number, y: number, opts: { double?: boolean } = {}) {
  const p = await L(x, y);
  await page.mouse.move(p.x, p.y);
  if (opts.double) await page.mouse.dblclick(p.x, p.y);
  else await page.mouse.click(p.x, p.y);
}
async function ldrag(a: { x: number; y: number }, b: { x: number; y: number }) {
  const p = await L(a.x, a.y), q = await L(b.x, b.y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  for (let k = 1; k <= 6; k++) await page.mouse.move(p.x + ((q.x - p.x) * k) / 6, p.y + ((q.y - p.y) * k) / 6);
  await page.mouse.up();
}
const ribbon = (tab: string, id: string) => clickRibbon(page, tab, id);
async function pickLayer(layer: LayerName) {
  await page.locator(".si-layer-pick").first().waitFor();
  const i = (await page.evaluate(`[...document.querySelectorAll(".si-layer-pick")].map((b) => b.getAttribute("title"))`)) as string[];
  const label = LAYER[layer].label;
  const idx = i.findIndex((t) => t?.startsWith(`Draw on ${label}`));
  assert.ok(idx >= 0, `layer ${label} in the Layers list`);
  await page.locator(".si-layer-pick").nth(idx).click();
  assert.equal(await S<string>("(s) => s.activeLayer"), layer);
}
/** Shapes added since `before`. */
const addedSince = async (before: Lay) => {
  const ids = new Set(before.shapes.map((s) => s.id));
  return (await layout()).shapes.filter((s) => !ids.has(s.id));
};
const onGrid = (g: number, list: Rect[]) => list.forEach((s) => [s.x1, s.y1, s.x2, s.y2].forEach((v) => assert.ok(v % g === 0, `${s.layer} ${s.id} on the ${g} nm grid`)));
const expectClean = async (what: string) => assert.deepEqual(await drcList(), [], `${what}: built-in DRC clean`);

// ---------- the inverter ----------

const dir = tempDir("latchworks-e2e-");
const card = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: card }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
await place("n", 0, 40);
await place("p", 0, -40);
await place("d", 0, -90);
await place("g", 0, 90);
await wire([0, -70], [0, -90]);
await wire([20, -40], [20, -80], [0, -80]);
await wire([0, 70], [0, 90]);
await wire([20, 40], [20, 80], [0, 80]);
await wire([-30, -40], [-30, 40]);
await wire([0, -10], [0, 10]);
await place("i", -50, 0);
await page.keyboard.press("w");
await wire([-50, 0], [-30, 0]);
await place("o", 40, 0);
await page.keyboard.press("w");
await wire([0, 0], [40, 0]);
await place("u", -90, 40);
await place("g", -90, 90);
await wire([-90, 10], [-90, 0], [-50, 0]);
await wire([-90, 70], [-90, 90]);
assert.equal(await page.locator(".checks li").count(), 0, "no design-check issues on the inverter");
await page.evaluate(`window.latchworks.useApp.setState({ tutorial: false })`);
const schematicParts = await page.evaluate(`window.latchworks.useApp.getState().project.cells[0].parts.length`);

// ---------- generate from the workspace menu ----------

await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="drc"]').waitFor();
await page.locator('[data-layout="canvas"]').waitFor();
const pdkId = (await page.evaluate(`window.latchworks.useApp.getState().project.pdk.id`)) as string;
const pdk = loadPdk(pdkId);
const base = await layout();
assert.equal(base.devices.length, 2);
await expectClean("generated inverter");
const g = base.rules.grid ?? 5;
const lam = base.lambda;
const um = 1000;

// zoom out (mouse wheel over the canvas centre) to make room beside the cell
const canvas = (await page.locator('[data-layout="canvas"]').boundingBox())!;
await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
await page.mouse.wheel(0, 700);
await page.waitForTimeout(100);
const view = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number; ox: number; oy: number };
const worldRight = (canvas.width - view.ox) / view.scale;
const free = { x1: base.bbox.x2 + 2 * um, x2: worldRight - 0.5 * um, y1: base.bbox.y1, y2: base.bbox.y2 };
assert.ok(free.x2 - free.x1 > 6 * um, `room beside the cell (${((free.x2 - free.x1) / um).toFixed(1)} µm)`);
const X = (f: number) => Math.round(free.x1 + f * um);
const Y = (f: number) => Math.round(free.y1 + f * um);
await shot("1-generated");

// ---------- select and move a device; undo and redo ----------

const m = base.devices[0];
const mc = { x: (m.bbox.x1 + m.bbox.x2) / 2, y: (m.bbox.y1 + m.bbox.y2) / 2 };
await page.keyboard.press("v");
await lclick(mc.x, mc.y);
assert.equal(await S<string>("(s) => s.selectedInstance"), m.id, "clicking a device selects it");
await page.keyboard.press("m");
const h0 = await history();
await ldrag(mc, { x: mc.x + 1 * um, y: mc.y });
const moved = (await layout()).devices.find((d) => d.id === m.id)!.bbox;
const dx = moved.x1 - m.bbox.x1;
assert.ok(dx > 0.8 * um && dx < 1.2 * um && dx % g === 0 && moved.y1 === m.bbox.y1, `device moved right by ${dx} nm on the grid`);
assert.equal(await history(), h0 + 1, "one undo step");
await page.keyboard.press("Control+z");
assert.deepEqual((await layout()).devices.find((d) => d.id === m.id)!.bbox, m.bbox, "undo puts it back");
await page.keyboard.press("Control+Shift+z");
assert.equal((await layout()).devices.find((d) => d.id === m.id)!.bbox.x1, moved.x1, "redo moves it again");
await page.keyboard.press("Control+z");
await expectClean("after undo");
assert.equal(await page.evaluate(`window.latchworks.useApp.getState().project.cells[0].parts.length`), schematicParts, "layout keys leave the schematic alone");

// ---------- route from a terminal (metal 2) on metal 3: an automatic via at the start ----------

const term = base.terminals.find((t) => t.pin === base.terminals[0].pin) ?? base.terminals[0];
await page.keyboard.press("w");
await page.keyboard.press("3");
let before = await layout();
await lclick(term.x, term.y);
await lclick(term.x, base.bbox.y2 + 1 * um);
await page.keyboard.press("Enter");
let added = await addedSince(before);
const via2 = added.filter((s) => s.layer === "VIA2");
assert.equal(term.layer, "MET2");
assert.ok(via2.length >= 1, "route changed layer with a via");
for (const c of via2) assert.equal(c.x2 - c.x1, base.rules.cutSize!.VIA2, "via cut at the exact size");
assert.ok(added.some((s) => s.layer === "MET3" && s.role === "route"), "metal 3 route drawn");
await expectClean("route");
assert.ok(added.every((s) => s.net === term.net), `route carries net ${term.net}`);
await page.keyboard.press("Control+z");
assert.equal((await layout()).shapes.length, before.shapes.length, "undo removes the route in one step");
await page.keyboard.press("Escape");

// ---------- rectangle (B) on metal 2 ----------

await pickLayer("MET2");
await page.keyboard.press("b");
before = await layout();
await ldrag({ x: X(0), y: Y(0) }, { x: X(2), y: Y(1) });
added = await addedSince(before);
assert.equal(added.length, 1);
assert.equal(added[0].layer, "MET2");
onGrid(g, added);
const rectA = added[0];
await expectClean("rectangle");

// ---------- polygon (Shift+P) on metal 3: an L, closed with Enter ----------

await pickLayer("MET3");
await page.keyboard.press("Shift+P");
assert.equal(await S<string>("(s) => s.tool"), "polygon");
before = await layout();
for (const [a, b] of [[0, 2], [2.4, 2], [2.4, 2.6], [0.6, 2.6], [0.6, 4], [0, 4]]) await lclick(X(a), Y(b));
await page.keyboard.press("Enter");
added = await addedSince(before);
assert.ok(added.length >= 2 && added.every((s) => s.layer === "MET3"), `polygon stored as ${added.length} rectangles`);
onGrid(g, added);
await expectClean("polygon");
await shot("2-polygon");

// ---------- path (P) on metal 1, finished with a double-click ----------

await pickLayer("MET1");
await page.keyboard.press("p");
before = await layout();
await lclick(X(3), Y(0));
await lclick(X(5), Y(0));
await lclick(X(5), Y(1.5), { double: true });
added = await addedSince(before);
assert.equal(added.length, 2, "two path segments");
const w1 = Math.min(added[0].x2 - added[0].x1, added[0].y2 - added[0].y1);
assert.equal(w1, Math.ceil(base.rules.minWidth.MET1 / g) * g, "path at the layer's minimum width");
await expectClean("path");

// ---------- via (O): metal 1 to metal 2 ----------

await page.keyboard.press("o");
before = await layout();
await lclick(X(3.4), Y(3.2));
added = await addedSince(before);
assert.deepEqual(added.map((s) => s.layer).sort(), ["MET1", "MET2", "VIA1"], "metal 1, via 1, metal 2");
assert.equal(added.find((s) => s.layer === "VIA1")!.x2 - added.find((s) => s.layer === "VIA1")!.x1, base.rules.cutSize!.VIA1);
await expectClean("via");
const viaBox = { x1: Math.min(...added.map((s) => s.x1)), y1: Math.min(...added.map((s) => s.y1)), x2: Math.max(...added.map((s) => s.x2)), y2: Math.max(...added.map((s) => s.y2)) };

// ---------- area-select the via (drag on empty space) and array it 2 x 3 from the Edit tab ----------

await page.keyboard.press("v");
await ldrag({ x: viaBox.x1 - 100, y: viaBox.y1 - 100 }, { x: viaBox.x2 + 100, y: viaBox.y2 + 100 });
assert.equal((await S<string[]>("(s) => s.selected")).length, 3, "area select picks the three via shapes");
await ribbon("Edit", "lay-array");
await page.locator('[data-layout="array-dialog"]').waitFor();
await page.locator('[data-field="rows"]').fill("2");
await page.locator('[data-field="cols"]').fill("3");
before = await layout();
await page.locator('[data-layout="array-apply"]').click();
added = await addedSince(before);
assert.equal(added.length, 15, "five more via stacks");
onGrid(g, added);
await expectClean("via array");
await shot("3-array");

// ---------- three rectangles: align bottoms, distribute, stretch ----------

await page.keyboard.press("Escape");
await pickLayer("MET2");
await page.keyboard.press("b");
const trio: Rect[] = [];
for (const [x, y] of [[0, 5], [1.5, 5.4], [4, 5.2]]) {
  before = await layout();
  await ldrag({ x: X(x), y: Y(y) }, { x: X(x + 0.8), y: Y(y + 0.8) });
  trio.push(...(await addedSince(before)));
}
assert.equal(trio.length, 3);
await page.keyboard.press("v");
await ldrag({ x: X(-0.3), y: Y(4.8) }, { x: X(5.1), y: Y(6.5) });
assert.deepEqual((await S<string[]>("(s) => s.selected")).sort(), trio.map((s) => s.id).sort(), "area select picks the three rectangles");
await page.locator(".rb-tab", { hasText: /^Edit$/ }).click();
await page.locator('[data-tut-id="rb-layout-align"]').click();
await page.locator('[data-tut-id="rb-lay-align-bottom"]').click();
let now = (await layout()).shapes.filter((s) => trio.some((t) => t.id === s.id));
assert.equal(new Set(now.map((s) => s.y1)).size, 1, "bottoms aligned");
await page.locator('[data-tut-id="rb-layout-align"]').click();
await page.locator('[data-tut-id="rb-lay-distribute-x"]').click();
now = (await layout()).shapes.filter((s) => trio.some((t) => t.id === s.id)).sort((a, b) => a.x1 - b.x1);
assert.ok(Math.abs(now[1].x1 - now[0].x2 - (now[2].x1 - now[1].x2)) <= g, "equal gaps");
onGrid(g, now);
await expectClean("aligned and distributed");

// stretch (S): drag the right edge of the first rectangle to the right
await page.keyboard.press("s");
const r0 = now[0];
await lclick(r0.x1 + 100, (r0.y1 + r0.y2) / 2);
await ldrag({ x: r0.x2 - 10, y: (r0.y1 + r0.y2) / 2 }, { x: r0.x2 + 300, y: (r0.y1 + r0.y2) / 2 });
const r0s = (await layout()).shapes.find((s) => s.id === r0.id)!;
assert.ok(r0s.x2 > r0.x2 + 200 && r0s.x1 === r0.x1 && r0s.y1 === r0.y1 && r0s.y2 === r0.y2, `right edge stretched by ${r0s.x2 - r0.x2} nm`);
onGrid(g, [r0s]);
await shot("4-arranged");

// ---------- a DRC error, listed and zoomed to; undo clears it ----------

await page.keyboard.press("b");
const thin = Math.max(40, Math.floor(base.rules.minWidth.MET2 / 2));
await ldrag({ x: X(0), y: Y(7) }, { x: X(1.5), y: Y(7) + thin });
assert.ok((await drcCount()) > 0, "a too-thin rectangle is a live DRC error");
const row = page.locator('[data-layout="drc"] .si-row').first();
await row.waitFor();
const zoomBefore = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number };
await row.click();
await page.waitForFunction(`window.latchworksLayoutView().scale > ${zoomBefore.scale * 1.5}`);
await shot("5-drc-zoom");
await page.keyboard.press("Control+z");
await expectClean("after undoing the thin rectangle");

// ---------- LVS, PEX and GDSII from the ribbon ----------

await ribbon("Verify", "lay-lvs");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().lvs`);
const lvs = await S<{ clean: boolean; summary: string }>("(s) => s.lvs");
assert.ok(lvs.clean, `LVS: ${lvs.summary}`);
await ribbon("Verify", "lay-pex");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().pex`);
assert.ok(await page.evaluate(`window.latchworks.useApp.getState().project.cells[0].views.some((v) => v.id === "extracted")`), "extracted view stored");
await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download");
await page.locator('[data-tut-id="rb-lay-gds"]').click();
const file = await (await download).path();
const bytes = new Uint8Array(readFileSync(file));
assert.ok(validateGds(bytes).ok, "valid GDSII");
const lib = readGds(bytes);
const final = await layout();
const cell = lib.cells[0];
const shapesOn = (gds: [number, number]) => [...(cell.boxes ?? []), ...(cell.polygons ?? [])].filter((p) => p.layer === gds[0] && p.datatype === gds[1]).length;
for (const layer of ["MET2", "MET3", "VIA1"] as LayerName[]) {
  const mask = maskLayer(pdk, layer)!;
  assert.ok(mask, `${layer} has a mask in ${pdk.id}`);
  const n = final.shapes.filter((s) => s.layer === layer).length;
  assert.ok(shapesOn(mask.gds) >= n, `${layer} written as ${mask.name} ${mask.gds.join("/")}: ${shapesOn(mask.gds)} of ${n}`);
}
await shot("6-done");

// ---------- taps: the Tap tool (T) places one with a click and a row with a drag ----------

await page.keyboard.press("f");
await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
await page.mouse.wheel(0, 700);
await page.waitForTimeout(100);
const tv = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number; ox: number; oy: number };
const lowest = (tv.oy - canvas.height) / tv.scale;
const tapY = Math.round((final.bbox.y1 - 3 * um) / g) * g;
assert.ok(tapY - 4 * um > lowest, "room below the cell for the taps");
await page.keyboard.press("t");
assert.equal(await S<string>("(s) => s.tool"), "tap");
let steps = await history();
before = await layout();
await lclick(final.bbox.x1 + 2 * um, tapY);
added = await addedSince(before);
assert.ok(added.some((s) => s.layer === "DIFF" && s.role === "tap" && s.net === "0"), "a substrate tap on the NMOS bulk");
onGrid(g, added);
assert.equal(await history(), steps + 1, "one undo step");
await expectClean("a tap");
before = await layout();
await ldrag({ x: final.bbox.x1 + 2 * um, y: tapY - 3 * um }, { x: final.bbox.x1 + 7 * um, y: tapY - 3 * um - 200 });
added = await addedSince(before);
const tapRow = added.filter((s) => s.layer === "DIFF");
assert.equal(tapRow.length, 1);
assert.ok(tapRow[0].x2 - tapRow[0].x1 > 4 * um, "a horizontal row of taps");
assert.ok(added.filter((s) => s.layer === "CONT").length >= 5, "contacts along the row");
await expectClean("a tap row");
await shot("7-taps");

// ---------- Add body taps and Route open nets on a layout generated without body ties ----------

await page.evaluate(`window.latchworks.layoutActions.setGen({ bodyTies: false })`);
await ribbon("Layout", "lay-generate");
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].shapes.every((s) => s.role !== "tap")`);
assert.ok((await drcList()).some((m) => /tap/.test(m)), "bare transistors break the tap distance");
const insertMenu = async (id: string) => {
  await page.locator(".rb-tab", { hasText: /^Layout$/ }).click();
  await page.locator('[data-tut-id="rb-layout-insert"]').click();
  await page.locator(`[data-tut-id="rb-${id}"]`).click();
};
steps = await history();
await insertMenu("lay-body-taps");
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].shapes.filter((s) => s.layer === "DIFF" && s.role === "tap").length === 2`);
assert.equal(await history(), steps + 1, "Add body taps is one undo step");
await expectClean("body taps");
steps = await history();
await insertMenu("lay-route-open");
await page.waitForFunction(`(window.latchworks.useLayout.getState().past[window.latchworks.useApp.getState().cellId] ?? []).length === ${steps + 1}`);
await expectClean("body taps routed");
await ribbon("Verify", "lay-lvs");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().lvs`);
const tappedLvs = await S<{ clean: boolean; summary: string }>("(s) => s.lvs");
assert.ok(tappedLvs.clean, `LVS after body taps: ${tappedLvs.summary}`);
await page.evaluate(`window.latchworks.layoutActions.setGen({ bodyTies: true })`);
await shot("8-body-taps");

// ---------- ideal parts inside the cell: LVS is incomplete, and says what to do ----------

const ldoDir = tempDir("latchworks-e2e-");
await page.evaluate(`window.latchworks.actions.createProject("ldo", ${JSON.stringify(ldoDir)}, ${JSON.stringify(pdkId)}, { template: "ldo" })`);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Schematic/ }).click();
const warning = page.locator(".checks li", { hasText: "will have no layout" });
await warning.waitFor();
assert.match(await warning.innerText(), /3 ideal parts inside the cell will have no layout: U1, R1, R2/);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
await ribbon("Verify", "lay-lvs");
await page.locator('[data-lvs-verdict="incomplete"]').waitFor();
assert.equal(await page.locator('[data-lvs-verdict]').innerText(), "LVS incomplete");
assert.deepEqual((await page.locator("[data-lvs-unlaid]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-lvs-unlaid")))).sort(), ["R1", "R2", "U1"]);
const unlaid = await page.locator('[data-layout="lvs-unlaid"]').innerText();
assert.match(unlaid, /R1 \(ideal resistor\): (Replace R1 with a PDK resistor|This PDK has no resistor device)/);
assert.match(unlaid, /U1 \(ideal op-amp\): Design U1 with PDK devices/);
assert.match(await page.locator('[data-layout="lvs"]').innerText(), /Testbench, not on the chip: .*CL/);
assert.equal(await S<boolean>("(s) => s.lvs.clean"), false, "not clean while parts of the chip have no layout");
await page.locator('[data-layout="lvs"]').screenshot({ path: join(shots, "layout-7-lvs-incomplete.png") });

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: layout editing through the UI OK (${final.shapes.length} shapes, ${lvs.summary})`);
