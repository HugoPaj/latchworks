// Drives chip finishing through the real UI in headless Chromium: draws an inverter, generates its
// layout, opens the Density panel from the Verify ribbon (the built-in estimate flags every sparse
// layer), sets a die, fills it from the ribbon until every layer meets its limits with the built-in
// DRC and LVS still clean, undoes and redoes the fill, exports the GDS with the fill on the foundry's
// fill datatypes, and removes it again. With KLayout or Magic on PATH it also runs the foundry's
// antenna and density decks on the filled die (each must be clean); without them each must say what
// to install. Needs `npm run dev` and `npm run backend`.
//
//   PDK_CARD="GF180MCU" node test/finishing.e2e.ts [screenshot-dir]     (default: IHP SG13G2)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { readGds, validateGds } from "../../core/gds.ts";
import { loadPdk } from "../../core/pdk-node.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `finishing-${name}.png`) });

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
const ribbon = (tab: string, id: string) => clickRibbon(page, tab, id);
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const fills = () => S<number>(`(s, l) => l.shapes.filter((x) => x.role === "fill").length`);

const card = process.env.PDK_CARD ?? "IHP SG13G2";
const pdkId = card === "SKY130" ? "sky130" : card === "GF180MCU" ? "gf180mcu" : "ihp-sg13g2";
const pdk = loadPdk(pdkId);
assert.ok(pdk.layout?.density && Object.values(pdk.layout.density).some((r) => r.fill), `${card} describes dummy fill (this test needs GF180MCU or IHP SG13G2)`);
const dir = tempDir("latchworks-e2e-");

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

await page.evaluate(`window.latchworks.actions.setWorkspace("layout")`);
await page.evaluate(`window.latchworks.layoutActions.generateFromSchematic()`);
await page.locator('[data-layout="drc"]').waitFor();
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
assert.equal(await S<number>("(s) => s.drc.length"), 0, "built-in DRC clean before fill");

// The Density panel from the ribbon: the bare cell is too sparse on its layers.
await ribbon("Verify", "lay-density");
await page.locator('[data-layout="density-table"]').waitFor();
assert.match(await page.locator('[data-layout="density-state"]').innerText(), /density finding/);
const rows = await page.locator('[data-layout="density-table"] tbody tr').count();
assert.equal(rows, Object.keys(pdk.layout!.density!).length, "one row per layer the package limits");
const firstFix = await page.locator('[data-layout="finish"] .si-row .muted').first().innerText();
assert.match(firstFix, /Fill|fill/, "each finding says what to do");
await shot("before");

// A 120 µm die, filled from the ribbon.
await page.locator('[data-layout="die"]').fill("120");
await page.locator('[data-layout="die"]').press("Enter");
assert.equal(await S<number>("(s) => s.dieUm"), 120);
const undoBefore = await S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length");
await ribbon("Verify", "lay-fill");
await page.locator('[data-layout="density-state"]', { hasText: "Density within limits" }).waitFor();
const n = await fills();
assert.ok(n > 0, "fill shapes added");
assert.equal(await S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length"), undoBefore + 1, "fill is one undo step");
await page.evaluate(`window.latchworks.layoutActions.runDrcNow()`);
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
assert.deepEqual(await S<string[]>("(s) => s.drc.map((v) => v.message)"), [], "built-in DRC still clean with the fill");
await ribbon("Verify", "lay-lvs");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().lvs`);
const lvs = await S<{ clean: boolean; summary: string }>("(s) => s.lvs");
assert.ok(lvs.clean, `LVS unchanged by the fill: ${lvs.summary}`);
await ribbon("Verify", "lay-density");
await page.evaluate(`window.latchworks.layoutActions.zoomTo()`);
await page.waitForTimeout(300);
await shot("filled");

// Undo takes the fill away in one step, redo puts it back.
await page.keyboard.press("Control+z");
assert.equal(await fills(), 0, "undo removes the fill");
await page.evaluate(`window.latchworks.layoutActions.redo()`);
assert.equal(await fills(), n, "redo restores it");

// The foundry's antenna and density decks on the filled die.
await page.locator('[data-layout="finish"] [data-layout="run-finish"]').click();
await page.waitForFunction(`(() => { const s = window.latchworks.useLayout.getState(); return s.signoffBusy.length === 0 && Object.values(s.signoff).some((r) => /^(antenna|density)-/.test(r.report.check)); })()`, undefined, { timeout: 600_000 });
type Rep = { check: string; status: string; clean: boolean; summary: string; fix?: string };
const reports = (await page.evaluate(`Object.values(window.latchworks.useLayout.getState().signoff).map((r) => ({ check: r.report.check, status: r.report.status, clean: r.report.clean, summary: r.report.summary, fix: r.report.fix }))`)) as Rep[];
for (const r of reports) {
  console.log(`  ${r.summary}`);
  if (r.status === "missing") assert.match(r.fix ?? "", /Install|npm run setup/, `${r.check}: says what to install`);
  else assert.ok(r.status === "ran" && r.clean, `${r.check}: ${r.summary} ${r.fix ?? ""}`);
}
if (process.env.SIGNOFF_REQUIRED) assert.ok(reports.every((r) => r.status === "ran"), "every deck ran");
await shot("decks");

// GDS export: the fill on the foundry's fill datatypes.
await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download");
await page.locator('[data-tut-id="rb-lay-gds"]').click();
const bytes = new Uint8Array(readFileSync(await (await download).path()));
assert.ok(validateGds(bytes).ok, "valid GDSII");
const cell = readGds(bytes).cells[0];
const fillMasks = Object.values(pdk.layout!.density!).flatMap((r) => (r.fill ? [r.fill.gds] : []));
const onFill = (cell.boxes ?? []).filter((b) => fillMasks.some(([g, d]) => b.layer === g && b.datatype === d)).length;
assert.equal(onFill, n, "every fill shape is written on its layer's fill datatype");

// Remove fill from the ribbon.
await ribbon("Verify", "lay-unfill");
assert.equal(await fills(), 0, "fill removed");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: density, fill, antenna and density decks from the Verify ribbon OK (${n} fill shapes)`);
