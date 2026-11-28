// Speed of the real editor UI on large schematics, in headless Chromium.
// Needs the development servers (see run-scale.sh).
//
//   node test/scale.e2e.ts [parts ...]        default: 1000 10000
//
// For each size it loads a generated sheet, then pans, zooms, hovers, drags a selection
// and makes an edit, reporting how long the canvas takes to draw a frame and how long an
// edit takes to reach the screen. With SCALE_BUDGET_MS set it fails when the median frame
// of any action at 1 000 parts is slower than that.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { loadPdk } from "../../core/pdk-node.ts";
import { inverterSheet } from "../../tools/scale-cells.ts";

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Take the guided tour").click();
await page.locator(".pdk-card", { hasText: "SKY130" }).first().click();
await page.locator(".new-form .grow input").fill(mkdtempSync(join(tmpdir(), "latchworks-scale-")));
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
await page.locator(".tut-card .x, .tutorial .x, [aria-label='Close']").first().click({ timeout: 2000 }).catch(() => {});

const pdk = loadPdk("sky130");
const stat = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? { n: s.length, median: s[s.length >> 1], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], max: s[s.length - 1] } : { n: 0, median: 0, p95: 0, max: 0 };
};
/** Runs `action`, returns the canvas draw times it caused. */
async function frames(action: () => Promise<void>) {
  await page.evaluate("window.latchworksFrames = []");
  await action();
  await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  return stat((await page.evaluate("window.latchworksFrames")) as number[]);
}
const settle = () => page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

const report: Record<string, Record<string, ReturnType<typeof stat> | number>> = {};
for (const parts of sizes.length ? sizes : [1000, 10000]) {
  const cell = inverterSheet(pdk, parts);
  // Loading: replace the open cell's contents, wait until it is on screen.
  const load = (await page.evaluate(
    async ({ parts, wires }) => {
      const w = window as unknown as { latchworks: { actions: { edit(fn: (c: object) => object): void; select(p: string[], w: string[]): void } } };
      const t = performance.now();
      w.latchworks.actions.edit((c) => ({ ...c, parts, wires }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - t;
    },
    { parts: cell.parts, wires: cell.wires },
  )) as number;
  await page.keyboard.press("f").catch(() => {});
  await settle();
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const out: Record<string, ReturnType<typeof stat> | number> = { "load, ms": load };

  // Zoom all the way out around the middle, so as much as possible is on screen.
  out["zoom out (wheel)"] = await frames(async () => {
    await page.mouse.move(cx, cy);
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 120);
  });
  out["hover"] = await frames(async () => {
    for (let i = 0; i < 40; i++) await page.mouse.move(cx - 200 + i * 10, cy - 100 + i * 5);
  });
  out["pan"] = await frames(async () => {
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: "middle" });
    for (let i = 1; i <= 40; i++) await page.mouse.move(cx - i * 8, cy - i * 4);
    await page.mouse.up({ button: "middle" });
  });
  // Zoom in far enough that a click on a symbol grabs the symbol and not one of its pins.
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -120);
  await settle();
  // Select 40 parts near the middle of the view and drag them.
  const picked = (await page.evaluate(`(() => {
    const s = window.latchworks.useApp.getState();
    const cell = s.project.cells.find((c) => c.id === s.cellId);
    const v = window.latchworksView();
    const mx = v.x + ${box.width} / v.zoom / 2, my = v.y + ${box.height} / v.zoom / 2;
    const near = cell.parts.filter((p) => p.kind === "device").map((p) => ({ p, d: Math.hypot(p.x - mx, p.y - my) })).sort((a, b) => a.d - b.d).slice(0, 40).map((x) => x.p);
    window.latchworks.actions.select(near.map((p) => p.id), []);
    return { id: near[0].id, at: near[0].x, x: (near[0].x - v.x) * v.zoom, y: (near[0].y - v.y) * v.zoom };
  })()`)) as { id: string; at: number; x: number; y: number };
  out["drag 40 parts"] = await frames(async () => {
    await page.mouse.move(box.x + picked.x, box.y + picked.y);
    await page.mouse.down();
    for (let i = 1; i <= 40; i++) await page.mouse.move(box.x + picked.x + i * 6, box.y + picked.y + i * 3);
    await page.mouse.up();
  });
  const movedTo = (await page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); return s.project.cells.find((c) => c.id === s.cellId).parts.find((p) => p.id === ${JSON.stringify(picked.id)}).x; })()`)) as number;
  assert.ok(movedTo > picked.at, "the drag moved the selected parts");
  // One edit (nudge a part) until the next painted frame: includes every panel that re-renders.
  const editTime = () => page.evaluate(`(async () => {
    const a = window.latchworks.actions;
    const times = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      a.edit((c) => ({ ...c, parts: c.parts.map((p, k) => (k === 0 ? { ...p, x: p.x + 10 } : p)) }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      times.push(performance.now() - t);
    }
    return times.sort((x, y) => x - y)[2];
  })()`) as Promise<number>;
  out["edit to screen, ms"] = await editTime();
  await page.evaluate("window.latchworks.useApp.setState({ browserOpen: false })");
  await settle();
  out["same, browser panel closed, ms"] = await editTime();
  await page.evaluate("window.latchworks.useApp.setState({ browserOpen: true })");
  await page.evaluate("window.latchworks.actions.select([], [])");
  report[`${cell.parts.length} parts`] = out;

  console.log(`== ${cell.parts.length} parts, ${cell.wires.length} wires`);
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === "number") console.log(`${k.padEnd(32)} ${v.toFixed(0).padStart(7)} ms`);
    else console.log(`${k.padEnd(32)} frame median ${v.median.toFixed(1).padStart(6)} ms   p95 ${v.p95.toFixed(1).padStart(6)}   max ${v.max.toFixed(1).padStart(6)}   (${v.n} frames)`);
  }
  console.log("");
  const budget = Number(process.env.SCALE_BUDGET_MS ?? 0);
  if (budget && cell.parts.length < 2000) {
    for (const [k, v] of Object.entries(out)) if (typeof v !== "number") assert.ok(v.median <= budget, `${k}: median frame ${v.median.toFixed(1)} ms is over the ${budget} ms budget at ${cell.parts.length} parts`);
    assert.ok((out["edit to screen, ms"] as number) <= budget * 10, `an edit took ${(out["edit to screen, ms"] as number).toFixed(0)} ms to reach the screen`);
  }
}
assert.deepEqual(errors, [], "no errors in the page");
await browser.close();
