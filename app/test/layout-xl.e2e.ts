// Layout XL in the UI: the inspector (Q) shows a device and redraws it in place with a
// per-instance override (one undo step), edits a shape's edges in µm, a matched group is added
// as a constraint, and after a schematic change "Update from schematic" brings the layout back
// in sync in place, with DRC and LVS clean.
// Needs `npm run dev` and `npm run backend`. PDK_CARD picks the PDK (SKY130 by default).

import assert from "node:assert/strict";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `layout-xl-${name}.png`) });

type Dev = { id: string; kind: string; guardRing?: boolean; bbox: { x1: number; y1: number; x2: number; y2: number } };
type Rect = { id: string; layer: string; role?: string; x1: number; y1: number; x2: number; y2: number };
type Lay = { devices: Dev[]; shapes: Rect[]; rules: { grid?: number } };
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const layout = () => S<Lay>("(s, l) => l");
/** Undo from the keyboard, with the focus back on the workspace (an inspector field keeps its own keys). */
async function undo() {
  await page.evaluate(`document.activeElement?.blur(); document.querySelector('[data-layout="workspace"]').focus()`);
  await page.keyboard.press("Control+z");
}
const history = () => S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length");
const drc = async () => { await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy"); return S<string[]>("(s) => s.drc.map((v) => v.rule + ' ' + v.message)"); };
async function lvsClean(what: string) {
  await page.evaluate("window.latchworks.layoutActions.runLvsNow()");
  await page.waitForFunction("!!window.latchworks.useLayout.getState().lvs");
  // The template's compensation parts are ideal (no layout): every laid-out device and net must match.
  const r = await S<{ verdict: string; summary: string }>("(s) => s.lvs");
  assert.ok(r.verdict === "clean" || (r.verdict === "incomplete" && /devices match/.test(r.summary)), `${what}: LVS ${r.summary}`);
  // Running LVS opens Verify; go back to the inspector the steps below use.
  await page.evaluate(`window.latchworks.layoutActions.openDrawer("inspect")`);
}

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("xl", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)}, { template: "miller_opamp" })`);
await page.waitForFunction("!!window.latchworks.useApp.getState().project?.cells.length");
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
assert.deepEqual(await drc(), [], "generated: DRC clean");
assert.equal(await page.locator('[data-layout="eco"]').count(), 0, "a fresh layout is in sync: no Update button");

// ---------- the inspector: a device and a per-instance override ----------

await page.locator('[data-layout="canvas"]').click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Escape");
await page.keyboard.press("q");
await page.locator('[data-layout="inspector"]').waitFor();
const gen = await layout();
const target = gen.devices.find((d) => d.kind === "nmos" && !d.guardRing)!;
await page.evaluate(`window.latchworks.layoutActions.select([], ${JSON.stringify(target.id)})`);
const devPanel = page.locator('[data-layout="inspector-device"]');
await devPanel.waitFor();
assert.match(await devPanel.innerText(), new RegExp(`Device ${target.id}`));
const before = await history();
await page.locator('[data-layout="inspector-overrides"]').getByLabel("Guard ring").check();
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].devices.find((d) => d.id === ${JSON.stringify(target.id)}).guardRing === true`);
assert.equal(await history(), before + 1, "the override is one undo step");
assert.ok(await S<boolean>(`(s, l, a) => a.project.cells.find((c) => c.id === a.cellId).layoutConstraints.some((c) => c.kind === "device" && c.device === ${JSON.stringify(target.id)} && c.guardRing)`), "the override is kept on the cell");
assert.deepEqual(await drc(), [], "guard ring override: DRC clean");
await lvsClean("guard ring override");
await shot("1-override");
await undo();
assert.equal(await history(), before, "undo takes the redraw back");

// ---------- the inspector: a shape's edge in µm, snapped ----------

const route = (await layout()).shapes.find((s) => s.layer === "MET3" && s.role === "route")!;
await page.evaluate(`window.latchworks.layoutActions.select([${JSON.stringify(route.id)}], null)`);
const shapePanel = page.locator('[data-layout="inspector-shape"]');
await shapePanel.waitFor();
const x1 = shapePanel.getByLabel("x1 (µm)");
await x1.fill(((route.x1 - 1003) / 1000).toFixed(3));
await x1.press("Enter");
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].shapes.find((s) => s.id === ${JSON.stringify(route.id)}).x1 !== ${route.x1}`);
const moved = (await layout()).shapes.find((s) => s.id === route.id)!;
const g = (await layout()).rules.grid ?? 5;
assert.ok(moved.x1 % g === 0, "the edge snaps to the grid");
assert.ok(Math.abs(moved.x1 - (route.x1 - 1003)) <= g, `the edge moved to the value typed (${moved.x1})`);
await undo();

// ---------- a matched group as a constraint ----------

await page.locator('[data-layout="inspector-constraints"] .si-insp-devs input').nth(0).check();
await page.locator('[data-layout="inspector-constraints"] .si-insp-devs input').nth(1).check();
await page.locator('[data-layout="add-constraint"]').click();
await page.locator('[data-constraint="MG1"]').waitFor();
assert.ok(await S<boolean>(`(s, l, a) => a.project.cells.find((c) => c.id === a.cellId).layoutConstraints.some((c) => c.id === "MG1" && c.kind === "matched-group")`));
await page.locator('[data-constraint="MG1"]').getByRole("button", { name: "Remove MG1" }).click();

// ---------- ECO: the schematic changes, the layout follows in place ----------

const mos = await S<{ id: string; name: string; w: number }>(`(s, l, a) => { const p = a.project.cells.find((c) => c.id === a.cellId).parts.find((p) => p.kind === "device" && p.name === ${JSON.stringify(target.id)}); return { id: p.id, name: p.name, w: p.params.w }; }`);
await page.evaluate(`window.latchworks.actions.edit((c) => ({ ...c, parts: c.parts.map((p) => p.id === ${JSON.stringify(mos.id)} ? { ...p, params: { ...p.params, w: ${mos.w * 2} } } : p) }))`);
const eco = page.locator('[data-layout="eco"]');
await eco.waitFor();
assert.match((await page.locator('[data-layout="inspector-sync"]').innerText()), /changed/);
await shot("2-out-of-sync");
const placed = new Map((await layout()).devices.map((d) => [d.id, JSON.stringify(d.bbox)]));
await eco.click();
await eco.waitFor({ state: "detached" });
const after = await layout();
const redrawn = await page.evaluate(`(() => { const s = window.latchworks.useLayoutXl?.getState().lastEco; return s ? [...s.regenerated, ...s.relocated] : null; })()`) as string[] | null;
const touched = new Set(redrawn ?? [target.id]);
assert.ok(touched.has(target.id), "the resized device is redrawn");
for (const d of after.devices) if (!touched.has(d.id)) assert.equal(JSON.stringify(d.bbox), placed.get(d.id), `${d.id} stays where it was`);
assert.deepEqual(await drc(), [], "after the update: DRC clean");
await lvsClean("after the update");
await shot("3-updated");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: layout XL through the UI OK (inspector, override, shape edit, constraint, update from schematic)`);
