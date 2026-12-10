// Interactive routing and canvas ergonomics in the UI: the routing-mode strip, metal keys 1-7
// over the package's stack, the live HUD while routing, Mark Net from a click (Shift adds a
// second net in another colour), the layer palette's Selectable toggle, presets and "Used layers
// only", copy / paste / duplicate (one undo step each), a pin dragged with the Pin tool and
// edited in the Inspector, and the renderer the canvas chose. DRC stays clean throughout.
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
const shot = (name: string) => page.screenshot({ path: join(shots, `routing-${name}.png`) });

type Rect = { id: string; layer: string; role?: string; net?: string; device?: string; x1: number; y1: number; x2: number; y2: number };
type Lay = { shapes: Rect[]; pins: { name: string; net: string; layer: string }[]; terminals: { net: string; x: number; y: number; layer: string }[]; rules: { minWidth: Record<string, number> } };
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const layout = () => S<Lay>("(s, l) => l");
const history = () => S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length");
const drc = async () => { await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy"); return S<string[]>("(s) => s.drc.map((v) => v.rule + ' ' + v.message)"); };
const focusWorkspace = () => page.evaluate(`document.activeElement?.blur(); document.querySelector('[data-layout="workspace"]').focus()`);

/** Screen position of a layout point (nm). */
async function L(x: number, y: number) {
  const v = (await page.evaluate("window.latchworksLayoutView()")) as { scale: number; ox: number; oy: number; left: number; top: number };
  return { x: v.left + x * v.scale + v.ox, y: v.top + v.oy - y * v.scale };
}

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("rt", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)}, { template: "miller_opamp" })`);
await page.waitForFunction("!!window.latchworks.useApp.getState().project?.cells.length");
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
assert.deepEqual(await drc(), [], "generated: DRC clean");
assert.ok(["webgl2", "canvas2d"].includes(await page.evaluate("window.latchworksLayoutRenderer()") as string), "the canvas says which renderer it uses");

// ---------- routing modes and the metal stack on keys 1-7 ----------

await focusWorkspace();
await page.keyboard.press("w");
const modes = page.locator('[data-layout="route-mode"]');
await modes.waitFor();
assert.deepEqual(await modes.locator("button").evaluateAll((b) => b.map((x) => x.getAttribute("data-mode"))), ["manual", "assisted", "diffpair", "symmetric", "bus", "shield"]);
await modes.locator('[data-mode="assisted"]').click();
assert.equal(await S<string>("(s) => s.routeMode"), "assisted");
await modes.locator('[data-mode="shield"]').click();
await page.locator('[data-field="shield-net"]').waitFor();
await modes.locator('[data-mode="manual"]').click();
const stack = await S<string[]>("(s, l) => ['MET1','MET2','MET3','MET4','MET5','TOPMETAL1','TOPMETAL2'].filter((m) => l.rules.minWidth[m] !== undefined)");
assert.ok(stack.length >= 5, `the package routes on ${stack.length} metals`);
await focusWorkspace();
for (const k of [4, stack.length, 1]) {
  await page.keyboard.press(String(k));
  assert.equal(await S<string>("(s) => s.activeLayer"), stack[k - 1], `key ${k} picks ${stack[k - 1]}`);
}

// ---------- the HUD while routing ----------

const lay = await layout();
const t = lay.terminals.find((x) => x.layer === "MET1") ?? lay.terminals[0];
const p0 = await L(t.x, t.y);
await page.mouse.move(p0.x, p0.y);
await page.mouse.click(p0.x, p0.y);
const p1 = await L(t.x + 3000, t.y);
await page.mouse.move(p1.x, p1.y, { steps: 4 });
const hud = page.locator('[data-layout="hud"]');
await hud.waitFor({ state: "visible" });
const hudText = await hud.innerText();
assert.match(hudText, /Δx .*Δy/);
assert.match(hudText, /R ≈ .*C ≈ /);
await shot("1-hud");
await page.keyboard.press("Escape");
await page.keyboard.press("Escape");

// ---------- Mark Net: a click, then Shift+click a second net ----------

const nets = [...new Set(lay.shapes.filter((s) => s.layer === "MET1" && s.net && !s.device).map((s) => s.net!))];
assert.ok(nets.length >= 2, "two routed nets to mark");
const on = (net: string) => {
  const r = lay.shapes.find((s) => s.layer === "MET1" && s.net === net && !s.device)!;
  return { x: (r.x1 + r.x2) / 2, y: (r.y1 + r.y2) / 2 };
};
await focusWorkspace();
await page.keyboard.press("n");
assert.equal(await S<string>("(s) => s.tool"), "marknet");
const a = on(nets[0]), b = on(nets[1]);
let q = await L(a.x, a.y);
await page.mouse.click(q.x, q.y);
// The first mark opens a bar above the canvas, and the view re-centres a moment later: wait for it to rest.
for (let last = "", k = 0; k < 40; k++) {
  const now = JSON.stringify(await page.evaluate("window.latchworksLayoutView()"));
  if (now === last) break;
  last = now;
  await page.waitForTimeout(150);
}
q = await L(b.x, b.y);
await page.keyboard.down("Shift");
await page.mouse.click(q.x, q.y);
await page.keyboard.up("Shift");
const marked = await S<{ net: string; color: string }[]>("(s) => s.marked");
assert.equal(marked.length, 2, "two nets marked");
assert.notEqual(marked[0].color, marked[1].color, "each marked net has its own colour");
await page.locator('[data-layout="marked-nets"]').waitFor();
await shot("2-marked");
await focusWorkspace();
await page.keyboard.press("Shift+N");
assert.equal((await S<unknown[]>("(s) => s.marked")).length, 0, "Shift+N clears the marks");

// ---------- the layer palette: Selectable, presets, used layers only ----------

await page.locator('[data-selectable="MET1"]').click();
assert.equal(await S<boolean>("(s) => s.selectable.MET1"), false, "MET1 locked");
await page.locator('[data-selectable="MET1"]').click();
assert.equal(await S<boolean>("(s) => s.selectable.MET1"), true);
await page.locator('[data-layout="layers-all"]').click();
assert.deepEqual(await S<boolean[]>("(s) => [s.visible.MET2, s.visible.NWELL]"), [false, false], "hide every layer");
await page.locator('[data-layout="layers-all"]').click();
assert.deepEqual(await S<boolean[]>("(s) => [s.visible.MET2, s.visible.NWELL]"), [true, true], "show every layer");
const allRows = await page.locator(".si-layer-pick").count();
await page.locator('[data-layout="used-only"]').check();
const usedRows = await page.locator(".si-layer-pick").count();
assert.ok(usedRows > 0 && usedRows <= allRows, `used layers only: ${usedRows} of ${allRows}`);
await page.locator('[data-layout="used-only"]').uncheck();

// ---------- copy / paste / duplicate ----------

const route = (await layout()).shapes.find((s) => s.layer === "MET3" && s.role === "route")!;
await page.evaluate(`window.latchworks.layoutActions.setTool("select"); window.latchworks.layoutActions.select([${JSON.stringify(route.id)}], null)`);
await focusWorkspace();
const h0 = await history(), n0 = (await layout()).shapes.length;
await page.keyboard.press("Control+d");
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].shapes.length > ${n0}`);
assert.equal(await history(), h0 + 1, "duplicate is one undo step");
const n1 = (await layout()).shapes.length;
await page.keyboard.press("Control+c");
await page.keyboard.press("Control+v");
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].shapes.length > ${n1}`);
assert.equal(await history(), h0 + 2, "paste is one undo step");
await page.keyboard.press("Control+z");
await page.keyboard.press("Control+z");
assert.equal((await layout()).shapes.length, n0, "undo takes both back");
assert.deepEqual(await drc(), [], "after undo: DRC clean");

// ---------- a pin dragged on the metal, then edited in the Inspector ----------

await page.evaluate(`window.latchworks.layoutActions.setActiveLayer("MET3")`);
await focusWorkspace();
await page.keyboard.press("Shift+L");
assert.equal(await S<string>("(s) => s.tool"), "pin");
const pinsBefore = (await layout()).pins.length;
const cx = (route.x1 + route.x2) / 2, cy = (route.y1 + route.y2) / 2;
const half = Math.min(route.x2 - route.x1, route.y2 - route.y1) / 2;
const pa = await L(cx - half / 2, cy - half / 2), pb = await L(cx + half / 2, cy + half / 2);
await page.mouse.move(pa.x, pa.y);
await page.mouse.down();
await page.mouse.move(pb.x, pb.y, { steps: 4 });
await page.mouse.up();
await page.waitForFunction(`window.latchworks.useLayout.getState().layouts[window.latchworks.useApp.getState().cellId].pins.length === ${pinsBefore + 1}`);
const pin = (await layout()).pins[pinsBefore];
assert.equal(pin.net, route.net, "the pin takes the net under it");
await focusWorkspace();
await page.keyboard.press("q");
const pinPanel = page.locator('[data-layout="inspector-pin"]');
await pinPanel.waitFor();
assert.match(await pinPanel.innerText(), new RegExp(`Pin\\s*${pin.name}`));
await pinPanel.locator('[data-layout="delete-pin"]').click();
assert.equal((await layout()).pins.length, pinsBefore, "the pin is deleted from the Inspector");
await shot("3-done");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: interactive routing and canvas ergonomics through the UI OK (${stack.length} metals)`);
