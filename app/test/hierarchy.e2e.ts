// Drives layout hierarchy through the real UI in headless Chromium: a test bench that uses
// the NAND2 starter cell as a block is generated with the NAND2 as a placed sub-cell, DRC and
// LVS are clean through it, the placement is selected with the mouse, turned (R) and dragged
// (undo puts it back), descended into (X), edited there, and returned from (Shift+X) with the
// edit carried into the parent; another cell is placed from the Place cell dialog (I), and the
// GDSII export holds one structure per cell with references.
// Needs `npm run dev` and `npm run backend`.
//
//   PDK_CARD="GF180MCU" node test/hierarchy.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { readGds, validateGds } from "../../core/gds.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { nand2BenchCell, nand2Cell } from "../src/model/examples.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `hierarchy-${name}.png`) });

type Ref = { id: string; cell: string; x: number; y: number; rot: number; mirror?: boolean; source?: string };
type Lay = { name: string; shapes: { id: string }[]; refs?: Ref[]; library?: Record<string, { name: string; shapes: { id: string }[]; bbox: { x1: number; y1: number; x2: number; y2: number } }>; bbox: { x1: number; y1: number; x2: number; y2: number } };
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const layout = () => S<Lay>("(s, l) => l");
const drcList = async () => { await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy"); return S<string[]>("(s) => s.drc.map((v) => v.message)"); };

async function L(x: number, y: number) {
  const v = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number; ox: number; oy: number; left: number; top: number };
  return { x: v.left + x * v.scale + v.ox, y: v.top + v.oy - y * v.scale };
}
async function ldrag(a: { x: number; y: number }, b: { x: number; y: number }) {
  const p = await L(a.x, a.y), q = await L(b.x, b.y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  for (let k = 1; k <= 6; k++) await page.mouse.move(p.x + ((q.x - p.x) * k) / 6, p.y + ((q.y - p.y) * k) / 6);
  await page.mouse.up();
}
const ribbon = (tab: string, id: string) => clickRibbon(page, tab, id);
/** The box a placement covers. */
async function refBox(id: string) {
  return S<{ x1: number; y1: number; x2: number; y2: number }>(`(s, l) => { const r = l.refs.find((r) => r.id === ${JSON.stringify(id)}); const b = l.library[r.cell].bbox; const pt = (x, y) => { const my = r.mirror ? -y : y; const [rx, ry] = r.rot === 90 ? [-my, x] : r.rot === 180 ? [-x, -my] : r.rot === 270 ? [my, -x] : [x, my]; return [rx + r.x, ry + r.y]; }; const a = pt(b.x1, b.y1), c = pt(b.x2, b.y2); return { x1: Math.min(a[0], c[0]), y1: Math.min(a[1], c[1]), x2: Math.max(a[0], c[0]), y2: Math.max(a[1], c[1]) }; }`);
}

// ---------- a project with the NAND2 and a bench that uses it as block X1 ----------

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const pdk = loadPdk(pdkId);
const nand = nand2Cell(pdk);
const bench = nand2BenchCell(nand);
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("hier", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)})`);
await page.evaluate(`(() => { const a = window.latchworks.actions; const cells = ${JSON.stringify([nand, bench])}; a.editProject((p) => ({ ...p, cells: [...p.cells, ...cells] })); a.openCell(${JSON.stringify(bench.id)}); })()`);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();

const gen = await layout();
assert.equal(gen.refs?.length, 1, "the block is a placed sub-cell");
assert.equal(gen.refs![0].id, "X1");
assert.equal(gen.refs![0].source, nand.id, "it knows which cell it came from");
const childName = gen.refs![0].cell;
assert.deepEqual(await drcList(), [], "DRC clean through the hierarchy");
await page.locator('[data-layout="hierarchy"]').waitFor();
assert.match(await page.locator('[data-layout="hierarchy"]').innerText(), /1 placed cell/);
await ribbon("Verify", "lay-lvs");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().lvs`);
const lvs = await S<{ verdict: string; summary: string }>("(s) => s.lvs");
assert.equal(lvs.verdict, "clean", `LVS through the hierarchy: ${lvs.summary}`);
await shot("1-generated");

// ---------- select with the mouse, turn, drag, undo ----------

await page.getByRole("tab", { name: "Layout", exact: true }).click();
const b0 = await refBox("X1");
const mid = { x: (b0.x1 + b0.x2) / 2, y: b0.y1 + (b0.y2 - b0.y1) / 4 };
const p = await L(mid.x, mid.y);
await page.mouse.click(p.x, p.y);
assert.equal(await S<string | null>("(s) => s.selectedRef"), "X1", "a click on the placed cell selects it");
await page.keyboard.press("r");
assert.equal((await layout()).refs![0].rot, 90, "R turns it a quarter");
await page.keyboard.press("Control+z");
assert.equal((await layout()).refs![0].rot, 0, "undo turns it back");
const before = (await layout()).refs![0];
await ldrag(mid, { x: mid.x + 2000, y: mid.y });
const after = (await layout()).refs![0];
assert.ok(after.x - before.x > 1000 && after.y === before.y, `dragged right by ${after.x - before.x} nm`);
await page.keyboard.press("Control+z");
assert.equal((await layout()).refs![0].x, before.x, "undo puts it back");

// ---------- descend, edit, return ----------

