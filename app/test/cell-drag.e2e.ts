// Drags cells from the browser onto the schematic in headless Chromium: the NAND2 dropped on the
// bench becomes a block where it was let go (snapped), the ghost shows while it is over the sheet,
// Escape throws a drag away, a cell that cannot go there (the bench onto itself) is refused with a
// toast, and a plain click on a row still opens the cell.
// Needs `npm run dev` and `npm run backend`.
//
//   PDK_CARD="SKY130" node test/cell-drag.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { nand2BenchCell, nand2Cell } from "../src/model/examples.ts";
import { snap } from "../../core/model/types.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `cell-drag-${name}.png`) });

type Part = { id: string; kind: string; cell?: string; x: number; y: number };
const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;
const blocksOf = (cellId: string) => state<Part[]>(`(s, cell) => cell.parts.filter((p) => p.kind === "block" && p.cell === ${JSON.stringify(cellId)})`);

/** A sheet point on screen. */
async function at(x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
/** The sheet point at a fraction of the visible sheet's width and height. */
async function sheetAt(fx: number, fy: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: Math.round(v.x + (box.width * fx) / v.zoom), y: Math.round(v.y + (box.height * fy) / v.zoom) };
}
/** Presses on a cell row and moves to a screen point in steps, without letting go. */
async function dragRowTo(name: string, to: { x: number; y: number }) {
  const row = (await page.locator(`[data-cell="${name}"]`).boundingBox())!;
  const from = { x: row.x + row.width / 2, y: row.y + row.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(from.x + ((to.x - from.x) * k) / 8, from.y + ((to.y - from.y) * k) / 8);
}

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const pdk = loadPdk(pdkId);
const nand = nand2Cell(pdk);
const bench = nand2BenchCell(nand);
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("drag", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)})`);
await page.evaluate(`(() => { const a = window.latchworks.actions; const cells = ${JSON.stringify([nand, bench])}; a.editProject((p) => ({ ...p, cells: [...p.cells, ...cells] })); a.openCell(${JSON.stringify(bench.id)}); a.setWorkspace("schematic"); })()`);
await page.locator("canvas.sheet").waitFor();
await page.locator(`[data-cell="${nand.name}"]`).waitFor();
const before = (await blocksOf(nand.id)).length;

// ---------- the NAND2 dragged onto the bench ----------
const target = await sheetAt(0.8, 0.25);
await dragRowTo(nand.name, await at(target.x, target.y));
const ghost = await state<{ type: string; proto?: { kind: string; cell?: string } }>("(s) => s.tool");
assert.equal(ghost.type, "place", "the block floats under the pointer while over the sheet");
assert.equal(ghost.proto?.cell, nand.id);
await shot("1-ghost");
await page.mouse.up();
const after = await blocksOf(nand.id);
assert.equal(after.length, before + 1, "the drop places one block");
const placed = after.at(-1)!;
assert.deepEqual({ x: placed.x, y: placed.y }, { x: snap(target.x), y: snap(target.y) }, "where it was let go, on the grid");
assert.equal(await state<string>("(s) => s.cellId"), bench.id, "the bench stays open");
assert.equal(await state<string>("(s) => s.tool.type"), "select", "back to selecting after the drop");
await shot("2-dropped");

// ---------- Escape throws a drag away ----------
const escSpot = await sheetAt(0.7, 0.75);
await dragRowTo(nand.name, await at(escSpot.x, escSpot.y));
await page.keyboard.press("Escape");
await page.mouse.up();
assert.equal((await blocksOf(nand.id)).length, before + 1, "nothing placed after Escape");
assert.equal(await state<string>("(s) => s.tool.type"), "select");

// ---------- the bench cannot go into itself ----------
const benchSpot = await sheetAt(0.85, 0.75);
await dragRowTo(bench.name, await at(benchSpot.x, benchSpot.y));
assert.equal(await state<string>("(s) => s.tool.type"), "select", "no ghost for a cell that cannot go there");
await page.mouse.up();
assert.equal((await blocksOf(bench.id)).length, 0, "the bench is not placed in itself");
await page.locator(".toast", { hasText: "cannot be placed inside itself" }).waitFor({ timeout: 3000 });

// ---------- a plain click still opens the cell ----------
await page.locator(`[data-cell="${nand.name}"]`).click();
await page.waitForFunction(`window.latchworks.useApp.getState().cellId === ${JSON.stringify(nand.id)}`);

assert.deepEqual(errors, [], "no page errors");
await browser.close();
console.log("cell drag: ok");
