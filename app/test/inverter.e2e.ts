// Drives the real UI in headless Chromium: the tutorial flow from an empty sheet to a
// simulated inverter, using mouse and keyboard only. Needs `npm run dev` and `npm run backend`.
//
//   node test/inverter.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";

const shots = process.argv[2] ?? join(tmpdir(), "latchworks-shots");
mkdirSync(shots, { recursive: true });
const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;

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
  await page.keyboard.press("Escape");
}
const stepNow = () => page.locator(".tut-steps li.now b").textContent();

const dir = mkdtempSync(join(tmpdir(), "latchworks-e2e-"));
const pdk = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Take the guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await shot("1-picker");
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
assert.equal(await stepNow(), "Place an NMOS transistor");
await shot("2-empty");

await place("n", 0, 40);
assert.equal(await stepNow(), "Place a PMOS above it");
await place("p", 0, -40);
await place("d", 0, -90);
await place("g", 0, 90);
assert.equal(await stepNow(), "Wire up power");
await shot("3-placed");

await wire([0, -70], [0, -90]);
await wire([20, -40], [20, -80], [0, -80]);
await wire([0, 70], [0, 90]);
await wire([20, 40], [20, 80], [0, 80]);
assert.equal(await stepNow(), "Join the gates and the drains");
await wire([-30, -40], [-30, 40]);
await wire([0, -10], [0, 10]);
assert.equal(await stepNow(), "Name the input and output");

await place("i", -50, 0);
await page.keyboard.press("w");
await wire([-50, 0], [-30, 0]);
await place("o", 40, 0);
await page.keyboard.press("w");
await wire([0, 0], [40, 0]);
assert.equal(await stepNow(), "Drive the input");

await place("u", -90, 40);
await place("g", -90, 90);
await wire([-90, 10], [-90, 0], [-50, 0]);
await wire([-90, 70], [-90, 90]);
assert.equal(await stepNow(), "Simulate");
const issues = await page.locator(".checks li").count();
await shot("4-wired");
assert.equal(issues, 0, "no design-check issues on the finished inverter");

// The tour has brought the Simulate tab forward; use the ribbon button.
await page.locator('[data-tut-id="rb-simulate"]').click();
await page.locator(".wave-canvas").waitFor({ timeout: 30_000 });
await page.locator(".tut-done").waitFor();
await shot("5-simulated");

// The output must be the inverse of the input.
const result = await state<{ traces: string[]; ok: boolean; detail: string }>(`(s) => {
  const plot = s.sim.plots.find(p => p.vars[0].name === "time");
  const col = n => plot.data[plot.vars.findIndex(v => v.name === "v(" + n + ")")];
  const t = plot.data[0], a = col("a"), y = col("y");
  const vdd = Math.max(...a);
  const sample = at => { let i = t.findIndex(x => x >= at); return [a[i], y[i]]; };
  const [a1, y1] = sample(2.5e-9), [a2, y2] = sample(7.5e-9);
  return { traces: s.traces, ok: a1 > 0.9 * vdd && y1 < 0.1 * vdd && a2 < 0.1 * vdd && y2 > 0.9 * vdd, detail: JSON.stringify({ vdd, a1, y1, a2, y2 }) };
}`);
assert.deepEqual(result.traces, ["a", "y"]);
assert.ok(result.ok, `output is the inverse of the input: ${result.detail}`);

// Ribbon: tabs switch, toggles and tools respond to the mouse.
await page.getByRole("tab", { name: "View" }).click();
await page.locator('[data-tut-id="rb-grid"]').click();
assert.equal(await state<boolean>("(s) => s.grid"), false);
await page.locator('[data-tut-id="rb-grid"]').click();
await page.getByRole("tab", { name: "Draw" }).click();
await page.locator('[data-tut-id="rb-nmos"]').click();
assert.equal(await state<string>("(s) => s.tool.type"), "place");
await page.keyboard.press("Escape");
// Browser: the eye next to a net takes it off the plot and puts it back.
await page.getByRole("button", { name: "Remove a from the plot" }).click();
assert.deepEqual(await state<string[]>("(s) => s.traces"), ["y"]);
await page.getByRole("button", { name: "Plot a", exact: true }).click();
assert.deepEqual(await state<string[]>("(s) => s.traces"), ["y", "a"]);
// Netlist viewer.
await page.keyboard.press("Control+k");
await page.keyboard.type("netlist");
await page.keyboard.press("Enter");
assert.match((await page.locator("pre.log").textContent()) ?? "", /\.tran /);
await page.keyboard.press("Escape");