await page.mouse.click(p.x, p.y);
await page.keyboard.press("x");
await page.waitForFunction(`window.latchworks.useApp.getState().cellId === ${JSON.stringify(nand.id)}`);
assert.equal((await layout()).name, childName, "descending opens the placed copy");
assert.match(await page.locator('[data-layout="hierarchy"]').innerText(), /X1/);
const inside = await layout();
await page.keyboard.press("b");
const y0 = inside.bbox.y2 + 2000;
await ldrag({ x: inside.bbox.x1 + 200, y: y0 }, { x: inside.bbox.x1 + 2200, y: y0 + 600 });
const edited = await layout();
assert.equal(edited.shapes.length, inside.shapes.length + 1, "a rectangle drawn inside the placed cell");
await shot("2-descended");
await page.keyboard.press("Shift+X");
await page.waitForFunction(`window.latchworks.useApp.getState().cellId === ${JSON.stringify(bench.id)}`);
const back = await layout();
assert.equal(back.library![childName].shapes.length, edited.shapes.length, "returning carries the edit into the placement");
assert.equal(await S<string | null>("(s) => s.selectedRef"), "X1");
await page.keyboard.press("Control+z");
assert.equal((await layout()).library![childName].shapes.length, inside.shapes.length, "and undo in the parent takes it out again");

// ---------- place another cell from the dialog ----------

await page.keyboard.press("Escape");
await page.keyboard.press("i");
await page.locator('[data-layout="place-dialog"]').waitFor();
await page.locator(`[data-place-cell="${nand.name}"]`).click();
const placed = await layout();
assert.equal(placed.refs?.length, 2, "a second placement");
assert.equal(placed.refs![1].source, nand.id);
assert.equal(await S<string | null>("(s) => s.selectedRef"), placed.refs![1].id);
await shot("3-placed");

// ---------- GDSII keeps the hierarchy ----------

await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download");
await page.locator('[data-tut-id="rb-lay-gds"]').click();
const bytes = new Uint8Array(readFileSync(await (await download).path()));
assert.ok(validateGds(bytes).ok, "valid GDSII");
const lib = readGds(bytes);
const top = lib.cells[lib.cells.length - 1];
assert.ok(lib.cells.length >= 2, `one structure per cell: ${lib.cells.map((c) => c.name).join(", ")}`);
assert.equal(top.refs?.length, 2, "two references in the top cell");

// ---------- array a placed cell, then align and distribute placed cells ----------

const second = placed.refs![1].id;
await page.evaluate(`window.latchworks.layoutActions.selectRef(${JSON.stringify(second)})`);
await ribbon("Edit", "lay-array");
await page.locator('[data-layout="array-dialog"]').waitFor();
assert.match(await page.locator('[data-layout="array-dialog"]').innerText(), new RegExp(`Array ${second}`));
await page.locator('[data-layout="array-dialog"] [data-field="rows"]').fill("1");
await page.locator('[data-layout="array-dialog"] [data-field="cols"]').fill("3");
await page.locator('[data-layout="array-apply"]').click();
const arrayed = await layout();
assert.equal(arrayed.refs?.length, 4, "two copies of the placed cell were added");
const copies = arrayed.refs!.filter((r) => r.id.startsWith(`${second}_`)).map((r) => r.id);
assert.deepEqual(copies, [`${second}_0_1`, `${second}_0_2`]);
assert.deepEqual(await drcList(), [], "the array is DRC clean at the default pitch");
// Knock the middle one off the row and off the pitch, then select the three: a click, and Shift+clicks.
await page.evaluate(`window.latchworks.layoutActions.moveRef(${JSON.stringify(copies[0])}, -700, 900)`);
const trio = [second, ...copies];
for (const [k, id] of trio.entries()) {
  const b = await refBox(id);
  const at = await L((b.x1 + b.x2) / 2, b.y1 + (b.y2 - b.y1) / 4);
  if (k) await page.keyboard.down("Shift");
  await page.mouse.click(at.x, at.y);
  if (k) await page.keyboard.up("Shift");
}
assert.deepEqual(await S<string[]>("(s) => s.refsWith === s.selected ? s.selectedRefs : []"), trio, "Shift+click selects several placed cells");
await page.locator(".rb-tab", { hasText: /^Edit$/ }).click();
await page.locator('[data-tut-id="rb-layout-align"]').click();
await page.locator('[data-tut-id="rb-lay-align-bottom"]').click();
await page.locator('[data-tut-id="rb-layout-align"]').click();
await page.locator('[data-tut-id="rb-lay-distribute-x"]').click();
const tidy = await Promise.all(trio.map((id) => refBox(id)));
assert.equal(new Set(tidy.map((b) => b.y1)).size, 1, `bottoms on one line: ${JSON.stringify(tidy)}`);
assert.ok(Math.abs(tidy[1].x1 - tidy[0].x2 - (tidy[2].x1 - tidy[1].x2)) <= 10, `equal gaps: ${JSON.stringify(tidy)}`);
assert.deepEqual(await drcList(), [], "still DRC clean");
await shot("4-arrayed");
// Delete removes every selected placed cell, as one undo step.
await page.keyboard.press("Delete");
assert.equal((await layout()).refs?.length, 1, "the three selected cells are gone");
await page.keyboard.press("Control+z");
assert.equal((await layout()).refs?.length, 4, "undo brings them back");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: layout hierarchy through the UI OK (${lib.cells.map((c) => c.name).join(", ")}; ${lvs.summary})`);
