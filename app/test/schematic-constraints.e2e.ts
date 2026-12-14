// Layout intent from the schematic in the UI: select two transistors, Edit → Match on the ribbon
// (one undo step), the badge drawn beside each and a click on it selecting the whole group, the
// pattern changed in Properties, a net's width set from the wire's right-click menu, the
// symmetric pair from the selection's menu, and the same constraints in the Layout Inspector,
// where removing one takes its badge off the schematic.
// Needs `npm run dev` and `npm run backend`.

import assert from "node:assert/strict";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `schematic-constraints-${name}.png`) });
const A = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const a = window.latchworks.useApp.getState(); const c = a.project.cells.find((x) => x.id === a.cellId); return (${fn})(a, c); })()`) as Promise<T>;
const constraints = () => A<{ id: string; kind: string; pattern?: string; minWidthNm?: number; pairs?: string[][] }[] | undefined>("(a, c) => c.layoutConstraints");
const partId = (name: string) => A<string>(`(a, c) => c.parts.find((p) => p.name === ${JSON.stringify(name)}).id`);
const history = () => A<number>("(a) => a.past.length");

const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("intent", ${JSON.stringify(dir)}, "sky130", { template: "strongarm" })`);
await page.waitForFunction("!!window.latchworks.useApp.getState().project?.cells.length");
const canvas = page.locator("canvas.sheet");
await canvas.waitFor();

// ---------- Match from the ribbon ----------

const [m1, m2] = [await partId("M1"), await partId("M2")];
await page.evaluate(`window.latchworks.actions.select(${JSON.stringify([m1, m2])}, [])`);
await page.locator(".rb-tab", { hasText: "Edit" }).click();
const before = await history();
await page.locator('[data-tut-id="rb-con-match"]').click();
assert.deepEqual(await constraints(), [{ id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }] as never);
assert.equal(await history(), before + 1, "Match is one undo step");

// Properties shows the group; the pattern is changed there.
const props = page.locator('[data-panel="properties"]');
await props.locator('[data-props="matched-group"]').waitFor();
await props.locator('[data-props="matched-group"] [role=combobox]').click();
await page.locator(".select-menu [role=option]", { hasText: "Common centroid (2D)" }).click();
await page.waitForFunction(`window.latchworks.useApp.getState().project.cells[0].layoutConstraints[0].pattern === "common-centroid-2d"`);
await shot("1-matched");

// ---------- the badge: a click selects the whole group ----------

await page.evaluate("window.latchworks.actions.select([], [])");
await canvas.hover();
type Drawn = { key: string; label: string; x: number; y: number; dot: boolean };
type View = { x: number; y: number; zoom: number };
const screen = (p: { x: number; y: number }, v: View) => ({ x: (p.x - v.x) * v.zoom, y: (p.y - v.y) * v.zoom });
const view = () => page.evaluate("window.latchworksView()") as Promise<View>;
await page.waitForFunction("(window.latchworksBadges?.() ?? []).length >= 2");
const drawn = (await page.evaluate("window.latchworksBadges()")) as Drawn[];
assert.deepEqual(drawn.map((b) => b.label).sort(), ["MG1", "MG1"]);
assert.ok(drawn.every((b) => !b.dot), "the default zoom shows the badges' text");
const box = (await canvas.boundingBox())!;
const at = screen(drawn.find((b) => b.key.startsWith(`${m2}:`))!, await view());
await page.mouse.click(box.x + at.x, box.y + at.y);
assert.deepEqual((await A<string[]>("(a) => a.selection.parts")).sort(), [m1, m2].sort(), "a click on the badge selects the whole group");

// ---------- Symmetric from the selection's menu ----------

const [m3, m4, m0] = [await partId("M3"), await partId("M4"), await partId("M0")];
await page.evaluate(`window.latchworks.actions.select(${JSON.stringify([m3, m4, m0])}, [])`);
const m3pos = screen(await page.evaluate(`(() => { const p = window.latchworks.useApp.getState().project.cells[0].parts.find((x) => x.name === "M3"); return { x: p.x, y: p.y }; })()`) as { x: number; y: number }, await view());
await page.mouse.click(box.x + m3pos.x, box.y + m3pos.y, { button: "right" });
await page.locator('[data-menu-id="layout-intent"]').click();
await page.locator('[data-menu-id="intent-symmetric"]').click();
const sym = (await constraints())!.find((c) => c.kind === "symmetry")!;
assert.deepEqual(sym.pairs, [["M3", "M4"]]);
assert.deepEqual((sym as { selfSymmetric?: string[] }).selfSymmetric, ["M0"]);

// ---------- a net's width from the wire's menu ----------

// A wire's middle: right-click it, Net rule…, and the width in Properties.
const target = await page.evaluate(`(() => { const w = window.latchworks.useApp.getState().project.cells[0].wires.find((w) => Math.abs(w.x2 - w.x1) + Math.abs(w.y2 - w.y1) >= 40); return { x: (w.x1 + w.x2) / 2, y: (w.y1 + w.y2) / 2 }; })()`) as { x: number; y: number };
const wAt = screen(target, await view());
await page.mouse.click(box.x + wAt.x, box.y + wAt.y, { button: "right" });
await page.locator('[data-menu-id="net-rule"]').click();
const netRule = props.locator('[data-props="net-rule"]');
await netRule.waitFor();
const width = netRule.locator("label.field", { hasText: "Min width" }).locator("input");
await width.fill("2");
await width.press("Enter");
await page.waitForFunction(`(window.latchworks.useApp.getState().project.cells[0].layoutConstraints ?? []).some((c) => c.kind === "net" && c.minWidthNm === 2000)`);
await shot("2-net-rule");

// ---------- the same list in the Layout Inspector ----------

await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
await page.locator('[data-layout="canvas"]').click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Escape");
await page.keyboard.press("q");
const insp = page.locator('[data-layout="inspector-constraints"]');
await insp.waitFor();
for (const id of ["MG1", "SYM1"]) assert.equal(await insp.locator(`[data-constraint="${id}"]`).count(), 1, `${id} in the Inspector`);
await shot("3-inspector");
await insp.getByRole("button", { name: "Remove MG1" }).click();
await page.waitForFunction(`!(window.latchworks.useApp.getState().project.cells[0].layoutConstraints ?? []).some((c) => c.id === "MG1")`);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Schematic/ }).click();
await canvas.waitFor();
await page.evaluate(`window.latchworks.actions.select(${JSON.stringify([m1])}, [])`);
assert.equal(await props.locator('[data-props="matched-group"]').count(), 0, "removed in the Inspector: gone from the schematic's Properties");
await shot("4-after-inspector");

assert.deepEqual(errors.filter((e) => !/favicon|ResizeObserver/.test(e)), []);
await browser.close();
console.log("schematic constraints e2e: ok");