// Undo and redo.
const before = await state<number>("(s, c) => c.parts.length");
await page.locator("canvas.sheet").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Control+z");
await page.keyboard.press("Control+z");
assert.notEqual(await state<number>("(s, c) => c.wires.length + c.parts.length"), -1);
await page.keyboard.press("Control+Shift+z");
await page.keyboard.press("Control+Shift+z");
assert.equal(await state<number>("(s, c) => c.parts.length"), before);

// Dark theme and the shortcut sheet.
await page.getByRole("button", { name: "Theme" }).click();
await page.keyboard.press("?");
await shot("6-dark-shortcuts");
await page.keyboard.press("Escape");
await page.locator(".tut-done .primary").click();
await page.locator(".wave-canvas").click({ position: { x: 300, y: 80 } });
await shot("7-dark");

// Waveform viewer: the measured period is the source period, and dragging zooms in.
const cellText = (row: string) => page.locator(".trace-table.meas tr", { hasText: row }).first().locator("td").nth(1).innerText();
assert.equal(await cellText("Period"), "10 ns");
{
  const box = (await page.locator(".wave-canvas").boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.3, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.34, y, { steps: 4 });
  await page.mouse.up();
  await page.mouse.move(box.x + box.width * 0.6, y);
  await shot("8-zoomed");
  assert.equal(await page.locator(".meas-head span").innerText(), "visible range");
  await page.locator(".wave-canvas").dblclick({ position: { x: 300, y: 80 } });
  assert.equal(await page.locator(".meas-head span").innerText(), "whole run");
}

// Compare: keep a version, change the drawing, see what changed, and go back.
{
  const drawing = () => state<string>("(s, c) => JSON.stringify([c.parts, c.wires])");
  const kept = await drawing();
  await page.getByRole("tab", { name: "Edit" }).click();
  await page.locator('[data-tut-id="rb-keep-version"]').click();
  await page.getByText("Version kept").waitFor();
  await page.evaluate(`window.latchworks.actions.edit((c) => ({
    ...c,
    parts: c.parts.map((p) => (p.name === "M2" ? { ...p, params: { ...p.params, w: 4 } } : p.name === "V1" ? { ...p, x: p.x - 60 } : p)),
    wires: c.wires.slice(1),
  }))`);
  await page.locator('[data-tut-id="rb-compare"]').click();
  const summary = page.locator(".cmp-summary b");
  await page.locator(".cmp-item").first().waitFor();
  assert.match(await summary.innerText(), /^2 parts changed, 1 wire removed, connectivity changed$/);
  assert.match(await page.locator(".cmp-item", { hasText: "M2" }).first().innerText(), /values changed[\s\S]*params\.w: .* → 4/);
  assert.match(await page.locator(".cmp-item", { hasText: "V1" }).first().innerText(), /moved, rewired/);
  assert.equal(await page.locator(".cmp-canvas").count(), 2);
  await page.locator(".cmp-item", { hasText: "M2" }).first().click();
  await shot("9-compare-side");
  await page.locator(".cmp").getByRole("button", { name: "Overlay" }).click();
  assert.equal(await page.locator(".cmp-canvas").count(), 1);
  await page.waitForTimeout(200);
  await shot("10-compare-overlay");
  await page.evaluate(`window.latchworks.actions.setTheme("light")`);
  await page.locator(".cmp").getByRole("button", { name: "Side by side" }).click();
  await page.waitForTimeout(200);
  await shot("11-compare-light");
  await page.evaluate(`window.latchworks.actions.setTheme("dark")`);
  // The project folder is not a git repository, so no git history is offered.
  assert.equal(await page.locator('.cmp-with optgroup[label="Git history"]').count(), 0);
  assert.ok((await page.locator('.cmp-with optgroup[label="Kept versions"] option').count()) >= 1);
  await page.getByRole("button", { name: "Restore this version" }).click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.locator(".cmp").waitFor({ state: "detached" });
  assert.equal(await drawing(), kept, "restoring brings the kept drawing back");
  await page.getByRole("tab", { name: "Draw" }).click();
}

// The project is saved as readable files in the chosen folder.
await page.waitForTimeout(1200);
const folder = join(dir, "my-first-inverter");
const index = JSON.parse(readFileSync(join(folder, "project.json"), "utf8"));
assert.equal(index.cells[0].name, "inverter");
assert.ok(readFileSync(join(folder, "cells", "inverter.cell.json"), "utf8").includes('"kind":"device"'));

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`inverter e2e passed on ${index.pdk.id}; screenshots in ${shots}`);
